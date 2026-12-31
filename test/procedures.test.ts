/**
 * Departures, arrivals and approaches without the pages: what an airport
 * offers, in the three choices the unit asks for, and the waypoints of one
 * choice; and the legs of a plan, from waypoint to waypoint.
 *
 * The data is made by hand, in the shape real data has. It is in
 * test/fixtures/procedures.ts. test/navdb-faa.test.ts holds
 * the same functions against every procedure of the FAA's file, where it is.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { planLegs, planDistanceNm } from '../src/core/fpl/legs.ts';
import type { PlanWaypoint } from '../src/core/fpl/plans.ts';
import type { ProcedureOption } from '../src/core/fpl/procedures.ts';
import { departureRunway, procedureOptions, procedureWaypoints, valuesOf } from '../src/core/fpl/procedures.ts';
import { bearingTrue } from '../src/core/geo/course.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import type { Procedure, ProcedureKind } from '../src/core/navdb/routes.ts';
import type { NavSource, WaypointRecord } from '../src/core/navdb/types.ts';
import { MemoryNavSource } from '../src/core/navdb/types.ts';
import { fixtureNav } from './fixtures/nav.ts';
import { leg, part, procedure } from './fixtures/procedures.ts';

/** A place by its name, each name somewhere else. */
function wp(ident: string, kind: WaypointRecord['kind'] = 'fix'): WaypointRecord {
  let spot = 0;
  for (const char of ident) spot = (spot * 31 + char.charCodeAt(0)) % 9973;
  return { ident, kind, region: 'USA', position: { lat: 30 + (spot % 97) / 10, lon: -100 - (spot % 89) / 10 } };
}

/** An airport with these runways, and a database of it, some places and some procedures. */
function navWith(airport: string, runways: string[], places: WaypointRecord[], procedures: Procedure[]): MemoryNavSource {
  const field: WaypointRecord = { ...wp(airport, 'airport') };
  field.continuation = runways.map((ident, i) => ({ ident, kind: 'runway', airport, position: { lat: field.position.lat + 0.01 * (i + 1), lon: field.position.lon } }));
  return new MemoryNavSource([field, ...places], '2613', null, [], procedures);
}

function pick(options: ProcedureOption[], name: string, transition: string | null, runway: string | null): ProcedureOption {
  const found = options.find((option) => option.name === name && option.transition === transition && option.runway === runway);
  assert.ok(found, `no choice ${name} / ${String(transition)} / ${String(runway)} among ${options.map((o) => `${o.name}/${String(o.transition)}/${String(o.runway)}`).join(' ')}`);
  return found;
}

/** The waypoints as one line: `IAF WAIVE, CANB, MAP RW35 | HP CANB`, the bar where the missed-approach fence is. */
function listed(waypoints: PlanWaypoint[] | null): string {
  if (waypoints === null) return 'not given';
  const name = (waypoint: PlanWaypoint): string => `${waypoint.role ? `${waypoint.role} ` : ''}${waypoint.ident}`;
  const before = waypoints.filter((waypoint) => !waypoint.missed).map(name).join(', ');
  const beyond = waypoints.filter((waypoint) => waypoint.missed).map(name).join(', ');
  return beyond === '' ? before : `${before} | ${beyond}`;
}

// --------------------------------------------------------- what is offered

test('the departures: four of them, their transitions and runways in the data\'s order', () => {
  const options = procedureOptions(fixtureNav(), 'KSEA', 'sid');
  assert.deepEqual(valuesOf(options, 'name'), ['BANGR1', 'BLUTI1', 'ELMAA5', 'SUMMA5']);
  assert.deepEqual(valuesOf(options, 'transition'), ['TOU', 'BLUIT', 'CVO', 'HQM', 'UBG', 'BKE', 'LKV']);
  assert.deepEqual(valuesOf(options, 'runway'), ['RW16L', 'RW16R', 'RW34L', 'RW34R']);
  assert.equal(options.length, 28, 'seven transitions, each from four runways');
  assert.deepEqual(valuesOf(options.filter((option) => option.name === 'ELMAA5'), 'transition'), ['CVO', 'HQM', 'UBG']);
  assert.deepEqual(valuesOf(options.filter((option) => option.transition === 'LKV'), 'name'), ['SUMMA5'], 'one departure leads to LKV');
  assert.ok(options.every((option) => option.kind === 'sid' && option.ident === option.name));
  assert.deepEqual(procedureOptions(fixtureNav(), 'KSEA', 'star'), []);
  assert.deepEqual(procedureOptions(fixtureNav(), 'KDAL', 'sid'), [], 'an airport with none');
  assert.deepEqual(procedureOptions(fixtureNav(), 'NOPE', 'approach'), []);
});

test('the arrivals: 21 transitions in the data\'s order', () => {
  const options = procedureOptions(fixtureNav(), 'KLAX', 'star');
  assert.deepEqual(valuesOf(options, 'transition'), [
    'CIVET', 'HEL', 'PGS', 'TNP', 'FIM', 'JLI', 'EHF', 'LHS', 'PMD', 'PTV', 'FICKY', 'GOATZ',
    'MALIT', 'ROSIN', 'AVE', 'DERBB', 'DINTY', 'MUDDE', 'ELKEY', 'RZS', 'VTU',
  ]);
  assert.deepEqual(valuesOf(options.filter((option) => option.transition === 'AVE'), 'name'), ['MOOR3', 'SADDE4']);
  assert.deepEqual(valuesOf(options, 'runway'), [], 'none of them is for one runway');
  assert.ok(options.every((option) => option.runway === null));
});

test('the approaches: their runways, and no ILS', () => {
  const options = procedureOptions(fixtureNav(), 'KEWK', 'approach');
  assert.deepEqual(valuesOf(options, 'runway'), ['RW17', 'RW35', 'RW06', 'RW24']);
  assert.deepEqual(valuesOf(options.filter((option) => option.runway === 'RW35'), 'name'), ['NDB', 'RNAV']);
  assert.deepEqual(valuesOf(options.filter((option) => option.runway === 'RW35' && option.name === 'NDB'), 'transition'), ['COBUS', 'PNE', 'WAIVE']);
  assert.deepEqual(valuesOf(options.filter((option) => option.runway === 'RW17'), 'name'), ['NDB'], 'the ILS to runway 17 is not offered');
  assert.ok(options.every((option) => option.ident !== 'I17'));
});

test('an approach is called by its kind, its runway is read from its name, and what needs a localizer is left out', () => {
  // The data's name for an approach, the code of its own part, and what the unit makes of it: its type and its runway.
  const cases: [string, string, string | null, string | null][] = [
    ['R35', 'R', 'RNAV', 'RW35'],
    ['R16CY', 'R', 'RNAV Y', 'RW16C'],
    ['R16CZ', 'R', 'RNAV Z', 'RW16C'],
    ['R31-Z', 'R', 'RNAV Z', 'RW31'],
    ['N17', 'N', 'NDB', 'RW17'],
    ['Q09', 'Q', 'NDBDME', 'RW09'],
    ['Q10-Y', 'Q', 'NDME Y', 'RW10'],
    ['P27', 'P', 'GPS', 'RW27'],
    ['V04', 'V', 'VOR', 'RW04'],
    ['S20-Y', 'S', 'VOR Y', 'RW20'],
    ['D35', 'D', 'VORDME', 'RW35'],
    ['D36LX', 'D', 'VDME X', 'RW36L'],
    ['T05', 'T', 'TACAN', 'RW05'],
    ['F06', 'F', 'FMS', 'RW06'],
    // To the airport and to no runway of it.
    ['VOR-A', 'S', 'VOR-A', null],
    ['RNV-B', 'R', 'RNAV-B', null],
    ['NDB-C', 'N', 'NDB-C', null],
    // Not offered: ILS, localizer, back course, LDA, an approach that needs authorization, a localizer to no runway.
    ['I16C', 'I', null, null],
    ['L22R', 'L', null, null],
    ['B27L', 'B', null, null],
    ['X19', 'X', null, null],
    ['H13LY', 'H', null, null],
    ['LOC-D', 'L', null, null],
    // A name that says nothing the unit can read.
    ['ABCDEF', 'R', null, null],
    ['R5', 'R', null, null],
  ];
  const at = wp('FAF');
  const procedures = cases.map(([ident, code]) => procedure('KXXX', 'approach', ident, [part(code, '', [leg('IF', at, 'E  F')])]));
  const options = procedureOptions(navWith('KXXX', [], [at], procedures), 'KXXX', 'approach');
  for (const [ident, , name, runway] of cases) {
    const made = options.filter((option) => option.ident === ident);
    if (name === null) assert.deepEqual(made, [], `${ident} is not offered`);
    else assert.deepEqual(made, [{ kind: 'approach', ident, name, transition: null, runway }], ident);
  }
});

test('two approaches to one runway that would be called the same: the later is called as the data calls it', () => {
  const at = wp('FAF');
  const procedures = ['S04', 'V04', 'V22'].map((ident) => procedure('KXXX', 'approach', ident, [part(ident.charAt(0), '', [leg('IF', at)])]));
  const options = procedureOptions(navWith('KXXX', [], [at], procedures), 'KXXX', 'approach');
  assert.deepEqual(options.map((option) => `${option.ident}=${option.name}`), ['S04=VOR', 'V04=V04', 'V22=VOR'], 'the same name for another runway is no clash');
});

test('the ways in to an approach are its transitions, and one that has none has none to choose', () => {
  const [a, b, f] = [wp('AAAAA'), wp('BBBBB'), wp('FFFFF')];
  const procedures = [
    procedure('KXXX', 'approach', 'R09', [part('A', 'BBBBB', [leg('IF', b)]), part('A', 'AAAAA', [leg('IF', a)]), part('R', '', [leg('IF', f)])]),
    procedure('KXXX', 'approach', 'R27', [part('R', '', [leg('IF', f)])]),
  ];
  const options = procedureOptions(navWith('KXXX', [], [a, b, f], procedures), 'KXXX', 'approach');
  assert.deepEqual(options.map((option) => `${option.runway}/${String(option.transition)}`), ['RW09/BBBBB', 'RW09/AAAAA', 'RW27/null'], 'in the order the data has them');
});

test('a part for several runways is offered for each of them, by the airport\'s own runways', () => {
  const [a, b] = [wp('AAAAA'), wp('BBBBB')];
  const both = procedure('KXXX', 'sid', 'BOTH1', [
    part('4', 'RW16B', [leg('CF', a)]),
    part('4', 'RW34L', [leg('CF', a)]),
    part('5', '', [leg('IF', a)]),
    part('6', 'BBBBB', [leg('IF', a), leg('TF', b)]),
  ]);
  const every = procedure('KXXX', 'sid', 'EVERY1', [part('1', 'ALL', [leg('CF', a)]), part('3', 'BBBBB', [leg('IF', b)])]);
  const byRunway = procedure('KXXX', 'sid', 'ROUTE1', [part('5', 'RW34R', [leg('IF', a), leg('TF', b)]), part('5', 'RW16L', [leg('IF', a)])]);
  // A part for one runway, and a part that is said to be for all of them.
  const mixed = procedure('KXXX', 'sid', 'MIXED2', [part('4', 'RW09', [leg('CF', a)]), part('5', 'ALL', [leg('TF', b)])]);
  const runways = ['RW16L', 'RW16C', 'RW16R', 'RW34L', 'RW34R', 'RW09'];
  const nav = navWith('KXXX', runways, [a, b], [both, every, byRunway, mixed]);
  const options = procedureOptions(nav, 'KXXX', 'sid');
  const runwaysOf = (name: string): (string | null)[] => options.filter((option) => option.name === name).map((option) => option.runway);
  assert.deepEqual(runwaysOf('BOTH1'), ['RW16L', 'RW16C', 'RW16R', 'RW34L'], '`RW16B` is all of the 16s, in the order the airport lists its runways');
  assert.deepEqual(runwaysOf('EVERY1'), [null], 'a part for all runways makes no runway to choose');
  assert.deepEqual(runwaysOf('ROUTE1'), ['RW16L', 'RW34R'], 'a route of its own for each runway makes it one to choose');
  assert.deepEqual(options.filter((option) => option.name === 'ROUTE1').map((option) => option.transition), [null, null]);
  assert.equal(listed(procedureWaypoints(nav, 'KXXX', pick(options, 'BOTH1', 'BBBBB', 'RW16C'))), 'AAAAA, BBBBB', 'the part for both 16s, the part all share, and the transition');
  assert.equal(listed(procedureWaypoints(nav, 'KXXX', pick(options, 'EVERY1', 'BBBBB', null))), 'AAAAA, BBBBB', 'the part for all runways, and the transition');
  assert.equal(listed(procedureWaypoints(nav, 'KXXX', pick(options, 'ROUTE1', null, 'RW34R'))), 'AAAAA, BBBBB');
  assert.equal(listed(procedureWaypoints(nav, 'KXXX', pick(options, 'ROUTE1', null, 'RW16L'))), 'AAAAA');
  assert.deepEqual(runwaysOf('MIXED2'), ['RW09']);
  assert.equal(listed(procedureWaypoints(nav, 'KXXX', pick(options, 'MIXED2', null, 'RW09'))), 'AAAAA, BBBBB', 'what is for all runways is flown from this one too');

  // A database that has no runways for the airport: the data's own names are what there is.
  const bare = new MemoryNavSource([a, b], '2613', null, [], [both]);
  assert.deepEqual(valuesOf(procedureOptions(bare, 'KXXX', 'sid'), 'runway'), ['RW16B', 'RW34L']);
});

test('an arrival with one way in is offered under the waypoint it begins at', () => {
  const [first, next, other, last] = [wp('FIRST'), wp('NEXT'), wp('OTHER'), wp('LAST')];
  const single = procedure('KXXX', 'star', 'ONLY2', [part('2', '', [leg('IF', first), leg('TF', next)]), part('3', 'RW09', [leg('IF', next), leg('TF', last)])]);
  const several = procedure('KXXX', 'star', 'MANY3', [part('4', 'OTHER', [leg('IF', other), leg('TF', next)]), part('5', '', [leg('IF', next)])]);
  const headingFirst = procedure('KXXX', 'star', 'VECT1', [part('2', '', [leg('VM', null), leg('TF', next)])]);
  const nowhere = procedure('KXXX', 'star', 'NONE1', [part('2', '', [leg('VM', null)])]);
  const nav = navWith('KXXX', ['RW09'], [first, next, other, last], [single, several, headingFirst, nowhere]);
  const options = procedureOptions(nav, 'KXXX', 'star');
  assert.deepEqual(options.map((option) => `${option.name}/${String(option.transition)}/${String(option.runway)}`), ['ONLY2/FIRST/RW09', 'MANY3/OTHER/null', 'VECT1/NEXT/null']);
  assert.equal(listed(procedureWaypoints(nav, 'KXXX', pick(options, 'ONLY2', 'FIRST', 'RW09'))), 'FIRST, NEXT, LAST', 'the part all share, and then the part for the runway');

  // The same when the database cannot give the arrival whole: it is not offered.
  const broken: NavSource = { info: nav.info, find: (ident, near) => nav.find(ident, near), nearestAirports: () => [], airway: () => [], procedures: (airport) => nav.procedures(airport), procedure: () => null };
  assert.deepEqual(procedureOptions(broken, 'KXXX', 'star').map((option) => option.name), ['MANY3']);
});

// ------------------------------------------------------------- waypoints

test('the waypoints of a departure and an arrival', () => {
  const nav = fixtureNav();
  const sids = procedureOptions(nav, 'KSEA', 'sid');
  const elmaa = pick(sids, 'ELMAA5', 'HQM', 'RW16L');
  const waypoints = procedureWaypoints(nav, 'KSEA', elmaa);
  assert.equal(listed(waypoints), 'ELMAA, HQM', 'the heading from the runway names no place');
  assert.ok(waypoints?.every((waypoint) => waypoint.procedure === 'sid' && waypoint.role === undefined && waypoint.missed === undefined));
  assert.equal(waypoints?.[1]?.frequency, 117.7, 'each is the whole record, as if it had been typed and confirmed');
  assert.equal(listed(procedureWaypoints(nav, 'KSEA', pick(sids, 'SUMMA5', 'LKV', 'RW34R'))), 'SUMMA, LKV');
  // The runway a departure is flown from is the waypoint its plan begins with, and is not in its own list.
  const runway = departureRunway(nav, 'KSEA', elmaa);
  assert.deepEqual({ ident: runway?.ident, kind: runway?.kind, airport: runway?.airport, procedure: runway?.procedure }, { ident: 'RW16L', kind: 'runway', airport: 'KSEA', procedure: 'sid' });

  const stars = procedureOptions(nav, 'KLAX', 'star');
  assert.equal(listed(procedureWaypoints(nav, 'KLAX', pick(stars, 'MOOR3', 'AVE', null))), 'AVE, DERBB, REYES, PIRUE, FIM, PAULA, ILEAN, WAKER');
  assert.equal(listed(procedureWaypoints(nav, 'KLAX', pick(stars, 'MOOR3', 'DERBB', null))), 'DERBB, REYES, PIRUE, FIM, PAULA, ILEAN, WAKER', 'a way in that begins where the ways meet');
  assert.equal(departureRunway(nav, 'KLAX', pick(stars, 'MOOR3', 'AVE', null)), null, 'an arrival begins at no runway');
});

test('the waypoints of an approach, with what each is to it and the fence', () => {
  const nav = fixtureNav();
  const options = procedureOptions(nav, 'KEWK', 'approach');
  const ndb = procedureWaypoints(nav, 'KEWK', pick(options, 'NDB', 'WAIVE', 'RW35'));
  // To the beacon, a procedure turn there, the beacon again.
  assert.equal(listed(ndb), 'IAF WAIVE, CANB, PT CANB, CANB, MAP RW35 | HP CANB');
  assert.ok(ndb?.every((waypoint) => waypoint.procedure === 'approach'));
  assert.deepEqual(ndb?.map((waypoint) => waypoint.kind), ['fix', 'ndb', 'ndb', 'ndb', 'runway', 'ndb']);
  assert.equal(ndb?.[4]?.airport, 'KEWK', 'the runway is the airport\'s own');

  assert.equal(listed(procedureWaypoints(nav, 'KEWK', pick(options, 'RNAV', 'COBUS', 'RW35'))), 'IAF COBUS, FCF JOZRA, FAF EHLEK, MAP RW35 | HP GWINN', 'the step-down fix between the last two is not listed');
  assert.equal(listed(procedureWaypoints(nav, 'KEWK', pick(options, 'NDB', 'PNE', 'RW17'))), 'IAF PNE, FAF CANB, MAP RW17 | HP CANB', 'two parts meet at the beacon, and it is listed once, with what the second says of it');
});

test('how legs become waypoints', () => {
  const [a, b, c, d, hold, arc] = [wp('AAAAA'), wp('BBBBB'), wp('CCCCC'), wp('DDDDD'), wp('HOLDD'), wp('ARCCC')];
  const runway: WaypointRecord = { ident: 'RW09', kind: 'runway', airport: 'KXXX', position: { lat: 12, lon: 34 } };
  const approach = (ident: string, parts: Parameters<typeof procedure>[3]): Procedure => procedure('KXXX', 'approach', ident, parts);
  const procedures = [
    // A hold at the waypoint where the approach begins: what the leg is counts for more than what the place is.
    approach('R01', [part('A', 'AAAAA', [leg('HF', a, 'E  A')]), part('R', '', [leg('IF', a, 'E  I'), leg('TF', b, 'E  F'), leg('TF', runway, 'GY M')])]),
    // An arc, and no missed approach at all.
    approach('R02', [part('R', '', [leg('IF', a, 'E  A'), { ...leg('AF', arc), navaid: { ident: 'CCCCC', region: '', kind: 'fix', position: c.position }, rho: 40, turn: 'R' }, leg('CF', b, 'E  F'), leg('TF', runway, 'GY M')])]),
    // An arc round nobody knows what: no way from one of its ends to the other can be flown for it.
    approach('R11', [part('R', '', [leg('IF', a, 'E  A'), leg('AF', arc), leg('CF', b, 'E  F'), leg('TF', runway, 'GY M')])]),
    // A missed approach of several waypoints: the last is given, and it is tagged only if a hold ends there.
    approach('R03', [part('R', '', [leg('IF', b, 'E  F'), leg('TF', runway, 'GY M'), leg('CA', null, '  M'), leg('DF', c), leg('TF', d)])]),
    approach('R04', [part('R', '', [leg('IF', b, 'E  F'), leg('TF', runway, 'GY M'), leg('DF', c, 'E M'), leg('TF', d), leg('HM', hold)])]),
    // No final approach fix in the data: nothing is taken out before the missed approach point.
    approach('R05', [part('R', '', [leg('IF', a, 'E  A'), leg('TF', b), leg('TF', c), leg('TF', runway, 'GY M')])]),
    // Several waypoints after the final approach fix, of which only the missed approach point is listed.
    approach('R06', [part('R', '', [leg('IF', a, 'E  F'), leg('TF', b), leg('TF', c), leg('TF', runway, 'GY M'), leg('CA', null, '  M'), leg('HM', a)])]),
    // A procedure turn that the transition leads straight into, and a place twice in a row elsewhere.
    approach('R07', [part('A', 'DDDDD', [leg('IF', d, 'E  A'), leg('PI', d)]), part('R', '', [leg('CF', d), leg('TF', d), leg('TF', b, 'E  F'), leg('TF', runway, 'GY M')])]),
    // A missed approach that ends in a hold to an altitude: a hold like the others.
    approach('R08', [part('R', '', [leg('IF', b, 'E  F'), leg('TF', runway, 'GY M'), leg('CA', null, '  M'), leg('HA', hold)])]),
    // The data's other two marks for a fix where an approach begins: one with a hold, and one that is also the final approach course fix.
    approach('R09', [part('R', '', [leg('IF', a, 'E  C'), leg('TF', c, 'E  D'), leg('TF', b, 'E  F'), leg('TF', runway, 'GY M')])]),
    // The missed approach point and the hold of the missed approach at one place: on either side of the fence, it is there twice.
    approach('R10', [part('R', '', [leg('IF', b, 'E  F'), leg('TF', a, 'E  M'), leg('CA', null, '  M'), leg('HM', a)])]),
  ];
  const nav = navWith('KXXX', [], [a, b, c, d, hold, arc, runway], procedures);
  const options = procedureOptions(nav, 'KXXX', 'approach');
  const of = (runwayName: string, transition: string | null = null): string => listed(procedureWaypoints(nav, 'KXXX', pick(options, 'RNAV', transition, runwayName)));
  assert.equal(of('RW01', 'AAAAA'), 'HP AAAAA, FAF BBBBB, MAP RW09');
  assert.equal(of('RW02'), 'IAF AAAAA, ARC ARCCC, FAF BBBBB, MAP RW09');
  assert.equal(of('RW03'), 'FAF BBBBB, MAP RW09 | DDDDD');
  assert.equal(of('RW04'), 'FAF BBBBB, MAP RW09 | HP HOLDD');
  assert.equal(of('RW05'), 'IAF AAAAA, BBBBB, CCCCC, MAP RW09');
  assert.equal(of('RW06'), 'FAF AAAAA, MAP RW09 | HP AAAAA');
  assert.equal(of('RW07', 'DDDDD'), 'IAF DDDDD, PT DDDDD, DDDDD, FAF BBBBB, MAP RW09', 'the turn and the way back are waypoints of their own; the same place again after that is not');
  assert.equal(of('RW08'), 'FAF BBBBB, MAP RW09 | HP HOLDD');
  assert.equal(of('RW09'), 'IAF AAAAA, IAF CCCCC, FAF BBBBB, MAP RW09');
  assert.equal(of('RW10'), 'FAF BBBBB, MAP AAAAA | HP AAAAA');
  assert.equal(of('RW11'), 'not given');
});

test('a departure or an arrival has no tags, no fence, and not the airport itself', () => {
  const [a, b] = [wp('AAAAA'), wp('BBBBB')];
  const field = wp('KXXX', 'airport');
  // A beacon with the name of the first waypoint, somewhere else.
  const twin: WaypointRecord = { ident: 'AAAAA', kind: 'ndb', region: 'USA', position: { lat: a.position.lat + 3, lon: a.position.lon } };
  const procedures = [
    procedure('KXXX', 'sid', 'OUT1', [part('2', '', [leg('IF', field), leg('VA', null), leg('DF', a, 'E  A'), leg('HA', a), leg('FM', b), leg('VM', null)])]),
    procedure('KXXX', 'star', 'IN1', [part('1', 'AAAAA', [leg('IF', a, 'E  F'), leg('TF', b, 'E M'), leg('TF', field), leg('FM', field)])]),
    procedure('KXXX', 'sid', 'TWIN1', [part('2', '', [leg('IF', a), leg('TF', twin), leg('TF', b)])]),
    procedure('KXXX', 'approach', 'NDB-C', [part('N', '', [leg('IF', a, 'E  F'), leg('TF', field, 'A  M')])]),
  ];
  const nav = new MemoryNavSource([field, a, b, twin], '2613', null, [], procedures);
  const out = procedureWaypoints(nav, 'KXXX', pick(procedureOptions(nav, 'KXXX', 'sid'), 'OUT1', null, null));
  assert.equal(listed(out), 'AAAAA, BBBBB');
  assert.ok(out?.every((waypoint) => waypoint.role === undefined && waypoint.missed === undefined));
  assert.equal(listed(procedureWaypoints(nav, 'KXXX', pick(procedureOptions(nav, 'KXXX', 'star'), 'IN1', 'AAAAA', null))), 'AAAAA, BBBBB');
  // Two places of one name, one after the other, are two waypoints: the same name is the same place only where it is.
  const twins = procedureWaypoints(nav, 'KXXX', pick(procedureOptions(nav, 'KXXX', 'sid'), 'TWIN1', null, null));
  assert.deepEqual(twins?.map((waypoint) => `${waypoint.ident} ${waypoint.kind}`), ['AAAAA fix', 'AAAAA ndb', 'BBBBB fix']);
  // An approach may end at the airport itself, and then the airport is its missed approach point.
  assert.equal(listed(procedureWaypoints(nav, 'KXXX', pick(procedureOptions(nav, 'KXXX', 'approach'), 'NDB-C', null, null))), 'FAF AAAAA, MAP KXXX');
});

test('a procedure that names a place the database does not hold is not given at all', () => {
  const [a, b] = [wp('AAAAA'), wp('BBBBB')];
  const gone = wp('GONE');
  const nowhere = leg('TF', gone);
  if (nowhere.fix) nowhere.fix.position = null;
  const procedures = [
    procedure('KXXX', 'sid', 'LOST1', [part('2', '', [leg('IF', a), leg('TF', gone), leg('TF', b)])]),
    procedure('KXXX', 'sid', 'LOST2', [part('2', '', [leg('IF', a), nowhere])]),
    procedure('KXXX', 'sid', 'LOST3', [part('2', '', [leg('IF', { ...a, kind: 'vor' })])]),
    procedure('KXXX', 'sid', 'WHOLE1', [part('2', '', [leg('IF', a), leg('TF', b)])]),
  ];
  const nav = new MemoryNavSource([a, b], '2613', null, [], procedures);
  const options = procedureOptions(nav, 'KXXX', 'sid');
  assert.equal(listed(procedureWaypoints(nav, 'KXXX', pick(options, 'LOST1', null, null))), 'not given', 'not even the waypoints before the one that is missing');
  assert.equal(listed(procedureWaypoints(nav, 'KXXX', pick(options, 'LOST2', null, null))), 'not given', 'a place the data gives no position for');
  assert.equal(listed(procedureWaypoints(nav, 'KXXX', pick(options, 'LOST3', null, null))), 'not given', 'the name is there, but not as that kind of place');
  assert.equal(listed(procedureWaypoints(nav, 'KXXX', pick(options, 'WHOLE1', null, null))), 'AAAAA, BBBBB');
  const unknown: ProcedureOption = { kind: 'sid' as ProcedureKind, ident: 'NEVER1', name: 'NEVER1', transition: null, runway: null };
  assert.equal(procedureWaypoints(nav, 'KXXX', unknown), null);
  assert.equal(departureRunway(nav, 'KXXX', { ...unknown, runway: 'RW09' }), null, 'a runway the database does not have');
});

test('a departure that is headings from the runway has no waypoints, and is offered where it is for one runway', () => {
  const a = wp('AAAAA');
  const field = wp('KXXX', 'airport');
  const procedures = [
    // Headings from each runway, and then as the controller says.
    procedure('KXXX', 'sid', 'VECT3', [part('T', 'RW09', [leg('VA', null), leg('VM', null)]), part('T', 'RW27', [leg('VM', null)])]),
    // The same from one runway, and to a waypoint from the other.
    procedure('KXXX', 'sid', 'MIXD1', [part('1', 'RW09', [leg('CA', null), leg('VM', null)]), part('1', 'RW27', [leg('VA', null), leg('DF', a)])]),
    // Headings for all runways alike, with and without the airport named as where they begin: nothing a plan could hold.
    procedure('KXXX', 'sid', 'ALLV1', [part('1', 'ALL', [leg('VA', null), leg('VM', null)])]),
    procedure('KXXX', 'sid', 'ALLV2', [part('2', '', [leg('IF', field), leg('VM', null)])]),
    // For all runways, and a waypoint by one of its two ways out.
    procedure('KXXX', 'sid', 'ALLV3', [part('2', '', [leg('VA', null)]), part('3', 'AAAAA', [leg('DF', a)]), part('3', 'VECTR', [leg('VM', null)])]),
  ];
  const nav = navWith('KXXX', ['RW09', 'RW27'], [a], procedures);
  const options = procedureOptions(nav, 'KXXX', 'sid');
  assert.deepEqual(options.map((option) => `${option.name}/${String(option.transition)}/${String(option.runway)}`), ['VECT3/null/RW09', 'VECT3/null/RW27', 'MIXD1/null/RW09', 'MIXD1/null/RW27', 'ALLV3/AAAAA/null']);
  const vectors = pick(options, 'VECT3', null, 'RW09');
  assert.deepEqual(procedureWaypoints(nav, 'KXXX', vectors), [], 'given whole, and with no waypoint: not the same as not given');
  assert.equal(departureRunway(nav, 'KXXX', vectors)?.ident, 'RW09', 'the runway is what a plan has of it');
  assert.deepEqual(procedureWaypoints(nav, 'KXXX', pick(options, 'MIXD1', null, 'RW09')), []);
  assert.equal(listed(procedureWaypoints(nav, 'KXXX', pick(options, 'MIXD1', null, 'RW27'))), 'AAAAA');
  assert.equal(listed(procedureWaypoints(nav, 'KXXX', pick(options, 'ALLV3', 'AAAAA', null))), 'AAAAA');

  // A database that cannot give the departure whole cannot say that it has no waypoints: it is offered, and then not given.
  const broken: NavSource = { info: nav.info, find: (ident, near) => nav.find(ident, near), nearestAirports: () => [], airway: () => [], procedures: (airport) => nav.procedures(airport), procedure: () => null };
  const blind = procedureOptions(broken, 'KXXX', 'sid');
  assert.deepEqual(blind.filter((option) => option.name.startsWith('ALLV')).map((option) => `${option.name}/${String(option.transition)}`), ['ALLV1/null', 'ALLV2/null', 'ALLV3/AAAAA', 'ALLV3/VECTR']);
  assert.equal(procedureWaypoints(broken, 'KXXX', blind[0] as ProcedureOption), null);
});

// ------------------------------------------------------------------- legs

test('the legs of a plan: it begins at its first waypoint, and a track leads from each to the next', () => {
  const plan: PlanWaypoint[] = [
    { ident: 'A', kind: 'fix', position: { lat: 40, lon: -100 } },
    { ident: 'B', kind: 'fix', position: { lat: 41, lon: -100 } },
    { ident: 'C', kind: 'fix', position: { lat: 41, lon: -98 } },
  ];
  const legs = planLegs(plan);
  assert.deepEqual(legs.map((one) => [one.path, one.from, one.to]), [['IF', null, 0], ['TF', 0, 1], ['TF', 1, 2]]);
  assert.deepEqual([legs[0]?.distanceNm, legs[0]?.courseTrue], [0, null]);
  assert.ok(Math.abs((legs[1]?.distanceNm ?? 0) - 60.04) < 0.05, `one degree of latitude is sixty miles: ${legs[1]?.distanceNm}`);
  assert.ok(Math.abs(legs[1]?.courseTrue ?? 99) < 0.01, 'due north');
  assert.equal(legs[2]?.distanceNm, distanceNm({ lat: 41, lon: -100 }, { lat: 41, lon: -98 }));
  assert.equal(legs[2]?.courseTrue, bearingTrue({ lat: 41, lon: -100 }, { lat: 41, lon: -98 }));
  assert.ok((legs[2]?.courseTrue ?? 0) > 89 && (legs[2]?.courseTrue ?? 0) < 90, 'east along the great circle, which starts a little north of east');
  assert.ok(Math.abs(planDistanceNm(plan) - ((legs[1]?.distanceNm ?? 0) + (legs[2]?.distanceNm ?? 0))) < 1e-9);
  assert.deepEqual(planLegs([]), []);
  assert.equal(planDistanceNm([]), 0);
  assert.deepEqual(planLegs(plan.slice(0, 1)), [{ path: 'IF', to: 0, from: null, distanceNm: 0, courseTrue: null }]);
});

test('no leg crosses the missed-approach fence, and a turn back to the same place is a leg of no length', () => {
  const nav = fixtureNav();
  const approach = procedureWaypoints(nav, 'KEWK', pick(procedureOptions(nav, 'KEWK', 'approach'), 'NDB', 'WAIVE', 'RW35')) ?? [];
  const legs = planLegs(approach);
  // IAF WAIVE, CANB, PT CANB, CANB, MAP RW35, and beyond the fence HP CANB.
  assert.deepEqual(legs.map((one) => one.path), ['IF', 'TF', 'TF', 'TF', 'TF', 'IF']);
  assert.deepEqual(legs.map((one) => one.from), [null, 0, 1, 2, 3, null], 'beyond the fence the plan begins again');
  assert.deepEqual([legs[2]?.distanceNm, legs[2]?.courseTrue], [0, null], 'the procedure turn begins and ends at the beacon');
  assert.ok((legs[4]?.distanceNm ?? 0) > 1 && legs[4]?.courseTrue !== null);
  assert.equal(legs[5]?.distanceNm, 0);
  assert.equal(planDistanceNm(approach), (legs[1]?.distanceNm ?? 0) + (legs[4]?.distanceNm ?? 0));

  // A plan from a file may have more than one waypoint beyond its fence. It begins again once, at the first of them.
  const beyond: PlanWaypoint[] = [
    { ident: 'A', kind: 'fix', position: { lat: 40, lon: -100 }, procedure: 'approach', role: 'MAP' },
    { ident: 'B', kind: 'fix', position: { lat: 41, lon: -100 }, procedure: 'approach', missed: true },
    { ident: 'C', kind: 'fix', position: { lat: 42, lon: -100 }, procedure: 'approach', missed: true },
  ];
  assert.deepEqual(planLegs(beyond).map((one) => [one.path, one.from]), [['IF', null], ['IF', null], ['TF', 1]]);
});
