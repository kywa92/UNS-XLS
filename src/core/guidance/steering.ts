/**
 * The steering: the heading that takes the aircraft along the leg being flown.
 *
 * The unit cannot bank the aircraft. It can say which heading to hold, and the
 * aircraft's own autopilot, in heading mode, turns to it. So the steering is a
 * slow loop around a fast one:
 *
 *   where the aircraft is against the leg  (crosstrack, the leg's direction)
 *     -> the track to fly    the leg's direction, turned towards the leg by more
 *                            the farther off it the aircraft is, 45 degrees at most
 *     -> the heading to hold the heading that gives that track in the wind
 *     -> magnetic            by the simulator's own variation, since the heading
 *                            bug is magnetic in the simulator's model
 *
 * The track to fly aims at a point of the leg a distance ahead of the aircraft.
 * That distance is what the aircraft covers in three times what its heading
 * takes to settle on the bug, so that it comes onto the leg without swinging
 * through it, at any speed.
 *
 * A leg flown direct is first turned onto (tracker.ts): until the aircraft goes
 * straight at the waypoint, the track to fly is the direction of the waypoint.
 *
 * On an arc the leg's direction changes all the time, and the heading of an
 * aircraft that goes round trails its bug. So the direction taken is that of the
 * leg a little further on: as far as the aircraft goes in the time that its
 * heading is behind. It then banks as the arc asks for, and stays on it.
 *
 * In a holding pattern and a procedure turn some turns have a side that is part of
 * the procedure, and are half a circle or more. The command says so (`turn`), and
 * the bug is walked round by that side (coupling.ts).
 *
 * A heading that the pilot has typed is flown as it is, in the place of the leg:
 * nothing is worked out for it but the side to turn by. And an aircraft that is to
 * fly beside its leg is steered as if the leg were as far to the side.
 *
 * The unit works a heading out whenever it can, coupled or not. When it cannot,
 * it says why (`fault`), and SYSTEM MESSAGES has `STRG INVALID`: no word of the
 * aircraft, no leg, an aircraft that does not fly, no airspeed to reckon the
 * wind with, or more than 125 nautical miles from the leg. That far away a typed
 * heading is not flown either: it is taken back.
 *
 * Nothing here moves the heading bug. coupling.ts does.
 */

import { turnAngle, wrap360 } from '../geo/course.ts';
import type { LegState, Path, TurnSide } from '../geo/path.ts';
import { courseAhead, pathState, sideSign } from '../geo/path.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';
import type { LegTracker } from './tracker.ts';
import { isAirborne } from './tracker.ts';
import type { TurnProfile } from './turn.ts';
import { lookAheadNm, trailSeconds } from './turn.ts';
import type { HeadingVector } from './vector.ts';
import { trackOf } from './vector.ts';
import type { Air, Motion } from './wind.ts';
import { headingForTrack, WindEstimate } from './wind.ts';

const RAD = Math.PI / 180;

/** What the steering is told of the aircraft with each sample. A sample of a simulator link has all of it. */
export interface AircraftState extends Motion {
  lat: number;
  lon: number;
  /** Degrees magnetic, by the simulator's own variation: the heading bug is magnetic in the simulator's model. */
  headingMag: number;
  onGround: boolean | null;
  paused: boolean;
}

/**
 * Why the unit works out no heading: nothing is heard of the aircraft; there is no leg; the aircraft
 * is not flying; it has no speed through the air to reckon with; or it is too far from the leg.
 */
export type SteeringFault = 'no-nav' | 'no-leg' | 'not-flying' | 'no-airspeed' | 'cross-track';

export type SteeringMode = 'join' | 'track' | 'heading';

export interface SteeringCommand {
  /** `join`: turning towards the waypoint of a leg flown direct. `track`: along the leg. `heading`: the heading that the pilot has typed. */
  mode: SteeringMode;
  /** The track the unit wants over the ground, degrees true. */
  trackTrue: number;
  /** The heading that gives it in the wind, degrees true and degrees magnetic. */
  headingTrue: number;
  headingMag: number;
  /** False where the wind is too strong for the aircraft to hold the track. */
  held: boolean;
  /** The side the aircraft is to turn by, also where that is the longer way round. Null: the shorter. */
  turn: TurnSide | null;
  /** How far round it still has to go by that side, in degrees, where that is counted. Left out: as far as from where it points to the heading. */
  leftDeg?: number;
}

/** Farther from the leg than this, in nautical miles, there is no steering. */
export const CROSS_TRACK_LIMIT_NM = 125;
/** The aircraft comes back to the leg at no more than this angle to it, in degrees. */
export const INTERCEPT_LIMIT_DEG = 45;
/**
 * The track to fly, degrees true, for where the aircraft is on a leg. While the aircraft turns onto a
 * leg flown direct, and on a leg of no length, that is straight at the waypoint (the track it has, at
 * the waypoint itself). `aheadTrue`: the direction of the leg to go by, where that is not its direction
 * abeam the aircraft. `limitDeg`: the steepest that the aircraft comes back to it.
 */
export function trackCommand(state: LegState, joining: boolean, groundSpeedKt: number, tasKt: number, presentTrackTrue: number, profile: TurnProfile, aheadTrue: number | null = state.courseTrue, limitDeg: number = INTERCEPT_LIMIT_DEG): number {
  if (joining || aheadTrue === null || state.crossTrackNm === null) return state.bearingTrue ?? presentTrackTrue;
  const intercept = Math.atan(state.crossTrackNm / lookAheadNm(groundSpeedKt, tasKt, profile)) / RAD;
  return wrap360(aheadTrue - Math.min(limitDeg, Math.max(-limitDeg, intercept)));
}

/**
 * How much farther along its leg an aircraft beside it comes in the time in which it covers a mile. On an arc one that is nearer to
 * the middle goes round faster.
 */
function gainBeside(path: Path, besideNm: number): number {
  if (path.kind === 'track' || besideNm === 0) return 1;
  return path.radiusNm / Math.max(path.radiusNm / 10, path.radiusNm - sideSign(path.turn) * besideNm);
}

/** An aircraft that is farther from where it last was than this, and than its speed explains several times over, has been put somewhere else. */
const JUMP_NM = 0.5;
const JUMP_FACTOR = 4;
/** The wind is brought into line over no more than this many seconds at a time, however long nothing was heard. */
const MAX_STEP_SECONDS = 1;

export class Steering {
  /** The wind the aircraft flies in, as the unit has it. */
  readonly wind = new WindEstimate();

  private readonly tracker: LegTracker;
  private output: SteeringCommand | null = null;
  private why: SteeringFault | null = 'no-nav';
  private last: { at: number; position: Position } | null = null;
  private moved = false;
  private limit = INTERCEPT_LIMIT_DEG;

  constructor(tracker: LegTracker) {
    this.tracker = tracker;
  }

  /** The heading to hold now. Null while the unit works none out; `fault` then says why. */
  get command(): SteeringCommand | null {
    return this.output;
  }

  get fault(): SteeringFault | null {
    return this.why;
  }

  /** The air the aircraft flies in. Null while it does not move through it fast enough to tell. */
  get air(): Air | null {
    return this.wind.air;
  }

  /** The steepest that the aircraft comes back to a leg from now on, in degrees: less on an approach than elsewhere (approach.ts). */
  useInterceptLimit(degrees: number): void {
    this.limit = degrees;
  }

  /** True, once, after the aircraft was put somewhere else: what was made of its motion before does not hold. */
  takeJump(): boolean {
    const moved = this.moved;
    this.moved = false;
    return moved;
  }

  /** Another aircraft, or the unit switched on: nothing is known. */
  reset(): void {
    this.wind.reset();
    this.output = null;
    this.why = 'no-nav';
    this.last = null;
    this.moved = false;
  }

  /** Nothing is heard of the aircraft: no heading can be worked out. The wind is kept for when it is heard of again. */
  silent(): void {
    this.output = null;
    this.why = 'no-nav';
  }

  /**
   * A sample of the aircraft has arrived, at this time on the host's clock in milliseconds. Before
   * the leg is looked at: the wind is brought up to date, for the turn to the next leg is reckoned
   * with it.
   */
  observe(sample: AircraftState, now: number): void {
    const position = { lat: sample.lat, lon: sample.lon };
    const gap = this.last === null ? 0 : Math.max(0, (now - this.last.at) / 1000);
    if (this.last !== null && distanceNm(this.last.position, position) > JUMP_NM + (sample.groundSpeedKt * gap * JUMP_FACTOR) / 3600) {
      this.wind.reset();
      this.moved = true;
    }
    this.last = { at: now, position };
    // In a pause the aircraft shows nothing of the wind.
    if (!sample.paused) this.wind.update(sample, Math.min(gap, MAX_STEP_SECONDS), isAirborne(sample.onGround, sample.groundSpeedKt));
  }

  /** No heading, and why. */
  private none(why: SteeringFault): void {
    this.output = null;
    this.why = why;
  }

  /** The heading for the leg as it is now. After the leg has been looked at. */
  steer(sample: AircraftState): void {
    const { flown, vector, turnProfile: profile } = this.tracker;
    if (flown === null && vector === null) return this.none('no-leg');
    if (!this.tracker.flying) return this.none('not-flying');
    const air = this.wind.air;
    const state = flown === null ? null : pathState(flown.path, { lat: sample.lat, lon: sample.lon });
    if (state !== null && state.crossTrackNm !== null && Math.abs(state.crossTrackNm) > CROSS_TRACK_LIMIT_NM) {
      this.tracker.leaveHeading();
      return this.none('cross-track');
    }
    if (vector !== null) return this.hold(vector, sample, air);
    if (flown === null || state === null) return this.none('no-leg');
    if (air === null) return this.none('no-airspeed');
    // Beside the leg: as if that were where the leg is.
    const besideNm = this.tracker.maneuver === null ? (this.tracker.leg?.besideNm ?? 0) : 0;
    const from = state.crossTrackNm === null ? state : { ...state, crossTrackNm: state.crossTrackNm - besideNm };
    const ahead = courseAhead(flown.path, state, ((sample.groundSpeedKt * trailSeconds(air.tasKt, profile)) / 3600) * gainBeside(flown.path, besideNm));
    const trackTrue = trackCommand(from, flown.joining, sample.groundSpeedKt, air.tasKt, sample.trackTrue, profile, ahead, this.limit);
    const crabbed = headingForTrack(trackTrue, air);
    this.output = {
      mode: flown.joining ? 'join' : 'track',
      trackTrue,
      headingTrue: crabbed.headingTrue,
      // Magnetic by the simulator's own variation: its true heading less its magnetic one.
      headingMag: wrap360(crabbed.headingTrue - turnAngle(sample.headingMag, sample.headingTrue)),
      held: crabbed.held,
      turn: flown.turn,
    };
    this.why = null;
  }

  /** The heading that the pilot has typed. Where it leads over the ground is known only where the wind is. */
  private hold(vector: HeadingVector, sample: AircraftState, air: Air | null): void {
    const headingTrue = wrap360(vector.headingMag + turnAngle(sample.headingMag, sample.headingTrue));
    const leftDeg = this.tracker.turnLeftDeg;
    this.output = {
      mode: 'heading',
      trackTrue: air === null ? headingTrue : trackOf(headingTrue, air),
      headingTrue,
      headingMag: vector.headingMag,
      held: true,
      turn: vector.turn,
      ...(leftDeg === null ? {} : { leftDeg }),
    };
    this.why = null;
  }
}
