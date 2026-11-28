'use strict';
// Media helpers: capture dates (exiftool), HEIC -> JPEG (vips), video transcoding (ffmpeg).
// Every external tool is optional: if one is missing the matching feature is simply off.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

function log(...a) { console.log(new Date().toISOString(), ...a); }

function has(cmd, args = ['-version']) {
  try { return spawnSync(cmd, args, { stdio: 'ignore', timeout: 10000 }).status === 0; } catch { return false; }
}
const tools = {
  exiftool: has('exiftool', ['-ver']),
  vips: has('vipsthumbnail', ['--vips-version']),
  ffmpeg: has('ffmpeg'),
  ffprobe: has('ffprobe'),
};

// ---------- capture dates ----------
const MIN_DATE = 315532800;   // 1980-01-01: anything earlier is a camera default, not a real date

// Returns Map(absPath -> unix seconds | null). Runs exiftool in batches, reading the file list from stdin.
async function readCaptureDates(files, batchSize = 400) {
  const out = new Map();
  if (!tools.exiftool) return out;
  for (let i = 0; i < files.length; i += batchSize) {
    const batch = files.slice(i, i + batchSize);
    const json = await new Promise((resolve) => {
      const p = spawn('exiftool', ['-j', '-fast2', '-q', '-q', '-d', '%s', '-api', 'QuickTimeUTC=1',
        '-charset', 'filename=utf8', '-DateTimeOriginal', '-CreateDate', '-MediaCreateDate', '-@', '-']);
      let buf = '';
      p.stdout.on('data', (c) => { buf += c; });
      p.on('error', () => resolve('[]'));
      p.on('close', () => resolve(buf || '[]'));
      p.stdin.on('error', () => {});
      p.stdin.end(batch.join('\n') + '\n');
    });
    let rows = [];
    try { rows = JSON.parse(json); } catch {}
    for (const r of rows) {
      let c = null;
      for (const k of ['DateTimeOriginal', 'CreateDate', 'MediaCreateDate']) {
        const n = Number(r[k]);
        if (Number.isFinite(n) && n > MIN_DATE) { c = Math.round(n); break; }
      }
      out.set(path.resolve(String(r.SourceFile)), c);
    }
    for (const f of batch) if (!out.has(f)) out.set(f, null);
  }
  return out;
}

// ---------- HEIC -> JPEG ----------
let heicDir = null;
const HEIC_MAX_MB = parseFloat(process.env.HEIC_CACHE_MB || '2000');
const converting = new Map();
let convertsSincePrune = 0;

function initCache(configDir) {
  heicDir = path.join(configDir, 'cache', 'heic');
  fs.mkdirSync(heicDir, { recursive: true });
}

function runVips(src, dst) {
  return new Promise((resolve, reject) => {
    // vipsthumbnail applies the stored rotation; 3840px keeps it sharp on a 4K screen while capping size
    const p = spawn('vipsthumbnail', [src, '--size', '3840x3840>', '-o', `${dst}[Q=86,strip]`]);
    let err = '';
    p.stderr.on('data', (c) => { err += c; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `vips exit ${code}`))));
  });
}

// Returns the path of a cached JPEG for this HEIC file, converting it first if needed.
async function heicToJpeg(abs, st) {
  if (!tools.vips) throw new Error('HEIC support not installed');
  const key = crypto.createHash('sha1').update(`${abs}|${st.size}|${st.mtimeMs}`).digest('hex');
  const out = path.join(heicDir, key + '.jpg');
  try { await fsp.access(out); return out; } catch {}
  if (converting.has(key)) return converting.get(key);
  const job = (async () => {
    const tmp = path.join(heicDir, `${key}.${process.pid}.tmp.jpg`);
    try {
      await runVips(abs, tmp);
      await fsp.rename(tmp, out);
    } catch (e) { fsp.unlink(tmp).catch(() => {}); throw e; }
    if (++convertsSincePrune >= 25) { convertsSincePrune = 0; pruneHeic().catch(() => {}); }
    return out;
  })().finally(() => converting.delete(key));
  converting.set(key, job);
  return job;
}

async function pruneHeic() {
  const names = await fsp.readdir(heicDir);
  const files = [];
  let total = 0;
  for (const n of names) {
    if (!n.endsWith('.jpg') || n.includes('.tmp.')) continue;
    try { const st = await fsp.stat(path.join(heicDir, n)); files.push({ n, size: st.size, t: st.mtimeMs }); total += st.size; } catch {}
  }
  const max = HEIC_MAX_MB * 1024 * 1024;
  if (total <= max) return;
  files.sort((a, b) => a.t - b.t);
  for (const f of files) {
    if (total <= max * 0.9) break;
    await fsp.unlink(path.join(heicDir, f.n)).catch(() => {});
    total -= f.size;
  }
}

// ---------- video ----------
function probeDuration(abs) {
  return new Promise((resolve) => {
    if (!tools.ffprobe) return resolve(null);
    const p = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', abs]);
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    p.on('error', () => resolve(null));
    p.on('close', () => { const d = parseFloat(out); resolve(Number.isFinite(d) ? d : null); });
  });
}

const MAX_TRANSCODES = parseInt(process.env.MAX_TRANSCODES || '2', 10);
const active = new Set();

// Stream a browser-friendly fragmented MP4 (H.264/AAC) of `abs`, starting at `ss` seconds.
function transcode(req, res, abs, ss) {
  if (!tools.ffmpeg) { res.writeHead(501); return res.end('Transcoding not available'); }
  // newest request wins: stop the oldest jobs when over the limit (usually videos skipped past)
  while (active.size >= MAX_TRANSCODES) { const old = active.values().next().value; old.kill('SIGKILL'); active.delete(old); }
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  if (ss > 0) args.push('-ss', String(ss));
  args.push('-i', abs, '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-profile:v', 'high',
    '-vf', "scale='min(1920,iw)':-2,format=yuv420p",
    '-c:a', 'aac', '-b:a', '160k', '-ac', '2',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1');
  const p = spawn('ffmpeg', args);
  active.add(p);
  let err = '';
  p.stderr.on('data', (c) => { if (err.length < 2000) err += c; });
  res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store', 'Accept-Ranges': 'none' });
  p.stdout.pipe(res);
  const stop = () => { if (active.has(p)) { p.kill('SIGKILL'); active.delete(p); } };
  req.on('close', stop);
  res.on('close', stop);
  p.on('close', (code) => {
    active.delete(p);
    if (code && code !== 255 && err && !res.destroyed) log('Transcode error:', path.basename(abs), err.trim().split('\n').pop());
    res.end();
  });
}

module.exports = { tools, readCaptureDates, initCache, heicToJpeg, probeDuration, transcode };
