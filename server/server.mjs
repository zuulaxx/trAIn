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
 * - interroge PRIM selon un calendrier qui respecte le quota de 1000 appels/jour
 *   (uniquement quand quelqu'un regarde le site, pour économiser le quota)
 * - expose /api/live (données compactes, partagées par tous les visiteurs)
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { fetchLive, shouldFetch } from '../src/core/siri.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 8787);
const API_KEY = process.env.PRIM_API_KEY;
// Ne pas interroger PRIM si personne n'a ouvert le site depuis ce délai
const IDLE_MS = Number(process.env.IDLE_MINUTES || 5) * 60_000;
// Fichier de démonstration (pour développer sans consommer le quota)
const DEMO_FILE = process.env.DEMO_FILE;
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || '';
// Au-delà de cet âge, une demande attend une mise à jour avant de répondre
const STALE_MS = 150_000;

if (!API_KEY && !DEMO_FILE) {
  console.error('⚠  Variable PRIM_API_KEY manquante : le temps réel ne fonctionnera pas.');
}

let live = null; // { json, gz, t }
let lastFetch = 0, lastClient = 0, fetching = null, lastError = null;

async function refresh(force = false) {
  if (fetching) return fetching;
  if (!force && !shouldFetch(new Date(), lastFetch)) return;
  fetching = (async () => {
    try {
      let data;
      if (DEMO_FILE) {
        data = JSON.parse(fs.readFileSync(DEMO_FILE, 'utf8'));
      } else {
        data = await fetchLive({ apiKey: API_KEY });
      }
      const json = JSON.stringify(data);
      live = { json, gz: zlib.gzipSync(json), t: data.t };
      lastFetch = Date.now();
      lastError = null;
      console.log(new Date().toISOString(), 'PRIM OK', data.stats ?? '');
    } catch (e) {
      lastError = String(e.message || e);
      console.error(new Date().toISOString(), 'PRIM erreur', lastError);
      lastFetch = Date.now() - 60_000; // nouvel essai dans ~1 min
    } finally {
      fetching = null;
    }
  })();
  return fetching;
}

setInterval(() => {
  if (Date.now() - lastClient < IDLE_MS) refresh();
}, 10_000);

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
    return res.end(JSON.stringify({ error: 'Accès refusé' }));
  }
  if (url.pathname === '/api/live') {
    lastClient = Date.now();
    // Premier visiteur après une période calme : on récupère des données fraîches
    // avant de répondre (8 s maximum), plutôt que de servir des horaires périmés.
    if (!live || Date.now() - live.t * 1000 > STALE_MS) {
      await Promise.race([refresh(true), new Promise((r) => setTimeout(r, 8000))]);
    }
    if (!live) return send(res, req, 503, JSON.stringify({ loading: !lastError, error: lastError || 'Chargement des données temps réel en cours…' }), 'application/json');
    const headers = { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-server-time': String(Date.now()) };
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { res.writeHead(200, { ...headers, 'content-encoding': 'gzip' }); return res.end(live.gz); }
    res.writeHead(200, headers); return res.end(live.json);
  }
  if (url.pathname === '/api/status') {
    return send(res, req, 200, JSON.stringify({ lastFetch, lastError, age: live ? Math.round(Date.now() / 1000 - live.t) : null }), 'application/json');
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
