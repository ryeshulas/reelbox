# Changelog

The version is set in `package.json`. It is shown under the toolbar in the app, and each release is published
as `ghcr.io/ryeshulas/reelbox:<version>` as well as `:latest`.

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
