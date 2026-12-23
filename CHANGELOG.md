# Changelog

The version is set in `package.json`. It is shown under the toolbar in the app, and each release is published
as `ghcr.io/ryeshulas/reelbox:<version>` as well as `:latest`.

## 1.14.0 — 2026-12-23

- Repeat this video: a 🔁 button (or Y) that appears while a video is showing — on desktop and in the phone toolbar.
  The video plays over and over until you press it again (then auto-advance carries on as usual) or move to another
  item. A blue "Repeating this video" badge shows while it's on

## 1.13.1 — 2026-12-22

- Fix: freezes/lock-ups with large libraries. Once anything had been favourited or hidden, every player re-downloaded
  the whole library and rebuilt its queue on each check (every 20 s, every 2 s during a scan). Now an unchanged
  library is never re-sent
- Rescans that find no changes no longer make players reload; capture dates read in the background are published
  once at the end (not every 2,000 files); pre-converted videos are announced at most once a minute
- While files keep arriving (e.g. during a big copy), rescans are spaced further apart when they take long
- The library list is gzip-compressed (about 20× smaller)

## 1.13.0 — 2026-12-22

- Drag & drop: drop photos or videos from your computer onto the Reelbox window to show them right away. They play
  straight from your computer (nothing is uploaded), stay on screen until you move on, and Next/swipe goes back to
  your library where you left off. Several files at once are shown in turn. Zoom, rotate, speed and saving a paused
  frame work; favourite, hide, download, clip and cast are for library files only. Details shows the file's size,
  type and dimensions

## 1.12.0 — 2026-12-22

- Clip videos: the scissors button (or E; on phones Menu → Clip part of this video) opens a clip bar. Set the start
  and end (Set to now, or type m:ss.s), preview it, and save. Exact re-encodes to H.264/AAC MP4, frame-accurate,
  with your rotation applied; Fast copies the original streams and starts at the nearest keyframe before the start.
  Save to this device (desktop Chrome/Edge let you pick any folder; other browsers download) or to any folder inside
  a writable `/media/save` mount on the NAS, where new folders can be created; existing files are never overwritten.
  Saving to the NAS always asks for the PIN; clipping a private video does too

## 1.11.0 — 2026-12-22

- Add folders on the fly: mount a whole NAS volume read-only at `/media/library` once, then add any folder inside it
  as private or public from Settings (＋ Add a folder from the NAS…). Added folders appear at the top of that root,
  play as soon as Settings closes, are watched for new files, and can be removed with ✕. A folder can't be both;
  a private folder inside a public one is never played in public mode. The existing `/media/public` and
  `/media/private` mounts keep working alongside
- Zoomed snapshots: saving the paused frame (camera button or C) while zoomed in saves exactly the part on screen,
  at the video's own resolution (rotation included); not zoomed, it saves the whole frame as before

## 1.10.0 — 2026-12-21

- Button usage: Reelbox counts which controls you use and how (toolbar, phone Menu, ⋯ menu, keys, swipe, tap,
  wheel, pinch), separately for phone and desktop layouts. Settings → Button usage (desktop only) shows the counts,
  sortable by phone, desktop or last used, with Reset. Counts only, never which file was showing; kept in
  `/config/usage.json`

## 1.9.1 — 2026-12-14

- "Back to 100%" button (magnifier with a 1) right under zoom out; it only appears while zoomed in, so one tap
  takes you back to the whole picture and swiping/tapping moves between items again

## 1.9.0 — 2026-12-14

- Zoom in / zoom out buttons on the toolbar (phones too): 1.5x steps toward the middle of the screen, up to 8x,
  and they work while a video keeps playing; drag to look around
- Pinch and Ctrl+wheel zoom now also work on playing videos; a zoomed video still moves on when it ends,
  while a zoomed photo waits as before
- On desktop windows too short for the toolbar in one column (e.g. 1366x768, 1280x720), it splits into two
  columns so every button stays on screen

## 1.8.0 — 2026-12-14

- Phones: a short toolbar (Folders, Favourite, Settings, Menu); Menu opens a labelled panel with every action,
  grouped as Playback, This item and Screen, plus wait time, video speed and photos/videos
- Press and hold a toolbar button on a touch screen to see its name, without pressing it
- Folder list: ▶ on any folder that has folders inside plays it with everything inside, so you can start at a year
  without digging down to a month (with "Any folder", playback moves on once that whole folder has played)

## 1.7.1 — 2026-12-08

- Fix: files were left open when a download was cut short (skipping or seeking a video), which on a NAS share
  could block deleting or moving those files until Reelbox restarted

## 1.7.0 — 2026-12-08

- Folder list: "After this folder: Any folder / Stay inside it". Stay inside keeps playback within the folder you
  picked (it and all its subfolders, each subfolder in date order, picked at random), then starts over; a label at
  the top shows where you are, with ✕ to play from all folders again. In this mode a folder that only holds
  subfolders can be picked directly. Next-folder and random order also stay inside it. The choice is remembered per device.

## 1.6.0 — 2026-11-28

- ⋯ → Show: Both / Photos / Videos (or V) limits playback to photos or videos for the current session only;
  a reload or new visit plays both again

## 1.5.0 — 2026-11-28

- Hidden folders list starts collapsed ("🚫 N hidden folders ▸"), groups entries under their parent folder, and has a
  filter box when it gets long
- Hide by name: hide every folder with a given name in both roots, with a one-click "Hide Immich's system folders";
  adding a rule replaces the individual entries it covers
- "Show here" makes an exception to a name rule for one folder; the folder browser still lists every folder and its
  status, including inside hidden folders

## 1.4.0 — 2026-11-27

- Keep the screen on (Settings → Screen): always while Reelbox is open, for a set number of minutes after the last
  touch, or leave it to the device. Uses the Screen Wake Lock API over HTTPS, with a silent-video fallback otherwise.
  The screen is allowed to sleep during the overnight screen-off hours.

## 1.3.0 — 2026-11-27

- Install as an app: home-screen icon, opens full-screen (⋯ → Install as app; needs HTTPS)
- Immich people: named people from Immich appear in the folder list
- Live Photos: the still and its clip are paired; play the motion clip (default), the still only, or both
- Skip burst shots: photos taken within 2 s of the previous one in the same folder are skipped (Settings; 0 turns it off)
- Videos browsers can't play are converted in the background (overnight by default) and kept, so they start
  instantly and seek freely; status in Settings → Video conversion
- New files appear within seconds (the server watches the folders), plus a "Recently added" entry in the folder list
- Docker image now includes time-zone data, so the container's TZ is honoured

## 1.2.1 — 2026-11-27

- Version number moved to the top-right corner (it could end up under the timeline on some desktop screens); also shown at the bottom of Settings

## 1.2.0 — 2026-11-27

- Details is now a toggle (⋯ → Show/Hide details, the ✕ on the details, or I) that stays open and follows each item
- Desktop: details show on the left; phones: the picture moves to the top and details show underneath
- Much smaller details font, and an opacity slider (remembered per device)
- ¼× playback speed

## 1.1.0 — 2026-11-27

- Private mode locks itself after a set number of idle minutes (Settings, default 10)
- Hardware video conversion with Intel Quick Sync when the GPU is passed into the container; falls back to software
- Details panel (ⓘ / I): date taken, camera, exposure, size, length, and a map when the photo has a location
- Search (/): the folder panel search now also finds files, with "Play N matching files"
- Playback speed for videos (½× to 2×, or [ and ])
- Cast to TV: Chromecast from Chrome when Reelbox is opened over HTTPS; AirPlay from Safari for videos
- Immich albums and favourites in the folder list (IMMICH_URL, IMMICH_API_KEY, IMMICH_PATH_MAP)
- Optional clock in the corner, and a nightly screen-off schedule (tap to wake for 15 minutes)
- New ⋯ More button on the toolbar for details, speed and casting

## 1.0.1 — 2026-11-27

- File name and folder path are always shown (no longer fade out), in a smaller font

## 1.0.0 — 2026-11-27

First tracked version. Includes everything built so far:

- Full-screen player for videos and images, folder by folder in date order, or fully random
- Public and private media roots; private media and Settings behind a PIN from `.env`
- Hide folders in Settings; everything else under each root plays
- Folder list (collapsed tree) to pick where to start; next-random-folder button
- Timeline with seeking; − / + adjust image time and post-video pause in 0.5 s steps
- Tap / swipe / mouse-wheel / keyboard navigation; always-visible toolbar on the right
- Zoom (pinch, Ctrl+wheel, double-tap) and rotate; download the current file; save a paused video frame
- Sort by date taken (photo and video metadata), with file-date fallback
- HEIC photos converted to JPEG; videos the browser can't play converted on the fly
- Favourites (with a Favourites entry in the folder list) and hide-a-single-file with Undo
- Resume where each device left off (public mode)
- Fade transitions and optional Ken Burns pan-and-zoom on photos
- Starts playing on page load; hidden spot at the bottom of the toolbar switches to private mode
