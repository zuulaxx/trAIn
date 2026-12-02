/**
 * Moteur temps réel : transforme les horaires estimés IDFM en positions de trains.
 *
 * IDFM ne publie pas la position GPS des rames. La position est déduite des
 * heures de passage temps réel : un train qui a quitté la gare A à 12:00:30 et
 * doit arriver en B à 12:02:10 est placé entre A et B en proportion du temps
 * écoulé (avec accélération / freinage). Si le train est retenu, IDFM repousse
 * l'heure d'arrivée : le train ralentit puis s'arrête sur la carte. Il ne recule
 * jamais.
 */
import { Path, normalize, trackAround } from './network.js';

const ease = (f) => f - Math.sin(2 * Math.PI * f) / (2 * Math.PI);
export const STATUS = { ON_TIME: 0, DELAYED: 1, CANCELLED: 2, NO_REPORT: 3, ARRIVED: 4 };

// Arrêt en station (s) quand IDFM ne donne qu'une heure de passage (métro RATP :
// arrivée = départ). Sans cela, les rames traversaient les stations sans s'arrêter.
const DWELL = { metro: 25, rer: 40, train: 40 };
// Longueur réelle des rames (m), pour l'espacement minimal entre deux trains
const REAL_LEN = { metro: 90, rer: 220, train: 200 };
const M_LAT = 111320;
// Métro RATP : réglages du lissage des heures (mesurés sur les données IDFM).
// Les heures annoncées sont arrondies à la minute (± 15 s d'erreur typique) ;
// les signaux « à l'approche » / « à quai » viennent de la signalisation et sont
// précis à quelques secondes. « À l'approche » précède l'heure de référence de ~20 s.
const LEG_EXTRA = 17; // s ajoutées au temps de parcours GTFS entre deux heures annoncées
const APPROACH_LAG = 20;
const SIG_ROUNDED = 15, SIG_SIGNAL = 6, SIG_LEG = 10;

export class LiveState {
  constructor(net) {
    this.net = net;
    this.journeys = new Map();
    this.memo = new Map(); // dernière position affichée par course
    this.fetchedAt = 0; // heure (s) de récupération des données IDFM
  }

  ingest(data) {
    const net = this.net;
    const t0 = data.t;
    this.fetchedAt = data.t;
    this.sourceAt = data.src;
    const now = data.t;
    const list = [];
    const ratp = new Map(); // ligne -> passages (métro : identifiants de course peu fiables)
    for (const [id, line, dest, mission, dirRef, rawCalls, rec] of data.j) {
      if (!net.lines[line]) continue;
      const abs = (x) => (x == null ? null : t0 + x);
      const calls = [];
      for (const [k, arr, dep, status, quai, aArr, aDep, prox = 0] of rawCalls) {
        const st = net.siri[k];
        if (!st) continue;
        let A = abs(arr ?? dep), D = abs(dep ?? arr);
        if (A == null) continue;
        if (D < A) D = A;
        const prev = calls[calls.length - 1];
        if (prev && prev.st === st) { prev.D = Math.max(prev.D, D); continue; }
        calls.push({ st, A, D, status, quai, aA: abs(aArr ?? aDep), aD: abs(aDep ?? aArr), prox });
      }
      if (!calls.length) continue;
      if (id.startsWith('RATP')) {
        if (!ratp.has(line)) ratp.set(line, []);
        for (const c of calls) if (c.D >= now - 90) ratp.get(line).push({ ...c, dest, dirRef });
      } else {
        for (let k = 1; k < calls.length - 1; k++) this.addDwell(line, calls[k]);
        // « arrivé » (signal réel) : le train est en gare depuis au plus la dernière
        // mise à jour, même si l'heure prévue n'est pas encore atteinte
        const recAbs = rec != null ? t0 + rec : null;
        for (const c of calls) {
          c.sig = 15;
          if (c.status === STATUS.ARRIVED && recAbs != null && c.A > recAbs) { c.A = recAbs; if (c.D < c.A) c.D = c.A; c.sig = 6; }
        }
        list.push({ id, line, dest, mission, dirRef, calls, rec: recAbs });
      }
    }
    for (const [line, calls] of ratp) list.push(...this.chainRatp(line, calls));

    const next = new Map();
    for (const j of list) {
      j.cancelled = j.calls.every((c) => c.status === STATUS.CANCELLED);
      const route = j.calls.filter((c) => c.status !== STATUS.CANCELLED);
      j.route = route;
      j.legs = [];
      for (let k = 0; k < route.length - 1; k++) {
        j.legs.push({ a: route[k], b: route[k + 1], seg: net.segment(j.line, route[k].st, route[k + 1].st) });
      }
      // Sens de circulation : déduit du premier tronçon (fiable dès 2 arrêts)
      if (j.dir == null) j.dir = j.legs[0]?.seg ? j.legs[0].seg.p.dir : null;
      next.set(j.id, j);
    }
    // Courses à un seul arrêt restant : sens appris via DirectionRef (vote par ligne)
    const votes = {};
    for (const j of next.values()) {
      if (j.dir == null || !j.dirRef) continue;
      const v = (votes[j.line + j.dirRef] ||= [0, 0]);
      v[j.dir]++;
    }
    for (const j of next.values()) {
      if (j.dir == null) {
        const v = votes[j.line + j.dirRef];
        j.dir = v ? (v[1] > v[0] ? 1 : 0) : j.dirRef === 'R' ? 1 : 0;
      }
      // Gare précédente (les données RATP ne contiennent que les arrêts à venir)
      if (j.route.length && !j.pre) {
        const bp = net.bestPattern(j.line, j.route.map((c) => c.st), j.dir);
        if (bp && bp.i0 > 0) j.pre = { p: bp.p, i: bp.i0 - 1, st: bp.p.st[bp.i0 - 1], run: bp.p.run[bp.i0 - 1] };
      }
    }
    this.journeys = next;
    // purge des mémos de courses disparues depuis longtemps
    for (const [id, m] of this.memo) if (!next.has(id) && m.seen < t0 - 900) this.memo.delete(id);
  }

  /**
   * Heure de passage unique (arrivée = départ) : on lui donne une durée d'arrêt
   * réaliste, centrée sur l'heure annoncée. L'heure annoncée est gardée (T) pour
   * l'affichage des prochains passages.
   */
  addDwell(line, c) {
    if (c.D - c.A >= 5) return;
    const mode = this.net.lines[line].mode;
    const w = DWELL[mode] + (mode === 'metro' && this.net.stations[c.st].lines.length >= 3 ? 10 : 0);
    c.T = c.A;
    c.A = c.T - Math.round(w * 0.4);
    c.D = c.T + Math.round(w * 0.6);
  }

  /** Gares d'une ligne correspondant à un nom de destination. */
  destStations(line, dest) {
    const key = line + '|' + dest;
    this._dest ||= new Map();
    if (this._dest.has(key)) return this._dest.get(key);
    const n = normalize(dest).replace(/\(.*\)/g, '').trim();
    const set = new Set();
    for (const p of this.net.byLine[line] || []) for (const s of p.st) {
      const k = this.net.stations[s].key;
      // ex. « Créteil-Pointe du Lac » (destination) = « Pointe du Lac » (gare)
      if (k === n || k.startsWith(n) || n.startsWith(k) || (k.length >= 6 && n.includes(k))) set.add(s);
    }
    this._dest.set(key, set);
    return set;
  }

  /** Mission empruntée par un passage en gare `st` vers `dest`. */
  routeFor(line, st, dest) {
    const dset = this.destStations(line, dest);
    let best = null;
    for (const p of this.net.byLine[line] || []) {
      const i = p.pos.get(st);
      if (i === undefined) continue;
      let hit = false;
      for (let k = i + 1; k < p.st.length; k++) if (dset.has(p.st[k])) { hit = true; break; }
      if (!hit && !(dset.has(st) && i === p.st.length - 1)) continue;
      const score = p.n + (dset.has(p.st[p.st.length - 1]) ? 1e6 : 0);
      if (!best || score > best.score) best = { p, i, score };
    }
    return best;
  }

  /**
   * Métro RATP : les « courses » publiées mélangent plusieurs rames. On repart
   * des passages en gare et on les enchaîne : un passage en gare G à l'heure t
   * est relié au passage en gare suivante dont l'heure correspond à t + temps
   * de parcours (même destination). Chaque chaîne = une rame.
   */
  chainRatp(line, calls) {
    // dédoublonnage (même gare, même destination, même heure)
    const seen = new Set();
    calls = calls.filter((c) => {
      const k = c.st + '|' + c.dest + '|' + Math.round(c.A / 10);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const byStation = new Map();
    for (const c of calls) {
      c.route = this.routeFor(line, c.st, c.dest);
      const k = c.st + '|' + normalize(c.dest);
      if (!byStation.has(k)) byStation.set(k, []);
      byStation.get(k).push(c);
    }
    // Liens possibles vers la gare suivante (ou la suivante +1 si un passage
    // manque dans les données), notés par l'écart à l'heure attendue.
    const pairs = [];
    for (const c of calls) {
      const r = c.route;
      if (!r) continue;
      let run = 0;
      for (let s = 1; s <= 2 && r.i + s < r.p.st.length; s++) {
        run += r.p.run[r.i + s - 1] + (s > 1 ? 20 : 0);
        const nextSt = r.p.st[r.i + s];
        const expected = c.D + run + 15;
        for (const n of byStation.get(nextSt + '|' + normalize(c.dest)) || []) {
          const dt = n.A - c.D;
          // les heures RATP sont bruitées (± 1 min) : tolérance large
          if (dt < -20 || dt > run * 2 + 120) continue;
          pairs.push({ a: c, b: n, run, key: c.st + '>' + nextSt + '|' + c.dest, err: Math.abs(n.A - expected) + (s - 1) * 45 });
        }
      }
    }
    pairs.sort((x, y) => x.err - y.err);
    // Pas de dépassement sur une ligne de métro : deux liens entre les mêmes gares
    // ne peuvent pas se croiser (le 1er train en A est le 1er train en B).
    const accepted = new Map();
    for (const pr of pairs) {
      const { a, b } = pr;
      if (a.next || b.prev) continue;
      const acc = accepted.get(pr.key) || [];
      if (acc.some((q) => (q.a.A - a.A) * (q.b.A - b.A) < 0)) continue;
      acc.push(pr);
      accepted.set(pr.key, acc);
      a.next = b; a.run = pr.run; b.prev = a;
    }
    const out = [];
    const prevChains = this._ratpChains?.get(line) || [];
    const chains = [];
    for (const c of calls) {
      if (c.prev) continue;
      const seq = [];
      for (let x = c; x; x = x.next) seq.push(x);
      chains.push(seq);
    }
    // Doublons : deux « rames » à moins de 50 s d'écart dans la même station sont
    // physiquement impossibles (intervalle minimal du métro) : c'est la même rame
    // publiée deux fois avec des heures un peu différentes. On garde la plus complète.
    chains.sort((x, y) => y.length - x.length);
    const taken = new Map();
    for (let ci = 0; ci < chains.length; ci++) {
      const seq = chains[ci];
      const clash = seq.filter((c) => (taken.get(c.st + '|' + normalize(c.dest)) || []).some((t) => Math.abs(t - c.A) < 50)).length;
      if (clash && clash * 2 >= seq.length) { chains.splice(ci--, 1); continue; }
      for (const c of seq) {
        const k = c.st + '|' + normalize(c.dest);
        if (!taken.has(k)) taken.set(k, []);
        taken.get(k).push(c.A);
      }
    }
    // identifiants stables d'une mise à jour à l'autre (pour suivre une rame)
    const used = new Set();
    const nextChains = [];
    for (const seq of chains) {
      let id = null;
      outer: for (const c of seq.slice(0, 4)) {
        for (const pc of prevChains) {
          if (used.has(pc.id) || pc.dest !== seq[seq.length - 1].dest) continue;
          for (const x of pc.calls) if (x.st === c.st && Math.abs(x.A - c.A) < 150) { id = pc.id; break outer; }
        }
      }
      if (!id) id = `${line}.${seq[0].st}.${seq[0].A}`;
      used.add(id);
      const dest = seq[seq.length - 1].dest;
      const first = seq[0];
      const jc = seq.map(({ st, A, D, status, quai, aA, aD, prox }) => ({ st, A, D, status, quai, aA, aD, prox }));
      // Heures lissées : chaque heure annoncée est combinée avec ses voisines et les
      // temps de parcours habituels (les erreurs d'arrondi se compensent), en
      // s'appuyant d'abord sur les signaux précis « à l'approche » / « à quai ».
      const { x, P } = this.smoothTimes(line, seq);
      for (let k = 0; k < jc.length; k++) {
        let t = x[k];
        if (k > 0) t = Math.max(t, jc[k - 1].T + 0.5 * (seq[k - 1].run || 40) + 10);
        jc[k].A = jc[k].D = Math.round(t);
        jc[k].sig = Math.sqrt(P[k]);
        this.addDwell(line, jc[k]);
      }
      const j = { id, line, dest, mission: '', dirRef: first.dirRef, virtual: true, calls: jc };
      if (first.route) {
        j.dir = first.route.p.dir;
        if (first.route.i > 0) {
          const p = first.route.p, i = first.route.i;
          j.pre = { p, i: i - 1, st: p.st[i - 1], run: p.run[i - 1] };
        }
      }
      nextChains.push({ id, dest, calls: j.calls });
      out.push(j);
    }
    (this._ratpChains ||= new Map()).set(line, nextChains);
    return out;
  }

  /**
   * Lissage (filtre de Kalman + lissage arrière) des heures d'une rame de métro.
   * x[k] : heure estimée en station k ; P[k] : variance (s²).
   */
  smoothTimes(line, seq) {
    const n = seq.length;
    const z = seq.map((c) => (c.prox === 1 ? c.A + APPROACH_LAG : c.prox === 2 ? c.A - 10 : c.A));
    const r = seq.map((c) => (c.prox ? SIG_SIGNAL : SIG_ROUNDED) ** 2);
    const xf = [z[0]], Pf = [r[0]], xp = [z[0]], Pp = [r[0]];
    for (let k = 1; k < n; k++) {
      const run = seq[k - 1].run ?? this.net.segment(line, seq[k - 1].st, seq[k].st)?.run;
      const m = run != null ? run + LEG_EXTRA : z[k] - z[k - 1];
      xp[k] = xf[k - 1] + m;
      Pp[k] = Pf[k - 1] + SIG_LEG ** 2;
      const K = Pp[k] / (Pp[k] + r[k]);
      xf[k] = xp[k] + K * (z[k] - xp[k]);
      Pf[k] = (1 - K) * Pp[k];
    }
    const x = [...xf], P = [...Pf];
    for (let k = n - 2; k >= 0; k--) {
      const C = Pf[k] / Pp[k + 1];
      x[k] = xf[k] + C * (x[k + 1] - xp[k + 1]);
      P[k] = Pf[k] + C * C * (P[k + 1] - Pp[k + 1]);
    }
    return { x, P };
  }

  legPath(j, leg) {
    if (!leg.path) {
      const s = leg.seg;
      leg.path = s ? this.net.patternPath(s.p, s.i, s.j) : new Path([this.net.stationPt(leg.a.st), this.net.stationPt(leg.b.st)]);
    }
    return leg.path;
  }

  prePath(j) {
    if (!j.pre.path) j.pre.path = this.net.patternPath(j.pre.p, j.pre.i, j.pre.i + 1);
    return j.pre.path;
  }

  /**
   * État d'une course à l'instant `now` (secondes epoch).
   * Renvoie null si le train n'est pas (encore / plus) en circulation.
   * kind : 'station' (à quai), 'moving' (entre deux gares)
   */
  rawState(j, now) {
    const r = j.route;
    if (!r.length) return null;
    const first = r[0];
    if (now < first.A) {
      if (j.pre) {
        const wait = first.A - now;
        if (wait <= j.pre.run) {
          return { kind: 'moving', from: j.pre.st, to: first.st, f: ease(1 - wait / j.pre.run), path: this.prePath(j), next: 0 };
        }
        // à quai à la gare précédente le temps d'un arrêt, pas davantage : au-delà,
        // la rame est plus loin en amont (on ne la fait pas stationner à tort)
        if (wait <= j.pre.run + DWELL[this.net.lines[j.line].mode] + 10) return { kind: 'station', st: j.pre.st, next: 0, ...this.onTrack(j, j.pre.st, null, true) };
        return null;
      }
      // Départ du terminus : affiché à quai 3 min avant
      if (first.D - now <= 180) return { kind: 'station', st: first.st, idx: 0, next: 0, origin: true, ...this.onTrack(j, first.st, 0) };
      return null;
    }
    for (let k = 0; k < r.length; k++) {
      const c = r[k];
      if (now >= c.A && now <= c.D) return { kind: 'station', st: c.st, idx: k, next: k + 1, ...this.onTrack(j, c.st, k) };
      const n = r[k + 1];
      if (n && now > c.D && now < n.A) {
        const leg = j.legs[k];
        const dur = n.A - c.D;
        return { kind: 'moving', from: c.st, to: n.st, f: ease((now - c.D) / dur), path: this.legPath(j, leg), next: k + 1 };
      }
    }
    const last = r[r.length - 1];
    // Terminus réel (destination) : le train reste affiché 1 min à quai
    if (now - last.D < 60 && this.isTerminus(j, last.st)) return { kind: 'station', st: last.st, idx: r.length - 1, next: r.length, ...this.onTrack(j, last.st, r.length - 1), terminus: true };
    return null;
  }

  /** Position à afficher, avec la règle « un train ne recule jamais ». */
  state(j, now) {
    let s = this.rawState(j, now);
    const m = this.memo.get(j.id);
    if (m) {
      const r = j.route;
      if (!s && !j.virtual && now - m.seen < 600 && !m.terminus && r.length && now < r[r.length - 1].D && !j.cancelled) {
        // Plus de position calculable alors que la course existe : on garde la dernière
        s = { ...m.s, held: true };
      } else if (s && m.s) {
        // Petit recul sur le même tronçon (heure d'arrivée repoussée) : le train
        // reste sur place. Une correction plus importante est appliquée : mieux
        // vaut une position juste qu'une animation parfaite.
        const back = s.kind === 'moving' && m.s.kind === 'moving' && s.from === m.s.from && s.to === m.s.to && s.f < m.s.f && m.s.f - s.f < 0.35;
        const backToStation = s.kind === 'moving' && m.s.kind === 'station' && s.to === m.s.st && s.f > 0.75;
        if (back || backToStation) s = { ...m.s, next: s.next, held: true };
      }
    }
    if (!s) return null;
    if (s.held) {
      s.heldSince = m?.heldSince ?? now;
    }
    const stopped = s.held && now - s.heldSince > 60;
    this.memo.set(j.id, { s: { ...s, held: false }, seen: now, heldSince: s.held ? s.heldSince : undefined, terminus: s.terminus });
    let pos;
    if (s.kind === 'moving') pos = s.path.at(s.f * s.path.length);
    else pos = { lon: s.pt[0], lat: s.pt[1], bearing: s.path ? s.path.at(s.f * s.path.length + (s.f ? -1 : 1)).bearing : m?.bearing ?? this.stationBearing(j, s) };
    if (s.kind === 'moving') this.memo.get(j.id).bearing = pos.bearing;
    else if (m?.bearing != null) this.memo.get(j.id).bearing = m.bearing;
    return { ...s, ...pos, stopped, delay: this.delay(j, now), ...this.uncertainty(j, s, now, stopped) };
  }

  /**
   * Précision de la position (en secondes de trajet) : erreur des heures IDFM
   * (lissée, très faible après un signal « à l'approche » / « arrivé »), qui
   * augmente avec l'âge des données et pendant un arrêt imprévu.
   */
  uncertainty(j, s, now, stopped) {
    const c = j.route[s.kind === 'station' && s.idx != null ? s.idx : s.next ?? 0] || j.route[j.route.length - 1];
    // âge de l'information : celui du flux IDFM reçu (la course y figure, avec ses heures
    // les plus récentes). L'heure de mise à jour de la course par l'exploitant
    // (RecordedAtTime) n'avance que si les heures changent : un train à l'heure garde
    // celle de la publication de l'horaire, parfois 13 h plus tôt. Elle dit seulement si
    // la course est suivie de près (mise à jour récente) ou roule sur son horaire prévu.
    const feed = this.sourceAt ?? this.fetchedAt;
    const age = Math.max(0, now - feed);
    const recAge = j.rec != null ? Math.max(0, feed - j.rec) : null;
    const signal = !!c?.prox || c?.status === STATUS.ARRIVED;
    const planned = !signal && recAge != null && recAge > 1200;
    let unc = Math.hypot(c?.sig ?? 20, 0.12 * Math.max(age, Math.min(recAge ?? 0, 600)));
    if (stopped) unc += Math.min(600, now - s.heldSince);
    return { unc: Math.round(unc), age: Math.round(age), recAge: recAge == null ? null : Math.round(recAge), planned, signal };
  }

  /**
   * Train à quai : position sur le tracé de SA ligne (là où la voie passe dans
   * la gare), et non au centre de la gare. Renvoie { pt, path, f }.
   */
  onTrack(j, st, idx, isPre = false) {
    try {
      if (isPre && j.pre) { const p = this.prePath(j); const a = p.at(0); return { pt: [a.lon, a.lat], path: p, f: 0 }; }
      if (idx != null && j.legs[idx]) { const p = this.legPath(j, j.legs[idx]); const a = p.at(0); return { pt: [a.lon, a.lat], path: p, f: 0 }; }
      if (idx != null && idx > 0 && j.legs[idx - 1]) { const p = this.legPath(j, j.legs[idx - 1]); const a = p.at(p.length); return { pt: [a.lon, a.lat], path: p, f: 1 }; }
      if (j.pre) { const p = this.prePath(j); const a = p.at(p.length); return { pt: [a.lon, a.lat], path: p, f: 1 }; }
      // aucun tronçon connu (ex. rame au terminus) : n'importe quelle mission de la ligne passant par la gare
      for (const p of this.net.byLine[j.line] || []) {
        const i = p.pos.get(st);
        if (i === undefined) continue;
        if (i < p.st.length - 1) { const path = this.net.patternPath(p, i, i + 1); const a = path.at(0); return { pt: [a.lon, a.lat], path, f: 0 }; }
        if (i > 0) { const path = this.net.patternPath(p, i - 1, i); const a = path.at(path.length); return { pt: [a.lon, a.lat], path, f: 1 }; }
      }
    } catch { /* géométrie indisponible */ }
    return { pt: this.net.stationPt(st) };
  }

  /** Cap d'un train à quai : direction de la voie vers la gare suivante. */
  stationBearing(j, s) {
    try {
      if (s.idx != null && j.legs[s.idx]) return this.legPath(j, j.legs[s.idx]).at(1).bearing;
      if (s.idx != null && s.idx > 0 && j.legs[s.idx - 1]) { const p = this.legPath(j, j.legs[s.idx - 1]); return p.at(p.length - 1).bearing; }
      if (j.pre && s.st === j.pre.st) return this.prePath(j).at(1).bearing;
    } catch { /* géométrie indisponible */ }
    return 0;
  }

  isTerminus(j, st) {
    if (!j.virtual) return true;
    const name = this.net.stations[st].key;
    const d = normalize(j.dest).replace(/\(.*\)/g, '').trim();
    return name.startsWith(d) || d.startsWith(name);
  }

  /**
   * Arrêts restants d'une course : temps réel IDFM, complétés au-delà de
   * l'horizon publié par une estimation (temps de parcours théoriques).
   */
  stops(j) {
    const out = j.calls.map((c) => ({ ...c, estimated: false }));
    const last = j.route[j.route.length - 1];
    if (!last || this.isTerminus(j, last.st)) return out;
    const bp = this.net.bestPattern(j.line, j.route.map((c) => c.st), j.dir);
    if (!bp) return out;
    const p = bp.p;
    let i = p.pos.get(last.st);
    if (i === undefined) return out;
    const dset = this.destStations(j.line, j.dest);
    let t = last.D;
    for (i = i + 1; i < p.st.length; i++) {
      t += p.run[i - 1] + (i > 0 ? 20 : 0);
      out.push({ st: p.st[i], A: t, D: t, status: STATUS.NO_REPORT, quai: '', estimated: true });
      if (dset.has(p.st[i])) break;
    }
    return out;
  }

  /** Retard (s) au prochain arrêt, d'après l'horaire prévu. */
  delay(j, now) {
    const c = j.route.find((c) => c.D >= now) || j.route[j.route.length - 1];
    if (!c || c.aA == null) return 0;
    return c.A - c.aA;
  }

  /**
   * Positions de tous les trains à l'instant `now`.
   * opts.len : longueur affichée des rames par mode (m) — les maquettes 3D sont
   * grossies : l'espacement minimal en tient compte pour qu'elles ne se
   * chevauchent pas.
   */
  positions(now, opts) {
    if (opts) this._opts = opts;
    else opts = this._opts || {};
    const key = now + '|' + JSON.stringify(opts.len || null);
    if (this._pos?.key === key) return this._pos.list;
    let list = [];
    for (const j of this.journeys.values()) {
      if (j.cancelled) continue;
      const s = this.state(j, now);
      if (s) list.push({ j, s });
    }
    // Terminus : une seule rame à quai par sens (la prochaine à partir)
    const origin = new Map();
    for (const x of list) {
      if (!x.s.origin) continue;
      const k = x.j.line + '|' + x.s.st + '|' + x.j.dir;
      const o = origin.get(k);
      if (!o || x.j.route[0].D < o.j.route[0].D) origin.set(k, x);
    }
    list = list.filter((x) => !x.s.origin || origin.get(x.j.line + '|' + x.s.st + '|' + x.j.dir) === x);
    // Rame arrivée au terminus : c'est souvent elle qui repart ; si une rame est
    // déjà affichée au départ de cette gare, on ne la montre pas deux fois.
    const departing = new Set(list.filter((x) => x.s.kind === 'station' && (x.s.origin || (x.s.idx === 0 && !x.j.pre))).map((x) => x.j.line + '|' + x.s.st));
    list = list.filter((x) => !x.s.terminus || !departing.has(x.j.line + '|' + x.s.st));
    // Train « ancré » : celui où se trouve l'utilisateur, placé d'après son GPS (main.js).
    // C'est la seule position sûre : les trains estimés autour s'écartent pour lui.
    const an = this.anchor;
    if (an) for (const x of list) if (x.j.id === an.id) { x.s0 = x.s; x.s = an.fn({ ...x.s, track: this.track(x.j, x.s.path) }); x.anchored = true; }
    this.separate(list, now, opts.len);
    for (const x of list) x.s.track = this.track(x.j, x.s.path);
    this._pos = { key, now, list, byId: new Map(list.map((x) => [x.j.id, x.s])) };
    return list;
  }

  /** Position affichée d'une course (après espacement), comme sur la carte. */
  display(j, now) {
    if (!this._pos || Math.abs(this._pos.now - now) > 2) this.positions(now);
    return this._pos.byId.get(j.id) || null;
  }

  /**
   * Deux trains ne peuvent pas occuper la même voie au même endroit : le train
   * qui suit est retenu derrière celui qui le précède (comme par la signalisation),
   * en particulier avant une station déjà occupée.
   */
  separate(list, now, visLen) {
    const lenOf = (x) => {
      const mode = this.net.lines[x.j.line].mode;
      return Math.max(REAL_LEN[mode], visLen?.[mode] || 0);
    };
    const CELL = 0.005;
    for (let iter = 0; iter < 4; iter++) {
      const grid = new Map();
      for (const x of list) {
        const k = Math.floor(x.s.lon / CELL) + ':' + Math.floor(x.s.lat / CELL);
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(x);
      }
      let moved = false;
      for (const a of list) {
        const cx = Math.floor(a.s.lon / CELL), cy = Math.floor(a.s.lat / CELL);
        for (let gx = cx - 1; gx <= cx + 1; gx++) for (let gy = cy - 1; gy <= cy + 1; gy++) {
          for (const b of grid.get(gx + ':' + gy) || []) {
            if (b === a || a.j.id > b.j.id) continue;
            let db = Math.abs(a.s.bearing - b.s.bearing) % 360;
            if (db > 180) db = 360 - db;
            if (db > 40) continue; // sens opposés : voies différentes
            const k = Math.cos((a.s.lat * Math.PI) / 180);
            const dx = (b.s.lon - a.s.lon) * M_LAT * k, dy = (b.s.lat - a.s.lat) * M_LAT;
            const br = (a.s.bearing * Math.PI) / 180, hx = Math.sin(br), hy = Math.cos(br);
            const lon = dx * hx + dy * hy, lat = Math.abs(dx * hy - dy * hx);
            if (lat > 7) continue; // voies parallèles distinctes
            const gap = (lenOf(a) + lenOf(b)) / 2 + 20;
            if (Math.abs(lon) >= gap) continue;
            // le suivant : celui qui est derrière ; à égalité, celui qui arrive le plus tard
            let follower;
            if (Math.abs(lon) > 8) follower = lon > 0 ? a : b;
            else follower = this.nextTime(a.j, a.s) > this.nextTime(b.j, b.s) ? a : b;
            const leader = follower === a ? b : a;
            // le train ancré (position GPS) ne bouge jamais : si l'estimation du train
            // de devant le chevauche, c'est elle qui est fausse, on l'avance
            if (follower.anchored) { if (!leader.anchored && this.moveAhead(leader, gap - Math.abs(lon), follower)) moved = true; continue; }
            if (this.moveBack(follower, gap - Math.abs(lon), leader)) moved = true;
            // rame en attente au terminus derrière une autre : elle patiente sur une
            // autre voie ou en arrière-gare, on ne la superpose pas
            else if (follower.s.kind === 'station' && (follower.s.origin || follower.s.idx === 0)) follower.hidden = true;
          }
        }
      }
      if (!moved) break;
    }
    for (let i = list.length - 1; i >= 0; i--) if (list[i].hidden) list.splice(i, 1);
  }

  nextTime(j, s) {
    const c = j.route[s.kind === 'station' && !s.origin ? s.idx ?? 0 : s.next ?? 0];
    return c ? c.A : Infinity;
  }

  /** Voie complète autour du tronçon `path` (précédent + en cours + suivant), pour les voitures. */
  track(j, path) {
    if (!path) return null;
    const seq = [];
    if (j.pre) {
      if (j.pre.i > 0) seq.push(this.incoming(j, -1)?.path);
      seq.push(this.prePath(j));
    }
    for (const leg of j.legs) seq.push(this.legPath(j, leg));
    j._tracks ||= new Map();
    return trackAround(seq.filter(Boolean), path, j._tracks);
  }

  /** Trajet qui arrive à la gare d'indice k de la course (tronçon précédent). */
  incoming(j, k) {
    if (k > 0 && j.legs[k - 1]) return { path: this.legPath(j, j.legs[k - 1]), from: j.route[k - 1].st, to: j.route[k].st };
    if (k === 0 && j.pre) return { path: this.prePath(j), from: j.pre.st, to: j.route[0].st };
    if (k === -1 && j.pre && j.pre.i > 0) {
      const { p, i } = j.pre;
      j.pre.inPath ||= this.net.patternPath(p, i - 1, i);
      return { path: j.pre.inPath, from: p.st[i - 1], to: p.st[i] };
    }
    return null;
  }

  /** Recule un train de `delta` mètres le long de sa voie. */
  moveBack(x, delta, leader) {
    const s = x.s, j = x.j;
    if (!s.path || delta < 1) return false;
    // tronçons parcourus à rebours : [chemin, distance de départ, gares]
    const segs = [];
    if (s.kind === 'moving') {
      segs.push({ path: s.path, d: s.f * s.path.length, from: s.from, to: s.to });
      const inc = this.incoming(j, (s.next ?? 0) - 1);
      if (inc) segs.push({ ...inc, d: inc.path.length });
    } else if (s.f === 1) {
      segs.push({ path: s.path, d: s.path.length, from: null, to: s.st });
    } else {
      const inc = s.origin ? null : s.idx != null ? this.incoming(j, s.idx) : this.incoming(j, -1);
      if (inc) segs.push({ ...inc, d: inc.path.length });
      else segs.push({ path: s.path, d: 0, from: s.st, to: null }); // terminus : rien en amont
    }
    let rest = delta, seg = segs[0], d = seg.d;
    for (let i = 0; i < segs.length; i++) {
      seg = segs[i];
      d = seg.d - rest;
      if (d >= 0 || i === segs.length - 1) break;
      rest = -d;
    }
    d = Math.max(0, d);
    if (seg === segs[0] && Math.abs(d - seg.d) < 1) return false; // déjà au bout
    const p = seg.path.at(d);
    x.s = {
      ...s, kind: 'moving', from: seg.from ?? s.from ?? s.st, to: seg.to ?? s.to ?? s.st,
      path: seg.path, f: seg.path.length ? d / seg.path.length : 0,
      lon: p.lon, lat: p.lat, bearing: p.bearing, queued: true, behind: leader.j.id,
      stopped: s.stopped || (s.kind === 'station'),
    };
    return true;
  }

  /**
   * Avance un train de `delta` mètres le long de sa course (tronçon en cours, puis le
   * suivant) : son estimation le plaçait trop en arrière, sur le train ancré qui le suit.
   */
  moveAhead(x, delta, follower) {
    const s = x.s, j = x.j, r = j.route;
    if (!s.path || delta < 1) return false;
    const segs = [];
    const leg = (k) => (j.legs[k] && r[k + 1] ? { path: this.legPath(j, j.legs[k]), d: 0, from: r[k].st, to: r[k + 1].st, next: k + 1 } : null);
    if (s.kind === 'moving') {
      segs.push({ path: s.path, d: s.f * s.path.length, from: s.from, to: s.to, next: s.next });
      const n = leg(s.next ?? 0);
      if (n) segs.push(n);
    } else if (s.idx != null) {
      const n = leg(s.idx);
      if (n) segs.push(n);
    }
    if (!segs.length) return false;
    let rest = delta, seg = segs[0], d = seg.d;
    for (let i = 0; i < segs.length; i++) {
      seg = segs[i];
      d = seg.d + rest;
      if (d <= seg.path.length || i === segs.length - 1) break;
      rest = d - seg.path.length;
    }
    d = Math.min(seg.path.length, d);
    if (seg === segs[0] && Math.abs(d - seg.d) < 1) return false; // déjà au bout
    const p = seg.path.at(d);
    x.s = {
      ...s, kind: 'moving', from: seg.from, to: seg.to, next: seg.next, idx: undefined,
      path: seg.path, f: seg.path.length ? d / seg.path.length : 0,
      lon: p.lon, lat: p.lat, bearing: p.bearing, pushed: true, ahead: follower.j.id,
    };
    return true;
  }

  /**
   * Prochains passages dans une (ou plusieurs) gare(s).
   * Regroupés par ligne puis par sens.
   */
  departures(stationIds, now) {
    const set = new Set(stationIds);
    const groups = new Map();
    for (const j of this.journeys.values()) {
      const s = this.display(j, now);
      for (let k = 0; k < j.calls.length; k++) {
        const c = j.calls[k];
        if (!set.has(c.st)) continue;
        const isLast = k === j.calls.length - 1;
        if (isLast && (j.calls.length > 1 || j.pre)) break; // terminus : pas un départ
        // Le train est-il déjà passé ? On se fie à sa position (à quai, en approche…)
        // plutôt qu'à l'heure seule : les données IDFM ont 1 à 3 min de décalage et
        // un train annoncé « parti » peut encore être à quai.
        const ri = j.route.indexOf(c);
        const atPlatform = !!s && s.kind === 'station' && !s.origin && s.idx === ri && ri >= 0;
        const before = !!s && ri >= 0 && (atPlatform || (s.origin && ri === 0) || (s.next ?? 0) <= ri);
        if (!before && c.D < now - 20) break;
        if (before && c.D < now - 240) break;
        const key = j.line;
        if (!groups.has(key)) groups.set(key, new Map());
        const g = groups.get(key);
        if (!g.has(j.dir)) g.set(j.dir, []);
        // heure affichée : heure annoncée par IDFM (arrivée de la rame à quai)
        g.get(j.dir).push({ j, c, t: c.T ?? c.D, atPlatform });
        break;
      }
    }
    for (const g of groups.values()) for (const list of g.values()) list.sort((a, b) => (b.atPlatform - a.atPlatform) || a.t - b.t);
    return groups;
  }
}
