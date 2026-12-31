/**
 * The built-in flight model (src/core/sim/flight-model.ts) and the course
 * mathematics under it. The model is what the guidance
 * tests fly, so what is pinned down here is what a heading-bug steering law
 * relies on: which way the aircraft turns, how hard, how fast, and that the
 * same inputs always give the same flight.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { advance, bearingTrue, turnAngle, windComponents, wrap360 } from '../src/core/geo/course.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import { FlightModel } from '../src/core/sim/flight-model.ts';
import { driftAngle, toMagnetic, variationEast } from '../src/core/sim/types.ts';

function near(actual: number, expected: number, tolerance: number, what: string): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} should be within ${tolerance} of ${expected}`);
}

/** Fly for a while in 50 ms steps, watching the limits the autopilot must keep. */
function fly(model: FlightModel, seconds: number): { maxBank: number; maxTurnRate: number; maxRollRate: number } {
  const dt = 0.05;
  let maxBank = 0;
  let maxTurnRate = 0;
  let maxRollRate = 0;
  for (let i = 0; i < Math.round(seconds / dt); i++) {
    const heading = model.headingTrue;
    const bank = model.bankDeg;
    model.step(dt);
    maxBank = Math.max(maxBank, Math.abs(model.bankDeg));
    maxTurnRate = Math.max(maxTurnRate, Math.abs(turnAngle(heading, model.headingTrue)) / dt);
    maxRollRate = Math.max(maxRollRate, Math.abs(model.bankDeg - bank) / dt);
  }
  return { maxBank, maxTurnRate, maxRollRate };
}

// ------------------------------------------------------------------ angles

test('angles wrap into 0 to 360, and a turn is measured the short way round', () => {
  assert.equal(wrap360(370), 10);
  assert.equal(wrap360(-10), 350);
  assert.equal(wrap360(360), 0);
  assert.equal(wrap360(-720), 0);
  // Found by review: an angle a hair below zero came back as 360 itself, which is outside what the function
  // promises and what the unit's checks take for a heading.
  for (const hair of [-1e-14, -1e-15, -1e-320, -5e-324]) assert.equal(wrap360(hair), 0, String(hair));
  for (const angle of [359.99999999999994, -1e-9, 1e308, -1e308, 9007199254740992, -0.5]) {
    const wrapped = wrap360(angle);
    assert.ok(wrapped >= 0 && wrapped < 360, `${angle} became ${wrapped}`);
  }
  assert.equal(turnAngle(350, 10), 20);
  assert.equal(turnAngle(10, 350), -20);
  assert.equal(turnAngle(90, 270), 180, 'exactly opposite counts as a right turn');
  assert.equal(turnAngle(90, 271), -179);
  assert.equal(turnAngle(0, 0), 0);
});

test('bearing and distance along a great circle agree with moving along it', () => {
  const start = { lat: 33.675, lon: -117.868 };
  for (const track of [0, 45, 90, 135, 180, 225, 270, 315]) {
    const end = advance(start, track, 120);
    near(distanceNm(start, end), 120, 1e-6, `distance on track ${track}`);
    near(turnAngle(bearingTrue(start, end), track), 0, 1e-6, `bearing on track ${track}`);
  }
  // One minute of latitude is a nautical mile, to within the roundness of the earth's radius used.
  near(advance({ lat: 10, lon: 20 }, 0, 60).lat, 11, 0.001, 'sixty miles north');
  // Across the date line the longitude stays between -180 and 180.
  const across = advance({ lat: 0, lon: 179.5 }, 90, 60);
  near(across.lon, -179.5, 0.01, 'across the date line');
});

test('wind is split into a headwind and a crosswind along a direction', () => {
  const head = windComponents(90, 20, 90);
  near(head.head, 20, 1e-9, 'wind on the nose');
  near(head.cross, 0, 1e-9, 'no crosswind');
  const tail = windComponents(270, 20, 90);
  near(tail.head, -20, 1e-9, 'a tailwind is a negative headwind');
  const fromRight = windComponents(180, 20, 90);
  near(fromRight.cross, 20, 1e-9, 'wind from the right is positive');
  near(fromRight.head, 0, 1e-9, 'and no headwind');
  near(windComponents(0, 20, 90).cross, -20, 1e-9, 'wind from the left is negative');
});

test('variation is true heading less magnetic heading, east positive, also across north', () => {
  assert.equal(variationEast({ headingTrue: 90, headingMag: 78 }), 12);
  assert.equal(variationEast({ headingTrue: 5, headingMag: 355 }), 10);
  assert.equal(variationEast({ headingTrue: 355, headingMag: 5 }), -10);
  assert.equal(toMagnetic(4, { headingTrue: 90, headingMag: 78 }), 352);
  assert.equal(driftAngle({ headingTrue: 358, trackTrue: 3 }), 5);
});

// ------------------------------------------------------------------- model

test('straight and level with no wind: the aircraft goes where it points, at its airspeed', () => {
  const model = new FlightModel({ position: { lat: 33.675, lon: -117.868 }, headingTrue: 90, tasKt: 150 });
  const start = { ...model.position };
  fly(model, 60);
  near(distanceNm(start, model.position), 2.5, 0.001, 'a minute at 150 knots');
  near(bearingTrue(start, model.position), 90, 0.05, 'due east');
  assert.equal(model.headingTrue, 90);
  assert.equal(model.bankDeg, 0);
  near(model.elapsedSeconds, 60, 1e-6, 'time flown');
  assert.equal(model.sample().simTime, Date.UTC(2026, 11, 25, 18, 43, 0), 'the simulated clock has moved on by the minute');
});

test('wind carries the aircraft: track and ground speed follow the wind triangle', () => {
  // Heading east at 150 knots, 20 knots from the north. East 150, south 20.
  const model = new FlightModel({ headingTrue: 90, tasKt: 150, windFromTrue: 0, windKt: 20 });
  const start = { ...model.position };
  const sample = model.sample();
  near(sample.groundSpeedKt, Math.hypot(150, 20), 1e-9, 'ground speed');
  near(sample.trackTrue, 90 + (Math.atan2(20, 150) * 180) / Math.PI, 1e-9, 'track');
  fly(model, 360);
  near(distanceNm(start, model.position), Math.hypot(150, 20) / 10, 0.002, 'six minutes over the ground');
  near(bearingTrue(start, model.position), sample.trackTrue, 0.1, 'along the track, not the heading');
  assert.equal(model.headingTrue, 90, 'the heading is held; the wind is not corrected for');

  // A headwind slows it and a tailwind speeds it up, without changing the track.
  near(new FlightModel({ headingTrue: 90, tasKt: 150, windFromTrue: 90, windKt: 30 }).sample().groundSpeedKt, 120, 1e-9, 'headwind');
  near(new FlightModel({ headingTrue: 90, tasKt: 150, windFromTrue: 270, windKt: 30 }).sample().groundSpeedKt, 180, 1e-9, 'tailwind');
});

test('the autopilot turns to the bug the short way, within its bank, turn-rate and roll-rate limits, and does not overshoot', () => {
  for (const turn of [30, 90, 175, -90, -175]) {
    const model = new FlightModel({ headingTrue: 90, tasKt: 150 });
    model.setHeadingBug(90 + turn);
    let worst = 0;
    let wrongWay = 0;
    const limits = { maxBank: 0, maxTurnRate: 0, maxRollRate: 0 };
    for (let second = 0; second < 120; second++) {
      const part = fly(model, 1);
      limits.maxBank = Math.max(limits.maxBank, part.maxBank);
      limits.maxTurnRate = Math.max(limits.maxTurnRate, part.maxTurnRate);
      limits.maxRollRate = Math.max(limits.maxRollRate, part.maxRollRate);
      const left = turnAngle(model.headingTrue, 90 + turn);
      if (Math.sign(left) === -Math.sign(turn)) worst = Math.max(worst, Math.abs(left));
      if (Math.sign(turnAngle(90, model.headingTrue)) === -Math.sign(turn)) wrongWay += 1;
    }
    near(turnAngle(model.headingTrue, 90 + turn), 0, 0.01, `settled on the bug after a ${turn} degree turn`);
    assert.equal(wrongWay, 0, `a ${turn} degree turn goes the short way`);
    assert.ok(worst < 0.1, `overshoot of ${worst} degrees on a ${turn} degree turn`);
    // At 150 knots a three-degree-a-second turn needs 22.4 degrees of bank, less than the 25 allowed.
    assert.ok(limits.maxBank <= 22.4 + 1e-6, `bank reached ${limits.maxBank}`);
    assert.ok(limits.maxTurnRate <= 3 + 1e-6, `turn rate reached ${limits.maxTurnRate}`);
    assert.ok(limits.maxRollRate <= 5 + 1e-6, `roll rate reached ${limits.maxRollRate}`);
  }
});

test('a fast aircraft is held by the bank limit, a slow one by the turn rate', () => {
  const fast = new FlightModel({ headingTrue: 0, tasKt: 450 });
  assert.equal(fast.bankAvailableDeg, 25);
  fast.setHeadingBug(120);
  const fastLimits = fly(fast, 60);
  near(fastLimits.maxBank, 25, 1e-6, 'bank at 450 knots');
  near(fastLimits.maxTurnRate, 1.13, 0.01, 'which is only 1.13 degrees a second');

  const slow = new FlightModel({ headingTrue: 0, tasKt: 90 });
  near(slow.bankAvailableDeg, 13.89, 0.01, 'bank for a standard-rate turn at 90 knots');
  slow.setHeadingBug(120);
  near(fly(slow, 30).maxTurnRate, 3, 1e-6, 'turn rate at 90 knots');

  // With no turn-rate limit the bank limit alone applies.
  assert.equal(new FlightModel({ tasKt: 90, turnRateLimit: 0 }).bankAvailableDeg, 25);
  assert.equal(new FlightModel({ tasKt: 90, bankLimitDeg: 10 }).bankAvailableDeg, 10);
});

test('a turn takes about as long as its angle at the turn rate, plus the roll in and out', () => {
  const model = new FlightModel({ headingTrue: 90, tasKt: 150 });
  model.setHeadingBug(180);
  let seconds = 0;
  while (Math.abs(turnAngle(model.headingTrue, 180)) > 1 && seconds < 200) {
    fly(model, 0.5);
    seconds += 0.5;
  }
  // 90 degrees at three a second is 30 seconds. Rolling to 22 degrees at 5 a second costs a few more each way.
  assert.ok(seconds > 30 && seconds < 45, `the turn took ${seconds} seconds`);
});

test('the bug is magnetic: the aircraft settles on the bug plus the variation', () => {
  const model = new FlightModel({ headingTrue: 90, tasKt: 150, variationEast: 12 });
  assert.equal(model.headingBugMag, 78, 'the bug starts on the present heading');
  model.setHeadingBug(100);
  fly(model, 90);
  near(model.headingTrue, 112, 0.01, 'true heading');
  near(model.sample().headingMag, 100, 0.01, 'magnetic heading');
  assert.equal(model.slow().autopilot.headingBugMag, 100);
});

test('a bug that moves in whole degrees lands on the nearest one', () => {
  const stepped = new FlightModel({ headingTrue: 90, bugStepDeg: 1 });
  stepped.setHeadingBug(123.4);
  assert.equal(stepped.headingBugMag, 123);
  stepped.setHeadingBug(359.6);
  assert.equal(stepped.headingBugMag, 0, '359.6 rounds to 360, which is 0');
  const smooth = new FlightModel({ headingTrue: 90 });
  smooth.setHeadingBug(123.4);
  assert.equal(smooth.headingBugMag, 123.4);
  smooth.setHeadingBug(-30);
  assert.equal(smooth.headingBugMag, 330);
  smooth.setHeadingBug(Number.NaN);
  assert.equal(smooth.headingBugMag, 330, 'a value that is not a number is ignored');
});

test('with heading mode off the wings come level and the heading stays where it is', () => {
  const model = new FlightModel({ headingTrue: 90, tasKt: 150 });
  model.setHeadingBug(180);
  fly(model, 10);
  assert.ok(model.bankDeg > 15, 'in the turn');
  model.headingMode = false;
  fly(model, 20);
  near(model.bankDeg, 0, 0.01, 'bank');
  const heading = model.headingTrue;
  fly(model, 30);
  near(model.headingTrue, heading, 0.01, 'heading');
  assert.equal(model.slow().autopilot.headingMode, false);
});

test('nothing moves in a pause, and an aircraft on the ground stands still while time runs', () => {
  const paused = new FlightModel({ headingTrue: 90, tasKt: 150 });
  paused.paused = true;
  const before = paused.sample();
  paused.step(60);
  assert.deepEqual(paused.sample(), before);
  assert.equal(before.paused, true);

  const parked = new FlightModel({ headingTrue: 90, tasKt: 150, onGround: true, groundFt: 56 });
  const start = { ...parked.position };
  parked.setHeadingBug(180);
  parked.step(60);
  const sample = parked.sample();
  assert.deepEqual(parked.position, start);
  assert.equal(sample.groundSpeedKt, 0);
  assert.equal(sample.onGround, true);
  assert.equal(sample.altitudeFt, 56);
  assert.equal(sample.heightFt, 0);
  assert.equal(sample.trackTrue, 90, 'standing still, the track is the heading');
  assert.equal(sample.simTime, Date.UTC(2026, 11, 25, 18, 43, 0));
});

test('the same calls give the same flight, however the time is cut up', () => {
  // The bug is moved after 5 seconds and again after 60. Steps are counted, not summed, so that
  // both runs move it at exactly the same moment.
  const run = (dt: number): FlightModel => {
    const model = new FlightModel({ headingTrue: 90, tasKt: 180, windFromTrue: 300, windKt: 25, variationEast: -4 });
    const steps = Math.round(120 / dt);
    for (let step = 0; step < steps; step++) {
      if (step === Math.round(5 / dt)) model.setHeadingBug(200);
      if (step === Math.round(60 / dt)) model.setHeadingBug(140);
      model.step(dt);
    }
    return model;
  };
  const a = run(0.05);
  const b = run(0.05);
  assert.deepEqual(a.sample(), b.sample(), 'run twice, the flight is the same to the last bit');

  // A caller that comes round only twice a second (a busy host) still gets the same flight.
  const slow = run(0.5);
  near(turnAngle(a.headingTrue, slow.headingTrue), 0, 1e-6, 'heading');
  assert.ok(distanceNm(a.position, slow.position) < 1e-6, 'position');
});

test('rough air rolls the aircraft about and pushes it to neither side', () => {
  // The numbers behind the gusts once repeated themselves after a while and leaned to the left: the aircraft settled half a degree beside its bug, and
  // what the unit learned of it looked like a fault of the unit's.
  for (const [roughAirDegPerSec, lean] of [[3, 0.1], [5, 0.3]] as const) {
    const model = new FlightModel({ headingTrue: 90, tasKt: 250, roughAirDegPerSec });
    let [heading, bank, wander] = [0, 0, 0];
    const steps = 3 * 60 * 60 * 20;
    for (let step = 0; step < steps; step++) {
      model.step(0.05);
      heading += turnAngle(90, model.headingTrue);
      bank += model.bankDeg;
      wander += model.bankDeg ** 2;
    }
    near(heading / steps, 0, lean, `the heading over three hours, gusts of ${roughAirDegPerSec}`);
    near(bank / steps, 0, 0.1, `the bank over three hours, gusts of ${roughAirDegPerSec}`);
    assert.ok(Math.sqrt(wander / steps) > 1, 'and rough it is');
  }
});

test('a sample holds everything a link must deliver, in the contract\'s units', () => {
  const sample = new FlightModel({ altitudeFt: 12_000, groundFt: 2000, tasKt: 200 }).sample();
  assert.equal(sample.altitudeFt, 12_000);
  assert.equal(sample.heightFt, 10_000);
  assert.equal(sample.tasKt, 200);
  assert.ok(sample.iasKt !== null && sample.iasKt < 200 && sample.iasKt > 150, 'indicated airspeed is less than true at altitude');
  assert.ok(sample.mach !== null && sample.mach > 0.28 && sample.mach < 0.34);
  assert.equal(sample.onGround, false);
  assert.equal(sample.paused, false);
  for (const [name, value] of Object.entries(sample)) assert.notEqual(value, undefined, `${name} is set`);
});
