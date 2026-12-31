/**
 * What a holding pattern and a procedure turn have in common (holding.ts,
 * procedure-turn.ts): each is flown as one way after another, and says at any
 * moment which way the aircraft is on, how it gets onto it, and when the next
 * begins.
 *
 * The leg being flown (tracker.ts) has one of these while the aircraft flies
 * more than one straight line or arc to its waypoint. The steering asks for
 * nothing but the way of the moment, and steers along it as along any leg.
 *
 * Pure.
 */

import { turnAngle, wrap360 } from '../geo/course.ts';
import type { Path, TurnSide } from '../geo/path.ts';
import { sideSign } from '../geo/path.ts';
import type { Position } from '../geo/position.ts';
import type { TurnProfile } from './turn.ts';
import type { Air } from './wind.ts';

/** A way that is being flown, and how the aircraft comes onto it. */
export interface Flown {
  path: Path;
  /**
   * The aircraft turns towards the end of the way, wherever that turn takes it, and the way is what then
   * lies ahead of it. Otherwise the way is where it is, and the aircraft comes to it from the side.
   */
  joining: boolean;
  /** The aircraft turns by this side until most of the turn is done, also where that is the longer way round. Null: the shorter. */
  turn: TurnSide | null;
}

/** With no more than this left to turn, in degrees, the shorter way round is the right one again. */
const SIDE_UNTIL_DEG = 90;

/**
 * Whether a turn by a side that is set has come so far that the side can be let go: the rest of it is the shorter way round.
 * An aircraft a little past its goal would have all but a full circle to go by that side: its turn is made.
 */
export function isMostlyRound(side: TurnSide, trackTrue: number, goalTrue: number): boolean {
  const left = wrap360(sideSign(side) * turnAngle(trackTrue, goalTrue));
  return left <= SIDE_UNTIL_DEG || left > 270;
}

/** The aircraft is on a course when it is this near to it, in nautical miles, and within so many degrees of its direction. */
const ON_COURSE_NM = 0.1;
const ON_COURSE_DEG = 15;

export function isOnCourse(crossTrackNm: number | null, trackTrue: number, courseTrue: number): boolean {
  return crossTrackNm !== null && Math.abs(crossTrackNm) <= ON_COURSE_NM && Math.abs(turnAngle(trackTrue, courseTrue)) <= ON_COURSE_DEG;
}

/** How the aircraft moves, as a maneuver is told with each sample. */
export interface InFlight {
  position: Position;
  /** Over the ground, degrees true. */
  trackTrue: number;
  /** The air it flies in: still air where nothing is known of the wind. */
  air: Air;
  bankDeg: number | null;
}

/** An aircraft goes straight at a place, or is on a course, when its track is this near to it, in degrees, with no more bank than the second figure. */
export const STRAIGHT_DEG = 3;
export const STRAIGHT_BANK_DEG = 10;

export interface Maneuver {
  readonly kind: 'hold' | 'procedure-turn';
  readonly flown: Flown;
  /**
   * The aircraft is on the way that leads to the waypoint of the leg, and nothing more of the maneuver comes
   * after it: from here on the leg is like any other, and gives way to the next where any other would.
   */
  readonly last: boolean;
  /** It has also come onto the inbound course of the maneuver, and flies along it. */
  readonly intercepted: boolean;
  /** A sample of the aircraft: the maneuver goes on to its next way when it is time to. */
  fly(now: InFlight, profile: TurnProfile): void;
  /** Seconds until the aircraft is at the end of what is being flown: the waypoint of a hold, the course that a procedure turn comes back on. */
  secondsToGo(now: InFlight, profile: TurnProfile): number;
}
