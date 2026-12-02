/**
 * Statistiques de circulation (sans dépendance au navigateur : testé dans test/stats.test.mjs).
 *
 * On compte les trains tels qu'ils sont dessinés sur la carte : une rame à quai au
 * terminus n'est comptée qu'une fois, deux TGV couplés forment un seul train.
 */

export const LATE_IDF = 120; // s : seuil « en retard » métro, RER, Transilien (comme le halo de la carte)
export const LATE_GL = 300; // s : grandes lignes (comme le halo de la carte)
export const GL_GROUPS = [
  ['tgv', 'TGV et OUIGO', ['inoui', 'ouigo']],
  ['intl', 'Lyria et ICE', ['lyria', 'ice']],
  ['ic', 'Intercités', ['ic', 'icn']],
  ['ter', 'TER', ['ter']],
];

const lineStat = () => ({ n: 0, timed: 0, late: 0, stopped: 0, atStation: 0, delaySum: 0, dests: new Map(), at: new Map(), next: new Map() });

/**
 * @param idf positions métro/RER/Transilien ([{ j, s }], LiveState.positions)
 * @param glList positions grandes lignes ([{ tr, s }], Mainline.positions) ou null
 * @param modeOf (ligne) → 'metro' | 'rer' | 'train'
 */
export function summarize(idf, glList, modeOf) {
  const out = {
    total: 0, late: 0, stopped: 0,
    // trains qui ont un horaire théorique (RER, Transilien) : seuls à pouvoir être « en retard ».
    // Le métro n'en a pas (positions reconstituées à partir des prochains passages).
    timed: { n: 0, late: 0, stopped: 0 },
    modes: { metro: 0, rer: 0, train: 0, gl: 0 },
    lines: new Map(),
    gl: { late: 0, cats: Object.fromEntries(GL_GROUPS.map(([k]) => [k, 0])) },
  };
  for (const { j, s } of idf || []) {
    const mode = modeOf(j.line);
    if (!mode || !(mode in out.modes)) continue;
    out.modes[mode]++;
    out.total++;
    let L = out.lines.get(j.line);
    if (!L) out.lines.set(j.line, (L = lineStat()));
    L.n++;
    const late = s.delay >= LATE_IDF, stopped = !!(s.stopped || s.queued);
    if (late) { L.late++; out.late++; }
    if (stopped) { L.stopped++; out.stopped++; }
    if (!j.virtual) { L.timed++; out.timed.n++; if (late) out.timed.late++; if (stopped) out.timed.stopped++; }
    if (s.delay > 0) L.delaySum += s.delay;
    // destinations (le sens publié ne suit pas toujours les branches : RER A vers Chessy
    // et vers Saint-Germain peuvent porter le même)
    L.dests.set(j.dest, (L.dests.get(j.dest) || 0) + 1);
    // trains à quai et en approche, par gare (schéma de la ligne)
    if (s.kind === 'station' && s.st) { L.atStation++; L.at.set(s.st, (L.at.get(s.st) || 0) + 1); }
    else if (s.to) L.next.set(s.to, (L.next.get(s.to) || 0) + 1);
  }
  for (const { tr, s } of glList || []) {
    out.modes.gl++;
    out.total++;
    const g = GL_GROUPS.find(([, , cats]) => cats.includes(tr.cat));
    if (g) out.gl.cats[g[0]]++;
    if (s.delay >= LATE_GL) { out.gl.late++; out.late++; }
  }
  return out;
}

/**
 * Intervalle moyen (min) entre les prochains passages annoncés, d'après leurs heures (s).
 * Il en faut au moins 2 dans l'heure qui vient. L'horizon des données IDFM est court
 * (souvent 2 ou 3 passages pour le métro) : on ne compte pas « les passages de l'heure »,
 * qui seraient sous-estimés.
 */
export function headway(times, now, max = 6) {
  const t = times.filter((x) => x >= now - 60 && x <= now + 3600).sort((a, b) => a - b).slice(0, max);
  if (t.length < 2) return null;
  const m = (t[t.length - 1] - t[0]) / (t.length - 1) / 60;
  // deux passages seulement, très rapprochés : souvent un doublon des données
  if (t.length === 2 && m < 1.5) return null;
  return m > 0 ? m : null;
}

/** « toutes les 3 min », « toutes les 12 min »… */
export function headwayTxt(m) {
  if (m == null) return '';
  return `toutes les ${m < 1.5 ? '1 à 2' : Math.round(m)} min`;
}

/** Destinations les plus fréquentes (Map destination → nombre). */
export function topDests(map, n = 2) {
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([d]) => d);
}
