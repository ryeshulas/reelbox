'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const video = $('video'), image = $('image'), preload = $('preload');
  const fill = $('progressFill');

  // ---------- state ----------
  let settings = null;
  let items = [];          // library from server
  let libVersion = -1;
  let libScanning = false;
  let queue = [];          // play order (grows as we go; earlier entries = history)
  let qi = -1;             // index into queue
  let cur = null;          // current item
  let hold = false;        // auto-advance paused
  let timer = null;        // { kind: 'image'|'after', total, remaining }
  let token = 0;           // guards stale async callbacks
  let started = false;
  let muted = false;
  try { muted = localStorage.getItem('reelbox.muted') === '1'; } catch {}

  const mediaUrl = (it) => 'media/' + it.id;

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
  function toast(msg, ms = 2500) {
    const t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }
  let iconTimer;
  function flash(symbol) {
    const c = $('centerIcon'); c.textContent = symbol; c.classList.add('show');
    clearTimeout(iconTimer); iconTimer = setTimeout(() => c.classList.remove('show'), 350);
  }
  async function api(path, opts) {
    const r = await fetch(path, opts);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  }
  const folderLabel = (f) => f === '' ? 'All media (root)' : '/' + f;

  // ---------- queue ----------
  function extendQueue() {
    if (!items.length) return;
    let batch = shuffle(items);
    const last = queue[queue.length - 1];
    if (last && batch.length > 1 && batch[0].id === last.id) batch.push(batch.shift());
    queue = queue.concat(batch);
  }
  function rebuildQueueAfterLibraryChange() {
    const keep = qi >= 0 ? queue.slice(0, qi + 1) : [];
    queue = keep;
    extendQueue();
  }

  // ---------- playback ----------
  function stopVideo() {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }

  function show(i) {
    if (!items.length) { toast('No media found — open Settings to choose folders'); return; }
    if (i < 0) return;
    while (i >= queue.length) extendQueue();
    qi = i; cur = queue[i]; timer = null;
    const my = ++token;
    updateInfo();

    if (cur.t === 'v') {
      image.hidden = true; image.removeAttribute('src');
      video.hidden = false;
      video.loop = hold;
      video.muted = muted;
      video.src = mediaUrl(cur);
      const p = video.play();
      if (p) p.catch((err) => {
        if (my !== token) return;
        if (err.name === 'NotAllowedError') {
          // Browser refused to autoplay with sound — fall back to muted so the show keeps going
          video.muted = true;
          video.play().catch(() => {});
          toast('Browser blocked sound — press M or the speaker to unmute');
        }
      });
    } else {
      stopVideo(); video.hidden = true;
      image.hidden = false;
      image.onload = () => { if (my === token) startTimer('image', settings.imageDuration); };
      image.onerror = () => { if (my === token) skipBroken(); };
      image.src = mediaUrl(cur);
    }
    preloadNext();
    updateButtons();
  }

  function skipBroken() {
    toast('Could not play ' + (cur ? cur.n.split('/').pop() : 'file') + ' — skipping');
    const my = token;
    setTimeout(() => { if (my === token) next(); }, 1200);
  }

  function preloadNext() {
    const n = queue[qi + 1];
    if (n && n.t === 'i') preload.src = mediaUrl(n);
  }

  function startTimer(kind, seconds) {
    const total = Math.max(0, seconds) * 1000;
    timer = { kind, total, remaining: total };
  }

  function next() { if (items.length) show(qi + 1); }
  function prev() {
    if (qi > 0) show(qi - 1);
    else { replay(); toast('Start of history'); }
  }

  function replay() {
    if (!cur) return;
    if (cur.t === 'v') {
      timer = null;
      video.currentTime = 0;
      video.play().catch(() => {});
      flash('↺');
    } else if (timer) {
      timer.remaining = timer.total; flash('↺');
    }
    updateButtons();
  }

  // Play/pause: for a video, pauses the video itself; for an image, freezes its timer (same as auto-advance pause)
  function togglePlay() {
    if (!cur) return;
    if (cur.t === 'v') {
      if (timer && timer.kind === 'after') { replay(); return; }  // ended & counting down → watch again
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
    if (cur && cur.t === 'v') video.loop = hold;   // while held, videos loop instead of ending
    $('holdBadge').hidden = !hold;
    updateButtons();
  }

  function setMuted(v) {
    muted = v; video.muted = v;
    try { localStorage.setItem('reelbox.muted', v ? '1' : '0'); } catch {}
    updateButtons();
  }

  video.addEventListener('ended', () => {
    if (hold) return;
    const d = Number(settings.videoDelay) || 0;
    if (d <= 0) next(); else startTimer('after', d);
    updateButtons();
  });
  video.addEventListener('error', () => { if (video.getAttribute('src')) skipBroken(); });
  video.addEventListener('play', updateButtons);
  video.addEventListener('pause', updateButtons);
  video.addEventListener('volumechange', () => { if (video.muted !== muted && !video.muted) setMuted(false); });

  // One animation loop drives timers and the progress bar
  let lastT = performance.now();
  function frame(t) {
    const dt = t - lastT; lastT = t;
    if (timer && !hold && !document.hidden) {
      timer.remaining -= dt;
      if (timer.remaining <= 0) { timer = null; next(); }
    }
    let pct = 0, countdown = false;
    if (timer) {
      if (timer.kind === 'image') pct = timer.total ? 1 - timer.remaining / timer.total : 1;
      else { pct = timer.total ? timer.remaining / timer.total : 0; countdown = true; }
    } else if (cur && cur.t === 'v' && video.duration) {
      pct = video.currentTime / video.duration;
    }
    fill.style.width = (Math.max(0, Math.min(1, pct)) * 100).toFixed(2) + '%';
    fill.classList.toggle('countdown', countdown);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ---------- UI updates ----------
  const PLAY_PATH = 'M7 4v16l13-8z';
  const PAUSE_PATH = 'M7 4h4v16H7zM13 4h4v16h-4z';
  const SOUND_PATH = 'M4 9v6h4l5 5V4L8 9zm12.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4z';
  const MUTE_PATH = 'M4 9v6h4l5 5V4L8 9zm12.6-1.4L15.2 9l2.6 3-2.6 3 1.4 1.4 2.6-3 2.6 3 1.4-1.4-2.6-3 2.6-3-1.4-1.4-2.6 3z';
  function updateButtons() {
    let playing;
    if (cur && cur.t === 'v') playing = !video.paused && !(timer && timer.kind === 'after');
    else playing = !hold;
    $('icoPlay').innerHTML = `<path d="${playing ? PAUSE_PATH : PLAY_PATH}"/>`;
    $('icoMute').innerHTML = `<path d="${muted ? MUTE_PATH : SOUND_PATH}"/>`;
    $('btnHold').classList.toggle('off', hold);
    // keep controls visible whenever something is paused
    document.body.classList.toggle('paused', !playing);
  }
  function updateInfo() {
    if (!cur) return;
    $('infoName').textContent = cur.n.split('/').pop();
    $('infoName').title = cur.n;
    $('infoPos').textContent = `${cur.n.includes('/') ? cur.n.split('/').slice(0, -1).join('/') : ''}`;
  }
  function applyDisplaySettings() {
    document.body.classList.toggle('cover', settings.fit === 'cover');
    document.body.classList.toggle('noinfo', !settings.showInfo);
  }

  // auto-hide controls
  let idleTimer;
  function wake() {
    document.body.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!$('settings').hidden || document.body.classList.contains('paused')) return wake();
      document.body.classList.add('idle');
    }, 3000);
  }
  ['mousemove', 'pointerdown', 'keydown'].forEach((e) => document.addEventListener(e, wake, { passive: true }));

  // ---------- input ----------
  $('btnPrev').onclick = prev;
  $('btnNext').onclick = next;
  $('btnPlay').onclick = togglePlay;
  $('btnReplay').onclick = replay;
  $('btnHold').onclick = () => { setHold(!hold); toast(hold ? 'Auto-advance paused' : 'Auto-advance on', 1200); };
  $('btnMute').onclick = () => setMuted(!muted);
  $('btnFull').onclick = toggleFullscreen;
  $('btnSettings').onclick = openSettings;

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen?.().catch(() => {});
  }

  // tap = play/pause, swipe up = next, swipe down = previous
  let down = null;
  const stage = $('stage');
  stage.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, t: Date.now() }; });
  stage.addEventListener('pointerup', (e) => {
    if (!down || !started) return;
    const dx = e.clientX - down.x, dy = e.clientY - down.y;
    down = null;
    if (Math.abs(dy) > 60 && Math.abs(dy) > Math.abs(dx)) { dy < 0 ? next() : prev(); }
    else if (Math.abs(dx) > 80) { dx < 0 ? next() : prev(); }
    else if (Math.abs(dx) < 10 && Math.abs(dy) < 10) togglePlay();
  });
  stage.addEventListener('dblclick', toggleFullscreen);
  let wheelLock = 0;
  stage.addEventListener('wheel', (e) => {
    if (!started || Date.now() < wheelLock || Math.abs(e.deltaY) < 30) return;
    wheelLock = Date.now() + 700;
    e.deltaY > 0 ? next() : prev();
  }, { passive: true });

  document.addEventListener('keydown', (e) => {
    if (!$('settings').hidden) { if (e.key === 'Escape') closeSettings(); return; }
    if (!started) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('btnStart').click(); } return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    switch (e.key) {
      case ' ': case 'k': case 'K': e.preventDefault(); togglePlay(); break;
      case 'r': case 'R': case '0': replay(); break;
      case 'ArrowRight': case 'ArrowDown': case 'n': case 'N': e.preventDefault(); next(); break;
      case 'ArrowLeft': case 'ArrowUp': case 'p': case 'P': e.preventDefault(); prev(); break;
      case 'a': case 'A': $('btnHold').click(); break;
      case 'm': case 'M': setMuted(!muted); break;
      case 'f': case 'F': toggleFullscreen(); break;
      case 's': case 'S': openSettings(); break;
    }
  });

  // ---------- library ----------
  async function refreshLibrary() {
    try {
      const lib = await api('api/library?since=' + libVersion);
      libScanning = lib.scanning;
      if (lib.items) {
        const first = libVersion < 0;
        libVersion = lib.version;
        items = lib.items;
        if (!first && started) rebuildQueueAfterLibraryChange();
        if (started && !cur && items.length) show(0);
      }
      updateStatus(lib);
    } catch (e) {
      updateStatus({ error: e.message });
    }
    setTimeout(refreshLibrary, libScanning ? 3000 : 60000);
  }

  function updateStatus(lib) {
    const vids = items.filter((i) => i.t === 'v').length, imgs = items.length - vids;
    const txt = lib.error ? 'Error: ' + lib.error
      : libScanning ? `Scanning… (${items.length} so far)`
      : `${vids} videos · ${imgs} images`;
    $('libStatus').textContent = txt;
    if (!started) {
      const btn = $('btnStart'), msg = $('startMsg');
      if (!settings.folders.length) {
        msg.textContent = 'No folders selected yet.';
        btn.textContent = 'Choose folders'; btn.disabled = false; btn.dataset.mode = 'settings';
      } else if (!items.length) {
        msg.textContent = libScanning ? 'Scanning your folders…' : 'No playable media found in the selected folders.';
        btn.textContent = 'Choose folders'; btn.disabled = libScanning; btn.dataset.mode = 'settings';
      } else {
        msg.textContent = txt;
        btn.textContent = '▶ Start'; btn.disabled = false; btn.dataset.mode = 'start';
      }
    }
  }

  $('btnStart').onclick = () => {
    if ($('btnStart').dataset.mode === 'settings') { openSettings(); return; }
    started = true;
    $('startOverlay').hidden = true;
    queue = []; qi = -1; extendQueue();
    show(0);   // runs inside the click, so the browser allows sound
    wake();
  };

  // ---------- settings panel ----------
  let draft = null;
  function openSettings() {
    draft = JSON.parse(JSON.stringify(settings));
    $('setSubfolders').checked = draft.includeSubfolders;
    $('setVideoDelay').value = draft.videoDelay;
    $('setImageDuration').value = draft.imageDuration;
    $('setVideos').checked = draft.includeVideos;
    $('setImages').checked = draft.includeImages;
    $('setInfo').checked = draft.showInfo;
    $('setFit').value = draft.fit;
    renderSelected();
    browse(draft.folders[0] ? draft.folders[0].split('/').slice(0, -1).join('/') : '');
    $('settings').hidden = false;
  }
  function closeSettings() { $('settings').hidden = true; draft = null; }
  $('btnCloseSettings').onclick = closeSettings;
  $('settings').addEventListener('pointerdown', (e) => { if (e.target.id === 'settings') closeSettings(); });

  function renderSelected() {
    const ul = $('selectedFolders'); ul.innerHTML = '';
    if (!draft.folders.length) {
      const li = document.createElement('li'); li.className = 'empty';
      li.textContent = 'None yet — add folders from the list below.'; ul.appendChild(li); return;
    }
    draft.folders.forEach((f) => {
      const li = document.createElement('li');
      const s = document.createElement('span'); s.textContent = folderLabel(f);
      const b = document.createElement('button'); b.textContent = '✕'; b.title = 'Remove';
      b.onclick = () => { draft.folders = draft.folders.filter((x) => x !== f); renderSelected(); browse(currentBrowse); };
      li.append(s, b); ul.appendChild(li);
    });
  }

  let currentBrowse = '';
  async function browse(p) {
    currentBrowse = p;
    const list = $('browserList'), crumb = $('browserPath');
    list.innerHTML = '<li class="msg">Loading…</li>';
    let data;
    try { data = await api('api/browse?path=' + encodeURIComponent(p)); }
    catch (e) {
      if (p) return browse('');
      list.innerHTML = ''; const li = document.createElement('li'); li.className = 'msg';
      li.textContent = e.message; list.appendChild(li); return;
    }
    if (currentBrowse !== p) return;
    // breadcrumb
    crumb.innerHTML = '';
    const parts = p ? p.split('/') : [];
    const mk = (label, target) => { const a = document.createElement('a'); a.textContent = label; a.onclick = () => browse(target); return a; };
    crumb.appendChild(mk('Media', ''));
    parts.forEach((part, i) => { crumb.append(' / '); crumb.appendChild(mk(part, parts.slice(0, i + 1).join('/'))); });

    list.innerHTML = '';
    const row = (label, target, cls, canOpen) => {
      const li = document.createElement('li'); if (cls) li.className = cls;
      const o = document.createElement('button'); o.className = 'open'; o.textContent = label;
      if (canOpen) o.onclick = () => browse(target);
      const a = document.createElement('button'); a.className = 'add';
      const added = draft.folders.includes(target);
      a.textContent = added ? '✓ Added' : '+ Add'; a.disabled = added;
      a.onclick = () => { draft.folders.push(target); renderSelected(); browse(currentBrowse); };
      li.append(o, a); list.appendChild(li);
    };
    row(p ? 'This folder' : 'All media (root)', p, 'here', false);
    if (data.parent !== null) {
      const li = document.createElement('li');
      const o = document.createElement('button'); o.className = 'open'; o.textContent = '⬑ Up';
      o.onclick = () => browse(data.parent); li.appendChild(o); list.appendChild(li);
    }
    data.dirs.forEach((d) => row('📁 ' + d.name, d.path, '', true));
    if (!data.dirs.length) { const li = document.createElement('li'); li.className = 'msg'; li.textContent = 'No subfolders'; list.appendChild(li); }
  }

  $('btnSave').onclick = async () => {
    const body = {
      ...draft,
      includeSubfolders: $('setSubfolders').checked,
      videoDelay: parseFloat($('setVideoDelay').value),
      imageDuration: parseFloat($('setImageDuration').value),
      includeVideos: $('setVideos').checked,
      includeImages: $('setImages').checked,
      showInfo: $('setInfo').checked,
      fit: $('setFit').value,
    };
    const prevSources = JSON.stringify([settings.folders, settings.includeSubfolders, settings.includeVideos, settings.includeImages]);
    try {
      settings = await api('api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch (e) { toast('Save failed: ' + e.message, 4000); return; }
    applyDisplaySettings();
    closeSettings();
    const changed = prevSources !== JSON.stringify([settings.folders, settings.includeSubfolders, settings.includeVideos, settings.includeImages]);
    if (changed) { libScanning = true; toast('Saved — rescanning folders…'); setTimeout(refreshNow, 400); }
    else toast('Saved', 1200);
    if (!started) updateStatus({});
  };
  $('btnRescan').onclick = async () => {
    try { await api('api/rescan', { method: 'POST' }); libScanning = true; $('libStatus').textContent = 'Scanning…'; setTimeout(refreshNow, 400); }
    catch (e) { toast('Rescan failed: ' + e.message); }
  };
  let refreshPending = false;
  async function refreshNow() {
    if (refreshPending) return; refreshPending = true;
    try {
      const lib = await api('api/library?since=' + libVersion);
      libScanning = lib.scanning;
      if (lib.items) { libVersion = lib.version; items = lib.items; if (started) { rebuildQueueAfterLibraryChange(); if (!cur && items.length) show(qi + 1); } }
      updateStatus(lib);
      if (lib.scanning) { refreshPending = false; return setTimeout(refreshNow, 1500); }
    } catch {}
    refreshPending = false;
  }

  // ---------- boot ----------
  (async () => {
    try { settings = await api('api/settings'); }
    catch (e) { $('startMsg').textContent = 'Cannot reach server: ' + e.message; return; }
    applyDisplaySettings();
    updateButtons();
    refreshLibrary();
  })();
})();
