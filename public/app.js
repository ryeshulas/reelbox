'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const video = $('video'), image = $('image'), preload = $('preload');

  // ---------- state ----------
  let config = null;       // public player config (timings, display, pinRequired)
  let items = [];          // library for the current mode
  let libVersion = -1;
  let libScanning = false;
  let mode = 'public';     // 'public' | 'private'
  let authToken = null;    // PIN session token, kept in memory only (reload = locked)
  let queue = [];          // play order (grows as we go; earlier entries = history)
  let qi = -1;
  let cur = null;
  let hold = false;        // auto-advance paused
  let timer = null;        // { kind: 'image'|'after', total, remaining, started }
  let seq = 0;             // guards stale async callbacks
  let started = false;
  let playMode = 'folders';   // 'folders' (one random folder at a time, by date) | 'shuffle'
  let folderBag = [];
  // −/+ adjustments on top of the Settings defaults (this page session only)
  let imageAdj = 0, videoAdj = 0;
  const imageSecs = () => Math.max(1, config.imageDuration + imageAdj);
  const videoSecs = () => Math.max(0, (Number(config.videoDelay) || 0) + videoAdj);          // folders not yet played this round
  let autoMuted = false;   // muted only because the browser blocked sound before any interaction
  let muted = false;
  try { muted = localStorage.getItem('reelbox.muted') === '1'; } catch {}

  let favs = new Set();
  let rawItems = [];
  let scope = null;         // folder path playback stays inside ('' = top level), or null for anywhere
  let stayInside = false;
  let scopeAuto = false;     // scope set by ▶ in 'Any folder' mode: lasts until that folder tree has played once
  try { stayInside = localStorage.getItem('reelbox.stayInside') === '1'; } catch {}
  let typeFilter = 'both';  // this session only: both | images | videos (never saved)        // library as received, before Live Photo / burst filtering     // favourite ids in the current library
  let tc = null;            // { offset, duration } while the current video is a server-transcoded stream
  let target = null;        // index being faded to (fade transition in progress)
  const withParams = (u, q) => u + (u.includes('?') ? '&' : '?') + q;
  const mediaUrl = (it) => it.local || 'media/' + it.id + (it.s === 'prv' && authToken ? '?t=' + encodeURIComponent(authToken) : '');

  // ---------- utils ----------
  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  let toastTimer;
  let toastLockUntil = 0;   // an Undo message stays up until it times out or is used
  function toast(msg, ms = 2500) {
    if (Date.now() < toastLockUntil) return;
    const t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }
  let iconTimer;
  function flash(symbol) {
    const c = $('centerIcon'); c.textContent = symbol; c.classList.add('show');
    clearTimeout(iconTimer); iconTimer = setTimeout(() => c.classList.remove('show'), 350);
  }
  async function api(path, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (authToken) headers['X-Reelbox-Token'] = authToken;
    const r = await fetch(path, { ...opts, headers });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(j.error || r.statusText); e.status = r.status; throw e; }
    return j;
  }
  function fmt(sec) {
    if (!Number.isFinite(sec) || sec < 0) sec = 0;
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  }

  // ---------- PIN ----------
  let pinResolve = null;
  function askPin(title) {
    if (config && !config.pinRequired) {
      return api('api/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
        .then((r) => r.token).catch(() => null);
    }
    $('pinTitle').textContent = title || 'Enter PIN';
    $('pinErr').textContent = '';
    $('pinInput').value = '';
    $('pinModal').hidden = false;
    setTimeout(() => $('pinInput').focus(), 30);
    return new Promise((resolve) => { pinResolve = resolve; });
  }
  function closePin(result) {
    $('pinModal').hidden = true;
    $('pinInput').blur();
    const r = pinResolve; pinResolve = null;
    if (r) r(result);
  }
  $('pinForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pin = $('pinInput').value;
    if (!pin) return;
    try {
      const r = await fetch('api/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.token) closePin(j.token);
      else { $('pinErr').textContent = j.error || 'Wrong PIN'; $('pinInput').value = ''; $('pinInput').focus(); }
    } catch { $('pinErr').textContent = 'Cannot reach server'; }
  });
  $('pinCancel').onclick = () => closePin(null);
  $('pinModal').addEventListener('pointerdown', (e) => { if (e.target.id === 'pinModal') closePin(null); });

  async function dropToken() {
    if (!authToken) return;
    const t = authToken; authToken = null;
    fetch('api/lock', { method: 'POST', headers: { 'X-Reelbox-Token': t } }).catch(() => {});
  }

  // Hidden zone in the control bar: enter / leave private mode
  $('secretZone').addEventListener('click', async (e) => {
    e.stopPropagation();
    if (mode === 'private') { await enterPublic(); return; }
    if (!authToken) {
      const t = await askPin('Enter PIN');
      if (!t) return;
      authToken = t;
    }
    mode = 'private';
    await switchLibrary();
    flash('🔓');
  });
  // Auto-lock: back to public after a period without interaction
  let lastActivity = Date.now();
  ['pointerdown', 'keydown', 'wheel'].forEach((ev) => document.addEventListener(ev, () => { lastActivity = Date.now(); }, { passive: true, capture: true }));
  setInterval(() => {
    const mins = config && config.privateIdleMinutes;
    if (mode === 'private' && mins > 0 && $('settings').hidden && Date.now() - lastActivity > mins * 60000) {
      enterPublic().then(() => toast(`Locked after ${mins} min without activity`, 3000));
    }
  }, 15000);

  async function enterPublic() {
    mode = 'public';
    if ($('settings').hidden) await dropToken();
    await switchLibrary();
    flash('🔒');
  }

  // ---------- preparing the library: Live Photos and burst shots ----------
  function prepareItems(raw) {
    const byId = new Map(raw.map((it) => [it.id, it]));
    const ids = new Set(byId.keys());
    // a Live Photo clip usually has no date of its own: give it its photo's date taken so it sorts in place
    let list = raw.map((it) => (it.lp && !it.c && byId.get(it.lp) && byId.get(it.lp).c ? { ...it, c: byId.get(it.lp).c } : it));
    // Live Photos: photos-only shows the still, videos-only leaves the clips out (they're photos really)
    const live = typeFilter === 'images' ? 'still' : typeFilter === 'videos' ? 'still' : config.liveMode;
    if (live === 'motion') list = list.filter((it) => !(it.lv && ids.has(it.lv)));   // play the clip instead of the still
    else if (live === 'still') list = list.filter((it) => !(it.lp && ids.has(it.lp)));   // drop the clip
    if (typeFilter === 'images') list = list.filter((it) => it.t === 'i');
    else if (typeFilter === 'videos') list = list.filter((it) => it.t === 'v');
    const gap = Number(config.burstSeconds) || 0;
    if (gap > 0) {
      // photos taken within `gap` seconds of the previous photo in the same folder belong to one burst: keep the first
      const byFolder = new Map();
      for (const it of list) if (it.t === 'i' && it.c) { const k = it.s + '|' + (it.d || ''); (byFolder.get(k) || byFolder.set(k, []).get(k)).push(it); }
      const drop = new Set();
      for (const arr of byFolder.values()) {
        arr.sort((a, b) => a.c - b.c);
        for (let i = 1; i < arr.length; i++) if (arr[i].c - arr[i - 1].c <= gap && !favs.has(arr[i].id)) drop.add(arr[i].id);
      }
      if (drop.size) list = list.filter((it) => !drop.has(it.id));
    }
    return list;
  }

  // ---------- queue ----------
  function folderOf(it) { return it.d || ''; }
  // capture date (photo/video metadata) when known and enabled, else the file's modified date
  function dateOf(it) { return config.dateSource !== 'file' && it.c ? it.c * 1000 : it.m; }
  function sortByDate(list) {
    const dir = config.folderOrder === 'newest' ? -1 : 1;
    return list.slice().sort((a, b) => (dateOf(a) - dateOf(b)) * dir || a.n.localeCompare(b.n, undefined, { numeric: true }));
  }
  function itemsInFolder(f) { return sortByDate(items.filter((it) => folderOf(it) === f)); }
  // Inside the chosen folder (itself or any subfolder) when playback is staying inside one
  const inScope = (it) => scope === null || scope === '' || folderOf(it) === scope || folderOf(it).startsWith(scope + '/');
  const scoped = () => (scope === null ? items : items.filter(inScope));
  function pickFolder(avoid) {
    if (!folderBag.length) {
      if (scopeAuto && scope !== null) setScope(null, true);   // the chosen folder tree is done: move on anywhere
      folderBag = shuffle([...new Set(scoped().map(folderOf))]);
    }
    if (folderBag.length > 1 && folderBag[folderBag.length - 1] === avoid) folderBag.unshift(folderBag.pop());
    return folderBag.pop();
  }
  // Append the next batch to the play queue
  function extendQueue() {
    if (!items.length) return;
    const last = queue[queue.length - 1];
    if (playMode === 'folders') {
      const f = pickFolder(last ? folderOf(last) : null);
      queue = queue.concat(itemsInFolder(f));
      return;
    }
    const batch = shuffle(scoped());
    if (last && batch.length > 1 && batch[0].id === last.id) batch.push(batch.shift());
    queue = queue.concat(batch);
  }
  // Keep history up to the current item, then queue what comes next. In folder
  // mode, finish the current folder (in date order) before moving on.
  function rebuildAhead() {
    queue = qi >= 0 ? queue.slice(0, qi + 1) : [];
    if (playMode === 'folders' && cur) {
      const f = folderOf(cur);
      const list = itemsInFolder(f);
      const at = list.findIndex((it) => it.id === cur.id);
      if (at >= 0) {
        queue = queue.concat(list.slice(at + 1));
        folderBag = folderBag.filter((x) => x !== f);
        if (at + 1 < list.length) return;
      }
    }
    extendQueue();
  }
  function setPlayMode(m) {
    playMode = m;
    folderBag = [];
    rebuildAhead();
    updateButtons(); updateInfo();
    toast(m === 'folders' ? 'Playing folder by folder, by date' : 'Playing everything at random', 1800);
  }

  // ---------- playback ----------
  function stopVideo() {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
  function clearStage() {
    seq++; cur = null; timer = null; qi = -1; queue = [];
    stopVideo(); video.hidden = true;
    image.hidden = true; image.removeAttribute('src');
    $('infoName').textContent = ''; $('infoPos').textContent = '';
    $('emptyMsg').hidden = items.length > 0;
    updateButtons();
  }

  // Fade out, then switch (when the fade transition is on)
  let fadeTimer = null;
  function show(i, instant) {
    if (!items.length && !queue[i]) { clearStage(); return; }
    if (i < 0) return;
    clearTimeout(fadeTimer);
    if (config.transition === 'fade' && cur && !instant) {
      target = i; timer = null;
      stage.classList.add('fading');
      fadeTimer = setTimeout(() => { target = null; showNow(i); stage.classList.remove('fading'); }, 220);
      return;
    }
    target = null; stage.classList.remove('fading');
    showNow(i);
  }
  function showNow(i) {
    while (i >= queue.length) extendQueue();
    $('emptyMsg').hidden = true;
    if (clip) closeClip();
    if (repeatOne && queue[i] !== cur) repeatOne = false;   // repeat is for one video: moving on ends it
    qi = i; cur = queue[i]; timer = null; tc = null;
    if (!cur.local && dropHoldBefore !== null) { const h = dropHoldBefore; dropHoldBefore = null; if (hold !== h) setHold(h); }
    setTimeout(saveResume, 0);
    if (detailsOn) renderDetails();
    rot = 0;
    image.classList.remove('kb');
    resetZoom(true);
    const my = ++seq;
    updateInfo();

    if (cur.t === 'v') {
      image.hidden = true; image.removeAttribute('src');
      video.hidden = false;
      video.loop = hold || repeatOne;
      video.muted = muted || autoMuted;
      video.poster = cur.lp ? mediaUrl({ id: cur.lp, s: cur.s }) : '';   // Live Photo: show the still while the clip loads
      if (cur.cv) playSrc(withParams(mediaUrl(cur), 'cv=1'), my);   // converted ahead of time: plays and seeks like any file
      else if (cur.x) startTranscode(0, my);   // a format browsers can't play at all
      else playSrc(mediaUrl(cur), my);
      castCurrent();
    } else {
      stopVideo(); video.hidden = true;
      image.hidden = false;
      image.onload = () => { if (my === seq) { startTimer('image', imageSecs()); startKenBurns(); } };
      image.onerror = () => { if (my === seq) skipBroken(); };
      image.src = mediaUrl(cur);
      castCurrent();
    }
    preloadNext();
    updateButtons();
  }

  function playSrc(src, my) {
    video.src = src;
    video.defaultPlaybackRate = video.playbackRate = speed;
    if (casting()) video.muted = true;   // the TV plays the sound
    const p = video.play();
    if (p) p.catch((err) => {
      if (my !== seq) return;
      if (err.name === 'NotAllowedError') {
        // Autoplay with sound needs a user interaction first: play muted until then
        if (!autoMuted) toast('Tap anywhere for sound', 4000);
        autoMuted = true;
        video.muted = true;
        video.play().catch(() => {});
        updateButtons();
      }
    });
  }

  // ---- videos the browser can't decode: stream a converted copy from the server ----
  async function startTranscode(at, my) {
    if (!config.tools || !config.tools.transcode) { skipBroken(); return; }
    if (!tc) {
      const r = await api('api/probe?id=' + encodeURIComponent(cur.id)).catch(() => ({}));
      if (my !== seq) return;
      tc = { offset: 0, duration: r.duration || 0 };
      if (!at) toast('Converting this video for your browser…', 2500);
    }
    tc.offset = at;
    playSrc(withParams(mediaUrl(cur), 'tc=1&ss=' + at.toFixed(2)), my);
    castCurrent();
  }
  const vTime = () => (tc ? tc.offset : 0) + (video.currentTime || 0);
  function vDur() { if (tc) return tc.duration || 0; const d = video.duration; return Number.isFinite(d) ? d : 0; }
  let tcSeekTimer = null;
  function seekVideo(t) {
    if (!tc) { video.currentTime = t; return; }
    clearTimeout(tcSeekTimer);   // restarting the conversion is costly: wait until dragging settles
    tcSeekTimer = setTimeout(() => startTranscode(Math.max(0, t), seq), 250);
  }

  // ---- Ken Burns: slow pan-and-zoom on photos ----
  function startKenBurns() {
    if (!config.kenBurns || zoom.s !== 1 || rot) return;
    const sBig = 1.15, dx = (Math.random() * 6 - 3).toFixed(2), dy = (Math.random() * 6 - 3).toFixed(2);
    const big = `translate(${((1 - sBig) * 50 + +dx).toFixed(2)}%, ${((1 - sBig) * 50 + +dy).toFixed(2)}%) scale(${sBig})`;
    const small = 'translate(0%, 0%) scale(1)';
    const zoomIn = Math.random() < 0.5;
    image.style.setProperty('--kb-from', zoomIn ? small : big);
    image.style.setProperty('--kb-to', zoomIn ? big : small);
    image.style.setProperty('--kbdur', (imageSecs() + 0.5) + 's');
    image.classList.remove('kb'); void image.offsetWidth; image.classList.add('kb');
  }

  function skipBroken() {
    if (cur && cur.local) { toast(`This browser can't show ${cur.file.name}`, 3000); return; }
    toast('Could not play ' + (cur ? cur.n.split('/').pop() : 'file') + ' — skipping');
    const my = seq;
    setTimeout(() => { if (my === seq) next(); }, 1200);
  }
  function preloadNext() {
    const n = queue[qi + 1];
    if (n && n.t === 'i') preload.src = mediaUrl(n);
  }
  function startTimer(kind, seconds) {
    const total = Math.max(0, seconds) * 1000;
    timer = { kind, total, remaining: total };
  }

  function next() { const i = (target ?? qi) + 1; if (items.length || queue[i]) show(i); }

  // Skip the rest of this folder and jump to another random folder
  function nextFolder() {
    if (!items.length || playMode !== 'folders') return;
    const here = cur ? folderOf(cur) : null;
    queue = qi >= 0 ? queue.slice(0, qi + 1) : [];
    folderBag = folderBag.filter((f) => f !== here);
    extendQueue();
    show(qi + 1);
    flash('⏭');
  }

  // −/+ : change the wait for what is showing now (image display time, or the pause after a video)
  function adjustTime(delta) {
    const isVideo = cur && cur.t === 'v';
    if (isVideo) {
      const before = videoSecs();
      videoAdj = Math.round((videoAdj + delta) * 2) / 2;
      const after = videoSecs();
      if (timer && timer.kind === 'after') { timer.total += (after - before) * 1000; timer.remaining += (after - before) * 1000; }
    } else {
      const before = imageSecs();
      imageAdj = Math.round((imageAdj + delta) * 2) / 2;
      const after = imageSecs();
      if (timer && timer.kind === 'image') { timer.total += (after - before) * 1000; timer.remaining += (after - before) * 1000; }
    }
    if (timer && timer.remaining <= 0) timer.remaining = 1;
    updateTimeLabel();
  }
  function updateTimeLabel() {
    const isVideo = cur && cur.t === 'v';
    const v = isVideo ? videoSecs() : imageSecs();
    const adj = isVideo ? videoAdj : imageAdj;
    $('timeVal').textContent = (v % 1 ? v.toFixed(1) : v) + 's';
    $('timeVal').classList.toggle('changed', adj !== 0);
    $('timeAdj').title = isVideo
      ? `Wait after videos: ${v}s (default ${config.videoDelay}s) — − / + to change`
      : `Image display time: ${v}s (default ${config.imageDuration}s) — − / + to change`;
  }
  function prev() {
    const at = target ?? qi;
    if (at > 0) show(at - 1);
    else { replay(); toast('Start of history'); }
  }
  function replay() {
    if (!cur) return;
    if (cur.t === 'v') {
      timer = null;
      if (tc) startTranscode(0, seq);
      else { video.currentTime = 0; video.play().catch(() => {}); }
      flash('↺');
    } else if (timer) {
      timer.remaining = timer.total; flash('↺');
    }
    updateButtons();
  }
  function togglePlay() {
    if (!cur) return;
    if (cur.t === 'v') {
      if (timer && timer.kind === 'after') { replay(); return; }
      if (video.paused) { video.play().catch(() => {}); flash('▶'); }
      else { video.pause(); flash('❚❚'); }
    } else {
      setHold(!hold);
      flash(hold ? '❚❚' : '▶');
    }
    updateButtons();
  }
  function setHold(v) {
    hold = v;
    if (cur && cur.t === 'v') video.loop = hold || repeatOne;
    document.body.classList.toggle('kbpause', hold);
    $('holdBadge').hidden = !hold;
    updateButtons();
  }
  // Repeat this video: loops the current video until pressed again (or you move to another item)
  let repeatOne = false;
  function setRepeat(v) {
    repeatOne = !!v && !!cur && cur.t === 'v';
    if (cur && cur.t === 'v') video.loop = hold || repeatOne;
    if (!repeatOne && cur && cur.t === 'v' && video.ended && !hold) {   // turned off at the very end: carry on as usual
      const d = videoSecs(); if (d <= 0) next(); else startTimer('after', d);
    }
    $('repeatBadge').hidden = !repeatOne;
    updateButtons();
  }
  function setMuted(v) {
    muted = v; video.muted = v;
    try { localStorage.setItem('reelbox.muted', v ? '1' : '0'); } catch {}
    updateButtons();
  }

  video.addEventListener('ended', () => {
    if (repeatOne || hold) { if (tc) replay(); return; }   // a live-converted stream doesn't loop by itself
    const d = videoSecs();
    if (d <= 0) next(); else startTimer('after', d);
    updateButtons();
  });
  // If the browser can't decode a video (common with HEVC/H.265), switch to a converted stream
  video.addEventListener('error', () => {
    if (!video.getAttribute('src')) return;
    if (cur && cur.local) { toast(`This browser can't play ${cur.file.name}`, 3000); const my = seq; setTimeout(() => { if (my === seq && queue[qi + 1]) next(); }, 1500); return; }
    if (cur && cur.t === 'v' && !tc && config.tools && config.tools.transcode) startTranscode(0, seq);   // includes a failed converted copy
    else skipBroken();
  });
  video.addEventListener('loadedmetadata', () => {
    if (cur && cur.t === 'v' && !tc && video.videoWidth === 0 && config.tools && config.tools.transcode) startTranscode(0, seq);
  });
  video.addEventListener('play', updateButtons);
  video.addEventListener('pause', updateButtons);

  // ---------- timeline ----------
  const tl = $('timeline'), tBar = $('tBar'), tFill = $('tFill'), tKnob = $('tKnob');
  let lastLabels = '';
  function timelineState() {
    // returns { elapsed, total, frac, countdown } in seconds
    if (!cur) return { elapsed: 0, total: 0, frac: 0, countdown: false };
    if (timer && timer.kind === 'after') {
      const total = timer.total / 1000, left = Math.max(0, timer.remaining / 1000);
      return { elapsed: vDur(), total: vDur(), frac: total ? left / total : 0, countdown: true, left };
    }
    if (cur.t === 'v') {
      const d = vDur();
      return { elapsed: vTime(), total: d, frac: d ? vTime() / d : 0, countdown: false };
    }
    const total = (timer ? timer.total : imageSecs() * 1000) / 1000;
    const elapsed = timer ? (timer.total - timer.remaining) / 1000 : 0;
    return { elapsed, total, frac: total ? elapsed / total : 0, countdown: false };
  }
  function renderTimeline() {
    const st = timelineState();
    const pct = (Math.max(0, Math.min(1, st.frac)) * 100).toFixed(2) + '%';
    tFill.style.width = pct; tKnob.style.left = pct;
    tl.classList.toggle('countdown', st.countdown);
    const a = st.countdown ? fmt(st.elapsed) : fmt(st.elapsed);
    const b = st.countdown ? `next in ${Math.ceil(st.left)}s` : fmt(st.total);
    const labels = a + '|' + b;
    if (labels !== lastLabels) { $('tElapsed').textContent = a; $('tTotal').textContent = b; lastLabels = labels; }
  }
  // click / drag on the bar to seek (videos) or move the image timer
  let dragging = false;
  function seekTo(clientX) {
    if (!cur) return;
    const r = tBar.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    if (cur.t === 'v' && vDur()) {
      if (timer && timer.kind === 'after') { timer = null; video.play().catch(() => {}); }
      seekVideo(f * vDur());
    } else if (cur.t === 'i' && timer) {
      timer.remaining = timer.total * (1 - f);
    }
  }
  tBar.addEventListener('pointerdown', (e) => { dragging = true; tBar.classList.add('drag'); tBar.setPointerCapture(e.pointerId); seekTo(e.clientX); });
  tBar.addEventListener('pointermove', (e) => { if (dragging) seekTo(e.clientX); });
  const endDrag = () => { dragging = false; tBar.classList.remove('drag'); updateButtons(); };
  tBar.addEventListener('pointerup', endDrag);
  tBar.addEventListener('pointercancel', endDrag);

  // One animation loop drives timers and the timeline
  let lastT = performance.now();
  function frame(t) {
    const dt = t - lastT; lastT = t;
    if (timer && !hold && !sleeping && !document.hidden && !dragging && (zoom.s === 1 || (cur && cur.t === 'v'))) {
      timer.remaining -= dt;
      if (timer.remaining <= 0) { timer = null; next(); }
    }
    renderTimeline();
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ---------- UI updates ----------
  const FOLDER_ICON = '<path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>';
  const SHUFFLE_ICON = '<path d="M17 3l4 4-4 4V8h-2.6l-7 8H4v-2h2.4l7-8H17zm0 10l4 4-4 4v-3h-3.6l-2-2.3 1.4-1.6 1.5 1.9H17zM4 8V6h3.4l2 2.3-1.3 1.6L6.5 8z"/>';
  const HEART_FULL = 'M12 21s-7.5-4.6-9.6-9.3C.9 8.3 3 4.5 6.7 4.5c2 0 3.6 1.1 4.3 2.6h2c.7-1.5 2.3-2.6 4.3-2.6 3.7 0 5.8 3.8 4.3 7.2C19.5 16.4 12 21 12 21z';
  const HEART_LINE = 'M16.5 4.5c-1.8 0-3.5 1-4.5 2.5-1-1.5-2.7-2.5-4.5-2.5C4.4 4.5 2 7 2 10.1c0 4.6 6.6 9 10 11 3.4-2 10-6.4 10-11 0-3.1-2.4-5.6-5.5-5.6zM12 18.6c-3.2-2-8-5.5-8-8.5C4 8.1 5.5 6.5 7.5 6.5c1.5 0 2.9 1 3.4 2.4h2.2c.5-1.4 1.9-2.4 3.4-2.4 2 0 3.5 1.6 3.5 3.6 0 3-4.8 6.5-8 8.5z';
  const PLAY_PATH = 'M7 4v16l13-8z';
  const PAUSE_PATH = 'M7 4h4v16H7zM13 4h4v16h-4z';
  const SOUND_PATH = 'M4 9v6h4l5 5V4L8 9zm12.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4z';
  const MUTE_PATH = 'M4 9v6h4l5 5V4L8 9zm12.6-1.4L15.2 9l2.6 3-2.6 3 1.4 1.4 2.6-3 2.6 3 1.4-1.4-2.6-3 2.6-3-1.4-1.4-2.6 3z';
  function updateButtons() {
    updateTimeLabel();
    $('btnNextFolder').disabled = playMode !== 'folders';
    $('btnCapture').disabled = !(cur && cur.t === 'v' && video.paused);
    $('btnClip').disabled = !(cur && cur.t === 'v' && !cur.local && config.tools && config.tools.clip);
    $('btnRotate').disabled = !cur;
    $('btnDownload').disabled = $('btnFav').disabled = $('btnHide').disabled = !cur || !!cur.local;
    const isFav = !!(cur && favs.has(cur.id));
    $('btnFav').classList.toggle('on', isFav);
    $('icoFav').innerHTML = `<path d="${isFav ? HEART_FULL : HEART_LINE}"/>`;
    let playing;
    if (cur && cur.t === 'v') playing = !video.paused && !(timer && timer.kind === 'after');
    else playing = !hold;
    $('icoMute').innerHTML = `<path d="${muted || autoMuted ? MUTE_PATH : SOUND_PATH}"/>`;
    $('btnHold').classList.toggle('off', hold);
    const isVid = !!(cur && cur.t === 'v');
    if ($('btnRepeat').hidden === isVid) { $('btnRepeat').hidden = !isVid; fitToolbar(); }   // only there while a video shows
    $('btnRepeat').classList.toggle('on', repeatOne);
    $('btnRepeat').title = repeatOne ? 'Repeating this video — press to stop (Y)' : 'Repeat this video (Y)';
    $('repeatBadge').hidden = !repeatOne;
    $('icoMode').innerHTML = playMode === 'shuffle' ? SHUFFLE_ICON : FOLDER_ICON;
    $('btnMode').title = playMode === 'shuffle' ? 'Random order — switch to folder by folder (O)' : 'Folder by folder, by date — switch to random (O)';
    document.body.classList.toggle('paused', !playing);
  }
  function updateInfo() {
    if (!cur) return;
    const parts = cur.n.split('/');
    $('infoName').textContent = parts.pop();
    if (cur.local) { $('infoPos').textContent = 'Dropped from this computer'; return; }
    let pos = parts.join('/');
    if (playMode === 'folders') {
      const list = items.filter((it) => folderOf(it) === folderOf(cur));
      const idx = sortByDate(list).findIndex((it) => it.id === cur.id);
      if (idx >= 0) pos += `${pos ? ' · ' : ''}${idx + 1} of ${list.length}`;
    }
    $('infoPos').textContent = pos;
  }
  function applyDisplay() {
    document.body.classList.toggle('cover', config.fit === 'cover');
    document.body.classList.toggle('noinfo', !config.showInfo);
  }

  // auto-hide controls
  let idleTimer;
  function wake() {
    document.body.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!$('settings').hidden || !$('pinModal').hidden || !$('folderPanel').hidden || document.body.classList.contains('paused')) return wake();
      document.body.classList.add('idle');
    }, 3000);
  }
  ['mousemove', 'pointerdown', 'keydown'].forEach((e) => document.addEventListener(e, wake, { passive: true }));

  // First interaction after a muted autostart turns sound on
  function unlockSound() {
    if (!autoMuted) return false;
    autoMuted = false;
    if (!muted && cur && cur.t === 'v') { video.muted = false; video.play().catch(() => {}); }
    $('toast').hidden = true;
    updateButtons();
    return true;
  }
  let tapConsumed = false;
  document.addEventListener('pointerdown', (e) => {
    tapConsumed = autoMuted && $('stage').contains(e.target);
    unlockSound();
  }, true);
  document.addEventListener('keydown', unlockSound, true);

  // ---------- button usage: which controls get used, and how (reported to the server in batches) ----------
  const phoneLayout = () => matchMedia('(max-width: 700px), (max-height: 500px)').matches;
  const BTN_ACTION = {
    btnReplay: 'replay', btnFolders: 'folders', btnNextFolder: 'nextFolder', btnZoomIn: 'zoomIn', btnZoomOut: 'zoomOut',
    btnZoomReset: 'zoomReset', btnFav: 'fav', btnHide: 'hide', btnRotate: 'rotate', btnDownload: 'download', btnMore: 'more',
    btnClip: 'clip', btnRepeat: 'repeat', btnCapture: 'capture', btnFaster: 'faster', btnSlower: 'slower', btnHold: 'hold', btnMode: 'mode', btnMute: 'mute',
    btnFull: 'full', btnSettings: 'settings', btnMenu: 'menu', mDetails: 'details', mCast: 'cast', mInstall: 'install',
  };
  let usageBuf = {}, usageN = 0;
  function track(action, how) {
    if (!action) return;
    const k = action + '|' + how;
    usageBuf[k] = (usageBuf[k] || 0) + 1;
    if (++usageN >= 25) flushUsage();
  }
  function flushUsage(beacon) {
    if (!usageN) return;
    const body = JSON.stringify({ device: phoneLayout() ? 'phone' : 'desktop', counts: usageBuf });
    usageBuf = {}; usageN = 0;
    try {
      if (beacon && navigator.sendBeacon && navigator.sendBeacon('api/usage', new Blob([body], { type: 'application/json' }))) return;
      return fetch('api/usage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
    } catch {}
  }
  setInterval(() => flushUsage(), 30000);
  addEventListener('pagehide', () => flushUsage(true));
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushUsage(true); });
  // real clicks on the toolbar and the ⋯ menu (buttons pressed from code, e.g. by keys or the Menu, aren't counted here)
  document.addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    // the path is recorded when the click starts, so it still works if the button swapped its icon meanwhile
    const path = e.composedPath();
    const b = path.find((el) => el.tagName === 'BUTTON');
    if (!b) return;
    const inside = (id) => path.some((el) => el.id === id);
    if (inside('controls')) track(BTN_ACTION[b.id], 'toolbar');
    else if (inside('moreMenu')) track(BTN_ACTION[b.id] || (inside('speedBtns') ? 'speed' : inside('typeBtns') ? 'type' : null), 'more');
  });

  // ---------- drag & drop: show files from this computer (played straight from the computer, nothing is uploaded) ----------
  const DROP_IMG = /\.(jpe?g|png|gif|webp|avif|bmp|svg|heic|heif)$/i, DROP_VID = /\.(mp4|m4v|mov|webm|mkv|ogv|avi)$/i;
  let dragDepth = 0, dropHoldBefore = null;   // auto-advance setting from before the drop, restored once you leave the dropped files
  const hasFiles = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
  document.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; $('dropZone').hidden = false; });
  document.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  document.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; if (--dragDepth <= 0) { dragDepth = 0; $('dropZone').hidden = true; } });
  document.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); dragDepth = 0; $('dropZone').hidden = true;
    const files = [...e.dataTransfer.files];
    const dropped = [];
    for (const f of files) {
      const t = (f.type || '').startsWith('video/') || DROP_VID.test(f.name) ? 'v' : (f.type || '').startsWith('image/') || DROP_IMG.test(f.name) ? 'i' : null;
      if (!t) continue;
      dropped.push({ id: 'local:' + Math.random().toString(36).slice(2), local: URL.createObjectURL(f), file: f, t, n: f.name, s: 'local', d: '', m: Math.floor((f.lastModified || 0) / 1000) });
    }
    if (!dropped.length) { toast(files.length ? 'Only photos and videos can be shown' : 'Nothing to show', 2000); return; }
    track('drop', 'drop');
    if (dropHoldBefore === null) dropHoldBefore = hold;
    if (!hold) setHold(true);   // stay on it until you move on
    const at = qi + 1;
    queue.splice(at, 0, ...dropped);
    show(at, true);
    toast(dropped.length === 1 ? `Showing ${dropped[0].n} — next/swipe to go back to your library` : `Showing ${dropped.length} dropped files — next to step through them`, 3000);
  });

  // ---------- input ----------
  $('btnFolders').onclick = openFolders;
  $('btnRotate').onclick = rotate;
  $('btnMore').onclick = () => ($('moreMenu').hidden ? openMore() : closeMore());
  $('mDetails').onclick = toggleDetails;
  $('mCast').onclick = castClick;
  $('mInstall').onclick = installApp;
  document.querySelectorAll('#speedBtns button').forEach((b) => { b.onclick = () => setSpeed(Number(b.dataset.v)); });
  document.querySelectorAll('#typeBtns button').forEach((b) => { b.onclick = () => setTypeFilter(b.dataset.v); });
  $('btnCloseDetails').onclick = () => setDetails(false);
  $('btnFav').onclick = toggleFav;
  $('btnHide').onclick = hideCurrent;
  $('btnDownload').onclick = downloadCurrent;
  $('btnCapture').onclick = captureFrame;
  $('btnReplay').onclick = replay;
  $('btnRepeat').onclick = () => setRepeat(!repeatOne);
  $('btnNextFolder').onclick = nextFolder;
  $('btnSlower').onclick = () => adjustTime(-0.5);
  $('btnFaster').onclick = () => adjustTime(0.5);
  $('btnHold').onclick = () => { setHold(!hold); toast(hold ? 'Auto-advance paused' : 'Auto-advance on', 1200); };
  $('btnMute').onclick = () => setMuted(!muted);
  $('btnMode').onclick = () => setPlayMode(playMode === 'folders' ? 'shuffle' : 'folders');
  $('btnFull').onclick = toggleFullscreen;
  $('btnSettings').onclick = openSettings;

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen?.().catch(() => {});
  }

  // ---------- photos / videos only (this session) ----------
  function setTypeFilter(v) {
    typeFilter = v;
    document.querySelectorAll('#typeBtns button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
    $('typeBadge').hidden = v === 'both';
    $('typeBadge').textContent = v === 'images' ? 'Photos only' : 'Videos only';
    items = prepareItems(rawItems);
    folderBag = [];
    const keep = cur && items.some((it) => it.id === cur.id);
    if (keep) rebuildAhead();
    else { queue = qi >= 0 ? queue.slice(0, qi + 1) : []; extendQueue(); }
    if (!items.length) { clearStage(); $('emptyMsg').textContent = v === 'images' ? 'No photos to show here.' : v === 'videos' ? 'No videos to play here.' : 'Nothing to play yet — open Settings to choose folders.'; }
    else if (!keep) show(qi + 1, true);
    toast(v === 'both' ? 'Playing photos and videos' : v === 'images' ? 'Photos only, until you reload' : 'Videos only, until you reload', 1800);
  }

  // ---------- ⋯ More menu ----------
  const SPEEDS = [0.25, 0.5, 1, 1.25, 1.5, 2];
  let speed = 1;
  function setSpeed(v) {
    speed = v;
    video.defaultPlaybackRate = video.playbackRate = v;
    document.querySelectorAll('#speedBtns button').forEach((b) => b.classList.toggle('on', Number(b.dataset.v) === v));
    toast(`Speed ${v}×`, 900);
  }
  function stepSpeed(dir) {
    const i = SPEEDS.indexOf(speed);
    setSpeed(SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, (i < 0 ? 2 : i) + dir))]);
  }
  function openMore() {
    const m = $('moreMenu'), r = $('btnMore').getBoundingClientRect();
    m.hidden = false;
    m.style.right = Math.round(innerWidth - r.left + 8) + 'px';
    m.style.top = Math.round(Math.max(8, Math.min(innerHeight - m.offsetHeight - 40, r.top + r.height / 2 - m.offsetHeight / 2))) + 'px';
    $('castLabel').textContent = casting() ? 'Stop casting' : 'Cast to TV';
  }
  function closeMore() { $('moreMenu').hidden = true; }
  document.addEventListener('pointerdown', (e) => {
    if (!$('moreMenu').hidden && !$('moreMenu').contains(e.target) && !$('btnMore').contains(e.target)) closeMore();
  });

  // ---------- details display (toggled on/off; follows the item on screen) ----------
  let detailsOn = false;
  const detailsCache = new Map();
  function fmtExifDate(v) {
    const m = /^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d)/.exec(String(v || ''));
    if (!m) return null;
    const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }
  function setDetails(on) {
    detailsOn = on;
    $('details').hidden = !on;
    document.body.classList.toggle('detailsOn', on);
    $('mDetailsLabel').textContent = on ? 'Hide details' : 'Show details';
    $('mDetails').classList.toggle('on', on);
    closeMore();
    if (on) renderDetails();
    // the stage changes size on phones: keep zoom/rotation and the version label in place
    requestAnimationFrame(() => { if (zoom.s > 1 || rot) applyZoom(false); placeVersion(); });
  }
  function toggleDetails() { setDetails(!detailsOn); }
  let detailsSeq = 0;
  async function renderDetails() {
    if (!detailsOn) return;
    const body = $('detailsBody');
    if (!cur) { body.textContent = ''; return; }
    const it = cur, my = ++detailsSeq;
    if (it.local) {   // dropped file: only what the browser knows
      const f = it.file, rows = [['File', f.name], ['Size', `${(f.size / 1048576).toFixed(1)} MB`], ['Type', f.type || '—'],
        ['Modified', f.lastModified ? new Date(f.lastModified).toLocaleString() : '—']];
      if (it.t === 'v' && video.videoWidth) rows.push(['Video', `${video.videoWidth}×${video.videoHeight}, ${fmt(vDur())}`]);
      if (it.t === 'i' && image.naturalWidth) rows.push(['Image', `${image.naturalWidth}×${image.naturalHeight}`]);
      body.innerHTML = '<p class="dnote">Dropped from this computer — not in the library</p>';
      const dl = document.createElement('dl');
      rows.forEach(([k, v]) => { const dt = document.createElement('dt'); dt.textContent = k; const dd = document.createElement('dd'); dd.textContent = v; dl.append(dt, dd); });
      body.appendChild(dl);
      return;
    }
    let d = detailsCache.get(it.id);
    if (!d) {
      body.innerHTML = '<p class="dnote">Loading…</p>';
      try { d = await api('api/details?id=' + encodeURIComponent(it.id)); } catch (e) { if (my === detailsSeq) body.textContent = e.message; return; }
      detailsCache.set(it.id, d);
      if (detailsCache.size > 300) detailsCache.delete(detailsCache.keys().next().value);
    }
    if (my !== detailsSeq || !detailsOn) return;
    const m = d.meta || {}, rows = [];
    const add = (k, v) => { if (v !== null && v !== undefined && v !== '') rows.push([k, String(v)]); };
    add('Name', d.name);
    add('Folder', (d.root === 'private' ? 'Private: ' : '') + (d.path.includes('/') ? d.path.slice(0, d.path.lastIndexOf('/')) : '(top level)'));
    add('Taken', fmtExifDate(m.DateTimeOriginal) || fmtExifDate(m.CreateDate));
    add('File date', new Date(d.modified).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }));
    add('Size', d.size >= 1048576 ? (d.size / 1048576).toFixed(1) + ' MB' : Math.round(d.size / 1024) + ' KB');
    if (m.ImageWidth && m.ImageHeight) add('Dimensions', `${m.ImageWidth} × ${m.ImageHeight}`);
    if (m.Duration) add('Length', fmt(m.Duration));
    if (m.VideoFrameRate) add('Frame rate', Math.round(m.VideoFrameRate * 100) / 100 + ' fps');
    add('Camera', [m.Make, m.Model].filter(Boolean).join(' ').replace(/^(\w+) \1 /i, '$1 '));
    add('Lens', m.LensModel);
    const ex = [];
    if (m.ExposureTime) ex.push(m.ExposureTime >= 1 ? m.ExposureTime + ' s' : '1/' + Math.round(1 / m.ExposureTime) + ' s');
    if (m.FNumber) ex.push('f/' + m.FNumber);
    if (m.ISO) ex.push('ISO ' + m.ISO);
    if (m.FocalLength) ex.push(Math.round(m.FocalLength) + ' mm');
    add('Exposure', ex.join(' · '));
    const lat = Number(m.GPSLatitude), lon = Number(m.GPSLongitude);
    const hasGps = Number.isFinite(lat) && Number.isFinite(lon) && (lat || lon);
    if (hasGps) add('Location', `${lat.toFixed(5)}, ${lon.toFixed(5)}`);
    body.innerHTML = '';
    const dl = document.createElement('dl');
    rows.forEach(([k, v]) => { const dt = document.createElement('dt'); dt.textContent = k; const dd = document.createElement('dd'); dd.textContent = v; dl.append(dt, dd); });
    body.appendChild(dl);
    if (hasGps) {
      const dLat = 0.01, dLon = 0.015;
      const f = document.createElement('iframe');
      f.className = 'map'; f.loading = 'lazy'; f.referrerPolicy = 'no-referrer'; f.title = 'Map';
      f.src = `https://www.openstreetmap.org/export/embed.html?bbox=${lon - dLon},${lat - dLat},${lon + dLon},${lat + dLat}&layer=mapnik&marker=${lat},${lon}`;
      const a = document.createElement('a');
      a.href = `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=16/${lat}/${lon}`; a.target = '_blank'; a.rel = 'noopener';
      a.textContent = 'Open in OpenStreetMap'; a.className = 'mapLink';
      body.append(f, a);
    }
  }
  // opacity slider, remembered on this device
  function setDetailsAlpha(v) {
    $('details').style.setProperty('--dalpha', (v / 100).toFixed(2));
    $('detailsAlpha').value = v;
    try { localStorage.setItem('reelbox.detailsAlpha', String(v)); } catch {}
  }
  { let v = 75; try { v = Number(localStorage.getItem('reelbox.detailsAlpha')) || 75; } catch {} setDetailsAlpha(v); }
  $('detailsAlpha').addEventListener('input', (e) => setDetailsAlpha(Number(e.target.value)));

  // ---------- cast to TV ----------
  // Chromecast: Google Cast SDK (Chrome, page served over HTTPS). AirPlay: Safari's picker (videos only).
  let castCtx = null, castSession = null;
  const casting = () => !!castSession;
  if (window.isSecureContext && /Chrome\//.test(navigator.userAgent) && !/Edg\//.test(navigator.userAgent)) {
    window.__onGCastApiAvailable = (ok) => {
      if (!ok || !window.cast || !cast.framework) return;
      castCtx = cast.framework.CastContext.getInstance();
      castCtx.setOptions({ receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID, autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED });
      castCtx.addEventListener(cast.framework.CastContextEventType.SESSION_STATE_CHANGED, (e) => {
        const S = cast.framework.SessionState;
        if (e.sessionState === S.SESSION_STARTED || e.sessionState === S.SESSION_RESUMED) {
          castSession = castCtx.getCurrentSession(); video.muted = true; toast('Casting to ' + (castSession.getCastDevice().friendlyName || 'TV'), 2000); castCurrent();
        } else if (e.sessionState === S.SESSION_ENDED) {
          castSession = null; video.muted = muted || autoMuted; toast('Stopped casting', 1500);
        }
      });
    };
    const sc = document.createElement('script');
    sc.src = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
    document.head.appendChild(sc);
  }
  const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', heic: 'image/jpeg', heif: 'image/jpeg', avif: 'image/avif',
    mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska' };
  function castCurrent() {
    if (!castSession || !cur || cur.local || !window.chrome || !chrome.cast) return;
    const ext = cur.n.split('.').pop().toLowerCase();
    let rel = mediaUrl(cur), type = MIME[ext] || (cur.t === 'v' ? 'video/mp4' : 'image/jpeg');
    if (cur.t === 'v' && cur.cv && !tc) { rel = withParams(rel, 'cv=1'); type = 'video/mp4'; }
    else if (cur.t === 'v' && (cur.x || tc)) { rel = withParams(rel, 'tc=1&ss=' + (tc ? tc.offset : 0).toFixed(2)); type = 'video/mp4'; }
    const mi = new chrome.cast.media.MediaInfo(new URL(rel, location.href).href, type);
    mi.metadata = new chrome.cast.media.GenericMediaMetadata();
    mi.metadata.title = cur.n.split('/').pop();
    const req = new chrome.cast.media.LoadRequest(mi);
    req.autoplay = true;
    if (cur.t === 'v' && !tc) req.currentTime = video.currentTime || 0;
    castSession.loadMedia(req).catch(() => toast('The TV could not play this item'));
  }
  function castClick() {
    closeMore();
    if (castSession) { castCtx.endCurrentSession(true); return; }
    if (castCtx) { castCtx.requestSession().catch(() => {}); return; }
    if (video.webkitShowPlaybackTargetPicker) {
      if (cur && cur.t === 'v') video.webkitShowPlaybackTargetPicker();
      else toast('AirPlay works while a video is playing');
      return;
    }
    if (video.remote && video.remote.prompt && cur && cur.t === 'v') { video.remote.prompt().catch(() => toast('No cast devices found')); return; }
    toast(window.isSecureContext ? 'Casting needs Chrome (Chromecast) or Safari (AirPlay)' : 'Casting needs Reelbox opened over HTTPS (or Safari for AirPlay)', 4000);
  }

  // ---------- keep the screen on ----------
  // Screen Wake Lock where available (needs HTTPS); otherwise a tiny silent looping video, which keeps
  // most phones awake too. Released when the setting says so, during the night schedule, or when hidden.
  let wakeLock = null, wakeVideo = null, wakeHow = '';
  function wantWake() {
    if (!config || config.wakeMode === 'off' || sleeping || document.hidden) return false;
    if (config.wakeMode === 'minutes') return Date.now() - lastActivity < (config.wakeMinutes || 30) * 60000;
    return true;
  }
  function startWakeVideo() {
    if (!wakeVideo) {
      wakeVideo = document.createElement('video');
      Object.assign(wakeVideo, { muted: true, loop: true, playsInline: true });
      for (const [src, type] of [['keepawake.mp4', 'video/mp4'], ['keepawake.webm', 'video/webm']]) {
        const so = document.createElement('source'); so.src = src; so.type = type; wakeVideo.appendChild(so);
      }
      wakeVideo.setAttribute('playsinline', ''); wakeVideo.setAttribute('muted', '');
      wakeVideo.style.cssText = 'position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:.01;pointer-events:none;z-index:-1';
      document.body.appendChild(wakeVideo);
    }
    if (wakeVideo.paused) wakeVideo.play().then(() => { wakeHow = 'video'; }).catch(() => { wakeHow = ''; });
  }
  function stopWakeVideo() { if (wakeVideo && !wakeVideo.paused) wakeVideo.pause(); if (wakeHow === 'video') wakeHow = ''; }
  async function syncWake() {
    if (wantWake()) {
      if ('wakeLock' in navigator && window.isSecureContext) {
        if (!wakeLock) {
          try {
            wakeLock = await navigator.wakeLock.request('screen'); wakeHow = 'lock'; stopWakeVideo();
            wakeLock.addEventListener('release', () => { wakeLock = null; if (wakeHow === 'lock') wakeHow = ''; });
          } catch { startWakeVideo(); }
        }
      } else startWakeVideo();
    } else {
      if (wakeLock) { const l = wakeLock; wakeLock = null; wakeHow = ''; l.release().catch(() => {}); }
      stopWakeVideo();
    }
  }
  document.addEventListener('visibilitychange', syncWake);
  ['pointerdown', 'keydown'].forEach((ev) => document.addEventListener(ev, () => { if (!wakeLock && !(wakeVideo && !wakeVideo.paused)) syncWake(); }, { passive: true }));
  setInterval(syncWake, 15000);
  function wakeStatusText() {
    if (!config || config.wakeMode === 'off') return 'This device: the screen follows its own timeout.';
    if (wakeHow === 'lock') return 'This device: keeping the screen on.';
    if (wakeHow === 'video') return 'This device: keeping the screen on (fallback method' + (window.isSecureContext ? '' : '; open Reelbox over HTTPS for the more reliable one') + ').';
    return 'This device: waiting for a tap to keep the screen on.';
  }

  // ---------- install as an app ----------
  let installEvt = null;
  const isStandalone = () => matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches || navigator.standalone;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; });
  window.addEventListener('appinstalled', () => { installEvt = null; toast('Reelbox installed', 1800); });
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
  function installApp() {
    closeMore();
    if (isStandalone()) { toast('Reelbox is already running as an app'); return; }
    if (installEvt) { installEvt.prompt(); installEvt = null; return; }
    if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent))) {
      toast('In Safari: tap Share, then “Add to Home Screen”', 5000); return;
    }
    toast(window.isSecureContext ? 'Use your browser menu: “Install app” or “Add to Home screen”' : 'Installing needs Reelbox opened over HTTPS', 5000);
  }

  // ---------- clock and screen-off schedule ----------
  let sleeping = false, wokeUntil = 0, sleepWasPlaying = false;
  const toMins = (hhmm) => { const [h, m] = String(hhmm || '0:0').split(':').map(Number); return h * 60 + m; };
  function inSleepWindow(d) {
    if (!config.sleepEnabled) return false;
    const now = d.getHours() * 60 + d.getMinutes(), a = toMins(config.sleepFrom), b = toMins(config.sleepTo);
    return a === b ? false : a < b ? now >= a && now < b : now >= a || now < b;
  }
  function tickClock() {
    const d = new Date();
    const c = $('clock');
    c.hidden = !config.showClock;
    if (config.showClock) {
      $('clockTime').textContent = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
      $('clockDate').textContent = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    }
    const shouldSleep = inSleepWindow(d) && Date.now() > wokeUntil;
    if (shouldSleep && !sleeping) {
      sleeping = true; sleepWasPlaying = cur && cur.t === 'v' && !video.paused;
      video.pause(); $('sleepScreen').hidden = false; syncWake();
    } else if (!shouldSleep && sleeping) {
      sleeping = false; $('sleepScreen').hidden = true; syncWake();
      if (sleepWasPlaying) video.play().catch(() => {});
    }
  }
  $('sleepScreen').addEventListener('click', () => { wokeUntil = Date.now() + 15 * 60000; tickClock(); toast('Awake for 15 minutes', 1800); });
  setInterval(tickClock, 10000);

  // ---------- labelled menu (phones) ----------
  function sheetSpec() {
    const vPaused = cur && cur.t === 'v' && video.paused;
    return [
      ['Playback', [
        ['btnReplay', 'Restart this item', replay],
        ['btnNextFolder', 'Next random folder', nextFolder, playMode !== 'folders'],
        ['btnHold', hold ? 'Resume auto-advance' : 'Pause auto-advance', () => $('btnHold').click()],
        ['btnRepeat', repeatOne ? 'Stop repeating this video' : 'Repeat this video', () => setRepeat(!repeatOne), !(cur && cur.t === 'v')],
        ['btnMode', playMode === 'folders' ? 'Play in random order' : 'Play folder by folder', () => $('btnMode').click()],
        ['btnMute', muted || autoMuted ? 'Unmute' : 'Mute', () => { if (muted || autoMuted) { unlockSound(); setMuted(false); } else setMuted(true); }],
      ]],
      ['This item', [
        ['btnFav', cur && favs.has(cur.id) ? 'Remove from favourites' : 'Add to favourites', toggleFav, !cur || !!(cur && cur.local)],
        ['btnHide', 'Never show this file', hideCurrent, !cur || !!(cur && cur.local)],
        ['btnRotate', 'Rotate 90°', rotate, !cur],
        ['btnDownload', 'Download', downloadCurrent, !cur || !!(cur && cur.local)],
        ['btnCapture', 'Save paused frame', captureFrame, !vPaused],
        ['btnClip', 'Clip part of this video', openClip, !(cur && cur.t === 'v' && !cur.local && config.tools && config.tools.clip)],
        ['mDetails', detailsOn ? 'Hide details' : 'Show details', toggleDetails, !cur],
      ]],
      ['Screen', [
        ['btnFull', document.fullscreenElement ? 'Exit full screen' : 'Full screen', toggleFullscreen],
        ['mCast', casting() ? 'Stop casting' : 'Cast to TV', castClick],
        ['mInstall', 'Install as app', installApp],
        ['btnSettings', 'Settings', openSettings],
      ]],
    ];
  }
  function seg(label, opts, current, onPick) {
    const row = document.createElement('div'); row.className = 'sheetRow';
    const l = document.createElement('span'); l.textContent = label; row.appendChild(l);
    const g = document.createElement('span'); g.className = 'sheetSeg';
    opts.forEach(([v, t]) => {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = t; b.classList.toggle('on', v === current);
      b.onclick = () => { onPick(v); renderSheet(); };
      g.appendChild(b);
    });
    row.appendChild(g); return row;
  }
  function renderSheet() {
    const body = $('sheetBody'); body.innerHTML = '';
    sheetSpec().forEach(([title, list], si) => {
      const h = document.createElement('h4'); h.textContent = title; body.appendChild(h);
      const grid = document.createElement('div'); grid.className = 'sheetGrid';
      list.forEach(([src, label, fn, disabled]) => {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'sheetBtn'; b.disabled = !!disabled;
        const svg = $(src) && $(src).querySelector('svg');
        if (svg) b.appendChild(svg.cloneNode(true));
        const t = document.createElement('span'); t.textContent = label; b.appendChild(t);
        b.onclick = () => { track(BTN_ACTION[src], 'menu'); closeSheet(); fn(); };
        grid.appendChild(b);
      });
      body.appendChild(grid);
      if (si === 0) {
        // wait time and speed stay open while you adjust them
        const isVideo = cur && cur.t === 'v';
        const row = document.createElement('div'); row.className = 'sheetRow';
        const l = document.createElement('span'); l.textContent = isVideo ? 'Wait after videos' : 'Show each photo for'; row.appendChild(l);
        const g = document.createElement('span'); g.className = 'sheetSeg';
        const minus = document.createElement('button'); minus.type = 'button'; minus.textContent = '−'; minus.onclick = () => { track('slower', 'menu'); adjustTime(-0.5); renderSheet(); };
        const val = document.createElement('b'); val.textContent = $('timeVal').textContent;
        const plus = document.createElement('button'); plus.type = 'button'; plus.textContent = '+'; plus.onclick = () => { track('faster', 'menu'); adjustTime(0.5); renderSheet(); };
        g.append(minus, val, plus); row.appendChild(g); body.appendChild(row);
        body.appendChild(seg('Video speed', SPEEDS.map((v) => [v, v === 0.25 ? '¼×' : v === 0.5 ? '½×' : v === 1.25 ? '1¼×' : v === 1.5 ? '1½×' : v + '×']), speed, (v) => { track('speed', 'menu'); setSpeed(v); }));
      }
      if (si === 2) body.appendChild(seg('Show', [['both', 'Both'], ['images', 'Photos'], ['videos', 'Videos']], typeFilter, (v) => { track('type', 'menu'); setTypeFilter(v); }));
    });
  }
  function openSheet() { $('tip').hidden = true; renderSheet(); $('sheet').hidden = false; }
  function closeSheet() { $('sheet').hidden = true; }
  $('btnMenu').onclick = () => ($('sheet').hidden ? openSheet() : closeSheet());
  $('sheetClose').onclick = closeSheet;
  $('sheet').addEventListener('pointerdown', (e) => { if (e.target.id === 'sheet') closeSheet(); });

  // ---------- press and hold a button to see its name (touch screens) ----------
  let lpTimer = null, lpFired = false, tipTimer = null;
  const LP_SEL = '#controls button, #folderList .playAll';
  function showTip(btn, text) {
    const tip = $('tip'), r = btn.getBoundingClientRect();
    tip.textContent = text; tip.hidden = false;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    const left = r.left - w - 10 >= 6 ? r.left - w - 10 : Math.min(innerWidth - w - 6, r.right + 10);
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(Math.max(6, Math.min(innerHeight - h - 6, r.top + r.height / 2 - h / 2))) + 'px';
    clearTimeout(tipTimer); tipTimer = setTimeout(() => { tip.hidden = true; }, 2500);
    if (navigator.vibrate) navigator.vibrate(10);
  }
  document.addEventListener('pointerdown', (e) => {
    if (!$('tip').hidden && !lpFired) { $('tip').hidden = true; clearTimeout(tipTimer); }   // any other tap clears an old label
    if (e.pointerType === 'mouse') return;
    const btn = e.target.closest(LP_SEL);
    if (!btn) return;
    const text = (btn.getAttribute('title') || '').replace(/\s*\([^)]*\)\s*$/, '');   // drop the keyboard shortcut
    if (!text) return;
    lpFired = false; clearTimeout(lpTimer);
    lpTimer = setTimeout(() => { lpFired = true; showTip(btn, text); }, 450);
  }, true);
  ['pointerup', 'pointercancel'].forEach((ev) => document.addEventListener(ev, () => clearTimeout(lpTimer), true));
  document.addEventListener('pointermove', (e) => { if (e.pointerType !== 'mouse' && Math.abs(e.movementX) + Math.abs(e.movementY) > 8) clearTimeout(lpTimer); }, true);
  // a long press only shows the name; it doesn't also press the button
  document.addEventListener('click', (e) => {
    if (lpFired && e.target.closest(LP_SEL)) { e.stopPropagation(); e.preventDefault(); lpFired = false; }
  }, true);
  $('controls').addEventListener('contextmenu', (e) => e.preventDefault());

  // ---------- favourites / hide ----------
  async function mark(id, body) {
    return api('api/mark', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, ...body }) });
  }
  async function toggleFav() {
    if (!cur) return;
    if (cur.local) { toast("That's a dropped file from this computer — not in the library", 2000); return; }
    const it = cur, on = !favs.has(it.id);
    on ? favs.add(it.id) : favs.delete(it.id);
    updateButtons();
    try { await mark(it.id, { fav: on }); flash(on ? '♥' : '♡'); }
    catch (e) { on ? favs.delete(it.id) : favs.add(it.id); updateButtons(); toast('Could not save: ' + e.message); }
  }
  async function hideCurrent() {
    if (!cur) return;
    if (cur.local) { toast("That's a dropped file from this computer — not in the library", 2000); return; }
    const it = cur;
    try { await mark(it.id, { hidden: true }); } catch (e) { toast('Could not hide: ' + e.message); return; }
    items = items.filter((x) => x.id !== it.id);
    queue = queue.filter((x, j) => j <= qi || x.id !== it.id);
    toastAction(`Hidden ${it.n.split('/').pop()}`, 'Undo', async () => {
      try { await mark(it.id, { hidden: false }); items.push(it); toast('Restored', 1000); } catch {}
    });
    if (items.length) next(); else clearStage();
  }
  function toastAction(msg, label, fn) {
    const t = $('toast'); t.textContent = msg + ' ';
    const b = document.createElement('button'); b.className = 'toastBtn'; b.textContent = label;
    b.onclick = (e) => { e.stopPropagation(); t.hidden = true; toastLockUntil = 0; fn(); };
    t.appendChild(b); t.hidden = false;
    toastLockUntil = Date.now() + 6000;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 6000);
  }

  // ---------- download / frame capture ----------
  function saveUrl(href, filename) {
    const a = document.createElement('a');
    a.href = href; a.download = filename || '';
    document.body.appendChild(a); a.click(); a.remove();
  }
  function downloadCurrent() {
    if (!cur) return;
    if (cur.local) { toast('Already on this computer', 1500); return; }
    const u = mediaUrl(cur);
    saveUrl(u + (u.includes('?') ? '&' : '?') + 'dl=1');
    toast('Downloading ' + cur.n.split('/').pop(), 1500);
  }
  // Save the paused video frame (at full video resolution, with any rotation applied) as a JPEG
  function captureFrame() {
    if (!cur || cur.t !== 'v' || !video.paused || !video.videoWidth) { toast('Pause a video to capture a frame'); return; }
    const vw = video.videoWidth, vh = video.videoHeight, side = rot % 180 !== 0;
    const c = document.createElement('canvas');
    const g = c.getContext('2d');
    const zoomed = zoom.s > 1;
    if (!zoomed) {   // the whole frame at full resolution (rotated if you rotated it)
      c.width = side ? vh : vw; c.height = side ? vw : vh;
      g.translate(c.width / 2, c.height / 2); g.rotate(rot * Math.PI / 180);
      g.drawImage(video, -vw / 2, -vh / 2);
    } else {   // zoomed in: exactly the part you see, at the video's own resolution
      const ew = video.offsetWidth, eh = video.offsetHeight, cs = getComputedStyle(video);
      const k = cs.objectFit === 'cover' ? Math.max(ew / vw, eh / vh) : Math.min(ew / vw, eh / vh);
      const pw = vw * k, ph = vh * k;   // the picture's size inside the player box, before zoom
      const pos = (cs.objectPosition || '50% 50%').split(/\s+/);
      const off = (v, free) => (String(v).endsWith('%') ? (parseFloat(v) / 100) * free : parseFloat(v) || 0);
      const dx = off(pos[0], ew - pw), dy = off(pos[1] ?? '50%', eh - ph);
      const M = new DOMMatrix(cs.transform && cs.transform !== 'none' ? cs.transform : undefined)
        .preMultiplySelf(new DOMMatrix().translateSelf(video.offsetLeft, video.offsetTop));
      const pts = [[dx, dy], [dx + pw, dy], [dx, dy + ph], [dx + pw, dy + ph]].map(([x, y]) => M.transformPoint(new DOMPoint(x, y)));
      const W = stage.clientWidth, H = stage.clientHeight;
      const x0 = Math.max(0, Math.min(...pts.map((q) => q.x))), x1 = Math.min(W, Math.max(...pts.map((q) => q.x)));
      const y0 = Math.max(0, Math.min(...pts.map((q) => q.y))), y1 = Math.min(H, Math.max(...pts.map((q) => q.y)));
      if (x1 - x0 < 2 || y1 - y0 < 2) { toast('Nothing of the video is on screen to capture'); return; }
      // one video pixel per output pixel, but never smaller than the screen and never huge
      let F = Math.max(1, 1 / (k * zoom.s));
      F = Math.min(F, 8192 / Math.max(x1 - x0, y1 - y0));
      c.width = Math.round((x1 - x0) * F); c.height = Math.round((y1 - y0) * F);
      g.imageSmoothingQuality = 'high';
      g.setTransform(F, 0, 0, F, -x0 * F, -y0 * F);
      g.transform(M.a, M.b, M.c, M.d, M.e, M.f);
      g.drawImage(video, dx, dy, pw, ph);
    }
    const t = vTime(), m = Math.floor(t / 60), sec = (t % 60).toFixed(1).padStart(4, '0');
    const base = cur.n.split('/').pop().replace(/\.[^.]+$/, '');
    c.toBlob((blob) => {
      if (!blob) { toast('Could not capture this frame'); return; }
      const u = URL.createObjectURL(blob);
      saveUrl(u, `${base}_${m}m${sec}s${zoomed ? `_zoom${Math.round(zoom.s * 100)}` : ''}.jpg`);
      setTimeout(() => URL.revokeObjectURL(u), 10000);
      toast(zoomed ? `Zoomed snapshot saved (${c.width}×${c.height})` : 'Frame saved', 1500);
    }, 'image/jpeg', 0.95);
  }

  // ---------- clip part of a video: cut on the server, then download it or save it to a NAS folder ----------
  let clip = null;   // { start, end, holdBefore, previewing, job, token }
  const parseTime = (s) => {   // "75", "1:15", "1:15.5", "0:01:15"
    const parts = String(s).trim().split(':').map((x) => Number(x.replace(',', '.')));
    if (!parts.length || parts.some((x) => !Number.isFinite(x) || x < 0)) return null;
    return parts.reduce((t, x) => t * 60 + x, 0);
  };
  const fmtClip = (t) => { const m = Math.floor(t / 60), s = (t - m * 60).toFixed(1); return `${m}:${s.padStart(4, '0')}`; };
  function clipRender() {
    if (!clip) return;
    const d = vDur();
    if (document.activeElement !== $('clipStart')) $('clipStart').value = fmtClip(clip.start);
    if (document.activeElement !== $('clipEnd')) $('clipEnd').value = fmtClip(clip.end);
    const len = clip.end - clip.start;
    $('clipLen').textContent = len > 0 ? `${len.toFixed(1)} s` : 'start must be before end';
    $('clipLen').classList.toggle('bad', !(len > 0.05));
    const band = $('tClip');
    band.hidden = !d;
    if (d) { band.style.left = (100 * clip.start / d) + '%'; band.style.width = Math.max(0.3, 100 * Math.max(0, len) / d) + '%'; }
    const nas = $('clipDest').value === 'nas';
    $('clipFolder').hidden = !nas;
    $('clipFolder').textContent = '📁 ' + (clipFolderLabel() || 'Choose folder…');
    $('clipSave').disabled = !!(clip.job) || !(len > 0.05) || (nas && clipFolder === null);
    $('clipPreview').textContent = clip.previewing ? '■ Stop' : '▶ Preview';
  }
  let clipFolder = null;   // rel path inside the save mount ('' = its top), remembered on this device
  try { const f = localStorage.getItem('reelbox.clipFolder'); if (f !== null) clipFolder = f; } catch {}
  const clipFolderLabel = () => (clipFolder === null ? '' : clipFolder ? clipFolder.split('/').join(' / ') : 'Top of the save folder');
  function openClip() {
    if (!cur || cur.t !== 'v') { toast('Clipping works on videos'); return; }
    if (!config.tools || !config.tools.clip) { toast('Clipping needs ffmpeg in the container'); return; }
    if (cur.local) { toast('Clipping works on library videos, not dropped files', 2500); return; }
    if (clip) return;
    const d = vDur(), t = vTime();
    const start = Math.max(0, Math.min(t, Math.max(0, d - 1)));
    clip = { start, end: d ? Math.min(d, start + 10) : start + 10, holdBefore: hold, previewing: false, job: null, token: null };
    if (!hold) setHold(true);   // stay on this video while clipping
    const base = cur.n.split('/').pop().replace(/\.[^.]+$/, '');
    $('clipName').value = `${base} clip`;
    try { const q = localStorage.getItem('reelbox.clipQuality'); if (q) $('clipQuality').value = q; const dd = localStorage.getItem('reelbox.clipDest'); if (dd) $('clipDest').value = dd; } catch {}
    $('clipMsg').textContent = rot ? `Rotation ${rot}° is applied (Exact only)` : '';
    document.body.classList.add('clipping');
    $('clipBar').hidden = false;
    clipRender();
  }
  function closeClip() {
    if (!clip) return;
    if (clip.job && clip.job.running) fetch(`api/clip/cancel?job=${clip.job.id}`, { method: 'POST', headers: authToken ? { 'X-Reelbox-Token': authToken } : {} }).catch(() => {});
    const token = clip.token, wasHold = clip.holdBefore;
    clip = null;
    $('clipBar').hidden = true; $('tClip').hidden = true; $('folderPick').hidden = true;
    document.body.classList.remove('clipping');
    if (!wasHold) setHold(false);
    if (token && mode === 'public' && authToken === token) dropToken();   // the PIN was only for saving to the NAS
  }
  function setClipPoint(which, t) {
    if (!clip || t === null) return;
    const d = vDur();
    t = Math.max(0, d ? Math.min(d, t) : t);
    clip[which] = t;
    if (which === 'start' && clip.end <= t) clip.end = d ? Math.min(d, t + 10) : t + 10;
    if (which === 'end' && clip.start >= t) clip.start = Math.max(0, t - 10);
    clipRender();
  }
  $('btnClip').onclick = () => (clip ? closeClip() : openClip());
  $('clipCancel').onclick = closeClip;
  $('clipSetStart').onclick = () => setClipPoint('start', vTime());
  $('clipSetEnd').onclick = () => setClipPoint('end', vTime());
  ['clipStart', 'clipEnd'].forEach((id) => {
    const el = $(id), which = id === 'clipStart' ? 'start' : 'end';
    el.addEventListener('change', () => { const t = parseTime(el.value); if (t === null) toast('Use minutes:seconds, e.g. 1:15.5'); setClipPoint(which, t); el.blur(); clipRender(); });
    el.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') el.dispatchEvent(new Event('change')); if (e.key === 'Escape') { el.blur(); clipRender(); } });
  });
  $('clipName').addEventListener('keydown', (e) => e.stopPropagation());
  $('clipQuality').onchange = () => { try { localStorage.setItem('reelbox.clipQuality', $('clipQuality').value); } catch {} clipRender(); };
  $('clipDest').onchange = () => {
    try { localStorage.setItem('reelbox.clipDest', $('clipDest').value); } catch {}
    clipRender();
    if ($('clipDest').value === 'nas' && clipFolder === null) openFolderPick();
  };
  $('clipPreview').onclick = () => {
    if (!clip) return;
    clip.previewing = !clip.previewing;
    if (clip.previewing) { seekVideo(clip.start); video.play().catch(() => {}); } else video.pause();
    clipRender();
  };
  video.addEventListener('timeupdate', () => {
    if (clip && clip.previewing && vTime() >= clip.end) { clip.previewing = false; video.pause(); seekVideo(clip.end); clipRender(); }
  });
  async function clipAuth() {   // saving to the NAS needs the PIN, even in public mode
    if (authToken) return true;
    const t = await askPin('Enter PIN to save to the NAS');
    if (!t) return false;
    authToken = t; if (clip) clip.token = t;
    return true;
  }
  // folder chooser for the save mount
  let fpHere = '';
  async function openFolderPick() {
    if (!(await clipAuth())) { $('clipDest').value = 'device'; clipRender(); return; }
    $('folderPick').hidden = false;
    fpBrowse(clipFolder || '');
  }
  async function fpBrowse(p) {
    fpHere = p;
    const crumb = document.querySelector('#folderPick .fpCrumb'), list = document.querySelector('#folderPick .fpList');
    list.innerHTML = '<li class="msg">Loading…</li>';
    let data;
    try { data = await api(`api/savefolders?path=${encodeURIComponent(p)}`); }
    catch (e) { if (p) return fpBrowse(''); list.innerHTML = ''; const li = document.createElement('li'); li.className = 'msg'; li.textContent = e.message; list.appendChild(li); return; }
    crumb.innerHTML = ''; list.innerHTML = '';
    $('fpUse').disabled = $('fpNew').disabled = !data.writable;
    if (!data.writable) {
      const li = document.createElement('li'); li.className = 'msg';
      li.textContent = data.available
        ? `The save folder ${data.mount} is mounted read-only. Mount it without :ro to save clips there.`
        : `No save folder yet. Mount a NAS folder read-write at ${data.mount} in the stack (for example /volume1/photo:${data.mount}) and redeploy once.`;
      list.appendChild(li); return;
    }
    const parts = p ? p.split('/') : [];
    const mk = (txt, target) => { const a = document.createElement('a'); a.textContent = txt; a.onclick = () => fpBrowse(target); return a; };
    crumb.appendChild(mk('Save folder', ''));
    parts.forEach((part, i) => { crumb.append(' / '); crumb.appendChild(mk(part, parts.slice(0, i + 1).join('/'))); });
    if (data.parent !== null) {
      const li = document.createElement('li'); const o = document.createElement('button'); o.textContent = '⬑ Up'; o.onclick = () => fpBrowse(data.parent); li.appendChild(o); list.appendChild(li);
    }
    data.dirs.forEach((d) => {
      const li = document.createElement('li'); const o = document.createElement('button'); o.textContent = '📁 ' + d.name; o.onclick = () => fpBrowse(d.path); li.appendChild(o); list.appendChild(li);
    });
    if (!data.dirs.length) { const li = document.createElement('li'); li.className = 'msg'; li.textContent = 'No subfolders — this one can be used as is'; list.appendChild(li); }
  }
  $('fpClose').onclick = () => { $('folderPick').hidden = true; if (clipFolder === null) { $('clipDest').value = 'device'; } clipRender(); };
  $('fpUse').onclick = () => {
    clipFolder = fpHere;
    try { localStorage.setItem('reelbox.clipFolder', clipFolder); } catch {}
    $('folderPick').hidden = true; clipRender();
  };
  $('fpNew').onclick = async () => {
    const name = prompt('Name for the new folder');
    if (!name) return;
    try { const r = await api('api/savefolders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: fpHere, name }) }); fpBrowse(r.path); }
    catch (e) { toast(e.message, 3000); }
  };
  $('clipFolder').onclick = openFolderPick;
  ['clipBar', 'folderPick'].forEach((id) => $(id).addEventListener('pointerdown', (e) => e.stopPropagation()));

  $('clipSave').onclick = async () => {
    if (!clip || clip.job) return;
    const nas = $('clipDest').value === 'nas';
    const exact = $('clipQuality').value !== 'fast';
    if (nas && !(await clipAuth())) return;
    let name = $('clipName').value.trim() || 'clip';
    // desktop Chrome/Edge: choose any folder on this computer, asked now while the click still counts
    let handle = null;
    if (!nas && window.showSaveFilePicker && !phoneLayout()) {
      const ext = exact ? '.mp4' : (/\.(mp4|m4v|mov|mkv|webm)$/i.exec(cur.n) || ['.mkv'])[0].toLowerCase();
      try { handle = await window.showSaveFilePicker({ suggestedName: name + ext }); }
      catch (e) { if (e && e.name === 'AbortError') return; handle = null; }
      if (handle) name = handle.name.replace(/\.[^.]+$/, '');
    }
    const it = cur;
    const body = { id: it.id, start: clip.start, end: clip.end, exact, rotate: exact ? rot : 0, dest: nas ? 'nas' : 'device', folder: clipFolder || '', name };
    let r;
    try { r = await api('api/clip', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
    catch (e) { $('clipMsg').textContent = e.message; return; }
    const job = { id: r.job, running: true };
    if (clip) clip.job = job;
    clipRender();
    const msg = (t) => { if (clip && clip.job === job) $('clipMsg').textContent = t; };
    let st;
    for (;;) {
      await new Promise((res) => setTimeout(res, 700));
      try { st = await api(`api/clip/status?job=${job.id}`); } catch (e) { st = { state: 'error', error: e.message }; }
      if (st.state === 'queued') msg('Waiting for another clip to finish…');
      else if (st.state === 'cutting') msg(`Cutting… ${Math.round(st.progress * 100)}%`);
      else if (st.state === 'saving') msg('Saving to the NAS…');
      if (st.state === 'done' || st.state === 'error') break;
    }
    job.running = false;
    if (clip && clip.job === job) clip.job = null;
    if (st.state === 'error') { msg(st.error === 'Cancelled' ? 'Cancelled' : 'Failed: ' + st.error + (exact ? '' : ' — try Exact')); clipRender(); return; }
    if (nas) { msg(''); toast(`Clip saved to ${st.savedAs}`, 3500); clipRender(); return; }
    const url = `api/clip/file?job=${job.id}`;
    try {
      if (handle) {
        msg('Saving…');
        const resp = await fetch(url, { headers: authToken ? { 'X-Reelbox-Token': authToken } : {} });
        if (!resp.ok) throw new Error(resp.statusText);
        const w = await handle.createWritable();
        await resp.body.pipeTo(w);
        toast(`Clip saved as ${handle.name}`, 3000);
      } else {
        saveUrl(authToken ? `${url}&t=${encodeURIComponent(authToken)}` : url, st.name);
        toast('Clip downloaded', 2500);
      }
      msg('');
    } catch (e) { msg('Could not save: ' + e.message); }
    clipRender();
  };

  // ---------- zoom (images and paused videos) ----------
  const stage = $('stage');
  const zoom = { s: 1, x: 0, y: 0 };
  const MAX_ZOOM = 8;
  const zoomable = () => cur && (cur.t === 'i' || video.paused);   // taps / double-taps
  const canZoom = () => !!cur;   // buttons, pinch and Ctrl+wheel also work on playing videos
  const zoomEl = () => (cur && cur.t === 'v' ? video : image);
  let rot = 0;   // rotation of the current item in degrees (0/90/180/270)
  function applyZoom(animate) {
    const el = zoomEl(), other = el === video ? image : video;
    if (zoom.s !== 1 || rot) image.classList.remove('kb');
    other.style.transform = ''; other.style.width = ''; other.style.height = '';
    el.style.transition = animate ? 'transform .2s ease' : 'none';
    const W = stage.clientWidth, H = stage.clientHeight;
    const side = rot % 180 !== 0;              // 90° / 270°: swap the box so the picture still fits
    el.style.width = side ? H + 'px' : '';
    el.style.height = side ? W + 'px' : '';
    const w = side ? H : W, h = side ? W : H;
    const t = [];
    if (zoom.s !== 1) t.push(`translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})`);
    if (rot) t.push(`translate(${W / 2}px, ${H / 2}px) rotate(${rot}deg) translate(${-w / 2}px, ${-h / 2}px)`);
    el.style.transform = t.join(' ');
    const was = document.body.classList.contains('zoomed');
    document.body.classList.toggle('zoomed', zoom.s > 1);
    if (was !== (zoom.s > 1)) fitToolbar();   // the "back to 100%" button appears/disappears
  }
  function rotate() {
    if (!cur) return;
    rot = (rot + 90) % 360;
    zoom.s = 1; zoom.x = 0; zoom.y = 0;
    applyZoom(false);
    toast(rot ? `Rotated ${rot}°` : 'Rotation reset', 1000);
  }
  function clampPan() {
    const W = stage.clientWidth, H = stage.clientHeight;
    zoom.x = Math.min(0, Math.max(W - W * zoom.s, zoom.x));
    zoom.y = Math.min(0, Math.max(H - H * zoom.s, zoom.y));
  }
  // zoom to scale s, keeping screen point (px, py) fixed
  function zoomTo(s, px, py, animate) {
    s = Math.max(1, Math.min(MAX_ZOOM, s));
    zoom.x = px - (px - zoom.x) * (s / zoom.s);
    zoom.y = py - (py - zoom.y) * (s / zoom.s);
    zoom.s = s;
    if (s === 1) { zoom.x = 0; zoom.y = 0; }
    clampPan(); applyZoom(animate); showZoomLevel();
  }
  function resetZoom(quiet) {
    if (zoom.s === 1 && !quiet) return;
    zoom.s = 1; zoom.x = 0; zoom.y = 0;
    applyZoom(false);
    if (!quiet) showZoomLevel();
  }
  function showZoomLevel() {
    toast(zoom.s === 1 ? 'Zoom reset' : `Zoom ${Math.round(zoom.s * 100)}% — drag to look around`, 1200);
  }
  // keep zoom sensible if the window is resized
  window.addEventListener('resize', () => { if (zoom.s > 1 || rot) { clampPan(); applyZoom(false); } });

  // Toolbar zoom buttons: 1.5x steps toward the middle of the screen, without pausing
  function zoomStep(dir) {
    if (!canZoom()) return;
    const W = stage.clientWidth, H = stage.clientHeight;
    const s2 = dir > 0 ? zoom.s * 1.5 : zoom.s / 1.5;
    if (dir < 0 && zoom.s === 1) { toast('Already showing the whole picture', 1200); return; }
    if (dir > 0 && zoom.s >= MAX_ZOOM) { toast('Zoomed in all the way', 1200); return; }
    zoomTo(s2 < 1.05 ? 1 : s2, W / 2, H / 2, true);
  }
  $('btnZoomIn').onclick = () => zoomStep(1);
  $('btnZoomOut').onclick = () => zoomStep(-1);
  $('btnZoomReset').onclick = () => resetZoom();

  // Pointer handling on the stage: tap = play/pause, double-tap = zoom (or fullscreen when not zoomable),
  // swipe = next/previous, drag while zoomed = pan, two-finger pinch = zoom
  const pointers = new Map();
  let down = null, pinch = null, lastTap = 0, tapTimer = null;
  stage.addEventListener('pointerdown', (e) => {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { stage.setPointerCapture(e.pointerId); } catch {}
    if (pointers.size === 2 && canZoom()) {
      const [a, b] = [...pointers.values()];
      pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), s: zoom.s };
      down = null;
    } else if (pointers.size === 1) {
      down = { x: e.clientX, y: e.clientY, panX: zoom.x, panY: zoom.y, moved: false };
    }
  });
  stage.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      zoomTo(pinch.s * dist / pinch.dist, (a.x + b.x) / 2, (a.y + b.y) / 2, false);
    } else if (down && zoom.s > 1) {
      zoom.x = down.panX + (e.clientX - down.x);
      zoom.y = down.panY + (e.clientY - down.y);
      if (Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) > 6) down.moved = true;
      clampPan(); applyZoom(false);
    }
  });
  const endPointer = (e) => {
    pointers.delete(e.pointerId);
    if (pinch) { if (pointers.size === 0) { if (zoom.s !== pinch.s) track('zoom', 'pinch'); pinch = null; } down = null; return; }
    if (e.type === 'pointercancel') { down = null; return; }
    if (!down || !started) return;
    if (tapConsumed) { tapConsumed = false; down = null; return; }   // that tap just turned sound on
    const dx = e.clientX - down.x, dy = e.clientY - down.y;
    const wasPan = zoom.s > 1 && down.moved;
    down = null;
    if (wasPan) return;
    if (zoom.s === 1 && Math.abs(dy) > 60 && Math.abs(dy) > Math.abs(dx)) { track(dy < 0 ? 'next' : 'prev', 'swipe'); dy < 0 ? next() : prev(); return; }
    if (zoom.s === 1 && Math.abs(dx) > 80) { track(dx < 0 ? 'next' : 'prev', 'swipe'); dx < 0 ? next() : prev(); return; }
    if (Math.abs(dx) >= 10 || Math.abs(dy) >= 10) return;
    // tap or double tap
    const now = Date.now();
    if (now - lastTap < 300) {
      lastTap = 0; clearTimeout(tapTimer);
      if (zoomable()) { track(zoom.s > 1 ? 'zoomReset' : 'zoom', 'tap'); zoom.s > 1 ? resetZoom() : zoomTo(2.5, e.clientX, e.clientY, true); }
      else { track('full', 'tap'); togglePlay(); toggleFullscreen(); }   // undo the first tap's play/pause, then fullscreen
      return;
    }
    lastTap = now;
    if (zoomable()) {
      // wait briefly so a double-tap to zoom doesn't also play/pause
      clearTimeout(tapTimer);
      tapTimer = setTimeout(() => { lastTap = 0; track('playpause', 'tap'); togglePlay(); }, 260);
    } else { track('playpause', 'tap'); togglePlay(); }
  };
  stage.addEventListener('dragstart', (e) => e.preventDefault());
  stage.addEventListener('pointerup', endPointer);
  stage.addEventListener('pointercancel', endPointer);

  // Wheel: Ctrl/⌘ + wheel or trackpad pinch zooms (and plain wheel while zoomed); otherwise next/previous
  let wheelLock = 0, wheelZoomTracked = 0;
  stage.addEventListener('wheel', (e) => {
    if (!started) return;
    if ((e.ctrlKey || e.metaKey || zoom.s > 1) && canZoom()) {
      e.preventDefault();
      // mouse wheel notches are large (~100): step 1.25x per notch; trackpads send small smooth deltas
      const f = Math.abs(e.deltaY) >= 40 ? (e.deltaY < 0 ? 1.25 : 0.8) : Math.exp(-e.deltaY * 0.01);
      if (Date.now() > wheelZoomTracked) { track('zoom', 'wheel'); wheelZoomTracked = Date.now() + 1500; }   // one per wheel gesture
      zoomTo(zoom.s * f, e.clientX, e.clientY, false);
      return;
    }
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); return; }
    if (Date.now() < wheelLock || Math.abs(e.deltaY) < 30) return;
    wheelLock = Date.now() + 700;
    track(e.deltaY > 0 ? 'next' : 'prev', 'wheel');
    e.deltaY > 0 ? next() : prev();
  }, { passive: false });

  const KEY_ACTION = {
    ' ': 'playpause', k: 'playpause', r: 'replay', 0: 'replay', n: 'next', arrowright: 'next', arrowdown: 'next',
    g: 'nextFolder', l: 'folders', '/': 'search', i: 'details', v: 'type', '[': 'speed', ']': 'speed', t: 'rotate',
    h: 'fav', x: 'hide', d: 'download', c: 'capture', e: 'clip', y: 'repeat', z: 'zoomReset', '-': 'slower', _: 'slower', '=': 'faster', '+': 'faster',
    p: 'prev', arrowleft: 'prev', arrowup: 'prev', a: 'hold', m: 'mute', o: 'mode', f: 'full',
  };
  function keyAction(e) {
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key.toLowerCase();
    if (k === 'escape') return zoom.s > 1 ? 'zoomReset' : null;
    if (e.shiftKey && (k === 'arrowright' || k === 'arrowdown')) return 'nextFolder';
    return KEY_ACTION[k] || null;
  }
  document.addEventListener('keydown', (e) => {
    if (!$('pinModal').hidden) { if (e.key === 'Escape') closePin(null); return; }
    if (!$('settings').hidden) { if (e.key === 'Escape') closeSettings(); return; }
    if (!$('folderPanel').hidden) { if (e.key === 'Escape') closeFolders(); return; }
    if (!$('sheet').hidden) { if (e.key === 'Escape') closeSheet(); return; }
    if (!$('moreMenu').hidden && e.key === 'Escape') { closeMore(); return; }
    if (!started) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    track(keyAction(e), 'key');
    switch (e.key) {
      case ' ': case 'k': case 'K': e.preventDefault(); togglePlay(); break;
      case 'r': case 'R': case '0': replay(); break;
      case 'ArrowRight': case 'ArrowDown': case 'n': case 'N': e.preventDefault(); e.shiftKey ? nextFolder() : next(); break;
      case 'g': case 'G': nextFolder(); break;
      case 'l': case 'L': openFolders(); break;
      case '/': e.preventDefault(); openFolders(); $('folderFilter').focus(); break;
      case 'i': case 'I': toggleDetails(); break;
      case 'v': case 'V': setTypeFilter(typeFilter === 'both' ? 'images' : typeFilter === 'images' ? 'videos' : 'both'); break;
      case '[': stepSpeed(-1); break;
      case ']': stepSpeed(1); break;
      case 't': case 'T': rotate(); break;
      case 'h': case 'H': toggleFav(); break;
      case 'x': case 'X': hideCurrent(); break;
      case 'd': case 'D': downloadCurrent(); break;
      case 'c': case 'C': captureFrame(); break;
      case 'e': case 'E': clip ? closeClip() : openClip(); break;
      case 'y': case 'Y': setRepeat(!repeatOne); break;
      case 'z': case 'Z': resetZoom(); break;
      case 'Escape': resetZoom(); break;
      case '-': case '_': adjustTime(-0.5); break;
      case '=': case '+': adjustTime(0.5); break;
      case 'ArrowLeft': case 'ArrowUp': case 'p': case 'P': e.preventDefault(); prev(); break;
      case 'a': case 'A': $('btnHold').click(); break;
      case 'm': case 'M': setMuted(!muted); break;
      case 'o': case 'O': $('btnMode').click(); break;
      case 'f': case 'F': toggleFullscreen(); break;
    }
  });

  // ---------- library ----------
  async function fetchLibrary(sinceVersion) {
    return api(`api/library?scope=${mode}&since=${sinceVersion}`);
  }
  // Load the library for the current mode from scratch and restart playback
  // ---- resume where this device left off (public mode only, stored in this browser) ----
  function saveResume() {
    if (mode !== 'public' || !cur || cur.local || !config.resume) return;
    try {
      localStorage.setItem('reelbox.resume', JSON.stringify({
        id: cur.id, playMode, time: cur.t === 'v' && !tc ? Math.floor(vTime()) : 0, at: Date.now(),
      }));
    } catch {}
  }
  setInterval(saveResume, 5000);
  function startPlayback(allowResume) {
    queue = []; qi = -1;
    if (!items.length) { clearStage(); return; }
    let r = null;
    if (allowResume && config.resume && mode === 'public') { try { r = JSON.parse(localStorage.getItem('reelbox.resume') || 'null'); } catch {} }
    const it = r && items.find((x) => x.id === r.id);
    if (!it) { show(0, true); return; }
    playMode = r.playMode === 'shuffle' ? 'shuffle' : 'folders';
    if (playMode === 'folders') {
      const list = itemsInFolder(folderOf(it));
      queue = list.slice(Math.max(0, list.findIndex((x) => x.id === it.id)));
      folderBag = shuffle([...new Set(items.map(folderOf))].filter((f) => f !== folderOf(it)));
    } else { queue = [it]; }
    show(0, true);
    if (it.t === 'v' && r.time > 2 && !it.x) {
      const once = () => { video.removeEventListener('loadedmetadata', once); if (cur === it) video.currentTime = r.time; };
      video.addEventListener('loadedmetadata', once);
    }
    toast('Picking up where you left off', 1800);
  }

  async function switchLibrary(allowResume) {
    try {
      const lib = await fetchLibrary(-1);
      favs = new Set(lib.favs || []);
      rawItems = lib.items || []; items = prepareItems(rawItems); libVersion = lib.version; libScanning = lib.scanning;
      folderBag = [];
    } catch (e) {
      if (e.status === 401 && mode === 'private') { authToken = null; mode = 'public'; return switchLibrary(); }
      items = [];
    }
    if (started) startPlayback(allowResume);
    loadImmich();
    updateStatus({});
  }

  let pollTimer;
  async function poll() {
    clearTimeout(pollTimer);
    try {
      const lib = await fetchLibrary(libVersion);
      libScanning = lib.scanning;
      if (lib.items) {
        libVersion = lib.version; favs = new Set(lib.favs || []); rawItems = lib.items; items = prepareItems(rawItems);
        if (started) {
          folderBag = [];
          rebuildAhead();
          if (!cur && items.length) show(qi + 1);
        }
      }
      updateStatus(lib);
    } catch (e) {
      if (e.status === 401 && mode === 'private') { await enterPublic(); }
      else updateStatus({ error: e.message });
    }
    pollTimer = setTimeout(poll, libScanning ? 5000 : 20000);   // new files show up quickly (server watches folders)
  }

  function updateStatus(lib) {
    const vids = items.filter((i) => i.t === 'v').length, imgs = items.length - vids;
    const txt = lib.error ? 'Error: ' + lib.error
      : libScanning ? `Scanning… (${items.length} so far)`
      : `${vids} videos · ${imgs} images`;
    $('libStatus').textContent = txt;
  }


  // ---------- Immich collections ----------
  let immichCols = null;
  async function loadImmich() {
    immichCols = null;
    if (!config.tools || !config.tools.immich) return;
    try { const r = await api('api/immich?scope=' + mode); if (r.configured) immichCols = { favourites: r.favourites || [], albums: r.albums || [], people: r.people || [] }; }
    catch {}
  }

  // ---------- folder chooser ----------
  // Start playing a chosen folder from its first item (date order); random folders follow afterwards
  // Play a list of items in date order next; random folders follow when it ends
  function playList(list, label) {
    if (!list.length) return;
    playMode = 'folders';
    setScope(null, true);
    queue = qi >= 0 ? queue.slice(0, qi + 1) : [];
    queue = queue.concat(sortByDate(list));
    closeFolders();
    show(qi + 1);
    if (label) toast(label, 1400);
  }
  // Play a list in the given order (not re-sorted by date)
  function playOrdered(list, label) {
    if (!list.length) return;
    playMode = 'folders';
    setScope(null, true);
    queue = (qi >= 0 ? queue.slice(0, qi + 1) : []).concat(list);
    closeFolders(); show(qi + 1);
    if (label) toast(label, 1400);
  }
  // Items first seen in the last 30 days, newest first (at most 300)
  function recentlyAdded() {
    const since = Date.now() - 30 * 86400e3;
    return items.filter((it) => it.a && it.a >= since).sort((a, b) => b.a - a.a || dateOf(b) - dateOf(a)).slice(0, 300);
  }
  function playFavourites() { playList(items.filter((it) => favs.has(it.id)), 'Playing favourites'); }
  function playFolder(f, whole) {
    playMode = 'folders';
    setScope(stayInside || whole ? f : null, true);
    scopeAuto = !!whole && !stayInside;
    queue = qi >= 0 ? queue.slice(0, qi + 1) : [];
    queue = queue.concat(itemsInFolder(f));
    folderBag = [];
    if (scope !== null) folderBag = shuffle([...new Set(scoped().map(folderOf))].filter((x) => x !== f));
    else folderBag = folderBag.filter((x) => x !== f);
    closeFolders();
    if (queue.length <= qi + 1) extendQueue();   // a folder that only holds subfolders: start with one of them
    show(qi + 1);
  }
  // Stay inside a folder, or (null) play from anywhere again
  function setScope(f, quiet) {
    scope = f;
    if (f === null) scopeAuto = false;
    const badge = $('scopeBadge');
    badge.hidden = scope === null;
    if (scope !== null) $('scopeLabel').textContent = 'In: ' + (scope ? scope.split('/').join(' › ') : 'top level');
    if (!quiet) {
      folderBag = [];
      rebuildAhead();
      toast(scope === null ? 'Playing from all folders' : 'Staying inside this folder', 1400);
    }
  }
  $('scopeClear').onclick = (e) => { e.stopPropagation(); setScope(null); };
  function setStayInside(v) {
    stayInside = v;
    try { localStorage.setItem('reelbox.stayInside', v ? '1' : '0'); } catch {}
    document.querySelectorAll('#afterBtns button').forEach((b) => b.classList.toggle('on', (b.dataset.v === 'stay') === v));
    renderFolders();
  }
  document.querySelectorAll('#afterBtns button').forEach((b) => { b.onclick = () => setStayInside(b.dataset.v === 'stay'); });
  function openFolders() {
    document.querySelectorAll('#afterBtns button').forEach((b) => b.classList.toggle('on', (b.dataset.v === 'stay') === stayInside));
    $('folderFilter').value = '';
    openTree = new Set();
    renderFolders();
    $('folderPanel').hidden = false;
  }
  function closeFolders() { $('folderPanel').hidden = true; }
  let openTree = new Set();   // expanded folder paths (reset each time the panel opens)
  function renderFolders() {
    const ul = $('folderList'); ul.innerHTML = '';
    const counts = new Map();
    items.forEach((it) => counts.set(folderOf(it), (counts.get(folderOf(it)) || 0) + 1));
    const q = $('folderFilter').value.trim().toLowerCase();
    const curF = cur ? folderOf(cur) : null;
    const msg = (t) => { const li = document.createElement('li'); li.className = 'msg'; li.textContent = t; ul.appendChild(li); };
    if (!counts.size) { msg('No media to play yet.'); return; }
    const cmp = (x, y) => x.localeCompare(y, undefined, { numeric: true, sensitivity: 'base' });

    function row(node, depth, label) {
      const li = document.createElement('li');
      if (node.path === curF) li.classList.add('current');
      else if (curF && curF.startsWith(node.path + '/') && !openTree.has(node.path)) li.classList.add('hasCurrent');
      const hasKids = node.children && node.children.size > 0;
      const tog = document.createElement('button'); tog.className = 'tog';
      tog.style.marginLeft = (6 + depth * 18) + 'px';
      if (hasKids) {
        tog.textContent = openTree.has(node.path) ? '▾' : '▸';
        tog.title = openTree.has(node.path) ? 'Collapse' : 'Expand';
        tog.onclick = () => { openTree.has(node.path) ? openTree.delete(node.path) : openTree.add(node.path); renderFolders(); };
      } else tog.disabled = true;
      const b = document.createElement('button'); b.className = 'pick';
      const name = document.createElement('span'); name.className = 'fname'; name.textContent = label;
      name.title = node.path || '(top level)';
      const n = document.createElement('span'); n.className = 'fcount';
      n.textContent = node.count ? node.count : '';
      if (node.total !== undefined && node.total !== node.count) n.title = `${node.count} here, ${node.total} including subfolders`;
      b.append('📁 ', name, n);
      // folders with media play; folders that only hold subfolders expand instead
      b.onclick = () => (node.count || (stayInside && hasKids)) ? playFolder(node.path)
        : (hasKids && (openTree.has(node.path) ? openTree.delete(node.path) : openTree.add(node.path), renderFolders()));
      if (!node.count) b.classList.add('empty');
      if (stayInside && hasKids) n.textContent = node.total;   // the whole folder plays
      li.append(tog, b);
      if (hasKids) {   // play this folder with everything inside it, without digging down
        const pa = document.createElement('button'); pa.className = 'playAll'; pa.textContent = '▶';
        pa.title = `Play ${label} and everything inside (${node.total})`;
        pa.onclick = () => { track('playFolder', 'panel'); playFolder(node.path, true); };
        li.appendChild(pa);
      }
      ul.appendChild(li);
    }

    function special(icon, label, count, onClick, cls, depth) {
      const li = document.createElement('li'); li.className = cls || '';
      const tog = document.createElement('button'); tog.className = 'tog'; tog.disabled = true; tog.style.marginLeft = (6 + (depth || 0) * 18) + 'px';
      const b = document.createElement('button'); b.className = 'pick';
      const name = document.createElement('span'); name.className = 'fname'; name.textContent = label;
      const n = document.createElement('span'); n.className = 'fcount'; n.textContent = count;
      b.append(icon + ' ', name, n); b.onclick = onClick;
      li.append(tog, b); ul.appendChild(li);
      return { li, tog };
    }

    if (q) {   // search: matching files (play them all) and matching folders
      const files = items.filter((it) => it.n.toLowerCase().includes(q));
      const hits = [...counts.keys()].filter((f) => f && f.toLowerCase().includes(q)).sort(cmp);
      if (!files.length && !hits.length) { msg('Nothing matches.'); return; }
      if (files.length) special('▶', `Play ${files.length} matching file${files.length === 1 ? '' : 's'}`, '', () => playList(files, `Playing ${files.length} match${files.length === 1 ? '' : 'es'} for “${q}”`), 'searchRow');
      hits.forEach((f) => row({ path: f, count: counts.get(f) }, 0, f));
      return;
    }

    // build the tree, including in-between folders that hold no media themselves
    const root = { path: '', count: counts.get('') || 0, children: new Map() };
    for (const [f, c] of counts) {
      if (!f) continue;
      let node = root, acc = '';
      for (const part of f.split('/')) {
        acc = acc ? `${acc}/${part}` : part;
        if (!node.children.has(part)) node.children.set(part, { path: acc, name: part, count: 0, children: new Map() });
        node = node.children.get(part);
      }
      node.count = c;
    }
    (function total(n) { n.total = n.count; for (const k of n.children.values()) n.total += total(k); return n.total; })(root);
    const favCount = items.filter((it) => favs.has(it.id)).length;
    if (favCount) special('♥', 'Favourites', favCount, playFavourites, 'favRow');
    const recent = recentlyAdded();
    if (recent.length) special('🆕', 'Recently added', recent.length, () => playOrdered(recent, 'Playing recently added, newest first'), 'recentRow');
    // Immich albums and favourites (when connected)
    if (immichCols && (immichCols.favourites.length || immichCols.albums.length || immichCols.people.length)) {
      const byId = new Map(items.map((it) => [it.id, it]));
      const pick = (ids) => ids.map((id) => byId.get(id)).filter(Boolean);
      if (immichCols.favourites.length) special('★', 'Immich favourites', immichCols.favourites.length, () => playList(pick(immichCols.favourites), 'Playing Immich favourites'), 'immichRow');
      if (immichCols.albums.length) {
        const open = openTree.has('\u0000immich');
        const { tog } = special('🖼', 'Immich albums', immichCols.albums.length, () => { open ? openTree.delete('\u0000immich') : openTree.add('\u0000immich'); renderFolders(); }, 'immichRow');
        tog.disabled = false; tog.textContent = open ? '▾' : '▸';
        tog.onclick = () => { open ? openTree.delete('\u0000immich') : openTree.add('\u0000immich'); renderFolders(); };
        if (open) immichCols.albums.forEach((a) => special('🖼', a.name, a.ids.length, () => playList(pick(a.ids), `Playing album “${a.name}”`), 'immichRow', 1));
      }
      if (immichCols.people.length) {
        const openP = openTree.has('\u0000people');
        const flip = () => { openP ? openTree.delete('\u0000people') : openTree.add('\u0000people'); renderFolders(); };
        const { tog } = special('👤', 'Immich people', immichCols.people.length, flip, 'immichRow');
        tog.disabled = false; tog.textContent = openP ? '▾' : '▸'; tog.onclick = flip;
        if (openP) immichCols.people.forEach((pe) => special('👤', pe.name, pick(pe.ids).length, () => playList(pick(pe.ids), `Playing photos of ${pe.name}`), 'immichRow', 1));
      }
    }
    if (root.count) row({ path: '', count: root.count, total: root.count }, 0, '(top level)');
    (function walk(node, depth) {
      [...node.children.values()].sort((x, y) => cmp(x.name, y.name)).forEach((k) => {
        row(k, depth, k.name);
        if (openTree.has(k.path)) walk(k, depth + 1);
      });
    })(root, 0);
  }
  $('folderFilter').addEventListener('input', renderFolders);
  $('btnCloseFolders').onclick = closeFolders;
  $('folderPanel').addEventListener('pointerdown', (e) => { if (e.target.id === 'folderPanel') closeFolders(); });

  // ---------- settings panel ----------
  let draft = null, draftSources = '';
  const sourcesOf = (s) => JSON.stringify([s.addedFolders, s.publicExcluded, s.privateExcluded, s.hideNames, s.hideExceptions, s.privateIncludesPublic, s.includeVideos, s.includeImages]);
  // ---------- Settings: button usage report (desktop only) ----------
  const USAGE_LABEL = {
    playpause: 'Play / pause', next: 'Next item', prev: 'Previous item', folders: 'Folders', search: 'Folder search',
    playFolder: 'Play whole folder (▶)', nextFolder: 'Next random folder', replay: 'Restart item', hold: 'Pause auto-advance',
    mode: 'Play order', mute: 'Mute', faster: 'Wait time +', slower: 'Wait time −', speed: 'Video speed', type: 'Photos / videos',
    zoomIn: 'Zoom in', zoomOut: 'Zoom out', zoomReset: 'Back to 100%', zoom: 'Zoom by pinch / wheel / double-tap',
    fav: 'Favourite', hide: 'Never show file', rotate: 'Rotate', download: 'Download', capture: 'Save paused frame', clip: 'Clip video', repeat: 'Repeat this video',
    details: 'Details', drop: 'Drag & drop a file', more: '⋯ More menu', menu: '☰ Menu', full: 'Full screen', cast: 'Cast', install: 'Install as app', settings: 'Settings',
  };
  const HOW_LABEL = { toolbar: 'toolbar', menu: 'menu', more: '⋯ menu', key: 'keys', swipe: 'swipe', tap: 'tap', wheel: 'wheel', pinch: 'pinch', panel: 'folder list', drop: 'drop' };
  const PHONE_BAR = new Set(['folders', 'repeat', 'zoomIn', 'zoomOut', 'zoomReset', 'fav', 'settings', 'menu']);
  const DESK_BAR = new Set(Object.values(BTN_ACTION).filter((a) => !['details', 'cast', 'install', 'menu'].includes(a)));
  let usageData = null, usageSort = 'total';
  async function loadUsage() {
    await flushUsage();
    try { usageData = await api('api/usage'); renderUsage(); }
    catch (e) { $('usageTable').textContent = 'Could not load usage: ' + e.message; }
  }
  function renderUsage() {
    const u = usageData; if (!u) return;
    $('usageSince').textContent = `Counting since ${new Date(u.since).toLocaleDateString()}.`;
    const dev = (d) => (u.devices && u.devices[d]) || {};
    const sum = (o) => Object.entries(o || {}).reduce((t, [k, v]) => (k === 'last' ? t : t + v), 0);
    const rows = Object.keys(USAGE_LABEL).map((a) => {
      const ph = dev('phone')[a], de = dev('desktop')[a];
      return { a, ph, de, nPh: sum(ph), nDe: sum(de), last: Math.max((ph && ph.last) || 0, (de && de.last) || 0) };
    });
    const key = { total: (r) => r.nPh + r.nDe, phone: (r) => r.nPh, desktop: (r) => r.nDe, last: (r) => r.last }[usageSort];
    rows.sort((x, y) => key(y) - key(x) || USAGE_LABEL[x.a].localeCompare(USAGE_LABEL[y.a]));
    const maxPh = Math.max(1, ...rows.map((r) => r.nPh)), maxDe = Math.max(1, ...rows.map((r) => r.nDe));
    const cell = (o, n, max, cls) => {
      const td = document.createElement('td'); td.className = 'n';
      const b = document.createElement('b'); b.textContent = n || '–'; td.appendChild(b);
      if (n) {
        const how = Object.entries(o).filter(([k]) => k !== 'last').sort((p, q) => q[1] - p[1])
          .map(([k, v]) => `${HOW_LABEL[k] || k} ${v}`).join(' · ');
        const s = document.createElement('div'); s.className = 'how'; s.textContent = how; td.appendChild(s);
        const bar = document.createElement('div'); bar.className = 'bar' + cls; bar.style.width = Math.max(4, Math.round(100 * n / max)) + '%'; td.appendChild(bar);
      }
      return td;
    };
    const ago = (t) => {
      if (!t) return '';
      const m = Math.round((Date.now() - t) / 60000);
      return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
    };
    const tbl = document.createElement('table');
    const head = document.createElement('tr');
    [['Control', 'total'], ['Phone', 'phone'], ['Desktop', 'desktop'], ['Last used', 'last']].forEach(([t, k]) => {
      const th = document.createElement('th'); th.textContent = t + (usageSort === k ? ' ↓' : '');
      th.className = usageSort === k ? 'sorted' : ''; th.title = k === 'total' ? 'Sort by total uses' : 'Sort by this column';
      th.onclick = () => { usageSort = k; renderUsage(); };
      head.appendChild(th);
    });
    tbl.appendChild(head);
    for (const r of rows) {
      const tr = document.createElement('tr'); if (!r.nPh && !r.nDe) tr.className = 'zero';
      const name = document.createElement('td'); name.textContent = USAGE_LABEL[r.a];
      if (PHONE_BAR.has(r.a)) { const t = document.createElement('span'); t.className = 'tag'; t.textContent = 'phone toolbar'; name.appendChild(t); }
      else if (!DESK_BAR.has(r.a) && !['next', 'prev', 'playpause', 'zoom', 'search', 'playFolder', 'speed', 'type'].includes(r.a)) {
        const t = document.createElement('span'); t.className = 'tag'; t.textContent = 'menu only'; name.appendChild(t);
      }
      const last = document.createElement('td'); last.className = 'how'; last.textContent = ago(r.last);
      tr.append(name, cell(r.ph, r.nPh, maxPh, ' ph'), cell(r.de, r.nDe, maxDe, ''), last);
      tbl.appendChild(tr);
    }
    $('usageTable').innerHTML = ''; $('usageTable').appendChild(tbl);
  }
  $('btnUsageRefresh').onclick = loadUsage;
  $('btnUsageReset').onclick = async () => {
    if (!confirm('Reset all button usage counts?')) return;
    try { usageData = await api('api/usage/reset', { method: 'POST' }); renderUsage(); toast('Usage counts reset', 1200); }
    catch (e) { toast('Could not reset: ' + e.message); }
  };

  async function openSettings() {
    if (!authToken) {
      const t = await askPin('Enter PIN for settings');
      if (!t) return;
      authToken = t;
    }
    let s;
    try { s = await api('api/settings'); }
    catch (e) {
      if (e.status === 401) { authToken = null; if (mode === 'private') await enterPublic(); return openSettings(); }
      toast('Could not load settings: ' + e.message); return;
    }
    draft = s; draftSources = sourcesOf(s);
    $('setVideoDelay').value = s.videoDelay;
    $('setImageDuration').value = s.imageDuration;
    $('setVideos').checked = s.includeVideos;
    $('setImages').checked = s.includeImages;
    $('setInfo').checked = s.showInfo;
    $('setFit').value = s.fit;
    $('setFolderOrder').value = s.folderOrder;
    $('setDateSource').value = s.dateSource;
    $('setResume').checked = s.resume;
    $('setTransition').value = s.transition;
    $('setKenBurns').checked = s.kenBurns;
    loadHiddenList();
    if (!phoneLayout()) loadUsage();
    $('setIdleLock').value = s.privateIdleMinutes;
    $('setClock').checked = s.showClock;
    $('setSleep').checked = s.sleepEnabled;
    $('setSleepFrom').value = s.sleepFrom;
    $('setSleepTo').value = s.sleepTo;
    loadImmichStatus(false);
    $('setWake').value = s.wakeMode;
    $('setWakeMin').value = s.wakeMinutes;
    $('wakeStatus').textContent = wakeStatusText();
    $('setConvert').value = s.convertSchedule;
    $('setLive').value = s.liveMode;
    $('setBurst').value = s.burstSeconds;
    loadConvertStatus();
    $('setPrivateIncludesPublic').checked = s.privateIncludesPublic;
    draft.hideNames = draft.hideNames || []; draft.hideExceptions = draft.hideExceptions || [];
    pickers.length = 0;
    document.querySelectorAll('.picker').forEach((el) => initPicker(el));
    document.querySelectorAll('.nasAdd').forEach((el) => initNasAdd(el));
    renderNameRules();
    $('settings').hidden = false;
  }
  let foldersChanged = false;   // NAS folders added/removed (saved straight away) → reload the library on close
  async function closeSettings() {
    $('settings').hidden = true; draft = null;
    if (foldersChanged) {
      foldersChanged = false; libScanning = true;
      setTimeout(async () => { await waitForScan(); await switchLibrary(); }, 300);
    }
    if (mode === 'public') await dropToken();   // settings-only unlock ends when the panel closes
  }
  $('btnCloseSettings').onclick = closeSettings;
  $('settings').addEventListener('pointerdown', (e) => { if (e.target.id === 'settings') closeSettings(); });

  // Folder pickers (one per root): choose folders to HIDE; everything else under the root plays.
  // The browser always lists every folder (hidden ones marked) so anything can be found and shown again.
  const pickers = [];
  const IMMICH_SYSTEM = ['thumbs', 'encoded-video', 'backups', 'profile'];
  const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
  function refreshPickers() { pickers.forEach((pk) => pk.refresh()); renderNameRules(); }

  function initPicker(el) {
    const root = el.dataset.root;
    const key = root === 'private' ? 'privateExcluded' : 'publicExcluded';
    el.innerHTML = '<button class="hsum" type="button"></button><div class="hlist" hidden><input class="hfilter" type="search" placeholder="Filter hidden folders…" hidden><ul class="selected"></ul></div>'
      + '<div class="browser"><div class="crumb"></div><ul class="list"></ul></div>';
    const sum = el.querySelector('.hsum'), box = el.querySelector('.hlist'), filter = el.querySelector('.hfilter');
    const selUl = el.querySelector('.selected'), crumb = el.querySelector('.crumb'), list = el.querySelector('.list');
    let here = '', open = false;

    const names = () => new Set((draft.hideNames || []).map((n) => n.toLowerCase()));
    const excepted = (p) => (draft.hideExceptions || []).includes(`${root}:${p}`);
    // what hides this folder, if anything: exact | parent | name | except (name rule overridden) | null
    function status(p) {
      const ex = draft[key];
      if (ex.includes(p)) return 'exact';
      if (ex.some((x) => p.startsWith(x + '/'))) return 'parent';
      const n = names();
      const parts = p.split('/');
      for (let i = 1; i < parts.length; i++) {   // an ancestor hidden by a name rule hides this one too
        const anc = parts.slice(0, i).join('/');
        if (n.has(parts[i - 1].toLowerCase()) && !excepted(anc)) return 'parent';
      }
      if (n.has(baseName(p).toLowerCase())) return excepted(p) ? 'except' : 'name';
      return null;
    }

    function renderSelected() {
      const ex = draft[key];
      sum.classList.toggle('none', !ex.length);
      sum.textContent = ex.length ? `🚫 ${ex.length} hidden folder${ex.length === 1 ? '' : 's'} ${open ? '▾' : '▸'}` : 'No individually hidden folders.';
      box.hidden = !open || !ex.length;
      filter.hidden = ex.length <= 5;
      selUl.innerHTML = '';
      if (!open || !ex.length) return;
      const q = filter.value.trim().toLowerCase();
      // group by parent folder: one row per parent, a chip per hidden child
      const groups = new Map();
      ex.filter((f) => !q || f.toLowerCase().includes(q)).sort().forEach((f) => {
        const par = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
        (groups.get(par) || groups.set(par, []).get(par)).push(f);
      });
      if (!groups.size) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'No matches.'; selUl.appendChild(li); return; }
      for (const [par, kids] of groups) {
        const li = document.createElement('li'); li.className = 'grp';
        const pl = document.createElement('a'); pl.className = 'gpar'; pl.textContent = par ? par.split('/').join(' › ') : (root === 'private' ? 'Private root' : 'Public root');
        pl.title = 'Open this folder below'; pl.onclick = () => browse(par);
        const chips = document.createElement('span'); chips.className = 'chips';
        kids.forEach((f) => {
          const c = document.createElement('span'); c.className = 'chip'; c.textContent = baseName(f);
          const x = document.createElement('button'); x.textContent = '✕'; x.title = `Show ${f} again`;
          x.onclick = () => { draft[key] = draft[key].filter((y) => y !== f); refreshPickers(); };
          c.appendChild(x); chips.appendChild(c);
        });
        li.append(pl, chips); selUl.appendChild(li);
      }
    }
    sum.onclick = () => { if (draft[key].length) { open = !open; renderSelected(); } };
    filter.addEventListener('input', renderSelected);

    async function browse(p) {
      here = p;
      list.innerHTML = '<li class="msg">Loading…</li>';
      let data;
      try { data = await api(`api/browse?root=${root}&path=${encodeURIComponent(p)}`); }
      catch (e) {
        if (p) return browse('');
        crumb.textContent = ''; list.innerHTML = '';
        const li = document.createElement('li'); li.className = 'msg'; li.textContent = e.message; list.appendChild(li); return;
      }
      if (here !== p) return;
      crumb.innerHTML = '';
      const parts = p ? p.split('/') : [];
      const mk = (txt, target) => { const a = document.createElement('a'); a.textContent = txt; a.onclick = () => browse(target); return a; };
      crumb.appendChild(mk(root === 'private' ? 'Private root' : 'Public root', ''));
      parts.forEach((part, i) => { crumb.append(' / '); crumb.appendChild(mk(part, parts.slice(0, i + 1).join('/'))); });

      list.innerHTML = '';
      if (data.parent !== null) {
        const li = document.createElement('li');
        const o = document.createElement('button'); o.className = 'open'; o.textContent = '⬑ Up';
        o.onclick = () => browse(data.parent); li.appendChild(o); list.appendChild(li);
      }
      data.dirs.forEach((d) => {
        const li = document.createElement('li');
        const st = status(d.path);
        if (st && st !== 'except') li.className = 'hidden';
        const o = document.createElement('button'); o.className = 'open'; o.textContent = '📁 ' + d.name;
        o.title = 'Open to see its subfolders'; o.onclick = () => browse(d.path);
        const a = document.createElement('button'); a.className = 'add';
        const tag = `${root}:${d.path}`;
        if (st === 'exact') {
          a.textContent = '🚫 Hidden'; a.title = 'Click to show again';
          a.onclick = () => { draft[key] = draft[key].filter((x) => x !== d.path); refreshPickers(); };
        } else if (st === 'parent') {
          a.textContent = 'Hidden (parent)'; a.disabled = true;
        } else if (st === 'name') {
          a.textContent = '🚫 By name · show here'; a.title = `Hidden by the “${d.name}” name rule. Click to show just this folder.`;
          a.onclick = () => { draft.hideExceptions = (draft.hideExceptions || []).concat(tag); refreshPickers(); };
        } else if (st === 'except') {
          a.textContent = 'Shown (exception) · hide'; a.title = `Shown even though “${d.name}” is hidden by name. Click to hide it again.`;
          a.onclick = () => { draft.hideExceptions = (draft.hideExceptions || []).filter((x) => x !== tag); refreshPickers(); };
        } else {
          a.textContent = 'Hide'; a.title = 'Don\'t play this folder or its subfolders';
          a.onclick = () => { draft[key] = draft[key].filter((x) => !x.startsWith(d.path + '/')).concat(d.path); refreshPickers(); };
        }
        li.append(o, a); list.appendChild(li);
      });
      if (!data.dirs.length) { const li = document.createElement('li'); li.className = 'msg'; li.textContent = 'No subfolders'; list.appendChild(li); }
    }
    pickers.push({ refresh: () => { renderSelected(); browse(here); } });
    renderSelected();
    browse('');
  }

  // Folders added from the NAS library mount (LIBRARY_ROOT): saved as soon as you add or remove one
  function initNasAdd(el) {
    const root = el.dataset.root;
    let browsing = false, here = '';
    el.innerHTML = '<ul class="added"></ul><button class="ghost addBtn" type="button">＋ Add a folder from the NAS…</button>'
      + '<div class="nasBrowser" hidden><div class="crumb"></div><ul class="list"></ul></div>';
    const ul = el.querySelector('.added'), btn = el.querySelector('.addBtn'), box = el.querySelector('.nasBrowser');
    const crumb = box.querySelector('.crumb'), list = box.querySelector('.list');
    const mine = () => ((draft.addedFolders || {})[root] || []);
    const other = () => ((draft.addedFolders || {})[root === 'private' ? 'public' : 'private'] || []);
    async function saveAdded(next, msg) {
      const body = { addedFolders: { ...(draft.addedFolders || { public: [], private: [] }), [root]: next } };
      try {
        const saved = await api('api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        draft.addedFolders = saved.addedFolders;
        ['publicExcluded', 'privateExcluded', 'hideExceptions'].forEach((k) => { draft[k] = saved[k]; });
        foldersChanged = true;
        toast(msg, 1500);
      } catch (e) { toast('Could not save: ' + e.message, 4000); }
      render(); refreshPickers(); if (browsing) browse(here);
    }
    function render() {
      ul.innerHTML = '';
      mine().forEach((a) => {
        const li = document.createElement('li');
        const t = document.createElement('span'); t.textContent = `📁 ${a.name}`;
        const s = document.createElement('small'); s.textContent = '  NAS / ' + a.path.split('/').join(' / '); t.appendChild(s);
        const x = document.createElement('button'); x.type = 'button'; x.textContent = '✕'; x.title = `Stop playing ${a.path}`;
        x.onclick = () => saveAdded(mine().filter((y) => y.path !== a.path), `Removed ${a.name}`);
        li.append(t, x); ul.appendChild(li);
      });
      btn.textContent = browsing ? 'Done adding' : '＋ Add a folder from the NAS…';
      box.hidden = !browsing;
    }
    async function browse(p) {
      here = p;
      list.innerHTML = '<li class="msg">Loading…</li>';
      let data;
      try { data = await api(`api/nas?path=${encodeURIComponent(p)}`); }
      catch (e) { if (p) return browse(''); list.innerHTML = ''; const li = document.createElement('li'); li.className = 'msg'; li.textContent = e.message; list.appendChild(li); return; }
      if (here !== p) return;
      crumb.innerHTML = ''; list.innerHTML = '';
      if (!data.available) {
        const li = document.createElement('li'); li.className = 'msg';
        li.textContent = `The NAS isn't mounted. Add a read-only volume at ${data.mount} to the stack (for example /volume1:${data.mount}:ro) and redeploy once; after that, folders can be added here any time.`;
        list.appendChild(li); return;
      }
      const parts = p ? p.split('/') : [];
      const mk = (txt, target) => { const a = document.createElement('a'); a.textContent = txt; a.onclick = () => browse(target); return a; };
      crumb.appendChild(mk('NAS', ''));
      parts.forEach((part, i) => { crumb.append(' / '); crumb.appendChild(mk(part, parts.slice(0, i + 1).join('/'))); });
      if (data.parent !== null) {
        const li = document.createElement('li');
        const o = document.createElement('button'); o.className = 'open'; o.textContent = '⬑ Up'; o.onclick = () => browse(data.parent);
        li.appendChild(o); list.appendChild(li);
      }
      data.dirs.forEach((d) => {
        const li = document.createElement('li');
        const o = document.createElement('button'); o.className = 'open'; o.textContent = '📁 ' + d.name; o.title = 'Open to see its subfolders';
        o.onclick = () => browse(d.path);
        const a = document.createElement('button'); a.className = 'add';
        if (mine().some((x) => x.path === d.path)) { a.textContent = '✓ Added'; a.disabled = true; }
        else if (other().some((x) => x.path === d.path)) { a.textContent = root === 'private' ? 'Added as public' : 'Added as private'; a.disabled = true; }
        else {
          a.textContent = root === 'private' ? 'Add as private' : 'Add as public';
          a.onclick = () => saveAdded(mine().concat({ path: d.path }), `Added ${d.name} — it plays once you close Settings`);
        }
        li.append(o, a); list.appendChild(li);
      });
      if (!data.dirs.length) { const li = document.createElement('li'); li.className = 'msg'; li.textContent = 'No subfolders'; list.appendChild(li); }
    }
    btn.onclick = () => { browsing = !browsing; render(); if (browsing) browse(here); };
    render();
  }

  // Name rules: hide every folder with a given name, in both roots
  function renderNameRules() {
    const box = $('nameRules'); box.innerHTML = '';
    const list = draft.hideNames || [];
    if (!list.length) { const e = document.createElement('span'); e.className = 'note'; e.textContent = 'None yet.'; box.appendChild(e); }
    list.slice().sort((a, b) => a.localeCompare(b)).forEach((n) => {
      const c = document.createElement('span'); c.className = 'chip'; c.textContent = n;
      const x = document.createElement('button'); x.textContent = '✕'; x.title = `Stop hiding folders named ${n}`;
      x.onclick = () => {
        draft.hideNames = list.filter((y) => y !== n);
        draft.hideExceptions = (draft.hideExceptions || []).filter((t) => baseName(t.slice(t.indexOf(':') + 1)).toLowerCase() !== n.toLowerCase());
        refreshPickers();
      };
      c.appendChild(x); box.appendChild(c);
    });
    $('btnImmichPreset').hidden = IMMICH_SYSTEM.every((n) => list.map((y) => y.toLowerCase()).includes(n));
  }
  function addNameRules(newNames) {
    const have = new Set((draft.hideNames || []).map((n) => n.toLowerCase()));
    const add = newNames.map((n) => n.trim()).filter((n) => n && !/[\\/]/.test(n) && !have.has(n.toLowerCase()));
    if (!add.length) return;
    draft.hideNames = (draft.hideNames || []).concat(add);
    // individual entries the new rules now cover are no longer needed
    const lower = new Set(add.map((n) => n.toLowerCase()));
    let removed = 0;
    for (const k of ['publicExcluded', 'privateExcluded']) {
      const before = draft[k].length;
      draft[k] = draft[k].filter((f) => !lower.has(baseName(f).toLowerCase()));
      removed += before - draft[k].length;
    }
    refreshPickers();
    if (removed) toast(`Replaced ${removed} individual entr${removed === 1 ? 'y' : 'ies'} with the name rule`, 2500);
  }
  $('btnAddName').onclick = () => { addNameRules([$('nameInput').value]); $('nameInput').value = ''; };
  $('nameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('btnAddName').click(); } });
  $('btnImmichPreset').onclick = () => addNameRules(IMMICH_SYSTEM);

  $('btnSave').onclick = async () => {
    const body = {
      ...draft,
      videoDelay: parseFloat($('setVideoDelay').value),
      imageDuration: parseFloat($('setImageDuration').value),
      includeVideos: $('setVideos').checked,
      includeImages: $('setImages').checked,
      showInfo: $('setInfo').checked,
      fit: $('setFit').value,
      folderOrder: $('setFolderOrder').value,
      dateSource: $('setDateSource').value,
      resume: $('setResume').checked,
      transition: $('setTransition').value,
      kenBurns: $('setKenBurns').checked,
      privateIdleMinutes: parseFloat($('setIdleLock').value),
      showClock: $('setClock').checked,
      sleepEnabled: $('setSleep').checked,
      sleepFrom: $('setSleepFrom').value,
      sleepTo: $('setSleepTo').value,
      convertSchedule: $('setConvert').value,
      wakeMode: $('setWake').value,
      wakeMinutes: parseFloat($('setWakeMin').value),
      liveMode: $('setLive').value,
      burstSeconds: parseFloat($('setBurst').value),
      privateIncludesPublic: $('setPrivateIncludesPublic').checked,
    };
    let saved;
    try { saved = await api('api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
    catch (e) { toast('Save failed: ' + e.message, 4000); return; }
    const orderChanged = config.folderOrder !== saved.folderOrder || config.dateSource !== saved.dateSource;
    const filterChanged = config.liveMode !== saved.liveMode || config.burstSeconds !== saved.burstSeconds;
    config = { ...config, videoDelay: saved.videoDelay, imageDuration: saved.imageDuration, fit: saved.fit, showInfo: saved.showInfo,
      folderOrder: saved.folderOrder, dateSource: saved.dateSource, resume: saved.resume, transition: saved.transition, kenBurns: saved.kenBurns,
      privateIdleMinutes: saved.privateIdleMinutes, showClock: saved.showClock, sleepEnabled: saved.sleepEnabled, sleepFrom: saved.sleepFrom, sleepTo: saved.sleepTo,
      liveMode: saved.liveMode, burstSeconds: saved.burstSeconds, wakeMode: saved.wakeMode, wakeMinutes: saved.wakeMinutes };
    lastActivity = Date.now(); syncWake();
    if (filterChanged) { items = prepareItems(rawItems); folderBag = []; rebuildAhead(); }
    tickClock();
    if (orderChanged) { rebuildAhead(); updateInfo(); }
    imageAdj = 0; videoAdj = 0; updateTimeLabel();
    applyDisplay();
    await closeSettings();
    if (sourcesOf(saved) === draftSources) { toast('Saved', 1200); return; }
    toast('Saved — rescanning…', 1500);
    libScanning = true;
    setTimeout(async () => { await waitForScan(); await switchLibrary(); }, 300);
  };
  async function loadImmichStatus(refresh) {
    const box = $('immichStatus');
    if (!config.tools || !config.tools.immich) {
      box.textContent = 'Not connected. Set IMMICH_URL, IMMICH_API_KEY and IMMICH_PATH_MAP in .env to show your Immich albums and favourites in the folder list.';
      $('btnImmichRefresh').hidden = true; return;
    }
    $('btnImmichRefresh').hidden = false;
    box.textContent = refresh ? 'Refreshing…' : 'Checking…';
    let r;
    try { r = await api('api/immich/status' + (refresh ? '?refresh=1' : '')); } catch (e) { box.textContent = e.message; return; }
    const lines = [];
    if (r.error) lines.push('⚠ ' + r.error);
    else lines.push(`Connected to ${r.url}: ${r.albums} albums, ${r.people || 0} people, ${r.favourites} favourites.`);
    if (r.total) lines.push(`${r.matched} of ${r.total} Immich file paths matched your folders.`);
    if (r.unmatched && r.unmatched.length) lines.push('Unmatched paths look like: ' + r.unmatched.join(' , ') + ' — check IMMICH_PATH_MAP.');
    box.textContent = lines.join('\n');
    if (refresh) loadImmich();
  }
  async function loadConvertStatus() {
    const el = $('convertStatus');
    if (!config.tools || !config.tools.transcode) { el.textContent = 'Video conversion is not available (ffmpeg missing).'; return; }
    let r;
    try { r = await api('api/convert/status'); } catch { el.textContent = ''; return; }
    const parts = [`${r.converted} converted (${r.cacheGB} of ${r.capGB} GB)`];
    if (r.pending) parts.push(`${r.pending} waiting`);
    if (r.unchecked) parts.push(`${r.unchecked} not checked yet`);
    let line = parts.join(' · ') + '.';
    if (r.running && r.current) line += `\nConverting ${r.current} now${r.hw ? ' (Quick Sync)' : ''}.`;
    else if (r.stopReason === 'cache full') line += '\nThe conversion cache is full (CONVERT_CACHE_GB).';
    if (r.lastError) line += `\nLast problem: ${r.lastError}`;
    el.textContent = line;
  }
  async function loadHiddenList() {
    const ul = $('hiddenFiles'); ul.innerHTML = '<li class="empty">Loading…</li>';
    let list = [];
    try { list = (await api('api/hidden')).hidden; } catch { ul.innerHTML = ''; return; }
    ul.innerHTML = '';
    if (!list.length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'No hidden files. Use the 🚫 button to hide one.'; ul.appendChild(li); return; }
    list.forEach((h) => {
      const li = document.createElement('li');
      const sp = document.createElement('span'); sp.textContent = (h.root === 'private' ? '🔒 ' : '') + h.n;
      const b = document.createElement('button'); b.textContent = 'Show'; b.title = 'Play this file again';
      b.onclick = async () => { try { await mark(h.id, { hidden: false }); li.remove(); toast('It will play again after the next refresh', 1800); } catch (e) { toast(e.message); } };
      li.append(sp, b); ul.appendChild(li);
    });
  }
  async function waitForScan() {
    for (let i = 0; i < 600; i++) {
      try { const r = await api('api/library?scope=public&meta=1'); if (!r.scanning) return; } catch { return; }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  $('btnImmichRefresh').onclick = () => loadImmichStatus(true);
  $('btnRescan').onclick = async () => {
    try {
      await api('api/rescan', { method: 'POST' });
      $('libStatus').textContent = 'Scanning…';
      await waitForScan();
      await switchLibrary();
    } catch (e) { toast('Rescan failed: ' + e.message); }
  };

  function placeVersion() {}   // the version now sits in a fixed corner (kept for callers)


  // ---------- toolbar: split into two columns when it's taller than the window ----------
  function fitToolbar() {
    const c = $('controls');
    c.classList.remove('twocol'); c.style.gridTemplateRows = '';
    const avail = innerHeight - 34 - 56;   // leave room for the timeline and the version label in the corner
    if (c.getBoundingClientRect().height <= avail) return;
    const cells = [...c.children].filter((el) => !el.classList.contains('sep') && getComputedStyle(el).display !== 'none').length;
    c.classList.add('twocol');
    c.style.gridTemplateRows = `repeat(${Math.ceil(cells / 2)}, auto)`;
  }
  window.addEventListener('resize', fitToolbar);

  // ---------- boot ----------
  (async () => {
    try { config = await api('api/config'); }
    catch (e) { $('startMsg').textContent = 'Cannot reach server: ' + e.message; return; }
    applyDisplay();
    if (config.version) {
      $('version').textContent = 'v' + config.version;
      $('version').title = `Reelbox ${config.version}` + (config.build ? ` · build ${config.build}` : '');
      $('setVersion').textContent = `Reelbox ${config.version}` + (config.build ? ` · build ${config.build}` : '');
    }
    placeVersion();
    fitToolbar();
    tickClock();
    syncWake();
    started = true;
    $('startOverlay').hidden = true;
    updateButtons();
    await switchLibrary(true);   // starts playing right away (resuming if enabled)
    poll();
    wake();
  })();
})();
