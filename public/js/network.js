/**
 * Réseau statique : lignes, gares, missions et géométrie des tracés.
 * Fonctionne dans le navigateur et dans Node (tests).
 */

const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
const M_DEG = (R * Math.PI) / 180; // mètres par degré de latitude
const Z_CELL = 0.002; // maille de l'index des altitudes (≈ 150-220 m)

export function distance(a, b) {
  const dLat = rad(b[1] - a[1]);
  const x = rad(b[0] - a[0]) * Math.cos(rad((a[1] + b[1]) / 2));
  return Math.sqrt(x * x + dLat * dLat) * R;
}

export function bearing(a, b) {
  const y = Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1]));
  const x = Math.cos(rad(a[1])) * Math.sin(rad(b[1])) - Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function decodePolyline(str) {
  const pts = [];
  let i = 0, lat = 0, lon = 0;
  const next = () => {
    let r = 0, s = 0, b;
    do { b = str.charCodeAt(i++) - 63; r |= (b & 0x1f) << s; s += 5; } while (b >= 0x20);
    return r & 1 ? ~(r >> 1) : r >> 1;
  };
  while (i < str.length) {
    lat += next(); lon += next();
    pts.push([lon / 1e5, lat / 1e5]);
  }
  return pts;
}

/** Polyligne avec distances cumulées, permettant l'interpolation. */
export class Path {
  constructor(pts) {
    this.pts = pts;
    this.cum = [0];
    for (let i = 1; i < pts.length; i++) this.cum.push(this.cum[i - 1] + distance(pts[i - 1], pts[i]));
    this.length = this.cum[this.cum.length - 1];
  }
  /** Point et cap à la distance d (mètres depuis le début). */
  at(d) {
    const { pts, cum } = this;
    if (pts.length === 1) return { lon: pts[0][0], lat: pts[0][1], bearing: 0 };
    d = Math.max(0, Math.min(this.length, d));
    let lo = 0, hi = cum.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= d) lo = m; else hi = m; }
    const seg = cum[hi] - cum[lo] || 1;
    const t = (d - cum[lo]) / seg;
    const a = pts[lo], b = pts[hi];
    return { lon: a[0] + (b[0] - a[0]) * t, lat: a[1] + (b[1] - a[1]) * t, bearing: bearing(a, b) };
  }
  /** Sous-partie entre deux distances. */
  slice(d0, d1) {
    const { pts, cum } = this;
    const out = [];
    const p0 = this.at(d0); out.push([p0.lon, p0.lat]);
    for (let i = 0; i < pts.length; i++) if (cum[i] > d0 && cum[i] < d1) out.push(pts[i]);
    const p1 = this.at(d1); out.push([p1.lon, p1.lat]);
    return new Path(out);
  }
}

/**
 * Voie d'une rame : tronçon en cours prolongé par le tronçon précédent et le suivant.
 * Une rame (surtout agrandie en vue rapprochée) dépasse souvent du tronçon où se trouve
 * sa tête : ses voitures doivent suivre la voie réelle, pas une ligne droite.
 * @param {Path[]} seq  tronçons successifs de la course
 * @param {Path} cur    tronçon en cours (élément de seq)
 * @returns {{ path: Path, off: number } | null}  off : début du tronçon en cours sur `path`
 */
export function trackAround(seq, cur, cache) {
  const i = seq.indexOf(cur);
  if (i < 0) return null;
  if (cache?.has(cur)) return cache.get(cur);
  const prev = seq[i - 1] || null, next = seq[i + 1] || null;
  const pts = [];
  const push = (arr) => { for (const q of arr) { const l = pts[pts.length - 1]; if (!l || l[0] !== q[0] || l[1] !== q[1]) pts.push(q); } };
  if (prev) push(prev.pts);
  const startIdx = Math.max(0, pts.length - 1);
  push(cur.pts);
  if (next) push(next.pts);
  const path = new Path(pts);
  const res = { path, off: prev ? path.cum[startIdx] : 0 };
  cache?.set(cur, res);
  return res;
}

// Noms utilisés sur les plans officiels IDFM quand ils diffèrent du GTFS (recherche)
const ALIASES = {
  'Gare Montparnasse': ['Montparnasse Bienvenüe', 'Montparnasse'],
  'Pointe du Lac': ['Créteil - Pointe du Lac'],
  'Neuilly - Porte Maillot': ['Porte Maillot'],
  'Gare Saint-Lazare': ['Saint-Lazare'],
  'Haussmann Saint-Lazare': ['Saint-Lazare'],
  'Bibliothèque François Mitterrand': ['BnF', 'Bibliothèque Fr. Mitterrand'],
  'Avenue du Président Kennedy Maison de Radio France': ['Radio France', 'Avenue du Président Kennedy'],
  'Charles de Gaulle - Étoile': ['Étoile', 'Arc de Triomphe'],
  'Gare du Nord': ['Magenta'],
  'Gare de l\'Est': ['Magenta'],
};

export const normalize = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[-'’]/g, ' ').replace(/\s+/g, ' ').trim();

export class Network {
  constructor(data) {
    this.data = data;
    this.lines = data.lines;
    this.stations = data.stations;
    this.siri = data.siri;
    this.lineList = Object.values(data.lines).sort((a, b) => a.order - b.order);
    this.patterns = data.patterns.map((p, idx) => {
      const pos = new Map();
      p.st.forEach((s, i) => { if (!pos.has(s)) pos.set(s, i); });
      return { ...p, idx, pos };
    });
    this.byLine = {};
    for (const p of this.patterns) (this.byLine[p.line] ||= []).push(p);
    this._shapes = new Map();
    this._seg = new Map();
    for (const [id, s] of Object.entries(this.stations)) {
      s.id = id; s.key = normalize(s.name);
      s.aliases = (ALIASES[s.name] || []).map(normalize);
    }
  }

  shape(idx) {
    let s = this._shapes.get(idx);
    if (!s) { s = new Path(decodePolyline(this.data.shapes[idx])); this._shapes.set(idx, s); }
    return s;
  }

  stationPt(id) { const s = this.stations[id]; return [s.lon, s.lat]; }

  /**
   * Géométrie d'une mission entre les gares d'indice i et j, tronçon par tronçon :
   * tracé GTFS validé, ou tracé corrigé à partir du référentiel officiel IDFM.
   */
  legPoints(p, k) {
    // tracé propre au tronçon ; indice négatif : même tracé parcouru en sens inverse
    // (les deux sens d'un tronçon partagent une seule géométrie, celle de la ligne dessinée)
    if (p.fix && p.fix[k] != null) {
      const f = p.fix[k];
      if (f >= 0) return this.shape(f).pts;
      const key = 'r' + f;
      if (!this._rev) this._rev = new Map();
      if (!this._rev.has(key)) this._rev.set(key, [...this.shape(-f - 1).pts].reverse());
      return this._rev.get(key);
    }
    if (p.sh >= 0 && p.off && p.off[k + 1] > p.off[k]) return this.shape(p.sh).slice(p.off[k], p.off[k + 1]).pts;
    return [this.stationPt(p.st[k]), this.stationPt(p.st[k + 1])];
  }

  patternPath(p, i, j) {
    const pts = [];
    for (let k = i; k < j; k++) {
      const leg = this.legPoints(p, k);
      for (const q of leg) {
        const last = pts[pts.length - 1];
        if (!last || last[0] !== q[0] || last[1] !== q[1]) pts.push(q);
      }
    }
    return new Path(pts.length ? pts : [this.stationPt(p.st[i])]);
  }

  /**
   * Tracés à dessiner pour une ligne (sans doublons) : portions validées des
   * tracés GTFS (fusionnées) et tracés corrigés.
   */
  lineGeometries(line) {
    // Tracé officiel IDFM de la ligne + tronçons sur voies partagées
    if (this.data.ref?.[line]) {
      // polyligne encodée, ou indice d'un tracé de tronçon (géométrie suivie par les trains)
      return [...this.data.ref[line], ...(this.data.extra?.[line] || [])].map((x) => (typeof x === 'number' ? this.shape(x).pts : decodePolyline(x)));
    }
    return this.lineGeometriesFromPatterns(line);
  }

  /** Altitude (m, par rapport au sol) de chaque sommet d'un tracé, ou null s'il reste au sol. */
  shapeZ(idx) {
    const e = this.data.elev?.[idx];
    return e ? e.map((v) => v / 2) : null;
  }

  /** Tracés dessinés d'une ligne avec l'altitude de chaque sommet (z = null : au sol). */
  lineGeometries3(line) {
    const ref = this.data.ref?.[line];
    if (!ref) return this.lineGeometriesFromPatterns(line).map((pts) => ({ pts, z: null }));
    return [
      ...ref.map((x) => (typeof x === 'number' ? { pts: this.shape(x).pts, z: this.shapeZ(x) } : { pts: decodePolyline(x), z: null })),
      ...(this.data.extra?.[line] || []).map((x) => ({ pts: decodePolyline(x), z: null })),
    ];
  }

  /**
   * Altitude de la voie d'une ligne en un point (m ; < 0 sous terre), d'après le tracé
   * le plus proche (≤ 30 m). Les rames y sont posées, en souterrain comme sur viaduc.
   */
  elevAt(line, lon, lat) {
    this._zIdx ||= new Map();
    let g = this._zIdx.get(line);
    if (!g) {
      g = new Map();
      for (const { pts, z } of this.lineGeometries3(line)) {
        for (let i = 0; i < pts.length - 1; i++) {
          const a = pts[i], b = pts[i + 1], za = z ? z[i] : 0, zb = z ? z[i + 1] : 0;
          const x0 = Math.floor(Math.min(a[0], b[0]) / Z_CELL), x1 = Math.floor(Math.max(a[0], b[0]) / Z_CELL);
          const y0 = Math.floor(Math.min(a[1], b[1]) / Z_CELL), y1 = Math.floor(Math.max(a[1], b[1]) / Z_CELL);
          for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
            const k = x * 100000 + y;
            if (!g.has(k)) g.set(k, []);
            g.get(k).push([a, b, za, zb]);
          }
        }
      }
      this._zIdx.set(line, g);
    }
    const cx = Math.floor(lon / Z_CELL), cy = Math.floor(lat / Z_CELL), kx = Math.cos(rad(lat));
    let best = 30 * 30, z = 0;
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) {
      for (const [a, b, za, zb] of g.get(x * 100000 + y) || []) {
        const ax = (a[0] - lon) * kx * M_DEG, ay = (a[1] - lat) * M_DEG, bx = (b[0] - lon) * kx * M_DEG, by = (b[1] - lat) * M_DEG;
        const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
        const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
        const px = ax + dx * t, py = ay + dy * t, d = px * px + py * py;
        if (d < best) { best = d; z = za + (zb - za) * t; }
      }
    }
    return z;
  }

  lineGeometriesFromPatterns(line) {
    const ranges = new Map();
    const fixes = new Set();
    for (const p of this.byLine[line] || []) {
      for (let k = 0; k < p.st.length - 1; k++) {
        if (p.fix && p.fix[k] != null) { fixes.add(p.fix[k]); continue; }
        if (p.sh >= 0 && p.off && p.off[k + 1] > p.off[k]) {
          if (!ranges.has(p.sh)) ranges.set(p.sh, []);
          ranges.get(p.sh).push([p.off[k], p.off[k + 1]]);
        }
      }
    }
    const out = [];
    for (const [sh, rs] of ranges) {
      rs.sort((a, b) => a[0] - b[0]);
      let cur = null;
      for (const r of rs) {
        if (cur && r[0] <= cur[1] + 1) cur[1] = Math.max(cur[1], r[1]);
        else { if (cur) out.push(this.shape(sh).slice(cur[0], cur[1]).pts); cur = [...r]; }
      }
      if (cur) out.push(this.shape(sh).slice(cur[0], cur[1]).pts);
    }
    for (const f of fixes) out.push(this.shape(f >= 0 ? f : -f - 1).pts);
    return out;
  }

  /**
   * Trouve comment aller de la gare a à la gare b sur une ligne
   * (mission où a précède b, avec le moins de gares intermédiaires).
   */
  segment(line, a, b) {
    const key = line + a + '>' + b;
    if (this._seg.has(key)) return this._seg.get(key);
    let best = null;
    for (const p of this.byLine[line] || []) {
      const i = p.pos.get(a);
      if (i === undefined) continue;
      let j = -1;
      for (let k = i + 1; k < p.st.length; k++) if (p.st[k] === b) { j = k; break; }
      if (j < 0) continue;
      const gap = j - i;
      if (!best || gap < best.gap || (gap === best.gap && p.n > best.p.n)) best = { p, i, j, gap };
    }
    const res = best ? { p: best.p, i: best.i, j: best.j, run: best.p.run.slice(best.i, best.j).reduce((x, y) => x + y, 0) } : null;
    this._seg.set(key, res);
    return res;
  }

  /** Mission qui contient la suite de gares (dans l'ordre), la plus fréquente. */
  bestPattern(line, seq, dir = null) {
    let best = null;
    for (const p of this.byLine[line] || []) {
      if (dir != null && p.dir !== dir) continue;
      let k = 0, i0 = -1, last = -1;
      for (let i = 0; i < p.st.length && k < seq.length; i++) {
        if (p.st[i] === seq[k]) { if (k === 0) i0 = i; k++; last = i; }
      }
      if (k === 0) continue;
      // score : nombre de gares retrouvées, puis terminus identique, puis fréquence
      const score = k * 1000 + (k === seq.length && last === p.st.length - 1 ? 500 : 0) + Math.min(p.n, 499);
      if (!best || score > best.score) best = { p, i0, score, k };
    }
    return best;
  }

  /** Nom lisible d'une ligne (« Métro 1 », « RER A », « Ligne H »). */
  lineLabel(id) {
    const l = this.lines[id];
    if (!l) return id;
    return l.mode === 'metro' ? `Métro ${l.name}` : l.mode === 'rer' ? `RER ${l.name}` : `Ligne ${l.name}`;
  }

  /** Recherche gares et lignes. */
  search(q, limit = 12) {
    const n = normalize(q);
    if (!n) return [];
    const res = [];
    const lineQ = n.replace(/^(ligne|metro|m|rer|train|transilien)\s*/, '');
    for (const l of this.lineList) {
      const name = normalize(l.name);
      const label = normalize(this.lineLabel(l.id));
      if (name === lineQ || label.startsWith(n) || (n.length > 2 && label.includes(n))) res.push({ type: 'line', id: l.id, score: name === lineQ ? 0 : 1 });
    }
    for (const s of Object.values(this.stations)) {
      let i = s.key.indexOf(n);
      if (i < 0 && s.aliases.some((a) => a.startsWith(n))) i = 0;
      if (i < 0) continue;
      const score = (i === 0 ? 2 : s.key[i - 1] === ' ' ? 3 : 4) + s.key.length / 1000 - s.lines.length / 100;
      res.push({ type: 'station', id: s.id, score });
    }
    res.sort((a, b) => a.score - b.score);
    // dédoublonnage des gares homonymes (même nom, plusieurs zones d'arrêt)
    const seen = new Set();
    return res.filter((r) => {
      const k = r.type === 'line' ? 'l' + r.id : 's' + this.stations[r.id].key;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).slice(0, limit);
  }

  /** Gares de même nom très proches (ex. plusieurs zones d'arrêt pour un même pôle). */
  siblings(stationId) {
    const s = this.stations[stationId];
    return Object.values(this.stations).filter((o) => o.key === s.key && distance([o.lon, o.lat], [s.lon, s.lat]) < 600).map((o) => o.id);
  }
}
