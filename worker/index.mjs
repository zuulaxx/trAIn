/**
 * Cloudflare Worker : site statique + API temps réel.
 *
 * - `scheduled` (Cron toutes les minutes) : interroge PRIM quand le calendrier
 *   le permet (quota 1000 appels/jour) et stocke le résultat compact dans KV.
 * - `fetch` : /api/live lit KV ; tout le reste est servi depuis public/ (assets).
 *
 * Secrets / liaisons (voir wrangler.toml et README) :
 *   PRIM_API_KEY  (secret)  clé API PRIM
 *   LIVE          (KV)      stockage des données temps réel
 *   ASSETS        (assets)  fichiers du dossier public/
 */
import { fetchLive, shouldFetch } from '../src/core/siri.mjs';

const KEY = 'live';

async function refresh(env, force = false) {
  const meta = (await env.LIVE.get('meta', { type: 'json' })) || {};
  if (!force && !shouldFetch(new Date(), meta.lastFetch || 0)) return { skipped: true };
  try {
    const data = await fetchLive({ apiKey: env.PRIM_API_KEY });
    await env.LIVE.put(KEY, JSON.stringify(data));
    await env.LIVE.put('meta', JSON.stringify({ lastFetch: Date.now(), stats: data.stats }));
    return data.stats;
  } catch (e) {
    await env.LIVE.put('meta', JSON.stringify({ ...meta, lastError: String(e.message || e), lastErrorAt: Date.now() }));
    throw e;
  }
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(refresh(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/live') {
      const body = await env.LIVE.get(KEY);
      if (!body) return Response.json({ error: 'Données pas encore disponibles, réessayez dans une minute.' }, { status: 503 });
      return new Response(body, {
        headers: {
          'content-type': 'application/json',
          'cache-control': 'public, max-age=10',
          'x-server-time': String(Date.now()),
        },
      });
    }
    if (url.pathname === '/api/status') {
      const meta = (await env.LIVE.get('meta', { type: 'json' })) || {};
      return Response.json(meta, { headers: { 'cache-control': 'no-store' } });
    }
    return env.ASSETS.fetch(request);
  },
};
