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
 * Sans vitesse Doppler (GPS pas encore calé, intérieur, position par le Wi-Fi, appareil
 * qui ne la donne pas), le compteur affiche quand même une vitesse, marquée « ≈ » avec sa
 * marge (estimate) :
 * - d'après les positions successives : droite des moindres carrés sur les 15 à 60
 *   dernières secondes, pondérée par la précision de chaque relevé, corrigée du biais du
 *   bruit (sinon une position qui tremble ferait croire à un déplacement : à l'arrêt, 0) ;
 * - à bord d'un train suivi : la vitesse du train d'après le temps réel, si les positions
 *   sont trop imprécises ou absentes (souterrain).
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
const POS_KEEP = 90;         // s de positions gardées pour la vitesse sans Doppler
const POS_GOOD_SIGMA = 2.5;  // m/s (9 km/h) : vitesse d'après les positions préférée à celle du train
const STILL_S = 8;           // s sans nouvelle position (iPhone : rien n'est envoyé à l'arrêt)
const M_PER_DEG = 111195;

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
    this.pts = [];          // positions récentes { t, lon, lat, acc }
    this.lastPos = null;    // dernière vitesse d'après les positions { kmh, sigma, t }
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
    if (Number.isFinite(f.lat) && Number.isFinite(f.lon)) {
      this.pts.push({ t: f.t, lon: f.lon, lat: f.lat, acc });
      while (this.pts.length && f.t - this.pts[0].t > POS_KEEP) this.pts.shift();
    }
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

  /**
   * Vitesse d'après les positions successives (sans Doppler), ou null s'il n'y en a pas
   * assez. Fenêtre de 15 s avec des positions GPS précises, jusqu'à 60 s avec des positions
   * Wi-Fi (± des centaines de mètres) pour que leur bruit se moyenne.
   * @returns {{ kmh: number, sigma: number }|null} sigma : marge (km/h, 1 écart type)
   */
  fromPositions(now) {
    let pts = this.pts;
    if (!pts.length) return null;
    let last = pts[pts.length - 1];
    // rien de nouveau depuis un moment : l'iPhone n'envoie pas de position tant qu'on ne
    // bouge pas, on est donc toujours au même endroit
    if (now - last.t >= STILL_S) { last = { ...last, t: now }; pts = [...pts, last]; }
    const accs = pts.slice(-5).map((p) => p.acc).sort((a, b) => a - b);
    const win = Math.max(15, Math.min(60, accs[accs.length >> 1] / 4));
    const sel = pts.filter((p) => last.t - p.t <= win);
    if (sel.length < 2 || last.t - sel[0].t < 2) return null;
    const cos = Math.cos((last.lat * Math.PI) / 180);
    let sw = 0, st = 0;
    for (const p of sel) { const w = 1 / (p.acc * p.acc); sw += w; st += w * p.t; }
    const tb = st / sw;
    let stt = 0, sx = 0, sy = 0;
    for (const p of sel) {
      const w = 1 / (p.acc * p.acc), dt = p.t - tb;
      const x = (p.lon - last.lon) * cos * M_PER_DEG, y = (p.lat - last.lat) * M_PER_DEG;
      stt += w * dt * dt; sx += w * dt * x; sy += w * dt * y;
    }
    // précision annoncée ≈ rayon à 68 % : écart type par axe ≈ acc / 1,5
    const sig = 1 / (1.5 * Math.sqrt(stt));
    const vx = sx / stt, vy = sy / stt;
    // sans correction, le bruit seul donne une vitesse moyenne de ≈ 1,25 sig
    const v = Math.sqrt(Math.max(0, vx * vx + vy * vy - 2 * sig * sig));
    return { kmh: Math.round(v * 3.6), sigma: sig * 3.6 };
  }

  /**
   * Vitesse à afficher, toujours quand c'est possible : Doppler (GPS), sinon positions,
   * sinon vitesse du train à bord (temps réel), sinon dernière vitesse connue (grisée).
   * @param {number} now s
   * @param {number|null} trainKmh vitesse du train à bord d'après le temps réel
   * @returns {{ kmh: number|null, sigma: number|null, src: 'gps'|'pos'|'still'|'train'|'last'|'none', stale: boolean, r: object }}
   */
  estimate(now, trainKmh = null) {
    const r = this.read(now);
    if (r.status === 'ok' || r.status === 'stale') return { kmh: r.kmh, sigma: r.sigma, src: 'gps', stale: r.status === 'stale', r };
    // l'iPhone n'envoie plus de position tant qu'on ne bouge pas : sans nouvelle position,
    // on est supposé immobile (« still ») pendant POS_KEEP s, sauf à bord d'un train suivi
    const fresh = this.lastT != null && now - this.lastT <= POS_KEEP;
    const pos = fresh ? this.fromPositions(now) : null;
    if (pos) this.lastPos = { ...pos, t: now };
    const train = Number.isFinite(trainKmh) ? Math.round(trainKmh) : null;
    if (pos && (pos.sigma / 3.6 <= POS_GOOD_SIGMA || train == null)) {
      return { kmh: pos.kmh, sigma: pos.sigma, src: now - this.lastT >= STILL_S ? 'still' : 'pos', stale: false, r };
    }
    if (train != null) return { kmh: train, sigma: null, src: 'train', stale: false, r };
    if (this.lastPos) return { kmh: this.lastPos.kmh, sigma: this.lastPos.sigma, src: 'last', stale: true, r };
    return { kmh: null, sigma: null, src: 'none', stale: false, r };
  }
}
