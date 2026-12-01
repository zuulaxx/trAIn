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

/**
 * Étiquette au-dessus d'une rame 3D, comme la signalétique IDFM :
 * pictogramme du mode (M / RER / Train) + pastille de ligne, avec une pointe
 * qui désigne la rame.
 */
export function tagIcon(line, { selected = false } = {}) {
  const S = 44, pad = 6, gap = 5, tip = 10;
  const W = pad + S + gap + S + pad, Hh = pad + S + pad;
  const c = document.createElement('canvas');
  c.width = (W + 8) * PR; c.height = (Hh + tip + 8) * PR;
  const ctx = c.getContext('2d');
  ctx.scale(PR, PR);
  const x0 = 4, y0 = 3;
  // panneau + pointe
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.4)'; ctx.shadowBlur = 5; ctx.shadowOffsetY = 2;
  ctx.beginPath();
  ctx.roundRect(x0, y0, W, Hh, 12);
  ctx.moveTo(x0 + W / 2 - 9, y0 + Hh - 1);
  ctx.lineTo(x0 + W / 2, y0 + Hh + tip);
  ctx.lineTo(x0 + W / 2 + 9, y0 + Hh - 1);
  ctx.closePath();
  ctx.fillStyle = selected ? '#0b1f3a' : '#ffffff';
  ctx.fill();
  ctx.restore();
  // pictogramme du mode (fond sombre, comme sur les plans IDFM)
  const mx = x0 + pad, my = y0 + pad;
  ctx.beginPath();
  if (line.mode === 'metro') ctx.arc(mx + S / 2, my + S / 2, S / 2, 0, Math.PI * 2);
  else ctx.roundRect(mx, my, S, S, 9);
  ctx.fillStyle = selected ? '#ffffff' : '#0b1f3a';
  ctx.fill();
  ctx.fillStyle = selected ? '#0b1f3a' : '#ffffff';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const font = (px) => `800 ${px}px system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif`;
  if (line.mode === 'metro') { ctx.font = font(28); ctx.fillText('M', mx + S / 2, my + S / 2 + 1); }
  else if (line.mode === 'rer') { ctx.font = font(15); ctx.fillText('RER', mx + S / 2, my + S / 2 + 1); }
  else {
    // pictogramme train : caisse + deux phares
    ctx.beginPath(); ctx.roundRect(mx + 11, my + 8, S - 22, S - 18, 5); ctx.fill();
    ctx.fillStyle = '#0b1f3a';
    ctx.fillRect(mx + 14, my + 12, S - 28, 9);
    ctx.beginPath(); ctx.arc(mx + 16, my + 28, 2.2, 0, 7); ctx.arc(mx + S - 16, my + 28, 2.2, 0, 7); ctx.fill();
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2.5; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(mx + 15, my + S - 8); ctx.lineTo(mx + 11, my + S - 3); ctx.moveTo(mx + S - 15, my + S - 8); ctx.lineTo(mx + S - 11, my + S - 3); ctx.stroke();
  }
  // pastille de ligne
  const lx = mx + S + gap;
  ctx.beginPath();
  if (line.mode === 'metro') ctx.arc(lx + S / 2, my + S / 2, S / 2, 0, Math.PI * 2);
  else ctx.roundRect(lx, my, S, S, 10);
  ctx.fillStyle = line.color;
  ctx.fill();
  drawLabel(ctx, line, lx + S / 2, my + S / 2, S);
  return { width: c.width, height: c.height, data: ctx.getImageData(0, 0, c.width, c.height).data };
}

/**
 * Pastille d'un train grandes lignes (« TGV », « OUIGO », « IC », « TER ») : capsule
 * aux couleurs de la catégorie ou de la région. `tag` : étiquette à pointe placée
 * au-dessus de la maquette 3D.
 */
export function glIcon(label, color, { selected = false, tag = false } = {}) {
  const H = tag ? 40 : 46, ring = 5, pad = 7, tip = tag ? 10 : 0;
  const font = (px) => `900 ${px}px system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif`;
  const meas = document.createElement('canvas').getContext('2d');
  meas.font = font(H * 0.5);
  const tw = Math.max(H * 0.9, meas.measureText(label).width + H * 0.55);
  const W = tw + 2 * ring;
  const c = document.createElement('canvas');
  c.width = (W + 2 * pad) * PR; c.height = (H + 2 * ring + 2 * pad + tip) * PR;
  const ctx = c.getContext('2d');
  ctx.scale(PR, PR);
  const x = pad, y = pad, r = (H + 2 * ring) / 2;
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.45)'; ctx.shadowBlur = 6; ctx.shadowOffsetY = 2;
  ctx.beginPath();
  ctx.roundRect(x, y, W, H + 2 * ring, tag ? 12 : r);
  if (tag) { ctx.moveTo(x + W / 2 - 9, y + H + 2 * ring - 1); ctx.lineTo(x + W / 2, y + H + 2 * ring + tip); ctx.lineTo(x + W / 2 + 9, y + H + 2 * ring - 1); ctx.closePath(); }
  ctx.fillStyle = selected ? '#0b1f3a' : '#ffffff';
  ctx.fill();
  ctx.restore();
  ctx.beginPath();
  ctx.roundRect(x + ring, y + ring, tw, H, tag ? 8 : H / 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = font(H * 0.5);
  ctx.fillText(label, x + ring + tw / 2, y + ring + H / 2 + 1);
  return { width: c.width, height: c.height, data: ctx.getImageData(0, 0, c.width, c.height).data };
}

/** Pastille HTML d'un train grandes lignes. */
export function glBadgeHTML(label, color, cls = '') {
  return `<span class="glbadge ${cls}" style="background:${color}">${label}</span>`;
}
