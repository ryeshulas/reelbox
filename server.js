'use strict';
// Reelbox — shuffle-play your own videos and images in a browser.
// Zero dependencies: Node.js standard library only.

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8080', 10);
const MEDIA_ROOT = path.resolve(process.env.MEDIA_ROOT || '/media');
const CONFIG_DIR = path.resolve(process.env.CONFIG_DIR || '/config');
const SETTINGS_FILE = path.join(CONFIG_DIR, 'settings.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const AUTH_USER = process.env.AUTH_USER || '';
const AUTH_PASS = process.env.AUTH_PASS || '';
const RESCAN_MINUTES = parseFloat(process.env.RESCAN_INTERVAL_MINUTES || '30');

const VIDEO_TYPES = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4',
  '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.ogv': 'video/ogg',
};
const IMAGE_TYPES = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};
// Folders NAS systems create that should never be scanned
const SKIP_DIRS = new Set(['@eaDir', '#recycle', '#snapshot', '@Recycle', '@Recently-Snapshot',
  '.@__thumb', 'lost+found', '$RECYCLE.BIN', 'System Volume Information']);

const DEFAULT_SETTINGS = {
  folders: [],            // paths relative to MEDIA_ROOT
  includeSubfolders: true,
  includeVideos: true,
  includeImages: true,
  videoDelay: 2,          // seconds to wait after a video ends
  imageDuration: 8,       // seconds an image is shown
  fit: 'contain',         // contain | cover
  showInfo: true,         // show file name overlay
};

let settings = { ...DEFAULT_SETTINGS };
let library = { version: 0, scanning: false, scannedAt: null, items: [], error: null };

// ---------- helpers ----------
function log(...a) { console.log(new Date().toISOString(), ...a); }

function resolveInRoot(rel) {
  rel = String(rel || '').replace(/\\/g, '/');
  const abs = path.resolve(MEDIA_ROOT, '.' + path.sep + rel);
  if (abs !== MEDIA_ROOT && !abs.startsWith(MEDIA_ROOT + path.sep)) return null;
  return abs;
}
function toRel(abs) { return path.relative(MEDIA_ROOT, abs).split(path.sep).join('/'); }
const encId = (rel) => Buffer.from(rel, 'utf8').toString('base64url');
const decId = (id) => { try { return Buffer.from(id, 'base64url').toString('utf8'); } catch { return null; } };

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ---------- settings ----------
function clampNum(v, lo, hi, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
}
function sanitizeSettings(input, base) {
  const s = { ...base };
  if (Array.isArray(input.folders)) {
    s.folders = [...new Set(input.folders
      .map((f) => String(f).replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
      .filter((f) => resolveInRoot(f) !== null))];
  }
  for (const k of ['includeSubfolders', 'includeVideos', 'includeImages', 'showInfo']) {
    if (typeof input[k] === 'boolean') s[k] = input[k];
  }
  if ('videoDelay' in input) s.videoDelay = clampNum(input.videoDelay, 0, 3600, base.videoDelay);
  if ('imageDuration' in input) s.imageDuration = clampNum(input.imageDuration, 1, 3600, base.imageDuration);
  if (input.fit === 'contain' || input.fit === 'cover') s.fit = input.fit;
  return s;
}
async function loadSettings() {
  try {
    const raw = JSON.parse(await fsp.readFile(SETTINGS_FILE, 'utf8'));
    settings = sanitizeSettings(raw, DEFAULT_SETTINGS);
  } catch (e) {
    if (e.code !== 'ENOENT') log('Could not read settings, using defaults:', e.message);
  }
}
async function saveSettings() {
  await fsp.mkdir(CONFIG_DIR, { recursive: true });
  const tmp = SETTINGS_FILE + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(settings, null, 2));
  await fsp.rename(tmp, SETTINGS_FILE);
}

// ---------- scanning ----------
let scanQueued = false;
async function scan() {
  if (library.scanning) { scanQueued = true; return; }
  library.scanning = true; library.error = null;
  const started = Date.now();
  const found = new Map();
  const { includeSubfolders, includeVideos, includeImages } = settings;

  async function walk(dir, depth) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch (e) { log('Cannot read', dir, e.code || e.message); return; }
    const subdirs = [];
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      let isDir = ent.isDirectory(), isFile = ent.isFile();
      if (ent.isSymbolicLink()) {
        try { const st = await fsp.stat(full); isDir = st.isDirectory(); isFile = st.isFile(); } catch { continue; }
      }
      if (isDir) {
        if (includeSubfolders && !SKIP_DIRS.has(ent.name) && depth < 40) subdirs.push(full);
      } else if (isFile) {
        const ext = path.extname(ent.name).toLowerCase();
        const t = VIDEO_TYPES[ext] ? 'v' : IMAGE_TYPES[ext] ? 'i' : null;
        if (!t || (t === 'v' && !includeVideos) || (t === 'i' && !includeImages)) continue;
        const rel = toRel(full);
        if (!found.has(rel)) found.set(rel, { id: encId(rel), t, n: rel });
      }
    }
    for (const d of subdirs) await walk(d, depth + 1);
  }

  try {
    for (const f of settings.folders) {
      const abs = resolveInRoot(f);
      if (abs) await walk(abs, 0);
    }
    library.items = [...found.values()];
    library.version += 1;
    library.scannedAt = new Date().toISOString();
    log(`Scan complete: ${library.items.length} items in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  } catch (e) {
    library.error = e.message; log('Scan failed:', e);
  } finally {
    library.scanning = false;
    if (scanQueued) { scanQueued = false; scan(); }
  }
}

// ---------- media streaming ----------
async function serveFile(req, res, abs, type, cache) {
  let st;
  try { st = await fsp.stat(abs); } catch { res.writeHead(404); return res.end('Not found'); }
  if (!st.isFile()) { res.writeHead(404); return res.end('Not found'); }
  const size = st.size;
  const headers = {
    'Content-Type': type, 'Accept-Ranges': 'bytes',
    'Last-Modified': st.mtime.toUTCString(), 'Cache-Control': cache,
  };
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    let start, end;
    if (m && (m[1] || m[2])) {
      if (m[1] === '') { start = Math.max(0, size - parseInt(m[2], 10)); end = size - 1; }
      else { start = parseInt(m[1], 10); end = m[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1; }
    }
    if (start === undefined || start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end();
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(abs, { start, end }).on('error', () => res.destroy()).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(abs).on('error', () => res.destroy()).pipe(res);
}

// ---------- auth ----------
function authorized(req) {
  if (!AUTH_USER || !AUTH_PASS) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const given = Buffer.from(h.slice(6), 'base64');
  const want = Buffer.from(`${AUTH_USER}:${AUTH_PASS}`);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

// ---------- routes ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (p === '/healthz') { res.writeHead(200); return res.end('ok'); }
  if (!authorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Reelbox"' }); return res.end('Authentication required');
  }

  if (p === '/api/settings' && req.method === 'GET') return sendJson(res, 200, settings);

  if (p === '/api/settings' && req.method === 'PUT') {
    let input;
    try { input = JSON.parse(await readBody(req)); } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
    const before = JSON.stringify([settings.folders, settings.includeSubfolders, settings.includeVideos, settings.includeImages]);
    settings = sanitizeSettings(input, settings);
    try { await saveSettings(); } catch (e) { return sendJson(res, 500, { error: 'Could not save settings: ' + e.message }); }
    const after = JSON.stringify([settings.folders, settings.includeSubfolders, settings.includeVideos, settings.includeImages]);
    if (before !== after) scan();
    return sendJson(res, 200, settings);
  }

  if (p === '/api/browse' && req.method === 'GET') {
    const rel = (url.searchParams.get('path') || '').replace(/^\/+|\/+$/g, '');
    const abs = resolveInRoot(rel);
    if (!abs) return sendJson(res, 400, { error: 'Invalid path' });
    try {
      const entries = await fsp.readdir(abs, { withFileTypes: true });
      const dirs = [];
      for (const e of entries) {
        if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
        let isDir = e.isDirectory();
        if (e.isSymbolicLink()) { try { isDir = (await fsp.stat(path.join(abs, e.name))).isDirectory(); } catch { isDir = false; } }
        if (isDir) dirs.push({ name: e.name, path: rel ? `${rel}/${e.name}` : e.name });
      }
      dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
      const parent = rel ? rel.split('/').slice(0, -1).join('/') : null;
      return sendJson(res, 200, { path: rel, parent, dirs });
    } catch (e) {
      return sendJson(res, 404, { error: `Cannot open folder (${e.code || e.message})` });
    }
  }

  if (p === '/api/library' && req.method === 'GET') {
    const since = url.searchParams.get('since');
    const meta = { version: library.version, scanning: library.scanning, scannedAt: library.scannedAt, count: library.items.length, error: library.error };
    if (since && Number(since) === library.version) return sendJson(res, 200, meta);
    return sendJson(res, 200, { ...meta, items: library.items });
  }

  if (p === '/api/rescan' && req.method === 'POST') { scan(); return sendJson(res, 202, { ok: true }); }

  if (p.startsWith('/media/') && (req.method === 'GET' || req.method === 'HEAD')) {
    const rel = decId(p.slice(7));
    const abs = rel !== null ? resolveInRoot(rel) : null;
    if (!abs) { res.writeHead(400); return res.end('Bad id'); }
    const ext = path.extname(abs).toLowerCase();
    const type = VIDEO_TYPES[ext] || IMAGE_TYPES[ext];
    if (!type) { res.writeHead(415); return res.end('Unsupported type'); }
    return serveFile(req, res, abs, type, 'private, max-age=3600');
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    const file = p === '/' ? 'index.html' : p.slice(1);
    const abs = path.resolve(PUBLIC_DIR, file);
    if (!abs.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(404); return res.end(); }
    const type = STATIC_TYPES[path.extname(abs).toLowerCase()];
    if (type) return serveFile(req, res, abs, type, 'no-cache');
  }
  res.writeHead(404); res.end('Not found');
}

// ---------- start ----------
(async () => {
  await loadSettings();
  try { await fsp.access(MEDIA_ROOT); } catch { log(`WARNING: media root ${MEDIA_ROOT} is not accessible`); }
  http.createServer((req, res) => {
    handle(req, res).catch((e) => { log('Request error:', e); if (!res.headersSent) res.writeHead(500); res.end(); });
  }).listen(PORT, () => {
    log(`Reelbox listening on :${PORT} — media root ${MEDIA_ROOT}${AUTH_USER ? ' (basic auth on)' : ''}`);
  });
  scan();
  if (RESCAN_MINUTES > 0) setInterval(scan, RESCAN_MINUTES * 60 * 1000);
})();

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
