/**
 * Between a flight plan as a file gives it and a flight plan of the unit
 * (src/core/fpl/transfer.ts): what a plan that comes in is made of, what is
 * said about it, what is refused, and what a plan that goes out says.
 *
 * The plans here are given as the readers of the files would give them, not as
 * files: the formats have tests of their own, and test/plan-files.test.ts goes
 * through both.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { PlanProcedure, PlanProcedures, PlanWaypoint } from '../src/core/fpl/plans.ts';
import { ACTIVE_PLAN_CAPACITY, FlightPlans, planWaypoint, STORED_PLAN_CAPACITY } from '../src/core/fpl/plans.ts';
import type { PortableKind, PortablePlan, PortableWaypoint, WrittenFormat } from '../src/core/fpl/portable.ts';
import { airportElevation, approachWords, emptyPortablePlan, nameEnds, PLAN_FILE_LIMIT, portableWaypoint, runwayIdent, runwayParts } from '../src/core/fpl/portable.ts';
import { planProcedure, procedureOptions, procedureWaypoints } from '../src/core/fpl/procedures.ts';
import type { ImportSurroundings, PlanToPlace } from '../src/core/fpl/transfer.ts';
import { MOST_LISTED, planFromPortable, portableFromPlan, SAME_AIRPORT_NM } from '../src/core/fpl/transfer.ts';
import type { Position } from '../src/core/geo/position.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import type { NavSource, WaypointKind, WaypointRecord } from '../src/core/navdb/types.ts';
import { EMPTY_NAV_SOURCE } from '../src/core/navdb/types.ts';
import { approachNav, BASE12, DILLY } from './fixtures/approach.ts';
import { fixtureNav, fixturePlans, J501, KDAL, KHPN, KSEA, KSNA, ROUTE_TO_KHPN, TRM_PORTUGAL, TRM_USA } from './fixtures/nav.ts';
import { HOLD1, KTST, LASTY, MEETS, OTHER, transferNav, TWICE_FAR, TWICE_NEAR } from './fixtures/transfer.ts';
import { choice } from './support/approach.ts';

const NAV = transferNav();
const KIND: Readonly<Record<WaypointKind, PortableKind>> = { airport: 'airport', vor: 'vor', ndb: 'ndb', fix: 'fix', runway: 'user', marker: 'user', pilot: 'user' };
const named = (ident: string): WaypointRecord => J501.find((place) => place.ident === ident) as WaypointRecord;
const [RZS, ZONAL, BSR, OED, HQM, TOU] = ['RZS', 'ZONAL', 'BSR', 'OED', 'HQM', 'TOU'].map(named) as [WaypointRecord, WaypointRecord, WaypointRecord, WaypointRecord, WaypointRecord, WaypointRecord];
const LIT = ROUTE_TO_KHPN[0] as WaypointRecord;

/** A waypoint as a file has it. */
function wp(ident: string, kind: PortableKind, position: Position | null, more: Partial<PortableWaypoint> = {}): PortableWaypoint {
  return { ...portableWaypoint(ident, kind, position), ...more };
}

/** A place of the data as a file that knew it exactly would have it. */
function of(record: WaypointRecord, more: Partial<PortableWaypoint> = {}): PortableWaypoint {
  return wp(record.ident, KIND[record.kind], { ...record.position }, more);
}

/** The same place a little way off: so many nautical miles to the north. */
function north(record: WaypointRecord, miles: number): Position {
  return { lat: record.position.lat + miles / 60, lon: record.position.lon };
}

function portable(waypoints: PortableWaypoint[], more: Partial<PortablePlan> = {}): PortablePlan {
  return nameEnds({ ...emptyPortablePlan(), ...more, waypoints });
}

function around(more: Partial<ImportSurroundings> = {}): ImportSurroundings {
  return { nav: NAV, position: null, pilotWaypoint: () => null, pilotRoom: 999, ...more };
}

function taken(plan: PortablePlan, surroundings: ImportSurroundings = around(), target: 'stored' | 'active' = 'stored'): PlanToPlace {
  const made = planFromPortable(plan, surroundings, target);
  if (!made.ok) throw new Error(`refused: ${made.reason}`);
  return made.plan;
}

function refusal(plan: PortablePlan, surroundings: ImportSurroundings = around(), target: 'stored' | 'active' = 'stored'): string {
  const made = planFromPortable(plan, surroundings, target);
  assert.ok(!made.ok, 'taken, though it should not have been');
  return made.reason;
}

/** A plan's waypoints in a line: each by name, with what it is marked as, the tag an approach gives it, and a star beyond the fence. */
function line(waypoints: readonly PlanWaypoint[]): string {
  return waypoints.map((waypoint) => `${waypoint.ident}${waypoint.procedure === undefined ? '' : `:${waypoint.procedure}`}${waypoint.role === undefined ? '' : `(${waypoint.role})`}${waypoint.missed ? '*' : ''}`).join(' ');
}

type Choice = [airport: string, ident: string, transition: string | null, runway: string | null];

/** A plan as the unit's own pages make it: these waypoints, and then each procedure as SELECT puts it in. */
function built(base: readonly WaypointRecord[], choices: Partial<Record<PlanProcedure, Choice>>, capacity: 'stored' | 'active' = 'stored'): { waypoints: readonly PlanWaypoint[]; procedures: PlanProcedures; plans: FlightPlans; id: 1 | 'active' } {
  const plans = new FlightPlans();
  const id = capacity === 'stored' ? 1 : 'active';
  assert.ok(plans.replace(id, base.map(planWaypoint)));
  for (const kind of ['sid', 'star', 'approach'] as const) {
    const choice = choices[kind];
    if (choice === undefined) continue;
    const [airport, ident, transition, runway] = choice;
    const option = procedureOptions(NAV, airport, kind).find((known) => known.ident === ident && known.transition === transition && known.runway === runway);
    assert.ok(option, `the test data has no ${kind} ${ident} ${transition ?? ''} ${runway ?? ''} at ${airport}`);
    const own = procedureWaypoints(NAV, airport, option);
    assert.ok(own !== null);
    const whole = planProcedure(NAV, airport, option, own);
    assert.equal(plans.setProcedure(id, kind, whole.record, whole.waypoints), 'done');
  }
  return { waypoints: plans.waypoints(id), procedures: plans.procedures(id), plans, id };
}

// ================================================================== coming in

test('a waypoint that the data has at that place is the data\'s record, and one it has not is kept as the file gives it', () => {
  // The file has LIT half a mile from where the data has it, and calls it a fix. It is the VOR of the data, with all the data says of it.
  const plan = taken(portable([of(KDAL), wp('LIT', 'fix', north(LIT, 0.5)), of(KHPN)]));
  assert.deepEqual(plan.waypoints, [KDAL, LIT, KHPN].map(planWaypoint));
  assert.deepEqual([plan.procedures, [...plan.pilotWaypoints], plan.notes], [{}, [], []]);

  // Two miles off it is another place of the same name: the file's, kept with what the file says of it and nothing more.
  const off = north(LIT, 2);
  const kept = taken(portable([of(KDAL), wp('LIT', 'vor', off, { icaoRegion: 'K4' }), wp('NOSUCH', 'ndb', { lat: 36, lon: -90 }), wp('LIT', 'vor', off), of(KHPN)]));
  assert.deepEqual(kept.waypoints.slice(1, 4), [
    { ident: 'LIT', kind: 'vor', position: off, icaoRegion: 'K4' },
    { ident: 'NOSUCH', kind: 'ndb', position: { lat: 36, lon: -90 } },
    { ident: 'LIT', kind: 'vor', position: off },
  ]);
  assert.deepEqual(kept.notes, ['Not in the unit\'s navigation data, and kept as the file gives them: LIT, NOSUCH.']);
  assert.deepEqual(taken(portable([of(KDAL), wp('NOSUCH', 'ndb', { lat: 36, lon: -90 })])).notes, ['Not in the unit\'s navigation data, and kept as the file gives it: NOSUCH.']);
});

test('an airport is the same airport a little further off than anything else is: programs differ in where they put one', () => {
  const plan = taken(portable([wp('KDAL', 'airport', north(KDAL, 4)), wp('KHPN', 'airport', north(KHPN, -4.5), { elevationFt: 439 })]));
  assert.deepEqual(plan.waypoints, [KDAL, KHPN].map(planWaypoint));
  // Six miles is another airport, kept as the file gives it, its elevation too.
  const far = taken(portable([wp('KDAL', 'airport', north(KDAL, 6), { elevationFt: 487 }), of(KHPN)]));
  assert.deepEqual(far.waypoints[0], { ident: 'KDAL', kind: 'airport', position: north(KDAL, 6), elevation: 487 });
  // The wider reach is for an airport that the file calls an airport, and for nothing else of that name.
  assert.deepEqual(taken(portable([wp('LIT', 'airport', north(LIT, 3)), of(KHPN)])).waypoints[0], { ident: 'LIT', kind: 'airport', position: north(LIT, 3) });
});

test('where the data has two things of one name at one place, the one of the kind the file names is taken', () => {
  // A beacon on an airfield that has the airfield's name, as many have.
  const field: WaypointRecord = { ident: 'FLD', kind: 'airport', position: { lat: 40, lon: -100 }, name: 'FIELD' };
  const beacon: WaypointRecord = { ident: 'FLD', kind: 'ndb', position: { lat: 40.005, lon: -100 }, frequency: 350 };
  for (const records of [[field, beacon], [beacon, field]]) {
    const surroundings = around({ nav: transferNav({ records }) });
    const kind = (asked: PortableKind): string | undefined => taken(portable([of(KDAL), wp('FLD', asked, { lat: 40.002, lon: -100 })]), surroundings).waypoints[1]?.kind;
    assert.deepEqual([kind('airport'), kind('ndb')], ['airport', 'ndb']);
    // A kind that neither is: it is still that place, and the nearer of the two is taken.
    assert.ok(['airport', 'ndb'].includes(kind('vor') ?? ''));
  }
});

test('of two places of one name the one where the file says it is, is taken', () => {
  assert.deepEqual(taken(portable([of(KSNA), wp('TRM', 'vor', TRM_USA.position)])).waypoints[1], planWaypoint(TRM_USA));
  assert.deepEqual(taken(portable([of(KSNA), wp('TRM', 'vor', north(TRM_PORTUGAL, 0.9))])).waypoints[1], planWaypoint(TRM_PORTUGAL));
});

test('a place the file gives by position alone is a waypoint of the pilot\'s own, named as the file names it where the unit can', () => {
  const here = { lat: 40, lon: -100 };
  const there = { lat: 41, lon: -101 };
  const plan = taken(
    portable([
      of(KDAL),
      wp('MYPT', 'user', here),
      wp('+41.000_-101.000', 'user', there),
      wp('3530N', 'user', { lat: 35.5, lon: -99 }),
      wp('A VERY LONG NAME', 'user', { lat: 42, lon: -102 }),
      wp('my-pt', 'user', here), // the same place, by what is the same name once it is one the unit can have
      wp('MYPT', 'user', there), // and a second place that wants a name that is taken
      of(KHPN),
    ]),
  );
  assert.deepEqual(plan.waypoints.slice(1, -1), [
    { ident: 'MYPT', kind: 'pilot', position: here },
    { ident: 'WPT001', kind: 'pilot', position: there },
    { ident: 'WPT002', kind: 'pilot', position: { lat: 35.5, lon: -99 } },
    { ident: 'AVERYL', kind: 'pilot', position: { lat: 42, lon: -102 } },
    { ident: 'MYPT', kind: 'pilot', position: here },
    { ident: 'MYPT1', kind: 'pilot', position: there },
  ]);
  assert.deepEqual([...plan.pilotWaypoints], [['MYPT', here], ['WPT001', there], ['WPT002', { lat: 35.5, lon: -99 }], ['AVERYL', { lat: 42, lon: -102 }], ['MYPT1', there]]);
  assert.deepEqual(plan.notes, ['Places of the pilot\'s own: WPT001 (in the file: +41.000_-101.000), WPT002 (in the file: 3530N), AVERYL (in the file: A VERY LONG NAME), MYPT (in the file: my-pt), MYPT1 (in the file: MYPT).']);
});

test('a name that a place of the data has, or that the pilot has given to another place, is not given again', () => {
  const here = { lat: 40, lon: -100 };
  const mine = new Map<string, Position>([['HOME', { lat: 39, lon: -99 }], ['HOME1', { lat: 38, lon: -98 }], ['CABIN', { lat: 40.00005, lon: -100 }]]);
  const surroundings = around({ pilotWaypoint: (ident) => mine.get(ident) ?? null, pilotRoom: 2 });
  const plan = taken(portable([of(KDAL), wp('LIT', 'user', here), wp('HOME', 'user', here), wp('CABIN', 'user', here), wp('HOME', 'user', { lat: 39, lon: -99 }), of(KHPN)]), surroundings);
  // LIT is a beacon elsewhere, HOME and HOME1 are the pilot's elsewhere. CABIN is the pilot's and is here, to within a few metres: it is that waypoint, where the unit has it.
  assert.deepEqual(plan.waypoints.slice(1, -1).map((waypoint) => [waypoint.ident, waypoint.kind, waypoint.position]), [
    ['LIT1', 'pilot', here],
    ['HOME2', 'pilot', here],
    ['CABIN', 'pilot', { lat: 40.00005, lon: -100 }],
    ['HOME', 'pilot', { lat: 39, lon: -99 }],
  ]);
  // Only what is new to the unit comes with the plan.
  assert.deepEqual([...plan.pilotWaypoints.keys()], ['LIT1', 'HOME2']);
  // And the unit must have room for it.
  assert.equal(
    refusal(portable([of(KDAL), wp('A1', 'user', here), wp('A2', 'user', { lat: 41, lon: -100 }), wp('A3', 'user', { lat: 42, lon: -100 })]), surroundings),
    'The file has 3 places of the pilot\'s own that are new to the unit, and the unit has room for 2 more.',
  );
});

test('a place the file gives by position is the data\'s own where the data has it there by that name, whatever the file calls it', () => {
  const runway = KTST.continuation?.[0] as WaypointRecord;
  const plan = taken(portable([of(KDAL), wp('RW09', 'user', runway.position), wp('HQM', 'user', north(HQM, 0.2)), of(KHPN)]));
  assert.deepEqual(plan.waypoints.slice(1, 3), [planWaypoint(runway), planWaypoint(HQM)]);
  assert.equal(plan.pilotWaypoints.size, 0);
});

test('what has a name the unit could not show becomes a waypoint of the pilot\'s own', () => {
  const plan = taken(portable([wp('KLONGNAME', 'airport', { lat: 40, lon: -100 }), wp('AB-CD', 'fix', { lat: 41, lon: -100 }), of(KHPN)]));
  assert.deepEqual(plan.waypoints.slice(0, 2), [{ ident: 'KLONGN', kind: 'pilot', position: { lat: 40, lon: -100 } }, { ident: 'ABCD', kind: 'pilot', position: { lat: 41, lon: -100 } }]);
  assert.deepEqual(plan.notes, ['Places of the pilot\'s own: KLONGN (in the file: KLONGNAME), ABCD (in the file: AB-CD).']);
  assert.deepEqual(taken(portable([of(KDAL), wp('+40.000_-100.000', 'user', { lat: 40, lon: -100 })])).notes, ['A place of the pilot\'s own: WPT001 (in the file: +40.000_-100.000).']);
});

test('a place that the file names without saying where it is, is looked up in the data', () => {
  const plan = taken(portable([wp('KSEA', 'airport', null), wp('HQM', 'vor', null, { icaoRegion: 'K1' }), wp('ZONAL', 'fix', null), wp('KTST', 'airport', null)]));
  assert.deepEqual(plan.waypoints, [KSEA, HQM, ZONAL, KTST].map(planWaypoint));
  assert.deepEqual(plan.notes, []);
  // What the file calls an intersection the data may know as a beacon. An airport is nothing but an airport.
  assert.deepEqual(taken(portable([of(KSEA), wp('HQM', 'fix', null)])).waypoints[1], planWaypoint(HQM));
  assert.equal(refusal(portable([wp('HQM', 'airport', null), of(KTST)])), 'HQM is not in the unit\'s navigation data, and the file does not say where it is.');
  assert.equal(refusal(portable([wp('KSEA', 'vor', null), of(KTST)])), 'KSEA is not in the unit\'s navigation data, and the file does not say where it is.');
  // A runway is no place a file of that kind names, whatever its name.
  assert.equal(refusal(portable([of(KTST), wp('RW09', 'fix', null)])), 'RW09 is not in the unit\'s navigation data, and the file does not say where it is.');
  assert.equal(
    refusal(portable([wp('KNONE', 'airport', null), wp('NOSUCH', 'fix', null), wp('KNONE', 'airport', null), wp('ALSONO', 'vor', null)])),
    'KNONE, NOSUCH, ALSONO are not in the unit\'s navigation data, and the file does not say where they are.',
  );
  assert.equal(
    refusal(portable([wp('KSEA', 'airport', null), wp('HQM', 'vor', null)]), around({ nav: EMPTY_NAV_SOURCE })),
    'KSEA, HQM are not in the unit\'s navigation data, and the file does not say where they are.',
  );
  // A sentence has room for eight names. The ninth and those after it are counted.
  const none = (count: number): string => refusal(portable(Array.from({ length: count }, (_, index) => wp(`NO${index}`, 'fix', null))));
  assert.equal(none(8), 'NO0, NO1, NO2, NO3, NO4, NO5, NO6, NO7 are not in the unit\'s navigation data, and the file does not say where they are.');
  assert.equal(none(9), 'NO0, NO1, NO2, NO3, NO4, NO5, NO6, NO7 and 1 more are not in the unit\'s navigation data, and the file does not say where they are.');
  assert.equal(none(11), 'NO0, NO1, NO2, NO3, NO4, NO5, NO6, NO7 and 3 more are not in the unit\'s navigation data, and the file does not say where they are.');
});

test('of several places of one name, those are taken that make the plan shortest', () => {
  const twice = (...places: PortableWaypoint[]): PlanWaypoint | undefined => taken(portable(places)).waypoints.find((waypoint) => waypoint.ident === 'TWICE');
  // On the way down the coast it is the one in California. On the way to the north of Canada it is the one there.
  assert.deepEqual(twice(of(KSEA), wp('TWICE', 'fix', null), of(KTST)), planWaypoint(TWICE_NEAR));
  assert.deepEqual(twice(wp('FARN', 'user', { lat: 60, lon: -100 }), wp('TWICE', 'fix', null), wp('FARS', 'user', { lat: 52, lon: -100 })), planWaypoint(TWICE_FAR));
  // What comes after decides as much as what comes before.
  assert.deepEqual(twice(wp('TWICE', 'fix', null), wp('FARS', 'user', { lat: 52, lon: -100 })), planWaypoint(TWICE_FAR));
  assert.deepEqual(twice(wp('TWICE', 'fix', null), of(KTST)), planWaypoint(TWICE_NEAR));
  // The region, where the file gives it, decides before any distance does.
  assert.deepEqual(twice(of(KSEA), wp('TWICE', 'fix', null, { icaoRegion: 'CY' }), of(KTST)), planWaypoint(TWICE_FAR));
  assert.deepEqual(twice(of(KSEA), wp('TWICE', 'fix', null, { icaoRegion: 'ZZ' }), of(KTST)), planWaypoint(TWICE_NEAR), 'a region that none of them is in decides nothing');
  // Two in a row are the same one, not one of each.
  const both = taken(portable([wp('TWICE', 'fix', null), wp('TWICE', 'fix', null), of(KTST)])).waypoints;
  assert.deepEqual(both.slice(0, 2), [planWaypoint(TWICE_NEAR), planWaypoint(TWICE_NEAR)]);
  // The last waypoint of a plan is chosen by what leads to it, like any other.
  assert.deepEqual(twice(wp('FARS', 'user', { lat: 52, lon: -100 }), wp('TWICE', 'fix', null)), planWaypoint(TWICE_FAR));
  // A waypoint that the data has once is where it is, and what follows is chosen from there.
  assert.deepEqual(twice(wp('HQM', 'vor', null), wp('TWICE', 'fix', null)), planWaypoint(TWICE_NEAR));
  // It is the whole way that is shortest, not each step: two names with two places each, the far ones close together.
  const pairNear: WaypointRecord = { ident: 'PAIR', kind: 'fix', position: { lat: 36.7, lon: -121 } };
  const pairFar: WaypointRecord = { ident: 'PAIR', kind: 'fix', position: { lat: 55.001, lon: -100 } };
  for (const records of [[pairNear, pairFar], [pairFar, pairNear]]) {
    const way = taken(portable([of(KTST), wp('TWICE', 'fix', null), wp('PAIR', 'fix', null)]), around({ nav: transferNav({ records }) })).waypoints;
    assert.deepEqual(way.slice(1), [planWaypoint(TWICE_NEAR), planWaypoint(pairNear)]);
  }
  // Two places that are as good as each other: the first the data has is taken, whichever that is.
  const left: WaypointRecord = { ident: 'EQUAL', kind: 'fix', position: { lat: 10, lon: -1 } };
  const right: WaypointRecord = { ident: 'EQUAL', kind: 'fix', position: { lat: 10, lon: 1 } };
  for (const records of [[left, right], [right, left]]) {
    const way = taken(portable([wp('EQUAL', 'fix', null), wp('NORTH', 'user', { lat: 20, lon: 0 })]), around({ nav: transferNav({ records }) })).waypoints;
    assert.deepEqual(way[0], planWaypoint(records[0] as WaypointRecord));
  }
  // With nothing else to go by, the nearest to where the unit is, and with no such place either, the first the data has.
  const alone = (position: Position | null): PlanWaypoint | undefined => taken(portable([wp('TWICE', 'fix', null)]), around({ position })).waypoints[0];
  assert.deepEqual(alone({ lat: 56, lon: -101 }), planWaypoint(TWICE_FAR));
  assert.deepEqual(alone({ lat: 36, lon: -121 }), planWaypoint(TWICE_NEAR));
  assert.deepEqual(alone(null), planWaypoint(TWICE_NEAR));
});

test('a plan of more waypoints than the unit holds is refused, with what it has and what would hold it', () => {
  const many = (count: number): PortablePlan => portable(Array.from({ length: count }, (_, index) => wp(`P${index}`, 'fix', { lat: 30 + index * 0.1, lon: -100 })));
  assert.equal(taken(many(STORED_PLAN_CAPACITY)).waypoints.length, 50);
  assert.equal(refusal(many(STORED_PLAN_CAPACITY + 1)), 'The plan has 51 waypoints, and a stored flight plan holds 50. The active flight plan holds 100.');
  assert.equal(taken(many(ACTIVE_PLAN_CAPACITY), around(), 'active').waypoints.length, 100);
  assert.equal(refusal(many(ACTIVE_PLAN_CAPACITY + 1), around(), 'active'), 'The plan has 101 waypoints, and the active flight plan holds 100.');
  assert.equal(refusal(many(MOST_LISTED + 1)), 'The file lists 1001 waypoints, which is more than any flight plan has.');
  assert.equal(refusal(many(MOST_LISTED)), 'The plan has 1000 waypoints, and a stored flight plan holds 50. The active flight plan holds 100.');
  assert.equal(refusal(portable([])), 'The file lists no waypoints.');
});

// -------------------------------------------------------------------- airways

test('where a file names the airway to a waypoint and does not list what lies on it, the waypoints between are put in', () => {
  // J501 runs RZS, ZONAL, BSR, PESCA, PYE, NIECE, COPPO, OED, HQM and on. From HQM down to RZS, seven lie between.
  const down = taken(portable([of(KSEA), of(HQM), of(RZS, { airway: 'J501' }), of(KTST)]));
  assert.equal(line(down.waypoints), 'KSEA HQM OED COPPO NIECE PYE PESCA BSR ZONAL RZS KTST');
  assert.deepEqual(down.waypoints.slice(2, 9), ['OED', 'COPPO', 'NIECE', 'PYE', 'PESCA', 'BSR', 'ZONAL'].map(named).map(planWaypoint), 'each is the data\'s record');
  assert.deepEqual(down.notes, ['Airway J501 from HQM to RZS: the 7 waypoints between them were put in.']);
  // The other way along it, and a stretch with one waypoint between.
  const up = taken(portable([of(KTST), of(RZS), of(BSR, { airway: 'J501' }), of(TOU, { airway: 'J501' }), of(KSEA)]));
  assert.equal(line(up.waypoints), 'KTST RZS ZONAL BSR PESCA PYE NIECE COPPO OED HQM HQM31 TOU KSEA');
  assert.deepEqual(up.notes, ['Airway J501 from RZS to BSR: the waypoint between them was put in.', 'Airway J501 from BSR to TOU: the 7 waypoints between them were put in.']);
});

test('a file that lists every waypoint of the airway gets nothing put in, and nothing is said', () => {
  const listed = taken(portable([of(KSEA), of(HQM), of(OED, { airway: 'J501' }), of(named('COPPO'), { airway: 'J501' }), of(named('NIECE'), { airway: 'J501' }), of(KTST)]));
  assert.equal(line(listed.waypoints), 'KSEA HQM OED COPPO NIECE KTST');
  assert.deepEqual(listed.notes, []);
  // Twice the same waypoint is no stretch either.
  assert.equal(line(taken(portable([of(HQM), of(HQM, { airway: 'J501' })])).waypoints), 'HQM HQM');
});

test('an airway the data does not have, or that does not join the two, joins them directly, and it says so', () => {
  const unknown = taken(portable([of(KSEA), of(HQM), of(RZS, { airway: 'UL607' }), of(BSR, { airway: 'UL607' }), of(named('PYE'), { airway: 'Q1' }), of(KTST)]));
  assert.equal(line(unknown.waypoints), 'KSEA HQM RZS BSR PYE KTST');
  assert.deepEqual(unknown.notes, ['The unit\'s navigation data has no airway UL607, Q1: the waypoints that the file lists on them are joined directly.']);
  assert.deepEqual(taken(portable([of(HQM), of(RZS, { airway: 'UL607' })])).notes, ['The unit\'s navigation data has no airway UL607: the waypoints that the file lists on it are joined directly.']);

  // LIT is not on J501, and neither is a waypoint that the data does not have.
  const apart = taken(portable([of(HQM), of(LIT, { airway: 'J501' }), wp('NEWFX', 'fix', { lat: 40, lon: -110 }, { airway: 'J501' })]));
  assert.equal(line(apart.waypoints), 'HQM LIT NEWFX');
  assert.deepEqual(apart.notes, [
    'Not in the unit\'s navigation data, and kept as the file gives it: NEWFX.',
    'Airway J501 does not join HQM and LIT in the unit\'s navigation data: the two are joined directly.',
    'Airway J501 does not join LIT and NEWFX in the unit\'s navigation data: the two are joined directly.',
  ]);
});

test('the airway of the first waypoint leads from nowhere, and what is the name of a procedure is no airway', () => {
  const plan = taken(portable([of(HQM, { airway: 'J501' }), of(RZS, { airway: 'TESTY2' }), of(KTST, { airway: 'NOSUCH1' })], { star: { name: 'TESTY2', transition: 'RZS', runway: null }, sid: { name: 'NOSUCH1', transition: null, runway: null } }));
  assert.equal(line(plan.waypoints), 'HQM RZS:star MEETS:star LASTY:star KTST');
  assert.deepEqual(plan.notes, ['The departure NOSUCH1 is named in the file, and the plan does not begin at an airport. It was left out: choose one on the unit with DEPART.', 'The arrival TESTY2 by way of RZS was put in from the unit\'s navigation data.']);
});

// ----------------------------------------------------------------- procedures

test('a plan with a departure, an airway, an arrival and an approach comes in as the unit\'s own pages would make it', () => {
  const file = portable([of(KSEA), of(RZS, { airway: 'J501' }), of(KTST)], {
    sid: { name: 'ELMAA5', transition: 'HQM', runway: 'RW16L' },
    star: { name: 'TESTY2', transition: 'RZS', runway: 'RW27' },
    approach: { ident: 'R27', type: null, suffix: null, runway: 'RW27', transition: 'LASTY' },
  });
  // The airway is named from the waypoint before, which is the airport: it is not on the airway, and the file says no more.
  const direct = taken(file);
  assert.equal(line(direct.waypoints), 'RW16L:sid ELMAA:sid HQM:sid RZS:star MEETS:star LASTY:star LASTY:approach(IAF) FAF27:approach(FAF) RW27:approach(MAP) HOLD1:approach(HP)*');
  assert.deepEqual(direct.notes, [
    'Airway J501 does not join KSEA and RZS in the unit\'s navigation data: the two are joined directly.',
    'The departure ELMAA5 from runway 16L by way of HQM was put in from the unit\'s navigation data.',
    'The arrival TESTY2 by way of RZS was put in from the unit\'s navigation data.',
    'The approach RNAV to runway 27 by way of LASTY was put in from the unit\'s navigation data.',
  ]);

  // With the waypoint where the departure ends in the list, as most programs write it, the airway is filled in.
  const whole = taken(portable([of(KSEA), of(HQM), of(RZS, { airway: 'J501' }), of(KTST)], { sid: file.sid, star: file.star, approach: file.approach }));
  const between = ['OED', 'COPPO', 'NIECE', 'PYE', 'PESCA', 'BSR', 'ZONAL'].map(named);
  // HQM ends the departure and RZS begins the arrival: each is in the plan once, as the procedure's.
  const expected = built([KSEA, ...between, KTST], { sid: ['KSEA', 'ELMAA5', 'HQM', 'RW16L'], star: ['KTST', 'TESTY2', 'RZS', null], approach: ['KTST', 'R27', 'LASTY', 'RW27'] });
  assert.deepEqual(whole.waypoints, expected.waypoints);
  assert.deepEqual(whole.procedures, expected.procedures);
  assert.equal(line(whole.waypoints), 'RW16L:sid ELMAA:sid HQM:sid OED COPPO NIECE PYE PESCA BSR ZONAL RZS:star MEETS:star LASTY:star LASTY:approach(IAF) FAF27:approach(FAF) RW27:approach(MAP) HOLD1:approach(HP)*');
  assert.deepEqual(whole.procedures, {
    sid: { airport: 'KSEA', ident: 'ELMAA5', name: 'ELMAA5', transition: 'HQM', runway: 'RW16L' },
    star: { airport: 'KTST', ident: 'TESTY2', name: 'TESTY2', transition: 'RZS', runway: null },
    approach: { airport: 'KTST', ident: 'R27', name: 'RNAV', transition: 'LASTY', runway: 'RW27' },
  });
});

/** A plan from KSEA to KTST with what the file says of its procedures, and the note about each. */
function procedures(more: Partial<PortablePlan>, between: PortableWaypoint[] = []): { line: string; notes: string[]; procedures: PlanProcedures } {
  const plan = taken(portable([of(KSEA), ...between, of(KTST)], more));
  return { line: line(plan.waypoints), notes: plan.notes, procedures: plan.procedures };
}

/** The plan in a line, and what was said about it. */
const brief = (plan: { line: string; notes: string[] }): { line: string; notes: string[] } => ({ line: plan.line, notes: plan.notes });

const leftOut = (what: string, why: string, key: string): string => `The ${what} ${why}. It was left out: choose one on the unit with ${key}.`;

test('a departure is the one of that name, for that runway, with that transition, or it is left out and the plan says why', () => {
  const sid = (name: string, transition: string | null, runway: string | null): { line: string; notes: string[] } => brief(procedures({ sid: { name, transition, runway } }));
  assert.equal(sid('SUMMA5', 'LKV', 'RW34R').line, 'RW34R:sid SUMMA:sid LKV:sid KTST');
  assert.deepEqual(sid('NOSID9', 'HQM', 'RW16L'), { line: 'KSEA KTST', notes: [leftOut('departure NOSID9', 'is not in the unit\'s navigation data for KSEA', 'DEPART')] });
  assert.deepEqual(sid('ELMAA5', 'HQM', 'RW09').notes, [leftOut('departure ELMAA5', 'is not for runway 09 in the unit\'s navigation data', 'DEPART')]);
  assert.deepEqual(sid('ELMAA5', 'XXX', 'RW16L').notes, [leftOut('departure ELMAA5', 'has no transition XXX in the unit\'s navigation data', 'DEPART')]);
  assert.deepEqual(sid('ELMAA5', null, 'RW16L').notes, [leftOut('departure ELMAA5', 'has 3 transitions in the unit\'s navigation data (CVO, HQM, UBG), and the file names none', 'DEPART')]);
  // One transition is no choice: it is the one, named or not.
  assert.equal(sid('BANGR1', null, 'RW16R').line, 'RW16R:sid BANGR:sid TOU:sid KTST');
  // With no runway named, a departure that is flown from four is none in particular.
  assert.deepEqual(sid('BANGR1', 'TOU', null).notes, [leftOut('departure BANGR1', 'is for more than one runway, and the file names none', 'DEPART')]);
});

test('a departure that all runways share, one with no transition, and one that is a runway and nothing more', () => {
  const from = (name: string, runway: string | null): { line: string; notes: string[] } => {
    const plan = taken(portable([of(KTST), of(KSEA)], { sid: { name, transition: null, runway } }));
    return { line: line(plan.waypoints), notes: plan.notes };
  };
  // For no one runway: it follows the airport, and is the same whichever runway the file names.
  assert.equal(from('ALLRW2', null).line, 'KTST MEETS:sid RZS:sid KSEA');
  assert.equal(from('ALLRW2', 'RW27').line, 'KTST MEETS:sid RZS:sid KSEA');
  assert.deepEqual(from('ALLRW2', 'RW27').notes, ['The departure ALLRW2 was put in from the unit\'s navigation data.']);
  assert.equal(from('TSTDP1', 'RW27').line, 'RW27:sid MEETS:sid KSEA');
  assert.equal(from('TSTDP1', 'RW09').line, 'RW09:sid OTHER:sid KSEA');
  // Headings from the runway until the controller says otherwise: the plan begins at that runway and remembers the name.
  assert.deepEqual(from('HDGON3', 'RW09'), { line: 'RW09:sid KSEA', notes: ['The departure HDGON3 from runway 09 was put in from the unit\'s navigation data.'] });
  assert.equal(from('HDGON3', null).line, 'RW09:sid KSEA', 'the one runway it is flown from');
  // From one runway on a heading and from the other by a waypoint: a file that names no runway and lists nothing says neither.
  assert.deepEqual(from('MIXED4', null), { line: 'KTST KSEA', notes: [leftOut('departure MIXED4', 'is for more than one runway, and the file names none', 'DEPART')] });
  assert.equal(from('MIXED4', 'RW09').line, 'RW09:sid KSEA');
  assert.equal(from('MIXED4', 'RW27').line, 'RW27:sid MEETS:sid KSEA');
  // A file of MSFS 2020 lists what the departure is flown through, and one waypoint can be enough to say which runway it is from.
  const listed = (name: string, ...through: WaypointRecord[]): string =>
    line(taken(portable([of(KTST), ...through.map((record) => of(record, { listedWith: 'sid' })), of(KSEA)], { sid: { name, transition: null, runway: null } })).waypoints);
  assert.equal(listed('TSTDP1', MEETS), 'RW27:sid MEETS:sid KSEA');
  assert.equal(listed('TSTDP1', OTHER), 'RW09:sid OTHER:sid KSEA');
  assert.equal(listed('MIXED4', MEETS), 'RW27:sid MEETS:sid KSEA');
  assert.equal(listed('TSTDP1', LASTY), 'KTST LASTY KSEA', 'a waypoint of neither says nothing');
});

test('an arrival likewise, and one with a single way in is taken under the name the unit gives that way', () => {
  const star = (name: string, transition: string | null, runway: string | null): { line: string; notes: string[] } => brief(procedures({ star: { name, transition, runway } }));
  assert.deepEqual(star('TESTY2', 'BSR', null), { line: 'KSEA BSR:star MEETS:star LASTY:star KTST', notes: ['The arrival TESTY2 by way of BSR was put in from the unit\'s navigation data.'] });
  // The file's runway is the one landed on. An arrival for all runways is the same to each.
  assert.equal(star('TESTY2', 'BSR', 'RW09').line, 'KSEA BSR:star MEETS:star LASTY:star KTST');
  assert.deepEqual(star('TESTY2', null, null).notes, [leftOut('arrival TESTY2', 'has 2 transitions in the unit\'s navigation data (RZS, BSR), and the file names none', 'ARRIVE')]);
  // No file names a transition for an arrival that has one way in. The unit offers it under the waypoint it begins at.
  assert.deepEqual(star('ONEWY1', null, 'RW27'), { line: 'KSEA ONEWA:star LASTY:star KTST', notes: ['The arrival ONEWY1 by way of ONEWA was put in from the unit\'s navigation data.'] });
  // An arrival that ends differently for each runway.
  assert.equal(star('RNWAY3', 'RZS', 'RW09').line, 'KSEA RZS:star MEETS:star OTHER:star KTST');
  assert.equal(star('RNWAY3', null, 'RW27').line, 'KSEA RZS:star MEETS:star LASTY:star KTST');
  assert.deepEqual(star('RNWAY3', 'RZS', null).notes, [leftOut('arrival RNWAY3', 'is for more than one runway, and the file names none', 'ARRIVE')]);
  assert.deepEqual(star('RNWAY3', 'RZS', 'RW16L').notes, [leftOut('arrival RNWAY3', 'is not for runway 16L in the unit\'s navigation data', 'ARRIVE')]);
  assert.deepEqual(star('MOOR3', 'AVE', null).notes, [leftOut('arrival MOOR3', 'is not in the unit\'s navigation data for KTST', 'ARRIVE')]);
});

test('an approach by the data\'s own name for it, as X-Plane names it', () => {
  const app = (ident: string, transition: string | null): { line: string; notes: string[] } => brief(procedures({ approach: { ident, type: null, suffix: null, runway: null, transition } }));
  assert.deepEqual(app('R27', 'OTHER'), { line: 'KSEA OTHER:approach(IAF) FAF27:approach(FAF) RW27:approach(MAP) HOLD1:approach(HP)*', notes: ['The approach RNAV to runway 27 by way of OTHER was put in from the unit\'s navigation data.'] });
  assert.equal(app('R09-Y', null).line, 'KSEA FAF09:approach(FAF) RW09:approach(MAP) HOLD1:approach(HP)*');
  assert.deepEqual(app('R09Z', null).notes, ['The approach RNAV Z to runway 09 was put in from the unit\'s navigation data.'], 'with the hyphen left out, as some write it');
  assert.equal(app('VORA', null).line, 'KSEA TSTVR:approach(FAF) CIRCL:approach(MAP) HOLD1:approach(HP)*');
  assert.deepEqual(app('VOR-A', null).notes, ['The approach VOR-A was put in from the unit\'s navigation data.']);
  // A file that names no way in means vectors to the final approach. The unit has the approach with its ways in only.
  assert.deepEqual(app('R27', null), { line: 'KSEA KTST', notes: [leftOut('approach R27', 'has 2 transitions in the unit\'s navigation data (LASTY, OTHER), and the file names none', 'APPROACH')] });
  assert.deepEqual(app('R27', 'NOWAY').notes, [leftOut('approach R27', 'has no transition NOWAY in the unit\'s navigation data', 'APPROACH')]);
  // The unit flies no approach that needs a localizer, so it has none to offer: the data's ILS to runway 27 is not among them.
  assert.deepEqual(app('I27', null).notes, [leftOut('approach I27', 'is not among the approaches the unit has for KTST', 'APPROACH')]);
});

test('an approach by its kind, its runway and its letter, as MSFS names it', () => {
  const app = (type: string, runway: string | null, suffix: string | null, transition: string | null = null): { line: string; notes: string[] } => brief(procedures({ approach: { ident: null, type, suffix, runway, transition } }));
  assert.equal(app('RNAV', 'RW27', null, 'LASTY').line, 'KSEA LASTY:approach(IAF) FAF27:approach(FAF) RW27:approach(MAP) HOLD1:approach(HP)*');
  assert.equal(app('RNAV', 'RW09', 'Z').line, 'KSEA OTHER:approach(FAF) RW09:approach(MAP) HOLD1:approach(HP)*');
  // Of an approach with no letter and one with a letter, a file that gives no letter means the first.
  assert.equal(app('NDB', 'RW09', null).line, 'KSEA TSTND:approach(FAF) RW09:approach(MAP) HOLD1:approach(HP)*');
  assert.equal(app('NDB', 'RW09', 'Y').line, 'KSEA OTHER:approach(FAF) RW09:approach(MAP) HOLD1:approach(HP)*');
  assert.equal(app('VOR', null, 'A').line, 'KSEA TSTVR:approach(FAF) CIRCL:approach(MAP) HOLD1:approach(HP)*');
  // With no letter given, the one approach of that kind to that runway is meant, whatever its letter. Of two it is neither.
  assert.equal(app('VOR', null, null).line, 'KSEA TSTVR:approach(FAF) CIRCL:approach(MAP) HOLD1:approach(HP)*');
  assert.deepEqual(app('RNAV', 'RW09', null).notes, [leftOut('approach RNAV runway 09', 'is one of 2 in the unit\'s navigation data (R09-Y, R09-Z), and the file does not say which', 'APPROACH')]);
  assert.deepEqual(app('RNAV', 'RW09', 'X').notes, [leftOut('approach RNAV X runway 09', 'is not among the approaches the unit has for KTST', 'APPROACH')]);
  assert.deepEqual(app('ILS', 'RW27', null).notes, [leftOut('approach ILS runway 27', 'is not among the approaches the unit has for KTST', 'APPROACH')]);
  assert.deepEqual(app('GPS', 'RW27', null).notes, [leftOut('approach GPS runway 27', 'is not among the approaches the unit has for KTST', 'APPROACH')]);
  assert.deepEqual(app('NDB', null, null).notes, [leftOut('approach NDB', 'is not among the approaches the unit has for KTST', 'APPROACH')]);
});

test('an approach to another runway than the arrival is for is left out, and the arrival stays', () => {
  const both = procedures({ star: { name: 'RNWAY3', transition: 'RZS', runway: 'RW27' }, approach: { ident: 'R09-Y', type: null, suffix: null, runway: 'RW09', transition: null } });
  assert.equal(both.line, 'KSEA RZS:star MEETS:star LASTY:star KTST');
  assert.deepEqual(Object.keys(both.procedures), ['star']);
  assert.deepEqual(both.notes, [leftOut('approach R09-Y', 'is to another runway than the arrival is for', 'APPROACH'), 'The arrival RNWAY3 to runway 27 by way of RZS was put in from the unit\'s navigation data.']);
  // What the file lists with the approach that is left out stays in the plan, in front of the airport.
  const faf09 = NAV.find('FAF09', null)[0] as WaypointRecord;
  const listed = taken(
    portable([of(KSEA), of(faf09, { listedWith: 'approach' }), of(KTST)], { star: { name: 'RNWAY3', transition: 'RZS', runway: 'RW27' }, approach: { ident: null, type: 'RNAV', suffix: 'Y', runway: 'RW09', transition: null } }),
  );
  assert.equal(line(listed.waypoints), 'KSEA FAF09 RZS:star MEETS:star LASTY:star KTST');
  assert.deepEqual(listed.notes, [
    'The approach RNAV Y runway 09 is to another runway than the arrival is for. It was left out: choose one on the unit with APPROACH. Its waypoints are in the plan as the file lists them.',
    'The arrival RNWAY3 to runway 27 by way of RZS was put in from the unit\'s navigation data.',
  ]);
  // To the same runway both go in, the arrival in front of the approach.
  const same = procedures({ star: { name: 'RNWAY3', transition: 'RZS', runway: 'RW27' }, approach: { ident: 'R27', type: null, suffix: null, runway: 'RW27', transition: 'LASTY' } });
  assert.equal(same.line, 'KSEA RZS:star MEETS:star LASTY:star LASTY:approach(IAF) FAF27:approach(FAF) RW27:approach(MAP) HOLD1:approach(HP)*');
});

test('a procedure needs the airport it belongs to at its end of the plan', () => {
  const plan = taken(
    portable([of(HQM), of(RZS)], {
      sid: { name: 'ELMAA5', transition: 'HQM', runway: 'RW16L' },
      star: { name: 'TESTY2', transition: 'RZS', runway: null },
      approach: { ident: null, type: 'RNAV', suffix: 'Y', runway: 'RW09', transition: null },
    }),
  );
  assert.equal(line(plan.waypoints), 'HQM RZS');
  assert.deepEqual(plan.notes, [
    'The departure ELMAA5 is named in the file, and the plan does not begin at an airport. It was left out: choose one on the unit with DEPART.',
    'The arrival TESTY2 is named in the file, and the plan does not end at an airport. It was left out: choose one on the unit with ARRIVE.',
    'The approach RNAV Y runway 09 is named in the file, and the plan does not end at an airport. It was left out: choose one on the unit with APPROACH.',
  ]);
});

test('the waypoints that MSFS 2020 lists with a procedure give way to the procedure, and say which transition it is', () => {
  const elmaa = NAV.find('ELMAA', null)[0] as WaypointRecord;
  const file = (sid: string, star: string): PortablePlan =>
    portable(
      [of(KSEA), of(elmaa, { listedWith: 'sid' }), of(HQM, { listedWith: 'sid' }), of(OED), of(BSR, { listedWith: 'star' }), of(MEETS, { listedWith: 'star' }), of(LASTY, { listedWith: 'star' }), of(KTST)],
      { sid: { name: sid, transition: null, runway: 'RW16L' }, star: { name: star, transition: null, runway: null } },
    );
  // The departure's last listed waypoint is HQM, the arrival's first is BSR: those are the transitions, which this form does not name.
  const plan = taken(file('ELMAA5', 'TESTY2'));
  assert.equal(line(plan.waypoints), 'RW16L:sid ELMAA:sid HQM:sid OED BSR:star MEETS:star LASTY:star KTST');
  assert.deepEqual(plan.procedures.sid?.transition, 'HQM');
  assert.deepEqual(plan.procedures.star?.transition, 'BSR');
  // A place of the pilot's own that the file lists with the departure goes with the listed waypoints: it is not brought into the unit.
  const withOwn = taken(portable([of(KSEA), of(elmaa, { listedWith: 'sid' }), wp('SIDPT', 'user', { lat: 47, lon: -123.5 }, { listedWith: 'sid' }), of(HQM, { listedWith: 'sid' }), wp('KEPT', 'user', { lat: 45, lon: -123 }), of(KTST)], { sid: { name: 'ELMAA5', transition: 'HQM', runway: 'RW16L' } }));
  assert.equal(line(withOwn.waypoints), 'RW16L:sid ELMAA:sid HQM:sid KEPT KTST');
  assert.deepEqual([...withOwn.pilotWaypoints.keys()], ['KEPT']);
  // A procedure that the unit does not have leaves its listed waypoints in the plan, as ordinary ones.
  const without = taken(file('NOSID9', 'NOSTR1'));
  assert.equal(line(without.waypoints), 'KSEA ELMAA HQM OED BSR MEETS LASTY KTST');
  assert.deepEqual(without.notes, [
    'The departure NOSID9 is not in the unit\'s navigation data for KSEA. It was left out: choose one on the unit with DEPART. Its waypoints are in the plan as the file lists them.',
    'The arrival NOSTR1 is not in the unit\'s navigation data for KTST. It was left out: choose one on the unit with ARRIVE. Its waypoints are in the plan as the file lists them.',
  ]);
  // Listed waypoints that say nothing of the transition: there are three, and the file names none.
  const vague = taken(portable([of(KSEA), of(elmaa, { listedWith: 'sid' }), of(KTST)], { sid: { name: 'ELMAA5', transition: null, runway: 'RW16L' } }));
  assert.equal(line(vague.waypoints), 'KSEA ELMAA KTST');

  // A simulator may list more or fewer waypoints of a procedure than the unit has for it. The one at the open end still names the transition.
  const ubg = NAV.find('UBG', null)[0] as WaypointRecord;
  const partly = taken(
    portable([of(KSEA), of(elmaa, { listedWith: 'sid' }), of(OED, { listedWith: 'sid' }), of(ubg, { listedWith: 'sid' }), of(RZS, { listedWith: 'star' }), of(MEETS, { listedWith: 'star' }), of(KTST)], {
      sid: { name: 'ELMAA5', transition: null, runway: 'RW16L' },
      star: { name: 'TESTY2', transition: null, runway: null },
    }),
  );
  assert.equal(line(partly.waypoints), 'RW16L:sid ELMAA:sid UBG:sid RZS:star MEETS:star LASTY:star KTST');
  assert.deepEqual([partly.procedures.sid?.transition, partly.procedures.star?.transition], ['UBG', 'RZS']);

  // An approach likewise: the first waypoint that is listed with it is the one its way in is named for.
  const other = NAV.find('OTHER', null)[0] as WaypointRecord;
  const faf = NAV.find('FAF27', null)[0] as WaypointRecord;
  const approach = (first: WaypointRecord): PlanToPlace =>
    taken(portable([of(KSEA), of(first, { listedWith: 'approach' }), of(faf, { listedWith: 'approach' }), of(KTST)], { approach: { ident: null, type: 'RNAV', suffix: null, runway: 'RW27', transition: null } }));
  assert.equal(line(approach(other).waypoints), 'KSEA OTHER:approach(IAF) FAF27:approach(FAF) RW27:approach(MAP) HOLD1:approach(HP)*');
  assert.equal(approach(other).procedures.approach?.transition, 'OTHER');
  assert.equal(approach(LASTY).procedures.approach?.transition, 'LASTY');
  // A way in that is named for no waypoint is known by the waypoints themselves: they are those of one choice and of no other.
  const beacon = NAV.find('TSTND', null)[0] as WaypointRecord;
  const ndb = (first: WaypointRecord, ...more: WaypointRecord[]): PlanToPlace =>
    taken(portable([of(KSEA), of(first, { listedWith: 'approach' }), ...more.map((record) => of(record, { listedWith: 'approach' })), of(KTST)], { approach: { ident: null, type: 'NDB', suffix: null, runway: 'RW27', transition: null } }));
  assert.deepEqual([ndb(other, beacon).procedures.approach?.transition, ndb(LASTY, beacon).procedures.approach?.transition], ['ALPHA', 'BRAVO']);
  assert.equal(line(ndb(LASTY, beacon).waypoints), 'KSEA LASTY:approach(IAF) TSTND:approach(FAF) RW27:approach(MAP) HOLD1:approach(HP)*');
  // Waypoints that are those of neither choice say nothing, and nor does one more or one fewer than a choice has.
  for (const listed of [[beacon], [other], [other, beacon, faf], [MEETS, beacon]]) {
    const vague = ndb(listed[0] as WaypointRecord, ...listed.slice(1));
    assert.equal(vague.procedures.approach, undefined, listed.map((record) => record.ident).join(' '));
    assert.equal(line(vague.waypoints), `KSEA ${listed.map((record) => record.ident).join(' ')} KTST`);
  }
  // Listed from the final approach fix on, the file says nothing of the way in, and the approach has two.
  const final = taken(portable([of(KSEA), of(faf, { listedWith: 'approach' }), of(KTST)], { approach: { ident: null, type: 'RNAV', suffix: null, runway: 'RW27', transition: null } }));
  assert.equal(line(final.waypoints), 'KSEA FAF27 KTST');
  assert.deepEqual(final.notes, [
    'The approach RNAV runway 27 has 2 transitions in the unit\'s navigation data (LASTY, OTHER), and the file names none. It was left out: choose one on the unit with APPROACH. Its waypoints are in the plan as the file lists them.',
  ]);
});

test('a waypoint at which a procedure meets the rest of the plan is in the plan once', () => {
  // The file lists HQM, where the departure ends, and RZS, where the arrival begins.
  const plan = taken(portable([of(KSEA), of(HQM), of(OED), of(RZS), of(KTST)], { sid: { name: 'ELMAA5', transition: 'HQM', runway: 'RW16L' }, star: { name: 'TESTY2', transition: 'RZS', runway: null } }));
  assert.equal(line(plan.waypoints), 'RW16L:sid ELMAA:sid HQM:sid OED RZS:star MEETS:star LASTY:star KTST');
  // The same name at another place is another waypoint, and so is the same place further along.
  const far = taken(portable([of(KSEA), wp('HQM', 'vor', north(HQM, 30)), of(OED), of(HQM), of(KTST)], { sid: { name: 'ELMAA5', transition: 'HQM', runway: 'RW16L' } }));
  assert.equal(line(far.waypoints), 'RW16L:sid ELMAA:sid HQM:sid HQM OED HQM KTST');
  // Two ordinary waypoints of one name in a row are what the file says, and stay.
  assert.equal(line(taken(portable([of(KSEA), of(OED), of(OED), of(KTST)])).waypoints), 'KSEA OED OED KTST');
});

test('a runway that the file names with no procedure is said, and the plan begins and ends at the airports', () => {
  const plan = taken(portable([of(KSEA), of(KTST)], { departureRunway: 'RW16L', destinationRunway: 'RW09' }));
  assert.equal(line(plan.waypoints), 'KSEA KTST');
  assert.deepEqual(plan.notes, ['The file names runway 16L for the departure, and no departure procedure. The plan begins at the airport.', 'The file names runway 09 for the landing, and no arrival or approach. The plan ends at the airport.']);
});

test('a plan that its procedures make too long is refused, and one that comes to nothing is too', () => {
  const filler = Array.from({ length: 48 }, (_, index) => wp(`P${index}`, 'fix', { lat: 36 + index * 0.1, lon: -121 }));
  const file = (count: number): PortablePlan => portable([of(KSEA), ...filler.slice(0, count), of(KTST)], { sid: { name: 'ELMAA5', transition: 'HQM', runway: 'RW16L' }, star: { name: 'TESTY2', transition: 'RZS', runway: null }, approach: { ident: 'R27', type: null, suffix: null, runway: 'RW27', transition: 'LASTY' } });
  // The departure is three waypoints for the airport's one, the arrival three more, the approach four for one: eight more than the file lists.
  assert.equal(taken(file(40)).waypoints.length, 50);
  // Whichever procedure is the one too many is the one named.
  assert.equal(refusal(file(41)), 'With its approach the plan has more waypoints than a stored flight plan holds (50). The active flight plan holds 100.');
  assert.equal(refusal(file(43)), 'With its approach the plan has more waypoints than a stored flight plan holds (50). The active flight plan holds 100.');
  assert.equal(refusal(file(44)), 'With its arrival the plan has more waypoints than a stored flight plan holds (50). The active flight plan holds 100.');
  assert.equal(refusal(file(46)), 'With its arrival the plan has more waypoints than a stored flight plan holds (50). The active flight plan holds 100.');
  assert.equal(refusal(file(47)), 'With its departure the plan has more waypoints than a stored flight plan holds (50). The active flight plan holds 100.');
  assert.equal(taken(file(48), around(), 'active').waypoints.length, 58);
  // Nothing but the waypoints of a procedure that the unit has.
  const elmaa = NAV.find('ELMAA', null)[0] as WaypointRecord;
  assert.equal(refusal(portable([of(elmaa, { listedWith: 'sid' })], { departure: 'KSEA', sid: { name: 'ELMAA5', transition: 'HQM', runway: 'RW16L' } })), 'The file lists no waypoint apart from those of its procedures.');
});

test('what a plan is made of does not depend on what was taken in before, and the plan handed over is nobody else\'s', () => {
  const file = portable([of(KSEA), wp('MINE', 'user', { lat: 40, lon: -120 }), of(HQM), of(RZS, { airway: 'J501' }), of(KTST)], { star: { name: 'TESTY2', transition: 'RZS', runway: null } });
  const first = taken(file);
  const second = taken(file);
  assert.deepEqual(first, second);
  // Changing what was handed over changes neither the data nor the next plan.
  (first.waypoints[0] as PlanWaypoint).position.lat = 0;
  first.notes.push('changed');
  assert.deepEqual(taken(file), second);
  assert.equal(KSEA.position.lat, 47 + 27 / 60);
});

// ================================================================== going out

function sent(waypoints: readonly PlanWaypoint[], records: PlanProcedures = {}, format: WrittenFormat = 'fms', nav: NavSource = NAV): Extract<ReturnType<typeof portableFromPlan>, { ok: true }> {
  const plans = new FlightPlans(new Map([[1, waypoints]]), new Map([[1, records]]));
  const made = portableFromPlan(plans, 1, nav, format);
  if (!made.ok) throw new Error(`refused: ${made.reason}`);
  return made;
}

/** A file's waypoints in a line: each by name and kind, with what it is listed with. */
function listing(waypoints: readonly PortableWaypoint[]): string {
  return waypoints.map((waypoint) => `${waypoint.ident}/${waypoint.kind}${waypoint.listedWith === null ? '' : `/${waypoint.listedWith}`}`).join(' ');
}

test('a plan of waypoints goes out as its waypoints, each with what a file can say of it', () => {
  const runway = KTST.continuation?.[0] as WaypointRecord;
  const mine: PlanWaypoint = { ident: 'MINE', kind: 'pilot', position: { lat: 40, lon: -120 } };
  // A fix of an earlier cycle of the data, which the plan kept with its region.
  const old: PlanWaypoint = { ident: 'OLDFX', kind: 'fix', position: { lat: 41, lon: -121 }, icaoRegion: 'K9' };
  const out = sent([KTST, MEETS, HQM, runway, mine, old, KSEA].map(planWaypoint));
  assert.deepEqual([out.plan.departure, out.plan.destination, out.departureName, out.destinationName, out.notes], ['KTST', 'KSEA', 'TEST FIELD', null, []]);
  assert.deepEqual(out.plan.waypoints, [
    { ident: 'KTST', kind: 'airport', position: KTST.position, elevationFt: 120, airway: null, icaoRegion: 'K2', listedWith: null },
    { ident: 'MEETS', kind: 'fix', position: MEETS.position, elevationFt: null, airway: null, icaoRegion: 'K2', listedWith: null },
    // The test data has no region for HQM, and the plan remembers no airway.
    { ident: 'HQM', kind: 'vor', position: HQM.position, elevationFt: null, airway: null, icaoRegion: null, listedWith: null },
    // A runway and a place of the pilot's own are places by position to any other program.
    { ident: 'RW09', kind: 'user', position: runway.position, elevationFt: null, airway: null, icaoRegion: null, listedWith: null },
    { ident: 'MINE', kind: 'user', position: { lat: 40, lon: -120 }, elevationFt: null, airway: null, icaoRegion: null, listedWith: null },
    { ident: 'OLDFX', kind: 'fix', position: { lat: 41, lon: -121 }, elevationFt: null, airway: null, icaoRegion: 'K9', listedWith: null },
    { ident: 'KSEA', kind: 'airport', position: KSEA.position, elevationFt: null, airway: null, icaoRegion: null, listedWith: null },
  ]);
  assert.deepEqual([out.plan.sid, out.plan.star, out.plan.approach, out.plan.cruiseFt], [null, null, null, null]);
  // The plan that is written shares nothing with the plan it was made of.
  (out.plan.waypoints[0] as PortableWaypoint & { position: Position }).position.lat = 0;
  assert.equal(KTST.position.lat, 34.2);
});

test('a waypoint that was put in a plan before the unit kept regions gets its region from the data, if the data still has it there', () => {
  const { icaoRegion: _region, ...old } = planWaypoint(MEETS);
  const moved = { ...old, position: north(MEETS, 3) };
  const out = sent([old, moved, planWaypoint(KSEA)]);
  assert.deepEqual(out.plan.waypoints.map((waypoint) => waypoint.icaoRegion), ['K2', null, null]);
  assert.deepEqual(sent([old, planWaypoint(KSEA)], {}, 'fms', EMPTY_NAV_SOURCE).plan.waypoints[0]?.icaoRegion, null);
});

test('a plan with a departure, an arrival and an approach goes out as the airports, what lies between, and the names', () => {
  const full = built([KSEA, OED, BSR, KTST], { sid: ['KSEA', 'ELMAA5', 'HQM', 'RW16L'], star: ['KTST', 'TESTY2', 'RZS', null], approach: ['KTST', 'R09-Y', null, 'RW09'] });
  assert.equal(line(full.waypoints), 'RW16L:sid ELMAA:sid HQM:sid OED BSR RZS:star MEETS:star LASTY:star FAF09:approach(FAF) RW09:approach(MAP) HOLD1:approach(HP)*');

  const fms = sent(full.waypoints, full.procedures, 'fms');
  // Neither airport is a waypoint of the plan any more: the runway took the one's place and the approach the other's. Both are in the file.
  assert.equal(listing(fms.plan.waypoints), 'KSEA/airport OED/vor BSR/vor KTST/airport');
  assert.deepEqual(fms.plan.waypoints[0], { ident: 'KSEA', kind: 'airport', position: KSEA.position, elevationFt: null, airway: null, icaoRegion: null, listedWith: null });
  assert.deepEqual(fms.plan.waypoints.at(-1), { ident: 'KTST', kind: 'airport', position: KTST.position, elevationFt: 120, airway: null, icaoRegion: 'K2', listedWith: null });
  assert.deepEqual([fms.plan.departure, fms.plan.destination, fms.departureName, fms.destinationName, fms.notes], ['KSEA', 'KTST', null, 'TEST FIELD', []]);
  assert.deepEqual(fms.plan.sid, { name: 'ELMAA5', transition: 'HQM', runway: 'RW16L' });
  assert.deepEqual(fms.plan.star, { name: 'TESTY2', transition: 'RZS', runway: null });
  // The approach in X-Plane's way and in MSFS's.
  assert.deepEqual(fms.plan.approach, { ident: 'R09-Y', type: 'RNAV', suffix: 'Y', runway: 'RW09', transition: null });

  // The flight bag of MSFS 2024 wants the same. MSFS 2020 has the waypoints of the three procedures listed: but no runway,
  // which is no waypoint to it, and nothing of what lies beyond the missed-approach fence.
  assert.deepEqual(sent(full.waypoints, full.procedures, 'pln-2024').plan, fms.plan);
  const older = sent(full.waypoints, full.procedures, 'pln-2020');
  assert.equal(listing(older.plan.waypoints), 'KSEA/airport ELMAA/fix/sid HQM/vor/sid OED/vor BSR/vor RZS/vor/star MEETS/fix/star LASTY/fix/star FAF09/fix/approach KTST/airport');
  assert.deepEqual({ ...older.plan, waypoints: [] }, { ...fms.plan, waypoints: [] });
});

test('with no data to ask, an airport that a procedure names is written where the plan is at that end', () => {
  const full = built([KSEA, OED, KTST], { sid: ['KSEA', 'ELMAA5', 'HQM', 'RW16L'], approach: ['KTST', 'R27', 'LASTY', 'RW27'] });
  const out = sent(full.waypoints, full.procedures, 'fms', EMPTY_NAV_SOURCE);
  const runway = (KSEA.continuation ?? []).find((record) => record.ident === 'RW16L') as WaypointRecord;
  assert.deepEqual(out.plan.waypoints[0], { ident: 'KSEA', kind: 'airport', position: runway.position, elevationFt: null, airway: null, icaoRegion: null, listedWith: null });
  assert.deepEqual(out.plan.waypoints.at(-1)?.position, HOLD1.position);
  assert.deepEqual([out.departureName, out.destinationName], [null, null]);
});

test('the names of the two airports go with the plan, whether they are waypoints of it or stand behind a procedure', () => {
  const plain = sent([KSEA, OED, KTST].map(planWaypoint));
  assert.deepEqual([plain.departureName, plain.destinationName], [null, 'TEST FIELD']);
  const both = built([KTST, OED, KTST], { sid: ['KTST', 'TSTDP1', null, 'RW27'], approach: ['KTST', 'N09', null, 'RW09'] });
  assert.equal(line(both.waypoints), 'RW27:sid MEETS:sid OED TSTND:approach(FAF) RW09:approach(MAP) HOLD1:approach(HP)*');
  const out = sent(both.waypoints, both.procedures);
  assert.deepEqual([out.departureName, out.destinationName, listing(out.plan.waypoints)], ['TEST FIELD', 'TEST FIELD', 'KTST/airport OED/vor KTST/airport']);
  // A plan that ends at something that is no airport has no name for its end.
  assert.deepEqual(sent([KTST, OED].map(planWaypoint)).destinationName, null);
});

test('an arrival is where a file can name it only if nothing but its own airport follows it', () => {
  const lone = (after: WaypointRecord[]): ReturnType<typeof sent> => {
    const plan = built([KSEA, KTST], { star: ['KTST', 'TESTY2', 'RZS', null] });
    // The airport goes, and what the test wants there comes in its place.
    assert.ok(plan.plans.remove(1, plan.waypoints.length - 1));
    after.forEach((record) => assert.ok(plan.plans.insert(1, plan.plans.waypoints(1).length, planWaypoint(record))));
    return sent(plan.plans.waypoints(1), plan.plans.procedures(1));
  };
  // Nothing after it, and its own airport after it: named.
  assert.deepEqual([lone([]).plan.star?.name, listing(lone([]).plan.waypoints)], ['TESTY2', 'KSEA/airport KTST/airport']);
  assert.deepEqual([lone([KTST]).plan.star?.name, listing(lone([KTST]).plan.waypoints)], ['TESTY2', 'KSEA/airport KTST/airport']);
  // Another airport after it, a waypoint after it, or a waypoint between it and its airport: written as its waypoints.
  for (const after of [[KSNA], [OED], [OED, KTST]]) {
    const out = lone(after);
    assert.equal(out.plan.star, null, after.map((record) => record.ident).join(' '));
    assert.equal(listing(out.plan.waypoints), `KSEA/airport RZS/vor MEETS/fix LASTY/fix ${after.map((record) => `${record.ident}/${record.kind}`).join(' ')}`);
    assert.deepEqual(out.notes, ['The arrival TESTY2 is not at the end of the plan, where a file can name it: its waypoints are written as ordinary waypoints.']);
  }
  // An arrival that the plan begins with, and that is not where a file can name it: its first waypoint is written once.
  const first = built([KTST], { star: ['KTST', 'TESTY2', 'RZS', null] });
  assert.ok(first.plans.insert(1, first.waypoints.length, planWaypoint(OED)));
  assert.equal(listing(sent(first.plans.waypoints(1), first.plans.procedures(1)).plan.waypoints), 'RZS/vor MEETS/fix LASTY/fix KTST/airport OED/vor');
});

test('a plan that goes out and comes in again is the plan it was, also where it is one procedure and nothing else', () => {
  const round = (base: readonly WaypointRecord[], choices: Parameters<typeof built>[1], format: WrittenFormat): string => {
    const plan = built(base, choices);
    const out = sent(plan.waypoints, plan.procedures, format);
    const back = taken(portable(out.plan.waypoints, { ...out.plan }));
    assert.deepEqual(back.procedures, plan.procedures, format);
    return line(back.waypoints);
  };
  for (const format of ['fms', 'pln-2024', 'pln-2020'] as const) {
    // The departure and nothing after it: the file ends at the waypoint the departure ends at, which is in the plan once.
    assert.equal(round([KSEA], { sid: ['KSEA', 'ELMAA5', 'HQM', 'RW16L'] }, format), 'RW16L:sid ELMAA:sid HQM:sid', format);
    assert.equal(round([KTST], { sid: ['KTST', 'HDGON3', null, 'RW09'] }, format), 'RW09:sid', format);
    // The arrival and nothing before it: the file begins at the waypoint the arrival begins at.
    assert.equal(round([KTST], { star: ['KTST', 'TESTY2', 'RZS', null] }, format), 'RZS:star MEETS:star LASTY:star KTST', format);
    assert.equal(round([KTST], { approach: ['KTST', 'R27', 'OTHER', 'RW27'] }, format), 'OTHER:approach(IAF) FAF27:approach(FAF) RW27:approach(MAP) HOLD1:approach(HP)*', format);
  }
});

test('the name the unit gives the one way in of an arrival is not passed on as a transition', () => {
  const plan = built([KSEA, KTST], { star: ['KTST', 'ONEWY1', 'ONEWA', null] });
  assert.equal(plan.procedures.star?.transition, 'ONEWA');
  assert.deepEqual(sent(plan.waypoints, plan.procedures).plan.star, { name: 'ONEWY1', transition: null, runway: null });
  // A transition that the data has is passed on, and so is one that there is no data to ask about.
  const real = built([KSEA, KTST], { star: ['KTST', 'RNWAY3', 'RZS', 'RW09'] });
  assert.deepEqual(sent(real.waypoints, real.procedures).plan.star, { name: 'RNWAY3', transition: 'RZS', runway: 'RW09' });
  assert.equal(sent(plan.waypoints, plan.procedures, 'fms', EMPTY_NAV_SOURCE).plan.star?.transition, 'ONEWA');
});

test('a departure that follows its airport, an arrival in front of its airport, and an arrival with nothing after it', () => {
  const plan = built([KTST, OED, KTST], { sid: ['KTST', 'ALLRW2', null, null], star: ['KTST', 'TESTY2', 'BSR', null] });
  assert.equal(line(plan.waypoints), 'KTST MEETS:sid RZS:sid OED BSR:star MEETS:star LASTY:star KTST');
  const out = sent(plan.waypoints, plan.procedures);
  assert.equal(listing(out.plan.waypoints), 'KTST/airport OED/vor KTST/airport');
  assert.deepEqual([out.plan.sid, out.plan.star, out.notes], [{ name: 'ALLRW2', transition: null, runway: null }, { name: 'TESTY2', transition: 'BSR', runway: null }, []]);
  assert.equal(listing(sent(plan.waypoints, plan.procedures, 'pln-2020').plan.waypoints), 'KTST/airport MEETS/fix/sid RZS/vor/sid OED/vor BSR/vor/star MEETS/fix/star LASTY/fix/star KTST/airport');

  // An arrival at the very end: the airport is not in the plan, and is in the file.
  const open = built([KSEA, OED], { star: ['KTST', 'TESTY2', 'BSR', null] });
  assert.equal(line(open.waypoints), 'KSEA OED BSR:star MEETS:star LASTY:star');
  assert.equal(listing(sent(open.waypoints, open.procedures).plan.waypoints), 'KSEA/airport OED/vor KTST/airport');
});

test('a procedure that is not where a file can name it goes out as the waypoints it is made of', () => {
  const full = built([KSEA, OED, KTST], { sid: ['KSEA', 'ELMAA5', 'HQM', 'RW16L'], star: ['KTST', 'TESTY2', 'RZS', null], approach: ['KTST', 'R27', 'LASTY', 'RW27'] });
  // A waypoint put in after the approach: the approach no longer ends the plan, and neither does the arrival lead to it.
  assert.ok(full.plans.insert(1, full.waypoints.length, planWaypoint(KSNA)));
  const after = sent(full.plans.waypoints(1), full.plans.procedures(1));
  assert.equal(listing(after.plan.waypoints), 'KSEA/airport OED/vor RZS/vor MEETS/fix LASTY/fix LASTY/fix FAF27/fix RW27/user KSNA/airport');
  assert.deepEqual([after.plan.sid?.name, after.plan.star, after.plan.approach, after.plan.destination], ['ELMAA5', null, null, 'KSNA']);
  assert.deepEqual(after.notes, [
    'The arrival TESTY2 is not at the end of the plan, where a file can name it: its waypoints are written as ordinary waypoints.',
    'The approach R27 is not at the end of the plan, where a file can name it: its waypoints are written as ordinary waypoints.',
  ]);

  // A waypoint put in front of the departure.
  const front = built([KSEA, OED, KTST], { sid: ['KSEA', 'ELMAA5', 'HQM', 'RW16L'] });
  assert.ok(front.plans.insert(1, 0, planWaypoint(KSNA)));
  const before = sent(front.plans.waypoints(1), front.plans.procedures(1), 'pln-2020');
  assert.equal(listing(before.plan.waypoints), 'KSNA/airport RW16L/user ELMAA/fix HQM/vor OED/vor KTST/airport');
  assert.deepEqual([before.plan.sid, before.plan.departure], [null, 'KSNA']);
  assert.deepEqual(before.notes, ['The departure ELMAA5 is not at the beginning of the plan, where a file can name it: its waypoints are written as ordinary waypoints.']);
});

test('a discontinuity of the active plan is not in a file: the waypoints are written one after another, and a note says so', () => {
  const fences = (plans: FlightPlans): string => plans.waypoints('active').map((waypoint) => `${waypoint.ident}${waypoint.fence ? '|' : ''}`).join(' ');
  // A waypoint that the plan did not have, put in front of it: the file leads through all of them.
  const plans = new FlightPlans();
  assert.ok(plans.replace('active', [KSEA, OED, KTST].map(planWaypoint)));
  assert.ok(plans.putAhead(planWaypoint(KSNA)));
  assert.equal(fences(plans), 'KSNA| KSEA OED KTST');
  const made = portableFromPlan(plans, 'active', NAV, 'fms');
  assert.ok(made.ok);
  assert.equal(listing(made.plan.waypoints), 'KSNA/airport KSEA/airport OED/vor KTST/airport');
  assert.deepEqual(made.notes, ['The plan has a discontinuity behind KSNA, and a file has none: its waypoints are written one after another.']);
  // Two of them, in a file for MSFS, which has more to say of a plan that begins at no airport.
  assert.ok(plans.putAhead(planWaypoint(HQM)));
  assert.equal(fences(plans), 'HQM| KSNA| KSEA OED KTST');
  const twice = portableFromPlan(plans, 'active', NAV, 'pln-2024');
  assert.ok(twice.ok);
  assert.equal(twice.notes[0], 'The plan has a discontinuity behind HQM and KSNA, and a file has none: its waypoints are written one after another.');

  // A discontinuity with nothing behind it, as an erased plan keeps one: there is nothing to say of it.
  const kept = new FlightPlans();
  assert.ok(kept.putAhead(planWaypoint(KSNA)));
  assert.ok(kept.insert('active', 0, planWaypoint(KSEA)));
  assert.equal(fences(kept), 'KSEA KSNA|');
  const last = portableFromPlan(kept, 'active', NAV, 'fms');
  assert.ok(last.ok);
  assert.equal(listing(last.plan.waypoints), 'KSEA/airport KSNA/airport');
  assert.deepEqual(last.notes, []);
});

test('a place of an approach that only the unit has a name for: no simulator is given that name', () => {
  const nav = approachNav([BASE12]);
  const plans = new FlightPlans();
  assert.ok(plans.replace(1, [planWaypoint(DILLY)]));
  const option = choice(nav, 'KPRC', 'VOR Y', 'DRK');
  const made = planProcedure(nav, 'KPRC', option, procedureWaypoints(nav, 'KPRC', option) ?? []);
  assert.equal(plans.setProcedure(1, 'approach', made.record, made.waypoints), 'done');
  const written = (format: WrittenFormat): string => {
    const file = portableFromPlan(plans, 1, nav, format);
    return file.ok ? listing(file.plan.waypoints) : file.reason;
  };
  // MSFS 2020 lists what an approach is flown through. It has this one in its own data, and D290I is not in the list.
  assert.equal(written('pln-2020'), 'DILLY/fix DRK/vor/approach DRK/vor/approach MA11RC/fix/approach KPRC/airport');
  assert.equal(written('fms'), 'DILLY/fix KPRC/airport');
  // Where the approach is not at the end its waypoints are written as ordinary ones, and this one by its position.
  assert.ok(plans.insert(1, plans.waypoints(1).length, planWaypoint(KDAL)));
  for (const format of ['pln-2020', 'pln-2024', 'fms'] as const) assert.equal(written(format), 'DILLY/fix DRK/vor D290I/user DRK/vor MA11RC/fix KDAL/airport', format);
});

test('a plan with a holding pattern of the pilot\'s own: the waypoint is written, and it is said that the pattern is not', () => {
  const nav = fixtureNav();
  const plans = new FlightPlans(fixturePlans());
  const hold = { inboundTrue: 90, variation: 12, turn: 'R', minutes: 1, distanceNm: null, exit: 'MANUAL', pilot: true } as const;
  const without = portableFromPlan(plans, 4, nav, 'fms');
  plans.setHold(4, 1, hold);
  const made = portableFromPlan(plans, 4, nav, 'fms');
  assert.ok(made.ok && without.ok);
  assert.deepEqual(made.notes, ['The plan has a holding pattern of your own at TRM, and a file has no place for one: it is left out.']);
  assert.deepEqual(made.plan, without.plan, 'and nothing else is different');
  // One that an approach has is the approach's: the simulator has it from its own data.
  const source = approachNav();
  const option = choice(source, 'KPRC', 'RNAV', 'HOLDD');
  const approach = planProcedure(source, 'KPRC', option, procedureWaypoints(source, 'KPRC', option) ?? []);
  assert.ok(plans.replace(1, [planWaypoint(DILLY)]));
  assert.equal(plans.setProcedure(1, 'approach', approach.record, approach.waypoints), 'done');
  assert.equal(plans.waypoints(1).filter((waypoint) => waypoint.hold !== undefined).length, 2);
  const other = portableFromPlan(plans, 1, source, 'fms');
  assert.deepEqual(other.ok && other.notes, []);
});

test('an approach of a kind MSFS has no word for is left out of a file for MSFS, and goes to X-Plane as it is', () => {
  const plan = built([KSEA, KTST], { approach: ['KTST', 'T09', null, 'RW09'] });
  assert.deepEqual(sent(plan.waypoints, plan.procedures, 'fms').plan.approach, { ident: 'T09', type: null, suffix: null, runway: 'RW09', transition: null });
  for (const format of ['pln-2024', 'pln-2020'] as const) {
    const out = sent(plan.waypoints, plan.procedures, format);
    assert.equal(out.plan.approach, null);
    assert.equal(listing(out.plan.waypoints), 'KSEA/airport KTST/airport', 'the airport it led to is still where the plan ends');
    assert.deepEqual(out.notes, ['MSFS has no name for the approach TACAN: it is left out of the file.']);
  }
});

test('a plan that begins or ends at no airport says so in a file for MSFS, which wants one', () => {
  const plan = [HQM, OED, KTST].map(planWaypoint);
  assert.deepEqual(sent(plan, {}, 'fms').notes, []);
  assert.deepEqual(sent(plan, {}, 'pln-2024').notes, ['MSFS expects a flight plan to begin and to end at an airport. This one begins at HQM, and MSFS may not load it.']);
  assert.deepEqual(sent([HQM, OED].map(planWaypoint), {}, 'pln-2020').notes, ['MSFS expects a flight plan to begin and to end at an airport. This one begins at HQM and ends at OED, and MSFS may not load it.']);
  assert.deepEqual([sent(plan, {}, 'pln-2024').plan.departure, sent(plan, {}, 'pln-2024').plan.destination], [null, 'KTST']);
});

test('a plan that is its departure and nothing more still ends somewhere, and one that begins with its arrival begins somewhere', () => {
  const departure = built([KSEA], { sid: ['KSEA', 'ELMAA5', 'HQM', 'RW16L'] });
  assert.equal(line(departure.waypoints), 'RW16L:sid ELMAA:sid HQM:sid');
  assert.equal(listing(sent(departure.waypoints, departure.procedures).plan.waypoints), 'KSEA/airport HQM/vor');
  assert.equal(listing(sent(departure.waypoints, departure.procedures, 'pln-2020').plan.waypoints), 'KSEA/airport ELMAA/fix/sid HQM/vor/sid HQM/vor');

  const arrival = built([KTST], { star: ['KTST', 'TESTY2', 'RZS', null] });
  assert.equal(line(arrival.waypoints), 'RZS:star MEETS:star LASTY:star KTST');
  assert.equal(listing(sent(arrival.waypoints, arrival.procedures).plan.waypoints), 'RZS/vor KTST/airport');
});

test('a plan of one waypoint, or of none, is no file', () => {
  const refused = (waypoints: readonly PlanWaypoint[]): string => {
    const made = portableFromPlan(new FlightPlans(new Map([[1, waypoints]])), 1, NAV, 'fms');
    assert.ok(!made.ok);
    return made.reason;
  };
  assert.equal(refused([]), 'The flight plan has no waypoints.');
  assert.equal(refused([planWaypoint(KSEA)]), 'The flight plan has one waypoint: a file needs a place to begin at and a place to end at.');
});

// ------------------------------------------------------- the names of things

test('a runway is spelled as the data spells it, and an approach is named in MSFS\'s words from the data\'s name', () => {
  assert.deepEqual([runwayIdent(16, 'L'), runwayIdent(5, ''), runwayIdent(36, 'C'), runwayIdent(0, ''), runwayIdent(37, ''), runwayIdent(5.5, ''), runwayIdent(5, 'LL'), runwayIdent(5, 'l')], ['RW16L', 'RW05', 'RW36C', null, null, null, null, null]);
  assert.deepEqual([runwayParts('RW16L'), runwayParts('RW05'), runwayParts('RW00'), runwayParts('RW37'), runwayParts('16L'), runwayParts('RW5'), runwayParts('RW16LL')], [{ number: 16, letter: 'L' }, { number: 5, letter: '' }, null, null, null, null, null]);
  assert.deepEqual([runwayParts('RW01'), runwayParts('RW36')], [{ number: 1, letter: '' }, { number: 36, letter: '' }]);
  assert.deepEqual([runwayIdent(1, ''), runwayIdent(36, 'R')], ['RW01', 'RW36R']);
  // An airport's elevation, from the altitude a file writes with it: nought is none, and so is what no airport lies at.
  assert.deepEqual([433, -2000, 30000, 0.5, 0, -2000.5, 30000.5, null].map(airportElevation), [433, -2000, 30000, 0.5, null, null, null, null]);
  // Kept here so that a change to any of them is a change someone meant to make.
  assert.deepEqual([PLAN_FILE_LIMIT, MOST_LISTED, SAME_AIRPORT_NM], [60_000, 1000, 5]);

  const words = (ident: string): string => {
    const found = approachWords(ident);
    return found === null ? 'none' : `${found.type} ${found.runway ?? '-'} ${found.suffix ?? '-'}`;
  };
  assert.deepEqual(
    ['R35', 'R16CY', 'R31-Z', 'N35', 'Q05', 'V01L', 'S01L', 'D09', 'P27', 'H16RZ', 'I26L', 'L08', 'B08R', 'X27', 'U09'].map(words),
    ['RNAV RW35 -', 'RNAV RW16C Y', 'RNAV RW31 Z', 'NDB RW35 -', 'NDBDME RW05 -', 'VOR RW01L -', 'VOR RW01L -', 'VORDME RW09 -', 'GPS RW27 -', 'RNAV RW16R Z', 'ILS RW26L -', 'LOCALIZER RW08 -', 'LOCALIZER_BACK_COURSE RW08R -', 'LDA RW27 -', 'SDF RW09 -'],
  );
  assert.deepEqual(['VOR-A', 'RNV-B', 'NDBB', 'VDM-C', 'GPS-A', 'LOCD', 'LDA-A'].map(words), ['VOR - A', 'RNAV - B', 'NDB - B', 'VORDME - C', 'GPS - A', 'LOCALIZER - D', 'LDA - A']);
  // What MSFS has no word for, and what is no name of an approach at all.
  assert.deepEqual(['T09', 'F27', 'TAC-A', 'R00', 'R37', 'R9', 'RNAV', 'R35YZ', '', 'VOR-'].map(words), ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none']);
});

test('the distances that decide whether two places are one', () => {
  // Kept here so that a change to either reach is a change someone meant to make.
  const off = (record: WaypointRecord, miles: number): number => distanceNm(record.position, north(record, miles));
  assert.ok(Math.abs(off(KDAL, 1) - 1) < 0.002 && Math.abs(off(KDAL, 5) - 5) < 0.01);
  const fixAt = (miles: number): boolean => taken(portable([of(KDAL), wp('LIT', 'vor', north(LIT, miles))])).waypoints[1]?.frequency !== undefined;
  assert.deepEqual([fixAt(0.99), fixAt(1.01)], [true, false]);
  const airportAt = (miles: number): boolean => taken(portable([wp('KDAL', 'airport', north(KDAL, miles)), of(KHPN)])).waypoints[0]?.variation !== undefined;
  assert.deepEqual([airportAt(4.98), airportAt(5.02)], [true, false]);
  // A place of the pilot's own is the same place within a few metres, not within a mile.
  const mine = (miles: number): string | undefined => taken(portable([of(KDAL), wp('HOME', 'user', north(KDAL, miles))]), around({ pilotWaypoint: (ident) => (ident === 'HOME' ? KDAL.position : null) })).waypoints[1]?.ident;
  assert.deepEqual([mine(0.009), mine(0.011)], ['HOME', 'HOME1']);
});
