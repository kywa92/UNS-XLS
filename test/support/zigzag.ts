/**
 * A flight of several right-angle turns, one after the other, to the right and to the left: for what the unit learns of an
 * aircraft in one turn and does with it in the next.
 *
 * The aircraft begins on the first leg, along it. Before the unit steers it, the pilot may turn it with the heading bug, as
 * pilots do after a takeoff.
 */

import type { Cdu } from '../../src/core/cdu/cdu.ts';
import { planWaypoint } from '../../src/core/fpl/plans.ts';
import { advance, bearingTrue, turnAngle, wrap360 } from '../../src/core/geo/course.ts';
import type { FlightModelOptions } from '../../src/core/sim/flight-model.ts';
import { FlightModel } from '../../src/core/sim/flight-model.ts';
import { crabbedHeading, fix, MEET } from './corner.ts';
import type { LoopOptions } from './steered.ts';
import { SteeredFlight } from './steered.ts';
import { poweredUnit } from './unit.ts';

export interface ZigzagOptions {
  tasKt: number;
  /** How many turns: the first to the right, the second to the left, and so on. Default 3. */
  turns?: number;
  /** Degrees of each turn. Default 90. */
  turnDeg?: number;
  /** The length of each leg in nautical miles. Default: eight minutes of flight. */
  legNm?: number;
  windFromTrue?: number;
  windKt?: number;
  /** What the aircraft is otherwise than the ordinary one. */
  model?: FlightModelOptions;
  loop?: LoopOptions;
  /** The pilot turns the bug sixty degrees to the left and back again before the unit is told to steer. */
  pilotTurnsFirst?: boolean;
  /** How far to the right of the first leg the aircraft begins. */
  offNm?: number;
}

export interface Zigzag {
  cdu: Cdu;
  model: FlightModel;
  flight: SteeredFlight;
  /** Fly on by a second, and look where the aircraft is. False once the last leg has been flown for as long as it takes to settle on it. */
  second(): boolean;
  /** How far the aircraft swung out beyond the new leg in each turn so far, in nautical miles. */
  readonly beyondNm: readonly number[];
  /** The farthest it was from a leg in the last third of it, after the first turn. */
  readonly lateNm: number;
}

export function zigzag(options: ZigzagOptions): Zigzag {
  const { tasKt } = options;
  const turns = options.turns ?? 3;
  const turnDeg = options.turnDeg ?? 90;
  const legNm = options.legNm ?? (tasKt * 8) / 60;
  const windFromTrue = options.windFromTrue ?? 0;
  const windKt = options.windKt ?? 0;
  const places = [MEET];
  let course = 40;
  for (let leg = 0; leg <= turns; leg++) {
    places.push(advance(places.at(-1) ?? MEET, course, legNm));
    course = wrap360(course + (leg % 2 === 0 ? turnDeg : -turnDeg));
  }
  const fixes = places.map((place, i) => fix(`W${i}`, place));
  const heading = crabbedHeading(40, tasKt, windFromTrue, windKt);
  const along = advance(MEET, 40, legNm * (options.pilotTurnsFirst ? 0.05 : 0.4));
  const model = new FlightModel({
    position: options.offNm ? advance(along, 130, options.offNm) : along,
    headingTrue: heading, tasKt, windFromTrue, windKt, variationEast: 10,
    bugStepDeg: options.loop?.bug === 'whole-degrees' ? 1 : 0,
    ...options.model,
  });
  const unit = poweredUnit();
  const { system } = unit.cdu;
  system.plans.replace('active', fixes.map(planWaypoint));
  const flight = new SteeredFlight(unit, model, options.loop);
  const [first, second] = fixes;
  if (first === undefined || second === undefined) throw new Error('a flight has two waypoints at the least');
  system.flyLeg(planWaypoint(first), planWaypoint(second));
  if (options.pilotTurnsFirst) {
    for (const left of [60, 0]) {
      model.setHeadingBug(wrap360(heading - model.variationEast - left));
      flight.fly(tasKt > 400 ? 100 : 50);
    }
  }
  unit.cdu.setSteering(true);

  const beyondNm: number[] = [];
  let lateNm = 0;
  let to = system.tracker.leg?.to.ident ?? '';
  let side = 0;
  let since = 0;
  const legSeconds = (legNm / tasKt) * 3600;
  return {
    cdu: unit.cdu,
    model,
    flight,
    beyondNm,
    get lateNm() {
      return lateNm;
    },
    second() {
      flight.fly(1);
      since += 1;
      const leg = system.tracker.leg;
      if (leg !== null && leg.to.ident !== to) {
        to = leg.to.ident;
        since = 0;
        // A right turn begins to the right of the new leg and swings out to its left.
        const [before, start, end] = [fixes[leg.toIndex - 2], fixes[leg.toIndex - 1], fixes[leg.toIndex]];
        if (before !== undefined && start !== undefined && end !== undefined) {
          side = turnAngle(wrap360(bearingTrue(start.position, before.position) + 180), bearingTrue(start.position, end.position)) < 0 ? -1 : 1;
          beyondNm.push(0);
        }
      }
      const off = system.tracker.state(model.position)?.crossTrackNm ?? 0;
      if (beyondNm.length > 0) beyondNm[beyondNm.length - 1] = Math.max(beyondNm.at(-1) ?? 0, -off * side);
      if (beyondNm.length > 0 && since > (legSeconds * 2) / 3) lateNm = Math.max(lateNm, Math.abs(off));
      return beyondNm.length < turns || since < legSeconds * 0.9;
    },
  };
}

/** Fly a zigzag to its end. */
export function flyZigzag(options: ZigzagOptions): Zigzag {
  const flown = zigzag(options);
  for (let s = 0; s < 40_000 && flown.second(); s++);
  return flown;
}
