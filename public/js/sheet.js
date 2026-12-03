/**
 * Panneau en « feuille » glissante sur mobile (à la manière d'iOS et de Plans) : on tire
 * la poignée pour l'agrandir en plein écran, la mettre à mi-hauteur ou la réduire à son
 * seul titre (« peek »), pour mieux voir la carte. Glisser ne ferme jamais le panneau :
 * le suivi du train en cours continue ; seul le bouton × le ferme.
 * Un appui sur la poignée (ou Entrée au clavier) agrandit d'un cran (titre → moitié →
 * plein écran → moitié). Sur ordinateur et tablette, la poignée est masquée.
 */
const SIZES = ['peek', 'half', 'full'];

export function initSheet(panel, grab, { onResize } = {}) {
  let drag = null;
  let suppressClick = false;

  const isSheet = () => getComputedStyle(grab).display !== 'none';
  const fullH = () => parseFloat(getComputedStyle(panel).maxHeight) || innerHeight * 0.9;
  const halfH = () => innerHeight * 0.52;
  /** Hauteur réduite : jusqu'au bas du titre du panneau (poignée + nom du train ou de la gare). */
  const peekH = () => {
    const h2 = panel.querySelector('.p-head h2');
    const body = panel.querySelector('#panel-body');
    if (!h2 || !body) return 96;
    // titre et, s'il y en a une, la ligne juste dessous (origine → destination)
    const sub = h2.nextElementSibling;
    const last = sub && sub.offsetHeight > 0 && sub.offsetHeight < 44 ? sub : h2;
    // position dans le panneau, sans tenir compte du défilement
    const bottom = last.getBoundingClientRect().bottom - panel.getBoundingClientRect().top + body.scrollTop;
    return Math.round(Math.max(72, Math.min(150, bottom + 6)));
  };
  const label = () => grab.setAttribute('aria-label', panel.dataset.size === 'full' ? 'Réduire le panneau' : 'Agrandir le panneau');

  function setSize(size) {
    if (size === 'peek') {
      const ph = peekH() + 'px';
      panel.style.setProperty('--peek-h', ph);
      document.documentElement.style.setProperty('--peek-h', ph); // compteur de vitesse au-dessus
      const body = panel.querySelector('#panel-body');
      if (body) body.scrollTo({ top: 0, behavior: 'smooth' }); // titre visible en entier
    }
    panel.style.removeProperty('--sheet-h');
    panel.dataset.size = size;
    label();
    onResize?.(size);
  }

  grab.addEventListener('pointerdown', (e) => {
    if (!isSheet() || (e.pointerType === 'mouse' && e.button !== 0)) return;
    drag = { y: e.clientY, t: performance.now(), h: panel.offsetHeight, moved: false, lastY: e.clientY, lastT: performance.now(), v: 0, peek: peekH() };
    grab.setPointerCapture(e.pointerId);
    panel.classList.add('dragging');
  });

  grab.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dy = e.clientY - drag.y;
    if (Math.abs(dy) > 6) drag.moved = true;
    if (!drag.moved) return;
    const now = performance.now();
    drag.v = (e.clientY - drag.lastY) / Math.max(1, now - drag.lastT); // px/ms, > 0 vers le bas
    drag.lastY = e.clientY; drag.lastT = now;
    // en dessous de la taille réduite, la feuille résiste (elle ne se ferme pas)
    let h = Math.min(fullH(), drag.h - dy);
    if (h < drag.peek) h = drag.peek - Math.min(24, (drag.peek - h) * 0.25);

    panel.style.setProperty('--sheet-h', h + 'px');
  });

  const end = () => {
    if (!drag) return;
    panel.classList.remove('dragging');
    const d = drag; drag = null;
    if (!d.moved) { panel.style.removeProperty('--sheet-h'); return; } // simple appui : géré par « click »
    suppressClick = true;
    setTimeout(() => (suppressClick = false), 50);
    const h = panel.offsetHeight;
    const heights = { peek: d.peek, half: halfH(), full: fullH() };
    // geste rapide : un cran dans le sens du geste depuis la taille la plus proche
    let near = SIZES.reduce((a, b) => (Math.abs(heights[b] - h) < Math.abs(heights[a] - h) ? b : a));
    const i = SIZES.indexOf(near);
    if (d.v > 0.45 && heights[near] >= h) near = SIZES[Math.max(0, i - 1)];
    else if (d.v < -0.45 && heights[near] <= h) near = SIZES[Math.min(2, i + 1)];
    setSize(near);
  };
  grab.addEventListener('pointerup', end);
  grab.addEventListener('pointercancel', end);

  grab.addEventListener('click', () => {
    if (suppressClick) return;
    setSize(panel.dataset.size === 'full' ? 'half' : panel.dataset.size === 'peek' ? 'half' : 'full');
  });

  label();
  return { setSize };
}
