/**
 * What a flight plan knows of a waypoint beyond where it is: how it is come to
 * where that is no straight track from the one before, and what is flown at it.
 *
 *   arc             the way to it is an arc: round a DME station (the data's `AF`
 *                   leg), or round a place that the data gives (`RF`)
 *   courseTrue      it is flown to on this course, which is not the track from the
 *                   waypoint before
 *   turnOnto        the side by which the aircraft turns onto the way to it, where the
 *                   data says so: at the end of a base turn, for example
 *   procedureTurn   the aircraft passes it, flies out, turns round and comes back
 *                   on the course it is to come back on: that begins here
 *   hold            a holding pattern is flown at it
 *   overfly         it is flown over: the turn to the next leg begins at it, and
 *                   not before it
 *
 * All but the hold come from the navigation data, with the departure, arrival or
 * approach the waypoint belongs to, and go when that goes. A hold comes from the
 * data as well, or from the pilot (the HOLDING PATTERN page).
 *
 * Courses are kept true, with the variation they were made true by, so that the
 * unit can show the number that is on the chart, or the one that was typed.
 */

import { wrap360 } from '../geo/course.ts';
import type { Path, TurnSide } from '../geo/path.ts';
import { pathLengthNm, pathState, trackPath, trackTo } from '../geo/path.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';

/** An arc that leads to a waypoint from the one before it. */
export interface PlanArc {
  center: Position;
  radiusNm: number;
  turn: TurnSide;
  /** Round a navaid, at a distance that its DME shows. Left out for an arc round a place that is only a centre. */
  dme?: true;
}

/** A course reversal that begins at a waypoint: out, to the side at 45 degrees, round, and back. */
export interface ProcedureTurn {
  /** The course back to the waypoint, degrees true. The way out is the other way round. */
  inboundTrue: number;
  /** The leg to the side: 45 degrees to one side of the way out. */
  asideTrue: number;
  /** The way the aircraft turns round from there. */
  turn: TurnSide;
  /** All of it is flown within so many miles of the waypoint. */
  withinNm: number;
  /** The courses were published by this magnetic variation: a course less this is what the chart has. East positive. */
  variation: number;
}

export type HoldExit = 'MANUAL' | 'AUTO';

/** A holding pattern: a racetrack with its inbound leg leading to the waypoint. */
export interface HoldingPattern {
  /** The course of the inbound leg, degrees true. */
  inboundTrue: number;
  /** The variation by which it was published or typed. Null where the unit knew none: the course is then shown as a true one. */
  variation: number | null;
  turn: TurnSide;
  /** The length of the inbound leg, as it was given: in minutes or in nautical miles, and null for the other. */
  minutes: number | null;
  distanceNm: number | null;
  /** `MANUAL`: until the pilot ends it. `AUTO`: the unit goes on when the aircraft next comes to the waypoint on the inbound leg. */
  exit: HoldExit;
  /** The pilot has programmed it, or changed it. False for one as the navigation data has it with a procedure. */
  pilot: boolean;
}

/** What a waypoint of a plan may have of all this. */
export interface WaypointShapes {
  arc?: PlanArc;
  courseTrue?: number;
  turnOnto?: TurnSide;
  procedureTurn?: ProcedureTurn;
  hold?: HoldingPattern;
  overfly?: true;
}

/** The limits of a holding pattern's leg. */
export const HOLD_MINUTES = { least: 1, most: 9.9 } as const;
export const HOLD_NM = { least: 1, most: 50 } as const;

/**
 * What a procedure turn adds to the length of a plan, in nautical miles, where distances and times
 * are reckoned ahead: about what it takes at 150 knots. What it comes to in flight depends on the speed
 * and the wind, and is worked out as it is flown.
 */
export const PROCEDURE_TURN_NM = 15;

/** A course as the chart has it: magnetic by the variation it was published by. */
export function publishedCourse(courseTrue: number, variation: number | null): number {
  return wrap360(courseTrue - (variation ?? 0));
}

function copyPosition({ lat, lon }: Position): Position {
  return { lat, lon };
}

export function copyArc(arc: PlanArc): PlanArc {
  return { center: copyPosition(arc.center), radiusNm: arc.radiusNm, turn: arc.turn, ...(arc.dme ? { dme: true as const } : {}) };
}

export function copyHold(hold: HoldingPattern): HoldingPattern {
  return { inboundTrue: hold.inboundTrue, variation: hold.variation, turn: hold.turn, minutes: hold.minutes, distanceNm: hold.distanceNm, exit: hold.exit, pilot: hold.pilot };
}

/** Everything of a waypoint's shape, copied. */
export function copyShapes(from: WaypointShapes): WaypointShapes {
  const copy: WaypointShapes = {};
  if (from.arc !== undefined) copy.arc = copyArc(from.arc);
  if (from.courseTrue !== undefined) copy.courseTrue = from.courseTrue;
  if (from.turnOnto !== undefined) copy.turnOnto = from.turnOnto;
  if (from.procedureTurn !== undefined) copy.procedureTurn = { ...from.procedureTurn };
  if (from.hold !== undefined) copy.hold = copyHold(from.hold);
  if (from.overfly) copy.overfly = true;
  return copy;
}

/** True for two holding patterns that are flown along the same lines. What they say of the exit does not matter to that. */
export function sameRacetrack(a: HoldingPattern | undefined, b: HoldingPattern | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.inboundTrue === b.inboundTrue && a.turn === b.turn;
}

type Placed = WaypointShapes & { position: Position };

/**
 * The way from one waypoint of a plan to the next, where the aircraft comes from the first of them. A
 * procedure turn is not a way of this kind: for the leg that follows it, this is the course back.
 */
export function wayTo(before: { position: Position }, waypoint: Placed): Path {
  const { arc, courseTrue } = waypoint;
  if (arc !== undefined) return { kind: 'arc', start: copyPosition(before.position), end: copyPosition(waypoint.position), center: copyPosition(arc.center), radiusNm: arc.radiusNm, turn: arc.turn };
  const straight = trackPath(before.position, waypoint.position);
  if (courseTrue === undefined) return straight;
  // The course is a line that the waypoint before need not be on. The leg is what of it lies between the point abeam that
  // waypoint and the end. The aircraft comes onto it at 45 degrees, and has to be on it for a mile before the end. From a
  // waypoint that lies too far to the side for that, or behind the end, the way there is the straight one.
  const { alongToGoNm, crossTrackNm } = pathState(trackTo(waypoint.position, courseTrue, Math.max(1, distanceNm(before.position, waypoint.position))), before.position);
  return alongToGoNm >= Math.abs(crossTrackNm ?? 0) + 1 ? trackTo(waypoint.position, courseTrue, alongToGoNm) : straight;
}

/** Nautical miles from one waypoint of a plan to the next along the way it is flown, as far as that can be said beforehand. */
export function wayLengthNm(before: Placed, waypoint: Placed): number {
  if (before.procedureTurn !== undefined) return PROCEDURE_TURN_NM + distanceNm(before.position, waypoint.position);
  if (waypoint.arc !== undefined) return pathLengthNm(wayTo(before, waypoint));
  return distanceNm(before.position, waypoint.position);
}
