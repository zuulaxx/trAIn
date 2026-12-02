/**
 * Récupération et compactage du flux temps réel IDFM (SIRI Estimated Timetable).
 *
 * Le flux global (/marketplace/estimated-timetable?LineRef=ALL) contient TOUS les
 * véhicules d'Île-de-France (~15 000 courses, ~10 Mo). On le lit en flux (streaming)
 * et on ne garde que les lignes affichées, sous une forme compacte :
 *
 *   {
 *     t:   heure de récupération (epoch s),
 *     src: horodatage de la réponse IDFM (epoch s),
 *     j: [ [id, ligne, destination, mission, sens, [ [siri, arr, dep, statut, quai, aArr, aDep, prox], ... ], rec ], ... ]
 *   }
 *
 * Les heures sont en secondes relatives à `t` (pour réduire la taille).
 * Statuts : 0 à l'heure, 1 retardé, 2 supprimé, 3 pas d'info, 4 arrivé.
 * prox : observation réelle de la signalisation, bien plus précise que l'heure
 *   prévue : 1 « à l'approche », 2 « à quai », 0 sinon.
 * rec : heure de la dernière mise à jour de la course par l'exploitant.
 *
 * Fonctionne à l'identique dans Node.js (>= 18) et dans Cloudflare Workers.
 */

// Depuis le 2 décembre 2026, sans paramètre, PRIM répond une liste vide : le flux de
// toutes les lignes se demande avec LineRef=ALL (un seul appel, comme avant).
export const PRIM_ET_URL = 'https://prim.iledefrance-mobilites.fr/marketplace/estimated-timetable?LineRef=ALL';

export const LINE_IDS = new Set([
  'C01371', 'C01372', 'C01373', 'C01386', 'C01374', 'C01375', 'C01376', 'C01377', 'C01387',
  'C01378', 'C01379', 'C01380', 'C01381', 'C01382', 'C01383', 'C01384',
  'C01742', 'C01743', 'C01727', 'C01728', 'C01729',
  'C01737', 'C01739', 'C01738', 'C01740', 'C01736', 'C01730', 'C01731', 'C01741', 'C02711',
]);

const STATUS = { ON_TIME: 0, onTime: 0, DELAYED: 1, delayed: 1, CANCELLED: 2, cancelled: 2, NO_REPORT: 3, noReport: 3, ARRIVED: 4, arrived: 4 };

// On garde les passages jusqu'à 15 min dans le passé (pour positionner les trains)
const KEEP_PAST_S = 15 * 60;

const val = (x) => (Array.isArray(x) ? x[0]?.value : x?.value) ?? '';
const num = (x) => (x == null || x === '' || isNaN(x) ? null : Number(x));
const ts = (s) => (s ? Math.round(Date.parse(s) / 1000) : null);

/** Transforme une course SIRI en tableau compact (ou null si inutile). */
export function compactJourney(j, now) {
  const line = val(j.LineRef).split(':')[3];
  if (!LINE_IDS.has(line)) return null;
  const callsIn = j.EstimatedCalls?.EstimatedCall || [];
  const calls = [];
  for (const c of callsIn) {
    const ref = val(c.StopPointRef).split(':');
    const key = ref[2] + ':' + ref[3]; // "Q:22087" ou "SP:47940"
    const arr = ts(c.ExpectedArrivalTime);
    const dep = ts(c.ExpectedDepartureTime);
    const aArr = ts(c.AimedArrivalTime);
    const aDep = ts(c.AimedDepartureTime);
    const t = dep ?? arr ?? aDep ?? aArr;
    if (t == null) continue;
    const st = STATUS[c.DepartureStatus] ?? STATUS[c.ArrivalStatus] ?? 0;
    const quai = val(c.DeparturePlatformName) || val(c.ArrivalPlatformName) || '';
    const note = (val(c.CallNote) + ' ' + val(c.ArrivalProximityText)).toLowerCase();
    const prox = /à quai|a quai/.test(note) ? 2 : /approche/.test(note) ? 1 : 0;
    calls.push([key, arr, dep, st === 0 && STATUS[c.ArrivalStatus] === 2 ? 2 : st, quai, aArr, aDep, t, prox]);
  }
  if (!calls.length) return null;
  calls.sort((a, b) => a[7] - b[7]);
  // On retire les passages trop anciens, en gardant le dernier passé
  let first = 0;
  while (first < calls.length - 1 && calls[first + 1][7] < now - KEEP_PAST_S) first++;
  const kept = calls.slice(first);
  if (kept[kept.length - 1][7] < now - KEEP_PAST_S) return null; // course terminée
  const rel = (x) => (x == null ? null : x - now);
  return [
    val(j.DatedVehicleJourneyRef).replace(':VehicleJourney::', ':').replace(/:LOC$/, ''),
    line,
    val(j.DestinationName) || val(j.DirectionName),
    val(j.VehicleJourneyName) || val(j.JourneyNote),
    val(j.DirectionRef) === 'Retour' ? 'R' : val(j.DirectionRef) === 'Aller' ? 'A' : '',
    kept.map((c) => [c[0], rel(c[1]), rel(c[2]), c[3], c[4], rel(c[5]), rel(c[6]), c[8]]),
    rel(ts(j.RecordedAtTime)),
  ];
}

/**
 * Doublons du flux IDFM (depuis décembre 2026) : chaque course SNCF (RER, Transilien) y
 * figure deux fois, sous le même identifiant avec deux préfixes, « SNCF:… » (suivie en
 * temps réel : passages réels, retards, signaux) et « SNCF_MAGENTA_PRD:… » (copie de
 * l'horaire publiée la nuit, jamais mise à jour). Afficher les deux doublait les RER sur
 * la carte, la moitié figés sur leur horaire. Par ligne et identifiant, on garde la
 * course mise à jour le plus récemment (à égalité, pas la copie « _PRD »).
 * @param {Array} list courses compactes ([id, ligne, …, rec])
 * @returns {{ list: Array, dup: number }}
 */
export function dedupeJourneys(list) {
  const best = new Map();
  const key = (j) => j[1] + '|' + String(j[0]).slice(String(j[0]).indexOf(':') + 1);
  const score = (j) => [j[6] ?? -Infinity, /_PRD:/.test(j[0]) ? 0 : 1];
  for (const j of list) {
    const k = key(j), cur = best.get(k);
    if (!cur) { best.set(k, j); continue; }
    const [a1, b1] = score(j), [a2, b2] = score(cur);
    if (a1 > a2 || (a1 === a2 && b1 > b2)) best.set(k, j);
  }
  return { list: [...best.values()], dup: list.length - best.size };
}

/**
 * Découpe un flux texte JSON en objets « course » sans tout charger en mémoire.
 * Les courses sont les éléments des tableaux "EstimatedVehicleJourney": [ {course}, ... ].
 */
const MARKER = '"EstimatedVehicleJourney":';
export class JourneySplitter {
  constructor(onObject) {
    this.onObject = onObject;
    this.target = -1; // profondeur des objets « course » (détectée)
    this.tail = '';
    this.depth = 0;
    this.inStr = false;
    this.esc = false;
    this.buf = null; // morceaux de l'objet en cours
  }
  push(chunk) {
    let depth = this.depth, inStr = this.inStr, esc = this.esc;
    let target = this.target;
    let start = this.buf ? 0 : -1;
    for (let i = 0, n = chunk.length; i < n; i++) {
      const c = chunk.charCodeAt(i);
      if (inStr) {
        if (esc) esc = false;
        else if (c === 92) esc = true; // \
        else if (c === 34) inStr = false; // "
        continue;
      }
      if (c === 34) inStr = true;
      else if (c === 123 || c === 91) { // { [
        depth++;
        if (c === 91 && depth !== target + 1) {
          const before = i >= MARKER.length ? chunk.slice(i - MARKER.length, i) : (this.tail + chunk.slice(0, i)).slice(-MARKER.length);
          if (before === MARKER) this.target = target = depth + 1;
        }
        if (c === 123 && depth === target && start < 0) { start = i; this.buf = []; }
      } else if (c === 125 || c === 93) { // } ]
        if (c === 125 && depth === target && start >= 0) {
          this.buf.push(chunk.slice(start, i + 1));
          const text = this.buf.join('');
          this.buf = null; start = -1;
          this.onObject(text);
        }
        depth--;
      }
    }
    if (start >= 0) this.buf.push(chunk.slice(start));
    this.tail = (this.tail + chunk).slice(-MARKER.length);
    this.depth = depth; this.inStr = inStr; this.esc = esc;
  }
}

/** Extraction rapide de la ligne sans parser l'objet (filtrage avant JSON.parse). */
function quickLine(text) {
  const i = text.indexOf('STIF:Line::');
  if (i < 0) return null;
  return text.slice(i + 11, text.indexOf(':', i + 11));
}

/**
 * Appelle PRIM et renvoie l'objet compact.
 * @param {object} o
 * @param {string} o.apiKey  clé PRIM
 * @param {typeof fetch} [o.fetch]
 */
export async function fetchLive({ apiKey, fetch: f = fetch, url = PRIM_ET_URL, timeoutMs = 60_000 } = {}) {
  const started = Date.now();
  // Délai maximal : sans lui, un flux qui se bloque immobilise les mises à jour
  // pendant 5 minutes (délai par défaut de Node).
  const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
  const res = await f(url, { signal, headers: { apikey: apiKey, accept: 'application/json', 'accept-encoding': 'gzip' } });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    const err = new Error(`PRIM HTTP ${res.status}: ${body}`);
    err.status = res.status;
    throw err;
  }
  const now = Math.round(Date.now() / 1000);
  const out = [];
  let src = null, total = 0;
  const splitter = new JourneySplitter((text) => {
    total++;
    if (!LINE_IDS.has(quickLine(text))) return;
    try {
      const c = compactJourney(JSON.parse(text), now);
      if (c) out.push(c);
    } catch { /* objet illisible : ignoré */ }
  });
  const decoder = new TextDecoder();
  let head = '';
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const s = decoder.decode(value, { stream: true });
    if (head.length < 400) head += s.slice(0, 400);
    splitter.push(s);
  }
  splitter.push(decoder.decode());
  const m = head.match(/"ResponseTimestamp":"([^"]+)"/);
  if (m) src = ts(m[1]);
  const { list, dup } = dedupeJourneys(out);
  return {
    t: now,
    src: src ?? now,
    stats: { total, kept: list.length, dup, ms: Date.now() - started, quota: num(res.headers.get('x-ratelimit-remaining-day')), reset: num(res.headers.get('ratelimit-reset')) },
    j: list,
  };
}

/**
 * Rythme du flux IDFM (mesuré) : le flux global est régénéré toutes les 2 minutes,
 * aux minutes paires (+ 1 s), et devient disponible environ 11 à 17 s plus tard.
 * L'interroger entre deux régénérations renvoie exactement les mêmes données : il
 * faut donc l'appeler juste après chaque régénération, et pas à intervalle fixe
 * (sinon on peut récupérer un flux qui a déjà presque 2 min, et le garder 2 min de plus).
 */
export const FEED_PERIOD_S = 120;
export const PUBLISH_LAG_S = 16;
const RETRY_S = 5; // flux pas encore régénéré : nouvel essai
const QUOTA_RESERVE = 15;

/** Pause de nuit (≈ 1h45–4h45, 2h45–4h45 les nuits de vendredi/samedi, heure de Paris). */
export function nightPause(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(date).map((p) => [p.type, p.value]));
  const m = Number(parts.hour) * 60 + Number(parts.minute);
  const nightStart = parts.weekday === 'Sat' || parts.weekday === 'Sun' ? 2 * 60 + 45 : 60 + 45;
  return m >= nightStart && m < 4 * 60 + 45;
}

/**
 * Délai (ms) avant le prochain appel à PRIM, calé sur la régénération du flux.
 * @param {object} o
 * @param {number} o.nowMs
 * @param {number|null} o.srcS       horodatage IDFM (ResponseTimestamp) des dernières données
 * @param {number} [o.same]          nombre d'appels successifs qui ont renvoyé ce même flux
 * @param {number} [o.errors]        nombre d'erreurs successives
 * @param {number|null} [o.remaining] appels restants (quota du jour)
 * @param {number|null} [o.resetS]   secondes avant la remise à zéro du quota
 */
export function nextFetchDelay({ nowMs, srcS = null, same = 0, errors = 0, remaining = null, resetS = null }) {
  if (nightPause(new Date(nowMs))) return 60_000;
  if (errors) return Math.min(120, 10 * 2 ** (errors - 1)) * 1000;
  if (srcS == null) return 0;
  // Le flux n'était pas encore régénéré : on réessaie vite, puis on espace
  // (si IDFM est bloqué, inutile de consommer le quota).
  if (same) return (same <= 4 ? RETRY_S : 60) * 1000;
  // Quota : si les appels restants ne suffisent pas pour toutes les régénérations
  // jusqu'à la remise à zéro, on n'en prend qu'une sur deux (ou trois…).
  let skip = 1;
  if (remaining != null && resetS != null) {
    const usable = remaining - QUOTA_RESERVE;
    if (usable <= 0) return 600_000;
    skip = Math.max(1, Math.ceil(((resetS / FEED_PERIOD_S) * 1.1) / usable));
  }
  const now = nowMs / 1000;
  let target = srcS + skip * FEED_PERIOD_S + PUBLISH_LAG_S;
  // Données déjà anciennes (serveur en veille…) : prochaine régénération
  if (target < now - FEED_PERIOD_S) target = Math.ceil((now - PUBLISH_LAG_S) / FEED_PERIOD_S) * FEED_PERIOD_S + PUBLISH_LAG_S;
  return Math.max(0, (target - now) * 1000);
}
