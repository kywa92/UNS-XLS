/**
 * A flight through a simulator link, for the tests of the steering: the
 * built-in flight model stands behind a stand-in for X-Plane or MSFS, the
 * real link talks to that stand-in, and the unit steers the aircraft through
 * the link, in real time.
 *
 * So everything between the unit and a simulator is the real thing here: the
 * coupling, the host, the link, the packets or messages it sends, and what it
 * makes of the answers. What is not real is the simulator. Whether X-Plane and
 * MSFS take these packets as the stand-ins do is still to be tried.
 *
 * The flight model runs faster than the clock (fifteen seconds of flight to a
 * second), so that an aircraft a mile off its leg is on it within a few
 * seconds of the test. The unit's own timing is not sped up: it gives no more
 * than five commands a second of the clock, which the aircraft feels as one
 * every three seconds of flight. The steering has to hold up under that, and
 * it does.
 */

import assert from 'node:assert/strict';

import { planWaypoint } from '../../src/core/fpl/plans.ts';
import { advance, turnAngle, wrap360 } from '../../src/core/geo/course.ts';
import { FlightModel } from '../../src/core/sim/flight-model.ts';
import type { HeadingBugTarget, OwnshipSample, SimLink } from '../../src/core/sim/types.ts';
import { UnitHost } from '../../src/host/unit-host.ts';
import { fix, MEET } from './corner.ts';

/** Seconds of flight for each second of the clock. */
export const FLIGHT_SPEED = 15;
const FEET_PER_METRE = 3.280_839_895;
const MPS_PER_KNOT = 0.514_444;
const RAD = Math.PI / 180;

/** The leg of these flights: 040 true to the waypoint, from 200 miles before it. */
export const LEG_FROM = fix('AAA', advance(MEET, 220, 200));
export const LEG_TO = fix('BBB', MEET);

/** An aircraft a mile to the right of that leg, 150 miles before the waypoint, flying along it at 250 knots in still air. */
export function aircraftBesideTheLeg(): FlightModel {
  return new FlightModel({ position: advance(advance(MEET, 220, 150), 130, 1), headingTrue: 40, tasKt: 250, variationEast: 10 });
}

/** Moves a flight model on by the time that has gone by on the clock, sped up. */
export class Flyer {
  readonly model: FlightModel;
  private last = performance.now();

  constructor(model: FlightModel) {
    this.model = model;
  }

  /** Fly on to now. A test that was held up for a moment does not make the aircraft leap. */
  advance(): OwnshipSample {
    const now = performance.now();
    this.model.step(Math.min(0.2, (now - this.last) / 1000) * FLIGHT_SPEED);
    this.last = now;
    return this.model.sample();
  }
}

/** A sample of the flight model as X-Plane's position packet has it: metres, and a velocity east, up and south. */
export function asXPlanePosition(sample: OwnshipSample): { lat: number; lon: number; elevationM: number; aglM: number; pitch: number; headingTrue: number; roll: number; east: number; up: number; south: number } {
  const speed = sample.groundSpeedKt * MPS_PER_KNOT;
  return {
    lat: sample.lat,
    lon: sample.lon,
    elevationM: sample.altitudeFt / FEET_PER_METRE,
    aglM: (sample.heightFt ?? 0) / FEET_PER_METRE,
    pitch: sample.pitchDeg ?? 0,
    headingTrue: sample.headingTrue,
    roll: sample.bankDeg ?? 0,
    east: speed * Math.sin(sample.trackTrue * RAD),
    up: 0,
    south: -speed * Math.cos(sample.trackTrue * RAD),
  };
}

/** The same sample as X-Plane's datarefs have it, by name: what both of its links ask for. */
export function asXPlaneDatarefs(sample: OwnshipSample, model: FlightModel): Record<string, number> {
  return {
    'sim/flightmodel/position/latitude': sample.lat,
    'sim/flightmodel/position/longitude': sample.lon,
    'sim/flightmodel/position/elevation': sample.altitudeFt / FEET_PER_METRE,
    'sim/flightmodel/position/y_agl': (sample.heightFt ?? 0) / FEET_PER_METRE,
    'sim/flightmodel/position/true_theta': sample.pitchDeg ?? 0,
    'sim/flightmodel/position/true_phi': sample.bankDeg ?? 0,
    'sim/flightmodel/position/true_psi': sample.headingTrue,
    'sim/flightmodel/position/mag_psi': sample.headingMag,
    'sim/flightmodel/position/groundspeed': sample.groundSpeedKt * MPS_PER_KNOT,
    'sim/cockpit2/gauges/indicators/ground_track_true_pilot': sample.trackTrue,
    'sim/flightmodel/position/vh_ind_fpm': 0,
    'sim/flightmodel/position/true_airspeed': (sample.tasKt ?? 0) * MPS_PER_KNOT,
    'sim/flightmodel/position/indicated_airspeed': sample.iasKt ?? 0,
    'sim/flightmodel/misc/machno': sample.mach ?? 0,
    'sim/weather/aircraft/wind_now_direction_degt': sample.windFromTrue ?? 0,
    'sim/weather/aircraft/wind_now_speed_msc': (sample.windKt ?? 0) * MPS_PER_KNOT,
    'sim/flightmodel/failures/onground_any': sample.onGround ? 1 : 0,
    'sim/time/paused': sample.paused ? 1 : 0,
    'sim/cockpit2/autopilot/heading_dial_deg_mag_pilot': model.headingBugMag,
    'sim/cockpit2/autopilot/heading_status': model.headingMode ? 2 : 0,
    'sim/cockpit2/autopilot/servos_on': 1,
  };
}

/** The same sample as MSFS's simulation variables have it, in the units the link asks for. */
export function asSimVars(sample: OwnshipSample, model: FlightModel): Record<string, number> {
  const feetPerSecond = sample.groundSpeedKt * 1.687_809_857;
  return {
    'PLANE LATITUDE': sample.lat,
    'PLANE LONGITUDE': sample.lon,
    'PLANE ALTITUDE': sample.altitudeFt,
    'PLANE ALT ABOVE GROUND': sample.heightFt ?? 0,
    'PLANE HEADING DEGREES TRUE': sample.headingTrue,
    'PLANE HEADING DEGREES MAGNETIC': sample.headingMag,
    'VELOCITY WORLD X': feetPerSecond * Math.sin(sample.trackTrue * RAD),
    'VELOCITY WORLD Z': feetPerSecond * Math.cos(sample.trackTrue * RAD),
    'GROUND VELOCITY': sample.groundSpeedKt,
    'AIRSPEED TRUE': sample.tasKt ?? 0,
    'AIRSPEED INDICATED': sample.iasKt ?? 0,
    'AIRSPEED MACH': sample.mach ?? 0,
    'VERTICAL SPEED': 0,
    // MSFS counts bank to the left as positive.
    'PLANE BANK DEGREES': -(sample.bankDeg ?? 0),
    'PLANE PITCH DEGREES': 0,
    'AMBIENT WIND DIRECTION': sample.windFromTrue ?? 0,
    'AMBIENT WIND VELOCITY': sample.windKt ?? 0,
    'SIM ON GROUND': sample.onGround ? 1 : 0,
    'AUTOPILOT MASTER': 1,
    'AUTOPILOT HEADING LOCK': model.headingMode ? 1 : 0,
    'AUTOPILOT HEADING LOCK DIR': model.headingBugMag,
  };
}

/** A stand-in simulator that flies the model, as these tests see it. */
export interface FlownSimulator {
  /** The link under test. Not connected yet. */
  link: SimLink & HeadingBugTarget;
  model: FlightModel;
  /** How near to what was asked the simulator's bug has to be: a tenth of a degree for a bug in fractions, a whole one otherwise. */
  bugTolerance: number;
  /** From now on the aircraft does not take a heading bug that is set from outside, or takes it again. */
  deaf(on: boolean): void;
  /** How many times the heading bug was written to, or sent as an event. */
  writes(): number;
  /** Stop the simulator. The link is stopped by the flight. */
  stop(): Promise<void>;
}

async function until(condition: () => boolean, what: string, limitMs: number): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The flight every link is put through: the unit is asked to steer, puts the simulator's heading bug
 * where it wants it, brings the aircraft onto the leg, and lets go when the pilot turns the bug. Then
 * the bug is tried from the steering panel, with an aircraft that takes it and with one that does not.
 */
export async function steerThrough(sim: FlownSimulator): Promise<void> {
  const { link, model } = sim;
  const lines: string[] = [];
  const host = new UnitHost({ selfTestMs: 0, log: (line) => lines.push(line) });
  const system = host.cdu.system;
  const has = (text: string): boolean => system.listMessages().some((message) => message.text === text);
  const crossTrack = (): number => (system.position === null ? Number.NaN : (system.tracker.state(system.position)?.crossTrackNm ?? Number.NaN));
  const shown = (): number | null => system.sim.slow?.autopilot.headingBugMag ?? null;
  host.start();
  host.setSimLink(link);
  try {
    await link.connect();
    await until(() => system.sim.state === 'live' && shown() !== null && host.cdu.snapshot().power === 'on', 'the unit to be on and the link to be live, with the heading bug read', 20_000);
    assert.notEqual(system.steeringPanel().bug, 'none', 'the unit can steer through this link');
    host.cdu.system.plans.replace('active', [LEG_FROM, LEG_TO].map(planWaypoint));
    system.flyLeg(planWaypoint(LEG_FROM), planWaypoint(LEG_TO));
    await until(() => system.steeringPanel().headingMag !== null, 'the unit to work out a heading', 10_000);
    assert.ok(Math.abs(crossTrack() - 1) < 0.2, `the aircraft is a mile to the right of the leg: ${crossTrack().toFixed(2)} NM`);
    assert.equal(sim.writes(), 0, 'nothing is written to the simulator until the pilot has the unit steer');
    const bugAtFirst = model.headingBugMag;

    // The pilot has the unit steer. The heading bug in the simulator goes where the unit puts it.
    assert.equal(host.cdu.setSteering(true), true);
    await until(() => system.coupling.state === 'active' && model.headingBugMag !== bugAtFirst, 'the unit to move the heading bug in the simulator', 10_000);
    assert.ok(sim.writes() >= 1);
    // To the left of the leg's 030 magnetic: back towards the leg.
    assert.ok(turnAngle(30, model.headingBugMag) < -5 && turnAngle(30, model.headingBugMag) > -50, `the bug was put on ${model.headingBugMag.toFixed(1)}`);

    // The aircraft comes onto the leg, and the unit goes on taking the bug that the simulator shows for its own.
    await until(() => Math.abs(crossTrack()) < 0.15, `the aircraft to come onto the leg (it is ${crossTrack().toFixed(2)} NM off it)`, 30_000);
    assert.equal(system.coupling.state, 'active', 'the unit does not take its own commands, read back from the simulator, for the pilot\u2019s hand');
    assert.equal(has('STRG DISENGAGED'), false);
    await pause(2600);
    assert.equal(system.coupling.state, 'active', 'nor two and a half seconds on, with the bug at rest');
    assert.ok(Math.abs(crossTrack()) < 0.15, `and the aircraft stays on the leg: ${crossTrack().toFixed(2)} NM off it`);
    const asked = system.coupling.bugMag;
    assert.ok(asked !== null && Math.abs(turnAngle(asked, model.headingBugMag)) <= sim.bugTolerance, `the simulator's bug is on ${model.headingBugMag.toFixed(2)}, and the unit asked for ${asked?.toFixed(2)}`);
    await until(() => shown() !== null && Math.abs(turnAngle(asked ?? 0, shown() ?? 180)) <= sim.bugTolerance + 0.5, 'the bug to be read back where the unit put it', 5000);

    // The pilot turns the bug in the simulator, and keeps a hand on it for as long as that takes.
    const written = sim.writes();
    const turned = wrap360(model.headingBugMag + 40);
    const hand = setInterval(() => model.setHeadingBug(turned), 20);
    model.setHeadingBug(turned);
    try {
      await until(() => system.coupling.state === 'off', 'the unit to let go of the bug', 10_000);
    } finally {
      clearInterval(hand);
    }
    assert.equal(system.steeringPanel().disengaged, 'bug-moved');
    assert.equal(has('STRG DISENGAGED'), true);
    await pause(400);
    assert.equal(model.headingBugMag, turned, 'the bug stays where the pilot put it');
    assert.ok(sim.writes() - written <= 2, 'the unit gave no more commands once it saw the bug moved (at most what was already on its way)');

    // The bug is tried from the steering panel: five degrees and back.
    await until(() => shown() !== null && Math.abs(turnAngle(turned, shown() ?? 0)) <= sim.bugTolerance + 0.5, 'the bug to be read where the pilot put it', 5000);
    assert.equal(host.cdu.probeBug(), null);
    await until(() => system.steeringPanel().test.state !== 'running', 'the test of the bug to end', 8000);
    const taken = system.steeringPanel().test;
    assert.equal(taken.state, 'taken', JSON.stringify(taken));
    await until(() => Math.abs(turnAngle(turned, model.headingBugMag)) <= sim.bugTolerance, 'the bug to be put back', 5000);

    // An aircraft that does not take the bug: the test says so, and so does the unit when it is asked to steer it.
    sim.deaf(true);
    await until(() => shown() !== null && Math.abs(turnAngle(model.headingBugMag, shown() ?? 0)) <= sim.bugTolerance + 0.5, 'the bug to be read again', 5000);
    assert.equal(host.cdu.probeBug(), null);
    await until(() => system.steeringPanel().test.state !== 'running', 'the second test of the bug to end', 8000);
    assert.equal(system.steeringPanel().test.state, 'not-taken');
    // (Not to the last digit: the first test put it back as the 4-byte number X-Plane takes.)
    assert.ok(Math.abs(turnAngle(turned, model.headingBugMag)) < 0.001, `and the bug has not moved: ${model.headingBugMag}`);
    assert.equal(host.cdu.setSteering(true), true);
    await until(() => system.coupling.state === 'off' && system.steeringPanel().disengaged !== null, 'the unit to let go of a bug that the aircraft does not take', 15_000);
    assert.equal(system.steeringPanel().disengaged, 'bug-not-taken');
    assert.equal(system.sim.state, 'live', 'through all of it the simulator was never lost');
  } catch (error) {
    // What the link and the host wrote to the log goes with the failure: it says what was sent and what was refused.
    if (error instanceof Error) error.message += `\n--- the log ---\n${lines.slice(-25).join('\n')}`;
    throw error;
  } finally {
    // The link by its own hand first: a host that fails as it stops must not keep the link's timer running.
    await link.disconnect();
    host.stop();
    await sim.stop();
  }
}
