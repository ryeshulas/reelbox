'use strict';
// Background pre-conversion of videos browsers can't play (HEVC, AVI, WMV, MPEG-4 Part 2, ...).
// Converted copies are kept in /config/cache/video and served instead of converting while you watch.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const media = require('./media');

function log(...a) { console.log(new Date().toISOString(), ...a); }

const PLAYABLE = new Set(['h264', 'vp8', 'vp9', 'av1']);   // codecs every current browser decodes
const CAP_BYTES = parseFloat(process.env.CONVERT_CACHE_GB || '100') * 1024 ** 3;

let dir = null, codecFile = null;
let codecs = new Map();     // key(size|mtime|abs) -> codec name
let ready = new Set();      // converted file keys present on disk
let running = false, current = null, lastError = null, doneCount = 0, cacheBytes = 0, stopReason = null;
let hooks = { videos: () => [], schedule: () => 'night', onReady: () => {} };

const keyOf = (f) => crypto.createHash('sha1').update(`${f.abs}|${f.size}|${f.m}`).digest('hex');
const outPath = (key) => path.join(dir, key + '.mp4');

async function init(configDir, h) {
  hooks = { ...hooks, ...h };
  dir = path.join(configDir, 'cache', 'video');
  codecFile = path.join(configDir, 'cache', 'codecs.json');
  await fsp.mkdir(dir, { recursive: true });
  try { codecs = new Map(Object.entries(JSON.parse(await fsp.readFile(codecFile, 'utf8')))); } catch {}
  await refreshReady();
  setInterval(() => loop().catch(() => {}), 60 * 1000).unref();
}
async function refreshReady() {
  ready = new Set(); cacheBytes = 0;
  for (const n of await fsp.readdir(dir).catch(() => [])) {
    if (n.includes('.tmp')) { fsp.unlink(path.join(dir, n)).catch(() => {}); continue; }   // leftovers from an interrupted run
    if (!n.endsWith('.mp4')) continue;
    ready.add(n.slice(0, -4));
    try { cacheBytes += (await fsp.stat(path.join(dir, n))).size; } catch {}
  }
}
async function saveCodecs() {
  await fsp.writeFile(codecFile + '.tmp', JSON.stringify(Object.fromEntries(codecs)));
  await fsp.rename(codecFile + '.tmp', codecFile);
}

// Is there a converted copy for this file? Returns its path or null.
function readyPath(f) { const k = keyOf(f); return ready.has(k) ? outPath(k) : null; }

function inWindow() {
  const s = hooks.schedule();
  if (s === 'off') return false;
  if (s === 'always') return true;
  const h = new Date().getHours();   // 'night': 1 am to 6 am, container time zone
  return h >= 1 && h < 6;
}

async function needsConversion(f) {
  if (f.x) return true;
  const k = keyOf(f);
  let c = codecs.get(k);
  if (c === undefined) { c = (await media.videoCodec(f.abs)) || ''; codecs.set(k, c); }
  const name = c.split(',')[0];
  return !!name && (!PLAYABLE.has(name) || /10le|12le|422|444/.test(c));   // 10-bit / 4:2:2 H.264 won't play either
}

async function loop() {
  if (running || !dir || !media.tools.ffmpeg) return;
  running = true; stopReason = null;
  let probed = 0;
  try {
    for (const f of hooks.videos()) {
      if (!inWindow()) { stopReason = 'outside schedule'; break; }
      if (ready.has(keyOf(f))) continue;
      const before = codecs.size;
      if (!(await needsConversion(f))) { if (codecs.size > before && ++probed % 200 === 0) await saveCodecs(); continue; }
      if (cacheBytes >= CAP_BYTES) { stopReason = 'cache full'; break; }
      const key = keyOf(f), tmp = path.join(dir, `${key}.tmp.mp4`);
      current = path.basename(f.abs);
      const t0 = Date.now();
      try {
        await media.convertFile(f.abs, tmp);
        await fsp.rename(tmp, outPath(key));
        ready.add(key); doneCount += 1;
        try { cacheBytes += (await fsp.stat(outPath(key))).size; } catch {}
        log(`Converted ${current} in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
        hooks.onReady(f.id);
      } catch (e) {
        lastError = `${current}: ${e.message}`; log('Conversion failed:', lastError);
        await fsp.unlink(tmp).catch(() => {});
        codecs.set(keyOf(f), 'failed');   // don't retry the same file every minute
      }
      current = null;
    }
  } finally {
    running = false; current = null;
    await saveCodecs().catch(() => {});
  }
}

function status() {
  const vids = hooks.videos();
  let known = 0, pending = 0, unknown = 0;
  for (const f of vids) {
    const k = keyOf(f);
    if (ready.has(k)) continue;
    const c = f.x ? 'x' : codecs.get(k);
    if (c === undefined) unknown += 1;
    else if (c === 'x' || c === 'failed' || (c && (!PLAYABLE.has(c.split(',')[0]) || /10le|12le|422|444/.test(c)))) { if (c !== 'failed') pending += 1; }
    else known += 1;
  }
  return {
    schedule: hooks.schedule(), running, current, converted: ready.size, convertedThisRun: doneCount, pending, unchecked: unknown,
    cacheGB: +(cacheBytes / 1024 ** 3).toFixed(2), capGB: +(CAP_BYTES / 1024 ** 3).toFixed(0), hw: !!media.tools.vaapi, lastError, stopReason,
  };
}

module.exports = { init, readyPath, loop, status };
