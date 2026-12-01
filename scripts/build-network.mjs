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
  for (const p of patterns.values()) {
    p.shape = [...p.shapes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (p.shape) usedShapes.add(p.shape);
  }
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
    shapeIndex.set(sid, o);
    return o;
  };

  // Distance de chaque gare le long du tracé (projection monotone)
  const patternsOut = [];
  const stationsUsed = new Map();
  for (const p of [...patterns.values()].sort((a, b) => b.count - a.count)) {
    const sh = p.shape ? getShape(p.shape) : null;
    let offsets = null, shapeIdx = -1;
    if (sh) {
      offsets = []; let seg = 0; let ok = true;
      for (const q of p.quays) {
        const s = stops.get(q);
        const pt = [s.lon, s.lat];
        let best = { d: Infinity };
        for (let i = seg; i < sh.pts.length - 1; i++) {
          const pr = projectOnSegment(pt, sh.pts[i], sh.pts[i + 1]);
          if (pr.d < best.d) best = { d: pr.d, i, t: pr.t };
          if (best.d < 15 && pr.d > best.d + 400) break;
        }
        if (best.d > 600) { ok = false; break; }
        seg = best.i;
        const along = sh.cum[best.i] + (sh.cum[best.i + 1] - sh.cum[best.i]) * best.t;
        offsets.push(Math.round(Math.max(along, offsets[offsets.length - 1] ?? 0)));
      }
      if (ok) shapeIdx = sh.idx; else offsets = null;
    }
    if (!offsets) {
      // Pas de tracé exploitable : lignes droites entre gares
      offsets = null;
    }
    const runs = p.runs.map((r, i) => {
      if (r.length) return median(r);
      const a = stops.get(p.quays[i]), b = stops.get(p.quays[i + 1]);
      return Math.round(dist([a.lon, a.lat], [b.lon, b.lat]) / (lines[p.line].mode === 'metro' ? 9 : 16)) + 20;
    });
    const head = [...p.heads.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
    patternsOut.push({ line: p.line, dir: p.dir, st: p.stations, sh: shapeIdx, off: offsets, run: runs, n: p.count, head });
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

  const out = {
    generated: new Date().toISOString(),
    source: 'Île-de-France Mobilités — GTFS (Licence Mobilités)',
    lines, stations, siri, shapes: shapesOut, patterns: patternsOut,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out));
  console.log(`OK → ${path.relative(ROOT, OUT)} (${(fs.statSync(OUT).size / 1e6).toFixed(2)} Mo) : ${Object.keys(lines).length} lignes, ${Object.keys(stations).length} gares, ${patternsOut.length} missions, ${shapesOut.length} tracés`);
}

main().catch((e) => { console.error(e); process.exit(1); });
