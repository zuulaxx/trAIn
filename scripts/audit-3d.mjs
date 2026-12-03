#!/usr/bin/env node
/**
 * Contrôle du relief 3D : chaque voie et chaque station est-elle à la bonne hauteur ?
 *
 *   node scripts/audit-3d.mjs           (après npm run build:data, cache OSM présent)
 *
 * Pour chaque ligne, le tracé (un point tous les 10 m) est comparé aux voies
 * OpenStreetMap de la même ligne (même direction, à moins de 15 m) :
 *  - portion en l'air (> 1 m) sans pont ni viaduc OSM : la voie flotterait ;
 *  - portion souterraine (< −1 m) sans tunnel OSM ;
 *  - viaduc OSM (≥ 80 m) mais tracé au sol, ou tunnel OSM mais tracé au sol ;
 *  - stations : hauteur du quai comparée à celle de la voie, et stations aériennes
 *    connues (métro parisien) au sol dans les données.
 * Les rampes (pente de 4 % au plus) sont tolérées aux extrémités d'un pont ou d'un tunnel.
 * Contrôles de continuité : croisements entre lignes assez espacés, raccords sans marche,
 * voie commune à une seule hauteur, trajets des trains sur des rails dessinés.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Network } from '../public/js/network.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const net = new Network(JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'data', 'network.json'), 'utf8')));
const osmFile = path.join(ROOT, '.cache', 'osm', 'rails-all.json');
if (!fs.existsSync(osmFile)) { console.error('Cache OSM absent : lancer npm run build:data'); process.exit(1); }
const osm = JSON.parse(fs.readFileSync(osmFile, 'utf8'));

const R = 6371008.8, rad = (d) => (d * Math.PI) / 180;
const dist = (a, b) => { const x = rad(b[0] - a[0]) * Math.cos(rad((a[1] + b[1]) / 2)), y = rad(b[1] - a[1]); return Math.hypot(x, y) * R; };
function segDist(p, a, b) {
  const k = Math.cos(rad(p[1]));
  const ax = a[0] * k, bx = b[0] * k, px = p[0] * k, dx = bx - ax, dy = b[1] - a[1], L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (p[1] - a[1]) * dy) / L)) : 0;
  return dist(p, [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
}
const num = (v) => { const n = parseFloat(String(v ?? '').split(';')[0]); return Number.isFinite(n) ? n : null; };

/** Nature d'une voie OSM : viaduc, pont court, tunnel, tranchée couverte courte, sol. */
function kindOf(t, len) {
  const layer = num(t.layer);
  const tunnel = (t.tunnel && t.tunnel !== 'no') || t.location === 'underground';
  // niveau < 0 sans tunnel ni couche négative : tranchée ouverte (fix-osm.mjs : ≈ 6 m)
  if (!tunnel && (layer ?? 0) >= 0 && (num(t.level) ?? 0) < 0) return 'tranchee';
  if (tunnel || (layer ?? 0) < 0) return tunnel && len < 50 && (layer ?? -1) >= -1 ? 'passage' : 'tunnel';
  const bridge = t.bridge && t.bridge !== 'no';
  if (bridge || (layer ?? 0) > 0) return len >= 80 ? 'viaduc' : 'pont';
  if (t.embankment === 'yes') return 'remblai';
  return 'sol';
}

// index des voies OSM (hors voies de service), par maille
const C = 0.002;
function index(ways) {
  const g = new Map();
  for (const w of ways) {
    const pts = w.geometry.map((n) => [n.lon, n.lat]);
    let len = 0; for (let i = 1; i < pts.length; i++) len += dist(pts[i - 1], pts[i]);
    const kind = kindOf(w.tags, len);
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1], brg = Math.atan2(b[1] - a[1], (b[0] - a[0]) * Math.cos(rad(a[1])));
      for (let x = Math.floor(Math.min(a[0], b[0]) / C); x <= Math.floor(Math.max(a[0], b[0]) / C); x++) for (let y = Math.floor(Math.min(a[1], b[1]) / C); y <= Math.floor(Math.max(a[1], b[1]) / C); y++) {
        const k = x + ':' + y; if (!g.has(k)) g.set(k, []); g.get(k).push({ a, b, kind, brg, id: w.id });
      }
    }
  }
  return (p, brg) => {
    let best = null; const cx = Math.floor(p[0] / C), cy = Math.floor(p[1] / C);
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const s of g.get(x + ':' + y) || []) {
      let da = Math.abs(s.brg - brg) % Math.PI; if (da > Math.PI / 2) da = Math.PI - da;
      if (da > 0.6) continue;
      const d = segDist(p, s.a, s.b);
      if (d <= 15 && (!best || d < best.d)) best = { d, kind: s.kind, id: s.id };
    }
    return best;
  };
}
const main = osm.elements.filter((e) => e.type === 'way' && e.geometry && !/^(yard|siding|spur)$/.test(e.tags.service || ''));
const railIdx = index(main.filter((w) => w.tags.railway !== 'subway'));
const subAll = main.filter((w) => w.tags.railway === 'subway');
const subIdx = index(subAll);
const metroIdx = new Map();
function finder(line) {
  if (line.mode !== 'metro') return railIdx;
  if (!metroIdx.has(line.id)) {
    const name = String(line.name).toLowerCase();
    const ws = subAll.filter((w) => String(w.tags.ref || '').toLowerCase().replace(/^m/, '').split(/[;,]/).includes(name));
    const own = ws.length >= 3 ? index(ws) : null;
    metroIdx.set(line.id, own ? (p, b) => own(p, b) ?? subIdx(p, b) : subIdx);
  }
  return metroIdx.get(line.id);
}

/** Points tous les 10 m d'une polyligne, avec altitude interpolée. */
function resample(pts, z) {
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const L = dist(pts[i], pts[i + 1]), n = Math.max(1, Math.ceil(L / 10));
    for (let k = 0; k < n; k++) {
      const t = k / n;
      out.push({ p: [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t], z: z ? z[i] + (z[i + 1] - z[i]) * t : 0, brg: Math.atan2(pts[i + 1][1] - pts[i][1], (pts[i + 1][0] - pts[i][0]) * Math.cos(rad(pts[i][1]))) });
    }
  }
  if (pts.length) out.push({ p: pts[pts.length - 1], z: z ? z[z.length - 1] : 0, brg: out.length ? out[out.length - 1].brg : 0 });
  return out;
}

// Stations aériennes du métro parisien (sur viaduc), pour contrôle
export const AERIAL = {
  2: ['Barbès - Rochechouart', 'La Chapelle', 'Stalingrad', 'Jaurès'],
  5: ["Gare d'Austerlitz"],
  13: ['Malakoff - Rue Étienne Dolet'],
  6: ['Passy', 'Bir-Hakeim', 'Dupleix', 'La Motte-Picquet - Grenelle', 'Cambronne', 'Sèvres-Lecourbe', 'Glacière', 'Corvisart', 'Nationale', 'Chevaleret', 'Quai de la Gare'],
};

const near = (v, z, ok) => v != null && ok.includes(v.kind);
const isTun = (k) => k === 'tunnel';
const PORTAL = -5.8; // m : tête de tunnel dessinée (depth.js)
const portals = [];
const report = [];
let stations = 0;
let crossings = [];
let totalM = 0, okM = 0;
for (const line of net.lineList) {
  const find = finder(line);
  const issues = [];
  const seen = new Set();
  for (const { pts, z } of net.lineGeometries3(line.id)) {
    const key = pts.map((p) => p[0].toFixed(4) + ',' + p[1].toFixed(4)).join(';');
    if (seen.has(key)) continue; seen.add(key);
    const S = resample(pts, z);
    const o = S.map((s) => find(s.p, s.brg));
    totalM += S.length * 10;
    // classement de chaque point
    const cls = S.map((s, i) => {
      const k = o[i]?.kind;
      if (s.z > 1) return near(o[i], s.z, ['viaduc', 'pont', 'remblai']) ? 'ok' : 'air';
      if (s.z < -1) return near(o[i], s.z, ['tunnel', 'passage', 'tranchee']) ? 'ok' : 'sous';
      if (k === 'viaduc') return 'viaduc-au-sol';
      if (k === 'tunnel') return 'tunnel-au-sol';
      return 'ok';
    });
    // tolérance des rampes (pente de 4 % au plus, cf. fix-osm.mjs) : un défaut à moins
    // d'une longueur de rampe (hauteur / 4 %, + 60 m) d'un ouvrage du bon type est une rampe
    // d'accès (remblai avant un viaduc, descente dans un tunnel)
    const has = (i, kinds) => { const R = Math.ceil((Math.abs(S[i].z) / 0.04 + 60) / 10); for (let j = Math.max(0, i - R); j <= Math.min(S.length - 1, i + R); j++) if (o[j] && kinds.includes(o[j].kind)) return true; return false; };
    for (let i = 0; i < S.length; i++) {
      if (cls[i] === 'air' && has(i, ['viaduc', 'pont'])) cls[i] = 'ok';
      if (cls[i] === 'sous' && has(i, ['tunnel', 'passage', 'tranchee'])) cls[i] = 'ok';
      // pas de voie OSM retrouvée : on ne peut rien dire
      if ((cls[i] === 'air' || cls[i] === 'sous') && !o[i]) cls[i] = 'inconnu';
    }
    // entrées de tunnel (la voie passe sous PORTAL : tête du tunnel dessinée, depth.js) :
    // elles doivent être là où commence un tunnel OSM. Côté profond, un tunnel OSM à moins
    // de 200 m ; côté sol, une portion hors tunnel à moins de 200 m (sinon la descente est
    // dessinée trop tard, en plein tunnel : ligne 6 à Bercy, station en hauteur)
    const isT = (k) => k === 'tunnel' || k === 'passage';
    for (let i = 0; i < S.length - 1; i++) {
      if ((S[i].z > PORTAL) === (S[i + 1].z > PORTAL)) continue;
      const deepDir = S[i + 1].z <= PORTAL ? 1 : -1;
      const side = (dir) => { const out = []; for (let k = 1; k <= 20; k++) { const j = dir > 0 ? i + k : i + 1 - k; if (j >= 0 && j < S.length) out.push(o[j]?.kind ?? null); } return out; };
      const deep = side(deepDir), shallow = side(-deepDir);
      const known = (a) => a.filter((k) => k != null);
      if (known(deep).length >= 5 && !deep.some(isT)) portals.push({ line: line.name, at: S[i].p, why: 'pas de tunnel OSM côté souterrain' });
      else if (known(shallow).length >= 10 && known(shallow).every(isT)) portals.push({ line: line.name, at: S[i].p, why: 'descente dessinée en plein tunnel OSM (trop tard)' });
    }
    for (let i = 0; i < S.length;) {
      if (cls[i] === 'ok') { okM += 10; i++; continue; }
      let j = i; while (j < S.length && cls[j] === cls[i]) j++;
      const len = (j - i) * 10;
      // ouvrage court dessiné au sol (pont sur une rue, passage sous une route) : la carte
      // est plate, la voie au sol y est juste ; seuls les longs viaducs / tunnels comptent
      const minLen = cls[i] === 'viaduc-au-sol' || cls[i] === 'tunnel-au-sol' ? 150 : 50;
      if (len >= minLen && cls[i] !== 'inconnu') {
        const zs = S.slice(i, j).map((s) => s.z);
        issues.push({ type: cls[i], len, at: S[(i + j) >> 1].p, zmin: Math.min(...zs), zmax: Math.max(...zs) });
      } else okM += len;
      i = j;
    }
  }
  // stations : hauteur de la voie là où le train s'arrête (pas au point GPS de la station,
  // parfois à plus de 30 m de la voie)
  const st = [];
  const at = new Map();
  for (const p of net.byLine[line.id] || []) for (let k = 0; k < p.st.length; k++) {
    if (at.has(p.st[k])) continue;
    const leg = k < p.st.length - 1 ? net.legPoints(p, k) : k > 0 ? net.legPoints(p, k - 1) : null;
    if (!leg || !leg.length) continue;
    const J = k < p.st.length - 1 ? leg[0] : leg[leg.length - 1];
    const K = k < p.st.length - 1 ? leg[Math.min(1, leg.length - 1)] : leg[Math.max(0, leg.length - 2)];
    at.set(p.st[k], { z: net.elevAt(line.id, J[0], J[1]), J, brg: Math.atan2(K[1] - J[1], (K[0] - J[0]) * Math.cos(rad(J[1]))) });
  }
  for (const [sid, { z: zs, J, brg }] of at) {
    const s = net.stations[sid];
    const aerial = (AERIAL[line.name] || []).includes(s.name);
    if (aerial && zs < 3) st.push(`${s.name} : station aérienne, voie à ${zs.toFixed(1)} m`);
    // niveau du quai d'après OSM : souterrain dessiné hors sol, ou viaduc dessiné au sol
    const k = find(J, brg)?.kind;
    if (isTun(k) && zs > -2) st.push(`${s.name} : quai en tunnel (OSM), voie à ${zs.toFixed(1)} m`);
    if (k === 'viaduc' && zs < 1) st.push(`${s.name} : quai sur viaduc (OSM), voie à ${zs.toFixed(1)} m`);
  }
  stations += at.size;
  report.push({ line, issues, st });
}

// Croisements entre lignes : deux voies qui se croisent sur le plan (à moins de 8 m) doivent
// être à des niveaux nettement différents (rame affichée ≈ 4,8 m de haut), sauf
// croisement à niveau au sol et voies communes (parallèles, même niveau).
{
  const C = 0.0002, pts = [];
  for (const line of net.lineList) for (const { pts: P, z } of net.lineGeometries3(line.id)) {
    const S = resample(P, z);
    for (const s of S) pts.push({ ...s, line });
  }
  const grid = new Map();
  pts.forEach((s, k) => { const key = Math.floor(s.p[0] / C) + ':' + Math.floor(s.p[1] / C); if (!grid.has(key)) grid.set(key, []); grid.get(key).push(k); });
  const found = new Map();
  pts.forEach((a, ka) => {
    const cx = Math.floor(a.p[0] / C), cy = Math.floor(a.p[1] / C);
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const kb of grid.get(x + ':' + y) || []) {
      if (kb <= ka) continue;
      const b = pts[kb];
      if (b.line === a.line || dist(a.p, b.p) > 8) continue;
      let da = Math.abs(a.brg - b.brg) % Math.PI; if (da > Math.PI / 2) da = Math.PI - da;
      if (da < 0.5) continue; // parallèles : voies communes ou côte à côte
      if (Math.abs(a.z) < 0.5 && Math.abs(b.z) < 0.5) continue; // croisement à niveau au sol
      if (Math.abs(a.z - b.z) >= 5.5) continue;
      const names = [a.line.name, b.line.name].sort().join(' × ');
      const key = names + '@' + a.p[0].toFixed(3) + ',' + a.p[1].toFixed(3);
      if (!found.has(key)) found.set(key, { names, at: a.p, dz: Math.abs(a.z - b.z), za: a.z, zb: b.z, la: a.line.name, lb: b.line.name });
    }
  });
  crossings = [...found.values()];
}

// Raccords et voies communes : deux tracés qui se rejoignent ou passent sur la même voie
// (à moins de 2 m, parallèles) doivent être à la même hauteur, sinon la voie est coupée
// (marche) ou dessinée en double. Et chaque trajet de train suit des rails dessinés.
const steps = [], doubled = [], offRail = [], gaps = [];
{
  const C = 0.0002, P = [], grid = new Map();
  for (const line of net.lineList) net.lineGeometries3(line.id).forEach(({ pts, z }, gi) => {
    for (const s of resample(pts, z)) {
      const k = Math.floor(s.p[0] / C) + ':' + Math.floor(s.p[1] / C);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(P.length);
      P.push({ ...s, line, g: line.id + '#' + gi });
    }
    // extrémités : mêmes tests, à moins de 1,5 m (raccord) quel que soit l'angle
    for (const e of [0, pts.length - 1]) P.push({ p: pts[e], z: z ? z[e] : 0, brg: null, line, g: line.id + '#' + gi, end: true });
  });
  const seen = new Set();
  P.forEach((a, ka) => {
    const cx = Math.floor(a.p[0] / C), cy = Math.floor(a.p[1] / C);
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const kb of grid.get(x + ':' + y) || []) {
      const b = P[kb];
      if (b.g === a.g) continue;
      const d = dist(a.p, b.p), dz = Math.abs(a.z - b.z);
      const key = [a.line.name, b.line.name].sort().join('/') + '@' + a.p[0].toFixed(3) + a.p[1].toFixed(3);
      if (a.end) {
        if (b.line === a.line && d < 1.5 && dz > 0.6 && !seen.has(key)) { seen.add(key); steps.push({ line: a.line.name, id: a.line.id, at: a.p, za: a.z, zb: b.z }); }
        continue;
      }
      if (kb <= ka || d > 2) continue;
      let da = Math.abs(a.brg - b.brg) % Math.PI; if (da > Math.PI / 2) da = Math.PI - da;
      if (da > 0.3) continue;
      // même ligne : toujours la même voie ; deux lignes : voie commune si l'écart est faible
      // (au-delà, deux voies superposées : ligne 1 au-dessus du RER A)
      if (dz > 3 && dz < (b.line === a.line ? 12 : 4) && !seen.has(key)) { seen.add(key); doubled.push({ names: [a.line.name, b.line.name].join('/'), at: a.p, za: a.z, zb: b.z }); }
    }
  });
  // en gare : tous les tronçons d'une ligne arrivent au même point d'arrêt
  for (const line of net.lineList) {
    const at = new Map();
    for (const p of net.byLine[line.id] || []) for (let k = 0; k < p.st.length - 1; k++) {
      const leg = net.legPoints(p, k);
      for (const [st, q] of [[p.st[k], leg[0]], [p.st[k + 1], leg[leg.length - 1]]]) { if (!at.has(st)) at.set(st, []); at.get(st).push(q); }
    }
    for (const [st, qs] of at) {
      let far = 0; for (const a of qs) for (const b of qs) far = Math.max(far, dist(a, b));
      if (far > 2) gaps.push({ id: line.id, st, txt: `${line.mode === 'metro' ? 'Métro' : line.mode === 'rer' ? 'RER' : 'Ligne'} ${line.name} à ${net.stations[st].name} : ${Math.round(far)} m` });
    }
  }
  for (const line of net.lineList) {
    const G = net.lineGeometries3(line.id).map(({ pts }) => pts);
    const near = (q) => { let best = Infinity; for (const g of G) for (let i = 0; i < g.length - 1; i++) best = Math.min(best, segDist(q, g[i], g[i + 1])); return best; };
    const done = new Set();
    for (const p of net.byLine[line.id] || []) for (let k = 0; k < p.st.length - 1; k++) {
      const key = [p.st[k], p.st[k + 1]].sort().join('|');
      if (done.has(key)) continue; done.add(key);
      const leg = net.legPoints(p, k);
      const worst = Math.max(...resample(leg, null).filter((_, i) => i % 5 === 0).map((s) => near(s.p)));
      if (worst > 25) offRail.push({ id: line.id, a: p.st[k], b: p.st[k + 1], txt: `${line.mode === 'metro' ? 'Métro' : line.mode === 'rer' ? 'RER' : 'Ligne'} ${line.name} ${net.stations[p.st[k]].name} → ${net.stations[p.st[k + 1]].name} : ${Math.round(worst)} m` });
    }
  }
}

const label = { air: "en l'air sans pont OSM", sous: 'souterrain sans tunnel OSM', 'viaduc-au-sol': 'viaduc OSM, tracé au sol', 'tunnel-au-sol': 'tunnel OSM, tracé au sol' };
let n = 0;
for (const { line, issues, st } of report) {
  if (!issues.length && !st.length) continue;
  console.log(`\n${line.mode === 'metro' ? 'Métro' : line.mode === 'rer' ? 'RER' : 'Train'} ${line.name}`);
  for (const x of issues.sort((a, b) => b.len - a.len)) { n++; console.log(`  ${label[x.type]} : ${x.len} m (${x.zmin.toFixed(1)} à ${x.zmax.toFixed(1)} m) vers ${x.at[1].toFixed(5)}, ${x.at[0].toFixed(5)}`); }
  for (const s of st) { n++; console.log('  ' + s); }
}
if (crossings.length) {
  console.log(`\nCroisements trop serrés (moins de 5,5 m entre les rails) : ${crossings.length}`);
  for (const c of crossings.slice(0, 40)) console.log(`  ${c.names} : ${c.la} ${c.za.toFixed(1)} m, ${c.lb} ${c.zb.toFixed(1)} m vers ${c.at[1].toFixed(5)}, ${c.at[0].toFixed(5)}`);
  n += crossings.length;
}
if (steps.length) { console.log(`\nRaccords avec une marche (voie coupée) : ${steps.length}`); for (const x of steps.slice(0, 30)) console.log(`  ${x.line} : ${x.za.toFixed(1)} m / ${x.zb.toFixed(1)} m vers ${x.at[1].toFixed(5)}, ${x.at[0].toFixed(5)}`); n += steps.length; }
if (doubled.length) { console.log(`\nMême voie dessinée à deux hauteurs (3 m ou plus) : ${doubled.length}`); for (const x of doubled.slice(0, 30)) console.log(`  ${x.names} : ${x.za.toFixed(1)} m / ${x.zb.toFixed(1)} m vers ${x.at[1].toFixed(5)}, ${x.at[0].toFixed(5)}`); n += doubled.length; }
if (portals.length) { console.log(`\nEntrées de tunnel mal placées : ${portals.length}`); for (const x of portals.slice(0, 40)) console.log(`  ${x.line} : ${x.why} vers ${x.at[1].toFixed(5)}, ${x.at[0].toFixed(5)}`); n += portals.length; }
if (gaps.length) { console.log(`\nGares où les voies d'une ligne ne se raccordent pas : ${gaps.length}`); for (const x of gaps.slice(0, 30)) console.log('  ' + x.txt); n += gaps.length; }
if (offRail.length) { console.log(`\nTrajets de trains à plus de 25 m des rails dessinés : ${offRail.length}`); for (const x of offRail.slice(0, 30)) console.log('  ' + x.txt); n += offRail.length; }
// --strict (mise à jour automatique) : échec si une voie est coupée, une gare non
// raccordée ou un train hors de ses rails ; le site garde alors les données de la veille
const blocking = steps.length + gaps.length + offRail.length;
// --json <fichier> : défauts bloquants, pour les réparer localement (scripts/repair-network.mjs)
const ji = process.argv.indexOf('--json');
if (ji > 0 && process.argv[ji + 1]) fs.writeFileSync(process.argv[ji + 1], JSON.stringify({ steps: steps.map(({ id, line, at }) => ({ id, line, at })), gaps: gaps.map(({ id, st, txt }) => ({ id, st, txt })), offRail: offRail.map(({ id, a, b, txt }) => ({ id, a, b, txt })) }, null, 1));
if (process.argv.includes('--strict') && blocking) {
  console.log(`\n${n} défaut(s), dont ${blocking} bloquant(s) (voies coupées, gares non raccordées, trains hors des rails) : mise à jour refusée.`);
  process.exit(1);
}
console.log(`\n${n} défaut(s). Stations contrôlées : ${stations}. Tracés contrôlés : ${(totalM / 1000).toFixed(0)} km, ${(100 * okM / totalM).toFixed(1)} % conformes.`);
