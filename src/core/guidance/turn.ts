/**
 * Turns: how wide the aircraft turns, how far before a waypoint a turn to the
 * next leg has to begin, and where a turn towards a waypoint ends.
 *
 * The unit does not bank the aircraft. It moves the heading bug, and the
 * aircraft's own autopilot turns as it always does in heading mode: up to a
 * bank limit, or up to a rate of turn, whichever is the gentler. So the turn
 * is predicted from those two, and from how long the autopilot takes to get
 * its bank on.
 *
 * A turn is flown through the air, and the air moves. Through the air the
 * aircraft goes round a circle; over the ground it is carried along with the
 * wind for as long as the turn lasts, and the heading it turns from and the
 * heading it turns to are not the two tracks but the headings that give them
 * in that wind. A turn onto a leg with the wind behind it comes out wider
 * over the ground, and has to begin earlier; one into the wind comes out
 * tighter. `leadDistanceInWindNm` and `turnTowards` reckon with that.
 * `leadDistanceNm` is the same reckoning in still air, and `leadOntoNm` the
 * one for a turn from or onto an arc.
 *
 * The numbers are those of an ordinary autopilot until the aircraft's own are
 * known: 25 degrees of bank, a standard-rate turn, a roll of five degrees a
 * second, and a degree and a half of bank for each degree still to turn. What
 * the aircraft shows in the turns it flies corrects them (learned.ts).
 */

import { advance, bearingTrue, turnAngle, wrap360 } from '../geo/course.ts';
import type { Path } from '../geo/path.ts';
import { beforeEnd, endCourse, pathState, startCourse } from '../geo/path.ts';
import type { Position } from '../geo/position.ts';
import type { Air } from './wind.ts';
import { directionOf, headingForTrack, speedOf, velocity } from './wind.ts';

const RAD = Math.PI / 180;
/** A knot in metres a second, and gravity in metres a second squared. */
const KNOT = 1852 / 3600;
const G = 9.80665;
/** Radius of a turn in nautical miles = speed in knots squared / (this x tan(bank)). */
const RADIUS_CONSTANT = (G * 1852) / KNOT ** 2;
/** A coordinated turn: tan(bank) = rate of turn in degrees a second x true airspeed in knots / this. */
const RATE_CONSTANT = G / KNOT / RAD;

/** A coordinated turn at a small bank: degrees a second for each degree of bank = this / true airspeed in knots. */
const GAIN_CONSTANT = G / KNOT;

/** How the aircraft's autopilot turns in heading mode. */
export interface TurnProfile {
  /** The greatest bank, in degrees. */
  bankLimitDeg: number;
  /** The greatest rate of turn, in degrees a second. 3 is a standard-rate turn; 0 means no such limit. */
  turnRateLimit: number;
  /** How fast it rolls into a turn and out of it, in degrees a second. 0 for an autopilot that has its bank on at once. */
  rollRateDegPerSec: number;
  /**
   * How hard it turns for what is left to turn: degrees of bank for each degree between the heading and the
   * bug. The bank comes off as the heading nears the bug, so the last of a turn takes the longer the faster
   * the aircraft flies. 0 for an autopilot that is on its heading at once.
   */
  bankPerDegree: number;
}

export const DEFAULT_TURN_PROFILE: TurnProfile = Object.freeze({ bankLimitDeg: 25, turnRateLimit: 3, rollRateDegPerSec: 5, bankPerDegree: 1.5 });

/** An autopilot takes about this long to begin anything, in seconds. */
const AUTOPILOT_LAG_SECONDS = 1;

/**
 * How long the heading takes to close most of what is left to the bug once the bank is off its limit, in
 * seconds. With the bank in proportion to what is left, the heading closes on the bug like a weight on a
 * spring that is too stiff to swing: by the same share in every stretch of this length.
 */
export function settleSeconds(tasKt: number, profile: TurnProfile = DEFAULT_TURN_PROFILE): number {
  return profile.bankPerDegree > 0 ? AUTOPILOT_LAG_SECONDS + tasKt / (GAIN_CONSTANT * profile.bankPerDegree) : 0;
}

/**
 * How many seconds the heading stays behind the bug while the bug goes round steadily: the bank that keeps the
 * aircraft turning takes a heading that is not there yet. On an arc the bug is put this much ahead of the aircraft.
 */
export function trailSeconds(tasKt: number, profile: TurnProfile = DEFAULT_TURN_PROFILE): number {
  return profile.bankPerDegree > 0 ? tasKt / (GAIN_CONSTANT * profile.bankPerDegree) : 0;
}

/**
 * How many seconds a turn is behind one that would begin and end at once: half the time the bank takes
 * to come on, and half of what the heading takes to settle, since the bank comes off again before the
 * turn is over.
 */
export function responseSeconds(tasKt: number, profile: TurnProfile = DEFAULT_TURN_PROFILE): number {
  const rollIn = profile.rollRateDegPerSec > 0 ? turnBankDeg(tasKt, profile) / profile.rollRateDegPerSec : 0;
  return (rollIn + settleSeconds(tasKt, profile)) / 2;
}

/** The point of a leg that the aircraft aims at is never nearer than this, in nautical miles. */
export const MIN_LOOK_AHEAD_NM = 0.3;
/**
 * The point aimed at is what the aircraft covers in this many times what its heading takes to settle on the
 * bug. Three brings the built-in aircraft back to the leg with no swing through it at any speed; fewer
 * and it swings, more and it takes longer than it has to.
 */
const LOOK_AHEAD_SETTLES = 3;

/** How far ahead on a leg the aircraft aims, in nautical miles (steering.ts). Farther than this from it, it comes back at its steepest. */
export function lookAheadNm(groundSpeedKt: number, tasKt: number, profile: TurnProfile): number {
  return Math.max(MIN_LOOK_AHEAD_NM, (groundSpeedKt * LOOK_AHEAD_SETTLES * settleSeconds(tasKt, profile)) / 3600);
}

/**
 * A waypoint is flown by, with the turn begun before it, up to this change of
 * course. A sharper turn is begun at the waypoint: begun early it would cut
 * the corner by more than it saves.
 */
export const FLY_BY_LIMIT_DEG = 120;

/** The bank that gives a rate of turn, in degrees a second, at a true airspeed: in degrees. */
export function bankOfTurnRate(degPerSec: number, tasKt: number): number {
  return Math.atan((degPerSec * tasKt) / RATE_CONSTANT) / RAD;
}

/** The bank the autopilot turns with at a true airspeed, in degrees. */
export function turnBankDeg(tasKt: number, profile: TurnProfile = DEFAULT_TURN_PROFILE): number {
  if (profile.turnRateLimit <= 0) return profile.bankLimitDeg;
  return Math.min(profile.bankLimitDeg, bankOfTurnRate(profile.turnRateLimit, tasKt));
}

/** The rate the aircraft turns at with a bank, in degrees a second. Nothing for an aircraft that does not move through the air. */
export function turnRateOfBank(bankDeg: number, tasKt: number): number {
  return tasKt > 0 ? (RATE_CONSTANT * Math.tan(bankDeg * RAD)) / tasKt : 0;
}

/** The rate the autopilot turns at, in degrees a second, at a true airspeed. */
export function turnRateDegPerSec(tasKt: number, profile: TurnProfile = DEFAULT_TURN_PROFILE): number {
  return turnRateOfBank(turnBankDeg(tasKt, profile), tasKt);
}

/** The radius of the aircraft's turn through the air at a true airspeed, in nautical miles. An aircraft that stands still turns on the spot. */
export function turnRadiusNm(tasKt: number, profile: TurnProfile = DEFAULT_TURN_PROFILE): number {
  const tangent = Math.tan(turnBankDeg(tasKt, profile) * RAD);
  return tangent > 0 ? tasKt ** 2 / (RADIUS_CONSTANT * tangent) : 0;
}

/**
 * How far before a waypoint the turn to the next leg begins in still air, in nautical miles:
 * the distance at which a turn of the aircraft's radius touches both legs, and
 * what the aircraft covers while the autopilot responds. `roomNm` is the length
 * of the shorter of the two legs: the turn takes no more than half of it.
 */
export function leadDistanceNm(groundSpeedKt: number, courseChangeDeg: number, roomNm: number, profile: TurnProfile = DEFAULT_TURN_PROFILE): number {
  const change = Math.abs(courseChangeDeg);
  if (change > FLY_BY_LIMIT_DEG) return 0;
  const lead = turnRadiusNm(groundSpeedKt, profile) * Math.tan((change / 2) * RAD) + (groundSpeedKt * responseSeconds(groundSpeedKt, profile)) / 3600;
  return Math.min(lead, roomNm / 2);
}

/** What a turn covers over the ground, in nautical miles to the north and to the east, and how long it takes. */
export interface TurnCovers {
  north: number;
  east: number;
  seconds: number;
}

/**
 * What a turn from one heading to another covers over the ground: the circle through the air, by the side
 * given (1 to the right, -1 to the left), and the way the wind goes meanwhile. For an autopilot that
 * turns at its limit from beginning to end: what it takes to get there is `responseSeconds`. Null for one
 * that does not turn.
 */
export function turnCovers(fromHeadingTrue: number, toHeadingTrue: number, side: 1 | -1, air: Air, profile: TurnProfile = DEFAULT_TURN_PROFILE): TurnCovers | null {
  const rate = turnRateDegPerSec(air.tasKt, profile);
  if (rate <= 0) return null;
  const seconds = wrap360(side * (toHeadingTrue - fromHeadingTrue)) / rate;
  const radiusNm = air.tasKt / 3600 / (rate * RAD);
  const from = fromHeadingTrue * RAD;
  const to = toHeadingTrue * RAD;
  return {
    north: side * radiusNm * (Math.sin(to) - Math.sin(from)) + (air.wind.north * seconds) / 3600,
    east: side * radiusNm * (Math.cos(from) - Math.cos(to)) + (air.wind.east * seconds) / 3600,
    seconds,
  };
}

/** The place so many nautical miles to the north and to the east of another. */
export function placeBy(position: Position, { north, east }: { north: number; east: number }): Position {
  const distance = Math.hypot(north, east);
  return distance === 0 ? position : advance(position, wrap360(Math.atan2(east, north) / RAD), distance);
}

/**
 * How far before a waypoint the turn to the next leg begins in a wind, in nautical miles.
 *
 * The aircraft arrives on one track and leaves on another. It turns from the heading that gives the
 * first to the heading that gives the second, at the autopilot's rate, on a circle through the air,
 * and the wind carries it for as long as that takes. The turn begins where its end comes to lie on
 * the next leg, and earlier by what the aircraft covers while the autopilot responds. In still air
 * this is `leadDistanceNm`.
 */
export function leadDistanceInWindNm(arrivingTrue: number, leavingTrue: number, air: Air, roomNm: number, profile: TurnProfile = DEFAULT_TURN_PROFILE): number {
  const change = turnAngle(arrivingTrue, leavingTrue);
  if (Math.abs(change) > FLY_BY_LIMIT_DEG) return 0;
  const before = headingForTrack(arrivingTrue, air);
  const after = headingForTrack(leavingTrue, air);
  // An aircraft that the wind does not let hold one of the two tracks turns as best it can: the still-air figure at its speed through the air.
  if (!before.held || !after.held) return leadDistanceNm(air.tasKt, change, roomNm, profile);
  const response = (before.groundSpeedKt * responseSeconds(air.tasKt, profile)) / 3600;
  const sine = Math.sin(change * RAD);
  const swing = turnAngle(before.headingTrue, after.headingTrue);
  const turn = turnCovers(before.headingTrue, after.headingTrue, swing < 0 ? -1 : 1, air, profile);
  // Straight on, or an autopilot that does not turn: only the time it takes to respond.
  if (Math.abs(sine) < 1e-9 || turn === null) return Math.min(response, roomNm / 2);

  // The end of the turn lies on the next leg if the turn begins this far before the waypoint.
  const leaving = leavingTrue * RAD;
  const lead = response + (turn.north * Math.sin(leaving) - turn.east * Math.cos(leaving)) / sine;
  return Math.min(Math.max(lead, 0), roomNm / 2);
}

/** A turn from or onto an arc is worked out by trying: so many times at the most, or until it ends this near the next way, in nautical miles. */
const LEAD_TRIES = 8;
const LEAD_NEAR_NM = 0.002;
/** Less of a turn than this is not worth trying for, in degrees. */
const LEAD_FROM_DEG = 8;

/**
 * How far before the end of the way that is being flown the turn onto the next one begins, in nautical
 * miles along it. Between two tracks this is `leadDistanceInWindNm`. An arc bends while the aircraft
 * turns: from it, the turn begins on another direction than the one it ends in, and onto it, the turn
 * ends further round. So the turn is tried from where it would begin between two straight lines, and
 * begun earlier or later by as much as its end then lies beside the next way.
 */
export function leadOntoNm(now: Path, next: Path, air: Air, roomNm: number, profile: TurnProfile = DEFAULT_TURN_PROFILE): number {
  const arriving = endCourse(now);
  const leaving = startCourse(next);
  if (arriving === null || leaving === null) return 0;
  const change = turnAngle(arriving, leaving);
  const straight = leadDistanceInWindNm(arriving, leaving, air, roomNm, profile);
  if ((now.kind === 'track' && next.kind === 'track') || Math.abs(change) > FLY_BY_LIMIT_DEG || Math.abs(change) < LEAD_FROM_DEG) return straight;
  const response = (headingForTrack(arriving, air).groundSpeedKt * responseSeconds(air.tasKt, profile)) / 3600;
  const side = change < 0 ? -1 : 1;
  let turn = Math.max(0, straight - response);
  let onto = leaving;
  for (let tried = 0; tried < LEAD_TRIES; tried++) {
    const begin = beforeEnd(now, turn);
    if (begin === null) return straight;
    const before = headingForTrack(begin.courseTrue, air);
    const after = headingForTrack(onto, air);
    const covers = before.held && after.held ? turnCovers(before.headingTrue, after.headingTrue, side, air, profile) : null;
    if (covers === null) return straight;
    const end = pathState(next, placeBy(begin.position, covers));
    if (end.courseTrue === null || end.crossTrackNm === null) return straight;
    const sine = Math.sin(turnAngle(begin.courseTrue, end.courseTrue) * RAD);
    const settled = Math.abs(end.crossTrackNm) < LEAD_NEAR_NM && Math.abs(turnAngle(onto, end.courseTrue)) < 0.5;
    if (settled || Math.abs(sine) < 0.1) break;
    onto = end.courseTrue;
    // The end lies to the right of the next way: a turn to the right began too soon, one to the left too late.
    turn = Math.max(0, turn - end.crossTrackNm / sine);
  }
  return Math.min(turn + response, roomNm / 2);
}

/** A turn towards a place is reckoned in steps of this many seconds, and for no longer than ten minutes: an aircraft that takes longer does not turn to speak of. */
const TURN_STEP_SECONDS = 0.25;
const TURN_LONGEST_SECONDS = 600;

/** The turn towards a place: where it ends, and how far round it goes, in degrees over the ground. */
export interface TurnTowards {
  end: Position;
  degrees: number;
}

/**
 * Where a turn towards a place ends: the aircraft flies on for half the autopilot's response time,
 * then turns at the autopilot's rate, the short way, until it goes straight at the place. That is
 * where a leg flown direct begins. The wind carries the aircraft through
 * the turn, so it is reckoned step by step.
 *
 * Null where no such turn leads there: the place lies inside the turn, nearer than the aircraft can
 * turn to; or the aircraft turns so slowly that a full circle takes more than ten minutes.
 */
export function turnTowards(position: Position, trackTrue: number, to: Position, air: Air, profile: TurnProfile = DEFAULT_TURN_PROFILE): TurnTowards | null {
  const rate = turnRateDegPerSec(air.tasKt, profile);
  const start = headingForTrack(trackTrue, air);
  if (rate <= 0 || !start.held) return null;
  let place = advance(position, trackTrue, (start.groundSpeedKt * responseSeconds(air.tasKt, profile)) / 2 / 3600);
  // The short way round for the heading, as the autopilot goes to its bug: from the heading that gives the
  // track the aircraft is on to the heading that gives the track straight at the place.
  const side = turnAngle(start.headingTrue, headingForTrack(bearingTrue(place, to), air).headingTrue) < 0 ? -1 : 1;
  let heading = start.headingTrue;
  let last = trackTrue;
  let turned = 0;
  const steps = Math.min(360 / (rate * TURN_STEP_SECONDS), TURN_LONGEST_SECONDS / TURN_STEP_SECONDS);
  for (let step = 0; step <= steps; step++) {
    const ground = velocity(heading, air.tasKt);
    const over = { north: ground.north + air.wind.north, east: ground.east + air.wind.east };
    const track = directionOf(over);
    turned += turnAngle(last, track);
    last = track;
    // Still to turn, the way the turn goes. Past the place it reads as nearly a full circle: the turn has come round to it.
    const left = wrap360(side * turnAngle(track, bearingTrue(place, to)));
    if (left < rate * TURN_STEP_SECONDS || left > 270) return { end: place, degrees: Math.abs(turned) };
    place = advance(place, track, (speedOf(over) * TURN_STEP_SECONDS) / 3600);
    heading = wrap360(heading + side * rate * TURN_STEP_SECONDS);
  }
  return null;
}
