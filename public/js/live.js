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
import { Path, normalize } from './network.js';

const ease = (f) => f - Math.sin(2 * Math.PI * f) / (2 * Math.PI);
export const STATUS = { ON_TIME: 0, DELAYED: 1, CANCELLED: 2, NO_REPORT: 3, ARRIVED: 4 };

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
    for (const [id, line, dest, mission, dirRef, rawCalls] of data.j) {
      if (!net.lines[line]) continue;
      const abs = (x) => (x == null ? null : t0 + x);
      const calls = [];
      for (const [k, arr, dep, status, quai, aArr, aDep] of rawCalls) {
        const st = net.siri[k];
        if (!st) continue;
        let A = abs(arr ?? dep), D = abs(dep ?? arr);
        if (A == null) continue;
        if (D < A) D = A;
        const prev = calls[calls.length - 1];
        if (prev && prev.st === st) { prev.D = Math.max(prev.D, D); continue; }
        calls.push({ st, A, D, status, quai, aA: abs(aArr ?? aDep), aD: abs(aDep ?? aArr) });
      }
      if (!calls.length) continue;
      if (id.startsWith('RATP')) {
        if (!ratp.has(line)) ratp.set(line, []);
        for (const c of calls) if (c.D >= now - 60) ratp.get(line).push({ ...c, dest, dirRef });
      } else {
        list.push({ id, line, dest, mission, dirRef, calls });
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

  /** Gares d'une ligne correspondant à un nom de destination. */
  destStations(line, dest) {
    const key = line + '|' + dest;
    this._dest ||= new Map();
    if (this._dest.has(key)) return this._dest.get(key);
    const n = normalize(dest).replace(/\(.*\)/g, '').trim();
    const set = new Set();
    for (const p of this.net.byLine[line] || []) for (const s of p.st) {
      const k = this.net.stations[s].key;
      if (k === n || k.startsWith(n) || n.startsWith(k)) set.add(s);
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
    const pairs = [];
    for (const c of calls) {
      const r = c.route;
      if (!r || r.i >= r.p.st.length - 1) continue;
      const nextSt = r.p.st[r.i + 1];
      const run = r.p.run[r.i];
      const expected = c.D + run + 15;
      for (const n of byStation.get(nextSt + '|' + normalize(c.dest)) || []) {
        const dt = n.A - c.D;
        if (dt < run * 0.5 || dt > run * 2 + 120) continue;
        pairs.push({ a: c, b: n, err: Math.abs(n.A - expected) });
      }
    }
    pairs.sort((x, y) => x.err - y.err);
    for (const { a, b } of pairs) {
      if (a.next || b.prev) continue;
      a.next = b; b.prev = a;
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
      const j = {
        id, line, dest, mission: '', dirRef: first.dirRef, virtual: true,
        calls: seq.map(({ st, A, D, status, quai, aA, aD }) => ({ st, A, D, status, quai, aA, aD })),
      };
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
        if (wait <= j.pre.run + 150) return { kind: 'station', st: j.pre.st, next: 0, ...this.onTrack(j, j.pre.st, null, true) };
        return null;
      }
      // Départ du terminus : affiché à quai 3 min avant
      if (first.D - now <= 180) return { kind: 'station', st: first.st, idx: 0, next: 0, ...this.onTrack(j, first.st, 0) };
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
    return { ...s, ...pos, stopped, delay: this.delay(j, now) };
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

  positions(now) {
    const out = [];
    for (const j of this.journeys.values()) {
      if (j.cancelled) continue;
      const s = this.state(j, now);
      if (s) out.push({ j, s });
    }
    return out;
  }

  /**
   * Prochains passages dans une (ou plusieurs) gare(s).
   * Regroupés par ligne puis par sens.
   */
  departures(stationIds, now) {
    const set = new Set(stationIds);
    const groups = new Map();
    for (const j of this.journeys.values()) {
      for (let k = 0; k < j.calls.length; k++) {
        const c = j.calls[k];
        if (!set.has(c.st)) continue;
        const isLast = k === j.calls.length - 1;
        if (isLast && (j.calls.length > 1 || j.pre)) break; // terminus : pas un départ
        if (c.D < now - 20) break;
        const key = j.line;
        if (!groups.has(key)) groups.set(key, new Map());
        const g = groups.get(key);
        if (!g.has(j.dir)) g.set(j.dir, []);
        g.get(j.dir).push({ j, c, t: c.D });
        break;
      }
    }
    for (const g of groups.values()) for (const list of g.values()) list.sort((a, b) => a.t - b.t);
    return groups;
  }
}
