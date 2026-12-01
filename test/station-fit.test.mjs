import test from 'node:test';
import assert from 'node:assert/strict';
import { fit } from '../public/js/station-fit.js';

// station RER de 300 m (s de 0 à 300), dimensions élargies (uw = 4,8 : zoom 16)
const uw = 4.8, vz = uw * 0.85;
const d = { m0: 16, m1: 45, mw: 46.5, vault: 8, h: 0.92 };
const along = (line, lat, dz, par = true) => Array.from({ length: 31 }, (_, i) => ({ s: i * 10, lat, dz, par, line }));

test('seule : forme complète', () => {
  const r = fit([], 0, 300, d, -20, uw, vz);
  assert.deepEqual(r.merged, []);
  assert.equal(r.side[1].mw, d.mw);
  assert.equal(r.side[-1].mw, d.mw);
  assert.equal(r.vault, d.vault);
});

test('voies communes (RER B et D) : réunies', () => {
  const r = fit(along('D', 0.5, 0), 0, 300, d, -20, uw, vz);
  assert.deepEqual(r.merged, ['D']);
});

test('ligne voisine très proche : une seule salle qui englobe ses voies', () => {
  const r = fit(along('A', 22, 0), 0, 300, d, -20, uw, vz);
  assert.deepEqual(r.merged, ['A']);
  assert.ok(r.side[1].m0 >= 22 + d.m0 - 0.01); // la salle s'élargit côté A
  assert.equal(r.side[-1].m0, d.m0);
});

test('ligne parallèle plus loin : la station s\'arrête à mi-distance', () => {
  const r = fit(along('E', -70, 0), 0, 300, d, -20, uw, vz);
  assert.deepEqual(r.merged, []);
  assert.ok(Math.abs(r.side[-1].mw - 35) < 0.01);
  assert.ok(r.side[-1].limited);
  assert.equal(r.side[1].mw, d.mw);
});

test('ligne parallèle à un autre niveau : pas de limite latérale', () => {
  const r = fit(along('M', 40, -14), 0, 300, d, -20, uw, vz);
  assert.equal(r.side[1].mw, d.mw);
});

test('ligne qui passe au-dessus : voûte abaissée ; sol proche : voûte limitée', () => {
  const cross = Array.from({ length: 20 }, (_, i) => ({ s: 150, lat: -90 + i * 9, dz: 6, par: false, line: '4' }));
  const r = fit(cross, 0, 300, d, -20, uw, vz);
  assert.ok(Math.abs(r.vault - (6 * 0.85 - 1)) < 1e-9);
  const shallow = fit([], 0, 300, d, -7, uw, vz);
  assert.ok(shallow.vault < 7 * 0.85);
});
