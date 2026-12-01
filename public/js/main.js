import { Network, distance } from './network.js';
import { LiveState, STATUS } from './live.js';
import { vehicleIcon, arrowIcon, badgeHTML, tagIcon } from './icons.js';
import { TrainLayer, footprint, visualLengths } from './models.js';
import { railOffsetExpr, RAIL_PX } from './tracks.js';

/* global maplibregl */

const TZ = 'Europe/Paris';
const MODE_RANK = { train: 0, rer: 1, metro: 2 };
const STYLE = 'https://tiles.openfreemap.org/styles/positron';
const MODEL_Z = 14.5; // à partir de ce zoom, les trains sont des rames 3D
const trainLayer = new TrainLayer();

// ------------------------------------------------------------------ état
let net, live;
let clockOffset = 0; // écart horloge serveur - horloge locale (ms)
const nowSec = () => (Date.now() + clockOffset) / 1000;
const modes = new Set(['metro', 'rer', 'train']);
let highlight = null; // ligne mise en avant
let selected = null; // { type: 'vehicle'|'station'|'line', id }
let follow = false;
let lastVehiclePos = null;
let iconScale = 1;
let lastData = 0;
let lastError = null;

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const hhmm = new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
const hhmmss = new Intl.DateTimeFormat('fr-FR', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit' });
const fmt = (t) => hhmm.format(new Date(t * 1000));

function toast(msg, error = false, ms = 5000) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (error ? ' error' : '');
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
  minZoom: 8,
  attributionControl: { compact: true, customAttribution: 'Temps réel et réseau © <a href="https://prim.iledefrance-mobilites.fr" target="_blank" rel="noopener">Île-de-France Mobilités</a>' },
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, showAccuracyCircle: false }), 'bottom-right');
map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');

// Pastilles : grandes en vue éloignée, puis petite étiquette au-dessus de la maquette 3D
// Pastilles en vue éloignée ; au-delà de MODEL_Z, étiquette au-dessus de la rame 3D
const zoomSize = (k) => ['interpolate', ['linear'], ['zoom'], 8, 0.26 * k, 10, 0.36 * k, 12, 0.5 * k, 13.5, 0.62 * k];
const tagSize = (k) => ['interpolate', ['linear'], ['zoom'], MODEL_Z, 0.5 * k, 17, 0.62 * k];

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

function addNetworkLayers() {
  // Tracés
  // Tracés : deux voies parallèles par ligne (une par sens), écartées à partir du
  // zoom 12 ; les rames roulent chacune sur la sienne (voir tracks.js)
  const features = [];
  for (const line of net.lineList) {
    for (const coords of net.lineGeometries(line.id)) {
      for (const side of [-1, 1]) {
        features.push({ type: 'Feature', properties: { line: line.id, color: line.color, mode: line.mode, sort: 100 - line.order, side }, geometry: { type: 'LineString', coordinates: coords } });
      }
    }
  }
  map.addSource('lines', { type: 'geojson', data: { type: 'FeatureCollection', features } });
  // Largeur d'une voie : plus étroite que l'écart entre les deux voies pour qu'on
  // les distingue (liseré blanc entre elles), puis grandit avec la carte.
  const byMode = (m, r) => ['case', ['==', ['get', 'mode'], 'metro'], m, r];
  const grow = Math.pow(2, 22 - 17.13);
  const width = (add) => ['interpolate', ['exponential', 2], ['zoom'],
    9, byMode(1.6 + add * 0.5, 2.4 + add * 0.5), 12, byMode(3.6 + add, 4.8 + add),
    14.5, byMode(RAIL_PX.metro * 1.2 + add, RAIL_PX.rer * 1.2 + add), 17.13, byMode(RAIL_PX.metro * 1.2 + add, RAIL_PX.rer * 1.2 + add),
    22, byMode((RAIL_PX.metro * 1.2 + add) * grow, (RAIL_PX.rer * 1.2 + add) * grow)];
  const offset = railOffsetExpr();
  map.addLayer({ id: 'lines-casing', type: 'line', source: 'lines', layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': ['get', 'sort'] }, paint: { 'line-color': '#ffffff', 'line-width': width(3), 'line-offset': offset, 'line-opacity': 0.9 } });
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
    paint: { 'text-color': '#0b1f3a', 'text-halo-color': '#ffffff', 'text-halo-width': 2.2 },
  });

  // Trains
  for (const line of net.lineList) {
    map.addImage('veh-' + line.id, vehicleIcon(line), { pixelRatio: 2 });
    map.addImage('vehsel-' + line.id, vehicleIcon(line, { selected: true }), { pixelRatio: 2 });
  }
  map.addImage('train-arrow', arrowIcon(), { pixelRatio: 2 });
  map.addSource('vehicles', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  // Zone de présence probable (au sol, en mètres réels) quand la position est incertaine
  const mpp = (z) => (40075016.686 * Math.cos((48.86 * Math.PI) / 180)) / (512 * Math.pow(2, z));
  map.addLayer({
    id: 'veh-unc', type: 'circle', source: 'vehicles', filter: ['>', ['get', 'um'], 0],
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
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 12 * iconScale, 12, 30 * iconScale, 14, 40 * iconScale, 17, 52 * iconScale],
      'circle-color': ['match', ['get', 'halo'], 'stop', '#dc2626', 'delay', '#f59e0b', 'sel', '#0b1f3a', '#999'],
      'circle-opacity': ['match', ['get', 'halo'], 'sel', 0.25, 0.45],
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
  map.addLayer(trainLayer);
  map.addLayer({
    id: 'veh-arrow', type: 'symbol', source: 'vehicles', filter: ['==', ['get', 'moving'], true], maxzoom: MODEL_Z,
    layout: {
      'icon-image': 'train-arrow', 'icon-size': zoomSize(iconScale), 'icon-rotate': ['get', 'bearing'], 'icon-rotation-alignment': 'map',
      'icon-offset': [0, -58], 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'symbol-sort-key': ['get', 'rank'],
    },
  });
  map.addLayer({
    id: 'vehicles', type: 'symbol', source: 'vehicles', maxzoom: MODEL_Z,
    layout: {
      'icon-image': ['get', 'icon'], 'icon-size': zoomSize(iconScale), 'icon-allow-overlap': true, 'icon-ignore-placement': true,
      'symbol-sort-key': ['get', 'rank'], 'icon-pitch-alignment': 'viewport',
    },
  });
  map.addLayer({
    id: 'veh-tag', type: 'symbol', source: 'vehicles', minzoom: MODEL_Z,
    layout: {
      'icon-image': ['get', 'tag'], 'icon-size': tagSize(iconScale), 'icon-anchor': 'bottom', 'icon-offset': [0, -10],
      'icon-allow-overlap': true, 'icon-ignore-placement': true, 'symbol-sort-key': ['get', 'rank'],
      'icon-pitch-alignment': 'viewport',
    },
  });
  map.addLayer({
    id: 'veh-label', type: 'symbol', source: 'vehicles', minzoom: 15.5,
    layout: {
      'text-field': ['get', 'label'], 'text-font': ['Noto Sans Bold'], 'text-size': 14 * iconScale,
      'text-offset': [0, 2.6 * iconScale], 'text-anchor': 'top', 'text-optional': true, 'text-max-width': 12,
    },
    paint: { 'text-color': '#0b1f3a', 'text-halo-color': '#fff', 'text-halo-width': 2.5 },
  });

  applyFilters();
  bindMapEvents();
}

function applyFilters() {
  const m = ['literal', [...modes]];
  const lineF = ['all', ['in', ['get', 'mode'], m], ...(highlight ? [['==', ['get', 'line'], highlight]] : [])];
  map.setFilter('lines', ['in', ['get', 'mode'], m]);
  map.setFilter('lines-casing', ['in', ['get', 'mode'], m]);
  map.setPaintProperty('lines', 'line-opacity', highlight ? ['case', ['==', ['get', 'line'], highlight], 1, 0.12] : 1);
  map.setPaintProperty('lines-casing', 'line-opacity', highlight ? ['case', ['==', ['get', 'line'], highlight], 0.9, 0] : 0.9);
  const stF = ['any', ...[...modes].map((x) => ['get', x])];
  const hlSt = highlight ? ['in', ['get', 'id'], ['literal', Object.values(net.stations).filter((s) => s.lines.includes(highlight)).map((s) => s.id)]] : true;
  map.setFilter('stations', ['all', modes.size ? stF : false, hlSt]);
  map.setFilter('station-labels', ['all', modes.size ? stF : false, hlSt]);
  for (const id of ['vehicles', 'veh-arrow', 'veh-label', 'veh-tag']) {
    const base = id === 'veh-arrow' ? [['==', ['get', 'moving'], true]] : [];
    map.setFilter(id, ['all', ...base, lineF]);
  }
  map.setFilter('veh-halo', ['all', ['!=', ['get', 'halo'], ''], lineF]);
  map.setFilter('veh-hit', lineF);
  map.setFilter('veh-unc', ['all', ['>', ['get', 'um'], 0], lineF]);
  updateVehicles(true);
}

function setIconScale(k) {
  iconScale = k;
  for (const id of ['vehicles', 'veh-arrow']) map.setLayoutProperty(id, 'icon-size', zoomSize(k));
  map.setLayoutProperty('veh-tag', 'icon-size', tagSize(k));
  map.setLayoutProperty('veh-label', 'text-size', 14 * k);
  map.setLayoutProperty('veh-label', 'text-offset', [0, 2.6 * k]);
  map.setPaintProperty('veh-halo', 'circle-radius', ['interpolate', ['linear'], ['zoom'], 8, 12 * k, 12, 30 * k, 14, 40 * k, 17, 52 * k]);
}

// ------------------------------------------------------------------ trains
const SPEED = { metro: 9, rer: 14, train: 16 }; // vitesse moyenne (m/s) pour convertir la précision
const UNC_SHOW = 45; // au-delà (s), la zone de présence probable est dessinée
/** Rayon (m) de la zone où se trouve probablement le train, 0 si la position est sûre. */
function uncMeters(s, line) {
  if (!s.unc || s.unc < UNC_SHOW) return 0;
  return Math.min(1500, Math.round(s.unc * SPEED[line.mode]));
}

let lastUpdate = 0;
function updateVehicles(force = false) {
  if (!live || !map.getSource('vehicles')) return;
  const t = performance.now();
  const zoom = map.getZoom();
  const models = zoom >= MODEL_Z;
  const interval = models ? 90 : 160;
  if (!force && t - lastUpdate < interval) return;
  lastUpdate = t;
  const now = nowSec();
  const features = [];
  const hits = [];
  const trains3d = [];
  let selPos = null;
  // zone visible (élargie) : on ne construit les maquettes que là où on regarde
  let bounds = null;
  if (models) {
    const b = map.getBounds();
    const dx = (b.getEast() - b.getWest()) * 0.25, dy = (b.getNorth() - b.getSouth()) * 0.25;
    bounds = [b.getWest() - dx, b.getSouth() - dy, b.getEast() + dx, b.getNorth() + dy];
  }
  for (const { j, s } of live.positions(now, { len: models ? visualLengths(zoom) : null })) {
    const line = net.lines[j.line];
    if (!modes.has(line.mode)) continue;
    const isSel = selected?.type === 'vehicle' && selected.id === j.id;
    if (isSel) selPos = s;
    const halo = isSel ? 'sel' : s.stopped ? 'stop' : s.delay >= 120 ? 'delay' : '';
    const props = { id: j.id, line: j.line, mode: line.mode };
    features.push({
      type: 'Feature',
      properties: {
        ...props, icon: (isSel ? 'vehsel-' : 'veh-') + j.line, tag: (isSel ? 'tagsel-' : 'tag-') + j.line,
        bearing: s.bearing, moving: s.kind === 'moving' && !s.stopped, halo, color: line.color,
        um: uncMeters(s, line),
        rank: isSel ? 100 : MODE_RANK[line.mode], label: '→ ' + j.dest,
      },
      geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
    });
    if (models && s.lon > bounds[0] && s.lon < bounds[2] && s.lat > bounds[1] && s.lat < bounds[3] && (!highlight || j.line === highlight)) {
      trains3d.push({ s, line, selected: isSel });
      hits.push({ type: 'Feature', properties: props, geometry: { type: 'Polygon', coordinates: [footprint(s, line, zoom)] } });
    }
  }
  map.getSource('vehicles').setData({ type: 'FeatureCollection', features });
  map.getSource('veh-hit').setData({ type: 'FeatureCollection', features: hits });
  trainLayer.visible = models;
  trainLayer.update(trains3d, zoom);
  if (selected?.type === 'vehicle') {
    if (selPos) {
      lastVehiclePos = { lon: selPos.lon, lat: selPos.lat, line: live.journeys.get(selected.id)?.line };
      if (follow) map.easeTo({ center: [selPos.lon, selPos.lat], duration: 200, easing: (x) => x });
    }
  }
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

// ------------------------------------------------------------------ données temps réel
async function poll() {
  try {
    const t0 = Date.now();
    const res = await fetch('api/live', { cache: 'no-store' });
    const t1 = Date.now();
    const st = Number(res.headers.get('x-server-time'));
    if (st) clockOffset = st + (t1 - t0) / 2 - t1;
    const data = await res.json();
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
      updateVehicles(true);
      renderPanel();
    }
    if (lastError) { lastError = null; toast('Connexion au temps réel rétablie'); }
  } catch (e) {
    console.error(e);
    if (!lastError) toast('Temps réel momentanément indisponible : ' + e.message, true, 8000);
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
});

function updateStatus() {
  const now = nowSec();
  $('#clock').textContent = hhmmss.format(new Date(now * 1000)).slice(0, 5);
  const f = $('#freshness');
  if (!live?.fetchedAt) { f.textContent = lastError ? 'Temps réel indisponible' : 'Chargement…'; return; }
  // Âge réel des données : depuis leur publication par IDFM (et non leur réception)
  const age = Math.max(0, Math.round(now - (live.sourceAt || live.fetchedAt)));
  const txt = age < 60 ? `il y a ${age} s` : `il y a ${Math.round(age / 60)} min`;
  f.textContent = `Temps réel IDFM · ${txt}`;
  f.classList.toggle('stale', age > 300);
  if (age > 300) f.textContent = `⚠ Données anciennes (${txt})`;
}

// ------------------------------------------------------------------ panneaux
function openPanel(sel) {
  selected = sel;
  follow = false;
  $('#panel').hidden = false;
  $('#panel').scrollTop = 0;
  renderPanel(true);
  updateVehicles(true);
}

function closePanel() {
  selected = null;
  follow = false;
  $('#panel').hidden = true;
  if (highlight) { highlight = null; applyFilters(); renderLegend(); }
  updateVehicles(true);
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
  for (const l of lines) {
    const line = net.lines[l];
    const g = groups.get(l);
    html += `<section class="line-block"><h3>${badgeHTML(line)} ${esc(net.lineLabel(l))}</h3>`;
    if (!g || !g.size) {
      html += `<p class="empty">Aucun passage annoncé pour le moment.</p></section>`;
      continue;
    }
    const n = line.mode === 'metro' ? 3 : 4;
    for (const [, list] of [...g.entries()].sort((a, b) => a[0] - b[0])) {
      const dests = [...new Set(list.slice(0, n).map((x) => x.j.dest))].slice(0, 3);
      html += `<div class="dir"><h4><span class="arrow" aria-hidden="true">→</span> Direction ${esc(dests.join(' / '))}</h4>`;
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
    const m = Math.max(10, Math.round((s.unc * SPEED[line.mode]) / 10) * 10);
    where += `<div class="precision ${s.unc >= UNC_SHOW ? 'low' : ''}">${s.signal ? '📡 Signal réel reçu · ' : ''}Position estimée à ± ${m < 1000 ? m + ' m' : (m / 1000).toFixed(1) + ' km'}${s.unc >= UNC_SHOW ? ' (incertaine)' : ''} · info IDFM il y a ${s.age < 90 ? s.age + ' s' : Math.round(s.age / 60) + ' min'}</div>`;
  }
  const delay = live.delay(j, now);
  const stops = live.stops(j);
  const curSt = s?.kind === 'station' ? s.st : s?.to;
  let html = `<div class="p-head"><h2 id="panel-title" style="display:flex;gap:10px;align-items:center">${badgeHTML(line, 'lg')} <span>→ ${esc(j.dest)}</span></h2>
    <div class="sub">${esc(net.lineLabel(j.line))}${j.mission ? ` · Mission <b>${esc(j.mission)}</b>` : ''}
    ${delay >= 60 ? `<span class="tag warn">Retard +${Math.round(delay / 60)} min</span>` : ''}</div>
    <div class="sub" style="margin-top:6px">${where}</div>
    <div class="actions">
      <button class="btn ${follow ? 'primary' : ''}" id="btn-follow" aria-pressed="${follow}">${follow ? '✓ Suivi activé' : 'Suivre ce train'}</button>
      <button class="btn" data-line="${j.line}">Voir la ligne</button>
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
  const count = live ? live.positions(now).filter((x) => x.j.line === id).length : 0;
  // Gares : mission la plus longue parmi les plus fréquentes, sens 0
  const pats = (net.byLine[id] || []).filter((p) => p.dir === 0);
  const maxN = Math.max(...pats.map((p) => p.n));
  const main = pats.filter((p) => p.n >= maxN * 0.15).sort((a, b) => b.st.length - a.st.length)[0];
  const all = new Set((net.byLine[id] || []).flatMap((p) => p.st));
  const order = main ? [...main.st, ...[...all].filter((s) => !main.st.includes(s)).sort((a, b) => net.stations[a].name.localeCompare(net.stations[b].name))] : [...all];
  return `<div class="p-head"><h2 id="panel-title" style="display:flex;gap:10px;align-items:center">${badgeHTML(line, 'lg')} ${esc(net.lineLabel(id))}</h2>
    <div class="sub"><b>${count}</b> train${count > 1 ? 's' : ''} en circulation · ${all.size} gares</div></div>
    <div class="p-body"><ul class="station-list">${order.map((s) => `<li><button data-station="${s}">${esc(net.stations[s].name)}</button></li>`).join('')}</ul></div>`;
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
  const scroll = $('#panel').scrollTop;
  const focusKey = document.activeElement?.dataset?.vehicle || document.activeElement?.dataset?.station || document.activeElement?.id;
  let html = '';
  if (selected.type === 'station') html = renderStation(selected.id, now);
  else if (selected.type === 'vehicle') html = renderVehicle(selected.id, now);
  else if (selected.type === 'line') html = renderLine(selected.id, now);
  if (html === renderPanel.last) return; // rien n'a changé : on ne touche pas au DOM
  renderPanel.last = html;
  body.innerHTML = html;
  $('#panel').scrollTop = scroll;
  if (focusKey && $('#panel').contains(document.activeElement) === false) {
    const el = body.querySelector(`[data-vehicle="${CSS.escape(focusKey)}"],[data-station="${CSS.escape(focusKey)}"],#${CSS.escape(focusKey)}`);
    if (el && document.activeElement === document.body) el.focus();
  }
}

function showStation(id, fly = true) {
  const s = net.stations[id];
  if (fly) map.flyTo({ center: [s.lon, s.lat], zoom: Math.max(map.getZoom(), 15), speed: 1.4 });
  openPanel({ type: 'station', id });
}

function showVehicle(id) {
  openPanel({ type: 'vehicle', id });
  const j = live.journeys.get(id);
  const s = j && live.display(j, nowSec());
  if (s) map.flyTo({ center: [s.lon, s.lat], zoom: Math.max(map.getZoom(), 14.5), speed: 1.4 });
}

function showLine(id) {
  highlight = id;
  if (!modes.has(net.lines[id].mode)) { modes.add(net.lines[id].mode); syncChips(); }
  applyFilters();
  renderLegend();
  const pts = Object.values(net.stations).filter((s) => s.lines.includes(id)).map((s) => [s.lon, s.lat]);
  if (pts.length) {
    const b = pts.reduce((bb, p) => bb.extend(p), new maplibregl.LngLatBounds(pts[0], pts[0]));
    const left = window.innerWidth > 760 ? 470 : 40;
    map.fitBounds(b, { padding: { top: 110, bottom: window.innerWidth > 760 ? 40 : window.innerHeight * 0.6, left, right: 80 }, pitch: 30, duration: 1200 });
  }
  openPanel({ type: 'line', id });
  highlight = id; // openPanel ne réinitialise pas
}

document.addEventListener('click', (e) => {
  const v = e.target.closest('[data-vehicle]');
  if (v) return showVehicle(v.dataset.vehicle);
  const s = e.target.closest('[data-station]');
  if (s) return showStation(s.dataset.station);
  const l = e.target.closest('[data-line]');
  if (l) return showLine(l.dataset.line);
  if (e.target.closest('#btn-follow')) {
    follow = !follow;
    renderPanel(true);
    if (follow) toast('La carte suit maintenant ce train', false, 2500);
  }
});
$('#panel-close').addEventListener('click', closePanel);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { if (!$('#search-results').hidden) hideResults(); else if (!$('#panel').hidden) closePanel(); }
});

function bindMapEvents() {
  const pop = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 28 });
  map.on('click', 'vehicles', (e) => { e.preventDefault(); showVehicle(e.features[0].properties.id); });
  for (const id of ['veh-tag', 'veh-hit']) map.on('click', id, (e) => { if (e.defaultPrevented) return; e.preventDefault(); showVehicle(e.features[0].properties.id); });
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
  map.on('dragstart', () => { if (follow) { follow = false; renderPanel(); } });
}

// ------------------------------------------------------------------ recherche
const input = $('#search');
const results = $('#search-results');
let items = [], active = -1;

function hideResults() { results.hidden = true; input.setAttribute('aria-expanded', 'false'); active = -1; }

function renderResults() {
  const q = input.value;
  items = net ? net.search(q) : [];
  if (!q.trim() || !items.length) {
    results.innerHTML = q.trim() ? '<li class="empty" role="option" aria-disabled="true">Aucun résultat</li>' : '';
    results.hidden = !q.trim();
    input.setAttribute('aria-expanded', String(!results.hidden));
    return;
  }
  results.innerHTML = items.map((r, i) => {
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
  input.value = r.type === 'line' ? net.lineLabel(r.id) : net.stations[r.id].name;
  input.blur();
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
$('#btn-big').addEventListener('click', (e) => {
  const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
  e.currentTarget.setAttribute('aria-pressed', String(on));
  document.documentElement.classList.toggle('big', on);
  setIconScale(on ? 1.35 : 1);
  try { localStorage.setItem('big', on ? '1' : ''); } catch { /* stockage indisponible */ }
});
$('#btn-lines').addEventListener('click', (e) => {
  const lg = $('#legend');
  lg.hidden = !lg.hidden;
  e.currentTarget.setAttribute('aria-expanded', String(!lg.hidden));
});

function renderLegend() {
  const groups = [['metro', 'Métro'], ['rer', 'RER'], ['train', 'Transilien']];
  $('#legend-list').innerHTML = groups.map(([m, label]) => `<h3>${label}</h3><div class="legend-grid">${net.lineList.filter((l) => l.mode === m).map((l) => `<button data-line="${l.id}" aria-pressed="${highlight === l.id}">${badgeHTML(l, 'lg')}</button>`).join('')}</div>`).join('');
}

// ------------------------------------------------------------------ démarrage
async function start() {
  const res = await fetch('data/network.json');
  net = new Network(await res.json());
  live = new LiveState(net);
  renderLegend();
  const ready = () => {
    addBuildings();
    addNetworkLayers();
    try { if (localStorage.getItem('big')) $('#btn-big').click(); } catch { /* ignore */ }
    poll();
    setInterval(() => { updateStatus(); renderPanel(); }, 5000);
    setInterval(updateStatus, 1000);
    requestAnimationFrame(frame);
  };
  if (map.isStyleLoaded()) ready(); else map.once('load', ready);
}

window.trAIn = { map }; // aide au débogage depuis la console
start().catch((e) => { console.error(e); toast('Impossible de charger le réseau : ' + e.message, true, 0); });
