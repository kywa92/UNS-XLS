/**
 * How far an approach has come, and the scale the crosstrack is flown by.
 *
 *   armed    within 30 nautical miles of the airport: terminal scale, 1 NM
 *   next     within 3 nautical miles of the final approach fix, on the way to it:
 *            approach scale, 0.3 NM
 *   active   from the final approach fix to the missed approach point, and beyond
 *            it for as long as the pilot does nothing else: approach scale
 *
 * That is for an approach that the active flight plan holds whole. Without one, and
 * farther out, the scale is that of the enroute leg, 5 NM. An aircraft that has
 * been sent on to the waypoint of the missed approach is on the approach no
 * longer: the scale is the terminal one again.
 *
 * The scale is what a deviation needle would be read by. The unit steers on every
 * leg as near to it as it can. On the approach scale it also comes back to the
 * course less steeply, at 30 degrees at the most: near the ground, and with the
 * runway close ahead, a turn of 45 degrees to win back a tenth of a mile is not wanted.
 * (Not out of a pattern or a procedure turn at the final approach fix.)
 *
 * Pure.
 */

import type { PlanWaypoint } from '../fpl/plans.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';
import { INTERCEPT_LIMIT_DEG } from './steering.ts';
import type { LegTracker } from './tracker.ts';

export type ApproachPhase = 'armed' | 'next' | 'active';
export type Scale = 'ENRTE' | 'TRMNL' | 'APRCH';

/** What a full deflection of the needle means on each scale, in nautical miles. */
export const FULL_SCALE_NM: Readonly<Record<Scale, number>> = { ENRTE: 5, TRMNL: 1, APRCH: 0.3 };
export const ARMED_WITHIN_NM = 30;
export const NEXT_WITHIN_NM = 3;
/** The steepest that the aircraft comes back to its course on an approach, in degrees. */
export const APPROACH_INTERCEPT_DEG = 30;

export function scaleOf(phase: ApproachPhase | null): Scale {
  return phase === null ? 'ENRTE' : phase === 'armed' ? 'TRMNL' : 'APRCH';
}

/**
 * The steepest that the aircraft comes back to its course. A pattern and a procedure turn are laid out for the usual
 * angle, and need it to be on the inbound course in time.
 */
export function interceptLimitDeg(phase: ApproachPhase | null, inManeuver: boolean): number {
  return scaleOf(phase) === 'APRCH' && !inManeuver ? APPROACH_INTERCEPT_DEG : INTERCEPT_LIMIT_DEG;
}

/**
 * How far the approach of a plan has come. `waypoints` are the active plan's, which holds an approach to an airport
 * at `airport`; `position` is the aircraft's. Null where it is farther away than the approach is armed at.
 */
export function approachPhase(waypoints: readonly PlanWaypoint[], tracker: Pick<LegTracker, 'leg' | 'maneuver' | 'vector'>, airport: Position, position: Position): ApproachPhase | null {
  if (distanceNm(position, airport) > ARMED_WITHIN_NM) return null;
  const { leg, maneuver, vector } = tracker;
  const to = leg === null ? undefined : waypoints[leg.toIndex];
  if (leg === null || to?.procedure !== 'approach' || to.missed) return 'armed';
  // Behind the final approach fix there is the missed approach point, and in front of that perhaps the ends of an arc.
  const fix = waypoints.findLastIndex((waypoint) => waypoint.procedure === 'approach' && waypoint.role === 'FAF');
  // An aircraft that flies a heading is not on the approach before it has met the course.
  if (vector !== null) return 'armed';
  if (to.role === 'MAP' || (fix >= 0 && leg.toIndex > fix)) return 'active';
  // On the way in to the final approach fix. An aircraft that comes to it to turn round there, in a procedure turn or a
  // pattern, is not on the way in before it is back on the course.
  const inbound = maneuver === null ? to.hold === undefined : maneuver.last && maneuver.intercepted;
  return leg.toIndex === fix && inbound && distanceNm(position, to.position) <= NEXT_WITHIN_NM ? 'next' : 'armed';
}
