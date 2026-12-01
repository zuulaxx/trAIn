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
const OVERPASS = ['https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass-api.de/api/interpreter'];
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

/** Graphe des voies (sommets = nœuds OSM, partagés entre voies qui se raccordent). */
function graph(ways) {
  const key = (p) => p[0].toFixed(7) + ',' + p[1].toFixed(7);
  const nodes = new Map();
  const node = (p) => { const k = key(p); if (!nodes.has(k)) nodes.set(k, { p, adj: [] }); return k; };
  const ends = [];
  for (const w of ways) {
    // voies de service : utilisables pour la continuité, mais évitées
    const pts = w.pts || w, wt = w.service ? 3 : 1;
    let prev = null;
    for (const p of pts) { const k = node(p); if (prev && prev !== k) { const d = dist(nodes.get(prev).p, p); nodes.get(prev).adj.push([k, d * wt]); nodes.get(k).adj.push([prev, d * wt]); } prev = k; }
    ends.push(key(pts[0]), key(pts[pts.length - 1]));
  }
  const C = 0.003, cells = new Map();
  for (const [k, n] of nodes) { const c = Math.floor(n.p[0] / C) + ':' + Math.floor(n.p[1] / C); if (!cells.has(c)) cells.set(c, []); cells.get(c).push(k); }
  // extrémités de voies non raccordées dans OSM (≤ 8 m d'un autre nœud) : raccord
  for (const k of new Set(ends)) {
    const n = nodes.get(k), cx = Math.floor(n.p[0] / C), cy = Math.floor(n.p[1] / C);
    const linked = new Set([k, ...n.adj.map((e) => e[0])]);
    let best = null;
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const k2 of cells.get(x + ':' + y) || []) { if (linked.has(k2)) continue; const d = dist(n.p, nodes.get(k2).p); if (d <= 8 && (!best || d < best.d)) best = { k2, d }; }
    if (best) { n.adj.push([best.k2, best.d + 2]); nodes.get(best.k2).adj.push([k, best.d + 2]); }
  }
  const near = (p, maxD) => {
    let best = null; const cx = Math.floor(p[0] / C), cy = Math.floor(p[1] / C);
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (const k of cells.get(x + ':' + y) || []) { const d = dist(p, nodes.get(k).p); if (d <= maxD && (!best || d < best.d)) best = { k, d }; }
    return best;
  };
  return { nodes, near };
}

/** Plus court chemin sur les voies, pénalisé hors du couloir du tracé d'origine. */
function route(g, from, to, corridor, limit) {
  const s = g.near(from, 200), t = g.near(to, 200);
  if (!s || !t) return null;
  const best = new Map([[s.k, 0]]), prev = new Map(), heap = [[0, s.k]];
  const push = (x) => { heap.push(x); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
  while (heap.length) {
    const [d, k] = pop();
    if (k === t.k) break;
    if (d > (best.get(k) ?? Infinity) || d > limit) continue;
    const n = g.nodes.get(k);
    for (const [k2, w] of n.adj) {
      const p2 = g.nodes.get(k2).p;
      const off = corridor([(n.p[0] + p2[0]) / 2, (n.p[1] + p2[1]) / 2], 3);
      const nd = d + w * (off > 120 ? 6 : off > 60 ? 2 : 1);
      if (nd < (best.get(k2) ?? Infinity)) { best.set(k2, nd); prev.set(k2, k); push([nd, k2]); }
    }
  }
  if (!best.has(t.k)) return null;
  const pts = [];
  for (let k = t.k; ; k = prev.get(k)) { pts.push(g.nodes.get(k).p); if (k === s.k) break; }
  return pts.reverse();
}

function loadOsm() {
  if (!fs.existsSync(CACHE)) {
    fs.mkdirSync(path.dirname(CACHE), { recursive: true });
    for (const url of OVERPASS) {
      try {
        console.log('Téléchargement des voies OpenStreetMap…', url);
        execFileSync('curl', ['-sSf', '--max-time', '600', '--retry', '2', '-o', CACHE, '--data-urlencode', 'data=' + QUERY, url], { stdio: 'inherit' });
        JSON.parse(fs.readFileSync(CACHE, 'utf8'));
        break;
      } catch (e) { fs.rmSync(CACHE, { force: true }); console.warn('  échec :', e.message.split('\n')[0]); }
    }
  }
  if (!fs.existsSync(CACHE)) return null;
  return JSON.parse(fs.readFileSync(CACHE, 'utf8')).elements.filter((w) => w.geometry?.length > 1);
}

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
  unifyLegs(data, ctx);
  fs.writeFileSync(OUT, JSON.stringify(data));
}

/**
 * Une seule géométrie par tronçon, pour les deux sens et pour le dessin de la ligne :
 * le train roule exactement sur le trait dessiné (plus d'écart de 15 à 30 m dans les
 * faisceaux de voies, où le tracé officiel et le tracé des trains prenaient deux voies
 * voisines). Le dessin ne contient plus que les voies parcourues par les trains de
 * voyageurs : voies de service, de garage et raccordements d'ateliers disparaissent.
 * Pour chaque paire de gares, on garde le tracé le plus proche des voies réelles (OSM).
 */
function unifyLegs(data, ctx) {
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
  let chosenOsm = 0;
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
        const devs = resample(c.pts, 25).map((q) => ctx(line).idx(q)).sort((x, y) => x - y);
        score += devs[Math.floor(devs.length * 0.9)] ?? 0;
      }
      if (!best || score < best.score) best = { c, score };
    }
    if (ctx) chosenOsm++;
    const base = best.c;
    const idx = addShape(base.pts);
    for (const c of list) (data.patterns[c.pi].fix ||= {})[c.k] = c.a === base.a ? idx : -idx - 1;
    (ref[line] ||= []).push(idx);
  }
  // tous les tronçons ont désormais leur tracé : les tracés GTFS d'origine ne servent plus
  data.shapes = shapes;
  for (const p of data.patterns) { delete p.sh; delete p.off; }
  data.ref = ref;
  data.extra = {};
  console.log(`Tracé unique par tronçon : ${groups.size} tronçons (dessin = trajets des trains, voies de service retirées)`);
}

function recalibrate(data, ways) {
  const net = new Network(data);
  const geom = (w) => w.geometry.map((n) => [n.lon, n.lat]);
  const gw = (w) => ({ pts: geom(w), service: !!w.tags.service });
  // écart à la réalité : voies principales (sans voies de garage, de dépôt…)
  const main = ways.filter((w) => !/^(yard|siding|spur)$/.test(w.tags.service || ''));
  const subwayWays = ways.filter((w) => w.tags.railway === 'subway');
  const allIdx = segIndex(main.map(geom));
  const railGraph = graph(ways.filter((w) => !/^(yard|siding)$/.test(w.tags.service || '')).map(gw));
  const subwayAll = { idx: segIndex(main.filter((w) => w.tags.railway === 'subway').map(geom)), g: graph(subwayWays.map(gw)) };
  const metro = new Map();
  const metroFor = (line) => {
    if (!metro.has(line)) {
      const name = String(net.lines[line].name).toLowerCase();
      const ws = subwayWays.filter((w) => String(w.tags.ref || '').toLowerCase().replace(/^m/, '').split(/[;,]/).includes(name) && !/^(yard|siding|spur)$/.test(w.tags.service || ''));
      metro.set(line, ws.length < 3 ? subwayAll : { idx: segIndex(ws.map(geom)), g: graph(ws.map(gw)), fallback: subwayAll });
    }
    return metro.get(line);
  };
  const ctx = (line) => (net.lines[line].mode === 'metro' ? metroFor(line) : { idx: allIdx, g: railGraph });
  const inZone = (p) => p[1] > 48.12 && p[1] < 49.23 && p[0] > 1.42 && p[0] < 3.58;

  const fixedPairs = new Map(); // ligne|a|b (non orienté) -> points corrigés (a → b)
  const report = { checked: 0, ok: 0, fixed: 0, rejected: 0, byLine: {} };
  const shapeOf = new Map();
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
        const leg = net.legPoints(P, k);
        if (!leg || leg.length < 2 || !leg.every(inZone)) { fixedPairs.set(pair, null); continue; }
        const { idx, g } = ctx(p.line);
        const samples = resample(leg, 20);
        const devs = samples.map((q) => idx(q)).sort((x, y) => x - y);
        const p90 = devs[Math.floor(devs.length * 0.9)];
        report.checked++;
        if (p90 <= 15) { report.ok++; fixedPairs.set(pair, { a, pts: leg, ok: true }); continue; }
        const corridor = segIndex([leg]);
        let len = 0; for (let i = 1; i < leg.length; i++) len += dist(leg[i - 1], leg[i]);
        let r = route(g, leg[0], leg[leg.length - 1], corridor, len * 3 + 2000);
        // voies de la ligne mal renseignées dans OSM : tout le réseau de métro
        const fb = ctx(p.line).fallback;
        if (!r && fb) r = route(fb.g, leg[0], leg[leg.length - 1], corridor, len * 3 + 2000);
        let ok = false;
        if (r && r.length > 1) {
          let rl = 0; for (let i = 1; i < r.length; i++) rl += dist(r[i - 1], r[i]);
          const rs = resample(r, 25).map((q) => corridor(q, 3)).sort((x, y) => x - y);
          ok = rl > len * 0.75 && rl < len * 1.5 + 200 && rs[Math.floor(rs.length * 0.9)] < 350;
          if (ok) {
            // raccord aux extrémités du tracé d'origine (positions des gares)
            pts = simplify([leg[0], ...r, leg[leg.length - 1]], 1.5);
            fixedPairs.set(pair, { a, pts });
            report.fixed++;
            const ln = net.lineLabel(p.line);
            (report.byLine[ln] ||= []).push(`${net.stations[a].name} → ${net.stations[b].name} (${Math.round(p90)} m)`);
          }
        }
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
