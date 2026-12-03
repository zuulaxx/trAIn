/**
 * Voies en relief : les portions souterraines et sur viaduc sont dessinées en 3D, à
 * leur altitude réelle (d'après OpenStreetMap, voir scripts/fix-osm.mjs), dans la même
 * scène three.js que les rames. Ainsi une ligne passe vraiment au-dessus ou au-dessous
 * d'une autre, et une rame souterraine roule sur sa voie, sous la surface.
 *
 * Pour chaque portion hors sol :
 *  - les deux voies (une par sens), écartées comme les tracés MapLibre (tracks.js),
 *    avec un liseré blanc, à l'altitude de la voie ;
 *  - rien au sol ni entre la voie et le sol : le tracé MapLibre de ces portions est
 *    masqué en vue 3D, seule la voie à son niveau est dessinée.
 *
 * L'altitude est exagérée comme la hauteur des rames (même facteur), pour que les
 * proportions restent justes : deux lignes séparées de 7 m ne se touchent pas.
 *
 * Relief (collines, vallées) : chaque sommet porte le sol de la carte sous lui (aG) et la
 * base de la voie (aB, cf. Network.groundOf) ; la voie est à aB + z. Recalculés quand le
 * relief chargé change (refreshGround).
 */
import * as THREE from 'https://unpkg.com/three@0.160.0/build/three.module.js';
import { RAIL_PX, railScale } from './tracks.js';
import { StationLayer } from './stations3d.js';
import { deepRuns } from './network.js';

/* global maplibregl */

const VERT = `
attribute vec2 aN;      // normale (avec facteur d'onglet) dans le plan
attribute vec3 aP;      // voie (-1 / +1), bord (-1 / +1), haut (1) ou sol (0)
attribute float aZ;     // altitude réelle (m)
attribute float aB;     // base de la voie (relief, m)
attribute float aPx;    // demi-écart des voies en pixels (selon le mode)
attribute vec3 color;
uniform float uK;       // unités locales par pixel (comme line-offset de MapLibre)
uniform float uZ;       // exagération verticale
uniform float uE;       // exagération du relief de la carte
uniform float uExtra;   // élargissement du liseré (px)
varying vec3 vColor;
varying float vT;
varying float vZ;
void main() {
  float off = aP.x * aPx * uK;
  float hw = (aPx * 0.6 + uExtra) * uK;
  vec2 xy = position.xy + aN * (off + aP.y * hw);
  // hauteur réelle au-dessus du sol (viaduc, comme les immeubles de la carte),
  // profondeur exagérée de uZ sous le sol
  float z = aB * uE + aZ * (aZ > 0.0 ? 1.0 : uZ) * aP.z;
  vColor = color; vT = aP.z; vZ = aZ;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(xy, z, 1.0);
}`;

// Souterrain « vu à travers le sol » (comme une vue en transparence) : passé la tête du
// tunnel, la voie devient plus claire et translucide ; en surface, sur viaduc et dans la
// tranchée d'accès, elle reste pleine. On voit ainsi la ligne descendre, entrer sous terre
// et continuer en souterrain.
const FRAG_RAIL = `
uniform vec3 uTint; uniform float uTintAmt; uniform float uAlpha; uniform float uGhost;
varying vec3 vColor; varying float vT; varying float vZ;
void main() {
  float u = 1.0 - smoothstep(-7.5, -5.0, vZ); // 0 : à l'air libre, 1 : en tunnel
  vec3 c = mix(vColor, vec3(1.0), 0.42 * u);
  gl_FragColor = vec4(mix(c, uTint, uTintAmt), uAlpha * (1.0 - uGhost * u));
}`;

// Tranchée d'accès et tête de tunnel : murs de béton de la voie jusqu'au sol, portail.
const VERT_CUT = `
attribute vec2 aN;      // normale (avec onglet) dans le plan
attribute vec2 aT;      // tangente
attribute vec2 aS;      // travers (× aPx), long (× aPx)
attribute float aZ;     // altitude du sommet (m)
attribute float aB;     // sol (relief, m)
attribute float aPx;
attribute float aShade;
uniform float uK;
uniform float uE;       // exagération du relief de la carte
varying float vShade;
void main() {
  vec2 xy = position.xy + (aN * aS.x + aT * aS.y) * aPx * uK;
  vShade = aShade;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(xy, aB * uE + aZ, 1.0);
}`;

// Viaducs : tablier sous les voies et piliers jusqu'au sol, à la hauteur réelle.
const VERT_STRUCT = `
attribute vec2 aN;      // normale (avec onglet) dans le plan
attribute vec2 aT;      // tangente
attribute vec3 aS;      // travers (× aPx), long (× aPx), haut (1) ou sol (0)
attribute float aZ;     // altitude de la voie (m)
attribute float aDrop;  // sous le niveau de la voie (m), pour les sommets du haut
attribute float aB;     // base de la voie (relief, m)
attribute float aG;     // sol sous ce sommet (relief, m)
attribute float aPx;    // demi-écart des voies en pixels
attribute float aShade; // éclairage de la face
uniform float uK;
uniform float uE;       // exagération du relief de la carte
varying float vShade;
void main() {
  vec2 xy = position.xy + (aN * aS.x + aT * aS.y) * aPx * uK;
  // haut : sous la voie (aB + aZ - aDrop), jamais sous le sol ; « jusqu'au sol »
  // (remblai : aDrop = aZ) et bas des piliers : le sol réel sous le sommet
  float g = aG * uE;
  float top = aDrop >= aZ - 0.01 ? g : max(g, aB * uE + aZ - aDrop);
  float z = mix(g, top, aS.z);
  vShade = aShade;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(xy, z, 1.0);
}`;
const FRAG_STRUCT = `
uniform vec3 uColor;
varying float vShade;
void main() { gl_FragColor = vec4(uColor * vShade, 1.0); }`;
const DECK = 1.8;   // demi-largeur du tablier (× demi-écart des voies)
const THICK = 1.4;  // épaisseur du tablier (m)
const PIER = 0.42;  // demi-côté des piliers (× demi-écart des voies)
const PIER_EVERY = 28; // m entre deux piliers
const EMBANK = 4.5;   // m : plus bas, la voie repose sur un remblai (murs jusqu'au sol), pas sur des piliers
const PORTAL = -5.8;  // m : tête du tunnel (rame entièrement sous le sol) ; au-dessus, tranchée ouverte
const OPENING = 5.0;  // m : hauteur de l'ouverture du portail au-dessus de la voie
const PARAPET = 0.7;  // m : murs de la tranchée et portail dépassent du sol

export class TrackDepth {
  /**
   * @param {import('./network.js').Network} net
   */
  constructor(net) {
    this.net = net;
    this.group = new THREE.Group();
    this.group.matrixAutoUpdate = true;
    // origine fixe (Paris) : géométrie en unités ≈ mètres, précision du float32 suffisante
    this.O = maplibregl.MercatorCoordinate.fromLngLat([2.3488, 48.8534], 0);
    this.K = 1 / this.O.meterInMercatorCoordinateUnits();
    this.uniforms = { uK: { value: 1 }, uZ: { value: 1 }, uE: { value: 1 }, uExtra: { value: 0 } };
    const common = { vertexShader: VERT, side: THREE.DoubleSide };
    this.matCasing = new THREE.ShaderMaterial({ ...common, fragmentShader: FRAG_RAIL, transparent: true, depthWrite: false,
      uniforms: { ...this.uniforms, uExtra: { value: 1.6 }, uTint: { value: new THREE.Color('#ffffff') }, uTintAmt: { value: 1 }, uAlpha: { value: 1 }, uGhost: { value: 0.75 } } });
    this.matRail = new THREE.ShaderMaterial({ ...common, fragmentShader: FRAG_RAIL, transparent: true, depthWrite: false,
      uniforms: { ...this.uniforms, uTint: { value: new THREE.Color('#ffffff') }, uTintAmt: { value: 0 }, uAlpha: { value: 1 }, uGhost: { value: 0.45 } } });
    this.matCut = new THREE.ShaderMaterial({ vertexShader: VERT_CUT, fragmentShader: FRAG_STRUCT, side: THREE.DoubleSide,
      uniforms: { uK: this.uniforms.uK, uE: this.uniforms.uE, uColor: { value: new THREE.Color().setStyle('#b9b4ab', THREE.LinearSRGBColorSpace) } } }); // béton
    this.matStruct = new THREE.ShaderMaterial({ vertexShader: VERT_STRUCT, fragmentShader: FRAG_STRUCT, side: THREE.DoubleSide,
      uniforms: { uK: this.uniforms.uK, uE: this.uniforms.uE, uColor: { value: new THREE.Color().setStyle('#c9c2b6', THREE.LinearSRGBColorSpace) } } }); // pierre claire (le shader écrit en sRGB, comme les voies)
    // les uniformes partagés (uK, uZ) sont les mêmes objets dans les trois matériaux
    for (const m of [this.matCasing, this.matRail]) { m.uniforms.uK = this.uniforms.uK; m.uniforms.uZ = this.uniforms.uZ; m.uniforms.uE = this.uniforms.uE; }
    this.byLine = new Map();
    this.anchors = [];
    this.geos = []; // { g, anc, attrs } : géométries dont le relief est à recalculer
    for (const line of net.lineList) this.buildLine(line);
    this.refreshGround();
    // stations en 3D (quais, voûte…), reconstruites pour la zone visible
    this.stations = new StationLayer(net, this);
  }

  toLocal(p) {
    const m = maplibregl.MercatorCoordinate.fromLngLat(p, 0);
    return [(m.x - this.O.x) * this.K, -(m.y - this.O.y) * this.K];
  }

  /** Portions hors sol (|z| > 0,3 m) d'un tracé, avec un sommet au sol de part et d'autre. */
  static runs(pts, z) { return deepRuns(pts, z); }

  /** Point d'ancrage au relief : sommet i d'un tracé, ou fraction f vers le sommet i + 1. */
  anchor(pts, z, i, f = 0) {
    if (f >= 1 - 1e-6 && i < pts.length - 1) { i++; f = 0; }
    if (f <= 1e-6) f = 0;
    this.anchors.push({ pts, z, i, f });
    return this.anchors.length - 1;
  }

  buildLine(line) {
    const px = RAIL_PX[line.mode] ?? RAIL_PX.rer;
    const col = new THREE.Color().setStyle(line.color, THREE.LinearSRGBColorSpace); // couleur telle quelle (le shader écrit directement en sRGB)
    const R = { P: [], N: [], A: [], Z: [], X: [], C: [], I: [] }; // voies
    const V = { P: [], N: [], T: [], S: [], Z: [], D: [], X: [], H: [], I: [], A: [] }; // viaducs
    const vpush = (xy, n, t, sv, z, drop, shade, a) => { V.P.push(xy[0], xy[1], 0); V.N.push(n[0], n[1]); V.T.push(t[0], t[1]); V.S.push(...sv); V.Z.push(z); V.D.push(drop); V.X.push(px); V.H.push(shade); V.A.push(a); return V.P.length / 3 - 1; };
    const vquad = (a, b, c, d) => V.I.push(a, b, c, a, c, d);
    const Cu = { P: [], N: [], T: [], S: [], Z: [], X: [], H: [], I: [], A: [] }; // tranchées et portails
    const cpush = (xy, n, t, sxy, z, shade, a) => { Cu.P.push(xy[0], xy[1], 0); Cu.N.push(n[0], n[1]); Cu.T.push(t[0], t[1]); Cu.S.push(...sxy); Cu.Z.push(z); Cu.X.push(px); Cu.H.push(shade); Cu.A.push(a); return Cu.P.length / 3 - 1; };
    const cquad = (a, b, c, d) => Cu.I.push(a, b, c, a, c, d);
    R.G = [];
    const push = (B, xy, n, a, z, g) => { B.P.push(xy[0], xy[1], 0); B.N.push(n[0], n[1]); B.A.push(...a); B.Z.push(z); B.X.push(px); B.C.push(col.r, col.g, col.b); B.G.push(g); return B.P.length / 3 - 1; };
    for (const { pts, z } of this.net.lineGeometries3(line.id)) {
      if (!z) continue;
      for (const run of TrackDepth.runs(pts, z)) {
        // ancrage au relief d'un point de la portion (indice k de la portion, fraction f)
        const anc = (k, f = 0) => this.anchor(pts, z, run[k], f);
        const L = run.map((i) => this.toLocal(pts[i]));
        const Z = run.map((i) => z[i]);
        // normales avec onglet aux sommets
        const N = L.map((p, i) => {
          const a = L[Math.max(0, i - 1)], b = L[Math.min(L.length - 1, i + 1)];
          const t1 = i > 0 ? norm([p[0] - a[0], p[1] - a[1]]) : null, t2 = i < L.length - 1 ? norm([b[0] - p[0], b[1] - p[1]]) : null;
          const n1 = t1 && [t1[1], -t1[0]], n2 = t2 && [t2[1], -t2[0]];
          if (!n1) return n2; if (!n2) return n1;
          const n = norm([n1[0] + n2[0], n1[1] + n2[1]]);
          const k = 1 / Math.max(0.5, n[0] * n1[0] + n[1] * n1[1]);
          return [n[0] * k, n[1] * k];
        });
        if (Z.some((v) => v > 0.3)) this.viaduct(L, Z, N, vpush, vquad, anc);
        if (Z.some((v) => v < -0.3) && Z.some((v) => v > PORTAL)) this.cutting(L, Z, N, cpush, cquad, anc);
        // deux voies, chacune en ruban (2 bords)
        const A = L.map((_, i) => anc(i));
        for (const side of [-1, 1]) {
          let prev = null;
          for (let i = 0; i < L.length; i++) {
            const l = push(R, L[i], N[i], [side, -1, 1], Z[i], A[i]);
            const r = push(R, L[i], N[i], [side, 1, 1], Z[i], A[i]);
            if (prev) R.I.push(prev[0], prev[1], l, prev[1], r, l);
            prev = [l, r];
          }
        }
      }
    }
    if (!R.I.length) return;
    const set = [];
    if (V.I.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(V.P, 3));
      g.setAttribute('aN', new THREE.Float32BufferAttribute(V.N, 2));
      g.setAttribute('aT', new THREE.Float32BufferAttribute(V.T, 2));
      g.setAttribute('aS', new THREE.Float32BufferAttribute(V.S, 3));
      g.setAttribute('aZ', new THREE.Float32BufferAttribute(V.Z, 1));
      g.setAttribute('aDrop', new THREE.Float32BufferAttribute(V.D, 1));
      g.setAttribute('aPx', new THREE.Float32BufferAttribute(V.X, 1));
      g.setAttribute('aShade', new THREE.Float32BufferAttribute(V.H, 1));
      this.ground(g, V.A, ['aB', 'aG']);
      g.setIndex(V.I);
      const m = new THREE.Mesh(g, this.matStruct); m.renderOrder = -3;
      set.push(m);
    }
    if (Cu.I.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(Cu.P, 3));
      g.setAttribute('aN', new THREE.Float32BufferAttribute(Cu.N, 2));
      g.setAttribute('aT', new THREE.Float32BufferAttribute(Cu.T, 2));
      g.setAttribute('aS', new THREE.Float32BufferAttribute(Cu.S, 2));
      g.setAttribute('aZ', new THREE.Float32BufferAttribute(Cu.Z, 1));
      g.setAttribute('aPx', new THREE.Float32BufferAttribute(Cu.X, 1));
      g.setAttribute('aShade', new THREE.Float32BufferAttribute(Cu.H, 1));
      this.ground(g, Cu.A, ['aB']);
      g.setIndex(Cu.I);
      const m = new THREE.Mesh(g, this.matCut); m.renderOrder = -3;
      set.push(m);
    }
    const geo = (B) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(B.P, 3));
      g.setAttribute('aN', new THREE.Float32BufferAttribute(B.N, 2));
      g.setAttribute('aP', new THREE.Float32BufferAttribute(B.A, 3));
      g.setAttribute('aZ', new THREE.Float32BufferAttribute(B.Z, 1));
      g.setAttribute('aPx', new THREE.Float32BufferAttribute(B.X, 1));
      g.setAttribute('color', new THREE.Float32BufferAttribute(B.C, 3));
      this.ground(g, B.G, ['aB']);
      g.setIndex(B.I);
      return g;
    };
    const rails = geo(R);
    const casing = new THREE.Mesh(rails, this.matCasing); casing.renderOrder = -2;
    const rail = new THREE.Mesh(rails, this.matRail); rail.renderOrder = -1;
    // (plus de voile translucide entre la voie et le sol : la voie seule, à son niveau)
    set.push(casing, rail);
    for (const m of set) { m.frustumCulled = false; this.group.add(m); }
    this.byLine.set(line.id, { line, set });
  }

  /**
   * Viaduc sous une portion en hauteur : tablier (rives et sous-face) le long des voies,
   * piliers jusqu'au sol tous les PIER_EVERY m. Hauteur réelle (comme les immeubles).
   */
  viaduct(L, Z, N, vpush, vquad, anc) {
    const n = L.length;
    const T = L.map((p, i) => norm([L[Math.min(n - 1, i + 1)][0] - L[Math.max(0, i - 1)][0], L[Math.min(n - 1, i + 1)][1] - L[Math.max(0, i - 1)][1]]));
    // tablier : rives (de la voie à THICK m dessous) et sous-face, là où la voie est en
    // l'air ; coupé là où elle passe sous le sol (rampe vers un tunnel : pas de dalle au
    // sol au-dessus des voies souterraines)
    const UP = 0.3;
    for (let i = 0; i < n - 1; i++) {
      const za = Z[i], zb = Z[i + 1];
      if (za <= UP && zb <= UP) continue;
      let A = { p: L[i], n: N[i], t: T[i], z: za, a: anc(i) }, B = { p: L[i + 1], n: N[i + 1], t: T[i + 1], z: zb, a: anc(i + 1) };
      if (za <= UP || zb <= UP) {
        const f = (UP - za) / (zb - za);
        const t = norm([L[i + 1][0] - L[i][0], L[i + 1][1] - L[i][1]]);
        const X = { p: [L[i][0] + (L[i + 1][0] - L[i][0]) * f, L[i][1] + (L[i + 1][1] - L[i][1]) * f], n: [t[1], -t[0]], t, z: UP, a: anc(i, f) };
        if (za <= UP) A = X; else B = X;
      }
      const v = (E, x, drop, sh) => vpush(E.p, E.n, E.t, [x, 0, 1], E.z, drop, sh, E.a);
      // bas de la rive : sous le tablier, ou jusqu'au sol là où la voie est basse (remblai)
      const low = (E) => (E.z < EMBANK ? E.z : THICK);
      for (const x of [-DECK, DECK]) vquad(v(A, x, 0, 0.92), v(B, x, 0, 0.92), v(B, x, low(B), 0.92), v(A, x, low(A), 0.92));
      vquad(v(A, -DECK, low(A), 0.7), v(B, -DECK, low(B), 0.7), v(B, DECK, low(B), 0.7), v(A, DECK, low(A), 0.7));
    }
    // piliers, espacés le long de la portion (m), là où le tablier passe assez haut
    let s0 = 0, next = PIER_EVERY / 2;
    for (let i = 0; i < n - 1; i++) {
      const len = Math.hypot(L[i + 1][0] - L[i][0], L[i + 1][1] - L[i][1]);
      const t = norm([L[i + 1][0] - L[i][0], L[i + 1][1] - L[i][1]]), nn = [t[1], -t[0]];
      for (; next <= s0 + len; next += PIER_EVERY) {
        const f = len ? (next - s0) / len : 0, z = Z[i] + (Z[i + 1] - Z[i]) * f;
        if (z < EMBANK) continue; // remblai : pas de piliers
        const c = [L[i][0] + (L[i + 1][0] - L[i][0]) * f, L[i][1] + (L[i + 1][1] - L[i][1]) * f];
        const a = anc(i, f);
        const v = (x, y, top, sh) => vpush(c, nn, t, [x, y, top], z, THICK, sh, a);
        const corners = [[-PIER, -PIER], [PIER, -PIER], [PIER, PIER], [-PIER, PIER]];
        for (let k = 0; k < 4; k++) {
          const [x0, y0] = corners[k], [x1, y1] = corners[(k + 1) % 4], sh = [0.8, 1, 0.75, 0.95][k];
          vquad(v(x0, y0, 0, sh), v(x1, y1, 0, sh), v(x1, y1, 1, sh), v(x0, y0, 1, sh));
        }
      }
      s0 += len;
    }
  }

  /**
   * Entrée d'un tunnel, comme sur une vue aérienne : la voie descend dans une tranchée
   * ouverte (murs de béton de la voie jusqu'au sol, un peu au-dessus), puis passe sous la
   * tête du tunnel (piédroits et linteau) là où la rame est entièrement sous le sol.
   */
  cutting(L, Z, N, cpush, cquad, anc) {
    const n = L.length, W = DECK, F = DECK + 0.7; // intérieur des murs, extérieur du portail
    const tan = (a, b) => norm([b[0] - a[0], b[1] - a[1]]);
    const lerp = (i, f) => [L[i][0] + (L[i + 1][0] - L[i][0]) * f, L[i][1] + (L[i + 1][1] - L[i][1]) * f];
    const OPEN = -0.3;
    for (let i = 0; i < n - 1; i++) {
      const za = Z[i], zb = Z[i + 1];
      const inA = za < OPEN && za > PORTAL, inB = zb < OPEN && zb > PORTAL;
      const t = tan(L[i], L[i + 1]), nn = [t[1], -t[0]];
      // portion de segment en tranchée (entre le sol et la tête du tunnel)
      const cut = (zt) => (zb - za ? (zt - za) / (zb - za) : 0);
      let f0 = 0, f1 = 1;
      if (!inA && !inB) {
        // le segment traverse toute la tranchée d'un coup (rampe raide) ou ne la touche pas
        if (!((za >= OPEN && zb <= PORTAL) || (zb >= OPEN && za <= PORTAL))) { this.portal(L, Z, i, za, zb, t, nn, lerp, cpush, cquad, anc); continue; }
      }
      if (za >= OPEN) f0 = cut(OPEN); else if (za <= PORTAL) f0 = cut(PORTAL);
      if (zb >= OPEN) f1 = cut(OPEN); else if (zb <= PORTAL) f1 = cut(PORTAL);
      const A = { p: lerp(i, f0), z: za + (zb - za) * f0, a: anc(i, f0) }, B = { p: lerp(i, f1), z: za + (zb - za) * f1, a: anc(i, f1) };
      const nA = f0 === 0 ? N[i] : nn, nB = f1 === 1 ? N[i + 1] : nn;
      const v = (E, nE, x, z, sh) => cpush(E.p, nE, t, [x, 0], z, sh, E.a);
      for (const x of [-W, W]) cquad(v(A, nA, x, A.z - 0.3, 0.62), v(B, nB, x, B.z - 0.3, 0.62), v(B, nB, x, PARAPET, 0.85), v(A, nA, x, PARAPET, 0.85));
      // dessus des murs (couronnement) et fond de la tranchée
      for (const x of [-W, W]) { const o = x > 0 ? 0.35 : -0.35; cquad(v(A, nA, x, PARAPET, 1), v(B, nB, x, PARAPET, 1), v(B, nB, x + o, PARAPET, 1), v(A, nA, x + o, PARAPET, 1)); }
      cquad(v(A, nA, -W, A.z - 0.3, 0.45), v(B, nB, -W, B.z - 0.3, 0.45), v(B, nB, W, B.z - 0.3, 0.45), v(A, nA, W, A.z - 0.3, 0.45));
      this.portal(L, Z, i, za, zb, t, nn, lerp, cpush, cquad, anc);
    }
  }

  /** Tête de tunnel là où le segment i franchit la profondeur PORTAL. */
  portal(L, Z, i, za, zb, t, nn, lerp, cpush, cquad, anc) {
    if ((za > PORTAL) === (zb > PORTAL)) return;
    // vrai tunnel seulement : côté profond, la voie descend nettement plus bas (2 m) dans les
    // 250 m sans remonter ; une voie qui oscille autour de −6 m (tranchée couverte, rampe
    // hésitante) n'a pas une tête de tunnel à chaque passage
    {
      const dir = zb < za ? 1 : -1;
      let j = dir > 0 ? i + 1 : i, d = 0, low = Infinity, ok = false;
      while (j >= 0 && j < L.length && d < 250) {
        if (Z[j] > PORTAL + 0.01) break;
        low = Math.min(low, Z[j]);
        if (low <= PORTAL - 2) { ok = true; break; }
        const k = j + dir;
        if (k < 0 || k >= L.length) break;
        d += Math.hypot(L[k][0] - L[j][0], L[k][1] - L[j][1]);
        j = k;
      }
      if (!ok) return;
    }
    const f = (PORTAL - za) / (zb - za), p = lerp(i, f), W = DECK, F = DECK + 0.7;
    const top = PORTAL + OPENING;
    const a = anc(i, f);
    const v = (x, z, sh) => cpush(p, nn, t, [x, 0], z, sh, a);
    const face = (x0, x1, z0, z1, sh) => cquad(v(x0, z0, sh), v(x1, z0, sh), v(x1, z1, sh), v(x0, z1, sh));
    face(-F, -W, PORTAL - 0.3, PARAPET, 0.95); // piédroits
    face(W, F, PORTAL - 0.3, PARAPET, 0.95);
    if (top < PARAPET) face(-F, F, top, PARAPET, 0.95); // linteau
    // intérieur sombre de l'ouverture, sur le premier mètre du tunnel (profondeur)
    const dir = zb < za ? 1 : -1, d = 0.6 * dir;
    const w = (x, y, z) => cpush(p, nn, t, [x, y], z, 0.25, a);
    cquad(w(-W, 0, top), w(W, 0, top), w(W, d, top), w(-W, d, top));
  }

  /** Attributs de relief (aB, aG) d'une géométrie, remplis par refreshGround. */
  ground(g, anc, names) {
    const n = anc.length, attrs = {};
    for (const name of names) {
      attrs[name] = new THREE.Float32BufferAttribute(new Float32Array(n), 1);
      attrs[name].setUsage(THREE.DynamicDrawUsage);
      g.setAttribute(name, attrs[name]);
    }
    this.geos.push({ anc: Int32Array.from(anc), attrs });
  }

  /**
   * Relief chargé modifié (nouvelles tuiles, autre zoom) : sol et base de la voie de
   * chaque sommet, d'après Network.groundOf (mêmes valeurs que pour les rames et stations).
   */
  refreshGround() {
    const net = this.net, n = this.anchors.length;
    const AB = new Float32Array(n), AG = new Float32Array(n);
    if (net.ground) {
      for (let k = 0; k < n; k++) {
        const { pts, z, i, f } = this.anchors[k];
        const c = net.groundOf(pts, z);
        if (!f) { AB[k] = c.B[i]; AG[k] = c.G[i]; continue; }
        AB[k] = c.B[i] + (c.B[i + 1] - c.B[i]) * f;
        const p = pts[i], q = pts[i + 1];
        AG[k] = net.ground(p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f);
      }
    }
    for (const { anc, attrs } of this.geos) {
      for (const [name, attr] of Object.entries(attrs)) {
        const src = name === 'aG' ? AG : AB, arr = attr.array;
        for (let v = 0; v < anc.length; v++) arr[v] = src[anc[v]];
        attr.needsUpdate = true;
      }
    }
    this.stations?.groundChanged();
  }

  /** Lignes affichées (filtres Métro / RER / Train, ligne mise en évidence). */
  filter(modes, highlight) {
    for (const { line, set } of this.byLine.values()) {
      const on = modes.has(line.mode) && (!highlight || highlight === line.id);
      for (const m of set) m.visible = on;
    }
    this.stations?.filter(modes, highlight);
  }

  /**
   * Place la géométrie dans le repère local des rames (centré sur la carte) et met à
   * jour largeurs et exagération verticale pour le zoom courant.
   * @param {object} o   origine des rames (MercatorCoordinate)
   * @param {number} sc  unités Mercator par unité locale des rames
   * @param {number} zoom
   * @param {number} vz  exagération verticale (identique à celle des rames)
   * @param {number} [E] exagération du relief de la carte
   */
  update(o, sc, zoom, vz, E = 1) {
    const sf = 1 / this.K;
    this.group.position.set((this.O.x - o.x) / sc, -(this.O.y - o.y) / sc, 0);
    this.group.scale.set(sf / sc, sf / sc, 1);
    // pixels → unités de la géométrie, comme line-offset (cf. tracks.js : railPx)
    const f = railScale(zoom);
    this.uniforms.uK.value = f * this.K / (512 * Math.pow(2, zoom));
    this.uniforms.uZ.value = vz;
    this.uniforms.uE.value = E;
  }
}

function norm(v) { const n = Math.hypot(v[0], v[1]) || 1; return [v[0] / n, v[1] / n]; }
