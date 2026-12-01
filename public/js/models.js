/**
 * Maquettes 3D des trains, construites en polygones extrudés (fill-extrusion).
 *
 * Chaque rame est formée de plusieurs voitures (caisse aux couleurs de la ligne,
 * bandeau vitré sombre, toit) qui suivent la courbure de la voie. La voiture de
 * tête a un nez profilé qui indique le sens de marche. Les dimensions sont
 * volontairement exagérées et grandissent quand on dézoome, pour rester visibles.
 */

const M_LAT = 111320;
const rad = (d) => (d * Math.PI) / 180;

// Gabarits (mètres, à l'échelle 1 = zoom 17) — volontairement exagérés
const SPECS = {
  metro: { cars: 3, len: 20, gap: 2, width: 11, h: [4.5, 8, 9.5] },
  rer: { cars: 4, len: 20, gap: 2, width: 13, h: [5.5, 9.5, 11] },
  train: { cars: 4, len: 20, gap: 2, width: 13, h: [5.5, 9.5, 11] },
};

export function modelScale(zoom) {
  return Math.min(14, Math.max(1, Math.pow(2, 17 - zoom)));
}

function offset(p, bearingDeg, dist) {
  const b = rad(bearingDeg);
  return [
    p[0] + (Math.sin(b) * dist) / (M_LAT * Math.cos(rad(p[1]))),
    p[1] + (Math.cos(b) * dist) / M_LAT,
  ];
}

function bearingOf(a, b) {
  const k = Math.cos(rad((a[1] + b[1]) / 2));
  return (Math.atan2((b[0] - a[0]) * k, b[1] - a[1]) * 180) / Math.PI;
}

/** Point à la distance d sur le chemin, prolongé en ligne droite au-delà des extrémités. */
function along(path, d, fallback) {
  if (!path) return offset(fallback.pt, fallback.bearing, d - fallback.d0);
  if (d >= 0 && d <= path.length) { const p = path.at(d); return [p.lon, p.lat]; }
  const n = path.pts.length;
  if (d < 0) {
    const b = bearingOf(path.pts[0], path.pts[Math.min(1, n - 1)]);
    return offset(path.pts[0], b, d);
  }
  const b = bearingOf(path.pts[Math.max(0, n - 2)], path.pts[n - 1]);
  return offset(path.pts[n - 1], b, d - path.length);
}

function lighten(hex, k) {
  const n = parseInt(hex.slice(1), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(v + (255 - v) * k));
  return '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
}

/** Rectangle (ou nez profilé) entre deux points, de demi-largeur w. */
function carPolygon(back, front, w, nose) {
  const b = bearingOf(back, front);
  const bl = offset(back, b - 90, w), br = offset(back, b + 90, w);
  if (!nose) {
    const fl = offset(front, b - 90, w), fr = offset(front, b + 90, w);
    return [bl, br, fr, fl, bl];
  }
  // nez : les angles avant reculent, la pointe est au centre
  const lenM = nose;
  const fBase = offset(front, b, -lenM);
  const fl = offset(fBase, b - 90, w), fr = offset(fBase, b + 90, w);
  const tipL = offset(front, b - 90, w * 0.45), tipR = offset(front, b + 90, w * 0.45);
  return [bl, br, fr, tipR, tipL, fl, bl];
}

/**
 * Polygones d'une rame.
 * @param {object} v   position calculée (LiveState.state) : kind, path, f, lon, lat, bearing
 * @param {object} line ligne (mode, color)
 * @param {number} zoom
 * @param {object} props propriétés communes (id, line…)
 * @param {boolean} selected
 */
export function trainFeatures(v, line, zoom, props, selected) {
  const spec = SPECS[line.mode] || SPECS.metro;
  const s = modelScale(zoom);
  const len = spec.len * s, gap = spec.gap * s, w = (spec.width * s) / 2;
  const total = spec.cars * len + (spec.cars - 1) * gap;
  const path = v.kind === 'moving' && v.path ? v.path : null;
  // position de la tête : le train est centré sur sa position calculée
  const dCenter = path ? v.f * path.length : 0;
  const fallback = { pt: [v.lon, v.lat], bearing: v.bearing || 0, d0: 0 };
  const dHead = dCenter + total / 2;
  const h = spec.h.map((x) => x * s);
  const body = line.color;
  const roof = selected ? '#0b1f3a' : lighten(line.color, 0.25);
  const glass = '#16202c';
  const out = [];
  // socle blanc, plus large, pour détacher la rame du tracé de la ligne
  {
    const front = along(path, dHead + 2 * s, fallback);
    const back = along(path, dHead - total - 2 * s, fallback);
    out.push({ type: 'Feature', properties: { ...props, c: '#ffffff', b: 0, t: 0.8 * s }, geometry: { type: 'Polygon', coordinates: [carPolygon(back, front, w * 1.45, 0)] } });
  }
  for (let k = 0; k < spec.cars; k++) {
    const front = along(path, dHead - k * (len + gap), fallback);
    const back = along(path, dHead - k * (len + gap) - len, fallback);
    const nose = k === 0 ? Math.min(len * 0.3, 7 * s) : 0;
    const outer = carPolygon(back, front, w, nose);
    // bandeau vitré légèrement en retrait
    const bIn = along(path, dHead - k * (len + gap) - len + len * 0.04, fallback);
    const fIn = along(path, dHead - k * (len + gap) - len * 0.04, fallback);
    const inner = carPolygon(bIn, fIn, w * 0.9, nose ? nose * 0.9 : 0);
    out.push(
      { type: 'Feature', properties: { ...props, c: body, b: 0.8 * s, t: h[0] }, geometry: { type: 'Polygon', coordinates: [outer] } },
      { type: 'Feature', properties: { ...props, c: glass, b: h[0], t: h[1] }, geometry: { type: 'Polygon', coordinates: [inner] } },
      { type: 'Feature', properties: { ...props, c: roof, b: h[1], t: h[2] }, geometry: { type: 'Polygon', coordinates: [outer] } },
    );
  }
  return out;
}
