/**
 * Localisation de l'utilisateur et détection du train à bord duquel il se trouve.
 *
 * Principe : à chaque position GPS (au plus toutes les 3 s), on compare l'utilisateur
 * aux trains proches. Un train « colle » quand l'utilisateur est :
 *  - sur sa voie (écart latéral faible, ce qui distingue les lignes),
 *  - dans le même sens de marche (cap GPS ≈ direction de la voie),
 *  - à une distance le long de la voie compatible avec la précision de la position
 *    estimée du train (ce qui distingue deux trains de la même ligne).
 * Il faut que cela dure (5 mesures de suite, au moins 12 s) et que l'utilisateur ait
 * roulé (≥ 120 m) : quelqu'un qui attend sur un quai n'est pas « à bord ».
 *
 * À l'inverse, on considère qu'il est descendu quand de bonnes positions GPS le
 * placent durablement hors du train. Sans GPS (souterrain), on garde le train : sa
 * position estimée prend le relais.
 *
 * Module sans dépendance au navigateur (testé dans test/locate.test.mjs).
 */

const M_DEG = 111320; // mètres par degré de latitude
const EVAL_EVERY = 3; // s entre deux évaluations
const BOARD_N = 5, BOARD_SPAN = 12, BOARD_MOVE = 120;
const LEAVE_N = 6, LEAVE_SPAN = 15, LEAVE_N_MANUAL = 16, LEAVE_SPAN_MANUAL = 45;
const MAX_ACC = 150; // m : au-delà, la position est trop vague pour conclure
// Second niveau : sur la voie et dans le sens d'un train, mais loin de sa position
// estimée (horaires faux, retard non publié…). Plus d'indices exigés.
const LOOSE_N = 8, LOOSE_MOVE = 300, LOOSE_GAP = 4000;

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const angDiff = (a, b) => { const d = Math.abs(((a - b) % 360) + 360) % 360; return d > 180 ? 360 - d : d; };

/** Distance (m) entre deux points [lon, lat]. */
export function dist(a, b) {
  const kx = Math.cos(((a[1] + b[1]) / 2) * Math.PI / 180) * M_DEG;
  return Math.hypot((a[0] - b[0]) * kx, (a[1] - b[1]) * M_DEG);
}

/**
 * Projette un point sur un tracé ({ pts, cum } comme Path) :
 * distance le long du tracé (m), écart latéral (m), cap de la voie à cet endroit.
 */
export function project(path, p) {
  const { pts, cum } = path;
  if (!pts?.length) return null;
  if (pts.length === 1) return { along: 0, off: dist(pts[0], p), bearing: 0 };
  const kx = Math.cos(p[1] * Math.PI / 180) * M_DEG;
  let best = null;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const ax = (a[0] - p[0]) * kx, ay = (a[1] - p[1]) * M_DEG, bx = (b[0] - p[0]) * kx, by = (b[1] - p[1]) * M_DEG;
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
    const t = L ? clamp(-(ax * dx + ay * dy) / L, 0, 1) : 0;
    const x = ax + dx * t, y = ay + dy * t, d2 = x * x + y * y;
    if (!best || d2 < best.d2) best = { d2, i, t, dx, dy };
  }
  const seg = cum[best.i + 1] - cum[best.i];
  return {
    along: cum[best.i] + seg * best.t,
    off: Math.sqrt(best.d2),
    bearing: ((Math.atan2(best.dx, best.dy) * 180) / Math.PI + 360) % 360,
  };
}

export class BoardDetector {
  constructor() { this.reset(); }

  reset() {
    this.fixes = [];     // positions récentes { t, lon, lat, acc, speed, heading }
    this.ev = new Map(); // train → mesures [{ t, ok, gap, p }]
    this.lastEval = -Infinity;
    this.aboard = null;  // { key, auto }
    this.muted = new Map(); // trains écartés par l'utilisateur (« je ne suis plus à bord »)
  }

  /** L'utilisateur indique qu'il n'est pas (plus) dans ce train : on ne le propose plus pendant 5 min. */
  dismiss(key) {
    if (this.aboard?.key === key) this.aboard = null;
    this.ev.delete(key);
    this.muted.set(key, (Number.isFinite(this.lastEval) ? this.lastEval : 0) + 300);
  }

  /** Identifiant d'un train changé par une mise à jour des données. */
  rename(from, to) {
    if (this.ev.has(from)) { this.ev.set(to, this.ev.get(from)); this.ev.delete(from); }
    if (this.aboard?.key === from) this.aboard.key = to;
  }

  /** Vitesse et cap de l'utilisateur sur les ~25 dernières secondes. */
  motion() {
    const f = this.fixes.filter((x) => x.acc <= 100);
    const last = f[f.length - 1];
    if (!last) return { moving: false };
    // cap : déplacement depuis une position assez éloignée (bruit GPS)
    for (let i = f.length - 2; i >= 0; i--) {
      const a = f[i];
      if (last.t - a.t > 25) break;
      const d = dist([a.lon, a.lat], [last.lon, last.lat]);
      if (d >= 30 && d > (a.acc + last.acc) * 0.7) {
        const v = d / Math.max(1, last.t - a.t);
        const kx = Math.cos(last.lat * Math.PI / 180);
        const heading = ((Math.atan2((last.lon - a.lon) * kx, last.lat - a.lat) * 180) / Math.PI + 360) % 360;
        return { moving: v >= 2.5, speed: v, heading };
      }
    }
    if (last.speed > 3 && last.heading != null && Number.isFinite(last.heading)) return { moving: true, speed: last.speed, heading: last.heading };
    return { moving: false, speed: 0 };
  }

  /** Trains suivis de force (bouton « Je suis à bord »). */
  setAboard(key, auto = false) {
    if (key && this.aboard?.key === key) { this.aboard.auto = auto; return; }
    this.aboard = key ? { key, auto, offset: null } : null; // écart mesuré à la prochaine position
    if (key) { this.ev.set(key, this.ev.get(key) || []); this.muted.delete(key); }
  }

  /**
   * Nouvelle position. `cands` : trains proches à cet instant,
   *   { key, path ({pts, cum}), vAlong (position estimée du train le long de path, m), radius (m) }.
   * Renvoie { type: 'board', key } (montée détectée), { type: 'leave', key } ou null.
   */
  update(fix, cands) {
    this.fixes.push(fix);
    while (this.fixes.length && fix.t - this.fixes[0].t > 180) this.fixes.shift();
    if (fix.acc > MAX_ACC || fix.t - this.lastEval < EVAL_EVERY) return null;
    this.lastEval = fix.t;
    const mot = this.motion();
    const p = [fix.lon, fix.lat];
    const seen = new Set();
    for (const c of cands) {
      const pr = c.path && project(c.path, p);
      if (!pr) continue;
      const latTol = clamp(fix.acc * 1.2 + 20, 40, 150);
      // train retenu « par recalage » : on tient compte de l'écart constaté à la montée
      if (c.key === this.aboard?.key && this.aboard.offset == null && pr.off <= 60) this.aboard.offset = pr.along - c.vAlong;
      const sg = pr.along - c.vAlong - (c.key === this.aboard?.key ? this.aboard.offset || 0 : 0);
      const gap = Math.abs(sg);
      const alongTol = c.radius + Math.min(fix.acc, MAX_ACC) + 150;
      const dirOk = !mot.moving || angDiff(mot.heading, pr.bearing) < 55;
      const onTrack = pr.off <= latTol && dirOk;
      const loose = mot.moving && pr.off <= clamp(fix.acc + 15, 25, 60) && dirOk && gap <= LOOSE_GAP;
      this.push(c.key, { t: fix.t, ok: onTrack && gap <= alongTol, loose, gap, sg, p });
      seen.add(c.key);
    }
    for (const key of this.ev.keys()) if (!seen.has(key)) this.push(key, { t: fix.t, ok: false, gap: Infinity, p });
    return this.decide();
  }

  push(key, e) {
    let a = this.ev.get(key);
    if (!a) this.ev.set(key, (a = []));
    a.push(e);
    while (a.length > 16 || (a.length && e.t - a[0].t > 240)) a.shift();
    // trains qui ne correspondent plus du tout : on oublie
    if (key !== this.aboard?.key && a.length >= 6 && a.slice(-6).every((x) => !x.ok && !x.loose)) this.ev.delete(key);
  }

  decide() {
    const ab = this.aboard;
    if (ab) {
      const a = this.ev.get(ab.key) || [];
      const n = ab.auto ? LEAVE_N : LEAVE_N_MANUAL, span = ab.auto ? LEAVE_SPAN : LEAVE_SPAN_MANUAL;
      const tail = a.slice(-n);
      if (tail.length === n && tail.every((x) => !x.ok) && tail[n - 1].t - tail[0].t >= span) {
        this.aboard = null;
        // correspondance : un autre train colle déjà ?
        const next = this.best(ab.key);
        if (next) { this.aboard = { key: next.key, auto: true, offset: next.offset }; return { type: 'board', ...next, from: ab.key }; }
        return { type: 'leave', key: ab.key };
      }
      return null;
    }
    const b = this.best(null);
    if (b) { this.aboard = { key: b.key, auto: true, offset: b.offset }; return { type: 'board', ...b }; }
    return null;
  }

  /**
   * Autres trains qui correspondent aussi bien aux dernières positions que le train
   * retenu : quand les horaires sont décalés, deux trains d'une même ligne peuvent
   * « coller » (celui de devant et celui de derrière). Triés du plus proche au plus loin.
   * Renvoie [{ key, sg }] (sg > 0 : la position estimée de ce train est derrière vous).
   */
  alternatives() {
    const ab = this.aboard;
    if (!ab) return [];
    const out = [];
    for (const [key, a] of this.ev) {
      if (key === ab.key || a.length < BOARD_N) continue;
      if (this.muted.get(key) > a[a.length - 1].t) continue;
      if (!a.slice(-BOARD_N).every((x) => x.ok || x.loose)) continue;
      out.push({ key, sg: a[a.length - 1].sg, gap: a[a.length - 1].gap });
    }
    return out.sort((x, y) => x.gap - y.gap);
  }

  /**
   * Train qui correspond durablement aux dernières positions (le plus proche si plusieurs).
   * À défaut, le train le plus proche sur la même voie et dans le même sens, même loin
   * de sa position estimée (loose : ses horaires sont faux, le GPS les corrige).
   * Renvoie { key, gap, loose } ou null.
   */
  best(exclude) {
    const pick = (n, move, test) => {
      let best = null;
      for (const [key, a] of this.ev) {
        if (key === exclude || a.length < n) continue;
        if (this.muted.get(key) > a[a.length - 1].t) continue;
        const tail = a.slice(-n);
        if (!tail.every(test) || tail[n - 1].t - tail[0].t < 3 * (n - 1)) continue;
        if (dist(tail[0].p, tail[n - 1].p) < move) continue;
        const gap = tail[n - 1].gap;
        if (!best || gap < best.gap) best = { key, gap: Math.round(gap), sg: tail[n - 1].sg };
      }
      return best;
    };
    const strict = pick(BOARD_N, BOARD_MOVE, (x) => x.ok);
    if (strict) return { key: strict.key, gap: strict.gap, loose: false, offset: 0 };
    const loose = pick(LOOSE_N, LOOSE_MOVE, (x) => x.ok || x.loose);
    return loose ? { key: loose.key, gap: loose.gap, loose: true, offset: loose.sg } : null;
  }
}
