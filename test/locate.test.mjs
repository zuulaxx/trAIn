import test from 'node:test';
import assert from 'node:assert/strict';
import { project, BoardDetector, dist } from '../public/js/locate.js';

// Voie rectiligne vers l'est, 5 km, à Paris
const LAT = 48.85, LON0 = 2.30;
const M_LON = 111320 * Math.cos(LAT * Math.PI / 180);
const at = (x, y = 0) => [LON0 + x / M_LON, LAT + y / 111320];
const pts = Array.from({ length: 51 }, (_, i) => at(i * 100));
const cum = pts.map((_, i) => i * 100);
const path = { pts, cum };
// Voie parallèle à 300 m (autre ligne)
const other = { pts: pts.map(([lon, lat]) => [lon, lat + 300 / 111320]), cum };

test('projection sur un tracé', () => {
  const pr = project(path, at(1234, 20));
  assert.ok(Math.abs(pr.along - 1234) < 1);
  assert.ok(Math.abs(pr.off - 20) < 1);
  assert.ok(Math.abs(pr.bearing - 90) < 1);
  assert.ok(Math.abs(dist(at(0), at(1000)) - 1000) < 1);
});

/** Simule un trajet : l'utilisateur roule à v m/s ; trains A (le sien), B (même voie, 1,2 km devant), C (autre ligne). */
function ride(det, { v = 15, from = 0, t0 = 0, n = 20, user = (t) => at(from + v * t, 8), trains }) {
  const events = [];
  for (let i = 0; i < n; i++) {
    const t = t0 + i * 3;
    const [lon, lat] = user(t - t0);
    const e = det.update({ t, lon, lat, acc: 15, speed: v, heading: 90 }, trains(t - t0));
    if (e) events.push({ ...e, t });
  }
  return events;
}

test('détecte le train à bord (et pas celui de devant ni celui de l\'autre ligne)', () => {
  const det = new BoardDetector();
  const ev = ride(det, {
    trains: (t) => [
      { key: 'A', path, vAlong: 15 * t + 200, radius: 300 }, // estimation décalée de 200 m
      { key: 'B', path, vAlong: 15 * t + 1400, radius: 300 },
      { key: 'C', path: other, vAlong: 15 * t, radius: 300 },
    ],
  });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].type, 'board');
  assert.equal(ev[0].key, 'A');
  assert.ok(ev[0].t >= 12 && ev[0].t <= 20);
});

test('quelqu\'un qui attend sur le quai n\'est pas à bord', () => {
  const det = new BoardDetector();
  const ev = ride(det, { user: () => at(500, 8), trains: () => [{ key: 'A', path, vAlong: 500, radius: 100 }] });
  assert.equal(ev.length, 0);
});

test('sens contraire : pas de détection', () => {
  const det = new BoardDetector();
  const back = { pts: [...pts].reverse(), cum };
  const ev = ride(det, { trains: (t) => [{ key: 'R', path: back, vAlong: 5000 - 15 * t, radius: 300 }] });
  assert.equal(ev.length, 0);
});

test('descente du train puis correspondance', () => {
  const det = new BoardDetector();
  ride(det, { trains: (t) => [{ key: 'A', path, vAlong: 15 * t, radius: 300 }] });
  assert.equal(det.aboard?.key, 'A');
  // l'utilisateur s'arrête (quai) pendant que le train repart
  const ev = ride(det, { t0: 60, n: 12, user: () => at(900, 8), trains: (t) => [{ key: 'A', path, vAlong: 900 + 20 * t + 100, radius: 100 }] });
  assert.deepEqual(ev.map((e) => e.type), ['leave']);
  assert.equal(det.aboard, null);
  // monte dans un autre train, sur l'autre ligne
  const ev2 = ride(det, { t0: 120, user: (t) => [at(900 + 15 * t)[0], LAT + 300 / 111320], trains: (t) => [{ key: 'C', path: other, vAlong: 900 + 15 * t, radius: 300 }] });
  assert.equal(ev2[0]?.key, 'C');
});

test('sans GPS (souterrain) on reste à bord', () => {
  const det = new BoardDetector();
  ride(det, { trains: (t) => [{ key: 'A', path, vAlong: 15 * t, radius: 300 }] });
  // positions très imprécises (réseau mobile dans un tunnel) : ignorées
  for (let i = 0; i < 20; i++) det.update({ t: 100 + i * 3, lon: at(3000)[0], lat: LAT + 0.01, acc: 900 }, [{ key: 'A', path, vAlong: 1500, radius: 300 }]);
  assert.equal(det.aboard?.key, 'A');
});

test('« je ne suis plus à bord » : le train n\'est plus proposé', () => {
  const det = new BoardDetector();
  const trains = (t) => [{ key: 'A', path, vAlong: 15 * t, radius: 300 }];
  ride(det, { trains });
  assert.equal(det.aboard?.key, 'A');
  det.dismiss('A');
  const ev = ride(det, { t0: 60, from: 900, trains: (t) => [{ key: 'A', path, vAlong: 900 + 15 * t, radius: 300 }] });
  assert.equal(ev.length, 0);
  det.rename('A', 'A2');
  assert.equal(det.aboard, null);
});

test('aucun train ne colle à l\'horaire : le plus proche sur la voie et dans le sens est retenu (recalé)', () => {
  const det = new BoardDetector();
  const ev = ride(det, {
    n: 30,
    trains: (t) => [
      { key: 'L', path, vAlong: 15 * t + 1800, radius: 300 },  // estimation 1,8 km trop loin
      { key: 'F', path, vAlong: 15 * t + 3500, radius: 300 },  // le suivant, plus loin
      { key: 'R', path: { pts: [...pts].reverse(), cum }, vAlong: 1000, radius: 300 }, // sens inverse
    ],
  });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].key, 'L');
  assert.equal(ev[0].loose, true);
  assert.ok(Math.abs(ev[0].gap - 1800) < 60);
});

test('voiture qui longe la voie à distance (80 m) : pas de détection lâche', () => {
  const det = new BoardDetector();
  const ev = ride(det, { n: 30, user: (t) => at(15 * t, 80), trains: (t) => [{ key: 'L', path, vAlong: 15 * t + 1800, radius: 300 }] });
  assert.equal(ev.length, 0);
});

test('train recalé : on reste à bord tant que l\'écart reste le même, descente détectée ensuite', () => {
  const det = new BoardDetector();
  ride(det, { n: 30, trains: (t) => [{ key: 'L', path, vAlong: 15 * t + 1800, radius: 300 }] });
  assert.equal(det.aboard?.key, 'L');
  // l'utilisateur continue avec le train (même écart) : toujours à bord
  const ev = ride(det, { t0: 90, from: 1350, n: 15, trains: (t) => [{ key: 'L', path, vAlong: 1350 + 15 * t + 1800, radius: 300 }] });
  assert.equal(ev.length, 0);
  assert.equal(det.aboard?.key, 'L');
  // il descend, le train repart
  const ev2 = ride(det, { t0: 140, n: 15, user: () => at(2100, 8), trains: (t) => [{ key: 'L', path, vAlong: 2100 + 1800 + 20 * t, radius: 100 }] });
  assert.deepEqual(ev2.map((e) => e.type), ['leave']);
});

test('deux trains collent (horaires décalés) : le doute est signalé', () => {
  const det = new BoardDetector();
  ride(det, { trains: (t) => [
    { key: 'A', path, vAlong: 15 * t + 150, radius: 400 },  // estimé 150 m devant
    { key: 'B', path, vAlong: 15 * t - 450, radius: 400 },  // estimé 450 m derrière
  ] });
  assert.equal(det.aboard?.key, 'A');
  const alts = det.alternatives();
  assert.deepEqual(alts.map((a) => a.key), ['B']);
  assert.ok(alts[0].sg > 0); // B est estimé derrière l'utilisateur
});
