/**
 * Panneau en « feuille » glissante sur mobile (à la manière d'iOS) : on tire la
 * poignée pour l'agrandir en plein écran, la réduire à mi-hauteur ou la fermer.
 * Un appui sur la poignée (ou Entrée au clavier) alterne entre les deux tailles.
 * Sur ordinateur et tablette, la poignée est masquée et rien de ceci ne s'applique.
 */
export function initSheet(panel, grab, { onClose, onResize } = {}) {
  let drag = null;
  let suppressClick = false;

  const isSheet = () => getComputedStyle(grab).display !== 'none';
  const fullH = () => parseFloat(getComputedStyle(panel).maxHeight) || innerHeight * 0.9;
  const halfH = () => innerHeight * 0.52;
  const label = () => grab.setAttribute('aria-label', panel.dataset.size === 'full' ? 'Réduire le panneau' : 'Agrandir le panneau');

  function setSize(size) {
    panel.style.removeProperty('--sheet-h');
    panel.dataset.size = size;
    label();
    onResize?.(size);
  }

  function close() {
    panel.style.transition = 'transform .26s cubic-bezier(.4, 0, 1, 1)';
    panel.style.transform = 'translateY(110%)';
    setTimeout(() => {
      panel.style.removeProperty('transition');
      panel.style.removeProperty('transform');
      panel.style.removeProperty('--sheet-h');
      onClose?.();
    }, 260);
  }

  grab.addEventListener('pointerdown', (e) => {
    if (!isSheet() || (e.pointerType === 'mouse' && e.button !== 0)) return;
    drag = { y: e.clientY, t: performance.now(), h: panel.offsetHeight, moved: false, lastY: e.clientY, lastT: performance.now(), v: 0 };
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
    const h = Math.max(60, Math.min(fullH(), drag.h - dy));
    panel.style.setProperty('--sheet-h', h + 'px');
  });

  const end = () => {
    if (!drag) return;
    panel.classList.remove('dragging');
    const d = drag; drag = null;
    if (!d.moved) { panel.style.removeProperty('--sheet-h'); return; } // simple appui : géré par « click »
    suppressClick = true;
    setTimeout(() => (suppressClick = false), 50);
    const h = panel.offsetHeight, half = halfH(), full = fullH();
    if (h < half * 0.55 || (d.v > 0.9 && panel.dataset.size !== 'full')) return close();
    if (d.v < -0.45) return setSize('full');
    if (d.v > 0.45) return setSize('half');
    setSize(Math.abs(h - full) < Math.abs(h - half) ? 'full' : 'half');
  };
  grab.addEventListener('pointerup', end);
  grab.addEventListener('pointercancel', end);

  grab.addEventListener('click', () => {
    if (suppressClick) return;
    setSize(panel.dataset.size === 'full' ? 'half' : 'full');
  });

  label();
  return { setSize };
}
