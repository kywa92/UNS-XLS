/**
 * The flights in the pictures of the user manual: moments of an approach and of a holding pattern that the unit flies by itself, with
 * the built-in aircraft. For tools/manual-screens.mjs (`data-flight`) and tools/manual-map.mjs.
 *
 *   arc    at KPRC, the approach by VOR to runway 12, from D259J round the ten-mile arc to DILLY
 *   turn   the same approach from DRK, with its procedure turn
 *   hold   from KSNA to TRM and on to KDAL, with a holding pattern at TRM
 *   vector the same flight: turned off to the right by a controller on a heading of 120, and back to the leg on 040; or beside the leg
 *
 * A picture is of the same moment every time: the flights have a clock of their own.
 */

import type { Cdu } from '../../src/core/cdu/cdu.ts';
import { planWaypoint } from '../../src/core/fpl/plans.ts';
import { advance, bearingTrue } from '../../src/core/geo/course.ts';
import { FlightModel } from '../../src/core/sim/flight-model.ts';
import { approachNav } from '../fixtures/approach.ts';
import { fixtureNav } from '../fixtures/nav.ts';
import { onApproach } from './approach.ts';
import { crabbedHeading } from './corner.ts';
import { hold } from './hold.ts';
import { SteeredFlight } from './steered.ts';
import { poweredUnit } from './unit.ts';

interface Flying {
  cdu: Cdu;
  model: FlightModel;
  flight: SteeredFlight;
}

/** From KSNA to TRM, so many miles before it, with a pattern there or without. */
function toTrm(withHold: boolean, awayNm: number): Flying {
  const nav = fixtureNav();
  const near = { lat: 33.9, lon: -118 };
  const [from, at, next] = ['KSNA', 'TRM', 'KDAL'].map((ident) => nav.find(ident, near)[0]);
  if (from === undefined || at === undefined || next === undefined) throw new Error('the sample database has not all of KSNA, TRM and KDAL');
  const unit = poweredUnit({ nav });
  const { cdu } = unit;
  cdu.system.initialized = true;
  cdu.system.plans.replace('active', [from, at, next].map(planWaypoint));
  const course = bearingTrue(at.position, from.position);
  const start = advance(at.position, course, awayNm);
  if (withHold) cdu.system.setHold('active', 1, hold(bearingTrue(start, at.position), 'R', { variation: at.variation ?? null }));
  const model = new FlightModel({ position: start, tasKt: 180, windFromTrue: 200, windKt: 15, altitudeFt: 9000, variationEast: 12, headingTrue: crabbedHeading(bearingTrue(start, at.position), 180, 200, 15) });
  const flight = new SteeredFlight(unit, model);
  cdu.system.flyLeg(planWaypoint(from), planWaypoint(at));
  cdu.setSteering(true);
  flight.fly(5);
  return { cdu, model, flight };
}

/** The same flight, 45 miles before TRM and turned off its leg on a heading of 120. */
function turnedOff(): Flying {
  const flying = toTrm(false, 45);
  flying.cdu.system.flyHeading({ headingMag: 120, turn: null, mode: 'select' });
  return flying;
}

/** And told to come back to it on 040, from about seven miles to the right of it. */
function comingBack(): Flying {
  const flying = turnedOff();
  flying.flight.fly(240);
  flying.cdu.system.flyHeading({ headingMag: 40, turn: null, mode: 'intercept' });
  return flying;
}

/** So many miles beside its leg, as the pilot has asked. */
function besideLeg(nm: number): Flying {
  const flying = toTrm(false, 45);
  flying.cdu.system.flyBeside(nm);
  return flying;
}

function approach(transition: 'D259J' | 'DRK'): Flying {
  // The variation is the VOR's own here, as on a chart.
  return onApproach({ nav: approachNav(), airport: 'KPRC', name: 'VOR', transition, from: transition === 'DRK' ? 195 : 250, tasKt: 150, windFromTrue: 250, windKt: 12, model: { variationEast: 14 } });
}

const SCENES: Record<string, () => Flying & { until(tracker: Cdu['system']['tracker']): boolean; more?: number }> = {
  'arc:before': () => ({ ...approach('D259J'), until: (tracker) => tracker.alert }),
  'arc:on': () => ({ ...approach('D259J'), until: (tracker) => tracker.leg?.path.kind === 'arc', more: 60 }),
  'arc:end': () => ({ ...approach('D259J'), until: (tracker) => tracker.leg?.path.kind === 'arc' && tracker.alert }),
  'turn:before': () => ({ ...approach('DRK'), until: (tracker) => tracker.alert }),
  'turn:out': () => ({ ...approach('DRK'), until: (tracker) => tracker.turning !== null, more: 60 }),
  'turn:back': () => ({ ...approach('DRK'), until: (tracker) => tracker.turning?.phase === 'back', more: 30 }),
  'turn:inbound': () => ({ ...approach('DRK'), until: (tracker) => tracker.turning?.intercepted === true, more: 15 }),
  'turn:final': () => ({ ...approach('DRK'), until: (tracker) => tracker.leg?.to.role === 'MAP', more: 10 }),
  'hold:none': () => ({ ...toTrm(false, 12), until: () => true }),
  'hold:there': () => ({ ...toTrm(true, 12), until: () => true }),
  'hold:before': () => ({ ...toTrm(true, 8), until: (tracker) => tracker.alert }),
  'hold:in': () => ({ ...toTrm(true, 8), until: (tracker) => tracker.holding?.established === true, more: 75 }),
  'vector:leg': () => ({ ...toTrm(false, 45), until: () => true }),
  'vector:off': () => ({ ...turnedOff(), until: () => true, more: 240 }),
  'vector:back': () => ({ ...comingBack(), until: () => true, more: 60 }),
  'vector:met': () => ({ ...comingBack(), until: (tracker) => tracker.vector === null, more: 90 }),
  'vector:beside': () => ({ ...besideLeg(-5), until: () => true, more: 300 }),
};
export const FLIGHT_SCENES: readonly string[] = Object.keys(SCENES);

/** The unit at one of these moments, with the flight as it stands. */
export function manualFlight(scene: string): Flying {
  const make = SCENES[scene];
  if (make === undefined) throw new Error(`"${scene}" is not one of ${FLIGHT_SCENES.join(', ')}`);
  const { until, more = 0, ...flying } = make();
  // The pilot has been through INITIALIZATION before a flight.
  flying.cdu.system.clearMessage('ENTRY_REQUIRED');
  if (!flying.flight.flyUntil(() => until(flying.cdu.system.tracker), 1800)) throw new Error(`the flight never came to ${scene}`);
  if (more > 0) flying.flight.fly(more);
  return flying;
}
