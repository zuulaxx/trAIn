/**
 * Cloudflare Worker (offre gratuite) : sert le site et relaie le temps réel.
 *
 * Le traitement du flux IDFM (≈ 10 Mo) est fait par le serveur Node hébergé
 * gratuitement (Render…), qui garde la clé PRIM. Le Worker :
 *  - sert les fichiers du dossier public/ ;
 *  - relaie /api/live (IDFM) et /api/gl (grandes lignes SNCF) : il garde la dernière version des données (en mémoire, et
 *    dans le cache Cloudflare sur un domaine personnalisé) et, toutes les
 *    5 s au plus, demande au serveur si elle a changé (requête conditionnelle
 *    ETag / If-None-Match). Le serveur ne renvoie les ≈ 230 Ko que si les données
 *    sont nouvelles (toutes les 1 à 2 min), sinon une réponse 304 de quelques octets ;
 *  - si le serveur est injoignable (redémarrage…), continue de servir la dernière
 *    version connue ;
 *  - appelle /api/health toutes les 10 minutes (Cron) pour empêcher la mise en
 *    veille du serveur gratuit pendant les heures de service ;
 *  - lance chaque nuit, à 5h18 heure de Paris, la mise à jour du réseau sur GitHub
 *    (workflow update-network.yml, comme le bouton « Run workflow ») : le déclenchement
 *    programmé de GitHub arrive avec des heures de retard (vers 14h), Cloudflare est à
 *    l'heure. La mise à jour elle-même tourne toujours sur GitHub.
 *
 * Variables (wrangler.toml ou tableau de bord Cloudflare) :
 *   SERVER_URL        adresse du serveur temps réel, ex. https://train-idf.onrender.com
 *   ACCESS_TOKEN      (Secret) jeton partagé avec le serveur
 *   GH_DISPATCH_TOKEN (Secret) jeton GitHub limité au dépôt, droit « Actions : lecture et
 *                     écriture » ; sans lui, rien n'est lancé
 */
const FRESH_S = 5; // durée pendant laquelle la copie est servie sans revérification
const KEEP_S = 900; // durée de conservation de la dernière version (secours)

const REPO = 'zuulaxx/trAIn';
const WORKFLOW = 'update-network.yml';
// Deux horaires UTC programmés (wrangler.toml) : 3h18 = 5h18 à Paris en été, 4h18 en hiver
export const DISPATCH_CRON = '18 3,4 * * *';

/** Heure de Paris (h, min) d'un instant. */
function parisHM(date) {
  const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date).split(':').map(Number);
  return { h, m };
}

/** Ce déclenchement est-il celui de 5h18 à Paris (et pas l'autre horaire, décalé d'une heure) ? */
export function dispatchDue(cron, date) {
  return cron === DISPATCH_CRON && parisHM(date).h === 5;
}

/** Lance la mise à jour du réseau sur GitHub (workflow_dispatch). */
async function dispatchUpdate(env) {
  if (!env.GH_DISPATCH_TOKEN) { console.log('Mise à jour du réseau non lancée : secret GH_DISPATCH_TOKEN absent'); return; }
  const r = await fetch(`https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'train-worker',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ ref: 'main' }),
  });
  // 204 : lancé ; 401/403 : jeton expiré ou sans le droit Actions ; 404 : dépôt ou workflow
  console.log(`Mise à jour du réseau : GitHub a répondu ${r.status}${r.ok ? ' (lancée)' : ' ' + (await r.text()).slice(0, 300)}`);
}

function serverUrl(env, path) {
  const base = (env.SERVER_URL || '').replace(/\/+$/, '');
  if (!base) throw new Error('SERVER_URL non configurée');
  return base + path;
}

/** Réponse envoyée au visiteur à partir d'une réponse en cache ou du serveur. */
function toClient(res, extra = {}) {
  const out = new Response(res.body, res);
  out.headers.set('cache-control', 'no-store');
  out.headers.delete('x-fetched-at');
  // Heure exacte du Worker (sert à synchroniser l'horloge des visiteurs)
  out.headers.set('x-server-time', String(Date.now()));
  for (const [k, v] of Object.entries(extra)) out.headers.set(k, v);
  return out;
}

// Dernière version en mémoire du Worker, par adresse (fonctionne aussi sur
// *.workers.dev, où le cache Cloudflare n'est pas disponible). Chaque instance garde sa copie.
const mems = new Map(); // chemin -> { body: ArrayBuffer, etag, at }

function fromMem(mem, tag) {
  return toClient(new Response(mem.body, { headers: { 'content-type': 'application/json', etag: mem.etag || '' } }), { 'x-cache': tag });
}

/** Relais d'une donnée temps réel du serveur (/api/live : IDFM, /api/gl : grandes lignes SNCF). */
async function relay(request, env, ctx, path) {
  const cache = caches.default;
  const key = new Request(new URL(path, request.url).toString(), { method: 'GET' });
  let mem = mems.get(path);
  if (!mem) {
    // Instance neuve : copie du cache Cloudflare (disponible sur un domaine personnalisé)
    const cached = await cache.match(key).catch(() => null);
    if (cached) mems.set(path, (mem = { body: await cached.arrayBuffer(), etag: cached.headers.get('etag'), at: Number(cached.headers.get('x-fetched-at') || 0) }));
  }
  if (mem && (Date.now() - mem.at) / 1000 < FRESH_S) return fromMem(mem, 'HIT');

  const headers = { 'x-access-token': env.ACCESS_TOKEN || '', 'accept-encoding': 'gzip' };
  if (mem?.etag) headers['if-none-match'] = mem.etag;

  let upstream;
  try {
    upstream = await fetch(serverUrl(env, path), { headers });
  } catch (e) {
    if (mem) return fromMem(mem, 'STALE');
    return Response.json({ error: 'Serveur temps réel injoignable : ' + e.message }, { status: 502 });
  }

  // Données inchangées : on prolonge la copie existante (réponse de quelques octets)
  if (upstream.status === 304 && mem) {
    mem.at = Date.now();
    return fromMem(mem, 'REVALIDATED');
  }

  if (upstream.ok) {
    mems.set(path, (mem = { body: await upstream.arrayBuffer(), etag: upstream.headers.get('etag'), at: Date.now() }));
    const store = new Response(mem.body.slice(0), { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${KEEP_S}`, 'x-fetched-at': String(mem.at), ...(mem.etag ? { etag: mem.etag } : {}) } });
    ctx.waitUntil(cache.put(key, store).catch(() => {}));
    return fromMem(mem, 'MISS');
  }

  // Erreur du serveur (chargement, jeton refusé…) : on la transmet telle quelle,
  // sauf si une version est disponible et qu'il s'agit d'une panne passagère.
  if (mem && upstream.status >= 500 && (Date.now() - mem.at) / 1000 < KEEP_S) return fromMem(mem, 'STALE');
  return toClient(new Response(upstream.body, upstream));
}

async function status(request, env) {
  const info = {
    worker: {
      serverUrl: env.SERVER_URL || null,
      accessToken: env.ACCESS_TOKEN ? 'configuré' : 'ABSENT : à ajouter en Secret',
      miseAJourReseau5h18: env.GH_DISPATCH_TOKEN ? 'configurée (secret GH_DISPATCH_TOKEN)' : 'ABSENTE : secret GH_DISPATCH_TOKEN à ajouter',
    },
  };
  try {
    const r = await fetch(serverUrl(env, '/api/status'), { headers: { 'x-access-token': env.ACCESS_TOKEN || '' } });
    info.server = { http: r.status, ...(await r.json().catch(() => ({}))) };
  } catch (e) {
    info.server = { error: 'injoignable : ' + e.message };
  }
  return Response.json(info, { headers: { 'cache-control': 'no-store' } });
}

/** Heures de service (Paris) pendant lesquelles on garde le serveur éveillé. */
function inService(date = new Date()) {
  const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hourCycle: 'h23' }).format(date));
  return h >= 5 || h < 2;
}

export default {
  async scheduled(event, env, ctx) {
    if (event.cron === DISPATCH_CRON) {
      if (dispatchDue(event.cron, new Date(event.scheduledTime))) ctx.waitUntil(dispatchUpdate(env).catch((e) => console.log('Mise à jour du réseau : échec', e.message)));
      return;
    }
    if (!inService() || !env.SERVER_URL) return;
    ctx.waitUntil(fetch(serverUrl(env, '/api/health')).catch(() => {}));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/live' || url.pathname === '/api/gl') return relay(request, env, ctx, url.pathname);
    if (url.pathname === '/api/status') return status(request, env);
    return env.ASSETS.fetch(request);
  },
};
