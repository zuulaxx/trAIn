/**
 * Panneau en « feuille » glissante sur mobile (à la manière d'iOS et de Plans) : on tire
 * la poignée (ou l'en-tête) pour l'agrandir en plein écran, la mettre à mi-hauteur ou la
 * réduire à son seul titre (« peek »), pour mieux voir la carte.
 *
 * Trois niveaux d'arrêt seulement : au lâcher, la feuille glisse jusqu'au niveau le plus
 * proche (ou le suivant dans le sens d'un geste rapide), jamais n'importe où. Les niveaux
 * « titre » et « mi-hauteur » s'arrêtent sous un bloc entier du contenu (titre, carte,
 * ligne d'une liste) : pas de texte coupé en deux par le bas de la feuille.
 *
 * Glisser ne ferme jamais le panneau : le suivi du train en cours continue ; seul le
 * bouton × le ferme. Un appui sur la poignée (ou Entrée au clavier) agrandit d'un cran
 * (titre → moitié → plein écran → moitié). Sur ordinateur et tablette, la poignée est
 * masquée et rien de ceci ne s'applique.
 */
const SIZES = ['peek', 'half', 'full'];
// blocs du contenu sous lesquels la feuille peut s'arrêter (jamais au milieu d'un bloc)
const BLOCKS = '.p-head, .p-head > *, .p-body > *, .p-body section > *, .p-body li, .p-body .kpi';

export function initSheet(panel, grab, { onResize } = {}) {
  let drag = null;
  let suppressClick = false;

  const isSheet = () => getComputedStyle(grab).display !== 'none';
  const body = () => panel.querySelector('#panel-body');
  const fullH = () => {
    const mh = getComputedStyle(panel).maxHeight;
    return mh.endsWith('px') ? parseFloat(mh) : innerHeight * 0.9;
  };
  const panelTop = () => panel.getBoundingClientRect().top;

  /** Hauteur réduite : jusqu'au bas du titre (et de la ligne origine → destination). */
  function peekH() {
    const h2 = panel.querySelector('.p-head h2');
    const b = body();
    if (!h2 || !b) return 96;
    const sub = h2.nextElementSibling;
    const last = sub && sub.offsetHeight > 0 && sub.offsetHeight < 44 ? sub : h2;
    // position dans le panneau une fois le contenu remonté en haut (il l'est en mode titre)
    const bottom = last.getBoundingClientRect().bottom - panelTop() + b.scrollTop;
    return Math.round(Math.max(72, Math.min(150, bottom + 10)));
  }

  /**
   * Mi-hauteur : autour de 52 % de l'écran, ajustée pour que le bas de la feuille tombe
   * juste sous un bloc entier du contenu tel qu'il est affiché (défilement compris).
   */
  function halfH() {
    const base = innerHeight * 0.52;
    const b = body();
    if (!b) return Math.round(base);
    const top = panelTop();
    const pad = 12; // marge sous le dernier bloc visible
    const lo = base * 0.78, hi = base * 1.08;
    let best = null, firstBelow = null;
    for (const el of b.querySelectorAll(BLOCKS)) {
      if (!el.offsetHeight) continue;
      const r = el.getBoundingClientRect();
      const bottom = r.bottom - top + pad;
      if (r.top - top < 30) continue; // bloc qui commence sous la poignée seulement
      if (bottom >= lo && bottom <= hi && (best == null || Math.abs(bottom - base) < Math.abs(best - base))) best = bottom;
      if (bottom > hi && (firstBelow == null || bottom < firstBelow)) firstBelow = bottom;
    }
    // aucun bas de bloc dans la plage : s'arrêter juste avant le premier bloc qui dépasse
    if (best == null) {
      let gap = null;
      for (const el of b.querySelectorAll(BLOCKS)) {
        const r = el.getBoundingClientRect();
        const t = r.top - top;
        if (t >= lo && t <= hi && (gap == null || Math.abs(t - base) < Math.abs(gap - base))) gap = t;
      }
      best = gap ?? base;
    }
    return Math.round(Math.min(best, fullH() - 40));
  }

  const label = () => grab.setAttribute('aria-label', panel.dataset.size === 'full' ? 'Réduire le panneau' : 'Agrandir le panneau');

  function setSize(size) {
    if (size === 'peek') {
      const ph = peekH() + 'px';
      panel.style.setProperty('--peek-h', ph);
      document.documentElement.style.setProperty('--peek-h', ph); // compteur de vitesse au-dessus
      body()?.scrollTo({ top: 0, behavior: 'smooth' }); // titre visible en entier
    } else if (size === 'half') panel.style.setProperty('--half-h', halfH() + 'px');
    panel.style.removeProperty('--sheet-h');
    panel.dataset.size = size;
    label();
    onResize?.(size);
  }

  // Le glissement part de la poignée ou de l'en-tête (titre), comme dans Plans ;
  // pas des boutons ni des liens de l'en-tête, qui gardent leur action.
  const handle = (t) => t.closest('#' + grab.id) || (t.closest('.p-head') && !t.closest('button, a, input, select, [role="button"]'));

  panel.addEventListener('pointerdown', (e) => {
    if (!isSheet() || (e.pointerType === 'mouse' && e.button !== 0) || !handle(e.target)) return;
    const now = performance.now();
    drag = { id: e.pointerId, y: e.clientY, h: panel.offsetHeight, moved: false, lastY: e.clientY, lastT: now, v: 0, peek: peekH() };
    // capture dès l'appui : le doigt (ou la souris) peut sortir de la feuille en la tirant
    try { panel.setPointerCapture(e.pointerId); } catch { /* pointeur déjà relâché */ }
  });

  panel.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dy = e.clientY - drag.y;
    if (!drag.moved) {
      if (Math.abs(dy) <= 6) return;
      drag.moved = true;
      panel.classList.add('dragging');
    }
    const now = performance.now();
    drag.v = (e.clientY - drag.lastY) / Math.max(1, now - drag.lastT); // px/ms, > 0 vers le bas
    drag.lastY = e.clientY; drag.lastT = now;
    // au-delà des niveaux extrêmes, la feuille résiste (elle ne se ferme pas)
    let h = drag.h - dy;
    const full = fullH();
    if (h > full) h = full + Math.min(16, (h - full) * 0.2);
    if (h < drag.peek) h = drag.peek - Math.min(24, (drag.peek - h) * 0.25);
    panel.style.setProperty('--sheet-h', h + 'px');
  });

  const end = (e) => {
    if (!drag || (e && e.pointerId !== drag.id)) return;
    const d = drag; drag = null;
    if (!d.moved) return; // simple appui : géré par « click »
    panel.classList.remove('dragging');
    suppressClick = true;
    setTimeout(() => (suppressClick = false), 50);
    const h = panel.offsetHeight;
    const heights = { peek: d.peek, half: halfH(), full: fullH() };
    // niveau le plus proche ; geste rapide : un cran dans le sens du geste
    let near = SIZES.reduce((a, b) => (Math.abs(heights[b] - h) < Math.abs(heights[a] - h) ? b : a));
    const i = SIZES.indexOf(near);
    if (d.v > 0.45 && heights[near] >= h) near = SIZES[Math.max(0, i - 1)];
    else if (d.v < -0.45 && heights[near] <= h) near = SIZES[Math.min(2, i + 1)];
    // la feuille part de sa hauteur au lâcher et glisse (transition CSS) jusqu'au niveau
    panel.style.setProperty('--sheet-h', h + 'px');
    void panel.offsetHeight;
    setSize(near);
  };
  panel.addEventListener('pointerup', end);
  panel.addEventListener('pointercancel', end);
  panel.addEventListener('lostpointercapture', end);
  // un clic sur un lien de l'en-tête juste après un glissement ne doit rien ouvrir
  panel.addEventListener('click', (e) => { if (suppressClick && handle(e.target)) { e.stopPropagation(); e.preventDefault(); } }, true);

  grab.addEventListener('click', () => {
    if (suppressClick) return;
    setSize(panel.dataset.size === 'full' ? 'half' : panel.dataset.size === 'peek' ? 'half' : 'full');
  });

  /** Contenu redessiné (toutes les 5 s) : le niveau courant est réajusté s'il coupe un bloc. */
  function refresh() {
    if (drag || !isSheet()) return;
    const size = panel.dataset.size;
    if (size === 'half') {
      const h = halfH(), cur = parseFloat(panel.style.getPropertyValue('--half-h'));
      if (!(Math.abs(h - cur) <= 4)) panel.style.setProperty('--half-h', h + 'px');
    } else if (size === 'peek') {
      const h = peekH(), cur = parseFloat(panel.style.getPropertyValue('--peek-h'));
      if (!(Math.abs(h - cur) <= 4)) { panel.style.setProperty('--peek-h', h + 'px'); document.documentElement.style.setProperty('--peek-h', h + 'px'); }
    }
  }

  label();
  return { setSize, refresh };
}
