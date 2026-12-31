/**
 * The procedure turn: how an aircraft that has come to a waypoint from the wrong
 * side turns round to come back to it on the final approach course.
 *
 *                                        .---.
 *                                       /     \        round
 *                          aside       /       |
 *                       .------------>'       /
 *                      /                     /
 *     X -------------->      <--------------'
 *     the waypoint   out        back: onto the inbound course, and to the waypoint
 *
 * The aircraft flies over the waypoint, out on the inbound course the other way,
 * off to the side at 45 degrees, round by the other side through a half circle,
 * and back onto the inbound course, which it meets at 45 degrees again. The
 * navigation data gives the courses, the side, and how far from the waypoint the
 * aircraft may go. It does not say how far out it flies before it turns, or how
 * far to the side. This unit's own rules:
 *
 *   aside   a minute, as pilots fly it; but at least so far that the aircraft comes
 *           out of the half circle with the inbound course still well ahead of it
 *   out     two minutes, or less, so that all of the turn stays within the limit; and
 *           at least so far that the aircraft is on the inbound course in good time
 *           before the waypoint it comes back to, which may lie on the way out
 *
 * The wind is reckoned with in each. Where the last of these asks for more than the
 * limit allows, the aircraft flies too fast for the turn (`tooFast`).
 *
 * Pure.
 */

import { advance, bearingTrue, turnAngle, wrap360 } from '../geo/course.ts';
import type { Path, TurnSide } from '../geo/path.ts';
import { pathState, sideSign, trackPath, trackTo } from '../geo/path.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';
import type { ProcedureTurn } from '../fpl/shapes.ts';
import type { Flown, InFlight, Maneuver } from './maneuver.ts';
import { isMostlyRound, isOnCourse } from './maneuver.ts';
import type { TurnProfile } from './turn.ts';
import { DEFAULT_TURN_PROFILE, leadOntoNm, lookAheadNm, placeBy, responseSeconds, turnCovers } from './turn.ts';
import type { Air } from './wind.ts';
import { CALM, headingForTrack } from './wind.ts';

const RAD = Math.PI / 180;

/** Pilots fly out for two minutes and to the side for one. */
const OUT_MINUTES = 2;
const ASIDE_MINUTES = 1;
/** The shortest way out, in nautical miles. */
const LEAST_OUT_NM = 0.5;
/** The turn keeps this much inside its limit, in nautical miles. */
const SPARE_NM = 0.3;

/** Where a procedure turn lies for an aircraft in the air of the moment. */
export interface TurnShape {
  /** Where the leg to the side begins, and where it ends. */
  asideStart: Position;
  asideEnd: Position;
  /** Where the half circle begins, a moment later, and where it ends. */
  roundStart: Position;
  roundEnd: Position;
  /** Where the aircraft meets the inbound course. */
  intercept: Position;
  outNm: number;
  asideNm: number;
  /** How long the half circle takes, in seconds. */
  roundSeconds: number;
  /** The aircraft flies too fast to stay within the limit. */
  tooFast: boolean;
}

/** What a turn covers along a direction and to the right of it, in nautical miles. */
function along(directionTrue: number, moved: { north: number; east: number }): { alongNm: number; rightNm: number } {
  const angle = directionTrue * RAD;
  return { alongNm: moved.north * Math.cos(angle) + moved.east * Math.sin(angle), rightNm: -moved.north * Math.sin(angle) + moved.east * Math.cos(angle) };
}

/** How far from its waypoint the half circle of a procedure turn takes the aircraft, from where it begins, in nautical miles. */
function farthestRound(fix: Position, roundStart: Position, turn: ProcedureTurn, air: Air, profile: TurnProfile): number {
  const side = sideSign(turn.turn);
  const asideHeading = headingForTrack(turn.asideTrue, air).headingTrue;
  let farthest = distanceNm(fix, roundStart);
  for (let part = 1; part <= 8; part++) {
    const covers = turnCovers(asideHeading, wrap360(asideHeading + (side * 180 * part) / 8), side, air, profile) ?? { north: 0, east: 0 };
    farthest = Math.max(farthest, distanceNm(fix, placeBy(roundStart, covers)));
  }
  return farthest;
}

/** What the aircraft covers on the leg to the side while its autopilot responds to the turn back, in nautical miles. */
function lateNm(turn: ProcedureTurn, air: Air, profile: TurnProfile): number {
  const crabbed = headingForTrack(turn.asideTrue, air);
  return ((crabbed.held ? crabbed.groundSpeedKt : air.tasKt / 2) * responseSeconds(air.tasKt, profile)) / 2 / 3600;
}

/**
 * The procedure turn at a waypoint, for an aircraft that comes back to `backTo`, which is the waypoint itself as a rule.
 */
export function turnShape(fix: Position, turn: ProcedureTurn, backTo: Position, air: Air, profile: TurnProfile = DEFAULT_TURN_PROFILE): TurnShape {
  const outboundTrue = wrap360(turn.inboundTrue + 180);
  const returnTrue = wrap360(turn.asideTrue + 180);
  const side = sideSign(turn.turn);
  const speed = (trackTrue: number): number => {
    const crabbed = headingForTrack(trackTrue, air);
    return crabbed.held ? crabbed.groundSpeedKt : air.tasKt / 2;
  };
  const asideHeading = headingForTrack(turn.asideTrue, air).headingTrue;
  const round = turnCovers(asideHeading, headingForTrack(returnTrue, air).headingTrue, side, air, profile) ?? { north: 0, east: 0, seconds: 0 };
  const late = lateNm(turn, air, profile);

  // Everything along the way out, and beside it to the side that the turn goes to.
  const off = turnAngle(outboundTrue, turn.asideTrue);
  const beside = off < 0 ? -1 : 1;
  const angle = Math.abs(off) * RAD;
  const turned = along(outboundTrue, round);
  const turnedAside = turned.rightNm * beside;

  // To the side: a minute, and so far that the inbound course is met at 45 degrees and not before the turn is over.
  const ahead = lookAheadNm(speed(returnTrue), air.tasKt, profile);
  const sine = Math.max(0.3, Math.sin(angle));
  const asideNm = Math.max((speed(turn.asideTrue) * ASIDE_MINUTES) / 60, (ahead - turnedAside) / sine - late);
  const roundBegins = asideNm + late;
  const besideThen = Math.max(0, roundBegins * Math.sin(angle) + turnedAside);
  /** Along the way out from where the leg to the side begins to where the inbound course is met. */
  const interceptFromAside = roundBegins * Math.cos(angle) + turned.alongNm - besideThen / Math.tan(Math.max(0.3, angle));

  const placeAt = (outNm: number): { asideStart: Position; asideEnd: Position; roundStart: Position; roundEnd: Position } => {
    const asideStart = advance(fix, outboundTrue, outNm);
    const asideEnd = advance(asideStart, turn.asideTrue, asideNm);
    const roundStart = advance(asideStart, turn.asideTrue, roundBegins);
    return { asideStart, asideEnd, roundStart, roundEnd: placeBy(roundStart, round) };
  };
  /** The farthest that the aircraft then goes from the waypoint. */
  const reach = (outNm: number): number => farthestRound(fix, placeAt(outNm).roundStart, turn, air, profile);

  // The waypoint it comes back to may lie on the way out: the course has to be met well before it.
  const back = distanceNm(fix, backTo);
  const backOut = back === 0 ? 0 : back * Math.cos((bearingTrue(fix, backTo) - outboundTrue) * RAD);
  const least = Math.max(LEAST_OUT_NM, backOut + Math.max(1, 2 * ahead) - interceptFromAside);
  const most = turn.withinNm - SPARE_NM;
  let outNm = Math.max(least, (speed(outboundTrue) * OUT_MINUTES) / 60);
  // Nearer in until it fits. Each step takes away what is too much, which is as good as all of it.
  for (let tried = 0; tried < 6; tried++) {
    const over = reach(outNm) - most;
    if (over <= 0.01 || outNm <= least) break;
    outNm = Math.max(least, outNm - over);
  }
  return {
    ...placeAt(outNm),
    intercept: advance(fix, outboundTrue, outNm + interceptFromAside),
    outNm,
    asideNm,
    roundSeconds: round.seconds,
    tooFast: reach(outNm) > turn.withinNm,
  };
}

/** The turn as lines and an arc: out, aside, round, and back to the waypoint it leads to. In a wind the half circle is only about one. */
function waysOf(fix: Position, { asideStart, roundStart, roundEnd, intercept }: TurnShape, turn: TurnSide, backTo: Position): Path[] {
  const across = distanceNm(roundStart, roundEnd);
  return [
    trackPath(fix, asideStart),
    trackPath(asideStart, roundStart),
    { kind: 'arc', start: roundStart, end: roundEnd, center: advance(roundStart, bearingTrue(roundStart, roundEnd), across / 2), radiusNm: across / 2, turn },
    trackPath(roundEnd, intercept),
    trackPath(intercept, backTo),
  ];
}

/** The speed that a procedure turn is drawn for where the aircraft's own is not known, in knots. */
const DRAWN_TAS_KT = 150;

/** A procedure turn as it is drawn on a map before it is flown: in still air, at the speed of the aircraft or an ordinary one. */
export function drawnTurn(fix: Position, turn: ProcedureTurn, backTo: Position, tasKt: number | null, profile: TurnProfile = DEFAULT_TURN_PROFILE): Path[] {
  const shape = turnShape(fix, turn, backTo, { tasKt: tasKt !== null && tasKt > 0 ? tasKt : DRAWN_TAS_KT, wind: CALM }, profile);
  return waysOf(fix, shape, turn.turn, backTo);
}

/** Where the aircraft is in its procedure turn: on the way out, on the leg to the side, or turning round and coming back. */
export type TurnPhase = 'out' | 'aside' | 'back';

/** An aircraft that has to turn round by more than this to fly out turns over the side that the leg to the side is on: the other is not kept free. */
const ROUND_FROM_DEG = 135;

export class TurnFlight implements Maneuver {
  readonly kind = 'procedure-turn';
  readonly turn: ProcedureTurn;
  private readonly fix: Position;
  private readonly shape: TurnShape;
  private readonly backTo: Position;
  private at: TurnPhase = 'out';
  private way: Flown;
  private met = false;
  /** From where the aircraft really is, the half circle goes beyond the limit. */
  private tooFar = false;

  /** The aircraft flies over the waypoint where the turn begins. `backTo` is the waypoint it comes back to. */
  constructor(fix: Position, turn: ProcedureTurn, backTo: Position, now: InFlight, profile: TurnProfile = DEFAULT_TURN_PROFILE) {
    this.turn = turn;
    this.fix = fix;
    this.backTo = backTo;
    this.shape = turnShape(fix, turn, backTo, now.air, profile);
    const outboundTrue = wrap360(turn.inboundTrue + 180);
    const round = Math.abs(turnAngle(now.trackTrue, outboundTrue)) > ROUND_FROM_DEG;
    // An aircraft that comes in along the inbound course and has the leg to the side on its left hand comes round over that side by a turn to the left.
    const side = turnAngle(outboundTrue, turn.asideTrue) < 0 ? 'R' : 'L';
    this.way = { path: trackPath(fix, this.shape.asideStart), joining: false, turn: round ? side : null };
  }

  get flown(): Flown {
    return this.way;
  }

  get phase(): TurnPhase {
    return this.at;
  }

  get last(): boolean {
    return this.at === 'back';
  }

  /** True once the aircraft has come back onto the inbound course. */
  get intercepted(): boolean {
    return this.met;
  }

  /** The aircraft flies too fast for the turn to stay within its limit. */
  get tooFast(): boolean {
    return this.shape.tooFast || this.tooFar;
  }

  /** The whole of the turn as it is flown, from its waypoint out and back to the one it leads to. */
  ways(): Path[] {
    return waysOf(this.fix, this.shape, this.turn.turn, this.backTo);
  }

  fly(now: InFlight, profile: TurnProfile): void {
    const { turn, shape } = this;
    const state = pathState(this.way.path, now.position);
    if (this.way.turn !== null) {
      const goal = this.at === 'back' ? wrap360(turn.asideTrue + 180) : wrap360(turn.inboundTrue + 180);
      if (isMostlyRound(this.way.turn, now.trackTrue, goal)) this.way = { ...this.way, turn: null };
    }
    if (this.at === 'out') {
      const aside = trackPath(shape.asideStart, shape.asideEnd);
      const lead = leadOntoNm(this.way.path, aside, now.air, Math.min(shape.outNm, shape.asideNm), profile);
      if (state.alongToGoNm <= lead) {
        this.at = 'aside';
        this.way = { path: aside, joining: false, turn: null };
      }
      return;
    }
    if (this.at === 'aside') {
      if (state.alongToGoNm <= 0) {
        this.at = 'back';
        this.way = { path: trackTo(this.backTo, turn.inboundTrue, Math.max(1, distanceNm(this.backTo, shape.intercept))), joining: false, turn: turn.turn };
      } else if (!this.tooFar) {
        // A fast aircraft may have come over the waypoint so that it is still well beside this leg where it has to turn back. (It
        // comes nearer to it by as much as it has room for, at 45 degrees.)
        const off = state.crossTrackNm ?? 0;
        const room = state.alongToGoNm - lookAheadNm(now.air.tasKt, now.air.tasKt, profile);
        const beside = Math.max(0, Math.abs(off) - Math.max(0, room));
        const roundStart = advance(shape.roundStart, wrap360(turn.asideTrue + (off < 0 ? -90 : 90)), beside);
        this.tooFar = beside > 0 && farthestRound(this.fix, roundStart, turn, now.air, profile) > turn.withinNm;
      }
      return;
    }
    this.met ||= isOnCourse(state.crossTrackNm, now.trackTrue, turn.inboundTrue);
  }

  /**
   * What is left until the aircraft meets the inbound course, and from there on until it is at the waypoint: the straight
   * stretches, each at the speed over the ground that it is flown at, and the turns.
   */
  private left(now: InFlight, profile: TurnProfile): { nm: number; seconds: number } {
    const { shape, turn } = this;
    const [outboundTrue, returnTrue] = [wrap360(turn.inboundTrue + 180), wrap360(turn.asideTrue + 180)];
    const crab = (trackTrue: number): ReturnType<typeof headingForTrack> => headingForTrack(trackTrue, now.air);
    const straight = (nm: number, trackTrue: number): { nm: number; seconds: number } => {
      const over = crab(trackTrue);
      return { nm, seconds: (nm / Math.max(1, over.held ? over.groundSpeedKt : now.air.tasKt / 2)) * 3600 };
    };
    const round = (seconds: number): { nm: number; seconds: number } => ({ nm: (seconds * now.air.tasKt) / 3600, seconds });
    const sum = (...parts: Array<{ nm: number; seconds: number }>): { nm: number; seconds: number } => ({ nm: parts.reduce((all, part) => all + part.nm, 0), seconds: parts.reduce((all, part) => all + part.seconds, 0) });
    /** From where the aircraft is now, once it has turned to a track by the side given: how long that takes, and where it then is. */
    const turned = (toTrue: number, side: 1 | -1): { seconds: number; position: Position } => {
      const covers = turnCovers(crab(now.trackTrue).headingTrue, crab(toTrue).headingTrue, side, now.air, profile);
      return covers === null ? { seconds: 0, position: now.position } : { seconds: covers.seconds, position: placeBy(now.position, covers) };
    };
    if (this.met) return straight(Math.max(0, pathState(this.way.path, now.position).alongToGoNm), turn.inboundTrue);

    const homeward = sum(round(shape.roundSeconds), straight(distanceNm(shape.roundEnd, shape.intercept), returnTrue));
    if (this.at === 'out') {
      // The aircraft comes over the waypoint from anywhere, and has to turn to the way out first.
      const swing = turnAngle(now.trackTrue, outboundTrue);
      const first = Math.abs(swing) < 10 ? { seconds: 0, position: now.position } : turned(outboundTrue, this.way.turn === null ? (swing < 0 ? -1 : 1) : sideSign(this.way.turn));
      return sum(round(first.seconds), straight(Math.max(0, pathState(this.way.path, first.position).alongToGoNm), outboundTrue), straight(shape.asideNm, turn.asideTrue), homeward);
    }
    if (this.at === 'aside') return sum(straight(Math.max(0, pathState(this.way.path, now.position).alongToGoNm), turn.asideTrue), homeward);
    // What is left of the half circle, and from where it ends straight at the course, at the angle of the leg to the side. An
    // aircraft that has turned further than that is already coming onto the course.
    const side = sideSign(turn.turn);
    const rest = wrap360(side * turnAngle(now.trackTrue, returnTrue)) > 270 ? { seconds: 0, position: now.position } : turned(returnTrue, side);
    const off = Math.abs(pathState(this.way.path, rest.position).crossTrackNm ?? 0);
    return sum(round(rest.seconds), straight(off / Math.max(0.3, Math.abs(Math.sin(turnAngle(turn.inboundTrue, returnTrue) * RAD))), returnTrue));
  }

  /** Nautical miles along the turn to where the aircraft meets the inbound course; from there on, to the waypoint. */
  toGoNm(now: InFlight, profile: TurnProfile): number {
    return this.left(now, profile).nm;
  }

  /** From where the aircraft meets the inbound course to the waypoint. Nothing once it is on that course: `toGoNm` then leads to the waypoint. */
  get afterwardsNm(): number {
    return this.met ? 0 : distanceNm(this.shape.intercept, this.backTo);
  }

  secondsToGo(now: InFlight, profile: TurnProfile): number {
    return this.left(now, profile).seconds;
  }
}
