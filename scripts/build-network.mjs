#!/usr/bin/env node
/**
 * Construit public/data/network.json à partir du GTFS officiel d'Île-de-France Mobilités.
 *
 *   node scripts/build-network.mjs [dossier_gtfs]
 *
 * Sans argument, le GTFS est téléchargé (≈150 Mo) dans .cache/gtfs.
 * Le fichier produit contient :
 *   - les lignes (Métro, RER, Transilien) avec leurs couleurs officielles,
 *   - les gares/stations (zones d'arrêt) et la table de correspondance
 *     identifiants temps réel (SIRI) -> gare,
 *   - les « missions » (suites de gares desservies) avec leur tracé et
 *     les temps de parcours théoriques entre gares.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GTFS_URL = 'https://eu.ftp.opendatasoft.com/stif/GTFS/IDFM-gtfs.zip';
const OUT = path.join(ROOT, 'public', 'data', 'network.json');

// Lignes affichées. L'ordre sert au tri dans l'interface.
const LINES = {
  // Métro
  C01371: { mode: 'metro', name: '1' }, C01372: { mode: 'metro', name: '2' },
  C01373: { mode: 'metro', name: '3' }, C01386: { mode: 'metro', name: '3bis' },
  C01374: { mode: 'metro', name: '4' }, C01375: { mode: 'metro', name: '5' },
  C01376: { mode: 'metro', name: '6' }, C01377: { mode: 'metro', name: '7' },
  C01387: { mode: 'metro', name: '7bis' }, C01378: { mode: 'metro', name: '8' },
  C01379: { mode: 'metro', name: '9' }, C01380: { mode: 'metro', name: '10' },
  C01381: { mode: 'metro', name: '11' }, C01382: { mode: 'metro', name: '12' },
  C01383: { mode: 'metro', name: '13' }, C01384: { mode: 'metro', name: '14' },
  // RER
  C01742: { mode: 'rer', name: 'A' }, C01743: { mode: 'rer', name: 'B' },
  C01727: { mode: 'rer', name: 'C' }, C01728: { mode: 'rer', name: 'D' },
  C01729: { mode: 'rer', name: 'E' },
  // Transilien
  C01737: { mode: 'train', name: 'H' }, C01739: { mode: 'train', name: 'J' },
  C01738: { mode: 'train', name: 'K' }, C01740: { mode: 'train', name: 'L' },
  C01736: { mode: 'train', name: 'N' }, C01730: { mode: 'train', name: 'P' },
  C01731: { mode: 'train', name: 'R' }, C01741: { mode: 'train', name: 'U' },
  C02711: { mode: 'train', name: 'V' },
};

// ---------------------------------------------------------------- CSV utils
function splitCsv(line) {
  if (line.indexOf('"') === -1) return line.split(',');
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

async function readCsv(file, onRow) {
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  let header = null;
  for await (let line of rl) {
    if (!header) { header = splitCsv(line.replace(/^﻿/, '')); continue; }
    if (!line) continue;
    const v = splitCsv(line);
    const row = {};
    for (let i = 0; i < header.length; i++) row[header[i]] = v[i];
    onRow(row);
  }
}

const toSec = (t) => { if (!t) return null; const [h, m, s] = t.split(':').map(Number); return h * 3600 + m * 60 + s; };
const strip = (id) => id.replace(/^IDFM:/, '');

// ----------------------------------------------------------- géométrie
const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
function dist(a, b) {
  const dLat = rad(b[1] - a[1]), dLon = rad(b[0] - a[0]);
  const x = dLon * Math.cos(rad((a[1] + b[1]) / 2));
  return Math.sqrt(x * x + dLat * dLat) * R;
}
// Projection d'un point sur un segment (approximation plane locale)
function projectOnSegment(p, a, b) {
  const k = Math.cos(rad(p[1]));
  const ax = a[0] * k, ay = a[1], bx = b[0] * k, by = b[1], px = p[0] * k, py = p[1];
  const dx = bx - ax, dy = by - ay;
  const L = dx * dx + dy * dy;
  let t = L ? ((px - ax) * dx + (py - ay) * dy) / L : 0;
  t = Math.max(0, Math.min(1, t));
  const q = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  return { t, d: dist(p, q) };
}
// Douglas-Peucker (tolérance en mètres)
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop();
    let md = 0, mi = -1;
    for (let i = s + 1; i < e; i++) {
      const d = projectOnSegment(pts[i], pts[s], pts[e]).d;
      if (d > md) { md = d; mi = i; }
    }
    if (md > tol && mi > 0) { keep[mi] = 1; stack.push([s, mi], [mi, e]); }
  }
  return pts.filter((_, i) => keep[i]);
}
// Encodage polyline (précision 1e5) pour réduire la taille du JSON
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
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };


// ------------------------------------------------- référentiel officiel des tracés IDFM
const REF_URL = 'https://data.iledefrance-mobilites.fr/api/explore/v2.1/catalog/datasets/traces-du-reseau-ferre-idf/exports/geojson';
const RAIL_MODES = new Set(['RER', 'TRAIN', 'TER']);
const CELL = 0.004; // ~300 m

function loadReference(file) {
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    console.log('Téléchargement du référentiel des tracés IDFM…');
    execFileSync('curl', ['-sSfL', '--compressed', '--retry', '3', '-o', file, REF_URL], { stdio: 'inherit' });
  }
  const gj = JSON.parse(fs.readFileSync(file, 'utf8'));
  const segs = [];
  const grid = new Map();
  const feats = [];
  for (const f of gj.features) {
    const pr = f.properties;
    const coords = f.geometry?.type === 'LineString' ? [f.geometry.coordinates] : f.geometry?.type === 'MultiLineString' ? f.geometry.coordinates : [];
    const rail = RAIL_MODES.has(pr.mode);
    for (const cs of coords) {
      feats.push({ line: pr.idrefligc, rail, coords: cs });
      for (let i = 0; i < cs.length - 1; i++) {
        const sg = { a: cs[i], b: cs[i + 1], line: pr.idrefligc, rail };
        const id = segs.push(sg) - 1;
        const x0 = Math.floor(Math.min(sg.a[0], sg.b[0]) / CELL), x1 = Math.floor(Math.max(sg.a[0], sg.b[0]) / CELL);
        const y0 = Math.floor(Math.min(sg.a[1], sg.b[1]) / CELL), y1 = Math.floor(Math.max(sg.a[1], sg.b[1]) / CELL);
        for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
          const k = x + ':' + y;
          if (!grid.has(k)) grid.set(k, []);
          grid.get(k).push(id);
        }
      }
    }
  }
  /** Distance (m) d'un point au tracé officiel de la ligne (ou voies ferrées partagées). */
  const distTo = (pt, line, allowRail) => {
    const cx = Math.floor(pt[0] / CELL), cy = Math.floor(pt[1] / CELL);
    let best = Infinity;
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) {
      for (const id of grid.get(x + ':' + y) || []) {
        const sg = segs[id];
        if (sg.line !== line && !(allowRail && sg.rail)) continue;
        const d = projectOnSegment(pt, sg.a, sg.b).d;
        if (d < best) best = d;
      }
    }
    return best;
  };
  return { segs, grid, feats, distTo };
}

/** Graphe de routage sur le référentiel, pour une ligne (avec voies partagées pour RER/Train). */
function buildGraph(ref, line, allowRail) {
  const key = (p) => Math.round(p[0] * 1e5) + ',' + Math.round(p[1] * 1e5);
  const nodes = new Map(); // key -> {p, adj: [[key, cost]]}
  const node = (p) => { const k = key(p); if (!nodes.has(k)) nodes.set(k, { p, adj: [] }); return k; };
  const ends = [];
  for (const f of ref.feats) {
    const own = f.line === line;
    if (!own && !(allowRail && f.rail)) continue;
    const w = own ? 1 : 1.6; // on préfère les voies de la ligne elle-même
    let prev = null;
    for (const c of f.coords) {
      const k = node(c);
      if (prev && prev !== k) {
        const d = dist(nodes.get(prev).p, c) * w;
        nodes.get(prev).adj.push([k, d]); nodes.get(k).adj.push([prev, d]);
      }
      prev = k;
    }
    ends.push(key(f.coords[0]), key(f.coords[f.coords.length - 1]));
  }
  // raccords : extrémités proches d'un autre sommet (≤ 30 m)
  const cellOf = (p) => Math.floor(p[0] / 0.0005) + ':' + Math.floor(p[1] / 0.0005);
  const cells = new Map();
  for (const [k, n] of nodes) { const c = cellOf(n.p); if (!cells.has(c)) cells.set(c, []); cells.get(c).push(k); }
  for (const k of new Set(ends)) {
    const n = nodes.get(k);
    const [cx, cy] = cellOf(n.p).split(':').map(Number);
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) {
      for (const k2 of cells.get(x + ':' + y) || []) {
        if (k2 === k) continue;
        const d = dist(n.p, nodes.get(k2).p);
        if (d <= 30) { n.adj.push([k2, d + 5]); nodes.get(k2).adj.push([k, d + 5]); }
      }
    }
  }
  return { nodes, cells, cellOf };
}

function nearestNode(g, p, maxD = 400) {
  let best = null;
  const [cx, cy] = g.cellOf(p).split(':').map(Number);
  const r = Math.ceil(maxD / 40);
  for (let x = cx - r; x <= cx + r; x++) for (let y = cy - r; y <= cy + r; y++) {
    for (const k of g.cells.get(x + ':' + y) || []) {
      const d = dist(p, g.nodes.get(k).p);
      if (d <= maxD && (!best || d < best.d)) best = { k, d };
    }
  }
  return best;
}

/** Plus court chemin (Dijkstra) entre deux points sur le graphe. */
function route(g, a, b) {
  const s = nearestNode(g, a), t = nearestNode(g, b);
  if (!s || !t) return null;
  const distM = new Map([[s.k, 0]]), prev = new Map();
  const heap = [[0, s.k]];
  const push = (x) => { heap.push(x); let i = heap.length - 1; while (i > 0) { const pa = (i - 1) >> 1; if (heap[pa][0] <= heap[i][0]) break; [heap[pa], heap[i]] = [heap[i], heap[pa]]; i = pa; } };
  const pop = () => { const top = heap[0]; const last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
  const limit = dist(a, b) * 4 + 3000;
  while (heap.length) {
    const [d, k] = pop();
    if (k === t.k) break;
    if (d > (distM.get(k) ?? Infinity) || d > limit) continue;
    for (const [k2, w] of g.nodes.get(k).adj) {
      const nd = d + w;
      if (nd < (distM.get(k2) ?? Infinity)) { distM.set(k2, nd); prev.set(k2, k); push([nd, k2]); }
    }
  }
  if (!distM.has(t.k)) return null;
  const pts = [];
  for (let k = t.k; k; k = prev.get(k)) { pts.push(g.nodes.get(k).p); if (k === s.k) break; }
  return pts.reverse();
}

// ---------------------------------------------------------------- main
async function main() {
  let dir = process.argv[2];
  if (!dir) {
    dir = path.join(ROOT, '.cache', 'gtfs');
    if (!fs.existsSync(path.join(dir, 'stop_times.txt'))) {
      fs.mkdirSync(dir, { recursive: true });
      console.log('Téléchargement du GTFS IDFM…');
      execFileSync('curl', ['-sSfL', '-o', path.join(dir, 'gtfs.zip'), GTFS_URL], { stdio: 'inherit' });
      execFileSync('unzip', ['-o', '-q', path.join(dir, 'gtfs.zip'), '-d', dir], { stdio: 'inherit' });
    }
  }
  const f = (n) => path.join(dir, n);

  // Routes : couleurs officielles
  const lines = {};
  await readCsv(f('routes.txt'), (r) => {
    const id = strip(r.route_id);
    if (!LINES[id]) return;
    lines[id] = { id, ...LINES[id], color: '#' + r.route_color.toUpperCase(), text: '#' + r.route_text_color.toUpperCase(), long: r.route_long_name };
  });
  Object.keys(LINES).forEach((id, i) => { if (lines[id]) lines[id].order = i; else console.warn('Ligne absente du GTFS', id); });

  // Trips
  const trips = new Map();
  await readCsv(f('trips.txt'), (r) => {
    const id = strip(r.route_id);
    if (!lines[id]) return;
    trips.set(r.trip_id, { line: id, dir: Number(r.direction_id) || 0, shape: r.shape_id, head: r.trip_headsign, calls: [] });
  });
  console.log('Trips retenus :', trips.size);

  // Arrêts
  const stops = new Map();
  await readCsv(f('stops.txt'), (r) => {
    stops.set(r.stop_id, { id: r.stop_id, name: r.stop_name, lon: +r.stop_lon, lat: +r.stop_lat, type: r.location_type, parent: r.parent_station });
  });

  // Horaires
  let n = 0;
  await readCsv(f('stop_times.txt'), (r) => {
    const t = trips.get(r.trip_id);
    if (!t) return;
    t.calls.push([+r.stop_sequence, r.stop_id, toSec(r.arrival_time), toSec(r.departure_time)]);
    if (++n % 500000 === 0) process.stdout.write('.');
  });
  console.log('\nPassages lus :', n);

  const stationOf = (stopId) => {
    const s = stops.get(stopId);
    if (!s) return null;
    return s.parent ? strip(s.parent) : strip(stopId);
  };

  // Missions (patterns) : suite de gares par ligne / sens
  const patterns = new Map();
  const usedShapes = new Set();
  for (const t of trips.values()) {
    if (t.calls.length < 2) continue;
    t.calls.sort((a, b) => a[0] - b[0]);
    const st = [], quays = [], times = [];
    for (const c of t.calls) {
      const s = stationOf(c[1]);
      if (!s || st[st.length - 1] === s) continue;
      st.push(s); quays.push(c[1]); times.push([c[2], c[3]]);
    }
    if (st.length < 2) continue;
    const key = t.line + '|' + st.join('>');
    let p = patterns.get(key);
    if (!p) { p = { line: t.line, dir: t.dir, stations: st, quays, shapes: new Map(), runs: st.slice(1).map(() => []), heads: new Map(), count: 0 }; patterns.set(key, p); }
    p.count++;
    if (t.shape) p.shapes.set(t.shape, (p.shapes.get(t.shape) || 0) + 1);
    p.heads.set(t.head, (p.heads.get(t.head) || 0) + 1);
    if (p.count <= 400) for (let i = 1; i < st.length; i++) {
      const d = times[i][0] - (times[i - 1][1] ?? times[i - 1][0]);
      if (d > 0 && d < 3600) p.runs[i - 1].push(d);
    }
  }
  for (const p of patterns.values()) for (const sid of p.shapes.keys()) usedShapes.add(sid);
  console.log('Missions :', patterns.size);

  // Formes
  const shapePts = new Map();
  await readCsv(f('shapes.txt'), (r) => {
    if (!usedShapes.has(r.shape_id)) return;
    let a = shapePts.get(r.shape_id);
    if (!a) shapePts.set(r.shape_id, (a = []));
    a.push([+r.shape_pt_sequence, +r.shape_pt_lon, +r.shape_pt_lat]);
  });

  const shapeIndex = new Map(); const shapesOut = [];
  const getShape = (sid) => {
    if (shapeIndex.has(sid)) return shapeIndex.get(sid);
    const raw = shapePts.get(sid);
    if (!raw) return null;
    raw.sort((a, b) => a[0] - b[0]);
    let pts = raw.map((x) => [x[1], x[2]]);
    pts = simplify(pts, 3);
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
    const o = { idx: shapesOut.length, pts, cum };
    shapesOut.push(encodePolyline(pts));
    shapeList[o.idx] = o;
    shapeIndex.set(sid, o);
    return o;
  };

  // Référentiel officiel des tracés (contrôle et correction des tracés GTFS)
  const ref = loadReference(path.join(ROOT, '.cache', 'ref', 'traces.geojson'));
  const MAX_DEV = 35; // écart maximal toléré (m) entre le tracé GTFS et le tracé officiel
  const graphs = new Map(), routes = new Map();
  const extra = {}, extraSeen = new Set(), fixPts = new Map();
  const report = { legs: 0, fixed: 0, kept: 0, failed: 0, noRef: 0, byLine: {}, failures: [] };
  const shapeList = [];
  const pointAt = (sh, d) => {
    let i = 1;
    while (i < sh.cum.length - 1 && sh.cum[i] < d) i++;
    const t = (d - sh.cum[i - 1]) / ((sh.cum[i] - sh.cum[i - 1]) || 1);
    return [sh.pts[i - 1][0] + (sh.pts[i][0] - sh.pts[i - 1][0]) * t, sh.pts[i - 1][1] + (sh.pts[i][1] - sh.pts[i - 1][1]) * t];
  };

  // Distance de chaque gare le long du tracé (projection monotone)
  const patternsOut = [];
  const stationsUsed = new Map();
  for (const p of [...patterns.values()].sort((a, b) => b.count - a.count)) {
    // Calage des gares sur le tracé : on essaie chaque tracé de la mission (du plus
    // fréquent au moins fréquent), d'abord en avançant pas à pas, puis sans
    // limite de recherche (cas des boucles de terminus).
    const project = (sh, greedy) => {
      const offsets = []; let seg = 0;
      for (const q of p.quays) {
        const s = stops.get(q);
        const pt = [s.lon, s.lat];
        let best = { d: Infinity };
        for (let i = seg; i < sh.pts.length - 1; i++) {
          const pr = projectOnSegment(pt, sh.pts[i], sh.pts[i + 1]);
          if (pr.d < best.d) best = { d: pr.d, i, t: pr.t };
          // première bonne correspondance : on n'explore pas le reste du tracé
          if (greedy && best.d < 80 && sh.cum[i] - sh.cum[best.i] > 1500) break;
        }
        if (best.d > 600) return null;
        seg = best.i;
        const along = sh.cum[best.i] + (sh.cum[best.i + 1] - sh.cum[best.i]) * best.t;
        offsets.push(Math.round(Math.max(along, offsets[offsets.length - 1] ?? 0)));
      }
      return offsets;
    };
    let offsets = null, shapeIdx = -1;
    const candidates = [...p.shapes.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0]);
    outer: for (const greedy of [true, false]) {
      for (const sid of candidates) {
        const sh = getShape(sid);
        if (!sh) continue;
        const o = project(sh, greedy);
        if (o) { offsets = o; shapeIdx = sh.idx; break outer; }
      }
    }
    // Contrôle de chaque tronçon par rapport au référentiel officiel IDFM ;
    // un tronçon qui s'en écarte est remplacé par un itinéraire sur ce référentiel.
    const mode = lines[p.line].mode;
    const allowRail = mode !== 'metro';
    const fix = {};
    const legs = p.stations.length - 1;
    for (let k = 0; k < legs; k++) {
      report.legs++;
      let dev = Infinity, missing = 0, samples = 0, legLen = 0;
      if (offsets) {
        const sh = shapeList[shapeIdx];
        const d0 = offsets[k], d1 = offsets[k + 1];
        legLen = d1 - d0;
        dev = 0;
        for (let d = d0 + 30; d < d1 - 30; d += 25) {
          const x = ref.distTo(pointAt(sh, d), p.line, allowRail);
          samples++;
          if (x === Infinity) missing++; else dev = Math.max(dev, x);
        }
        // Référentiel absent autour des gares elles-mêmes (ligne récente, hors
        // Île-de-France…) : on ne peut pas contrôler, on garde le GTFS. Sinon, un
        // tracé GTFS loin du référentiel est une erreur.
        const qa0 = stops.get(p.quays[k]), qb0 = stops.get(p.quays[k + 1]);
        const covered = ref.distTo([qa0.lon, qa0.lat], p.line, allowRail) < 300 && ref.distTo([qb0.lon, qb0.lat], p.line, allowRail) < 300;
        if (!covered) { report.noRef++; continue; }
        if (missing) dev = Infinity;
      }
      if (dev <= MAX_DEV) continue;
      const qa = stops.get(p.quays[k]), qb = stops.get(p.quays[k + 1]);
      const gkey = p.line + allowRail;
      if (!graphs.has(gkey)) graphs.set(gkey, buildGraph(ref, p.line, allowRail));
      const rkey = p.quays[k] + '>' + p.quays[k + 1] + gkey;
      if (!routes.has(rkey)) {
        const r = route(graphs.get(gkey), [qa.lon, qa.lat], [qb.lon, qb.lat]);
        let idx = null;
        let rLen = 0;
        if (r) for (let i = 1; i < r.length; i++) rLen += dist(r[i - 1], r[i]);
        // itinéraire incohérent (détour) : on ne remplace pas le tracé GTFS
        const straight = dist([qa.lon, qa.lat], [qb.lon, qb.lat]);
        const ok = r && r.length >= 2 && rLen <= Math.max(straight * 1.6 + 300, legLen ? legLen * 1.3 : 0);
        if (ok) {
          const pts = simplify([[qa.lon, qa.lat], ...r, [qb.lon, qb.lat]], 3);
          idx = shapesOut.length;
          shapesOut.push(encodePolyline(pts));
          shapeList[idx] = null;
          fixPts.set(idx, pts);
        }
        routes.set(rkey, idx);
      }
      const idx = routes.get(rkey);
      if (idx != null) { fix[k] = idx; report.fixed++; (report.byLine[lines[p.line].name] ||= { fixed: 0, failed: 0 }).fixed++; }
      else if (offsets) { report.kept++; }
      else { report.failed++; (report.byLine[lines[p.line].name] ||= { fixed: 0, failed: 0 }).failed++; report.failures.push(`${lines[p.line].name} : ${qa.name} → ${qb.name}`); }
    }
    // Tronçons à dessiner en plus du référentiel : ceux qui ne suivent pas le tracé
    // officiel de LA ligne (voies partagées avec une autre ligne, ex. RER B/D).
    for (let k = 0; k < legs; k++) {
      let key, pts;
      if (fix[k] != null) { key = 'f' + fix[k]; }
      else if (offsets) { key = shapeIdx + ':' + offsets[k] + '-' + offsets[k + 1]; }
      else continue;
      if (extraSeen.has(key)) continue;
      extraSeen.add(key);
      if (fix[k] != null) pts = fixPts.get(fix[k]);
      else {
        const sh = shapeList[shapeIdx]; pts = [];
        for (let d = offsets[k]; d <= offsets[k + 1]; d += 20) pts.push(pointAt(sh, d));
        pts.push(pointAt(sh, offsets[k + 1]));
      }
      if (!pts || pts.length < 2) continue;
      let off = 0, n = 0;
      for (let i = 0; i < pts.length; i += Math.max(1, Math.floor(pts.length / 40))) { n++; if (ref.distTo(pts[i], p.line, false) > 20) off++; }
      if (off / n > 0.3) (extra[p.line] ||= []).push(encodePolyline(simplify(pts, 3)));
    }
    const runs = p.runs.map((r, i) => {
      if (r.length) return median(r);
      const a = stops.get(p.quays[i]), b = stops.get(p.quays[i + 1]);
      return Math.round(dist([a.lon, a.lat], [b.lon, b.lat]) / (lines[p.line].mode === 'metro' ? 9 : 16)) + 20;
    });
    const head = [...p.heads.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
    const po = { line: p.line, dir: p.dir, st: p.stations, sh: shapeIdx, off: offsets, run: runs, n: p.count, head };
    if (Object.keys(fix).length) po.fix = fix;
    patternsOut.push(po);
    for (const s of p.stations) {
      if (!stationsUsed.has(s)) stationsUsed.set(s, new Set());
      stationsUsed.get(s).add(p.line);
    }
  }

  // Gares + correspondance identifiants SIRI -> gare
  const stations = {};
  for (const [sid, ls] of stationsUsed) {
    const s = stops.get('IDFM:' + sid);
    if (!s) continue;
    stations[sid] = { name: s.name, lon: +s.lon.toFixed(6), lat: +s.lat.toFixed(6), lines: [...ls].sort((a, b) => lines[a].order - lines[b].order) };
  }
  const siri = {};
  for (const s of stops.values()) {
    if (s.type === '1') continue;
    const st = s.parent ? strip(s.parent) : null;
    if (!st || !stations[st]) continue;
    const id = strip(s.id);
    if (id.startsWith('monomodalStopPlace:')) siri['SP:' + id.slice(19)] = st;
    else if (/^\d+$/.test(id)) siri['Q:' + id] = st;
  }
  // Les zones d'arrêt elles-mêmes (SP:<id>) quand utilisées directement
  for (const st of Object.keys(stations)) siri['SP:' + st] ??= st;

  // Rapport de contrôle
  const stationIssues = [];
  for (const [sid, st] of Object.entries(stations)) {
    for (const l of st.lines) {
      // distance de la gare (quai le plus proche) au tracé officiel de la ligne
      let best = Infinity;
      for (const s2 of stops.values()) {
        if (s2.parent !== 'IDFM:' + sid || s2.type === '1') continue;
        best = Math.min(best, ref.distTo([s2.lon, s2.lat], l, lines[l].mode !== 'metro'));
      }
      if (best > 150) stationIssues.push(`${lines[l].name} — ${st.name} : ${best === Infinity ? '> 300' : Math.round(best)} m`);
    }
  }
  console.log(`\nContrôle des tracés (référentiel IDFM, tolérance ${MAX_DEV} m) :`);
  console.log(`  ${report.legs} tronçons vérifiés, ${report.fixed} corrigés, ${report.kept} conservés faute de mieux, ${report.failed} sans tracé, ${report.noRef} hors référentiel (GTFS conservé)`);
  for (const [l, r] of Object.entries(report.byLine)) console.log(`  ligne ${l} : ${r.fixed} corrigés${r.failed ? `, ${r.failed} sans tracé` : ''}`);
  for (const f of report.failures.slice(0, 20)) console.log('  ⚠ sans tracé :', f);
  console.log(`  Gares à plus de 150 m du tracé officiel de leur ligne : ${stationIssues.length}`);
  for (const x of stationIssues.slice(0, 30)) console.log('   -', x);

  // Tracés officiels des lignes (pour le dessin)
  const refOut = {};
  for (const f of ref.feats) {
    if (!lines[f.line]) continue;
    (refOut[f.line] ||= []).push(encodePolyline(simplify(f.coords, 2)));
  }

  const out = {
    generated: new Date().toISOString(),
    source: 'Île-de-France Mobilités — GTFS et référentiel des tracés (Licence Mobilités / ODbL)',
    lines, stations, siri, shapes: shapesOut, patterns: patternsOut, ref: refOut, extra,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out));
  console.log(`OK → ${path.relative(ROOT, OUT)} (${(fs.statSync(OUT).size / 1e6).toFixed(2)} Mo) : ${Object.keys(lines).length} lignes, ${Object.keys(stations).length} gares, ${patternsOut.length} missions, ${shapesOut.length} tracés`);
}

main().catch((e) => { console.error(e); process.exit(1); });
