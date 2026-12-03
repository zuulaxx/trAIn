/**
 * Stations en 3D, construites le long de la voie réelle (courbes comprises), à l'altitude
 * de la voie, pour les stations visibles à l'écran.
 *
 * Emplacement : le point d'arrêt des trains est au milieu du quai réel quand
 * OpenStreetMap le connaît (scripts/fix-osm.mjs) ; la longueur du quai est celle d'OSM,
 * sinon la longueur habituelle (métro 75 m, RER et Transilien 225 m).
 *
 * Aspect inspiré des stations parisiennes :
 *  - souterraine : quais latéraux en pierre claire avec bande de vigilance blanche,
 *    voûte elliptique carrelée de blanc (translucide, pour voir les rames à l'intérieur),
 *    rampe lumineuse au sommet, plaques bleues au nom de la station sur les piédroits,
 *    sièges orange, sol sombre entre les quais ;
 *  - sur viaduc : quais et marquise vitrée ;
 *  - en surface : quais et abris.
 * L'aménagement réel de chaque station (quai central, couloirs, décor) n'est pas publié en
 * données ouvertes : c'est un modèle type, à l'emplacement et à la profondeur exacts.
 *
 * Pôles (Châtelet - Les Halles, Gare du Nord…) : chaque station tient compte de ses
 * voisines (station-fit.js) : une seule station pour des voies communes, stations côte à
 * côte arrêtées à mi-distance, voûte abaissée sous une ligne qui passe au-dessus.
 *
 * Tailles : comme les rames, les largeurs et hauteurs sont grossies (facteur uw) et les
 * longueurs suivent la longueur affichée des rames, pour que la rame à quai occupe le
 * quai comme en réalité.
 */
import * as THREE from 'https://unpkg.com/three@0.160.0/build/three.module.js';
import { RAIL_PX, railScale } from './tracks.js';
import { distance } from './network.js';
import { segmentGrid, neighbours, fit } from './station-fit.js';

/* global maplibregl */

const DEFAULT_LEN = { metro: 75, rer: 225, train: 225 };
const LINE_LEN = { 1: 90, 4: 90, 14: 120, '3bis': 60, '7bis': 60 }; // métro : quais plus longs / plus courts
const DIM = {
  metro: { halfW: 1.22, gap: 0.3, plat: 4, h: 1.0, vault: 5.9, trainReal: 75 },
  rer: { halfW: 1.45, gap: 0.3, plat: 6, h: 0.92, vault: 8, trainReal: 112 },
  train: { halfW: 1.45, gap: 0.3, plat: 6, h: 0.92, vault: 8, trainReal: 112 },
};
// longueur réelle des rames dessinées par mode (models.js : 3 voitures), pour l'échelle
const MODEL_LEN = { metro: 3 * 15 + 2 * 0.7, rer: 3 * 22 + 2 * 0.8, train: 4 * 18 + 3 * 0.7 };

const C = (hex, a = 1) => { const c = new THREE.Color(hex); return [c.r, c.g, c.b, a]; };
const COL = {
  floor: C('#3a3e45'), top: C('#cdc7bb'), edge: C('#f6f4ee'), face: C('#8d887e'), end: C('#a39e93'),
  vault: C('#f4f1e8', 0.3), crown: C('#fff6d5', 0.85), seat: C('#ec7a2b'),
  glass: C('#cfe2ee', 0.35), steel: C('#6f7782'), shelter: C('#d7dde3', 0.6),
  pier: C('#b8b1a5'), beam: C('#9d968a'), soffit: C('#7f7a71'),
};

export class StationLayer {
  /**
   * @param {import('./network.js').Network} net
   * @param {{ toLocal: Function, K: number, group: THREE.Group }} depth  repère des voies en relief
   */
  constructor(net, depth) {
    this.net = net;
    this.depth = depth;
    this.group = new THREE.Group();
    depth.group.add(this.group);
    this.solid = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });
    this.glass = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, transparent: true, depthWrite: false });
    // stations souterraines « vues à travers le sol », comme leurs voies (depth.js)
    this.ghost = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, transparent: true, opacity: 0.62, depthWrite: false });
    this.textures = new Map();
    this.stops = this.collect();
    this.last = null;
    this.modes = null;
    this.highlight = null;
  }

  /** Arrêts : chemin de la voie de part et d'autre du point d'arrêt (lon/lat + distances). */
  collect() {
    const net = this.net, out = [];
    for (const line of net.lineList) {
      const seen = new Map();
      for (const p of net.byLine[line.id] || []) {
        const n = p.st.length;
        for (let k = 0; k < n; k++) {
          const fwd = k < n - 1 ? net.legPoints(p, k) : null;
          const back = k > 0 ? [...net.legPoints(p, k - 1)].reverse() : null;
          if (!fwd && !back) continue;
          const inner = !!(fwd && back);
          const cur = seen.get(p.st[k]);
          if (cur && (cur.inner || !inner)) continue;
          // chemin orienté : de l'arrière (s < 0) vers l'avant (s > 0), point d'arrêt en s = 0
          const ahead = fwd || back, behind = fwd && back ? back : null;
          const pts = [...(behind ? [...behind].reverse().slice(0, -1) : []), ...ahead];
          const s0 = behind ? cumLen(behind) : 0;
          seen.set(p.st[k], { line, st: p.st[k], inner, pts, cum: cumArr(pts), s0, J: ahead[0] });
        }
      }
      for (const v of seen.values()) {
        const key = line.id + '|' + v.st;
        const osm = net.data.platforms?.[key];
        const def = line.mode === 'metro' ? LINE_LEN[line.name] || DEFAULT_LEN.metro : DEFAULT_LEN[line.mode] || 225;
        // longueur OSM si plausible (un quai découpé en morceaux est plus court que la réalité)
        v.len = osm && osm >= def * 0.7 && osm <= def * 1.8 ? osm : def;
        out.push(v);
      }
    }
    return out;
  }

  filter(modes, highlight) { this.modes = modes; this.highlight = highlight; this.last = null; }

  /** Relief chargé modifié : les stations visibles sont reconstruites (posées sur le sol). */
  groundChanged() { this.last = null; }

  /**
   * Reconstruit les stations visibles quand le zoom ou la zone affichée change.
   * @param {object} map   carte MapLibre
   * @param {number} zoom
   * @param {number} uw    exagération des largeurs / hauteurs (comme les rames)
   * @param {number} vz    exagération des altitudes
   * @param {number} ul    exagération des longueurs des rames
   */
  update(map, zoom, uw, vz, ul, uh = uw, E = 1) {
    const visible = zoom >= 15.3;
    this.group.visible = visible;
    if (!visible) return;
    const c = map.getCenter(), b = map.getBounds();
    const r = Math.max(distance([b.getWest(), b.getSouth()], [b.getEast(), b.getNorth()]) * 0.75, 600);
    const L = this.last;
    if (L && Math.abs(L.zoom - zoom) < 0.15 && Math.abs(L.E - E) < 0.01 && distance([c.lng, c.lat], L.c) < L.r * 0.4) return;
    this.last = { zoom, E, c: [c.lng, c.lat], r };
    this.build([c.lng, c.lat], r, zoom, uw, vz, ul, uh, E);
  }

  build(center, radius, zoom, uw, vz, ul, uh = uw, E = 1) {
    for (const ch of [...this.group.children]) { this.group.remove(ch); ch.geometry.dispose(); if (ch.material.map) ch.material.dispose(); }
    const dz = this.depth, f = railScale(zoom);
    const pxR = (f * dz.K) / (512 * Math.pow(2, zoom)); // unités locales par pixel (line-offset)
    const S0 = { P: [], C: [], I: [] }, G0 = { P: [], C: [], I: [] }, U = { P: [], C: [], I: [] }, UG = { P: [], C: [], I: [] };
    const plates = [];
    this.grid ||= segmentGrid(this.net);
    const shown = (l) => (!this.modes || this.modes.has(l.mode)) && (!this.highlight || this.highlight === l.id);
    const drawn = new Map(); // ligne → points d'arrêt des stations déjà construites
    for (const stop of this.stops) {
      const line = stop.line;
      if (!shown(line)) continue;
      if (distance(stop.J, center) > radius) continue;
      stop.nb ||= neighbours(this.grid, stop, (lo, la) => this.net.elevAt(line.id, lo, la));
      const d = DIM[line.mode] || DIM.rer;
      const scale = (MODEL_LEN[line.mode] * ul) / d.trainReal; // longueurs : comme les rames affichées
      const half = (stop.len * scale) / 2;
      const [sa, sb] = stop.inner ? [stop.s0 - half, stop.s0 + half] : [stop.s0, stop.s0 + 2 * half];
      // profil le long de la voie, tous les 4 m
      const N = Math.max(2, Math.ceil((sb - sa) / 4));
      const prof = [];
      for (let i = 0; i <= N; i++) {
        const s = sa + ((sb - sa) * i) / N;
        const q = at(stop.pts, stop.cum, s);
        const L = dz.toLocal(q.p), A = dz.toLocal(q.a), B = dz.toLocal(q.b);
        const t = norm([B[0] - A[0], B[1] - A[1]]);
        // z : par rapport au sol ; b : base de la voie (relief) ; g : sol sous ce point
        const tp = this.net.trackPoint(line.id, q.p[0], q.p[1]);
        prof.push({ L, n: [t[1], -t[0]], z: tp.z, b: tp.base * E, g: tp.ground * E }); // relief tel que dessiné
      }
      const zMid = prof[prof.length >> 1].z;
      const kind = zMid <= -1.5 ? 'under' : zMid >= 1.5 ? 'viaduct' : 'surface'; // dès 1,5 m : posée sur sa structure, jamais dans le vide
      // station en tunnel (au-delà de la tête du tunnel) : translucide ; en tranchée : pleine
      const deep = zMid <= -5.8;
      const S = deep ? U : S0, G = deep ? UG : G0;
      const off = (RAIL_PX[line.mode] ?? RAIL_PX.rer) * pxR;
      const m0 = off + (d.halfW + d.gap) * uw, m1 = m0 + d.plat * uw, mw = m1 + 0.35 * uw;
      const fz = fit(stop.nb, sa, sb, { m0, m1, mw, vault: d.vault, h: d.h }, zMid, uw, vz, uh);
      // voies communes ou très proches (RER B et D…) : une seule station, celle de la
      // première ligne construite ici, qui englobe les voies des autres
      // (ou déjà englobée par la station d'une autre ligne)
      const near = (l) => (drawn.get(l) || []).some((q) => distance(q, stop.J) < 200);
      if (near(line.id) || fz.merged.some(near)) continue;
      for (const l of [line.id, ...fz.merged]) { if (!drawn.has(l)) drawn.set(l, []); drawn.get(l).push(stop.J); }
      const W = (side) => fz.side[side]; // { m0, m1, mw } de ce côté
      const hasPlat = (side) => W(side).m1 - W(side).m0 >= 0.6 * uw;
      // point d'un profil : côté (±1), distance latérale, hauteur réelle (× uh : hauteurs
      // limitées pour tenir à la profondeur réelle de la voie)
      const zs = (z) => (z > 0 ? z : z * vz); // hauteur réelle au-dessus du sol, profondeur exagérée (cf. models.js shownZ)
      const P = (i, side, lat, h) => { const p = prof[i]; return [p.L[0] + p.n[0] * side * lat, p.L[1] + p.n[1] * side * lat, p.b + zs(p.z) + h * uh]; };
      const strip = (B, a, b, col) => { // bande le long du quai entre deux lignes de profil a(i), b(i)
        for (let i = 0; i < N; i++) quad(B, a(i), a(i + 1), b(i + 1), b(i), col);
      };
      for (const side of [-1, 1]) {
        if (!hasPlat(side)) continue; // voisine trop proche : pas de quai de ce côté
        const m0s = W(side).m0, m1s = W(side).m1;
        strip(S, (i) => P(i, side, m0s, d.h), (i) => P(i, side, m0s + 0.45 * uw, d.h), COL.edge);
        strip(S, (i) => P(i, side, m0s + 0.45 * uw, d.h), (i) => P(i, side, m1s, d.h), COL.top);
        strip(S, (i) => P(i, side, m0s, 0), (i) => P(i, side, m0s, d.h), COL.face);
        quad(S, P(0, side, m0s, 0), P(0, side, m1s, 0), P(0, side, m1s, d.h), P(0, side, m0s, d.h), COL.end);
        quad(S, P(N, side, m0s, 0), P(N, side, m1s, 0), P(N, side, m1s, d.h), P(N, side, m0s, d.h), COL.end);
      }
      if (kind === 'under') {
        const mwL = W(-1).mw, mwR = W(1).mw;
        strip(S, (i) => P(i, -1, mwL, -0.25), (i) => P(i, 1, mwR, -0.25), COL.floor);
        // sièges orange contre la paroi, tous les ≈ 20 m réels
        const every = Math.max(1, Math.round(20 / ((sb - sa) / N / scale)));
        for (let i = 1; i < N; i += every) for (const side of [-1, 1]) if (hasPlat(side) && W(side).m1 - W(side).m0 > 1.2 * uw) box(S, P, i, side, W(side).m1 - 0.7 * uw, W(side).m1 - 0.25 * uw, d.h, d.h + 0.45, COL.seat);
        // voûte elliptique (translucide), asymétrique si une voisine est proche, abaissée
        // sous une ligne qui passe au-dessus ; supprimée s'il n'y a pas la place
        const vault = fz.vault;
        if (vault >= d.h + 1.5) {
          const STEPS = 16, c = (mwR - mwL) / 2, r = (mwR + mwL) / 2;
          for (let j = 0; j < STEPS; j++) {
            const a0 = (Math.PI * j) / STEPS, a1 = (Math.PI * (j + 1)) / STEPS;
            const pt = (i, a) => { const p = prof[i], lat = c + Math.cos(a) * r, h = d.h + (vault - d.h) * Math.pow(Math.sin(a), 0.6); return [p.L[0] + p.n[0] * lat, p.L[1] + p.n[1] * lat, p.b + zs(p.z) + h * uh]; };
            const crown = j === STEPS / 2 - 1 || j === STEPS / 2;
            for (let i = 0; i < N; i++) quad(G, pt(i, a0), pt(i + 1, a0), pt(i + 1, a1), pt(i, a1), crown ? COL.crown : COL.vault);
          }
          // plaques au nom de la station sur les piédroits, tous les ≈ 30 m réels
          if (vault >= d.h + 2.8) {
            const pe = Math.max(1, Math.round(30 / ((sb - sa) / N / scale)));
            for (let i = Math.max(1, pe >> 1); i < N; i += pe) for (const side of [-1, 1]) if (hasPlat(side) && !W(side).limited) plates.push({ name: this.net.stations[stop.st].name, i, side, P, prof, mw: W(side).mw, d, uw, uh, vz });
          }
        }
      } else {
        if (kind === 'viaduct') {
          // station aérienne posée sur sa structure : dalle sous les quais, poutre de rive
          // et piliers jusqu'au sol (hauteur réelle, comme les immeubles de la carte)
          const ground = (i) => (prof[i].g - prof[i].b - zs(prof[i].z)) / uh; // le sol, en unités de hauteur de la station
          const edge = (side) => (hasPlat(side) ? W(side).m1 : W(side).m0);
          const T = 0.7; // épaisseur de la dalle (× uh)
          strip(S, (i) => P(i, -1, edge(-1), -T), (i) => P(i, 1, edge(1), -T), COL.soffit);
          for (const side of [-1, 1]) {
            strip(S, (i) => P(i, side, edge(side), -T), (i) => P(i, side, edge(side), hasPlat(side) ? 0 : d.h), COL.beam);
            quad(S, P(0, side, 0, -T), P(0, side, edge(side), -T), P(0, side, edge(side), 0), P(0, side, 0, 0), COL.beam);
            quad(S, P(N, side, 0, -T), P(N, side, edge(side), -T), P(N, side, edge(side), 0), P(N, side, 0, 0), COL.beam);
            // piliers sous la rive, tous les ≈ 15 m réels et aux extrémités
            const every = Math.max(1, Math.round(15 / ((sb - sa) / N / scale)));
            for (let i = 0; i <= N; i += every) {
              const ii = Math.min(i, N - 1), e = edge(side), g = ground(ii);
              if (g < -T - 0.2) box(S, P, ii, side, e - 0.9 * uw, e - 0.2 * uw, g, -T, COL.pier);
            }
          }
        }
        // marquise vitrée (viaduc) ou abris (surface) au-dessus des quais
        const roof = kind === 'viaduct' ? 4.2 : 3.2;
        const span = kind === 'viaduct' ? [0, N] : [Math.floor(N * 0.3), Math.ceil(N * 0.7)];
        for (const side of [-1, 1]) {
          if (!hasPlat(side)) continue;
          const m0s = W(side).m0, m1s = W(side).m1;
          for (let i = span[0]; i < span[1]; i++) quad(G, P(i, side, m0s + 0.2 * uw, roof), P(i + 1, side, m0s + 0.2 * uw, roof), P(i + 1, side, m1s, roof), P(i, side, m1s, roof), kind === 'viaduct' ? COL.glass : COL.shelter);
          for (let i = span[0]; i <= span[1]; i += Math.max(1, Math.round((span[1] - span[0]) / 4))) box(S, P, i, side, m1s - 0.35 * uw, m1s - 0.15 * uw, d.h, roof, COL.steel);
        }
      }
    }
    this.add(S0, this.solid, 1);
    this.add(U, this.ghost, 0);
    this.add(G0, this.glass, 7);
    this.add(UG, this.glass, 6);
    for (const pl of plates) this.plate(pl);
    // textures des plaques : gardées pour les stations proches, libérées au-delà de 150
    // (survol de tout Paris : plus de 900 stations, ≈ 200 Mo de mémoire graphique sinon,
    // de quoi faire perdre le contexte WebGL sur iPhone)
    if (this.textures.size > 150) {
      const used = new Set(plates.map((pl) => pl.name));
      for (const [name, tex] of this.textures) if (!used.has(name)) { tex.dispose(); this.textures.delete(name); }
    }
  }

  add(B, mat, order) {
    if (!B.I.length) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(B.P, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(B.C, 4));
    g.setIndex(B.I);
    const m = new THREE.Mesh(g, mat);
    m.frustumCulled = false; m.renderOrder = order;
    this.group.add(m);
  }

  /** Plaque émaillée bleue au nom de la station (comme sur les quais du métro). */
  plate({ name, i, side, prof, mw, d, uw, uh, vz }) {
    const p = prof[i], q = prof[Math.min(prof.length - 1, i + 1)], o = prof[Math.max(0, i - 1)];
    const t = norm([q.L[0] - o.L[0], q.L[1] - o.L[1]]);
    const w = 4.2 * uw, h = 0.9 * uh, lat = mw - 0.05 * uw, z = p.b + (p.z > 0 ? p.z : p.z * vz) + (d.h + 1.7) * uh;
    const cx = p.L[0] + p.n[0] * side * lat, cy = p.L[1] + p.n[1] * side * lat;
    const geo = new THREE.PlaneGeometry(w, h);
    let tex = this.textures.get(name);
    if (!tex) { tex = plateTexture(name); this.textures.set(name, tex); }
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide }));
    // plan vertical, parallèle à la voie, face aux quais
    mesh.position.set(cx, cy, z);
    const ang = Math.atan2(t[1], t[0]);
    mesh.rotation.set(Math.PI / 2, 0, 0);
    mesh.rotateOnWorldAxis(new THREE.Vector3(0, 0, 1), ang + (side > 0 ? Math.PI : 0));
    mesh.frustumCulled = false; mesh.renderOrder = 2;
    this.group.add(mesh);
  }
}

function plateTexture(name) {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 110;
  const x = c.getContext('2d');
  x.fillStyle = '#ffffff'; x.fillRect(0, 0, 512, 110);
  x.fillStyle = '#1f3a8f'; x.fillRect(6, 6, 500, 98);
  x.fillStyle = '#ffffff';
  let size = 58;
  x.font = `700 ${size}px "Parisine", "Avenir Next", "Helvetica Neue", Arial, sans-serif`;
  while (x.measureText(name).width > 470 && size > 20) { size -= 2; x.font = `700 ${size}px "Parisine", "Avenir Next", "Helvetica Neue", Arial, sans-serif`; }
  x.textAlign = 'center'; x.textBaseline = 'middle';
  x.fillText(name, 256, 58);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

function quad(B, a, b, c, d, col) {
  const i = B.P.length / 3;
  B.P.push(...a, ...b, ...c, ...d);
  for (let k = 0; k < 4; k++) B.C.push(...col);
  B.I.push(i, i + 1, i + 2, i, i + 2, i + 3);
}

/** Petit pavé le long du quai (siège, poteau) au profil i. */
function box(B, P, i, side, l0, l1, h0, h1, col) {
  const i1 = i, i2 = i + 0.6;
  const p = (ii, lat, h) => { const a = P(Math.floor(ii), side, lat, h); if (ii === Math.floor(ii)) return a; const b = P(Math.min(Math.ceil(ii), Infinity), side, lat, h); return a.map((v, k) => v + (b[k] - v) * (ii - Math.floor(ii))); };
  const v = (ii, lat, h) => { try { return p(ii, lat, h); } catch { return P(i, side, lat, h); } };
  const A = v(i1, l0, h0), Bq = v(i2, l0, h0), Cq = v(i2, l1, h0), D = v(i1, l1, h0);
  const E = v(i1, l0, h1), F = v(i2, l0, h1), G = v(i2, l1, h1), H = v(i1, l1, h1);
  quad(B, E, F, G, H, col); quad(B, A, Bq, F, E, col); quad(B, D, Cq, G, H, col); quad(B, A, D, H, E, col); quad(B, Bq, Cq, G, F, col);
}

function cumArr(pts) { const c = [0]; for (let i = 1; i < pts.length; i++) c.push(c[i - 1] + distance(pts[i - 1], pts[i])); return c; }
function cumLen(pts) { let s = 0; for (let i = 1; i < pts.length; i++) s += distance(pts[i - 1], pts[i]); return s; }
function norm(v) { const n = Math.hypot(v[0], v[1]) || 1; return [v[0] / n, v[1] / n]; }

/** Point à l'abscisse s d'une polyligne (prolongée en ligne droite au-delà des extrémités). */
function at(pts, cum, s) {
  const n = pts.length, Lt = cum[n - 1];
  let i = 0;
  if (s <= 0) i = 0; else if (s >= Lt) i = n - 2; else { let lo = 0, hi = n - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= s) lo = m; else hi = m; } i = lo; }
  const a = pts[i], b = pts[i + 1], seg = cum[i + 1] - cum[i] || 1, t = (s - cum[i]) / seg;
  return { p: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], a, b };
}
