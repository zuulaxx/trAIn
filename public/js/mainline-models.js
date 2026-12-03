/**
 * Maquettes 3D des trains grandes lignes, à leur composition habituelle :
 *  - TGV Duplex (INOUI, OUIGO) : 2 motrices + 8 voitures à deux niveaux ; en unité
 *    multiple, 2 rames attelées (4 motrices) ;
 *  - Intercités, OUIGO Train Classique : 1 locomotive + voitures Corail ;
 *  - TER : automotrice Regiolis (un niveau) ou Regio 2N / Omneo (deux niveaux).
 * Livrées à deux couleurs (INOUI anthracite et prune, OUIGO bleu et rose, couleur
 * de la région pour les TER…), choisies par train sans multiplier les maillages :
 * la texture indique les zones peintes, les couleurs sont des attributs d'instance.
 */
import * as THREE from 'https://unpkg.com/three@0.160.0/build/three.module.js';
import { ringOf, makeTexture, bodyGeometry, fixedGeometry, lightsGeometry, exaggeration, offset, bearing, clampHead } from './models.js';
import { trackOffset } from './tracks.js';
import { glDrivingSide } from './mainline.js';

/* global maplibregl */

const MAX = 1500;

// Dimensions réelles approximatives (m)
/** Écart (m, avant agrandissement des rames) entre deux trains à quai dans la même gare. */
export const GL_LANE_M = 4.5;

export const GL_SPECS = {
  tgvP: { len: 20.2, gap: 0.8, halfW: 1.45, bottom: 1.0, H: 3.05, nose: 7.5, noseSx: 0.4, noseSz: 0.42, profile: 'box', windows: [], doors: 0, pantograph: true, kinds: ['cab'] },
  tgvT: { len: 18.7, gap: 0.6, halfW: 1.45, bottom: 0.35, H: 3.95, nose: 0, noseSx: 1, noseSz: 1, profile: 'box', windows: [[0.14, 0.33], [0.58, 0.79]], doors: 1, doorW: 0.9, kinds: ['mid'] },
  loco: { len: 17.5, gap: 0.8, halfW: 1.5, bottom: 1.05, H: 3.15, nose: 1.1, noseSx: 0.92, noseSz: 0.95, profile: 'box', windows: [], doors: 0, pantograph: true, kinds: ['cab'] },
  corail: { len: 26.4, gap: 0.7, halfW: 1.43, bottom: 1.05, H: 2.95, nose: 0, noseSx: 1, noseSz: 1, profile: 'round', windows: [[0.42, 0.78]], doors: 2, doorW: 0.8, kinds: ['mid'] },
  regiolis: { len: 18.2, gap: 0.5, halfW: 1.45, bottom: 0.6, H: 3.45, nose: 3.4, noseSx: 0.74, noseSz: 0.66, profile: 'box', windows: [[0.4, 0.8]], doors: 1, doorW: 1.3, pantograph: true, kinds: ['cab', 'mid'] },
  regio2n: { len: 15.6, gap: 0.5, halfW: 1.5, bottom: 0.35, H: 3.95, nose: 3.6, noseSx: 0.8, noseSz: 0.66, profile: 'box', windows: [[0.14, 0.36], [0.57, 0.8]], doors: 1, doorW: 1.6, pantograph: true, kinds: ['cab', 'mid'] },
};

// Zones peintes : canal 1 = couleur principale, canal 2 = couleur secondaire
const LIVERY = {
  tgvP: ({ ch, band, front, noseU }) => {
    if (ch === 1) { band(0, 0.4); front(0, 0.4); band(0.4, 1, noseU + 0.05, 1); }
    else { band(0.4, 0.48, 0, noseU + 0.05); front(0.4, 0.46); }
  },
  tgvT: ({ ch, band }) => { if (ch === 1) band(0, 0.1); else band(0.45, 0.52); },
  loco: ({ ch, band, front }) => { if (ch === 1) { band(0, 1); front(0, 1); } else { band(0.28, 0.36); front(0.28, 0.36); } },
  corail: ({ ch, band }) => { if (ch === 1) band(0, 0.3); else band(0.3, 0.37); },
  regiolis: ({ ch, band, front, cab }) => {
    if (ch === 1) { band(0.88, 1); if (cab) front(0.86, 1); }
    else { band(0, 0.1); if (cab) front(0, 0.38); }
  },
  regio2n: ({ ch, band, front, cab }) => {
    if (ch === 1) { band(0.88, 1); band(0.47, 0.53); if (cab) front(0.86, 1); }
    else { band(0, 0.08); if (cab) front(0, 0.4); }
  },
};

/** Composition (voitures de tête à queue) d'une rame selon le matériel. */
export function consist(stock, units = 1) {
  const one = [];
  if (stock === 'tgv' || stock === 'ouigo') {
    one.push({ spec: 'tgvP', kind: 'cab' });
    for (let i = 0; i < 8; i++) one.push({ spec: 'tgvT', kind: 'mid' });
    one.push({ spec: 'tgvP', kind: 'cab', flip: true });
  } else if (stock === 'corail' || stock === 'corailN' || stock === 'ouigoTc') {
    one.push({ spec: 'loco', kind: 'cab' });
    const n = stock === 'corailN' ? 10 : stock === 'ouigoTc' ? 7 : 8;
    for (let i = 0; i < n; i++) one.push({ spec: 'corail', kind: 'mid' });
  } else {
    const spec = stock === 'regiolis' ? 'regiolis' : 'regio2n';
    const n = stock === 'regiolis' ? 6 : stock === 'omneo' ? 8 : 7;
    one.push({ spec, kind: 'cab' });
    for (let i = 0; i < n - 2; i++) one.push({ spec, kind: 'mid' });
    one.push({ spec, kind: 'cab', flip: true });
  }
  const out = [];
  for (let u = 0; u < units; u++) out.push(...one.map((c) => ({ ...c })));
  return out;
}

/** Longueur réelle d'une composition (m). */
export function consistLength(cars) {
  return cars.reduce((x, c, i) => x + GL_SPECS[c.spec].len + (i ? GL_SPECS[c.spec].gap : 0), 0);
}

/** Facteur d'allongement : les rames de 400 m ne s'étirent pas sur des kilomètres en vue éloignée. */
function lengthFactor(zoom, total) {
  const { l } = exaggeration(zoom);
  return Math.min(l, Math.max(1.3, 650 / total));
}

function liveryMaterial(tex) {
  const m = new THREE.MeshLambertMaterial({ map: tex, side: THREE.DoubleSide });
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 color2;\nvarying vec3 vColor2;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvColor2 = color2;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vColor2;')
      .replace('#include <map_fragment>', `#ifdef USE_MAP
  vec4 tx = texture2D( map, vMapUv );
  diffuseColor.rgb = mix( mix( vec3( tx.r ), vColor.rgb, tx.g ), vColor2, tx.b );
#endif`)
      .replace('#include <color_fragment>', '');
  };
  return m;
}

export class MainlineLayer {
  /** @param {{ groundAt?: (lon, lat) => number, groundRef?: () => number }} [opts]  relief de la carte (m) */
  constructor({ groundAt = null, groundRef = null } = {}) {
    this.groundAt = groundAt;
    this.groundRef = groundRef;
    this.id = 'gl-trains-3d';
    this.type = 'custom';
    this.renderingMode = '3d';
    this.origin = null;
    this.visible = false;
  }

  onAdd(map, gl) {
    this.map = map;
    this.camera = new THREE.Camera();
    this.scene = new THREE.Scene();
    this.scene.add(new THREE.AmbientLight(0xffffff, 2.2));
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x9098a8, 0.5));
    const sun = new THREE.DirectionalLight(0xffffff, 0.9);
    sun.position.set(-0.5, -0.7, 1.4);
    this.scene.add(sun);
    this.meshes = {};
    for (const [key, spec] of Object.entries(GL_SPECS)) {
      const m = {};
      for (const kind of spec.kinds) {
        const cab = kind === 'cab';
        const tex = makeTexture(spec, cab, ringOf(spec.profile), LIVERY[key]);
        const geo = bodyGeometry(spec, cab);
        const c2 = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 3), 3);
        geo.setAttribute('color2', c2);
        const paint = new THREE.InstancedMesh(geo, liveryMaterial(tex), MAX);
        paint.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 3), 3);
        const fixed = new THREE.InstancedMesh(fixedGeometry(spec, cab, spec.pantograph && (!cab || key === 'loco' || key === 'tgvP')), new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }), MAX);
        for (const x of [paint, fixed]) { x.frustumCulled = false; x.count = 0; x.instanceMatrix.setUsage(THREE.DynamicDrawUsage); this.scene.add(x); }
        m[kind] = { paint, fixed, c2 };
      }
      const lg = lightsGeometry(spec);
      m.head = new THREE.InstancedMesh(lg, new THREE.MeshBasicMaterial({ color: 0xfffbe0, side: THREE.DoubleSide }), MAX);
      m.tail = new THREE.InstancedMesh(lg, new THREE.MeshBasicMaterial({ color: 0xff1a1a, side: THREE.DoubleSide }), MAX);
      for (const x of [m.head, m.tail]) { x.frustumCulled = false; x.count = 0; this.scene.add(x); }
      this.meshes[key] = m;
    }
    this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
    this.renderer.autoClear = false;
  }

  /**
   * @param {Array<{s, tr, units, selected}>} trains  positions (Mainline.state)
   */
  update(trains, zoom) {
    if (!this.meshes) return;
    const c = this.map.getCenter();
    const o = maplibregl.MercatorCoordinate.fromLngLat(c, 0);
    this.origin = o;
    this.scale = o.meterInMercatorCoordinateUnits();
    const { w: uw } = exaggeration(zoom);
    const counts = {};
    const mat = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), sc = new THREE.Vector3();
    const c1 = new THREE.Color(), c2 = new THREE.Color(), white = new THREE.Color('#ffffff');
    const zAxis = new THREE.Vector3(0, 0, 1), xAxis = new THREE.Vector3(1, 0, 0), qx = new THREE.Quaternion();
    const toLocal = (lon, lat) => {
      const m = maplibregl.MercatorCoordinate.fromLngLat([lon, lat], 0);
      return [(m.x - o.x) / this.scale, -(m.y - o.y) / this.scale];
    };
    for (const x of trains) {
      const { s, tr, units, selected } = x;
      const cars = consist(tr.stock, units);
      const ul = lengthFactor(zoom, consistLength(cars));
      const path = s.track?.path || s.path || null;
      const dCenter = s.path ? (s.track?.off || 0) + s.f * s.path.length : 0;
      const along = (d) => {
        if (path && d >= 0 && d <= path.length) { const r = path.at(d); return [r.lon, r.lat]; }
        let base, brg, extra;
        if (path) {
          const n = path.pts.length;
          if (d < 0) { base = path.pts[0]; brg = bearing(path.pts[0], path.pts[Math.min(1, n - 1)]); extra = d; }
          else { base = path.pts[n - 1]; brg = bearing(path.pts[Math.max(0, n - 2)], path.pts[n - 1]); extra = d - path.length; }
        } else { base = [s.lon, s.lat]; brg = s.bearing || 0; extra = d - dCenter; }
        return offset(base, brg, extra);
      };
      c1.set(tr.livery[0]); c2.set(tr.livery[1]);
      if (selected) { c1.lerp(white, 0.2); c2.lerp(white, 0.2); }
      const total = consistLength(cars) * ul;
      // à quai : le train est centré sur la gare, ses voitures suivent la voie de part et d'autre
      const head = clampHead(path, dCenter + total / 2, total);
      const sideOff = glDrivingSide(s.lon, s.lat) * trackOffset(zoom, s.lat, 'train') + (x.lane || 0) * GL_LANE_M * uw;
      let d = head;
      cars.forEach((car, k) => {
        const spec = GL_SPECS[car.spec];
        const M = this.meshes[car.spec];
        const cnt = (counts[car.spec] ||= { cab: 0, mid: 0, head: 0, tail: 0 });
        const L = spec.len * ul;
        if (k) d -= spec.gap * ul;
        const fd = d, bd = d - L;
        d = bd;
        const Fg = along(fd), Bg = along(bd);
        const F = toLocal(...Fg), B = toLocal(...Bg);
        // posé sur le relief de la carte (collines, vallées)
        const zF = this.groundAt ? this.groundAt(...Fg) : 0, zB = this.groundAt ? this.groundAt(...Bg) : 0;
        const dx = F[0] - B[0], dy = F[1] - B[1], n = Math.hypot(dx, dy) || 1;
        const rx = (dy / n) * sideOff, ry = (-dx / n) * sideOff;
        F[0] += rx; F[1] += ry; B[0] += rx; B[1] += ry;
        const angle = Math.atan2(F[1] - B[1], F[0] - B[0]) - Math.PI / 2;
        p.set((F[0] + B[0]) / 2, (F[1] + B[1]) / 2, (zF + zB) / 2);
        q.setFromAxisAngle(zAxis, car.flip ? angle + Math.PI : angle);
        const slope = Math.atan2(zF - zB, Math.hypot(F[0] - B[0], F[1] - B[1]) || 1);
        if (Math.abs(slope) > 1e-3) q.multiply(qx.setFromAxisAngle(xAxis, car.flip ? -slope : slope));
        sc.set(uw, ul, uw);
        mat.compose(p, q, sc);
        const i = cnt[car.kind]++;
        if (i >= MAX) return;
        const part = M[car.kind];
        part.paint.setMatrixAt(i, mat);
        part.paint.setColorAt(i, c1);
        part.c2.setXYZ(i, c2.r, c2.g, c2.b);
        part.fixed.setMatrixAt(i, mat);
        const last = k === cars.length - 1;
        if (k === 0) M.head.setMatrixAt(cnt.head++, mat);
        if (last) {
          if (car.flip) M.tail.setMatrixAt(cnt.tail++, mat);
          else { q.setFromAxisAngle(zAxis, angle + Math.PI); if (Math.abs(slope) > 1e-3) q.multiply(qx.setFromAxisAngle(xAxis, -slope)); mat.compose(p, q, sc); M.tail.setMatrixAt(cnt.tail++, mat); }
        }
      });
    }
    for (const [key, M] of Object.entries(this.meshes)) {
      const cnt = counts[key] || { cab: 0, mid: 0, head: 0, tail: 0 };
      for (const kind of GL_SPECS[key].kinds) {
        const part = M[kind];
        for (const x of [part.paint, part.fixed]) { x.count = Math.min(MAX, cnt[kind]); x.instanceMatrix.needsUpdate = true; }
        part.paint.instanceColor.needsUpdate = true;
        part.c2.needsUpdate = true;
      }
      M.head.count = Math.min(MAX, cnt.head); M.head.instanceMatrix.needsUpdate = true;
      M.tail.count = Math.min(MAX, cnt.tail); M.tail.instanceMatrix.needsUpdate = true;
    }
    this.map.triggerRepaint();
  }

  render(gl, matrix) {
    if (!this.origin || !this.visible) return;
    const m = new THREE.Matrix4().fromArray(matrix);
    const ref = this.groundRef ? this.groundRef() : 0; // relief : sol du centre de l'écran à 0
    const l = new THREE.Matrix4().makeTranslation(this.origin.x, this.origin.y, this.origin.z - ref * this.scale)
      .scale(new THREE.Vector3(this.scale, -this.scale, this.scale));
    this.camera.projectionMatrix = m.multiply(l);
    this.renderer.resetState();
    this.renderer.clearDepth();
    this.renderer.render(this.scene, this.camera);
  }
}

/** Emprise au sol d'un train (pour le clic). */
export function glFootprint(x, zoom) {
  const { s, tr, units } = x;
  const cars = consist(tr.stock, units);
  const ul = lengthFactor(zoom, consistLength(cars));
  const total = consistLength(cars) * ul;
  const w = 1.5 * exaggeration(zoom).w * 1.3;
  const path = s.track?.path || s.path;
  const dC = s.path ? (s.track?.off || 0) + s.f * s.path.length : 0;
  const head = clampHead(path, dC + total / 2, total);
  const at = (d) => {
    if (!path) return offset([s.lon, s.lat], s.bearing || 0, d - dC);
    const c = Math.max(0, Math.min(path.length, d));
    const r = path.at(c);
    return offset([r.lon, r.lat], r.bearing, d - c);
  };
  let F = at(head), B = at(head - total);
  const brg = bearing(B, F);
  const off = glDrivingSide(s.lon, s.lat) * trackOffset(zoom, s.lat, 'train') + (x.lane || 0) * GL_LANE_M * exaggeration(zoom).w;
  F = offset(F, brg + 90, off); B = offset(B, brg + 90, off);
  return [offset(B, brg - 90, w), offset(B, brg + 90, w), offset(F, brg + 90, w), offset(F, brg - 90, w), offset(B, brg - 90, w)];
}

/**
 * Vue de profil de la composition (SVG), comme sur un écran d'information :
 * motrices, voitures, livrée.
 */
export function consistSVG(stock, units, livery) {
  const cars = consist(stock, units);
  const [c1, c2] = livery;
  const H = 46, scale = 3.1;
  let x = 4, out = '';
  cars.forEach((car, k) => {
    const sp = GL_SPECS[car.spec];
    const w = sp.len * scale;
    const dbl = sp.windows.length > 1;
    const top = car.spec === 'tgvP' || car.spec === 'loco' || car.spec === 'corail' ? 12 : car.spec === 'regiolis' ? 8 : 4;
    const bot = H - 6;
    const isCab = car.kind === 'cab';
    const noseLeft = isCab && !car.flip; // la tête est à gauche
    const nose = isCab ? Math.min(w * 0.35, sp.nose * scale) : 0;
    let d;
    if (!isCab) d = `M${x},${top + 3} Q${x},${top} ${x + 3},${top} H${x + w - 3} Q${x + w},${top} ${x + w},${top + 3} V${bot} H${x} Z`;
    else if (noseLeft) d = `M${x + nose},${top} H${x + w - 3} Q${x + w},${top} ${x + w},${top + 3} V${bot} H${x} V${bot - 6} C${x},${top + 10} ${x + nose * 0.4},${top} ${x + nose},${top} Z`;
    else d = `M${x},${top + 3} Q${x},${top} ${x + 3},${top} H${x + w - nose} C${x + w - nose * 0.4},${top} ${x + w},${top + 10} ${x + w},${bot - 6} V${bot} H${x} Z`;
    out += `<path d="${d}" fill="#f4f5f7" stroke="#9aa1aa" stroke-width="0.8"/>`;
    // bandes de livrée
    const clip = `c${k}`;
    out += `<clipPath id="${clip}"><path d="${d}"/></clipPath><g clip-path="url(#${clip})">`;
    const band = (y0, y1, col) => (out += `<rect x="${x}" y="${top + (bot - top) * y0}" width="${w}" height="${(bot - top) * (y1 - y0)}" fill="${col}"/>`);
    if (car.spec === 'tgvP') { band(0.6, 1, c1); band(0.52, 0.6, c2); }
    else if (car.spec === 'tgvT') { band(0.9, 1, c1); band(0.48, 0.55, c2); }
    else if (car.spec === 'loco') { band(0, 1, c1); band(0.64, 0.72, c2); }
    else if (car.spec === 'corail') { band(0.7, 1, c1); band(0.63, 0.7, c2); }
    else { band(0, 0.12, c1); band(0.92, 1, c2); if (dbl) band(0.47, 0.53, c1); }
    // vitres
    const rows = sp.windows.length ? sp.windows : [];
    for (const [z0, z1] of rows) {
      const y = top + (bot - top) * (1 - z1), h = (bot - top) * (z1 - z0);
      const x0 = x + (noseLeft ? nose + 3 : 4), x1 = x + w - (isCab && !noseLeft ? nose + 3 : 4);
      for (let wx = x0; wx + 7 < x1; wx += 10) out += `<rect x="${wx}" y="${y}" width="7" height="${h}" rx="2" fill="#1d2633"/>`;
    }
    if (isCab) {
      const cx = noseLeft ? x + nose * 0.45 : x + w - nose * 0.45 - 8;
      out += `<rect x="${cx}" y="${top + 4}" width="8" height="7" rx="2" fill="#1d2633"/>`;
    }
    out += '</g>';
    // bogies
    for (const bx of [x + w * 0.18, x + w * 0.82]) out += `<circle cx="${bx - 3}" cy="${H - 4}" r="2.6" fill="#2b2f36"/><circle cx="${bx + 3}" cy="${H - 4}" r="2.6" fill="#2b2f36"/>`;
    x += w + 2;
  });
  return `<svg class="consist" viewBox="0 0 ${x + 4} ${H}" width="${x + 4}" height="${H}" role="img" aria-label="Composition du train">${out}</svg>`;
}
