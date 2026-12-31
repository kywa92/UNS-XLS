/**
 * The leg that TRIP PLAN and FUEL PLAN reckon with, without the pages: which
 * plan, which leg, and the distances that follow from them.
 *
 * The waypoints stand on one meridian, whole degrees apart, so that every
 * distance can be said in advance: a degree of the unit's earth is 60.04 NM.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { PlanWaypoint } from '../src/core/fpl/plans.ts';
import { FlightPlans } from '../src/core/fpl/plans.ts';
import { bearingTrue } from '../src/core/geo/course.ts';
import type { Position } from '../src/core/geo/position.ts';
import { EARTH_RADIUS_NM } from '../src/core/geo/position.ts';
import type { Surroundings } from '../src/core/planning/trip.ts';
import { currentTo, desiredTrack, indexOnPlan, lastBeforeFence, TripPlan } from '../src/core/planning/trip.ts';

const DEGREE_NM = (Math.PI * EARTH_RADIUS_NM) / 180;

function at(ident: string, lat: number, lon: number = 0, more: Partial<PlanWaypoint> = {}): PlanWaypoint {
  return { ident, kind: 'fix', position: { lat, lon }, ...more };
}

// A at the equator with ten degrees of easterly variation, and B, C and D one, three and six degrees north of it.
const A = at('A', 0, 0, { variation: 10 });
const B = at('B', 1);
const C = at('C', 3);
const D = at('D', 6);

/** A unit's plans with A B C D as stored plan 4, and as the active plan too if asked. */
function plansWith(active: boolean = false): FlightPlans {
  const plans = new FlightPlans(new Map([[4, [A, B, C, D]]]));
  if (active) plans.select(4);
  return plans;
}

function around(plans: FlightPlans, position: Position | null = null, variationEast: number | null = null): Surroundings {
  return { plans, position, variationEast, activeTo: null };
}

function close(actual: number | null, expected: number, what: string): void {
  assert.ok(actual !== null && Math.abs(actual - expected) < 0.01, `${what}: ${String(actual)} is not ${expected.toFixed(2)}`);
}

/** The leg as a line: `A>B` or `DIRECT>B`, with the plan in front. */
function leg(trip: TripPlan): string {
  return `${trip.selector ?? '--'} ${trip.from?.ident ?? 'DIRECT'}>${trip.to?.ident ?? '----'}${trip.shown ? '' : ' (not entered)'}`;
}

// ---------------------------------------------------------------- the helpers

test('where a plan leads: the waypoint being flown to, and the last one before a missed approach', () => {
  assert.equal(currentTo([]), null);
  assert.equal(currentTo([A]), 0, 'a plan of one waypoint leads to it');
  assert.equal(currentTo([A, B, C]), 1, 'the first leg leads to the second waypoint');

  assert.equal(lastBeforeFence([], 0), -1);
  assert.equal(lastBeforeFence([A, B, C], 0), 2);
  const missed = [A, B, at('M', 2, 0, { procedure: 'approach', role: 'MAP' }), at('H', 2.5, 0, { procedure: 'approach', missed: true })];
  assert.equal(lastBeforeFence(missed, 0), 2, 'the missed approach point, not the waypoint beyond the fence');
});

test('a waypoint is on a plan by its name and its place', () => {
  const plan = [A, B, C, at('B', 1.005), D];
  assert.equal(indexOnPlan(plan, B), 1);
  assert.equal(indexOnPlan(plan, B, 2), 3, 'looked for behind the second waypoint: the same place again, within a mile');
  assert.equal(indexOnPlan(plan, at('B', 40)), -1, 'the same name somewhere else is another waypoint');
  assert.equal(indexOnPlan(plan, at('X', 1)), -1, 'another name at the same place is another waypoint');
  assert.equal(indexOnPlan(plan, D, 5), -1);
  assert.equal(indexOnPlan([], A), -1);
});

test('a desired track is magnetic by the variation where it starts, and true where that is not to be had', () => {
  const north = { lat: 1, lon: 0 };
  assert.deepEqual(desiredTrack(A.position, 10, north), { degrees: 350, isTrue: false }, 'north, with ten degrees east: 350');
  assert.deepEqual(desiredTrack(A.position, -10, north), { degrees: 10, isTrue: false }, 'with ten degrees west: 010');
  assert.deepEqual(desiredTrack(A.position, 0, north), { degrees: 0, isTrue: false });
  assert.deepEqual(desiredTrack(A.position, null, north), { degrees: 0, isTrue: true }, 'no variation known: true');
  const east = desiredTrack(A.position, 3, { lat: 0, lon: 1 });
  assert.ok(east !== null && Math.abs(east.degrees - 87) < 1e-9 && !east.isTrue, 'east along the equator, three east: 087');
  // North of 70 north and south of 60 south the track is true, whatever the variation.
  assert.equal(desiredTrack({ lat: 70.01, lon: 0 }, 10, { lat: 71, lon: 0 })?.isTrue, true);
  assert.equal(desiredTrack({ lat: 70, lon: 0 }, 10, { lat: 71, lon: 0 })?.isTrue, false);
  assert.equal(desiredTrack({ lat: -60.01, lon: 0 }, 10, { lat: -59, lon: 0 })?.isTrue, true);
  assert.equal(desiredTrack({ lat: -60, lon: 0 }, 10, { lat: -59, lon: 0 })?.isTrue, false);
  // Two waypoints at one place have no track between them.
  assert.equal(desiredTrack(A.position, 10, { lat: 0.0001, lon: 0 }), null);
});

// ------------------------------------------------------------- the active plan

test('the pages open on the active plan: DIRECT to the waypoint being flown to, with its figures at once', () => {
  const plans = plansWith(true);
  const trip = new TripPlan();
  // The aircraft is a degree east of A, on the equator.
  const here = { lat: 0, lon: 1 };
  trip.arrive(around(plans, here, 3));
  assert.equal(leg(trip), 'A DIRECT>B');

  const figures = trip.figures(around(plans, here, 3));
  assert.deepEqual([figures.origin, figures.destination], ['A', 'D']);
  // From the aircraft to B: a degree west and a degree north, 84.90 NM. Then B to C to D: five degrees.
  const toB = Math.acos(Math.cos(Math.PI / 180) ** 2) * EARTH_RADIUS_NM;
  close(figures.legNm, toB, 'from the aircraft to B');
  close(figures.planNm, toB + 5 * DEGREE_NM, 'and on to the end of the plan');
  // North-west, by the simulator's three degrees of easterly variation.
  assert.ok(figures.track !== null && !figures.track.isTrue && Math.abs(figures.track.degrees - (315 - 3)) < 0.01, JSON.stringify(figures.track));

  // The aircraft flies on. The distance follows it, and the track stays as it was when the leg was set.
  const later = { lat: 0.5, lon: 0 };
  const moved = trip.figures(around(plans, later, -8));
  close(moved.legNm, 0.5 * DEGREE_NM, 'half a degree south of B');
  close(moved.planNm, 5.5 * DEGREE_NM, 'the rest of the plan');
  assert.deepEqual(moved.track, figures.track);

  // A unit with no position has nothing to measure a DIRECT leg from.
  const nowhere = new TripPlan();
  nowhere.arrive(around(plans));
  assert.equal(leg(nowhere), 'A DIRECT>B');
  assert.deepEqual(nowhere.figures(around(plans)), { origin: 'A', destination: 'D', legNm: null, track: null, planNm: null });
  // Its track is worked out when there is a position, true where the simulator gives no variation, and kept from then on.
  assert.deepEqual(nowhere.figures(around(plans, A.position)).track, { degrees: 0, isTrue: true });
  assert.deepEqual(nowhere.figures(around(plans, here, 3)).track, { degrees: 0, isTrue: true });
});

test('a DIRECT leg that is set anew, or given another waypoint, has a track of its own', () => {
  const plans = plansWith(true);
  const trip = new TripPlan();
  const east = around(plans, { lat: 0, lon: 1 }, 0);
  trip.arrive(east);
  assert.equal(Math.round(trip.figures(east).track?.degrees ?? -1), 315, 'north-west to B from a degree east of A');

  // The pages left and shown again, with the aircraft now a degree west of A: north-east.
  const west = around(plans, { lat: 0, lon: -1 }, 0);
  trip.leave();
  trip.arrive(west);
  assert.equal(Math.round(trip.figures(west).track?.degrees ?? -1), 45);
  // The active plan chosen again while the pages stay on show, from two degrees north: B is due south.
  const north = around(plans, { lat: 2, lon: 0 }, 0);
  assert.equal(trip.choose('A', north), 'done');
  assert.equal(trip.figures(north).track, null, 'no figures until the leg is entered');
  trip.enter();
  assert.equal(Math.round(trip.figures(north).track?.degrees ?? -1), 180);
  // Another waypoint for the same DIRECT leg: the track is the one to that waypoint.
  trip.setTo(D, north);
  assert.equal(leg(trip), 'A DIRECT>D');
  assert.equal(Math.round(trip.figures(north).track?.degrees ?? -1), 0, 'D is due north');
  trip.setTo(at('E', 2, 3), north);
  assert.equal(leg(trip), '-- DIRECT>E');
  assert.equal(Math.round(trip.figures(north).track?.degrees ?? -1), Math.round(bearingTrue({ lat: 2, lon: 0 }, { lat: 2, lon: 3 })), 'and E is east');
});

test('with no active plan the pages open on nothing: a DIRECT leg that has no waypoint yet', () => {
  const plans = plansWith();
  const trip = new TripPlan();
  trip.arrive(around(plans, A.position));
  assert.equal(leg(trip), '-- DIRECT>---- (not entered)');
  assert.deepEqual(trip.figures(around(plans, A.position)), { origin: null, destination: null, legNm: null, track: null, planNm: null });
  assert.equal(trip.enter(), false, 'nothing to enter');
  assert.equal(trip.nextLeg(around(plans)), false);
  assert.equal(trip.choose('A', around(plans)), 'no-active-plan');
  assert.equal(leg(trip), '-- DIRECT>---- (not entered)', 'a refusal changes nothing');

  // An active plan made later is taken the next time the pages are shown, because nothing was entered here.
  plans.select(4);
  trip.arrive(around(plans, A.position));
  assert.equal(leg(trip), '-- DIRECT>---- (not entered)', 'not while the pages stay on show');
  trip.leave();
  trip.arrive(around(plans, A.position));
  assert.equal(leg(trip), 'A DIRECT>B');
});

test('coming back to the pages sets the active plan\'s leg anew; a stored plan and a leg of the pilot\'s own stay', () => {
  const plans = plansWith(true);
  const trip = new TripPlan();
  const here = around(plans, A.position);
  trip.arrive(here);
  // Stepped on through the plan.
  assert.equal(trip.nextLeg(here), true);
  assert.equal(leg(trip), 'A B>C');
  trip.arrive(here);
  assert.equal(leg(trip), 'A B>C', 'the other of the two pages is no coming back');
  trip.leave();
  trip.arrive(here);
  assert.equal(leg(trip), 'A DIRECT>B', 'DIRECT to the waypoint being flown to again');

  // A stored plan is left as it was.
  assert.equal(trip.choose(4, here), 'done');
  trip.verifyFrom(here);
  trip.enter();
  trip.nextLeg(here);
  assert.equal(leg(trip), '4 B>C');
  trip.leave();
  trip.arrive(here);
  assert.equal(leg(trip), '4 B>C');

  // And so is a leg that is on no plan.
  trip.setTo(at('Z', 2, 2), here);
  assert.equal(leg(trip), '-- B>Z');
  trip.leave();
  trip.arrive(here);
  assert.equal(leg(trip), '-- B>Z');

  // With the active plan chosen, the leg is the active plan's as it is when the pages are shown again.
  // Erased in the meantime: there is nothing to show.
  assert.equal(trip.choose('A', here), 'done');
  trip.enter();
  plans.erase('active');
  trip.leave();
  trip.arrive(here);
  assert.equal(leg(trip), '-- DIRECT>---- (not entered)');
  assert.deepEqual([trip.figures(here).origin, trip.figures(here).destination], [null, null]);
  // And the next active plan is taken when it comes.
  plans.select(4);
  trip.leave();
  trip.arrive(here);
  assert.equal(leg(trip), 'A DIRECT>B');
});

test('the active plan made anew from another plan: the leg is the new plan\'s, whatever the old one led to', () => {
  // Plan 7 has neither B, the waypoint that plan 4 is flown to, nor the place where plan 4 begins.
  const plans = new FlightPlans(new Map([[4, [A, B, C, D]], [7, [D, C, at('E', 8)]]]));
  plans.select(4);
  const trip = new TripPlan();
  const here = around(plans, A.position);
  trip.arrive(here);
  assert.equal(leg(trip), 'A DIRECT>B');
  plans.select(7);
  trip.leave();
  trip.arrive(here);
  assert.equal(leg(trip), 'A DIRECT>C');
  assert.deepEqual([trip.figures(here).origin, trip.figures(here).destination], ['D', 'E']);
  assert.equal(trip.shown, true);
  // While the pages stay on show nothing is set anew, and a plan that has changed under the leg is followed as before.
  trip.nextLeg(here);
  trip.arrive(here);
  assert.equal(leg(trip), 'A C>E');
});

test('a leg that the pilot has begun is his own, with only one of its ends given too', () => {
  // A FR waypoint and no TO yet, with no plan chosen.
  const plans = plansWith();
  const here = around(plans, A.position);
  const begun = new TripPlan();
  begun.arrive(here);
  begun.setFrom(C, here);
  assert.equal(leg(begun), '-- C>---- (not entered)');
  plans.select(4);
  begun.leave();
  begun.arrive(here);
  assert.equal(leg(begun), '-- C>---- (not entered)', 'an active plan made in the meantime does not take its place');

  // A TO waypoint for a DIRECT leg, with no plan chosen.
  const others = plansWith();
  const there = around(others, A.position);
  const direct = new TripPlan();
  direct.arrive(there);
  direct.setTo(C, there);
  assert.equal(leg(direct), '-- DIRECT>C');
  others.select(4);
  direct.leave();
  direct.arrive(there);
  assert.equal(leg(direct), '-- DIRECT>C');
});

// --------------------------------------------------------------- a stored plan

test('a plan chosen while a leg is on show: its figures wait for the leg to be entered', () => {
  const plans = plansWith(true);
  const trip = new TripPlan();
  const here = around(plans, A.position);
  trip.arrive(here);
  assert.equal(trip.shown, true, 'the active plan\'s leg is shown at once');
  assert.equal(trip.choose(4, here), 'done');
  trip.verifyFrom(here);
  assert.equal(leg(trip), '4 A>B (not entered)');
  assert.equal(trip.figures(here).legNm, null);
});

test('a stored plan starts at its first waypoint and is stepped through leg by leg', () => {
  const plans = plansWith();
  const trip = new TripPlan();
  const here = around(plans);
  assert.equal(trip.choose(4, here), 'done');
  assert.equal(leg(trip), '4 A>---- (not entered)');
  assert.deepEqual(trip.figures(here), { origin: 'A', destination: 'D', legNm: null, track: null, planNm: null }, 'the ends of the plan, and dashes for the rest');

  // FR verified: the waypoint that follows it is the leg's TO. The figures wait for the leg to be entered.
  trip.verifyFrom(here);
  assert.equal(leg(trip), '4 A>B (not entered)');
  assert.equal(trip.figures(here).legNm, null);
  assert.equal(trip.enter(), true);
  let figures = trip.figures(here);
  close(figures.legNm, DEGREE_NM, 'A to B');
  close(figures.planNm, 6 * DEGREE_NM, 'the whole plan');
  assert.deepEqual(figures.track, { degrees: 350, isTrue: false }, 'north, by the ten degrees east that A has');

  assert.equal(trip.nextLeg(here), true);
  assert.equal(leg(trip), '4 B>C');
  figures = trip.figures(here);
  close(figures.legNm, 2 * DEGREE_NM, 'B to C');
  close(figures.planNm, 5 * DEGREE_NM, 'B to the end');
  assert.deepEqual(figures.track, { degrees: 0, isTrue: true }, 'B has no variation of its own: a true track');

  assert.equal(trip.nextLeg(here), true);
  assert.equal(leg(trip), '4 C>D');
  close(trip.figures(here).planNm, 3 * DEGREE_NM, 'the last leg is all that is left');
  assert.equal(trip.nextLeg(here), false, 'the plan ends at D');
  assert.equal(leg(trip), '4 C>D');
});

test('a plan that is not there cannot be chosen', () => {
  const plans = plansWith();
  const trip = new TripPlan();
  for (const number of [5, 0, 57, 4.5, -4]) assert.equal(trip.choose(number, around(plans)), 'no-such-plan', String(number));
  assert.equal(leg(trip), '-- DIRECT>---- (not entered)');
  // A plan that was chosen and is then erased is no plan any more.
  trip.choose(4, around(plans));
  trip.verifyFrom(around(plans));
  trip.enter();
  plans.erase(4);
  assert.deepEqual(trip.figures(around(plans)).origin, null);
  assert.equal(leg(trip), '-- A>B');
  close(trip.figures(around(plans)).planNm, DEGREE_NM, 'a leg of no plan is all there is of it');
});

test('the plan stops at the missed-approach fence', () => {
  // The missed approach has two waypoints, so that a leg of it lies beyond the fence.
  const approach = [at('F', 2, 0, { role: 'FAF' }), at('M', 2.5, 0, { role: 'MAP' }), at('H', 4, 0, { missed: true }), at('J', 5, 0, { missed: true, role: 'HP' })];
  const plans = new FlightPlans(new Map([[2, [A, B]]]));
  assert.equal(plans.setProcedure(2, 'approach', { airport: 'KXXX', ident: 'R36', name: 'RNAV', transition: null, runway: 'RW36' }, approach), 'done');
  assert.equal(plans.waypoints(2).map((waypoint) => waypoint.ident).join(' '), 'A B F M H J');
  const trip = new TripPlan();
  const here = around(plans);
  trip.choose(2, here);
  trip.verifyFrom(here);
  trip.enter();
  const figures = trip.figures(here);
  assert.equal(figures.destination, 'M', 'the plan leads to the missed approach point');
  close(figures.planNm, 2.5 * DEGREE_NM, 'and its length is counted to there');
  assert.equal(trip.nextLeg(here), true);
  assert.equal(trip.nextLeg(here), true);
  assert.equal(leg(trip), '2 F>M');
  assert.equal(trip.nextLeg(here), false, 'no leg leads across the fence');
  // Nor does the missed approach point, taken as FR, bring the waypoint beyond it.
  const atFence = new TripPlan();
  atFence.choose(2, here);
  atFence.setFrom(plans.waypoints(2)[3] as PlanWaypoint, here);
  assert.equal(leg(atFence), '2 M>---- (not entered)');
  // A stored plan whose first waypoint is its last before the fence has no leg to offer.
  const short = new FlightPlans(new Map([[1, [A]]]));
  const other = new TripPlan();
  other.choose(1, around(short));
  other.verifyFrom(around(short));
  assert.equal(leg(other), '1 A>---- (not entered)');
});

// ---------------------------------------------------------- legs of the pilot's

test('a TO waypoint of the pilot\'s own: on the plan it keeps the plan, and off it the leg is of no plan', () => {
  const plans = plansWith();
  const trip = new TripPlan();
  const here = around(plans);
  trip.choose(4, here);
  // Straight from A to C, which is on the plan: what follows C still counts.
  trip.setTo(C, here);
  assert.equal(leg(trip), '4 A>C', 'a typed TO waypoint enters the leg');
  let figures = trip.figures(here);
  close(figures.legNm, 3 * DEGREE_NM, 'A to C');
  close(figures.planNm, 6 * DEGREE_NM, 'and C to D');
  assert.equal(trip.nextLeg(here), true);
  assert.equal(leg(trip), '4 C>D');

  // ENTER on FR leaves a TO waypoint that is there alone.
  trip.choose(4, here);
  trip.setTo(C, here);
  trip.verifyFrom(here);
  assert.equal(leg(trip), '4 A>C');
  // A TO waypoint that the plan has in front of FR is still the plan's: C back to B, and then B to C to D again.
  trip.setFrom(C, here);
  assert.equal(leg(trip), '4 C>D (not entered)');
  trip.setTo(B, here);
  assert.equal(leg(trip), '4 C>B');
  close(trip.figures(here).planNm, 7 * DEGREE_NM, 'two degrees back, and five on');
  trip.nextLeg(here);
  trip.nextLeg(here);
  assert.equal(leg(trip), '4 C>D');

  // A waypoint that the plan does not have: dashes for the plan, and the leg is all there is.
  const far = at('FAR', 0, 2);
  trip.setTo(far, here);
  assert.equal(leg(trip), '-- C>FAR');
  figures = trip.figures(here);
  assert.deepEqual([figures.origin, figures.destination], [null, null]);
  assert.equal(figures.planNm, figures.legNm);
  assert.equal(trip.nextLeg(here), false, 'there is no next leg on no plan');
  // The same name at another place is not the plan's waypoint.
  trip.choose(4, here);
  trip.setTo(at('C', 50), here);
  assert.equal(trip.selector, null);
});

test('a FR waypoint of the pilot\'s own: on the plan it brings the waypoint that follows it, and off it the TO stays', () => {
  const plans = plansWith();
  const trip = new TripPlan();
  const here = around(plans, { lat: 0, lon: 3 }, 5);
  trip.choose(4, here);
  trip.setFrom(B, here);
  assert.equal(leg(trip), '4 B>C (not entered)', 'the leg that begins at B');
  trip.enter();
  close(trip.figures(here).planNm, 5 * DEGREE_NM, 'B to the end');

  // From somewhere that is not on the plan to a waypoint that is: the plan still follows.
  const off = at('OFF', 3, 1, { variation: -4 });
  trip.setFrom(off, here);
  assert.equal(leg(trip), '4 OFF>C (not entered)');
  trip.enter();
  const figures = trip.figures(here);
  close(figures.legNm, Math.cos((3 * Math.PI) / 180) * DEGREE_NM, 'a degree of longitude at three north');
  close(figures.planNm, (figures.legNm ?? 0) + 3 * DEGREE_NM, 'and C to D');
  assert.ok(figures.track !== null && !figures.track.isTrue && Math.abs(figures.track.degrees - 274) < 0.1, `west, and four degrees west of variation: ${JSON.stringify(figures.track)}`);

  // The last waypoint of the plan as FR: nothing follows it, and the TO is left alone.
  trip.setFrom(D, here);
  assert.equal(leg(trip), '4 D>C (not entered)');

  // DIRECT: from where the aircraft is.
  trip.setFrom(null, here);
  assert.equal(leg(trip), '4 DIRECT>C (not entered)');
  trip.enter();
  close(trip.figures(here).legNm, Math.acos(Math.cos((3 * Math.PI) / 180) ** 2) * EARTH_RADIUS_NM, 'three degrees west and three north');
  assert.equal(trip.figures(here).track?.isTrue, false, 'by the simulator\'s variation');
});

test('a plan that passes one place twice: the TO waypoint is looked for behind FR', () => {
  const again = [A, B, C, at('B', 1), D];
  const plans = new FlightPlans(new Map([[9, again]]));
  const trip = new TripPlan();
  const here = around(plans);
  trip.choose(9, here);
  trip.setFrom(C, here);
  assert.equal(leg(trip), '9 C>B (not entered)');
  // C to the second B, and then to D: two degrees and five. Had the first B been taken, the rest would be C, B and D again.
  trip.enter();
  close(trip.figures(here).planNm, 7 * DEGREE_NM, 'the B that follows C, and on from it');
  trip.setTo(B, here);
  close(trip.figures(here).planNm, 7 * DEGREE_NM, 'from the second B on');
  assert.equal(trip.nextLeg(here), true);
  assert.equal(leg(trip), '9 B>D');

  // Stepped through from its start, the plan is passed in its own order, the second B and all.
  const stepped = new TripPlan();
  stepped.choose(9, here);
  stepped.verifyFrom(here);
  stepped.enter();
  const passed = [leg(stepped)];
  for (let i = 0; i < 8 && stepped.nextLeg(here); i++) passed.push(leg(stepped));
  assert.deepEqual(passed, ['9 A>B', '9 B>C', '9 C>B', '9 B>D']);
});

// ---------------------------------------------------------- plans that change

test('a plan that is changed under the leg: the leg stays right, or is of no plan any more', () => {
  const plans = plansWith();
  const trip = new TripPlan();
  const here = around(plans);
  trip.choose(4, here);
  trip.verifyFrom(here);
  trip.enter();
  trip.nextLeg(here);
  assert.equal(leg(trip), '4 B>C');
  // A waypoint put in front of the leg: C is now further down the plan, and what follows it is the same.
  plans.insert(4, 0, at('NEW', -1));
  close(trip.figures(here).planNm, 5 * DEGREE_NM, 'B to C to D as before');
  assert.equal(trip.figures(here).origin, 'NEW');
  assert.equal(trip.nextLeg(here), true);
  assert.equal(leg(trip), '4 C>D');
  // The TO waypoint taken out of the plan: the leg is of no plan.
  plans.remove(4, 4);
  assert.equal(trip.figures(here).origin, null);
  assert.equal(leg(trip), '-- C>D');
});

test('switching on: nothing of the last time is left', () => {
  const plans = plansWith(true);
  const trip = new TripPlan();
  const here = around(plans, A.position);
  trip.arrive(here);
  trip.nextLeg(here);
  trip.manualGroundSpeed = 250;
  trip.manualFlowPounds = 900;
  trip.powerUp();
  assert.equal(leg(trip), '-- DIRECT>---- (not entered)');
  assert.deepEqual([trip.manualGroundSpeed, trip.manualFlowPounds], [null, null]);
  // And the pages open as for the first time.
  trip.arrive(here);
  assert.equal(leg(trip), 'A DIRECT>B');
});
