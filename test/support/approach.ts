/**
 * Flights along an approach, for tests: a unit with the approach in its active plan, an aircraft that comes to its first waypoint,
 * and what there is to measure of how it follows the way that is published.
 */

import type { Cdu } from '../../src/core/cdu/cdu.ts';
import type { PlanWaypoint } from '../../src/core/fpl/plans.ts';
import type { ProcedureOption } from '../../src/core/fpl/procedures.ts';
import { planProcedure, procedureOptions, procedureWaypoints } from '../../src/core/fpl/procedures.ts';
import { advance, bearingTrue } from '../../src/core/geo/course.ts';
import type { ApproachPhase } from '../../src/core/guidance/approach.ts';
import type { NavSource } from '../../src/core/navdb/types.ts';
import type { FlightModelOptions } from '../../src/core/sim/flight-model.ts';
import { FlightModel } from '../../src/core/sim/flight-model.ts';
import { crabbedHeading } from './corner.ts';
import type { LoopOptions } from './steered.ts';
import { SteeredFlight } from './steered.ts';
import type { TestUnit } from './unit.ts';
import { poweredUnit } from './unit.ts';

export interface ApproachOptions {
  nav: NavSource;
  airport: string;
  /** What the unit calls the approach, and the transition and the runway that say which. */
  name: string;
  transition: string | null;
  runway?: string | null;
  tasKt: number;
  windFromTrue?: number;
  windKt?: number;
  /** The direction from the first waypoint in which the aircraft begins, degrees true, and how far away. */
  from: number;
  awayNm?: number;
  model?: FlightModelOptions;
  loop?: LoopOptions;
}

export interface OnApproach {
  unit: TestUnit;
  cdu: Cdu;
  model: FlightModel;
  flight: SteeredFlight;
  waypoints: readonly PlanWaypoint[];
}

export function choice(nav: NavSource, airport: string, name: string, transition: string | null, runway?: string | null): ProcedureOption {
  const option = procedureOptions(nav, airport, 'approach').find((one) => one.name === name && one.transition === transition && (runway === undefined || one.runway === runway));
  if (option === undefined) throw new Error(`no approach ${name} by ${transition} at ${airport}`);
  return option;
}

/** A unit that is on its way direct to the first waypoint of an approach, and steers. */
export function onApproach({ nav, airport, name, transition, runway, tasKt, windFromTrue = 0, windKt = 0, from, awayNm = 8, model: more = {}, loop = {} }: ApproachOptions): OnApproach {
  const option = choice(nav, airport, name, transition, runway);
  const made = planProcedure(nav, airport, option, procedureWaypoints(nav, airport, option) ?? []);
  const unit = poweredUnit({ nav });
  const { cdu } = unit;
  cdu.system.initialized = true;
  cdu.system.plans.setProcedure('active', 'approach', made.record, made.waypoints);
  const waypoints = cdu.system.plans.waypoints('active');
  const first = waypoints[0] as PlanWaypoint;
  const start = advance(first.position, from, awayNm);
  const model = new FlightModel({
    position: start, tasKt, windFromTrue, windKt, altitudeFt: 9000,
    headingTrue: crabbedHeading(bearingTrue(start, first.position), tasKt, windFromTrue, windKt),
    variationEast: nav.find(airport, null).find((found) => found.kind === 'airport')?.variation ?? 0,
    bugStepDeg: loop.bug === 'whole-degrees' ? 1 : 0,
    ...more,
  });
  const flight = new SteeredFlight(unit, model, loop);
  cdu.system.directToPlan(0);
  cdu.setSteering(true);
  return { unit, cdu, model, flight, waypoints };
}

/** One stretch of the approach as it was flown: a leg, or what was flown at one of its waypoints. */
export interface Stretch {
  /** `D259J>DILLY arc`, `DRK>DRK procedure-turn`, `HOLDD hold`. */
  what: string;
  seconds: number;
  /** The farthest from the way in all, and once a minute has gone by. Not while the aircraft turns towards a place, or by a set side. */
  worstNm: number;
  settledNm: number;
}

export interface ApproachFlown extends OnApproach {
  stretches: Stretch[];
  /** The aircraft came to the missed approach point. */
  arrived: boolean;
  /** How far beside the final approach course it was there. */
  besideNm: number;
  /** The states of the approach, in the order they came. */
  phases: Array<ApproachPhase | null>;
  /** The farthest from the way while the scale was the approach's, and while it was the terminal one, both once a turn onto a leg was made. */
  onApproachScaleNm: number;
}

/** Fly the approach to its missed approach point. `each` is called every half second. */
export function flyApproach(options: ApproachOptions, each?: (made: OnApproach) => void): ApproachFlown {
  const made = onApproach(options);
  const { cdu, model, flight, waypoints } = made;
  const { tracker } = cdu.system;
  const end = waypoints.findIndex((waypoint) => waypoint.role === 'MAP');
  const stretches: Stretch[] = [];
  const phases: ApproachFlown['phases'] = [];
  let onApproachScaleNm = 0;
  let besideNm = Number.NaN;
  let arrived = false;
  for (let t = 0; t < 7200 && !arrived; t += 0.5) {
    flight.fly(0.5);
    each?.(made);
    const { leg, maneuver, flown } = tracker;
    if (leg === null || flown === null) break;
    const state = tracker.state(model.position);
    const what = maneuver?.kind === 'hold' ? `${leg.to.ident} hold` : `${leg.from?.ident ?? 'direct'}>${leg.to.ident}${maneuver !== null ? ` ${maneuver.kind}` : leg.path.kind === 'arc' ? ' arc' : ''}`;
    let stretch = stretches.at(-1);
    if (stretch === undefined || stretch.what !== what) {
      stretch = { what, seconds: 0, worstNm: 0, settledNm: 0 };
      stretches.push(stretch);
    }
    stretch.seconds += 0.5;
    const off = Math.abs(state?.crossTrackNm ?? 0);
    if (!flown.joining && flown.turn === null) {
      stretch.worstNm = Math.max(stretch.worstNm, off);
      if (stretch.seconds > 60) stretch.settledNm = Math.max(stretch.settledNm, off);
      if (cdu.system.scale === 'APRCH') onApproachScaleNm = Math.max(onApproachScaleNm, off);
    }
    if (phases.at(-1) !== cdu.system.approach || phases.length === 0) phases.push(cdu.system.approach);
    if (leg.toIndex === end && maneuver === null && (state?.alongToGoNm ?? 1) <= 0) {
      arrived = true;
      besideNm = off;
    }
  }
  return { ...made, stretches, arrived, besideNm, phases, onApproachScaleNm };
}
