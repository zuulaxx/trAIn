/**
 * Place des stations 3D parmi leurs voisines (sans dépendance au navigateur : testé dans
 * test/station-fit.test.mjs).
 *
 * Les maquettes sont élargies (facteur uw, jusqu'à ×8 en vue éloignée) pour rester
 * lisibles. Dans un pôle comme Châtelet - Les Halles, où plusieurs lignes ont leurs quais
 * côte à côte et d'autres passent au-dessus, des stations élargies sans précaution se
 * chevauchent. Pour chaque station, on relève donc les voies des autres lignes autour
 * d'elle (`neighbours`), puis on ajuste sa forme (`fit`) :
 *  - voies communes ou très proches (RER B et D à Châtelet et Gare du Nord…) : une
 *    seule station, qui englobe toutes leurs voies ;
 *  - ligne parallèle au même niveau : chaque station s'arrête à mi-distance des deux
 *    voies (quai rétréci de ce côté, voûte asymétrique) ;
 *  - ligne qui passe au-dessus (ou sol au-dessus d'une station peu profonde) : voûte
 *    abaissée pour passer dessous, ou supprimée s'il n'y a pas la place.
 */

const M = 111320; // m par degré de latitude
const CELL = 0.002;

/** Index des tronçons de toutes les lignes (avec altitude), par maille. */
export function segmentGrid(net) {
  const g = new Map();
  for (const line of net.lineList) {
    for (const { pts, z } of net.lineGeometries3(line.id)) {
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const seg = { line: line.id, a, b, za: z ? z[i] : 0, zb: z ? z[i + 1] : 0 };
        const x0 = Math.floor(Math.min(a[0], b[0]) / CELL), x1 = Math.floor(Math.max(a[0], b[0]) / CELL);
        const y0 = Math.floor(Math.min(a[1], b[1]) / CELL), y1 = Math.floor(Math.max(a[1], b[1]) / CELL);
        for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
          const k = x * 100000 + y;
          if (!g.has(k)) g.set(k, []);
          g.get(k).push(seg);
        }
      }
    }
  }
  return g;
}

/**
 * Voies des autres lignes autour d'un arrêt, dans le repère de la station :
 * s (m le long de la voie, 0 = début du chemin), lat (m, signé : + à gauche… comme la
 * normale de stations3d.js), dz (m, altitude de l'autre voie − altitude de cette voie),
 * par (voie parallèle), line.
 * @param stop { line, pts, cum, s0, len }
 * @param zAt (lon, lat) → altitude de la voie de l'arrêt
 */
export function neighbours(grid, stop, zAt, reach = 90) {
  const { pts, cum } = stop;
  const ref = pts[0], kx = Math.cos((ref[1] * Math.PI) / 180) * M;
  const xy = (p) => [(p[0] - ref[0]) * kx, (p[1] - ref[1]) * M];
  const P = pts.map(xy);
  // portion du chemin utile : autour du point d'arrêt
  const span = Math.max(250, stop.len * 2.5);
  const lo = stop.s0 - span, hi = stop.s0 + span;
  const cells = new Set();
  for (let i = 0; i < pts.length; i++) {
    if (cum[i] < lo - 50 || cum[i] > hi + 50) continue;
    const cx = Math.floor(pts[i][0] / CELL), cy = Math.floor(pts[i][1] / CELL);
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) cells.add(x * 100000 + y);
  }
  const segs = new Set();
  for (const k of cells) for (const s of grid.get(k) || []) if (s.line !== stop.line.id) segs.add(s);
  const out = [];
  const zCache = new Map();
  const zSelf = (s) => {
    const key = Math.round(s / 10);
    if (!zCache.has(key)) { const q = pointAt(pts, cum, key * 10); zCache.set(key, zAt(q[0], q[1])); }
    return zCache.get(key);
  };
  for (const sg of segs) {
    const A = xy(sg.a), B = xy(sg.b);
    const L = Math.hypot(B[0] - A[0], B[1] - A[1]);
    if (!L) continue;
    const n = Math.max(1, Math.ceil(L / 5));
    const dir = [(B[0] - A[0]) / L, (B[1] - A[1]) / L];
    for (let k = 0; k <= n; k++) {
      const t = k / n, q = [A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t];
      const pr = projectXY(P, cum, q);
      if (!pr || pr.s < lo || pr.s > hi || Math.abs(pr.lat) > reach || pr.end) continue;
      const z2 = sg.za + (sg.zb - sg.za) * t;
      const par = Math.abs(dir[0] * pr.t[0] + dir[1] * pr.t[1]) > 0.87; // < 30°
      out.push({ s: pr.s, lat: pr.lat, dz: z2 - zSelf(pr.s), par, line: sg.line });
    }
  }
  return out;
}

/**
 * Forme d'une station parmi ses voisines, pour la portion [sa, sb] et les dimensions
 * voulues (m, déjà élargies) : m0 (bord des quais côté voie), m1 (bord extérieur des
 * quais), mw (paroi), vault et h (hauteurs de voûte et de quai, unités uw).
 *
 * - Lignes « réunies » : parallèles, au même niveau, et si proches que leurs voies
 *   élargies se touchent (moins de 2 × m0) : une seule salle pour toutes, élargie pour
 *   englober leurs voies (RER B et D, ou A et B/D à Châtelet en vue éloignée).
 * - Autres lignes parallèles au même niveau : la station s'arrête à mi-distance.
 * - Lignes au-dessus (et sol pour une station peu profonde) : voûte abaissée.
 *
 * Renvoie { merged: [lignes], side: { '-1': { m0, m1, mw, limited }, '1': {…} }, vault }.
 */
export function fit(nb, sa, sb, d, z, uw, vz, uh = uw) {
  const inRange = nb.filter((e) => e.s >= sa - 5 && e.s <= sb + 5);
  const bins = Math.max(1, Math.round((sb - sa) / 10));
  const bin = (s) => Math.min(bins - 1, Math.max(0, Math.floor(((s - sa) / (sb - sa || 1)) * bins)));
  // lignes parallèles au même niveau : couverture du quai et écart latéral médian
  const byLine = new Map();
  for (const e of inRange) {
    if (!e.par || Math.abs(e.dz) > 4) continue; // même niveau, à un pont ou une trémie près
    if (!byLine.has(e.line)) byLine.set(e.line, { bins: new Set(), lats: [] });
    const o = byLine.get(e.line);
    o.bins.add(bin(e.s));
    o.lats.push(e.lat);
  }
  const merged = [], mergedLat = new Map();
  for (const [l, o] of byLine) {
    if (o.bins.size < bins * 0.4) continue;
    // l'écart entre les voies varie le long du quai : réunies si leurs voies élargies se
    // touchent sur une partie du quai (1er décile), salle assez large pour l'écart courant
    const abs = o.lats.map(Math.abs).sort((x, y) => x - y);
    const near = abs[Math.floor(abs.length * 0.1)], far = abs[Math.floor(abs.length * 0.75)];
    if (near < 2 * d.m0) { merged.push(l); mergedLat.set(l, Math.sign(median(o.lats)) * far); }
  }
  const side = {};
  for (const sgn of [-1, 1]) {
    // la salle englobe les voies des lignes réunies de ce côté
    let reach = 0;
    for (const lat of mergedLat.values()) if (Math.sign(lat) === sgn) reach = Math.max(reach, Math.abs(lat));
    const m0 = d.m0 + reach;
    // voie parallèle la plus proche de ce côté, au même niveau (hors lignes réunies)
    let clear = Infinity;
    for (const e of inRange) {
      if (!e.par || Math.abs(e.dz) > 6 || mergedLat.has(e.line) || Math.sign(e.lat) !== sgn) continue;
      clear = Math.min(clear, Math.abs(e.lat));
    }
    const want = m0 + (d.mw - d.m0);
    const lim = clear / 2; // mi-distance entre les deux voies
    const mw = Math.max(m0, Math.min(want, lim));
    const m1 = Math.max(m0, Math.min(m0 + (d.m1 - d.m0), mw - 0.35 * uw));
    side[sgn] = { m0, m1, mw, limited: lim < want };
  }
  // hauteur libre : voie d'une autre ligne au-dessus (avec la largeur de sa propre
  // station ou de ses rames élargies), et sol au-dessus d'une station peu profonde
  let cap = d.vault;
  if (z < 0) cap = Math.min(cap, (-z * vz) / uh - 0.3);
  const margin = d.mw; // demi-largeur d'une station voisine (ordre de grandeur)
  for (const e of nb) {
    if (e.dz <= 1 || mergedLat.has(e.line)) continue;
    if (e.s < sa - margin || e.s > sb + margin) continue;
    if (Math.abs(e.lat) > side[Math.sign(e.lat) || 1].mw + margin) continue;
    cap = Math.min(cap, (e.dz * vz) / uh - 1);
  }
  return { merged, side, vault: cap };
}

function median(a) { const b = [...a].sort((x, y) => x - y); return b[b.length >> 1]; }

/** Projection d'un point (repère local, m) sur une polyligne : s, lat signé, tangente. */
function projectXY(P, cum, q) {
  let best = null;
  for (let i = 0; i < P.length - 1; i++) {
    const a = P[i], b = P[i + 1];
    const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy;
    if (!L2) continue;
    const tt = ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / L2;
    const t = Math.max(0, Math.min(1, tt));
    const px = a[0] + dx * t, py = a[1] + dy * t;
    const d2 = (q[0] - px) ** 2 + (q[1] - py) ** 2;
    if (!best || d2 < best.d2) {
      const L = Math.sqrt(L2), tx = dx / L, ty = dy / L;
      // normale (t.y, -t.x), comme stations3d.js : n = [t[1], -t[0]]
      const lat = (q[0] - px) * ty + (q[1] - py) * -tx;
      best = { d2, s: cum[i] + L * t, lat, t: [tx, ty], end: (i === 0 && tt < 0) || (i === P.length - 2 && tt > 1) };
    }
  }
  return best;
}

function pointAt(pts, cum, s) {
  const n = pts.length;
  if (s <= 0) return pts[0];
  if (s >= cum[n - 1]) return pts[n - 1];
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= s) lo = m; else hi = m; }
  const t = (s - cum[lo]) / (cum[hi] - cum[lo] || 1);
  return [pts[lo][0] + (pts[hi][0] - pts[lo][0]) * t, pts[lo][1] + (pts[hi][1] - pts[lo][1]) * t];
}
