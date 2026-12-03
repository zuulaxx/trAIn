/**
 * Réparation locale de la mise à jour quotidienne du réseau.
 *
 *   node scripts/repair-network.mjs <réseau-de-la-veille.json> <défauts.json>
 *
 * Quand le contrôle des voies (scripts/audit-3d.mjs --strict --json défauts.json) trouve
 * un défaut bloquant dans les données du jour, on ne jette pas toute la mise à jour :
 * seul l'endroit fautif reprend la version de la veille, tout le reste garde les données
 * du jour. public/data/network.json est modifié sur place.
 *
 * - Raccord avec une marche (voie coupée) : sur 400 m autour du raccord, les tracés de la
 *   ligne reprennent l'altitude de la veille (fondu sur les 160 derniers mètres). Sans
 *   tracé de la veille à cet endroit, les deux côtés sont mis à la même hauteur.
 * - Gare non raccordée, ou trajet de train hors des rails : les tronçons concernés de la
 *   ligne (ceux qui arrivent à cette gare, ou entre ces deux gares) reprennent le tracé de
 *   la veille, avec son altitude, et ce tracé est ajouté aux rails dessinés de la ligne.
 *
 * Le contrôle est ensuite relancé par le workflow ; s'il échoue encore, tout le réseau de
 * la veille est gardé (les autres données, grandes lignes et horaires, sont mises à jour).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Network, decodePolyline } from '../public/js/network.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILE = path.join(ROOT, 'public', 'data', 'network.json');
const [prevFile, defFile] = process.argv.slice(2);
if (!prevFile || !defFile) { console.error('usage : node scripts/repair-network.mjs <réseau-de-la-veille.json> <défauts.json>'); process.exit(2); }

const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const prevData = JSON.parse(fs.readFileSync(prevFile, 'utf8'));
const def = JSON.parse(fs.readFileSync(defFile, 'utf8'));
const net = new Network(data), prev = new Network(prevData);

const R = 6371008.8, rad = (d) => (d * Math.PI) / 180;
const dist = (a, b) => Math.hypot(rad(b[0] - a[0]) * Math.cos(rad((a[1] + b[1]) / 2)), rad(b[1] - a[1])) * R;
const smooth = (t) => t * t * (3 - 2 * t);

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

/** Altitude de la veille d'une ligne en un point (null : pas de voie de la veille à moins de 30 m). */
const prevGeo = new Map();
function prevZ(line, p) {
  if (!prevGeo.has(line)) prevGeo.set(line, prev.lineGeometries3(line));
  let best = 30, z = null;
  for (const { pts, z: zs } of prevGeo.get(line)) {
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      // projection sur le segment (plan local)
      const kx = Math.cos(rad(p[1]));
      const ax = (a[0] - p[0]) * kx, ay = a[1] - p[1], bx = (b[0] - p[0]) * kx, by = b[1] - p[1];
      const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
      const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
      const d = Math.hypot(ax + t * dx, ay + t * dy) * rad(1) * R;
      if (d < best) { best = d; z = zs ? zs[i] + t * (zs[i + 1] - zs[i]) : 0; }
    }
  }
  return z;
}

const fixed = [];

// 1) marches : altitude de la veille autour du raccord
const RADIUS = 400, BLEND = 160;
for (const s of def.steps || []) {
  const shapes = (data.ref?.[s.id] || []).filter((x) => typeof x === 'number');
  let touched = 0, fromPrev = 0, total = 0;
  // altitude commune si la veille n'a pas de voie ici : moyenne des extrémités au raccord
  const ends = [];
  for (const si of shapes) {
    const pts = net.shape(si).pts, z = net.shapeZ(si) || pts.map(() => 0);
    for (const e of [0, pts.length - 1]) if (dist(pts[e], s.at) < 2) ends.push(z[e]);
  }
  const common = ends.length ? ends.reduce((a, v) => a + v, 0) / ends.length : 0;
  for (const si of shapes) {
    const pts = net.shape(si).pts;
    if (!pts.some((p) => dist(p, s.at) < RADIUS)) continue;
    const z = net.shapeZ(si) || pts.map(() => 0);
    const out = z.map((v, i) => {
      const d = dist(pts[i], s.at);
      if (d >= RADIUS) return v;
      total++;
      const w = d <= RADIUS - BLEND ? 1 : smooth((RADIUS - d) / BLEND);
      const old = prevZ(s.id, pts[i]);
      if (old != null) fromPrev++;
      return w * (old ?? common) + (1 - w) * v;
    });
    data.elev[si] = out.map((v) => Math.round(v * 2));
    touched++;
  }
  fixed.push(`marche ${s.line} vers ${s.at[1].toFixed(5)}, ${s.at[0].toFixed(5)} : ${touched} tracé(s), altitude de la veille sur ${fromPrev}/${total} points`);
}

// 2) gares non raccordées et trajets hors des rails : tronçons de la veille
function prevLeg(line, a, b) {
  for (const p of prev.byLine[line] || []) for (let k = 0; k < p.st.length - 1; k++) {
    if (p.st[k] === a && p.st[k + 1] === b) return prev.legPoints(p, k);
    if (p.st[k] === b && p.st[k + 1] === a) return [...prev.legPoints(p, k)].reverse();
  }
  return null;
}
const added = new Map(); // ligne|a|b → indice du tracé ajouté
function useLeg(line, p, k) {
  const a = p.st[k], b = p.st[k + 1], key = `${line}|${a}|${b}`;
  if (!added.has(key)) {
    const pts = prevLeg(line, a, b);
    if (!pts || pts.length < 2) { added.set(key, null); return false; }
    const si = data.shapes.length;
    data.shapes.push(encodePolyline(pts));
    const enc = decodePolyline(data.shapes[si]); // points tels qu'ils seront relus (arrondis à 1e-5)
    const z = enc.map((q) => prevZ(line, q) ?? 0);
    if (z.some((v) => Math.abs(v) >= 0.5)) data.elev[si] = z.map((v) => Math.round(v * 2));
    (data.ref[line] ||= []).push(si);
    added.set(key, si);
  }
  const si = added.get(key);
  if (si == null) return false;
  const raw = data.patterns[p.idx];
  if (!raw.fix) raw.fix = Array(raw.st.length - 1).fill(null);
  raw.fix[k] = si;
  return true;
}
for (const g of def.gaps || []) {
  let n = 0, miss = 0;
  for (const p of net.byLine[g.id] || []) for (let k = 0; k < p.st.length - 1; k++) {
    if (p.st[k] !== g.st && p.st[k + 1] !== g.st) continue;
    if (useLeg(g.id, p, k)) n++; else miss++;
  }
  fixed.push(`gare non raccordée (${g.txt}) : ${n} tronçon(s) repris de la veille${miss ? `, ${miss} sans équivalent la veille` : ''}`);
}
for (const o of def.offRail || []) {
  let n = 0, miss = 0;
  for (const p of net.byLine[o.id] || []) for (let k = 0; k < p.st.length - 1; k++) {
    const ab = (p.st[k] === o.a && p.st[k + 1] === o.b) || (p.st[k] === o.b && p.st[k + 1] === o.a);
    if (!ab) continue;
    if (useLeg(o.id, p, k)) n++; else miss++;
  }
  fixed.push(`trajet hors des rails (${o.txt}) : ${n} tronçon(s) repris de la veille${miss ? `, ${miss} sans équivalent la veille` : ''}`);
}

fs.writeFileSync(FILE, JSON.stringify(data));
console.log(`Réparation locale (version de la veille aux seuls endroits fautifs) : ${fixed.length} défaut(s)`);
for (const f of fixed) console.log('  ' + f);
