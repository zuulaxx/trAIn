#!/usr/bin/env node
/**
 * Grandes lignes au départ ou à l'arrivée de Paris (TGV INOUI, OUIGO, Intercités,
 * TER), à partir des données ouvertes SNCF :
 *
 *   node scripts/build-france.mjs [dossier_gtfs]
 *
 *  - GTFS SNCF (horaires TGV, Intercités, TER) ;
 *  - formes des lignes du Réseau Ferré National (SNCF Réseau) et liste des lignes
 *    à grande vitesse : tracé réel des voies entre deux gares ;
 *  - liste des gares (position des gares sur les voies).
 *
 * Trains retenus : ceux qui desservent une gare parisienne (Nord, Est, Lyon, Bercy,
 * Austerlitz, Montparnasse, Saint-Lazare) et dont TOUS les arrêts sont en France
 * (les TGV vers la Suisse, l'Allemagne, l'Espagne… sont exclus).
 *
 * Fichiers produits :
 *  - public/data/france.json   (site) : gares, tracés des voies, itinéraire entre
 *                              deux gares consécutives ;
 *  - data/sncf-horaires.json   (serveur) : horaires théoriques et jours de circulation.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, '.cache', 'sncf');
const OUT_SITE = path.join(ROOT, 'public', 'data', 'france.json');
const OUT_SERVER = path.join(ROOT, 'data', 'sncf-horaires.json');

const GTFS_URL = 'https://eu.ftp.opendatasoft.com/sncf/plandata/Export_OpenData_SNCF_GTFS_NewTripId.zip';
const ODS = 'https://data.sncf.com/api/explore/v2.1/catalog/datasets';
const RFN_URL = `${ODS}/formes-des-lignes-du-rfn/exports/geojson`;
const LGV_URL = `${ODS}/lignes-lgv-et-par-ecartement/exports/json?select=code_ligne,catlig`;
const GARES_URL = `${ODS}/liste-des-gares/exports/json?select=code_uic,voyageurs,x_wgs84,y_wgs84`;

// Gares parisiennes (codes UIC) et nom affiché
export const PARIS = {
  87271007: 'Paris Nord', 87113001: 'Paris Est', 87686006: 'Paris Gare de Lyon',
  87686667: 'Paris Bercy', 87547000: 'Paris Austerlitz', 87391003: 'Paris Montparnasse',
  87391102: 'Paris Montparnasse (Vaugirard)', 87384008: 'Paris Saint-Lazare',
};
// Catégories retenues (préfixe des arrêts GTFS « StopPoint:OCE<catégorie>-<UIC> »)
// Lyria (Paris - Suisse) et ICE (Paris - Allemagne) : trains à grande vitesse, présents dans le GTFS SNCF
const CATS = { 'TGV INOUI': 'inoui', OUIGO: 'ouigo', Lyria: 'lyria', ICE: 'ice', INTERCITES: 'ic', 'INTERCITES de nuit': 'icn', 'Train TER': 'ter' };
const HIGH_SPEED = new Set(['inoui', 'ouigo', 'lyria', 'ice']);

// ---------------------------------------------------------------- utilitaires
function splitCsv(line) {
  if (line.indexOf('"') === -1) return line.split(',');
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}
async function readCsv(file, onRow) {
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  let header = null;
  for await (const line of rl) {
    if (!header) { header = splitCsv(line.replace(/^﻿/, '')); continue; }
    if (!line) continue;
    const v = splitCsv(line);
    const row = {};
    for (let i = 0; i < header.length; i++) row[header[i]] = v[i];
    onRow(row);
  }
}
const toSec = (t) => { const [h, m, s] = t.split(':').map(Number); return h * 3600 + m * 60 + s; };

const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
function dist(a, b) {
  const dLat = rad(b[1] - a[1]), x = rad(b[0] - a[0]) * Math.cos(rad((a[1] + b[1]) / 2));
  return Math.sqrt(x * x + dLat * dLat) * R;
}
function segDist(p, a, b) {
  const k = Math.cos(rad(p[1]));
  const ax = a[0] * k, ay = a[1], bx = b[0] * k, by = b[1], px = p[0] * k, py = p[1];
  const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L)) : 0;
  return dist(p, [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
}
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop();
    let md = 0, mi = -1;
    for (let i = s + 1; i < e; i++) { const d = segDist(pts[i], pts[s], pts[e]); if (d > md) { md = d; mi = i; } }
    if (md > tol && mi > 0) { keep[mi] = 1; stack.push([s, mi], [mi, e]); }
  }
  return pts.filter((_, i) => keep[i]);
}
function encodePolyline(pts) {
  let out = '', plat = 0, plon = 0;
  const enc = (v) => {
    v = v < 0 ? ~(v << 1) : v << 1;
    let s = '';
    while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; }
    return s + String.fromCharCode(v + 63);
  };
  for (const [lon, lat] of pts) {
    const la = Math.round(lat * 1e5), lo = Math.round(lon * 1e5);
    out += enc(la - plat) + enc(lo - plon);
    plat = la; plon = lo;
  }
  return out;
}
class Heap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(x) { const a = this.a; a.push(x); let i = a.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (a[p][0] <= a[i][0]) break; [a[p], a[i]] = [a[i], a[p]]; i = p; } }
  pop() {
    const a = this.a, top = a[0], last = a.pop();
    if (a.length) { a[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < a.length && a[l][0] < a[m][0]) m = l; if (r < a.length && a[r][0] < a[m][0]) m = r; if (m === i) break; [a[m], a[i]] = [a[i], a[m]]; i = m; } }
    return top;
  }
}

function download(url, file, label) {
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  console.log('Téléchargement :', label);
  execFileSync('curl', ['-sSfL', '--retry', '6', '--retry-all-errors', '--retry-delay', '2', '-o', file, url], { stdio: 'inherit' });
}

// ---------------------------------------------------------------- horaires (GTFS SNCF)
async function loadTimetable(dir) {
  const f = (n) => path.join(dir, n);
  const feed = {};
  await readCsv(f('feed_info.txt'), (r) => Object.assign(feed, r));
  const routes = new Map();
  await readCsv(f('routes.txt'), (r) => routes.set(r.route_id, r));
  const trips = new Map();
  await readCsv(f('trips.txt'), (r) => trips.set(r.trip_id, r));
  const names = new Map(), coords = new Map();
  await readCsv(f('stops.txt'), (r) => {
    const uic = r.stop_id.split('-').pop().replace('StopArea:OCE', '');
    if (!names.has(uic)) { names.set(uic, r.stop_name); coords.set(uic, [+r.stop_lon, +r.stop_lat]); }
  });
  const calls = new Map();
  await readCsv(f('stop_times.txt'), (r) => {
    let c = calls.get(r.trip_id);
    if (!c) calls.set(r.trip_id, (c = []));
    c.push(r);
  });
  const dates = new Map();
  await readCsv(f('calendar_dates.txt'), (r) => {
    if (r.exception_type !== '1') return;
    let d = dates.get(r.service_id);
    if (!d) dates.set(r.service_id, (d = []));
    d.push(r.date);
  });

  const start = feed.feed_start_date;
  const t0 = Date.UTC(+start.slice(0, 4), +start.slice(4, 6) - 1, +start.slice(6, 8));
  const dayIdx = (d) => Math.round((Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)) - t0) / 86400000);
  let nDays = 0;
  for (const ds of dates.values()) for (const d of ds) nDays = Math.max(nDays, dayIdx(d) + 1);

  const kept = new Map(); // signature -> trip
  let excludedIntl = 0, intl = 0;
  for (let [tid, rows] of calls) {
    rows.sort((a, b) => a.stop_sequence - b.stop_sequence);
    const cat = CATS[rows[0].stop_id.split('-')[0].replace('StopPoint:OCE', '')];
    if (!cat) continue;
    const all = rows.map((r) => r.stop_id.split('-').pop());
    if (!all.some((u) => PARIS[u])) continue;
    // Trains internationaux (Lyria, ICE, TGV vers la Suisse, l'Allemagne…) : gardés pour
    // leur parcours en France, avec le nom de leur vraie origine / destination à l'étranger
    const fr = all.map((u, i) => (u.startsWith('87') ? i : -1)).filter((i) => i >= 0);
    if (fr.length < 2 || fr[fr.length - 1] - fr[0] + 1 !== fr.length) { excludedIntl++; continue; }
    const ext = [fr[0] > 0 ? foreignName(names.get(all[0])) : null, fr[fr.length - 1] < all.length - 1 ? foreignName(names.get(all[all.length - 1])) : null];
    if (ext[0] || ext[1]) intl++;
    rows = fr.map((i) => rows[i]);
    const uics = fr.map((i) => all[i]);
    const t = trips.get(tid);
    const days = (dates.get(t.service_id) || []).map(dayIdx).filter((d) => d >= 0);
    if (!days.length) continue;
    const stops = rows.map((r, i) => [uics[i], toSec(r.arrival_time), toSec(r.departure_time)]);
    const sig = t.trip_headsign + '|' + cat + '|' + JSON.stringify(stops) + '|' + ext.join('|');
    let k = kept.get(sig);
    if (!k) kept.set(sig, (k = { num: t.trip_headsign, cat, route: t.route_id, stops, days: new Set(), ext: ext[0] || ext[1] ? ext : null }));
    for (const d of days) k.days.add(d);
  }
  console.log(`Trains retenus : ${kept.size} (dont ${intl} parcours internationaux limités à la France ; exclus : ${excludedIntl})`);
  return { feed, start, nDays, routes, names, coords, trips: [...kept.values()] };
}

/** Nom lisible d'une gare étrangère (« MILANO PORTA GARIBALDI », « Zuerich HB »). */
const UMLAUT = { Zuerich: 'Zürich', Muenchen: 'München', Koeln: 'Köln', Saarbruecken: 'Saarbrücken', Duesseldorf: 'Düsseldorf', Nuernberg: 'Nürnberg', Basel: 'Basel', Geneve: 'Genève' };
function foreignName(n) {
  if (!n) return null;
  let s = n.trim().replace(/\s+/g, ' ');
  if (s === s.toUpperCase()) s = s.toLowerCase().replace(/(^|[\s\-'(])(\p{L})/gu, (m, a, c) => a + c.toUpperCase()).replace(/\b(Hb|Sbb|Cff)\b/g, (m) => m.toUpperCase());
  return s.replace(/\b[A-Z][a-z]+\b/g, (w) => UMLAUT[w] || w);
}

// ---------------------------------------------------------------- réseau ferré (graphe)
function loadRail() {
  const rfn = JSON.parse(fs.readFileSync(path.join(CACHE, 'rfn.geojson'), 'utf8'));
  const lgv = new Set(JSON.parse(fs.readFileSync(path.join(CACHE, 'lgv.json'), 'utf8'))
    .filter((x) => /grande vitesse/i.test(x.catlig)).map((x) => x.code_ligne));
  // kind : 0 ligne classique exploitée, 1 LGV, 2 ligne fermée / neutralisée (dernier recours)
  const polys = [];
  for (const f of rfn.features) {
    const pr = f.properties;
    const coords = f.geometry?.type === 'LineString' ? [f.geometry.coordinates] : f.geometry?.type === 'MultiLineString' ? f.geometry.coordinates : [];
    const kind = pr.mnemo !== 'EXPLOITE' ? 2 : lgv.has(pr.code_ligne) ? 1 : 0;
    for (const cs of coords) if (cs.length >= 2) polys.push({ pts: cs.map((c) => [c[0], c[1]]), kind });
  }
  // Grille des segments, pour raccorder les extrémités de tronçons aux lignes voisines
  // (les tronçons d'une ligne qui en rejoint une autre s'arrêtent souvent à quelques
  // dizaines de mètres de celle-ci, au milieu d'un de ses segments).
  const CELL = 0.005;
  const cellOf = (p) => Math.floor(p[0] / CELL) + ':' + Math.floor(p[1] / CELL);
  const segGrid = new Map();
  polys.forEach((pl, pi) => {
    for (let i = 0; i < pl.pts.length - 1; i++) {
      const a = pl.pts[i], b = pl.pts[i + 1];
      const x0 = Math.floor(Math.min(a[0], b[0]) / CELL), x1 = Math.floor(Math.max(a[0], b[0]) / CELL);
      const y0 = Math.floor(Math.min(a[1], b[1]) / CELL), y1 = Math.floor(Math.max(a[1], b[1]) / CELL);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
        const k = x + ':' + y;
        if (!segGrid.has(k)) segGrid.set(k, []);
        segGrid.get(k).push([pi, i]);
      }
    }
  });
  const project = (p, a, b) => {
    const k = Math.cos(rad(p[1]));
    const dx = (b[0] - a[0]) * k, dy = b[1] - a[1], L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, (((p[0] - a[0]) * k) * dx + (p[1] - a[1]) * dy) / L)) : 0;
    const q = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    return { t, q, d: dist(p, q) };
  };
  const JOIN_M = 120;
  const inserts = polys.map(() => []); // [segIdx, t, point]
  const joins = []; // [pt extrémité, pt raccord, kind]
  polys.forEach((pl, pi) => {
    for (const end of [0, pl.pts.length - 1]) {
      const p = pl.pts[end];
      const [cx, cy] = cellOf(p).split(':').map(Number);
      let best = null;
      for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) {
        for (const [pj, i] of segGrid.get(x + ':' + y) || []) {
          // pas sur son propre tronçon, à proximité de l'extrémité
          if (pj === pi && Math.abs(i - end) <= 2) continue;
          const pr = project(p, polys[pj].pts[i], polys[pj].pts[i + 1]);
          if (pr.d < (best?.d ?? JOIN_M)) best = { pj, i, ...pr };
        }
      }
      if (!best) continue;
      if (best.d < 0.5) {
        // déjà au contact : on insère juste un sommet commun
        inserts[best.pj].push([best.i, best.t, p]);
      } else {
        inserts[best.pj].push([best.i, best.t, best.q]);
        joins.push([p, best.q, Math.max(pl.kind, polys[best.pj].kind)]);
      }
    }
  });
  const key = (p) => Math.round(p[0] * 1e5) + ',' + Math.round(p[1] * 1e5);
  const nodes = new Map(); // key -> { p, adj: [{ to, len, kind }] }
  const node = (p) => { const k = key(p); if (!nodes.has(k)) nodes.set(k, { p: [Math.round(p[0] * 1e5) / 1e5, Math.round(p[1] * 1e5) / 1e5], adj: [] }); return k; };
  const link = (ka, kb, kind) => {
    if (ka === kb || nodes.get(ka).adj.some((e) => e.to === kb)) return;
    const len = dist(nodes.get(ka).p, nodes.get(kb).p);
    nodes.get(ka).adj.push({ to: kb, len, kind });
    nodes.get(kb).adj.push({ to: ka, len, kind });
  };
  polys.forEach((pl, pi) => {
    const ins = inserts[pi].sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    const pts = [];
    let j = 0;
    for (let i = 0; i < pl.pts.length; i++) {
      pts.push(pl.pts[i]);
      while (j < ins.length && ins[j][0] === i) pts.push(ins[j++][2]);
    }
    let prev = null;
    for (const c of pts) { const k = node(c); if (prev) link(prev, k, pl.kind); prev = k; }
  });
  for (const [a, b, kind] of joins) link(node(a), node(b), kind);
  const cells = new Map();
  for (const [k, n] of nodes) { const c = cellOf(n.p); if (!cells.has(c)) cells.set(c, []); cells.get(c).push(k); }
  const near = (p, maxD, filter) => {
    let best = null;
    const [cx, cy] = cellOf(p).split(':').map(Number);
    const r = Math.ceil(maxD / 350) + 1;
    for (let x = cx - r; x <= cx + r; x++) for (let y = cy - r; y <= cy + r; y++) {
      for (const k of cells.get(x + ':' + y) || []) {
        if (filter && !filter(k)) continue;
        const d = dist(p, nodes.get(k).p);
        if (d <= maxD && (!best || d < best.d)) best = { k, d };
      }
    }
    return best;
  };
  // Culs-de-sac restants : raccord au sommet le plus proche (≤ 600 m) qui n'est pas
  // déjà voisin sur le graphe (trous dans les tracés publiés)
  let extra = 0;
  for (const [k, n] of nodes) {
    if (n.adj.length !== 1) continue;
    const close = new Set([k]);
    let front = [k];
    for (let h = 0; h < 40 && front.length; h++) {
      const nx = [];
      for (const f of front) for (const e of nodes.get(f).adj) if (!close.has(e.to)) { close.add(e.to); nx.push(e.to); }
      front = nx;
    }
    const b = near(n.p, 600, (k2) => !close.has(k2));
    if (b) { link(k, b.k, n.adj[0].kind); extra++; }
  }
  console.log(`Réseau ferré : ${nodes.size} sommets, ${joins.length + extra} raccords, ${lgv.size} lignes à grande vitesse`);
  return { nodes, near };
}

/** Graphe contracté : sommets = embranchements et gares ; arêtes = « chaînes » (polylignes). */
function contract(rail, keyNodes) {
  const { nodes } = rail;
  const isKey = (k) => keyNodes.has(k) || nodes.get(k).adj.length !== 2;
  const chains = [];
  const adj = new Map(); // key -> [{ chain, to, fwd }]
  const seen = new Set(); // arêtes déjà parcourues "a|b"
  for (const [k, n] of nodes) {
    if (!isKey(k)) continue;
    for (const e of n.adj) {
      if (seen.has(k + '|' + e.to)) continue;
      const pts = [n.p];
      const len = [0, 0, 0];
      let prev = k, cur = e, steps = 0;
      for (;;) {
        seen.add(prev + '|' + cur.to); seen.add(cur.to + '|' + prev);
        len[cur.kind] += cur.len;
        pts.push(nodes.get(cur.to).p);
        if (isKey(cur.to) || ++steps > 1e6) break;
        const nx = nodes.get(cur.to).adj.find((x) => x.to !== prev) || nodes.get(cur.to).adj[0];
        prev = cur.to; cur = nx;
      }
      const end = cur.to;
      const id = chains.push({ pts, len, a: k, b: end }) - 1;
      if (!adj.has(k)) adj.set(k, []);
      if (!adj.has(end)) adj.set(end, []);
      adj.get(k).push({ chain: id, to: end, fwd: true });
      adj.get(end).push({ chain: id, to: k, fwd: false });
    }
  }
  console.log(`Graphe contracté : ${adj.size} nœuds, ${chains.length} chaînes`);
  return { chains, adj };
}

/** Coût d'une chaîne selon le type de train (les trains classiques évitent les LGV). */
const chainCost = (c, hs) => c.len[0] + c.len[1] * (hs ? 1 : 8) + c.len[2] * 25;

function astar(g, rail, s, t, hs) {
  const tp = rail.nodes.get(t).p;
  const best = new Map([[s, 0]]), prev = new Map();
  const heap = new Heap();
  heap.push([dist(rail.nodes.get(s).p, tp), s]);
  while (heap.size) {
    const [, k] = heap.pop();
    if (k === t) break;
    const d = best.get(k);
    for (const e of g.adj.get(k) || []) {
      const nd = d + chainCost(g.chains[e.chain], hs);
      if (nd < (best.get(e.to) ?? Infinity)) {
        best.set(e.to, nd); prev.set(e.to, e);
        heap.push([nd + dist(rail.nodes.get(e.to).p, tp), e.to]);
      }
    }
  }
  if (!best.has(t)) return null;
  const out = [];
  for (let k = t; k !== s;) {
    const e = prev.get(k);
    out.push(e.fwd ? e.chain + 1 : -(e.chain + 1));
    k = e.fwd ? g.chains[e.chain].a : g.chains[e.chain].b;
  }
  return out.reverse();
}

// ---------------------------------------------------------------- main
async function main() {
  let dir = process.argv[2];
  if (!dir) {
    dir = path.join(CACHE, 'gtfs');
    if (!fs.existsSync(path.join(dir, 'stop_times.txt'))) {
      download(GTFS_URL, path.join(CACHE, 'gtfs.zip'), 'GTFS SNCF');
      execFileSync('unzip', ['-o', '-q', path.join(CACHE, 'gtfs.zip'), '-d', dir], { stdio: 'inherit' });
    }
  }
  download(RFN_URL, path.join(CACHE, 'rfn.geojson'), 'formes des lignes du RFN');
  download(LGV_URL, path.join(CACHE, 'lgv.json'), 'lignes à grande vitesse');
  download(GARES_URL, path.join(CACHE, 'gares.json'), 'liste des gares');

  const tt = await loadTimetable(dir);
  const stationsUsed = new Set(tt.trips.flatMap((t) => t.stops.map((s) => s[0])));

  // Position des gares : point de la gare sur la voie (liste des gares SNCF Réseau)
  const garePts = new Map();
  for (const g of JSON.parse(fs.readFileSync(path.join(CACHE, 'gares.json'), 'utf8'))) {
    if (!g.code_uic || g.x_wgs84 == null) continue;
    const u = String(g.code_uic).padStart(8, '0');
    if (!garePts.has(u)) garePts.set(u, []);
    garePts.get(u).push([g.x_wgs84, g.y_wgs84]);
  }

  const rail = loadRail();
  const exploited = (k) => rail.nodes.get(k).adj.some((e) => e.kind !== 2);
  const snap = new Map(); // uic -> nœud du graphe
  const stations = {};
  let far = 0;
  for (const u of stationsUsed) {
    const gtfsPt = tt.coords.get(u);
    const cands = [...(garePts.get(u) || []), gtfsPt];
    let best = null;
    for (const p of cands) {
      const b = rail.near(p, 1500, exploited) || rail.near(p, 3000);
      if (b && (!best || b.d < best.d)) best = b;
    }
    const pt = best ? rail.nodes.get(best.k).p : gtfsPt;
    if (best) snap.set(u, best.k); else { far++; console.warn('Gare loin des voies :', u, tt.names.get(u)); }
    stations[u] = [PARIS[u] || tt.names.get(u), pt[0], pt[1], PARIS[u] ? 1 : 0];
  }
  if (far) console.warn(`${far} gare(s) sans voie à proximité (tracé en ligne droite)`);

  const g = contract(rail, new Set(snap.values()));

  // Itinéraire entre deux gares consécutives
  const segs = {};
  const usedChains = new Map(); // ancien indice -> nouveau
  let longDetour = 0, missing = 0;
  for (const t of tt.trips) {
    const hs = HIGH_SPEED.has(t.cat);
    for (let i = 0; i < t.stops.length - 1; i++) {
      const a = t.stops[i][0], b = t.stops[i + 1][0];
      const key = a + '>' + b + (hs ? '' : '~');
      if (key in segs) continue;
      const sa = snap.get(a), sb = snap.get(b);
      let route = sa && sb && sa !== sb ? astar(g, rail, sa, sb, hs) : null;
      if (route) {
        const len = route.reduce((x, c) => x + g.chains[Math.abs(c) - 1].len.reduce((p, q) => p + q, 0), 0);
        const direct = dist(stations[a].slice(1, 3), stations[b].slice(1, 3));
        // Trou dans les tracés publiés : mieux vaut une ligne droite qu'un détour absurde
        if (len > direct * 2.5 + 5000) { longDetour++; route = null; console.warn(`Détour suspect ${stations[a][0]} → ${stations[b][0]} : ${Math.round(len / 1000)} km pour ${Math.round(direct / 1000)} km (ligne droite)`); }
      } else if (sa !== sb) missing++;
      segs[key] = route ? route.map((c) => {
        const old = Math.abs(c) - 1;
        if (!usedChains.has(old)) usedChains.set(old, usedChains.size);
        return Math.sign(c) * (usedChains.get(old) + 1);
      }) : null;
    }
  }
  console.log(`Tronçons : ${Object.keys(segs).length} (sans itinéraire : ${missing}, détours suspects : ${longDetour})`);
  const chains = [], lgvFlags = [];
  for (const [old] of [...usedChains.entries()].sort((x, y) => x[1] - y[1])) {
    const c = g.chains[old];
    chains.push(encodePolyline(simplify(c.pts, 8)));
    lgvFlags.push(c.len[1] > (c.len[0] + c.len[2]) ? 1 : 0);
  }

  // « generated » = version du GTFS SNCF (et non la date du jour) : sans nouvelles
  // données, les fichiers produits sont identiques et la mise à jour quotidienne ne commite rien.
  const site = { generated: tt.feed.feed_version || tt.start, stations, chains, lgv: lgvFlags, segs };
  fs.writeFileSync(OUT_SITE, JSON.stringify(site));
  console.log(`→ ${path.relative(ROOT, OUT_SITE)} (${Math.round(fs.statSync(OUT_SITE).size / 1024)} Ko)`);

  // Horaires (serveur) : jours de circulation en bits (base64) depuis la date de début
  const routeIdx = new Map(), routes = [];
  const trips = tt.trips.map((t) => {
    if (!routeIdx.has(t.route)) {
      const r = tt.routes.get(t.route);
      routeIdx.set(t.route, routes.push([r.route_short_name, r.route_long_name, r.route_color || '']) - 1);
    }
    const bits = new Uint8Array(Math.ceil(tt.nDays / 8));
    for (const d of t.days) bits[d >> 3] |= 1 << (d & 7);
    return [t.num, t.cat, routeIdx.get(t.route), t.stops, Buffer.from(bits).toString('base64'), ...(t.ext ? [t.ext] : [])];
  });
  const start = `${tt.start.slice(0, 4)}-${tt.start.slice(4, 6)}-${tt.start.slice(6, 8)}`;
  fs.mkdirSync(path.dirname(OUT_SERVER), { recursive: true });
  fs.writeFileSync(OUT_SERVER, JSON.stringify({ generated: site.generated, start, days: tt.nDays, routes, trips }));
  console.log(`→ ${path.relative(ROOT, OUT_SERVER)} (${Math.round(fs.statSync(OUT_SERVER).size / 1024)} Ko, ${trips.length} trains)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
