/**
 * The ways over the ground that a leg is flown along: a track, which is the great circle from one place to
 * another, and an arc round a place.
 *
 * Whatever follows a way asks the same of either: how far along it the
 * aircraft is, how far to the side, and which way it leads there. On an arc
 * that direction changes as the aircraft goes, so the steering also asks which
 * way it leads a little further on: an autopilot comes to its heading bug with
 * a lag, and a bug that is always on the direction of the moment would let the
 * aircraft drift outwards.
 *
 * An arc has a beginning and an end. Before its beginning it goes on straight,
 * the way it begins, and behind its end the way it ends. That is how an
 * aircraft comes onto a published arc from the leg in front of it, and leaves
 * it for the leg behind.
 *
 * Pure.
 */

import { advance, bearingTrue, pathOffset, wrap360 } from './course.ts';
import type { Position } from './position.ts';
import { distanceNm } from './position.ts';

const RAD = Math.PI / 180;

/** To the left or to the right. */
export type TurnSide = 'L' | 'R';

/** 1 for a turn to the right, which is clockwise and makes a direction greater; -1 for one to the left. */
export function sideSign(side: TurnSide): 1 | -1 {
  return side === 'R' ? 1 : -1;
}

export function otherSide(side: TurnSide): TurnSide {
  return side === 'R' ? 'L' : 'R';
}

/** The great circle from one place to another. */
export interface TrackPath {
  kind: 'track';
  start: Position;
  end: Position;
}

/** An arc round a place, flown to the right (clockwise, the centre on the right hand) or to the left. */
export interface ArcPath {
  kind: 'arc';
  start: Position;
  end: Position;
  center: Position;
  radiusNm: number;
  turn: TurnSide;
}

export type Path = TrackPath | ArcPath;

/** Two places nearer to each other than this have no way between them to be measured against: 0.01 NM is about 18 m. */
export const NO_WAY_NM = 0.01;

/** Where a position is on a way. */
export interface LegState {
  /** Nautical miles straight to the end of it. */
  distanceNm: number;
  /** The direction of the end, degrees true. Null at the end itself. */
  bearingTrue: number | null;
  /** The way's own direction where the aircraft is abeam of it, degrees true. Null for a way of no length. */
  courseTrue: number | null;
  /** Nautical miles to the right of it (to its left if negative). Null for a way of no length. */
  crossTrackNm: number | null;
  /** Nautical miles still to go along it to the point abeam its end. Negative past it; nothing for a way of no length. */
  alongToGoNm: number;
}

export function trackPath(start: Position, end: Position): TrackPath {
  return { kind: 'track', start: { lat: start.lat, lon: start.lon }, end: { lat: end.lat, lon: end.lon } };
}

/** The track that leads to a place on a given course (degrees true), begun so many miles before it. */
export function trackTo(end: Position, courseTrue: number, lengthNm: number): TrackPath {
  // The great circle that arrives on the course: the course is that at its end, and the way back from there is the other way round.
  return trackPath(advance(end, wrap360(courseTrue + 180), lengthNm), end);
}

/** An arc nearer to its centre than this is no way that anybody flies, in nautical miles. */
const LEAST_RADIUS_NM = 0.5;

/**
 * The way so many nautical miles to the right of another one, or to its left if negative, and as long as that. Beside an arc it is
 * another one round the same centre, and the arc itself where that would be none. A line beside a great circle is no great circle: this
 * one is the great circle that runs beside it, and as far from it as it should be, where a position is abeam of it.
 */
export function pathBeside(path: Path, besideNm: number, near: Position): Path {
  if (besideNm === 0) return path;
  if (path.kind === 'arc') {
    const radiusNm = path.radiusNm - sideSign(path.turn) * besideNm;
    if (radiusNm < LEAST_RADIUS_NM) return path;
    const out = (place: Position): Position => advance(path.center, bearingTrue(path.center, place), radiusNm);
    return { ...path, start: out(path.start), end: out(path.end), radiusNm };
  }
  const { courseTrue, alongToGoNm } = pathState(path, near);
  const begins = startCourse(path);
  if (courseTrue === null || begins === null) return path;
  const gone = pathLengthNm(path) - alongToGoNm;
  const on = advance(path.start, begins, gone);
  const beside = advance(on, wrap360(courseTrue + 90), besideNm);
  // Square to the way back to the leg. Far to the side in the north, that is not the leg's own direction.
  const alongTrue = wrap360(bearingTrue(beside, on) + (besideNm > 0 ? 90 : -90));
  return trackPath(advance(beside, alongTrue, -gone), advance(beside, alongTrue, alongToGoNm));
}

/** Degrees that an arc goes round, from its start to its end: from nothing up to a full circle, which it never reaches. */
export function arcSweepDeg(arc: ArcPath): number {
  const swept = wrap360(sideSign(arc.turn) * (bearingTrue(arc.center, arc.end) - bearingTrue(arc.center, arc.start)));
  // Two ends in one direction from the centre are one place. A hair to the wrong side of it would read as all the way round.
  return swept > 359.99 ? 0 : swept;
}

/** The length of a way in nautical miles. */
export function pathLengthNm(path: Path): number {
  return path.kind === 'track' ? distanceNm(path.start, path.end) : arcSweepDeg(path) * RAD * path.radiusNm;
}

/** The direction of an arc where it has gone round by so many degrees from its start. */
function tangentTrue(arc: ArcPath, sweptDeg: number): number {
  const sign = sideSign(arc.turn);
  return wrap360(bearingTrue(arc.center, arc.start) + sign * (sweptDeg + 90));
}

/** The place on an arc where it has gone round by so many degrees from its start. */
function placeOnArc(arc: ArcPath, sweptDeg: number): Position {
  return advance(arc.center, wrap360(bearingTrue(arc.center, arc.start) + sideSign(arc.turn) * sweptDeg), arc.radiusNm);
}

/** The direction in which a way begins and in which it ends, degrees true. Null for a way of no length. */
export function startCourse(path: Path): number | null {
  if (pathLengthNm(path) < NO_WAY_NM) return null;
  return path.kind === 'track' ? bearingTrue(path.start, path.end) : tangentTrue(path, 0);
}

export function endCourse(path: Path): number | null {
  if (pathLengthNm(path) < NO_WAY_NM) return null;
  return path.kind === 'track' ? wrap360(bearingTrue(path.end, path.start) + 180) : tangentTrue(path, arcSweepDeg(path));
}

/** The place on a way so many miles before its end, and the direction the way has there. For a place that lies before its start, the start's. */
export function beforeEnd(path: Path, nm: number): { position: Position; courseTrue: number } | null {
  const length = pathLengthNm(path);
  if (length < NO_WAY_NM) return null;
  if (path.kind === 'track') {
    const back = bearingTrue(path.end, path.start);
    const position = advance(path.end, back, nm);
    return { position, courseTrue: nm > NO_WAY_NM ? bearingTrue(position, path.end) : wrap360(back + 180) };
  }
  const swept = Math.max(0, arcSweepDeg(path) - nm / path.radiusNm / RAD);
  return { position: placeOnArc(path, swept), courseTrue: tangentTrue(path, swept) };
}

/** How far a place is along a straight line from another place, and how far to the right of it, in nautical miles. For places a few miles apart. */
function offsetFrom(origin: Position, courseTrue: number, position: Position): { alongNm: number; crossNm: number } {
  const distance = distanceNm(origin, position);
  if (distance === 0) return { alongNm: 0, crossNm: 0 };
  const angle = (bearingTrue(origin, position) - courseTrue) * RAD;
  return { alongNm: distance * Math.cos(angle), crossNm: distance * Math.sin(angle) };
}

/** Where a position is on an arc: how far round, how far to the right, how much is still to go. */
function onArc(arc: ArcPath, position: Position): { sweptDeg: number; crossNm: number; toGoNm: number } {
  const sign = sideSign(arc.turn);
  const sweep = arcSweepDeg(arc);
  const from = bearingTrue(arc.center, arc.start);
  const out = distanceNm(arc.center, position);
  let swept = out === 0 ? 0 : wrap360(sign * (bearingTrue(arc.center, position) - from));
  // What is not on the arc lies before its start or behind its end: whichever is nearer, round the circle.
  if (swept > sweep + (360 - sweep) / 2) swept -= 360;
  const length = sweep * RAD * arc.radiusNm;
  if (swept < 0) {
    const { alongNm, crossNm } = offsetFrom(placeOnArc(arc, 0), tangentTrue(arc, 0), position);
    // Behind the centre of a wide sweep the straight way on can still read as beyond the start: it is then at the start.
    return { sweptDeg: 0, crossNm, toGoNm: length - Math.min(0, alongNm) };
  }
  if (swept > sweep) {
    const { alongNm, crossNm } = offsetFrom(placeOnArc(arc, sweep), tangentTrue(arc, sweep), position);
    return { sweptDeg: sweep, crossNm, toGoNm: -Math.max(0, alongNm) };
  }
  // The centre is on the right hand of an aircraft that goes round to the right, and nearer to it is to the right.
  return { sweptDeg: swept, crossNm: sign * (arc.radiusNm - out), toGoNm: (sweep - swept) * RAD * arc.radiusNm };
}

/** Where a position is on a way. */
export function pathState(path: Path, position: Position): LegState {
  const distance = distanceNm(position, path.end);
  const bearing = distance < NO_WAY_NM ? null : bearingTrue(position, path.end);
  const none: LegState = { distanceNm: distance, bearingTrue: bearing, courseTrue: null, crossTrackNm: null, alongToGoNm: 0 };
  if (pathLengthNm(path) < NO_WAY_NM) return none;
  if (path.kind === 'track') {
    const offset = pathOffset(path.start, path.end, position);
    if (offset === null) return none;
    return { distanceNm: distance, bearingTrue: bearing, courseTrue: offset.courseTrue, crossTrackNm: offset.crossNm, alongToGoNm: offset.lengthNm - offset.alongNm };
  }
  const at = onArc(path, position);
  return { distanceNm: distance, bearingTrue: bearing, courseTrue: tangentTrue(path, at.sweptDeg), crossTrackNm: at.crossNm, alongToGoNm: at.toGoNm };
}

/**
 * The direction of a way so many miles further on than where a position is abeam of it, degrees true.
 * On a track that is its direction there, as good as; on an arc it is a turn further on, up to the
 * direction it ends in. Null for a way of no length.
 */
export function courseAhead(path: Path, state: LegState, nm: number): number | null {
  if (path.kind === 'track' || state.courseTrue === null) return state.courseTrue;
  const sweep = arcSweepDeg(path);
  const swept = sweep - (state.alongToGoNm - nm) / path.radiusNm / RAD;
  return tangentTrue(path, Math.min(sweep, Math.max(0, swept)));
}

/** An arc is drawn in stretches of no more than so many degrees. */
const DRAWN_DEG = 6;

/** A way as places to draw a line through: its two ends, and on an arc as many between them as make it look round. */
export function pathPoints(path: Path): Position[] {
  if (path.kind === 'track') return [path.start, path.end];
  const sweep = arcSweepDeg(path);
  const pieces = Math.max(1, Math.ceil(sweep / DRAWN_DEG));
  const points: Position[] = [path.start];
  for (let piece = 1; piece < pieces; piece++) points.push(placeOnArc(path, (sweep * piece) / pieces));
  points.push(path.end);
  return points;
}
