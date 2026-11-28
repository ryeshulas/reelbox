#!/usr/bin/env bash
# Runs the freshly built image against sample media and checks the media tools work inside it.
set -euo pipefail
IMG=${1:-reelbox:test}
W=$(mktemp -d); mkdir -p "$W/pub/trip" "$W/cfg"; chmod -R 777 "$W"

# a real HEVC-coded HEIC photo (what iPhones produce)
python3 -m pip install -q pillow pillow-heif
python3 -c "
from PIL import Image; import pillow_heif; pillow_heif.register_heif_opener()
Image.new('RGB', (800, 600), (255, 140, 0)).save('$W/pub/trip/c.heic', quality=60)"

# an HEVC video, an AVI, and a JPEG with a date-taken tag, made with the image's own tools
docker run --rm -v "$W/pub:/w" --entrypoint sh "$IMG" -c "
  ffmpeg -loglevel error -f lavfi -i testsrc=size=320x240:rate=25 -t 2 -c:v libx265 -tag:v hvc1 /w/trip/h.mp4 &&
  ffmpeg -loglevel error -f lavfi -i testsrc2=size=320x240:rate=25 -t 2 -c:v mpeg4 /w/trip/e.avi &&
  ffmpeg -loglevel error -f lavfi -i color=red:size=64x64 -frames:v 1 /w/trip/a.jpg &&
  exiftool -q -overwrite_original -DateTimeOriginal='2019:07:04 10:00:00' /w/trip/a.jpg"

# Live Photo pair, and background conversion switched on right away
cp "$W/pub/trip/h.mp4" "$W/pub/trip/c.mov"
echo '{"convertSchedule":"always"}' > "$W/cfg/settings.json"; chmod 666 "$W/cfg/settings.json"

docker run -d --name smoke -p 18788:8788 -e PIN=1234 -e TZ=America/Los_Angeles -v "$W/pub:/media/public:ro" -v "$W/cfg:/config" "$IMG"
trap 'docker logs smoke; docker rm -f smoke >/dev/null' EXIT
for i in $(seq 1 30); do curl -sf localhost:18788/healthz >/dev/null && break; sleep 1; done
sleep 15   # let the scan, the date pass and the background conversion finish

python3 - <<'PY'
import json, urllib.request, struct, io
from PIL import Image
B = 'http://localhost:18788'
get = lambda u: urllib.request.urlopen(B + u, timeout=60)
items = {i['n']: i for i in json.load(get('/api/library?scope=public'))['items']}
print('items:', sorted(items))
assert items['trip/a.jpg'].get('c') == 1562259600, f"capture date not read in the container's time zone (10:00 PDT): {items['trip/a.jpg']}"
r = get('/media/' + items['trip/c.heic']['id'])
assert r.headers['Content-Type'] == 'image/jpeg', r.headers['Content-Type']
im = Image.open(io.BytesIO(r.read())); assert im.size == (800, 600), im.size
print('HEIC -> JPEG ok', im.size)
for name in ('trip/h.mp4', 'trip/e.avi'):
    data = get('/media/' + items[name]['id'] + '?tc=1').read()
    assert len(data) > 2000 and data[4:8] == b'ftyp', (name, len(data), data[:12])
    print('transcode ok', name, len(data), 'bytes')
d = json.load(get('/api/probe?id=' + items['trip/h.mp4']['id']))
assert d['duration'] and d['duration'] > 1.5, d
print('probe ok', d)
items = {i['n']: i for i in json.load(get('/api/library?scope=public'))['items']}
assert items['trip/c.heic'].get('lv') and items['trip/c.mov'].get('lp'), 'Live Photo pair not detected'
print('live photo pair ok')
assert items['trip/h.mp4'].get('cv') and items['trip/e.avi'].get('cv'), f"background conversion missing: {items['trip/h.mp4']} {items['trip/e.avi']}"
r = get('/media/' + items['trip/h.mp4']['id'] + '?cv=1')
assert r.headers['Content-Type'] == 'video/mp4' and r.headers.get('Accept-Ranges') == 'bytes' and int(r.headers['Content-Length']) > 2000, dict(r.headers)
data = r.read(); assert data[4:8] == b'ftyp' and b'moov' in data[:4096], 'converted file is not a faststart mp4'
print('pre-converted copies ok')
assert 'a' in items['trip/a.jpg'], 'first-seen date missing'
for f in ('/manifest.webmanifest', '/sw.js', '/icon-192.png', '/icon-512.png'):
    assert get(f).status == 200, f
print('app install files ok')
PY
echo "SMOKE TEST PASSED"
