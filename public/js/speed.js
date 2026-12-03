/**
 * Compteur de vitesse (sans dépendance au navigateur : testé dans test/speed.test.mjs).
 *
 * Objectif : la vitesse réelle de déplacement, à 1 ou 2 km/h près, à pied, à vélo, en
 * voiture, en train ou en métro aérien.
 *
 * Source : la vitesse « Doppler » mesurée par la puce GPS (coords.speed). Elle vient du
 * décalage de fréquence des signaux des satellites, pas des positions successives :
 * précision ≈ 0,1 à 0,5 m/s (0,4 à 1,8 km/h). iPhone et Android la donnent dès que le GPS
 * capte. Un filtre alpha-bêta (vitesse et accélération) réduit son bruit sans retard quand
 * le train accélère ou freine ; une valeur aberrante isolée est écartée.
 *
 * Pas de vitesse calculée à partir des positions : essayée (filtre de Kalman), elle ne
 * tient jamais 2 km/h avec un GPS de téléphone (jusqu'à 48 km/h d'erreur sur un métro qui
 * s'arrête en station, quand le filtre se croit sûr). Sans vitesse Doppler, le compteur
 * n'affiche rien et dit pourquoi (pas de GPS : métro souterrain, ordinateur…), plutôt
 * qu'une vitesse fausse.
 *
 * À l'arrêt, sous le seuil de mouvement détectable : 0 km/h.
 */

const MAX_SIGMA = 0.85;      // m/s (≈ 3 km/h) : au-delà, vitesse pas assez sûre pour l'afficher
const MAX_ACC = 65;          // m : relevé sans vitesse GPS ignoré au-delà (position Wi-Fi)
// Relevé AVEC vitesse GPS : accepté jusqu'à 300 m. Dans un train (caisse métallique, vitres
// athermiques), le téléphone annonce souvent une position à ±50 à 150 m alors que la vitesse
// Doppler reste bonne : elle vient du décalage de fréquence des satellites, pas de la
// position. Un téléphone sans satellites (Wi-Fi seul) ne donne pas de vitesse du tout.
const MAX_ACC_DOPPLER = 300;
const STALE_S = 6;           // s sans relevé : valeur grisée
const LOST_S = 15;           // s sans relevé : plus de signal
const ALPHA = 0.55, BETA = 0.18; // filtre alpha-bêta de la vitesse Doppler
const MAX_ACCEL = 3;         // m/s² : accélération maximale d'un véhicule terrestre

/** Précision (m/s) d'une vitesse Doppler brute selon la précision de la position (m). */
export function dopplerSigma(acc) { return Math.max(0.2, 0.2 + 0.004 * acc); }

export class SpeedMeter {
  constructor() { this.reset(); }

  reset() {
    this.dop = null;        // vitesse filtrée { v, a, sig, t }
    this.recent = [];       // dernières vitesses Doppler brutes (rejet des aberrations)
    this.lastT = null;      // heure du dernier relevé reçu
    this.firstT = null;     // heure du premier relevé
    this.lastGood = null;   // heure du dernier relevé assez précis
    this.badRun = 0;        // relevés imprécis consécutifs
    this.noDop = 0;         // relevés précis sans vitesse Doppler consécutifs
    this.lastAcc = null;    // précision (m) du dernier relevé, pour expliquer un refus
  }

  /**
   * Nouveau relevé GPS.
   * @param {{ t: number, acc: number, speed?: number|null }} f
   *   t en secondes, acc en mètres (précision horizontale), speed en m/s (Doppler, peut manquer)
   */
  push(f) {
    if (!Number.isFinite(f.t)) return this.read(this.lastT ?? 0);
    if (this.lastT != null && f.t <= this.lastT) return this.read(this.lastT); // relevé déjà vu ou désordonné
    this.lastT = f.t;
    if (this.firstT == null) this.firstT = f.t;
    const acc = Number.isFinite(f.acc) && f.acc > 0 ? f.acc : 999;
    this.lastAcc = acc;
    const sp = Number.isFinite(f.speed) && f.speed >= 0 ? f.speed : null; // iOS : −1 si inconnue
    if (acc > (sp == null ? MAX_ACC : MAX_ACC_DOPPLER)) { this.badRun++; return this.read(f.t); }
    this.badRun = 0;
    this.lastGood = f.t;
    if (sp == null) { this.noDop++; return this.read(f.t); }
    this.noDop = 0;
    this.doppler(f.t, sp, acc);
    return this.read(f.t);
  }

  /** Vitesse Doppler : filtre alpha-bêta, aberrations isolées écartées (médiane de 3). */
  doppler(t, v, acc) {
    this.recent.push(v);
    if (this.recent.length > 3) this.recent.shift();
    if (this.recent.length === 3) {
      const m = [...this.recent].sort((a, b) => a - b)[1];
      if (Math.abs(v - m) > 4) v = m; // très loin de la médiane des trois dernières : aberrante
    }
    const sig = dopplerSigma(acc);
    if (!this.dop || t - this.dop.t > STALE_S) { this.dop = { v, a: 0, sig, t }; return; }
    const dt = t - this.dop.t;
    const pred = this.dop.v + this.dop.a * dt;
    const res = v - pred;
    const a = Math.max(-MAX_ACCEL, Math.min(MAX_ACCEL, this.dop.a + (BETA * res) / dt));
    // le filtre réduit le bruit d'environ 20 % (alpha 0,55)
    this.dop = { v: Math.max(0, pred + ALPHA * res), a, sig: 0.8 * sig, t };
  }

  /**
   * État du compteur à l'instant `now` (s).
   * @returns {{ status: 'wait'|'ok'|'stale'|'imprecise'|'nodoppler'|'lost', kmh: number|null, sigma: number|null, acc: number|null }}
   *   kmh : vitesse à afficher (arrondie au km/h), sigma : incertitude (km/h).
   *   wait : pas encore de relevé ; imprecise : position trop imprécise (pas de GPS) ;
   *   nodoppler : pas de vitesse GPS (à l'arrêt ou à l'intérieur : l'iPhone ne la donne qu'en
   *   mouvement, avec le signal des satellites) ; lost : plus de signal.
   */
  read(now) {
    const none = (status) => ({ status, kmh: null, sigma: null, acc: this.lastAcc });
    if (this.lastT == null) return none('wait');
    // jamais de position précise (ordinateur : position par le Wi-Fi, à des dizaines de mètres)
    if (this.lastGood == null) return none(this.badRun >= 1 ? 'imprecise' : 'wait');
    if (now - this.lastGood > LOST_S) return none(this.badRun >= 3 ? 'imprecise' : 'lost');
    // positions précises mais pas de vitesse GPS : appareil qui ne la fournit pas
    const noSpeed = this.noDop >= 3 || (this.noDop >= 1 && !this.dop && now - this.firstT >= 8);
    if (!this.dop || now - this.dop.t > LOST_S || noSpeed) return none(noSpeed ? 'nodoppler' : 'wait');
    const { v, sig } = this.dop;
    if (sig > MAX_SIGMA) return { status: 'imprecise', kmh: null, sigma: sig * 3.6, acc: this.lastAcc };
    // à l'arrêt (ou presque) : le bruit ne doit pas faire croire à un déplacement
    const kmh = v > Math.max(0.3, 1.2 * sig) ? Math.round(v * 3.6) : 0;
    return { status: now - this.dop.t > STALE_S ? 'stale' : 'ok', kmh, sigma: sig * 3.6, acc: this.lastAcc };
  }
}
