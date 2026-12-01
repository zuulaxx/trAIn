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
 * - grandes lignes SNCF au départ / à l'arrivée de Paris : horaires théoriques
 *   (data/sncf-horaires.json) + temps réel SNCF (données ouvertes, sans clé),
 *   exposés sur /api/gl
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { fetchLive, nextFetchDelay, FEED_PERIOD_S, PUBLISH_LAG_S } from '../src/core/siri.mjs';
import { fetchSncf, fetchSituations, prepareTimetable, buildPayload, RealtimeMemory } from '../src/core/sncf.mjs';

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

// ---------------------------------------------------------------- grandes lignes SNCF
// Le flux temps réel SNCF (≈ 14 Mo, sans clé ni quota) est renouvelé toutes les
// ≈ 95 s : on l'appelle juste après chaque nouvelle version.
const SNCF_PERIOD_S = 95;
let timetable = null, stationNames = null;
try {
  stationNames = new Map(Object.entries(JSON.parse(fs.readFileSync(path.join(PUBLIC, 'data', 'france.json'), 'utf8')).stations).map(([u, v]) => [u, v[0]]));
  timetable = prepareTimetable(JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'sncf-horaires.json'), 'utf8')));
  console.log(`Grandes lignes : ${timetable.trips.length} trains (horaires du ${timetable.raw.generated})`);
} catch (e) {
  console.error('⚠  Horaires grandes lignes absents (npm run build:france) :', e.message);
}
const glState = { rt: null, mem: new RealtimeMemory(), sx: null, sxAt: 0, sxError: null, data: null, lastFetch: 0, fetching: null, error: null, nextAt: 0, same: 0, errors: 0, calls: 0 };
// Messages voyageurs (motifs de retard…) : ≈ 3 Mo, relus toutes les 3 min au plus
const SX_EVERY_MS = 180_000;

function rebuildGl() {
  if (!timetable) return;
  const p = buildPayload(timetable, glState.rt ? glState.mem.rt : null, Date.now() / 1000, glState.sx, stationNames);
  const json = JSON.stringify(p);
  glState.data = { json, gz: zlib.gzipSync(json), t: p.t, src: p.src };
}

async function refreshGl() {
  if (glState.fetching) return glState.fetching;
  glState.fetching = (async () => {
    try {
      const rt = await fetchSncf();
      glState.calls++;
      glState.lastFetch = Date.now();
      glState.error = null;
      glState.errors = 0;
      if (glState.rt && rt.src === glState.rt.src) glState.same++;
      else { glState.same = 0; glState.rt = rt; glState.mem.add(rt); console.log(new Date().toISOString(), 'SNCF OK', `âge ${Math.round(Date.now() / 1000 - rt.src)} s`, `${rt.journeys.length} trains Paris`); }
      if (Date.now() - glState.sxAt > SX_EVERY_MS) {
        glState.sxAt = Date.now();
        try { glState.sx = await fetchSituations(); glState.sxError = null; } catch (e) { glState.sxError = String(e.message || e); }
      }
    } catch (e) {
      glState.errors++;
      glState.error = String(e.message || e);
      console.error(new Date().toISOString(), 'SNCF erreur', glState.error);
    } finally {
      try { rebuildGl(); } catch (e) { glState.error = 'fusion : ' + e.message; console.error(e); }
      glState.fetching = null;
      const now = Date.now() / 1000;
      let next;
      if (glState.errors) next = Math.min(300, 15 * 2 ** (glState.errors - 1));
      else if (glState.same) next = glState.same <= 6 ? 8 : 45;
      else next = Math.max(5, (glState.rt?.src ?? now) + SNCF_PERIOD_S + 3 - now);
      glState.nextAt = Date.now() + next * 1000;
    }
  })();
  return glState.fetching;
}

// Vérification chaque seconde : appel à l'heure prévue, si quelqu'un regarde le site
setInterval(() => {
  if (Date.now() - lastClient >= IDLE_MS) return;
  if (Date.now() >= sched.nextAt) refresh();
  if (timetable && Date.now() >= glState.nextAt) refreshGl();
  // la fenêtre de trains avance même sans nouvelle donnée temps réel
  else if (glState.data && Date.now() / 1000 - glState.data.t > 60) rebuildGl();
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
  if ((url.pathname === '/api/live' || url.pathname === '/api/gl' || url.pathname === '/api/status') && ACCESS_TOKEN && req.headers['x-access-token'] !== ACCESS_TOKEN) {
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
  if (url.pathname === '/api/gl') {
    lastClient = Date.now();
    if (!timetable) return send(res, req, 503, JSON.stringify({ error: 'Horaires grandes lignes absents sur le serveur' }), 'application/json');
    if (!glState.data || (Date.now() / 1000 - glState.data.t > 300)) {
      // premier visiteur : temps réel SNCF (10 s maximum), sinon horaires théoriques
      if (!glState.rt) await Promise.race([refreshGl(), new Promise((r) => setTimeout(r, 10000))]);
      if (!glState.data || Date.now() / 1000 - glState.data.t > 60) rebuildGl();
    }
    const d = glState.data;
    const etag = `"gl${d.t}"`;
    const headers = { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-server-time': String(Date.now()), etag };
    if (req.headers['if-none-match'] === etag) { traffic.notModified++; res.writeHead(304, headers); return res.end(); }
    traffic.full++;
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      traffic.bytes += d.gz.length;
      res.writeHead(200, { ...headers, 'content-encoding': 'gzip' }); return res.end(d.gz);
    }
    traffic.bytes += d.json.length;
    res.writeHead(200, headers); return res.end(d.json);
  }
  if (url.pathname === '/api/status') {
    return send(res, req, 200, JSON.stringify({
      ok: true, lastFetch: lastFetch ? new Date(lastFetch).toISOString() : null, lastError,
      age: live ? Math.round(Date.now() / 1000 - live.src) : null,
      nextFetchIn: Math.max(0, Math.round((sched.nextAt - Date.now()) / 1000)),
      quota: sched.remaining, calls: sched.calls,
      sncf: {
        timetable: timetable ? timetable.raw.generated : null, lastFetch: glState.lastFetch ? new Date(glState.lastFetch).toISOString() : null,
        lastError: glState.error, age: glState.rt ? Math.round(Date.now() / 1000 - glState.rt.src) : null, calls: glState.calls,
        messages: glState.sx ? glState.sx.length : null, messagesError: glState.sxError, remembered: glState.mem.map.size,
        trains: glState.data ? JSON.parse(glState.data.json).stats : null,
      },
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
