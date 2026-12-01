/**
 * Voies en relief : les portions souterraines et sur viaduc sont dessinées en 3D, à
 * leur altitude réelle (d'après OpenStreetMap, voir scripts/fix-osm.mjs), dans la même
 * scène three.js que les rames. Ainsi une ligne passe vraiment au-dessus ou au-dessous
 * d'une autre, et une rame souterraine roule sur sa voie, sous la surface.
 *
 * Pour chaque portion hors sol :
 *  - les deux voies (une par sens), écartées comme les tracés MapLibre (tracks.js),
 *    avec un liseré blanc, à l'altitude de la voie ;
 *  - un voile translucide de la couleur de la ligne, de la voie jusqu'au sol, qui
 *    montre la profondeur quand on incline la carte ;
 *  - au sol, le tracé MapLibre reste visible, estompé, comme l'ombre de la voie.
 *
 * L'altitude est exagérée comme la hauteur des rames (même facteur), pour que les
 * proportions restent justes : deux lignes séparées de 7 m ne se touchent pas.
 */
import * as THREE from 'https://unpkg.com/three@0.160.0/build/three.module.js';
import { RAIL_PX } from './tracks.js';
import { StationLayer } from './stations3d.js';

/* global maplibregl */

const VERT = `
attribute vec2 aN;      // normale (avec facteur d'onglet) dans le plan
attribute vec3 aP;      // voie (-1 / +1), bord (-1 / +1), haut (1) ou sol (0)
attribute float aZ;     // altitude réelle (m)
attribute float aPx;    // demi-écart des voies en pixels (selon le mode)
attribute vec3 color;
uniform float uK;       // unités locales par pixel (comme line-offset de MapLibre)
uniform float uZ;       // exagération verticale
uniform float uExtra;   // élargissement du liseré (px)
varying vec3 vColor;
varying float vT;
varying float vZ;
void main() {
  float off = aP.x * aPx * uK;
  float hw = (aPx * 0.6 + uExtra) * uK;
  vec2 xy = position.xy + aN * (off + aP.y * hw);
  float z = aZ * uZ * aP.z;
  vColor = color; vT = aP.z; vZ = aZ;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(xy, z, 1.0);
}`;

const FRAG_RAIL = `
uniform vec3 uTint; uniform float uTintAmt; uniform float uAlpha;
varying vec3 vColor; varying float vT; varying float vZ;
void main() {
  // plus sombre en profondeur (lecture des niveaux)
  vec3 c = vColor * (1.0 - clamp(-vZ / 150.0, 0.0, 0.18));
  gl_FragColor = vec4(mix(c, uTint, uTintAmt), uAlpha);
}`;

const FRAG_CURTAIN = `
uniform float uAlpha;
varying vec3 vColor; varying float vT; varying float vZ;
void main() {
  // plus marqué près de la voie, presque transparent au sol
  gl_FragColor = vec4(vColor, uAlpha * (0.06 + 0.94 * vT * vT));
}`;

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
    this.uniforms = { uK: { value: 1 }, uZ: { value: 1 }, uExtra: { value: 0 } };
    const common = { vertexShader: VERT, side: THREE.DoubleSide };
    this.matCasing = new THREE.ShaderMaterial({ ...common, fragmentShader: FRAG_RAIL, transparent: false, depthWrite: false,
      uniforms: { ...this.uniforms, uExtra: { value: 1.6 }, uTint: { value: new THREE.Color('#ffffff') }, uTintAmt: { value: 1 }, uAlpha: { value: 1 } } });
    this.matRail = new THREE.ShaderMaterial({ ...common, fragmentShader: FRAG_RAIL,
      uniforms: { ...this.uniforms, uTint: { value: new THREE.Color('#ffffff') }, uTintAmt: { value: 0 }, uAlpha: { value: 1 } } });
    this.matCurtain = new THREE.ShaderMaterial({ ...common, fragmentShader: FRAG_CURTAIN, transparent: true, depthWrite: false,
      uniforms: { ...this.uniforms, uAlpha: { value: 0.16 } } });
    // les uniformes partagés (uK, uZ) sont les mêmes objets dans les trois matériaux
    for (const m of [this.matCasing, this.matRail, this.matCurtain]) { m.uniforms.uK = this.uniforms.uK; m.uniforms.uZ = this.uniforms.uZ; }
    this.byLine = new Map();
    for (const line of net.lineList) this.buildLine(line);
    // stations en 3D (quais, voûte…), reconstruites pour la zone visible
    this.stations = new StationLayer(net, this);
  }

  toLocal(p) {
    const m = maplibregl.MercatorCoordinate.fromLngLat(p, 0);
    return [(m.x - this.O.x) * this.K, -(m.y - this.O.y) * this.K];
  }

  /** Portions hors sol (|z| > 0,3 m) d'un tracé, avec un sommet au sol de part et d'autre. */
  static runs(pts, z) {
    const out = [];
    let cur = null;
    for (let i = 0; i < pts.length; i++) {
      const deep = Math.abs(z[i]) > 0.3;
      if (deep) {
        if (!cur) { cur = []; if (i > 0) cur.push(i - 1); }
        cur.push(i);
      } else if (cur) { cur.push(i); out.push(cur); cur = null; }
    }
    if (cur) out.push(cur);
    return out.filter((r) => r.length >= 2);
  }

  buildLine(line) {
    const px = RAIL_PX[line.mode] ?? RAIL_PX.rer;
    const col = new THREE.Color().setStyle(line.color, THREE.LinearSRGBColorSpace); // couleur telle quelle (le shader écrit directement en sRGB)
    const R = { P: [], N: [], A: [], Z: [], X: [], C: [], I: [] }; // voies
    const V = { P: [], N: [], A: [], Z: [], X: [], C: [], I: [] }; // voile
    const push = (B, xy, n, a, z) => { B.P.push(xy[0], xy[1], 0); B.N.push(n[0], n[1]); B.A.push(...a); B.Z.push(z); B.X.push(px); B.C.push(col.r, col.g, col.b); return B.P.length / 3 - 1; };
    for (const { pts, z } of this.net.lineGeometries3(line.id)) {
      if (!z) continue;
      for (const run of TrackDepth.runs(pts, z)) {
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
        // deux voies, chacune en ruban (2 bords)
        for (const side of [-1, 1]) {
          let prev = null;
          for (let i = 0; i < L.length; i++) {
            const l = push(R, L[i], N[i], [side, -1, 1], Z[i]);
            const r = push(R, L[i], N[i], [side, 1, 1], Z[i]);
            if (prev) R.I.push(prev[0], prev[1], l, prev[1], r, l);
            prev = [l, r];
          }
        }
        // voile vertical, de la voie au sol
        let prev = null;
        for (let i = 0; i < L.length; i++) {
          const top = push(V, L[i], [0, 0], [0, 0, 1], Z[i]);
          const bot = push(V, L[i], [0, 0], [0, 0, 0], Z[i]);
          if (prev) V.I.push(prev[0], prev[1], top, prev[1], bot, top);
          prev = [top, bot];
        }
      }
    }
    if (!R.I.length) return;
    const geo = (B) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(B.P, 3));
      g.setAttribute('aN', new THREE.Float32BufferAttribute(B.N, 2));
      g.setAttribute('aP', new THREE.Float32BufferAttribute(B.A, 3));
      g.setAttribute('aZ', new THREE.Float32BufferAttribute(B.Z, 1));
      g.setAttribute('aPx', new THREE.Float32BufferAttribute(B.X, 1));
      g.setAttribute('color', new THREE.Float32BufferAttribute(B.C, 3));
      g.setIndex(B.I);
      return g;
    };
    const rails = geo(R);
    const casing = new THREE.Mesh(rails, this.matCasing); casing.renderOrder = -2;
    const rail = new THREE.Mesh(rails, this.matRail); rail.renderOrder = -1;
    const curtain = new THREE.Mesh(geo(V), this.matCurtain); curtain.renderOrder = 5;
    const set = [casing, rail, curtain];
    for (const m of set) { m.frustumCulled = false; this.group.add(m); }
    this.byLine.set(line.id, { line, set });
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
   */
  update(o, sc, zoom, vz) {
    const sf = 1 / this.K;
    this.group.position.set((this.O.x - o.x) / sc, -(this.O.y - o.y) / sc, 0);
    this.group.scale.set(sf / sc, sf / sc, 1);
    // pixels → unités de la géométrie, comme line-offset (cf. tracks.js : railPx)
    const f = zoom <= 12 ? 0 : zoom < 14.5 ? (Math.pow(2, zoom - 12) - 1) / (Math.pow(2, 2.5) - 1) : zoom <= 17.13 ? 1 : Math.pow(2, Math.min(zoom, 22) - 17.13);
    this.uniforms.uK.value = f * this.K / (512 * Math.pow(2, zoom));
    this.uniforms.uZ.value = vz;
  }
}

function norm(v) { const n = Math.hypot(v[0], v[1]) || 1; return [v[0] / n, v[1] / n]; }
