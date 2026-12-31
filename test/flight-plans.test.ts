/**
 * The flight plans themselves, without the pages: the 56 stored plans and the
 * active one, what may be done to them, and the document the stored ones are
 * kept in between one run and the next.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PLANS_FORMAT, PLANS_VERSION, plansDocument, readPlansDocument } from '../src/core/fpl/plans-file.ts';
import type { PlanWaypoint } from '../src/core/fpl/plans.ts';
import { ACTIVE_PLAN_CAPACITY, FlightPlans, planWaypoint, STORED_PLAN_CAPACITY, STORED_PLAN_COUNT } from '../src/core/fpl/plans.ts';
import type { WaypointRecord } from '../src/core/navdb/types.ts';
import { KDAL, KHPN, KSNA, ROUTE_TO_KHPN, TRM_USA } from './fixtures/nav.ts';

/** A waypoint of the pilot's own, at a place that says which one it is. */
function own(ident: string, lat: number = 10, lon: number = 20): PlanWaypoint {
  return { ident, kind: 'pilot', position: { lat, lon } };
}

function idents(plans: FlightPlans, id: number | 'active'): string {
  return plans.waypoints(id).map((waypoint) => waypoint.ident).join(' ');
}

/** A plan from a list of records, appended one after another. */
function fill(plans: FlightPlans, id: number | 'active', records: readonly WaypointRecord[]): void {
  for (const record of records) assert.equal(plans.insert(id, plans.waypoints(id).length, record), true);
}

test('a stored plan is there from its first waypoint, and gone with its last', () => {
  const plans = new FlightPlans();
  assert.deepEqual(plans.list(), []);
  assert.equal(plans.nextFree(), 1);

  assert.equal(plans.insert(1, 0, KDAL), true);
  assert.deepEqual(plans.list(), [{ number: 1, origin: 'KDAL', destination: '' }], 'a plan of one waypoint leads nowhere yet');
  assert.equal(plans.nextFree(), 2);

  assert.equal(plans.remove(1, 0), true);
  assert.deepEqual(plans.list(), []);
  assert.equal(plans.nextFree(), 1, 'the number is free again');
});

test('a waypoint goes in front of the one it is entered on, or at the end', () => {
  const plans = new FlightPlans();
  fill(plans, 6, [KDAL, KHPN]);
  assert.equal(plans.insert(6, 1, TRM_USA), true);
  assert.equal(idents(plans, 6), 'KDAL TRM KHPN');
  assert.equal(plans.insert(6, 0, KSNA), true);
  assert.equal(idents(plans, 6), 'KSNA KDAL TRM KHPN');
  assert.equal(plans.insert(6, 4, KSNA), true, 'the place after the last one');
  assert.equal(idents(plans, 6), 'KSNA KDAL TRM KHPN KSNA', 'the same waypoint twice is the pilot\'s business');

  for (const place of [-1, 6, 1.5, Number.NaN]) assert.equal(plans.insert(6, place, KDAL), false, `${place} is no place in the plan`);
  for (const number of [0, 57, 1.5, -3]) assert.equal(plans.insert(number, 0, KDAL), false, `${number} is no plan number`);
  assert.equal(idents(plans, 6), 'KSNA KDAL TRM KHPN KSNA', 'and nothing was changed');
});

test('taking a waypoint out, and erasing', () => {
  const plans = new FlightPlans();
  fill(plans, 3, [KDAL, TRM_USA, KHPN]);
  assert.equal(plans.remove(3, 1), true);
  assert.equal(idents(plans, 3), 'KDAL KHPN');
  for (const place of [-1, 2, 0.5]) assert.equal(plans.remove(3, place), false);
  assert.equal(plans.remove(4, 0), false, 'a plan that is not there has nothing to take out');

  plans.erase(3);
  assert.equal(idents(plans, 3), '');
  assert.deepEqual(plans.list(), []);
  plans.erase(3); // nothing to erase: nothing happens
});

test('a stretch of waypoints goes in as one change, in place of what it replaces or of nothing', () => {
  const plans = new FlightPlans();
  fill(plans, 2, [KDAL, KHPN]);
  const stretch = ROUTE_TO_KHPN.slice(0, 3).map(planWaypoint);
  assert.equal(plans.splice(2, 1, 0, stretch), true);
  assert.equal(idents(plans, 2), 'KDAL LIT BWG HNN KHPN', 'in front of the waypoint at that place, and nothing is taken out');
  assert.equal(plans.splice(2, 2, 2, [planWaypoint(TRM_USA)]), true);
  assert.equal(idents(plans, 2), 'KDAL LIT TRM KHPN', 'two give way to one');
  assert.equal(plans.splice(2, 1, 2, []), true);
  assert.equal(idents(plans, 2), 'KDAL KHPN', 'taking out only');
  assert.equal(plans.splice(2, 2, 0, [planWaypoint(KSNA)]), true);
  assert.equal(idents(plans, 2), 'KDAL KHPN KSNA', 'at the end');
  assert.equal(plans.splice(2, 0, 3, stretch), true);
  assert.equal(idents(plans, 2), 'LIT BWG HNN', 'the whole plan');

  // The active plan, and a plan that is not there yet.
  assert.equal(plans.splice('active', 0, 0, stretch), true);
  assert.equal(idents(plans, 'active'), 'LIT BWG HNN');
  assert.equal(plans.splice(9, 0, 0, stretch), true);
  assert.deepEqual(plans.list().map((entry) => entry.number), [2, 9]);
  // A stored plan that is left with no waypoint is gone, as with every other way of emptying it.
  assert.equal(plans.splice(9, 0, 3, []), true);
  assert.deepEqual(plans.list().map((entry) => entry.number), [2]);

  // The plan keeps copies of what it is given.
  const given = planWaypoint(KDAL);
  assert.equal(plans.splice(2, 0, 0, [given]), true);
  given.position.lat = 0;
  given.ident = 'XXXX';
  assert.equal(plans.waypoints(2)[0]?.ident, 'KDAL');
  assert.equal(plans.waypoints(2)[0]?.position.lat, KDAL.position.lat);
});

test('a stretch that does not fit, or has no place in the plan, changes nothing', () => {
  const plans = new FlightPlans();
  for (let i = 0; i < STORED_PLAN_CAPACITY - 2; i++) assert.equal(plans.insert(1, i, own(`P${i}`)), true);
  const before = idents(plans, 1);
  const three = [own('A'), own('B'), own('C')];
  assert.equal(plans.splice(1, 10, 0, three), false, 'three more than 48 is one too many');
  assert.equal(idents(plans, 1), before, 'and none of the three went in');
  assert.equal(plans.splice(1, 10, 1, three), true, 'with one taken out they fit');
  assert.equal(plans.waypoints(1).length, STORED_PLAN_CAPACITY);
  const five = [own('Q1'), own('Q2'), own('Q3'), own('Q4'), own('Q5')];
  assert.equal(plans.splice(1, 0, 5, five), true, 'in a full plan five can still give way to five');
  assert.equal(plans.splice(1, 0, 5, [...five, own('Q6')]), false, 'but not to six');

  const full = idents(plans, 1);
  const noPlaces: ReadonlyArray<readonly [number, number]> = [[-1, 0], [51, 0], [0, -1], [48, 3], [50, 1], [1.5, 0], [0, 1.5], [Number.NaN, 0], [0, Number.NaN]];
  for (const [index, remove] of noPlaces) assert.equal(plans.splice(1, index, remove, []), false, `from ${index}, ${remove} out`);
  for (const number of [0, 57, 2.5, -1]) assert.equal(plans.splice(number, 0, 0, three), false, `${number} is no plan number`);
  assert.equal(idents(plans, 1), full);

  for (let i = 0; i < ACTIVE_PLAN_CAPACITY - 1; i++) assert.equal(plans.insert('active', i, own(`A${i}`)), true);
  assert.equal(plans.splice('active', 0, 0, [own('X'), own('Y')]), false, 'the active plan holds 100');
  assert.equal(plans.splice('active', 0, 0, [own('X')]), true);
  assert.equal(plans.waypoints('active').length, ACTIVE_PLAN_CAPACITY);
});

test('whoever keeps the stored plans is told once of a stretch, however long it is', () => {
  const plans = new FlightPlans();
  let told = 0;
  plans.onStoredChange(() => told++);
  assert.equal(plans.splice(4, 0, 0, ROUTE_TO_KHPN.map(planWaypoint)), true);
  assert.equal(told, 1, 'five waypoints, one change');
  assert.equal(plans.splice(4, 1, 3, [planWaypoint(TRM_USA)]), true);
  assert.equal(told, 2);
  assert.equal(plans.splice(4, 1, 0, []), true, 'nothing out and nothing in is done, and is no change');
  assert.equal(told, 2);
  assert.equal(plans.splice(4, 9, 0, [planWaypoint(TRM_USA)]), false);
  assert.equal(told, 2, 'a refusal is no change');
  assert.equal(plans.splice('active', 0, 0, ROUTE_TO_KHPN.map(planWaypoint)), true);
  assert.equal(told, 2, 'the active plan is not kept');
});

test('a stored plan holds 50 waypoints and the active plan 100', () => {
  const plans = new FlightPlans();
  for (let i = 0; i < STORED_PLAN_CAPACITY; i++) assert.equal(plans.insert(1, i, own(`P${i}`)), true);
  assert.equal(plans.insert(1, 0, own('MORE')), false);
  assert.equal(plans.insert(1, STORED_PLAN_CAPACITY, own('MORE')), false);
  assert.equal(plans.waypoints(1).length, 50);

  for (let i = 0; i < ACTIVE_PLAN_CAPACITY; i++) assert.equal(plans.insert('active', i, own(`A${i}`)), true);
  assert.equal(plans.insert('active', 0, own('MORE')), false);
  assert.equal(plans.waypoints('active').length, 100);
});

test('the list is in the order of where plans start, then where they end, then their numbers', () => {
  const plans = new FlightPlans();
  fill(plans, 7, [KSNA, KHPN]);
  fill(plans, 9, [KHPN, KSNA]);
  fill(plans, 2, [KDAL, KSNA]);
  fill(plans, 6, [KDAL, TRM_USA, KHPN]);
  fill(plans, 4, [KDAL, KHPN]);
  fill(plans, 1, [KDAL]);
  assert.deepEqual(
    plans.list().map((entry) => `${entry.origin}-${entry.destination} ${entry.number}`),
    ['KDAL- 1', 'KDAL-KHPN 4', 'KDAL-KHPN 6', 'KDAL-KSNA 2', 'KHPN-KSNA 9', 'KSNA-KHPN 7'],
  );
  assert.equal(plans.nextFree(), 3, 'the lowest number without a plan');

  assert.deepEqual(plans.alike(6), [4, 6], 'plans from the same place to the same place');
  assert.deepEqual(plans.alike(4), [4, 6]);
  assert.deepEqual(plans.alike(7), [7]);
  assert.deepEqual(plans.alike(30), [30], 'a plan that is not there is alone');
});

test('there are 56 plan numbers, and when all are in use there is no next one', () => {
  const plans = new FlightPlans();
  for (let number = 1; number <= STORED_PLAN_COUNT; number++) assert.equal(plans.insert(number, 0, KDAL), true);
  assert.equal(plans.nextFree(), null);
  assert.equal(plans.list().length, 56);
  plans.erase(31);
  assert.equal(plans.nextFree(), 31);
});

test('selecting copies a stored plan to the active one, in its order or reversed', () => {
  const plans = new FlightPlans();
  fill(plans, 5, [KDAL, TRM_USA, KHPN]);
  assert.equal(plans.select(5), true);
  assert.equal(idents(plans, 'active'), 'KDAL TRM KHPN');

  // A copy: from here on a change to either leaves the other alone.
  plans.remove('active', 1);
  assert.equal(idents(plans, 5), 'KDAL TRM KHPN');
  plans.insert(5, 3, KSNA);
  assert.equal(idents(plans, 'active'), 'KDAL KHPN');

  assert.equal(plans.select(5, true), true);
  assert.equal(idents(plans, 'active'), 'KSNA KHPN TRM KDAL', 'inverted, and in place of what was there');
  assert.equal(idents(plans, 5), 'KDAL TRM KHPN KSNA', 'the stored plan is not turned round');

  assert.equal(plans.select(6), false, 'there is no plan 6');
  assert.equal(idents(plans, 'active'), 'KSNA KHPN TRM KDAL', 'and the active plan stays');
});

test('a plan keeps its own copy of each waypoint, without the runways of an airport', () => {
  const plans = new FlightPlans();
  const record: WaypointRecord = { ...KSNA, position: { ...KSNA.position } };
  plans.insert(1, 0, record);
  record.position.lat = 0;
  record.ident = 'OTHER';
  const kept = plans.waypoints(1)[0];
  assert.equal(kept?.ident, 'KSNA');
  assert.deepEqual(kept?.position, KSNA.position);
  assert.equal(kept !== undefined && 'continuation' in kept, false);
  assert.deepEqual(planWaypoint(TRM_USA), TRM_USA, 'everything else about a waypoint is kept');
});

test('plans that are handed over at the start are copied too', () => {
  const given = new Map<number, PlanWaypoint[]>([[4, [own('RANCH', 3, 4), planWaypoint(KHPN)]]]);
  const plans = new FlightPlans(given);
  plans.movePilotWaypoint('RANCH', { lat: 30, lon: 40 });
  plans.insert(4, 0, KDAL);
  assert.deepEqual(given.get(4), [own('RANCH', 3, 4), planWaypoint(KHPN)], 'what was handed over is as it was');
  given.get(4)?.pop();
  assert.equal(idents(plans, 4), 'KDAL RANCH KHPN', 'and changing it afterwards does not reach the unit');
});

test('switching on again loses the active plan and keeps the stored ones', () => {
  const plans = new FlightPlans();
  fill(plans, 2, [KDAL, KHPN]);
  plans.select(2);
  plans.powerUp();
  assert.equal(idents(plans, 'active'), '');
  assert.equal(idents(plans, 2), 'KDAL KHPN');
});

test('the pilot\'s own waypoints that last are those of the stored plans', () => {
  const plans = new FlightPlans();
  fill(plans, 4, [KDAL, own('GATE', 1, 2), own('RANCH', 3, 4)]);
  fill(plans, 2, [own('RANCH', 3, 4), KHPN]);
  fill(plans, 'active', [own('LAKE', 5, 6)]);
  assert.deepEqual([...plans.pilotWaypoints()], [['RANCH', { lat: 3, lon: 4 }], ['GATE', { lat: 1, lon: 2 }]], 'not LAKE, which only the active plan has');
});

test('a pilot waypoint that is moved is moved in every plan that has it', () => {
  const plans = new FlightPlans();
  fill(plans, 4, [KDAL, own('RANCH', 3, 4)]);
  fill(plans, 2, [own('RANCH', 3, 4), { ...KHPN, ident: 'RANCH' }]);
  fill(plans, 'active', [own('RANCH', 3, 4)]);
  let told = 0;
  plans.onStoredChange(() => told++);

  plans.movePilotWaypoint('RANCH', { lat: 30, lon: 40 });
  assert.deepEqual(plans.waypoints(4)[1]?.position, { lat: 30, lon: 40 });
  assert.deepEqual(plans.waypoints(2)[0]?.position, { lat: 30, lon: 40 });
  assert.deepEqual(plans.waypoints('active')[0]?.position, { lat: 30, lon: 40 });
  assert.deepEqual(plans.waypoints(2)[1]?.position, KHPN.position, 'a database waypoint of the same name is another place');
  assert.equal(told, 1, 'the stored plans changed once');

  plans.movePilotWaypoint('RANCH', { lat: 30, lon: 40 });
  plans.movePilotWaypoint('NOWHERE', { lat: 1, lon: 1 });
  assert.equal(told, 1, 'moving it to where it is, or moving one no plan has, changes nothing');
});

test('whoever keeps the stored plans is told of every change to one, and of none to the active plan', () => {
  const plans = new FlightPlans();
  let told = 0;
  const stop = plans.onStoredChange(() => told++);
  plans.insert(1, 0, KDAL);
  plans.insert(1, 1, KHPN);
  plans.remove(1, 0);
  plans.erase(1);
  assert.equal(told, 4);

  plans.insert(1, 0, KDAL);
  told = 0;
  plans.select(1);
  plans.insert('active', 0, KSNA);
  plans.remove('active', 0);
  plans.erase('active');
  plans.powerUp();
  plans.insert(1, 9, KDAL); // refused
  plans.remove(1, 9); // refused
  assert.equal(told, 0);

  stop();
  plans.insert(1, 1, KHPN);
  assert.equal(told, 0, 'and not after it has asked to be left alone');
});

test('a fault in keeping a plan does not undo the change on the unit', () => {
  const plans = new FlightPlans();
  plans.onStoredChange(() => {
    throw new Error('the disk is full');
  });
  assert.equal(plans.insert(1, 0, KDAL), true);
  assert.equal(idents(plans, 1), 'KDAL');
});

// ------------------------------------------------------------- the document

test('the stored plans go into a document and come back the same', () => {
  const plans = new FlightPlans();
  fill(plans, 6, [KDAL, ...ROUTE_TO_KHPN, KHPN]);
  fill(plans, 2, [KSNA, TRM_USA, own('RANCH', 33.5, -117.25)]);
  fill(plans, 'active', [KHPN]);

  const document = plansDocument(plans);
  assert.equal(document.format, PLANS_FORMAT);
  assert.equal(document.version, PLANS_VERSION);
  assert.deepEqual(document.plans.map((plan) => plan.number), [2, 6], 'by number, and without the active plan');
  assert.deepEqual(document.plans[0]?.waypoints[1], { ident: 'TRM', kind: 'vor', lat: TRM_USA.position.lat, lon: TRM_USA.position.lon, region: 'USA', frequency: 116.2, variation: 13, elevation: -110 });

  // Through text, as it goes through a file.
  const read = readPlansDocument(JSON.parse(JSON.stringify(document)));
  assert.deepEqual(read.problems, []);
  const again = new FlightPlans(read.plans);
  assert.deepEqual(plansDocument(again), document);
  assert.equal(idents(again, 6), 'KDAL LIT BWG HNN JST MXE KHPN');
  assert.deepEqual(again.waypoints(2)[0], planWaypoint(KSNA));
});

function documentOf(plans: unknown): unknown {
  return { format: PLANS_FORMAT, version: PLANS_VERSION, plans };
}
const A = { ident: 'KDAL', kind: 'airport', lat: 32.8, lon: -96.8 };
const B = { ident: 'KHPN', kind: 'airport', lat: 41.1, lon: -73.7 };

test('something that is not a file of flight plans gives none, and says so', () => {
  for (const raw of [undefined, null, 42, 'text', [], [1, 2], true, {}, { format: 'something-else', version: 1, plans: [] }]) {
    const read = readPlansDocument(raw);
    assert.equal(read.plans.size, 0);
    assert.deepEqual(read.problems, ['it is not a file of flight plans']);
  }
  assert.deepEqual(readPlansDocument({ format: PLANS_FORMAT, version: PLANS_VERSION }).problems, ['it has no list of plans']);
  assert.deepEqual(readPlansDocument(documentOf('none')).problems, ['it has no list of plans']);
  assert.deepEqual(readPlansDocument(documentOf([])), { plans: new Map(), procedures: new Map(), problems: [] }, 'a file with no plans is a good file');
});

test('a document of another version is not read at all', () => {
  for (const version of [4, 0, '1', '2', '3', null, undefined, 1.5, 2.5]) {
    const read = readPlansDocument({ format: PLANS_FORMAT, version, plans: [{ number: 1, waypoints: [A, B] }] });
    assert.equal(read.plans.size, 0, `version ${String(version)}`);
    assert.equal(read.problems.length, 1);
    assert.match(read.problems[0] ?? '', /^it was made by another version of the program/);
  }
  assert.equal(readPlansDocument({ format: PLANS_FORMAT, version: 4, plans: [] }).problems[0], 'it was made by another version of the program (its version is 4, this program reads up to 3)');
});

test('a document of version 1, which knew no procedures, is read as it always was', () => {
  assert.equal(PLANS_VERSION, 3);
  for (const version of [1, 2]) {
    const read = readPlansDocument({ format: PLANS_FORMAT, version, plans: [{ number: 4, waypoints: [A, B] }] });
    assert.deepEqual(read.problems, []);
    assert.deepEqual([...read.plans.keys()], [4]);
    assert.equal(read.plans.get(4)?.length, 2);
    assert.equal(read.procedures.size, 0);
  }
});

test('a plan with a waypoint that cannot be right is left out whole, and the others are read', () => {
  const wrong: [string, unknown][] = [
    ['is not a waypoint', 'KDAL'],
    ['is not a waypoint', null],
    ['has no identifier of one to six letters and digits', { ...A, ident: 'kdal' }],
    ['has no identifier of one to six letters and digits', { ...A, ident: 'TOOLONG' }],
    ['has no identifier of one to six letters and digits', { ...A, ident: '' }],
    ['has no identifier of one to six letters and digits', { ...A, ident: 7 }],
    ['is of no kind the unit knows', { ...A, kind: 'heliport' }],
    ['is of no kind the unit knows', { ...A, kind: undefined }],
    ['has no position that can be right', { ...A, lat: 90.5 }],
    ['has no position that can be right', { ...A, lon: -181 }],
    ['has no position that can be right', { ...A, lat: '32.8' }],
    ['has no position that can be right', { ...A, lon: null }],
    ['has no position that can be right', { ident: 'KDAL', kind: 'airport' }],
  ];
  for (const [why, waypoint] of wrong) {
    const read = readPlansDocument(documentOf([{ number: 6, waypoints: [A, waypoint, B] }, { number: 9, waypoints: [B, A] }]));
    assert.deepEqual([...read.plans.keys()], [9], why);
    assert.deepEqual(read.problems, [`flight plan 6 is left out: waypoint 2 ${why}`]);
  }
});

test('plans that cannot be plans are left out one by one', () => {
  const tooMany = Array.from({ length: 51 }, () => A);
  const read = readPlansDocument(
    documentOf([
      { number: 4, waypoints: [A, B] },
      { number: 4, waypoints: [B, A] },
      { number: 57, waypoints: [A] },
      { number: '5', waypoints: [A] },
      'plan',
      { number: 8, waypoints: [] },
      { number: 9 },
      { number: 10, waypoints: tooMany },
      { number: 11, waypoints: Array.from({ length: 50 }, () => A) },
    ]),
  );
  assert.deepEqual([...read.plans.keys()], [4, 11]);
  assert.equal(read.plans.get(4)?.[0]?.ident, 'KDAL', 'of two plans with one number the first is taken');
  assert.deepEqual(read.problems, [
    'flight plan 4 is left out: the file has that number twice, and the first one was taken',
    'entry 3 is left out: it has no plan number from 1 to 56',
    'entry 4 is left out: it has no plan number from 1 to 56',
    'entry 5 is left out: it has no plan number from 1 to 56',
    'flight plan 8 is left out: it has no waypoints',
    'flight plan 9 is left out: it has no waypoints',
    'flight plan 10 is left out: it has 51 waypoints, and a stored plan holds 50',
  ]);
});

test('what else a waypoint says is left out when it cannot be right, and the waypoint is kept', () => {
  const read = readPlansDocument(
    documentOf([
      {
        number: 1,
        waypoints: [
          { ...A, region: 'usa', name: 'DALLAS\nLOVE', airport: 'not one', frequency: 99999, variation: 200, elevation: 99999, extra: 'dropped' },
          { ...A, region: 'USA', name: 'DALLAS LOVE', airport: 'KDAL', frequency: 113.9, variation: -4.5, elevation: 487 },
          { ...A, frequency: Number.POSITIVE_INFINITY, variation: '3', elevation: null },
        ],
      },
    ]),
  );
  assert.deepEqual(read.problems, []);
  assert.deepEqual(read.plans.get(1), [
    { ident: 'KDAL', kind: 'airport', position: { lat: 32.8, lon: -96.8 } },
    { ident: 'KDAL', kind: 'airport', position: { lat: 32.8, lon: -96.8 }, region: 'USA', name: 'DALLAS LOVE', airport: 'KDAL', frequency: 113.9, variation: -4.5, elevation: 487 },
    { ident: 'KDAL', kind: 'airport', position: { lat: 32.8, lon: -96.8 } },
  ]);
});

test('a pilot waypoint is in one place, whichever plans have it', () => {
  const ranch = (lat: number): unknown => ({ ident: 'RANCH', kind: 'pilot', lat, lon: 40 });
  const read = readPlansDocument(
    documentOf([
      { number: 9, waypoints: [ranch(31), B] },
      { number: 3, waypoints: [A, ranch(30)] },
      { number: 5, waypoints: [ranch(30), { ident: 'RANCH', kind: 'fix', lat: 1, lon: 1 }] },
    ]),
  );
  assert.deepEqual(read.plans.get(9)?.[0]?.position, { lat: 30, lon: 40 }, 'the plan with the lowest number says where it is');
  assert.deepEqual(read.plans.get(5)?.[1]?.position, { lat: 1, lon: 1 }, 'a database waypoint of that name is left where it is');
  assert.deepEqual(read.problems, ["flight plan 9 had the pilot's waypoint RANCH in another place than an earlier plan: the earlier plan's place was taken"]);
  assert.deepEqual([...new FlightPlans(read.plans).pilotWaypoints()], [['RANCH', { lat: 30, lon: 40 }]]);
});

test('plans that would hold more of the pilot\'s waypoints than the unit can are left out', () => {
  const pilot = (n: number): unknown => ({ ident: `P${n}`, kind: 'pilot', lat: 1, lon: 1 });
  const plans: unknown[] = [];
  // Twenty plans of fifty different waypoints are a thousand: one more than the unit holds.
  for (let number = 1; number <= 20; number++) {
    plans.push({ number, waypoints: Array.from({ length: 50 }, (_, i) => pilot((number - 1) * 50 + i)) });
  }
  plans.push({ number: 21, waypoints: [pilot(0), pilot(1), A] });
  const read = readPlansDocument(documentOf(plans));
  assert.equal(read.plans.has(20), false);
  assert.equal(read.plans.has(21), true, 'a later plan that needs no new ones is still read');
  assert.deepEqual(read.problems, ["flight plan 20 is left out: with it there would be more than 999 waypoints of the pilot's own"]);
  assert.equal(new FlightPlans(read.plans).pilotWaypoints().size, 950);
});

test('reading never throws, whatever it is given', () => {
  const junk: unknown[] = [undefined, null, 0, -1, 1e308, Number.NaN, '', 'x', [], {}, [[]], { plans: null }, () => 1, Symbol('s'), new Date(0), new Map()];
  for (const a of junk) {
    for (const b of junk) {
      for (const raw of [documentOf(a), documentOf([a]), documentOf([{ number: 1, waypoints: a }]), documentOf([{ number: 1, waypoints: [a, b] }]), documentOf([{ number: a, waypoints: [A] }])]) {
        const read = readPlansDocument(raw);
        assert.equal(read.plans instanceof Map, true);
        for (const problem of read.problems) assert.equal(typeof problem, 'string');
      }
    }
  }
});
