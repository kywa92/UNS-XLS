/**
 * Reading the ARINC 424 records that draw airspace. The lines are made by
 * hand (test/support/arinc.ts), in the columns the standard gives them, and
 * the airspace they draw exists nowhere.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ArincAirspace, ArincLimit, ArincRefusal } from '../../src/core/mfd/navdb/arinc424.ts';
import { parseArincRecord } from '../../src/core/mfd/navdb/arinc424.ts';
import { arincLine, controlledLine, INVENTED_MOA, INVENTED_RESTRICTED, KSNA_CLASS_C, restrictiveLine } from './support/arinc.ts';

/** The airspace record of a line that must be one. */
function airspace(line: string): ArincAirspace {
  const parsed = parseArincRecord(line);
  assert.ok(parsed !== null && parsed.type === 'airspace', `expected an airspace record, got ${JSON.stringify(parsed)}`);
  return parsed;
}

function refusal(line: string): ArincRefusal {
  const parsed = parseArincRecord(line);
  assert.ok(parsed !== null && parsed.type === 'refused', `expected a refusal, got ${JSON.stringify(parsed)}`);
  return parsed;
}

function close(actual: number | undefined, expected: number, what: string): void {
  assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${what}: ${actual} is not ${expected}`);
}

/** Put other text at some columns of a line that is otherwise good. */
function withColumns(line: string, fields: Record<number, string>): string {
  const characters = [...line];
  for (const [column, text] of Object.entries(fields)) [...text].forEach((character, index) => (characters[Number(column) - 1 + index] = character));
  return characters.join('');
}

/** Degrees from degrees, minutes and seconds, as a position is written. */
const dms = (degrees: number, minutes: number, seconds: number): number => degrees + minutes / 60 + seconds / 3600;

const feet = (value: number, above: 'msl' | 'agl'): ArincLimit => ({ kind: 'altitude', feet: value, above });
const BLANK_POSITION = ' '.repeat(19);

const CIRCLE = KSNA_CLASS_C[0] as string;
/** The four records of the shelf: out along a great circle, round clockwise, in along a rhumb line, back counter-clockwise. */
const SHELF = KSNA_CLASS_C.slice(1);
const [OUT, ROUND, IN, BACK] = SHELF as [string, string, string, string];
const MOA_FIRST = INVENTED_MOA[0] as string;

test('a circle of controlled airspace: what it is centred on, its class, its centre and radius, its limits and its name', () => {
  const circle = airspace(CIRCLE);
  assert.deepEqual(
    { ...circle, arcCenter: null },
    {
      type: 'airspace',
      airspace: 'controlled',
      area: 'USA',
      region: 'K2',
      code: 'A',
      designation: 'KSNA',
      classification: 'C',
      part: 'A',
      sequence: 10,
      via: 'C',
      ends: true,
      position: null,
      arcCenter: null,
      arcRadius: 4,
      arcBearing: null,
      lower: { kind: 'ground' },
      upper: feet(3000, 'msl'),
      limitsGiven: true,
      name: 'INVENTED CLASS C',
    },
  );
  close(circle.arcCenter?.lat, dms(33, 40, 30), 'latitude of the centre');
  close(circle.arcCenter?.lon, -dms(117, 52, 6), 'longitude of the centre');
});

test('a part with sides and arcs: each record says how the boundary goes on from its point, and the last that it closes', () => {
  const shelf = SHELF.map(airspace);
  assert.deepEqual(
    shelf.map((point) => [point.designation, point.part, point.sequence, point.via, point.ends]),
    [
      ['KSNA', 'B', 20, 'G', false],
      ['KSNA', 'B', 30, 'R', false],
      ['KSNA', 'B', 40, 'H', false],
      ['KSNA', 'B', 50, 'L', true],
    ],
  );
  const [out, round, inward, back] = shelf as [ArincAirspace, ArincAirspace, ArincAirspace, ArincAirspace];

  // The points, each in columns 33-51.
  close(out.position?.lat, dms(33, 40, 29.91), 'latitude, four miles east');
  close(out.position?.lon, -dms(117, 47, 17.8), 'longitude, four miles east');
  close(round.position?.lat, dms(33, 40, 29.42), 'latitude, ten miles east');
  close(round.position?.lon, -dms(117, 40, 5.5), 'longitude, ten miles east');
  close(inward.position?.lat, dms(33, 30, 30.4), 'latitude, ten miles south');
  close(inward.position?.lon, -dms(117, 52, 6), 'longitude, ten miles south');
  close(back.position?.lat, dms(33, 36, 30.16), 'latitude, four miles south');

  // A straight side has its point and nothing more.
  assert.deepEqual([out.arcCenter, out.arcRadius, out.arcBearing], [null, null, null]);
  assert.deepEqual([inward.arcCenter, inward.arcRadius, inward.arcBearing], [null, null, null]);
  // An arc has its centre in 52-70, its radius in tenths of a nautical mile in 71-74, and in 75-78 the bearing from the centre to its point in tenths of a degree.
  for (const arc of [round, back]) {
    close(arc.arcCenter?.lat, dms(33, 40, 30), 'latitude of the centre');
    close(arc.arcCenter?.lon, -dms(117, 52, 6), 'longitude of the centre');
  }
  assert.deepEqual([round.arcRadius, round.arcBearing], [10, 90]);
  assert.deepEqual([back.arcRadius, back.arcBearing], [4, 180]);
  const odd = airspace(withColumns(ROUND, { 71: '2405', 75: '3597' }));
  assert.deepEqual([odd.arcRadius, odd.arcBearing], [240.5, 359.7]);

  // The limits and the name are on the first record of a part, and on no other.
  assert.deepEqual([out.lower, out.upper, out.limitsGiven, out.name], [feet(1500, 'msl'), feet(3000, 'msl'), true, 'INVENTED CLASS C']);
  for (const later of [round, inward, back]) assert.deepEqual([later.lower, later.upper, later.limitsGiven, later.name], [null, null, false, '']);
});

test('restrictive airspace: a designation of two words, limits above the ground and as a flight level, and a second line that is not read', () => {
  assert.deepEqual(airspace(MOA_FIRST), {
    type: 'airspace',
    airspace: 'restrictive',
    area: 'USA',
    region: 'K2',
    code: 'M',
    designation: 'INVENTED 1',
    // Column 17 is the D of the designation here, and no class.
    classification: '',
    part: 'A',
    sequence: 10,
    via: 'G',
    ends: false,
    position: { lat: 35, lon: -119 },
    arcCenter: null,
    arcRadius: null,
    arcBearing: null,
    lower: feet(500, 'agl'),
    upper: feet(18000, 'msl'),
    limitsGiven: true,
    name: 'INVENTED ONE MOA',
  });
  // The first record is numbered 1, because a second line follows it: who controls the area.
  assert.equal(parseArincRecord(INVENTED_MOA[1] as string), null);

  const corners = [INVENTED_MOA[2], INVENTED_MOA[3], INVENTED_MOA[4]].map((line) => airspace(line as string));
  assert.deepEqual(
    corners.map((point) => [point.sequence, point.via, point.ends, point.position?.lon, point.limitsGiven]),
    [
      [20, 'G', false, -118.5, false],
      [30, 'H', false, -118.5, false],
      [40, 'G', true, -119, false],
    ],
  );
  close(corners[1]?.position?.lat, dms(34, 40, 0), 'latitude of the third corner');

  const circle = airspace(INVENTED_RESTRICTED);
  assert.deepEqual(
    [circle.airspace, circle.code, circle.designation, circle.part, circle.via, circle.ends, circle.position, circle.arcCenter, circle.arcRadius],
    ['restrictive', 'R', 'INVENTED 2', 'A', 'C', true, null, { lat: 36, lon: -120 }, 5.5],
  );
  assert.deepEqual([circle.lower, circle.upper, circle.name], [{ kind: 'ground' }, { kind: 'unlimited' }, 'INVENTED TWO']);
});

test('what an airspace is, where it is filed and which part a point belongs to are given as they are written', () => {
  const elsewhere = airspace(withColumns(CIRCLE, { 2: 'CAN', 7: 'PA', 9: 'T', 10: 'PANC ', 17: 'B', 20: 'K' }));
  assert.deepEqual([elsewhere.area, elsewhere.region, elsewhere.code, elsewhere.designation, elsewhere.classification, elsewhere.part], ['CAN', 'PA', 'T', 'PANC', 'B', 'K']);
  // The place controlled airspace is centred on has five columns, and after them two that say what kind of place it is.
  assert.equal(airspace(withColumns(CIRCLE, { 10: '00CAX', 15: 'HA' })).designation, '00CAX');
  // A class is one of A to G. Anything else in its column is no class.
  assert.equal(airspace(withColumns(CIRCLE, { 17: 'G' })).classification, 'G');
  for (const noClass of [' ', 'H', '3', 'c']) assert.equal(airspace(withColumns(CIRCLE, { 17: noClass })).classification, '', JSON.stringify(noClass));
  // An airspace in one part may leave the part blank.
  assert.equal(airspace(withColumns(CIRCLE, { 20: ' ' })).part, '');
  // The name has thirty columns, 94 to 123. What follows is the number of the record in its file.
  assert.equal(airspace(withColumns(CIRCLE, { 94: 'INVENTED NAME OF THIRTY COLUMN', 124: '123452613' })).name, 'INVENTED NAME OF THIRTY COLUMN');

  const area = airspace(withColumns(MOA_FIRST, { 9: 'W', 10: '77        ', 20: 'C' }));
  assert.deepEqual([area.code, area.designation, area.part], ['W', '77', 'C']);
  assert.equal(airspace(withColumns(MOA_FIRST, { 10: 'A B C D E ' })).designation, 'A B C D E');
});

test('the limits of an airspace: feet above the sea or above the ground, a flight level, the ground, no limit at all', () => {
  // The lower limit is in columns 82-86 and what it is measured from in 87; the upper in 88-92 and 93. This record has 01500 M and 03000 M.
  const limits = (fields: Record<number, string>): [ArincLimit | null, ArincLimit | null, boolean] => {
    const record = airspace(withColumns(OUT, fields));
    return [record.lower, record.upper, record.limitsGiven];
  };
  assert.deepEqual(limits({}), [feet(1500, 'msl'), feet(3000, 'msl'), true]);
  assert.deepEqual(limits({ 87: 'A' }), [feet(1500, 'agl'), feet(3000, 'msl'), true]);
  assert.deepEqual(limits({ 93: 'A' }), [feet(1500, 'msl'), feet(3000, 'agl'), true]);
  assert.deepEqual(limits({ 82: '00000', 87: 'A', 88: '17999' }), [feet(0, 'agl'), feet(17999, 'msl'), true]);
  assert.deepEqual(limits({ 82: '-0200' }), [feet(-200, 'msl'), feet(3000, 'msl'), true], 'ground that lies below the sea');
  assert.deepEqual(limits({ 82: 'FL180', 88: 'FL600' }), [feet(18000, 'msl'), feet(60000, 'msl'), true]);
  assert.deepEqual(limits({ 82: 'GND  ', 87: 'A', 88: 'UNLTD' }), [{ kind: 'ground' }, { kind: 'unlimited' }, true]);
  assert.deepEqual(limits({ 82: '  GND', 87: 'A' }), [{ kind: 'ground' }, feet(3000, 'msl'), true], 'wherever in its five columns the word stands');
  // A flight level, the ground and no limit say what they are measured from themselves.
  assert.deepEqual(limits({ 82: 'GND  ', 87: ' ', 88: 'FL230', 93: ' ' }), [{ kind: 'ground' }, feet(23000, 'msl'), true]);
  assert.deepEqual(limits({ 88: 'UNLTD', 93: ' ' }), [feet(1500, 'msl'), { kind: 'unlimited' }, true]);

  // Limits that are given and not understood: the record says that there are some, and gives none.
  assert.deepEqual(limits({ 82: 'NOTAM', 87: ' ' }), [null, feet(3000, 'msl'), true]);
  assert.deepEqual(limits({ 87: ' ' }), [null, feet(3000, 'msl'), true], 'feet, and not from what');
  assert.deepEqual(limits({ 93: 'X' }), [feet(1500, 'msl'), null, true]);
  assert.deepEqual(limits({ 82: 'NOTSP', 88: 'BY ATC' }), [null, null, true]);
  assert.deepEqual(limits({ 82: '1500 ', 88: 'FL18 ' }), [null, null, true]);
  // One of the two, and none.
  assert.deepEqual(limits({ 88: '      ' }), [feet(1500, 'msl'), null, true]);
  assert.deepEqual(limits({ 82: '      ' }), [null, feet(3000, 'msl'), true]);
  assert.deepEqual(limits({ 82: ' '.repeat(12) }), [null, null, false]);
});

test('a record that cannot be right is refused, and the refusal names the airspace it spoils', () => {
  const controlled = { airspace: 'controlled', region: 'K2', code: 'A', designation: 'KSNA' };
  const restrictive = { airspace: 'restrictive', region: 'K2', code: 'M', designation: 'INVENTED 1' };
  const cases: Array<[string, RegExp, typeof controlled]> = [
    [withColumns(OUT, { 21: '    ' }), /^controlled airspace KSNA has a point with no sequence number$/, controlled],
    [withColumns(OUT, { 21: '00A0' }), /no sequence number/, controlled],
    [withColumns(OUT, { 31: 'X' }), /^controlled airspace KSNA has a boundary of a kind that is not known$/, controlled],
    [withColumns(OUT, { 31: ' ' }), /a boundary of a kind that is not known/, controlled],
    [withColumns(OUT, { 31: 'g' }), /a boundary of a kind that is not known/, controlled],
    // A side starts at a point, and so does an arc.
    [withColumns(OUT, { 33: BLANK_POSITION }), /^controlled airspace KSNA has a point with no usable position$/, controlled],
    [withColumns(IN, { 33: 'N91000000' }), /a point with no usable position/, controlled],
    [withColumns(ROUND, { 33: BLANK_POSITION }), /a point with no usable position/, controlled],
    [withColumns(BACK, { 42: 'W181000000' }), /a point with no usable position/, controlled],
    // An arc turns about a centre, and a circle is nothing but a centre and a radius.
    [withColumns(ROUND, { 52: BLANK_POSITION }), /^controlled airspace KSNA has an arc with no usable centre$/, controlled],
    [withColumns(BACK, { 52: 'N33603000' }), /an arc with no usable centre/, controlled],
    [withColumns(CIRCLE, { 52: BLANK_POSITION }), /^controlled airspace KSNA has a circle with no usable centre$/, controlled],
    [withColumns(CIRCLE, { 71: '    ' }), /^controlled airspace KSNA has a circle with no radius$/, controlled],
    [withColumns(CIRCLE, { 71: '0000' }), /a circle with no radius/, controlled],
    [withColumns(CIRCLE, { 71: '4.0 ' }), /a circle with no radius/, controlled],
    [withColumns(MOA_FIRST, { 21: '    ' }), /^restrictive airspace INVENTED 1 has a point with no sequence number$/, restrictive],
    [withColumns(MOA_FIRST, { 33: BLANK_POSITION }), /a point with no usable position/, restrictive],
    [withColumns(INVENTED_RESTRICTED, { 9: 'M', 19: '1', 52: BLANK_POSITION }), /^restrictive airspace INVENTED 1 has a circle with no usable centre$/, restrictive],
  ];
  for (const [line, reason, of] of cases) {
    const refused = refusal(line);
    assert.equal(refused.what, 'airspace');
    assert.match(refused.reason, reason);
    assert.deepEqual(refused.airspaceOf, of, refused.reason);
  }
  // The refusal names the airspace by what the record says it is, where it is filed and what it is called.
  assert.deepEqual(refusal(withColumns(OUT, { 7: 'PA', 9: 'Z', 10: 'PABE ', 21: '    ' })).airspaceOf, { airspace: 'controlled', region: 'PA', code: 'Z', designation: 'PABE' });

  // With no designation there is no airspace to name.
  for (const line of [
    withColumns(CIRCLE, { 10: '     ' }),
    withColumns(CIRCLE, { 10: 'KS*A ' }),
    withColumns(CIRCLE, { 10: 'K SNA' }),
    withColumns(MOA_FIRST, { 10: ' '.repeat(10) }),
    withColumns(MOA_FIRST, { 10: 'INVENT*D 1' }),
    withColumns(MOA_FIRST, { 10: 'invented 1' }),
  ]) {
    const refused = refusal(line);
    assert.equal(refused.what, 'airspace');
    assert.match(refused.reason, /^no usable designation$/);
    assert.equal(refused.airspaceOf, undefined);
  }
});

test('what a boundary can do without is left out, and the record is still read', () => {
  // The radius of an arc is the distance from its centre to its point, and its bearing the direction: both can be worked out.
  const bare = airspace(withColumns(ROUND, { 71: '    ', 75: '    ' }));
  assert.deepEqual([bare.via, bare.arcRadius, bare.arcBearing], ['R', null, null]);
  close(bare.arcCenter?.lat, dms(33, 40, 30), 'latitude of the centre');
  assert.equal(airspace(withColumns(ROUND, { 71: '0000' })).arcRadius, null, 'no arc has a radius of nothing');
  assert.equal(airspace(withColumns(ROUND, { 71: '10.0', 75: 'EAST' })).arcBearing, null);
  // A straight side has no centre, radius or bearing, whatever stands in those columns, and nothing there spoils it.
  const side = airspace(withColumns(OUT, { 52: 'N33403000W117520600', 71: '0040', 75: '0900' }));
  assert.deepEqual([side.via, side.arcCenter, side.arcRadius, side.arcBearing], ['G', null, null, null]);
  assert.equal(airspace(withColumns(IN, { 52: 'N99999999', 71: 'FAR ' })).via, 'H');
  // A circle has no point, and no bearing to one.
  const circle = airspace(withColumns(CIRCLE, { 33: 'N33363016W117520600', 75: '1800' }));
  assert.deepEqual([circle.via, circle.position, circle.arcRadius, circle.arcBearing], ['C', null, 4, null]);
  assert.equal(airspace(withColumns(CIRCLE, { 33: 'NOWHERE' })).position, null);
  // Neither does a name, a type or a class that is missing.
  const nameless = airspace(withColumns(CIRCLE, { 9: ' ', 17: ' ', 94: ' '.repeat(30) }));
  assert.deepEqual([nameless.code, nameless.classification, nameless.name], ['', '', '']);
});

test('of the lines of an airspace record only the first is read, and other airspace not at all', () => {
  // Column 25 numbers the lines: 0 for a record of one line, 1 for the first of several.
  assert.equal(airspace(withColumns(CIRCLE, { 25: '1' })).designation, 'KSNA');
  for (const line of [
    withColumns(CIRCLE, { 25: '2' }),
    withColumns(CIRCLE, { 25: ' ' }),
    withColumns(MOA_FIRST, { 25: '3' }),
    withColumns(CIRCLE, { 1: 'T' }), // a record tailored to one customer
    withColumns(CIRCLE, { 6: 'F' }), // a flight information region
    withColumns(CIRCLE, { 6: ' ' }),
    arincLine({ 1: 'SUSAUC' }),
    arincLine({ 1: 'SUSAUR' }),
  ]) {
    assert.equal(parseArincRecord(line), null, JSON.stringify(line.slice(0, 32)));
  }
  // The same columns mean other things in the two kinds: ten columns of designation, or five and a class.
  const asRestrictive = airspace(withColumns(CIRCLE, { 6: 'R' }));
  assert.deepEqual([asRestrictive.airspace, asRestrictive.designation, asRestrictive.classification], ['restrictive', 'KSNA PAC', '']);
  assert.equal(airspace(`${CIRCLE}\r`).designation, 'KSNA', 'a line ending in a carriage return');
  assert.equal(refusal(CIRCLE.slice(0, 120)).what, 'line');
});

test('no line of an airspace record makes the reader throw', () => {
  const odd = [
    'SUSAUC'.padEnd(132, '9'),
    'SUSAUR'.padEnd(132, '9'),
    'SUSAUC'.padEnd(132, '\u0000'),
    `SUSAUR${'é'.repeat(18)}0${'é'.repeat(107)}`,
    withColumns(CIRCLE, { 33: 'E'.repeat(100) }),
    withColumns(BACK, { 33: '\u0000'.repeat(100) }),
    'SUSAURK2M'.padEnd(24, 'Z').padEnd(132, '0'),
    controlledLine('A', 'KSNA', 'C', 'A', '0010', 'CE', { 52: '-------------------', 71: '----', 82: 'FLFLFLFLFLFL' }),
    restrictiveLine('R', '          ', 'A', '0010', 'RE', { 33: 'N00000000W000000000', 52: 'S90000000E180000000', 71: '9999', 75: '9999' }),
  ];
  for (const line of odd) assert.doesNotThrow(() => parseArincRecord(line), line.slice(0, 32));
});
