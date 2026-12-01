/**
 * Grandes lignes SNCF (TGV INOUI, OUIGO, Intercités, TER) au départ ou à l'arrivée
 * de Paris : horaires théoriques (GTFS SNCF, voir scripts/build-france.mjs) +
 * temps réel SNCF (flux SIRI Lite « Estimated Timetable », données ouvertes,
 * sans clé : retards, suppressions, voies de départ et d'arrivée).
 */

export const SIRI_URL = 'https://proxy.transport.data.gouv.fr/resource/sncf-siri-lite-estimated-timetable';
export const PARIS = new Set(['87271007', '87113001', '87686006', '87686667', '87547000', '87391003', '87391102', '87384008']);
const HIGH_SPEED = new Set(['inoui', 'ouigo']);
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
  const trips = raw.trips.map(([num, cat, route, stops, days]) => ({ num, cat, route, stops, days: Buffer.from(days, 'base64') }));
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
  return { src, journeys };
}

/** Télécharge et lit le flux temps réel SNCF. */
export async function fetchSncf({ fetch = globalThis.fetch, url = SIRI_URL, timeoutMs = 60_000 } = {}) {
  const res = await fetch(url, { headers: { 'accept-encoding': 'gzip' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error('SNCF temps réel : HTTP ' + res.status);
  const xml = await res.text();
  return { ...parseSiri(xml), bytes: xml.length };
}

// ---------------------------------------------------------------- fusion
/**
 * Trains à afficher (horaires théoriques du jour + temps réel), dans une fenêtre
 * autour de maintenant. Format compact (heures relatives à `t`).
 */
export function buildPayload(tt, rt, nowS) {
  const t = Math.round(nowS);
  const today = parisDate(nowS * 1000);
  const out = [];
  const byKey = new Map(); // date|numéro -> train
  for (const date of [addDays(today, -1), today]) {
    const o = serviceOrigin(date);
    for (const trip of tt.trips) {
      const s = trip.stops;
      const t0 = o + s[0][2], t1 = o + s[s.length - 1][1];
      if (t1 < t - PAST_S - 3 * 3600 || t0 > t + AHEAD_S) continue; // pré-filtre large (retards)
      if (!tt.runs(trip, date)) continue;
      const tr = {
        id: date + '-' + trip.num, date, num: trip.num, cat: trip.cat, route: trip.route,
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
        id: j.date + '-' + j.num, date: j.date, num: j.num, cat: j.cat, route: -1, added: true,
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
  const list = out.filter((tr) => last(tr) >= t - PAST_S && first(tr) <= t + AHEAD_S);
  markCoupled(list);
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
    ];
  });
  return {
    t, src: rt?.src ?? null,
    routes: Object.fromEntries(routes),
    trains,
    stats: { trains: trains.length, realtime: matched + added, added },
  };
}

/**
 * TGV en unité multiple : deux rames couplées portent chacune leur numéro et
 * partent (ou arrivent) ensemble. Repérés par une même heure à une gare parisienne
 * et une même gare suivante (ou précédente).
 */
export function markCoupled(list) {
  const groups = new Map();
  for (const tr of list) {
    if (!HIGH_SPEED.has(tr.cat) || tr.stops.length < 2 || tr.cancelled) continue;
    const s = tr.stops, n = s.length - 1;
    if (PARIS.has(s[0].uic)) {
      const k = 'D' + s[0].uic + '|' + s[0].aD + '|' + s[1].uic;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(tr);
    }
    if (PARIS.has(s[n].uic)) {
      const k = 'A' + s[n].uic + '|' + s[n].aA + '|' + s[n - 1].uic;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(tr);
    }
  }
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    for (const tr of g) tr.cp = [...new Set([...(tr.cp || []), ...g.filter((o) => o !== tr).map((o) => o.id)])];
  }
}
