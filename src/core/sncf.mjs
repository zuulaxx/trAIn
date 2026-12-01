/**
 * Grandes lignes SNCF (TGV INOUI, OUIGO, Intercités, TER) au départ ou à l'arrivée
 * de Paris : horaires théoriques (GTFS SNCF, voir scripts/build-france.mjs) +
 * temps réel SNCF (flux SIRI Lite « Estimated Timetable », données ouvertes,
 * sans clé : retards, suppressions, voies de départ et d'arrivée).
 */

export const SIRI_URL = 'https://proxy.transport.data.gouv.fr/resource/sncf-siri-lite-estimated-timetable';
// Messages voyageurs (motifs de retard, affluence, voitures hors quai, travaux…)
export const SX_URL = 'https://proxy.transport.data.gouv.fr/resource/sncf-siri-lite-situation-exchange';
export const PARIS = new Set(['87271007', '87113001', '87686006', '87686667', '87547000', '87391003', '87391102', '87384008']);
const HIGH_SPEED = new Set(['inoui', 'ouigo', 'lyria', 'ice']);
// Fenêtre de trains envoyés aux visiteurs (s autour de maintenant)
const PAST_S = 30 * 60, AHEAD_S = 4 * 3600;

/** Décalage (s) de l'heure de Paris par rapport à UTC à un instant donné. */
export function parisOffset(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Paris', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return (Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000) / 1000;
}

/** Date de Paris (AAAA-MM-JJ) d'un instant. */
export function parisDate(ms) {
  return new Date(ms + parisOffset(ms) * 1000).toISOString().slice(0, 10);
}

/**
 * Origine (s epoch) des heures GTFS d'une journée de service : midi moins 12 h
 * (règle GTFS, correcte aussi les jours de changement d'heure).
 */
export function serviceOrigin(date) {
  const [y, m, d] = date.split('-').map(Number);
  const noonUtc = Date.UTC(y, m - 1, d, 12);
  return noonUtc / 1000 - parisOffset(noonUtc) - 12 * 3600;
}

const addDays = (date, n) => new Date(Date.parse(date + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);

/** Prépare les horaires théoriques (data/sncf-horaires.json). */
export function prepareTimetable(raw) {
  const start = Date.parse(raw.start + 'T12:00:00Z');
  const trips = raw.trips.map(([num, cat, route, stops, days, ext]) => ({ num, cat, route, stops, days: Buffer.from(days, 'base64'), ext: ext || null }));
  return {
    raw, trips, routes: raw.routes,
    runs(trip, date) {
      const i = Math.round((Date.parse(date + 'T12:00:00Z') - start) / 86400000);
      return i >= 0 && i < raw.days && ((trip.days[i >> 3] >> (i & 7)) & 1) === 1;
    },
  };
}

// ---------------------------------------------------------------- SIRI Lite
const tag = (s, name) => {
  const i = s.indexOf('<' + name + '>');
  if (i < 0) return null;
  const j = s.indexOf('</' + name + '>', i);
  return s.slice(i + name.length + 2, j);
};
const unesc = (s) => s && s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&quot;/g, '"');
const head = (ej) => { const k = ej.search(/<(Recorded|Estimated)Calls>/); return k < 0 ? ej : ej.slice(0, k); };
const time = (s) => (s ? Math.round(Date.parse(s) / 1000) : null);
const CATEGORY = { highSpeedRail: 'inoui', longDistance: 'ic', interregionalRail: 'ic', regionalRail: 'ter' };

/**
 * Lit le flux SIRI Lite SNCF et ne garde que les trains qui desservent Paris.
 * @returns {{ src: number, journeys: Array }}
 */
export function parseSiri(xml) {
  const src = time(tag(xml, 'ResponseTimestamp'));
  const journeys = [];
  let pos = 0;
  for (;;) {
    const i = xml.indexOf('<EstimatedVehicleJourney>', pos);
    if (i < 0) break;
    const j = xml.indexOf('</EstimatedVehicleJourney>', i);
    const ej = xml.slice(i, j);
    pos = j;
    // filtre rapide : au moins un arrêt dans une gare parisienne
    let paris = false;
    for (const p of PARIS) if (ej.includes('::' + p + '<')) { paris = true; break; }
    if (!paris) continue;
    const calls = [];
    const re = /<(Recorded|Estimated)Call>([\s\S]*?)<\/\1Call>/g;
    let m;
    while ((m = re.exec(ej))) {
      const c = m[2];
      const ref = tag(c, 'StopPointRef') || '';
      calls.push({
        uic: ref.slice(ref.lastIndexOf(':') + 1),
        name: unesc(tag(c, 'StopPointName')),
        aA: time(tag(c, 'AimedArrivalTime')), aD: time(tag(c, 'AimedDepartureTime')),
        eA: time(tag(c, 'ExpectedArrivalTime')), eD: time(tag(c, 'ExpectedDepartureTime')),
        qA: unesc(tag(c, 'ArrivalPlatformName')), qD: unesc(tag(c, 'DeparturePlatformName')),
        x: tag(c, 'Cancellation') === 'true', extra: tag(c, 'ExtraCall') === 'true',
      });
    }
    const cat = (tag(ej, 'ProductCategoryRef') || '').split('::')[1]?.replace(/:+$/, '');
    journeys.push({
      date: tag(ej, 'DataFrameRef'),
      num: tag(ej, 'TrainNumberRef'),
      cat: CATEGORY[cat] || null,
      rec: time(tag(ej, 'RecordedAtTime')),
      // suppression de tout le train : balise placée avant la liste des arrêts
      cancelled: head(ej).includes('<Cancellation>true</Cancellation>') || (calls.length > 0 && calls.every((c) => c.x)),
      extraJourney: tag(ej, 'ExtraJourney') === 'true',
      dest: unesc(tag(ej, 'DestinationName')),
      calls,
    });
  }
  return detach({ src, journeys });
}

/**
 * Copie indépendante du flux d'origine. Les morceaux de texte extraits (noms de gare,
 * numéros…) gardent sinon en mémoire tout le document dont ils proviennent (≈ 22 Mo) :
 * les trains mémorisés pendant 30 h retenaient ainsi une version complète du flux
 * toutes les 95 s, jusqu'au dépassement de la mémoire du serveur.
 */
const detach = (x) => JSON.parse(JSON.stringify(x));

/** Télécharge et lit le flux temps réel SNCF. */
export async function fetchSncf({ fetch = globalThis.fetch, url = SIRI_URL, timeoutMs = 60_000 } = {}) {
  const res = await fetch(url, { headers: { 'accept-encoding': 'gzip' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error('SNCF temps réel : HTTP ' + res.status);
  const xml = await res.text();
  return { ...parseSiri(xml), bytes: xml.length };
}

// ---------------------------------------------------------------- messages voyageurs (SIRI SX)
const stripHtml = (s) => unesc(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
const frTag = (x, name) => {
  const m = x.match(new RegExp('<' + name + ' xml:lang="FR">([\\s\\S]*?)</' + name + '>'));
  return m ? m[1] : null;
};

/**
 * Lit le flux des situations SNCF : un message (en français) par situation, avec
 * les numéros des trains concernés et la période de validité.
 */
export function parseSituations(xml) {
  const out = [];
  let pos = 0;
  for (;;) {
    const i = xml.indexOf('<PtSituationElement>', pos);
    if (i < 0) break;
    const j = xml.indexOf('</PtSituationElement>', i);
    const x = xml.slice(i, j);
    pos = j;
    if (tag(x, 'ScopeType') !== 'vehicleJourney') continue;
    const nums = [...x.matchAll(/<TrainNumberRef>(.*?)<\/TrainNumberRef>/g)].map((m) => m[1]);
    if (!nums.length) continue;
    const summary = stripHtml(frTag(x, 'Summary'));
    let desc = stripHtml(frTag(x, 'Description') || frTag(x, 'Detail'));
    // « Votre train est retardé. Cause : … » : on ne répète pas le titre
    if (summary && desc.startsWith(summary)) desc = desc.slice(summary.length).trim();
    if (!summary && !desc) continue;
    out.push({
      id: tag(x, 'SituationNumber'),
      sev: tag(x, 'Severity') || 'normal',
      start: time(tag(x, 'StartTime')), end: time(tag(x, 'EndTime')),
      summary, desc, nums: [...new Set(nums)],
    });
  }
  return detach(out);
}

export async function fetchSituations({ fetch = globalThis.fetch, url = SX_URL, timeoutMs = 60_000 } = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error('SNCF situations : HTTP ' + res.status);
  return parseSituations(await res.text());
}

const norm = (s) => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/\bst\b/g, 'saint').replace(/\bste\b/g, 'sainte').replace(/hall.*$/, '').replace(/[^a-z0-9]+/g, ' ').trim();
// « …retardé sur son précédent trajet à MARSEILLE SAINT-CHARLES. » ; TER : « Le train qui
// doit assurer votre trajet arrive d'abord d'une autre destination. »
const REUSE = /(?:mat[ée]riel utilis[ée] pour assurer votre train a [ée]t[ée] retard[ée] sur son pr[ée]c[ée]dent trajet|train qui doit assurer votre trajet arrive d'abord d'une autre destination)(?:\s+(?:à|a|en gare de)\s+([^.\n]+))?/i;
// Noms de gares en majuscules dans un message (« à PAU », « entre POITIERS et ANGOULÊME »)
const PLACES = /(?:^|\s)(?:à|entre|et|gare de)\s+([A-ZÀÂÄÇÉÈÊËÎÏÔÖÙÛÜ][A-ZÀÂÄÇÉÈÊËÎÏÔÖÙÛÜ'’\- ]{2,}[A-ZÀÂÄÇÉÈÊËÎÏÔÖÙÛÜ])/g;

/**
 * Les messages ne sont pas datés et un numéro de train peut désigner un autre train
 * (autre jour, autre région) : un message qui cite des gares connues dont aucune
 * n'est desservie par le train ne le concerne pas.
 */
function concerns(msg, tr, names) {
  if (!names) return true;
  const served = new Set(tr.stops.map((s) => s.uic));
  let known = false;
  for (const m of (msg.summary + ' ' + msg.desc).matchAll(PLACES)) {
    const st = stationByName(m[1], names);
    if (!st.length) continue;
    known = true;
    if (st.some((u) => served.has(u))) return true;
  }
  return !known;
}

/** Gare (code UIC) désignée par un nom en majuscules dans un message SNCF. */
function stationByName(name, names) {
  const n = norm(name);
  if (!n) return [];
  const exact = [], partial = [];
  for (const [uic, nm] of names) {
    const k = norm(nm);
    if (k === n) exact.push(uic);
    else if (n.length >= 4 && k.length >= 4 && (k.startsWith(n + ' ') || n.startsWith(k + ' '))) partial.push(uic);
  }
  return exact.length ? exact : partial;
}

/**
 * Trajet précédent probable d'une rame réutilisée : la SNCF publie seulement la gare
 * du trajet précédent. On retient le train de même catégorie qui y termine son
 * parcours juste avant (heure d'arrivée réelle + temps de retournement ≈ départ réel).
 */
export function previousTrip(tr, pool, stations) {
  const dep = tr.stops[0];
  const depA = dep.aD, depE = dep.eD ?? dep.aD;
  const turn = HIGH_SPEED.has(tr.cat) ? 20 * 60 : 10 * 60;
  const sameGroup = new Set([tr.id, ...(tr.cp || [])]);
  let best = null;
  for (const c of pool) {
    if (sameGroup.has(c.id) || c.cat !== tr.cat || c.cancelled) continue;
    const last = c.stops[c.stops.length - 1];
    if (!stations.has(last.uic)) continue;
    const arrE = last.eA ?? last.aA;
    if (last.aA > depA || arrE > depE || arrE < depA - 4 * 3600) continue;
    const score = Math.abs(depE - (arrE + turn)) + (last.eA != null && last.eA - last.aA >= 300 ? 0 : 600);
    if (score > 50 * 60) continue;
    if (!best || score < best.score) best = { c, score };
  }
  if (!best) return [];
  // rames couplées arrivées ensemble : toutes affichées
  const arr = best.c.stops[best.c.stops.length - 1].aA;
  return [best.c.id, ...(best.c.cp || []).filter((id) => pool.some((p) => p.id === id && p.stops[p.stops.length - 1].aA === arr))];
}

/**
 * Mémoire du temps réel de la journée : un train arrivé disparaît du flux SNCF, mais
 * son retard reste utile (trajet précédent d'une rame réutilisée, fiche du train).
 */
export class RealtimeMemory {
  constructor(keepS = 30 * 3600) { this.keepS = keepS; this.map = new Map(); this.src = null; }
  add(rt) {
    if (!rt) return this;
    this.src = rt.src;
    for (const j of rt.journeys) this.map.set(j.date + '|' + j.num, { ...j, seen: rt.src });
    for (const [k, j] of this.map) if (rt.src - j.seen > this.keepS) this.map.delete(k);
    return this;
  }
  get rt() { return { src: this.src, journeys: [...this.map.values()] }; }
}

// ---------------------------------------------------------------- fusion
/**
 * Trains à afficher (horaires théoriques du jour + temps réel), dans une fenêtre
 * autour de maintenant. Format compact (heures relatives à `t`).
 */
export function buildPayload(tt, rt, nowS, sx = null, names = null) {
  const t = Math.round(nowS);
  const today = parisDate(nowS * 1000);
  const out = [];
  const byKey = new Map(); // date|numéro -> train
  for (const date of [addDays(today, -1), today]) {
    const o = serviceOrigin(date);
    for (const trip of tt.trips) {
      const s = trip.stops;
      const t0 = o + s[0][2], t1 = o + s[s.length - 1][1];
      if (t1 < t - PAST_S - 8 * 3600 || t0 > t + AHEAD_S) continue; // pré-filtre large (retards, trajets précédents)
      if (!tt.runs(trip, date)) continue;
      const tr = {
        id: date + '-' + trip.num, date, num: trip.num, cat: trip.cat, route: trip.route, ext: trip.ext,
        stops: s.map(([uic, a, d]) => ({ uic, aA: o + a, aD: o + d })),
      };
      out.push(tr);
      byKey.set(date + '|' + trip.num, tr);
    }
  }
  // Temps réel
  let matched = 0, added = 0;
  for (const j of rt?.journeys || []) {
    let tr = byKey.get(j.date + '|' + j.num);
    if (!tr) {
      // Train absent des horaires théoriques (train ajouté, de remplacement…) :
      // retenu s'il reste en France et n'est pas un Transilien
      if (!j.cat || j.calls.length < 2 || j.calls.some((c) => !c.uic.startsWith('87'))) continue;
      if (!j.extraJourney && j.cat !== 'inoui' && j.cat !== 'ic') continue;
      tr = {
        id: j.date + '-' + j.num, date: j.date, num: j.num, cat: highSpeedName(j.cat, j.num), route: -1, added: true,
        stops: j.calls.map((c) => ({ uic: c.uic, aA: c.aA ?? c.aD, aD: c.aD ?? c.aA, name: c.name })),
      };
      out.push(tr);
      byKey.set(j.date + '|' + j.num, tr);
      added++;
    } else matched++;
    tr.rec = j.rec;
    tr.rt = true;
    if (j.cancelled) tr.cancelled = true;
    let k = 0;
    for (const c of j.calls) {
      let idx = -1;
      for (let i = k; i < tr.stops.length; i++) if (tr.stops[i].uic === c.uic) { idx = i; break; }
      if (idx < 0) {
        if (!c.extra) continue;
        // arrêt ajouté : inséré à sa place
        idx = k;
        tr.stops.splice(idx, 0, { uic: c.uic, aA: c.aA ?? c.aD, aD: c.aD ?? c.aA, name: c.name, extra: true });
      }
      const st = tr.stops[idx];
      if (c.eA != null) st.eA = c.eA;
      if (c.eD != null) st.eD = c.eD;
      if (c.qA) st.qA = c.qA;
      if (c.qD) st.qD = c.qD;
      if (c.x || j.cancelled) st.x = true;
      k = idx + 1;
    }
  }
  // Fenêtre finale, avec les heures temps réel
  const last = (tr) => { const s = tr.stops[tr.stops.length - 1]; return s.eA ?? s.aA; };
  const first = (tr) => tr.stops[0].eD ?? tr.stops[0].aD;
  markCoupled(out);
  const inWindow = (tr) => last(tr) >= t - PAST_S && first(tr) <= t + AHEAD_S;
  let list = out.filter(inWindow);

  // Messages voyageurs, rattachés par numéro de train (pas de date dans le flux :
  // la période de validité doit couvrir le trajet)
  const situations = [], sitIdx = new Map();
  if (sx?.length) {
    const byNum = new Map();
    for (const s of sx) for (const n of s.nums) { if (!byNum.has(n)) byNum.set(n, []); byNum.get(n).push(s); }
    for (const tr of out) {
      const cand = byNum.get(tr.num);
      if (!cand) continue;
      for (const s of cand) {
        if ((s.start != null && s.start > last(tr)) || (s.end != null && s.end < first(tr))) continue;
        if (!concerns(s, tr, names)) continue;
        if (!sitIdx.has(s)) sitIdx.set(s, situations.push(s) - 1);
        (tr.msgs ||= []).push(sitIdx.get(s));
      }
    }
  }
  // Rame réutilisée : trajet précédent probable (et ses propres trajets précédents)
  if (names) {
    const byId = new Map(out.map((tr) => [tr.id, tr]));
    const extra = new Set();
    const resolve = (tr, depth) => {
      if (depth > 3 || tr.prev !== undefined) return;
      tr.prev = [];
      const msg = (tr.msgs || []).map((i) => situations[i]).find((s) => REUSE.test(s.desc) || REUSE.test(s.summary));
      if (!msg) return;
      const m = (msg.desc + ' ' + msg.summary).match(REUSE);
      let st = m[1] ? stationByName(m[1], names) : [];
      if (!st.length) st = [tr.stops[0].uic];
      // gares d'un même pôle (ex. Paris Montparnasse Hall 1-2 / Vaugirard)
      const key = norm(names.get(st[0]) || '').split(' ').slice(0, 2).join(' ');
      for (const [uic, nm] of names) if (key && norm(nm).startsWith(key)) st.push(uic);
      tr.prev = previousTrip(tr, out, new Set(st));
      tr.prevAt = st[0];
      for (const id of tr.prev) {
        const p = byId.get(id);
        if (!p) continue;
        if (!inWindow(p)) extra.add(p);
        resolve(p, depth + 1);
      }
    };
    for (const tr of list) resolve(tr, 0);
    list = [...list, ...extra];
  }
  const sitOut = [], sitMap = new Map();
  const msgIdx = (i) => { if (!sitMap.has(i)) { const s = situations[i]; sitMap.set(i, sitOut.push([s.sev, s.summary, s.desc]) - 1); } return sitMap.get(i); };
  const routes = new Map();
  const trains = list.map((tr) => {
    if (tr.route >= 0 && !routes.has(tr.route)) routes.set(tr.route, tt.routes[tr.route]);
    const rel = (x) => (x == null ? null : x - t);
    return [
      tr.id, tr.num, tr.cat, tr.route,
      tr.stops.map((s) => [s.uic, rel(s.aA), rel(s.aD), rel(s.eA), rel(s.eD), s.qA || '', s.qD || '', (s.x ? 1 : 0) | (s.extra ? 2 : 0), ...(s.name ? [s.name] : [])]),
      (tr.cancelled ? 1 : 0) | (tr.rt ? 2 : 0) | (tr.added ? 4 : 0),
      tr.rec != null ? tr.rec - t : null,
      tr.cp || [],
      (tr.msgs || []).map(msgIdx),
      tr.prev?.length ? [tr.prev, tr.prevAt] : null,
      tr.ext || null, // [origine, destination] à l'étranger (trains internationaux)
    ];
  });
  return {
    t, src: rt?.src ?? null,
    routes: Object.fromEntries(routes),
    trains,
    situations: sitOut,
    stats: { trains: trains.length, realtime: matched + added, added, messages: sitOut.length, reused: list.filter((tr) => tr.prev?.length).length },
  };
}

/**
 * Nom d'un train à grande vitesse absent des horaires (le flux temps réel ne dit que
 * « grande vitesse ») : Lyria (92xx, 97xx) et ICE (95xx) d'après leur numéro.
 */
export function highSpeedName(cat, num) {
  if (cat !== 'inoui') return cat;
  if (/^9[27]\d\d$/.test(num)) return 'lyria';
  if (/^95\d\d$/.test(num)) return 'ice';
  return cat;
}

/**
 * Rames couplées (unité multiple) : chaque rame porte son numéro et elles roulent
 * ensemble sur une partie du trajet. Deux trains ne pouvant pas occuper la même voie à
 * la même minute, deux trains (ou plus) qui quittent la même gare à la même heure pour
 * arriver ensemble à la même gare suivante sont attelés, où que ce soit sur le trajet
 * (départ de Paris, mais aussi jonction ou séparation en cours de route). Trois rames
 * attelées forment un groupe de trois.
 * Limite : deux rames attelées sous un seul numéro ne sont pas repérables (la
 * composition n'est pas publiée en données ouvertes).
 */
export function markCoupled(list) {
  const groups = new Map();
  for (const tr of list) {
    if (!HIGH_SPEED.has(tr.cat) || tr.stops.length < 2 || tr.cancelled) continue;
    const s = tr.stops;
    for (let i = 0; i < s.length - 1; i++) {
      if (s[i].aD == null || s[i + 1].aA == null) continue;
      const k = s[i].uic + '|' + s[i].aD + '|' + s[i + 1].uic + '|' + s[i + 1].aA;
      if (!groups.has(k)) groups.set(k, new Set());
      groups.get(k).add(tr);
    }
  }
  for (const set of groups.values()) {
    if (set.size < 2) continue;
    const g = [...set];
    for (const tr of g) tr.cp = [...new Set([...(tr.cp || []), ...g.filter((o) => o !== tr).map((o) => o.id)])];
  }
}
