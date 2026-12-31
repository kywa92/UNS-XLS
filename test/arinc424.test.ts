/**
 * Reading ARINC 424 lines and the dates of AIRAC cycles. The lines are made
 * by hand (test/support/arinc.ts), in the columns the standard gives them.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { airacDates } from '../src/core/navdb/airac.ts';
import type { ArincRecord, ArincRefusal } from '../src/core/navdb/arinc424.ts';
import { parseArincHeader, parseArincRecord } from '../src/core/navdb/arinc424.ts';
import { regionLabel } from '../src/core/navdb/regions.ts';
import { dm } from './fixtures/nav.ts';
import {
  airwayLine,
  arincLine,
  ENROUTE_WAYPOINT,
  FAA_HEADER,
  H19R_APPROACH,
  I19R_APPROACH,
  ILS_DME,
  KSNA_AIRPORT,
  KSNA_LOCALIZER,
  KSNA_RUNWAYS,
  ksnaRunway,
  legLine,
  TERMINAL_WAYPOINT,
  TEST1_DEPARTURE,
  TEST2_ARRIVAL,
  TRM_PORTUGAL,
  TRM_USA,
  V999,
  ZZ_NDB,
  ZZ_NDB_AT_KSNA,
} from './support/arinc.ts';

/** The record of a line that must be one. */
function record<T extends ArincRecord['type']>(line: string, type: T): Extract<ArincRecord, { type: T }> {
  const parsed = parseArincRecord(line);
  assert.ok(parsed !== null && parsed.type === type, `expected a ${type} record, got ${JSON.stringify(parsed)}`);
  return parsed as Extract<ArincRecord, { type: T }>;
}

function refusal(line: string): ArincRefusal {
  const parsed = parseArincRecord(line);
  assert.ok(parsed !== null && parsed.type === 'refused', `expected a refusal, got ${JSON.stringify(parsed)}`);
  return parsed;
}

function close(actual: number, expected: number, what: string): void {
  assert.ok(Math.abs(actual - expected) < 1e-6, `${what}: ${actual} is not ${expected}`);
}

/** Put other text at some columns of a line that is otherwise good. */
function withColumns(line: string, fields: Record<number, string>): string {
  const characters = [...line];
  for (const [column, text] of Object.entries(fields)) [...text].forEach((character, index) => (characters[Number(column) - 1 + index] = character));
  return characters.join('');
}

test('AIRAC cycles begin 28 days apart, and the year decides how many there are', () => {
  assert.deepEqual(airacDates('2401'), { effective: '2024-01-25', expires: '2024-02-22' });
  assert.deepEqual(airacDates('2501'), { effective: '2025-01-23', expires: '2025-02-20' });
  assert.deepEqual(airacDates('2613'), { effective: '2026-12-24', expires: '2027-01-21' });
  // 2020 was a year of fourteen cycles: the first began on 2 January and the last on 31 December.
  assert.deepEqual(airacDates('2001'), { effective: '2020-01-02', expires: '2020-01-30' });
  assert.deepEqual(airacDates('2014'), { effective: '2020-12-31', expires: '2021-01-28' });
  assert.equal(airacDates('2614'), null, '2026 has thirteen');
  for (const notACycle of ['', '26', '26130', '2600', '2615', 'ABCD', '26-1']) assert.equal(airacDates(notACycle), null, notACycle);
});

test('the header gives the cycle, the number of records and the first day in force', () => {
  assert.deepEqual(parseArincHeader(FAA_HEADER), { cycle: '2613', records: 12, effective: '2026-12-24' });
  // A header that gives no date in words still names its cycle.
  assert.deepEqual(parseArincHeader([FAA_HEADER[0] as string]), { cycle: '2613', records: 12, effective: null });
  assert.equal(parseArincHeader([]), null);
  assert.equal(parseArincHeader([arincLine({ 1: 'HDR01FAACIFP18', 36: 'ABCD' })]), null, 'a cycle that is not four digits');
  const impossible = arincLine({ 1: 'HDR04', 39: 'VOLUME 2613  EFFECTIVE 31 FEB 2026' });
  assert.equal(parseArincHeader([FAA_HEADER[0] as string, impossible])?.effective, null, 'a day the month does not have');
});

test('an airport: identifier, region, position, variation, elevation and name', () => {
  const airport = record(KSNA_AIRPORT, 'airport');
  assert.equal(airport.ident, 'KSNA');
  assert.equal(airport.region, 'K2');
  assert.equal(airport.area, 'USA');
  assert.equal(airport.iata, 'SNA');
  close(airport.position.lat, dm(33, 40.5), 'latitude');
  close(airport.position.lon, dm(-117, 52.1), 'longitude');
  assert.equal(airport.variation, 12);
  assert.equal(airport.elevation, 56);
  assert.equal(airport.longestRunwayFeet, 5700);
  assert.equal(airport.longestRunwaySurface, 'H', 'hard');
  assert.equal(airport.name, 'JOHN WAYNE/ORANGE COUNTY');
  // Each value is in its own columns and nothing of its neighbours: three digits of hundreds of feet, a sign in the elevation.
  const other = record(withColumns(KSNA_AIRPORT, { 17: 'X', 28: '129', 57: '-0210', 62: '9' }), 'airport');
  assert.equal(other.longestRunwayFeet, 12_900);
  assert.equal(other.elevation, -210);
  assert.equal(other.iata, 'SNA');
});

test('a runway: its airport, threshold, length, bearing and elevation', () => {
  const runway = record(KSNA_RUNWAYS[3] as string, 'runway');
  assert.equal(runway.ident, 'RW19R');
  assert.equal(runway.airport, 'KSNA');
  close(runway.position.lat, dm(33, 40.89), 'latitude');
  close(runway.position.lon, dm(-117, 51.9), 'longitude');
  assert.equal(runway.lengthFeet, 5700);
  assert.equal(runway.bearing, 196);
  assert.equal(runway.bearingIsTrue, false);
  assert.equal(runway.thresholdElevation, 54);
  assert.equal(runway.widthFeet, 150);

  const trueBearing = record(ksnaRunway('RW36', 'N80000000W090000000', '08000', '355T'), 'runway');
  assert.equal(trueBearing.bearing, 355);
  assert.equal(trueBearing.bearingIsTrue, true);
});

test('a VHF navaid: frequency in megahertz, declination, and the elevation of its DME', () => {
  const usa = record(TRM_USA, 'vhf');
  assert.equal(usa.ident, 'TRM');
  assert.equal(usa.region, 'K2');
  assert.equal(usa.airport, null);
  assert.equal(usa.frequency, 116.2);
  assert.equal(usa.navaidClass, 'VTHW');
  close(usa.position.lat, dm(33, 37.7), 'latitude');
  close(usa.position.lon, dm(-116, 9.6), 'longitude');
  assert.equal(usa.declination, 13);
  assert.equal(usa.elevation, -110);
  assert.equal(usa.name, 'THERMAL');

  const portugal = record(TRM_PORTUGAL, 'vhf');
  assert.equal(portugal.region, 'LP');
  assert.equal(portugal.area, 'EUR');
  assert.equal(portugal.declination, -14);
  assert.equal(portugal.elevation, 172);

  // A station with no VOR is where its DME is, and its class keeps the blank that says so.
  const dme = record(ILS_DME, 'vhf');
  assert.equal(dme.navaidClass, ' ITW');
  assert.equal(dme.airport, 'KSNA');
  close(dme.position.lat, dm(33, 40.89), 'latitude of the DME');
});

test('an NDB: frequency in kilohertz, and its airport when it is filed under one', () => {
  const enroute = record(ZZ_NDB, 'ndb');
  assert.equal(enroute.ident, 'ZZ');
  assert.equal(enroute.frequency, 278);
  assert.equal(enroute.airport, null);
  assert.equal(enroute.variation, 12);
  assert.equal(enroute.navaidClass, 'H MW');
  assert.equal(record(ZZ_NDB_AT_KSNA, 'ndb').airport, 'KSNA');
  assert.equal(record(withColumns(ZZ_NDB, { 23: '03005' }), 'ndb').frequency, 300.5);
});

test('waypoints: enroute ones stand alone, terminal ones name their airport', () => {
  const enroute = record(ENROUTE_WAYPOINT, 'waypoint');
  assert.equal(enroute.ident, 'TESTA');
  assert.equal(enroute.airport, null);
  assert.equal(enroute.waypointType, 'W');
  assert.equal(enroute.variation, 12);
  close(enroute.position.lat, 34, 'latitude');
  close(enroute.position.lon, -118, 'longitude');

  const terminal = record(TERMINAL_WAYPOINT, 'waypoint');
  assert.equal(terminal.ident, 'TESTB');
  assert.equal(terminal.airport, 'KSNA');
  assert.equal(terminal.variation, 11.2);
});

test('south and east are read as well as north and west', () => {
  const south = record(withColumns(ENROUTE_WAYPOINT, { 33: 'S33522300E151103000' }), 'waypoint');
  close(south.position.lat, -(33 + 52 / 60 + 23 / 3600), 'latitude');
  close(south.position.lon, 151 + 10 / 60 + 30 / 3600, 'longitude');
});

test('lines that are not records of a kind that is read give nothing', () => {
  for (const line of [
    '',
    'not a record at all',
    FAA_HEADER[0] as string,
    withColumns(KSNA_AIRPORT, { 1: 'T' }), // a record tailored to one customer
    withColumns(KSNA_AIRPORT, { 22: '2' }), // the second line of a record
    withColumns(TRM_USA, { 22: '3' }),
    withColumns(V999[0] as string, { 39: '2' }), // the second line of an airway record
    withColumns(I19R_APPROACH[3] as string, { 39: '2', 40: 'W' }), // the second line of a leg: levels of service
    withColumns(KSNA_LOCALIZER, { 22: '2' }),
    arincLine({ 1: 'SUSAUC' }), // airspace
    arincLine({ 1: 'SUSAAS' }), // lowest safe altitudes by square
    arincLine({ 1: 'SUSAP KSNAK2S', 14: 'TRM', 39: '0' }), // a minimum sector altitude
    arincLine({ 1: 'SUSAP KSNAK2P', 14: 'R19R', 22: '0' }), // a path point
    arincLine({ 1: 'SUSAH 00CAK2A', 22: '0', 33: 'N33403000W117520600' }), // a heliport
    arincLine({ 1: 'SUSAH 00CAK2F', 14: 'COPTER', 20: 'R', 27: '010', 39: '0', 48: 'IF' }), // and a leg of its approach
  ]) {
    assert.equal(parseArincRecord(line), null, JSON.stringify(line.slice(0, 24)));
  }
});

test('a line ending in a carriage return is read like any other', () => {
  assert.equal(record(`${KSNA_AIRPORT}\r`, 'airport').ident, 'KSNA');
});

test('a record that cannot be right is refused, with what it claimed to be and why', () => {
  const cases: Array<[string, ArincRefusal['what'], RegExp]> = [
    [KSNA_AIRPORT.slice(0, 100), 'line', /100 characters/],
    [withColumns(KSNA_AIRPORT, { 7: '    ' }), 'airport', /identifier/],
    [withColumns(KSNA_AIRPORT, { 7: 'K-NA' }), 'airport', /identifier/],
    [withColumns(KSNA_AIRPORT, { 33: 'N91000000' }), 'airport', /position/],
    [withColumns(KSNA_AIRPORT, { 33: 'N33603000' }), 'airport', /position/], // sixty minutes
    [withColumns(KSNA_AIRPORT, { 42: 'W181000000' }), 'airport', /position/],
    [withColumns(KSNA_AIRPORT, { 33: '         ' }), 'airport', /position/],
    [withColumns(KSNA_AIRPORT, { 33: 'X33403000' }), 'airport', /position/],
    [withColumns(KSNA_RUNWAYS[0] as string, { 14: 'NE   ' }), 'runway', /not a runway identifier/],
    [withColumns(KSNA_RUNWAYS[0] as string, { 33: 'N334006AA' }), 'runway', /position/],
    [withColumns(TRM_USA, { 23: '99999' }), 'vhf', /frequency/],
    [withColumns(TRM_USA, { 23: '     ' }), 'vhf', /frequency/],
    [withColumns(TRM_USA, { 33: '                   ', 56: '                   ' }), 'vhf', /position/],
    [withColumns(ZZ_NDB, { 23: '00010' }), 'ndb', /frequency/],
    [withColumns(ZZ_NDB, { 14: '    ' }), 'ndb', /identifier/],
    [withColumns(ENROUTE_WAYPOINT, { 14: 'TE*TA' }), 'waypoint', /identifier/],
    [withColumns(TERMINAL_WAYPOINT, { 7: '    ' }), 'waypoint', /airport/],
  ];
  for (const [line, what, reason] of cases) {
    const refused = refusal(line);
    assert.equal(refused.what, what, line.slice(0, 40));
    assert.match(refused.reason, reason, line.slice(0, 40));
  }
});

test('fields that are blank or malformed are left out, and the record is still read', () => {
  const bare = record(withColumns(KSNA_AIRPORT, { 14: '   ', 28: '   ', 52: '     ', 57: '     ', 94: ' '.repeat(30) }), 'airport');
  assert.equal(bare.iata, null);
  assert.equal(bare.longestRunwayFeet, null);
  assert.equal(bare.longestRunwaySurface, 'H', 'the surface is a column of its own');
  // Soft and water are surfaces; `U` is the data saying that it does not know, and anything else is nothing.
  assert.deepEqual(['S', 'W', 'U', ' ', 'X', 'h'].map((code) => record(withColumns(KSNA_AIRPORT, { 32: code }), 'airport').longestRunwaySurface), ['S', 'W', null, null, null, null]);
  assert.equal(bare.variation, null);
  assert.equal(bare.elevation, null);
  assert.equal(bare.name, '');
  // A station laid out to true north has no declination to give.
  assert.equal(record(withColumns(TRM_USA, { 75: 'T0000' }), 'vhf').declination, null);
  assert.equal(record(withColumns(TRM_USA, { 80: 'ABCDE' }), 'vhf').elevation, null);
  assert.equal(record(withColumns(KSNA_RUNWAYS[0] as string, { 23: '     ', 28: '    ', 67: '     ', 78: '   ' }), 'runway').bearing, null);
});

test('no line makes the reader throw, whatever it holds', () => {
  const odd = ['S', 'S'.repeat(131), 'S'.repeat(132), 'S'.repeat(5000), `SUSAD${'\u0000'.repeat(127)}`, `SUSAP ${'é'.repeat(126)}`, 'SUSAP KSNAK2A'.padEnd(132, '9')];
  for (const line of odd) assert.doesNotThrow(() => parseArincRecord(line));
  assert.doesNotThrow(() => parseArincHeader(['HDR01', 'HDR01'.padEnd(132, '\u0000'), 'EFFECTIVE 99 XXX 0000']));
});

test('the unit names a few regions, and gives any other by its two characters', () => {
  for (const region of ['K1', 'K2', 'K7', 'PA', 'PH']) assert.equal(regionLabel(region), 'USA', region);
  assert.equal(regionLabel('LP'), 'PORTU');
  assert.equal(regionLabel('CY'), 'CY');
  assert.equal(regionLabel('ed'), 'ED');
  assert.equal(regionLabel(''), '');
  assert.equal(regionLabel('  '), '');
});

// ------------------------------------------------------------ what joins the places

test('a fix of an airway: where it stands in the airway, and the stretch that leaves from it', () => {
  const first = record(V999[0] as string, 'airway');
  assert.deepEqual(first, {
    type: 'airway',
    ident: 'V999',
    area: 'USA',
    sequence: 100,
    fix: { ident: 'TRM', region: 'K2', kind: 'vhf' },
    ends: false,
    routeType: 'O',
    level: 'L',
    direction: '',
    courseOut: 304,
    distance: 13.4,
    courseIn: null,
    minimumAltitude: 3000,
    minimumAltitude2: null,
    maximumAltitude: 17500,
  });
  const second = record(V999[1] as string, 'airway');
  assert.deepEqual(second.fix, { ident: 'TESTA', region: 'K2', kind: 'enroute-waypoint' });
  assert.deepEqual([second.courseOut, second.distance, second.courseIn, second.minimumAltitude, second.minimumAltitude2], [305, 26.7, 303.3, 6000, 7000]);
  assert.equal(record(V999[2] as string, 'airway').ends, true, 'an E in column 41 ends a run');
  assert.equal(record(V999[3] as string, 'airway').minimumAltitude, null, 'an altitude the data does not know');
  assert.deepEqual(record(V999[4] as string, 'airway').fix, { ident: 'ZZ', region: 'K2', kind: 'ndb' });
  assert.equal(record(withColumns(V999[0] as string, { 45: 'RH', 47: 'F' }), 'airway').direction, 'F');
});

test('a leg of a departure: a heading to a distance from a navaid, then direct to a fix', () => {
  const heading = record(TEST1_DEPARTURE[0] as string, 'leg');
  assert.deepEqual(
    {
      procedure: heading.procedure,
      airport: heading.airport,
      region: heading.region,
      ident: heading.ident,
      routeType: heading.routeType,
      transition: heading.transition,
      sequence: heading.sequence,
      path: heading.path,
      fix: heading.fix,
      navaid: heading.navaid,
      course: heading.course,
      distance: heading.distance,
      transitionAltitude: heading.transitionAltitude,
    },
    {
      procedure: 'sid',
      airport: 'KSNA',
      region: 'K2',
      ident: 'TEST1',
      routeType: '2',
      transition: 'RW19R',
      sequence: 10,
      path: 'VD',
      fix: null,
      navaid: { ident: 'ISNA', region: 'K2', kind: 'vhf' },
      course: 196,
      distance: 1,
      transitionAltitude: 18000,
    },
  );
  const direct = record(TEST1_DEPARTURE[1] as string, 'leg');
  assert.deepEqual(direct.fix, { ident: 'TESTB', region: 'K2', kind: 'terminal-waypoint' });
  assert.deepEqual([direct.path, direct.turn, direct.turnMustBeFlown, direct.altitudeDescription, direct.altitude1, direct.speedLimit, direct.speedDescription], ['DF', 'L', true, '+', 3000, 250, '-']);
  assert.equal(record(TEST1_DEPARTURE[3] as string, 'leg').description, 'EE');
});

test('a leg of an arrival: an altitude to stay between, given as a flight level, and a speed', () => {
  const between = record(TEST2_ARRIVAL[1] as string, 'leg');
  assert.deepEqual([between.procedure, between.routeType, between.transition, between.altitudeDescription, between.altitude1, between.altitude2, between.speedLimit], ['star', '1', 'TRM', 'B', 19000, 17000, 280]);
  assert.deepEqual(record(TEST2_ARRIVAL[0] as string, 'leg').fix, { ident: 'TRM', region: 'K2', kind: 'vhf' });
  assert.deepEqual(record(TEST2_ARRIVAL[4] as string, 'leg').fix, { ident: 'KSNA', region: 'K2', kind: 'airport' });
  assert.equal(record(TEST2_ARRIVAL[3] as string, 'leg').altitudeDescription, '-');
});

test('the legs of an approach: the localizer it is flown on, the runway, the way down, and the hold after a miss', () => {
  const onto = record(I19R_APPROACH[2] as string, 'leg');
  assert.deepEqual([onto.procedure, onto.ident, onto.routeType, onto.transition, onto.description], ['approach', 'I19R', 'I', '', 'E  I']);
  assert.deepEqual(onto.navaid, { ident: 'ISNA', region: 'K2', kind: 'localizer' });
  assert.deepEqual([onto.theta, onto.rho, onto.altitudeDescription, onto.altitude1, onto.altitude2], [15.9, 17.3, 'J', 3500, 2200]);
  assert.deepEqual([onto.gnssIndicator, onto.qualifier1, onto.qualifier2], ['0', 'N', 'S']);

  const runway = record(I19R_APPROACH[3] as string, 'leg');
  assert.deepEqual(runway.fix, { ident: 'RW19R', region: 'K2', kind: 'runway' });
  assert.deepEqual([runway.path, runway.course, runway.courseIsTrue, runway.distance, runway.altitude1, runway.verticalAngle, runway.description], ['CF', 196, false, 6.6, 92, -3, 'GY M']);

  const climb = record(I19R_APPROACH[4] as string, 'leg');
  assert.deepEqual([climb.path, climb.fix, climb.course, climb.altitudeDescription, climb.altitude1, climb.description], ['CA', null, 196, '+', 520, '  M']);

  const hold = record(I19R_APPROACH[6] as string, 'leg');
  assert.deepEqual([hold.path, hold.turn, hold.course, hold.distance, hold.holdMinutes], ['HM', 'R', 16, null, 1]);
  assert.deepEqual(hold.fix, { ident: 'TESTA', region: 'K2', kind: 'enroute-waypoint' });
});

test('a turn of constant radius: its radius, the fix it turns about, and how exactly it must be flown', () => {
  const turn = record(H19R_APPROACH[1] as string, 'leg');
  assert.deepEqual([turn.path, turn.turn, turn.arcRadius, turn.distance, turn.rnp], ['RF', 'R', 2.5, 3.9, 0.1]);
  assert.deepEqual(turn.center, { ident: 'TESTC', region: 'K2', kind: 'enroute-waypoint' });
  // Two digits and the power of ten they are divided by.
  assert.equal(record(withColumns(H19R_APPROACH[0] as string, { 45: '100' }), 'leg').rnp, 10);
  assert.equal(record(withColumns(H19R_APPROACH[0] as string, { 45: '302' }), 'leg').rnp, 0.3);
  assert.equal(record(withColumns(H19R_APPROACH[0] as string, { 45: '   ' }), 'leg').rnp, null);
});

test('a course given to true north, a climb angle, and an altitude below the sea are read as they are meant', () => {
  const leg = record(withColumns(I19R_APPROACH[3] as string, { 71: '347T', 85: '-0050', 103: ' 250' }), 'leg');
  assert.deepEqual([leg.course, leg.courseIsTrue, leg.altitude1, leg.verticalAngle], [347, true, -50, 2.5]);
  assert.equal(record(withColumns(I19R_APPROACH[3] as string, { 85: 'NESTB' }), 'leg').altitude1, null);
});

test('a leg that cannot be right is refused, and the refusal names the procedure it spoils', () => {
  const procedure = { airport: 'KSNA', region: 'K2', kind: 'approach', ident: 'I19R' };
  const cases: Array<[string, RegExp]> = [
    [withColumns(I19R_APPROACH[1] as string, { 48: 'XX' }), /a leg of a kind that is not known/],
    [withColumns(I19R_APPROACH[1] as string, { 48: '  ' }), /a leg of a kind that is not known/],
    [withColumns(I19R_APPROACH[1] as string, { 30: '     ', 35: '  ', 37: '  ' }), /a TF leg with no fix/],
    [withColumns(I19R_APPROACH[1] as string, { 37: 'ZZ' }), /names a fix that cannot be used/],
    [withColumns(I19R_APPROACH[1] as string, { 30: 'TE*TB' }), /names a fix that cannot be used/],
    [withColumns(I19R_APPROACH[1] as string, { 37: '  ' }), /names a fix that cannot be used/], // a name, and nothing to say what kind of place it is
    [withColumns(I19R_APPROACH[2] as string, { 79: '  ' }), /names a navaid that cannot be used/],
    [withColumns(H19R_APPROACH[1] as string, { 115: 'QQ' }).replace('H19R', 'I19R'), /names a centre fix that cannot be used/],
    [withColumns(I19R_APPROACH[1] as string, { 27: '   ' }), /no sequence number/],
    [withColumns(I19R_APPROACH[1] as string, { 20: ' ' }), /does not say which part/],
    [withColumns(I19R_APPROACH[1] as string, { 21: 'TE TA' }), /a transition with an unusable name/],
  ];
  for (const [line, reason] of cases) {
    const refused = refusal(line);
    assert.equal(refused.what, 'leg');
    assert.match(refused.reason, reason);
    assert.deepEqual(refused.procedure, procedure, refused.reason);
  }
  // With no airport or no name there is no procedure to name.
  const nameless = refusal(withColumns(I19R_APPROACH[1] as string, { 14: '      ' }));
  assert.equal(nameless.procedure, undefined);
  assert.equal(refusal(withColumns(I19R_APPROACH[1] as string, { 7: '    ' })).procedure, undefined);
  // A leg that needs no fix may go without one, and one that needs none may have one.
  assert.equal(record(withColumns(I19R_APPROACH[4] as string, { 48: 'VM' }), 'leg').fix, null);
  assert.equal(record(withColumns(I19R_APPROACH[1] as string, { 48: 'VM' }), 'leg').fix?.ident, 'TESTB');
});

test('a fix of an airway that cannot be right is refused, and the refusal names the airway it spoils', () => {
  const cases: Array<[string, RegExp]> = [
    [withColumns(V999[1] as string, { 26: '    ' }), /no sequence number/],
    [withColumns(V999[1] as string, { 30: '     ' }), /names a fix that cannot be used/],
    [withColumns(V999[1] as string, { 37: 'PG' }).replace('TESTA', 'TE-TA'), /names a fix that cannot be used/],
    [withColumns(V999[1] as string, { 37: 'XX' }), /names a fix that cannot be used/],
  ];
  for (const [line, reason] of cases) {
    const refused = refusal(line);
    assert.equal(refused.what, 'airway');
    assert.match(refused.reason, reason);
    assert.equal(refused.airway, 'V999');
  }
  assert.equal(refusal(airwayLine('', '0100', 'TRM', 'K2', 'D ')).airway, undefined);
});

test('a localizer: its runway, frequency and direction, and the glide slope that goes with it', () => {
  const localizer = record(KSNA_LOCALIZER, 'localizer');
  assert.deepEqual(
    { ...localizer, position: null, glideSlope: null },
    {
      type: 'localizer',
      ident: 'ISNA',
      airport: 'KSNA',
      region: 'K2',
      area: 'USA',
      category: '1',
      frequency: 111.75,
      runway: 'RW19R',
      position: null,
      bearing: 196,
      bearingIsTrue: false,
      glideSlope: null,
      glideSlopeAngle: 3,
      declination: 12,
      crossingHeight: 51,
    },
  );
  close(localizer.position.lat, 33 + 39 / 60 + 54 / 3600, 'latitude');
  close(localizer.glideSlope?.lon ?? 0, -(117 + 52 / 60 + 2 / 3600), 'longitude of the glide slope');

  // A localizer with no glide slope, and what makes one unusable.
  const alone = record(withColumns(KSNA_LOCALIZER, { 56: ' '.repeat(19), 88: '   ', 96: '  ' }), 'localizer');
  assert.deepEqual([alone.glideSlope, alone.glideSlopeAngle, alone.crossingHeight], [null, null, null]);
  for (const [line, reason] of [
    [withColumns(KSNA_LOCALIZER, { 23: '11775' }), /frequency/],
    [withColumns(KSNA_LOCALIZER, { 28: 'NORTH' }), /names no runway/],
    [withColumns(KSNA_LOCALIZER, { 33: 'N99395400' }), /position/],
    [withColumns(KSNA_LOCALIZER, { 14: '    ' }), /identifier/],
  ] as Array<[string, RegExp]>) {
    const refused = refusal(line);
    assert.equal(refused.what, 'localizer');
    assert.match(refused.reason, reason);
  }
});

test('no line of an airway or a procedure makes the reader throw', () => {
  const odd = [
    'SUSAER'.padEnd(132, '9'),
    'SUSAER'.padEnd(132, '\u0000'),
    `SUSAP KSNAK2D${'é'.repeat(119)}`,
    'SUSAP KSNAK2F'.padEnd(132, 'Z'),
    'SUSAP KSNAK2I'.padEnd(132, '-'),
    legLine('F', 'I19R', 'I', '', '010', 'RF', { 57: '------', 71: 'TTTT', 75: 'T   ', 85: 'FLFLF', 103: '----' }),
  ];
  for (const line of odd) assert.doesNotThrow(() => parseArincRecord(line), line.slice(0, 20));
});
