/**
 * QCast data worker (Cloudflare Workers, free plan is plenty).
 *
 * Fetches forecast data for the QCast app and keeps a short-lived copy at
 * Cloudflare, so many people looking at the same place cost one upstream
 * request instead of one each. Only the hosts listed below can be fetched,
 * so this is not an open proxy.
 *
 *   /p?u=<full upstream URL>      JSON and text from the listed hosts
 *   /gh/<path>                    files from the QCast GitHub data branches
 *   /health                       quick check that the worker is running
 *   /r  GET                       shared tester ratings (needs the DB binding)
 *   /r  POST                      add, change or remove this device's ratings
 *
 * Ratings need a D1 database bound to this Worker as "DB". The table is made
 * automatically the first time it's used.
 */

// Who may use it from a browser: QCast's own pages (plus local testing).
const ORIGINS = [
  'https://trevorquinnphotography.github.io',
  'http://localhost:8765',
];

// Upstreams, and how long (seconds) a copy is kept.
const HOSTS = {
  'api.open-meteo.com': 900,
  'air-quality-api.open-meteo.com': 1800,
  'marine-api.open-meteo.com': 3600,
  'geocoding-api.open-meteo.com': 86400,
  'services.swpc.noaa.gov': 600,
  'api.met.no': 900,
  'openaccess.pf.api.met.ie': 900,
  'www.met.ie': 300,
  'www.7timer.info': 3600,
  'api.bigdatacloud.net': 86400,
};
const GH = 'https://raw.githubusercontent.com/trevorquinnphotography/';
const GH_REPOS = ['QCast', 'Skycast'];
const GH_TTL = { 'radar-data': 120, 'model-data': 600, 'tide-data': 3600 };

// MET Norway asks every app to identify itself.
const UA = 'QCast/1.0 github.com/trevorquinnphotography/QCast';

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const origin = req.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ORIGINS.includes(origin) ? origin : ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Expose-Headers': 'X-QCast',
      'Vary': 'Origin',
      'X-QCast': '1',
    };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (origin && !ORIGINS.includes(origin)) return new Response('Not allowed', { status: 403, headers: cors });
    if (url.pathname === '/r') return ratings(req, env, ctx, cors);
    if (req.method !== 'GET') return new Response('Only GET', { status: 405, headers: cors });

    if (url.pathname === '/health') return new Response(env.DB ? 'ok' : 'ok (no ratings database yet)', { headers: { ...cors, 'Cache-Control': 'no-store' } });

    let target, ttl;
    if (url.pathname === '/p') {
      let u;
      try { u = new URL(url.searchParams.get('u') || ''); } catch { return new Response('Bad URL', { status: 400, headers: cors }); }
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && u.hostname === 'www.7timer.info')) return new Response('Bad URL', { status: 400, headers: cors });
      if (!(u.hostname in HOSTS)) return new Response('Host not allowed', { status: 403, headers: cors });
      target = u.toString(); ttl = HOSTS[u.hostname];
    } else if (url.pathname.startsWith('/gh/')) {
      const path = url.pathname.slice(4);
      const [repo, branch] = path.split('/');
      if (!GH_REPOS.includes(repo) || !(branch in GH_TTL) || path.includes('..')) return new Response('Not found', { status: 404, headers: cors });
      target = GH + path + url.search; ttl = GH_TTL[branch];
    } else {
      return new Response('QCast data worker', { status: 404, headers: cors });
    }

    // Shared copy at this Cloudflare location.
    const cache = caches.default;
    const key = new Request('https://cache.qcast/' + encodeURIComponent(target));
    let res = await cache.match(key);
    if (!res) {
      let up;
      try {
        // only good answers are kept; a refusal ("too many requests") is never saved
        const get = () => fetch(target, { headers: { 'User-Agent': UA, 'Accept': '*/*' }, cf: { cacheTtlByStatus: { '200-299': ttl, '300-599': 0 }, cacheEverything: true } });
        up = await get();
        for (let i = 0; i < 2 && up.status === 429; i++) { await new Promise(z => setTimeout(z, 600 + Math.random() * 800)); up = await get(); }
      } catch (e) {
        return new Response('Upstream unreachable', { status: 502, headers: cors });
      }
      res = new Response(up.body, up);
      res.headers.delete('Set-Cookie');
      res.headers.set('Cache-Control', up.ok ? `public, max-age=${ttl}` : 'no-store');
      if (up.ok) ctx.waitUntil(cache.put(key, res.clone()));
    }
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    out.headers.set('X-QCast-Cache', res.headers.get('CF-Cache-Status') || 'worker');
    return out;
  },
};

/* ---------- shared tester ratings ---------- */
const POOL_KEY = new Request('https://cache.qcast/ratings-pool');
const KINDS = ['sky', 'see', 'cloud'];
let tableReady = false;
const num = (v, lo, hi) => typeof v === 'number' && isFinite(v) && v >= lo && v <= hi;
const json = (o, cors, extra = {}) => new Response(JSON.stringify(o), { headers: { ...cors, 'Content-Type': 'application/json', ...extra } });

async function ratings(req, env, ctx, cors) {
  if (!env.DB) return new Response('Ratings database not set up', { status: 503, headers: cors });
  if (!tableReady) {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS ratings (
      dev TEXT NOT NULL, k TEXT NOT NULL, kind TEXT NOT NULL, lat REAL, lon REAL, t INTEGER,
      ev TEXT, p REAL, r REAL, s TEXT, at INTEGER, PRIMARY KEY (dev, k))`).run();
    tableReady = true;
  }
  const cache = caches.default;

  if (req.method === 'GET') {
    const hit = await cache.match(POOL_KEY);
    if (hit) { const o = new Response(hit.body, hit); for (const [k, v] of Object.entries(cors)) o.headers.set(k, v); return o; }
    const { results } = await env.DB.prepare(
      'SELECT dev, kind, lat, lon, t, ev, p, r, s FROM ratings WHERE t > ? ORDER BY t DESC LIMIT 5000'
    ).bind(Math.floor(Date.now() / 1000) - 2 * 365 * 86400).all();
    const people = new Set(results.map(x => x.dev)).size;
    // device ids are never sent out, only a short fingerprint so each app can skip its own
    const fp = {};
    for (const x of results) fp[x.dev] ??= await short(x.dev);
    const rows = results.map(({ dev, ...x }) => ({ d: fp[dev], ...x }));
    const res = json({ rows, people }, cors, { 'Cache-Control': 'public, max-age=300' });
    ctx.waitUntil(cache.put(POOL_KEY, res.clone()));
    return res;
  }

  if (req.method !== 'POST') return new Response('GET or POST', { status: 405, headers: cors });
  const origin = req.headers.get('Origin') || '';
  if (!ORIGINS.includes(origin)) return new Response('Not allowed', { status: 403, headers: cors });
  const text = await req.text();
  if (text.length > 100000) return new Response('Too big', { status: 413, headers: cors });
  let body; try { body = JSON.parse(text); } catch { return new Response('Bad JSON', { status: 400, headers: cors }); }
  const dev = String(body.dev || '');
  if (!/^[0-9a-f]{16}$/.test(dev) || !Array.isArray(body.rows) || body.rows.length > 200) return new Response('Bad request', { status: 400, headers: cors });

  const now = Math.floor(Date.now() / 1000), st = [];
  for (const x of body.rows) {
    const k = String(x.k || '');
    if (!k || k.length > 120) continue;
    if (x.del) { st.push(env.DB.prepare('DELETE FROM ratings WHERE dev = ? AND k = ?').bind(dev, k)); continue; }
    if (!KINDS.includes(x.kind) || !num(x.lat, -90, 90) || !num(x.lon, -180, 180) || !num(x.t, now - 3 * 365 * 86400, now + 3 * 86400)) continue;
    const ok =
      x.kind === 'sky' ? num(x.p, 0, 100) && num(x.r, 0, 100) && ['rise', 'set'].includes(x.ev) :
      x.kind === 'see' ? num(x.p, 0.3, 6) && [0, 1, 2, 3, 4].includes(x.r) :
      ['cloud', 'mist'].includes(x.s) && (x.p == null || num(x.p, 0, 100));
    if (!ok) continue;
    st.push(env.DB.prepare(`INSERT INTO ratings (dev, k, kind, lat, lon, t, ev, p, r, s, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT (dev, k) DO UPDATE SET kind=excluded.kind, lat=excluded.lat, lon=excluded.lon, t=excluded.t, ev=excluded.ev, p=excluded.p, r=excluded.r, s=excluded.s, at=excluded.at`)
      .bind(dev, k, x.kind, Math.round(x.lat * 10) / 10, Math.round(x.lon * 10) / 10, Math.round(x.t), x.ev ?? null, x.p ?? null, x.r ?? null, x.s ?? null, now));
  }
  if (st.length) await env.DB.batch(st);
  ctx.waitUntil(cache.delete(POOL_KEY));
  return json({ saved: st.length }, cors, { 'Cache-Control': 'no-store' });
}

async function short(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(b).slice(0, 4), x => x.toString(16).padStart(2, '0')).join('');
}
