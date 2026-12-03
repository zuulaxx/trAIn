import { Network, distance } from './network.js';
import { LiveState, STATUS } from './live.js';
import { vehicleIcon, arrowIcon, badgeHTML, tagIcon, glIcon, glBadgeHTML } from './icons.js';
import { TrainLayer, footprint, visualLengths, verticalScale, shownZ, exaggeration, offset } from './models.js';
import { railOffsetExpr, RAIL_PX } from './tracks.js';
import { Mainline, CATS, BRANDS } from './mainline.js';
import { MainlineLayer, glFootprint, consistSVG, GL_LANE_M } from './mainline-models.js';
import { initSheet } from './sheet.js';
import { BoardDetector, project, dist as gdist } from './locate.js';
import { summarize, headway, headwayTxt, topDests, GL_GROUPS, LATE_IDF, LATE_GL } from './stats.js';
import { SpeedMeter } from './speed.js';
import { addRelief, groundAt, groundRef, exaggeration as reliefExag, onReliefChange } from './terrain.js';

/* global maplibregl */

const TZ = 'Europe/Paris';
const MODE_RANK = { train: 0, rer: 1, metro: 2 };
const STYLE = 'https://tiles.openfreemap.org/styles/positron';
const MODEL_Z = 14.5; // à partir de ce zoom, les trains sont des rames 3D
const trainLayer = new TrainLayer();
const glLayer = new MainlineLayer({ groundAt: (lon, lat) => groundAt(map, lon, lat) * reliefExag(map), groundRef: () => groundRef(map) });

// ------------------------------------------------------------------ état
let net, live;
let gl = null; // grandes lignes SNCF
let glLast = 0, glError = null;
let clockOffset = 0; // écart horloge serveur - horloge locale (ms)
const nowSec = () => (Date.now() + clockOffset) / 1000;
const modes = new Set(['metro', 'rer', 'train', 'gl']);
let highlight = null; // ligne mise en avant
let selected = null; // { type: 'vehicle'|'station'|'line', id }
let follow = false;
let sheetCtl = null; // feuille glissante du panneau (mobile), voir sheet.js
let lastVehiclePos = null;
let lastData = 0;
let lastError = null;
let stats = null, statsAt = 0; // statistiques de circulation (widget, fiches ligne et gare)

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const hhmm = new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
const hhmmss = new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit' });
const fmt = (t) => hhmm.format(new Date(t * 1000));

function toast(msg, error = false, ms = 5000) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast glass' + (error ? ' error' : '');
  t.hidden = false;
  clearTimeout(toast._t);
  if (ms) toast._t = setTimeout(() => (t.hidden = true), ms);
}

// ------------------------------------------------------------------ carte
const map = new maplibregl.Map({
  container: 'map',
  style: STYLE,
  center: [2.3470, 48.8590],
  zoom: 15.2,
  pitch: 50,
  bearing: -12,
  maxPitch: 70,
  minZoom: 4.5,
  attributionControl: { compact: true, customAttribution: 'Temps réel et réseau © <a href="https://prim.iledefrance-mobilites.fr" target="_blank" rel="noopener">Île-de-France Mobilités</a> · Grandes lignes © <a href="https://data.sncf.com" target="_blank" rel="noopener">SNCF</a> (open data)' },
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');

// Pastilles : grandes en vue éloignée, puis petite étiquette au-dessus de la maquette 3D
// Pastilles en vue éloignée ; au-delà de MODEL_Z, étiquette au-dessus de la rame 3D
// (plus petites en vue d'ensemble : des centaines de trains, qui masquaient les gares)
const zoomSize = ['interpolate', ['linear'], ['zoom'], 5, 0.16, 8, 0.2, 10, 0.25, 12, 0.34, 13.5, 0.5, 14.5, 0.56];
const tagSize = ['interpolate', ['linear'], ['zoom'], MODEL_Z, 0.44, 17, 0.58];

function addBuildings() {
  const layers = map.getStyle().layers;
  const labelLayer = layers.find((l) => l.type === 'symbol' && l.layout?.['text-field'])?.id;
  if (!map.getSource('openmaptiles')) return;
  map.addLayer({
    id: 'buildings-3d', type: 'fill-extrusion', source: 'openmaptiles', 'source-layer': 'building', minzoom: 13.5,
    paint: {
      'fill-extrusion-color': '#dfe3ea',
      'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], 13.5, 0, 15, ['coalesce', ['get', 'render_height'], 12]],
      'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
      'fill-extrusion-opacity': 0.75,
    },
  }, labelLayer);
}

/** Voies des grandes lignes (sous les lignes IDFM) et gares desservies. */
function addMainlineLayers() {
  const rails = [];
  for (const { coords, lgv } of gl.rails()) for (const side of [-1, 1]) rails.push({ type: 'Feature', properties: { lgv, side, mode: 'train' }, geometry: { type: 'LineString', coordinates: coords } });
  map.addSource('gl-rails', { type: 'geojson', data: { type: 'FeatureCollection', features: rails } });
  const grow = Math.pow(2, 22 - 17.13);
  const w = (k) => ['interpolate', ['exponential', 2], ['zoom'], 5, 1.1 * k, 9, 1.8 * k, 12, 3 * k, 14.5, RAIL_PX.train * 0.9 * k, 17.13, RAIL_PX.train * 0.9 * k, 22, RAIL_PX.train * 0.9 * k * grow];
  map.addLayer({ id: 'gl-rails-casing', type: 'line', source: 'gl-rails', minzoom: 11, layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': w(1.6), 'line-offset': railOffsetExpr(), 'line-opacity': 0.8 } });
  map.addLayer({ id: 'gl-rails', type: 'line', source: 'gl-rails', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['case', ['get', 'lgv'], '#5b4a63', '#8a93a3'], 'line-width': w(1), 'line-offset': railOffsetExpr(), 'line-opacity': 0.85 } });
}

function addMainlineStations() {
  // importance d'une gare : gares parisiennes, puis nombre de liaisons
  const deg = {};
  for (const k of Object.keys(gl.geo.segs)) for (const u of k.replace('~', '').split('>')) deg[u] = (deg[u] || 0) + 1;
  const feats = Object.values(gl.stations).filter((s) => s.lon != null).map((s) => {
    // gare déjà représentée par une gare IDFM (même lieu) : seule celle d'IDFM est montrée de près
    const idf = Object.values(net.stations).some((o) => distance([o.lon, o.lat], [s.lon, s.lat]) < 350);
    return { type: 'Feature', properties: { id: s.id, name: s.name, rank: s.paris ? 3 : deg[s.id] >= 6 ? 2 : 1, idf }, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } };
  });
  map.addSource('gl-stations', { type: 'geojson', data: { type: 'FeatureCollection', features: feats } });
  const paint = {
    'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, ['*', 1.4, ['get', 'rank']], 9, ['+', 2.5, ['get', 'rank']], 13, ['+', 5, ['*', 1.5, ['get', 'rank']]]],
    'circle-color': '#ffffff', 'circle-stroke-color': '#5b4a63',
    'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 5, 1, 12, 2.4], 'circle-pitch-alignment': 'map',
  };
  // (pas d'expression « zoom » dans les filtres : une couche par tranche de zoom)
  map.addLayer({ id: 'gl-stations-lo', type: 'circle', source: 'gl-stations', maxzoom: 7, filter: ['>=', ['get', 'rank'], 2], paint }, 'stations');
  map.addLayer({ id: 'gl-stations', type: 'circle', source: 'gl-stations', minzoom: 7, maxzoom: 10, paint }, 'stations');
  map.addLayer({ id: 'gl-stations-hi', type: 'circle', source: 'gl-stations', minzoom: 10, filter: ['!', ['get', 'idf']], paint }, 'stations');
  const layout = (min) => ({
    'text-field': ['get', 'name'], 'text-font': ['Noto Sans Bold'],
    'text-size': ['interpolate', ['linear'], ['zoom'], 5.5, 11, 9, 13, 13, 15],
    'text-offset': [0, 0.9], 'text-anchor': 'top', 'text-max-width': 9, 'text-optional': true,
    'symbol-sort-key': ['-', 0, ['get', 'rank']],
  });
  const lpaint = { 'text-color': '#3b2f42', 'text-halo-color': '#ffffff', 'text-halo-width': 2 };
  map.addLayer({ id: 'gl-station-labels-lo', type: 'symbol', source: 'gl-stations', minzoom: 5.5, maxzoom: 8.5, filter: ['==', ['get', 'rank'], 2], layout: layout(), paint: lpaint }, 'stations');
  map.addLayer({ id: 'gl-station-labels', type: 'symbol', source: 'gl-stations', minzoom: 8.5, maxzoom: 10, filter: ['!=', ['get', 'rank'], 3], layout: layout(), paint: lpaint }, 'stations');
  map.addLayer({ id: 'gl-station-labels-hi', type: 'symbol', source: 'gl-stations', minzoom: 10, filter: ['!', ['get', 'idf']], layout: layout(), paint: lpaint }, 'stations');
}

function addMainlineIcons() {
  const kinds = { inoui: ['TGV', CATS.inoui.color], ouigo: ['OUIGO', CATS.ouigo.color], lyria: ['Lyria', CATS.lyria.color], ice: ['ICE', CATS.ice.color], ic: ['IC', CATS.ic.color], icn: ['IC', CATS.icn.color] };
  for (const [b, v] of Object.entries(BRANDS)) kinds['ter-' + b] = ['TER', v.color];
  for (const [k, [label, color]] of Object.entries(kinds)) {
    map.addImage('gl-' + k, glIcon(label, color), { pixelRatio: 2 });
    map.addImage('glsel-' + k, glIcon(label, color, { selected: true }), { pixelRatio: 2 });
    map.addImage('gltag-' + k, glIcon(label, color, { tag: true }), { pixelRatio: 2 });
    map.addImage('gltagsel-' + k, glIcon(label, color, { tag: true, selected: true }), { pixelRatio: 2 });
  }
}
const GL_LAYERS = ['gl-rails', 'gl-rails-casing', 'gl-stations-lo', 'gl-stations', 'gl-stations-hi', 'gl-station-labels-lo', 'gl-station-labels', 'gl-station-labels-hi'];
const glKind = (tr) => (tr.cat === 'ter' ? 'ter-' + tr.brand : tr.cat);
const glShort = (tr) => (tr.cat === 'ter' ? 'TER' : CATS[tr.cat].short);
const glBadge = (tr, cls = '') => glBadgeHTML(glShort(tr), tr.color, cls);
const glTitle = (tr) => {
  const brand = BRANDS[tr.brand]?.label || '';
  // « TER Hauts-de-France » porte déjà « TER » : pas de « TER TER »
  return (tr.cat === 'ter' ? (brand.startsWith('TER') ? brand : `TER ${brand}`.trim()) : CATS[tr.cat].label) + ' ' + tr.num;
};

/**
 * Découpe un tracé en portions au sol / hors sol. Même règle que les voies en relief
 * (depth.js, TrackDepth.runs) : un tronçon est en relief dès qu'un de ses bouts est à plus
 * de 0,3 m du sol. Ainsi, en vue 3D, aucun tronçon n'est dessiné à la fois au sol et en
 * relief (deux tracés légèrement décalés qui se croisaient), ni oublié.
 */
function splitByDepth(pts, z) {
  if (!z) return [{ coords: pts, deep: false }];
  const out = [];
  let cur = null;
  for (let i = 0; i < pts.length - 1; i++) {
    const deep = Math.abs(z[i]) > 0.3 || Math.abs(z[i + 1]) > 0.3;
    if (cur && cur.deep === deep) { cur.coords.push(pts[i + 1]); continue; }
    if (cur) out.push(cur);
    cur = { deep, coords: [pts[i], pts[i + 1]] }; // sommet commun : pas de trou
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Opacité d'un tracé : en vue 3D, les portions souterraines ou sur viaduc ne sont plus
 * dessinées au sol (la voie est dessinée en relief, à son niveau, par depth.js).
 */
function lineOpacity(base) {
  return ['interpolate', ['linear'], ['zoom'], MODEL_Z - 0.5, base, MODEL_Z, ['case', ['get', 'deep'], 0, base]];
}

function addNetworkLayers() {
  if (gl) addMainlineLayers();
  // Tracés
  // Tracés : deux voies parallèles par ligne (une par sens), écartées à partir du
  // zoom 12 ; les rames roulent chacune sur la sienne (voir tracks.js)
  // Portions souterraines ou sur viaduc (« deep ») : en vue 3D, la voie est dessinée en
  // relief à son altitude (depth.js) ; au sol, le tracé reste visible, estompé.
  const features = [];
  for (const line of net.lineList) {
    for (const { pts, z } of net.lineGeometries3(line.id)) {
      for (const { coords, deep } of splitByDepth(pts, z)) {
        for (const side of [-1, 1]) {
          features.push({ type: 'Feature', properties: { line: line.id, color: line.color, mode: line.mode, sort: 100 - line.order, side, deep }, geometry: { type: 'LineString', coordinates: coords } });
        }
      }
    }
  }
  map.addSource('lines', { type: 'geojson', data: { type: 'FeatureCollection', features } });
  // Largeur d'une voie : plus étroite que l'écart entre les deux voies pour qu'on
  // les distingue (liseré blanc entre elles), puis grandit avec la carte.
  const byMode = (m, r) => ['case', ['==', ['get', 'mode'], 'metro'], m, r];
  // En vue 3D, la largeur suit la carte (même taille sur le terrain à tous les zooms, comme
  // les rames et l'écart entre les voies) dès qu'elle dépasse la largeur du plan du réseau.
  const grow = Math.pow(2, 22 - 17.13);
  const W17 = (add) => [RAIL_PX.metro * 1.2 + add, RAIL_PX.rer * 1.2 + add];
  const zFrom = (w17, w12) => 17.13 - Math.log2(w17 / w12); // zoom où la largeur à l'échelle rejoint celle du plan
  const width = (add) => {
    const [m17, r17] = W17(add), m12 = 3.6 + add, r12 = 4.8 + add;
    const z = Math.min(zFrom(m17, m12), zFrom(r17, r12));
    return ['interpolate', ['exponential', 2], ['zoom'],
      9, byMode(1.6 + add * 0.5, 2.4 + add * 0.5), 12, byMode(m12, r12),
      z, byMode(m17 * Math.pow(2, z - 17.13), r17 * Math.pow(2, z - 17.13)),
      22, byMode(m17 * grow, r17 * grow)];
  };
  const offset = railOffsetExpr();
  map.addLayer({ id: 'lines-casing', type: 'line', source: 'lines', layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': ['get', 'sort'] }, paint: { 'line-color': '#ffffff', 'line-width': width(3), 'line-offset': offset, 'line-opacity': lineOpacity(0.9) } });
  map.addLayer({ id: 'lines', type: 'line', source: 'lines', layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': ['get', 'sort'] }, paint: { 'line-color': ['get', 'color'], 'line-width': width(0), 'line-offset': offset } });

  // Gares
  const st = Object.values(net.stations).map((s) => {
    const ms = new Set(s.lines.map((l) => net.lines[l].mode));
    return { type: 'Feature', id: undefined, properties: { id: s.id, name: s.name, n: s.lines.length, metro: ms.has('metro'), rer: ms.has('rer'), train: ms.has('train') }, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } };
  });
  map.addSource('stations', { type: 'geojson', data: { type: 'FeatureCollection', features: st } });
  map.addLayer({
    id: 'stations', type: 'circle', source: 'stations', minzoom: 10,
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, ['+', 2, ['*', 0.4, ['get', 'n']]], 13, ['+', 4.5, ['*', 0.8, ['get', 'n']]], 16, ['+', 8, ['get', 'n']]],
      'circle-color': '#ffffff',
      'circle-stroke-color': '#0b1f3a',
      'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 10, 1.2, 14, 2.6],
      'circle-pitch-alignment': 'map',
    },
  });
  if (gl) addMainlineStations();
  map.addLayer({
    id: 'station-labels', type: 'symbol', source: 'stations', minzoom: 11.5,
    layout: {
      'text-field': ['get', 'name'],
      'text-font': ['Noto Sans Bold'],
      'text-size': ['interpolate', ['linear'], ['zoom'], 11.5, 12, 14, 15, 17, 18],
      'text-offset': [0, 1.0],
      'text-anchor': 'top',
      'text-max-width': 9,
      'symbol-sort-key': ['-', 0, ['get', 'n']],
      'text-optional': true,
    },
    paint: { 'text-color': '#0b1f3a', 'text-halo-color': '#ffffff', 'text-halo-width': 2.6, 'text-halo-blur': 0.4 },
  });

  // Trains
  for (const line of net.lineList) {
    map.addImage('veh-' + line.id, vehicleIcon(line), { pixelRatio: 2 });
    map.addImage('vehsel-' + line.id, vehicleIcon(line, { selected: true }), { pixelRatio: 2 });
  }
  map.addImage('train-arrow', arrowIcon(), { pixelRatio: 2 });
  if (gl) addMainlineIcons();
  if (gl) addGlRouteLayers();
  map.addSource('vehicles', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  // Zone où se trouve à coup sûr le train sélectionné (au sol, en mètres réels)
  const mpp = (z) => (40075016.686 * Math.cos((48.86 * Math.PI) / 180)) / (512 * Math.pow(2, z));
  map.addLayer({
    id: 'veh-unc', type: 'circle', source: 'vehicles', filter: ['all', ['>', ['get', 'um'], 0], ['==', ['get', 'halo'], 'sel']],
    paint: {
      'circle-radius': ['interpolate', ['exponential', 2], ['zoom'], 8, ['/', ['get', 'um'], mpp(8)], 22, ['/', ['get', 'um'], mpp(22)]],
      'circle-color': ['get', 'color'], 'circle-opacity': 0.16, 'circle-blur': 0.35,
      'circle-stroke-color': ['get', 'color'], 'circle-stroke-width': 1.5, 'circle-stroke-opacity': 0.5,
      'circle-pitch-alignment': 'map',
    },
  });
  map.addLayer({
    id: 'veh-halo', type: 'circle', source: 'vehicles', filter: ['!=', ['get', 'halo'], ''],
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 11, 10, 15, 12, 21, 13.5, 29, 14.5, 36, 17, 52],
      'circle-color': ['match', ['get', 'halo'], 'stop', '#dc2626', 'delay', '#f59e0b', 'sel', '#0b1f3a', '#999'],
      'circle-opacity': ['match', ['get', 'halo'], 'sel', 0.25, 0.4],
      'circle-blur': 0.15,
      'circle-pitch-alignment': 'viewport',
    },
  });
  // Rames 3D (three.js) + emprises invisibles pour le clic
  for (const line of net.lineList) {
    map.addImage('tag-' + line.id, tagIcon(line), { pixelRatio: 2 });
    map.addImage('tagsel-' + line.id, tagIcon(line, { selected: true }), { pixelRatio: 2 });
  }
  map.addSource('veh-hit', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'veh-hit', type: 'fill', source: 'veh-hit', minzoom: MODEL_Z, paint: { 'fill-color': '#000', 'fill-opacity': 0 } });
  trainLayer.net = net;
  trainLayer.trackAt = (line, lon, lat) => net.trackPoint(line, lon, lat); // altitude de la voie, sur le relief
  trainLayer.groundRef = () => groundRef(map);
  trainLayer.exag = () => reliefExag(map);
  map.addLayer(trainLayer);
  trainLayer.depth?.filter(modes, highlight);
  map.addLayer(glLayer);
  map.addLayer({
    id: 'veh-arrow', type: 'symbol', source: 'vehicles', filter: ['==', ['get', 'moving'], true], maxzoom: MODEL_Z,
    layout: {
      'icon-image': 'train-arrow', 'icon-size': zoomSize, 'icon-rotate': ['get', 'bearing'], 'icon-rotation-alignment': 'map',
      'icon-offset': [0, -58], 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'symbol-sort-key': ['get', 'rank'],
    },
  });
  map.addLayer({
    id: 'vehicles', type: 'symbol', source: 'vehicles', maxzoom: MODEL_Z,
    layout: {
      'icon-image': ['get', 'icon'], 'icon-size': zoomSize, 'icon-allow-overlap': true, 'icon-ignore-placement': true,
      'symbol-sort-key': ['get', 'rank'], 'icon-pitch-alignment': 'viewport',
    },
  });
  map.addLayer({
    id: 'veh-tag', type: 'symbol', source: 'vehicles', minzoom: MODEL_Z,
    layout: {
      // toujours affichées, mais les noms (destinations, gares) les évitent au lieu de passer dessous
      'icon-image': ['get', 'tag'], 'icon-size': tagSize, 'icon-anchor': 'bottom', 'icon-offset': [0, -10],
      'icon-allow-overlap': true, 'icon-ignore-placement': false, 'symbol-sort-key': ['get', 'rank'],
      'icon-pitch-alignment': 'viewport',
    },
  });
  map.addLayer({
    id: 'veh-label', type: 'symbol', source: 'vehicles', minzoom: 15.5,
    layout: {
      'text-field': ['get', 'label'], 'text-font': ['Noto Sans Bold'], 'text-size': 14,
      'text-offset': [0, 2.6], 'text-anchor': 'top', 'text-optional': true, 'text-max-width': 12,
    },
    paint: { 'text-color': '#0b1f3a', 'text-halo-color': '#fff', 'text-halo-width': 2.5 },
  });

  // Placement de haut en bas : étiquettes des rames, puis noms des gares, puis destinations
  // des rames (les moins importantes, retirées en premier) ; plus de chevauchements dans
  // les grandes gares
  map.moveLayer('station-labels', 'veh-tag');
  map.moveLayer('veh-label', 'station-labels');

  applyFilters();
  bindMapEvents();
}

function applyFilters() {
  const m = ['literal', [...modes]];
  const lineF = ['all', ['in', ['get', 'mode'], m], ...(highlight ? [['==', ['get', 'line'], highlight]] : [])];
  map.setFilter('lines', ['in', ['get', 'mode'], m]);
  map.setFilter('lines-casing', ['in', ['get', 'mode'], m]);
  map.setPaintProperty('lines', 'line-opacity', lineOpacity(highlight ? ['case', ['==', ['get', 'line'], highlight], 1, 0.12] : 1));
  map.setPaintProperty('lines-casing', 'line-opacity', lineOpacity(highlight ? ['case', ['==', ['get', 'line'], highlight], 0.9, 0] : 0.9));
  trainLayer.depth?.filter(modes, highlight);
  for (const id of GL_LAYERS) {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', modes.has('gl') ? 'visible' : 'none');
  }
  if (map.getLayer('gl-rails')) map.setPaintProperty('gl-rails', 'line-opacity', highlight ? 0.25 : 0.85);
  const stF = ['any', ...[...modes].filter((x) => x !== 'gl').map((x) => ['get', x])];
  const hlSt = highlight ? ['in', ['get', 'id'], ['literal', Object.values(net.stations).filter((s) => s.lines.includes(highlight)).map((s) => s.id)]] : true;
  const anyIdf = [...modes].some((x) => x !== 'gl');
  map.setFilter('stations', ['all', anyIdf ? stF : false, hlSt]);
  map.setFilter('station-labels', ['all', anyIdf ? stF : false, hlSt]);
  for (const id of ['vehicles', 'veh-arrow', 'veh-label', 'veh-tag']) {
    const base = id === 'veh-arrow' ? [['==', ['get', 'moving'], true]] : [];
    map.setFilter(id, ['all', ...base, lineF]);
  }
  map.setFilter('veh-halo', ['all', ['!=', ['get', 'halo'], ''], lineF]);
  map.setFilter('veh-hit', lineF);
  map.setFilter('veh-unc', ['all', ['>', ['get', 'um'], 0], ['==', ['get', 'halo'], 'sel'], lineF]);
  updateVehicles(true);
}

// ------------------------------------------------------------------ trains
const UNC_SHOW = 45; // au-delà (s), la zone de présence probable est dessinée
/**
 * Zone où se trouve à coup sûr le train sélectionné (cercle de la couleur de la ligne).
 * L'erreur estimée de la position (s.unc, en secondes de trajet : précision des heures
 * annoncées, âge de l'information, arrêt imprévu) est doublée pour couvrir les cas
 * défavorables, convertie en mètres à la vitesse du train, puis bornée : jamais un
 * point (le quai, la longueur d'un train), jamais un cercle si grand qu'il ne dit
 * plus rien (plafond par type de train).
 */
const fmtDist = (m) => (m < 1000 ? m + ' m' : (m / 1000).toFixed(1).replace('.', ',') + ' km');
const UNC_LIMITS = { metro: [40, 450], rer: [70, 900], train: [70, 900], gl: [120, 1500], hs: [150, 2500] };
const UNC_SPEED = { metro: 11, rer: 17, train: 19, gl: 30, hs: 60 }; // m/s, vitesse moyenne entre deux gares
function certainRadius(s, kind) {
  const [min, max] = UNC_LIMITS[kind];
  const atPlatform = s.kind === 'station' && !s.stopped && !s.held;
  const r = (atPlatform ? 0.5 : 1) * 2 * (s.unc || 0) * UNC_SPEED[kind] + min;
  return Math.round(Math.max(min, Math.min(max, r)));
}

/**
 * Point au sol que l'on voit au même endroit de l'écran qu'un point en altitude (m, par
 * rapport au sol du centre de la carte, cf. terrain.js groundRef) : une
 * rame souterraine est dessinée plus bas quand la carte est inclinée, son étiquette et
 * sa zone de clic (couches MapLibre, au sol) sont placées là où on la voit.
 */
function screenGround(M, ll, alt) {
  const m = maplibregl.MercatorCoordinate.fromLngLat(ll, alt);
  const x = M[0] * m.x + M[4] * m.y + M[8] * m.z + M[12], y = M[1] * m.x + M[5] * m.y + M[9] * m.z + M[13], w = M[3] * m.x + M[7] * m.y + M[11] * m.z + M[15];
  if (w <= 1e-9) return ll;
  const t = map.transform;
  const g = map.unproject([((x / w + 1) / 2) * t.width, ((1 - y / w) / 2) * t.height]);
  return Number.isFinite(g.lng) ? [g.lng, g.lat] : ll;
}

let lastUpdate = 0;
// Vitesse du train à bord d'après le temps réel (compteur de vitesse sans GPS) : distance
// parcourue par le train sur la carte pendant les 10 dernières secondes.
const trail = [];
function trainTrail(t, lon, lat) {
  if (trail.length && t - trail[trail.length - 1].t < 0.5) return;
  trail.push({ t, lon, lat });
  while (trail.length && t - trail[0].t > 10) trail.shift();
}
function trainKmh() {
  if (!loc.aboard || trail.length < 2) return null;
  const a = trail[0], b = trail[trail.length - 1];
  if (nowSec() - b.t > 5 || b.t - a.t < 2) return null;
  return (distance([a.lon, a.lat], [b.lon, b.lat]) / (b.t - a.t)) * 3.6;
}

function updateVehicles(force = false) {
  if (!live || !map.getSource('vehicles')) return;
  const t = performance.now();
  const zoom = map.getZoom();
  const models = zoom >= MODEL_Z;
  // fréquence de mise à jour selon le zoom : un train (≈ 25 m/s) ne doit pas avancer de plus
  // d'un demi-pixel entre deux mises à jour ; vue d'ensemble : 600 ms au lieu de 160 (moins
  // de calcul et de batterie sur téléphone, mouvement identique à l'œil)
  const mpp = (40075016.686 * 0.658) / (512 * Math.pow(2, zoom));
  const interval = Math.min(600, Math.max(models ? 90 : 120, 24 * mpp));
  if (!force && t - lastUpdate < interval) return;
  lastUpdate = t;
  const now = nowSec();
  const features = [];
  const hits = [];
  const trains3d = [];
  let selPos = null;
  // zone visible (élargie) : on ne construit les maquettes que là où on regarde
  let bounds = null, M = null;
  const vz = verticalScale(zoom);
  if (models) {
    M = map.transform.customLayerMatrix();
    const b = map.getBounds();
    const dx = (b.getEast() - b.getWest()) * 0.25, dy = (b.getNorth() - b.getSouth()) * 0.25;
    bounds = [b.getWest() - dx, b.getSouth() - dy, b.getEast() + dx, b.getNorth() + dy];
  }
  const ab = loc.aboard;
  let abFound = false;
  for (const x of live.positions(now, { len: models ? visualLengths(zoom) : null })) {
    const j = x.j;
    const line = net.lines[j.line];
    // train à bord duquel on se trouve : placé d'après le GPS du téléphone (live.anchor)
    const isAb = ab?.type === 'vehicle' && ab.id === j.id;
    const s = x.s;
    if (isAb) { loc.trainPos = [s.lon, s.lat]; abFound = true; loc.lastPos = { lon: s.lon, lat: s.lat, line: j.line }; trainTrail(now, s.lon, s.lat); }
    if (!modes.has(line.mode)) continue;
    const isSel = selected?.type === 'vehicle' && selected.id === j.id;
    if (isSel) selPos = s;
    const halo = isSel ? 'sel' : s.stopped ? 'stop' : s.delay >= 120 ? 'delay' : '';
    const props = { id: j.id, line: j.line, mode: line.mode };
    const inView = models && s.lon > bounds[0] && s.lon < bounds[2] && s.lat > bounds[1] && s.lat < bounds[3];
    // rame en souterrain ou sur viaduc (vue 3D) : étiquette et clic là où elle est dessinée
    // (au sol, les couches MapLibre sont déjà posées sur le relief)
    const tp = inView ? net.trackPoint(j.line, s.lon, s.lat) : null;
    const alt = tp ? shownZ(tp.z, vz) : 0;
    const lift = Math.abs(alt) > 0.5 ? ((h) => (ll) => screenGround(M, ll, h))(alt + tp.base * reliefExag(map) - groundRef(map)) : null;
    s.view = lift ? lift([s.lon, s.lat]) : [s.lon, s.lat];
    if (isAb) loc.trainPos = s.view;
    features.push({
      type: 'Feature',
      properties: {
        ...props, icon: (isSel ? 'vehsel-' : 'veh-') + j.line, tag: (isSel ? 'tagsel-' : 'tag-') + j.line,
        bearing: s.bearing, moving: s.kind === 'moving' && !s.stopped, halo, color: line.color,
        um: isSel ? zoneRadius(s, line.mode) : 0,
        rank: isSel ? 100 : MODE_RANK[line.mode], label: '→ ' + j.dest,
      },
      geometry: { type: 'Point', coordinates: s.view },
    });
    if (inView && (!highlight || j.line === highlight)) {
      trains3d.push({ s, line, selected: isSel });
      const fp = footprint(s, line, zoom);
      hits.push({ type: 'Feature', properties: props, geometry: { type: 'Polygon', coordinates: [lift ? fp.map(lift) : fp] } });
    }
  }
  // Grandes lignes
  const gl3d = [];
  if (gl && modes.has('gl') && !highlight) {
    // trains à quai dans une même gare (terminus parisiens : 5 à 15 à la fois) : répartis
    // sur des voies voisines au lieu d'être tous dessinés au même point
    const glList = [...gl.positions(now)];
    const atSt = new Map();
    for (const x of glList) if (x.s.kind === 'station' && !onVoie(x)) { const k = x.s.st; if (!atSt.has(k)) atSt.set(k, []); atSt.get(k).push(x); }
    for (const g of atSt.values()) if (g.length > 1) g.sort((a, b) => (a.tr.id < b.tr.id ? -1 : 1)).forEach((x, i) => { x.lane = i - (g.length - 1) / 2; });
    for (let x of glList) {
      if (ab?.type === 'gltrain' && (x.tr.id === ab.id || x.with?.includes(ab.id))) {
        x = { ...x, s: aboardView(x.s) };
        loc.trainPos = [x.s.lon, x.s.lat];
        abFound = true;
        trainTrail(now, x.s.lon, x.s.lat);
      }
      const { tr, s } = x;
      const id = 'gl:' + tr.id;
      const isSel = selected?.type === 'gltrain' && (selected.id === tr.id || x.with?.includes(selected.id));
      if (isSel) selPos = s;
      const k = glKind(tr);
      const props = { id, line: 'gl', mode: 'gl' };
      features.push({
        type: 'Feature',
        properties: {
          ...props, icon: (isSel ? 'glsel-' : 'gl-') + k, tag: (isSel ? 'gltagsel-' : 'gltag-') + k,
          bearing: s.bearing, moving: s.kind === 'moving', halo: isSel ? 'sel' : s.delay >= 300 ? 'delay' : '', color: tr.color,
          um: isSel ? zoneRadius(s, tr.hs ? 'hs' : 'gl') : 0, rank: isSel ? 100 : 3, label: '→ ' + gl.destName(tr),
        },
        geometry: { type: 'Point', coordinates: x.lane ? offset([s.lon, s.lat], (s.bearing || 0) + 90, x.lane * GL_LANE_M * exaggeration(zoom).w) : [s.lon, s.lat] },
      });
      if (models && s.lon > bounds[0] && s.lon < bounds[2] && s.lat > bounds[1] && s.lat < bounds[3]) {
        gl3d.push({ ...x, selected: isSel });
        hits.push({ type: 'Feature', properties: props, geometry: { type: 'Polygon', coordinates: [glFootprint(x, zoom)] } });
      }
    }
  }
  if (ab) {
    // train introuvable (terminus, course supprimée…) depuis 30 s : on n'est plus à bord
    if (abFound) loc.aboardSeen = now;
    else if (now - (loc.aboardSeen || now) > 30) endAboard('Votre train n\'est plus sur la carte (terminus ?) : suivi arrêté.');
    else loc.aboardSeen ||= now;
  }
  if (markerWanted()) placeMarker();
  map.getSource('vehicles').setData({ type: 'FeatureCollection', features });
  map.getSource('veh-hit').setData({ type: 'FeatureCollection', features: hits });
  trainLayer.visible = models;
  trainLayer.update(trains3d, zoom);
  glLayer.visible = models;
  glLayer.update(gl3d, zoom);
  if (selected?.type === 'gltrain' && selPos && follow && !followFlying()) followEase([selPos.lon, selPos.lat]);
  if (selected?.type === 'gltrain' && !selPos && follow) { follow = false; toast('Le train n\'est plus sur la carte : suivi arrêté', false, 4000); renderPanel(true); }
  refreshGlRoute();
  if (selected?.type === 'vehicle') {
    if (selPos) {
      lastVehiclePos = { lon: selPos.lon, lat: selPos.lat, line: live.journeys.get(selected.id)?.line };
      if (follow && !followFlying()) followEase(selPos.view || [selPos.lon, selPos.lat]);
    }
  }
  if (t - statsAt > 1000) updateStats(now);
}

// ------------------------------------------------------------------ statistiques
/** Comptage des trains en circulation (au plus une fois par seconde) et widget. */
function updateStats(now) {
  statsAt = performance.now();
  // mêmes positions que la carte (en cache pour cet instant)
  stats = summarize(live.positions(now), gl ? gl.positions(now) : null, (l) => net.lines[l]?.mode);
  const w = $('#stats');
  if (!live.fetchedAt && !gl?.src) return;
  w.hidden = false;
  const nb = (n) => n.toLocaleString('fr-FR');
  const html = `<span class="st-total"><b>${nb(stats.total)}</b><small>en circulation</small></span><span class="st-modes">` +
    STAT_MODES.filter(([m]) => m !== 'gl' || gl).map(([m, ico]) => `<span class="st-m${modes.has(m) ? '' : ' off'}">${ico}<b>${nb(stats.modes[m])}</b></span>`).join('') + '</span>';
  if (html !== w._html) {
    w._html = html;
    w.innerHTML = html;
    w.setAttribute('aria-label', `${stats.total} trains en circulation : ${STAT_MODES.filter(([m]) => m !== 'gl' || gl).map(([m, , label]) => `${stats.modes[m]} ${label}`).join(', ')}. Voir les statistiques`);
  }
}
const STAT_MODES = [
  ['metro', '<span class="m-ico metro" aria-hidden="true">M</span>', 'métros'],
  ['rer', '<span class="m-ico rer" aria-hidden="true">RER</span>', 'RER'],
  ['train', '<span class="m-ico train" aria-hidden="true">T</span>', 'Transilien'],
  ['gl', '<span class="m-ico gl" aria-hidden="true">TGV</span>', 'grandes lignes'],
];
const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);
const plural = (n, one, many = one + 's') => `${n.toLocaleString('fr-FR')} ${n > 1 ? many : one}`;

/** Petites tuiles chiffrées : [[valeur, libellé, classe, icône]]. */
function kpisHTML(items, cls = '') {
  return `<div class="kpis ${cls}">${items.filter(Boolean).map(([v, label, c = '', ico = '']) => `<div class="kpi ${c}">${ico}<b>${v}</b><span>${label}</span></div>`).join('')}</div>`;
}

/** Barre de ponctualité : à l'heure / en retard / à l'arrêt. */
function punctualityHTML(n, late, stopped) {
  if (!n) return '';
  const ok = Math.max(0, n - late - stopped);
  return `<div class="punct" role="img" aria-label="${pct(ok, n)} % à l'heure, ${pct(late, n)} % en retard, ${pct(stopped, n)} % à l'arrêt ou ralentis">
    <span class="k-ok" style="flex:${ok}"></span><span class="k-late" style="flex:${late}"></span><span class="k-stop" style="flex:${stopped}"></span></div>
    <div class="punct-key"><span class="k-ok">À l'heure ${pct(ok, n)} %</span><span class="k-late">En retard ${pct(late, n)} %</span>${stopped ? `<span class="k-stop">À l'arrêt ${pct(stopped, n)} %</span>` : ''}</div>`;
}

/** Fiche « En circulation » (clic sur le widget). */
function renderStats(now) {
  const st = stats;
  if (!st) return `<div class="p-head"><h2 id="panel-title">En circulation</h2></div><div class="p-body"><p class="empty">Chargement…</p></div>`;
  let html = `<div class="p-head"><h2 id="panel-title">En circulation</h2>
    <div class="sub">À ${fmt(now)} · <b>${plural(st.total, 'train')}</b> sur la carte</div></div><div class="p-body">`;
  html += kpisHTML(STAT_MODES.filter(([m]) => m !== 'gl' || gl).map(([m, ico]) => [st.modes[m].toLocaleString('fr-FR'), { metro: 'Métro', rer: 'RER', train: 'Transilien', gl: 'Grandes lignes' }[m], '', ico]), 'modes');
  if (st.timed.n) {
    html += `<section class="line-block"><h3>Ponctualité · RER et Transilien</h3>${punctualityHTML(st.timed.n, st.timed.late, st.timed.stopped)}
      <p class="hint">En retard : plus de ${LATE_IDF / 60} min d'écart avec l'horaire prévu. À l'arrêt : train immobile ou ralenti alors qu'il devrait rouler. Le métro n'a pas d'horaire théorique : pas de retard mesurable.</p></section>`;
  }
  for (const [m, label] of [['metro', 'Métro'], ['rer', 'RER'], ['train', 'Transilien']]) {
    const lines = net.lineList.filter((l) => l.mode === m);
    const max = Math.max(1, ...lines.map((l) => st.lines.get(l.id)?.n || 0));
    html += `<section class="line-block"><h3>${label} <small class="count">${plural(st.modes[m], 'train')}</small></h3><div class="lrows">`;
    for (const l of lines) {
      const L = st.lines.get(l.id);
      const n = L?.n || 0;
      html += `<button class="lrow${n ? '' : ' none'}" data-line="${l.id}" aria-label="${esc(net.lineLabel(l.id))} : ${plural(n, 'train')} en circulation${L?.late ? `, ${L.late} en retard` : ''}">
        ${badgeHTML(l, 'sm')}<span class="bar"><span style="width:${(100 * n) / max}%;background:${l.color}"></span></span>
        <b>${n}</b>${L?.late ? `<span class="tag warn" title="En retard">${L.late}</span>` : '<span></span>'}</button>`;
    }
    html += '</div></section>';
  }
  if (gl) {
    html += `<section class="line-block"><h3>Grandes lignes <small class="count">${plural(st.modes.gl, 'train')}</small></h3>`;
    html += kpisHTML(GL_GROUPS.map(([k, label]) => [st.gl.cats[k], label]));
    if (st.modes.gl) html += `<p class="hint">${st.gl.late ? `<b>${plural(st.gl.late, 'train')}</b> en retard de plus de ${LATE_GL / 60} min (${pct(st.gl.late, st.modes.gl)} %).` : `Aucun train en retard de plus de ${LATE_GL / 60} min.`}</p>`;
    html += '</section>';
  }
  html += `<p class="note">Trains dessinés sur la carte à cet instant, d'après le temps réel IDFM et SNCF. Une rame qui attend au terminus n'est comptée qu'une fois ; deux TGV couplés forment un seul train. Touchez une ligne pour la voir.</p></div>`;
  return html;
}

/** Trains d'une ligne à quai / en approche de chaque gare (schéma de ligne). */
function stationMarks(L, sid) {
  if (!L) return '';
  const ids = net.siblings(sid);
  const at = ids.reduce((a, x) => a + (L.at.get(x) || 0), 0), nx = ids.reduce((a, x) => a + (L.next.get(x) || 0), 0);
  return (at ? `<span class="mk at" title="${plural(at, 'train')} à quai">${at > 1 ? at : ''}</span>` : '') +
    (nx ? `<span class="mk nx" title="${plural(nx, 'train')} en approche">${nx > 1 ? nx : ''}</span>` : '');
}

/**
 * Fréquence d'une ligne dans une gare, par sens de marche : [{ dests, m }]. Le sens est
 * donné par la gare suivante de chaque train (le sens publié ne suit pas les branches).
 */
function lineHeadways(line, sid, now) {
  const g = live?.departures(net.siblings(sid), now).get(line);
  if (!g) return [];
  const by = new Map();
  for (const list of g.values()) for (const x of list) {
    if (x.c.status === STATUS.CANCELLED) continue;
    const r = x.j.route, i = r.indexOf(x.c);
    const nx = i >= 0 && r[i + 1] ? r[i + 1].st : null;
    if (!nx) continue;
    if (!by.has(nx)) by.set(nx, []);
    by.get(nx).push(x);
  }
  return [...by.values()].map((list) => {
    list.sort((a, b) => a.t - b.t);
    const dc = new Map();
    for (const x of list) dc.set(x.j.dest, (dc.get(x.j.dest) || 0) + 1);
    return { dests: topDests(dc, 3), n: list.length, m: headway(list.map((x) => x.t), now) };
  }).filter((x) => x.m).sort((a, b) => b.n - a.n).slice(0, 2);
}

function frame() {
  updateVehicles();
  requestAnimationFrame(frame);
}

/** Après une mise à jour, retrouve la rame suivie si son identifiant a changé. */
function reattachSelection() {
  if (selected?.type !== 'vehicle' || live.journeys.has(selected.id) || !lastVehiclePos) return;
  const now = nowSec();
  let best = null;
  for (const { j, s } of live.positions(now)) {
    if (j.line !== lastVehiclePos.line) continue;
    const d = distance([s.lon, s.lat], [lastVehiclePos.lon, lastVehiclePos.lat]);
    if (d < 1500 && (!best || d < best.d)) best = { d, id: j.id };
  }
  if (best) selected.id = best.id;
}

/** Train à quai sur sa voie annoncée (voies.json) : déjà à sa place, pas de décalage. */
function onVoie(x) {
  const p = x.s.path?.platform;
  return !!p && (x.s.f === 0 ? p.a : x.s.f === 1 ? p.b : false);
}

// ------------------------------------------------------------------ données temps réel
/** Réponse JSON du serveur, ou erreur au message lisible (page d'erreur HTML, coupure…). */
async function readJson(res) {
  const data = await res.json().catch(() => null);
  if (data) return data;
  throw new Error(res.ok ? 'réponse illisible du serveur' : res.status >= 500 ? 'serveur indisponible, nouvel essai automatique' : 'erreur ' + res.status);
}
/** Message d'erreur réseau en français (« Failed to fetch » → pas de connexion…). */
function netMessage(e) {
  if (!navigator.onLine) return 'pas de connexion internet';
  if (e instanceof TypeError) return 'serveur injoignable, nouvel essai automatique';
  return e.message;
}

async function poll() {
  try {
    const t0 = Date.now();
    const res = await fetch('api/live', { cache: 'no-store' });
    const t1 = Date.now();
    const st = Number(res.headers.get('x-server-time'));
    if (st) clockOffset = st + (t1 - t0) / 2 - t1;
    const data = await readJson(res);
    if (!res.ok) {
      if (data.loading && !lastData) {
        // Serveur en train de récupérer les premières données : nouvel essai rapide
        $('#freshness').textContent = 'Chargement du temps réel…';
        toast('Chargement des données temps réel en cours…', false, 6000);
        schedulePoll(5000);
        return;
      }
      throw new Error(data.error || 'HTTP ' + res.status);
    }
    if (data.t !== lastData) {
      lastData = data.t;
      live.ingest(data);
      reattachSelection();
      reattachAboard();
      updateVehicles(true);
      renderPanel();
    }
    if (lastError) { lastError = null; toast('Connexion au temps réel rétablie'); }
  } catch (e) {
    console.error(e);
    if (!lastError) toast('Temps réel momentanément indisponible : ' + netMessage(e), true, 8000);
    lastError = e;
  }
  schedulePoll(lastError ? 10_000 : nextPollMs());
  updateStatus();
}

// IDFM régénère son flux toutes les 2 minutes ; le serveur le récupère environ 16 s
// après, puis le télécharge et le trie (≈ 10 à 25 s). On interroge donc le serveur
// au moment où la version suivante doit arriver, puis toutes les 6 s jusqu'à la
// recevoir, au lieu d'un intervalle fixe qui ajoutait jusqu'à 20 s de retard.
let pollTimer = null;
function schedulePoll(ms) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, ms);
}
function nextPollMs() {
  if (!live?.sourceAt) return 5000;
  const late = nowSec() - (live.sourceAt + 120 + 16 + 8);
  if (late < 0) return Math.min(-late * 1000, 60_000);
  return late > 300 ? 20_000 : 6000;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && lastData) poll();
  if (document.visibilityState === 'visible' && gl) pollGl();
});

// Grandes lignes SNCF : nouvelle version toutes les ≈ 95 s (temps réel SNCF)
let glTimer = null;
async function pollGl() {
  clearTimeout(glTimer);
  try {
    const res = await fetch('api/gl', { cache: 'no-store' });
    const data = await readJson(res);
    if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
    if (data.t !== glLast) {
      glLast = data.t;
      gl.ingest(data);
      updateVehicles(true);
      renderPanel();
    }
    glError = null;
  } catch (e) {
    console.error(e);
    if (!glError) toast('Grandes lignes momentanément indisponibles : ' + netMessage(e), true, 6000);
    glError = e;
  }
  glTimer = setTimeout(pollGl, glError ? 30_000 : nextGlPollMs());
}

// Le temps réel SNCF est renouvelé toutes les ≈ 95 s et le serveur le récupère ≈ 5 s
// après : on interroge au moment où la version suivante doit arriver, puis toutes
// les 5 s jusqu'à la recevoir (au lieu d'un intervalle fixe de 20 s).
function nextGlPollMs() {
  if (!gl?.src) return 15_000;
  const due = gl.src + 95 + 12 - nowSec();
  if (due > 0) return Math.min(due * 1000, 60_000);
  return due < -120 ? 20_000 : 5000;
}

function updateStatus() {
  const now = nowSec();
  $('#clock').textContent = hhmmss.format(new Date(now * 1000)).slice(0, 5);
  const f = $('#freshness');
  const st = $('#status');
  const state = (k) => { for (const c of ['ok', 'stale', 'err']) st.classList.toggle(c, c === k); };
  if (!live?.fetchedAt) { f.textContent = lastError ? 'Temps réel indisponible' : 'Chargement…'; state(lastError ? 'err' : ''); return; }
  // Âge réel des données : depuis leur publication par IDFM (et non leur réception)
  const age = Math.max(0, Math.round(now - (live.sourceAt || live.fetchedAt)));
  const ago = `<span class="ago">il y a </span>${age < 60 ? age + ' s' : Math.round(age / 60) + ' min'}`;
  f.classList.toggle('stale', age > 300);
  // « src » et « ago » sont masqués sur mobile : il reste « 29 s »
  f.innerHTML = age > 300 ? `<span class="src">Données anciennes · </span>${ago}` : `<span class="src">Temps réel IDFM · </span>${ago}`;
  state(lastError ? 'err' : age > 300 ? 'stale' : 'ok');
}

// ------------------------------------------------------------------ panneaux
function openPanel(sel) {
  if (glRoute.id && !(sel.type === 'gltrain' && sel.id === glRoute.id)) setGlRoute(null);
  selected = sel;
  follow = false;
  $('#panel').hidden = false;
  $('#panel').dataset.size = 'half';
  $('#panel').style.removeProperty('--sheet-h');
  $('#panel-body').scrollTop = 0;
  renderPanel(true);
  sheetCtl?.setSize('half'); // mi-hauteur calée sous un bloc entier du contenu
  updateVehicles(true);
}

function closePanel() {
  if (glRoute.id) setGlRoute(null);
  selected = null;
  follow = false;
  $('#panel').hidden = true;
  if (highlight) { highlight = null; applyFilters(); renderLegend(); }
  updateVehicles(true);
}

/**
 * Partie de la carte masquée par le panneau : latéral (ordinateur, tablette) ou
 * feuille en bas (mobile). Sert à centrer la caméra sur la partie visible.
 * offsetLeft/offsetTop ignorent l'animation d'ouverture en cours.
 */
function panelInset() {
  const p = $('#panel');
  if (p.hidden) return { left: 0, bottom: 0 };
  const side = p.offsetWidth < innerWidth * 0.75;
  return side ? { left: p.offsetLeft + p.offsetWidth, bottom: 0 } : { left: 0, bottom: Math.min(innerHeight * 0.7, innerHeight - p.offsetTop) };
}
/** Décalage du centre de la carte pour que le point visé soit au milieu de la zone visible. */
function viewOffset() {
  const i = panelInset();
  return [i.left / 2, -i.bottom / 2];
}
/** Marges pour cadrer un trajet ou une ligne dans la zone visible. */
function viewPadding() {
  const i = panelInset();
  const top = ($('.topbar').getBoundingClientRect().bottom || 70) + 16;
  const right = innerWidth > 760 ? 90 : 64;
  return { top, bottom: i.bottom + 24 + (i.bottom ? 0 : 70), left: i.left + 32, right };
}

function minutesHTML(t, now, atStation) {
  if (atStation) return '<span class="txt">À quai</span>';
  const m = Math.floor((t - now) / 60);
  if (t - now < 45) return '<span class="txt">Imminent</span>';
  return `<span>${m < 1 ? '1' : m}<small>min</small></span>`;
}

function statusTag(c, now) {
  if (c.status === STATUS.CANCELLED) return '<span class="tag bad">Supprimé</span>';
  const d = c.aD != null ? c.D - c.aD : c.aA != null ? c.A - c.aA : null;
  if (d != null && d >= 60) return `<span class="tag warn">Retard +${Math.round(d / 60)} min</span>`;
  if (c.status === STATUS.DELAYED) return '<span class="tag warn">Retardé</span>';
  if (d != null && d > -60) return '<span class="tag ok">À l\'heure</span>';
  return '';
}

function renderStation(id, now) {
  const s = net.stations[id];
  const ids = net.siblings(id);
  const lines = [...new Set(ids.flatMap((x) => net.stations[x].lines))].sort((a, b) => net.lines[a].order - net.lines[b].order);
  const groups = live ? live.departures(ids, now) : new Map();
  const nearby = Object.values(net.stations).filter((o) => !ids.includes(o.id) && distance([o.lon, o.lat], [s.lon, s.lat]) < 350);
  let html = `<div class="p-head"><h2 id="panel-title">${esc(s.name)}</h2>
    <div class="badges">${lines.map((l) => badgeHTML(net.lines[l])).join('')}</div></div><div class="p-body">`;
  if (live?.fetchedAt) {
    // trains à quai maintenant, passages annoncés dans les 10 min, trains sur les lignes de la gare
    let atQ = 0, soon = 0, onLines = 0;
    for (const g of groups.values()) for (const list of g.values()) for (const x of list) {
      if (x.c.status === STATUS.CANCELLED) continue;
      const st = live.display(x.j, now);
      if (st?.kind === 'station' && ids.includes(st.st)) atQ++;
      else if (x.t - now <= 600) soon++;
    }
    for (const l of lines) onLines += stats?.lines.get(l)?.n || 0;
    html += kpisHTML([[atQ, 'À quai'], [soon, 'Dans les 10 min'], [onLines, lines.length > 1 ? 'Sur ces lignes' : 'Sur la ligne']]);
  }
  html += glNearHTML(s, now);
  for (const l of lines) {
    const line = net.lines[l];
    const g = groups.get(l);
    const nl = stats?.lines.get(l)?.n || 0;
    html += `<section class="line-block"><h3>${badgeHTML(line)} ${esc(net.lineLabel(l))}${nl ? ` <small class="count">${plural(nl, 'train')} en circulation</small>` : ''}</h3>`;
    if (!g || !g.size) {
      html += `<p class="empty">Aucun passage annoncé pour le moment.</p></section>`;
      continue;
    }
    const n = line.mode === 'metro' ? 3 : 4;
    for (const [, list] of [...g.entries()].sort((a, b) => a[0] - b[0])) {
      const dests = [...new Set(list.slice(0, n).map((x) => x.j.dest))].slice(0, 3);
      const hw = headway(list.filter((x) => x.c.status !== STATUS.CANCELLED).map((x) => x.t), now);
      html += `<div class="dir"><h4><span class="arrow" aria-hidden="true">→</span> Direction ${esc(dests.join(' / '))}${hw ? `<small class="hw">${headwayTxt(hw)}</small>` : ''}</h4>`;
      for (const { j, c, t } of list.slice(0, n)) {
        const st = live.display(j, now);
        const at = st?.kind === 'station' && ids.includes(st.st);
        const cancelled = c.status === STATUS.CANCELLED;
        html += `<button class="dep${cancelled ? ' cancelled' : ''}" data-vehicle="${esc(j.id)}" aria-label="${esc(net.lineLabel(l))} vers ${esc(j.dest)}, ${at ? 'à quai' : 'départ à ' + fmt(t)}">
          <div class="mins">${minutesHTML(t, now, at)}</div>
          <div><div class="dest">${esc(j.dest)}</div>
            <div class="meta"><span>${fmt(t)}</span>${c.quai ? `<span>Voie ${esc(c.quai)}</span>` : ''}${j.mission ? `<span>${esc(j.mission)}</span>` : ''}</div></div>
          <div>${statusTag(c, now)}</div></button>`;
      }
      html += `</div>`;
    }
    html += `</section>`;
  }
  if (nearby.length) {
    html += `<section class="line-block"><h3>Correspondances à proximité</h3><ul class="station-list">${nearby.map((o) => `<li><button data-station="${o.id}">${o.lines.map((l) => badgeHTML(net.lines[l], 'sm')).join('')} ${esc(o.name)}</button></li>`).join('')}</ul></section>`;
  }
  html += `<p class="note">Horaires temps réel fournis par Île-de-France Mobilités. Mise à jour automatique.</p></div>`;
  return html;
}

function renderVehicle(id, now) {
  const j = live?.journeys.get(id);
  if (!j) return `<div class="p-head"><h2 id="panel-title">Train arrivé</h2></div><div class="p-body"><p class="empty">Ce train a terminé son parcours ou n'est plus suivi.</p></div>`;
  const line = net.lines[j.line];
  const s = live.display(j, now);
  let where = '';
  if (s) {
    if (s.queued) where = `<span class="tag warn">Retenu derrière le train précédent</span> avant <b>${esc(net.stations[s.to].name)}</b>`;
    else if (s.stopped) where = `<span class="tag bad">À l'arrêt / ralenti</span>`;
    else if (s.kind === 'station') where = `À quai à <b>${esc(net.stations[s.st].name)}</b>`;
    else where = `Entre <b>${esc(net.stations[s.from].name)}</b> et <b>${esc(net.stations[s.to].name)}</b>`;
    const m = certainRadius(s, line.mode);
    if (!(isAboard('vehicle', id) && gpsFresh())) where += `<div class="precision ${s.unc >= UNC_SHOW ? 'low' : ''}">${s.signal ? '📡 Signal réel reçu · ' : ''}Dans le cercle de ${fmtDist(m)} de rayon${s.unc >= UNC_SHOW ? ' (position incertaine)' : ''} · info IDFM il y a ${ageTxt(s.age)}${plannedTxt(s, "de l'exploitant")}</div>`;
  }
  const delay = live.delay(j, now);
  const stops = live.stops(j);
  const curSt = s?.kind === 'station' ? s.st : s?.to;
  if (isAboard('vehicle', id)) {
    const nx = stops.find((c) => c.st === curSt && c.A >= now - 60);
    const last = stops.filter((c) => c.status !== STATUS.CANCELLED).pop();
    const atSt = s?.kind === 'station';
    where = aboardHTML(nx && !atSt ? net.stations[nx.st].name : null, nx?.A, last && net.stations[last.st].name, last?.A, now) + where;
  }
  let html = `<div class="p-head"><h2 id="panel-title" style="display:flex;gap:10px;align-items:center">${badgeHTML(line, 'lg')} <span>→ ${esc(j.dest)}</span></h2>
    <div class="sub">${esc(net.lineLabel(j.line))}${j.mission ? ` · Mission <b>${esc(j.mission)}</b>` : ''}
    ${delay >= 60 ? `<span class="tag warn">Retard +${Math.round(delay / 60)} min</span>` : ''}</div>
    <div class="sub" style="margin-top:6px">${where}</div>
    <div class="actions">
      <button class="btn ${follow ? 'primary' : ''}" id="btn-follow" aria-pressed="${follow}">${follow ? '✓ Suivi activé' : 'Suivre ce train'}</button>
      <button class="btn" data-line="${j.line}">Voir la ligne</button>
      ${aboardButton('vehicle', id)}
    </div></div><div class="p-body"><ol class="stops" style="--lc:${line.color}">`;
  let seenCur = false;
  for (const c of stops) {
    const past = !seenCur && c.D < now - 15 && c.st !== curSt;
    const here = !seenCur && c.st === curSt;
    if (here) seenCur = true;
    const d = c.aA != null ? c.A - c.aA : null;
    const cancelled = c.status === STATUS.CANCELLED;
    html += `<li class="${past ? 'past' : ''} ${here ? 'here' : ''} ${c.estimated ? 'est' : ''}">
      <div class="t">${cancelled ? '<s>' : ''}${c.estimated ? '≈' : ''}${fmt(c.A)}${cancelled ? '</s>' : ''}${d != null && d >= 60 ? `<small><s>${fmt(c.aA)}</s></small>` : ''}</div>
      <div class="dot" aria-hidden="true"></div>
      <div class="n"><button data-station="${c.st}">${esc(net.stations[c.st].name)}</button>
        <small>${cancelled ? '<span class="tag bad">Arrêt supprimé</span> ' : ''}${c.quai ? 'Voie ' + esc(c.quai) + ' · ' : ''}${c.estimated ? 'heure estimée' : past ? 'parti' : here && s?.kind === 'station' ? 'à quai' : Math.max(0, Math.round((c.A - now) / 60)) + ' min'}</small></div></li>`;
  }
  html += `</ol><p class="note">${j.virtual ? 'Métro : position reconstituée à partir des prochains passages annoncés en station. ' : ''}La position est calculée à partir des horaires temps réel IDFM (pas de GPS). Les heures précédées de « ≈ » sont estimées à partir des temps de parcours habituels.</p></div>`;
  return html;
}

function renderLine(id, now) {
  const line = net.lines[id];
  const L = stats?.lines.get(id);
  const count = L?.n || 0;
  // Gares : mission la plus longue parmi les plus fréquentes, sens 0
  const pats = (net.byLine[id] || []).filter((p) => p.dir === 0);
  const maxN = Math.max(...pats.map((p) => p.n));
  const main = pats.filter((p) => p.n >= maxN * 0.15).sort((a, b) => b.st.length - a.st.length)[0];
  const all = new Set((net.byLine[id] || []).flatMap((p) => p.st));
  const order = main ? [...main.st, ...[...all].filter((s) => !main.st.includes(s)).sort((a, b) => net.stations[a].name.localeCompare(net.stations[b].name))] : [...all];
  let html = `<div class="p-head"><h2 id="panel-title" style="display:flex;gap:10px;align-items:center">${badgeHTML(line, 'lg')} ${esc(net.lineLabel(id))}</h2>
    <div class="sub"><b>${count}</b> train${count > 1 ? 's' : ''} en circulation · ${all.size} gares</div></div><div class="p-body">`;
  if (count) {
    if (L.timed) {
      const ok = count - L.late - L.stopped;
      const avg = L.late ? Math.round(L.delaySum / L.late / 60) : 0;
      html += kpisHTML([[count, 'En circulation'], [Math.max(0, ok), 'À l\'heure', 'ok'], [L.late, 'En retard', L.late ? 'warn' : ''], [L.stopped, 'À l\'arrêt', L.stopped ? 'bad' : '']]);
      html += punctualityHTML(count, L.late, L.stopped);
      if (avg >= 1) html += `<p class="hint">Retard moyen des trains en retard : +${avg} min.</p>`;
    } else {
      // métro : pas d'horaire théorique, donc pas de retard mesurable
      html += kpisHTML([[count, 'En circulation'], [L.atStation, 'À quai'], [count - L.atStation, 'Entre deux stations'], [L.stopped, 'À l\'arrêt', L.stopped ? 'bad' : '']]);
    }
    // fréquence au milieu de la ligne, par sens de marche
    const mid = main?.st[Math.floor(main.st.length / 2)];
    const hw = mid ? lineHeadways(id, mid, now) : [];
    if (hw.length) {
      html += `<section class="line-block"><h3>Fréquence à ${esc(net.stations[mid].name)}</h3><ul class="dirstats">` +
        hw.map((h) => `<li><span class="arrow" aria-hidden="true">→</span><span class="dn">${esc(h.dests.join(' / '))}</span><b>${headwayTxt(h.m)}</b></li>`).join('') + '</ul></section>';
    }
    // trains en circulation par destination
    const dests = [...L.dests.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    html += `<section class="line-block"><h3>Par destination</h3><ul class="dirstats">` +
      dests.slice(0, 8).map(([d, n]) => `<li><span class="arrow" aria-hidden="true">→</span><span class="dn">${esc(d)}</span><b>${plural(n, 'train')}</b></li>`).join('') +
      (dests.length > 8 ? `<li><span class="arrow" aria-hidden="true"></span><span class="dn">Autres destinations</span><b>${plural(dests.slice(8).reduce((a, x) => a + x[1], 0), 'train')}</b></li>` : '') + '</ul></section>';
  } else if (live?.fetchedAt) html += `<p class="empty">Aucun train en circulation sur cette ligne pour le moment.</p>`;
  html += `<section class="line-block" style="--lc:${line.color}"><h3>Gares${count ? ' <small class="count"><span class="mk at"></span> à quai <span class="mk nx"></span> en approche</small>' : ''}</h3>
    <ul class="station-list line-stations">${order.map((s) => `<li><button data-station="${s}"><span>${esc(net.stations[s].name)}</span><span class="mks">${stationMarks(L, s)}</span></button></li>`).join('')}</ul></section></div>`;
  return html;
}

// ------------------------------------------------------------------ grandes lignes : panneaux
// Voie : « 11 », « B »… ; avant l'affectation de la voie, la SNCF peut n'indiquer que le hall
const voieTxt = (q) => (!q ? '' : /^(hall|quai)/i.test(q) ? q : 'Voie ' + q);
const glAge = () => (gl?.src ? Math.max(0, Math.round(nowSec() - gl.src)) : null);
const ageTxt = (a) => { if (a == null) return ''; if (a < 90) return `${a} s`; const m = Math.round(a / 60); return m < 90 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`; };
/** Course qui roule sur son horaire prévu : pas d'actualisation récente de l'exploitant. */
const plannedTxt = (s, who) => (s.planned ? ` · à l'heure prévue (pas d'actualisation ${who} depuis ${ageTxt(s.recAge)})` : '');

function glDelayTag(c, kind, now) {
  if (c.x) return '<span class="tag bad">Supprimé</span>';
  const d = kind === 'dep' ? c.D - c.aD : c.A - c.aA;
  if (d >= 60) return `<span class="tag warn">Retard +${Math.round(d / 60)} min</span>`;
  return '';
}

/** Tableau des départs ou arrivées (style écran de gare : heure, train, destination, voie). */
function glBoardHTML(uics, now, kind, limit) {
  const rows = gl.board(uics, now, kind, limit);
  if (!rows.length) return `<p class="empty">Aucun train ${kind === 'dep' ? 'au départ' : 'à l\'arrivée'} dans les prochaines heures.</p>`;
  let html = '<div class="board">';
  for (const { tr, c, aimed, quai } of rows) {
    const otherName = kind === 'dep' ? gl.destName(tr) : gl.originName(tr);
    const late = (kind === 'dep' ? c.D : c.A) - aimed;
    const st = gl.display(tr, now);
    const atPlatform = st?.kind === 'station' && uics.includes(st.st);
    html += `<button class="brow${c.x || tr.cancelled ? ' cancelled' : ''}" data-gltrain="${esc(tr.id)}" aria-label="${esc(glTitle(tr))} ${kind === 'dep' ? 'vers' : 'de'} ${esc(otherName)}, ${fmt(aimed)}${quai ? ', voie ' + esc(quai) : ''}">
      <div class="bt">${late >= 60 && !c.x ? `<b class="late">${fmt(aimed + late)}</b><small><s>${fmt(aimed)}</s></small>` : `<b>${fmt(aimed)}</b>`}</div>
      <div class="bm"><div class="bdest">${esc(otherName)}</div>
        <div class="meta">${glBadge(tr, 'sm')}<span>${esc(tr.num)}</span>${atPlatform ? '<span class="tag info">À quai</span>' : ''}${glDelayTag(c.x || tr.cancelled ? { x: true } : c, kind, now)}${(kind === 'dep' ? tr.dest !== tr.destPlanned : tr.origin !== tr.originPlanned) ? `<span class="tag warn">${kind === 'dep' ? 'Terminus' : 'Origine'} modifié${kind === 'dep' ? '' : 'e'}</span>` : ''}</div>
        ${late >= 60 && tr.messages.find((m) => m.cause) ? `<div class="bcause">${esc(tr.messages.find((m) => m.cause).reason)}</div>` : ''}</div>
      <div class="bq${quai ? '' : ' none'}${quai && quai.length > 3 ? ' long' : ''}" title="Voie">${quai ? esc(quai) : '–'}</div></button>`;
  }
  return html + '</div>';
}

function renderGlStation(uic, now) {
  const s = gl.stations[uic];
  const ids = Object.values(gl.stations).filter((o) => o.key === s.key || (s.paris && o.paris && o.name.startsWith(s.name.split(' (')[0]))).map((o) => o.id);
  const age = glAge();
  let html = `<div class="p-head"><h2 id="panel-title">${esc(s.name)}</h2>
    <div class="sub">Grandes lignes${s.paris ? '' : ' · trains vers ou depuis Paris'}${age != null ? ` · temps réel SNCF il y a ${ageTxt(age)}` : ''}</div></div><div class="p-body">`;
  {
    // trains dans l'heure (les données SNCF couvrent les 4 h à venir)
    const inHour = (kind) => gl.board(ids, now, kind, 500).filter((r) => !(r.c.x || r.tr.cancelled) && r.t - now <= 3600);
    const dep = inHour('dep'), arr = inHour('arr');
    const late = [...dep, ...arr].filter((r) => r.t - r.aimed >= LATE_GL).length;
    let atQ = 0;
    for (const x of gl.positions(now)) if (x.s.kind === 'station' && ids.includes(x.s.st)) atQ++;
    html += kpisHTML([[dep.length, 'Départs dans l\'heure'], [arr.length, 'Arrivées dans l\'heure'], [atQ, 'À quai'], [late, `En retard (+${LATE_GL / 60} min)`, late ? 'warn' : '']]);
  }
  html += `<section class="line-block"><h3>Départs</h3>${glBoardHTML(ids, now, 'dep', 14)}</section>`;
  html += `<section class="line-block"><h3>Arrivées</h3>${glBoardHTML(ids, now, 'arr', 14)}</section>`;
  html += `<p class="note">Voies et retards : temps réel SNCF (données ouvertes). La voie est en général connue 20 min avant le départ. Seuls les trains qui desservent Paris et restent en France sont affichés.</p></div>`;
  return html;
}

// ------------------------------------------------------------------ suivi et trajet en surbrillance
let followFlyUntil = 0; // zoom d'entrée en cours : on ne recentre pas pendant l'animation
const followFlying = () => performance.now() < followFlyUntil;
/**
 * Recentrage continu sur le train suivi. Sur un appareil lent, une image peut prendre
 * plus de temps que l'intervalle de mise à jour : on attend que l'animation précédente
 * ait avancé (2 images dessinées) avant d'en relancer une, sinon la caméra ne bougerait plus.
 */
let easeFrames = 2;
map.on('render', () => { easeFrames++; });
function followEase(center) {
  if (easeFrames < 2 && map.isEasing()) return;
  easeFrames = 0;
  map.easeTo({ center, offset: viewOffset(), duration: 200, easing: (x) => x });
}

/** Début du suivi : zoom et caméra centrés sur le train, trajet en surbrillance. */
function startFollow() {
  const now = nowSec();
  let s = null;
  if (selected?.type === 'gltrain') {
    const tr = gl.trains.get(selected.id);
    s = tr && gl.display(tr, now);
    if (tr && glRoute.id !== tr.id) setGlRoute(tr.id);
  } else if (selected?.type === 'vehicle') {
    const j = live.journeys.get(selected.id);
    s = j && live.display(j, now);
  }
  if (!s) return;
  followFlyUntil = performance.now() + 1700;
  map.flyTo({ center: [s.lon, s.lat], offset: viewOffset(), zoom: Math.max(map.getZoom(), selected.type === 'gltrain' ? 15.3 : 15.8), pitch: 55, duration: 1600, essential: true });
}
/** Le train sélectionné est-il sur la carte (on peut le suivre) ? */
function followable() {
  const now = nowSec();
  if (selected?.type === 'gltrain') { const tr = gl?.trains.get(selected.id); return !!(tr && gl.display(tr, now)); }
  if (selected?.type === 'vehicle') { const j = live?.journeys.get(selected.id); return !!(j && live.display(j, now)); }
  return false;
}
function notFollowableMsg() {
  const now = nowSec();
  const tr = selected?.type === 'gltrain' ? gl?.trains.get(selected.id) : null;
  if (tr?.cancelled) return 'Ce train est supprimé : il ne peut pas être suivi.';
  if (tr && now < tr.first.D) return `Impossible de suivre ce train pour l'instant : il n'est pas encore en gare. Il apparaîtra à quai à ${gl.name(tr.first.st)} environ 20 min avant son départ (${fmt(tr.first.D)}).`;
  if (tr) return 'Impossible de suivre ce train : il a terminé son parcours.';
  return 'Impossible de suivre ce train : il n\'est ni en gare ni en circulation pour le moment.';
}

/** Trajet d'un train grandes lignes en surbrillance (le reste de la carte s'estompe). */
const glRoute = { id: null, dash: 0, timer: null, last: 0 };
const EMPTY = { type: 'FeatureCollection', features: [] };

function addGlRouteLayers() {
  map.addSource('gl-route', { type: 'geojson', data: EMPTY });
  const line = (id, paint, filter, layout = {}) => map.addLayer({ id, type: 'line', source: 'gl-route', filter, layout: { 'line-cap': 'round', 'line-join': 'round', ...layout }, paint });
  const isLine = (part) => ['all', ['==', ['geometry-type'], 'LineString'], ['==', ['get', 'part'], part]];
  const w = (k) => ['interpolate', ['exponential', 1.6], ['zoom'], 5, 3 * k, 10, 6 * k, 14, 10 * k, 18, 16 * k];
  line('gl-route-glow', { 'line-color': ['get', 'color'], 'line-width': w(3.2), 'line-blur': w(1.6), 'line-opacity': 0.45 }, isLine('todo'));
  line('gl-route-done', { 'line-color': '#8b93a1', 'line-width': w(0.8), 'line-opacity': 0.9 }, isLine('done'));
  line('gl-route-casing', { 'line-color': '#ffffff', 'line-width': w(1.5) }, isLine('todo'));
  line('gl-route-line', { 'line-color': ['get', 'color'], 'line-width': w(1) }, isLine('todo'));
  line('gl-route-flow', { 'line-color': '#ffffff', 'line-width': w(0.42), 'line-dasharray': [0, 4, 3], 'line-opacity': 0.95 }, isLine('todo'), { 'line-cap': 'butt' });
  map.addLayer({
    id: 'gl-route-stops', type: 'circle', source: 'gl-route', filter: ['==', ['geometry-type'], 'Point'],
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, ['case', ['get', 'end'], 5, 3.5], 12, ['case', ['get', 'end'], 9, 6.5]],
      'circle-color': ['case', ['get', 'x'], '#c81e1e', '#ffffff'],
      'circle-stroke-color': ['case', ['get', 'past'], '#8b93a1', ['get', 'color']], 'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 5, 2, 12, 3.5],
      'circle-pitch-alignment': 'map',
    },
  });
  map.addLayer({
    id: 'gl-route-labels', type: 'symbol', source: 'gl-route', filter: ['==', ['geometry-type'], 'Point'],
    layout: {
      'text-field': ['get', 'label'], 'text-font': ['Noto Sans Bold'], 'text-size': ['interpolate', ['linear'], ['zoom'], 5, 11, 12, 14],
      'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-optional': true, 'symbol-sort-key': ['case', ['get', 'end'], 0, 1],
    },
    paint: { 'text-color': ['case', ['get', 'x'], '#c81e1e', ['get', 'past'], '#6b7280', '#0b1f3a'], 'text-halo-color': '#ffffff', 'text-halo-width': 2.4 },
  });
}

function setGlRoute(id) {
  glRoute.id = id;
  clearInterval(glRoute.timer);
  const on = !!id;
  // le reste de la carte s'estompe
  const dim = (layer, prop, normal, faded) => map.getLayer(layer) && map.setPaintProperty(layer, prop, on ? faded : normal);
  dim('lines', 'line-opacity', lineOpacity(highlight ? ['case', ['==', ['get', 'line'], highlight], 1, 0.12] : 1), 0.18);
  dim('lines-casing', 'line-opacity', lineOpacity(0.9), 0.25);
  dim('gl-rails', 'line-opacity', 0.85, 0.3);
  const self = ['==', ['get', 'id'], 'gl:' + (id || '')];
  dim('vehicles', 'icon-opacity', 1, ['case', self, 1, 0.3]);
  dim('veh-tag', 'icon-opacity', 1, ['case', self, 1, 0.3]);
  dim('veh-arrow', 'icon-opacity', 1, ['case', self, 1, 0.3]);
  if (!on) { map.getSource('gl-route')?.setData(EMPTY); return; }
  refreshGlRoute(true);
  // tirets qui défilent dans le sens de la marche
  const seq = [[0, 4, 3], [0.5, 4, 2.5], [1, 4, 2], [1.5, 4, 1.5], [2, 4, 1], [2.5, 4, 0.5], [3, 4, 0], [0, 0.5, 3, 3.5], [0, 1, 3, 3], [0, 1.5, 3, 2.5], [0, 2, 3, 2], [0, 2.5, 3, 1.5], [0, 3, 3, 1], [0, 3.5, 3, 0.5]];
  glRoute.timer = setInterval(() => {
    if (!map.getLayer('gl-route-flow')) return;
    glRoute.dash = (glRoute.dash + 1) % seq.length;
    map.setPaintProperty('gl-route-flow', 'line-dasharray', seq[glRoute.dash]);
  }, 90);
}

/** Recalcule le trajet en surbrillance : partie parcourue (grise) et partie à venir. */
function refreshGlRoute(force = false) {
  if (!glRoute.id || !map.getSource('gl-route')) return;
  if (!force && performance.now() - glRoute.last < 2000) return;
  glRoute.last = performance.now();
  const tr = gl?.trains.get(glRoute.id);
  if (!tr) { setGlRoute(null); return; }
  const now = nowSec();
  const s = gl.display(tr, now);
  const done = [], todo = [];
  const push = (arr, pts) => { for (const q of pts) { const l = arr[arr.length - 1]; if (!l || l[0] !== q[0] || l[1] !== q[1]) arr.push(q); } };
  // indice du tronçon en cours : avant = parcouru, après = à venir
  const cur = !s ? (now < tr.first.D ? -1 : Infinity) : s.kind === 'moving' ? s.idx : s.origin ? -1 : s.idx - 0.5;
  tr.legs.forEach((path, k) => {
    if (!path) return;
    if (k < cur) push(done, path.pts);
    else if (k > cur) push(todo, path.pts);
    else {
      const d = s.f * path.length;
      const a = path.slice(0, d).pts, b = path.slice(d, path.length).pts;
      push(done, a); push(todo, b);
    }
  });
  if (todo.length && done.length) todo.unshift(done[done.length - 1]);
  const feats = [];
  if (done.length > 1) feats.push({ type: 'Feature', properties: { part: 'done', color: tr.color }, geometry: { type: 'LineString', coordinates: done } });
  if (todo.length > 1) feats.push({ type: 'Feature', properties: { part: 'todo', color: tr.color }, geometry: { type: 'LineString', coordinates: todo } });
  const fi = tr.stops.indexOf(tr.first), li = tr.stops.indexOf(tr.last);
  tr.stops.forEach((c, k) => {
    const pt = gl.stationPt(c.st);
    if (!pt || pt[0] == null) return;
    const t = k === fi ? c.D : c.A;
    feats.push({
      type: 'Feature',
      properties: { color: tr.color, x: c.x, end: k === fi || k === li, past: (k === li ? c.A : c.D) < now, label: `${c.x ? '✕ ' : ''}${fmt(t)} ${gl.name(c.st)}` },
      geometry: { type: 'Point', coordinates: pt },
    });
  });
  map.getSource('gl-route').setData({ type: 'FeatureCollection', features: feats });
}

/** Heure mise à jour façon SNCF Connect : nouvelle heure en couleur, heure prévue barrée. */
function timeHTML(aimed, t, cancelled = false) {
  if (cancelled) return `<s>${fmt(aimed)}</s>`;
  const d = t - aimed;
  if (Math.abs(d) < 60) return fmt(aimed);
  return `<span class="${d > 0 ? 'late' : 'early'}">${fmt(t)}</span><small><s>${fmt(aimed)}</s></small>`;
}
const minTxt = (sec) => `${Math.round(Math.abs(sec) / 60)} min`;

/** Résumé du retard : au départ, à l'arrivée, rattrapage. */
function delaySummary(tr, now) {
  if (tr.cancelled) return '';
  const dd = tr.depDelay, da = tr.arrDelay;
  const departed = now >= tr.first.D;
  const parts = [];
  if (dd >= 60) parts.push(`${departed ? 'Parti' : 'Départ'} avec ${minTxt(dd)} de retard`);
  else if (dd <= -60) parts.push(`${departed ? 'Parti' : 'Départ'} ${minTxt(dd)} en avance`);
  if (da >= 60) parts.push(`arrivée prévue avec ${minTxt(da)} de retard`);
  else if (dd >= 60 || da <= -60) parts.push(da <= -60 ? `arrivée prévue ${minTxt(da)} en avance` : 'arrivée prévue à l\'heure');
  if (!parts.length) return '';
  const gain = dd - da;
  const catchUp = dd >= 60 && gain >= 120 ? ` <span class="tag ok">Rattrape ${minTxt(gain)}</span>` : '';
  const worse = da - dd >= 120 ? ` <span class="tag warn">Retard en hausse (+${minTxt(da - dd)})</span>` : '';
  return `<div class="delaysum">${parts.join(' · ').replace(/^./, (c) => c.toUpperCase())}${catchUp}${worse}</div>`;
}

/** Motifs de retard et informations voyageurs (SNCF). */
function messagesHTML(tr) {
  if (!tr.messages.length) return '';
  const causes = tr.messages.filter((m) => m.cause), infos = tr.messages.filter((m) => !m.cause);
  let html = '';
  if (causes.length) {
    html += `<section class="msgs cause"><h3>${causes.length > 1 ? 'Motifs' : 'Motif'} du retard ou de la perturbation</h3>`;
    // titre affiché seulement s'il apporte une information (pas « Votre train est retardé », « Plus d'informations : »)
    const useful = (t) => t && !/^(votre train est retard|plus d.info|perturbation)/i.test(t) && !/:\s*$/.test(t);
    for (const m of causes) html += `<p><b>${esc(m.reason)}</b>${useful(m.summary) && !m.reason.includes(m.summary) ? `<br><small>${esc(m.summary)}</small>` : ''}</p>`;
    html += '</section>';
  }
  if (infos.length) {
    html += `<section class="msgs info"><h3>Informations</h3>`;
    for (const m of infos) html += `<p>${m.summary && !/^plus d.info/i.test(m.summary) ? `<b>${esc(m.summary.replace(/\s*:\s*$/, ''))}</b><br>` : ''}${m.desc ? esc(m.desc).replace(/\n/g, '<br>') : ''}</p>`;
    html += '</section>';
  }
  return html;
}

/** Trajets précédents probables de la rame (rame réutilisée). */
function historyHTML(tr) {
  const h = gl.history(tr);
  if (!h.length) return '';
  let html = `<section class="history"><h3>Trajet précédent de la rame <span class="tag info">probable</span></h3><ol>`;
  for (const { trains, at } of h) {
    const p = trains[0];
    const l = p.last;
    html += `<li><button class="link" data-gltrain="${esc(p.id)}">${glBadge(p, 'sm')} ${esc(glTitle(p))}${trains.length > 1 ? ` + ${trains.slice(1).map((x) => esc(x.num)).join(', ')} <small>(rames couplées)</small>` : ''}</button>
      <div>${esc(gl.originName(p))} → ${esc(gl.destName(p))}</div>
      <div class="meta">Arrivée ${timeHTML(l.aA, l.A, l.x)}${p.arrDelay >= 60 ? ` · <span class="late">+${minTxt(p.arrDelay)}</span>` : ' · à l\'heure'}${p.messages.find((m) => m.cause) ? ` · ${esc(p.messages.find((m) => m.cause).reason)}` : ''}</div></li>`;
  }
  html += `</ol><p class="note">La SNCF indique que la rame a été retardée sur son trajet précédent${h[0].at ? ` à ${esc(gl.name(h[0].at))}` : ''}, sans dire lequel : c'est le train de même type arrivé juste avant dans cette gare (déduction).</p></section>`;
  return html;
}

/** Le train est-il sur la carte (à quai ou en marche) ? */
function glFollowable(tr, now) { return !!gl.display(tr, now); }

function renderGlTrain(id, now) {
  const tr = gl?.trains.get(id);
  if (!tr) return `<div class="p-head"><h2 id="panel-title">Train arrivé</h2></div><div class="p-body"><p class="empty">Ce train a terminé son parcours ou n'est plus suivi.</p></div>`;
  const s = gl.display(tr, now);
  const units = s?.units || 1;
  const first = tr.first, last = tr.last;
  let where = '';
  if (tr.cancelled) where = '<span class="tag bad">Train supprimé</span>';
  else if (s) {
    if (s.kind === 'station') where = s.origin ? `À quai à <b>${esc(gl.name(s.st))}</b>, départ à ${fmt(first.D)}` : s.terminus ? `Arrivé à <b>${esc(gl.name(s.st))}</b>` : `En gare de <b>${esc(gl.name(s.st))}</b>`;
    else where = `Entre <b>${esc(gl.name(s.from))}</b> et <b>${esc(gl.name(s.to))}</b>`;
    const m = certainRadius(s, tr.hs ? 'hs' : 'gl');
    if (!(isAboard('gltrain', id) && gpsFresh())) where += `<div class="precision ${s.theoretical ? 'low' : ''}">${s.theoretical ? 'Pas d\'information temps réel : position d\'après l\'horaire prévu' : `Position d'après le temps réel SNCF · info il y a ${ageTxt(s.age)}${plannedTxt(s, 'SNCF')}`} · dans le cercle de ${fmtDist(m)} de rayon</div>`;
  } else if (now < first.D) where = `Pas encore en circulation : à quai à <b>${esc(gl.name(first.st))}</b> environ 20 min avant son départ (${fmt(first.D)})`;
  else where = 'Parcours terminé';
  const delay = s ? s.delay : now < first.D ? tr.depDelay : tr.arrDelay;
  const partners = tr.partners.filter((p) => !p.cancelled);
  const brand = tr.cat === 'ter' ? BRANDS[tr.brand] : null;
  const q = (x, kind) => (kind === 'dep' ? x.qD || x.qA : x.qA || x.qD);
  const destChanged = tr.dest !== tr.destPlanned, originChanged = tr.origin !== tr.originPlanned;
  const canFollow = glFollowable(tr, now);
  if (isAboard('gltrain', id)) {
    const nextSt = s && (s.kind === 'station' ? null : s.to);
    const nx = nextSt && tr.route_.find((c) => c.st === nextSt && c.A >= now - 60);
    where = aboardHTML(nx ? gl.name(nx.st) : null, nx?.A, gl.name(last.st), last.A, now) + where;
  }
  let html = `<div class="p-head"><h2 id="panel-title" style="display:flex;gap:10px;align-items:center">${glBadge(tr, 'lg')} <span>${esc(glTitle(tr))}</span></h2>
    <div class="sub"><b>${esc(gl.originName(tr))} → ${esc(gl.destName(tr))}</b></div>
    ${destChanged || originChanged ? `<div class="sub">${destChanged ? `<span class="tag warn">Terminus modifié</span> au lieu de <s>${esc(gl.name(tr.destPlanned))}</s>` : ''}${originChanged ? ` <span class="tag warn">Origine modifiée</span> au lieu de <s>${esc(gl.name(tr.originPlanned))}</s>` : ''}</div>` : ''}
    <div class="sub">${brand ? `${esc(brand.region)}${tr.route?.[0] ? ' · ligne ' + esc(tr.route[0]) : ''}` : esc(CATS[tr.cat].label)}${tr.added ? ' · <span class="tag info">Train ajouté</span>' : ''}
    ${tr.cancelled ? '' : delay >= 60 ? `<span class="tag warn">Retard +${minTxt(delay)}</span>` : tr.rt ? '<span class="tag ok">À l\'heure</span>' : ''}</div>
    <div class="glends">
      <div><small>${tr.extFrom && tr.origin === tr.originPlanned ? 'Entrée en France' : 'Départ'}</small><b>${timeHTML(first.aD, first.D, tr.cancelled)}</b><span>${esc(gl.name(first.st))}</span><span class="voie${q(first, 'dep') ? '' : ' none'}">${q(first, 'dep') ? esc(voieTxt(q(first, 'dep'))) : 'Voie à venir'}</span></div>
      <div><small>${tr.extTo && tr.dest === tr.destPlanned ? 'Dernier arrêt en France' : 'Arrivée'}</small><b>${timeHTML(last.aA, last.A, tr.cancelled)}</b><span>${esc(gl.name(last.st))}</span><span class="voie${q(last, 'arr') ? '' : ' none'}">${q(last, 'arr') ? esc(voieTxt(q(last, 'arr'))) : 'Voie à venir'}</span></div>
    </div>
    ${delaySummary(tr, now)}
    <div class="sub" style="margin-top:6px">${where}</div>
    <div class="actions">
      <button class="btn ${follow && canFollow ? 'primary' : ''}${canFollow ? '' : ' unavailable'}" id="btn-follow" aria-pressed="${follow && canFollow}"${canFollow ? '' : ' aria-disabled="true"'}>${follow && canFollow ? '✓ Suivi activé' : 'Suivre ce train'}</button>
      <button class="btn ${glRoute.id === tr.id ? 'primary' : ''}" id="btn-gl-route" aria-pressed="${glRoute.id === tr.id}">${glRoute.id === tr.id ? '✓ Masquer le trajet' : 'Voir le trajet'}</button>
      ${aboardButton('gltrain', id)}
    </div></div><div class="p-body">
    ${messagesHTML(tr)}
    <section class="compo"><h3>${units > 1 ? `Train long : ${units} rames attelées` : '1 rame'}</h3>
      <div class="consist-wrap">${consistSVG(tr.stock, units, tr.livery)}</div>
      ${partners.length ? `<p class="couple">Circule attelé à ${partners.map((p) => `<button class="link" data-gltrain="${esc(p.id)}">${esc(glTitle(p))} → ${esc(gl.destName(p))}</button>`).join(', ')} sur la partie commune du trajet.</p>` : ''}
      <p class="note" style="margin-top:4px">Nombre de rames d'après les horaires SNCF${partners.length ? ' (rames attelées repérées par leurs horaires communs)' : ''}. Le modèle exact, le nombre de voitures et de places ne sont pas publiés en données ouvertes : ils ne sont pas indiqués, le dessin est indicatif.</p>
    </section>
    ${historyHTML(tr)}
    <ol class="stops" style="--lc:${tr.color}">`;
  const cur = s?.kind === 'station' ? s.st : s?.to;
  let seenCur = false;
  const fi = tr.stops.indexOf(first), li = tr.stops.indexOf(last);
  tr.stops.forEach((c, k) => {
    const isFirst = k === fi, isLast = k === li;
    const t = isFirst ? c.D : c.A, aimed = isFirst ? c.aD : c.aA;
    const here = !seenCur && c.st === cur && !c.x;
    if (here) seenCur = true;
    const past = !seenCur && !here && (isLast ? c.A : c.D) < now;
    const dwell = !isFirst && !isLast && !c.x ? Math.round((c.D - c.A) / 60) : null;
    const voie = isFirst ? q(c, 'dep') : q(c, 'arr');
    const d = t - aimed;
    html += `<li class="${past ? 'past' : ''} ${here ? 'here' : ''} ${c.x ? 'skipped' : ''}">
      <div class="t">${timeHTML(aimed, t, c.x)}</div>
      <div class="dot" aria-hidden="true"></div>
      <div class="n">${gl.stations[c.st]?.lon != null ? `<button data-glstation="${c.st}">${esc(gl.name(c.st))}</button>` : esc(gl.name(c.st))}
        <small>${c.x ? '<span class="tag bad">Arrêt supprimé</span> ' : ''}${c.extra ? '<span class="tag info">Arrêt ajouté</span> ' : ''}${!c.x && d >= 60 ? `<span class="late">+${minTxt(d)}</span> · ` : ''}${!c.x && voie ? esc(voieTxt(voie)) + ' · ' : ''}${c.x ? '' : dwell ? dwell + ' min d\'arrêt' : isFirst ? 'départ' : isLast ? 'arrivée' : 'passage'}</small></div></li>`;
  });
  html += `</ol><p class="note">Position calculée à partir des horaires et du temps réel SNCF (la SNCF ne publie pas la position GPS de ses trains). Entre deux arrêts, le train accélère, roule à sa vitesse de croisière (plus vite sur ligne à grande vitesse) puis freine. Les retards, arrêts ajoutés ou supprimés et changements de terminus sont ceux annoncés par la SNCF.</p></div>`;
  return html;
}

/** Fiche gare IDFM : départs grandes lignes si la gare est aussi une gare SNCF desservie. */
function glNearHTML(s, now) {
  if (!gl || !modes.has('gl')) return '';
  const g = gl.nearest(s.lon, s.lat, 450);
  if (!g) return '';
  const ids = Object.values(gl.stations).filter((o) => o.key === g.key).map((o) => o.id);
  return `<section class="line-block glnear"><h3>${glBadgeHTML('SNCF', '#5b4a63', 'sm')} Grandes lignes · ${esc(g.name)}</h3>
    <h4 class="subh">Prochains départs</h4>${glBoardHTML(ids, now, 'dep', 5)}
    <button class="btn" data-glstation="${g.id}" style="margin-top:8px">Tous les départs et arrivées</button></section>`;
}

let panelHover = false, panelRendered = 0;
$('#panel').addEventListener('pointerenter', () => (panelHover = true));
$('#panel').addEventListener('pointerleave', () => (panelHover = false));

function renderPanel(force = false) {
  if (!selected || $('#panel').hidden) return;
  // Pendant que la souris est sur le panneau, on évite de redessiner trop souvent
  // (un bouton remplacé pendant un clic ferait perdre le clic).
  if (!force && panelHover && performance.now() - panelRendered < 20000) return;
  panelRendered = performance.now();
  const now = nowSec();
  const body = $('#panel-body');
  const scroll = body.scrollTop;
  const focusKey = document.activeElement?.dataset?.vehicle || document.activeElement?.dataset?.station || document.activeElement?.dataset?.gltrain || document.activeElement?.id;
  let html = '';
  if (selected.type === 'station') html = renderStation(selected.id, now);
  else if (selected.type === 'vehicle') html = renderVehicle(selected.id, now);
  else if (selected.type === 'line') html = renderLine(selected.id, now);
  else if (selected.type === 'gltrain') html = renderGlTrain(selected.id, now);
  else if (selected.type === 'glstation') html = renderGlStation(selected.id, now);
  else if (selected.type === 'stats') html = renderStats(now);
  if (html === renderPanel.last) return; // rien n'a changé : on ne touche pas au DOM
  renderPanel.last = html;
  body.innerHTML = html;
  body.scrollTop = scroll;
  sheetCtl?.refresh();
  panelFades();
  if (focusKey && $('#panel').contains(document.activeElement) === false) {
    const el = body.querySelector(`[data-vehicle="${CSS.escape(focusKey)}"],[data-station="${CSS.escape(focusKey)}"],[data-gltrain="${CSS.escape(focusKey)}"],#${CSS.escape(focusKey)}`);
    if (el && document.activeElement === document.body) el.focus();
  }
}

function showStation(id, fly = true) {
  const s = net.stations[id];
  openPanel({ type: 'station', id });
  if (fly) map.flyTo({ center: [s.lon, s.lat], offset: viewOffset(), zoom: Math.max(map.getZoom(), 15), speed: 1.4 });
}

function showVehicle(id) {
  openPanel({ type: 'vehicle', id });
  const j = live.journeys.get(id);
  const s = j && live.display(j, nowSec());
  if (s) map.flyTo({ center: [s.lon, s.lat], offset: viewOffset(), zoom: Math.max(map.getZoom(), 14.5), speed: 1.4 });
}

function showGlStation(uic, fly = true) {
  const s = gl.stations[uic];
  openPanel({ type: 'glstation', id: uic });
  if (fly && s.lon != null) map.flyTo({ center: [s.lon, s.lat], offset: viewOffset(), zoom: Math.max(map.getZoom(), s.paris ? 14 : 12), speed: 1.4 });
}

function showGlTrain(id) {
  if (!modes.has('gl')) { modes.add('gl'); syncChips(); applyFilters(); }
  openPanel({ type: 'gltrain', id });
  const tr = gl.trains.get(id);
  const s = tr && gl.display(tr, nowSec());
  if (s) map.flyTo({ center: [s.lon, s.lat], offset: viewOffset(), zoom: Math.max(map.getZoom(), 12), speed: 1.4 });
  else if (tr) fitGlRoute(tr);
}

function fitGlRoute(tr) {
  const pts = tr.stops.map((c) => gl.stationPt(c.st)).filter(Boolean);
  if (!pts.length) return;
  const b = pts.reduce((bb, p) => bb.extend(p), new maplibregl.LngLatBounds(pts[0], pts[0]));
  follow = false;
  map.fitBounds(b, { padding: viewPadding(), pitch: 20, duration: 1200, maxZoom: 13 });
}

function showLine(id) {
  highlight = id;
  if (!modes.has(net.lines[id].mode)) { modes.add(net.lines[id].mode); syncChips(); }
  applyFilters();
  renderLegend();
  const pts = Object.values(net.stations).filter((s) => s.lines.includes(id)).map((s) => [s.lon, s.lat]);
  if (pts.length) {
    const b = pts.reduce((bb, p) => bb.extend(p), new maplibregl.LngLatBounds(pts[0], pts[0]));
    openPanel({ type: 'line', id });
    map.fitBounds(b, { padding: viewPadding(), pitch: 30, duration: 1200 });
  } else openPanel({ type: 'line', id });
  highlight = id; // openPanel ne réinitialise pas
}

document.addEventListener('click', (e) => {
  const g = e.target.closest('[data-gltrain]');
  if (g) return showGlTrain(g.dataset.gltrain);
  const gs = e.target.closest('[data-glstation]');
  if (gs) return showGlStation(gs.dataset.glstation);
  if (e.target.closest('#btn-gl-route')) {
    const tr = gl?.trains.get(selected?.id);
    if (!tr) return;
    if (glRoute.id === tr.id) { setGlRoute(null); renderPanel(true); return; }
    setGlRoute(tr.id);
    fitGlRoute(tr);
    renderPanel(true);
    return;
  }
  const v = e.target.closest('[data-vehicle]');
  if (v) return showVehicle(v.dataset.vehicle);
  const s = e.target.closest('[data-station]');
  if (s) return showStation(s.dataset.station);
  const l = e.target.closest('[data-line]');
  if (l) return showLine(l.dataset.line);
  const bd = e.target.closest('[data-board]');
  if (bd) {
    const k = bd.dataset.board;
    if (loc.aboard) loc.det.dismiss(loc.aboard.key);
    boardTrain(k, true, 'fix');
    return;
  }
  if (e.target.closest('#btn-aboard')) {
    if (!selected) return;
    if (isAboard(selected.type, selected.id)) endAboard('D\'accord : vous n\'êtes plus à bord de ce train.', true);
    else if (!followable()) toast('Ce train n\'est pas en circulation pour le moment.', false, 4000);
    else boardTrain(keyOf(selected), false);
    return;
  }
  if (e.target.closest('#btn-follow')) {
    if (!follow && !followable()) {
      toast(notFollowableMsg(), false, 6000);
      return;
    }
    follow = !follow;
    if (follow) startFollow();
    renderPanel(true);
    if (follow) toast('La carte suit maintenant ce train', false, 2500);
  }
});
$('#panel-close').addEventListener('click', closePanel);
$('#stats').addEventListener('click', () => (selected?.type === 'stats' ? closePanel() : openPanel({ type: 'stats', id: 'all' })));
sheetCtl = initSheet($('#panel'), $('#panel-grab'), { onResize: () => setTimeout(() => updateVehicles(true), 450) });
/** Fondus haut et bas de la fiche selon ce qui reste à faire défiler. */
function panelFades() {
  const b = $('#panel-body');
  b.classList.toggle('scrolled', b.scrollTop > 4);
  b.classList.toggle('more', b.scrollHeight - b.scrollTop - b.clientHeight > 4 && $('#panel').dataset.size !== 'peek');
}
$('#panel-body').addEventListener('scroll', panelFades, { passive: true });
new ResizeObserver(panelFades).observe($('#panel-body'));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { if (!$('#search-results').hidden) hideResults(); else if (!$('#panel').hidden) closePanel(); }
});

// Attribution MapLibre repliée (bouton « i ») : dépliée, elle passerait sous la barre de filtres
map.once('load', () => document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'));
// Texte d'aide de la recherche raccourci sur petit écran
{
  const mq = matchMedia('(max-width: 760px)');
  const ph = () => $('#search').setAttribute('placeholder', mq.matches ? 'Gare, ligne ou train' : 'Gare, ligne ou n° de train');
  ph(); mq.addEventListener?.('change', ph);
}

function bindMapEvents() {
  const pop = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 28 });
  const pick = (id) => (id.startsWith('gl:') ? showGlTrain(id.slice(3)) : showVehicle(id));
  map.on('click', 'vehicles', (e) => { e.preventDefault(); pick(e.features[0].properties.id); });
  for (const id of ['veh-tag', 'veh-hit']) map.on('click', id, (e) => { if (e.defaultPrevented) return; e.preventDefault(); pick(e.features[0].properties.id); });
  for (const id of ['gl-stations-lo', 'gl-stations', 'gl-stations-hi']) {
    if (!map.getLayer(id)) continue;
    map.on('click', id, (e) => {
      if (e.defaultPrevented) return;
      if (map.queryRenderedFeatures(e.point, { layers: ['vehicles', 'veh-tag', 'veh-hit', 'stations'] }).length) return;
      e.preventDefault();
      showGlStation(e.features[0].properties.id, false);
    });
    map.on('mouseenter', id, () => (map.getCanvas().style.cursor = 'pointer'));
    map.on('mouseleave', id, () => (map.getCanvas().style.cursor = ''));
  }
  map.on('click', 'stations', (e) => {
    if (e.defaultPrevented) return;
    const vs = map.queryRenderedFeatures(e.point, { layers: ['vehicles', 'veh-tag', 'veh-hit'] });
    if (vs.length) return;
    showStation(e.features[0].properties.id, false);
  });
  for (const id of ['vehicles', 'veh-tag', 'veh-hit', 'stations']) {
    map.on('mouseenter', id, () => (map.getCanvas().style.cursor = 'pointer'));
    map.on('mouseleave', id, () => { map.getCanvas().style.cursor = ''; pop.remove(); });
  }
  const vehPop = (e) => {
    const p = e.features[0].properties;
    if (p.id.startsWith('gl:')) {
      const tr = gl?.trains.get(p.id.slice(3));
      if (tr) pop.setLngLat(e.lngLat).setHTML(`<div class="hover-pop">${glBadge(tr, 'sm')} ${esc(tr.num)} → ${esc(gl.destName(tr))}</div>`).addTo(map);
      return;
    }
    const j = live.journeys.get(p.id);
    if (!j) return;
    pop.setLngLat(e.lngLat).setHTML(`<div class="hover-pop">${badgeHTML(net.lines[p.line], 'sm')} → ${esc(j.dest)}</div>`).addTo(map);
  };
  map.on('mousemove', 'vehicles', vehPop);
  map.on('mousemove', 'veh-tag', vehPop);
  map.on('mousemove', 'veh-hit', vehPop);
  map.on('mousemove', 'stations', (e) => {
    if (map.queryRenderedFeatures(e.point, { layers: ['vehicles', 'veh-tag', 'veh-hit'] }).length) return;
    const p = e.features[0].properties;
    pop.setLngLat(e.lngLat).setHTML(`<div class="hover-pop">${net.stations[p.id].lines.map((l) => badgeHTML(net.lines[l], 'sm')).join('')} ${esc(p.name)}</div>`).addTo(map);
  });
  map.on('dragstart', (e) => {
    if (!e.originalEvent) return;
    if (loc.state === 'track') setLocState('on');
    if (follow) { follow = false; renderPanel(true); }
  });
}

// ------------------------------------------------------------------ localisation
/**
 * Bouton « Me localiser » : position en direct, et détection automatique du train à
 * bord duquel on se trouve (voir locate.js). Une fois à bord, la carte suit ce train,
 * placé d'après le GPS du téléphone tant qu'il capte ; en souterrain (sans GPS), la
 * position estimée d'après les horaires temps réel prend le relais.
 */
const loc = {
  state: 'off',      // off | wait (recherche) | on (position connue) | track (carte centrée)
  watch: null, fix: null, det: new BoardDetector(),
  aboard: null,      // { key, type, id, auto }
  corr: { shift: 0, t: 0 }, trainPos: null, lastPos: null, aboardSeen: 0,
  marker: null, el: null, flyUntil: 0,
};
const keyOf = (sel) => (sel.type === 'gltrain' ? 'g:' : 'v:') + sel.id;
const selOf = (key) => ({ type: key.startsWith('g:') ? 'gltrain' : 'vehicle', id: key.slice(2) });
const isAboard = (type, id) => loc.aboard?.type === type && loc.aboard.id === id;
// GPS assez récent et précis pour placer le train à bord duquel on se trouve
const GPS_ACC_TRAIN = 150; // m : dans une caisse métallique, l'iPhone annonce souvent ±50 à 150 m
const gpsFresh = () => !!loc.fix && nowSec() - loc.fix.t < 20 && loc.fix.acc <= GPS_ACC_TRAIN;
// position approximative (réglage « Position exacte » désactivé sur iPhone) : l'iPhone
// annonce alors une précision de plusieurs kilomètres, toujours la même. Entre ~100 m et
// 1,5 km, c'est une position par le Wi-Fi ou les antennes (intérieur, GPS pas encore calé),
// avec « Position exacte » bien activée : il ne faut pas renvoyer vers les réglages.
const APPROX_M = 1500;
const APPROX_WAIT_S = 20; // le premier relevé est souvent grossier : diagnostic après 20 s

function setLocState(st) {
  loc.state = st;
  const b = $('#btn-locate');
  b.dataset.state = st;
  b.classList.toggle('is-aboard', !!loc.aboard && st !== 'off');
  b.setAttribute('aria-pressed', String(st === 'track'));
  const t = { off: 'Me localiser', wait: 'Recherche de votre position…', on: 'Centrer sur ma position', track: 'Arrêter la localisation' }[st];
  b.title = t;
  b.querySelector('.sr-only').textContent = t;
}

function locStart() {
  if (!('geolocation' in navigator)) { toast('La localisation n\'est pas disponible sur cet appareil.', true); return; }
  setLocState('wait');
  compassStart();
  loc.watch = navigator.geolocation.watchPosition(onFix, onFixError, { enableHighAccuracy: true, maximumAge: 2000, timeout: 25000 });
}

function locStop() {
  if (loc.watch != null) navigator.geolocation.clearWatch(loc.watch);
  const wasFollowing = loc.aboard && follow && selected && isAboard(selected.type, selected.id);
  Object.assign(loc, { watch: null, fix: null, aboard: null, trainPos: null });
  syncAnchor();
  loc.det.reset();
  loc.marker?.remove();
  loc.marker = null;
  if (wasFollowing) follow = false;
  setLocState('off');
  if (!markerWanted()) compassStop();
  renderPanel(true);
}

function onFixError(e) {
  if (e.code === 1) {
    toast('Localisation refusée : autorise-la pour ce site dans les réglages du navigateur, puis réessaie.', true, 8000);
    locStop();
  } else if (loc.state === 'wait') toast('Position pas encore trouvée (signal GPS faible), recherche en cours…', false, 4000);
}

function onFix(p) {
  const c = p.coords;
  const lag = Math.max(0, Math.min(30, (Date.now() - p.timestamp) / 1000));
  const fix = { t: nowSec() - lag, lon: c.longitude, lat: c.latitude, acc: c.accuracy || 999, speed: c.speed, heading: c.heading };
  loc.fix = fix;
  if (loc.state === 'wait') {
    setLocState('track');
    if (!loc.aboard) {
      loc.flyUntil = performance.now() + 1600;
      map.flyTo({ center: [fix.lon, fix.lat], offset: viewOffset(), zoom: Math.max(map.getZoom(), 15.5), duration: 1500, essential: true });
    }
  } else if (loc.state === 'track' && !(follow && loc.aboard) && performance.now() > loc.flyUntil) {
    map.easeTo({ center: [fix.lon, fix.lat], offset: viewOffset(), duration: 800 });
  }
  if (live) handleBoard(loc.det.update(fix, boardCandidates(fix)));
  placeMarker();
}

/** Trains proches de l'utilisateur, avec leur voie et leur position estimée le long de celle-ci. */
function boardCandidates(fix) {
  const now = nowSec(), p = [fix.lon, fix.lat], out = [];
  const add = (key, s, kind) => {
    if (!s?.path) return;
    const radius = certainRadius(s, kind);
    if (gdist([s.lon, s.lat], p) > radius + Math.min(fix.acc, 300) + 4000) return;
    out.push({ key, path: s.track?.path || s.path, vAlong: (s.track?.off || 0) + s.f * s.path.length, radius });
  };
  for (const { j, s, s0 } of live.positions(now)) {
    const mode = net.lines[j.line].mode;
    if (modes.has(mode)) add('v:' + j.id, s0 || s, mode); // position estimée, avant recalage GPS
  }
  if (gl && modes.has('gl')) for (const { tr, s } of gl.positions(now)) add('g:' + tr.id, s, tr.hs ? 'hs' : 'gl');
  return out;
}

function handleBoard(e) {
  if (!e) return;
  if (e.type === 'leave') endAboard('Vous semblez être descendu du train : suivi arrêté.');
  // changement de train sans s'être arrêté : ce n'est pas une correspondance, le premier
  // choix était faux (ex. à un embranchement, le train suivi part sur l'autre branche)
  else boardTrain(e.key, true, e.from ? (loc.det.motion().moving ? 'fix' : 'transfer') : '', e.loose ? e.gap : 0);
}

function trainName(sel) {
  if (sel.type === 'gltrain') { const tr = gl?.trains.get(sel.id); return tr ? `${glTitle(tr)} → ${gl.destName(tr)}` : 'ce train'; }
  const j = live?.journeys.get(sel.id);
  return j ? `${net.lineLabel(j.line)} → ${j.dest}` : 'ce train';
}

/** Montée à bord (détectée ou indiquée) : la carte se centre sur le train et le suit. */
/** Le moteur temps réel place le train à bord d'après le GPS (avant l'espacement des trains). */
function syncAnchor() {
  const a = loc.aboard;
  if (live) live.anchor = a?.type === 'vehicle' ? { id: a.id, fn: aboardView } : null;
}

function boardTrain(key, auto, why = '', gap = 0) {
  const sel = selOf(key);
  // « Je suis à bord » sans localisation active : on l'active, le GPS place le train
  if (!auto && loc.watch == null && spd.watch == null && 'geolocation' in navigator) locStart();
  loc.aboard = { key, ...sel, auto };
  syncAnchor();
  loc.det.setAboard(key, auto);
  loc.corr = { shift: 0, t: 0 };
  loc.aboardSeen = 0;
  if (!(selected?.type === sel.type && selected.id === sel.id)) openPanel(sel);
  follow = true;
  startFollow();
  if (loc.state !== 'off') setLocState('track');
  renderPanel(true);
  toast(`📍 ${why === 'transfer' ? 'Correspondance : vous' : why === 'fix' ? 'Correction : vous' : 'Vous'} êtes ${why === 'fix' ? 'en fait ' : ''}à bord du ${trainName(sel)}${gap ? ` · sa position a été recalée grâce à votre GPS (écart de ${fmtDist(gap)} avec le temps réel)` : ''}`, false, gap ? 7000 : 5000);
}

function endAboard(msg, dismiss = false) {
  const a = loc.aboard;
  if (!a) return;
  if (dismiss) loc.det.dismiss(a.key); else loc.det.setAboard(null);
  loc.aboard = null;
  loc.trainPos = null;
  syncAnchor();
  if (follow && selected && selected.type === a.type && selected.id === a.id) follow = false;
  setLocState(loc.state);
  if (msg) toast(msg, false, 5000);
  renderPanel(true);
}

/** Après une mise à jour des données, retrouve le train à bord si son identifiant a changé. */
function reattachAboard() {
  const a = loc.aboard;
  if (a?.type !== 'vehicle' || live.journeys.has(a.id) || !loc.lastPos) return;
  const now = nowSec();
  let best = null;
  for (const { j, s } of live.positions(now)) {
    if (j.line !== loc.lastPos.line) continue;
    const d = distance([s.lon, s.lat], [loc.lastPos.lon, loc.lastPos.lat]);
    if (d < 1500 && (!best || d < best.d)) best = { d, id: j.id };
  }
  if (!best) return;
  const key = 'v:' + best.id;
  loc.det.rename(a.key, key);
  Object.assign(a, { id: best.id, key });
  syncAnchor();
}

/**
 * Position du train à bord : celle du téléphone, ramenée sur la voie (et prolongée à
 * la vitesse GPS depuis la dernière mesure). Transition douce entre position GPS et
 * position estimée, dans les deux sens (perte du signal en entrant sous terre…).
 */
function aboardView(s) {
  const path = s.track?.path || s.path;
  if (!path || !s.path) return s;
  const now = nowSec();
  const off = s.track?.off || 0;
  const dv = off + s.f * s.path.length;
  const fresh = gpsFresh();
  let target = 0, gps = false;
  if (fresh) {
    const f = loc.fix;
    const pr = project(path, [f.lon, f.lat]);
    if (pr && pr.off < 80) {
      const v = f.speed > 0.5 ? f.speed : 0;
      target = pr.along + v * Math.min(8, now - f.t) - dv;
      gps = true;
    }
  }
  const c = loc.corr;
  const dt = c.t ? Math.max(0, Math.min(2, now - c.t)) : 2;
  c.t = now;
  // sans GPS (tunnel) : l'écart constaté avec l'estimation est conservé, et ne
  // s'efface que lentement (le train ne « saute » pas en arrière en entrant sous terre)
  if (!gps) target = c.shift * Math.exp(-dt / 180);
  c.shift += (target - c.shift) * (1 - Math.exp(-dt / (gps ? 1 : 0.5)));
  if (Math.abs(c.shift) < 0.5) return { ...s, gps };
  const d = Math.max(0, Math.min(path.length, dv + c.shift));
  const p = path.at(d);
  return { ...s, f: (d - off) / s.path.length, lon: p.lon, lat: p.lat, bearing: s.kind === 'moving' ? p.bearing : s.bearing, gps };
}

/** Rayon du cercle autour du train sélectionné : précision GPS si placé d'après le téléphone. */
function zoneRadius(s, kind) {
  return s.gps ? Math.round(Math.max(20, Math.min(loc.fix?.acc || 50, 120))) : certainRadius(s, kind);
}

/** Le point de position est affiché : localisation ou compteur de vitesse actifs. */
const markerWanted = () => loc.state !== 'off' || spd.watch != null;

/**
 * Boussole du téléphone (sens dans lequel on le tient), pour le cône de direction à l'arrêt.
 * iPhone : autorisation demandée au premier appui (bouton localisation ou vitesse) ;
 * Android : orientation absolue. Lissée pour ne pas trembler.
 */
const compass = { heading: null, acc: null, t: 0, on: false, raf: 0 };
function onOrient(e) {
  let h = null;
  if (Number.isFinite(e.webkitCompassHeading)) { h = e.webkitCompassHeading; compass.acc = e.webkitCompassAccuracy; }
  else if ((e.absolute || e.type === 'deviceorientationabsolute') && Number.isFinite(e.alpha)) h = 360 - e.alpha;
  if (h == null) return;
  h = (h + (screen.orientation?.angle ?? window.orientation ?? 0) + 360) % 360; // téléphone en paysage
  if (compass.heading == null) compass.heading = h;
  else { const d = ((h - compass.heading + 540) % 360) - 180; compass.heading = (compass.heading + 0.25 * d + 360) % 360; }
  compass.t = performance.now();
  if (!compass.raf && loc.marker) compass.raf = requestAnimationFrame(() => { compass.raf = 0; placeMarker(); });
}
function compassStart() {
  if (compass.on || typeof window.DeviceOrientationEvent === 'undefined') return;
  const listen = () => {
    compass.on = true;
    if ('ondeviceorientationabsolute' in window) window.addEventListener('deviceorientationabsolute', onOrient);
    else window.addEventListener('deviceorientation', onOrient);
  };
  // iPhone : à demander pendant l'appui de l'utilisateur
  // (si la demande échoue, on écoute quand même : sans autorisation, rien n'arrive)
  if (typeof DeviceOrientationEvent.requestPermission === 'function') DeviceOrientationEvent.requestPermission().then(listen, listen);
  else listen();
}
function compassStop() {
  if (!compass.on) return;
  window.removeEventListener('deviceorientationabsolute', onOrient);
  window.removeEventListener('deviceorientation', onOrient);
  Object.assign(compass, { on: false, heading: null, t: 0 });
}

/**
 * Point « vous êtes ici », comme dans Google Maps ou Plans : point bleu, cercle de précision
 * (plus large et plus clair quand la position est imprécise), cône de direction : sens de
 * déplacement quand on roule, boussole du téléphone à l'arrêt. À bord sans GPS (souterrain) :
 * point gris sur le train.
 */
function placeMarker() {
  // Le point bleu est TOUJOURS la position donnée par le téléphone, avec son cercle de
  // précision (plus large et plus clair si elle est imprécise), comme dans Plans ou Google
  // Maps : il n'est jamais déplacé sur le train. Seulement sans aucun relevé depuis une
  // minute (souterrain), à bord, un point gris indique la position estimée du train.
  let ll = null, acc = 0, est = false;
  const recent = loc.fix && nowSec() - loc.fix.t < 60;
  if (recent || (loc.fix && !(loc.aboard && loc.trainPos))) { ll = [loc.fix.lon, loc.fix.lat]; acc = loc.fix.acc; }
  else if (loc.aboard && loc.trainPos) { ll = loc.trainPos; est = true; }
  if (!ll) return;
  if (!loc.marker) {
    loc.el = document.createElement('div');
    loc.el.className = 'me';
    loc.el.innerHTML = '<span class="me-acc"></span><span class="me-hd"></span><span class="me-dot"></span>';
    loc.el.setAttribute('aria-label', 'Votre position');
    loc.marker = new maplibregl.Marker({ element: loc.el, pitchAlignment: 'map', rotationAlignment: 'map' }).setLngLat(ll).addTo(map);
  }
  loc.marker.setLngLat(ll);
  const mpp = (40075016.686 * Math.cos(ll[1] * Math.PI / 180)) / (512 * Math.pow(2, map.getZoom()));
  loc.el.style.setProperty('--acc', Math.min(600, acc / mpp).toFixed(1) + 'px');
  loc.el.classList.toggle('est', est);
  loc.el.classList.toggle('weak', !est && acc > 30); // position imprécise (Wi-Fi, intérieur…)
  loc.el.classList.toggle('stale', !est && !!loc.fix && nowSec() - loc.fix.t > 60);
  // direction : cap GPS en mouvement (fiable au-delà de ≈ 5 km/h), sinon boussole récente
  const f = loc.fix;
  const moving = !est && f && Number.isFinite(f.heading) && f.speed > 1.4 && nowSec() - f.t < 10;
  const comp = compass.heading != null && performance.now() - compass.t < 3000;
  const h = moving ? f.heading : comp ? compass.heading : null;
  loc.el.classList.toggle('hd', h != null);
  if (h != null) {
    // cône plus étroit pour un cap de déplacement, plus large si la boussole est imprécise
    const w = moving ? 50 : Math.min(110, Math.max(60, (compass.acc > 0 ? compass.acc * 2 : 70)));
    loc.el.style.setProperty('--cw', w + 'deg');
    loc.marker.setRotation(h);
  } else loc.marker.setRotation(0);
}

/** Bandeau « Vous êtes à bord » des fiches train. */
function aboardHTML(next, nextT, dest, destT, now) {
  const f = loc.fix;
  const recent = f && nowSec() - f.t < 20;
  const pos = gpsFresh() ? `Position du train : GPS de votre téléphone (± ${Math.round(f.acc)} m)`
    : recent && f.acc > APPROX_M ? `Position de votre téléphone approximative (± ${fmtDist(Math.round(f.acc))}) : activez « Position exacte » pour ce site. Train placé d'après le temps réel`
    : recent ? `GPS imprécis (± ${Math.round(f.acc)} m) : train placé d'après le temps réel`
    : 'Pas de signal GPS (souterrain ?) : position estimée d\'après le temps réel';
  const inMin = nextT == null ? '' : nextT - now < 45 ? ' · imminent' : ` · dans ${Math.max(1, Math.round((nextT - now) / 60))} min`;
  return `<div class="aboard" role="status"><b>📍 Vous êtes à bord</b>
    ${next ? `<span>Prochain arrêt : <b>${esc(next)}</b>${inMin}</span>` : ''}
    ${dest ? `<span>Terminus ${esc(dest)}${destT ? ' à ' + fmt(destT) : ''}</span>` : ''}
    <small>${pos}</small>${altsHTML()}</div>`;
}
/**
 * Doute : d'autres trains correspondent aussi à vos positions (horaires décalés). On le
 * dit, et on propose de corriger en un appui.
 */
function altsHTML() {
  const alts = loc.det.alternatives().slice(0, 2);
  if (!alts.length) return '';
  const name = (k) => { const sel = selOf(k); return trainName(sel); };
  return `<div class="alts"><span>Pas sûr à 100 % : avec les horaires actuels, ${alts.length > 1 ? 'd\'autres trains collent' : 'un autre train colle'} aussi à votre trajet.</span>
    ${alts.map((a) => `<button class="link" data-board="${esc(a.key)}">Je suis plutôt dans le ${esc(name(a.key))} (estimé ${fmtDist(Math.abs(a.sg))} ${a.sg > 0 ? 'derrière' : 'devant'})</button>`).join('')}</div>`;
}
function aboardButton(type, id) {
  if (loc.state === 'off') return '';
  const on = isAboard(type, id);
  return `<button class="btn ${on ? 'primary' : ''}" id="btn-aboard" aria-pressed="${on}" title="${on ? 'Appuyer si vous n\'êtes plus dans ce train' : 'Indiquer que vous êtes dans ce train'}">${on ? '✓ À bord' : 'Je suis à bord'}</button>`;
}

$('#btn-locate').addEventListener('click', () => {
  if (loc.state === 'off') return locStart();
  if (loc.state === 'wait') return locStop();
  if (loc.state === 'track') return locStop();
  // position connue, carte déplacée : on recentre (sur le train si on est à bord)
  setLocState('track');
  if (loc.aboard) {
    const a = loc.aboard;
    if (!(selected?.type === a.type && selected.id === a.id)) openPanel({ type: a.type, id: a.id });
    follow = true;
    startFollow();
    renderPanel(true);
  } else if (loc.fix) {
    loc.flyUntil = performance.now() + 1200;
    map.flyTo({ center: [loc.fix.lon, loc.fix.lat], offset: viewOffset(), zoom: Math.max(map.getZoom(), 15.5), duration: 1100, essential: true });
  }
});

// ------------------------------------------------------------------ recherche
const input = $('#search');
const results = $('#search-results');
let items = [], active = -1;

function hideResults() { results.hidden = true; input.setAttribute('aria-expanded', 'false'); active = -1; }

function renderResults() {
  const q = input.value;
  items = net ? net.search(q) : [];
  if (gl && q.trim()) {
    // gares grandes lignes (hors doublons d'une gare IDFM de même nom) et numéros de train
    const idfKeys = new Set(items.filter((r) => r.type === 'station').map((r) => net.stations[r.id].key));
    const extra = gl.search(q).filter((r) => r.type === 'gltrain' || !idfKeys.has(gl.stations[r.id].key));
    items = [...extra.filter((r) => r.type === 'gltrain'), ...items, ...extra.filter((r) => r.type === 'glstation')].slice(0, 14);
  }
  if (!q.trim() || !items.length) {
    results.innerHTML = q.trim() ? '<li class="empty" role="option" aria-disabled="true">Aucun résultat</li>' : '';
    results.hidden = !q.trim();
    input.setAttribute('aria-expanded', String(!results.hidden));
    return;
  }
  results.innerHTML = items.map((r, i) => {
    if (r.type === 'gltrain') {
      const tr = gl.trains.get(r.id);
      return `<li id="opt-${i}" role="option" aria-selected="${i === active}" data-i="${i}">${glBadge(tr, 'sm')} <span><b>${esc(tr.num)}</b> ${esc(gl.originName(tr))} → ${esc(gl.destName(tr))}</span><span class="kind">Train</span></li>`;
    }
    if (r.type === 'glstation') {
      const s = gl.stations[r.id];
      return `<li id="opt-${i}" role="option" aria-selected="${i === active}" data-i="${i}"><span>${esc(s.name)}</span><span class="kind">Grandes lignes</span></li>`;
    }
    if (r.type === 'line') {
      const l = net.lines[r.id];
      return `<li id="opt-${i}" role="option" aria-selected="${i === active}" data-i="${i}">${badgeHTML(l)} <b>${esc(net.lineLabel(r.id))}</b><span class="kind">Ligne</span></li>`;
    }
    const s = net.stations[r.id];
    const lines = [...new Set(net.siblings(r.id).flatMap((x) => net.stations[x].lines))].sort((a, b) => net.lines[a].order - net.lines[b].order);
    return `<li id="opt-${i}" role="option" aria-selected="${i === active}" data-i="${i}"><span>${esc(s.name)}</span><span class="badges">${lines.map((l) => badgeHTML(net.lines[l], 'sm')).join('')}</span><span class="kind">Gare</span></li>`;
  }).join('');
  results.hidden = false;
  input.setAttribute('aria-expanded', 'true');
  input.setAttribute('aria-activedescendant', active >= 0 ? 'opt-' + active : '');
}

function choose(i) {
  const r = items[i];
  if (!r) return;
  hideResults();
  input.blur();
  if (r.type === 'gltrain') { input.value = gl.trains.get(r.id).num; return showGlTrain(r.id); }
  if (r.type === 'glstation') { input.value = gl.stations[r.id].name; return showGlStation(r.id); }
  input.value = r.type === 'line' ? net.lineLabel(r.id) : net.stations[r.id].name;
  if (r.type === 'line') showLine(r.id);
  else showStation(r.id);
}

input.addEventListener('input', () => { active = -1; renderResults(); });
input.addEventListener('focus', () => { if (input.value) renderResults(); });
input.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { active = Math.min(items.length - 1, active + 1); renderResults(); e.preventDefault(); }
  else if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); renderResults(); e.preventDefault(); }
  else if (e.key === 'Enter') { choose(active >= 0 ? active : 0); e.preventDefault(); }
});
results.addEventListener('mousedown', (e) => { const li = e.target.closest('[data-i]'); if (li) { e.preventDefault(); choose(+li.dataset.i); } });
document.addEventListener('click', (e) => { if (!e.target.closest('.search')) hideResults(); });

// ------------------------------------------------------------------ filtres / outils
function syncChips() {
  document.querySelectorAll('.chip').forEach((b) => {
    const on = modes.has(b.dataset.mode);
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  });
}
document.querySelectorAll('.chip').forEach((b) => b.addEventListener('click', () => {
  const m = b.dataset.mode;
  if (modes.has(m)) modes.delete(m); else modes.add(m);
  if (highlight && !modes.has(net.lines[highlight].mode)) highlight = null;
  syncChips();
  applyFilters();
}));

$('#btn-3d').addEventListener('click', (e) => {
  const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
  e.currentTarget.setAttribute('aria-pressed', String(on));
  e.currentTarget.textContent = on ? '3D' : '2D';
  map.easeTo({ pitch: on ? 50 : 0, bearing: on ? -12 : 0, duration: 800 });
});
$('#btn-lines').addEventListener('click', (e) => {
  const lg = $('#legend');
  lg.hidden = !lg.hidden;
  e.currentTarget.setAttribute('aria-expanded', String(!lg.hidden));
});

function renderLegend() {
  const groups = [['metro', 'Métro'], ['rer', 'RER'], ['train', 'Transilien']];
  $('#legend-list').innerHTML = groups.map(([m, label]) => `<h3>${label}</h3><div class="legend-grid">${net.lineList.filter((l) => l.mode === m).map((l) => `<button data-line="${l.id}" aria-pressed="${highlight === l.id}">${badgeHTML(l, 'lg')}</button>`).join('')}</div>`).join('') +
    (gl ? `<h3>Grandes lignes (départ ou arrivée à Paris)</h3><ul class="gl-legend">${['inoui', 'ouigo', 'lyria', 'ice', 'ic'].map((c) => `<li>${glBadgeHTML(CATS[c].short, CATS[c].color)} ${CATS[c].label}</li>`).join('')}${Object.values(BRANDS).map((b) => `<li>${glBadgeHTML('TER', b.color)} ${b.label} <small>(${b.region})</small></li>`).join('')}</ul>` : '');
}

// ------------------------------------------------------------------ démarrage
async function start() {
  const [res, geo, voies] = await Promise.all([
    fetch('data/network.json'),
    fetch('data/france.json').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    fetch('data/voies.json').then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  net = new Network(await readJson(res));
  net.setGround((lon, lat) => groundAt(map, lon, lat)); // relief de la carte (terrain.js)
  if (geo) gl = new Mainline(geo, voies);
  live = new LiveState(net);
  renderLegend();
  const ready = () => {
    addRelief(map);
    // relief chargé ou affiné : voies en relief, stations et rames reposées sur le sol
    onReliefChange(map, () => { net.groundChanged(); trainLayer.depth?.refreshGround(); updateVehicles(true); });
    addBuildings();
    addNetworkLayers();
    poll();
    if (gl) pollGl();
    setInterval(() => { updateStatus(); renderPanel(); }, 5000);
    setInterval(updateStatus, 1000);
    requestAnimationFrame(frame);
  };
  if (map.isStyleLoaded()) ready(); else map.once('load', ready);
}

// ------------------------------------------------------------------ compteur de vitesse
// Vitesse réelle de déplacement d'après le GPS du téléphone (vitesse Doppler, voir
// speed.js) : à pied, à vélo, en train, en métro aérien. Sans GPS (métro souterrain,
// ordinateur), le compteur le dit au lieu d'afficher une vitesse fausse.
const spd = { meter: new SpeedMeter(), watch: null, timer: null, denied: false, t0: 0, bestAcc: Infinity };
const SPEED_PREF = 'trAIn.speed';

function speedStart() {
  if (!('geolocation' in navigator)) { renderSpeed('Pas de GPS sur cet appareil'); return; }
  spd.meter.reset();
  spd.denied = false;
  spd.t0 = Date.now() / 1000;
  spd.bestAcc = Infinity;
  compassStart();
  spd.watch = navigator.geolocation.watchPosition(onSpeedFix, onSpeedError, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
  clearInterval(spd.timer);
  spd.timer = setInterval(() => renderSpeed(), 1000);
  try { localStorage.setItem(SPEED_PREF, '1'); } catch { /* stockage indisponible */ }
  renderSpeed();
}

function speedStop() {
  if (spd.watch != null) navigator.geolocation.clearWatch(spd.watch);
  clearInterval(spd.timer);
  spd.watch = spd.timer = null;
  // plus de point de position si la localisation n'est pas activée par ailleurs
  if (loc.state === 'off') { loc.fix = null; loc.marker?.remove(); loc.marker = null; compassStop(); }
  try { localStorage.removeItem(SPEED_PREF); } catch { /* stockage indisponible */ }
  renderSpeed();
}

function onSpeedFix(p) {
  const c = p.coords;
  // heure de réception : l'horodatage du relevé peut venir d'une autre horloge (heure GPS
  // sur certains Android) ou d'une position mise en cache
  spd.meter.push({ t: Date.now() / 1000, acc: c.accuracy, speed: c.speed, lon: c.longitude, lat: c.latitude });
  if (c.accuracy > 0) spd.bestAcc = Math.min(spd.bestAcc, c.accuracy);
  renderSpeed();
  // point de position aussi avec le seul compteur de vitesse (sans « Me localiser »)
  if (loc.watch == null) {
    const lag = Math.max(0, Math.min(30, (Date.now() - p.timestamp) / 1000));
    loc.fix = { t: nowSec() - lag, lon: c.longitude, lat: c.latitude, acc: c.accuracy || 999, speed: c.speed, heading: c.heading };
    placeMarker();
  }
}

function onSpeedError(e) {
  if (e.code === 1) { spd.denied = true; speedStop(); toast('Localisation refusée : autorise-la pour ce site dans les réglages, puis touche à nouveau le compteur.', true, 8000); }
  renderSpeed();
}

/** Affichage du compteur (note : message forcé, par exemple appareil sans localisation). */
function renderSpeed(note) {
  const b = $('#speed');
  if (!b) return;
  let state, val = '—', txt;
  if (note) { state = 'none'; txt = note; }
  else if (spd.watch == null) { state = 'off'; txt = spd.denied ? 'Localisation refusée' : 'Toucher pour activer'; }
  else {
    // toujours une vitesse dès qu'il y a une position : GPS (Doppler), sinon d'après les
    // positions successives ou le train à bord, marquée « ≈ » avec sa marge
    const now = Date.now() / 1000;
    const e = spd.meter.estimate(now, trainKmh());
    const r = e.r;
    const pm = (sig) => (sig != null ? ` ±${Math.max(1, Math.ceil(sig))} km/h` : '');
    if (e.kmh != null) val = (e.src === 'gps' ? '' : '≈') + e.kmh;
    switch (e.src) {
      case 'gps': state = e.stale ? 'stale' : 'ok'; txt = e.stale ? 'Signal GPS faible…' : 'GPS' + pm(e.sigma); break;
      case 'pos': state = 'ok'; txt = e.sigma > 30 ? 'Position approximative' : 'Positions' + pm(e.sigma); break;
      case 'still': state = 'ok'; txt = 'Aucun déplacement détecté'; break;
      case 'train': state = 'ok'; txt = 'Vitesse du train (temps réel)'; break;
      case 'last': state = 'stale'; txt = 'Dernière vitesse connue'; break;
      default: state = 'wait'; txt = r.status === 'wait' ? 'Recherche du GPS…' : 'Calcul en cours…';
    }
    // « Position exacte » désactivée (iPhone) : une position à plusieurs km, toujours la
    // même ; dit une fois, après 20 s, sans empêcher l'affichage
    if (r.acc > APPROX_M && spd.bestAcc > APPROX_M && now - spd.t0 >= APPROX_WAIT_S && !spd.approxTold) {
      spd.approxTold = true;
      toast(`Votre téléphone ne donne qu'une position approximative (± ${fmtDist(Math.round(r.acc))}) : vitesse très imprécise. Sur iPhone : Réglages › Confidentialité et sécurité › Service de localisation › Sites web Safari › activer « Position exacte » (et « Lorsque l'app est active »).`, true, 14000);
    }
    spd.src = e.src;
  }
  b.dataset.state = state;
  b.setAttribute('aria-pressed', String(spd.watch != null));
  b.querySelector('.sp-val').textContent = val;
  b.querySelector('.sp-note').textContent = txt;
  const how = { gps: 'mesurée par le GPS', pos: 'calculée d\'après vos positions successives (GPS pas encore calé ou position par le Wi-Fi : approximative)', still: 'nulle : votre position ne change pas (le téléphone n\'envoie rien tant qu\'on ne bouge pas)', train: 'celle du train à bord, d\'après le temps réel (pas de position assez précise)', last: 'dernière vitesse connue (plus de position : souterrain ?)' };
  b.title = spd.watch == null ? 'Compteur de vitesse (GPS) : toucher pour l\'activer' : `Vitesse de déplacement ${how[spd.src] || ': ' + txt} · toucher pour arrêter`;
  b.setAttribute('aria-label', state === 'ok' || state === 'stale' ? `Vitesse : ${val} kilomètres par heure, ${txt}` : `Compteur de vitesse : ${txt}`);
}

$('#speed').addEventListener('click', () => (spd.watch == null ? speedStart() : speedStop()));

// ------------------------------------------------------------------ version du site (logo)
// Version = numéro de la dernière pull request fusionnée, date = heure de sa fusion
// (public/version.json, écrit au déploiement par scripts/version.mjs). Les mises à jour
// quotidiennes des données n'en changent pas : leur état est en haut à droite.
const about = { loaded: false };
async function loadVersion() {
  const el = $('#about-ver');
  try {
    const r = await fetch('version.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error(r.status);
    const v = await r.json();
    const d = new Date(v.date);
    if (!Number.isFinite(v.pr) || Number.isNaN(d.getTime())) throw new Error('version.json invalide');
    const day = d.toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long', year: 'numeric' });
    const hm = d.toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit' });
    el.innerHTML = `<b>Version ${v.pr}</b><br>Mise à jour du site<br>le ${esc(day)} à ${esc(hm)}`;
    about.loaded = true;
  } catch { el.textContent = 'Version inconnue'; }
}
function toggleAbout(open = $('#about').hidden) {
  $('#about').hidden = !open;
  $('#brand').setAttribute('aria-expanded', String(open));
  if (open && !about.loaded) loadVersion();
}
$('#brand').addEventListener('click', (e) => { e.stopPropagation(); toggleAbout(); });
document.addEventListener('pointerdown', (e) => { if (!$('#about').hidden && !e.target.closest('#about, #brand')) toggleAbout(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#about').hidden) toggleAbout(false); });
// réactivé à l'ouverture s'il était allumé et que la localisation est déjà autorisée
(async () => {
  let on = false;
  try { on = localStorage.getItem(SPEED_PREF) === '1'; } catch { /* stockage indisponible */ }
  if (!on || !navigator.permissions?.query) { renderSpeed(); return; }
  try { if ((await navigator.permissions.query({ name: 'geolocation' })).state === 'granted') speedStart(); else renderSpeed(); } catch { renderSpeed(); }
})();

// aide au débogage depuis la console
window.trAIn = {
  map, trainLayer, speed: spd, renderSpeed: () => renderSpeed(), get loc() { return loc; }, get compass() { return compass; }, get gl() { return gl; }, get live() { return live; }, get net() { return net; }, showGlStation: (u) => showGlStation(u),
  pickGl: (cat = 'inoui') => {
    const x = gl?.positions(nowSec()).find((y) => y.tr.cat === cat && y.s.kind === 'moving' && y.units > 1) || gl?.positions(nowSec()).find((y) => y.tr.cat === cat && y.s.kind === 'moving');
    if (x) showGlTrain(x.tr.id);
    return x?.tr.id;
  },
  pickVehicle: (line = 'A') => {
    const t = nowSec();
    for (const [id, j] of live.journeys) {
      const l = net.lines[j.line];
      if (l && (l.name === line || l.id === line) && live.display(j, t)) { showVehicle(id); return id; }
    }
    return null;
  },
};
// réseau mobile coupé au lancement (tunnel, ascenseur…) : nouvel essai automatique
function startFailed(e) {
  console.error(e);
  toast('Impossible de charger le réseau : ' + netMessage(e) + '. Nouvel essai dans 5 s…', true, 6000);
  setTimeout(() => start().catch(startFailed), 5000);
}
start().catch(startFailed);
