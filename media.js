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

// ---------- hardware video encoding (Intel Quick Sync via VAAPI) ----------
// HW_ACCEL=auto (default) uses VAAPI when a render device is passed into the container; =none disables it.
const HW_MODE = String(process.env.HW_ACCEL || 'auto').toLowerCase();
const VAAPI_DEVICE = process.env.VAAPI_DEVICE || '/dev/dri/renderD128';
function vaapiUsable() {
  if (HW_MODE === 'none' || HW_MODE === 'off' || !tools.ffmpeg) return false;
  try { fs.accessSync(VAAPI_DEVICE, fs.constants.R_OK | fs.constants.W_OK); return true; } catch { return false; }
}
tools.vaapi = vaapiUsable();
let vaapiFailures = 0;   // after repeated failures, stop trying hardware for this run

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
// Tries Intel hardware encoding first when available, and quietly falls back to software.
function ffmpegArgs(abs, ss, hw) {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  if (hw) args.push('-hwaccel', 'vaapi', '-hwaccel_device', VAAPI_DEVICE, '-hwaccel_output_format', 'vaapi');
  if (ss > 0) args.push('-ss', String(ss));
  args.push('-i', abs, '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn');
  if (hw) {
    args.push('-vf', 'scale_vaapi=w=1920:h=1080:force_original_aspect_ratio=decrease:format=nv12',
      '-c:v', 'h264_vaapi', '-qp', '24');
  } else {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-profile:v', 'high',
      '-vf', "scale='min(1920,iw)':-2,format=yuv420p");
  }
  args.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1');
  return args;
}

function transcode(req, res, abs, ss) {
  if (!tools.ffmpeg) { res.writeHead(501); return res.end('Transcoding not available'); }
  // newest request wins: stop the oldest jobs when over the limit (usually videos skipped past)
  while (active.size >= MAX_TRANSCODES) { const old = active.values().next().value; old.kill('SIGKILL'); active.delete(old); }
  let closed = false;
  const onClose = () => { closed = true; };
  req.on('close', onClose);

  const run = (hw) => {
    const p = spawn('ffmpeg', ffmpegArgs(abs, ss, hw));
    active.add(p);
    let err = '', started = false;
    p.stderr.on('data', (c) => { if (err.length < 2000) err += c; });
    p.stdout.on('data', (chunk) => {
      if (!started) {
        started = true;
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store', 'Accept-Ranges': 'none' });
      }
      if (!res.write(chunk)) { p.stdout.pause(); res.once('drain', () => p.stdout.resume()); }
    });
    const stop = () => { if (active.has(p)) { p.kill('SIGKILL'); active.delete(p); } };
    req.on('close', stop);
    res.on('close', stop);
    p.on('close', (code) => {
      active.delete(p);
      if (!started && hw && !closed) {   // hardware path failed before producing anything: retry in software
        vaapiFailures += 1;
        if (vaapiFailures >= 3) { tools.vaapi = false; log('Hardware video encoding disabled after repeated failures'); }
        log('Hardware encode failed, using software:', path.basename(abs), err.trim().split('\n').pop());
        return run(false);
      }
      if (hw && started) vaapiFailures = 0;
      if (!started && !res.headersSent) { res.writeHead(500); }
      if (code && code !== 255 && err && !closed) log('Transcode error:', path.basename(abs), err.trim().split('\n').pop());
      res.end();
    });
  };
  run(tools.vaapi);
}

// ---------- converting to a file (background pre-conversion) ----------
// Writes a seekable H.264/AAC MP4 (moov at the front). Low CPU priority; hardware first when available.
function videoCodec(abs) {
  return new Promise((resolve) => {
    if (!tools.ffprobe) return resolve(null);
    const p = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'csv=p=0', abs]);
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    p.on('error', () => resolve(null));
    p.on('close', () => resolve(out.trim().split('\n')[0] || ''));
  });
}
function convertFile(abs, out) {
  const run = (hw) => new Promise((resolve, reject) => {
    const args = ffmpegArgs(abs, 0, hw);
    // file output instead of a live stream: normal MP4 with the index at the front so it seeks instantly
    const i = args.indexOf('-movflags');
    args.splice(i, args.length - i, '-movflags', '+faststart', '-f', 'mp4', '-y', out);
    const p = spawn('nice', ['-n', '15', 'ffmpeg', ...args]);
    let err = '';
    p.stderr.on('data', (c) => { if (err.length < 4000) err += c; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim().split('\n').pop() || `ffmpeg exit ${code}`))));
  });
  if (!tools.vaapi) return run(false);
  return run(true).catch(async (e) => {
    log('Hardware conversion failed, using software:', path.basename(abs), e.message);
    await fsp.unlink(out).catch(() => {});
    return run(false);
  });
}

// ---------- clips: cut part of a video into a new file ----------
// exact: re-encode to H.264/AAC MP4, frame-accurate, can rotate. fast: copy the streams, starts at the keyframe
// before `start`, keeps the original codecs (and container where possible). Returns { kill, done: Promise }.
const ROTATE_VF = { 90: 'transpose=1', 180: 'hflip,vflip', 270: 'transpose=2' };
function cutClip(abs, out, { start, end, exact, rotate, onProgress }) {
  const dur = Math.max(0.1, end - start);
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-progress', 'pipe:1', '-nostats',
    '-ss', start.toFixed(3), '-i', abs, '-t', dur.toFixed(3), '-map', '0:v:0', '-map', '0:a:0?'];
  if (exact) {
    if (ROTATE_VF[rotate]) args.push('-vf', ROTATE_VF[rotate]);
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-profile:v', 'high',
      '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-f', 'mp4');
  } else {
    args.push('-c', 'copy', '-avoid_negative_ts', 'make_zero');
    if (/\.(mp4|m4v|mov)$/i.test(out)) args.push('-movflags', '+faststart');
  }
  args.push('-y', out);
  const p = spawn('nice', ['-n', '10', 'ffmpeg', ...args]);
  let err = '', buf = '';
  p.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
      if (m && onProgress) onProgress(Math.min(0.99, Number(m[1]) / 1e6 / dur));
    }
  });
  p.stderr.on('data', (c) => { if (err.length < 4000) err += c; });
  const done = new Promise((resolve, reject) => {
    p.on('error', reject);
    p.on('close', (code, sig) => {
      if (code === 0) return resolve();
      reject(new Error(sig ? 'Cancelled' : (err.trim().split('\n').pop() || `ffmpeg exit ${code}`)));
    });
  });
  return { kill: () => { try { p.kill('SIGKILL'); } catch {} }, done };
}

// ---------- details (for the info panel) ----------
function readDetails(abs) {
  return new Promise((resolve) => {
    if (!tools.exiftool) return resolve({});
    const p = spawn('exiftool', ['-j', '-n', '-fast', '-charset', 'filename=utf8',
      '-DateTimeOriginal', '-CreateDate', '-Make', '-Model', '-LensModel', '-ExposureTime', '-FNumber', '-ISO',
      '-FocalLength', '-ImageWidth', '-ImageHeight', '-Rotation', '-GPSLatitude', '-GPSLongitude', '-Duration',
      '-VideoFrameRate', '-CompressorID', '-VideoCodec', abs]);
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    p.on('error', () => resolve({}));
    p.on('close', () => { try { resolve(JSON.parse(out)[0] || {}); } catch { resolve({}); } });
  });
}

module.exports = { tools, readCaptureDates, initCache, heicToJpeg, probeDuration, transcode, readDetails, videoCodec, convertFile, cutClip };
