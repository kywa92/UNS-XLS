/**
 * The leg being flown, without pages (src/core/guidance): where a position is
 * against a great circle, how wide the aircraft turns, and the tracker that
 * says which leg it is and when the next one takes its place.
 *
 * The places are on a grid at the equator, where a degree is 60.04 nautical
 * miles either way and the numbers can be read.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { planLegs, runAround } from '../src/core/fpl/legs.ts';
import type { PlanWaypoint } from '../src/core/fpl/plans.ts';
import { ACTIVE_PLAN_CAPACITY, FlightPlans, planStart } from '../src/core/fpl/plans.ts';
import { advance, bearingTrue, pathOffset } from '../src/core/geo/course.ts';
import type { Position } from '../src/core/geo/position.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import type { AircraftFix } from '../src/core/guidance/tracker.ts';
import { AIRBORNE_SPEED_KT, ALERT_SECONDS, legState, LegTracker } from '../src/core/guidance/tracker.ts';
import { DEFAULT_TURN_PROFILE, leadDistanceNm, turnBankDeg, turnRadiusNm } from '../src/core/guidance/turn.ts';
import { CALM } from '../src/core/guidance/wind.ts';

/** One degree along the equator, or along a meridian, in nautical miles. */
const DEGREE = 60.0405;

function near(actual: number | null, expected: number, tolerance: number, what: string): void {
  assert.ok(actual !== null && Math.abs(actual - expected) <= tolerance, `${what}: ${String(actual)} should be within ${tolerance} of ${expected}`);
}

function at(ident: string, lat: number, lon: number, more: Partial<PlanWaypoint> = {}): PlanWaypoint {
  return { ident, kind: 'fix', position: { lat, lon }, ...more };
}

/** A line of waypoints eastward along the equator, a degree apart, and one to the north of the third. */
const A = at('A', 0, 0);
const B = at('B', 0, 1);
const C = at('C', 0, 2);
const D = at('D', 0, 3);
const N = at('N', 1, 2);
const X = at('X', -1, 1);

// --------------------------------------------------------------- geometry

test('a position against a great circle: how far along, how far to the side, and which way the path leads there', () => {
  const left = pathOffset(A.position, C.position, { lat: 0.5, lon: 1 });
  near(left?.alongNm ?? null, DEGREE, 0.01, 'a degree along');
  near(left?.crossNm ?? null, -DEGREE / 2, 0.01, 'half a degree to the left is negative');
  near(left?.courseTrue ?? null, 90, 1e-6, 'eastward');
  near(left?.lengthNm ?? null, 2 * DEGREE, 0.001, 'the length of the path');
  near(pathOffset(A.position, C.position, { lat: -0.25, lon: 0.5 })?.crossNm ?? null, DEGREE / 4, 0.01, 'to the right is positive');

  near(pathOffset(A.position, C.position, { lat: 0, lon: -0.5 })?.alongNm ?? null, -DEGREE / 2, 0.001, 'behind the start');
  near(pathOffset(A.position, C.position, { lat: 0, lon: 2.5 })?.alongNm ?? null, 2.5 * DEGREE, 0.001, 'beyond the end');
  assert.equal(pathOffset(A.position, C.position, A.position)?.alongNm, 0);
  assert.equal(pathOffset(A.position, C.position, C.position)?.crossNm, 0);

  // The other way along the same path, right and left change places.
  near(pathOffset(C.position, A.position, { lat: 0.5, lon: 1 })?.crossNm ?? null, DEGREE / 2, 0.01, 'westward, the north is to the right');
  near(pathOffset(C.position, A.position, { lat: 0.5, lon: 1 })?.courseTrue ?? null, 270, 1e-6, 'westward');
  // Northward along a meridian.
  near(pathOffset(C.position, N.position, { lat: 0.5, lon: 2.1 })?.crossNm ?? null, DEGREE / 10, 0.01, 'northward, the east is to the right');
  near(pathOffset(C.position, N.position, { lat: 0.5, lon: 2.1 })?.courseTrue ?? null, 0, 1e-6, 'northward');
});

test('a great circle changes its direction as it goes, and the offset follows it', () => {
  const start: Position = { lat: 40, lon: -100 };
  const end: Position = { lat: 50, lon: -20 };
  const initial = bearingTrue(start, end);
  for (const miles of [0, 500, 1500, 3000]) {
    const on = advance(start, initial, miles);
    const offset = pathOffset(start, end, on);
    near(offset?.alongNm ?? null, miles, 0.001, `${miles} NM along`);
    near(offset?.crossNm ?? null, 0, 0.001, 'on the path');
    // The direction there is the bearing of a point a mile further on.
    near(offset?.courseTrue ?? null, bearingTrue(on, advance(start, initial, miles + 1)), 0.01, `the direction at ${miles} NM`);
    const right = advance(on, (offset?.courseTrue ?? 0) + 90, 12.5);
    near(pathOffset(start, end, right)?.crossNm ?? null, 12.5, 0.001, 'twelve and a half miles to the right');
    near(pathOffset(start, end, right)?.alongNm ?? null, miles, 0.01, 'and abeam the same point');
  }
  near(pathOffset(start, end, start)?.lengthNm ?? null, distanceNm(start, end), 0.001, 'the length is the distance');
  // Across the date line.
  near(pathOffset({ lat: 0, lon: 179 }, { lat: 0, lon: -179 }, { lat: 0.5, lon: 180 })?.alongNm ?? null, DEGREE, 0.001, 'across the date line');
});

test('a position a quarter of the way round the earth to the side is abeam every point of the path alike: it is measured from the start', () => {
  // The path is the equator, eastward: the north pole is to its left.
  const top = pathOffset(A.position, C.position, { lat: 90, lon: 0 });
  near(top?.crossNm ?? null, -90 * DEGREE, 0.01, 'a quarter of the way round, to the left');
  assert.equal(top?.alongNm, 0);
  near(top?.courseTrue ?? null, 90, 1e-6, 'the way the path leads at its start');
  near(pathOffset(A.position, C.position, { lat: -90, lon: 0 })?.crossNm ?? null, 90 * DEGREE, 0.01, 'and to the right');
});

test('two places that are one place have no path between them', () => {
  assert.equal(pathOffset(A.position, A.position, B.position), null);
  assert.equal(pathOffset(A.position, { lat: 0, lon: 0.00001 }, B.position), null, 'a metre apart');
  assert.notEqual(pathOffset(A.position, { lat: 0, lon: 0.0001 }, B.position), null, 'ten metres apart');
  assert.equal(pathOffset({ lat: 0, lon: 0 }, { lat: 0, lon: 180 }, B.position), null, 'opposite ends of the earth: every way round is as short');
});

test('where a position is on a leg', () => {
  const state = legState(A.position, C.position, { lat: 0.1, lon: 0.5 });
  near(state.distanceNm, distanceNm({ lat: 0.1, lon: 0.5 }, C.position), 1e-9, 'straight to the waypoint');
  near(state.bearingTrue, bearingTrue({ lat: 0.1, lon: 0.5 }, C.position), 1e-9, 'its direction');
  near(state.courseTrue, 90, 1e-6, 'the leg leads east');
  near(state.crossTrackNm, -DEGREE / 10, 0.001, 'a tenth of a degree to the left');
  near(state.alongToGoNm, 1.5 * DEGREE, 0.001, 'a degree and a half to go along it');
  near(legState(A.position, C.position, { lat: 0, lon: 2.25 }).alongToGoNm, -DEGREE / 4, 0.001, 'past the waypoint it is negative');
  assert.equal(legState(A.position, C.position, C.position).bearingTrue, null, 'at the waypoint there is no direction to it');

  // A leg of no length has no direction and no side: it is over as it begins.
  const none = legState(B.position, B.position, A.position);
  assert.deepEqual({ course: none.courseTrue, cross: none.crossTrackNm, toGo: none.alongToGoNm }, { course: null, cross: null, toGo: 0 });
  near(none.distanceNm, DEGREE, 0.001, 'the distance to it is still measured');
});

// ------------------------------------------------------------------- turns

test('the aircraft turns at standard rate while that takes less than 25 degrees of bank, and at 25 degrees above', () => {
  near(turnBankDeg(150), 22.4, 0.05, 'three degrees a second at 150 knots');
  near(turnBankDeg(250), 25, 1e-9, 'at 250 knots the bank limit holds');
  assert.ok(turnBankDeg(169) < 25 && turnBankDeg(171) === 25, 'the two meet at about 170 knots');
  // Three degrees a second: a circle in two minutes.
  near(turnRadiusNm(150), 150 / (20 * Math.PI * 3), 0.001, 'the radius of a standard-rate turn');
  near(turnRadiusNm(250), 250 ** 2 / (68625 * Math.tan((25 * Math.PI) / 180)), 0.001, 'the radius at 25 degrees of bank');
  assert.equal(turnRadiusNm(0), 0);
  near(turnRadiusNm(250, { ...DEFAULT_TURN_PROFILE, bankLimitDeg: 30, turnRateLimit: 0 }), 250 ** 2 / (68625 * Math.tan(Math.PI / 6)), 0.001, 'no limit on the rate of turn');
  near(turnBankDeg(150, { ...DEFAULT_TURN_PROFILE, bankLimitDeg: 15 }), 15, 1e-9, 'a smaller bank limit');
  // A slower rate of turn is a limit like any other: one degree a second at 150 knots is 7.8 degrees of bank.
  near(turnBankDeg(150, { ...DEFAULT_TURN_PROFILE, turnRateLimit: 1 }), 7.82, 0.01, 'a third of the rate');
  assert.equal(turnRadiusNm(250, { ...DEFAULT_TURN_PROFILE, bankLimitDeg: 0, turnRateLimit: 0 }), 0, 'an autopilot that does not bank does not turn: no radius to reckon with');
  // Where a turn has to begin, in still air and in a wind, is in test/turns.test.ts.
});

// ------------------------------------------------------- fences in a plan

test('a discontinuity stands behind its waypoint, and no leg leads across it', () => {
  const plans = new FlightPlans();
  for (const waypoint of [A, B, C]) plans.insert('active', plans.waypoints('active').length, waypoint);
  assert.equal(plans.putAhead(X), true);
  const idents = (): string => plans.waypoints('active').map((waypoint) => `${waypoint.ident}${waypoint.fence ? '|' : ''}`).join(' ');
  assert.equal(idents(), 'X| A B C');
  assert.deepEqual(planLegs(plans.waypoints('active')).map((leg) => leg.path), ['IF', 'IF', 'TF', 'TF'], 'the plan begins again behind the fence');
  assert.deepEqual(runAround(plans.waypoints('active'), 0), { first: 0, last: 0 });
  assert.deepEqual(runAround(plans.waypoints('active'), 2), { first: 1, last: 3 });
  assert.deepEqual(runAround(plans.waypoints('active'), 9), { first: 0, last: -1 }, 'no such waypoint: no run');
  assert.deepEqual(runAround([], 0), { first: 0, last: -1 });
  assert.equal(planStart(plans.waypoints('active')), 1, 'the plan proper begins behind the last discontinuity');
  assert.equal(planStart([A, B]), 0);
  assert.equal(planStart([]), 0);

  // Another waypoint in its place, and another in front of it.
  assert.equal(plans.putAhead(N, true), true);
  assert.equal(idents(), 'N| A B C');
  assert.equal(plans.putAhead(X), true);
  assert.equal(idents(), 'X| N| A B C');
  assert.equal(planStart(plans.waypoints('active')), 2);

  // A waypoint typed on the line behind the fence goes behind the fence. One that is taken out leaves its fence to the one in front.
  plans.insert('active', 2, D);
  assert.equal(idents(), 'X| N| D A B C');
  plans.remove('active', 1);
  assert.equal(idents(), 'X| D A B C', 'the two discontinuities are one');
  plans.insert('active', 1, N);
  plans.remove('active', 0);
  assert.equal(idents(), 'N D A B C', 'a discontinuity in front of everything is none');

  // A stretch that takes the place of a waypoint with a discontinuity behind it gets the discontinuity.
  plans.putAhead(X);
  assert.equal(plans.splice('active', 0, 1, [B, C]), true);
  assert.equal(idents(), 'B C| N D A B C');
  assert.equal(plans.splice('active', 1, 1, []), true);
  assert.equal(idents(), 'B| N D A B C', 'and with nothing put in, the waypoint in front of it does');
  assert.equal(plans.splice('active', 0, 1, []), true);
  assert.equal(idents(), 'N D A B C');

  // At the end of the plan a discontinuity still stands, and the plan proper does not begin behind it.
  plans.erase('active');
  plans.putAhead(X);
  assert.equal(idents(), 'X|');
  assert.equal(planStart(plans.waypoints('active')), 0);
  assert.deepEqual(runAround(plans.waypoints('active'), 0), { first: 0, last: 0 });
  plans.insert('active', 1, A);
  assert.equal(idents(), 'X| A', 'the next waypoint is typed behind it');
  assert.equal(planStart(plans.waypoints('active')), 1, 'and the plan proper begins there');

  // A waypoint taken out leaves its discontinuity to the one in front, which had none.
  plans.replace('active', [C, D]);
  plans.putAhead(B);
  plans.insert('active', 0, A);
  assert.equal(idents(), 'A B| C D');
  plans.remove('active', 1);
  assert.equal(idents(), 'A| C D');
  assert.equal(planStart(plans.waypoints('active')), 1);
});

test('a discontinuity is the active plan\'s: a full plan takes no waypoint in front, and stored plans have none', () => {
  const plans = new FlightPlans();
  for (let index = 0; index < ACTIVE_PLAN_CAPACITY; index++) plans.insert('active', index, at(`W${index}`, 10, index / 10));
  assert.equal(plans.putAhead(X), false, 'full');
  assert.equal(plans.waypoints('active').length, ACTIVE_PLAN_CAPACITY);
  assert.equal(plans.waypoints('active')[0]?.ident, 'W0', 'and nothing changed');
  assert.equal(plans.putAhead(X, true), true, 'in the place of the first there is room');
  assert.equal(plans.waypoints('active')[0]?.fence, true);

  // A waypoint that is handed to a plan with a discontinuity on it comes in without.
  plans.erase('active');
  plans.insert('active', 0, { ...A, fence: true });
  plans.insert(3, 0, { ...A, fence: true });
  plans.replace(4, [{ ...A, fence: true }, B]);
  plans.splice(3, 1, 0, [{ ...B, fence: true }]);
  assert.equal(plans.waypoints('active')[0]?.fence, undefined);
  assert.deepEqual([...plans.waypoints(3), ...plans.waypoints(4)].map((waypoint) => waypoint.fence), [undefined, undefined, undefined, undefined]);
  // And selecting a stored plan brings none.
  plans.putAhead(X);
  plans.select(4);
  assert.deepEqual(plans.waypoints('active').map((waypoint) => waypoint.fence), [undefined, undefined]);
});

test('whoever watches the active plan is told at once of every change to it, and of none to a stored plan', () => {
  const plans = new FlightPlans(new Map([[2, [A, B]]]));
  let told = 0;
  const stop = plans.onActiveChange(() => told++);
  plans.insert('active', 0, A);
  plans.insert('active', 1, B);
  assert.equal(told, 2);
  plans.splice('active', 2, 0, [C, D]);
  plans.remove('active', 0);
  plans.putAhead(X);
  plans.select(2);
  plans.replace('active', [A, B, C]);
  plans.erase('active');
  assert.equal(told, 8);
  plans.erase('active');
  assert.equal(told, 8, 'an empty plan that is erased has not changed');
  plans.insert(2, 2, C);
  plans.erase(2);
  assert.equal(told, 8, 'a stored plan is another matter');
  // A waypoint of the pilot's own that is moved: told if the active plan has it.
  plans.insert('active', 0, { ident: 'MINE', kind: 'pilot', position: { lat: 1, lon: 1 } });
  plans.movePilotWaypoint('MINE', { lat: 2, lon: 2 });
  assert.equal(told, 10);
  plans.movePilotWaypoint('MINE', { lat: 2, lon: 2 });
  plans.movePilotWaypoint('OTHER', { lat: 3, lon: 3 });
  assert.equal(told, 10, 'not where nothing moved');
  stop();
  plans.erase('active');
  assert.equal(told, 10);
});

test('a departure goes where the plan proper begins, and an approach does not take the place of a waypoint that a discontinuity follows', () => {
  const airport: PlanWaypoint = { ident: 'KAAA', kind: 'airport', position: { lat: 0, lon: 0 } };
  const there: PlanWaypoint = { ident: 'KBBB', kind: 'airport', position: { lat: 0, lon: 3 } };
  const runway: PlanWaypoint = { ident: 'RW09', kind: 'runway', airport: 'KAAA', position: { lat: 0, lon: 0.01 } };
  const plans = new FlightPlans();
  plans.replace('active', [airport, B, there]);
  plans.putAhead(X);
  const record = { airport: 'KAAA', ident: 'DEP1', name: 'DEP1', transition: null, runway: 'RW09' };
  assert.equal(plans.setProcedure('active', 'sid', record, [runway, C]), 'done');
  assert.equal(plans.waypoints('active').map((waypoint) => `${waypoint.ident}${waypoint.fence ? '|' : ''}`).join(' '), 'X| RW09 C B KBBB', 'the runway takes the airport\'s place, behind the discontinuity');
  assert.equal(plans.procedures('active').sid?.ident, 'DEP1');

  // What an erased plan keeps is one waypoint with a discontinuity behind it: an approach to it goes behind that.
  const kept = new FlightPlans();
  kept.putAhead(there);
  const approach = { airport: 'KBBB', ident: 'R09', name: 'RNAV', transition: null, runway: 'RW09' };
  assert.equal(kept.setProcedure('active', 'approach', approach, [C, D]), 'done');
  assert.equal(kept.waypoints('active').map((waypoint) => `${waypoint.ident}${waypoint.fence ? '|' : ''}`).join(' '), 'KBBB| C D');
  assert.equal(kept.setProcedure('active', 'star', { ...approach, ident: 'ARR1', name: 'ARR1' }, [N]), 'done');
  assert.equal(kept.waypoints('active').map((waypoint) => `${waypoint.ident}${waypoint.fence ? '|' : ''}`).join(' '), 'KBBB| N C D', 'and an arrival in front of the approach');

  // A plan that is an approach and nothing else: the arrival goes in front of it, at the very start.
  const only = new FlightPlans();
  only.replace('active', [there]);
  only.setProcedure('active', 'approach', approach, [C, D]);
  only.setProcedure('active', 'star', { ...approach, ident: 'ARR1', name: 'ARR1' }, [N]);
  assert.equal(only.waypoints('active').map((waypoint) => waypoint.ident).join(' '), 'N C D');

  // A waypoint that takes the place of a departure's first waypoint ends the departure, as taking that waypoint out would.
  const departing = new FlightPlans();
  departing.replace('active', [airport, B, there]);
  departing.setProcedure('active', 'sid', record, [runway, C]);
  assert.equal(departing.procedures('active').sid?.ident, 'DEP1');
  assert.equal(departing.putAhead(X, true), true);
  assert.equal(departing.waypoints('active').map((waypoint) => `${waypoint.ident}${waypoint.fence ? '|' : ''}`).join(' '), 'X| C B KBBB');
  assert.equal(departing.procedures('active').sid, undefined);
  assert.equal(departing.waypoints('active')[1]?.procedure, undefined, 'its other waypoints are plain ones');
  // In front of the departure it ends nothing, and neither does another that takes its place there:
  // the waypoint that gives way is the one at the front, not the departure's first behind it.
  const ahead = new FlightPlans();
  ahead.replace('active', [airport, B, there]);
  ahead.setProcedure('active', 'sid', record, [runway, C]);
  assert.equal(ahead.putAhead(N), true);
  assert.equal(ahead.procedures('active').sid?.ident, 'DEP1');
  assert.equal(ahead.putAhead(D, true), true);
  assert.equal(ahead.waypoints('active').map((waypoint) => `${waypoint.ident}${waypoint.fence ? '|' : ''}`).join(' '), 'D| RW09 C B KBBB');
  assert.equal(ahead.procedures('active').sid?.ident, 'DEP1');
  assert.deepEqual(ahead.waypoints('active').map((waypoint) => waypoint.procedure ?? '-'), ['-', 'sid', 'sid', '-', '-']);
});

// --------------------------------------------------------------- the tracker

/** A tracker over an active plan of the given waypoints. */
function tracking(...waypoints: PlanWaypoint[]): { plans: FlightPlans; tracker: LegTracker; idents(): string } {
  const plans = new FlightPlans();
  if (waypoints.length > 0) plans.replace('active', waypoints);
  const tracker = new LegTracker(plans);
  return { plans, tracker, idents: () => plans.waypoints('active').map((waypoint) => `${waypoint.ident}${waypoint.fence ? '|' : ''}`).join(' ') };
}

function fix(lat: number, lon: number, groundSpeedKt: number = 250, onGround: boolean | null = false): AircraftFix {
  return { position: { lat, lon }, groundSpeedKt, onGround };
}

/** An approach to the airport at D that ends at B, with C beyond its missed-approach fence, behind the waypoints given. */
function withApproach(...before: PlanWaypoint[]): { plans: FlightPlans; tracker: LegTracker; idents(): string } {
  const made = tracking(...before, { ident: 'KDDD', kind: 'airport', position: D.position });
  const record = { airport: 'KDDD', ident: 'R09', name: 'RNAV', transition: null, runway: null };
  assert.equal(made.plans.setProcedure('active', 'approach', record, [{ ...B, role: 'MAP' }, { ...C, role: 'HP', missed: true }]), 'done');
  return made;
}

/** The leg as `A>B`, `>B` for one flown direct, or `-` for none. */
function legOf(tracker: LegTracker): string {
  const leg = tracker.leg;
  return leg === null ? '-' : `${leg.from?.ident ?? ''}>${leg.to.ident}`;
}

const T0 = Date.UTC(2026, 11, 25, 18, 42, 0);

test('there is no leg until the pilot makes one, and the first leg of the plan is what is offered', () => {
  const { plans, tracker } = tracking(A, B, C);
  assert.equal(tracker.leg, null);
  assert.equal(tracker.legChange, 'AUTO');
  assert.equal(tracker.alert, false);
  assert.equal(tracker.flying, false);
  assert.deepEqual([tracker.proposal()?.from.ident, tracker.proposal()?.to?.ident], ['A', 'B']);
  assert.equal(tracker.update(fix(0, 0.5), T0), false, 'flying along the plan makes no leg');
  assert.equal(tracker.leg, null);
  assert.equal(tracker.state({ lat: 0, lon: 0 }), null);
  assert.equal(tracker.next(), null);
  assert.equal(tracker.nextLeg(), null);
  assert.equal(tracker.noAutoChange(), null);
  assert.deepEqual(tracker.beyond(), []);

  assert.equal(tracking().tracker.proposal(), null, 'an empty plan offers nothing');
  assert.equal(tracking(A).tracker.proposal()?.to, null, 'a plan of one waypoint offers where to come from, and nowhere to go');
  // The first leg is offered from where the plan proper begins, and not across a fence.
  plans.putAhead(X);
  assert.deepEqual([tracker.proposal()?.from.ident, tracker.proposal()?.to?.ident], ['A', 'B']);
  // A plan that is the last waypoint of an approach and what lies beyond its fence.
  const approach = withApproach();
  assert.equal(approach.idents(), 'B C');
  assert.deepEqual([approach.tracker.proposal()?.from.ident, approach.tracker.proposal()?.to ?? null], ['B', null]);

  assert.equal(tracker.fly(A, B), 'done');
  assert.equal(tracker.proposal(), null, 'with a leg there is nothing to offer');
});

test('a leg from one waypoint of the plan to the next, and what the tracker says of it', () => {
  const { tracker, idents } = tracking(A, B, C, D);
  assert.equal(tracker.fly(A, B), 'done');
  assert.equal(legOf(tracker), 'A>B');
  assert.equal(tracker.leg?.toIndex, 1);
  assert.equal(tracker.leg?.since, null, 'the aircraft has not been at A');
  assert.equal(idents(), 'A B C D', 'the plan is as it was');
  assert.equal(tracker.next()?.ident, 'C');
  assert.equal(tracker.noAutoChange(), null);
  const next = tracker.nextLeg();
  near(next?.lengthNm ?? null, DEGREE, 0.001, 'the length of the leg after this one');
  near(next?.courseTrue ?? null, 90, 1e-6, 'and the way it leads');

  const state = tracker.state({ lat: 0.05, lon: 0.4 });
  near(state?.alongToGoNm ?? null, 0.6 * DEGREE, 0.001, 'to go along the leg');
  near(state?.crossTrackNm ?? null, -0.05 * DEGREE, 0.001, 'left of it');

  // What lies beyond the TO waypoint: each waypoint behind it, with the miles from the one before.
  const beyond = tracker.beyond();
  assert.deepEqual(beyond.map((row) => row.index), [2, 3]);
  near(beyond[0]?.legNm ?? null, DEGREE, 0.001, 'B to C');
  near(beyond[1]?.legNm ?? null, DEGREE, 0.001, 'C to D');

  // The waypoint that follows one on the plan, and the plan's waypoint of a name.
  assert.equal(tracker.following(A)?.ident, 'B');
  assert.equal(tracker.following(B)?.ident, 'C');
  assert.equal(tracker.following(D), null, 'nothing follows the last');
  assert.equal(tracker.following(X), null, 'nor one that the plan does not have');
  assert.equal(tracker.onPlan('C')?.ident, 'C');
  assert.equal(tracker.onPlan('A')?.ident, 'A', 'behind the leg, if that is where the plan has it');
  assert.equal(tracker.onPlan('X'), null);
});

test('in the air the next waypoint becomes the TO waypoint where the turn to the next leg begins', () => {
  const { tracker } = tracking(A, B, N, D);
  tracker.fly(A, B);
  // B to N turns left by about 45 degrees (N is a degree north and a degree east of B).
  const change = bearingTrue(B.position, N.position) - 90;
  const lead = leadDistanceNm(250, change, DEGREE);
  assert.ok(lead > 1 && lead < 2, `the turn takes ${lead.toFixed(2)} NM at 250 knots`);
  const before = (miles: number): AircraftFix => fix(0, 1 - miles / DEGREE);

  // To a hundredth of a mile: a turn reckoned a degree wrong would begin two hundredths off.
  assert.equal(tracker.update(before(lead + 0.005), T0), false);
  assert.equal(legOf(tracker), 'A>B', 'a little before that place: not yet');
  assert.equal(tracker.update(before(lead - 0.005), T0 + 1000), true, 'a little past it: the leg has changed');
  assert.equal(legOf(tracker), 'B>N');
  assert.equal(tracker.leg?.toIndex, 2);
  assert.equal(tracker.leg?.since, T0 + 1000, 'the aircraft was at B when the leg changed');
  assert.deepEqual(tracker.leg?.start, B.position);
  assert.equal(tracker.update(before(lead - 0.1), T0 + 2000), false, 'and one sample changes one leg');
  assert.equal(legOf(tracker), 'B>N');

  // An aircraft that turns otherwise begins its turn elsewhere: no limit on the rate of turn, 30 degrees of bank, and no time to respond.
  const brisk = { bankLimitDeg: 30, turnRateLimit: 0, rollRateDegPerSec: 0, bankPerDegree: 0 };
  const other = new LegTracker(tracking(A, B, N, D).plans, brisk);
  other.fly(A, B);
  const earlier = leadDistanceNm(250, change, DEGREE, brisk);
  assert.ok(lead - earlier > 0.5, `${earlier.toFixed(2)} NM for this one, ${lead.toFixed(2)} for the ordinary one`);
  assert.equal(other.update(before(earlier + 0.005), T0), false);
  assert.equal(other.update(before(earlier - 0.005), T0), true);
});

test('a turn of more than 120 degrees begins at the waypoint, and a leg ends abeam its waypoint however far to the side', () => {
  // A to C and back to B: a turn of 180 degrees.
  const back = tracking(A, C, B).tracker;
  back.fly(A, C);
  assert.equal(back.update(fix(0, 1.999), T0), false, 'a hair before the waypoint');
  assert.equal(back.update(fix(0, 2.001), T0), true, 'at it');
  assert.equal(legOf(back), 'C>B');

  const wide = tracking(A, B, C).tracker;
  wide.fly(A, B);
  assert.equal(wide.update(fix(0.5, 0.9), T0), false);
  assert.equal(wide.update(fix(0.5, 1.01), T0), true, 'thirty miles to the side, abeam the waypoint');
  assert.equal(legOf(wide), 'B>C');
});

test('no leg change on the ground, none on MAN, none across a fence and none at the end of the plan', () => {
  const ground = tracking(A, B, C).tracker;
  ground.fly(A, B);
  assert.equal(ground.update(fix(0, 1.5, 20, true), T0), false, 'taxiing past the waypoint');
  assert.equal(legOf(ground), 'A>B');
  assert.equal(ground.flying, false);
  assert.equal(ground.update(fix(0, 1.5, 20, false), T0), true, 'in the air it changes');

  // Where the simulator does not say whether the aircraft is on the ground, its speed does.
  const unknown = tracking(A, B, C).tracker;
  unknown.fly(A, B);
  assert.equal(unknown.update(fix(0, 1.5, AIRBORNE_SPEED_KT - 1, null), T0), false);
  assert.equal(unknown.flying, false);
  assert.equal(unknown.update(fix(0, 1.5, AIRBORNE_SPEED_KT, null), T0), true);
  assert.equal(unknown.flying, true);
  assert.equal(AIRBORNE_SPEED_KT, 50);

  const manual = tracking(A, B, C).tracker;
  manual.fly(A, B);
  manual.setLegChange('MAN');
  assert.equal(manual.noAutoChange(), 'manual');
  assert.equal(manual.next(), null);
  assert.equal(manual.update(fix(0, 1.5), T0), false);
  assert.equal(legOf(manual), 'A>B', 'the unit goes on along the leg');
  near(manual.state({ lat: 0, lon: 1.5 })?.alongToGoNm ?? null, -DEGREE / 2, 0.001, 'past its waypoint');
  manual.setLegChange('AUTO');
  assert.equal(manual.noAutoChange(), null);
  assert.equal(manual.update(fix(0, 1.5), T0), true, 'back on AUTO the leg changes at once');

  const end = tracking(A, B).tracker;
  end.fly(A, B);
  assert.equal(end.noAutoChange(), 'end');
  assert.equal(end.update(fix(0, 1.5), T0), false);
  assert.equal(legOf(end), 'A>B');

  // The missed-approach fence: the approach ends at its missed approach point.
  const approach = withApproach(A).tracker;
  approach.fly(A, B);
  assert.equal(approach.noAutoChange(), 'missed-approach');
  assert.equal(approach.update(fix(0, 1.5), T0), false);
  assert.equal(legOf(approach), 'A>B');
  // Beyond it the plan goes on as any plan: the pilot has taken the leg across.
  assert.equal(approach.direct(C, { lat: 0, lon: 1.5 }, T0), 'done');
  assert.equal(approach.noAutoChange(), 'end');
});

test('a leg to a waypoint that the plan does not have: it stands at the front of the plan, with a discontinuity behind it', () => {
  const { tracker, idents } = tracking(A, B, C);
  assert.equal(tracker.fly(A, X), 'done');
  assert.equal(idents(), 'X| A B C');
  assert.equal(legOf(tracker), 'A>X');
  assert.equal(tracker.leg?.toIndex, 0);
  assert.equal(tracker.noAutoChange(), 'discontinuity');
  assert.equal(tracker.next(), null);
  assert.deepEqual(tracker.beyond(), [], 'nothing is reckoned beyond the fence');
  assert.equal(tracker.update(fix(-1.2, 1.2), T0), false, 'and no leg change crosses it');
  assert.equal(tracker.following(X), null, 'nothing follows a waypoint with a discontinuity behind it');

  // Another such waypoint takes its place: the plan does not fill up with them.
  assert.equal(tracker.direct(N, { lat: 0, lon: 0 }, T0), 'done');
  assert.equal(idents(), 'N| A B C');
  assert.equal(legOf(tracker), '>N');
  // On to a waypoint of the plan: the leg has been taken across the discontinuity, and what the plan had in front of it is gone.
  assert.equal(tracker.direct(B, { lat: 0, lon: 0 }, T0), 'done');
  assert.equal(idents(), 'A B C');
  assert.equal(legOf(tracker), '>B');
  assert.equal(tracker.leg?.toIndex, 1);
  assert.equal(tracker.noAutoChange(), null);
  // And off the plan again: the plan's own first waypoint is not the unit's to replace.
  assert.equal(tracker.direct(X, { lat: 0, lon: 0 }, T0), 'done');
  assert.equal(idents(), 'X| A B C');

  // The discontinuity outweighs MAN as the reason: it is the one the lamp is lit for.
  tracker.setLegChange('MAN');
  assert.equal(tracker.noAutoChange(), 'discontinuity');

  // A waypoint at the front that the pilot's plan had all along is not the unit's to replace.
  const own = tracking(A, B, C);
  own.plans.putAhead(D);
  own.tracker.fly(A, X);
  assert.equal(own.idents(), 'X| D| A B C');
});

test('direct to a waypoint of the plan by its place: the one meant of two of a name, and nothing for a place the plan does not have', () => {
  // A plan that passes B twice.
  const { tracker, idents } = tracking(A, B, C, B, D);
  tracker.directAt(3, { lat: 0.5, lon: 0.5 }, T0);
  assert.equal(legOf(tracker), '>B');
  assert.equal(tracker.leg?.toIndex, 3, 'the second B');
  assert.equal(tracker.leg?.from, null);
  assert.deepEqual(tracker.leg?.start, { lat: 0.5, lon: 0.5 }, 'the leg begins where the aircraft is');
  assert.equal(tracker.leg?.since, T0);
  assert.equal(tracker.next()?.ident, 'D');
  // Looked for by its name from the TO waypoint on, it would be this one again. By its place it is the first.
  tracker.directAt(1, { lat: 0.5, lon: 0.5 }, T0 + 1000);
  assert.equal(tracker.leg?.toIndex, 1);
  assert.equal(tracker.leg?.since, T0 + 1000);
  assert.equal(tracker.next()?.ident, 'C');
  assert.equal(idents(), 'A B C B D', 'the plan is as it was');

  // A place that the plan does not have: nothing happens.
  tracker.directAt(5, { lat: 0, lon: 0 }, T0 + 2000);
  tracker.directAt(-1, { lat: 0, lon: 0 }, T0 + 2000);
  assert.equal(tracker.leg?.toIndex, 1);
  assert.equal(tracker.leg?.since, T0 + 1000);
  const none = tracking(A, B).tracker;
  none.directAt(2, { lat: 0, lon: 0 }, T0);
  assert.equal(none.leg, null);
});

test('direct to a waypoint that is put into the plan where the pilot says: legs lead on from it', () => {
  const { tracker, idents, plans } = tracking(A, B, C);
  assert.equal(tracker.directNew(N, 1, { lat: 0.2, lon: 0.4 }, T0), 'done');
  assert.equal(idents(), 'A N B C', 'in front of the waypoint that had that place, and with no discontinuity');
  assert.equal(legOf(tracker), '>N');
  assert.equal(tracker.leg?.toIndex, 1);
  assert.deepEqual(tracker.leg?.start, { lat: 0.2, lon: 0.4 });
  assert.equal(tracker.leg?.since, T0);
  assert.equal(tracker.next()?.ident, 'B');
  assert.equal(tracker.noAutoChange(), null);
  // The plan keeps a copy: nothing done to the waypoint that was given reaches it.
  assert.notEqual(plans.waypoints('active')[1], N);

  // At the end, which is the place past the last waypoint.
  assert.equal(tracker.directNew(X, 4, { lat: 0, lon: 0 }, T0), 'done');
  assert.equal(idents(), 'A N B C X');
  assert.equal(tracker.leg?.toIndex, 4);
  assert.equal(tracker.noAutoChange(), 'end');
  // At the front.
  assert.equal(tracker.directNew(D, 0, { lat: 0, lon: 0 }, T0), 'done');
  assert.equal(idents(), 'D A N B C X');
  assert.equal(tracker.leg?.toIndex, 0);
  assert.equal(tracker.next()?.ident, 'A');

  // No such place: nothing is changed, and the leg is the one it was.
  assert.equal(tracker.directNew(B, 7, { lat: 0, lon: 0 }, T0), 'full');
  assert.equal(tracker.directNew(B, -1, { lat: 0, lon: 0 }, T0), 'full');
  assert.equal(idents(), 'D A N B C X');
  assert.equal(legOf(tracker), '>D');

  // A full plan has no room.
  const many: PlanWaypoint[] = [];
  for (let index = 0; index < ACTIVE_PLAN_CAPACITY; index++) many.push(at(`W${index}`, 10, index / 10));
  const full = tracking(...many);
  full.tracker.fly(many[0] as PlanWaypoint, many[1] as PlanWaypoint);
  assert.equal(full.tracker.directNew(X, 5, { lat: 0, lon: 0 }, T0), 'full');
  assert.equal(legOf(full.tracker), 'W0>W1');
  assert.equal(full.plans.waypoints('active').length, ACTIVE_PLAN_CAPACITY);
});

test('a leg that the pilot makes across a discontinuity takes out what the plan has in front of it', () => {
  // Direct to a waypoint behind it, by its place.
  const { tracker, idents } = tracking(A, B, C);
  tracker.fly(A, X);
  assert.equal(idents(), 'X| A B C');
  tracker.directAt(2, { lat: 0, lon: 0 }, T0);
  assert.equal(idents(), 'A B C');
  assert.equal(legOf(tracker), '>B');
  assert.equal(tracker.leg?.toIndex, 1, 'the waypoint has moved up with the plan');
  assert.equal(tracker.next()?.ident, 'C');

  // A leg from the waypoint in front of it to one behind it. The FROM waypoint is the leg's own, and stays with the leg.
  tracker.fly(B, X);
  assert.equal(idents(), 'X| A B C');
  assert.equal(tracker.fly(X, B), 'done');
  assert.equal(idents(), 'A B C');
  assert.equal(legOf(tracker), 'X>B');
  assert.equal(tracker.leg?.toIndex, 1);

  // Flying to the waypoint that the discontinuity follows crosses nothing.
  tracker.fly(B, X);
  assert.equal(tracker.direct(X, { lat: 0, lon: 0 }, T0), 'done');
  assert.equal(idents(), 'X| A B C');
  tracker.directAt(0, { lat: 0, lon: 0 }, T0);
  assert.equal(idents(), 'X| A B C');
  assert.equal(tracker.noAutoChange(), 'discontinuity');

  // A waypoint put in behind the discontinuity is beyond it too.
  assert.equal(tracker.directNew(N, 1, { lat: 0, lon: 0 }, T0), 'done');
  assert.equal(idents(), 'N A B C');
  assert.equal(tracker.leg?.toIndex, 0);
  // And one put in front of the waypoint that the discontinuity follows is not: legs lead from it to that waypoint, and no further.
  tracker.fly(A, X);
  assert.equal(idents(), 'X| N A B C');
  assert.equal(tracker.directNew(D, 0, { lat: 0, lon: 0 }, T0), 'done');
  assert.equal(idents(), 'D X| N A B C');
  assert.equal(tracker.leg?.toIndex, 0);
  assert.equal(tracker.next()?.ident, 'X');
  assert.equal(tracker.noAutoChange(), null);

  // Two discontinuities: everything goes that the plan has up to the last one in front of the TO waypoint, and nothing behind that.
  const two = tracking(A, B, C);
  two.plans.putAhead(D);
  two.plans.putAhead(X);
  assert.equal(two.idents(), 'X| D| A B C');
  two.tracker.directAt(1, { lat: 0, lon: 0 }, T0);
  assert.equal(two.idents(), 'D| A B C', 'across the first only');
  assert.equal(two.tracker.leg?.toIndex, 0);
  assert.equal(two.tracker.noAutoChange(), 'discontinuity');
  two.plans.putAhead(X);
  two.tracker.directAt(4, { lat: 0, lon: 0 }, T0);
  assert.equal(two.idents(), 'A B C', 'across both');
  assert.equal(two.tracker.leg?.toIndex, 2);
  assert.equal(legOf(two.tracker), '>C');

  // After a crossing the plan's own first waypoint is not the unit's to replace: a waypoint off the plan goes in front of it.
  const after = tracking(A, B, C);
  after.tracker.direct(X, { lat: 0, lon: 0 }, T0);
  after.tracker.direct(B, { lat: 0, lon: 0 }, T0);
  after.tracker.direct(X, { lat: 0, lon: 0 }, T0);
  assert.equal(after.idents(), 'X| A B C');
  // The one that the unit put there still gives way to the next.
  after.tracker.direct(N, { lat: 0, lon: 0 }, T0);
  assert.equal(after.idents(), 'N| A B C');

  // The missed-approach fence is the one that takes nothing out.
  const approach = withApproach(A);
  approach.tracker.fly(A, B);
  approach.tracker.directAt(2, { lat: 0, lon: 0 }, T0);
  assert.equal(approach.idents(), 'A B C');
  assert.equal(approach.tracker.leg?.toIndex, 2);
  assert.notEqual(approach.plans.procedures('active').approach, undefined);
});

test('a full plan has no room for a waypoint it does not have, and the leg is not made', () => {
  const many: PlanWaypoint[] = [];
  for (let index = 0; index < ACTIVE_PLAN_CAPACITY; index++) many.push(at(`W${index}`, 10, index / 10));
  const { tracker, plans } = tracking(...many);
  assert.equal(tracker.fly(many[0] as PlanWaypoint, X), 'full');
  assert.equal(tracker.direct(X, { lat: 0, lon: 0 }, T0), 'full');
  assert.equal(tracker.leg, null);
  assert.equal(plans.waypoints('active').length, ACTIVE_PLAN_CAPACITY);
  assert.equal(tracker.fly(many[0] as PlanWaypoint, many[1] as PlanWaypoint), 'done', 'a leg of the plan needs no room');
});

test('the TO waypoint is taken where the plan has it behind the FROM waypoint', () => {
  // A plan that passes B twice.
  const { tracker, plans, idents } = tracking(A, B, C, B, D);
  tracker.fly(C, B);
  assert.equal(tracker.leg?.toIndex, 3, 'behind C, not in front of it');
  assert.equal(tracker.onPlan('B'), plans.waypoints('active')[3], 'the plan\'s B from the TO waypoint on');
  assert.equal(tracker.following(B)?.ident, 'D', 'and what follows that one');
  tracker.fly(B, D);
  assert.equal(tracker.following(B)?.ident, 'D', 'the B that the leg comes from, which is in front of the TO waypoint');
  tracker.fly(A, B);
  assert.equal(tracker.leg?.toIndex, 1);
  assert.equal(tracker.onPlan('B'), plans.waypoints('active')[1]);
  // Whichever B the leg being flown leads to, the leg from A leads to the B behind A.
  tracker.fly(C, B);
  tracker.fly(A, B);
  assert.equal(tracker.leg?.toIndex, 1);
  // From a waypoint that the plan does not have: the B that the leg being flown leads to, or the next one on.
  tracker.fly(C, B);
  tracker.fly(X, B);
  assert.equal(tracker.leg?.toIndex, 3);
  tracker.fly(A, B);
  // The first waypoint of the plan is a waypoint of the plan: nothing is put in front for it.
  tracker.fly(X, A);
  assert.equal(tracker.leg?.toIndex, 0);
  assert.equal(idents(), 'A B C B D');
  // From a waypoint that the plan does not have, the nearest ahead of the leg being flown.
  tracker.fly(C, D);
  tracker.fly(X, B);
  assert.equal(tracker.leg?.toIndex, 1, 'from the leg on there is none, so the one in front of it');
  // Direct: from the TO waypoint on first, then anywhere.
  tracker.direct(C, { lat: 0, lon: 0 }, T0);
  assert.equal(tracker.direct(B, { lat: 0, lon: 0 }, T0), 'done');
  assert.equal(tracker.leg?.toIndex, 3);
  assert.equal(tracker.direct(A, { lat: 0, lon: 0 }, T0), 'done');
  assert.equal(tracker.leg?.toIndex, 0, 'behind the aircraft, if that is where the plan has it');
  assert.equal(idents(), 'A B C B D');
  assert.equal(tracker.following(B)?.ident, 'C', 'what follows a waypoint is looked for around the leg first');
  tracker.direct(D, { lat: 0, lon: 0 }, T0);
  assert.equal(tracker.following(B)?.ident, 'D');
  assert.equal(tracker.onPlan('B'), plans.waypoints('active')[1], 'from the TO waypoint on the plan has no B, so the first it has');
});

test('with no leg yet, a place that the plan has twice is the first of the two', () => {
  // Another place of A's name, further on in the plan.
  const other = at('A', 0, 5);
  const named = tracking(A, B, other);
  assert.equal(named.tracker.onPlan('A'), named.plans.waypoints('active')[0], 'by name: the plan\'s first A');

  // The same place twice: a leg from a waypoint that the plan does not have, and a leg flown direct.
  const from = tracking(A, B, A);
  assert.equal(from.tracker.fly(X, A), 'done');
  assert.equal(from.tracker.leg?.toIndex, 0);
  assert.equal(from.idents(), 'A B A', 'and nothing is put in front for it');
  const direct = tracking(A, B, A);
  assert.equal(direct.tracker.direct(A, { lat: 1, lon: 1 }, T0), 'done');
  assert.equal(direct.tracker.leg?.toIndex, 0);
});

test('a plan that passes two places twice: the leg is the one around the leg being flown', () => {
  const { tracker, idents } = tracking(A, B, C, B, C);
  tracker.fly(B, C);
  assert.equal(tracker.leg?.toIndex, 2, 'with no leg yet, the first B and the C behind it');
  tracker.fly(C, B);
  assert.equal(tracker.leg?.toIndex, 3, 'the C that the leg leads to, and the B behind it');
  tracker.fly(B, C);
  assert.equal(tracker.leg?.toIndex, 4, 'the B that the leg now leads to, and the C behind that one: not the first of each');
  assert.equal(idents(), 'A B C B C');
});

test('a leg flown direct begins where the aircraft was, at the time it was sent', () => {
  const { tracker } = tracking(A, B, C);
  assert.equal(tracker.direct(C, { lat: 1, lon: 1 }, T0), 'done');
  assert.equal(legOf(tracker), '>C');
  assert.deepEqual(tracker.leg?.start, { lat: 1, lon: 1 });
  assert.equal(tracker.leg?.since, T0);
  const state = tracker.state({ lat: 1, lon: 1 });
  near(state?.courseTrue ?? null, bearingTrue({ lat: 1, lon: 1 }, C.position), 1e-6, 'the leg leads from there to the waypoint');
  near(state?.crossTrackNm ?? null, 0, 1e-6, 'and the aircraft is on it');
  // A leg flown direct that begins at its waypoint is over as it begins.
  const none = tracking(A, B, C).tracker;
  none.direct(B, B.position, T0);
  assert.equal(none.update(fix(0, 1), T0), true);
  assert.equal(legOf(none), 'B>C');
});

test('a leg flown direct by an aircraft that has a turn to make begins where the turn ends, and anew where the aircraft comes out of it', () => {
  // A hundred and twenty miles east of C on the equator, flying east at 250 knots, and sent direct to C, which is straight behind.
  const here = { lat: 0, lon: 4 };
  const east = { trackTrue: 90, groundSpeedKt: 250, air: { tasKt: 250, wind: CALM } };
  const { tracker } = tracking(A, B, C);
  tracker.update({ ...fix(0, 4), trackTrue: 90 }, T0);
  assert.equal(tracker.direct(C, here, T0, east), 'done');
  assert.equal(tracker.leg?.joining, true);
  assert.equal(tracker.leg?.since, T0, 'the time is when the pilot went direct');
  // The turn is four miles wide at 250 knots, round by the right: the leg begins that far south of where the aircraft was.
  const began = tracker.leg?.start ?? here;
  near(-began.lat * DEGREE, 2 * turnRadiusNm(250), 0.3, 'south of the equator by the width of the turn');
  assert.ok(began.lon > 4, 'and a little further east, where the turn was begun');

  // Flying on east, and then round: the leg stands as it was reckoned until the aircraft goes straight at the waypoint.
  tracker.update({ ...fix(0, 4.02), trackTrue: 90, bankDeg: 0 }, T0 + 1000);
  assert.equal(tracker.leg?.joining, true);
  assert.deepEqual(tracker.leg?.start, began);
  const coming = { lat: -0.06, lon: 4.03 };
  const straightAt = bearingTrue(coming, C.position);
  tracker.update({ position: coming, groundSpeedKt: 250, onGround: false, trackTrue: straightAt - 3.1, bankDeg: 0 }, T0 + 60_000);
  assert.equal(tracker.leg?.joining, true, 'a little more than three degrees off: not yet');
  tracker.update({ position: coming, groundSpeedKt: 250, onGround: false, trackTrue: straightAt - 2.9, bankDeg: 10.1 }, T0 + 60_000);
  assert.equal(tracker.leg?.joining, true, 'within three degrees, and still banked by more than ten');
  tracker.update({ position: coming, groundSpeedKt: 250, onGround: false, trackTrue: straightAt - 2.9, bankDeg: -10 }, T0 + 61_000);
  assert.equal(tracker.leg?.joining, false, 'within three degrees with ten of bank: the turn is over');
  assert.deepEqual(tracker.leg?.start, coming, 'and the leg begins where the aircraft is');
  assert.equal(tracker.leg?.since, T0);
  near(tracker.state(coming)?.crossTrackNm ?? null, 0, 1e-9, 'on it');

  // A simulator that gives no bank: the direction alone says that the turn is over.
  for (const bankDeg of [null, undefined]) {
    const other = tracking(A, B, C).tracker;
    other.update({ ...fix(0, 4), trackTrue: 90 }, T0);
    other.direct(C, here, T0, east);
    other.update({ position: coming, groundSpeedKt: 250, onGround: false, trackTrue: straightAt, ...(bankDeg === null ? { bankDeg } : {}) }, T0 + 60_000);
    assert.equal(other.leg?.joining, false);
  }
  // An aircraft that never goes straight at the waypoint: the turn is given up where it comes abeam, and the leg stays as it was reckoned.
  const past = tracking(A, B, C).tracker;
  past.update({ ...fix(0, 4), trackTrue: 90 }, T0);
  past.direct(C, here, T0, east);
  const reckoned = past.leg?.start ?? here;
  const leads = bearingTrue(reckoned, C.position);
  // Three miles to the right of the leg, and so many miles before the point abeam the waypoint.
  const beside = (milesBefore: number): Position => advance(advance(C.position, leads + 180, milesBefore), leads + 90, 3);
  past.update({ position: beside(0.5), groundSpeedKt: 250, onGround: false, trackTrue: 0, bankDeg: 0 }, T0 + 60_000);
  assert.equal(past.leg?.joining, true, 'half a mile before it is abeam, going north: still turning');
  past.update({ position: beside(-0.05), groundSpeedKt: 250, onGround: false, trackTrue: 0, bankDeg: 0 }, T0 + 61_000);
  assert.equal(past.leg?.joining, false, 'abeam, three miles to the side, and still going north');
  assert.deepEqual(past.leg?.start, reckoned, 'the leg is the one that was reckoned');

  // And one that gives no track cannot say: the leg stands as it was reckoned.
  const blind = tracking(A, B, C).tracker;
  blind.update({ ...fix(0, 4), trackTrue: 90 }, T0);
  blind.direct(C, here, T0, east);
  blind.update({ position: coming, groundSpeedKt: 250, onGround: false }, T0 + 60_000);
  assert.equal(blind.leg?.joining, true);
});

test('a leg flown direct begins where the aircraft is: on the ground, with no word of how it moves, and with the waypoint straight ahead', () => {
  const here = { lat: 0, lon: 4 };
  const east = { trackTrue: 90, groundSpeedKt: 250, air: { tasKt: 250, wind: CALM } };
  // On the ground, whatever way the aircraft points.
  const ground = tracking(A, B, C).tracker;
  ground.update({ ...fix(0, 4, 20, true), trackTrue: 90 }, T0);
  ground.direct(C, here, T0, { ...east, groundSpeedKt: 20 });
  assert.equal(ground.leg?.joining, false);
  assert.deepEqual(ground.leg?.start, here);
  // In the air with no word of how the aircraft moves: no simulator, or a unit that is only told where it is.
  const untold = tracking(A, B, C).tracker;
  untold.update(fix(0, 4), T0);
  untold.direct(C, here, T0);
  assert.equal(untold.leg?.joining, false);
  assert.deepEqual(untold.leg?.start, here);
  // Flying west, straight at the waypoint, and up to three degrees beside it.
  for (const [track, joining] of [[270, false], [273, false], [267, false], [273.5, true], [266.5, true]] as const) {
    const west = tracking(A, B, C).tracker;
    west.update({ ...fix(0, 4), trackTrue: track }, T0);
    west.direct(C, here, T0, { ...east, trackTrue: track });
    assert.equal(west.leg?.joining, joining, `on a track of ${track}`);
    if (!joining) assert.deepEqual(west.leg?.start, here);
  }
  // At the waypoint itself there is no direction to turn to.
  const over = tracking(A, B, C).tracker;
  over.update({ ...fix(0, 2), trackTrue: 90 }, T0);
  over.direct(C, C.position, T0, east);
  assert.equal(over.leg?.joining, false);
  // The other two ways of going direct reckon the same turn.
  const byPlace = tracking(A, B, C).tracker;
  byPlace.update({ ...fix(0, 4), trackTrue: 90 }, T0);
  byPlace.directAt(2, here, T0, east);
  assert.equal(byPlace.leg?.joining, true);
  const typed = tracking(A, B, C).tracker;
  typed.update({ ...fix(0, 4), trackTrue: 90 }, T0);
  assert.equal(typed.directNew(X, 1, here, T0, east), 'done');
  assert.equal(typed.leg?.joining, true);
  assert.equal(typed.leg?.to.ident, 'X');
  // In still air, where the unit knows of no air at all, the turn is reckoned with the ground speed.
  const still = tracking(A, B, C).tracker;
  still.update({ ...fix(0, 4), trackTrue: 90 }, T0);
  still.direct(C, here, T0, { trackTrue: 90, groundSpeedKt: 250, air: null });
  near(-(still.leg?.start.lat ?? 0) * DEGREE, 2 * turnRadiusNm(250), 0.3, 'the same four miles');
});

test('the time at the FROM waypoint: the leg change, the takeoff, or the leg being flown from it already', () => {
  const { tracker } = tracking(A, B, C, D);
  tracker.fly(A, B);
  assert.equal(tracker.leg?.since, null);
  tracker.departed(T0);
  assert.equal(tracker.leg?.since, T0, 'a leg made before the takeoff comes from its waypoint from the takeoff on');
  tracker.departed(T0 + 5000);
  assert.equal(tracker.leg?.since, T0, 'and is not put back');
  tracker.fly(A, C);
  assert.equal(tracker.leg?.since, T0, 'the same FROM waypoint keeps its time');
  tracker.fly(B, C);
  assert.equal(tracker.leg?.since, null, 'another has none');
  tracker.direct(D, { lat: 0, lon: 0 }, T0 + 7000);
  tracker.departed(T0 + 9000);
  assert.equal(tracker.leg?.since, T0 + 7000, 'a leg flown direct has the time it was sent');
  tracker.powerUp();
  tracker.departed(T0);
  assert.equal(tracker.leg, null);
});

test('the waypoint alert begins thirty seconds before the leg change and ends with it', () => {
  const { tracker } = tracking(A, B, C);
  tracker.fly(A, B);
  const lead = leadDistanceNm(240, 0, DEGREE);
  // At 240 knots the aircraft covers four miles a minute: thirty seconds are two miles.
  const before = (miles: number): AircraftFix => fix(0, 1 - miles / DEGREE, 240);
  tracker.update(before(lead + 2.1), T0);
  assert.equal(tracker.alert, false, 'thirty-one and a half seconds away');
  tracker.update(before(lead + 1.9), T0);
  assert.equal(tracker.alert, true, 'twenty-eight and a half');
  tracker.update(before(lead + 2.5), T0);
  assert.equal(tracker.alert, true, 'a speed that wavers does not end it');
  tracker.update(before(lead + 2.99), T0);
  assert.equal(tracker.alert, true, 'up to forty-five seconds away');
  tracker.update(before(lead + 3.04), T0);
  assert.equal(tracker.alert, false, 'the aircraft going away again does: forty-five and a half');
  tracker.update(before(lead + 1), T0);
  assert.equal(tracker.alert, true);
  assert.equal(tracker.update(before(lead - 0.01), T0), true);
  assert.equal(tracker.alert, false, 'the leg has changed');
  assert.equal(ALERT_SECONDS, 30);

  // With no leg change to come the alert is for the waypoint itself, and ends when it is behind.
  tracker.setLegChange('MAN');
  const c = (miles: number): AircraftFix => fix(0, 2 - miles / DEGREE, 240);
  tracker.update(c(2.1), T0);
  assert.equal(tracker.alert, false);
  tracker.update(c(1.9), T0);
  assert.equal(tracker.alert, true);
  tracker.update(c(-0.1), T0);
  assert.equal(tracker.alert, false, 'the waypoint is behind');

  // None on the ground, none standing still, and none once nothing is heard of the aircraft.
  const ground = tracking(A, B, C).tracker;
  ground.fly(A, B);
  ground.update(fix(0, 0.99, 240, true), T0);
  assert.equal(ground.alert, false);
  ground.update(fix(0, 0.99, 0, false), T0);
  assert.equal(ground.alert, false);
  ground.update(fix(0, 0.99, 240, false), T0);
  assert.equal(ground.alert, true);
  ground.silent();
  assert.equal(ground.alert, false);
  ground.update(fix(0, 0.99, 240, false), T0);
  ground.detached();
  assert.equal(ground.alert, false);
  assert.equal(ground.flying, false, 'another aircraft is not known to fly');
  // A leg made anew begins without an alert.
  ground.update(fix(0, 0.99, 240, false), T0);
  assert.equal(ground.alert, true);
  ground.fly(A, B);
  assert.equal(ground.alert, false);
});

test('on the ground a leg holds only while the plan is as it was up to its TO waypoint', () => {
  const { plans, tracker } = tracking(A, B, C);
  tracker.fly(A, B);
  plans.insert('active', 3, D);
  assert.equal(legOf(tracker), 'A>B', 'a waypoint added behind it');
  plans.insert('active', 2, N);
  assert.equal(legOf(tracker), 'A>B', 'and one put in behind the TO waypoint');
  plans.remove('active', 2);
  assert.equal(legOf(tracker), 'A>B');
  plans.insert('active', 1, X);
  assert.equal(tracker.leg, null, 'a waypoint put in front of the TO waypoint ends the leg');
  assert.deepEqual([tracker.proposal()?.from.ident, tracker.proposal()?.to?.ident], ['A', 'X'], 'and the first leg is offered anew');

  tracker.fly(A, X);
  plans.splice('active', 0, 1, [N]);
  assert.equal(tracker.leg, null, 'the first waypoint replaced: the departure chosen after the first leg');
  tracker.fly(N, X);
  plans.remove('active', 1);
  assert.equal(tracker.leg, null, 'the TO waypoint taken out');
  tracker.fly(N, B);
  plans.replace('active', [A, B, C]);
  assert.equal(tracker.leg, null, 'another plan');
  tracker.fly(A, B);
  plans.replace('active', [A, B, D]);
  assert.equal(legOf(tracker), 'A>B', 'another plan that begins the same');
  plans.erase('active');
  assert.equal(tracker.leg, null, 'no plan at all');
  assert.equal(plans.waypoints('active').length, 0);

  // The waypoint that the unit put in front for the leg is part of how the plan was.
  const off = tracking(A, B, C);
  off.tracker.fly(A, X);
  off.plans.insert('active', 4, D);
  assert.equal(legOf(off.tracker), 'A>X');
  off.plans.replace('active', [A, B]);
  assert.equal(off.tracker.leg, null);
});

test('in the air the leg is kept: its TO waypoint is found again, or put at the front of the plan', () => {
  const { plans, tracker, idents } = tracking(A, B, C, D);
  tracker.fly(B, C);
  tracker.update(fix(0, 1.2), T0);
  assert.equal(tracker.flying, true);
  plans.insert('active', 0, X);
  assert.equal(legOf(tracker), 'B>C');
  assert.equal(tracker.leg?.toIndex, 3, 'a waypoint in front of it: the TO waypoint is one further on');
  plans.remove('active', 0);
  plans.remove('active', 0);
  assert.equal(tracker.leg?.toIndex, 1, 'and back');
  assert.equal(legOf(tracker), 'B>C', 'the FROM waypoint is the leg\'s own, in the plan or not');

  // A plan that passes the waypoint twice: the place nearest to where it was.
  plans.replace('active', [C, A, B, C, D]);
  assert.equal(tracker.leg?.toIndex, 0, 'one place before or two after: the nearer');
  assert.equal(idents(), 'C A B C D', 'the plan has it: nothing is put in front');
  plans.replace('active', [A, C, B, C]);
  assert.equal(tracker.leg?.toIndex, 1, 'one place on or three: the nearer');
  plans.replace('active', [C, N, C, D]);
  assert.equal(tracker.leg?.toIndex, 2, 'one place either way: the one further on');
  plans.replace('active', [A, C, B, N, C]);
  assert.equal(tracker.leg?.toIndex, 1, 'one place before or two after, in the middle of a plan');

  // A plan that does not have it: it is kept at the front, with a discontinuity behind it.
  plans.replace('active', [A, B, D]);
  assert.equal(idents(), 'C| A B D');
  assert.equal(tracker.leg?.toIndex, 0);
  assert.equal(tracker.noAutoChange(), 'discontinuity');
  plans.replace('active', [N, D]);
  assert.equal(idents(), 'C| N D', 'and again');
  plans.erase('active');
  assert.equal(idents(), 'C|', 'no plan leaves the leg');
  assert.equal(legOf(tracker), 'B>C');

  // The alert goes on through a change of the plan behind the leg.
  const alerting = tracking(A, B, C);
  alerting.tracker.fly(A, B);
  alerting.tracker.update(fix(0, 0.99, 240), T0);
  assert.equal(alerting.tracker.alert, true);
  alerting.plans.insert('active', 3, D);
  assert.equal(alerting.tracker.alert, true);

  // A full plan that does not have the waypoint cannot keep it: the leg ends.
  const full = tracking(A, B, C);
  full.tracker.fly(A, B);
  full.tracker.update(fix(0, 0.99, 240), T0);
  assert.equal(full.tracker.alert, true);
  const many: PlanWaypoint[] = [];
  for (let index = 0; index < ACTIVE_PLAN_CAPACITY; index++) many.push(at(`W${index}`, 10, index / 10));
  full.plans.replace('active', many);
  assert.equal(full.tracker.leg, null);
  assert.equal(full.tracker.alert, false);
});

test('an erased active plan keeps the TO waypoint of the leg being flown, on the ground too', () => {
  const { tracker, idents } = tracking(A, B, C);
  tracker.fly(A, B);
  tracker.departed(T0);
  tracker.erasePlan();
  assert.equal(idents(), 'B|');
  assert.equal(legOf(tracker), 'A>B');
  assert.equal(tracker.leg?.toIndex, 0);
  assert.equal(tracker.leg?.since, T0, 'the leg is the same leg');
  assert.equal(tracker.noAutoChange(), 'discontinuity');
  tracker.erasePlan();
  assert.equal(idents(), 'B|', 'erased again, it is still there');
  // What is put ahead after that takes its place.
  tracker.direct(X, { lat: 0, lon: 0 }, T0);
  assert.equal(idents(), 'X|');

  const none = tracking(A, B);
  none.tracker.erasePlan();
  assert.equal(none.idents(), '', 'with no leg the plan is simply erased');
  assert.equal(none.tracker.leg, null);
});

test('a waypoint of the pilot\'s own that is moved takes its leg with it', () => {
  const mine: PlanWaypoint = { ident: 'MINE', kind: 'pilot', position: { lat: 0, lon: 1 } };
  const { plans, tracker } = tracking(A, mine, C);
  tracker.fly(A, mine);
  tracker.pilotWaypointMoved('MINE', { lat: 0.5, lon: 1 });
  plans.movePilotWaypoint('MINE', { lat: 0.5, lon: 1 });
  assert.equal(legOf(tracker), 'A>MINE', 'on the ground, where a changed plan would end the leg');
  assert.deepEqual(tracker.leg?.to.position, { lat: 0.5, lon: 1 });
  // As the waypoint the leg comes from, and with the same name on a waypoint that is not the pilot's.
  tracker.fly(mine, C);
  tracker.pilotWaypointMoved('MINE', { lat: 0.25, lon: 1 });
  assert.deepEqual(tracker.leg?.start, { lat: 0.25, lon: 1 });
  assert.deepEqual(tracker.leg?.from?.position, { lat: 0.25, lon: 1 });
  tracker.pilotWaypointMoved('C', { lat: 9, lon: 9 });
  assert.deepEqual(tracker.leg?.to.position, C.position, 'C is no waypoint of the pilot\'s');
  // The waypoint that the unit put in front of the plan is known where it has been moved to.
  const off = tracking(A, B);
  off.tracker.direct(mine, { lat: 0, lon: 0 }, T0);
  off.tracker.pilotWaypointMoved('MINE', { lat: 0.5, lon: 1 });
  off.plans.movePilotWaypoint('MINE', { lat: 0.5, lon: 1 });
  off.tracker.direct(X, { lat: 0, lon: 0 }, T0);
  assert.equal(off.idents(), 'X| A B', 'so the next one takes its place');
});

test('switching on: no leg, and leg changes are automatic again', () => {
  const { tracker, plans } = tracking(A, B, C);
  tracker.fly(A, X);
  tracker.setLegChange('MAN');
  tracker.update(fix(-0.99, 1, 240), T0);
  assert.equal(tracker.alert, true);
  plans.powerUp();
  tracker.powerUp();
  assert.equal(tracker.leg, null);
  assert.equal(tracker.legChange, 'AUTO');
  assert.equal(tracker.flying, false);
  assert.equal(tracker.alert, false);
  // What the unit had put in front of the old plan is forgotten with it: the same waypoint at the front of the
  // next plan, with a discontinuity behind it, is that plan's own and stays.
  plans.replace('active', [A, B]);
  plans.putAhead(X);
  tracker.fly(A, N);
  assert.equal(plans.waypoints('active').map((waypoint) => `${waypoint.ident}${waypoint.fence ? '|' : ''}`).join(' '), 'N| X| A B');
});

test('a waypoint that the plan has several times in a row is one place, and the aircraft is there once', () => {
  // An arrival that ends where the approach begins, and a place that a plan from a file has once more.
  const { tracker } = tracking(A, B, at('B', 0, 1, { role: 'IAF' }), B, C);
  tracker.fly(A, B);
  assert.equal(tracker.leg?.toIndex, 3, 'the leg leads to the last of them, from where the plan goes on');
  assert.equal(tracker.next()?.ident, 'C');
  assert.equal(tracker.update(fix(0, 1.001), T0), true, 'the waypoint is passed, and nothing comes between it and the leg after it');
  assert.equal(legOf(tracker), 'B>C');
  assert.equal(tracker.leg?.since, T0);
  assert.equal(tracker.update(fix(0, 1.001), T0 + 1000), false);
  // So it does when the pilot goes direct to the first of them, and when the leg before it gives way.
  assert.equal(tracker.placeOf(B), 3, 'and what asks beforehand where a direct-to would lead hears the same');
  tracker.directAt(1, { lat: 1, lon: 0 }, T0);
  assert.equal(tracker.leg?.toIndex, 3);
  const { tracker: other } = tracking(A, B, C, C, D);
  other.fly(A, B);
  other.update(fix(0, 1.001), T0);
  assert.deepEqual([legOf(other), other.leg?.toIndex], ['B>C', 3]);
  // A discontinuity ends it: what lies behind is not where the leg leads.
  const { plans, tracker: fenced } = tracking(B, C);
  plans.putAhead(B);
  fenced.fly(A, B);
  assert.equal(plans.waypoints('active')[0]?.fence, true);
  assert.equal(fenced.leg?.toIndex, 0);
});
