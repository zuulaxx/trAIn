/**
 * Relief de la carte : collines, vallées, plateaux (Montmartre, Belleville, Mont Valérien,
 * vallée de la Seine, buttes du Vexin…), comme sur une carte 3D.
 *
 * Données : Mapterhorn (tuiles d'altitude ouvertes, sans clé), qui reprend en France le
 * RGE ALTI de l'IGN : le sol nu, sans les immeubles ni les arbres (une rue haussmannienne
 * est à son altitude réelle, pas au sommet des toits).
 *
 * - Relief en 3D (MapLibre setTerrain) : la carte, ses rues, ses tracés au sol et les
 *   immeubles 3D sont posés sur le sol réel. En vue d'ensemble, il est exagéré (×1,5 : le
 *   relief francilien, 30 à 200 m, et les vallées de province se lisent quand la carte est
 *   inclinée) ; de près, là où les immeubles 3D apparaissent (zoom 13,5), c'est le relief
 *   réel (×1) : les immeubles reposent sur les vraies pentes (MapLibre les pose à l'altitude
 *   de leur centre, murs prolongés de 10 m sous ce point), sans flotter ni s'enfoncer.
 * - Ombrage du relief (hillshade), très discret, sous les rues et les bâtiments : les
 *   pentes se lisent aussi en vue de dessus.
 *
 * Les voies en relief, rames et stations 3D (three.js) ne sont pas dessinées par MapLibre :
 * elles prennent l'altitude réelle du sol par groundAt (même relief, au mètre près, que celui
 * dessiné), multipliée par exaggeration au moment du dessin, et le repère de la carte par
 * groundRef (cf. depth.js, models.js).
 */

/* global maplibregl */

export const RELIEF_EXAGGERATION = 1.5; // vue d'ensemble
const NEAR_ZOOM = 13.5, FAR_ZOOM = 11; // relief réel à partir de NEAR_ZOOM (immeubles 3D)

/** Exagération du relief selon le zoom : ×1,5 au loin, ×1 de près. */
export function reliefExaggeration(zoom) {
  const t = Math.max(0, Math.min(1, (zoom - FAR_ZOOM) / (NEAR_ZOOM - FAR_ZOOM)));
  return RELIEF_EXAGGERATION + (1 - RELIEF_EXAGGERATION) * t;
}
const TILES = ['https://tiles.mapterhorn.com/{z}/{x}/{y}.webp'];
const ATTRIBUTION = 'Relief © <a href="https://mapterhorn.com/attribution" target="_blank" rel="noopener">Mapterhorn</a> (IGN, Copernicus)';

/**
 * Ajoute le relief à la carte (sources, ombrage, terrain 3D).
 * @param {maplibregl.Map} map
 */
export function addRelief(map) {
  if (map.getSource('relief')) return;
  const src = { type: 'raster-dem', tiles: TILES, tileSize: 512, maxzoom: 12, encoding: 'terrarium', attribution: ATTRIBUTION };
  map.addSource('relief', src);
  // source distincte pour l'ombrage (recommandé par MapLibre : le terrain garde ses tuiles)
  map.addSource('relief-shade', { ...src, attribution: undefined });
  const before = ['waterway', 'building', 'tunnel_motorway_casing'].find((id) => map.getLayer(id));
  map.addLayer({
    id: 'relief-shade', type: 'hillshade', source: 'relief-shade',
    paint: {
      // discret : la carte reste claire et lisible, les lignes gardent le premier plan
      'hillshade-exaggeration': ['interpolate', ['linear'], ['zoom'], 6, 0.5, 11, 0.38, 15, 0.22, 17, 0.12],
      'hillshade-shadow-color': '#7d8796',
      'hillshade-highlight-color': '#ffffff',
      'hillshade-accent-color': '#9aa3b0',
      'hillshade-illumination-direction': 315,
    },
  }, before);
  map.setTerrain({ source: 'relief', exaggeration: reliefExaggeration(map.getZoom()) });
  // MapLibre relit l'exagération à chaque image (terrain, immeubles, altitude de la caméra)
  map.on('zoom', () => { if (map.terrain) map.terrain.exaggeration = reliefExaggeration(map.getZoom()); });
}

/**
 * Altitude réelle du sol (m, sans exagération) telle que la carte la dessine, 0 sans relief
 * ou tant que la tuile n'est pas chargée (la carte y est alors plate elle aussi).
 */
export function groundAt(map, lon, lat) {
  const t = map.terrain;
  if (!t || !t.exaggeration) return 0;
  return t.getElevationForLngLatZoom(new maplibregl.LngLat(lon, lat), map.transform.tileZoom) / t.exaggeration;
}

/** Exagération du relief dessiné en ce moment (multiplie les valeurs de groundAt). */
export function exaggeration(map) {
  return map.terrain ? map.terrain.exaggeration : 1;
}

/** Altitude du sol au centre de la carte : l'origine verticale des couches 3D (customLayerMatrix). */
export function groundRef(map) {
  return map.terrain ? map.transform.elevation : 0;
}

/**
 * Appelle `cb` (au plus toutes les 250 ms) quand le relief chargé change : nouvelles
 * tuiles d'altitude, ou niveau de détail différent (zoom).
 */
export function onReliefChange(map, cb) {
  let timer = null, zoomKey = null;
  const fire = () => { clearTimeout(timer); timer = setTimeout(cb, 250); };
  map.on('sourcedata', (e) => { if (e.sourceId === 'relief' && e.tile) fire(); });
  map.on('terrain', fire);
  // au-delà du zoom 12, la carte garde les mêmes tuiles d'altitude : rien à recalculer
  map.on('zoomend', () => { const k = Math.min(12, map.transform.tileZoom); if (k !== zoomKey) { zoomKey = k; fire(); } });
}
