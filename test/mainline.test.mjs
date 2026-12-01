import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSiri, prepareTimetable, buildPayload, serviceOrigin, parisDate } from '../src/core/sncf.mjs';
import { Mainline, motion, brandOf, stockOf } from '../public/js/mainline.js';

const call = (kind, uic, name, f) => `<${kind}Call><StopPointRef>FR:ScheduledStopPoint::${uic}</StopPointRef><StopPointName>${name}</StopPointName>${f}</${kind}Call>`;
const siri = (journeys) => `<?xml version="1.0"?><Siri><ServiceDelivery><ResponseTimestamp>2026-12-01T12:00:00Z</ResponseTimestamp><EstimatedTimetableDelivery>${journeys.join('')}</EstimatedTimetableDelivery></ServiceDelivery></Siri>`;
const evj = (num, cat, calls, extra = '') => `<EstimatedVehicleJourney><RecordedAtTime>2026-12-01T11:58:00Z</RecordedAtTime><FramedVehicleJourneyRef><DataFrameRef>2026-12-01</DataFrameRef></FramedVehicleJourneyRef><ProductCategoryRef>FR:TypeOfProductCategory::${cat}::</ProductCategoryRef>${extra}<TrainNumbers><TrainNumberRef>${num}</TrainNumberRef></TrainNumbers><EstimatedCalls>${calls.join('')}</EstimatedCalls></EstimatedVehicleJourney>`;

// Horaires théoriques : un TGV Paris Gare de Lyon → Dijon → Lyon, une rame couplée
// jusqu'à Dijon, et un TER sans rapport avec Paris (ignoré par le flux)
const H = (h, m = 0) => h * 3600 + m * 60;
const raw = {
  generated: '2026-12-01', start: '2026-11-30', days: 10,
  routes: [['', 'Paris - Lyon TGV', ''], ['P25', 'Paris Bercy - Avallon', '006600']],
  trips: [
    ['6601', 'inoui', 0, [['87686006', H(13), H(13)], ['87713040', H(14, 35), H(14, 40)], ['87723197', H(16), H(16)]], Buffer.from([0b11111111, 0b11]).toString('base64')],
    ['6651', 'inoui', 0, [['87686006', H(13), H(13)], ['87713040', H(14, 35), H(14, 35)]], Buffer.from([0b11111111, 0b11]).toString('base64')],
    ['891151', 'ter', 1, [['87686667', H(18, 27), H(18, 27)], ['87683003', H(19, 30), H(19, 32)]], Buffer.from([0b00000010, 0]).toString('base64')],
  ],
};

test('SIRI Lite SNCF : retards, voies, suppressions, trains de Paris uniquement', () => {
  const xml = siri([
    evj('6601', 'highSpeedRail', [
      call('Estimated', '87686006', 'Paris - Gare de Lyon', '<AimedDepartureTime>2026-12-01T14:00:00+01:00</AimedDepartureTime><ExpectedDepartureTime>2026-12-01T14:10:00+01:00</ExpectedDepartureTime><DeparturePlatformName>11</DeparturePlatformName>'),
      call('Estimated', '87713040', 'Dijon', '<AimedArrivalTime>2026-12-01T15:35:00+01:00</AimedArrivalTime><ExpectedArrivalTime>2026-12-01T15:45:00+01:00</ExpectedArrivalTime><Cancellation>true</Cancellation>'),
    ]),
    evj('81418', 'regionalRail', [call('Estimated', '87213470', 'Wissembourg', '<AimedDepartureTime>2026-12-01T13:33:00+01:00</AimedDepartureTime>')]),
  ]);
  const rt = parseSiri(xml);
  assert.equal(rt.src, Date.parse('2026-12-01T12:00:00Z') / 1000);
  assert.equal(rt.journeys.length, 1, 'seuls les trains desservant Paris sont gardés');
  const j = rt.journeys[0];
  assert.equal(j.num, '6601');
  assert.equal(j.cat, 'inoui');
  assert.equal(j.calls[0].qD, '11');
  assert.equal(j.calls[0].eD - j.calls[0].aD, 600);
  assert.equal(j.calls[1].x, true);
  assert.equal(j.cancelled, false);
});

test('heures GTFS : origine de la journée de service à l\'heure de Paris', () => {
  assert.equal(serviceOrigin('2026-12-01'), Date.parse('2026-11-30T23:00:00Z') / 1000); // hiver : UTC+1
  assert.equal(serviceOrigin('2026-07-01'), Date.parse('2026-06-30T22:00:00Z') / 1000); // été : UTC+2
  assert.equal(parisDate(Date.parse('2026-12-01T23:30:00Z')), '2026-12-02');
});

test('fusion horaires + temps réel, rames couplées repérées', () => {
  const tt = prepareTimetable(raw);
  const rt = parseSiri(siri([evj('6601', 'highSpeedRail', [
    call('Estimated', '87686006', 'Paris', '<AimedDepartureTime>2026-12-01T13:00:00+01:00</AimedDepartureTime><ExpectedDepartureTime>2026-12-01T13:05:00+01:00</ExpectedDepartureTime><DeparturePlatformName>15</DeparturePlatformName>'),
  ])]));
  const now = Date.parse('2026-12-01T11:50:00Z') / 1000; // 12:50 à Paris
  const p = buildPayload(tt, rt, now);
  const ids = p.trains.map((x) => x[0]);
  assert.deepEqual(ids.sort(), ['2026-12-01-6601', '2026-12-01-6651'], 'le TER ne circule pas ce jour-là');
  const t6601 = p.trains.find((x) => x[1] === '6601');
  const [uic, aA, aD, eA, eD, qA, qD] = t6601[4][0];
  assert.equal(uic, '87686006');
  assert.equal(p.t + aD, Date.parse('2026-12-01T12:00:00Z') / 1000);
  assert.equal(eD - aD, 300);
  assert.equal(qD, '15');
  assert.equal(t6601[5] & 2, 2, 'temps réel reçu');
  assert.deepEqual(t6601[7], ['2026-12-01-6651'], 'unité multiple');
});

test('grandes lignes : position, arrêt en gare, rames couplées dessinées une fois', () => {
  const geo = {
    stations: { 87686006: ['Paris Gare de Lyon', 2.37, 48.84, 1], 87713040: ['Dijon', 5.03, 47.32, 0], 87723197: ['Lyon Part Dieu', 4.86, 45.76, 0] },
    chains: [], lgv: [], segs: {},
  };
  const gl = new Mainline(geo);
  const t = 1000000;
  const st = (uic, a, d, q = '') => [uic, a, d, null, null, '', q, 0];
  gl.ingest({
    t, src: t, routes: { 0: ['', 'Paris - Lyon TGV', ''] },
    trains: [
      ['A', '6601', 'inoui', 0, [st('87686006', 0, 0, '11'), st('87713040', 5700, 6000), st('87723197', 10800, 10800)], 2, 0, ['B']],
      ['B', '6651', 'inoui', 0, [st('87686006', 0, 0, '11'), st('87713040', 5700, 5700)], 2, 0, ['A']],
    ],
  });
  const A = gl.trains.get('A');
  // à quai à Paris 10 min avant le départ, voie connue
  assert.equal(gl.state(A, t - 600).kind, 'station');
  assert.equal(gl.state(A, t - 3600), null, 'pas affiché une heure avant');
  // en marche à mi-parcours, à quai à Dijon pendant l'arrêt
  const mid = gl.state(A, t + 2850);
  assert.equal(mid.kind, 'moving');
  assert.ok(mid.lon > 2.37 && mid.lon < 5.03);
  assert.equal(gl.state(A, t + 5800).kind, 'station');
  // couplés jusqu'à Dijon : une seule maquette, 2 rames
  const list = gl.positions(t + 2000);
  assert.equal(list.length, 1);
  assert.equal(list[0].units, 2);
  assert.equal(list[0].tr.id, 'A', 'la rame qui va le plus loin porte le train');
  // après Dijon, le 6601 continue seul
  const after = gl.positions(t + 7000);
  assert.equal(after.length, 1);
  assert.equal(after[0].units, 1);
  // tableau des départs de Paris
  const dep = gl.board('87686006', t - 600, 'dep');
  assert.equal(dep.length, 2);
  assert.equal(dep[0].quai, '11');
});

test('marche : accélération, croisière, freinage', () => {
  assert.equal(motion(0, 600, 120), 0);
  assert.equal(motion(600, 600, 120), 1);
  assert.ok(Math.abs(motion(300, 600, 120) - 0.5) < 1e-9);
  assert.ok(motion(60, 600, 120) < 60 / 600, 'démarrage plus lent qu\'à vitesse constante');
});

test('marque régionale et matériel habituel', () => {
  const tr = (cat, num, stops, route) => ({ cat, num, stops: stops.map((st) => ({ st })), route });
  const mobigo = tr('ter', '891151', ['87686667', '87683003'], ['P25', 'Paris Bercy - Avallon']);
  mobigo.brand = brandOf(mobigo);
  assert.equal(mobigo.brand, 'mobigo');
  assert.equal(stockOf(mobigo), 'regiolis');
  const hdf = tr('ter', '847001', ['87271007', '87313874'], ['K10', 'Paris Nord - Amiens']);
  hdf.brand = brandOf(hdf);
  assert.equal(hdf.brand, 'hdf');
  assert.equal(stockOf(tr('ouigo', '4741', [], null)), 'ouigoTc');
  assert.equal(stockOf(tr('ouigo', '7801', [], null)), 'ouigo');
});
