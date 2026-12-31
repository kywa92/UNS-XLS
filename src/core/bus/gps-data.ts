/**
 * What the unit tells a map gauge: the GPS data line.
 *
 * A real moving map has no navigation of its own. A GPS or a flight management
 * system sends it, once a second over one wire, where the aircraft is, how it
 * moves, which leg it is on and which waypoints the flight plan has, and the map
 * draws that. This is that message, as a record. It holds what the map display needs
 * and nothing that only this unit would understand, so that the gauge can be fed
 * by another unit, and this unit can feed another gauge.
 *
 * The rules a receiver can rely on:
 *
 *   - A message comes once a second while the unit is on. When it is switched off,
 *     and during its self test, the line is quiet. A receiver that hears nothing for
 *     LINE_QUIET_MS takes it to be quiet, whatever the reason.
 *   - `position` is null whenever the unit cannot vouch for one: it has no simulator,
 *     or has lost it. Nothing that is measured from the aircraft is given then, and
 *     the flight plan still is.
 *   - Directions are true. `variationEast` makes them magnetic, and where it is null
 *     the unit knows no variation.
 *   - A flight plan has gaps: no line leads across a discontinuity, and the missed
 *     approach begins behind the missed approach point. `then` says it of each
 *     waypoint.
 *   - The leg being flown need not begin at a waypoint. `start` is where it begins.
 *   - Between two waypoints lies a straight leg, unless `way` says how it goes: round an arc,
 *     or out and back in a procedure turn. `hold` is the pattern that is flown at a
 *     waypoint. A receiver that knows neither draws the straight legs, and is wrong only there.
 *
 * Pure, and it knows no gauge: neither the unit that sends nor the one that listens.
 */

import type { Position } from '../geo/position.ts';
import type { WaypointKind } from '../navdb/types.ts';
import type { WayPiece } from './way.ts';

/** How often the unit sends. */
export const LINE_INTERVAL_MS = 1000;
/** A receiver that has heard nothing for this long takes the line to be quiet. */
export const LINE_QUIET_MS = 3000;

/**
 * What lies between a waypoint of the flight plan and the one after it.
 *   leg      the way from the one to the other
 *   gap      nothing: a discontinuity
 *   missed   the missed approach begins: the unit does not fly on to it by itself
 *   end      there is none after it
 */
export type AfterWaypoint = 'leg' | 'gap' | 'missed' | 'end';

export interface RouteWaypoint {
  ident: string;
  kind: WaypointKind;
  position: Position;
  then: AfterWaypoint;
  /** How the leg to the waypoint after this one goes, from here. Left out: straight. */
  way?: WayPiece[];
  /** The holding pattern at this waypoint: a ring that begins and ends here. Left out: there is none. */
  hold?: WayPiece[];
}

/** The leg being flown. */
export interface GpsLeg {
  /** The waypoint it comes from. Null for a leg flown direct from where the aircraft was. */
  from: string | null;
  /** Where it begins. */
  start: Position;
  /** The waypoint it leads to, and which of the route's it is, counted from nought. */
  to: string;
  toIndex: number;
  /**
   * The aircraft is still turning towards the waypoint of a leg flown direct. `start` is then where that turn is
   * reckoned to end, and the leg is not where the aircraft is yet.
   */
  joining: boolean;
  /**
   * How it goes from its beginning, where that is no straight line: an arc, a procedure turn with the way back, or, while the
   * aircraft holds, the pattern, which begins and ends at the waypoint. (So can a procedure turn. A pattern begins with an arc,
   * and a procedure turn with a straight piece.) Left out: straight.
   */
  way?: WayPiece[];
  /** The direction of what is flown at this moment, abeam the aircraft, in degrees true. Null without a position, and for a leg of no length. */
  desiredTrackTrue: number | null;
  /** How far to the right of it the aircraft is, in nautical miles; to its left if negative. Null as above. */
  crossTrackNm: number | null;
  /** The waypoint's direction from the aircraft, in degrees true, and how far it is. */
  bearingTrue: number | null;
  distanceNm: number | null;
}

/** The flight plan the pilot has on the unit's flight plan page, for a map that shows a plan instead of the way ahead. */
export interface PlanReview {
  /** It is the active flight plan. False for a stored one, which may still be in the making. */
  active: boolean;
  route: RouteWaypoint[];
  /** Which waypoint the pilot has stepped to, counted from nought. Null: the plan has none. */
  centre: number | null;
}

export interface GpsData {
  /** Where the aircraft is. Null while the unit cannot vouch for a position. */
  position: Position | null;
  /** Its track over the ground, in degrees true, and its speed over it, in knots. */
  trackTrue: number | null;
  groundSpeedKt: number | null;
  /** Magnetic variation where the aircraft is, in degrees, to the east if positive. A true direction less this is magnetic. */
  variationEast: number | null;
  /** Null while there is no leg to fly. */
  leg: GpsLeg | null;
  /** The waypoints of the active flight plan in order, also those that are behind the aircraft. */
  route: RouteWaypoint[];
  /** The plan being stepped through and where. Null while no map shows a plan: there is then nothing to step. */
  review: PlanReview | null;
}

/**
 * What a map gauge tells the unit, the other way round: which way it shows the flight. On a
 * Boeing the switch for it is on a panel of its own, and the flight management computer reads it
 * to offer its STEP key.
 */
export type MapMode = 'map' | 'plan';
