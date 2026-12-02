/**
 * Voies parallèles : chaque ligne est dessinée avec ses deux voies (une par sens),
 * et chaque rame roule sur la sienne.
 *
 * Sur le terrain, les deux voies sont espacées d'environ 3,6 m (d'axe en axe). Les
 * rames 3D sont grossies pour rester lisibles : l'écart entre les voies dessinées
 * suit la même exagération, pour que deux rames qui se croisent soient côte à côte,
 * chacune sur sa voie, sans se toucher.
 *
 * Sens de circulation (côté de la voie) :
 *  - métro et RER A/B sur le réseau RATP : à droite ;
 *  - réseau SNCF (RER C, D, E, Transilien, RER A au nord de Nanterre, RER B au
 *    nord de Gare du Nord) : à gauche, comme sur tout le réseau ferré national.
 */

// Demi-écart entre les voies (pixels) au zoom de référence Z_REF : un peu plus que la
// demi-largeur des rames 3D (≈ 7,5 px métro, ≈ 8,9 px RER/train), soit ≈ 2,9 m et 3,4 m.
// À partir de Z_3D (vue 3D, rames en maquette), l'écart suit la carte : même taille sur
// le terrain à tous les zooms, comme les rames (pas de voies qui s'écartent en dézoomant).
export const RAIL_PX = { metro: 8, rer: 9.5, train: 9.5 };
const Z_REF = 17.13;
const Z_3D = 14.5;
const Z_MAX = 22;
const AT_3D = Math.pow(2, Z_3D - Z_REF); // facteur au zoom Z_3D

const byMode = (m, k = 1) => ['case', ['==', ['get', 'mode'], 'metro'], RAIL_PX.metro * k * m, RAIL_PX.rer * k * m];

/** Décalage MapLibre (line-offset) des deux voies : propriété « side » = ±1. */
export function railOffsetExpr() {
  const side = ['get', 'side'];
  return ['interpolate', ['exponential', 2], ['zoom'],
    12, 0,
    Z_3D, ['*', side, byMode(AT_3D)],
    Z_MAX, ['*', side, byMode(Math.pow(2, Z_MAX - Z_REF))]];
}

/** Même calcul que railOffsetExpr, en pixels, pour placer les rames. */
export function railPx(zoom, mode) {
  const P = RAIL_PX[mode] ?? RAIL_PX.rer;
  return P * railScale(zoom);
}

/** Facteur des écarts et largeurs de voie (× RAIL_PX), le même que railOffsetExpr. */
export function railScale(zoom) {
  if (zoom <= 12) return 0;
  if (zoom < Z_3D) return (AT_3D * (Math.pow(2, zoom - 12) - 1)) / (Math.pow(2, Z_3D - 12) - 1);
  return Math.pow(2, Math.min(zoom, Z_MAX) - Z_REF);
}

/** Mètres par pixel (tuiles de 512 px, comme MapLibre). */
export function metersPerPixel(zoom, lat) {
  return (40075016.686 * Math.cos((lat * Math.PI) / 180)) / (512 * Math.pow(2, zoom));
}

/** Décalage (m) de l'axe d'une voie par rapport à l'axe de la ligne. */
export function trackOffset(zoom, lat, mode) {
  return railPx(zoom, mode) * metersPerPixel(zoom, lat);
}

/** Côté de circulation : +1 à droite du sens de marche, -1 à gauche. */
export function drivingSide(line, lon, lat) {
  if (line.mode === 'metro') return 1;
  if (line.id === 'C01742') return lat > 48.9 ? -1 : 1; // RER A : branches SNCF de Cergy / Poissy
  if (line.id === 'C01743') return lat > 48.884 ? -1 : 1; // RER B : partie SNCF au nord de Gare du Nord
  return -1;
}

/**
 * Position de la tête d'une rame (m le long de sa voie) : au terminus, la voie s'arrête,
 * la rame reste entièrement à quai au lieu de dépasser le heurtoir.
 */
export function clampHead(path, head, total) {
  if (!path || path.length < total) return head;
  return Math.max(total, Math.min(path.length, head));
}
