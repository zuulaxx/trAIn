import test from 'node:test';
import assert from 'node:assert/strict';
import { Network, deepRuns } from '../public/js/network.js';

function encodePolyline(pts) {
  let out = '', plat = 0, plon = 0;
  const enc = (v) => {
    v = v < 0 ? ~(v << 1) : v << 1;
    let s = '';
    while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; }
    return s + String.fromCharCode(v + 63);
  };
  for (const [lon, lat] of pts) {
    const la = Math.round(lat * 1e5), lo = Math.round(lon * 1e5);
    out += enc(la - plat) + enc(lo - plon);
    plat = la; plon = lo;
  }
  return out;
}

// Une ligne qui franchit une vallée sur un viaduc (sommets 1 à 3, à 8 m), puis passe sous
// une colline en tunnel (sommets 5 à 6, à −15 m).
const PTS = [[2.30, 48.85], [2.31, 48.85], [2.32, 48.85], [2.33, 48.85], [2.34, 48.85], [2.35, 48.85], [2.36, 48.85], [2.37, 48.85]];
const Z = [0, 8, 8, 8, 0, -15, -15, 0];
// sol : 50 m, vallée à 30 m au milieu du viaduc, colline à 90 m au-dessus du tunnel
const GROUND = (lon) => (Math.abs(lon - 2.32) < 0.006 ? 30 : Math.abs(lon - 2.355) < 0.008 ? 90 : 50);

function makeNet() {
  return new Network({
    lines: { L1: { id: 'L1', mode: 'metro', name: '6', color: '#6ECA97', text: '#000000', order: 0 } },
    stations: { A: { name: 'Alpha', lon: 2.30, lat: 48.85, lines: ['L1'] }, B: { name: 'Bravo', lon: 2.37, lat: 48.85, lines: ['L1'] } },
    siri: {},
    shapes: [encodePolyline(PTS)],
    patterns: [{ line: 'L1', dir: 0, st: ['A', 'B'], sh: 0, off: null, run: [300], n: 10, head: 'Bravo' }],
    ref: { L1: [0] },
    elev: { 0: Z.map((v) => v * 2) },
  });
}

test('portions hors sol : un sommet au sol de part et d\'autre', () => {
  assert.deepEqual(deepRuns(PTS, Z), [[0, 1, 2, 3, 4], [4, 5, 6, 7]]);
});

test('relief : sans relief chargé, tout reste au niveau 0', () => {
  const net = makeNet();
  assert.equal(net.groundOf(net.shape(0).pts, Z), null);
  assert.deepEqual(net.trackPoint('L1', 2.32, 48.85), { z: 8, base: 0, ground: 0 });
});

test('relief : un viaduc reste à niveau au-dessus d\'une vallée, piliers jusqu\'au fond', () => {
  const net = makeNet();
  net.setGround((lon) => GROUND(lon));
  const { G, B } = net.groundOf(net.shape(0).pts, Z);
  assert.equal(G[2], 30, 'sol au fond de la vallée');
  // tablier : droite entre les deux culées (50 m), pas dans le creux de la vallée
  assert.ok(Math.abs(B[2] - 50) < 0.5, `base du viaduc ${B[2]}`);
  const tp = net.trackPoint('L1', 2.32, 48.85);
  assert.ok(Math.abs(tp.base + tp.z - 58) < 0.5, `voie à ${tp.base + tp.z} m`);
  assert.equal(tp.ground, 30);
});

test('relief : un tunnel passe sous la colline, à sa profondeur sous le sol', () => {
  const net = makeNet();
  net.setGround((lon) => GROUND(lon));
  const tp = net.trackPoint('L1', 2.355, 48.85);
  assert.equal(tp.z, -15);
  assert.equal(tp.base, 90, 'base : le sol de la colline');
  assert.ok(tp.base + tp.z < tp.ground, 'la voie est sous le sol');
});

test('relief : au sol, la rame suit le relief exact de la carte (comme le tracé posé dessus)', () => {
  // ligne entièrement au sol : entre deux sommets, la base n'est pas interpolée, c'est le
  // sol à cet endroit (relief vallonné entre deux sommets éloignés)
  const n = makeNet();
  n.data.elev = {};
  n.setGround((lon) => 40 + Math.sin(lon * 500) * 5);
  const tp = n.trackPoint('L1', 2.3037, 48.85);
  assert.equal(tp.base, 40 + Math.sin(2.3037 * 500) * 5);
  assert.equal(tp.z, 0);
});

test('relief : nouvelles tuiles chargées, les bases sont recalculées', () => {
  const net = makeNet();
  let h = 10;
  net.setGround(() => h);
  assert.equal(net.groundOf(net.shape(0).pts, Z).G[0], 10);
  h = 20;
  assert.equal(net.groundOf(net.shape(0).pts, Z).G[0], 10, 'en cache tant que le relief n\'a pas changé');
  net.groundChanged();
  assert.equal(net.groundOf(net.shape(0).pts, Z).G[0], 20);
});
