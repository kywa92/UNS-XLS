/**
 * X-Plane's flight plan file, `.fms`: what the unit makes of one, in both
 * versions, and what it writes. The files here were written by hand from the
 * description of the format; none was made by X-Plane, and none was tried in
 * it.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readFms, writeFms } from '../src/core/fpl/formats/fms.ts';
import type { PlacedPlan, PortableKind, PortablePlan, PortableWaypoint } from '../src/core/fpl/portable.ts';
import { emptyPortablePlan, portableWaypoint } from '../src/core/fpl/portable.ts';

function wp(ident: string, kind: PortableKind, lat: number, lon: number, more: Partial<PortableWaypoint> = {}): PortableWaypoint & { position: { lat: number; lon: number } } {
  return { ...portableWaypoint(ident, kind, { lat, lon }), ...more, position: { lat, lon } };
}

function planOf(source: string): PortablePlan {
  const read = readFms(source);
  if ('error' in read) throw new Error(`not read: ${read.error}`);
  return read.plan;
}

function errorOf(source: string): string {
  const read = readFms(source);
  assert.ok('error' in read, 'read, though it should not have been');
  return read.error;
}

/** A plan with everything a file of version 1100 can say. */
const FULL = [
  'I',
  '1100 Version',
  'CYCLE 2613',
  'ADEP KSEA',
  'DEPRWY RW16L',
  'SID ELMAA5',
  'SIDTRANS HQM',
  'ADES KTST',
  'DESRWY RW27',
  'STAR TESTY2',
  'STARTRANS RZS',
  'APP R27',
  'APPTRANS LASTY',
  'NUMENR 7',
  '1 KSEA ADEP 433.000000 47.450000 -122.316667',
  '3 OED DRCT 0.000000 42.483333 -122.916667',
  '11 COPPO J501 0.000000 41.000000 -122.916667',
  '2 TSTND DRCT 5000.000000 34.250000 -119.300000',
  '28 +34.500_-119.900 DRCT 0.000000 34.500000 -119.900000',
  '13 MYPLACE DRCT 0.000000 34.400000 -119.800000',
  '1 KTST ADES 120.000000 34.200000 -119.200000',
  '',
].join('\n');

const FULL_PLAN: PortablePlan = {
  ...emptyPortablePlan(),
  departure: 'KSEA',
  destination: 'KTST',
  sid: { name: 'ELMAA5', transition: 'HQM', runway: 'RW16L' },
  star: { name: 'TESTY2', transition: 'RZS', runway: 'RW27' },
  approach: { ident: 'R27', type: null, suffix: null, runway: 'RW27', transition: 'LASTY' },
  waypoints: [
    wp('KSEA', 'airport', 47.45, -122.316667, { elevationFt: 433 }),
    wp('OED', 'vor', 42.483333, -122.916667),
    wp('COPPO', 'fix', 41, -122.916667, { airway: 'J501' }),
    wp('TSTND', 'ndb', 34.25, -119.3),
    wp('+34.500_-119.900', 'user', 34.5, -119.9),
    wp('MYPLACE', 'user', 34.4, -119.8),
    wp('KTST', 'airport', 34.2, -119.2, { elevationFt: 120 }),
  ],
};

test('a file of version 1100 is read: where it begins and ends, its procedures by name, and every waypoint', () => {
  const read = readFms(FULL);
  assert.deepEqual(read, { plan: FULL_PLAN, version: 1100, notes: [] });
});

test('it is read the same with the line ends of Windows, tabs, space at the ends of lines and small letters', () => {
  const untidy = `\uFEFF${FULL.replace(/ /g, '\t').replace(/\n/g, '   \r\n').toLowerCase().replace('1100\tversion', '1100 Version')}`;
  assert.deepEqual(planOf(untidy), FULL_PLAN);
  // An A on the first line is a file made on another kind of computer, and nothing else.
  assert.deepEqual(planOf(FULL.replace(/^I\n/, 'A\n')), FULL_PLAN);
  // Blank lines are no lines.
  assert.deepEqual(planOf(FULL.replace(/\n/g, '\n\n')), FULL_PLAN);
});

test('a file of version 3 is a list of waypoints and nothing else', () => {
  const old = ['I', '3 version', '1', '4', '1 KDAL 487.000000 32.847167 -96.851833', '3 LIT 0.000000 34.677667 -92.180500', '2 XYZ 3000 35.5 -90.25', '28 +36.500_-088.000 0.000000 36.500000 -88.000000', '1 KHPN 439.000000 41.067000 -73.707500', '0 ---- 0.000000 0.000000 0.000000', '0 ---- 0.000000 0.000000 0.000000', ''].join('\n');
  assert.deepEqual(readFms(old), {
    version: 3,
    notes: [],
    plan: {
      ...emptyPortablePlan(),
      departure: 'KDAL',
      destination: 'KHPN',
      waypoints: [wp('KDAL', 'airport', 32.847167, -96.851833, { elevationFt: 487 }), wp('LIT', 'vor', 34.677667, -92.1805), wp('XYZ', 'ndb', 35.5, -90.25), wp('+36.500_-088.000', 'user', 36.5, -88), wp('KHPN', 'airport', 41.067, -73.7075, { elevationFt: 439 })],
    },
  });
});

test('a plan that begins or ends at something that is no airport names no airport there', () => {
  const lines = ['I', '1100 Version', 'CYCLE 2613', 'DEP HQM', 'DES RZS', 'NUMENR 2', '3 HQM DEP 0.000000 46.950000 -124.150000', '3 RZS DES 0.000000 34.516667 -119.766667'];
  const plan = planOf(lines.join('\n'));
  assert.equal(plan.departure, null);
  assert.equal(plan.destination, null);
  assert.deepEqual(plan.waypoints.map((waypoint) => [waypoint.ident, waypoint.kind, waypoint.airway]), [['HQM', 'vor', null], ['RZS', 'vor', null]]);

  // An airport that X-Plane does not know is written with DEP by some programs. It is an airport all the same.
  const airport = planOf(lines.join('\n').replace('3 HQM DEP', '1 KXYZ DEP'));
  assert.equal(airport.departure, 'KXYZ');
  // A plan of one waypoint begins there and ends nowhere.
  const one = planOf(['I', '1100 Version', 'CYCLE 2613', 'NUMENR 1', '1 KSEA ADEP 0 47.45 -122.3'].join('\n'));
  assert.deepEqual([one.departure, one.destination], ['KSEA', null]);
});

test('a runway goes with the procedure it is for, and is kept apart where there is none', () => {
  const header = (...lines: string[]): PortablePlan => planOf(['I', '1100 Version', 'CYCLE 2613', 'ADEP KSEA', ...lines, 'NUMENR 2', '1 KSEA ADEP 0 47.45 -122.3', '1 KTST ADES 0 34.2 -119.2'].join('\n'));

  const lone = header('DEPRWY RW16L', 'ADES KTST', 'DESRWY RW27');
  assert.deepEqual([lone.sid, lone.star, lone.approach, lone.departureRunway, lone.destinationRunway], [null, null, null, 'RW16L', 'RW27']);

  // The one runway of the destination is the arrival's and the approach's.
  const arrival = header('ADES KTST', 'DESRWY RW09', 'STAR RNWAY3');
  assert.deepEqual([arrival.star, arrival.approach, arrival.destinationRunway], [{ name: 'RNWAY3', transition: null, runway: 'RW09' }, null, null]);
  const approach = header('ADES KTST', 'DESRWY RW09', 'APP R09-Y');
  assert.deepEqual([approach.star, approach.approach, approach.destinationRunway], [null, { ident: 'R09-Y', type: null, suffix: null, runway: 'RW09', transition: null }, null]);

  // A number of one digit is written as one by a program or two: it is the runway all the same.
  assert.equal(header('DEPRWY RW5L', 'SID BANGR1').sid?.runway, 'RW05L');
  // What is no runway is none.
  for (const wrong of ['16L', 'RW', 'RW00', 'RW37', 'RW161', 'RWXX']) assert.equal(header(`DEPRWY ${wrong}`, 'SID BANGR1').sid?.runway, null, wrong);
});

test('a transition with no procedure is nothing, and of a word that is there twice the first counts', () => {
  const plan = planOf(['I', '1100 Version', 'CYCLE 2613', 'ADEP KSEA', 'SIDTRANS HQM', 'ADES KTST', 'STARTRANS RZS', 'APPTRANS LASTY', 'ADES KLAX', 'NUMENR 2', '1 KSEA ADEP 0 47.45 -122.3', '1 KTST ADES 0 34.2 -119.2'].join('\n'));
  assert.deepEqual([plan.sid, plan.star, plan.approach, plan.destination], [null, null, null, 'KTST']);
});

test('lines that begin with a word the unit does not know are passed over, and it says so once', () => {
  const read = readFms(FULL.replace('NUMENR 7', 'CRUISE 35000\nCostIndex 20\nCRUISE 36000\nNUMENR 7'));
  assert.ok('plan' in read);
  assert.deepEqual(read.plan, FULL_PLAN);
  assert.deepEqual(read.notes, ['The file has lines the unit does not know, and they were passed over: CRUISE, COSTINDEX.']);
  // One such line is said as well, and a word that goes on and on is cut short.
  const one = readFms(FULL.replace('NUMENR 7', 'ANEXCEEDINGLYLONGWORDFORALINE 1\nNUMENR 7'));
  assert.deepEqual('notes' in one ? one.notes : [], ['The file has lines the unit does not know, and they were passed over: ANEXCEEDINGLYLON.']);
});

test('the altitude of an airport is its elevation, and nought is none', () => {
  const plan = planOf(['I', '1100 Version', 'CYCLE 2613', 'NUMENR 4', '1 KAAA ADEP 0.000000 40 -100', '1 KBBB DRCT -210.5 41 -100', '1 KCCC DRCT 99999 42 -100', '3 VVV ADES 12000 43 -100'].join('\n'));
  assert.deepEqual(plan.waypoints.map((waypoint) => waypoint.elevationFt), [null, -210.5, null, null]);
  const elevation = (altitude: string): number | null => planOf(['I', '1100 Version', 'CYCLE 2613', 'NUMENR 1', `1 KAAA ADEP ${altitude} 40 -100`].join('\n')).waypoints[0]?.elevationFt ?? null;
  assert.deepEqual(['-2000', '-2000.5', '30000', '30000.5', 'high'].map(elevation), [-2000, null, 30000, null, null]);
});

test('a position is any place on the globe, to its very ends', () => {
  const at = (lat: string, lon: string): string => {
    const read = readFms(['I', '1100 Version', 'CYCLE 2613', 'NUMENR 1', `11 POLE DRCT 0 ${lat} ${lon}`].join('\n'));
    return 'plan' in read ? `${read.plan.waypoints[0]?.position?.lat} ${read.plan.waypoints[0]?.position?.lon}` : read.error;
  };
  assert.deepEqual([at('90', '180'), at('-90', '-180'), at('90.000000', '-180.000000')], ['90 180', '-90 -180', '90 -180']);
  const refused = 'line 5: POLE has no latitude and longitude that can be right';
  assert.deepEqual([at('90.000001', '0'), at('-90.000001', '0'), at('0', '180.000001'), at('0', '-180.000001'), at('45', 'east'), at('north', '45')], Array(6).fill(refused));
});

test('where a file names its two ends at the top, that is where the plan begins and ends, and what is no name is none', () => {
  const file = (...top: string[]): PortablePlan => planOf(['I', '1100 Version', 'CYCLE 2613', ...top, 'NUMENR 2', '3 HQM DRCT 0 46.95 -124.15', '3 RZS DRCT 0 34.5 -119.75'].join('\n'));
  // The lines of the two ends are not there, as a program may write a plan whose airports it does not list.
  const named = file('ADEP KSEA', 'SID ELMAA5', 'ADES KTST');
  assert.deepEqual([named.departure, named.destination, named.sid?.name, named.waypoints.length], ['KSEA', 'KTST', 'ELMAA5', 2]);
  const odd = file('ADEP K$EA', 'SID EL#MAA', 'SIDTRANS H*M', 'ADES TOOLONGFORANAME', 'STAR MOOR3', 'STARTRANS A?E', 'APP R#27');
  assert.deepEqual([odd.departure, odd.destination, odd.sid, odd.star, odd.approach], [null, null, null, { name: 'MOOR3', transition: null, runway: null }, null]);
});

test('the third column is an airway unless it is one of the words that say how else a waypoint is reached', () => {
  const via = (word: string): string | null => planOf(['I', '1100 Version', 'CYCLE 2613', 'NUMENR 2', '1 KAAA ADEP 0 40 -100', `3 VVV ${word} 0 41 -100`].join('\n')).waypoints[1]?.airway ?? null;
  for (const word of ['DRCT', 'DIRECT', 'DCT', 'ADEP', 'ADES', 'DEP', 'DES', 'drct']) assert.equal(via(word), null, word);
  assert.deepEqual(['J501', 'v155', 'UL607', 'TOOLONGNAME', 'A-B'].map(via), ['J501', 'V155', 'UL607', null, null]);
});

test('what is no flight plan of X-Plane is refused, and the reason says where', () => {
  const body = ['CYCLE 2613', 'ADEP KSEA', 'ADES KTST', 'NUMENR 2', '1 KSEA ADEP 0 47.45 -122.3', '1 KTST ADES 0 34.2 -119.2'];
  const file = (...lines: string[]): string => lines.join('\n');
  const withLine = (line: string): string => file('I', '1100 Version', ...body.slice(0, 4), line, body[5] ?? '');
  const cases: Array<[string, string]> = [
    ['', 'it does not begin with the line I, as a flight plan of X-Plane does'],
    ['hello\n1100 Version', 'it does not begin with the line I, as a flight plan of X-Plane does'],
    ['I', 'its second line does not say which version of the format it is'],
    [file('I', 'CYCLE 2613'), 'its second line does not say which version of the format it is'],
    [file('I', '1200 Version', ...body), 'it is version 1200 of the format, and the unit reads versions 3 and 1100'],
    [file('I', '3 version', '1'), 'it lists no waypoints'],
    [file('I', '3 version', 'x', '1', '1 KSEA 0 47 -122'), 'the two lines of numbers that follow the version are not there'],
    [file('I', '3 version', '1', '1', '1 KSEA 0 47 -122', 'ADES KTST'), 'line 6 is not a waypoint'],
    [file('I', '1100 Version', 'CYCLE 2613', 'NUMENR 0'), 'it lists no waypoints'],
    [withLine('4 KSEA ADEP 0 47.45 -122.3'), 'line 7: 4 is no kind of waypoint (it is 1, 2, 3, 11 or 28)'],
    [withLine('1 KSEA 0 47.45 -122.3'), 'line 7: a waypoint has 6 values, and this line has 5'],
    [withLine(`1 ${'X'.repeat(33)} ADEP 0 47.45 -122.3`), 'line 7: the waypoint has no name the unit can read'],
    [withLine('1 KSEA ADEP 0 90.5 -122.3'), 'line 7: KSEA has no latitude and longitude that can be right'],
    [withLine('1 KSEA ADEP 0 47.45 180.01'), 'line 7: KSEA has no latitude and longitude that can be right'],
    [withLine('1 KSEA ADEP 0 4.7e1 -122.3'), 'line 7: KSEA has no latitude and longitude that can be right'],
    [withLine('1 KSEA ADEP 0 north west'), 'line 7: KSEA has no latitude and longitude that can be right'],
    [file('I', '1100 Version', ...body.slice(0, 3), 'NUMENR 3', ...body.slice(4)), 'it says it has 3 waypoints and lists 2: the file is not whole'],
    [file('I', '1100 Version', ...body.slice(0, 3), 'NUMENR 1', ...body.slice(4)), 'it says it has 1 waypoints and lists 2: the file is not whole'],
  ];
  for (const [source, error] of cases) assert.equal(errorOf(source), error, JSON.stringify(source.slice(0, 80)));
  // The line of a file of version 3 has five values.
  assert.equal(errorOf(file('I', '3 version', '1', '1', '1 KSEA 47 -122')), 'line 5: a waypoint has 5 values, and this line has 4');
});

test('a plan is written as X-Plane 11 and 12 read it', () => {
  const plan: PlacedPlan = {
    ...emptyPortablePlan(),
    departure: 'KSEA',
    destination: 'KTST',
    sid: { name: 'ELMAA5', transition: 'HQM', runway: 'RW16L' },
    star: { name: 'TESTY2', transition: 'RZS', runway: null },
    approach: { ident: 'R27', type: 'RNAV', suffix: null, runway: 'RW27', transition: 'LASTY' },
    cruiseFt: 35000,
    waypoints: [
      wp('KSEA', 'airport', 47.45, -122.3166666667, { elevationFt: 433 }),
      wp('OED', 'vor', 42.4833333333, -122.9166666667, { elevationFt: 2000 }),
      wp('COPPO', 'fix', 41, -122.9166666667, { airway: 'J501' }),
      wp('TSTND', 'ndb', -0.0000001, 0),
      wp('MY PLACE', 'user', 34.4, -119.8),
      wp('KTST', 'airport', 34.2, -119.2),
    ],
  };
  assert.equal(
    writeFms(plan, '2613'),
    [
      'I',
      '1100 Version',
      'CYCLE 2613',
      'ADEP KSEA',
      'DEPRWY RW16L',
      'SID ELMAA5',
      'SIDTRANS HQM',
      'ADES KTST',
      'DESRWY RW27',
      'STAR TESTY2',
      'STARTRANS RZS',
      'APP R27',
      'APPTRANS LASTY',
      'NUMENR 6',
      '1 KSEA ADEP 433.000000 47.450000 -122.316667',
      '3 OED DRCT 0.000000 42.483333 -122.916667',
      '11 COPPO J501 0.000000 41.000000 -122.916667',
      '2 TSTND DRCT 0.000000 -0.000000 0.000000',
      '28 MY_PLACE DRCT 0.000000 34.400000 -119.800000',
      '1 KTST ADES 0.000000 34.200000 -119.200000',
      '',
    ].join('\n'),
  );
});

test('what a plan does not have is not written, and ends that are no airports are written as such', () => {
  const plan: PlacedPlan = { ...emptyPortablePlan(), star: { name: 'RNWAY3', transition: null, runway: 'RW09' }, waypoints: [wp('HQM', 'vor', 46.95, -124.15), wp('X', 'fix', 40, -120), wp('RZS', 'vor', 34.5, -119.75)] };
  assert.deepEqual(writeFms(plan, '2612').split('\n'), ['I', '1100 Version', 'CYCLE 2612', 'DEP HQM', 'DES RZS', 'DESRWY RW09', 'STAR RNWAY3', 'NUMENR 3', '3 HQM DEP 0.000000 46.950000 -124.150000', '11 X DRCT 0.000000 40.000000 -120.000000', '3 RZS DES 0.000000 34.500000 -119.750000', '']);
  // An approach that has no name in the data's own spelling cannot be said in this format.
  const unnamed: PlacedPlan = { ...plan, star: null, approach: { ident: null, type: 'RNAV', suffix: null, runway: 'RW27', transition: 'LASTY' } };
  assert.deepEqual(writeFms(unnamed, '2612').split('\n').slice(3, 7), ['DEP HQM', 'DES RZS', 'DESRWY RW27', 'NUMENR 3']);
});

test('what is written is read back as the same plan', () => {
  const round = (plan: PlacedPlan): PortablePlan => planOf(writeFms(plan, '2613'));
  // Everything the format can say, in numbers that six decimals hold exactly.
  const { cruiseFt: _cruise, ...sayable } = FULL_PLAN;
  const full = { ...sayable, cruiseFt: null } as PlacedPlan;
  assert.deepEqual(round(full), full);
  // Ends that are no airports, and nothing else.
  const bare: PlacedPlan = { ...emptyPortablePlan(), waypoints: [wp('HQM', 'vor', 46.95, -124.15), wp('RZS', 'vor', 34.5, -119.75)] };
  assert.deepEqual(round(bare), bare);
  // What the format cannot say is gone after the round: the kind of an approach in MSFS's words, a region, the cruising altitude.
  const more: PlacedPlan = { ...full, cruiseFt: 31000, approach: { ident: 'R27', type: 'RNAV', suffix: null, runway: 'RW27', transition: 'LASTY' }, waypoints: full.waypoints.map((waypoint) => ({ ...waypoint, icaoRegion: 'K1' })) };
  assert.deepEqual(round(more), full);
});

test('whatever it is given, it answers', () => {
  let seed = 1100;
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pieces = ['\n', ' ', '-', '.', '0', '9', 'X', 'NUMENR 3\n', '1100', 'e9', '\t', '28 ', '\u0000', 'ADES', '999999999999999999999'];
  let read = 0;
  for (let round = 0; round < 4000; round++) {
    let text = FULL;
    for (let change = 1 + Math.floor(random() * 3); change > 0; change--) {
      const at = Math.floor(random() * (text.length + 1));
      const piece = pieces[Math.floor(random() * pieces.length)] ?? '';
      text = random() < 0.5 ? text.slice(0, at) + piece + text.slice(at) : text.slice(0, at) + text.slice(at + 1 + Math.floor(random() * 6));
    }
    const result = readFms(text);
    if ('error' in result) {
      assert.equal(typeof result.error, 'string');
      continue;
    }
    read++;
    for (const waypoint of result.plan.waypoints) {
      const position = waypoint.position;
      assert.ok(position !== null && Math.abs(position.lat) <= 90 && Math.abs(position.lon) <= 180, text);
      assert.match(waypoint.ident, /^[\x21-\x7e]{1,32}$/);
    }
  }
  assert.ok(read > 300 && read < 3700, `${read} of 4000 were read`);
});
