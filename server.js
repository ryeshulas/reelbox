'use strict';
// Reelbox — shuffle-play your own videos and images in a browser.
// Zero dependencies: Node.js standard library only.

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { pipeline } = require('stream');
const media = require('./media');
const immich = require('./immich');
const convert = require('./convert');

const PORT = parseInt(process.env.PORT || '8788', 10);
// Optional: a read-only mount of a whole NAS volume; folders inside it can be added as public or private in Settings
const LIBRARY_ROOT = path.resolve(process.env.LIBRARY_ROOT || '/media/library');
const ROOTS = {
  public: path.resolve(process.env.PUBLIC_ROOT || '/media/public'),
  private: path.resolve(process.env.PRIVATE_ROOT || '/media/private'),
};
const CONFIG_DIR = path.resolve(process.env.CONFIG_DIR || '/config');
const SETTINGS_FILE = path.join(CONFIG_DIR, 'settings.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const VERSION = (() => { try { return require('./package.json').version; } catch { return '0.0.0'; } })();
const BUILD = String(process.env.BUILD_SHA || '').slice(0, 7);
const PIN = String(process.env.PIN || '').trim();
const SESSION_HOURS = parseFloat(process.env.SESSION_HOURS || '12');
const AUTH_USER = process.env.AUTH_USER || '';
const AUTH_PASS = process.env.AUTH_PASS || '';
const RESCAN_MINUTES = parseFloat(process.env.RESCAN_INTERVAL_MINUTES || '30');

const VIDEO_TYPES = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4',
  '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.ogv': 'video/ogg',
  // formats browsers can't play: always streamed through ffmpeg
  '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv', '.asf': 'video/x-ms-asf', '.flv': 'video/x-flv',
  '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg', '.ts': 'video/mp2t', '.m2ts': 'video/mp2t', '.mts': 'video/mp2t',
  '.3gp': 'video/3gpp', '.vob': 'video/mpeg', '.divx': 'video/x-msvideo',
};
const IMAGE_TYPES = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.bmp': 'image/bmp', '.heic': 'image/heic', '.heif': 'image/heif',
};
const TRANSCODE_EXT = new Set(['.avi', '.wmv', '.asf', '.flv', '.mpg', '.mpeg', '.ts', '.m2ts', '.mts', '.3gp', '.vob', '.divx']);
const HEIC_EXT = new Set(['.heic', '.heif']);
const STATIC_TYPES = {
  '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
};
// Folders NAS systems create that should never be scanned
const SKIP_DIRS = new Set(['@eaDir', '#recycle', '#snapshot', '@Recycle', '@Recently-Snapshot',
  '.@__thumb', 'lost+found', '$RECYCLE.BIN', 'System Volume Information']);

const SCOPES = { public: 'pub', private: 'prv' };       // root key -> id prefix
const PREFIX_ROOT = { pub: 'public', prv: 'private' };

const DEFAULT_SETTINGS = {
  publicExcluded: [],         // folders under PUBLIC_ROOT not to play (everything else plays)
  privateExcluded: [],        // folders under PRIVATE_ROOT not to play
  hideNames: [],              // folder names hidden wherever they appear, in both roots (e.g. thumbs)
  hideExceptions: [],         // 'public:path' / 'private:path' folders shown despite a name rule
  addedFolders: { public: [], private: [] },   // [{ name, path }] folders from LIBRARY_ROOT, shown at the top of that root
  privateIncludesPublic: false,
  includeVideos: true,
  includeImages: true,
  videoDelay: 2,              // seconds to wait after a video ends
  imageDuration: 8,           // seconds an image is shown
  fit: 'contain',             // contain | cover
  folderOrder: 'oldest',      // date order inside a folder: oldest | newest
  dateSource: 'capture',      // capture (photo/video metadata, falls back to file date) | file
  resume: true,               // pick up where this device left off (public mode)
  transition: 'fade',         // fade | none
  kenBurns: false,            // slow pan-and-zoom on photos
  privateIdleMinutes: 10,     // return to public after this long without interaction (0 = never)
  showClock: false,           // dim clock in the corner
  sleepEnabled: false,        // black screen + paused playback during sleepFrom..sleepTo
  sleepFrom: '23:00',
  sleepTo: '07:00',
  wakeMode: 'always',         // keep the screen on: always | minutes (after last touch) | off (device decides)
  wakeMinutes: 30,
  convertSchedule: 'night',   // pre-convert unplayable videos: night (1-6 am) | always | off
  liveMode: 'motion',         // Live Photos: motion (play the clip) | still (photo only) | both
  burstSeconds: 2,            // skip photos taken within this many seconds of the previous one (0 = off)
  showInfo: true,             // show file name overlay
};

let settings = { ...DEFAULT_SETTINGS };
let cvBumpTimer = null;
let marksVersion = 0;   // bumps the library version clients see when favourites/hidden change
let library = { version: 0, scanning: false, scannedAt: null, public: [], private: [], error: null };

// ---------- helpers ----------
function log(...a) { console.log(new Date().toISOString(), ...a); }

function within(base, rel) {
  const abs = path.resolve(base, '.' + path.sep + rel);
  return abs === base || abs.startsWith(base + path.sep) ? abs : null;
}
const libResolve = (rel) => within(LIBRARY_ROOT, String(rel || '').replace(/\\/g, '/'));
const addedList = (rootKey, added = settings.addedFolders) => (added && added[rootKey]) || [];
// rel paths whose first part is an added folder's name live in the NAS library; everything else in the root's own mount
function resolveIn(rootKey, rel, added) {
  const root = ROOTS[rootKey];
  if (!root) return null;
  rel = String(rel || '').replace(/\\/g, '/');
  if (rel) {
    const i = rel.indexOf('/'), first = i < 0 ? rel : rel.slice(0, i);
    const a = addedList(rootKey, added).find((x) => x.name === first);
    if (a) { const base = libResolve(a.path); return base && within(base, i < 0 ? '' : rel.slice(i + 1)); }
  }
  return within(root, rel);
}
const toRel = (root, abs) => path.relative(root, abs).split(path.sep).join('/');
const encId = (prefix, rel) => Buffer.from(`${prefix}:${rel}`, 'utf8').toString('base64url');
function decId(id) {
  let s;
  try { s = Buffer.from(id, 'base64url').toString('utf8'); } catch { return null; }
  const i = s.indexOf(':');
  if (i < 0) return null;
  const rootKey = PREFIX_ROOT[s.slice(0, i)];
  return rootKey ? { rootKey, rel: s.slice(i + 1) } : null;
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
// Large replies (the library list): gzip them when the browser accepts it
function sendJsonGz(req, res, code, obj) {
  const body = JSON.stringify(obj);
  if (body.length < 32768 || !/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(body);
  }
  zlib.gzip(body, { level: 4 }, (err, gz) => {
    if (err) { res.writeHead(500); return res.end(); }
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
    res.end(gz);
  });
}
function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ---------- PIN sessions ----------
const sessions = new Map();        // token -> expiresAt
const failures = new Map();        // ip -> { count, until }

function clientIp(req) {
  // Deliberately ignores X-Forwarded-For (spoofable). Behind a reverse proxy all
  // clients share one bucket, which only makes PIN guessing harder.
  return req.socket.remoteAddress || '?';
}
function pinMatches(given) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(PIN).digest();
  return crypto.timingSafeEqual(a, b);
}
function newSession() {
  const token = crypto.randomBytes(24).toString('base64url');
  sessions.set(token, Date.now() + SESSION_HOURS * 3600e3);
  return token;
}
function sessionOk(req, url) {
  if (!PIN) return true;   // no PIN configured: nothing is locked
  const token = req.headers['x-reelbox-token'] || url.searchParams.get('t');
  if (!token) return false;
  const exp = sessions.get(token);
  if (!exp) return false;
  if (exp < Date.now()) { sessions.delete(token); return false; }
  return true;
}
setInterval(() => {
  const now = Date.now();
  for (const [t, exp] of sessions) if (exp < now) sessions.delete(t);
  for (const [ip, f] of failures) if (f.until < now && now - f.last > 3600e3) failures.delete(ip);
}, 10 * 60 * 1000).unref();

// ---------- settings ----------
function clampNum(v, lo, hi, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
}
function cleanFolders(list, rootKey, added) {
  return [...new Set(list
    .map((f) => String(f).replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
    .filter((f) => resolveIn(rootKey, f, added) !== null))];
}
// Folders added from the NAS library: must exist; each gets a unique top-level name in its root
function cleanAdded(input, base) {
  const out = { public: [], private: [] };
  const taken = { public: new Set(), private: new Set() };
  for (const k of ['public', 'private']) {
    try { for (const e of fs.readdirSync(ROOTS[k])) taken[k].add(e); } catch {}
  }
  const privPaths = new Set();
  for (const k of ['private', 'public']) {   // private first: a folder can't be both
    const list = Array.isArray(input && input[k]) ? input[k] : addedList(k, base);
    for (const raw of list.slice(0, 50)) {
      const p = String((raw && raw.path) ?? raw ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      const abs = libResolve(p);
      if (!abs || out[k].some((x) => x.path === p) || (k === 'public' && privPaths.has(p))) continue;
      try { if (!fs.statSync(abs).isDirectory()) continue; } catch { continue; }
      const prev = addedList(k, base).find((x) => x.path === p);   // keep its name, so favourites stay put
      let name = prev ? prev.name : (path.basename(abs) || 'NAS');
      if (!prev || taken[k].has(name)) {
        const stem = name; let n = 2;
        while (taken[k].has(name)) name = `${stem} (${n++})`;
      }
      taken[k].add(name);
      out[k].push({ name, path: p });
      if (k === 'private') privPaths.add(p);
    }
  }
  return out;
}
function sanitizeSettings(input, base) {
  const s = { ...base };
  if (input.addedFolders && typeof input.addedFolders === 'object') s.addedFolders = cleanAdded(input.addedFolders, base.addedFolders);
  const added = s.addedFolders;
  if (Array.isArray(input.publicExcluded)) s.publicExcluded = cleanFolders(input.publicExcluded, 'public', added).filter(Boolean);
  if (Array.isArray(input.hideNames)) {
    s.hideNames = [...new Set(input.hideNames.map((n) => String(n).trim()).filter((n) => n && !/[\\/]/.test(n) && n.length <= 100))].slice(0, 200);
  }
  if (Array.isArray(input.hideExceptions)) {
    s.hideExceptions = [...new Set(input.hideExceptions.map(String).filter((x) => {
      const i = x.indexOf(':'); const root = x.slice(0, i);
      return (root === 'public' || root === 'private') && resolveIn(root, x.slice(i + 1), added) !== null;
    }))].slice(0, 500);
  }
  if (Array.isArray(input.privateExcluded)) s.privateExcluded = cleanFolders(input.privateExcluded, 'private', added).filter(Boolean);
  if (['always', 'minutes', 'off'].includes(input.wakeMode)) s.wakeMode = input.wakeMode;
  if ('wakeMinutes' in input) s.wakeMinutes = clampNum(input.wakeMinutes, 1, 1440, base.wakeMinutes);
  if (['night', 'always', 'off'].includes(input.convertSchedule)) s.convertSchedule = input.convertSchedule;
  if (['motion', 'still', 'both'].includes(input.liveMode)) s.liveMode = input.liveMode;
  if ('burstSeconds' in input) s.burstSeconds = clampNum(input.burstSeconds, 0, 60, base.burstSeconds);
  if ('privateIdleMinutes' in input) s.privateIdleMinutes = clampNum(input.privateIdleMinutes, 0, 1440, base.privateIdleMinutes);
  for (const k of ['sleepFrom', 'sleepTo']) if (typeof input[k] === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(input[k])) s[k] = input[k];
  if (input.dateSource === 'capture' || input.dateSource === 'file') s.dateSource = input.dateSource;
  if (input.transition === 'fade' || input.transition === 'none') s.transition = input.transition;
  for (const k of ['includeVideos', 'includeImages', 'showInfo', 'privateIncludesPublic', 'resume', 'kenBurns', 'showClock', 'sleepEnabled']) {
    if (typeof input[k] === 'boolean') s[k] = input[k];
  }
  if ('videoDelay' in input) s.videoDelay = clampNum(input.videoDelay, 0, 3600, base.videoDelay);
  if ('imageDuration' in input) s.imageDuration = clampNum(input.imageDuration, 1, 3600, base.imageDuration);
  if (input.fit === 'contain' || input.fit === 'cover') s.fit = input.fit;
  if (input.folderOrder === 'oldest' || input.folderOrder === 'newest') s.folderOrder = input.folderOrder;
  return s;
}
const sourceKey = (s) => JSON.stringify([s.addedFolders, s.publicExcluded, s.privateExcluded, s.hideNames, s.hideExceptions, s.includeVideos, s.includeImages]);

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
const playerConfig = () => ({
  videoDelay: settings.videoDelay, imageDuration: settings.imageDuration,
  fit: settings.fit, showInfo: settings.showInfo, folderOrder: settings.folderOrder, pinRequired: !!PIN,
  dateSource: settings.dateSource, resume: settings.resume, transition: settings.transition, kenBurns: settings.kenBurns,
  version: VERSION, build: BUILD,
  privateIdleMinutes: settings.privateIdleMinutes, showClock: settings.showClock,
  liveMode: settings.liveMode, burstSeconds: settings.burstSeconds, wakeMode: settings.wakeMode, wakeMinutes: settings.wakeMinutes,
  sleepEnabled: settings.sleepEnabled, sleepFrom: settings.sleepFrom, sleepTo: settings.sleepTo,
  tools: { capture: media.tools.exiftool, heic: media.tools.vips, transcode: media.tools.ffmpeg, hw: media.tools.vaapi, immich: immich.configured, clip: media.tools.ffmpeg },
});

// ---------- clips: cut part of a video, then download it or save it into a NAS folder ----------
const SAVE_ROOT = path.resolve(process.env.SAVE_ROOT || '/media/save');   // writable mount for saved clips
const CLIP_DIR = path.join(CONFIG_DIR, 'cache', 'clips');
const clipJobs = new Map();   // job id -> { state, progress, error, file, name, savedAs, rootKey, created, kill }
let clipQueue = Promise.resolve();
const saveResolve = (rel) => within(SAVE_ROOT, String(rel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''));
async function saveRootStatus() {
  try { await fsp.access(SAVE_ROOT, fs.constants.R_OK); } catch { return { available: false, writable: false }; }
  try { await fsp.access(SAVE_ROOT, fs.constants.W_OK); return { available: true, writable: true }; } catch { return { available: true, writable: false }; }
}
function cleanName(n, fallback) {
  let s = String(n || '').replace(/[\/\\:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
  if (!s) s = fallback;
  return s.slice(0, 150);
}
async function copyNoClobber(src, dir, name) {   // "clip.mp4", then "clip (2).mp4", ...
  const ext = path.extname(name), stem = name.slice(0, name.length - ext.length);
  for (let n = 1; n < 1000; n++) {
    const target = path.join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    try { await fsp.copyFile(src, target, fs.constants.COPYFILE_EXCL); return target; }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  throw new Error('Too many files with that name');
}
async function cleanClipDir(maxAgeMs = 3600e3) {
  try {
    for (const f of await fsp.readdir(CLIP_DIR)) {
      const full = path.join(CLIP_DIR, f);
      const st = await fsp.stat(full).catch(() => null);
      if (st && Date.now() - st.mtimeMs > maxAgeMs) await fsp.unlink(full).catch(() => {});
    }
  } catch {}
  for (const [id, j] of clipJobs) if (Date.now() - j.created > 6 * 3600e3) clipJobs.delete(id);
}
setInterval(() => { cleanClipDir(); }, 15 * 60 * 1000).unref();
function startClip({ abs, rootKey, start, end, exact, rotate, dest, folderAbs, folderRel, name }) {
  const id = crypto.randomBytes(12).toString('base64url');
  const ext = exact ? '.mp4' : (/\.(mp4|m4v|mov|mkv|webm)$/i.exec(abs) || ['.mkv'])[0].toLowerCase();
  const file = path.join(CLIP_DIR, id + ext);
  const fileName = name.toLowerCase().endsWith(ext) ? name : name + ext;
  const job = { state: 'queued', progress: 0, error: null, file, name: fileName, savedAs: null, rootKey, dest, created: Date.now(), kill: null, cancelled: false };
  clipJobs.set(id, job);
  clipQueue = clipQueue.then(async () => {
    if (job.cancelled) return;
    job.state = 'cutting';
    try {
      await fsp.mkdir(CLIP_DIR, { recursive: true });
      const run = media.cutClip(abs, file, { start, end, exact, rotate, onProgress: (f) => { job.progress = f; } });
      job.kill = run.kill;
      await run.done;
      job.kill = null;
      if (dest === 'nas') {
        job.state = 'saving';
        const saved = await copyNoClobber(file, folderAbs, fileName);
        job.savedAs = [folderRel, path.basename(saved)].filter(Boolean).join('/');
        await fsp.unlink(file).catch(() => {});
        log(`Saved clip ${job.savedAs}`);
      }
      job.progress = 1; job.state = 'done';
    } catch (e) {
      job.state = 'error'; job.error = job.cancelled ? 'Cancelled' : e.message;
      await fsp.unlink(file).catch(() => {});
      if (!job.cancelled) log('Clip failed:', path.basename(abs), e.message);
    }
  });
  return id;
}

// ---------- capture-date cache ----------
const CACHE_DIR = path.join(CONFIG_DIR, 'cache');
const META_FILE = path.join(CACHE_DIR, 'meta.json');
let metaCache = new Map();   // id -> [size, mtimeMs, captureSeconds|0]
let metaRunning = false;
async function loadMeta() {
  try { metaCache = new Map(Object.entries(JSON.parse(await fsp.readFile(META_FILE, 'utf8')))); } catch {}
}
async function saveMeta() {
  const live = new Set(library.public.concat(library.private).map((i) => i.id));
  const obj = {};
  for (const [k, v] of metaCache) if (live.has(k)) obj[k] = v;
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  await fsp.writeFile(META_FILE + '.tmp', JSON.stringify(obj));
  await fsp.rename(META_FILE + '.tmp', META_FILE);
}
function librarySignature() {
  const h = crypto.createHash('sha1');
  for (const list of [library.public, library.private]) {   // sorted: files are found in a different order every scan
    h.update(list.map((it) => `${it.id}|${it.m}|${it.c || 0}|${it.cv || 0}|${it.lv || ''}|${it.lp || ''}`).sort().join('\n'));
    h.update('#');
  }
  return h.digest('base64');
}
// Read capture dates for new/changed files in the background, then publish them
let lastPublish = 0;
function publishDates() {   // copy freshly read dates onto the library and let open players pick them up
  lastPublish = Date.now();
  for (const it of library.public.concat(library.private)) {
    const v = metaCache.get(it.id);
    if (v && v[2]) it.c = v[2];
  }
  const sig = librarySignature();
  if (sig !== library.sig) { library.sig = sig; library.version += 1; }
}
async function metaPass(list) {
  if (metaRunning) return;
  lastPublish = Date.now();
  metaRunning = true;
  const started = Date.now();
  try {
    for (let i = 0; i < list.length; i += 2000) {
      const chunk = list.slice(i, i + 2000);
      const dates = await media.readCaptureDates(chunk.map((f) => f.abs));
      for (const f of chunk) metaCache.set(f.id, [f.size, f.m, dates.get(f.abs) || 0]);
      if (Date.now() - lastPublish > 120000 || i + 2000 >= list.length) publishDates();
    }
    await saveMeta();
    log(`Read capture dates for ${list.length} files in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  } catch (e) { log('Capture-date pass failed:', e.message); }
  finally { metaRunning = false; }
}

// ---------- first-seen dates ("Recently added") ----------
const SEEN_FILE = path.join(CACHE_DIR, 'seen.json');
let seen = new Map(), seenLoaded = false, seenDirty = false;
let fileInfo = new Map();
async function loadSeen() {
  try { seen = new Map(Object.entries(JSON.parse(await fsp.readFile(SEEN_FILE, 'utf8')))); seenLoaded = true; } catch {}
}
async function saveSeen() {
  const obj = {};
  for (const [k, v] of seen) if (fileInfo.has(k)) obj[k] = v;
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  await fsp.writeFile(SEEN_FILE + '.tmp', JSON.stringify(obj));
  await fsp.rename(SEEN_FILE + '.tmp', SEEN_FILE);
  seenDirty = false;
}

// ---------- watch folders for changes ----------
let watchTimer = null, lastScanStart = 0, lastScanMs = 0;
function scheduleScan() {
  clearTimeout(watchTimer);
  // settle; at most one scan per 30 s, and while files keep arriving, never spend more than ~1/4 of the time scanning
  const gap = Math.max(30000, 4 * lastScanMs);
  const wait = Math.max(8000, gap - (Date.now() - lastScanStart));
  watchTimer = setTimeout(() => scan(), wait);
}
const watchers = new Map();   // path -> fs.FSWatcher
function startWatchers() {
  if (String(process.env.WATCH || 'auto').toLowerCase() === 'off') return;
  const want = new Map();
  for (const [k, root] of Object.entries(ROOTS)) want.set(root, `${k} folders`);
  for (const k of ['public', 'private']) for (const a of addedList(k)) { const abs = libResolve(a.path); if (abs) want.set(abs, `${k} folder ${a.name}`); }
  for (const [p, w] of watchers) if (!want.has(p)) { try { w.close(); } catch {} watchers.delete(p); }
  for (const [p, label] of want) {
    if (watchers.has(p)) continue;
    try {
      const w = fs.watch(p, { recursive: true }, (ev, name) => {
        const n = String(name || '');
        if (!n || n.split('/').some((x) => x.startsWith('.') || SKIP_DIRS.has(x))) return;
        scheduleScan();
      });
      w.on('error', (e) => { watchers.delete(p); log(`Stopped watching ${label} (${e.code || e.message}); relying on periodic rescans`); });
      watchers.set(p, w);
      log(`Watching ${label} for changes`);
    } catch (e) {
      if (e.code !== 'ENOENT') log(`Can't watch ${label} (${e.code || e.message}); new files appear at the next rescan`);
    }
  }
}

// ---------- favourites / hidden files ----------
const MARKS_FILE = path.join(CONFIG_DIR, 'marks.json');
let marks = { fav: new Set(), hidden: new Set() };
async function loadMarks() {
  try {
    const m = JSON.parse(await fsp.readFile(MARKS_FILE, 'utf8'));
    marks = { fav: new Set(m.fav || []), hidden: new Set(m.hidden || []) };
  } catch {}
}
async function saveMarks() {
  await fsp.mkdir(CONFIG_DIR, { recursive: true });
  await fsp.writeFile(MARKS_FILE + '.tmp', JSON.stringify({ fav: [...marks.fav], hidden: [...marks.hidden] }, null, 1));
  await fsp.rename(MARKS_FILE + '.tmp', MARKS_FILE);
}

// ---------- button usage (which controls get used, per layout) ----------
const USAGE_FILE = path.join(CONFIG_DIR, 'usage.json');
const USAGE_ACTIONS = new Set(['replay', 'folders', 'nextFolder', 'zoomIn', 'zoomOut', 'zoomReset', 'fav', 'hide', 'rotate',
  'download', 'more', 'capture', 'faster', 'slower', 'hold', 'mode', 'mute', 'full', 'settings', 'menu', 'details', 'cast',
  'install', 'speed', 'type', 'next', 'prev', 'playpause', 'zoom', 'search', 'playFolder', 'clip', 'drop', 'repeat']);
const USAGE_HOW = new Set(['toolbar', 'menu', 'more', 'key', 'swipe', 'tap', 'wheel', 'pinch', 'panel', 'drop']);
let usage = { since: Date.now(), devices: {} };
let usageDirty = false;
async function loadUsage() {
  try { const u = JSON.parse(await fsp.readFile(USAGE_FILE, 'utf8')); if (u && u.devices) usage = u; } catch {}
}
async function saveUsage() {
  if (!usageDirty) return;
  usageDirty = false;
  try {
    await fsp.mkdir(CONFIG_DIR, { recursive: true });
    await fsp.writeFile(USAGE_FILE + '.tmp', JSON.stringify(usage));
    await fsp.rename(USAGE_FILE + '.tmp', USAGE_FILE);
  } catch (e) { usageDirty = true; log('Could not save usage: ' + e.message); }
}
setInterval(() => { saveUsage(); }, 60 * 1000).unref();
function addUsage(device, counts) {
  if (device !== 'phone' && device !== 'desktop') return false;
  if (!counts || typeof counts !== 'object') return false;
  const dev = usage.devices[device] || (usage.devices[device] = {});
  const now = Date.now();
  for (const [k, v] of Object.entries(counts).slice(0, 200)) {
    const [action, how] = k.split('|');
    const n = Math.floor(Number(v));
    if (!USAGE_ACTIONS.has(action) || !USAGE_HOW.has(how) || !(n > 0) || n > 1000) continue;
    const a = dev[action] || (dev[action] = { last: 0 });
    a[how] = (a[how] || 0) + n;
    a.last = now;
    usageDirty = true;
  }
  return true;
}

// ---------- scanning ----------
let scanQueued = false;
async function scan() {
  lastScanStart = Date.now();
  if (library.scanning) { scanQueued = true; return; }
  library.scanning = true; library.error = null;
  const started = Date.now();
  const { includeVideos, includeImages } = settings;
  const needMeta = [];
  const info = new Map();   // id -> { abs, size, m, x } (server-side only)

  async function scanRoot(rootKey, excluded) {
    const skip = new Set(excluded);
    const names = new Set((settings.hideNames || []).map((n) => n.toLowerCase()));
    const except = new Set((settings.hideExceptions || []).filter((x) => x.startsWith(rootKey + ':')).map((x) => x.slice(rootKey.length + 1)));
    const hiddenDir = (name, rel) => skip.has(rel) || (names.has(name.toLowerCase()) && !except.has(rel));
    const root = ROOTS[rootKey], prefix = SCOPES[rootKey];
    const found = new Map();
    // public never walks into a NAS folder that was added as private
    const blocked = new Set(rootKey === 'public' ? addedList('private').map((a) => libResolve(a.path)).filter(Boolean) : []);
    let base = root, relPrefix = '';
    const relOf = (full) => { const r = toRel(base, full); return relPrefix ? (r ? `${relPrefix}/${r}` : relPrefix) : r; };
    async function walk(dir, depth) {
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
      catch (e) { log('Cannot read', dir, e.code || e.message); return; }
      const subdirs = [], files = [];
      for (const ent of entries) {
        if (ent.name.startsWith('.')) continue;
        const full = path.join(dir, ent.name);
        let isDir = ent.isDirectory(), isFile = ent.isFile();
        if (ent.isSymbolicLink()) {
          try { const st = await fsp.stat(full); isDir = st.isDirectory(); isFile = st.isFile(); } catch { continue; }
        }
        if (isDir) {
          if (!SKIP_DIRS.has(ent.name) && depth < 40 && !blocked.has(full) && !hiddenDir(ent.name, relOf(full))) subdirs.push(full);
        } else if (isFile) {
          const ext = path.extname(ent.name).toLowerCase();
          const t = VIDEO_TYPES[ext] ? 'v' : IMAGE_TYPES[ext] ? 'i' : null;
          if (!t || (t === 'v' && !includeVideos) || (t === 'i' && !includeImages)) continue;
          if (TRANSCODE_EXT.has(ext) && !media.tools.ffmpeg) continue;   // can't play these without ffmpeg
          if (HEIC_EXT.has(ext) && !media.tools.vips) continue;
          const rel = relOf(full);
          if (!found.has(rel)) files.push({ full, rel, t });
        }
      }
      // file dates (modified time) for "folder in date order" playback
      await Promise.all(files.map(async (f) => {
        let m = 0, size = 0;
        try { const st = await fsp.stat(f.full); m = Math.round(st.mtimeMs); size = st.size; } catch {}
        const slash = f.rel.lastIndexOf('/');
        const id = encId(prefix, f.rel);
        const it = { id, t: f.t, n: f.rel, s: prefix, d: slash < 0 ? '' : f.rel.slice(0, slash), m };
        if (TRANSCODE_EXT.has(path.extname(f.rel).toLowerCase())) it.x = 1;
        info.set(id, { id, abs: f.full, size, m, x: it.x ? 1 : 0, t: f.t });
        if (!seen.has(id)) { seen.set(id, seenLoaded ? Date.now() : m || Date.now()); seenDirty = true; }
        it.a = seen.get(id);
        if (f.t === 'v' && convert.readyPath(info.get(id))) it.cv = 1;
        const cached = metaCache.get(id);
        if (cached && cached[0] === size && cached[1] === m) { if (cached[2]) it.c = cached[2]; }
        else needMeta.push({ id, abs: f.full, size, m });
        found.set(f.rel, it);
      }));
      // Live Photos: a still and a short clip with the same name in the same folder (IMG_1234.HEIC + IMG_1234.MOV)
      const byBase = new Map();
      for (const f of files) {
        const it = found.get(f.rel); if (!it) continue;
        const ext = path.extname(f.rel), base = f.rel.slice(0, f.rel.length - ext.length).toLowerCase();
        const e = byBase.get(base) || {};
        if (it.t === 'i' && /^\.(heic|heif|jpe?g)$/i.test(ext)) e.img = it;
        else if (it.t === 'v' && /^\.(mov|mp4)$/i.test(ext)) e.vid = it;
        byBase.set(base, e);
      }
      for (const e of byBase.values()) if (e.img && e.vid) { e.img.lv = e.vid.id; e.vid.lp = e.img.id; }
      for (const d of subdirs) await walk(d, depth + 1);
    }
    try { await fsp.access(root); await walk(root, 0); } catch { /* root not mounted */ }
    for (const a of addedList(rootKey)) {   // folders added from the NAS library
      const abs = libResolve(a.path);
      if (!abs || hiddenDir(a.name, a.name)) continue;
      base = abs; relPrefix = a.name;
      try { await fsp.access(abs); await walk(abs, 1); } catch { log(`Added ${rootKey} folder not readable: ${a.path}`); }
    }
    return [...found.values()];
  }

  try {
    library.public = await scanRoot('public', settings.publicExcluded);
    library.private = await scanRoot('private', settings.privateExcluded);
    const sig = librarySignature();
    if (sig !== library.sig) { library.sig = sig; library.version += 1; }   // players only reload when something changed
    library.scannedAt = new Date().toISOString();
    lastScanMs = Date.now() - started;
    log(`Scan complete: ${library.public.length} public, ${library.private.length} private in ${(lastScanMs / 1000).toFixed(1)}s`);
    fileInfo = info;
    if (!seenLoaded || seenDirty) saveSeen().catch(() => {});
    seenLoaded = true;
    if (needMeta.length && media.tools.exiftool) metaPass(needMeta);
    convert.loop().catch(() => {});
  } catch (e) {
    library.error = e.message; log('Scan failed:', e);
  } finally {
    library.scanning = false;
    if (scanQueued) { scanQueued = false; scan(); }
  }
}

// ---------- file streaming ----------
async function serveFile(req, res, abs, type, cache, extra = {}) {
  let st;
  try { st = await fsp.stat(abs); } catch { res.writeHead(404); return res.end('Not found'); }
  if (!st.isFile()) { res.writeHead(404); return res.end('Not found'); }
  const size = st.size;
  const headers = {
    'Content-Type': type, 'Accept-Ranges': 'bytes',
    'Last-Modified': st.mtime.toUTCString(), 'Cache-Control': cache, ...extra,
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
    // pipeline() closes the file as soon as the browser stops downloading (skipping, seeking), so no handle
    // is left open on the NAS share, which would block deleting or moving the file there
    return pipeline(fs.createReadStream(abs, { start, end }), res, () => {});
  }
  res.writeHead(200, { ...headers, 'Content-Length': size });
  if (req.method === 'HEAD') return res.end();
  pipeline(fs.createReadStream(abs), res, () => {});
}

// ---------- optional basic auth ----------
function basicAuthOk(req) {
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
  if (!basicAuthOk(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Reelbox"' }); return res.end('Authentication required');
  }
  const authed = () => sessionOk(req, url);
  const denied = () => sendJson(res, 401, { error: 'PIN required' });

  // --- public endpoints ---
  if (p === '/api/config' && req.method === 'GET') return sendJson(res, 200, playerConfig());

  if (p === '/api/unlock' && req.method === 'POST') {
    const ip = clientIp(req);
    const f = failures.get(ip);
    if (f && f.until > Date.now()) {
      return sendJson(res, 429, { error: `Too many attempts — try again in ${Math.ceil((f.until - Date.now()) / 1000)}s` });
    }
    let body = {};
    try { body = JSON.parse(await readBody(req, 4096) || '{}'); } catch {}
    if (!PIN || pinMatches(body.pin ?? '')) {
      failures.delete(ip);
      return sendJson(res, 200, { token: newSession() });
    }
    const count = (f ? f.count : 0) + 1;
    const lockMs = count >= 5 ? Math.min(15 * 60e3, 30e3 * 2 ** (count - 5)) : 0;
    failures.set(ip, { count, until: Date.now() + lockMs, last: Date.now() });
    log(`Wrong PIN from ${ip} (${count} failures)`);
    await new Promise((r) => setTimeout(r, 400));
    return sendJson(res, 401, { error: lockMs ? `Wrong PIN — locked for ${Math.round(lockMs / 1000)}s` : 'Wrong PIN' });
  }

  if (p === '/api/lock' && req.method === 'POST') {
    const token = req.headers['x-reelbox-token'];
    if (token) sessions.delete(token);
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/details' && req.method === 'GET') {   // info panel
    const d = decId(url.searchParams.get('id') || '');
    const abs = d ? resolveIn(d.rootKey, d.rel) : null;
    if (!abs) return sendJson(res, 400, { error: 'Bad id' });
    if (d.rootKey === 'private' && !authed()) return denied();
    let st;
    try { st = await fsp.stat(abs); } catch { return sendJson(res, 404, { error: 'Not found' }); }
    const x = await media.readDetails(abs);
    return sendJson(res, 200, { name: path.basename(abs), path: d.rel, root: d.rootKey, size: st.size, modified: st.mtime.toISOString(), meta: x });
  }

  if (p === '/api/immich' && req.method === 'GET') {   // Immich albums + favourites, limited to what this mode plays
    const scope = url.searchParams.get('scope') === 'private' ? 'private' : 'public';
    if (scope === 'private' && !authed()) return denied();
    const c = await immich.collections(encId);
    if (!c.configured) return sendJson(res, 200, { configured: false });
    const all = scope === 'private'
      ? (settings.privateIncludesPublic ? library.private.concat(library.public) : library.private)
      : library.public;
    const live = new Set(all.filter((i) => !marks.hidden.has(i.id)).map((i) => i.id));
    const keep = (ids) => [...new Set(ids)].filter((id) => live.has(id));
    return sendJson(res, 200, {
      configured: true, error: c.error,
      favourites: keep(c.favourites || []),
      albums: (c.albums || []).map((a) => ({ id: a.id, name: a.name, ids: keep(a.ids) })).filter((a) => a.ids.length),
      people: (c.people || []).map((a) => ({ id: a.id, name: a.name, ids: keep(a.ids) })).filter((a) => a.ids.length),
    });
  }

  if (p === '/api/library' && req.method === 'GET') {
    const scope = url.searchParams.get('scope') === 'private' ? 'private' : 'public';
    if (scope === 'private' && !authed()) return denied();
    const since = url.searchParams.get('since');
    const all = scope === 'private'
      ? (settings.privateIncludesPublic ? library.private.concat(library.public) : library.private)
      : library.public;
    const items = marks.hidden.size ? all.filter((i) => !marks.hidden.has(i.id)) : all;
    const favs = items.filter((i) => marks.fav.has(i.id)).map((i) => i.id);
    const version = library.version + marksVersion * 1e6;   // changes when files or favourites/hidden change
    const meta = { scope, version, scanning: library.scanning, scannedAt: library.scannedAt, count: items.length, error: library.error };
    if (url.searchParams.has('meta') || (since && Number(since) === version)) return sendJson(res, 200, meta);
    return sendJsonGz(req, res, 200, { ...meta, items, favs });
  }

  if (p.startsWith('/media/') && (req.method === 'GET' || req.method === 'HEAD')) {
    const d = decId(p.slice(7));
    const abs = d ? resolveIn(d.rootKey, d.rel) : null;
    if (!abs) { res.writeHead(400); return res.end('Bad id'); }
    if (d.rootKey === 'private' && !authed()) { res.writeHead(401); return res.end('PIN required'); }
    const ext = path.extname(abs).toLowerCase();
    const type = VIDEO_TYPES[ext] || IMAGE_TYPES[ext];
    if (!type) { res.writeHead(415); return res.end('Unsupported type'); }
    if (url.searchParams.has('cv')) {   // pre-converted copy, if it's ready
      const f = fileInfo.get(p.slice(7));
      const ready = f && convert.readyPath(f);
      if (ready) return serveFile(req, res, ready, 'video/mp4', d.rootKey === 'private' ? 'no-store' : 'private, max-age=3600');
      return media.transcode(req, res, abs, 0);
    }
    if (url.searchParams.has('tc')) {   // stream a browser-friendly copy of a video
      if (!VIDEO_TYPES[ext]) { res.writeHead(415); return res.end(); }
      return media.transcode(req, res, abs, Math.max(0, parseFloat(url.searchParams.get('ss')) || 0));
    }
    if (HEIC_EXT.has(ext) && !url.searchParams.has('dl')) {   // browsers can't show HEIC: send a JPEG
      let st;
      try { st = await fsp.stat(abs); } catch { res.writeHead(404); return res.end(); }
      try { return serveFile(req, res, await media.heicToJpeg(abs, st), 'image/jpeg', d.rootKey === 'private' ? 'no-store' : 'private, max-age=86400'); }
      catch (e) { log('HEIC conversion failed:', path.basename(abs), e.message); res.writeHead(500); return res.end('Conversion failed'); }
    }
    const extra = {};
    if (url.searchParams.has('dl')) {   // download: save with the original file name
      const name = path.basename(abs);
      extra['Content-Disposition'] = `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
    }
    return serveFile(req, res, abs, type, d.rootKey === 'private' ? 'no-store' : 'private, max-age=3600', extra);
  }

  if (p === '/api/probe' && req.method === 'GET') {   // video length, for transcoded playback
    const d = decId(url.searchParams.get('id') || '');
    const abs = d ? resolveIn(d.rootKey, d.rel) : null;
    if (!abs) return sendJson(res, 400, { error: 'Bad id' });
    if (d.rootKey === 'private' && !authed()) return denied();
    return sendJson(res, 200, { duration: await media.probeDuration(abs) });
  }

  if (p === '/api/mark' && req.method === 'POST') {   // favourite / hide a file
    let body;
    try { body = JSON.parse(await readBody(req, 8192)); } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
    const d = decId(String(body.id || ''));
    if (!d || !resolveIn(d.rootKey, d.rel)) return sendJson(res, 400, { error: 'Bad id' });
    if (d.rootKey === 'private' && !authed()) return denied();
    if (typeof body.fav === 'boolean') body.fav ? marks.fav.add(body.id) : marks.fav.delete(body.id);
    if (typeof body.hidden === 'boolean') body.hidden ? marks.hidden.add(body.id) : marks.hidden.delete(body.id);
    marksVersion += 1;
    try { await saveMarks(); } catch (e) { return sendJson(res, 500, { error: 'Could not save: ' + e.message }); }
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/usage' && req.method === 'POST') {   // counts only, from a fixed list of actions
    let body;
    try { body = JSON.parse(await readBody(req, 16384)); } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
    if (!addUsage(body && body.device, body && body.counts)) return sendJson(res, 400, { error: 'Bad usage report' });
    return sendJson(res, 200, { ok: true });
  }

  // --- clips ---
  if (p === '/api/clip' && req.method === 'POST') {
    if (!media.tools.ffmpeg) return sendJson(res, 501, { error: 'ffmpeg is not available in this container' });
    let b;
    try { b = JSON.parse(await readBody(req, 8192)); } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
    const d = decId(String(b.id || ''));
    const abs = d ? resolveIn(d.rootKey, d.rel) : null;
    if (!abs || !VIDEO_TYPES[path.extname(abs).toLowerCase()]) return sendJson(res, 400, { error: 'Not a video' });
    if (d.rootKey === 'private' && !authed()) return denied();
    const start = Number(b.start), end = Number(b.end);
    if (!(start >= 0) || !(end > start + 0.05) || end - start > 4 * 3600) return sendJson(res, 400, { error: 'Choose a start before the end' });
    const dest = b.dest === 'nas' ? 'nas' : 'device';
    let folderAbs = null, folderRel = '';
    if (dest === 'nas') {
      if (!authed()) return denied();   // writing to the NAS always needs the PIN
      const st = await saveRootStatus();
      if (!st.writable) return sendJson(res, 400, { error: `No writable save folder: mount one at ${SAVE_ROOT}` });
      folderRel = String(b.folder || '').replace(/^\/+|\/+$/g, '');
      folderAbs = saveResolve(folderRel);
      try { if (!folderAbs || !(await fsp.stat(folderAbs)).isDirectory()) throw 0; } catch { return sendJson(res, 400, { error: 'That folder no longer exists' }); }
    }
    const base = path.basename(abs).replace(/\.[^.]+$/, '');
    const name = cleanName(b.name, `${base} clip`);
    const rotate = [90, 180, 270].includes(Number(b.rotate)) ? Number(b.rotate) : 0;
    const job = startClip({ abs, rootKey: d.rootKey, start, end, exact: b.exact !== false, rotate, dest, folderAbs, folderRel, name });
    return sendJson(res, 202, { job });
  }
  if (p.startsWith('/api/clip/')) {
    const j = clipJobs.get(url.searchParams.get('job') || '');
    if (!j) return sendJson(res, 404, { error: 'Clip not found (it may have expired)' });
    if (j.rootKey === 'private' && !authed()) return denied();
    if (p === '/api/clip/status' && req.method === 'GET') {
      return sendJson(res, 200, { state: j.state, progress: j.progress, error: j.error, name: j.name, savedAs: j.savedAs, dest: j.dest });
    }
    if (p === '/api/clip/cancel' && req.method === 'POST') {
      j.cancelled = true; if (j.kill) j.kill();
      if (j.state === 'queued') { j.state = 'error'; j.error = 'Cancelled'; }
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/clip/file' && req.method === 'GET') {
      if (j.state !== 'done' || j.dest !== 'device') return sendJson(res, 409, { error: 'Not ready' });
      const type = j.name.endsWith('.webm') ? 'video/webm' : j.name.endsWith('.mkv') ? 'video/x-matroska' : j.name.endsWith('.mov') ? 'video/quicktime' : 'video/mp4';
      return serveFile(req, res, j.file, type, 'no-store', { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(j.name)}` });
    }
  }

  // --- PIN-protected endpoints ---
  if (p.startsWith('/api/')) {
    if (!authed()) return denied();

    if (p === '/api/settings' && req.method === 'GET') return sendJson(res, 200, settings);

    if (p === '/api/usage' && req.method === 'GET') return sendJson(res, 200, usage);
    if (p === '/api/usage/reset' && req.method === 'POST') {
      usage = { since: Date.now(), devices: {} }; usageDirty = true; await saveUsage();
      return sendJson(res, 200, usage);
    }

    if (p === '/api/settings' && req.method === 'PUT') {
      let input;
      try { input = JSON.parse(await readBody(req)); } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
      const before = sourceKey(settings);
      settings = sanitizeSettings(input, settings);
      try { await saveSettings(); } catch (e) { return sendJson(res, 500, { error: 'Could not save settings: ' + e.message }); }
      if (before !== sourceKey(settings)) { scan(); startWatchers(); }
      convert.loop().catch(() => {});
      return sendJson(res, 200, settings);
    }

    if (p === '/api/browse' && req.method === 'GET') {
      const rootKey = url.searchParams.get('root') === 'private' ? 'private' : 'public';
      const rel = (url.searchParams.get('path') || '').replace(/^\/+|\/+$/g, '');
      const abs = resolveIn(rootKey, rel);
      if (!abs) return sendJson(res, 400, { error: 'Invalid path' });
      const top = rel ? [] : addedList(rootKey).map((a) => ({ name: a.name, path: a.name, added: a.path }));
      try {
        let entries = [];
        try { entries = await fsp.readdir(abs, { withFileTypes: true }); }
        catch (e) { if (!top.length) throw e; }
        const dirs = [...top];
        for (const e of entries) {
          if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
          let isDir = e.isDirectory();
          if (e.isSymbolicLink()) { try { isDir = (await fsp.stat(path.join(abs, e.name))).isDirectory(); } catch { isDir = false; } }
          if (isDir && !top.some((t) => t.name === e.name)) dirs.push({ name: e.name, path: rel ? `${rel}/${e.name}` : e.name });
        }
        dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
        const parent = rel ? rel.split('/').slice(0, -1).join('/') : null;
        return sendJson(res, 200, { root: rootKey, path: rel, parent, dirs });
      } catch (e) {
        const msg = rel ? `Cannot open folder (${e.code || e.message})`
          : `The ${rootKey} media root isn't mounted or readable (${e.code || e.message})`;
        return sendJson(res, 404, { error: msg });
      }
    }

    if (p === '/api/savefolders' && req.method === 'GET') {   // browse the writable save mount, for clips
      const st = await saveRootStatus();
      if (!st.writable) return sendJson(res, 200, { ...st, mount: SAVE_ROOT });
      const rel = (url.searchParams.get('path') || '').replace(/^\/+|\/+$/g, '');
      const abs = saveResolve(rel);
      if (!abs) return sendJson(res, 400, { error: 'Invalid path' });
      try {
        const dirs = [];
        for (const e of await fsp.readdir(abs, { withFileTypes: true })) {
          if (e.name.startsWith('.') || e.name.startsWith('@') || e.name.startsWith('#') || SKIP_DIRS.has(e.name)) continue;
          let isDir = e.isDirectory();
          if (e.isSymbolicLink()) { try { isDir = (await fsp.stat(path.join(abs, e.name))).isDirectory(); } catch { isDir = false; } }
          if (isDir) dirs.push({ name: e.name, path: rel ? `${rel}/${e.name}` : e.name });
        }
        dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
        return sendJson(res, 200, { ...st, path: rel, parent: rel ? rel.split('/').slice(0, -1).join('/') : null, dirs });
      } catch (e) { return sendJson(res, 404, { error: `Cannot open folder (${e.code || e.message})` }); }
    }
    if (p === '/api/savefolders' && req.method === 'POST') {   // new folder inside the save mount
      let b;
      try { b = JSON.parse(await readBody(req, 4096)); } catch { return sendJson(res, 400, { error: 'Invalid JSON' }); }
      const parent = saveResolve(b.path);
      const name = cleanName(b.name, '');
      if (!parent || !name) return sendJson(res, 400, { error: 'Give the folder a name' });
      const rel = [String(b.path || '').replace(/^\/+|\/+$/g, ''), name].filter(Boolean).join('/');
      const abs = saveResolve(rel);
      try { await fsp.mkdir(abs); } catch (e) { return sendJson(res, 400, { error: e.code === 'EEXIST' ? 'That folder already exists' : `Could not create it (${e.code || e.message})` }); }
      return sendJson(res, 200, { path: rel });
    }

    if (p === '/api/nas' && req.method === 'GET') {   // browse the NAS library mount, to add folders
      const rel = (url.searchParams.get('path') || '').replace(/^\/+|\/+$/g, '');
      const abs = libResolve(rel);
      if (!abs) return sendJson(res, 400, { error: 'Invalid path' });
      try {
        const entries = await fsp.readdir(abs, { withFileTypes: true });
        const dirs = [];
        for (const e of entries) {
          if (e.name.startsWith('.') || e.name.startsWith('@') || e.name.startsWith('#') || SKIP_DIRS.has(e.name)) continue;
          let isDir = e.isDirectory();
          if (e.isSymbolicLink()) { try { isDir = (await fsp.stat(path.join(abs, e.name))).isDirectory(); } catch { isDir = false; } }
          if (isDir) dirs.push({ name: e.name, path: rel ? `${rel}/${e.name}` : e.name });
        }
        dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
        return sendJson(res, 200, { available: true, path: rel, parent: rel ? rel.split('/').slice(0, -1).join('/') : null, dirs });
      } catch (e) {
        if (!rel) return sendJson(res, 200, { available: false, mount: LIBRARY_ROOT });
        return sendJson(res, 404, { error: `Cannot open folder (${e.code || e.message})` });
      }
    }

    if (p === '/api/immich/status' && req.method === 'GET') {   // setup help in Settings
      if (!immich.configured) return sendJson(res, 200, { configured: false });
      const c = await immich.collections(encId, url.searchParams.has('refresh'));
      return sendJson(res, 200, {
        configured: true, url: immich.url, error: c.error, maps: immich.maps,
        favourites: (c.favourites || []).length, albums: (c.albums || []).length, people: (c.people || []).length,
        total: c.total, matched: c.matched, unmatched: c.unmatched, loadedAt: c.loadedAt,
      });
    }

    if (p === '/api/convert/status' && req.method === 'GET') return sendJson(res, 200, convert.status());

    if (p === '/api/hidden' && req.method === 'GET') {   // hidden files, for Settings
      const list = [...marks.hidden].map((id) => { const d = decId(id); return d ? { id, root: d.rootKey, n: d.rel } : null; })
        .filter(Boolean).sort((a, b) => (a.root + a.n).localeCompare(b.root + b.n));
      return sendJson(res, 200, { hidden: list });
    }

    if (p === '/api/rescan' && req.method === 'POST') { scan(); return sendJson(res, 202, { ok: true }); }

    return sendJson(res, 404, { error: 'Not found' });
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
  await loadMeta();
  await loadMarks();
  await loadUsage();
  cleanClipDir(0).catch(() => {});
  await loadSeen();
  await convert.init(CONFIG_DIR, {
    schedule: () => settings.convertSchedule,
    videos: () => [...fileInfo.values()].filter((f) => f.t === 'v' && !marks.hidden.has(f.id)),
    onReady: (id) => {
      for (const it of library.public.concat(library.private)) if (it.id === id) it.cv = 1;
      if (!cvBumpTimer) cvBumpTimer = setTimeout(() => { cvBumpTimer = null; library.sig = librarySignature(); library.version += 1; }, 60000);
    },
  }).catch((e) => log('Video conversion cache unavailable:', e.message));
  try { media.initCache(CONFIG_DIR); } catch (e) { log('Cannot create cache folder:', e.message); }
  log('Tools:', Object.entries(media.tools).map(([k, v]) => `${k} ${v ? 'yes' : 'no'}`).join(', '));
  for (const [k, r] of Object.entries(ROOTS)) {
    try { await fsp.access(r); } catch { log(`Note: ${k} media root ${r} is not mounted`); }
  }
  if (!PIN) log('WARNING: PIN is not set — settings and private folders are NOT protected. Set PIN in your .env file.');
  http.createServer((req, res) => {
    handle(req, res).catch((e) => { log('Request error:', e); if (!res.headersSent) res.writeHead(500); res.end(); });
  }).listen(PORT, () => {
    log(`Reelbox v${VERSION}${BUILD ? ` (${BUILD})` : ''} listening on :${PORT} — public ${ROOTS.public}, private ${ROOTS.private}${PIN ? ' (PIN set)' : ''}`);
  });
  scan();
  if (RESCAN_MINUTES > 0) setInterval(scan, RESCAN_MINUTES * 60 * 1000);
  startWatchers();
})();

process.on('SIGTERM', () => saveUsage().finally(() => process.exit(0)));
process.on('SIGINT', () => saveUsage().finally(() => process.exit(0)));
