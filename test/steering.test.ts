import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FlightPlans, planWaypoint } from '../src/core/fpl/plans.ts';
import { advance, bearingTrue, turnAngle, wrap360 } from '../src/core/geo/course.ts';
import type { Position } from '../src/core/geo/position.ts';
import type { AircraftState, SteeringCommand } from '../src/core/guidance/steering.ts';
import { CROSS_TRACK_LIMIT_NM, INTERCEPT_LIMIT_DEG, Steering, trackCommand } from '../src/core/guidance/steering.ts';
import type { LegState } from '../src/core/guidance/tracker.ts';
import { LegTracker } from '../src/core/guidance/tracker.ts';
import { DEFAULT_TURN_PROFILE, lookAheadNm, MIN_LOOK_AHEAD_NM, settleSeconds } from '../src/core/guidance/turn.ts';
import { CALM, windFrom } from '../src/core/guidance/wind.ts';
import { crabbedHeading, fix } from './support/corner.ts';

const RAD = Math.PI / 180;

function near(actual: number, expected: number, tolerance: number, message?: string): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? 'value'}: ${actual} is not within ${tolerance} of ${expected}`);
}

/** A leg that leads north for sixty miles along the meridian of 100 west: its direction is north all the way. */
const SOUTH: Position = { lat: 35, lon: -100 };
const NORTH: Position = { lat: 36, lon: -100 };

/** Where an aircraft is on a leg that leads north, a number of miles to its right. */
function beside(crossTrackNm: number, more: Partial<LegState> = {}): LegState {
  return { distanceNm: 30, bearingTrue: 2, courseTrue: 0, crossTrackNm, alongToGoNm: 30, ...more };
}

// ------------------------------------------------------------------ the law

test('the aircraft aims at a point of the leg ahead of it by three times what its heading takes to settle', () => {
  near(lookAheadNm(250, 250, DEFAULT_TURN_PROFILE), (250 * 3 * settleSeconds(250)) / 3600, 1e-12);
  near(lookAheadNm(250, 250, DEFAULT_TURN_PROFILE), 2.03, 0.005, 'two miles at 250 knots');
  near(lookAheadNm(120, 120, DEFAULT_TURN_PROFILE), 0.52, 0.005);
  // A headwind shortens it, since the aircraft covers less ground while its heading settles as slowly as ever.
  near(lookAheadNm(190, 250, DEFAULT_TURN_PROFILE), (190 / 250) * lookAheadNm(250, 250, DEFAULT_TURN_PROFILE), 1e-12);
  assert.equal(lookAheadNm(10, 40, DEFAULT_TURN_PROFILE), MIN_LOOK_AHEAD_NM, 'never nearer than three tenths of a mile');
  assert.equal(MIN_LOOK_AHEAD_NM, 0.3);
  // An autopilot that turns twice as hard for what is left to turn has the aircraft aim nearer.
  assert.ok(lookAheadNm(250, 250, { ...DEFAULT_TURN_PROFILE, bankPerDegree: 3 }) < lookAheadNm(250, 250, DEFAULT_TURN_PROFILE) * 0.6);
});

test('the track to fly: the leg\'s own on the leg, turned towards the leg beside it, 45 degrees at most', () => {
  const ahead = lookAheadNm(250, 250, DEFAULT_TURN_PROFILE);
  const command = (crossTrackNm: number): number => trackCommand(beside(crossTrackNm), false, 250, 250, 123, DEFAULT_TURN_PROFILE);
  assert.equal(command(0), 0, 'on the leg: along it');
  // To the right of a leg that leads north, the way back is to the left: a track west of north.
  near(command(0.1), 360 - Math.atan(0.1 / ahead) / RAD, 1e-9);
  near(command(0.1), 357.18, 0.01, 'a tenth of a mile off at 250 knots: three degrees');
  near(command(-0.1), Math.atan(0.1 / ahead) / RAD, 1e-9, 'to the left of it: east of north');
  near(command(ahead), 315, 1e-9, 'as far off as the aircraft aims ahead: 45 degrees');
  assert.equal(INTERCEPT_LIMIT_DEG, 45);
  assert.equal(command(3), 315, 'farther off: 45 degrees and no more');
  assert.equal(command(100), 315);
  assert.equal(command(-100), 45);
  // A leg that leads elsewhere, and across north.
  near(trackCommand(beside(0.1, { courseTrue: 1 }), false, 250, 250, 123, DEFAULT_TURN_PROFILE), 358.18, 0.01);
  near(trackCommand(beside(-ahead, { courseTrue: 350 }), false, 250, 250, 123, DEFAULT_TURN_PROFILE), 35, 1e-9);
  // The slower the aircraft goes over the ground, the nearer it aims, and the steeper it comes back from the same distance.
  assert.ok(turnAngle(trackCommand(beside(0.1), false, 120, 120, 123, DEFAULT_TURN_PROFILE), 0) > turnAngle(command(0.1), 0) * 3);
});

test('turning onto a leg flown direct, and on a leg of no length, the track to fly is straight at the waypoint', () => {
  // A long way to the side of the leg as it was reckoned, and the waypoint to the south-east: that is where the aircraft is sent.
  assert.equal(trackCommand(beside(4, { bearingTrue: 135 }), true, 250, 250, 20, DEFAULT_TURN_PROFILE), 135);
  assert.equal(trackCommand(beside(0, { bearingTrue: 135 }), true, 250, 250, 20, DEFAULT_TURN_PROFILE), 135);
  // A leg from a place to the same place has no direction: the waypoint's, then.
  const noLength: LegState = { distanceNm: 3, bearingTrue: 77, courseTrue: null, crossTrackNm: null, alongToGoNm: 0 };
  assert.equal(trackCommand(noLength, false, 250, 250, 20, DEFAULT_TURN_PROFILE), 77);
  // At the waypoint itself there is no direction to it either: the aircraft goes on as it goes.
  assert.equal(trackCommand({ ...noLength, distanceNm: 0, bearingTrue: null }, false, 250, 250, 20, DEFAULT_TURN_PROFILE), 20);
  assert.equal(trackCommand(beside(0, { bearingTrue: null }), true, 250, 250, 20, DEFAULT_TURN_PROFILE), 20);
});

// -------------------------------------------------------------- the steering

/** How an aircraft moves over the ground that flies a heading at a true airspeed in a wind: worked out apart from the unit. */
function moving(headingTrue: number, tasKt: number, windFromTrue: number, windKt: number): { trackTrue: number; groundSpeedKt: number } {
  const north = tasKt * Math.cos(headingTrue * RAD) - windKt * Math.cos(windFromTrue * RAD);
  const east = tasKt * Math.sin(headingTrue * RAD) - windKt * Math.sin(windFromTrue * RAD);
  return { trackTrue: wrap360(Math.atan2(east, north) / RAD), groundSpeedKt: Math.hypot(north, east) };
}

/** An aircraft at a place, in the air, with ten degrees of easterly variation. */
function aircraft(position: Position, more: { headingTrue?: number; tasKt?: number; windFromTrue?: number; windKt?: number } & Partial<AircraftState> = {}): AircraftState {
  const headingTrue = more.headingTrue ?? 0;
  const tasKt = more.tasKt ?? 250;
  const windFromTrue = more.windFromTrue ?? 0;
  const windKt = more.windKt ?? 0;
  return {
    lat: position.lat, lon: position.lon, ...moving(headingTrue, tasKt, windFromTrue, windKt),
    headingTrue, headingMag: wrap360(headingTrue - 10), tasKt, windFromTrue, windKt, bankDeg: 0, onGround: false, paused: false,
    ...more,
  };
}

/** A plan of two waypoints, the leg from the one to the other, and what steers along it. */
function legNorth(): { tracker: LegTracker; steering: Steering; look(state: AircraftState, now?: number): void } {
  const plans = new FlightPlans();
  plans.replace('active', [fix('SSS', SOUTH), fix('NNN', NORTH)].map(planWaypoint));
  const tracker = new LegTracker(plans);
  const steering = new Steering(tracker);
  let clock = 0;
  return {
    tracker, steering,
    // As the unit does it with every sample: the wind, then the leg, then the heading.
    look: (state: AircraftState, now?: number): void => {
      clock = now ?? clock + 100;
      steering.observe(state, clock);
      tracker.update({ position: { lat: state.lat, lon: state.lon }, groundSpeedKt: state.groundSpeedKt, onGround: state.onGround, trackTrue: state.trackTrue, air: steering.air, bankDeg: state.bankDeg }, clock);
      steering.steer(state);
    },
  };
}

/** The heading that the steering wants now. Asked afresh each time: what one line found is no word on the next. */
function commandOf(steering: Steering): SteeringCommand | null {
  return steering.command;
}

/** The same with the leg made: from the southern waypoint to the northern one. */
function made(): ReturnType<typeof legNorth> {
  const unit = legNorth();
  unit.tracker.fly(planWaypoint(fix('SSS', SOUTH)), planWaypoint(fix('NNN', NORTH)));
  return unit;
}

/** Thirty miles up the leg, a number of miles to its right. */
function onLeg(milesRight: number = 0): Position {
  const middle = advance(SOUTH, 0, 30);
  return milesRight === 0 ? middle : advance(middle, 90, milesRight);
}

test('no heading is worked out without word of the aircraft, without a leg, on the ground, without an airspeed, or too far from the leg', () => {
  const { tracker, steering, look } = legNorth();
  assert.equal(steering.fault, 'no-nav', 'nothing is heard of the aircraft');
  assert.equal(commandOf(steering), null);
  look(aircraft(onLeg()));
  assert.equal(steering.fault, 'no-leg', 'an aircraft, and no leg');
  assert.equal(commandOf(steering), null);

  const [from, to] = [planWaypoint(fix('SSS', SOUTH)), planWaypoint(fix('NNN', NORTH))];
  tracker.fly(from, to);
  look(aircraft(onLeg(), { onGround: true }));
  assert.equal(steering.fault, 'not-flying', 'a leg, and an aircraft on the ground');
  // Where the simulator does not say, its speed over the ground does: fifty knots and it flies.
  look(aircraft(onLeg(), { onGround: null, tasKt: 49 }));
  assert.equal(steering.fault, 'not-flying');
  look(aircraft(onLeg(), { onGround: null, tasKt: 50 }));
  assert.equal(steering.fault, null);

  // In the air, with neither an airspeed nor enough speed over the ground to stand in for one.
  steering.reset();
  look({ ...aircraft(onLeg()), tasKt: null, windFromTrue: null, windKt: null, groundSpeedKt: 29 });
  assert.equal(steering.fault, 'no-airspeed');
  assert.equal(commandOf(steering), null);
  look({ ...aircraft(onLeg()), tasKt: 29, windFromTrue: null, windKt: null, groundSpeedKt: 29 });
  assert.equal(steering.fault, 'no-airspeed', 'an airspeed below thirty knots is none');

  // More than 125 nautical miles from the leg.
  assert.equal(CROSS_TRACK_LIMIT_NM, 125);
  look(aircraft(onLeg(124.9)));
  assert.equal(steering.fault, null);
  assert.equal(commandOf(steering)?.trackTrue !== undefined, true);
  look(aircraft(onLeg(125.2)), 10_000_000);
  assert.equal(steering.fault, 'cross-track');
  assert.equal(commandOf(steering), null);
  look(aircraft(onLeg(-125.2)), 20_000_000);
  assert.equal(steering.fault, 'cross-track', 'to either side');

  // And when nothing is heard of the aircraft any more.
  look(aircraft(onLeg()), 30_000_000);
  assert.equal(steering.fault, null);
  steering.silent();
  assert.equal(steering.fault, 'no-nav');
  assert.equal(commandOf(steering), null);
});

test('on the leg in still air the heading wanted is the leg\'s direction, magnetic by the simulator\'s own variation', () => {
  const { steering, look } = made();
  look(aircraft(onLeg()));
  const command = commandOf(steering);
  assert.ok(command !== null);
  assert.equal(command.mode, 'track');
  near(turnAngle(0, command.trackTrue), 0, 1e-6);
  near(turnAngle(0, command.headingTrue), 0, 1e-6);
  near(command.headingMag, 350, 1e-6, 'ten degrees of easterly variation: north is 350 magnetic');
  assert.equal(command.held, true);
  // Another variation: the simulator's true heading less its magnetic one, whatever it is.
  look({ ...aircraft(onLeg()), headingMag: 13 });
  near(commandOf(steering)?.headingMag ?? Number.NaN, 13, 1e-6, 'thirteen degrees west');
});

test('in a wind the heading wanted is the one that gives the track wanted', () => {
  const { steering, look } = made();
  // Sixty knots from the east, 250 knots through the air: the aircraft has to point 13.9 degrees into it to go north.
  const crab = Math.asin(60 / 250) / RAD;
  look(aircraft(onLeg(), { headingTrue: crab, windFromTrue: 90, windKt: 60 }));
  const command = commandOf(steering);
  assert.ok(command !== null);
  near(turnAngle(0, command.trackTrue), 0, 1e-6, 'the track wanted is the leg\'s');
  near(command.headingTrue, crab, 1e-6, 'and the heading that gives it');
  near(command.headingTrue, 13.89, 0.005);
  near(command.headingMag, crab - 10, 1e-6);
  near(windFrom(steering.air?.wind ?? CALM).kt, 60, 1e-6);

  // Beside the leg, the track wanted leads back to it, and the heading is worked out for that track.
  look(aircraft(onLeg(1), { headingTrue: crab, windFromTrue: 90, windKt: 60 }));
  const back = commandOf(steering);
  assert.ok(back !== null);
  const groundSpeed = 250 * Math.cos(crab * RAD);
  const wanted = wrap360(-Math.atan(1 / lookAheadNm(groundSpeed, 250, DEFAULT_TURN_PROFILE)) / RAD);
  near(turnAngle(wanted, back.trackTrue), 0, 0.01, 'a mile to the right: a track west of north');
  near(turnAngle(crabbedHeading(back.trackTrue, 250, 90, 60), back.headingTrue), 0, 1e-6);
  assert.ok(turnAngle(back.trackTrue, back.headingTrue) > 0, 'still pointing to the right of where it goes: into the wind');
});

test('a wind the aircraft cannot hold the track in is said to be one', () => {
  const { steering, look } = made();
  look(aircraft(onLeg(), { tasKt: 60, headingTrue: 90, windFromTrue: 90, windKt: 70 }));
  // Sixty knots through the air in seventy from the east: it is carried west whatever it does.
  assert.equal(commandOf(steering)?.held, false);
  near(commandOf(steering)?.headingTrue ?? Number.NaN, 90, 1e-6, 'square into the wind is the nearest it can do');
});

test('a leg flown direct: while the aircraft turns onto it the track wanted is straight at the waypoint', () => {
  const { tracker, steering, look } = legNorth();
  const here = onLeg(-20);
  // Flying south-west at 250 knots, and sent direct to the waypoint in the north.
  const state = aircraft(here, { headingTrue: 225 });
  look(state);
  tracker.direct(planWaypoint(fix('NNN', NORTH)), here, 0, { trackTrue: state.trackTrue, groundSpeedKt: state.groundSpeedKt, air: steering.air });
  assert.equal(tracker.leg?.joining, true);
  look(state);
  const command = commandOf(steering);
  assert.ok(command !== null);
  assert.equal(command.mode, 'join');
  near(turnAngle(bearingTrue(here, NORTH), command.trackTrue), 0, 1e-6);
  // Once it goes straight at the waypoint the leg begins where it is, and it is on that leg.
  const pointing = aircraft(here, { headingTrue: bearingTrue(here, NORTH) });
  look(pointing);
  assert.equal(tracker.leg?.joining, false);
  assert.deepEqual(tracker.leg?.start, here);
  assert.equal(commandOf(steering)?.mode, 'track');
  near(turnAngle(bearingTrue(here, NORTH), commandOf(steering)?.trackTrue ?? Number.NaN), 0, 1e-6);
});

test('an aircraft that is put somewhere else: said once, and the wind is learned anew', () => {
  const { steering, look } = made();
  // The simulator says calm, and the aircraft shows 40 knots from the east: learned over a minute.
  const told = { ...aircraft(onLeg(), { headingTrue: 9, windFromTrue: 90, windKt: 40 }), windFromTrue: 0, windKt: 0 };
  let now = 0;
  for (let i = 0; i < 600; i++) look(told, (now += 100));
  near(windFrom(steering.air?.wind ?? CALM).kt, 40, 0.5);
  assert.equal(steering.takeJump(), false);
  // A tenth of a second later it is six miles away: nothing flies that fast.
  look({ ...told, ...advance(onLeg(), 0, 6) }, (now += 100));
  assert.equal(steering.takeJump(), true);
  assert.equal(steering.takeJump(), false, 'said once');
  near(windFrom(steering.air?.wind ?? CALM).kt, 0, 0.5, 'the wind is the simulator\'s again, and learned anew');
  // What its speed explains is no leap: 250 knots for a minute of silence is four miles and a bit.
  look({ ...told, ...advance(onLeg(), 0, 6 + 4.2) }, (now += 60_000));
  assert.equal(steering.takeJump(), false);
  // Nor are a few hundred yards, however little time went by.
  look({ ...told, ...advance(onLeg(), 0, 6 + 4.2 + 0.4) }, now);
  assert.equal(steering.takeJump(), false);

  // The line: half a mile, and four times what the aircraft covers at its speed in the time since. At 360 knots and ten seconds, 4.5 miles.
  const fast = { ...aircraft(onLeg(), { tasKt: 360 }) };
  const from = { lat: fast.lat, lon: fast.lon };
  look(fast, (now += 100_000));
  look({ ...fast, ...advance(from, 0, 4.4) }, (now += 10_000));
  assert.equal(steering.takeJump(), false, '4.4 miles in ten seconds at 360 knots: fast, and no leap');
  look({ ...fast, ...advance(from, 0, 4.4 + 4.6) }, (now += 10_000));
  assert.equal(steering.takeJump(), true, '4.6 miles in the next ten');
  // A unit that is switched on anew has nothing left to say of a leap before.
  look({ ...fast, ...advance(from, 0, 100) }, (now += 100));
  steering.reset();
  assert.equal(steering.takeJump(), false);
});

test('after a silence the wind is brought into line by a second\'s worth, however long nothing was heard', () => {
  const { steering, look } = made();
  const told = { ...aircraft(onLeg(), { headingTrue: 9, windFromTrue: 90, windKt: 40 }), windFromTrue: 0, windKt: 0 };
  look(told, 1000);
  near(windFrom(steering.air?.wind ?? CALM).kt, 0, 1e-9);
  // A minute later, where the aircraft would be by then.
  look({ ...told, ...advance(onLeg(), told.trackTrue, (told.groundSpeedKt * 60) / 3600) }, 61_000);
  near(windFrom(steering.air?.wind ?? CALM).kt, 40 * (1 - Math.exp(-1 / 8)), 0.01, 'one second of learning, not sixty');
});

test('in a pause nothing is learned of the wind, and the heading wanted stands', () => {
  const { steering, look } = made();
  const told = { ...aircraft(onLeg(), { headingTrue: 9, windFromTrue: 90, windKt: 40 }), windFromTrue: 0, windKt: 0, paused: true };
  let now = 0;
  look({ ...told, paused: false }, (now += 100));
  for (let i = 0; i < 600; i++) look(told, (now += 100));
  near(windFrom(steering.air?.wind ?? CALM).kt, 0, 0.01, 'sixty seconds of pause: the wind is as the simulator said at first');
  assert.ok(commandOf(steering) !== null, 'and there is a heading all the same');
});

test('a unit switched on, or another aircraft: nothing is known', () => {
  const { steering, look } = made();
  look(aircraft(onLeg()));
  assert.ok(commandOf(steering) !== null);
  assert.ok(steering.air !== null);
  steering.reset();
  assert.equal(commandOf(steering), null);
  assert.equal(steering.fault, 'no-nav');
  assert.equal(steering.air, null);
  assert.equal(steering.takeJump(), false);
  // The first sample after it is no leap, wherever the aircraft is.
  look(aircraft(advance(onLeg(), 0, 500)), 99_000);
  assert.equal(steering.takeJump(), false);
});
