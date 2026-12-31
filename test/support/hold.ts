/**
 * Flights in a holding pattern, for tests: a unit with a hold at a waypoint, an aircraft that comes to it from any side, and
 * what there is to measure of how the pattern is flown.
 */

import type { Cdu } from '../../src/core/cdu/cdu.ts';
import { planWaypoint } from '../../src/core/fpl/plans.ts';
import type { HoldingPattern } from '../../src/core/fpl/shapes.ts';
import { advance, bearingTrue, turnAngle } from '../../src/core/geo/course.ts';
import type { TurnSide } from '../../src/core/geo/path.ts';
import { distanceNm } from '../../src/core/geo/position.ts';
import type { HoldEntry } from '../../src/core/guidance/holding.ts';
import type { FlightModelOptions } from '../../src/core/sim/flight-model.ts';
import { FlightModel } from '../../src/core/sim/flight-model.ts';
import { crabbedHeading, fix } from './corner.ts';
import type { LoopOptions } from './steered.ts';
import { SteeredFlight } from './steered.ts';
import type { TestUnit } from './unit.ts';
import { poweredUnit } from './unit.ts';

const RAD = Math.PI / 180;
export const HOLD_AT = fix('HHH', { lat: 40, lon: -100 });

export function hold(inboundTrue: number, turn: TurnSide = 'R', more: Partial<HoldingPattern> = {}): HoldingPattern {
  return { inboundTrue, variation: 0, turn, minutes: 1, distanceNm: null, exit: 'MANUAL', pilot: true, ...more };
}

export interface HoldOptions {
  tasKt: number;
  windFromTrue?: number;
  windKt?: number;
  pattern: HoldingPattern;
  /** The direction from the waypoint in which the aircraft begins: it comes from there. */
  from: number;
  /** How far away it begins. */
  awayNm?: number;
  model?: FlightModelOptions;
  loop?: LoopOptions;
}

export interface InHold {
  unit: TestUnit;
  cdu: Cdu;
  model: FlightModel;
  flight: SteeredFlight;
}

/** A unit that flies direct to a waypoint with a hold, and has sixty miles more of its plan behind it, on the inbound course. */
export function comingToHold({ tasKt, windFromTrue = 0, windKt = 0, pattern, from, awayNm = 6, model: more = {}, loop = {} }: HoldOptions): InHold {
  const next = fix('NNN', advance(HOLD_AT.position, pattern.inboundTrue, 60));
  const unit = poweredUnit();
  const { cdu } = unit;
  cdu.system.plans.replace('active', [HOLD_AT, next].map(planWaypoint));
  cdu.system.setHold('active', 0, pattern);
  const start = advance(HOLD_AT.position, from, awayNm);
  const model = new FlightModel({
    position: start, tasKt, windFromTrue, windKt, altitudeFt: 9000,
    headingTrue: crabbedHeading(bearingTrue(start, HOLD_AT.position), tasKt, windFromTrue, windKt),
    bugStepDeg: loop.bug === 'whole-degrees' ? 1 : 0,
    ...more,
  });
  const flight = new SteeredFlight(unit, model, loop);
  cdu.system.directTo(planWaypoint(HOLD_AT));
  cdu.setSteering(true);
  return { unit, cdu, model, flight };
}

export interface HoldFlown {
  entry: HoldEntry;
  /** Seconds from each time over the waypoint to the next. */
  laps: number[];
  /** Seconds that the aircraft was on the inbound course before each time over it. NaN where it was not. */
  onCourse: number[];
  /** How far to the holding side of the waypoint it passed each time, in nautical miles. */
  besideNm: number[];
  /** From the first time in on: the farthest to the holding side, to the other, out along the inbound course, and beyond the waypoint. */
  holdingSideNm: number;
  otherSideNm: number;
  outNm: number;
  beyondNm: number;
  /** Degrees turned by the other side than the pattern's once in it. */
  wrongWayDeg: number;
}

/** Fly to the waypoint and round the pattern so many times. */
export function flyHold(options: HoldOptions, times: number): HoldFlown & InHold {
  const made = comingToHold(options);
  const { cdu, model, flight } = made;
  const { inboundTrue, turn } = options.pattern;
  const side = turn === 'R' ? 1 : -1;
  const tracker = cdu.system.tracker;
  const flown: HoldFlown = { entry: 'direct', laps: [], onCourse: [], besideNm: [], holdingSideNm: 0, otherSideNm: 0, outNm: 0, beyondNm: 0, wrongWayDeg: 0 };
  let crossedAt: number | null = null;
  let onCourseAt: number | null = null;
  let phase = '';
  let nose = model.headingTrue;
  for (let t = 0; t < 7200 && flown.laps.length < times; t += 0.5) {
    flight.fly(0.5);
    const turned = side * turnAngle(nose, model.headingTrue);
    nose = model.headingTrue;
    const { holding } = tracker;
    if (holding === null) {
      if (crossedAt !== null) break;
      continue;
    }
    if (crossedAt === null) {
      flown.entry = holding.entry;
      crossedAt = t;
    }
    const nm = distanceNm(HOLD_AT.position, model.position);
    const angle = (bearingTrue(HOLD_AT.position, model.position) - inboundTrue) * RAD;
    const beside = side * nm * Math.sin(angle);
    const ahead = nm * Math.cos(angle);
    if (holding.established) {
      flown.holdingSideNm = Math.max(flown.holdingSideNm, beside);
      flown.otherSideNm = Math.max(flown.otherSideNm, -beside);
      flown.outNm = Math.max(flown.outNm, -ahead);
      flown.beyondNm = Math.max(flown.beyondNm, ahead);
      if (turned < -0.2) flown.wrongWayDeg -= turned;
    }
    if (holding.phase === 'inbound' && onCourseAt === null && Math.abs(beside) < 0.1 && Math.abs(turnAngle(model.sample().trackTrue, inboundTrue)) < 5) onCourseAt = t;
    if (phase === 'inbound' && holding.phase === 'outbound') {
      flown.laps.push(t - crossedAt);
      flown.onCourse.push(onCourseAt === null ? Number.NaN : t - onCourseAt);
      flown.besideNm.push(beside);
      crossedAt = t;
      onCourseAt = null;
    }
    phase = holding.phase;
  }
  return { ...flown, ...made };
}
