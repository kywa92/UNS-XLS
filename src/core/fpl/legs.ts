/**
 * The legs of a flight plan: what there is to fly, from waypoint to waypoint.
 *
 * A plan is a list of waypoints, and the pages show it as one. What the unit
 * flies and measures is what lies between them: the plan begins at its first
 * waypoint, and from each waypoint a track leads to the next, along the great
 * circle. In the words of the navigation data the first is an `IF` leg and the
 * others are `TF` legs. Where a waypoint of a procedure says otherwise
 * (shapes.ts), the way to it is an arc (`AF`, `RF`), a course (`CF`), or a
 * procedure turn that brings the aircraft back to it (`PI`).
 *
 * No leg crosses a fence. The approach ends at the missed approach point;
 * what lies beyond the missed-approach fence begins again, with no track that
 * leads to it, because the unit does not fly a missed approach by itself. And
 * nothing leads across a discontinuity of the active plan (`------`). The
 * waypoints between two fences are a run: what the unit flies through from
 * waypoint to waypoint without being told to.
 *
 * The leg that is being flown is not made here: it may begin where the
 * aircraft is, or at a waypoint the plan does not have (guidance/tracker.ts).
 * A holding pattern is flown at a waypoint and is no leg: nothing is added for
 * it, because nobody knows beforehand how long it is flown. Headings and courses
 * to an altitude are not here yet.
 */

import { wrap360 } from '../geo/course.ts';
import { startCourse } from '../geo/path.ts';
import { distanceNm } from '../geo/position.ts';
import { SAME_PLACE_NM } from '../navdb/places.ts';
import type { PlanWaypoint } from './plans.ts';
import { wayLengthNm, wayTo } from './shapes.ts';

/** Two waypoints closer than this are one place, and the leg between them has no course: 0.01 NM is about 18 m. */
export const SAME_SPOT_NM = 0.01;

export interface PlanLeg {
  /**
   * `IF`: the plan begins here, or begins again beyond a fence. `TF`: a track from the waypoint before. `CF`: a
   * course to the waypoint. `AF`, `RF`: an arc, round a DME station or round another place. `PI`: a procedure
   * turn at the waypoint before, and back.
   */
  path: 'IF' | 'TF' | 'CF' | 'AF' | 'RF' | 'PI';
  /** The waypoint the leg leads to, by its number in the plan. */
  to: number;
  /** The waypoint it comes from. Null for an `IF` leg. */
  from: number | null;
  /** Nautical miles along the way. Nothing for an `IF` leg. */
  distanceNm: number;
  /** The true course at the start of the leg, in degrees. Null for an `IF` leg and for a leg of no length. */
  courseTrue: number | null;
}

/** True where a fence stands between a waypoint and the one in front of it: a discontinuity, or the start of a missed approach. */
function fenced(before: PlanWaypoint, waypoint: PlanWaypoint): boolean {
  return before.fence === true || (waypoint.missed === true && before.missed !== true);
}

/** The legs of a plan, one for each waypoint, in order. */
export function planLegs(waypoints: readonly PlanWaypoint[]): PlanLeg[] {
  return waypoints.map((waypoint, to): PlanLeg => {
    const before = waypoints[to - 1];
    // The first waypoint of all, and the first beyond a fence.
    if (before === undefined || fenced(before, waypoint)) return { path: 'IF', to, from: null, distanceNm: 0, courseTrue: null };
    const from = to - 1;
    const distance = wayLengthNm(before, waypoint);
    if (before.procedureTurn !== undefined) return { path: 'PI', to, from, distanceNm: distance, courseTrue: wrap360(before.procedureTurn.inboundTrue + 180) };
    const path = waypoint.arc !== undefined ? (waypoint.arc.dme ? 'AF' : 'RF') : waypoint.courseTrue !== undefined ? 'CF' : 'TF';
    return { path, to, from, distanceNm: distance, courseTrue: startCourse(wayTo(before, waypoint)) };
  });
}

/** The length of a plan in nautical miles: all its legs, up to each fence and from there on. */
export function planDistanceNm(waypoints: readonly PlanWaypoint[]): number {
  return planLegs(waypoints).reduce((sum, leg) => sum + leg.distanceNm, 0);
}

/**
 * The run that a waypoint is in: the first and the last waypoint that are joined to it by legs,
 * with no fence between. For a place that is not in the plan, the run is empty: `last` is one
 * less than `first`.
 */
export function runAround(waypoints: readonly PlanWaypoint[], index: number): { first: number; last: number } {
  if (waypoints[index] === undefined) return { first: 0, last: -1 };
  const joined = (to: number): boolean => {
    const before = waypoints[to - 1];
    const waypoint = waypoints[to];
    return before !== undefined && waypoint !== undefined && !fenced(before, waypoint);
  };
  let first = index;
  while (joined(first)) first--;
  let last = index;
  while (joined(last + 1)) last++;
  return { first, last };
}

/** Where a waypoint is in a plan, looking from `from` on: the same name at the same place. -1 if it is not there. */
export function indexOnPlan(waypoints: readonly PlanWaypoint[], waypoint: Pick<PlanWaypoint, 'ident' | 'position'>, from: number = 0): number {
  for (let index = Math.max(0, from); index < waypoints.length; index++) {
    const other = waypoints[index];
    if (other !== undefined && other.ident === waypoint.ident && distanceNm(other.position, waypoint.position) <= SAME_PLACE_NM) return index;
  }
  return -1;
}
