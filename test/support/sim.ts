/**
 * A simulator for the tests and for the user manual's pictures: one made-up
 * aircraft in a known state, and helpers that feed it to a unit the way a
 * link would.
 *
 * tools/manual-screens.mjs imports this file too (its data-sim attribute), so
 * keep its names and exports as they are.
 */

import type { Cdu } from '../../src/core/cdu/cdu.ts';
import { advance, bearingTrue, pathOffset, wrap360 } from '../../src/core/geo/course.ts';
import type { Position } from '../../src/core/geo/position.ts';
import { FlightModel } from '../../src/core/sim/flight-model.ts';
import type { LinkInfo, LinkStatus, OwnshipSample, SlowState } from '../../src/core/sim/types.ts';
import { KDAL, KSNA, TRM_USA } from '../fixtures/nav.ts';

/** 25 December 2026, 20:15:30 UTC in the simulated world: not the unit's own 18:42, so that the difference shows. */
export const SIM_TIME = Date.UTC(2026, 11, 25, 20, 15, 30);

export const DEMO_LINK: LinkInfo = { kind: 'xplane', label: 'X-PLANE UDP' };

/** As the UDP link reports a simulator it found: X-Plane's beacon gives the major version only. */
export const DEMO_LIVE: LinkStatus = { state: 'live', detail: '', simulator: 'X-Plane 12', address: '192.168.1.20:49000' };

/**
 * The demonstration aircraft: at N 33 56.50 W 117 12.30 and 8,500 ft, heading
 * 090 true at 150 knots, with 20 knots of wind from the north and 12 degrees of
 * easterly variation. The wind pushes it right of its heading: the track is
 * 098 true and the ground speed 151.
 */
export function demoModel(): FlightModel {
  return new FlightModel({
    position: { lat: 33 + 56.5 / 60, lon: -(117 + 12.3 / 60) },
    altitudeFt: 8500,
    headingTrue: 90,
    tasKt: 150,
    windFromTrue: 0,
    windKt: 20,
    variationEast: 12,
    startTime: SIM_TIME,
  });
}

export function demoSample(overrides: Partial<OwnshipSample> = {}): OwnshipSample {
  return { ...demoModel().sample(), ...overrides };
}

export function demoSlow(): SlowState {
  return demoModel().slow();
}

/** A place on the way from one place to another, a number of miles along it and a number of miles to its right, and the way the path leads there. */
function along(from: Position, to: Position, miles: number, milesRight: number = 0): { position: Position; courseTrue: number } {
  const on = advance(from, bearingTrue(from, to), miles);
  const courseTrue = pathOffset(from, to, on)?.courseTrue ?? bearingTrue(from, to);
  return { position: milesRight === 0 ? on : advance(on, wrap360(courseTrue + 90), milesRight), courseTrue };
}

/**
 * Moments of a flight along the third of the demonstration plans, from KSNA by TRM to KDAL, for the
 * pictures of the user manual and for tests: the demonstration aircraft somewhere else, at a later
 * time. A sample of one is fed to a unit whose link is live.
 *
 *   before-trm   1.2 NM before TRM on the leg from KSNA, at 20:38:30: within the waypoint alert
 *   over-trm     at TRM half a minute later, still on the track of that leg: the leg changes
 *   past-trm     20 NM beyond TRM on the leg to KDAL, at 20:47
 *   off-track    the same distance on, a mile and a half to the right of the leg and coming back to it
 */
export const DEMO_SCENES = ['before-trm', 'over-trm', 'past-trm', 'off-track'] as const;
export type DemoScene = (typeof DEMO_SCENES)[number];

export function demoScene(scene: DemoScene): OwnshipSample {
  const first = { from: KSNA.position, to: TRM_USA.position };
  const second = { from: TRM_USA.position, to: KDAL.position };
  const at = (place: { position: Position; courseTrue: number }, trackOff: number, hours: number, minutes: number, seconds: number): OwnshipSample => {
    const trackTrue = wrap360(place.courseTrue + trackOff);
    // No wind to speak of here, so that the heading is the track: 12 degrees of easterly variation, as everywhere in the demonstration.
    return demoSample({
      lat: place.position.lat,
      lon: place.position.lon,
      trackTrue,
      headingTrue: trackTrue,
      headingMag: wrap360(trackTrue - 12),
      groundSpeedKt: 151,
      windFromTrue: wrap360(trackTrue + 35),
      windKt: 14,
      simTime: Date.UTC(2026, 11, 25, hours, minutes, seconds),
      onGround: false,
    });
  };
  const legNm = pathOffset(first.from, first.to, first.from)?.lengthNm ?? 0;
  if (scene === 'before-trm') return at(along(first.from, first.to, legNm - 1.2), 0, 20, 38, 30);
  if (scene === 'over-trm') return at(along(first.from, first.to, legNm), 0, 20, 39, 0);
  if (scene === 'past-trm') return at(along(second.from, second.to, 20), 0, 20, 47, 0);
  return at(along(second.from, second.to, 20, 1.5), -6, 20, 47, 0);
}

/** Attach a link to the unit and make it live with the demonstration aircraft. */
export function feedDemo(cdu: Cdu, overrides: Partial<OwnshipSample> = {}): void {
  cdu.simAttach(DEMO_LINK);
  cdu.simStatus(DEMO_LIVE);
  cdu.simSlow(demoSlow());
  cdu.simOwnship(demoSample(overrides));
}

/** The link that was live reports that its simulator has gone quiet. */
export function loseLink(cdu: Cdu): void {
  cdu.simStatus({ ...DEMO_LIVE, state: 'stale', detail: 'no data from X-Plane for 3 s' }); // the UDP link's own words
}

/** The colour of the character at a line (1..10) and column (0..23), or null where nothing is drawn. */
export function colorAt(cdu: Cdu, row: number, col: number): string | null {
  for (const span of cdu.getScreen().rows[row - 1]?.spans ?? []) {
    if (col >= span.col && col < span.col + span.text.length) return span.inverse ? 'cursor' : span.color;
  }
  return null;
}

/** A link that is attached and still looking for its simulator. */
export function searchForSimulator(cdu: Cdu): void {
  cdu.simAttach(DEMO_LINK);
  cdu.simStatus({ state: 'connecting', detail: 'waiting for X-Plane to announce itself', simulator: null, address: null });
}

/**
 * A whole flight, for PLAN 5/8: wheels off at 20:42:50 and on again at
 * 22:45:00 by the simulator's clock, then parked. `advance` moves the unit's
 * own clock, as the test unit's does. Most of the flight is flown with the
 * simulator's time acceleration on, five minutes to the second, to keep it short.
 */
export function flyDemoFlight(cdu: Cdu, advance: (ms: number) => void): void {
  let simTime = Date.UTC(2026, 11, 25, 20, 42, 45);
  const run = (samples: number, onGround: boolean, simSecondsEach: number = 1): void => {
    for (let i = 0; i < samples; i++) {
      advance(1000);
      simTime += simSecondsEach * 1000;
      cdu.simOwnship(demoSample({ simTime, onGround, ...(onGround ? { groundSpeedKt: 0, tasKt: 0 } : {}) }));
    }
  };
  feedDemo(cdu, { simTime, onGround: true });
  run(4, true); // at the holding point until 20:42:49
  run(12, false); // off at 20:42:50; counted as a takeoff ten seconds later. Now 20:43:01
  run(24, false, 300); // two hours of cruise, time acceleration on. Now 22:43:01
  run(118, false); // the approach, to 22:44:59
  run(15, true); // down at 22:45:00, and still down ten seconds later
}
