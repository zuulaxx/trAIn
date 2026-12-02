import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, headway, headwayTxt, topDests } from '../public/js/stats.js';

const modeOf = (l) => ({ M1: 'metro', A: 'rer', H: 'train' })[l];
const tr = (id, line, extra = {}, s = {}) => ({ j: { id, line, dir: 0, dest: 'X', ...extra }, s: { kind: 'moving', to: 'st2', delay: 0, ...s } });

test('comptage par mode, par ligne et ponctualité', () => {
  const idf = [
    tr('m1', 'M1', { virtual: true }, { kind: 'station', st: 'st1' }),
    tr('m2', 'M1', { virtual: true, dir: 1, dest: 'Y' }),
    tr('a1', 'A', {}, { delay: 300 }),
    tr('a2', 'A', {}, { stopped: true }),
    tr('a3', 'A', { dest: 'Z' }),
    tr('h1', 'H'),
    tr('t1', 'T4'), // ligne inconnue : ignorée
  ];
  const gl = [
    { tr: { cat: 'inoui' }, s: { delay: 0 } },
    { tr: { cat: 'ouigo' }, s: { delay: 600 } },
    { tr: { cat: 'ter' }, s: { delay: 0 } },
  ];
  const st = summarize(idf, gl, modeOf);
  assert.deepEqual(st.modes, { metro: 2, rer: 3, train: 1, gl: 3 });
  assert.equal(st.total, 9);
  // le métro (sans horaire théorique) n'entre pas dans la ponctualité
  assert.deepEqual(st.timed, { n: 4, late: 1, stopped: 1 });
  assert.equal(st.gl.late, 1);
  assert.equal(st.gl.cats.tgv, 2);
  assert.equal(st.gl.cats.ter, 1);
  const A = st.lines.get('A');
  assert.equal(A.n, 3);
  assert.equal(A.late, 1);
  assert.equal(A.stopped, 1);
  assert.deepEqual(topDests(A.dests), ['X', 'Z']);
  const M = st.lines.get('M1');
  assert.equal(M.timed, 0);
  assert.equal(M.at.get('st1'), 1);
  assert.equal(M.next.get('st2'), 1);
  assert.equal(M.dests.get('Y'), 1);
});

test('fréquence d\'après les prochains passages', () => {
  const now = 1000;
  assert.equal(headway([now + 60], now), null); // un seul passage
  assert.equal(headway([now + 60, now + 90], now), null); // deux passages à 30 s : doublon probable
  assert.equal(headway([now + 60, now + 300], now), 4);
  assert.equal(headway([now + 120, now + 300, now + 480], now), 3);
  // passages trop anciens ou au-delà d'une heure ignorés
  assert.equal(headway([now - 600, now + 240, now + 480, now + 9000], now), 4);
  assert.equal(headwayTxt(3), 'toutes les 3 min');
  assert.equal(headwayTxt(1.2), 'toutes les 1 à 2 min');
  assert.equal(headwayTxt(null), '');
});
