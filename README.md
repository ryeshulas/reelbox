# Reelbox

A self-hosted, TikTok-style shuffle player for your own videos and images. Point it at folders, open the web UI, and it plays everything in random order — full screen, with sound.

- No dependencies: Node.js standard library only, small Alpine image
- Choose folders, timing and display options from the web UI (saved to `/config/settings.json`)
- Videos play with sound; images show for a set time; configurable pause after each video
- Rescans automatically (default every 30 min), on save, or with the **Rescan** button
- Skips NAS housekeeping folders (`@eaDir`, `#recycle`, `#snapshot`, etc.) and hidden files

## Run it

```bash
# edit the volume paths in docker-compose.yml first
sudo docker compose up -d --build
```

Then open `http://<host>:8080`, click **Choose folders**, add the folders you want, and press **Save** → **Start**.

Every host folder you mount under `/media` shows up in the folder browser. Mount read-only (`:ro`). The container must be able to read the files, so set `user:` in the compose file to a UID:GID that has read access (on Synology/UGREEN, use your NAS user's IDs: run `id <username>` over SSH).

### Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Listen port inside the container |
| `MEDIA_ROOT` | `/media` | Root the folder browser is limited to |
| `CONFIG_DIR` | `/config` | Where settings are saved |
| `RESCAN_INTERVAL_MINUTES` | `30` | Automatic rescan interval; `0` disables |
| `AUTH_USER` / `AUTH_PASS` | unset | Optional HTTP basic auth (both must be set) |

`/healthz` is always open (no auth) for health checks and reverse proxies.

## Controls

| Action | Button | Keyboard | Touch / mouse |
|---|---|---|---|
| Pause / resume the video | ▶/❚❚ | Space or K | Tap / click the screen |
| Restart the current video (or image timer) | ↺ | R | |
| Next / previous | ⏭ / ⏮ | → ↓ / ← ↑ | Swipe up / down (or left/right), mouse wheel |
| Pause auto-advance (stay on this item) | Auto | A | |
| Mute / unmute | 🔊 | M | |
| Fullscreen | ⛶ | F | Double-click |
| Settings | ⚙ | S | |

Behaviour notes:
- While **auto-advance is paused**, videos loop and image timers freeze. Turn it back on and it carries on from where it was.
- On an image, play/pause is the same as auto-advance pause.
- After a video ends, an orange bar counts down the wait. Pressing play during it replays the video.
- **Previous** steps back through what you've already seen. When every item has played, it reshuffles and keeps going.
- Browsers only allow sound after you interact with the page, which is why there's a **Start** button. Mute is remembered per device.

## Supported formats

- Video: `.mp4 .m4v .mov .webm .mkv .ogv`. The **browser** does the decoding, so H.264/AAC MP4 works everywhere. HEVC/H.265 plays in Safari and in Chrome/Edge on hardware that supports it. MKV generally works in Chrome/Edge but not Safari. Files the browser can't play are skipped automatically.
- Images: `.jpg .jpeg .png .gif .webp .avif .bmp` (HEIC isn't supported by most browsers).

## Running without Docker

```bash
MEDIA_ROOT=/path/to/media CONFIG_DIR=./config node server.js
```
Requires Node 18+.
