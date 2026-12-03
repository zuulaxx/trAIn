/**
 * Rames 3D réalistes (three.js), peintes aux couleurs de leur ligne.
 *
 * Chaque mode a son propre modèle, construit par programme :
 *  - Métro      : caisse arrondie, face avant presque plate avec grand pare-brise,
 *                 4 portes par face, vitres larges.
 *  - RER        : rame à deux niveaux (deux rangées de vitres), nez incliné,
 *                 pantographe sur le toit.
 *  - Transilien : rame à un niveau, long nez profilé, pantographe.
 * Détails communs : bogies avec roues, châssis, équipements de toit, soufflets
 * entre voitures, phares blancs à l'avant et feux rouges à l'arrière.
 *
 * Rendu : une couche personnalisée MapLibre (même contexte WebGL, partage du
 * tampon de profondeur avec les bâtiments). Toutes les voitures d'un même type
 * sont dessinées en une seule fois (InstancedMesh) : la peinture est la couleur
 * d'instance, ce qui permet d'afficher des centaines de rames sans ralentir.
 */
import * as THREE from 'https://unpkg.com/three@0.160.0/build/three.module.js';
import { trackOffset, drivingSide, clampHead } from './tracks.js';
import { TrackDepth } from './depth.js';
export { clampHead };

/* global maplibregl */

const MAX = 3000; // voitures maximum par type
const M_LAT = 111320;
const rad = (d) => (d * Math.PI) / 180;

// Dimensions réelles approximatives (mètres)
export const SPECS = {
  metro: {
    cars: 3, len: 15, gap: 0.7, halfW: 1.22, bottom: 0.95, H: 2.65, nose: 1.4, noseSx: 0.93, noseSz: 0.9,
    profile: 'round', windows: [[0.38, 0.84]], doors: 4, doorW: 1.4, pantograph: false,
  },
  rer: {
    cars: 3, len: 22, gap: 0.8, halfW: 1.45, bottom: 0.55, H: 3.75, nose: 3.4, noseSx: 0.82, noseSz: 0.7,
    profile: 'box', windows: [[0.14, 0.37], [0.56, 0.82]], doors: 2, doorW: 1.9, pantograph: true,
  },
  train: {
    cars: 4, len: 18, gap: 0.7, halfW: 1.45, bottom: 1.0, H: 3.0, nose: 5.2, noseSx: 0.55, noseSz: 0.55,
    profile: 'box', windows: [[0.44, 0.8]], doors: 2, doorW: 1.6, pantograph: true,
  },
};

/**
 * Taille des maquettes : la même à tous les zooms, comme dans la réalité (une rame ne
 * grossit pas quand on s'éloigne). Longueur réelle (une rame tient dans son quai réel) ;
 * largeur ×2,2 pour qu'une rame reste visible en vue éloignée ; les voies sont écartées
 * d'autant (tracks.js).
 */
export const MODEL_W = 2.2, MODEL_L = 1;
export function exaggeration() {
  return { w: MODEL_W, l: MODEL_L };
}

/**
 * Échelle des profondeurs : 1, profondeur réelle (comme les hauteurs des viaducs et des
 * immeubles de la carte) : une ligne de métro juste sous la chaussée est à ≈ 8 m, le
 * RER E sous Haussmann à ≈ 30 m. On se repère sur la carte comme dans la réalité.
 */
export function verticalScale() { return 1; }

/**
 * Exagération des hauteurs des maquettes (rames, quais, voûtes) : ×1,6 (rame de métro
 * ≈ 4,8 m), pour qu'une rame tienne dans son tunnel à sa profondeur réelle et que deux
 * lignes qui se croisent à des niveaux réalistes (≈ 6,5 m d'écart, cf. fix-osm.mjs) ne
 * se touchent pas. Les largeurs restent grossies (×2,2) pour être visibles vues de dessus.
 */
export function heightScale(zoom) { return Math.min(exaggeration(zoom).w, 1.6); }

/**
 * Altitude affichée (m) d'une voie : hauteur réelle au-dessus du sol (viaducs, à la même
 * échelle que les immeubles 3D de la carte, sur lesquels ils s'appuient), profondeur
 * exagérée de vz sous le sol.
 */
export function shownZ(z, vz) { return z > 0 ? z : z * vz; }

/** Longueur affichée des rames par mode (m), pour l'espacement entre trains. */
export function visualLengths(zoom) {
  const { l } = exaggeration(zoom);
  const out = {};
  for (const [mode, sp] of Object.entries(SPECS)) out[mode] = (sp.cars * sp.len + (sp.cars - 1) * sp.gap) * l;
  return out;
}

// ---------------------------------------------------------------- profils
// Demi-profil gauche, du bas (centre) vers le haut (centre). x ∈ [-1, 0], z ∈ [0, 1]
const PROFILES = {
  round: [[0, 0], [-0.9, 0], [-0.97, 0.05], [-1, 0.2], [-1, 0.62], [-0.98, 0.76], [-0.92, 0.86], [-0.8, 0.94], [-0.55, 0.99], [-0.25, 1], [0, 1]],
  box: [[0, 0], [-0.94, 0], [-0.99, 0.04], [-1, 0.12], [-1, 0.86], [-0.97, 0.93], [-0.88, 0.98], [-0.6, 1], [0, 1]],
};

export function ringOf(name) {
  const half = PROFILES[name];
  const right = half.slice(1, -1).reverse().map(([x, z]) => [-x, z]);
  const ring = [...half, ...right]; // bas centre → gauche → toit → droite (sans refermer)
  // abscisse curviligne normalisée (pour la texture)
  const v = [0];
  for (let i = 1; i <= ring.length; i++) {
    const a = ring[i - 1], b = ring[i % ring.length];
    v.push(v[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  const L = v[v.length - 1];
  return { ring, v: v.map((x) => x / L), half: half.length };
}

// ---------------------------------------------------------------- texture (peinture + vitres + portes)
const TEX_W = 1024, TEX_H = 512;
const RING_V0 = 0.25; // la bande 0..0.25 de la texture sert à la face avant

/**
 * Texture d'une caisse. Sans `livery` : peinture blanche (teintée à la couleur de la
 * ligne). Avec `livery` (grandes lignes) : texture de données — rouge = luminance,
 * vert / bleu = zones peintes des deux couleurs de la livrée (voir mainline-models.js).
 */
export function makeTexture(spec, cab, ringInfo, livery = null) {
  const c = document.createElement('canvas');
  c.width = TEX_W; c.height = TEX_H;
  const ctx = c.getContext('2d');
  const { ring, v } = ringInfo;
  // y canvas pour une abscisse v du profil (v=0 en bas du canvas)
  const Y = (vv) => TEX_H * (1 - (RING_V0 + vv * (1 - RING_V0)));
  const X = (u) => u * TEX_W;
  // hauteur z (0..1) → abscisse v sur le flanc gauche ou droit du profil
  const h = ringInfo.half;
  const sideV = (z, left) => {
    const N = ring.length;
    const ks = left ? [...Array(h - 1).keys()] : [...Array(N - h + 1).keys()].map((i) => h - 1 + i);
    for (const k of ks) {
      const a = ring[k], b = ring[(k + 1) % N];
      if (a[1] === b[1] || (z - a[1]) * (z - b[1]) > 0) continue;
      const t = (z - a[1]) / (b[1] - a[1]);
      return v[k] + (v[k + 1] - v[k]) * t;
    }
    return left ? 0.25 : 0.75;
  };

  // peinture (blanc = couleur de la ligne une fois teinté)
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, TEX_W, TEX_H);
  // toit légèrement plus sombre
  const roofA = Y(sideV(0.93, true)), roofB = Y(sideV(0.93, false));
  ctx.fillStyle = '#d4d8de';
  ctx.fillRect(0, Math.min(roofA, roofB), TEX_W, Math.abs(roofB - roofA));
  // filet bas de caisse
  for (const left of [true, false]) {
    const y0 = Y(sideV(0.06, left)), y1 = Y(sideV(0.1, left));
    ctx.fillStyle = '#9aa1aa';
    ctx.fillRect(0, Math.min(y0, y1), TEX_W, Math.abs(y1 - y0));
  }

  const L = spec.len;
  const noseU = cab ? 1 - spec.nose / L : 1;
  const usable = [cab ? 0.02 : 0.02, cab ? noseU - 0.1 : 0.98];
  // portes réparties sur la longueur utile
  const doorsU = [];
  for (let i = 0; i < spec.doors; i++) doorsU.push(usable[0] + ((i + 0.5) * (usable[1] - usable[0])) / spec.doors);
  const doorHalf = spec.doorW / 2 / L;

  const rr = (x, y, w, h, r) => { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); };
  for (const left of [true, false]) {
    // vitres
    for (const [z0, z1] of spec.windows) {
      const ya = Y(sideV(z1, left)), yb = Y(sideV(z0, left));
      const y = Math.min(ya, yb), h = Math.abs(yb - ya);
      let u = usable[0] + 0.01;
      const step = 2.05 / L, wu = 1.85 / L;
      while (u + wu < usable[1]) {
        if (!doorsU.some((d) => Math.abs(u + wu / 2 - d) < doorHalf + wu / 2)) {
          ctx.fillStyle = '#18212c';
          rr(X(u), y, X(wu), h, 6); ctx.fill();
          ctx.fillStyle = 'rgba(255,255,255,0.10)';
          rr(X(u) + 3, y + 3, X(wu) * 0.45, h * 0.35, 4); ctx.fill();
        }
        u += step;
      }
    }
    // portes
    for (const d of doorsU) {
      const ya = Y(sideV(0.88, left)), yb = Y(sideV(0.03, left));
      const y = Math.min(ya, yb), h = Math.abs(yb - ya);
      const x = X(d - doorHalf), w = X(doorHalf * 2);
      ctx.fillStyle = '#e9ecf0';
      rr(x, y, w, h, 4); ctx.fill();
      ctx.strokeStyle = '#3b4350'; ctx.lineWidth = 3;
      rr(x, y, w, h, 4); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x + w / 2, y); ctx.lineTo(x + w / 2, y + h); ctx.stroke();
      // hublots de porte
      const wa = Y(sideV(spec.windows[spec.windows.length - 1][1], left)), wb = Y(sideV(spec.windows[0][0], left));
      ctx.fillStyle = '#18212c';
      rr(x + w * 0.1, Math.min(wa, wb), w * 0.32, Math.abs(wb - wa), 4); ctx.fill();
      rr(x + w * 0.58, Math.min(wa, wb), w * 0.32, Math.abs(wb - wa), 4); ctx.fill();
    }
    // cabine : pare-brise latéral et vitre de conduite
    if (cab) {
      const ya = Y(sideV(0.9, left)), yb = Y(sideV(0.45, left));
      ctx.fillStyle = '#121a24';
      ctx.beginPath();
      ctx.moveTo(X(noseU - 0.035), Math.min(ya, yb));
      ctx.lineTo(X(1), Math.min(ya, yb));
      ctx.lineTo(X(1), Math.max(ya, yb));
      ctx.lineTo(X(noseU + 0.02), Math.max(ya, yb));
      ctx.closePath(); ctx.fill();
    }
  }
  // cabine : pare-brise sur l'avant du toit
  if (cab) {
    const ya = Y(sideV(0.9, true)), yb = Y(sideV(0.9, false));
    ctx.fillStyle = '#121a24';
    ctx.fillRect(X(noseU + (1 - noseU) * 0.25), Math.min(ya, yb), X(1) - X(noseU + (1 - noseU) * 0.25), Math.abs(yb - ya));
  }

  // face avant (bande du bas) : coordonnées (x ∈ [-1,1] → u ∈ [0,0.5], z → v ∈ [0, RING_V0])
  const FX = (x) => ((x + 1) / 2) * 0.5 * TEX_W;
  const FY = (z) => TEX_H * (1 - z * RING_V0);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, FY(1), TEX_W * 0.5, FY(0) - FY(1));
  if (cab) {
    ctx.fillStyle = '#121a24';
    rr(FX(-0.8), FY(0.93), FX(0.8) - FX(-0.8), FY(0.45) - FY(0.93), 10); ctx.fill(); // pare-brise
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    rr(FX(-0.7), FY(0.9), FX(-0.1) - FX(-0.7), FY(0.72) - FY(0.9), 8); ctx.fill();
    ctx.fillStyle = '#2b3240';
    rr(FX(-0.35), FY(0.12), FX(0.35) - FX(-0.35), FY(0.0) - FY(0.12), 4); ctx.fill(); // attelage
    ctx.fillStyle = '#3b4350';
    rr(FX(-0.5), FY(0.99), FX(0.5) - FX(-0.5), FY(0.94) - FY(0.99), 4); ctx.fill(); // girouette
  }
  if (livery) {
    const masks = [1, 2].map((ch) => {
      const m = document.createElement('canvas');
      m.width = TEX_W; m.height = TEX_H;
      const mc = m.getContext('2d');
      mc.fillStyle = '#ffffff';
      const band = (z0, z1, u0 = 0, u1 = 1) => {
        for (const left of [true, false]) {
          const ya = Y(sideV(z1, left)), yb = Y(sideV(z0, left));
          mc.fillRect(X(u0), Math.min(ya, yb), X(u1) - X(u0), Math.abs(yb - ya) + 1);
        }
      };
      const front = (z0, z1, x0 = -1, x1 = 1) => mc.fillRect(FX(x0), FY(z1), FX(x1) - FX(x0), FY(z0) - FY(z1));
      livery({ ch, band, front, noseU, cab });
      return mc.getImageData(0, 0, TEX_W, TEX_H).data;
    });
    const img = ctx.getImageData(0, 0, TEX_W, TEX_H);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const lum = d[i];
      const paint = lum > 200; // les vitres et les joints ne sont pas peints
      d[i] = Math.round(255 * Math.pow(lum / 255, 2.2));
      d[i + 1] = paint ? masks[0][i] : 0;
      d[i + 2] = paint ? masks[1][i] : 0;
      d[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.NoColorSpace;
    tex.anisotropy = 8;
    return tex;
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

// ---------------------------------------------------------------- géométrie de caisse (lissage d'un profil)
export function bodyGeometry(spec, cab) {
  const info = ringOf(spec.profile);
  const { ring, v } = info;
  const L = spec.len, hw = spec.halfW, z0 = spec.bottom, H = spec.H;
  // sections le long de la caisse (y de -L/2 à +L/2) avec facteurs d'échelle
  const secs = [];
  const backY = -L / 2, frontY = L / 2;
  const endTaper = (t) => 1 - 0.04 * (1 - Math.cos((t * Math.PI) / 2)); // léger arrondi aux extrémités
  if (cab) {
    secs.push({ y: backY, sx: 0.985, sz: 0.985 });
    secs.push({ y: frontY - spec.nose, sx: 1, sz: 1 });
    const n = 7;
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const e = t * t; // le nez s'accentue vers l'avant
      secs.push({ y: frontY - spec.nose + spec.nose * t, sx: 1 - (1 - spec.noseSx) * Math.sqrt(t), sz: 1 - (1 - spec.noseSz) * e });
    }
  } else {
    secs.push({ y: backY, sx: 0.985, sz: 0.985 }, { y: backY + 0.4, sx: endTaper(1), sz: 1 }, { y: frontY - 0.4, sx: endTaper(1), sz: 1 }, { y: frontY, sx: 0.985, sz: 0.985 });
  }
  const pos = [], uv = [], idx = [];
  const N = ring.length;
  for (const s of secs) {
    for (let i = 0; i <= N; i++) {
      const [x, z] = ring[i % N];
      pos.push(x * hw * s.sx, s.y, z0 + z * H * s.sz);
      uv.push((s.y - backY) / L, RING_V0 + v[i] * (1 - RING_V0));
    }
  }
  const row = N + 1;
  for (let k = 0; k < secs.length - 1; k++) {
    for (let i = 0; i < N; i++) {
      const a = k * row + i, b = a + 1, c = a + row, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  // faces d'extrémité (avant = face texturée, arrière = simple)
  const cap = (s, front) => {
    const start = pos.length / 3;
    pos.push(0, s.y, z0 + 0.5 * H * s.sz);
    uv.push(0.25, RING_V0 * 0.5);
    for (let i = 0; i < N; i++) {
      const [x, z] = ring[i];
      pos.push(x * hw * s.sx, s.y, z0 + z * H * s.sz);
      uv.push(((x + 1) / 2) * 0.5, z * RING_V0);
    }
    for (let i = 0; i < N; i++) {
      const a = start + 1 + i, b = start + 1 + ((i + 1) % N);
      if (front) idx.push(start, a, b); else idx.push(start, b, a);
    }
  };
  cap(secs[0], false);
  cap(secs[secs.length - 1], true);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// ---------------------------------------------------------------- pièces fixes (non peintes)
function merge(parts) {
  const pos = [], nor = [], col = [], idx = [];
  for (const { geo, color, m } of parts) {
    const g = geo.toNonIndexed ? geo.clone() : geo;
    g.applyMatrix4(m);
    const gi = g.index ? g.toNonIndexed() : g;
    const p = gi.getAttribute('position'), n = gi.getAttribute('normal');
    const base = pos.length / 3;
    const c = new THREE.Color(color);
    for (let i = 0; i < p.count; i++) {
      pos.push(p.getX(i), p.getY(i), p.getZ(i));
      nor.push(n.getX(i), n.getY(i), n.getZ(i));
      col.push(c.r, c.g, c.b);
      idx.push(base + i);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  return g;
}

const T = (x, y, z, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) => new THREE.Matrix4().compose(
  new THREE.Vector3(x, y, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)), new THREE.Vector3(sx, sy, sz));

export function fixedGeometry(spec, cab, withPantograph) {
  const L = spec.len, hw = spec.halfW, z0 = spec.bottom;
  const parts = [];
  const box = new THREE.BoxGeometry(1, 1, 1);
  const wheel = new THREE.CylinderGeometry(0.42, 0.42, 0.14, 14);
  const dark = '#24282e', black = '#111317', grey = '#8e97a2', steel = '#5d6570';
  // bogies : châssis + 4 roues
  for (const by of [-L / 2 + L * 0.17, L / 2 - L * 0.17]) {
    parts.push({ geo: box, color: dark, m: T(0, by, Math.max(0.35, z0 * 0.55), 0, 0, 0, hw * 1.55, 2.6, Math.max(0.3, z0 * 0.45)) });
    for (const dy of [-0.95, 0.95]) for (const dx of [-0.72, 0.72]) {
      parts.push({ geo: wheel, color: black, m: T(dx * hw, by + dy, 0.42, 0, 0, Math.PI / 2) });
    }
  }
  // châssis entre bogies
  parts.push({ geo: box, color: steel, m: T(0, 0, z0 * 0.7, 0, 0, 0, hw * 1.7, L * 0.42, z0 * 0.45) });
  // équipements de toit
  const roofZ = z0 + spec.H;
  parts.push({ geo: box, color: grey, m: T(0, -L * 0.22, roofZ + 0.12, 0, 0, 0, hw * 1.1, L * 0.18, 0.32) });
  if (!cab) parts.push({ geo: box, color: grey, m: T(0, L * 0.22, roofZ + 0.12, 0, 0, 0, hw * 1.1, L * 0.18, 0.32) });
  // soufflet d'intercirculation (vers l'arrière de la voiture)
  parts.push({ geo: box, color: dark, m: T(0, -L / 2 - spec.gap / 2, z0 + spec.H * 0.45, 0, 0, 0, hw * 1.6, spec.gap + 0.3, spec.H * 0.85) });
  // pantographe (losange replié)
  if (withPantograph) {
    const py = L * 0.18, pz = roofZ + 0.3;
    parts.push({ geo: box, color: dark, m: T(0, py, pz, 0, 0, 0, 1.2, 1.0, 0.15) });
    parts.push({ geo: box, color: dark, m: T(0, py - 0.6, pz + 0.55, -0.95, 0, 0, 0.08, 0.08, 1.4) });
    parts.push({ geo: box, color: dark, m: T(0, py + 0.55, pz + 0.95, 0.75, 0, 0, 0.08, 0.08, 1.2) });
    parts.push({ geo: box, color: steel, m: T(0, py + 0.1, pz + 1.35, 0, 0, 0, 1.9, 0.12, 0.08) });
  }
  return merge(parts);
}

export function lightsGeometry(spec) {
  const box = new THREE.BoxGeometry(1, 1, 1);
  const hw = spec.halfW * spec.noseSx, y = spec.len / 2 + 0.05, z = spec.bottom + spec.H * 0.22;
  return merge([
    { geo: box, color: '#ffffff', m: T(-hw * 0.62, y, z, 0, 0, 0, 0.42, 0.12, 0.26) },
    { geo: box, color: '#ffffff', m: T(hw * 0.62, y, z, 0, 0, 0, 0.42, 0.12, 0.26) },
  ]);
}

// ---------------------------------------------------------------- couche MapLibre
export class TrainLayer {
  /**
   * @param {object} [opts]
   * @param {(lineId: string, lon: number, lat: number) => number} [opts.elevAt]  altitude de la voie (m)
   * @param {(lineId: string, lon: number, lat: number) => {z: number, base: number}} [opts.trackAt]  altitude de la voie et base (relief, m), cf. Network.trackPoint
   * @param {() => number} [opts.groundRef]  altitude du sol au centre de la carte (relief dessiné, m)
   * @param {() => number} [opts.exag]  exagération du relief de la carte (multiplie la base)
   * @param {import('./network.js').Network} [opts.net]  réseau (voies en relief)
   */
  constructor({ elevAt = null, net = null, trackAt = null, groundRef = null } = {}) {
    this.id = 'trains-3d';
    this.type = 'custom';
    this.renderingMode = '3d';
    this.origin = null;
    this.visible = false;
    this.elevAt = elevAt;
    this.trackAt = trackAt;
    this.groundRef = groundRef;
    this.exag = null;
    this.net = net;
    this.depth = null;
  }

  onAdd(map, gl) {
    this.map = map;
    this.camera = new THREE.Camera();
    this.scene = new THREE.Scene();
    // Éclairage doux : les flancs gardent la couleur exacte de la ligne
    this.scene.add(new THREE.AmbientLight(0xffffff, 2.3));
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x9098a8, 0.5));
    const sun = new THREE.DirectionalLight(0xffffff, 0.9);
    sun.position.set(-0.5, -0.7, 1.4);
    this.scene.add(sun);
    this.meshes = {};
    for (const [mode, spec] of Object.entries(SPECS)) {
      const m = {};
      for (const cab of [true, false]) {
        const tex = makeTexture(spec, cab, ringOf(spec.profile));
        const paint = new THREE.InstancedMesh(bodyGeometry(spec, cab), new THREE.MeshLambertMaterial({ map: tex, side: THREE.DoubleSide }), MAX);
        paint.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 3), 3);
        const fixed = new THREE.InstancedMesh(fixedGeometry(spec, cab, spec.pantograph && !cab), new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }), MAX);
        for (const x of [paint, fixed]) { x.frustumCulled = false; x.count = 0; x.instanceMatrix.setUsage(THREE.DynamicDrawUsage); this.scene.add(x); }
        m[cab ? 'cab' : 'mid'] = { paint, fixed };
      }
      const lg = lightsGeometry(spec);
      m.head = new THREE.InstancedMesh(lg, new THREE.MeshBasicMaterial({ color: 0xfffbe0, side: THREE.DoubleSide }), MAX);
      m.tail = new THREE.InstancedMesh(lg, new THREE.MeshBasicMaterial({ color: 0xff1a1a, side: THREE.DoubleSide }), MAX);
      for (const x of [m.head, m.tail]) { x.frustumCulled = false; x.count = 0; this.scene.add(x); }
      this.meshes[mode] = m;
    }
    if (this.net) { this.depth = new TrackDepth(this.net); this.scene.add(this.depth.group); }
    this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
    this.renderer.autoClear = false;
  }

  /**
   * Met à jour toutes les rames.
   * @param {Array<{s, line, selected}>} trains  positions (LiveState.state) et ligne
   * @param {number} zoom
   */
  update(trains, zoom) {
    const c = this.map.getCenter();
    const o = maplibregl.MercatorCoordinate.fromLngLat(c, 0);
    this.origin = o;
    this.scale = o.meterInMercatorCoordinateUnits();
    const { w: uw, l: ul } = exaggeration(zoom);
    const vz = verticalScale(zoom), uh = heightScale(zoom);
    const E = this.exag ? this.exag() : 1;
    this.depth?.update(o, this.scale, zoom, vz, E);
    this.depth?.stations.update(this.map, zoom, uw, vz, ul, uh, E);
    const counts = {};
    const mat = new THREE.Matrix4(), q = new THREE.Quaternion(), qx = new THREE.Quaternion(), p = new THREE.Vector3(), sc = new THREE.Vector3(), color = new THREE.Color();
    const zAxis = new THREE.Vector3(0, 0, 1), xAxis = new THREE.Vector3(1, 0, 0);
    const toLocal = (lon, lat) => {
      const m = maplibregl.MercatorCoordinate.fromLngLat([lon, lat], 0);
      return [(m.x - o.x) / this.scale, -(m.y - o.y) / this.scale];
    };
    for (const { s, line, selected } of trains) {
      const spec = SPECS[line.mode];
      const M = this.meshes[line.mode];
      const cnt = (counts[line.mode] ||= { cab: 0, mid: 0, head: 0, tail: 0 });
      const carLen = spec.len * ul, gap = spec.gap * ul;
      const total = spec.cars * carLen + (spec.cars - 1) * gap;
      // en marche ou à quai : la rame suit la voie de sa ligne, tronçons voisins compris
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
      color.set(line.color);
      if (selected) color.lerp(new THREE.Color('#ffffff'), 0.25);
      // au terminus, la voie s'arrête : la rame reste entièrement à quai (pas au-delà du heurtoir)
      const head = clampHead(path, dCenter + total / 2, total);
      const sideOff = drivingSide(line, s.lon, s.lat) * trackOffset(zoom, s.lat, line.mode);
      for (let k = 0; k < spec.cars; k++) {
        const fd = head - k * (carLen + gap), bd = fd - carLen;
        const Fg = along(fd), Bg = along(bd);
        const F = toLocal(...Fg), B = toLocal(...Bg);
        // altitude de la voie sous chaque bout de voiture (souterrain, viaduc, rampes),
        // posée sur le relief de la carte (collines, vallées)
        const zAt = (g) => {
          if (this.trackAt) { const t = this.trackAt(line.id, g[0], g[1]); return shownZ(t.z, vz) + t.base * E; }
          return this.elevAt ? shownZ(this.elevAt(line.id, g[0], g[1]), vz) : 0;
        };
        const zF = zAt(Fg), zB = zAt(Bg);
        // chaque sens sur sa voie (voies dessinées en parallèle, cf. tracks.js)
        { const dx = F[0] - B[0], dy = F[1] - B[1], n = Math.hypot(dx, dy) || 1, off = sideOff;
          const rx = (dy / n) * off, ry = (-dx / n) * off;
          F[0] += rx; F[1] += ry; B[0] += rx; B[1] += ry; }
        const angle = Math.atan2(F[1] - B[1], F[0] - B[0]) - Math.PI / 2; // y local = avant
        const isHead = k === 0, isTail = k === spec.cars - 1;
        const type = isHead || isTail ? 'cab' : 'mid';
        const rot = isTail ? angle + Math.PI : angle; // la cabine de queue regarde vers l'arrière
        p.set((F[0] + B[0]) / 2, (F[1] + B[1]) / 2, (zF + zB) / 2);
        q.setFromAxisAngle(zAxis, rot);
        // inclinaison dans les rampes (la cabine de queue regarde vers l'arrière)
        const slope = Math.atan2(zF - zB, Math.hypot(F[0] - B[0], F[1] - B[1]) || 1);
        if (Math.abs(slope) > 1e-3) q.multiply(qx.setFromAxisAngle(xAxis, isTail ? -slope : slope));
        sc.set(uw, ul, uh);
        mat.compose(p, q, sc);
        const i = cnt[type]++;
        if (i >= MAX) continue;
        M[type].paint.setMatrixAt(i, mat);
        M[type].paint.setColorAt(i, color);
        M[type].fixed.setMatrixAt(i, mat);
        if (isHead) M.head.setMatrixAt(cnt.head++, mat);
        if (isTail) M.tail.setMatrixAt(cnt.tail++, mat);
      }
    }
    for (const [mode, M] of Object.entries(this.meshes)) {
      const cnt = counts[mode] || { cab: 0, mid: 0, head: 0, tail: 0 };
      for (const type of ['cab', 'mid']) {
        for (const x of [M[type].paint, M[type].fixed]) { x.count = Math.min(MAX, cnt[type]); x.instanceMatrix.needsUpdate = true; }
        M[type].paint.instanceColor.needsUpdate = true;
      }
      M.head.count = cnt.head; M.head.instanceMatrix.needsUpdate = true;
      M.tail.count = cnt.tail; M.tail.instanceMatrix.needsUpdate = true;
    }
    this.map.triggerRepaint();
  }

  render(gl, matrix, opts) {
    if (!this.origin || !this.visible) return;
    let m = new THREE.Matrix4().fromArray(matrix);
    // MapLibre place son plan lointain juste derrière le sol (1 % en vue de dessus) : tout ce
    // qui est sous terre serait coupé et les rames souterraines disparaîtraient en 2D. On
    // recule ce plan pour les rames et les voies en relief (même image, profondeur étendue).
    if (opts?.projectionMatrix && opts.farZ && opts.nearZ) {
      const P = new THREE.Matrix4().fromArray(opts.projectionMatrix);
      const n = opts.nearZ, f = opts.farZ * 4;
      const P2 = P.clone();
      P2.elements[10] = -(f + n) / (f - n);
      P2.elements[14] = (-2 * f * n) / (f - n);
      m = P2.multiply(P.clone().invert()).multiply(m);
    }
    // relief : la carte place le sol du centre de l'écran à l'altitude 0
    const ref = this.groundRef ? this.groundRef() : 0;
    const l = new THREE.Matrix4().makeTranslation(this.origin.x, this.origin.y, this.origin.z - ref * this.scale)
      .scale(new THREE.Vector3(this.scale, -this.scale, this.scale));
    this.camera.projectionMatrix = m.multiply(l);
    this.renderer.resetState();
    // Les rames passent souvent sous les bâtiments (souterrain) : rames et voies en
    // relief sont dessinées par-dessus la carte (vue « en transparence »), en gardant
    // la profondeur entre elles : une ligne passe au-dessus ou au-dessous d'une autre.
    this.renderer.clearDepth();
    this.renderer.render(this.scene, this.camera);
  }
}

// ---------------------------------------------------------------- utilitaires géographiques
export function offset(p, bearingDeg, dist) {
  const b = rad(bearingDeg);
  return [p[0] + (Math.sin(b) * dist) / (M_LAT * Math.cos(rad(p[1]))), p[1] + (Math.cos(b) * dist) / M_LAT];
}
export function bearing(a, b) {
  const k = Math.cos(rad((a[1] + b[1]) / 2));
  return (Math.atan2((b[0] - a[0]) * k, b[1] - a[1]) * 180) / Math.PI;
}

/** Empreinte au sol d'une rame (pour le clic), en coordonnées géographiques. */
export function footprint(s, line, zoom) {
  const spec = SPECS[line.mode];
  const { w: uw, l: ul } = exaggeration(zoom);
  const total = (spec.cars * spec.len + (spec.cars - 1) * spec.gap) * ul;
  const w = spec.halfW * uw * 1.3;
  const path = s.track?.path || s.path || null;
  let F, B;
  if (path) {
    const d = (s.track?.off || 0) + s.f * s.path.length;
    const at = (x) => { const c = Math.max(0, Math.min(path.length, x)); const r = path.at(c); return offset([r.lon, r.lat], r.bearing, x - c); };
    const h = clampHead(path, d + total / 2, total);
    F = at(h); B = at(h - total);
  } else {
    F = offset([s.lon, s.lat], s.bearing || 0, total / 2); B = offset([s.lon, s.lat], s.bearing || 0, -total / 2);
  }
  const brg = bearing(B, F);
  const off = drivingSide(line, s.lon, s.lat) * trackOffset(zoom, s.lat, line.mode); // même voie que la rame
  F = offset(F, brg + 90, off); B = offset(B, brg + 90, off);
  return [offset(B, brg - 90, w), offset(B, brg + 90, w), offset(F, brg + 90, w), offset(F, brg - 90, w), offset(B, brg - 90, w)];
}
