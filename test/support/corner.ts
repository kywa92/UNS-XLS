/**
 * Flights for the tests of the steering: an aircraft on a leg that leads to a
 * waypoint and on from it at an angle, steered by the unit, with what there is
 * to measure of how it follows the two legs.
 *
 * Where the aircraft is against a leg is worked out here by the tracker,
 * which has its own tests against geometry worked
 * out by hand (test/guidance.test.ts).
 */

import type { Cdu } from '../../src/core/cdu/cdu.ts';
import { planWaypoint } from '../../src/core/fpl/plans.ts';
import { advance, bearingTrue, turnAngle, wrap360 } from '../../src/core/geo/course.ts';
import type { Position } from '../../src/core/geo/position.ts';
import { distanceNm } from '../../src/core/geo/position.ts';
import type { WaypointRecord } from '../../src/core/navdb/types.ts';
import type { FlightModelOptions } from '../../src/core/sim/flight-model.ts';
import { FlightModel } from '../../src/core/sim/flight-model.ts';
import type { LoopOptions } from './steered.ts';
import { SteeredFlight } from './steered.ts';
import { poweredUnit } from './unit.ts';

const RAD = Math.PI / 180;

/** The waypoint the two legs meet at: somewhere over Texas, away from the poles and the date line. */
export const MEET: Position = { lat: 35, lon: -100 };

export function fix(ident: string, position: Position): WaypointRecord {
  return { ident, kind: 'fix', region: 'USA', position: { lat: position.lat, lon: position.lon } };
}

/**
 * The heading that holds a track in a wind, by the wind triangle as a pilot works it on paper:
 * the sine of the correction is the crosswind over the true airspeed.
 */
export function crabbedHeading(trackTrue: number, tasKt: number, windFromTrue: number, windKt: number): number {
  const crosswind = windKt * Math.sin((windFromTrue - trackTrue) * RAD);
  return wrap360(trackTrue + Math.asin(crosswind / tasKt) / RAD);
}

export interface CornerOptions {
  tasKt: number;
  /** The change of course at the waypoint in degrees, to the right if positive. */
  turnDeg: number;
  /** The way the first leg leads, degrees true. */
  courseTrue?: number;
  windFromTrue?: number;
  windKt?: number;
  /** How far before the waypoint the aircraft begins, and how long the two legs are, in nautical miles. */
  beforeNm?: number;
  firstNm?: number;
  secondNm?: number;
  /** How far to the right of the first leg the aircraft begins (to its left if negative). */
  offNm?: number;
  /** The heading it begins on, degrees true. Left out: the heading that holds the first leg in the wind. */
  headingTrue?: number;
  /** What the aircraft is otherwise than the ordinary one. */
  model?: FlightModelOptions;
  loop?: LoopOptions;
  /** False to leave the unit uncoupled. */
  steer?: boolean;
}

export interface Corner {
  flight: SteeredFlight;
  cdu: Cdu;
  model: FlightModel;
  /** The three waypoints: where the first leg comes from, where the legs meet, and where the second leads. */
  from: WaypointRecord;
  meet: WaypointRecord;
  to: WaypointRecord;
  /** The way the first leg arrives at the waypoint and the way the second leaves it, degrees true. */
  arrivingTrue: number;
  leavingTrue: number;
  /** Nautical miles to the right of the leg being flown, now. */
  crossTrack(): number;
  /** The waypoint being flown to. */
  toIdent(): string;
}

/** A unit with a plan of two legs, the first of them being flown, and an aircraft in the air on it. */
export function corner(options: CornerOptions): Corner {
  const course = options.courseTrue ?? 40;
  const start = advance(MEET, wrap360(course + 180), options.firstNm ?? 40);
  const arrivingTrue = wrap360(bearingTrue(MEET, start) + 180);
  const leavingTrue = wrap360(arrivingTrue + options.turnDeg);
  const from = fix('AAA', start);
  const meet = fix('BBB', MEET);
  const to = fix('CCC', advance(MEET, leavingTrue, options.secondNm ?? 60));

  const windFromTrue = options.windFromTrue ?? 0;
  const windKt = options.windKt ?? 0;
  const before = advance(MEET, wrap360(arrivingTrue + 180), options.beforeNm ?? 15);
  const courseThere = wrap360(bearingTrue(before, MEET));
  const position = options.offNm ? advance(before, wrap360(courseThere + 90), options.offNm) : before;
  const model = new FlightModel({
    position,
    headingTrue: options.headingTrue ?? crabbedHeading(courseThere, options.tasKt, windFromTrue, windKt),
    tasKt: options.tasKt,
    windFromTrue,
    windKt,
    variationEast: 10,
    bugStepDeg: options.loop?.bug === 'whole-degrees' ? 1 : 0,
    ...options.model,
  });

  const unit = poweredUnit();
  const { cdu } = unit;
  cdu.system.plans.replace('active', [from, meet, to].map(planWaypoint));
  const flight = new SteeredFlight(unit, model, options.loop);
  cdu.system.flyLeg(planWaypoint(from), planWaypoint(meet));
  if (options.steer !== false) cdu.setSteering(true);
  return {
    flight, cdu, model, from, meet, to, arrivingTrue, leavingTrue,
    crossTrack: () => cdu.system.tracker.state(model.position)?.crossTrackNm ?? Number.NaN,
    toIdent: () => cdu.system.tracker.leg?.to.ident ?? '',
  };
}

export interface CornerFlown {
  /** The farthest the aircraft was from the first leg, in nautical miles. */
  firstLegNm: number;
  /** How far before the waypoint the leg changed. */
  leadNm: number;
  /** How far the aircraft swung out beyond the second leg, on the outside of the turn. */
  overshootNm: number;
  /** Seconds from the leg change until the aircraft was within a tenth of a mile of the second leg for good. */
  settledSeconds: number;
  /** The farthest it was from the second leg in the last minute flown. */
  lastMinuteNm: number;
  /** The greatest bank on the way. */
  bankDeg: number;
  /** How many times the unit moved the bug. */
  commands: number;
}

/** Fly a corner: up to the waypoint, round it, and on for the given seconds after the leg change. */
export function flyCorner(c: Corner, afterSeconds: number): CornerFlown {
  const side = turnAngle(c.arrivingTrue, c.leavingTrue) < 0 ? -1 : 1;
  const flown: CornerFlown = { firstLegNm: 0, leadNm: Number.NaN, overshootNm: 0, settledSeconds: 0, lastMinuteNm: 0, bankDeg: 0, commands: 0 };
  let changedAt: number | null = null;
  let seconds = 0;
  const look = (): void => {
    const off = c.crossTrack();
    flown.bankDeg = Math.max(flown.bankDeg, Math.abs(c.model.bankDeg));
    if (c.toIdent() === 'BBB') {
      flown.firstLegNm = Math.max(flown.firstLegNm, Math.abs(off));
      return;
    }
    if (changedAt === null) {
      changedAt = seconds;
      // How far from the waypoint the aircraft was when the leg changed.
      flown.leadNm = distanceNm(c.model.position, MEET);
    }
    // A right turn begins to the right of the new leg and swings out to its left.
    flown.overshootNm = Math.max(flown.overshootNm, -off * side);
    if (Math.abs(off) > 0.1) flown.settledSeconds = seconds - changedAt;
    if (seconds - changedAt > afterSeconds - 60) flown.lastMinuteNm = Math.max(flown.lastMinuteNm, Math.abs(off));
  };
  for (; changedAt === null && seconds < 3600; seconds += 1) c.flight.fly(1, look);
  const until = seconds + afterSeconds;
  for (; seconds < until; seconds += 1) c.flight.fly(1, look);
  flown.commands = c.flight.commands.length;
  return flown;
}
