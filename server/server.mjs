#!/usr/bin/env node
/**
 * Serveur Node.js : développement local, ou serveur temps réel hébergé
 * gratuitement (Render…) derrière le Worker Cloudflare.
 *
 *   PRIM_API_KEY=xxxx npm start        → http://localhost:8787
 *
 * Variables d'environnement :
 *   PRIM_API_KEY   clé API PRIM (obligatoire)
 *   ACCESS_TOKEN   si défini, /api/live et /api/status exigent l'en-tête
 *                  « x-access-token » (envoyé par le Worker Cloudflare) : personne
 *                  d'autre ne peut consommer le quota IDFM
 *   PORT, IDLE_MINUTES, DEMO_FILE
 *
 * - sert le site statique (dossier public/)
 * - interroge PRIM juste après chaque régénération du flux IDFM (toutes les 2 min),
 *   dans la limite du quota de 1000 appels/jour (uniquement quand quelqu'un
 *   regarde le site, pour économiser le quota)
 * - expose /api/live (données compactes, partagées par tous les visiteurs)
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { fetchLive, nextFetchDelay, FEED_PERIOD_S, PUBLISH_LAG_S } from '../src/core/siri.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 8787);
const API_KEY = process.env.PRIM_API_KEY;
// Ne pas interroger PRIM si personne n'a ouvert le site depuis ce délai
const IDLE_MS = Number(process.env.IDLE_MINUTES || 5) * 60_000;
// Fichier de démonstration (pour développer sans consommer le quota)
const DEMO_FILE = process.env.DEMO_FILE;
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || '';
// Au-delà de cet âge (horodatage IDFM), une demande attend une mise à jour avant de répondre
const STALE_S = FEED_PERIOD_S + PUBLISH_LAG_S + 60;

if (!API_KEY && !DEMO_FILE) {
  console.error('⚠  Variable PRIM_API_KEY manquante : le temps réel ne fonctionnera pas.');
}

let live = null; // { json, gz, t, src }
// Volume envoyé depuis le démarrage (suivi du quota de bande passante de l'hébergeur)
const traffic = { since: new Date().toISOString(), full: 0, notModified: 0, bytes: 0 };
let lastFetch = 0, lastClient = 0, fetching = null, lastError = null;
// Planification : prochain appel, appels renvoyant le même flux, erreurs, quota
const sched = { nextAt: 0, same: 0, errors: 0, remaining: null, resetAt: null, calls: 0 };

async function refresh() {
  if (fetching) return fetching;
  fetching = (async () => {
    try {
      let data;
      if (DEMO_FILE) {
        data = JSON.parse(fs.readFileSync(DEMO_FILE, 'utf8'));
      } else {
        data = await fetchLive({ apiKey: API_KEY });
      }
      sched.calls++;
      lastFetch = Date.now();
      lastError = null;
      sched.errors = 0;
      if (data.stats?.quota != null) sched.remaining = data.stats.quota;
      if (data.stats?.reset != null) sched.resetAt = Date.now() + data.stats.reset * 1000;
      if (live && data.src === live.src && !DEMO_FILE) {
        // Flux pas encore régénéré par IDFM : on garde la version actuelle
        sched.same++;
        return;
      }
      sched.same = 0;
      const json = JSON.stringify(data);
      live = { json, gz: zlib.gzipSync(json), t: data.t, src: data.src };
      console.log(new Date().toISOString(), 'PRIM OK', `âge ${data.t - data.src} s`, data.stats ?? '');
    } catch (e) {
      sched.errors++;
      lastError = String(e.message || e);
      console.error(new Date().toISOString(), 'PRIM erreur', lastError);
    } finally {
      fetching = null;
      sched.nextAt = Date.now() + nextFetchDelay({
        nowMs: Date.now(), srcS: live?.src ?? null, same: sched.same, errors: sched.errors,
        remaining: sched.remaining, resetS: sched.resetAt ? Math.max(0, (sched.resetAt - Date.now()) / 1000) : null,
      });
    }
  })();
  return fetching;
}

// Vérification chaque seconde : appel à l'heure prévue, si quelqu'un regarde le site
setInterval(() => {
  if (Date.now() - lastClient < IDLE_MS && Date.now() >= sched.nextAt) refresh();
}, 1000);

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

function send(res, req, status, body, type, extra = {}) {
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '') && body.length > 1024;
  const out = gz ? zlib.gzipSync(body) : body;
  res.writeHead(status, { 'content-type': type, ...(gz ? { 'content-encoding': 'gzip' } : {}), ...extra });
  res.end(out);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/health') {
    // Réveil / maintien en éveil (ne déclenche aucun appel à IDFM)
    res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    return res.end('ok');
  }
  if ((url.pathname === '/api/live' || url.pathname === '/api/status') && ACCESS_TOKEN && req.headers['x-access-token'] !== ACCESS_TOKEN) {
    res.writeHead(403, { 'content-type': 'application/json' });
    const got = req.headers['x-access-token'];
    return res.end(JSON.stringify({ error: got ? 'Accès refusé : ACCESS_TOKEN différent de celui du serveur' : 'Accès refusé : ACCESS_TOKEN absent (à ajouter en Secret dans le Worker Cloudflare)' }));
  }
  if (url.pathname === '/api/live') {
    lastClient = Date.now();
    // Premier visiteur après une période calme : on récupère des données fraîches
    // avant de répondre (8 s maximum), plutôt que de servir des horaires périmés.
    if ((!live || Date.now() / 1000 - live.src > STALE_S) && (fetching || Date.now() - lastFetch > 5000)) {
      await Promise.race([refresh(), new Promise((r) => setTimeout(r, 8000))]);
    }
    if (!live) return send(res, req, 503, JSON.stringify({ loading: !lastError, error: lastError || 'Chargement des données temps réel en cours…' }), 'application/json');
    // ETag = horodatage des données : si le demandeur (le Worker Cloudflare) a déjà
    // cette version, on répond « inchangé » (304, quelques octets) au lieu de 230 Ko.
    const etag = `"${live.t}"`;
    const headers = { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-server-time': String(Date.now()), etag };
    if (req.headers['if-none-match'] === etag) {
      traffic.notModified++;
      res.writeHead(304, headers); return res.end();
    }
    traffic.full++;
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      traffic.bytes += live.gz.length;
      res.writeHead(200, { ...headers, 'content-encoding': 'gzip' }); return res.end(live.gz);
    }
    traffic.bytes += live.json.length;
    res.writeHead(200, headers); return res.end(live.json);
  }
  if (url.pathname === '/api/status') {
    return send(res, req, 200, JSON.stringify({
      ok: true, lastFetch: lastFetch ? new Date(lastFetch).toISOString() : null, lastError,
      age: live ? Math.round(Date.now() / 1000 - live.src) : null,
      nextFetchIn: Math.max(0, Math.round((sched.nextAt - Date.now()) / 1000)),
      quota: sched.remaining, calls: sched.calls,
      traffic: { ...traffic, megabytes: Math.round(traffic.bytes / 1e5) / 10 },
    }), 'application/json');
  }
  // Fichiers statiques
  let p = decodeURIComponent(url.pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(PUBLIC, path.normalize(p));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('Introuvable'); }
    send(res, req, 200, buf, TYPES[path.extname(file)] || 'application/octet-stream', { 'cache-control': 'no-cache' });
  });
});

server.listen(PORT, () => console.log(`trAIn → http://localhost:${PORT}`));
