import test from 'node:test';
import assert from 'node:assert/strict';
import { SpeedMeter } from '../public/js/speed.js';

// Générateur pseudo-aléatoire reproductible (bruit gaussien)
function rng(seed) {
  let s = seed >>> 0;
  const u = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  return () => Math.sqrt(-2 * Math.log(u() + 1e-12)) * Math.cos(2 * Math.PI * u());
}

/**
 * Trajet simulé : profil de vitesse v(t) (m/s), relevé GPS toutes les `dt` s, position
 * bruitée (écart type `posNoise` m, avec une erreur lente qui dérive comme un vrai GPS)
 * et vitesse Doppler bruitée (`dopNoise` m/s) ou absente.
 */
function track({ v, duration, dt = 1, posNoise = 4, dopNoise = 0.25, doppler = true, acc = 8, seed = 1, heading = 0.7 }) {
  const g = rng(seed);
  const fixes = [];
  let x = 0, y = 0, bx = 0, by = 0;
  for (let t = 0; t <= duration; t += dt) {
    const sp = v(t);
    x += Math.cos(heading) * sp * dt; y += Math.sin(heading) * sp * dt;
    bx = 0.9 * bx + 0.45 * posNoise * g(); by = 0.9 * by + 0.45 * posNoise * g(); // erreur corrélée
    const ex = bx + 0.5 * posNoise * g(), ey = by + 0.5 * posNoise * g();
    const lat = 48.85 + (y + ey) / 111195, lon = 2.35 + (x + ex) / (111195 * Math.cos((48.85 * Math.PI) / 180));
    fixes.push({ t, lat, lon, acc, speed: doppler ? Math.max(0, sp + dopNoise * g()) : null, truth: sp });
  }
  return fixes;
}

/** Erreurs (km/h) de la vitesse affichée par rapport à la vraie, après `warm` s. */
function errors(fixes, warm = 5) {
  const m = new SpeedMeter(), out = [];
  for (const f of fixes) {
    const r = m.push(f);
    if (f.t >= warm && r.kmh != null) out.push(Math.abs(r.kmh - f.truth * 3.6));
  }
  return out;
}
const p95 = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length * 0.95)];

test('vitesse Doppler : à 2 km/h près à pied, à vélo, en train (95 % des relevés)', () => {
  const cases = [
    ['marche', () => 1.35],                                   // 4,9 km/h
    ['vélo', () => 5.6],                                      // 20 km/h
    ['RER', (t) => Math.min(25, 0.8 * t)],                    // accélère jusqu'à 90 km/h
    ['métro aérien', (t) => { const c = t % 120; return Math.max(0, Math.min(14, 1.1 * c, 1.1 * (100 - c))); }], // arrêts en station (accélère et freine à 1,1 m/s²)
  ];
  for (const [name, v] of cases) {
    const e = errors(track({ v, duration: 300, seed: name.length * 7 }));
    assert.ok(e.length > 250, `${name} : vitesse affichée`);
    assert.ok(p95(e) <= 2, `${name} : erreur 95 % ${p95(e).toFixed(2)} km/h`);
  }
});

test('à bord d\'un train : position annoncée à ±50-150 m mais vitesse GPS affichée', () => {
  // caisse métallique : précision de position médiocre, vitesse Doppler toujours bonne
  for (const acc of [45, 80, 150]) {
    const fx = track({ v: (t) => Math.min(30, 0.6 * t), duration: 200, acc, posNoise: acc / 2, dopNoise: 0.35, seed: acc });
    const m = new SpeedMeter();
    let shown = 0, worst = 0;
    for (const f of fx) {
      const r = m.push(f);
      if (f.t < 5) continue;
      assert.notEqual(r.status, 'imprecise', `±${acc} m : « GPS trop imprécis » à t=${f.t}`);
      if (r.kmh != null) { shown++; worst = Math.max(worst, Math.abs(r.kmh - f.truth * 3.6)); }
    }
    assert.ok(shown > 180, `±${acc} m : vitesse affichée ${shown} fois`);
    assert.ok(worst <= 4, `±${acc} m : erreur max ${worst.toFixed(1)} km/h`);
  }
});

test('à l\'arrêt : 0 km/h malgré le bruit du GPS', () => {
  const m = new SpeedMeter();
  let last;
  for (const f of track({ v: () => 0, duration: 120, posNoise: 6, dopNoise: 0.3, seed: 3 })) last = m.push(f);
  assert.equal(last.kmh, 0);
});

test('sans vitesse Doppler : aucun chiffre (pas assez fiable), état « nodoppler »', () => {
  const m = new SpeedMeter();
  let r;
  for (const f of track({ v: () => 8, duration: 60, posNoise: 3, acc: 4, doppler: false, seed: 9 })) r = m.push(f);
  assert.equal(r.kmh, null);
  assert.equal(r.status, 'nodoppler');
});

test('états : imprécis (ordinateur sans GPS), signal perdu (métro souterrain), valeur aberrante', () => {
  const m = new SpeedMeter();
  let r;
  for (let t = 0; t < 10; t++) r = m.push({ t, lat: 48.85, lon: 2.35, acc: 300, speed: null });
  assert.equal(r.status, 'imprecise');
  const m2 = new SpeedMeter();
  for (const f of track({ v: () => 10, duration: 30, seed: 5 })) m2.push(f);
  assert.equal(m2.read(31).status, 'ok');
  assert.equal(m2.read(40).status, 'stale');
  assert.equal(m2.read(60).status, 'lost');
  assert.equal(m2.read(60).kmh, null);
  // une valeur Doppler aberrante isolée (pic à 200 km/h) n'apparaît pas
  const m3 = new SpeedMeter();
  const fx = track({ v: () => 1.4, duration: 60, seed: 6 });
  fx[40].speed = 55;
  let max = 0;
  for (const f of fx) { const x = m3.push(f); if (x.kmh != null && f.t > 5) max = Math.max(max, x.kmh); }
  assert.ok(max <= 8, `pic affiché : ${max} km/h`);
});

// ---- vitesse affichée même sans Doppler (estimate) ----

test('sans Doppler, positions GPS précises : vitesse d\'après les positions (≈), proche de la vraie', () => {
  const m = new SpeedMeter();
  let e;
  for (const f of track({ v: () => 20, duration: 60, posNoise: 6, acc: 10, doppler: false, seed: 11 })) { m.push(f); e = m.estimate(f.t); }
  assert.equal(e.src, 'pos');
  assert.ok(Math.abs(e.kmh - 72) <= 5, `${e.kmh} km/h au lieu de 72`);
  assert.ok(e.sigma < 9);
});

test('position Wi-Fi qui tremble (± 539 m) à l\'arrêt : pas de vitesse fantôme', () => {
  const m = new SpeedMeter();
  const g = rng(12);
  let e;
  for (let t = 0; t <= 60; t += 2) {
    m.push({ t, lat: 48.81 + (g() * 200) / 111195, lon: 2.33 + (g() * 200) / 73000, acc: 539, speed: null });
    e = m.estimate(t);
  }
  assert.equal(e.src, 'pos');
  assert.ok(e.kmh <= 15, `${e.kmh} km/h affichés à l'arrêt`);
});

test('iPhone à l\'arrêt : une seule position, rien de nouveau ensuite → 0 km/h', () => {
  const m = new SpeedMeter();
  m.push({ t: 0, lat: 48.85, lon: 2.35, acc: 539, speed: -1 });
  assert.equal(m.estimate(3).src, 'none');
  for (const t of [10, 40]) {
    const e = m.estimate(t);
    assert.equal(e.src, 'still');
    assert.equal(e.kmh, 0);
  }
});

test('à bord, positions trop imprécises : vitesse du train (temps réel) ; plus rien : dernière vitesse', () => {
  const m = new SpeedMeter();
  for (let t = 0; t <= 20; t += 2) m.push({ t, lat: 48.85, lon: 2.35 + t * 1e-4, acc: 900, speed: null });
  const e = m.estimate(20, 63.4);
  assert.equal(e.src, 'train');
  assert.equal(e.kmh, 63);
  // plus aucune position depuis longtemps, pas à bord : la dernière vitesse, grisée
  const l = m.estimate(200);
  assert.equal(l.src, 'last');
  assert.ok(l.stale);
});

test('le GPS (Doppler) reste prioritaire quand il est là', () => {
  const m = new SpeedMeter();
  let e;
  for (const f of track({ v: () => 15, duration: 30, seed: 13 })) { m.push(f); e = m.estimate(f.t, 99); }
  assert.equal(e.src, 'gps');
  assert.ok(Math.abs(e.kmh - 54) <= 3);
});
