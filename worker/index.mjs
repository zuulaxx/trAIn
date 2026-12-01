/**
 * Cloudflare Worker (offre gratuite) : sert le site et relaie le temps réel.
 *
 * Le traitement du flux IDFM (≈ 57 Mo) est fait par le serveur Node hébergé
 * gratuitement (Render…), qui garde la clé PRIM. Le Worker :
 *  - sert les fichiers du dossier public/ ;
 *  - relaie /api/live vers ce serveur, avec un cache de 10 s à la périphérie
 *    (tous les visiteurs partagent la même réponse) ;
 *  - appelle /api/health toutes les 10 minutes (Cron) pour empêcher la mise en
 *    veille du serveur gratuit pendant les heures de service.
 *
 * Variables (wrangler.toml ou tableau de bord Cloudflare) :
 *   SERVER_URL    adresse du serveur temps réel, ex. https://train-idf.onrender.com
 *   ACCESS_TOKEN  (secret) jeton partagé avec le serveur
 */
const CACHE_S = 10;

function serverUrl(env, path) {
  const base = (env.SERVER_URL || '').replace(/\/+$/, '');
  if (!base) throw new Error('SERVER_URL non configurée');
  return base + path;
}

async function proxy(request, env, ctx, path, cacheSeconds) {
  const cache = caches.default;
  const key = new Request(new URL(path, request.url).toString(), { method: 'GET' });
  let res = cacheSeconds ? await cache.match(key) : null;
  if (!res) {
    let upstream;
    try {
      upstream = await fetch(serverUrl(env, path), {
        headers: { 'x-access-token': env.ACCESS_TOKEN || '', 'accept-encoding': 'gzip' },
      });
    } catch (e) {
      return Response.json({ error: 'Serveur temps réel injoignable : ' + e.message }, { status: 502 });
    }
    res = new Response(upstream.body, upstream);
    res.headers.set('cache-control', cacheSeconds && upstream.ok ? `public, max-age=${cacheSeconds}` : 'no-store');
    res.headers.delete('x-server-time');
    if (cacheSeconds && upstream.ok) ctx.waitUntil(cache.put(key, res.clone()));
  } else {
    res = new Response(res.body, res);
  }
  // Heure exacte du Worker (sert à synchroniser l'horloge des visiteurs)
  res.headers.set('x-server-time', String(Date.now()));
  return res;
}

/** Heures de service (Paris) pendant lesquelles on garde le serveur éveillé. */
function inService(date = new Date()) {
  const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hourCycle: 'h23' }).format(date));
  return h >= 5 || h < 2;
}

export default {
  async scheduled(_event, env, ctx) {
    if (!inService() || !env.SERVER_URL) return;
    ctx.waitUntil(fetch(serverUrl(env, '/api/health')).catch(() => {}));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/live') return proxy(request, env, ctx, '/api/live', CACHE_S);
    if (url.pathname === '/api/status') return proxy(request, env, ctx, '/api/status', 0);
    return env.ASSETS.fetch(request);
  },
};
