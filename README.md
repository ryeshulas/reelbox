# Reelbox

A self-hosted, TikTok-style shuffle player for your own videos and images. Point it at folders, open the web UI, and it plays everything in random order — full screen, with sound.

- Node.js standard library only; the Alpine image adds ffmpeg, exiftool and vips for dates, HEIC and video conversion
- Public folders play for anyone; private folders and Settings are behind a PIN
- Plays everything under each root except folders you hide; timing and display options set from the web UI (saved to `/config/settings.json`)
- Timeline shows elapsed and total time for every video and image
- Videos play with sound; images show for a set time; configurable pause after each video
- Rescans automatically (default every 30 min), on save, or with the **Rescan** button
- Skips NAS housekeeping folders (`@eaDir`, `#recycle`, `#snapshot`, etc.) and hidden files

## Run it

GitHub Actions builds the image on every push to `main` and publishes it to
`ghcr.io/ryeshulas/reelbox:latest` (amd64 + arm64), so there's nothing to build on the server.

1. Put `docker-compose.yml` and `.env` in a folder (or a Dockhand stack). Copy `.env.example` to `.env` and set:
   - `PIN`: unlocks private folders and the settings panel
   - `PUBLIC_MEDIA_PATH` / `PRIVATE_MEDIA_PATH`: host folders for the two media roots (mounted read-only)
   - `CONFIG_PATH`: NAS folder for Reelbox's settings (must be writable by `PUID`/`PGID`)
   - `PORT` (default `8788`), `PUID`/`PGID` (a user that can read the media; run `id <username>` on the NAS)
2. `sudo docker compose up -d`
3. Open `http://<host>:8788`. Everything under the public root plays right away. To leave folders out, click ⚙, enter the PIN, and mark them **Hide**.

**Private auto-lock.** Private mode returns to public after the number of idle minutes set in Settings (default
10; 0 turns it off).

**Details.** ⋯ → Show details (or I) turns on a details display that follows each item: on a desktop it sits on the left, on a phone the picture moves to the top and the details sit underneath. It has an opacity slider (remembered per device) and closes from the menu, its ✕, or I. It shows when a photo or video was taken, the camera and exposure, size, length, and a
small OpenStreetMap map when it has a location (the map loads from openstreetmap.org).

**Casting.** ⋯ → Cast to TV uses Chromecast from Chrome, which only works when Reelbox is opened over **HTTPS**
(e.g. through your reverse proxy or Cloudflare tunnel), and the Chromecast must be able to reach that same address.
In Safari it opens the AirPlay picker for videos. Items keep changing on the TV as they do in the browser.

**Keep the screen on.** Settings → Screen keeps phones and tablets from dimming and locking while Reelbox is open:
always, for a number of minutes after the last touch (then the device's own timeout applies), or off. Over HTTPS it
uses the browser's Screen Wake Lock; over plain HTTP it falls back to a silent background video, which works on most
devices but less reliably.

**Clock and sleep.** Settings → Clock and sleep shows a dim clock in the corner and can black the screen and pause
playback overnight; tap the black screen to wake it for 15 minutes.

**Immich.** Set `IMMICH_URL`, `IMMICH_API_KEY` and `IMMICH_PATH_MAP` in `.env` and the folder list gains *Immich
favourites*, *Immich albums* and *Immich people* (people you've named in Immich). Reelbox plays the files from its own folders, so `IMMICH_PATH_MAP` says where
Immich's files are: `<path as Immich sees it>=<public|private>/<folder in Reelbox>`. Settings → Immich shows how many
paths matched and examples of any that didn't, which tells you what the left-hand side should be.

**Hardware video conversion.** On an Intel NAS, uncomment the `devices` and `group_add` lines in the compose file and set
`RENDER_GID` in `.env` (`stat -c %g /dev/dri/renderD128`). Reelbox then converts videos with Quick Sync, and falls
back to software automatically if that fails. The startup log shows `vaapi yes` when it's active.

**Install as an app.** ⋯ → Install as app (or your browser's *Install* / *Add to Home Screen*) puts Reelbox on a
phone, tablet or desktop with its own icon, opening full-screen. Browsers only allow this over HTTPS.

**Live Photos.** An iPhone Live Photo is a still plus a short clip with the same name (`IMG_1234.HEIC` + `IMG_1234.MOV`).
By default Reelbox plays the clip in the still's place; Settings → Play order can show the still only, or both.

**Burst shots.** Photos taken within 2 seconds of the previous photo in the same folder are skipped (uses the date
taken; favourites are never skipped). Change or turn off in Settings → Play order.

**Video conversion ahead of time.** Videos browsers can't decode are converted in the background and kept in
`/config/cache/video` (capped by `CONVERT_CACHE_GB`, default 100). By default this runs overnight (1–6 am, container
time zone); Settings → Video conversion can run it whenever idle or turn it off. Uses Quick Sync when available.
Until a video is converted it still plays through live conversion.

**New files and Recently added.** The server watches the media folders, so new files appear within about half a
minute without waiting for the scheduled rescan. The folder list's **Recently added** plays files added in the last
30 days, newest first. (If watching isn't possible, e.g. too many folders for the system's watch limit, the log says so
and the periodic rescan still works. `WATCH=off` disables it.)

**Versions.** The app version (from `package.json`) shows in the top-right corner and at the bottom of Settings; hover it to see the exact build.
Each release is also published as `ghcr.io/ryeshulas/reelbox:<version>` (e.g. `:1.0.0`) if you want to pin one.
See [CHANGELOG.md](CHANGELOG.md) for what changed in each version.

To update: `sudo docker compose up -d` (the compose file sets `pull_policy: always`, so this fetches the newest image), or redeploy in Dockhand.
Tagging a release (`git tag v1.1.0 && git push --tags`) also publishes `:1.1.0` and `:1.1` tags if you'd rather pin a version.

If the GHCR package is private, log in once with a GitHub token that has `read:packages`:
`echo <token> | sudo docker login ghcr.io -u ryeshulas --password-stdin` (or add it as a registry in Dockhand).

To build locally instead, replace the `image:` line with `build: .` and run `sudo docker compose up -d --build`.

## Public and private media

- Everything under the **public** root (`PUBLIC_MEDIA_PATH`) plays by default to anyone who opens the page, except folders you mark **Hide** in Settings (a hidden folder's subfolders are hidden too). Settings → **Hide by name** hides every folder with a given name (e.g. `thumbs`) in both roots, with a one-click option for Immich's system folders; *show here* in the folder browser makes an exception for one folder. The folder browser always lists every folder with its status, so you can find and show anything again.
- Everything under the **private** root (`PRIVATE_MEDIA_PATH`) plays only after the PIN is entered, again minus any hidden folders. The toolbar (a column down the right side) has a blank,
  unlabeled spot at the bottom of the column. Click it to get the PIN prompt, and click it again to lock and go back to public.
  You can choose whether private mode also mixes in the public folders.
- The **Settings** panel also needs the PIN every time it's opened (unless you're already in private mode).
- The unlock lives only in that browser tab's memory: reloading the page always returns to public and locked.
  On the server it also expires after `SESSION_HOURS`.
- Private files are never listed or served without a valid unlock. Five wrong PINs in a row lock out further
  attempts, starting at 30 seconds and doubling each time.
- If `PIN` is left empty, nothing is protected (the server logs a warning).

### Environment variables (container)

| Variable | Default | Meaning |
|---|---|---|
| `PIN` | unset | PIN for private folders and settings |
| `PORT` | `8788` | Listen port inside the container |
| `PUBLIC_ROOT` / `PRIVATE_ROOT` | `/media/public` / `/media/private` | Container paths of the two roots (the compose file mounts these) |
| `CONFIG_DIR` | `/config` | Where settings are saved |
| `RESCAN_INTERVAL_MINUTES` | `30` | Automatic rescan interval; `0` disables |
| `SESSION_HOURS` | `12` | Server-side lifetime of a PIN unlock |
| `HEIC_CACHE_MB` | `2000` | Size cap for converted HEIC photos in `/config/cache/heic` |
| `HW_ACCEL` | `auto` | `auto` uses Intel Quick Sync when `/dev/dri` is passed in; `none` turns it off |
| `IMMICH_URL` / `IMMICH_API_KEY` / `IMMICH_PATH_MAP` | unset | Immich connection (see above) |
| `CONVERT_CACHE_GB` | `100` | Size cap for pre-converted videos in `/config/cache/video` |
| `WATCH` | `auto` | Watch media folders for new files; `off` relies on the periodic rescan |
| `MAX_TRANSCODES` | `2` | Video conversions allowed at once (oldest is stopped first) |
| `AUTH_USER` / `AUTH_PASS` | unset | Optional HTTP basic auth on the whole site |

`/healthz` is always open (no auth) for health checks and reverse proxies.

## Controls

| Action | Button | Keyboard | Touch / mouse |
|---|---|---|---|
| Pause / resume | | Space or K | Tap / click the screen |
| Restart the current video (or image timer) | ↺ | R | |
| Next / previous | | → ↓ / ← ↑ | Swipe up / down or left / right (finger or mouse drag), mouse wheel |
| Choose a folder to play | ☰ | L | |
| Favourite / unfavourite | ♥ | H | |
| Never show this file again (with Undo) | 🚫 | X | |
| Rotate 90° clockwise | ⟳ | T | |
| More: details, speed, cast | ⋯ | | |
| Show / hide details | ⋯ → Show details, or ✕ on the details | I | |
| Playback speed | ⋯ → Speed | [ / ] | |
| Photos only / videos only (this session) | ⋯ → Show | V | |
| Search folders and files | ☰ | / | |
| Download the current file | ⤓ | D | |
| Save the paused video frame as a JPEG | 📷 | C | |
| Skip to the next random folder | 📁⏭ | G or Shift+→ | |
| Wait 0.5 s less / more | − / + | - / + | |
| Pause auto-advance (stay on this item) | Auto | A | |
| Folder-by-folder ↔ random order | 📁 / 🔀 | O | |
| Mute / unmute | 🔊 | M | |
| Fullscreen | ⛶ | F | Double-click a playing video |
| Zoom in / out (also while a video plays) | 🔍+ / 🔍− / 🔍1 (back to 100%, shown only while zoomed) | Z or Esc resets | Pinch, Ctrl/⌘ + wheel, trackpad pinch; double-click/double-tap a spot on photos and paused videos; drag to move around |
| Settings (PIN) | ⚙ | | |

**Dates.** "Date order" uses the date each photo or video was *taken* (read from its metadata with exiftool),
falling back to the file's modified date when there isn't one. Dates are read in the background after a scan and
cached in `/config/cache/meta.json`, so only new or changed files are read again. Settings can switch back to file dates.

**Formats.** HEIC/HEIF photos (iPhone) are converted to JPEG when shown, at up to 3840 px, and cached in
`/config/cache/heic` (capped by `HEIC_CACHE_MB`, oldest removed first). Videos the browser can't decode (HEVC/H.265
on most PCs, AVI, WMV, MPEG, some MKV) are converted to H.264 by ffmpeg while they play. The timeline and seeking
still work, but conversion uses CPU on the server and seeking restarts it. Downloads always give the original file.

**Favourites and hiding.** ♥ marks a favourite; the folder list then shows a **Favourites** entry at the top that
plays them all in date order. 🚫 hides a single file (with Undo); hidden files are listed in Settings where you can
show them again. Both are stored in `/config/marks.json`.

**Resume.** Each browser remembers where it was in public mode (folder, item and video position) and picks up there
on the next visit. Private mode is never remembered. Turn this off in Settings.

**Transitions.** Items fade between each other by default (Settings → Display → Transition). Optional *slow pan &
zoom* gives photos a gentle Ken Burns movement for the length of their display time.

**Play order.** By default Reelbox picks a random folder and plays everything in it in date order
(file modified date, oldest first; switch to newest first in Settings). When the folder is finished it picks
another random folder, and every folder plays once before any repeats. Each subfolder counts as its own
folder. The info line shows the folder and position, e.g. `Vacation 2024 · 3 of 27`. The folder/shuffle
button (or **O**) switches to fully random order across everything and back. Each page load starts in
folder mode. Private mode uses the same rules.

**Timing.** Settings holds the default image display time and the pause after each video. The − / + buttons
in the toolbar change the one that applies to what's on screen (image time while an image shows, the pause after a
video while a video plays) in 0.5 s steps, for this browser session. The value turns orange while it differs from
the default, and it resets on page reload or when you save new defaults.

**On phones** the toolbar is short: Folders, Favourite, Settings and **Menu**. Menu opens a panel with every action
by name (Playback, This item, Screen), plus wait time, video speed and photos/videos. On any touch screen, press and
hold a toolbar button to see its name without pressing it.

**Adding folders from Settings.** Mount a whole NAS volume read-only at `/media/library` (for example
`- /volume1:/media/library:ro`) and redeploy once. After that, Settings → Public folders / Private folders →
＋ Add a folder from the NAS… lets you pick any folder inside it; it's saved straight away and plays when Settings closes.
Added folders sit at the top level of that root next to anything mounted at `/media/public` or `/media/private`, and
use the folder's name (with "(2)" added if that name is taken). Remove one with ✕. A folder can only be public or
private, and a private folder inside a public one is skipped in public mode. Set `LIBRARY_ROOT` to use another path.

**Drag & drop.** Drop photos or videos from your computer onto the window to show them immediately. They're played
from your computer (not uploaded or added to the library) and stay up until you press next, which returns to your
library. Formats depend on your browser — e.g. HEIC photos and HEVC videos usually only work in Safari.

**Clips.** Press the scissors button (or E) on a video to open the clip bar: set start and end, preview, choose
Exact (frame-accurate H.264 MP4, rotation applied) or Fast (original streams, starts at a keyframe), and save. "This
device" downloads it — desktop Chrome and Edge let you pick any folder. "A NAS folder" needs a writable mount at
`/media/save` (`SAVE_ROOT`), e.g. `- /volume1/photo/Clips:/media/save`; you can browse any folder inside it and make
new ones. NAS saves need the PIN and never overwrite (a "(2)" is added). Clips are cut one at a time; temporary files
live in `/config/cache/clips` and are removed after an hour.

**Snapshots.** Pause a video and press the camera button (or C) to save the frame as a JPEG. When zoomed in, the
snapshot is exactly the zoomed part you see, at the video's own resolution.

**Button usage.** Reelbox counts which controls get used and how (toolbar, phone Menu, keys, swipes, taps…),
separately for the phone and desktop layouts, to help decide what belongs on the toolbar. Only counts are kept — no file
names — in `/config/usage.json`. View or reset them in Settings → Button usage (shown on desktop only).

**Zoom.** Images and paused videos can be zoomed up to 800%. While zoomed, the mouse wheel keeps zooming,
dragging moves around, swipes don't change items, and auto-advance waits until you zoom back out (Z, Esc,
or double-click/tap). Moving to another item always resets the zoom.

**Toolbar.** The toolbar on the right is always visible. Next, previous and pause are done by tapping,
swiping or the mouse wheel rather than buttons. The ☰ button lists every folder in the current mode (public, or
private once unlocked) as a tree that starts collapsed; ▸ expands a folder, and an orange dot marks the
collapsed folder that contains what's playing now. Pick one to start it from the beginning in date order;
random folders follow when it finishes. Set **After this folder** to *Stay inside it* to keep playback within the chosen folder and its subfolders instead (a label at the top shows it; ✕ returns to all folders). Type in the filter box to narrow a long list.

**Rotate, download, capture.** Rotate turns the current image or video 90° at a time (resets on the next item;
it only changes the view, not the file). Download saves the original file with its own name. The camera button
is active while a video is paused and saves that frame as a full-resolution JPEG named after the video and the
time, e.g. `Beach_0m42.3s.jpg`, with any rotation applied.

The **timeline** along the bottom always shows how far into the current item you are and how long it runs
(the video's length, or the image display time). Click or drag it to seek. After a video ends it turns orange
and counts down to the next item.

Behaviour notes:
- While **auto-advance is paused**, videos loop and image timers freeze. Turn it back on and it carries on from where it was.
- On an image, play/pause is the same as auto-advance pause.
- After a video ends, an orange bar counts down the wait. Pressing play during it replays the video.
- **Previous** steps back through what you've already seen. When every item has played, it reshuffles and keeps going.
- Playback of the public folders starts as soon as the page opens. Browsers usually block sound until you interact with the page, so it may start muted with a "Tap anywhere for sound" hint; the first tap or key press turns sound on (without pausing). Mute is remembered per device.
- For an unattended display (kiosk), launch Chrome with `--autoplay-policy=no-user-gesture-required` to get sound with no tap.

## Supported formats

- Video: `.mp4 .m4v .mov .webm .mkv .ogv` play directly when the browser can decode them; otherwise (e.g. HEVC on most PCs) the server converts them as they play. `.avi .wmv .asf .flv .mpg .mpeg .ts .m2ts .mts .3gp .vob .divx` are always converted.
- Images: `.jpg .jpeg .png .gif .webp .avif .bmp`, plus `.heic .heif` (converted to JPEG by the server).

## Running without Docker

```bash
MEDIA_ROOT=/path/to/media CONFIG_DIR=./config node server.js
```
Requires Node 18+.
