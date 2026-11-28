'use strict';
// Read albums and favourites from an Immich server and map its file paths onto Reelbox's media roots.
//
//   IMMICH_URL       e.g. http://192.168.1.20:2283
//   IMMICH_API_KEY   an API key from Immich (Account settings > API keys)
//   IMMICH_PATH_MAP  how Immich's file paths line up with Reelbox's folders:
//                    "<path as Immich sees it>=<public|private>/<folder in Reelbox>", several separated by ";"
//                    e.g. /usr/src/app/upload=public/immich

const URL_ = String(process.env.IMMICH_URL || '').replace(/\/+$/, '');
const KEY = String(process.env.IMMICH_API_KEY || '');
const REFRESH_MS = 15 * 60 * 1000;

function log(...a) { console.log(new Date().toISOString(), ...a); }

const maps = String(process.env.IMMICH_PATH_MAP || '').split(';').map((x) => x.trim()).filter(Boolean).map((pair) => {
  const i = pair.lastIndexOf('=');
  if (i < 0) return null;
  const from = pair.slice(0, i).trim().replace(/\/+$/, '');
  const to = pair.slice(i + 1).trim().replace(/^\/+|\/+$/g, '');
  const root = to.split('/')[0];
  if (root !== 'public' && root !== 'private') return null;
  return { from, root, rel: to.split('/').slice(1).join('/') };
}).filter(Boolean).sort((a, b) => b.from.length - a.from.length);

const configured = !!(URL_ && KEY);
let state = { loadedAt: 0, loading: null, error: null, favourites: [], albums: [], people: [], total: 0, matched: 0, unmatched: [] };

async function call(method, p, body) {
  const r = await fetch(URL_ + p, {
    method,
    headers: { 'x-api-key': KEY, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error(`Immich ${method} ${p} → HTTP ${r.status}`);
  return r.json();
}

// All assets matching a metadata search, page by page
async function searchAll(filter) {
  const out = [];
  for (let page = 1; page && page < 200;) {
    const r = await call('POST', '/api/search/metadata', { ...filter, page, size: 1000, withExif: false });
    const a = (r && r.assets) || {};
    out.push(...(a.items || []));
    page = a.nextPage ? Number(a.nextPage) : null;
  }
  return out;
}

// Immich path -> { root, rel } in Reelbox, or null
function mapPath(p, stats) {
  p = String(p || '');
  stats.total += 1;
  for (const m of maps) {
    if (p === m.from || p.startsWith(m.from + '/')) {
      stats.matched += 1;
      const rest = p.slice(m.from.length).replace(/^\/+/, '');
      return { root: m.root, rel: m.rel ? `${m.rel}/${rest}` : rest };
    }
  }
  if (stats.unmatched.length < 3) stats.unmatched.push(p);
  return null;
}

async function load(encId) {
  const stats = { total: 0, matched: 0, unmatched: [] };
  const toIds = (assets) => assets.map((a) => mapPath(a.originalPath, stats)).filter(Boolean)
    .map((m) => encId(m.root === 'private' ? 'prv' : 'pub', m.rel));
  const favourites = toIds(await searchAll({ isFavorite: true }));
  const albums = [];
  const list = await call('GET', '/api/albums');
  for (const al of list || []) {
    let assets;
    try { assets = await searchAll({ albumIds: [al.id] }); }
    catch { const full = await call('GET', `/api/albums/${al.id}`); assets = full.assets || []; }   // older Immich
    albums.push({ id: al.id, name: al.albumName || 'Album', ids: toIds(assets) });
  }
  albums.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  // people Immich has recognised and you have named
  const people = [];
  try {
    const r = await call('GET', '/api/people?withHidden=false&size=1000');
    const list = Array.isArray(r) ? r : (r.people || []);
    for (const pe of list.filter((x) => x.name && !x.isHidden)) {
      people.push({ id: pe.id, name: pe.name, ids: toIds(await searchAll({ personIds: [pe.id] })) });
    }
    people.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  } catch (e) { log('Immich people unavailable:', e.message); }
  return { favourites, albums, people, ...stats };
}

// Returns the cached collections, refreshing in the background when stale
async function collections(encId, force) {
  if (!configured) return { configured: false };
  const stale = force || Date.now() - state.loadedAt > REFRESH_MS;
  if (stale && !state.loading) {
    state.loading = load(encId).then((r) => {
      state = { ...state, ...r, loadedAt: Date.now(), error: null };
      log(`Immich: ${r.favourites.length} favourites, ${r.albums.length} albums, ${r.people.length} people (${r.matched}/${r.total} paths matched)`);
    }).catch((e) => {
      state.error = e.message; state.loadedAt = Date.now();
      log('Immich error:', e.message);
    }).finally(() => { state.loading = null; });
  }
  if (!state.loadedAt && state.loading) await state.loading;   // first time: wait for it
  else if (force && state.loading) await state.loading;
  return { configured: true, ...state, loading: undefined };
}

module.exports = { configured, maps, collections, url: URL_ };
