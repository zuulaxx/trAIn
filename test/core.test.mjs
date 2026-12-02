import test from 'node:test';
import assert from 'node:assert/strict';
import { JourneySplitter, compactJourney, nextFetchDelay, dedupeJourneys } from '../src/core/siri.mjs';
import { Network } from '../public/js/network.js';
import { LiveState } from '../public/js/live.js';

const journey = (line, calls, id = 'SNCF:abc') => ({
  LineRef: { value: `STIF:Line::${line}:` },
  DatedVehicleJourneyRef: { value: id },
  DestinationName: [{ value: 'Terminus "Test" {x}' }],
  DirectionRef: { value: 'Aller' },
  EstimatedCalls: { EstimatedCall: calls },
});

test('le découpeur extrait les courses quel que soit le découpage du flux', () => {
  const doc = JSON.stringify({ Siri: { ServiceDelivery: { EstimatedTimetableDelivery: [{ EstimatedJourneyVersionFrame: [{ EstimatedVehicleJourney: [journey('C01371', []), journey('C01742', [])] }] }] } } });
  for (const size of [1, 7, 33, doc.length]) {
    const got = [];
    const sp = new JourneySplitter((t) => got.push(JSON.parse(t)));
    for (let i = 0; i < doc.length; i += size) sp.push(doc.slice(i, i + size));
    assert.equal(got.length, 2, `taille ${size}`);
    assert.equal(got[1].LineRef.value, 'STIF:Line::C01742:');
  }
});

test('compactage : tri par heure, filtrage des lignes, statuts', () => {
  const now = Date.parse('2026-12-01T08:00:00Z') / 1000;
  const c = compactJourney(journey('C01742', [
    { StopPointRef: { value: 'STIF:StopArea:SP:2:' }, ExpectedArrivalTime: '2026-12-01T08:05:00Z', DepartureStatus: 'DELAYED' },
    { StopPointRef: { value: 'STIF:StopArea:SP:1:' }, ExpectedDepartureTime: '2026-12-01T08:01:00Z', DeparturePlatformName: { value: '2B' } },
  ]), now);
  assert.equal(c[1], 'C01742');
  assert.deepEqual(c[5].map((x) => x[0]), ['SP:1', 'SP:2']);
  assert.equal(c[5][0][4], '2B');
  assert.equal(c[5][1][3], 1);
  assert.equal(compactJourney(journey('C99999', []), now), null);
});

test('calendrier des appels : calé sur la régénération du flux IDFM (toutes les 2 min)', () => {
  const ms = (iso) => Date.parse(iso);
  const s = (iso) => Date.parse(iso) / 1000;
  // Nuit : pause
  assert.equal(nextFetchDelay({ nowMs: ms('2026-12-01T02:00:00Z'), srcS: null }), 60_000);
  // Pas encore de données : tout de suite
  assert.equal(nextFetchDelay({ nowMs: ms('2026-12-01T11:00:30Z'), srcS: null }), 0);
  // Flux de 11:28:01 reçu à 11:28:25 : prochain appel à 11:30:17 (régénération + délai de publication)
  assert.equal(nextFetchDelay({ nowMs: ms('2026-12-01T11:28:25Z'), srcS: s('2026-12-01T11:28:01Z') }), 112_000);
  // Même flux renvoyé (pas encore régénéré) : nouvel essai 5 s plus tard, puis on espace
  assert.equal(nextFetchDelay({ nowMs: ms('2026-12-01T11:30:17Z'), srcS: s('2026-12-01T11:28:01Z'), same: 1 }), 5_000);
  assert.equal(nextFetchDelay({ nowMs: ms('2026-12-01T11:30:47Z'), srcS: s('2026-12-01T11:28:01Z'), same: 6 }), 60_000);
  // Erreurs : attente croissante, plafonnée à 2 min
  assert.equal(nextFetchDelay({ nowMs: ms('2026-12-01T11:30:00Z'), srcS: 0, errors: 1 }), 10_000);
  assert.equal(nextFetchDelay({ nowMs: ms('2026-12-01T11:30:00Z'), srcS: 0, errors: 9 }), 120_000);
  // Données très anciennes (serveur réveillé) : prochaine régénération, pas de rafale
  assert.equal(nextFetchDelay({ nowMs: ms('2026-12-01T11:31:00Z'), srcS: s('2026-12-01T11:00:01Z') }), 76_000);
  // Quota insuffisant : une régénération sur deux
  assert.equal(nextFetchDelay({ nowMs: ms('2026-12-01T11:28:25Z'), srcS: s('2026-12-01T11:28:01Z'), remaining: 250, resetS: 43_200 }), 232_000);
});

// Mini-réseau : 3 gares alignées
const net = new Network({
  lines: { L1: { id: 'L1', mode: 'rer', name: 'A', color: '#FF0000', text: '#FFFFFF', order: 0 } },
  stations: { A: { name: 'Alpha', lon: 2.30, lat: 48.85, lines: ['L1'] }, B: { name: 'Bravo', lon: 2.31, lat: 48.85, lines: ['L1'] }, C: { name: 'Charlie', lon: 2.32, lat: 48.85, lines: ['L1'] } },
  siri: { 'SP:A': 'A', 'SP:B': 'B', 'SP:C': 'C' },
  shapes: [],
  patterns: [{ line: 'L1', dir: 0, st: ['A', 'B', 'C'], sh: -1, off: null, run: [100, 100], n: 10, head: 'Charlie' }],
});

test('position interpolée entre deux gares, à quai pendant l\'arrêt', () => {
  const live = new LiveState(net);
  const t = 1_000_000;
  live.ingest({ t, src: t, j: [['SNCF:1', 'L1', 'Charlie', 'X', 'A', [['SP:A', 0, 30, 0, '', null, null], ['SP:B', 130, 150, 0, '', null, null], ['SP:C', 250, 250, 0, '', null, null]]]] });
  const j = live.journeys.get('SNCF:1');
  assert.equal(live.state(j, t + 10).kind, 'station');
  const mid = live.state(j, t + 80);
  assert.equal(mid.kind, 'moving');
  assert.ok(Math.abs(mid.lon - 2.305) < 0.0005, `lon ${mid.lon}`);
  assert.equal(live.state(j, t + 140).st, 'B');
});

test('un train retardé ne recule pas', () => {
  const live = new LiveState(net);
  const t = 1_000_000;
  live.ingest({ t, src: t, j: [['SNCF:1', 'L1', 'Charlie', '', 'A', [['SP:A', 0, 0, 0, '', null, null], ['SP:B', 100, 100, 0, '', null, null]]]] });
  const a = live.state(live.journeys.get('SNCF:1'), t + 60);
  // nouvelle donnée : l'arrivée en B est repoussée de 30 s
  live.ingest({ t: t + 60, src: t + 60, j: [['SNCF:1', 'L1', 'Charlie', '', 'A', [['SP:A', -60, -60, 0, '', null, null], ['SP:B', 70, 70, 0, '', null, null]]]] });
  const b = live.state(live.journeys.get('SNCF:1'), t + 61);
  assert.ok(b.lon >= a.lon - 1e-9, 'le train a reculé');
});

test('métro : la rame s\'arrête en station même si IDFM ne donne qu\'une heure de passage', () => {
  const live = new LiveState(net);
  const t = 1_000_000;
  // données RATP : arrivée = départ (aucune durée d'arrêt)
  live.ingest({ t, src: t, j: [['RATP:1', 'L1', 'Charlie', '', 'A', [['SP:B', 100, 100, 0, '', null, null], ['SP:C', 230, 230, 0, '', null, null]]]] });
  const j = [...live.journeys.values()][0];
  for (const dt of [90, 100, 120]) assert.equal(live.state(j, t + dt).kind, 'station', `à quai à t+${dt}`);
  assert.equal(live.state(j, t + 160).kind, 'moving');
  // la gare est toujours proposée tant que la rame est à quai, même après l'heure annoncée
  const dep = live.departures(['B'], t + 115).get('L1');
  assert.ok(dep && [...dep.values()][0][0].atPlatform, 'rame à quai listée');
});

test('deux trains ne se superposent pas : le suivant est retenu derrière', () => {
  const live = new LiveState(net);
  const t = 1_000_000;
  live.ingest({ t, src: t, j: [
    ['SNCF:1', 'L1', 'Charlie', '', 'A', [['SP:A', -200, -150, 0, '', null, null], ['SP:B', 50, 140, 0, '', null, null], ['SP:C', 250, 250, 0, '', null, null]]],
    // données incohérentes : le second train arriverait en B pendant que le premier y est encore
    ['SNCF:2', 'L1', 'Charlie', '', 'A', [['SP:A', 0, 10, 0, '', null, null], ['SP:B', 110, 170, 0, '', null, null], ['SP:C', 300, 300, 0, '', null, null]]],
  ] });
  const pos = live.positions(t + 100);
  const a = pos.find((x) => x.j.id === 'SNCF:1').s, b = pos.find((x) => x.j.id === 'SNCF:2').s;
  assert.equal(a.st, 'B');
  assert.ok(b.queued, 'le second train attend');
  assert.ok(Math.abs(a.lon - b.lon) * 111320 * Math.cos(48.85 * Math.PI / 180) >= 239, 'espacement minimal');
});

test('recherche insensible aux accents et lignes', () => {
  assert.equal(net.search('charlie')[0].id, 'C');
  assert.equal(net.search('RER A')[0].id, 'L1');
});

test('rame 3D : ses voitures suivent la voie des tronçons voisins et restent à quai au terminus', async () => {
  const { Path, trackAround } = await import('../public/js/network.js');
  const { clampHead } = await import('../public/js/tracks.js');
  // deux tronçons en équerre : A (0,0) → B (0,0.01) → C (0.01,0.01)
  const ab = new Path([[2, 48], [2, 48.01]]), bc = new Path([[2, 48.01], [2.01, 48.01]]);
  const t = trackAround([ab, bc], bc, new Map());
  assert.ok(Math.abs(t.off - ab.length) < 1, 'le tronçon en cours commence après le précédent');
  // une voiture 300 m derrière une rame à quai en B se trouve sur le tronçon A→B, pas dans le vide
  const p = t.path.at(t.off - 300);
  assert.ok(Math.abs(p.lon - 2) < 1e-6 && p.lat < 48.01, 'voiture sur la voie précédente');
  // au terminus (fin de voie), la tête ne dépasse pas le bout de la voie
  assert.equal(clampHead(bc, bc.length + 120, 200), bc.length);
  assert.equal(clampHead(bc, 50, 200), 200, 'au départ du terminus, la queue reste sur la voie');
});

test('doublons IDFM : la course suivie est gardée, la copie figée « _PRD » retirée', () => {
  const calls = [['SP:A', -60, -30, 0, '', -60, -30, 0]];
  const live = ['SNCF:66324972-8ad6', 'C01729', 'Villiers', 'TOTO', 'A', calls, -40];
  const frozen = ['SNCF_MAGENTA_PRD:66324972-8ad6', 'C01729', 'Villiers', 'TOTO', 'A', calls, -51600];
  const other = ['SNCF:aaaa', 'C01729', 'Tournan', 'TATA', 'A', calls, -51600];
  const metro = ['RATP-SIV:1.R.C01371', 'C01371', 'La Défense', '', 'R', calls, -10];
  for (const order of [[frozen, live, other, metro], [live, frozen, other, metro]]) {
    const { list, dup } = dedupeJourneys(order);
    assert.equal(dup, 1);
    assert.equal(list.length, 3);
    assert.ok(list.includes(live) && !list.includes(frozen) && list.includes(other) && list.includes(metro));
  }
  // même identifiant sur deux lignes différentes : pas un doublon
  assert.equal(dedupeJourneys([live, ['SNCF:66324972-8ad6', 'C01742', 'x', '', 'A', calls, -40]]).dup, 0);
});
