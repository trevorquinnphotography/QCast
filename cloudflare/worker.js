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
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Expose-Headers': 'X-QCast',
      'Vary': 'Origin',
      'X-QCast': '1',
    };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'GET') return new Response('Only GET', { status: 405, headers: cors });
    if (origin && !ORIGINS.includes(origin)) return new Response('Not allowed', { status: 403, headers: cors });

    if (url.pathname === '/health') return new Response('ok', { headers: { ...cors, 'Cache-Control': 'no-store' } });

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
        up = await fetch(target, { headers: { 'User-Agent': UA, 'Accept': '*/*' }, cf: { cacheTtl: ttl, cacheEverything: true } });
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
