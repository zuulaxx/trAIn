import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSiri, prepareTimetable, buildPayload, serviceOrigin, parisDate } from '../src/core/sncf.mjs';
import { Mainline, motion, brandOf, stockOf, coherentTimes, dejog, joinVoie } from '../public/js/mainline.js';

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

// ---------------------------------------------------------------- messages, rame réutilisée, terminus modifié
import { parseSituations, RealtimeMemory, previousTrip } from '../src/core/sncf.mjs';
import { classifyMessage } from '../public/js/mainline.js';

const situation = (nums, summary, desc, start = '2026-12-01T10:00:00+01:00', end = '2026-12-01T20:00:00+01:00') => `<PtSituationElement><SituationNumber>S${nums[0]}</SituationNumber><ValidityPeriod><StartTime>${start}</StartTime><EndTime>${end}</EndTime></ValidityPeriod><Severity>slight</Severity><ScopeType>vehicleJourney</ScopeType><Summary xml:lang="DE">Verspätung</Summary><Summary xml:lang="FR">${summary}</Summary><Description xml:lang="FR">${desc}</Description><Affects><VehicleJourneys>${nums.map((n) => `<AffectedVehicleJourney><TrainNumbers><TrainNumberRef>${n}</TrainNumberRef></TrainNumbers></AffectedVehicleJourney>`).join('')}</VehicleJourneys></Affects></PtSituationElement>`;

test('messages SNCF : motif en français, sans répéter le titre', () => {
  const sx = parseSituations(`<Siri><Situations>${situation(['12105', '2365'], 'Votre train est retardé.', 'Votre train est retardé. Cause : le conducteur a dû ralentir pour garantir la distance de sécurité entre les trains à CHAMPAGNE-ARDENNE-TGV.')}</Situations></Siri>`);
  assert.equal(sx.length, 1);
  assert.deepEqual(sx[0].nums, ['12105', '2365'], 'rames couplées : un message pour les deux');
  assert.match(sx[0].desc, /^Cause : le conducteur/);
  const c = classifyMessage(sx[0].summary, sx[0].desc);
  assert.equal(c.cause, true);
  assert.match(c.reason, /^le conducteur a dû ralentir/);
  assert.equal(classifyMessage('Voitures hors quai', 'Les voitures 1 à 3 ne sont pas à quai à Sens.').cause, false);
  assert.equal(classifyMessage('Info', 'Présence de personnes sur les voies.').cause, true);
});

test('rame réutilisée : trajet précédent probable, mémoire du temps réel, message d\'un autre train ignoré', () => {
  const H = (h, m = 0) => serviceOrigin('2026-12-01') + h * 3600 + m * 60;
  const raw2 = {
    generated: '2026-12-01', start: '2026-11-30', days: 10, routes: [['', 'TGV', '']],
    trips: [
      // aller Nice → Paris (arrivé en retard) puis retour Paris → Marseille avec la même rame
      ['7858', 'ouigo', 0, [['87756056', H(5, 55) - serviceOrigin('2026-12-01'), H(5, 55) - serviceOrigin('2026-12-01')], ['87686006', H(11, 50) - serviceOrigin('2026-12-01'), H(11, 50) - serviceOrigin('2026-12-01')]], Buffer.from([255, 3]).toString('base64')],
      ['7802', 'ouigo', 0, [['87722025', H(8) - serviceOrigin('2026-12-01'), H(8) - serviceOrigin('2026-12-01')], ['87686006', H(10, 41) - serviceOrigin('2026-12-01'), H(10, 41) - serviceOrigin('2026-12-01')]], Buffer.from([255, 3]).toString('base64')],
      ['7825', 'ouigo', 0, [['87686006', H(12, 38) - serviceOrigin('2026-12-01'), H(12, 38) - serviceOrigin('2026-12-01')], ['87751008', H(16) - serviceOrigin('2026-12-01'), H(16) - serviceOrigin('2026-12-01')]], Buffer.from([255, 3]).toString('base64')],
      ['3625', 'ic', 0, [['87547000', H(10, 28) - serviceOrigin('2026-12-01'), H(10, 28) - serviceOrigin('2026-12-01')], ['87594002', H(14) - serviceOrigin('2026-12-01'), H(14) - serviceOrigin('2026-12-01')]], Buffer.from([255, 3]).toString('base64')],
    ],
  };
  const tt = prepareTimetable(raw2);
  const iso = (s) => new Date(s * 1000).toISOString();
  const evj2 = (num, calls) => evj(num, 'highSpeedRail', calls);
  // 1re version du flux : le 7858 est en retard ; 2e version : il est arrivé et n'y figure plus
  const mem = new RealtimeMemory();
  mem.add(parseSiri(siri([evj2('7858', [call('Estimated', '87686006', 'Paris', `<AimedArrivalTime>${iso(H(11, 50))}</AimedArrivalTime><ExpectedArrivalTime>${iso(H(13))}</ExpectedArrivalTime>`)])])));
  const later = parseSiri(siri([evj2('7825', [call('Estimated', '87686006', 'Paris', `<AimedDepartureTime>${iso(H(12, 38))}</AimedDepartureTime><ExpectedDepartureTime>${iso(H(13, 48))}</ExpectedDepartureTime>`)])]));
  later.src += 3600;
  mem.add(later);
  assert.equal(mem.rt.journeys.length, 2, 'le retard du 7858 est gardé en mémoire');
  const sx = parseSituations(`<Siri>${situation(['7825'], 'Votre train est retardé', 'Cause : le matériel utilisé pour assurer votre train a été retardé sur son précédent trajet à PARIS GARE DE LYON.')}${situation(['3625'], 'Votre train est retardé', 'Cause : le matériel utilisé pour assurer votre train a été retardé sur son précédent trajet à MARSEILLE SAINT-CHARLES.')}</Siri>`);
  const names = new Map([['87686006', 'Paris Gare de Lyon'], ['87751008', 'Marseille Saint-Charles'], ['87547000', 'Paris Austerlitz'], ['87594002', 'Brive-la-Gaillarde'], ['87756056', 'Nice-Ville'], ['87722025', 'Lyon Perrache']]);
  const p = buildPayload(tt, mem.rt, H(13, 30), sx, names);
  const t7825 = p.trains.find((x) => x[1] === '7825');
  assert.equal(p.situations[t7825[8][0]][2].includes('précédent trajet'), true, 'motif affiché');
  assert.deepEqual(t7825[9][0], ['2026-12-01-7858'], 'le OUIGO arrivé en retard juste avant, pas le 7802 à l\'heure');
  assert.ok(p.trains.some((x) => x[0] === '2026-12-01-7858'), 'le trajet précédent est envoyé même s\'il est terminé');
  const t3625 = p.trains.find((x) => x[1] === '3625');
  assert.deepEqual(t3625[8], [], 'message citant Marseille : pas pour le Paris → Brive');
  assert.equal(typeof previousTrip, 'function');
});

test('terminus modifié et retard rattrapé', () => {
  const geo = { stations: { A: ['Paris', 2.3, 48.8, 1], B: ['Dijon', 5, 47.3, 0], C: ['Lyon', 4.8, 45.7, 0] }, chains: [], lgv: [], segs: {} };
  const gl = new Mainline(geo);
  const t = 1000;
  gl.ingest({
    t, src: t, routes: {}, situations: [],
    trains: [['X', '6601', 'inoui', -1, [['A', 0, 0, null, 600, '', '', 0], ['B', 6000, 6300, 6400, 6500, '', '', 0], ['C', 9000, 9000, null, null, '', '', 1]], 2, 0, [], [], null]],
  });
  const X = gl.trains.get('X');
  assert.equal(X.dest, 'B', 'terminus réel : Dijon (Lyon supprimé)');
  assert.equal(X.destPlanned, 'C');
  assert.equal(X.depDelay, 600);
  assert.equal(X.arrDelay, 400, 'arrivée à Dijon : 400 s de retard au lieu de 600 (rattrapage)');
});

test('départ retardé : le retard de l\'arrêt suivant est reporté sur le départ', () => {
  // départ annoncé à l'heure, arrivée suivante +10 min sur un trajet de 20 min
  const stops = [
    { aA: 0, aD: 0, A: 0, D: 0, rt: true },
    { aA: 1200, aD: 1260, A: 1800, D: 1860, rt: true },
    { aA: 2400, aD: 2400, A: 2400, D: 2400, rt: false }, // sans heure estimée
  ];
  coherentTimes(stops);
  // le train ne roule pas plus de 5 % (1 min au moins) plus lentement que prévu
  assert.equal(stops[0].D, 1800 - 1260);
  // arrêt sans temps réel : garde le retard de l'arrêt précédent
  assert.equal(stops[2].A, 3000);
  // un trajet long absorbe un petit écart sans toucher au départ
  const long = [{ aA: 0, aD: 0, A: 300, D: 300, rt: true }, { aA: 7200, aD: 7200, A: 7800, D: 7800, rt: true }];
  coherentTimes(long);
  assert.equal(long[0].D, 300);
});

test('tracé : crochet de raccord en gare retiré (train à quai plié en équerre)', () => {
  // Paris Gare de Lyon : 30 m vers le sud-est, 110 m vers le nord-est, puis le sud-est
  const at = (dx, dy) => [2.37352 + dx / (111320 * Math.cos((48.8443 * Math.PI) / 180)), 48.8443 + dy / 111320];
  const pts = [at(0, 0), at(22.6, -19.7), at(119.7, 31.9), at(539.4, -307.9), at(922.4, -629.3)];
  const r = dejog(pts, [1, 1, 1, 1]);
  assert.deepEqual(r.pts, [pts[0], pts[3], pts[4]]);
  assert.equal(r.w.length, r.pts.length - 1);
  // une vraie courbe (virage continu) est gardée
  const curve = [[2.30, 48.80], [2.31, 48.801], [2.32, 48.803], [2.33, 48.806], [2.34, 48.81]];
  assert.equal(dejog(curve, [1, 1, 1, 1]).pts.length, curve.length);
});

test('voie à quai : le train part de sa voie puis rejoint son trajet', () => {
  const at = (dx, dy) => [2.38 + dx / (111320 * Math.cos((48.84 * Math.PI) / 180)), 48.84 + dy / 111320];
  const leg = [at(0, 0), at(500, 0), at(1500, 0), at(3000, 0)]; // trajet depuis le point de la gare
  const voie = [at(-50, 30), at(300, 30), at(600, 5)];         // voie S, 30 m à côté, qui rejoint le trajet
  const r = joinVoie(leg, [1, 1, 1], voie, at(0, 20), false);
  assert.ok(r, 'raccordée');
  assert.deepEqual(r.pts[0], voie[0]);                         // départ sur la voie (au plus près de la gare)
  assert.deepEqual(r.pts[r.pts.length - 1], leg[leg.length - 1]);
  assert.equal(r.w.length, r.pts.length - 1);
  // arrivée : même voie, en sens inverse
  const back = joinVoie([...leg].reverse(), [1, 1, 1], voie, at(0, 20), true);
  assert.deepEqual(back.pts[back.pts.length - 1], voie[0]);
  // voie trop loin du trajet : rien
  assert.equal(joinVoie(leg, [1, 1, 1], voie.map(([x, y]) => [x, y + 0.01]), at(0, 20), false), null);
});
