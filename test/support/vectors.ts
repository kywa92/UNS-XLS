/**
 * A unit for the tests of headings: on the leg from CAP to LFK, which
 * leads on 197, with IAH behind it on 230, and an aircraft beside the leg that it steers.
 */

import type { Cdu } from '../../src/core/cdu/cdu.ts';
import { planWaypoint } from '../../src/core/fpl/plans.ts';
import { advance } from '../../src/core/geo/course.ts';
import type { Position } from '../../src/core/geo/position.ts';
import type { WaypointRecord } from '../../src/core/navdb/types.ts';
import { MemoryNavSource } from '../../src/core/navdb/types.ts';
import { FlightModel } from '../../src/core/sim/flight-model.ts';
import { fix } from './corner.ts';
import { SteeredFlight } from './steered.ts';
import { poweredUnit } from './unit.ts';

export const VAR = 5;
export const CAP = fix('CAP', { lat: 34, lon: -95 });
export const LFK = { ...fix('LFK', advance(CAP.position, 197 + VAR, 60)), variation: VAR };
export const IAH = { ...fix('IAH', advance(LFK.position, 230 + VAR, 70)), variation: VAR };
export const LCH = fix('LCH', advance(LFK.position, 120, 80));

export interface Start {
  offNm?: number;
  alongNm?: number;
  headingMag?: number;
  waypoints?: readonly WaypointRecord[];
  tasKt?: number;
}

/** A unit on the leg from CAP to LFK, which leads on 197, with IAH behind it, that steers an aircraft beside the leg. */
export function start({ offNm = 6, alongNm = 15, headingMag = 197, waypoints = [CAP, LFK, IAH], tasKt = 220 }: Start = {}): { cdu: Cdu; model: FlightModel; flight: SteeredFlight; beside(): number } {
  const unit = poweredUnit({ nav: new MemoryNavSource([CAP, LFK, IAH, LCH, ...waypoints]) });
  const { cdu } = unit;
  cdu.system.initialized = true;
  cdu.system.plans.replace('active', waypoints.map(planWaypoint));
  const model = new FlightModel({ position: advance(advance(CAP.position, 197 + VAR, alongNm), 287 + VAR, offNm), tasKt, altitudeFt: 9000, headingTrue: headingMag + VAR, variationEast: VAR });
  const flight = new SteeredFlight(unit, model);
  if (waypoints.length > 1) cdu.system.flyLeg(planWaypoint(waypoints[0] as WaypointRecord), planWaypoint(waypoints[1] as WaypointRecord));
  cdu.setSteering(true);
  flight.fly(0.1);
  return { cdu, model, flight, beside: () => cdu.system.tracker.state(cdu.system.position as Position)?.crossTrackNm ?? Number.NaN };
}
