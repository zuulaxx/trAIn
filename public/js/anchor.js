/**
 * Ancrage au sol de la 3D : voies, stations et rames souterraines (ou sur viaduc) sont
 * dessinées exactement au-dessus de leur position sur la carte, quel que soit le point de
 * vue, tout en gardant leur profondeur (une ligne passe au-dessus ou au-dessous d'une autre).
 *
 * L'altitude est exagérée pour que les niveaux restent lisibles (jusqu'à ×15 : une voie à
 * 20 m sous terre est placée à 300 m). Placée telle quelle, elle se voit en perspective
 * à côté de sa position réelle (jusqu'à 80 px, carte inclinée), et ce décalage change dès
 * qu'on zoome, déplace ou tourne la carte : les voies « glissent » sur le fond de carte.
 *
 * Chaque sommet est donc déplacé le long du rayon de la caméra : on le dessine comme si
 * son support (voie, quai) était au sol, puis on le recule (ou l'avance) sur la ligne de
 * visée jusqu'à son altitude. À l'écran il est au même endroit que s'il était au sol ;
 * en profondeur, il reste à son niveau.
 */
import * as THREE from 'https://unpkg.com/three@0.160.0/build/three.module.js';

/** Position de la caméra dans le repère de la scène (uniforme partagé). */
export const U_CAM = { value: new THREE.Vector3(0, 0, 1e6) };

/**
 * Centre de projection d'une matrice de perspective (repère scène → écran) : le point
 * dont les coordonnées x, y et w à l'écran sont nulles.
 * @param {THREE.Matrix4} M
 * @returns {THREE.Vector3 | null}
 */
export function cameraCenter(M) {
  const e = M.elements;
  // lignes x (0), y (1) et w (3) de la matrice (stockage par colonnes)
  const r = [0, 1, 3].map((i) => [e[i], e[4 + i], e[8 + i], -e[12 + i]]);
  const det3 = (a, b, c) => a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
  const col = (k) => r.map((row) => [row[0], row[1], row[2]].map((v, j) => (j === k ? row[3] : v)));
  const D = det3(...r);
  if (!Number.isFinite(D) || Math.abs(D) < 1e-30) return null;
  const C = new THREE.Vector3(det3(...col(0)) / D, det3(...col(1)) / D, det3(...col(2)) / D);
  return [C.x, C.y, C.z].every(Number.isFinite) ? C : null;
}

/** Met à jour la position de la caméra d'après la matrice de projection de la scène. */
export function updateCamera(M) {
  const C = cameraCenter(M);
  if (C && C.z > 0) U_CAM.value.copy(C);
}

/**
 * Fonction GLSL : sommet p (repère scène) dont le support est à l'altitude base.
 * Même place à l'écran que (p.x, p.y, p.z − base), mais à l'altitude p.z.
 */
export const GLSL = /* glsl */ `
uniform vec3 uCam;
vec3 anchorRay(vec3 p, float base) {
  vec3 q = vec3(p.xy, p.z - base);
  float t = (uCam.z - p.z) / max(uCam.z - q.z, 1e-3);
  return uCam + (q - uCam) * t;
}
`;

/**
 * Applique l'ancrage à un matériau three.js standard (Lambert, Basic…).
 * @param {THREE.Material} mat
 * @param {'instance' | 'attribute'} mode  altitude du support : translation de l'instance
 *   (rames : centre de la voiture, sur la voie) ou attribut aBase (stations : niveau de la
 *   voie, dans le repère de la scène ; les stations sont dans un groupe sans décalage vertical)
 */
export function anchorMaterial(mat, mode) {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uCam = U_CAM;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${GLSL}\n${mode === 'attribute' ? 'attribute float aBase;' : ''}`)
      .replace('#include <project_vertex>', /* glsl */ `
vec4 wPos = vec4( transformed, 1.0 );
#ifdef USE_INSTANCING
  wPos = instanceMatrix * wPos;
#endif
wPos = modelMatrix * wPos;
${mode === 'instance'
    ? `#ifdef USE_INSTANCING
  float baseZ = (modelMatrix * instanceMatrix[3]).z;
#else
  float baseZ = (modelMatrix * vec4(0.0, 0.0, 0.0, 1.0)).z;
#endif`
    : 'float baseZ = aBase;'}
wPos.xyz = anchorRay(wPos.xyz, baseZ);
vec4 mvPosition = viewMatrix * wPos;
gl_Position = projectionMatrix * mvPosition;
`);
  };
  mat.customProgramCacheKey = () => 'anchor-' + mode;
  return mat;
}
