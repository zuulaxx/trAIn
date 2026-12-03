#!/usr/bin/env node
/**
 * Recalage des tracés sur les voies réelles (OpenStreetMap).
 *
 *   node scripts/fix-osm.mjs        (après build-network.mjs)
 *
 * Le référentiel officiel IDFM et les tracés GTFS sont schématiques à quelques
 * endroits, surtout en souterrain (ligne 14 au sud, ligne 13 à Saint-Denis, ligne 1
 * à l'Étoile…) : jusqu'à 120 m, voire 300 m, de la voie réelle. OpenStreetMap trace
 * chaque voie, en tunnel comme sur pont.
 *
 * Pour chaque tronçon entre deux gares :
 *  - écart au 90e centile ≤ 15 m d'une voie OSM : conservé ;
 *  - sinon, itinéraire recalculé sur les voies OSM (métro : uniquement les voies de la
 *    ligne), en restant dans le couloir du tracé d'origine. Il est retenu si sa longueur
 *    est cohérente.
 * La ligne dessinée est corrigée au même endroit. Sans accès à OSM, rien ne change.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Network, decodePolyline } from '../public/js/network.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'public', 'data', 'network.json');
const CACHE = path.join(ROOT, '.cache', 'osm', 'rails-all.json');
const OVERPASS = ['https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
// Quais des gares et stations (contour, niveau) : point d'arrêt des trains au milieu du quai réel
const PLATFORM_CACHE = path.join(ROOT, '.cache', 'osm', 'platforms.json');
const PLATFORM_QUERY = '[out:json][timeout:300][bbox:48.10,1.40,49.25,3.60];(way["railway"="platform"];way["public_transport"="platform"]["subway"="yes"];way["public_transport"="platform"]["train"="yes"];);out tags geom;';
// toutes les voies, de service comprises (aiguillages, voies de gare : continuité de l'itinéraire)
const QUERY = '[out:json][timeout:300][bbox:48.10,1.40,49.25,3.60];way["railway"~"^(rail|subway|light_rail)$"];out tags geom;';

const R = 6371008.8, rad = (d) => (d * Math.PI) / 180;
const dist = (a, b) => { const x = rad(b[0] - a[0]) * Math.cos(rad((a[1] + b[1]) / 2)), y = rad(b[1] - a[1]); return Math.hypot(x, y) * R; };
function segDist(p, a, b) {
  const k = Math.cos(rad(p[1]));
  const ax = a[0] * k, bx = b[0] * k, px = p[0] * k, dx = bx - ax, dy = b[1] - a[1], L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (p[1] - a[1]) * dy) / L)) : 0;
  return dist(p, [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
}
function encodePolyline(pts) {
  let out = '', plat = 0, plon = 0;
  const enc = (v) => { v = v < 0 ? ~(v << 1) : v << 1; let s = ''; while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; } return s + String.fromCharCode(v + 63); };
  for (const [lon, lat] of pts) { const la = Math.round(lat * 1e5), lo = Math.round(lon * 1e5); out += enc(la - plat) + enc(lo - plon); plat = la; plon = lo; }
  return out;
}
function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]];
  while (st.length) {
    const [s, e] = st.pop(); let md = 0, mi = -1;
    for (let i = s + 1; i < e; i++) { const d = segDist(pts[i], pts[s], pts[e]); if (d > md) { md = d; mi = i; } }
    if (md > tol && mi > 0) { keep[mi] = 1; st.push([s, mi], [mi, e]); }
  }
  return pts.filter((_, i) => keep[i]);
}
function resample(pts, step) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const d = dist(pts[i - 1], pts[i]), n = Math.floor(d / step);
    for (let k = 1; k <= n; k++) { const t = (k * step) / d; out.push([pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t]); }
    out.push(pts[i]);
  }
  return out;
}

/** Index spatial de segments : distance d'un point à la polyligne la plus proche. */
function segIndex(lines) {
  const C = 0.002, g = new Map();
  for (const cs of lines) for (let i = 0; i < cs.length - 1; i++) {
    const a = cs[i], b = cs[i + 1];
    for (let x = Math.floor(Math.min(a[0], b[0]) / C); x <= Math.floor(Math.max(a[0], b[0]) / C); x++) for (let y = Math.floor(Math.min(a[1], b[1]) / C); y <= Math.floor(Math.max(a[1], b[1]) / C); y++) {
      const k = x + ':' + y; if (!g.has(k)) g.set(k, []); g.get(k).push([a, b]);
    }
  }
  return (p, r = 2) => {
    let best = Infinity; const cx = Math.floor(p[0] / C), cy = Math.floor(p[1] / C);
    for (let x = cx - r; x <= cx + r; x++) for (let y = cy - r; y <= cy + r; y++) for (const [a, b] of g.get(x + ':' + y) || []) { const d = segDist(p, a, b); if (d < best) best = d; }
    return best;
  };
}

/** Même index, mais seules comptent les voies orientées comme le tracé (± 30°). */
function segIndexDir(lines) {
  const C = 0.002, g = new Map();
  for (const cs of lines) for (let i = 0; i < cs.length - 1; i++) {
    const a = cs[i], b = cs[i + 1], brg = Math.atan2(b[1] - a[1], (b[0] - a[0]) * Math.cos(rad(a[1])));
    for (let x = Math.floor(Math.min(a[0], b[0]) / C); x <= Math.floor(Math.max(a[0], b[0]) / C); x++) for (let y = Math.floor(Math.min(a[1], b[1]) / C); y <= Math.floor(Math.max(a[1], b[1]) / C); y++) {
      const k = x + ':' + y; if (!g.has(k)) g.set(k, []); g.get(k).push([a, b, brg]);
    }
  }
  return (p, brg) => {
    let best = Infinity; const cx = Math.floor(p[0] / C), cy = Math.floor(p[1] / C);
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const [a, b, sb] of g.get(x + ':' + y) || []) {
      let da = Math.abs(sb - brg) % Math.PI; if (da > Math.PI / 2) da = Math.PI - da;
      if (da > 0.52) continue;
      const d = segDist(p, a, b); if (d < best) best = d;
    }
    return best;
  };
}

/** Graphe des voies (sommets = nœuds OSM, partagés entre voies qui se raccordent). */
function graph(ways) {
  const key = (p) => p[0].toFixed(7) + ',' + p[1].toFixed(7);
  const nodes = new Map();
  const node = (p) => { const k = key(p); if (!nodes.has(k)) nodes.set(k, { p, adj: [] }); return k; };
  const ends = [], endLvl = new Map();
  for (const w of ways) {
    // voies de service : utilisables pour la continuité, mais évitées ; w.wt : préférence
    // (voies propres d'une ligne de RER plus « courtes », voies d'une autre ligne évitées)
    const raw = w.pts || w, wt = (w.service ? 3 : 1) * (w.wt || 1);
    // points intermédiaires tous les 20 m : départ et arrivée au plus près de la gare, même
    // sur une voie OSM décrite par quelques points espacés (RER A à Châtelet : 4 sur 450 m)
    const pts = [raw[0]];
    for (let i = 1; i < raw.length; i++) {
      const a = raw[i - 1], b = raw[i], n = Math.floor(dist(a, b) / 20);
      for (let j = 1; j <= n; j++) pts.push([a[0] + ((b[0] - a[0]) * j) / (n + 1), a[1] + ((b[1] - a[1]) * j) / (n + 1)]);
      pts.push(b);
    }
    let prev = null;
    for (const p of pts) { const k = node(p); if (w.own) nodes.get(k).own = true; if (prev && prev !== k) { const d = dist(nodes.get(prev).p, p); nodes.get(prev).adj.push([k, d * wt]); nodes.get(k).adj.push([prev, d * wt]); } prev = k; }
    ends.push(key(pts[0]), key(pts[pts.length - 1]));
    for (const e of [key(pts[0]), key(pts[pts.length - 1])]) endLvl.set(e, w.lvl ?? 0);
    for (const p of pts) { const n = nodes.get(key(p)); if (n.lvl == null) n.lvl = w.lvl ?? 0; }
  }
  const C = 0.003, cells = new Map();
  for (const [k, n] of nodes) { const c = Math.floor(n.p[0] / C) + ':' + Math.floor(n.p[1] / C); if (!cells.has(c)) cells.set(c, []); cells.get(c).push(k); }
  // extrémités de voies non raccordées dans OSM (≤ 8 m d'un autre nœud) : raccord
  for (const k of new Set(ends)) {
    const n = nodes.get(k), cx = Math.floor(n.p[0] / C), cy = Math.floor(n.p[1] / C);
    const linked = new Set([k, ...n.adj.map((e) => e[0])]);
    let best = null;
    const lv = endLvl.get(k) ?? 0;
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const k2 of cells.get(x + ':' + y) || []) { if (linked.has(k2)) continue; if (((nodes.get(k2).lvl ?? 0) < 0) !== (lv < 0)) continue; /* tunnel contre surface */ const d = dist(n.p, nodes.get(k2).p); if (d <= 8 && (!best || d < best.d)) best = { k2, d }; }
    if (best) { n.adj.push([best.k2, best.d + 2]); nodes.get(best.k2).adj.push([k, best.d + 2]); }
  }
  const near = (p, maxD, ownOnly = false) => {
    let best = null; const cx = Math.floor(p[0] / C), cy = Math.floor(p[1] / C);
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const k of cells.get(x + ':' + y) || []) { if (ownOnly && !nodes.get(k).own) continue; const d = dist(p, nodes.get(k).p); if (d <= maxD && (!best || d < best.d)) best = { k, d }; }
    return best;
  };
  return { nodes, near };
}

/** Plus court chemin sur les voies, pénalisé hors du couloir du tracé d'origine. */
function route(g, from, to, corridor, limit, wide = false) {
  // départ et arrivée sur la voie propre de la ligne si elle est proche (quais voisins
  // d'une autre ligne dans un pôle : on ne part pas de la mauvaise voie)
  // départ et arrivée : sommet le plus proche sur la voie propre (≤ 100 m : le point GTFS de la
  // gare peut en être loin, RER A à Gare de Lyon), sinon sur n'importe quelle voie
  const pick = (p) => { const one = g.near(p, 100, true) || g.near(p, 200); return one ? [one] : []; };
  const S = pick(from), T = pick(to);
  if (!S.length || !T.length) return null;
  const tgt = new Map(T.map((x) => [x.k, x.d * 1.5]));
  const best = new Map(), prev = new Map(), heap = [];
  const push = (x) => { heap.push(x); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
  for (const x of S) { const c = x.d * 1.5; if (c < (best.get(x.k) ?? Infinity)) { best.set(x.k, c); push([c, x.k]); } }
  let end = null, endCost = Infinity;
  while (heap.length) {
    const [d, k] = pop();
    if (d >= endCost) break;
    if (d > (best.get(k) ?? Infinity) || d > limit) continue;
    if (tgt.has(k) && d + tgt.get(k) < endCost) { endCost = d + tgt.get(k); end = k; }
    const n = g.nodes.get(k);
    for (const [k2, w] of n.adj) {
      const p2 = g.nodes.get(k2).p;
      const off = corridor([(n.p[0] + p2[0]) / 2, (n.p[1] + p2[1]) / 2], 3);
      // couloir élargi pour un RER dont la voie propre est connue : le tracé d'origine peut
      // suivre la ligne voisine, à 50-100 m (A et D entre Gare de Lyon et Châtelet)
      const nd = d + w * (wide ? (off > 250 ? 6 : off > 150 ? 2 : 1) : off > 120 ? 6 : off > 60 ? 2 : 1);
      if (nd < (best.get(k2) ?? Infinity)) { best.set(k2, nd); prev.set(k2, k); push([nd, k2]); }
    }
  }
  if (end == null) return null;
  let pts = [];
  for (let k = end; k != null; k = prev.get(k)) pts.push(g.nodes.get(k).p);
  pts.reverse();
  // boucle aux extrémités : l'itinéraire part sur la voie de l'autre sens, s'éloigne jusqu'à
  // un aiguillage puis repasse devant la gare (RER A à Gare de Lyon) : on part du dernier
  // passage devant la gare, et on s'arrête au premier passage devant l'arrivée
  const trimStart = (P, ref) => {
    let run = 0, cut = 0, best = Infinity, away = 0;
    const d0 = dist(P[0], ref);
    for (let i = 1; i < P.length && run < 600; i++) {
      run += dist(P[i - 1], P[i]);
      const d = dist(P[i], ref);
      away = Math.max(away, d);
      // repassage devant la gare (voie de l'autre sens, à 20-60 m de la première) après
      // s'en être vraiment éloigné : c'est une boucle, pas la voie qui s'approche du quai
      if (away >= d + 80 && d <= d0 + 70 && d < best) { best = d; cut = i; }
    }
    return cut ? P.slice(cut) : P;
  };
  if (wide) { // RER à voies propres connues seulement (le reste du réseau ne change pas)
    pts = trimStart(pts, from);
    pts = trimStart([...pts].reverse(), to).reverse();
  }
  return pts;
}

function overpass(file, query, what) {
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const url of OVERPASS) {
      try {
        console.log(`Téléchargement ${what} OpenStreetMap…`, url);
        execFileSync('curl', ['-sSf', '--max-time', '600', '--retry', '2', '-o', file, '--data-urlencode', 'data=' + query, url], { stdio: 'inherit' });
        if (!JSON.parse(fs.readFileSync(file, 'utf8')).elements) throw new Error('réponse invalide');
        break;
      } catch (e) { fs.rmSync(file, { force: true }); console.warn('  échec :', e.message.split('\n')[0]); }
    }
  }
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')).elements.filter((w) => w.geometry?.length > 1);
}
const loadOsm = () => overpass(CACHE, QUERY, 'des voies');
const loadPlatforms = () => overpass(PLATFORM_CACHE, PLATFORM_QUERY, 'des quais') || [];

function main() {
  const data = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  const ways = loadOsm();
  let ctx = null;
  if (ways) ctx = recalibrate(data, ways);
  else {
    // mise à jour automatique : on échoue plutôt que de publier des tracés non recalés
    if (process.env.CI) { console.error('OpenStreetMap injoignable : mise à jour annulée'); process.exit(1); }
    console.warn('⚠  OpenStreetMap injoignable : tracés IDFM conservés');
  }
  unifyLegs(data, ctx, ways ? loadPlatforms() : [], ways);
  if (ways) elevation(data, ways);
  fs.writeFileSync(OUT, JSON.stringify(data));
  if (ways) buildVoies(ways);
}

/**
 * Voies à quai des gares grandes lignes d'Île-de-France (Paris Bercy : voies P, R, S, T, U,
 * V… ; Gare de Lyon : A à N et 5 à 23), d'après OpenStreetMap (railway:track_ref). Le site
 * pose chaque train à quai sur la voie annoncée par la SNCF et le fait partir ou arriver le
 * long de cette voie. → public/data/voies.json : { uic: { voie: polyligne } }
 */
const VOIES_OUT = path.join(ROOT, 'public', 'data', 'voies.json');
function buildVoies(ways) {
  const FR = path.join(ROOT, 'public', 'data', 'france.json');
  if (!fs.existsSync(FR)) return;
  const stations = JSON.parse(fs.readFileSync(FR, 'utf8')).stations;
  const REF = /^(?:[A-Z]{1,2}|\d{1,2}(?:BIS|TER|[A-Z])?|[A-Z]\d{1,2})$/; // A, 12, 2B, 1BIS, V1… (pas les aiguillages J0003B)
  const tracks = ways.filter((w) => w.tags.railway === 'rail' && REF.test(String(w.tags['railway:track_ref'] || '').toUpperCase()) && !/^(yard|spur)$/.test(w.tags.service || ''))
    .map((w) => ({ ref: String(w.tags['railway:track_ref']).toUpperCase(), pts: w.geometry.map((n) => [n.lon, n.lat]) }));
  const near = (pts, c) => Math.min(...pts.map((p) => dist(p, c)));
  const out = {};
  let nSt = 0, nV = 0;
  const inZone = Object.entries(stations).filter(([, [, lon, lat]]) => lat > 48.1 && lat < 49.25 && lon > 1.4 && lon < 3.6);
  // une voie appartient à la gare la plus proche (Paris Est et Paris Nord à 470 m)
  const closest = (pts) => { let best = null; for (const [u, [, lo, la]] of inZone) { const d = near(pts, [lo, la]); if (!best || d < best.d) best = { u, d }; } return best?.u; };
  for (const [uic, [, lon, lat]] of inZone) {
    const c = [lon, lat];
    const byRef = new Map();
    for (const t of tracks) {
      if (near(t.pts, c) > 700 || closest(t.pts) !== uic) continue;
      if (!byRef.has(t.ref)) byRef.set(t.ref, []);
      byRef.get(t.ref).push(t.pts);
    }
    const voies = {};
    for (const [ref, list] of byRef) {
      // morceaux raccordés bout à bout (même nœud OSM) : le groupe le plus proche de la gare
      const key = (p) => p[0].toFixed(7) + ',' + p[1].toFixed(7);
      const parent = list.map((_, i) => i), find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
      const ends = new Map();
      list.forEach((pts, i) => { for (const p of [pts[0], pts[pts.length - 1]]) { const k = key(p); if (ends.has(k)) parent[find(i)] = find(ends.get(k)); else ends.set(k, i); } });
      const groups = new Map();
      list.forEach((pts, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(pts); });
      let best = null;
      for (const g of groups.values()) { const d = Math.min(...g.map((pts) => near(pts, c))); if (!best || d < best.d) best = { d, g }; }
      if (best.d > 450) continue;
      // chaînage des morceaux en une polyligne (le plus long chemin bout à bout)
      let line = [...best.g[0]];
      const rest = best.g.slice(1);
      for (let changed = true; changed && rest.length;) {
        changed = false;
        for (let i = 0; i < rest.length; i++) {
          const q = rest[i], a = line[0], b = line[line.length - 1];
          if (key(q[0]) === key(b)) line = [...line, ...q.slice(1)];
          else if (key(q[q.length - 1]) === key(b)) line = [...line, ...[...q].reverse().slice(1)];
          else if (key(q[q.length - 1]) === key(a)) line = [...q, ...line.slice(1)];
          else if (key(q[0]) === key(a)) line = [...[...q].reverse(), ...line.slice(1)];
          else continue;
          rest.splice(i, 1); changed = true; break;
        }
      }
      // limitée à 1,5 km autour de la gare
      const keep = line.filter((p) => dist(p, c) <= 1500);
      if (keep.length < 2) continue;
      let len = 0; for (let i = 1; i < keep.length; i++) len += dist(keep[i - 1], keep[i]);
      if (len < 150) continue; // bout de voie : pas une voie à quai
      voies[ref] = encodePolyline(simplify(keep, 1));
      // « 1BIS » s'annonce aussi « 1B »
      const alias = ref.replace(/BIS$/, 'B');
      if (alias !== ref && !byRef.has(alias)) voies[alias] = voies[ref];
      nV++;
    }
    if (Object.keys(voies).length) { out[uic] = voies; nSt++; }
  }
  fs.writeFileSync(VOIES_OUT, JSON.stringify(out));
  console.log(`Voies à quai (grandes lignes) : ${nV} voies dans ${nSt} gares → public/data/voies.json`);
}

/**
 * Une seule géométrie par tronçon, pour les deux sens et pour le dessin de la ligne :
 * le train roule exactement sur le trait dessiné (plus d'écart de 15 à 30 m dans les
 * faisceaux de voies, où le tracé officiel et le tracé des trains prenaient deux voies
 * voisines). Le dessin ne contient plus que les voies parcourues par les trains de
 * voyageurs : voies de service, de garage et raccordements d'ateliers disparaissent.
 * Pour chaque paire de gares, on garde le tracé le plus proche des voies réelles (OSM).
 */
function unifyLegs(data, ctx, platforms = [], ways = null) {
  const net = new Network(data);
  const groups = new Map(); // ligne|a|b (non orienté) -> [{ pi, k, a, pts }]
  data.patterns.forEach((p, pi) => {
    for (let k = 0; k < p.st.length - 1; k++) {
      const key = p.line + '|' + [p.st[k], p.st[k + 1]].sort().join('|');
      const pts = net.legPoints(net.patterns[pi], k);
      if (!pts || pts.length < 2) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ pi, k, a: p.st[k], pts, n: p.n || 1 });
    }
  });
  const shapes = [], index = new Map();
  const addShape = (pts) => { const enc = encodePolyline(simplify(pts, 1.5)); if (!index.has(enc)) { index.set(enc, shapes.length); shapes.push(enc); } return index.get(enc); };
  const ref = {};
  const chosen = new Map(); // ligne|a|b -> { line, a, b, pts, list }
  for (const [key, list] of groups) {
    const line = key.split('|')[0];
    // tracé de référence : le plus proche des voies réelles, sinon celui de la mission la plus fréquente
    let best = null;
    const seenPts = new Set();
    for (const c of list) {
      const sig = c.pts.length + ':' + c.pts[0] + c.pts[c.pts.length - 1];
      if (seenPts.has(sig)) continue;
      seenPts.add(sig);
      let score = -c.n / 1e6;
      if (ctx) {
        const rs = resample(c.pts, 25);
        const devs = rs.map((q) => ctx(line).idx(q)).sort((x, y) => x - y);
        score += devs[Math.floor(devs.length * 0.9)] ?? 0;
        // saut en ligne droite loin des voies (arrêt GTFS placé sur le quai d'une autre ligne,
        // RER B à Massy-Palaiseau : 470 m à travers le faisceau) : le p90 ne le voit pas
        score += Math.max(0, (devs[devs.length - 1] ?? 0) - 25) * 0.5;
        // RER : un tracé qui délaisse les voies propres de la ligne toutes proches (< 150 m)
        // est pénalisé (RER E sur les voies du A entre La Défense et Nanterre-La-Folie)
        const own = ctx(line).ownIdx;
        if (own) {
          const off = rs.map((q) => { const o = own(q); return o > 12 && o < 150; });
          score += 20 * off.filter(Boolean).length / rs.length;
          // longue portion (≥ 100 m) sur la voie d'une autre ligne, la sienne juste à côté
          // (RER B sur les voies du RER C à Massy-Palaiseau) : fortement pénalisée
          let run = 0, worst = 0; for (const o of off) { run = o ? run + 25 : 0; worst = Math.max(worst, run); }
          if (worst >= 100) score += worst / 10;
        }
      }
      if (!best || score < best.score) best = { c, score };
    }
    const [, x, y] = key.split('|');
    chosen.set(key, { line, a: best.c.a, b: best.c.a === x ? y : x, pts: best.c.pts, list });
  }
  const depth = ways ? elevationFinder(net, ways) : null;
  const anchors = ctx ? platformAnchors(chosen, platforms, data.stations, depth) : new Map();
  if (ctx) snapStations(chosen, ctx, data.stations, anchors);
  cleanJunctions(chosen);
  // quais confirmés : point d'arrêt final à moins de 25 m du milieu du quai (sinon le quai
  // retenu n'est probablement pas le bon et n'est pas utilisé)
  const finalJ = new Map();
  for (const g of chosen.values()) { finalJ.set(g.line + '|' + g.a, g.pts[0]); finalJ.set(g.line + '|' + g.b, g.pts[g.pts.length - 1]); }
  for (const [k, pl] of [...anchors]) if (!finalJ.has(k) || dist(finalJ.get(k), pl.c) > 25) anchors.delete(k);
  // lissage d'abord (décrochements, angles impossibles), puis quais redressés en dernier
  let smoothed = 0;
  for (const g of chosen.values()) { const r = railSmooth(g.pts, net.lines[g.line]?.mode === 'metro' ? 60 : 150); if (r.changed) { g.pts = r.pts; smoothed++; } }
  console.log(`Lissage : ${smoothed} tronçons sans décrochement ni courbe impossible`);
  straightenStations(chosen, anchors, net);
  const reclosed = closeStationGaps(chosen, anchors);
  if (reclosed) console.log(`Raccord en gare : ${reclosed} écarts refermés après redressement des quais`);
  // longueur des quais réels (m), pour les stations en 3D
  data.platforms = Object.fromEntries([...anchors].map(([k, pl]) => [k, Math.round(pl.len)]));
  try { fs.writeFileSync(path.join(ROOT, '.cache', 'osm', 'anchors.json'), JSON.stringify(Object.fromEntries([...anchors].map(([k, pl]) => [k, pl.c])))); } catch { /* contrôle seulement */ }
  const express = expressLegs(chosen, data, net);
  // les directs recalés ne partent plus d'un autre quai : dernière passe de raccord en gare
  const closedLate = closeStationGaps(chosen, anchors);
  if (closedLate) console.log(`Raccord en gare : ${closedLate} écarts refermés après les directs`);
  for (const g of chosen.values()) {
    const idx = addShape(g.pts);
    for (const c of g.list) (data.patterns[c.pi].fix ||= {})[c.k] = c.a === g.a ? idx : -idx - 1;
    // tronçon direct : mêmes voies que les tronçons omnibus, déjà dessinés (pas de rails en double)
    if (!express.has(g)) (ref[g.line] ||= []).push(idx);
  }
  // tous les tronçons ont désormais leur tracé : les tracés GTFS d'origine ne servent plus
  data.shapes = shapes;
  for (const p of data.patterns) { delete p.sh; delete p.off; }
  data.ref = ref;
  data.extra = {};
  console.log(`Tracé unique par tronçon : ${groups.size} tronçons (dessin = trajets des trains, voies de service retirées)`);
}

/**
 * Tronçons directs (train sans arrêt entre deux gares que d'autres missions de la ligne
 * desservent avec des arrêts) : ils roulent sur les mêmes voies que les omnibus. Leur
 * tracé devient la suite exacte des tronçons omnibus : sinon il était calculé à part et
 * pouvait passer ailleurs (RER D direct Gare de Lyon → Juvisy dessiné par Austerlitz, sur
 * les voies du RER C ; RER B Le Guichet → Massy) ou doubler les rails à quelques mètres.
 * Renvoie l'ensemble des tronçons remplacés (non redessinés : déjà couverts).
 */
function expressLegs(chosen, data, net) {
  const len = (P) => { let s = 0; for (let i = 1; i < P.length; i++) s += dist(P[i - 1], P[i]); return s; };
  const toLine = (P) => { const near = segIndex([P]); return (q) => near(q, 3); };
  const legOf = (line, a, b) => { const g = chosen.get(line + '|' + [a, b].sort().join('|')); return g ? (g.a === a ? g.pts : [...g.pts].reverse()) : null; };
  const done = new Set(), movedSet = new Set();
  // plusieurs passes : un direct peut s'appuyer sur un autre direct recalé ensuite
  for (let pass = 0; pass < 4; pass++) {
  let changed = 0;
  for (const g of chosen.values()) {
    let best = null;
    for (const p of data.patterns) {
      if (p.line !== g.line) continue;
      const i = p.st.indexOf(g.a), j = p.st.indexOf(g.b);
      for (const [x, y, rev] of [[i, j, false], [j, i, true]]) {
        if (x < 0 || y < 0 || y - x < 2) continue;
        const pts = [];
        let ok = true;
        for (let m = x; m < y && ok; m++) {
          const leg = legOf(g.line, p.st[m], p.st[m + 1]);
          if (!leg) { ok = false; break; }
          for (const q of leg) { const l = pts[pts.length - 1]; if (!l || l[0] !== q[0] || l[1] !== q[1]) pts.push(q); }
        }
        if (!ok || pts.length < 2) continue;
        const via = rev ? pts.reverse() : pts;
        const d = toLine(via), devs = resample(g.pts, 50).map(d).sort((u, v) => u - v);
        const dev = devs[Math.floor(devs.length * 0.9)];
        if (!best || dev < best.dev) best = { dev, via };
      }
    }
    if (!best) continue;
    const L = len(g.pts), LV = len(best.via);
    // itinéraire omnibus avec demi-tour ou détour (bien plus long) : tracé direct gardé,
    // sauf s'il passe nettement ailleurs (> 100 m : mauvaises voies)
    if (LV > 1.15 * L + 500 && best.dev < 100) continue;
    if (best.dev > 40 && !movedSet.has(g)) { movedSet.add(g); console.log(`  direct recalé sur les voies omnibus : ${net.lineLabel(g.line)} ${net.stations[g.a].name} → ${net.stations[g.b].name} (écart ${Number.isFinite(best.dev) ? Math.round(best.dev) + ' m' : 'plus de 300 m'})`); }
    const same = g.pts.length === best.via.length && g.pts.every((q, i) => q[0] === best.via[i][0] && q[1] === best.via[i][1]);
    if (!same) { g.pts = best.via; changed++; }
    done.add(g);
  }
  if (!changed) break;
  }
  console.log(`Tronçons directs : ${done.size} sur les voies des omnibus (${movedSet.size} qui passaient ailleurs)`);
  return done;
}

/** Points tous les `step` m sur les `maxLen` premiers mètres d'une polyligne (avec leur segment). */
function endRegion(pts, maxLen, step) {
  const out = [{ p: pts[0], seg: 0, brg: pts.length > 1 ? Math.atan2(pts[1][1] - pts[0][1], (pts[1][0] - pts[0][0]) * Math.cos(rad(pts[0][1]))) : 0 }];
  let done = 0;
  for (let i = 0; i < pts.length - 1 && done < maxLen; i++) {
    const d = dist(pts[i], pts[i + 1]);
    for (let t = step; t <= d && done + t <= maxLen; t += step) {
      const f = t / d;
      out.push({ p: [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * f, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * f], seg: i, brg: Math.atan2(pts[i + 1][1] - pts[i][1], (pts[i + 1][0] - pts[i][0]) * Math.cos(rad(pts[i][1]))) });
    }
    done += d;
  }
  return out;
}

/**
 * Raccord des tronçons sur la voie réelle, en gare. Le point officiel d'une gare est
 * souvent à 20-50 m de la voie (centre de la station, accès) : les tronçons recalés
 * sur OSM y retournaient, ce qui dessinait un « éperon » vers ce point et faisait
 * pivoter les rames à quai (RER B à Saint-Michel, lignes 8 et 9 à République…).
 * Tous les tronçons d'une ligne qui touchent une gare finissent désormais au même
 * point, sur la voie, au plus près du point officiel.
 */
function snapStations(chosen, ctx, stations, anchors = new Map()) {
  const byStation = new Map(); // ligne|gare -> extrémités de tronçons
  for (const g of chosen.values()) {
    if (g.a === g.b) continue;
    for (const [st, atStart] of [[g.a, true], [g.b, false]]) {
      const k = g.line + '|' + st;
      if (!byStation.has(k)) byStation.set(k, []);
      byStation.get(k).push({ g, atStart });
    }
  }
  let snapped = 0, moved = 0, slid = 0;
  for (const [k, ends] of byStation) {
    // voie de la ligne orientée comme le tracé : un éperon vers la gare qui croise en biais
    // la voie d'une autre ligne (RER C sous le RER B à Saint-Michel) n'est pas « sur la voie »
    const { dir } = ctx(k.split('|')[0]);
    const oriented = ends.map(({ g, atStart }) => (atStart ? g.pts : [...g.pts].reverse()));
    const regions = oriented.map((pts) => endRegion(pts, 250, 2));
    // repère : le point officiel de la gare (le quai est sur la voie, au plus près), sauf
    // s'il est loin des tronçons (grandes gares) ; sinon le milieu de leurs extrémités
    const mid = [0, 1].map((c) => regions.reduce((s, r) => s + r[0].p[c], 0) / regions.length);
    const sp = stations[k.split('|')[1]];
    const stPt = sp ? [sp.lon, sp.lat] : null;
    // milieu du quai réel (OSM) s'il est connu : le train s'arrête au milieu du quai
    const P = anchors.get(k)?.c || (stPt && regions.some((r) => r.some((x) => dist(x.p, stPt) < 120)) ? stPt : mid);
    // point de raccord : sur la voie (à quelques mètres d'une voie OSM de la ligne :
    // les tracés non recalés en restent parfois à 5-8 m), le plus près de la gare
    const off = regions.map((r) => r.map((x) => dir(x.p, x.brg)));
    const thr = Math.min(8, Math.max(3.5, Math.min(...off.flat()) + 3));
    // point du tronçon le plus proche du raccord ; si le tronçon repasse par là (aller-retour
    // vers le point de la gare), on coupe au dernier passage pour supprimer la boucle
    const cutsFor = (J) => regions.map((r) => {
      let bi = 0, bd = Infinity; r.forEach((x, i) => { const d = dist(x.p, J); if (d < bd) { bd = d; bi = i; } });
      for (let i = r.length - 1; i > bi; i--) if (dist(r[i].p, J) <= bd + 4) { bi = i; break; }
      return { x: r[bi], bd };
    });
    const cands = [];
    regions.forEach((r, i) => r.forEach((x, k) => { if (off[i][k] <= thr) { const d = dist(x.p, P); if (d <= 150) cands.push({ p: x.p, d }); } }));
    cands.sort((a, b) => a.d - b.d);
    let J = null, cuts = null;
    if (cands.length) {
      const c0 = cutsFor(cands[0].p);
      if (Math.max(...c0.map((c) => c.bd)) <= 12) { J = cands[0].p; cuts = c0; }
      else {
        // les tronçons n'arrivent pas sur la même voie (quai différent, tracé décalé) :
        // point de la voie le plus proche de tous, chaque tronçon y est raccordé (≤ 40 m)
        let bestCost = Infinity;
        for (let i = 0; i < cands.length; i += 2) {
          const cs = cutsFor(cands[i].p), m = Math.max(...cs.map((c) => c.bd)), cost = m + cands[i].d * 0.05;
          if (m <= 40 && cost < bestCost) { bestCost = cost; J = cands[i].p; cuts = cs; }
        }
      }
    }
    if (!J) {
      // aucun point sur la voie : les tronçons se rejoignent au milieu de leurs extrémités
      const spread = Math.max(...regions.map((r) => dist(r[0].p, mid)));
      if (ends.length < 2 || spread < 0.5 || spread > 20) continue;
      J = mid; cuts = regions.map((r) => ({ x: r[0], bd: dist(r[0].p, mid) }));
    }
    ends.forEach(({ g, atStart }, i) => {
      const pts = [J, ...oriented[i].slice(cuts[i].x.seg + 1)];
      if (dist(oriented[i][0], J) > 3) moved++;
      g.pts = atStart ? pts : pts.reverse();
    });
    snapped++;
  }
  // Quai réel connu mais situé plus loin, dans un tronçon voisin (le point de raccord
  // ne peut pas dépasser la fin d'un tronçon) : l'arrêt glisse le long de la voie
  // jusqu'au milieu du quai. Le tronçon où se trouve le quai est raccourci, les autres
  // prolongés d'autant (ligne 12 à Pasteur : 35 m ; RER A à Gare de Lyon : 220 m).
  for (const [k, ends] of byStation) {
    const A = anchors.get(k)?.c;
    if (!A) continue;
    const or2 = ends.map(({ g, atStart }) => (atStart ? g.pts : [...g.pts].reverse()));
    const J = or2[0][0];
    if (!or2.every((p) => dist(p[0], J) < 1) || dist(J, A) <= 6) continue;
    let pick = null;
    or2.forEach((pts, i) => endRegion(pts, 400, 2).forEach((x) => {
      const d = dist(x.p, A);
      if (!pick || d < pick.d) pick = { d, i, x };
    }));
    if (!pick || pick.d >= 25 || dist(or2[pick.i][0], pick.x.p) <= 4) continue;
    const oj = or2[pick.i], sg = pick.x.seg, X = pick.x.p;
    const back = oj.slice(0, sg + 1).reverse(); // du quai vers l'ancien point d'arrêt
    ends.forEach(({ g, atStart }, i) => {
      const pts = i === pick.i ? [X, ...oj.slice(sg + 1)] : [X, ...back, ...or2[i].slice(1)];
      g.pts = atStart ? pts : pts.reverse();
    });
    slid++;
  }
  const closed = closeStationGaps(chosen, anchors);
  console.log(`Raccord en gare : ${closed} écarts entre tronçons refermés`);
  console.log(`Raccord en gare : ${snapped} arrêts sur la voie réelle (${moved} extrémités de tronçon déplacées, ${slid} arrêts glissés jusqu'au milieu de leur quai)`);
}

/**
 * Tronçons d'une ligne qui n'arrivent pas au même point d'une gare : reliés en un point
 * d'arrêt commun. Appelé au raccord en gare, puis de nouveau après le redressement des
 * quais (qui pouvait rouvrir un écart : RER D à Gare de Lyon, 123 m). Renvoie le nombre
 * d'écarts refermés.
 */
function closeStationGaps(chosen, anchors = new Map()) {
  const byStation = new Map();
  for (const g of chosen.values()) {
    if (g.a === g.b) continue;
    for (const [st, atStart] of [[g.a, true], [g.b, false]]) {
      const k = g.line + '|' + st;
      if (!byStation.has(k)) byStation.set(k, []);
      byStation.get(k).push({ g, atStart });
    }
  }
  // Tronçons qui n'arrivent pas au même point (jusqu'à 250 m d'écart, ex. ligne 14 à
  // Bercy, ligne 1 à Hôtel de Ville) : ils sont reliés en un point d'arrêt commun, sur la
  // ligne qui joint leurs extrémités, au plus près du quai réel (ou au milieu).
  let closed = 0;
  for (const [k, ends] of byStation) {
    const or3 = ends.map(({ g, atStart }) => (atStart ? g.pts : [...g.pts].reverse()));
    const starts = or3.map((p) => p[0]);
    let far = 0, pa = starts[0], pb = starts[0];
    for (const a of starts) for (const b of starts) { const d = dist(a, b); if (d > far) { far = d; pa = a; pb = b; } }
    if (far <= 1 || far > 250) continue;
    // au-delà de 120 m (RER A à Auber, RER B à Châtelet : arrêts aux deux bouts d'un quai de
    // 225 m), seulement si les tronçons arrivent dans l'axe de l'écart (même voie) ; pas
    // d'un quai à un autre en travers d'un faisceau
    if (far > 120) {
      const ax = Math.atan2(pb[1] - pa[1], (pb[0] - pa[0]) * Math.cos(rad(pa[1])));
      const aligned = or3.every((p) => {
        const q = p.find((x) => dist(x, p[0]) > 30) || p[p.length - 1];
        let da = Math.abs(Math.atan2(q[1] - p[0][1], (q[0] - p[0][0]) * Math.cos(rad(p[0][1]))) - ax) % Math.PI;
        if (da > Math.PI / 2) da = Math.PI - da;
        return da < 0.4;
      });
      if (!aligned) {
        // un tronçon part d'un autre quai (ancien point d'arrêt GTFS : RER E à La Défense,
        // 166 m au sud de la gare EOLE) mais passe ensuite tout près de l'extrémité d'un
        // autre : il est coupé là et part de cette extrémité, sur la bonne voie
        let pick = null;
        or3.forEach((p, i) => {
          const J = p[0];
          const cuts = or3.map((o, j) => {
            if (j === i) return { seg: -1, d: 0 };
            let best = { seg: -1, d: Infinity };
            for (const x of endRegion(o, 900, 2)) { const d = dist(x.p, J); if (d < best.d) best = { seg: x.seg, d }; }
            return best;
          });
          const cost = Math.max(...cuts.map((c) => c.d));
          if (cost <= 40 && (!pick || cost < pick.cost)) pick = { i, J, cuts, cost };
        });
        if (!pick) continue;
        ends.forEach(({ g, atStart }, j) => {
          if (j === pick.i || dist(or3[j][0], pick.J) < 0.5) return;
          const pts = [pick.J, ...or3[j].slice(pick.cuts[j].seg + 1)];
          g.pts = atStart ? pts : pts.reverse();
        });
        closed++;
        continue;
      }
    }
    const A = anchors.get(k)?.c;
    let J = [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2];
    if (A) {
      const kx = Math.cos(rad(pa[1])), vx = (pb[0] - pa[0]) * kx, vy = pb[1] - pa[1], L2 = vx * vx + vy * vy;
      const t = L2 ? Math.max(0, Math.min(1, (((A[0] - pa[0]) * kx) * vx + (A[1] - pa[1]) * vy) / L2)) : 0.5;
      J = [pa[0] + (pb[0] - pa[0]) * t, pa[1] + (pb[1] - pa[1]) * t];
    }
    ends.forEach(({ g, atStart }, i) => {
      const pts = dist(or3[i][0], J) > 0.5 ? [J, ...or3[i]] : [J, ...or3[i].slice(1)];
      g.pts = atStart ? pts : pts.reverse();
    });
    closed++;
  }
  return closed;
}

/**
 * Quai réel de chaque arrêt (ligne, gare) : quai OSM à moins de 250 m de la gare, le long
 * d'un tronçon de la ligne (≤ 20 m de l'axe, même orientation à 25° près). Renvoie le
 * milieu du quai, qui devient le point d'arrêt des trains.
 */
function platformAnchors(chosen, platforms, stations, depth = null) {
  const C = 0.003, grid = new Map();
  const plats = [];
  for (const w of platforms) {
    const pts = w.geometry.map((n) => [n.lon, n.lat]);
    // axe du quai : les deux points les plus éloignés
    let a = pts[0], b = pts[0], best = 0;
    for (const p of pts) for (const q of pts) { const d = dist(p, q); if (d > best) { best = d; a = p; b = q; } }
    if (best < 20 || best > 450) continue; // pas un quai de train
    const c = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const num = (v) => { const n = parseFloat(String(v ?? '').split(';')[0]); return Number.isFinite(n) ? n : null; };
    // niveau du quai : < 0 en souterrain (level, layer, tunnel), sinon en surface ou en hauteur
    const lvl = num(w.tags.level) ?? num(w.tags.layer) ?? (w.tags.tunnel === 'yes' || w.tags.location === 'underground' ? -1 : 0);
    const pl = { c, len: best, lvl, brg: Math.atan2(b[1] - a[1], (b[0] - a[0]) * Math.cos(rad(c[1]))) };
    plats.push(pl);
    const k = Math.floor(c[0] / C) + ':' + Math.floor(c[1] / C);
    if (!grid.has(k)) grid.set(k, []); grid.get(k).push(pl);
  }
  const byStation = new Map();
  for (const g of chosen.values()) for (const st of [g.a, g.b]) {
    const k = g.line + '|' + st;
    if (!byStation.has(k)) byStation.set(k, []);
    byStation.get(k).push(g.pts);
  }
  // gares de chaque ligne : un quai appartient à la gare de la ligne dont il est le plus proche
  const lineStations = new Map();
  for (const k of byStation.keys()) { const [l, st] = k.split('|'); if (!lineStations.has(l)) lineStations.set(l, []); if (stations[st]) lineStations.get(l).push(st); }
  const anchors = new Map();
  for (const [k, legs] of byStation) {
    const [line, stId] = k.split('|');
    const s = stations[stId];
    if (!s) continue;
    const cx = Math.floor(s.lon / C), cy = Math.floor(s.lat / C);
    let best = null;
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const pl of grid.get(x + ':' + y) || []) {
      const ds = dist(pl.c, [s.lon, s.lat]);
      if (ds > 250) continue;
      // quai d'une gare voisine de la même ligne (République vu depuis Temple…) : écarté
      if (lineStations.get(line).some((o) => o !== stId && dist(pl.c, [stations[o].lon, stations[o].lat]) < ds)) continue;
      // le long d'un tronçon de la ligne, même orientation
      let near = Infinity, segBrg = 0, segMid = null;
      for (const pts of legs) for (let i = 0; i < pts.length - 1; i++) {
        const d = segDist(pl.c, pts[i], pts[i + 1]);
        if (d < near) { near = d; segBrg = Math.atan2(pts[i + 1][1] - pts[i][1], (pts[i + 1][0] - pts[i][0]) * Math.cos(rad(pts[i][1]))); segMid = pts[i]; }
      }
      let da = Math.abs(pl.brg - segBrg) % Math.PI; if (da > Math.PI / 2) da = Math.PI - da;
      if (near > 20 || da > 0.44) continue;
      // même niveau que la voie : quai souterrain pour une voie en tunnel, et inversement
      // (Gare de Lyon : quais grandes lignes en surface, RER A et RER D sous terre)
      const z = depth ? depth(line)(pl.c, segBrg) : null;
      if (z != null && (z < -3) !== (pl.lvl < 0)) continue;
      const score = near * 3 + ds;
      if (!best || score < best.score) best = { pl, score, near };
    }
    if (best) anchors.set(k, best);
  }
  // un quai sert une seule ligne : s'il a été retenu pour plusieurs (RER A et RER D, voies
  // voisines à Gare de Lyon), il revient à celle dont la voie est la plus proche
  const owner = new Map();
  for (const [k, b] of anchors) { const o = owner.get(b.pl); if (!o || b.near < anchors.get(o).near) owner.set(b.pl, k); }
  for (const [k, b] of [...anchors]) { if (owner.get(b.pl) !== k && k.split('|')[1] === owner.get(b.pl).split('|')[1]) anchors.delete(k); else anchors.set(k, b.pl); }
  console.log(`Quais OSM : ${plats.length} lus, ${anchors.size} arrêts placés au milieu de leur quai`);
  return anchors;
}

/**
 * Un train ne peut pas tourner plus serré qu'un rayon minimal (≈ 60 m en métro, 150 m sur
 * le réseau ferré). Un décrochement de quelques mètres (passage d'une voie à la voie
 * parallèle, raccord mal placé) ou un angle vif dans les données est donc un défaut : les
 * points concernés sont rapprochés de leurs voisins, petit à petit, jusqu'à ce que le rayon
 * soit possible. Les vraies courbes, plus larges, ne bougent pas ; les extrémités (points
 * d'arrêt) non plus.
 */
function railSmooth(pts, Rmin) {
  if (pts.length < 3) return { pts, changed: false };
  const p = resample(pts, 3);
  const n = p.length, kx = Math.cos(rad(p[0][1])) * 111320, ky = 111320;
  const xy = p.map((q) => [q[0] * kx, q[1] * ky]);
  const radius = (a, b, c) => { // rayon du cercle passant par trois points (m)
    const ab = Math.hypot(b[0] - a[0], b[1] - a[1]), bc = Math.hypot(c[0] - b[0], c[1] - b[1]), ca = Math.hypot(a[0] - c[0], a[1] - c[1]);
    const cross = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
    return cross < 1e-9 ? Infinity : (ab * bc * ca) / (2 * cross);
  };
  const H = 4; // voisins à ± 12 m
  let changed = false;
  for (let it = 0; it < 400; it++) {
    let moved = 0;
    for (let i = H; i < n - H; i++) {
      if (radius(xy[i - H], xy[i], xy[i + H]) >= Rmin) continue;
      const m = [(xy[i - 1][0] + xy[i + 1][0]) / 2, (xy[i - 1][1] + xy[i + 1][1]) / 2];
      xy[i] = [xy[i][0] + (m[0] - xy[i][0]) * 0.6, xy[i][1] + (m[1] - xy[i][1]) * 0.6];
      moved++;
    }
    if (!moved) break;
    changed = true;
  }
  if (!changed) return { pts, changed: false };
  return { pts: simplify(xy.map((q) => [q[0] / kx, q[1] / ky]), 0.6), changed: true };
}

// Longueur habituelle des quais (m) quand OSM ne la donne pas
const DEFAULT_PLATFORM = { metro: 75, rer: 225, train: 225 };
const METRO_PLATFORM = { 1: 90, 4: 90, 14: 120, '3bis': 60, '7bis': 60 };
/** Longueur de quai retenue pour un arrêt (OSM si plausible, sinon habituelle). */
function platformLength(net, line, osmLen) {
  const L = net.lines[line];
  const def = L?.mode === 'metro' ? METRO_PLATFORM[L.name] || DEFAULT_PLATFORM.metro : DEFAULT_PLATFORM[L?.mode] || 225;
  return osmLen && osmLen >= def * 0.7 && osmLen <= def * 1.8 ? osmLen : def;
}
// zones de quai (ligne|point d'arrêt → longueur à plat de part et d'autre) : altitude à plat
const stopZones = new Map();
const zoneKey = (line, p) => line + '|' + p[0].toFixed(5) + ',' + p[1].toFixed(5);

/**
 * Les quais sont droits : sur toute leur longueur, la voie est une ligne droite, dans l'axe
 * du quai réel (OSM) ou, à défaut, dans l'axe moyen de la voie. Les courbes commencent après
 * le quai, comme en réalité (les données de voie près des gares sont souvent un peu
 * sinueuses : la station et la rame à quai étaient alors en virage).
 */
function straightenStations(chosen, anchors, net) {
  const byStation = new Map();
  for (const g of chosen.values()) {
    if (g.a === g.b) continue;
    for (const [st, atStart] of [[g.a, true], [g.b, false]]) {
      const k = g.line + '|' + st;
      if (!byStation.has(k)) byStation.set(k, []);
      byStation.get(k).push({ g, atStart });
    }
  }
  let n = 0;
  for (const [k, ends] of byStation) {
    const line = k.split('|')[0];
    const or = ends.map(({ g, atStart }) => (atStart ? g.pts : [...g.pts].reverse()));
    const J = or[0][0];
    if (!or.every((p) => dist(p[0], J) < 1)) continue;
    const pl = anchors.get(k);
    const Lp = platformLength(net, line, pl?.len);
    const terminus = ends.length === 1;
    const reach = terminus ? Lp : Lp / 2; // longueur droite de chaque côté du point d'arrêt
    // direction de chaque tronçon au départ du point d'arrêt (moyenne sur la longueur du quai)
    const along = (pts, d) => { let s = 0; for (let i = 1; i < pts.length; i++) { const l = dist(pts[i - 1], pts[i]); if (s + l >= d) { const t = (d - s) / (l || 1); return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t]; } s += l; } return pts[pts.length - 1]; };
    const kx = Math.cos(rad(J[1]));
    const dirOf = (pts) => { const q = along(pts, reach); const v = [(q[0] - J[0]) * kx, q[1] - J[1]]; const m = Math.hypot(v[0], v[1]) || 1; return [v[0] / m, v[1] / m]; };
    const axes = [];
    if (pl) axes.push([Math.cos(pl.brg), Math.sin(pl.brg)]);
    if (or.length >= 2) { const a = dirOf(or[0]), b = dirOf(or[1]); const v = [a[0] - b[0], a[1] - b[1]]; const m = Math.hypot(v[0], v[1]) || 1; axes.push([v[0] / m, v[1] / m]); }
    else axes.push(dirOf(or[0]));
    let next = null;
    for (const axis of axes) {
    let ok = true;
    const cand = or.map((pts) => {
      const dv = dirOf(pts);
      const sg = dv[0] * axis[0] + dv[1] * axis[1] >= 0 ? 1 : -1;
      if (Math.abs(dv[0] * axis[0] + dv[1] * axis[1]) < 0.85) ok = false; // > 30° : pas un quai droit dans cet axe
      // voie redressée sur le quai, puis rejoint progressivement la voie réelle sur 60 m
      // (sans décrochement) ; abandon si la voie réelle s'écarte trop de l'axe du quai
      const TRANS = 60, rs = resample(pts, 2), out = [];
      let s = 0;
      for (let i = 0; i < rs.length; i++) {
        if (i) s += dist(rs[i - 1], rs[i]);
        if (s > reach + TRANS) { out.push(...rs.slice(i)); break; }
        const T = [J[0] + (sg * axis[0] * s) / (kx * 111320), J[1] + (sg * axis[1] * s) / 111320];
        if (s <= reach && dist(T, rs[i]) > 12) ok = false;
        const w = s <= reach ? 0 : (s - reach) / TRANS;
        const u = w * w * (3 - 2 * w); // raccord en douceur
        out.push([T[0] + (rs[i][0] - T[0]) * u, T[1] + (rs[i][1] - T[1]) * u]);
      }
      return simplify(out, 0.6);
    });
    if (ok) { next = cand; break; }
    }
    if (!next) continue;
    ends.forEach(({ g, atStart }, i) => { g.pts = atStart ? next[i] : [...next[i]].reverse(); });
    stopZones.set(zoneKey(line, J), reach);
    n++;
  }
  console.log(`Quais droits : ${n} stations redressées sur la longueur de leur quai`);
}

/**
 * Entre deux gares, un train ne fait jamais demi-tour : un sommet où le tracé repart
 * en arrière (> 150°) est un reste d'aller-retour vers le point d'une gare, supprimé.
 * En gare, un bout de tracé commun à tous les tronçons qui y arrivent (éperon partagé,
 * ligne 1 à l'Étoile) est retiré : les tronçons se rejoignent là où ils divergent.
 */
function removeSpikes(pts) {
  let out = pts, changed = true;
  const ang = (a, b, c) => {
    const k = Math.cos(rad(b[1]));
    const ux = (b[0] - a[0]) * k, uy = b[1] - a[1], vx = (c[0] - b[0]) * k, vy = c[1] - b[1];
    const n = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    return n ? Math.acos(Math.max(-1, Math.min(1, (ux * vx + uy * vy) / n))) : 0;
  };
  while (changed && out.length > 2) {
    changed = false;
    for (let i = 1; i < out.length - 1 && !changed; i++) {
      // sommets voisins à au moins 10 m (un crochet de quelques mètres masque le demi-tour)
      let a = i - 1; while (a > 0 && dist(out[a], out[i]) < 10) a--;
      let b = i + 1; while (b < out.length - 1 && dist(out[b], out[i]) < 10) b++;
      if (ang(out[a], out[i], out[b]) > 2.6) { out = [...out.slice(0, a + 1), ...out.slice(b)]; changed = true; }
    }
  }
  return out;
}

function cleanJunctions(chosen) {
  let spikes = 0, shared = 0;
  for (const g of chosen.values()) { const n = g.pts.length; g.pts = removeSpikes(g.pts); spikes += n - g.pts.length; }
  const byStation = new Map();
  for (const g of chosen.values()) {
    if (g.a === g.b) continue;
    for (const [st, atStart] of [[g.a, true], [g.b, false]]) {
      const k = g.line + '|' + st;
      if (!byStation.has(k)) byStation.set(k, []);
      byStation.get(k).push({ g, atStart });
    }
  }
  for (const ends of byStation.values()) {
    if (ends.length < 2) continue;
    // seulement un vrai éperon (≤ 100 m) : à un terminus, tous les tronçons partent dans le
    // même sens sur la même voie pendant des kilomètres, ce n'est pas un éperon
    let trimmed = 0;
    for (let guard = 0; guard < 20; guard++) {
      const or = ends.map(({ g, atStart }) => (atStart ? g.pts : [...g.pts].reverse()));
      if (or.some((p) => p.length < 3)) break;
      const s0 = or[0][1];
      if (!or.every((p) => dist(p[0], or[0][0]) < 1 && dist(p[1], s0) < 3)) break;
      trimmed += dist(or[0][0], s0);
      if (trimmed > 100) break;
      ends.forEach(({ g, atStart }, i) => { const p = or[i].slice(1); p[0] = s0; g.pts = atStart ? p : p.reverse(); });
      shared++;
    }
  }
  console.log(`Nettoyage : ${spikes} allers-retours supprimés, ${shared} éperons communs retirés en gare`);
}

// ---------------------------------------------------------------- altitude des voies
/**
 * Altitude (m, par rapport au sol) d'une voie OSM : tunnel → sous terre, d'autant plus
 * bas que son niveau (layer / level) est bas ; viaduc → au-dessus du sol. OSM ne donne
 * pas la profondeur exacte mais l'ordre des niveaux, qui suffit à faire passer chaque
 * ligne au-dessus ou au-dessous des autres comme en réalité.
 */
const PER_LEVEL = 7; // m entre deux niveaux souterrains
/**
 * Profondeur réelle typique (m, niveau des rails sous la rue) des tunnels de chaque ligne,
 * au niveau souterrain le moins profond : métro construit à ciel ouvert juste sous la
 * chaussée (≈ 8 m), ligne 14 et RER creusés au tunnelier, bien plus bas (RER E sous
 * Haussmann, RER A à Auber et Châtelet), RER C en tranchée couverte le long de la Seine.
 * Les niveaux OSM (layer / level) disent quelle ligne passe sous quelle autre, pas la
 * profondeur : chaque niveau de plus ajoute 2 m (l'ordre des lignes est gardé), dans la
 * limite de la profondeur maximale réaliste de la ligne. On se repère ainsi sur la carte
 * comme dans la réalité (métro ≈ 8 à 15 m, RER A ≈ 20 à 30 m, RER E ≈ 25 à 35 m).
 */
const DEPTH = { metro: [8, 20], rer: [15, 25], train: [8, 15] }; // [profondeur type, maximum]
const LINE_DEPTH = { 14: [22, 28], A: [20, 30], B: [15, 25], C: [6, 10], D: [18, 25], E: [25, 35] };
const EXTRA_PER_LEVEL = 2;
/** Profondeur réelle (m, > 0) d'une voie d'une ligne au niveau OSM lv (1 = le moins profond). */
const lineDepth = (L, lv) => { const [base, max] = (L && (LINE_DEPTH[L.name] || DEPTH[L.mode])) || [8, 20]; return Math.min(max, base + EXTRA_PER_LEVEL * Math.max(0, lv - 1)); };
function wayElevation(t, len) {
  const num = (v) => { const n = parseFloat(String(v ?? '').split(';')[0]); return Number.isFinite(n) ? n : null; };
  const layer = num(t.layer), level = num(t.level);
  const tunnel = (t.tunnel && t.tunnel !== 'no') || t.location === 'underground';
  // niveau < 0 sans tunnel ni couche négative : voie en tranchée, sous la rue mais à
  // quelques mètres seulement (faisceau de Paris-Est à Pantin, RER C le long de la Seine,
  // gares de La Défense) ; pas à la profondeur des tunnels de la ligne (RER E à −25 m)
  // (« covered » : tranchée couverte, c'est un tunnel peu profond)
  if (!tunnel && t.covered !== 'yes' && (layer ?? 0) >= 0 && (level ?? 0) < 0) return TRENCH;
  if (!tunnel && t.covered === 'yes' && (level ?? 0) < 0) return -PER_LEVEL;
  if (tunnel || (layer ?? 0) < 0) {
    if (tunnel && len < 50 && (layer ?? -1) >= -1) return 0; // simple passage sous une route
    const lv = Math.min(layer ?? -1, level != null && level < 0 ? level : 0, -1);
    return Math.max(-8, lv) * PER_LEVEL;
  }
  const bridge = t.bridge && t.bridge !== 'no';
  if ((bridge || (layer ?? 0) > 0) && len >= 80) return Math.min(3, Math.max(1, layer ?? 1)) * 6; // viaduc (pas un simple pont)
  return 0;
}

const TRENCH = -5.5; // marqueur (wayElevation) d'une voie en tranchée
const TRENCH_DEPTH = 5; // m : tranchée ouverte, au-dessus de la tête de tunnel dessinée (depth.js : −5,8 m)
const PORTAL = -5.8;    // m : profondeur où le site dessine la tête du tunnel (depth.js)
/**
 * Approche d'un tunnel : comme en réalité, la voie descend dans une tranchée ouverte avant
 * l'entrée du tunnel et y entre déjà à ≈ 6 m sous le sol (rame entièrement sous terre).
 * Avant, la voie restait au sol jusqu'à l'entrée OSM et descendait dans le tunnel : la tête
 * du tunnel dessinée tombait 150 m à l'intérieur. Les points au sol qui précèdent un tunnel
 * (sur 150 m au plus, 4 %) deviennent une rampe de 0 à −6 m ; un viaduc ou une gare en
 * hauteur juste avant le tunnel ne sont pas touchés (on s'arrête au premier point hors sol).
 */
function trenchApproach(z, tunnel, step = 10) {
  const out = z.slice(), n = z.length, D = -PORTAL + 0.2, L = Math.ceil(D / (MAX_GRADE * step));
  for (let i = 0; i < n; i++) {
    if (!tunnel[i]) continue;
    for (const dir of [-1, 1]) {
      const j0 = i + dir;
      if (j0 < 0 || j0 >= n || tunnel[j0] || Math.abs(z[j0]) > 0.3) continue; // bord d'un tunnel côté sol seulement
      for (let k = 1; k <= L; k++) {
        const j = i + dir * k;
        if (j < 0 || j >= n || tunnel[j] || Math.abs(z[j]) > 0.3) break;
        out[j] = Math.min(out[j], -D * (1 - k / (L + 1)));
      }
    }
  }
  return out;
}
const MAX_GRADE = 0.04; // pente maximale d'une voie de métro (4 %)
/**
 * Pente limitée : un changement de niveau devient une rampe d'au plus 4 % (points tous les
 * 10 m), placée du côté de la voie la plus basse (le plus haut des deux passes avant et
 * arrière), puis légèrement arrondie. Ainsi une voie ne commence à descendre qu'une fois
 * entrée dans son tunnel (pas de tranchée imaginaire avant l'entrée) et un viaduc garde
 * sa hauteur sur toute sa longueur (la rampe est sur le remblai d'accès) ; un tunnel qui
 * débouche directement sur un viaduc (ligne 6 à Passy, à flanc de colline) remonte dans
 * le tunnel.
 */
function gradeLimit(z, step = 10, grade = MAX_GRADE) {
  const d = grade * step, n = z.length;
  const f = z.slice(), b = z.slice();
  for (let i = 1; i < n; i++) f[i] = Math.max(f[i - 1] - d, Math.min(f[i - 1] + d, f[i]));
  for (let i = n - 2; i >= 0; i--) b[i] = Math.max(b[i + 1] - d, Math.min(b[i + 1] + d, b[i]));
  const m = f.map((v, i) => Math.max(v, b[i]));
  return m.map((_, i) => { const w = m.slice(Math.max(0, i - 2), i + 3); return w.reduce((a, v) => a + v, 0) / w.length; });
}

/**
 * Petites oscillations effacées : un creux ou une bosse de moins de 3 m sur moins de
 * 300 m (étiquettes OSM morcelées près d'une bifurcation : RER C vers le pont Rouelle,
 * −2, −3, −2, −1, −4 m) devient une pente régulière entre les deux points voisins. Une voie
 * ne monte et ne descend pas pour rien ; les vrais ouvrages (≥ 6 m) ne sont pas touchés.
 */
function noWobble(z, amp = 3, span = 30) {
  const out = z.slice();
  const sg = (v) => (v > 1e-6 ? 1 : v < -1e-6 ? -1 : 0);
  for (let pass = 0; pass < 8; pass++) {
    // points de bascule : changement de sens, début ou fin d'un palier
    const brk = [0];
    for (let i = 1; i < out.length - 1; i++) if (sg(out[i] - out[i - 1]) !== sg(out[i + 1] - out[i])) brk.push(i);
    brk.push(out.length - 1);
    let changed = false;
    for (let k = 1; k < brk.length - 1; k++) {
      const p = brk[k - 1], e = brk[k], n = brk[k + 1];
      const up = out[e] > out[p] && out[e] > out[n], down = out[e] < out[p] && out[e] < out[n];
      if (!up && !down) continue; // pas un demi-tour (palier, pente qui continue)
      // seulement une oscillation qui reste du même côté du sol : un vrai tunnel ou pont
      // court entre deux portions au sol (creux ou bosse qui traverse le sol) est gardé
      const side = (v) => (v > 0.3 ? 1 : v < -0.3 ? -1 : 0);
      if (!side(out[e]) || side(out[p]) !== side(out[e]) || side(out[n]) !== side(out[e])) continue;
      // demi-tour de moins de amp m (d'un côté au moins) sur moins de span points
      if (n - p > span || Math.min(Math.abs(out[e] - out[p]), Math.abs(out[e] - out[n])) >= amp) continue;
      for (let i = p + 1; i < n; i++) out[i] = out[p] + ((out[n] - out[p]) * (i - p)) / (n - p);
      changed = true; k++;
    }
    if (!changed) break;
  }
  return out;
}

/** Simplification d'une polyligne 3D (écart horizontal ≤ tolH, vertical ≤ tolZ). */
function simplify3(pts, z, tolH, tolZ) {
  const n = pts.length;
  if (n < 3) return [...pts.keys()];
  const keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1;
  const cum = [0]; for (let i = 1; i < n; i++) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
  const st = [[0, n - 1]];
  while (st.length) {
    const [a, b] = st.pop(); let md = 0, mi = -1;
    for (let i = a + 1; i < b; i++) {
      const f = cum[b] > cum[a] ? (cum[i] - cum[a]) / (cum[b] - cum[a]) : 0;
      const e = Math.max(segDist(pts[i], pts[a], pts[b]) / tolH, Math.abs(z[i] - (z[a] + (z[b] - z[a]) * f)) / tolZ);
      if (e > md) { md = e; mi = i; }
    }
    if (md > 1 && mi > 0) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
  }
  return [...keep.keys()].filter((i) => keep[i]);
}

/**
 * Profil d'altitude de chaque tracé : chaque point (tous les 10 m) prend l'altitude de
 * la voie OSM la plus proche qui va dans la même direction (au croisement de deux
 * lignes, on ne confond pas la voie du dessus avec celle du dessous), puis le profil
 * est lissé (entrées de tunnel en pente douce). Résultat : data.elev[indice du tracé] =
 * altitude (en demi-mètres) de chaque point du tracé ; absent si le tracé reste au sol.
 */
/** Altitude OSM de la voie d'une ligne en un point : finder(ligne)(point, cap) → m | null. */
function elevationFinder(net, ways) {
  const C = 0.002;
  const index = (list) => {
    const g = new Map();
    for (const w of list) {
      const pts = w.geometry.map((n) => [n.lon, n.lat]);
      let len = 0; for (let i = 1; i < pts.length; i++) len += dist(pts[i - 1], pts[i]);
      const z = wayElevation(w.tags, len);
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1], brg = Math.atan2(b[1] - a[1], (b[0] - a[0]) * Math.cos(rad(a[1])));
        for (let x = Math.floor(Math.min(a[0], b[0]) / C); x <= Math.floor(Math.max(a[0], b[0]) / C); x++) for (let y = Math.floor(Math.min(a[1], b[1]) / C); y <= Math.floor(Math.max(a[1], b[1]) / C); y++) {
          const k = x + ':' + y; if (!g.has(k)) g.set(k, []); g.get(k).push({ a, b, z, brg });
        }
      }
    }
    return (p, brg) => {
      let best = null; const cx = Math.floor(p[0] / C), cy = Math.floor(p[1] / C);
      for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const s of g.get(x + ':' + y) || []) {
        let da = Math.abs(s.brg - brg) % Math.PI; if (da > Math.PI / 2) da = Math.PI - da;
        if (da > 0.6) continue; // ≈ 35°
        const d = segDist(p, s.a, s.b);
        if (d <= 12 && (!best || d < best.d)) best = { d, z: s.z };
      }
      return best ? best.z : null;
    };
  };
  const main = ways.filter((w) => !/^(yard|siding|spur)$/.test(w.tags.service || ''));
  const railIdx = index(main.filter((w) => w.tags.railway !== 'subway'));
  const subwayAll = main.filter((w) => w.tags.railway === 'subway');
  const subIdx = index(subwayAll);
  const metroIdx = new Map();
  const finder = (line) => {
    const L = net.lines[line];
    if (!L || L.mode !== 'metro') return railIdx;
    if (!metroIdx.has(line)) {
      const name = String(L.name).toLowerCase();
      const ws = subwayAll.filter((w) => String(w.tags.ref || '').toLowerCase().replace(/^m/, '').split(/[;,]/).includes(name));
      const own = ws.length >= 3 ? index(ws) : null;
      metroIdx.set(line, own ? (p, b) => own(p, b) ?? subIdx(p, b) : subIdx);
    }
    return metroIdx.get(line);
  };
  return finder;
}

/** Plus haut profil ≤ z dont la pente ne dépasse pas grade (rampes autour d'un abaissement). */
function lowerEnvelope(z, step = 10, grade = MAX_GRADE) {
  const d = grade * step, n = z.length, f = z.slice(), b = z.slice();
  for (let i = 1; i < n; i++) f[i] = Math.min(z[i], f[i - 1] + d);
  for (let i = n - 2; i >= 0; i--) b[i] = Math.min(z[i], b[i + 1] + d);
  return f.map((v, i) => Math.min(v, b[i]));
}
/** Plus bas profil ≥ z dont la pente ne dépasse pas grade (rampes autour d'un relèvement). */
function upperEnvelope(z, step = 10, grade = MAX_GRADE) {
  const d = grade * step, n = z.length, f = z.slice(), b = z.slice();
  for (let i = 1; i < n; i++) f[i] = Math.max(z[i], f[i - 1] - d);
  for (let i = n - 2; i >= 0; i--) b[i] = Math.max(z[i], b[i + 1] - d);
  return f.map((v, i) => Math.max(v, b[i]));
}

/**
 * Croisements entre lignes : deux voies qui se croisent sur le plan doivent être à des
 * niveaux nettement différents (rame affichée ≈ 4,8 m de haut : 6,5 m entre les rails),
 * comme dans la réalité où l'une passe sous l'autre (ligne 11 sous la ligne 1 à Hôtel de
 * Ville). Les profondeurs types par ligne rapprochaient des lignes qu'OSM met à deux
 * niveaux différents.
 *  - Qui passe dessous : l'ordre OSM (layer / level) ; à égalité, la ligne la plus basse.
 *  - Souterrain : la ligne du dessous descend ; au sol sous un viaduc : le viaduc monte.
 *  - Voies parallèles au même niveau OSM (voies communes, RER B et D) et croisements à
 *    niveau au sol : inchangés.
 * Les rampes autour de chaque correction restent à 4 %. Renvoie le nombre de corrections.
 */
const SEP = 6.5; // m entre les rails : rame affichée ≈ 4,8 m (models.js), + marge et simplification des tracés
function separateCrossings(prof, lineOf, net) {
  const C = 0.0002;
  const ids = [...lineOf.keys()].filter((si) => prof[si] && prof[si].pts.length > 1);
  let fixes = 0;
  for (let pass = 0; pass < 6; pass++) {
    // index des points (tous les 10 m) de chaque tracé
    const grid = new Map();
    for (const si of ids) {
      const { pts } = prof[si];
      for (let i = 0; i < pts.length; i++) {
        const k = Math.floor(pts[i][0] / C) + ':' + Math.floor(pts[i][1] / C);
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(si * 1e6 + i);
      }
    }
    const dirOf = (si, i) => { const p = prof[si].pts, a = p[Math.max(0, i - 1)], b = p[Math.min(p.length - 1, i + 1)]; return Math.atan2(b[1] - a[1], (b[0] - a[0]) * Math.cos(rad(a[1]))); };
    const caps = new Map(), floors = new Map();
    const setCap = (si, i, v) => { if (!caps.has(si)) caps.set(si, prof[si].z.map(() => Infinity)); const c = caps.get(si); c[i] = Math.min(c[i], v); };
    const setFloor = (si, i, v) => { if (!floors.has(si)) floors.set(si, prof[si].z.map(() => -Infinity)); const f = floors.get(si); f[i] = Math.max(f[i], v); };
    for (const si of ids) {
      const A = prof[si], la = lineOf.get(si);
      for (let i = 0; i < A.pts.length; i++) {
        const p = A.pts[i], cx = Math.floor(p[0] / C), cy = Math.floor(p[1] / C);
        for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const key of grid.get(x + ':' + y) || []) {
          const sj = Math.floor(key / 1e6), j = key % 1e6;
          if (sj <= si || lineOf.get(sj) === la) continue;
          const B = prof[sj];
          if (dist(p, B.pts[j]) > 8) continue;
          let da = Math.abs(dirOf(si, i) - dirOf(sj, j)) % Math.PI; if (da > Math.PI / 2) da = Math.PI - da;
          if (da < 0.5) continue; // voies parallèles (voies communes, faisceaux) : pas un croisement
          const oa = A.ord[i] ?? 0, ob = B.ord[j] ?? 0, za = A.z[i], zb = B.z[j];
          if (Math.abs(za - zb) >= SEP - 0.05) continue;
          if (oa === ob && Math.abs(za) < 0.5 && Math.abs(zb) < 0.5) continue; // croisement à niveau au sol
          // qui passe dessous : l'ordre OSM, sinon la plus basse, sinon la plus profonde d'habitude
          let aDeep;
          if (oa !== ob) aDeep = oa < ob;
          else if (Math.abs(za - zb) > 0.05) aDeep = za < zb;
          else aDeep = baseOf(net, la) >= baseOf(net, lineOf.get(sj));
          const [dS, dI, dZ, dO, uS, uI, uZ, uO] = aDeep ? [si, i, za, oa, sj, j, zb, ob] : [sj, j, zb, ob, si, i, za, oa];
          if (dO < 0) {
            // la voie du dessous est souterraine pour OSM : elle descend, sans dépasser de
            // plus de 25 m la profondeur maximale habituelle de sa ligne
            const floorZ = -(maxOf(net, lineOf.get(dS)) + 25);
            const target = uZ - SEP;
            if (target >= floorZ) setCap(dS, dI, target);
          } else if (uO > 0 || uZ > 0.3) {
            // au sol (ou en hauteur) sous une voie en hauteur : le viaduc monte (15 m au plus)
            const target = dZ + SEP;
            if (target <= 15) setFloor(uS, uI, target);
          }
          // sinon (OSM : voie du dessous au sol, celle du dessus souterraine) : contradictoire, inchangé
        }
      }
    }
    if (!caps.size && !floors.size) break;
    for (const [si, c] of caps) { prof[si].z = lowerEnvelope(prof[si].z.map((v, i) => Math.min(v, c[i]))); fixes++; }
    for (const [si, f] of floors) { prof[si].z = upperEnvelope(prof[si].z.map((v, i) => Math.max(v, f[i]))); fixes++; }
  }
  return fixes;
}
/**
 * Raccords entre tronçons d'une même ligne : extrémités à moins de 1,5 m l'une de l'autre
 * (gare, jonction), et extrémité d'une branche posée sur un autre tronçon (bifurcation en
 * pleine voie). → [{ ends: [{ si, atEnd }], trunk: [{ si, i }], reach }]
 */
function junctionGroups(prof, lineOf, linesOf = new Map()) {
  const C = 0.0001, ends = [], grid = new Map();
  const owners = (si) => linesOf.get(si) || (lineOf.has(si) ? [lineOf.get(si)] : []);
  prof.forEach(({ pts }, si) => {
    // un tracé commun à deux lignes (RER A et L entre Cergy et Neuville) compte pour
    // chacune : sinon le raccord avec le tronçon suivant d'une des deux n'est jamais vu
    // (marche de 12 m à Cergy-Préfecture avec les données OSM du 3 décembre)
    const lines = owners(si);
    if (!lines.length || pts.length < 2) return;
    for (const line of lines) for (const atEnd of [false, true]) ends.push({ si, atEnd, line, p: atEnd ? pts[pts.length - 1] : pts[0] });
    pts.forEach((p, i) => { const k = Math.floor(p[0] / C) + ':' + Math.floor(p[1] / C); if (!grid.has(k)) grid.set(k, []); grid.get(k).push([si, i]); });
  });
  // regroupement des extrémités (union-find)
  const parent = ends.map((_, i) => i), find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const eg = new Map();
  ends.forEach((e, k) => { const key = e.line + '|' + Math.floor(e.p[0] / C) + ':' + Math.floor(e.p[1] / C); if (!eg.has(key)) eg.set(key, []); eg.get(key).push(k); });
  ends.forEach((e, k) => {
    const cx = Math.floor(e.p[0] / C), cy = Math.floor(e.p[1] / C);
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const o of eg.get(e.line + '|' + x + ':' + y) || []) {
      if (o !== k && dist(e.p, ends[o].p) < 1.5) parent[find(o)] = find(k);
    }
  });
  const groups = new Map();
  ends.forEach((e, k) => { const r = find(k); if (!groups.has(r)) groups.set(r, { ends: [], trunk: [], line: e.line, p: e.p }); groups.get(r).ends.push({ si: e.si, atEnd: e.atEnd }); });
  const out = [];
  for (const g of groups.values()) {
    const own = new Set(g.ends.map((e) => e.si));
    // bifurcation : l'extrémité tombe sur l'intérieur d'un autre tronçon de la ligne (à plus
    // de 30 m de ses bouts) ; ce tronçon garde son altitude, la branche s'y raccorde
    const cx = Math.floor(g.p[0] / C), cy = Math.floor(g.p[1] / C);
    const best = new Map();
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const [si, i] of grid.get(x + ':' + y) || []) {
      if (own.has(si) || !owners(si).includes(g.line)) continue;
      const n = prof[si].pts.length;
      if (i < 3 || i > n - 4) continue;
      const d = dist(g.p, prof[si].pts[i]);
      if (d < 7 && (!best.has(si) || d < best.get(si).d)) best.set(si, { si, i, d });
    }
    g.trunk = [...best.values()];
    if (g.ends.length + g.trunk.length < 2) continue;
    g.reach = stopZones.get(zoneKey(g.line, g.p)) || 0;
    out.push(g);
  }
  return out;
}

/**
 * Même altitude à chaque raccord. Une branche rejoint le tronçon sur lequel elle se pose ;
 * entre extrémités, la plus basse en souterrain (la séparation d'un croisement a abaissé
 * l'un des tronçons : l'autre le suit), la plus haute en hauteur (viaduc relevé). Le
 * tronçon modifié rejoint sa propre altitude par une rampe de 4 % au plus, et un quai reste
 * à plat sur sa longueur. Renvoie le nombre de raccords corrigés.
 */
function enforceJunctions(prof, groups) {
  const d = MAX_GRADE * 10;
  let fixed = 0;
  for (const g of groups) {
    const zEnd = ({ si, atEnd }) => { const z = prof[si].z; return atEnd ? z[z.length - 1] : z[0]; };
    const ze = g.ends.map(zEnd), zt = g.trunk.map(({ si, i }) => prof[si].z[i]);
    const all = [...ze, ...zt];
    if (Math.max(...all) - Math.min(...all) < 0.3) continue;
    let target;
    if (zt.length) target = zt.reduce((a, v) => a + v, 0) / zt.length;
    else target = Math.max(...ze) > 0.3 ? Math.max(...ze) : Math.min(...ze);
    const F = Math.ceil((g.reach || 0) / 10);
    for (const e of g.ends) {
      const z = prof[e.si].z, n = z.length;
      const at = (k) => (e.atEnd ? n - 1 - k : k);
      const lower = zEnd(e) > target;
      for (let k = 0; k < n; k++) {
        const lim = target + (lower ? 1 : -1) * d * Math.max(0, k - F);
        const v = k <= F ? target : lower ? Math.min(z[at(k)], lim) : Math.max(z[at(k)], lim);
        if (k > F && v === z[at(k)]) break;
        z[at(k)] = v;
      }
    }
    // tronçons sur lesquels se pose une branche : alignés sur la moyenne de part et d'autre
    for (const { si, i } of g.trunk) {
      const z = prof[si].z, dz = target - z[i];
      if (Math.abs(dz) < 0.05) continue;
      const W = Math.ceil(Math.abs(dz) / d);
      for (let k = -W; k <= W; k++) if (z[i + k] != null) z[i + k] += dz * (1 - Math.abs(k) / (W + 1));
    }
    fixed++;
  }
  return fixed;
}

/**
 * Voies communes : deux tracés qui passent sur la même voie (à moins de 2 m, parallèles)
 * sont à la même hauteur. Chaque tronçon est calculé à part (lissage, quais mis à plat,
 * croisements) et deux tracés de la même voie pouvaient finir à des hauteurs différentes :
 * rails en double, l'un au-dessus de l'autre (ligne 6 entre Denfert et Glacière, RER B et
 * D…). Même ligne : toujours la même voie (écart < 12 m) ; lignes différentes : seulement
 * si l'écart est faible (< 4 m), sinon ce sont deux voies superposées (ligne 1 au-dessus du
 * RER A sous la Grande Armée). La hauteur commune est la moyenne ; chaque tracé la
 * rejoint par une rampe de 4 % au plus. Renvoie le nombre de tracés corrigés.
 */
function sharedTracks(prof, lineOf) {
  const C = 0.0001, grid = new Map();
  const ids = [...lineOf.keys()].filter((si) => prof[si] && prof[si].pts.length > 1);
  const angle = (si, i) => { const p = prof[si].pts, a = p[Math.max(0, i - 1)], b = p[Math.min(p.length - 1, i + 1)]; return Math.atan2(b[1] - a[1], (b[0] - a[0]) * Math.cos(rad(a[1]))); };
  for (const si of ids) prof[si].pts.forEach((p, i) => { const k = Math.floor(p[0] / C) + ':' + Math.floor(p[1] / C); if (!grid.has(k)) grid.set(k, []); grid.get(k).push([si, i]); });
  const step = MAX_GRADE * 10;
  let n = 0;
  for (const si of ids) {
    const { pts, z } = prof[si], line = lineOf.get(si);
    const delta = new Array(pts.length).fill(null);
    let any = false;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i], cx = Math.floor(p[0] / C), cy = Math.floor(p[1] / C), a0 = angle(si, i);
      const best = new Map(); // un seul point par tracé voisin (le plus proche)
      for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const [sj, j] of grid.get(x + ':' + y) || []) {
        if (sj === si) continue;
        const d = dist(p, prof[sj].pts[j]);
        if (d > 2 || (best.has(sj) && best.get(sj).d <= d)) continue;
        let da = Math.abs(a0 - angle(sj, j)) % Math.PI; if (da > Math.PI / 2) da = Math.PI - da;
        if (da > 0.3) continue;
        const dz = Math.abs(prof[sj].z[j] - z[i]);
        if (dz > (lineOf.get(sj) === line ? 12 : 4)) continue;
        best.set(sj, { d, z: prof[sj].z[j] });
      }
      if (!best.size) continue;
      const zs = [z[i], ...[...best.values()].map((b) => b.z)];
      const dl = zs.reduce((a, v) => a + v, 0) / zs.length - z[i];
      delta[i] = dl;
      if (Math.abs(dl) > 0.15) any = true;
    }
    if (!any) continue;
    // hors de la voie commune, l'écart s'annule en pente douce
    const f = delta.slice(), b = delta.slice();
    const toward0 = (v) => (v > 0 ? Math.max(0, v - step) : Math.min(0, v + step));
    for (let i = 0; i < f.length; i++) if (f[i] == null) f[i] = i ? toward0(f[i - 1]) : 0;
    for (let i = b.length - 1; i >= 0; i--) if (b[i] == null) b[i] = i < b.length - 1 ? toward0(b[i + 1]) : 0;
    prof[si].z = z.map((v, i) => v + (Math.abs(f[i]) >= Math.abs(b[i]) ? f[i] : b[i]));
    n++;
  }
  return n;
}

const baseOf = (net, line) => lineDepth(net.lines[line], 1);
const maxOf = (net, line) => lineDepth(net.lines[line], 99);

function elevation(data, ways) {
  const net = new Network(data);
  const lineOf = new Map(), linesOf = new Map();
  for (const [line, idxs] of Object.entries(data.ref || {})) for (const i of idxs) {
    if (typeof i !== 'number') continue;
    if (!lineOf.has(i)) lineOf.set(i, line);
    if (!linesOf.has(i)) linesOf.set(i, []);
    if (!linesOf.get(i).includes(line)) linesOf.get(i).push(line);
  }
  const finder = elevationFinder(net, ways);
  data.elev = {};
  let under = 0, total = 0;
  // 1) profil de chaque tracé (un point tous les 10 m)
  const prof = data.shapes.map((enc, si) => {
    const find = finder(lineOf.get(si));
    const pts = resample(decodePolyline(enc), 10);
    total++;
    // altitude brute, avec la direction locale du tracé
    const Lsi = net.lines[lineOf.get(si)];
    const osmZ = pts.map((p, i) => {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
      return find(p, Math.atan2(b[1] - a[1], (b[0] - a[0]) * Math.cos(rad(p[1]))));
    });
    // niveau OSM (ordre des lignes aux croisements : qui passe dessous), lissé sur ± 60 m
    const ord = osmZ.map((_, i) => { const w = osmZ.slice(Math.max(0, i - 6), i + 7).map((v) => v ?? 0).sort((x, y) => x - y); return w[w.length >> 1]; });
    // souterrain : profondeur réelle de la ligne à ce niveau OSM
    const raw = osmZ.map((z) => (z === TRENCH ? -TRENCH_DEPTH : z != null && z < 0 ? -lineDepth(Lsi, Math.round(-z / PER_LEVEL)) : z));
    if (raw.every((z) => !z)) return { pts, z: pts.map(() => 0), ord }; // au sol (ou inconnu) sur tout le tracé
    // gare sur viaduc ou souterraine sans étiquette « pont » / « tunnel » dans OSM : un court
    // passage « au sol » (≤ 150 m) entre deux portions au même niveau est comblé
    for (let i = 0; i < raw.length;) {
      if (raw[i] !== 0) { i++; continue; }
      let j = i; while (j < raw.length && raw[j] === 0) j++;
      const before = raw.slice(0, i).reverse().find((v) => v != null), after = raw.slice(j).find((v) => v != null);
      if (j - i <= 15 && before && after && Math.sign(before) === Math.sign(after)) for (let k = i; k < j; k++) raw[k] = null;
      i = j;
    }
    // trous comblés par interpolation, puis médiane (5 points) et moyenne glissante (± 60 m)
    const known = raw.map((z, i) => (z == null ? -1 : i)).filter((i) => i >= 0);
    const filled = raw.map((z, i) => {
      if (z != null) return z;
      const nx = known.find((k) => k > i), pv = [...known].reverse().find((k) => k < i);
      if (pv == null) return raw[nx]; if (nx == null) return raw[pv];
      return raw[pv] + (raw[nx] - raw[pv]) * (i - pv) / (nx - pv);
    });
    // médiane sur ± 60 m : une portion isolée à un autre niveau (aiguillage mal étiqueté
    // dans OSM, voie voisine captée par erreur) disparaît
    const med = filled.map((_, i) => { const w = filled.slice(Math.max(0, i - 6), i + 7).sort((x, y) => x - y); return w[w.length >> 1]; });
    // un pont reste au-dessus du sol (au moins 5 m, ou sa hauteur si elle est moindre) :
    // entre un tunnel et une tranchée trop proches pour des rampes de 4 % (RER C au pont
    // Rouelle), les rampes se croisaient et la voie passait sous le sol au-dessus de la
    // Seine. La rampe se fait alors hors du pont, plus raide (8 % au plus).
    // tunnel (pas tranchée) d'après OSM, lissé comme med
    const tun = med.map((v) => v < -TRENCH_DEPTH - 0.5);
    const g = noWobble(gradeLimit(trenchApproach(med, tun)));
    const c = g.map((v, i) => (med[i] > 0 ? Math.max(v, Math.min(med[i], 5)) : v));
    return { pts, z: c.some((v, i) => v !== g[i]) ? noWobble(gradeLimit(c, 10, 2 * MAX_GRADE)) : g, ord, osm: med };
  });

  // 1 bis) croisements : écart vertical garanti entre deux lignes qui se croisent
  let sep = separateCrossings(prof, lineOf, net);

  // 2) continuité en gare : chaque tronçon est calculé à part, et deux tronçons qui se
  // suivent n'arrivaient pas forcément à la même hauteur (« marche » en plein tunnel, ligne 6
  // à Pasteur). Tous les tronçons d'une ligne qui se rejoignent prennent la même altitude
  // (moyenne), rejointe en douceur sur les 150 derniers mètres de chacun.
  const ends = new Map();
  prof.forEach(({ pts, z }, si) => {
    for (const line of linesOf.get(si) || []) for (const atEnd of [false, true]) {
      const p = atEnd ? pts[pts.length - 1] : pts[0];
      const k = line + '|' + p[0].toFixed(5) + ',' + p[1].toFixed(5);
      if (!ends.has(k)) ends.set(k, []);
      ends.get(k).push({ si, atEnd });
    }
  });
  // Les quais sont horizontaux : altitude à plat sur toute la longueur du quai, la pente
  // (vers un viaduc, un autre niveau) ne commence qu'au-delà.
  const BLEND = 15; // points (≈ 150 m)
  let joined = 0, flat = 0;
  for (const [key, list] of ends) {
    const reach = stopZones.get(key) || 0;
    const zs = list.map(({ si, atEnd }) => { const z = prof[si].z; return atEnd ? z[z.length - 1] : z[0]; });
    if (list.length < 2 && !reach) continue;
    // altitude du quai : moyenne des tronçons à l'arrêt, sur la longueur du quai
    const F = Math.ceil(reach / 10);
    const around = list.flatMap(({ si, atEnd }) => { const z = prof[si].z, n = z.length; return Array.from({ length: Math.min(F + 1, n) }, (_, k) => z[atEnd ? n - 1 - k : k]); });
    let target = around.length ? around.reduce((a, v) => a + v, 0) / around.length : zs.reduce((a, v) => a + v, 0) / zs.length;
    // station entre deux ouvrages très différents (Passy : tunnel à flanc de colline d'un
    // côté, viaduc de Bir-Hakeim de l'autre) : le quai est au niveau du plus haut, la rampe
    // se fait dans le tunnel (la moyenne faisait redescendre le viaduc en pleine Seine)
    const all = around.length ? around : zs;
    // … sauf si OSM met le quai lui-même en tunnel (ligne 6 à Bercy : la voie descend du
    // pont dans le tunnel juste avant la station souterraine ; la règle du plus haut la
    // mettait en hauteur et la descente se faisait après) : quai au niveau du tunnel,
    // rampe plus raide (8 %) côté viaduc, comme en réalité
    let steep = false;
    if (Math.max(...all) - Math.min(...all) > 7) {
      const osmAt = list.flatMap(({ si, atEnd }) => { const o = prof[si].osm || prof[si].z, n = o.length; return Array.from({ length: Math.min(F + 1, n) }, (_, k) => o[atEnd ? n - 1 - k : k]); });
      const o = osmAt.length ? osmAt.reduce((a, v) => a + v, 0) / osmAt.length : 0;
      if (o < -2) { target = Math.min(...all); steep = true; } else target = Math.max(...all);
    }
    if (!reach && Math.max(...zs) - Math.min(...zs) < 0.3) continue;
    list.forEach(({ si, atEnd }) => {
      const z = prof[si].z, n = z.length;
      // transition assez longue pour ne pas dépasser la pente maximale
      const zEdge = z[atEnd ? Math.max(0, n - 1 - F - BLEND) : Math.min(n - 1, F + BLEND)];
      const Bk = steep ? Math.max(6, Math.ceil(Math.abs(zEdge - target) / (2 * MAX_GRADE * 10))) : Math.max(BLEND, Math.ceil(Math.abs(zEdge - target) / (MAX_GRADE * 10) * 1.3));
      for (let k = 0; k < Math.min(F + Bk, n); k++) {
        const t = k < F ? 0 : (k - F) / Bk;
        const w = k < F ? 1 : 1 - t * t * (3 - 2 * t);
        const idx = atEnd ? n - 1 - k : k;
        z[idx] = target * w + z[idx] * (1 - w);
      }
    });
    if (reach) flat++; else joined++;
  }

  // 2 bis) croisements, de nouveau (la mise à plat des quais a pu les rapprocher), puis
  // raccords : la séparation des croisements abaisse ou relève un tronçon jusqu'à son
  // extrémité, et le tronçon suivant restait à l'ancienne hauteur (marche de 2 à 10 m en
  // plein tunnel, ligne 14 à Saint-Lazare, RER B et D à Châtelet). Les deux étapes sont
  // répétées jusqu'à ce que tout soit raccordé ; les raccords passent en dernier (une
  // voie coupée se voit bien plus qu'un croisement un peu serré).
  const J = junctionGroups(prof, lineOf, linesOf);
  let rejoined = 0, shared = 0;
  for (let it = 0; it < 10; it++) {
    sep += separateCrossings(prof, lineOf, net);
    shared += sharedTracks(prof, lineOf);
    const n = enforceJunctions(prof, J);
    rejoined += n;
    if (!n) break;
  }
  // dernier mot aux raccords (une correction peut en décaler un voisin sur un tronçon court)
  for (let it = 0; it < 10; it++) { sharedTracks(prof, lineOf); const n = enforceJunctions(prof, J); if (!n) break; }
  // garantie finale : les raccords seuls, jusqu'à ce qu'il n'en reste aucun à corriger
  // (voies communes et raccords peuvent se renvoyer la balle : RER A à Cergy-Préfecture,
  // marche de 12 m avec les données OSM d'un soir)
  let left = 0;
  for (let it = 0; it < 30; it++) { left = enforceJunctions(prof, J); if (!left) break; }
  if (left) console.warn(`⚠  Raccords : ${left} encore à des hauteurs différentes`);
  console.log(`Croisements : ${sep} corrections d'écart vertical entre lignes ; ${rejoined} raccords et ${shared} voies communes remis à la même hauteur`);

  // 3) simplification 3D et enregistrement
  data.shapes = data.shapes.map((enc, si) => {
    const { pts, z } = prof[si];
    if (z.every((v) => Math.abs(v) < 1)) return enc;
    const keep = simplify3(pts, z, 1.5, 0.8);
    under++;
    data.elev[si] = keep.map((i) => Math.round(z[i] * 2));
    return encodePolyline(keep.map((i) => pts[i]));
  });
  console.log(`Altitude : ${flat} quais mis à plat, ${joined} autres raccords mis à la même hauteur`);
  console.log(`Altitude des voies : ${under} tracés sur ${total} en souterrain ou sur viaduc`);
}

function recalibrate(data, ways) {
  const net = new Network(data);
  const geom = (w) => w.geometry.map((n) => [n.lon, n.lat]);
  // niveau de la voie (< 0 en tunnel) : deux voies qui se touchent sur le plan mais pas en
  // altitude (tunnel du RER A sous les voies de surface de Gare de Lyon) ne se raccordent pas
  const lvlOf = (w) => { const n = parseFloat(String(w.tags.layer ?? w.tags.level ?? '').split(';')[0]); return Number.isFinite(n) ? n : w.tags.tunnel === 'yes' ? -1 : w.tags.bridge === 'yes' ? 1 : 0; };
  const gw = (w) => ({ pts: geom(w), service: !!w.tags.service, lvl: lvlOf(w) });
  // écart à la réalité : voies principales (sans voies de garage, de dépôt…)
  const main = ways.filter((w) => !/^(yard|siding|spur)$/.test(w.tags.service || ''));
  const subwayWays = ways.filter((w) => w.tags.railway === 'subway');
  // RER et trains : jamais dans un tunnel de métro (le RER E était dessiné dans celui de la
  // ligne 1 entre La Défense et Porte Maillot, le RER D dans celui de la 14 à Gare de Lyon)
  const isRail = (w) => w.tags.railway !== 'subway';
  const allIdx = segIndex(main.filter(isRail).map(geom));
  const allDir = segIndexDir(main.filter(isRail).map(geom));
  const railGraph = graph(ways.filter((w) => isRail(w) && !/^(yard|siding)$/.test(w.tags.service || '')).map(gw));
  const subwayAll = { idx: segIndex(main.filter((w) => w.tags.railway === 'subway').map(geom)), dir: segIndexDir(main.filter((w) => w.tags.railway === 'subway').map(geom)), g: graph(subwayWays.map(gw)) };
  const metro = new Map();
  const metroFor = (line) => {
    if (!metro.has(line)) {
      const name = String(net.lines[line].name).toLowerCase();
      const ws = subwayWays.filter((w) => String(w.tags.ref || '').toLowerCase().replace(/^m/, '').split(/[;,]/).includes(name) && !/^(yard|siding|spur)$/.test(w.tags.service || ''));
      metro.set(line, ws.length < 3 ? subwayAll : { idx: segIndex(ws.map(geom)), dir: segIndexDir(ws.map(geom)), g: graph(ws.map(gw)), fallback: subwayAll });
    }
    return metro.get(line);
  };
  const railCtx = { idx: allIdx, dir: allDir, g: railGraph };
  // RER : voies nommées pour la ligne dans OSM (« RER A », « RER B - Ligne de Sceaux »…).
  // Dans les pôles, les voies de plusieurs lignes sont côte à côte, à 15-40 m (A, B et D
  // à Châtelet, A et D entre Châtelet et Gare de Lyon) : à moins de 40 m de sa propre
  // voie, une ligne doit rouler dessus, pas sur celle de la voisine.
  // (nom de la voie ou référence locale ; la ligne de Sceaux et la branche de Roissy sont
  // le RER B, la plupart des voies du RER D ne le disent que dans local_ref)
  const rerOf = (w) => {
    const n = String(w.tags.name || '') + ' | ' + String(w.tags.local_ref || ''), set = new Set();
    for (const m of n.matchAll(/\bRER\s*([A-E])\d?\b|ligne ([A-E]) du RER/gi)) set.add((m[1] || m[2]).toUpperCase());
    if (/\bEOLE\b/i.test(n)) set.add('E');
    if (/Ligne de Sceaux|Roissy 2-RER/i.test(n)) set.add('B');
    return set;
  };
  const rer = new Map();
  const rerFor = (line) => {
    if (!rer.has(line)) {
      const X = String(net.lines[line].name).toUpperCase();
      const own = main.filter((w) => w.tags.railway !== 'subway' && !w.tags.service && rerOf(w).has(X));
      if (own.length < 3) rer.set(line, railCtx);
      else {
        const NEAR = 40;
        const ownIdx = segIndex(own.map(geom)), ownDir = segIndexDir(own.map(geom));
        const idx = (p, r) => { const o = ownIdx(p, r); return o < NEAR ? o : allIdx(p, r); };
        const dir = (p, brg) => (ownIdx(p, 1) < NEAR ? ownDir(p, brg) : allDir(p, brg));
        const g = graph(ways.filter((w) => isRail(w) && !/^(yard|siding)$/.test(w.tags.service || '')).map((w) => {
          const set = rerOf(w), mine = set.has(X);
          return { ...gw(w), own: mine && !w.tags.service, wt: mine ? 0.7 : set.size ? 4 : 1 };
        }));
        rer.set(line, { idx, dir, g, strict: true, ownIdx });
      }
    }
    return rer.get(line);
  };
  const ctx = (line) => { const m = net.lines[line].mode; return m === 'metro' ? metroFor(line) : m === 'rer' ? rerFor(line) : railCtx; };
  const inZone = (p) => p[1] > 48.12 && p[1] < 49.23 && p[0] > 1.42 && p[0] < 3.58;

  const fixedPairs = new Map(); // ligne|a|b (non orienté) -> points corrigés (a → b)
  const report = { checked: 0, ok: 0, fixed: 0, rejected: 0, byLine: {} };
  const shapeOf = new Map();
  const candidates = new Map(); // ligne|a|b (non orienté) -> [[mission, tronçon, même sens que a → b]]
  data.patterns.forEach((p, pi) => {
    for (let k = 0; k < p.st.length - 1; k++) {
      const [x, y] = [p.st[k], p.st[k + 1]].sort();
      const key = p.line + '|' + x + '|' + y;
      if (!candidates.has(key)) candidates.set(key, []);
      candidates.get(key).push([pi, k, p.st[k] === x]);
    }
  });
  data.patterns.forEach((p, pi) => {
    const P = net.patterns[pi];
    for (let k = 0; k < p.st.length - 1; k++) {
      const a = p.st[k], b = p.st[k + 1];
      const pair = p.line + '|' + [a, b].sort().join('|');
      let pts = null;
      if (fixedPairs.has(pair)) {
        const f = fixedPairs.get(pair);
        if (f && !f.ok) pts = f.a === a ? f.pts : [...f.pts].reverse();
      } else {
        const { idx, g } = ctx(p.line);
        // tracé de départ : le meilleur des tracés GTFS de ce tronçon (toutes missions),
        // pas celui de la première mission rencontrée (RER B Massy-Palaiseau → Massy-Verrières :
        // arrêt d'une mission placé sur le quai du RER C, saut de 470 m à travers le faisceau)
        let leg = null, legScore = Infinity;
        for (const [pj, kj, fwd] of candidates.get(pair) || []) {
          const c0 = net.legPoints(net.patterns[pj], kj);
          if (!c0 || c0.length < 2) continue;
          const cxy = fwd ? c0 : [...c0].reverse(); // sens x → y (ordre trié des gares)
          const c = a < b ? cxy : [...cxy].reverse(); // sens a → b de la mission en cours
          const dv = resample(c, 25).map((q) => idx(q)).sort((x, y) => x - y);
          const sc = dv[Math.floor(dv.length * 0.9)] + Math.max(0, dv[dv.length - 1] - 25) * 0.5;
          if (sc < legScore - 1e-6) { legScore = sc; leg = c; }
        }
        if (!leg || leg.length < 2 || !leg.every(inZone)) { fixedPairs.set(pair, null); continue; }
        const samples = resample(leg, 20);
        const raw = samples.map((q) => idx(q));
        const devs = [...raw].sort((x, y) => x - y);
        const p90 = devs[Math.floor(devs.length * 0.9)];
        // RER : une portion d'au moins 100 m sur la voie d'une autre ligne (sa propre voie
        // étant à côté) suffit à recalculer l'itinéraire, même si le reste est juste
        let run = 0, worst = 0, runNear = 0, near = 0;
        const ownI = ctx(p.line).ownIdx;
        if (ctx(p.line).strict) for (const q of samples) {
          const d = idx(q); run = d > 12 ? run + 20 : 0; worst = Math.max(worst, run);
          // voies propres un peu plus loin (40-150 m) sur une longue portion, non empruntées
          const o = ownI(q); runNear = o > 12 && o < 150 ? runNear + 20 : 0; near = Math.max(near, runNear);
        }
        report.checked++;
        const conform = p90 <= 15 && worst < 100;
        const tryOwn = conform && near >= 300; // essai, retenu seulement s'il suit les voies propres
        if (conform && !tryOwn) { report.ok++; fixedPairs.set(pair, { a, pts: leg, ok: true }); continue; }
        const corridor = segIndex([leg]);
        let len = 0; for (let i = 1; i < leg.length; i++) len += dist(leg[i - 1], leg[i]);
        let r = route(g, leg[0], leg[leg.length - 1], corridor, len * 3 + 2000, !!ctx(p.line).strict);
        // voies de la ligne mal renseignées dans OSM : tout le réseau de métro
        const fb = ctx(p.line).fallback;
        if (!r && fb) r = route(fb.g, leg[0], leg[leg.length - 1], corridor, len * 3 + 2000);
        let ok = false;
        if (r && r.length > 1) {
          let rl = 0; for (let i = 1; i < r.length; i++) rl += dist(r[i - 1], r[i]);
          const rs = resample(r, 25).map((q) => corridor(q, 3)).sort((x, y) => x - y);
          // itinéraire presque entièrement sur les voies nommées pour la ligne : on lui fait
          // confiance même loin du tracé officiel (tunnel EOLE du RER E entre Porte Maillot et
          // La Défense, à 500 m du tracé IDFM qui suit la ligne 1)
          const own = ctx(p.line).ownIdx;
          const ownShare = own ? resample(r, 25).filter((q) => own(q) < 8).length / Math.max(1, rs.length) : 0;
          ok = rl > len * 0.75 && rl < len * 1.5 + 200 && rs[Math.floor(rs.length * 0.9)] < (ownShare >= 0.8 ? 1200 : 350) && (!tryOwn || ownShare >= 0.8);
          if (ok) {
            // raccord aux extrémités du tracé d'origine (positions des gares)
            pts = simplify([leg[0], ...r, leg[leg.length - 1]], 1.5);
            fixedPairs.set(pair, { a, pts });
            report.fixed++;
            const ln = net.lineLabel(p.line);
            (report.byLine[ln] ||= []).push(`${net.stations[a].name} → ${net.stations[b].name} (${Math.round(p90)} m)`);
          }
        }
        if (!ok && tryOwn) { report.ok++; fixedPairs.set(pair, { a, pts: leg, ok: true }); continue; }
        if (!ok) {
          report.rejected++; fixedPairs.set(pair, null);
          if (process.env.DEBUG) {
            let why = 'pas d\'itinéraire';
            if (r && r.length > 1) { let rl = 0; for (let i = 1; i < r.length; i++) rl += dist(r[i - 1], r[i]); const rs = resample(r, 25).map((q) => corridor(q, 3)).sort((x, y) => x - y); why = `longueur ${Math.round(rl)} m pour ${Math.round(len)} m, écart au couloir ${Math.round(rs[Math.floor(rs.length * 0.9)])} m`; }
            else { const { g } = ctx(p.line); why += ` (gare la plus proche : ${Math.round(g.near(leg[0], 2000)?.d ?? -1)} m / ${Math.round(g.near(leg[leg.length - 1], 2000)?.d ?? -1)} m)`; }
            console.log('  rejeté', net.lineLabel(p.line), net.stations[a].name, '→', net.stations[b].name, `(${Math.round(p90)} m) :`, why);
          }
        }
      }
      if (pts) {
        const sk = encodePolyline(pts);
        if (!shapeOf.has(sk)) { shapeOf.set(sk, data.shapes.length); data.shapes.push(sk); }
        (p.fix ||= {})[k] = shapeOf.get(sk);
      }
    }
  });

  // Ligne dessinée : là où le référentiel s'écarte de plus de 25 m des voies réelles et
  // qu'un tronçon conforme (vérifié ou recalé) de la ligne passe à proximité, on retire
  // la portion schématique et on dessine ce tronçon à la place.
  const legsByLine = new Map();
  for (const [pair, f] of fixedPairs) if (f) { const line = pair.split('|')[0]; if (!legsByLine.has(line)) legsByLine.set(line, []); legsByLine.get(line).push(f); }
  let removed = 0;
  for (const [line, legs] of legsByLine) {
    const add = new Set(legs.filter((f) => !f.ok));
    if (data.ref?.[line]) {
      const { idx } = ctx(line);
      const nearLeg = segIndex(legs.map((f) => f.pts));
      const out = [], gaps = [];
      for (const enc of data.ref[line]) {
        const pts = resample(decodePolyline(enc), 15);
        let run = [], touches = false;
        // petits restes de tracé schématique entre deux portions retirées : supprimés aussi
        const flush = (cut) => {
          const short = run.length * 15 < 150;
          if (run.length > 1 && !((touches || cut) && short)) out.push(encodePolyline(simplify(run, 2)));
          else if (run.length) { removed += run.length; gaps.push(...run); }
          run = []; touches = cut;
        };
        for (const q of pts) {
          if (idx(q) > 25 && nearLeg(q, 3) < 250) { removed++; gaps.push(q); if (run.length) flush(true); else touches = true; } else run.push(q);
        }
        flush(false);
      }
      data.ref[line] = out;
      if (gaps.length) {
        const gapIdx = segIndex(gaps.map((q) => [q, q]));
        for (const f of legs) if (f.pts.some((q) => gapIdx(q, 2) < 250)) add.add(f);
      }
    }
    if (add.size) (data.extra ||= {})[line] = [...(data.extra[line] || []), ...[...add].map((f) => encodePolyline(simplify(f.pts, 1.5)))];
  }

  console.log(`Recalage OSM : ${report.checked} tronçons contrôlés, ${report.ok} conformes, ${report.fixed} recalés, ${report.rejected} sans itinéraire OSM cohérent (conservés)`);
  for (const [l, r] of Object.entries(report.byLine)) console.log(`  ${l} : ${r.length} — ${r.slice(0, 6).join(', ')}${r.length > 6 ? '…' : ''}`);
  console.log(`  ligne dessinée : ${removed * 15} m de tracé schématique remplacés`);
  return ctx;
}

main();
