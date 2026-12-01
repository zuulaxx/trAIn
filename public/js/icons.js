/**
 * Icônes dessinées à la volée (canvas) : pastilles de ligne aux couleurs
 * officielles IDFM, utilisées pour les trains sur la carte et dans l'interface.
 *  - Métro : rond avec le numéro
 *  - RER / Transilien : carré arrondi avec la lettre
 */

const PR = 2; // densité (écrans haute résolution)

function shapePath(ctx, mode, x, y, s) {
  ctx.beginPath();
  if (mode === 'metro') {
    ctx.arc(x + s / 2, y + s / 2, s / 2, 0, Math.PI * 2);
  } else {
    const r = s * 0.24;
    ctx.roundRect(x, y, s, s, r);
  }
}

function drawLabel(ctx, line, cx, cy, size) {
  const name = line.name;
  ctx.fillStyle = line.text;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const m = name.match(/^(\d+)bis$/);
  const font = (px) => `800 ${px}px system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif`;
  if (m) {
    ctx.font = font(size * 0.5);
    ctx.fillText(m[1], cx - size * 0.1, cy + size * 0.02);
    ctx.font = font(size * 0.22);
    ctx.fillText('bis', cx + size * 0.22, cy - size * 0.12);
  } else {
    ctx.font = font(size * (name.length >= 2 ? 0.48 : 0.6));
    ctx.fillText(name, cx, cy + size * 0.03);
  }
}

/**
 * Icône d'un train : pastille de ligne entourée d'un anneau blanc épais et
 * d'une ombre, pour être visible sur n'importe quel fond.
 */
export function vehicleIcon(line, { selected = false } = {}) {
  const size = 64, ring = 6, pad = 8;
  const W = size + 2 * (ring + pad);
  const c = document.createElement('canvas');
  c.width = c.height = W * PR;
  const ctx = c.getContext('2d');
  ctx.scale(PR, PR);
  const x = pad, y = pad, s = size + 2 * ring;
  // ombre
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.45)';
  ctx.shadowBlur = 6;
  ctx.shadowOffsetY = 2;
  shapePath(ctx, line.mode, x, y, s);
  ctx.fillStyle = selected ? '#0b1f3a' : '#ffffff';
  ctx.fill();
  ctx.restore();
  // contour fin sombre pour les couleurs claires sur fond clair
  shapePath(ctx, line.mode, x + 0.5, y + 0.5, s - 1);
  ctx.strokeStyle = 'rgba(11,31,58,0.55)';
  ctx.lineWidth = 1;
  ctx.stroke();
  // pastille
  shapePath(ctx, line.mode, x + ring, y + ring, size);
  ctx.fillStyle = line.color;
  ctx.fill();
  drawLabel(ctx, line, x + ring + size / 2, y + ring + size / 2, size);
  return { width: c.width, height: c.height, data: ctx.getImageData(0, 0, c.width, c.height).data };
}

/** Flèche de direction (placée devant le train). */
export function arrowIcon() {
  const W = 30, H = 22;
  const c = document.createElement('canvas');
  c.width = W * PR; c.height = H * PR;
  const ctx = c.getContext('2d');
  ctx.scale(PR, PR);
  ctx.beginPath();
  ctx.moveTo(W / 2, 2);
  ctx.lineTo(W - 3, H - 3);
  ctx.lineTo(W / 2, H - 8);
  ctx.lineTo(3, H - 3);
  ctx.closePath();
  ctx.lineJoin = 'round';
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();
  ctx.fillStyle = '#0b1f3a';
  ctx.fill();
  return { width: c.width, height: c.height, data: ctx.getImageData(0, 0, c.width, c.height).data };
}

/** Pastille HTML (panneaux, recherche, légende). */
export function badgeHTML(line, cls = '') {
  if (!line) return '';
  const label = line.name.replace(/^(\d+)bis$/, '$1<sup style="font-size:.55em">bis</sup>');
  const title = line.mode === 'metro' ? `Métro ${line.name}` : line.mode === 'rer' ? `RER ${line.name}` : `Ligne ${line.name}`;
  return `<span class="badge ${line.mode} ${cls}" style="background:${line.color};color:${line.text}" role="img" aria-label="${title}" title="${title}">${label}</span>`;
}
