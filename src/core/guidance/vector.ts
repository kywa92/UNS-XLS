/**
 * A heading that the pilot has typed: where it leads, and when it has led to the
 * leg that it was given to intercept.
 *
 * Air traffic control gives a heading, and the aircraft flies that and no track:
 * the wind carries it where it will. Its line over the ground meets the leg
 * somewhere, before the leg's waypoint or behind it, or it leads away from it.
 *
 *   - `outlook` says which, for a heading before it is flown. The turn to the
 *     heading is in it, and the wind: what it says holds from the moment that the
 *     heading is typed.
 *   - `isMet` says when the aircraft has come so near to the leg that its turn onto
 *     it begins: where the turn, begun now, would end on the leg and in its
 *     direction. From there on it is steered along the leg. At a leg change a turn
 *     of more than 120 degrees is not begun early, because it would cut the corner
 *     (turn.ts). Here there is no corner, and it is begun in time however sharp
 *     it is. It asks `outlook` as well: a heading that leads nowhere is not left for
 *     the leg because the turn to it points that way for a moment. And as long as
 *     the most of a turn by a given side is still to come, the leg is turned onto by
 *     that side or not at all.
 *
 * A line goes on for ever, before its beginning and behind its end, and so does
 * the leg that the aircraft is to meet. An arc does not: what lies on its circle
 * beyond its two ends is no way that anybody flies. An aircraft that comes to an
 * arc from across its circle goes over that line once before, where there is no
 * arc, and it does not turn there. And a heading that leads the other way along the
 * leg joins it nowhere, though the two lines cross in the end: a downwind leg would
 * otherwise turn onto the final approach course by itself as soon as there is room
 * for it.
 *
 * Pure.
 */

import { advance, crossingAhead, pathOffset, turnAngle, wrap360 } from '../geo/course.ts';
import type { LegState, Path, TurnSide } from '../geo/path.ts';
import { NO_WAY_NM, pathLengthNm, pathState, sideSign } from '../geo/path.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm, EARTH_RADIUS_NM } from '../geo/position.ts';
import type { InFlight } from './maneuver.ts';
import { isOnCourse } from './maneuver.ts';
import type { TurnProfile } from './turn.ts';
import { placeBy, responseSeconds, turnCovers } from './turn.ts';
import type { Air } from './wind.ts';
import { directionOf, headingForTrack, velocity } from './wind.ts';

/** `select`: the heading is flown until the pilot says otherwise. `intercept`: until it meets the leg. */
export type VectorMode = 'select' | 'intercept';

/** A heading that is flown in the place of the leg. */
export interface HeadingVector {
  /** Degrees magnetic, as it was typed: the heading bug stands there. */
  headingMag: number;
  /** The side to turn by, until most of the turn is done. Null: the shorter way round. */
  turn: TurnSide | null;
  mode: VectorMode;
}

/** Where a line over the ground meets a leg. */
export interface Meeting {
  /** On the way to the leg's waypoint, or on the line behind it. */
  where: 'before' | 'beyond';
  place: Position;
  /** Nautical miles along the line that is flown. */
  nm: number;
  /** The leg's direction there, degrees true. */
  courseTrue: number;
}

/** A line that takes longer than this to come to the leg, in nautical miles, does not come to it: it runs beside it. */
const MEETS_WITHIN_NM = 500;
/** Lines that are nearer in direction than this, in degrees, cross from neither side to speak of. */
const ALONG_DEG = 2;
/** A heading within so many degrees of the other way along the leg does not join it. */
export const AGAINST_DEG = 30;
/** The turn to a heading is looked through for the leg in steps of so many degrees. */
const TURN_STEP_DEG = 10;
/** Within so many degrees of a heading the aircraft has it: no turn by either side is meant. */
const THERE_DEG = 5;
/** The rest of a turn by a side that was given is the shorter way round when no more than this is left, in degrees. */
export const SIDE_UNTIL_DEG = 90;
/** A turn that ends on an arc ends no farther from where the aircraft would have met it than so many times the way that the turn goes, and so many nautical miles. */
const ENDS_WITHIN = { ways: 2, nm: 1 } as const;

/**
 * How far an aircraft has to turn to a heading, in degrees, from nothing to all but a full circle, and by which side: 1 to the
 * right, -1 to the left. By the side that was given, however far round that is; and by the shorter one where none was.
 */
export function turnTo(presentDeg: number, headingDeg: number, turn: TurnSide | null): { side: 1 | -1; degrees: number } {
  const swing = turnAngle(presentDeg, headingDeg);
  if (turn === null) return { side: swing < 0 ? -1 : 1, degrees: Math.abs(swing) };
  const side = sideSign(turn);
  const degrees = wrap360(side * swing);
  // Past it by a hair is not a circle still to go.
  return { side, degrees: degrees > 360 - THERE_DEG ? 0 : degrees };
}

/** The track that a heading gives in the air of the moment, degrees true. */
export function trackOf(headingTrue: number, air: Air): number {
  const through = velocity(headingTrue, air.tasKt);
  const over = { north: through.north + air.wind.north, east: through.east + air.wind.east };
  return over.north === 0 && over.east === 0 ? headingTrue : directionOf(over);
}

/** Whether a heading that gives this track joins a leg where the leg leads this way: it does not run against it. */
function joins(courseTrue: number, trackTrue: number): boolean {
  return Math.abs(turnAngle(courseTrue, trackTrue)) <= 180 - AGAINST_DEG;
}

/** Where the straight line over the ground that a heading gives joins the leg. Null where it does not. */
export function meetingOf(path: Path, from: Position, trackTrue: number): Meeting | null {
  return crossingOf(path, from, trackTrue, (courseTrue) => joins(courseTrue, trackTrue));
}

/** The first place where a straight line over the ground goes over the leg, of those where the leg has a direction that will do. */
function crossingOf(path: Path, from: Position, trackTrue: number, will: (courseTrue: number) => boolean): Meeting | null {
  const length = pathLengthNm(path);
  if (length < NO_WAY_NM) return null;
  if (path.kind === 'track') {
    const nm = crossingAhead(from, trackTrue, path.start, path.end);
    if (nm === null || nm > MEETS_WITHIN_NM) return null;
    const place = advance(from, trackTrue, nm);
    const { courseTrue, alongToGoNm } = pathState(path, place);
    return courseTrue === null || !will(courseTrue) ? null : { where: alongToGoNm > 0 ? 'before' : 'beyond', place, nm, courseTrue };
  }
  // The line passes the centre of the arc somewhere, so far along and so far to the side. It is inside the circle for as
  // long before that as after it.
  const past = pathOffset(from, advance(from, trackTrue, 100), path.center);
  if (past === null || Math.abs(past.crossNm) >= path.radiusNm) return null;
  const half = Math.acos(Math.cos(path.radiusNm / EARTH_RADIUS_NM) / Math.cos(past.crossNm / EARTH_RADIUS_NM)) * EARTH_RADIUS_NM;
  for (const nm of [past.alongNm - half, past.alongNm + half]) {
    if (nm < 0 || nm > MEETS_WITHIN_NM) continue;
    const place = advance(from, trackTrue, nm);
    const { courseTrue, alongToGoNm } = pathState(path, place);
    if (courseTrue !== null && alongToGoNm > 0 && alongToGoNm < length && will(courseTrue)) return { where: 'before', place, nm, courseTrue };
  }
  return null;
}

/** To which side a heading that joins the leg goes over it: 1 to the right, -1 to the left, 0 for one that leads along it. */
function crossesTo(courseTrue: number, headingTrack: number): -1 | 0 | 1 {
  const angle = turnAngle(courseTrue, headingTrack);
  return Math.abs(angle) < ALONG_DEG ? 0 : angle > 0 ? 1 : -1;
}

/** The aircraft goes over the leg as it will on its heading, and not the other way on the way round to that. */
function goesAsTheHeading(courseTrue: number, trackTrue: number, headingTrack: number): boolean {
  const wanted = crossesTo(courseTrue, headingTrack);
  return wanted === 0 || turnAngle(courseTrue, trackTrue) * wanted >= 0;
}

/** Whether the turn from a track onto the leg goes by the side that the pilot has given, where it still counts. */
function byGivenSide(turn: TurnSide | null, trackTrue: number, courseTrue: number): boolean {
  return turn === null || turnAngle(trackTrue, courseTrue) * sideSign(turn) >= 0;
}

/** Abeam a leg, and not before the beginning of an arc or behind its end. */
function isAbeam(path: Path, state: LegState): boolean {
  return path.kind === 'track' || (state.alongToGoNm > 0 && state.alongToGoNm < pathLengthNm(path));
}

/** The aircraft is on the leg already, and the heading leads along it, or onto it from this side. One that leads away from it is to be flown. */
function isOnIt(path: Path, state: LegState, trackTrue: number, headingTrack: number): boolean {
  if (state.courseTrue === null || state.crossTrackNm === null || !isAbeam(path, state) || !joins(state.courseTrue, headingTrack)) return false;
  const over = crossesTo(state.courseTrue, headingTrack);
  return (over === 0 || over * state.crossTrackNm < 0) && isOnCourse(state.crossTrackNm, trackTrue, state.courseTrue);
}

/**
 * Where the aircraft meets the leg if it turns to a heading now and holds it. Null where it does not. `turn`: the
 * side that the pilot has given for the turn, or null for the shorter one.
 */
export function outlook(path: Path, now: InFlight, headingTrue: number, turn: TurnSide | null, profile: TurnProfile): Meeting | null {
  const { air } = now;
  const present = headingForTrack(now.trackTrue, air);
  const onHeading = trackOf(headingTrue, air);
  const here = pathState(path, now.position);
  if (here.courseTrue !== null && isOnIt(path, here, now.trackTrue, onHeading)) return { where: here.alongToGoNm > 0 ? 'before' : 'beyond', place: now.position, nm: 0, courseTrue: here.courseTrue };
  const { side, degrees: round } = turnTo(present.headingTrue, headingTrue, turn);
  if (round < 1) return meetingOf(path, now.position, onHeading);

  // Straight on for as long as the autopilot takes to answer, and then round.
  const begin = turnBegins(now, present.groundSpeedKt, profile);
  let last = { position: now.position, crossNm: here.crossTrackNm };
  let flown = 0;
  const steps = Math.ceil(round / TURN_STEP_DEG);
  for (let step = 0; step <= steps; step++) {
    const heading = wrap360(present.headingTrue + (side * round * step) / steps);
    const covers = step === 0 ? { north: 0, east: 0 } : turnCovers(present.headingTrue, heading, side, air, profile);
    if (covers === null) break;
    const position = placeBy(begin, covers);
    const state = pathState(path, position);
    const trackTrue = trackOf(heading, air);
    const stretch = pathOffset(last.position, position, position)?.lengthNm ?? 0;
    // Over the leg in the middle of the turn. On an arc that is a meeting only between its two ends.
    const crosses = last.crossNm !== null && state.crossTrackNm !== null && last.crossNm * state.crossTrackNm < 0;
    const given = round * (1 - step / steps) > SIDE_UNTIL_DEG ? turn : null;
    if (crosses && state.courseTrue !== null && isAbeam(path, state) && joins(state.courseTrue, onHeading) && goesAsTheHeading(state.courseTrue, trackTrue, onHeading) && byGivenSide(given, trackTrue, state.courseTrue)) {
      return { where: state.alongToGoNm > 0 ? 'before' : 'beyond', place: position, nm: flown + stretch, courseTrue: state.courseTrue };
    }
    flown += stretch;
    last = { position, crossNm: state.crossTrackNm };
  }
  const met = meetingOf(path, last.position, onHeading);
  return met === null ? null : { ...met, nm: met.nm + flown };
}

/** Where the way straight on leads while the autopilot answers: a turn that is asked for now begins there. */
function turnBegins(now: InFlight, groundSpeedKt: number, profile: TurnProfile): Position {
  return advance(now.position, now.trackTrue, (Math.max(0, groundSpeedKt) * responseSeconds(now.air.tasKt, profile)) / 3600);
}

/**
 * Where a turn onto the leg's course ends that is begun now, and how far from its beginning. Null for an aircraft that does not turn.
 * (An arc has another direction where the turn ends than where the aircraft would have met it. Trying the turn until the two agree was
 * measured to bring the aircraft no nearer to the arc.)
 */
function turnEnds(now: InFlight, courseTrue: number, profile: TurnProfile): { place: Position; wayNm: number } | null {
  const present = headingForTrack(now.trackTrue, now.air);
  const { headingTrue } = headingForTrack(courseTrue, now.air);
  const covers = turnCovers(present.headingTrue, headingTrue, turnAngle(present.headingTrue, headingTrue) < 0 ? -1 : 1, now.air, profile);
  if (covers === null) return null;
  const begin = turnBegins(now, present.groundSpeedKt, profile);
  const place = placeBy(begin, covers);
  return { place, wayNm: distanceNm(begin, place) };
}

/**
 * Whether the turn onto the leg begins now, for an aircraft that is on its way to a heading, or flies it. `turn`: the side by which
 * it turns to the heading, as long as that counts. `wasBesideNm`: how far to the right of the leg it was at the last look, and null
 * at the first.
 */
export function isMet(path: Path, now: InFlight, headingTrue: number, turn: TurnSide | null, profile: TurnProfile, wasBesideNm: number | null): boolean {
  const state = pathState(path, now.position);
  if (state.courseTrue === null || state.crossTrackNm === null) return false;
  const headingTrack = trackOf(headingTrue, now.air);
  if (isOnIt(path, state, now.trackTrue, headingTrack)) return true;
  // It is across: the turn was too sharp to begin before, or nothing was heard of the aircraft meanwhile.
  const fits = (courseTrue: number): boolean => joins(courseTrue, headingTrack) && goesAsTheHeading(courseTrue, now.trackTrue, headingTrack) && byGivenSide(turn, now.trackTrue, courseTrue);
  if (wasBesideNm !== null && wasBesideNm * state.crossTrackNm < 0 && isAbeam(path, state) && fits(state.courseTrue)) return true;
  const meeting = crossingOf(path, now.position, now.trackTrue, fits);
  if (meeting === null) return false;
  // A turn that is begun now ends on the leg, or across it.
  const end = turnEnds(now, meeting.courseTrue, profile);
  if (end === null || (pathState(path, end.place).crossTrackNm ?? 0) * state.crossTrackNm > 0) return false;
  // But not across the circle of an arc somewhere else.
  if (path.kind === 'arc' && distanceNm(end.place, meeting.place) > ENDS_WITHIN.ways * end.wayNm + ENDS_WITHIN.nm) return false;
  // And the heading, flown on, would come to the leg too.
  return outlook(path, now, headingTrue, turn, profile) !== null;
}
