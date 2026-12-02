/**
 * Grandes lignes SNCF au départ ou à l'arrivée de Paris : TGV INOUI, OUIGO,
 * Intercités, TER (Mobigo, Rémi, Nomad, Fluo, TER Hauts-de-France).
 *
 * Comme pour IDFM, la SNCF ne publie pas la position GPS de ses trains : la position
 * est calculée à partir des horaires temps réel (retards annoncés). Entre deux
 * arrêts, le train accélère, roule à vitesse de croisière puis freine ; un TGV
 * roule plus vite sur ligne à grande vitesse que sur ligne classique.
 */
import { Path, decodePolyline, normalize, trackAround, distance, bearing } from './network.js';

export const CATS = {
  inoui: { label: 'TGV INOUI', short: 'TGV', color: '#9B2743', text: '#ffffff' },
  ouigo: { label: 'OUIGO', short: 'OUIGO', color: '#0088CE', text: '#ffffff' },
  lyria: { label: 'TGV Lyria', short: 'Lyria', color: '#B01E36', text: '#ffffff' },
  ice: { label: 'ICE', short: 'ICE', color: '#C8102E', text: '#ffffff' },
  ic: { label: 'Intercités', short: 'IC', color: '#253C83', text: '#ffffff' },
  icn: { label: 'Intercités de nuit', short: 'IC', color: '#1B2550', text: '#ffffff' },
  ter: { label: 'TER', short: 'TER', color: '#5A6B7D', text: '#ffffff' },
};

// Marques régionales des TER (couleurs indicatives)
export const BRANDS = {
  mobigo: { label: 'Mobigo', region: 'Bourgogne-Franche-Comté', color: '#6FAA1E' },
  remi: { label: 'Rémi', region: 'Centre-Val de Loire', color: '#D2004F' },
  nomad: { label: 'Nomad', region: 'Normandie', color: '#C8102E' },
  fluo: { label: 'Fluo', region: 'Grand Est', color: '#E35205' },
  hdf: { label: 'TER Hauts-de-France', region: 'Hauts-de-France', color: '#2457A6' },
};

const PARIS_NAMES = new Set(['87271007', '87113001', '87686006', '87686667', '87547000', '87391003', '87391102', '87384008']);
const HS = new Set(['inoui', 'ouigo', 'lyria', 'ice']);
const M_LAT = 111320;

/** Région (marque TER) d'un train selon sa gare parisienne et sa ligne. */
export function brandOf(tr) {
  const ends = [tr.stops[0]?.st, tr.stops[tr.stops.length - 1]?.st];
  const p = ends.find((u) => PARIS_NAMES.has(u)) || '';
  const code = tr.route?.[0] || '';
  const long = (tr.route?.[1] || '').toUpperCase();
  if (p === '87271007') return 'hdf';
  if (p === '87113001') return 'fluo';
  if (p === '87384008') return 'nomad';
  if (p === '87391003' || p === '87391102') return /GRANVILLE|ARGENTAN/.test(long) ? 'nomad' : 'remi';
  if (p === '87547000') return 'remi';
  if (/^K(2|5)\+/.test(code)) return 'remi';
  return 'mobigo';
}

/**
 * Silhouette 3D d'un train (dessin indicatif) : la composition réelle du jour (modèle,
 * nombre de voitures et de places) n'est pas publiée en données ouvertes et n'est pas
 * affichée ; seul le nombre de rames attelées, connu par les horaires, est montré.
 */
export function stockOf(tr) {
  if (tr.cat === 'inoui' || tr.cat === 'lyria' || tr.cat === 'ice') return 'tgv';
  if (tr.cat === 'ouigo') return /^4/.test(tr.num) ? 'ouigoTc' : 'ouigo';
  if (tr.cat === 'ic') return 'corail';
  if (tr.cat === 'icn') return 'corailN';
  const b = tr.brand, code = tr.route?.[0] || '', long = (tr.route?.[1] || '').toUpperCase();
  if (b === 'nomad') return /\+/.test(code) ? 'omneo' : /GRANVILLE|ARGENTAN/.test(long) ? 'regiolis' : 'regio2n';
  if (b === 'fluo') return 'regiolis';
  if (b === 'mobigo') return /^P(15|25|31)$/.test(code) ? 'regiolis' : 'regio2n';
  if (b === 'remi') return /^P10$/.test(code) ? 'regiolis' : 'regio2n';
  return 'regio2n';
}

/** Couleurs de livrée [principale, secondaire] d'un train. */
export function liveryOf(tr) {
  if (tr.stock === 'ouigo' || tr.stock === 'ouigoTc') return ['#0088CE', '#E5007D'];
  if (tr.cat === 'inoui') return ['#3D3A46', '#A3195B'];
  if (tr.cat === 'lyria') return ['#E8E6E3', '#B01E36'];
  if (tr.cat === 'ice') return ['#F2F2F2', '#C8102E'];
  if (tr.cat === 'ic' || tr.cat === 'icn') return ['#253C83', '#6A8FD4'];
  const c = BRANDS[tr.brand]?.color || '#5A6B7D';
  return [c, shade(c, 0.55)];
}

function shade(hex, k) {
  const n = parseInt(hex.slice(1), 16);
  const f = (x) => Math.round(x * k).toString(16).padStart(2, '0');
  return '#' + f(n >> 16) + f((n >> 8) & 255) + f(n & 255);
}

/** Couleur de pastille d'un train (catégorie, ou marque régionale pour les TER). */
export function colorOf(tr) {
  return tr.cat === 'ter' ? BRANDS[tr.brand]?.color || CATS.ter.color : CATS[tr.cat].color;
}

// ---------------------------------------------------------------- tracés pondérés
/**
 * Polyligne avec une « distance-temps » : un TGV parcourt une LGV environ deux fois
 * plus vite qu'une ligne classique ; la progression en temps se répartit en conséquence.
 */
/**
 * Crochets retirés d'un tracé : segment court (< 400 m) qui part de travers puis revient
 * dans l'axe (raccord du point de la gare au réseau, Paris Gare de Lyon : 30 m vers le
 * sud-est, 110 m vers le nord-est, puis le sud-est). Un train à quai en suivait le dessin et
 * apparaissait plié en équerre. `w` : poids de chaque segment (même indice que son départ).
 */
export function dejog(pts, w) {
  const P = pts.slice(), W = w.slice();
  const ang = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (let i = 1; i + 2 < P.length; i++) {
      const b01 = bearing(P[i - 1], P[i]), b12 = bearing(P[i], P[i + 1]), b23 = bearing(P[i + 1], P[i + 2]);
      if (ang(b01, b23) < 30 && ang(b12, b01) > 45 && ang(b12, b23) > 45 && distance(P[i], P[i + 1]) < 400) {
        P.splice(i, 2); W.splice(i, 2); changed = true;
      }
    }
    if (!changed) break;
  }
  return { pts: P, w: W };
}

/** Poids de chaque segment d'un WPath (lus sur ses distances-temps cumulées). */
function segWeights(P) {
  const w = [];
  for (let i = 1; i < P.pts.length; i++) { const d = P.cum[i] - P.cum[i - 1]; w.push(d > 0 ? (P.wc[i] - P.wc[i - 1]) / d : 1); }
  return w;
}

/**
 * Raccorde un trajet à une voie à quai. Départ (atEnd = false) : de l'arrêt sur la voie
 * (point de la voie le plus proche de la gare) jusqu'à son bout côté trajet, puis le
 * trajet à partir de son point le plus proche de ce bout. Arrivée : l'inverse. Renvoie
 * null si la voie ne rejoint pas le trajet (à plus de 150 m).
 */
export function joinVoie(pts, w, voie, stationPt, atEnd) {
  if (!voie || voie.length < 2 || !stationPt) return null;
  const P = atEnd ? [...pts].reverse() : pts, W = atEnd ? [...w].reverse() : w;
  const cum = [0]; for (let i = 1; i < P.length; i++) cum.push(cum[i - 1] + distance(P[i - 1], P[i]));
  // point du trajet à ≈ 1 km de la gare : la voie s'en approche par son bout « sortie »
  let ai = P.findIndex((_, i) => cum[i] >= Math.min(1000, cum[cum.length - 1]));
  if (ai < 0) ai = P.length - 1;
  const ahead = P[ai];
  const ends = [voie[0], voie[voie.length - 1]];
  const exitFirst = distance(ends[0], ahead) < distance(ends[1], ahead);
  const V = exitFirst ? [...voie].reverse() : voie; // de l'intérieur de la gare vers la sortie
  // arrêt : point de la voie le plus proche de la gare
  let si = 0, sd = Infinity;
  V.forEach((q, i) => { const d = distance(q, stationPt); if (d < sd) { sd = d; si = i; } });
  if (sd > 300) return null;
  const exit = V[V.length - 1];
  // raccord : point du trajet le plus proche de la sortie de la voie, dans les 2 premiers km
  let ji = -1, jd = Infinity;
  for (let i = 0; i < P.length && cum[i] <= 2000; i++) { const d = distance(P[i], exit); if (d < jd) { jd = d; ji = i; } }
  if (ji < 0 || jd > 150) return null;
  const head = V.slice(si);
  const outPts = [...head, ...P.slice(ji + (distance(P[ji], exit) < 1 ? 1 : 0))];
  const outW = [...head.slice(1).map(() => 1), ...(distance(P[ji], exit) < 1 ? [] : [1]), ...W.slice(ji)];
  outW.length = outPts.length - 1;
  for (let i = 0; i < outW.length; i++) if (outW[i] == null) outW[i] = 1;
  return atEnd ? { pts: outPts.reverse(), w: outW.reverse() } : { pts: outPts, w: outW };
}

class WPath extends Path {
  constructor(pts, weights) {
    super(pts);
    this.wc = [0];
    for (let i = 1; i < pts.length; i++) this.wc.push(this.wc[i - 1] + (this.cum[i] - this.cum[i - 1]) * (weights ? weights[i - 1] : 1));
    this.wlen = this.wc[this.wc.length - 1];
  }
  /** Distance réelle (m) correspondant à une fraction de « distance-temps ». */
  dist(f) {
    const W = Math.max(0, Math.min(1, f)) * this.wlen;
    const { wc, cum } = this;
    let lo = 0, hi = wc.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (wc[m] <= W) lo = m; else hi = m; }
    const span = wc[hi] - wc[lo] || 1;
    return cum[lo] + ((W - wc[lo]) / span) * (cum[hi] - cum[lo]);
  }
}

/** Fraction de distance parcourue à l'instant t d'un trajet de durée T (accélération, croisière, freinage). */
export function motion(t, T, ta) {
  if (T <= 0) return 1;
  t = Math.max(0, Math.min(T, t));
  ta = Math.min(ta, T / 3);
  const v = 1 / (T - ta);
  if (t < ta) return (0.5 * v * t * t) / ta;
  if (t > T - ta) return 1 - (0.5 * v * (T - t) * (T - t)) / ta;
  return 0.5 * v * ta + v * (t - ta);
}

// ---------------------------------------------------------------- moteur
/**
 * Heures temps réel cohérentes avec le retard. La SNCF publie souvent un départ « à
 * l'heure » (ou un petit retard) alors que l'arrêt suivant est annoncé en retard de
 * plusieurs minutes : le train était affiché parti à l'heure, roulant au ralenti, donc
 * en avance sur sa position réelle (il est en fait parti en retard).
 *  - un arrêt sans heure estimée garde le retard de l'arrêt précédent ;
 *  - entre deux arrêts, un train ne roule pas beaucoup plus lentement que prévu (5 % du
 *    temps de parcours, 1 min au moins) : le retard supplémentaire est reporté sur le
 *    départ, qui a donc eu lieu plus tard.
 */
export function coherentTimes(stops) {
  let delay = 0;
  for (const s of stops) {
    if (s.rt) delay = Math.max(s.D - s.aD, s.A - s.aA, 0) || 0;
    else if (delay > 0) { s.A = s.aA + delay; s.D = Math.max(s.aD + delay, s.A); }
  }
  for (let k = stops.length - 2; k >= 0; k--) {
    const c = stops[k], n = stops[k + 1];
    if (c.x || n.x) continue;
    const run = n.aA - c.aD;
    if (!(run > 0)) continue;
    const maxRun = run + Math.max(60, run * 0.05);
    if (n.A - c.D > maxRun) c.D = Math.max(c.A, n.A - maxRun);
  }
}

export class Mainline {
  constructor(geo, voies = null) {
    this.geo = geo;
    this.voies = voies || {}; // voies à quai : { uic: { voie: polyligne encodée } } (fix-osm.mjs)
    this._voies = new Map();
    this.stations = {};
    for (const [uic, [name, lon, lat, paris]] of Object.entries(geo.stations)) {
      this.stations[uic] = { id: uic, name, lon, lat, paris: !!paris, key: normalize(name) };
    }
    this._chains = new Map();
    this._paths = new Map();
    this.trains = new Map();
    this.memo = new Map();
    this.src = null;
    this.t = 0;
  }

  chain(i) {
    let c = this._chains.get(i);
    if (!c) { c = decodePolyline(this.geo.chains[i]); this._chains.set(i, c); }
    return c;
  }

  /** Toutes les voies empruntées (pour le dessin) : [{ coords, lgv }]. */
  rails() {
    // voies dessinées sans les crochets retirés des trajets (dejog) : un point retiré au
    // milieu d'une chaîne disparaît, une extrémité retirée est remplacée par le point où le
    // trajet reprend (les chaînes restent raccordées)
    const K = (q) => q[0] + ',' + q[1];
    const repl = new Map(), kept = new Set();
    for (const route of Object.values(this.geo.segs)) {
      if (!Array.isArray(route)) continue;
      const pts = [];
      for (const c of route) {
        let p = this.chain(Math.abs(c) - 1);
        if (c < 0) p = [...p].reverse();
        for (const q of p) { const l = pts[pts.length - 1]; if (!l || l[0] !== q[0] || l[1] !== q[1]) pts.push(q); }
      }
      if (pts.length < 4) { for (const q of pts) kept.add(K(q)); continue; }
      const keep = new Set(dejog(pts, pts.slice(1).map(() => 1)).pts.map(K));
      let next = null;
      for (let i = pts.length - 1; i >= 0; i--) {
        const k = K(pts[i]);
        if (keep.has(k)) { kept.add(k); next = pts[i]; } else if (next && !repl.has(k)) repl.set(k, next);
      }
    }
    return this.geo.chains.map((_, i) => {
      const src = this.chain(i), out = [];
      src.forEach((q, j) => {
        const k = K(q);
        let r = q;
        if (!kept.has(k) && repl.has(k)) { if (j > 0 && j < src.length - 1) return; r = repl.get(k); }
        const l = out[out.length - 1];
        if (!l || l[0] !== r[0] || l[1] !== r[1]) out.push(r);
      });
      return { coords: out, lgv: !!this.geo.lgv[i] };
    }).filter((c) => c.coords.length >= 2);
  }

  stationPt(uic) { const s = this.stations[uic]; return s ? [s.lon, s.lat] : null; }

  /** Polyligne de la voie `q` (« S », « Voie 12 ») de la gare `uic`, ou null. */
  voie(uic, q) {
    if (!q) return null;
    const ref = String(q).toUpperCase().replace(/^VOIE\s*/, '').replace(/\s+/g, '');
    const enc = this.voies[uic]?.[ref];
    if (!enc) return null;
    const k = uic + '|' + ref;
    if (!this._voies.has(k)) this._voies.set(k, decodePolyline(enc));
    return this._voies.get(k);
  }

  /**
   * Trajet entre deux gares, raccordé aux voies à quai annoncées : le train part de sa
   * voie (Paris Bercy voie S, Gare de Lyon voie K…), la suit jusqu'au raccord avec le
   * trajet, et arrive de même sur sa voie. Sans voie connue : le trajet tel quel.
   */
  platformLeg(base, a, qa, b, qb) {
    if (!base || base.pts.length < 2) return base;
    const va = this.voie(a, qa), vb = this.voie(b, qb);
    if (!va && !vb) return base;
    const key = a + '|' + qa + '>' + b + '|' + qb + '|' + base.pts.length + '|' + base.length.toFixed(0);
    this._plat ||= new Map();
    if (this._plat.has(key)) return this._plat.get(key);
    let pts = base.pts, w = segWeights(base);
    if (va) { const r = joinVoie(pts, w, va, this.stationPt(a), false); if (r) ({ pts, w } = r); }
    if (vb) { const r = joinVoie(pts, w, vb, this.stationPt(b), true); if (r) ({ pts, w } = r); }
    const path = new WPath(pts, w);
    path.platform = { a: !!va, b: !!vb };
    this._plat.set(key, path);
    return path;
  }

  /** Tracé entre deux gares consécutives. */
  legPath(a, b, hs) {
    const key = a + '>' + b + (hs ? '' : '~');
    if (this._paths.has(key)) return this._paths.get(key);
    let route = this.geo.segs[key];
    if (route === undefined) route = this.geo.segs[a + '>' + b + (hs ? '~' : '')];
    const pts = [], w = [];
    if (route) {
      for (const c of route) {
        let p = this.chain(Math.abs(c) - 1);
        if (c < 0) p = [...p].reverse();
        const wt = hs ? (this.geo.lgv[Math.abs(c) - 1] ? 1 : 1.9) : 1;
        for (const q of p) {
          const last = pts[pts.length - 1];
          if (last && last[0] === q[0] && last[1] === q[1]) continue;
          if (pts.length) w.push(wt);
          pts.push(q);
        }
      }
    }
    if (pts.length < 2) {
      pts.length = 0; w.length = 0;
      const pa = this.stationPt(a), pb = this.stationPt(b);
      if (pa) pts.push(pa);
      if (pb) { pts.push(pb); if (pa) w.push(1); }
    }
    const dj = pts.length > 3 ? dejog(pts, w) : { pts, w };
    const path = dj.pts.length ? new WPath(dj.pts, dj.w) : null;
    this._paths.set(key, path);
    return path;
  }

  ingest(data) {
    const t0 = data.t;
    this.t = data.t;
    this.src = data.src;
    const next = new Map();
    // Messages voyageurs : motif du retard (cause) ou information
    const sits = (data.situations || []).map(([sev, summary, desc]) => ({ sev, summary, desc, ...classifyMessage(summary, desc) }));
    for (const [id, num, cat, ri, rawStops, flags, rec, cp, msgs, prev, ext] of data.trains) {
      const abs = (x) => (x == null ? null : t0 + x);
      const stops = [];
      for (const [st, aA, aD, eA, eD, qA, qD, f, name] of rawStops) {
        if (!this.stations[st]) {
          if (!name) continue; // gare inconnue (train ajouté) sans nom : ignorée
          this.stations[st] = { id: st, name, lon: null, lat: null, key: normalize(name), unknown: true };
        }
        const s = { st, aA: abs(aA ?? aD), aD: abs(aD ?? aA), qA, qD, x: !!(f & 1), extra: !!(f & 2) };
        s.A = abs(eA) ?? s.aA;
        s.D = abs(eD) ?? s.aD;
        s.rt = eA != null || eD != null;
        if (s.D < s.A) s.D = s.A;
        stops.push(s);
      }
      if (stops.length < 2) continue;
      coherentTimes(stops);
      const tr = {
        id, num, cat, route: ri >= 0 ? data.routes[ri] : null, stops,
        cancelled: !!(flags & 1), rt: !!(flags & 2), added: !!(flags & 4), rec: rec == null ? null : t0 + rec, cp: cp || [],
        messages: (msgs || []).map((i) => sits[i]).filter(Boolean),
        prev: prev ? { ids: prev[0], at: prev[1] } : null,
        extFrom: ext?.[0] || null, extTo: ext?.[1] || null, // origine / destination à l'étranger
      };
      tr.hs = HS.has(cat);
      tr.brand = cat === 'ter' ? brandOf(tr) : null;
      tr.stock = stockOf(tr);
      tr.livery = liveryOf(tr);
      tr.color = colorOf(tr);
      // Origine et terminus réels : des arrêts supprimés en début ou en fin de parcours
      // signifient une origine ou un terminus modifié
      const served = stops.filter((x) => !x.x);
      tr.originPlanned = stops[0].st;
      tr.destPlanned = stops[stops.length - 1].st;
      tr.origin = (served[0] || stops[0]).st;
      tr.dest = (served[served.length - 1] || stops[stops.length - 1]).st;
      tr.first = served[0] || stops[0];
      tr.last = served[served.length - 1] || stops[stops.length - 1];
      tr.depDelay = tr.first.D - tr.first.aD;
      tr.arrDelay = tr.last.A - tr.last.aA;
      tr.route_ = stops.filter((s) => !s.x && this.stations[s.st]?.lon != null);
      tr.legs = [];
      for (let k = 0; k < tr.route_.length - 1; k++) {
        const a = tr.route_[k], b = tr.route_[k + 1];
        tr.legs.push(this.platformLeg(this.legPath(a.st, b.st, tr.hs), a.st, a.qD || a.qA, b.st, b.qA || b.qD));
      }
      next.set(id, tr);
    }
    // Rames couplées (TGV en unité multiple) : tronçon commun
    for (const tr of next.values()) {
      tr.partners = tr.cp.map((id) => next.get(id)).filter(Boolean);
    }
    this.trains = next;
    this._pos = null;
  }

  label(tr) { return `${CATS[tr.cat].label} ${tr.num}`; }

  /** Trajets précédents probables de la rame (rame réutilisée), du plus récent au plus ancien. */
  history(tr, max = 4) {
    const out = [];
    const seen = new Set([tr.id]);
    let cur = tr;
    while (cur?.prev && out.length < max) {
      const group = cur.prev.ids.map((id) => this.trains.get(id)).filter((p) => p && !seen.has(p.id));
      if (!group.length) break;
      group.forEach((p) => seen.add(p.id));
      out.push({ trains: group, at: cur.prev.at, for: cur });
      cur = group[0];
    }
    return out;
  }
  name(uic) { return this.stations[uic]?.name || uic; }
  /** Destination / origine affichées : la vraie, à l'étranger, pour un train international. */
  destName(tr) { return tr.extTo && tr.dest === tr.destPlanned ? tr.extTo : this.name(tr.dest); }
  originName(tr) { return tr.extFrom && tr.origin === tr.originPlanned ? tr.extFrom : this.name(tr.origin); }

  /**
   * État d'un train à l'instant `now` : à quai, en marche (fraction du trajet),
   * ou null s'il n'est pas en circulation.
   */
  rawState(tr, now) {
    if (tr.cancelled) return null;
    const r = tr.route_;
    if (r.length < 2) return null;
    const first = r[0], last = r[r.length - 1];
    // Au départ : le train est à quai 20 min avant (voie affichée)
    if (now < first.D) {
      if (first.D - now > 20 * 60) return null;
      return { kind: 'station', st: first.st, idx: 0, next: 0, origin: true, ...this.onTrack(tr, 0) };
    }
    for (let k = 0; k < r.length; k++) {
      const c = r[k];
      if (k > 0 && now >= c.A && now <= c.D) return { kind: 'station', st: c.st, idx: k, next: k + 1, ...this.onTrack(tr, k) };
      const n = r[k + 1];
      if (n && now >= c.D && now < n.A) {
        const path = tr.legs[k];
        if (!path) return null;
        const T = n.A - c.D;
        const f = motion(now - c.D, T, tr.hs ? 240 : 100);
        const d = path.dist(f);
        return { kind: 'moving', from: c.st, to: n.st, idx: k, next: k + 1, path, f: path.length ? d / path.length : 0 };
      }
    }
    // Arrivé au terminus : affiché 3 min à quai
    if (now - last.A < 180) return { kind: 'station', st: last.st, idx: r.length - 1, next: r.length, terminus: true, ...this.onTrack(tr, r.length - 1) };
    return null;
  }

  onTrack(tr, k) {
    const p = tr.legs[k] || null;
    if (p) return { path: p, f: 0 };
    const q = tr.legs[k - 1] || null;
    if (q) return { path: q, f: 1 };
    return { path: null, f: 0 };
  }

  state(tr, now) {
    const s = this.rawState(tr, now);
    if (!s) return null;
    if (s.path) { tr._tracks ||= new Map(); s.track = trackAround(tr.legs.filter(Boolean), s.path, tr._tracks); }
    let pos;
    if (s.path) pos = s.path.at(s.f * s.path.length);
    else { const p = this.stationPt(s.st); pos = { lon: p[0], lat: p[1], bearing: 0 }; }
    if (s.kind === 'station' && s.path) pos.bearing = s.path.at(Math.max(0, Math.min(s.path.length, s.f * s.path.length + (s.f ? -5 : 5)))).bearing;
    return { ...s, ...pos, delay: this.delay(tr, now), ...this.uncertainty(tr, s, now) };
  }

  /** Précision : temps réel reçu ou non, âge de l'information SNCF. */
  uncertainty(tr, s, now) {
    if (!tr.rt) return { unc: 120, age: null, theoretical: true };
    // âge : celui du flux SNCF reçu ; l'heure de mise à jour de la course (RecordedAtTime)
    // n'avance que si ses heures changent (train à l'heure : souvent plusieurs heures)
    const feed = this.src ?? this.t;
    const age = Math.max(0, now - feed);
    const recAge = tr.rec != null ? Math.max(0, feed - tr.rec) : null;
    const planned = recAge != null && recAge > 1800;
    return { unc: Math.round(Math.hypot(40, 0.15 * Math.max(age, Math.min(recAge ?? 0, 600)))), age: Math.round(age), recAge: recAge == null ? null : Math.round(recAge), planned };
  }

  delay(tr, now) {
    const c = tr.route_.find((x) => x.D >= now) || tr.route_[tr.route_.length - 1];
    if (!c) return 0;
    const ref = c.A >= now && c.aA != null ? c.A - c.aA : c.D - c.aD;
    return ref || 0;
  }

  /**
   * Positions de tous les trains. Les rames couplées (unité multiple) qui roulent
   * ensemble ne sont dessinées qu'une fois, avec 2 rames.
   */
  positions(now) {
    if (this._pos && this._pos.now === now) return this._pos.list;
    const all = new Map();
    for (const tr of this.trains.values()) {
      const s = this.state(tr, now);
      if (s) all.set(tr.id, { tr, s, units: 1 });
    }
    for (const x of all.values()) {
      if (x.hidden || !x.tr.partners.length) continue;
      for (const p of x.tr.partners) {
        const y = all.get(p.id);
        if (!y || y.hidden || y === x) continue;
        // ensemble si au même endroit (même gare, ou même tronçon entre les mêmes gares)
        const same = (x.s.kind === 'station' && y.s.kind === 'station' && x.s.st === y.s.st) ||
          (x.s.kind === 'moving' && y.s.kind === 'moving' && x.s.from === y.s.from && x.s.to === y.s.to);
        if (!same) continue;
        // la rame affichée : celle qui va le plus loin (elle porte le parcours complet)
        const lead = x.tr.stops.length >= y.tr.stops.length ? x : y, other = lead === x ? y : x;
        other.hidden = true;
        lead.units += other.units;
        (lead.with ||= []).push(other.tr.id, ...(other.with || []));
        if (lead === y) break;
      }
    }
    const list = [...all.values()].filter((x) => !x.hidden);
    this._pos = { now, list, byId: new Map([...all.values()].map((x) => [x.tr.id, x])) };
    return list;
  }

  /** Position affichée d'un train (une rame couplée renvoie celle du train qui la porte). */
  display(tr, now) {
    if (!this._pos || Math.abs(this._pos.now - now) > 2) this.positions(now);
    const x = this._pos.byId.get(tr.id);
    if (!x) return null;
    if (x.hidden) {
      const lead = this._pos.list.find((y) => y.with?.includes(tr.id));
      return lead ? { ...lead.s, units: lead.units, coupledWith: lead.tr.id } : { ...x.s, units: 1 };
    }
    return { ...x.s, units: x.units, with: x.with };
  }

  /**
   * Tableau des départs (ou arrivées) d'une gare : trains qui y partent (y
   * arrivent), triés par heure prévue, dans la fenêtre envoyée par le serveur.
   */
  board(uic, now, kind = 'dep', limit = 15) {
    const set = new Set(Array.isArray(uic) ? uic : [uic]);
    const out = [];
    for (const tr of this.trains.values()) {
      const n = tr.stops.length;
      for (let k = 0; k < n; k++) {
        const c = tr.stops[k];
        if (!set.has(c.st)) continue;
        if (kind === 'dep' && k === n - 1) break;
        if (kind === 'arr' && k === 0) break;
        const t = kind === 'dep' ? c.D : c.A;
        const aimed = kind === 'dep' ? c.aD : c.aA;
        // un train affiché « à quai » reste au tableau jusqu'à son départ réel
        if (t < now - 60 && !(kind === 'arr' && now - t < 300)) break;
        out.push({ tr, c, k, t, aimed, quai: kind === 'dep' ? c.qD || c.qA : c.qA || c.qD });
        break;
      }
    }
    out.sort((a, b) => a.aimed - b.aimed || a.tr.num.localeCompare(b.tr.num));
    return out.slice(0, limit);
  }

  /** Gares desservies et trains (numéro) correspondant à une recherche. */
  search(q, limit = 8) {
    const n = normalize(q);
    if (!n) return [];
    const res = [];
    const num = n.replace(/^(tgv|train|ter|ouigo|ic|intercites|inoui)\s*/, '');
    if (/^\d{3,6}$/.test(num)) {
      for (const tr of this.trains.values()) if (tr.num === num || tr.num.startsWith(num)) res.push({ type: 'gltrain', id: tr.id, score: tr.num === num ? -1 : 0.5 });
    }
    for (const s of Object.values(this.stations)) {
      if (s.lon == null) continue;
      const i = s.key.indexOf(n);
      if (i < 0) continue;
      res.push({ type: 'glstation', id: s.id, score: (i === 0 ? 2.2 : s.key[i - 1] === ' ' ? 3.2 : 4.2) + s.key.length / 1000 - (s.paris ? 0.5 : 0) });
    }
    return res.sort((a, b) => a.score - b.score).slice(0, limit);
  }

  /** Gare grandes lignes la plus proche d'un point (m), ou null. */
  nearest(lon, lat, maxM = 400) {
    let best = null;
    for (const s of Object.values(this.stations)) {
      if (s.lon == null) continue;
      const dx = (s.lon - lon) * M_LAT * Math.cos((lat * Math.PI) / 180), dy = (s.lat - lat) * M_LAT;
      const d = Math.hypot(dx, dy);
      if (d <= maxM && (!best || d < best.d)) best = { s, d };
    }
    return best?.s || null;
  }
}

/**
 * Message SNCF : motif d'un retard (« Cause : … », « Motif : … ») ou information
 * (affluence, voitures hors quai, travaux…). Renvoie { cause, reason }.
 */
export function classifyMessage(summary = '', desc = '') {
  const text = summary + '\n' + desc;
  const m = text.match(/(?:cause|motif)\s*:\s*([^\n]+)/i);
  if (m) return { cause: true, reason: m[1].trim().replace(/\s+/g, ' ') };
  const delayish = /retard|ralenti|distance de s[ée]curit|panne|incident|individu|personnes? (?:sur|aux abords)|obstacle|heurt|animal|gibier|intemp|m[ée]t[ée]o|malaise|accident|d[ée]rangement|d[ée]faillance|perturb|interruption|bagage|colis|vol de c[aâ]ble|gr[eè]ve|mouvement social|supprim/i;
  if (delayish.test(text)) return { cause: true, reason: (desc || summary).trim().replace(/\s+/g, ' ') };
  return { cause: false, reason: null };
}

/** Côté de circulation : à gauche en France, à droite en Alsace-Moselle (héritage allemand). */
export function glDrivingSide(lon, lat) {
  return lon > 5.85 && lat > 47.4 && lat < 49.55 ? 1 : -1;
}
