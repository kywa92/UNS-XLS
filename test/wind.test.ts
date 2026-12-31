import assert from 'node:assert/strict';
import { test } from 'node:test';

import { turnAngle, wrap360 } from '../src/core/geo/course.ts';
import type { Air, Motion } from '../src/core/guidance/wind.ts';
import { CALM, directionOf, headingForTrack, MIN_AIRSPEED_KT, speedOf, velocity, WIND_SETTLE_SECONDS, WindEstimate, windFrom, windVelocity } from '../src/core/guidance/wind.ts';

const RAD = Math.PI / 180;

function near(actual: number, expected: number, tolerance: number, message?: string): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? 'value'}: ${actual} is not within ${tolerance} of ${expected}`);
}

/**
 * How an aircraft moves that flies a heading at a true airspeed in a wind: worked out here with
 * sines and cosines of its own, apart from the unit's.
 */
function moving(headingTrue: number, tasKt: number, windFromTrue: number, windKt: number): { trackTrue: number; groundSpeedKt: number } {
  const north = tasKt * Math.cos(headingTrue * RAD) - windKt * Math.cos(windFromTrue * RAD);
  const east = tasKt * Math.sin(headingTrue * RAD) - windKt * Math.sin(windFromTrue * RAD);
  return { trackTrue: wrap360(Math.atan2(east, north) / RAD), groundSpeedKt: Math.hypot(north, east) };
}

/** A sample of an aircraft on a heading in a wind, and what the simulator says of the airspeed and the wind (left out: what it really is). */
function sample(headingTrue: number, tasKt: number, wind: { from: number; kt: number }, says: Partial<Motion> = {}): Motion {
  return { ...moving(headingTrue, tasKt, wind.from, wind.kt), headingTrue, tasKt, windFromTrue: wind.from, windKt: wind.kt, bankDeg: 0, ...says };
}

/** The air as an estimate has it now. Asked afresh each time: what one line found is no word on the next. */
function airOf(estimate: WindEstimate): Air | null {
  return estimate.air;
}

/** Feed an estimate the same sample ten times a second for a number of seconds. */
function hold(estimate: WindEstimate, motion: Motion, seconds: number, flying: boolean = true): void {
  for (let i = 0; i < seconds * 10; i++) estimate.update(motion, 0.1, flying);
}

// ------------------------------------------------------------- velocities

test('a wind is named by where it blows from, and moves the air the other way', () => {
  const northerly = windVelocity(0, 20);
  near(northerly.north, -20, 1e-9);
  near(northerly.east, 0, 1e-9);
  const westerly = windVelocity(270, 30);
  near(westerly.east, 30, 1e-9, 'a west wind carries to the east');
  near(westerly.north, 0, 1e-9);
  assert.deepEqual(velocity(90, 10).north.toFixed(9), '0.000000000');
  near(velocity(90, 10).east, 10, 1e-9);
  near(speedOf({ north: 3, east: 4 }), 5, 1e-12);
  near(directionOf({ north: -1, east: -1 }), 225, 1e-9);
  assert.equal(directionOf(CALM), 0, 'no speed leads nowhere: north, by convention');

  const back = windFrom(windVelocity(237, 41));
  near(back.fromTrue, 237, 1e-9, 'and back again');
  near(back.kt, 41, 1e-9);
  assert.deepEqual(windFrom(CALM), { fromTrue: 0, kt: 0 }, 'a calm blows from nowhere');
  near(windFrom(windVelocity(0, 15)).fromTrue, 0, 1e-9, 'a north wind is from 000, not from 360');
});

// ------------------------------------------------------- the wind triangle

test('the heading that gives a track: into the wind by the angle whose sine is the crosswind over the airspeed', () => {
  const still = headingForTrack(123, { tasKt: 150, wind: CALM });
  assert.deepEqual(still, { headingTrue: 123, groundSpeedKt: 150, held: true });

  // 100 knots through the air, track north, 50 knots straight from the right: thirty degrees into it, and 86.6 knots are left.
  const right = headingForTrack(0, { tasKt: 100, wind: windVelocity(90, 50) });
  near(right.headingTrue, 30, 1e-9);
  near(right.groundSpeedKt, 100 * Math.cos(30 * RAD), 1e-9);
  assert.equal(right.held, true);
  // From the left, the other way: 330.
  near(headingForTrack(0, { tasKt: 100, wind: windVelocity(270, 50) }).headingTrue, 330, 1e-9);

  // A wind along the track turns nothing and changes the speed.
  const head = headingForTrack(0, { tasKt: 100, wind: windVelocity(0, 20) });
  near(turnAngle(0, head.headingTrue), 0, 1e-9);
  near(head.groundSpeedKt, 80, 1e-9);
  near(headingForTrack(0, { tasKt: 100, wind: windVelocity(180, 20) }).groundSpeedKt, 120, 1e-9, 'a tailwind');

  // A quartering wind: 120 knots, track east, 30 knots from the north-east.
  const quartering = headingForTrack(90, { tasKt: 120, wind: windVelocity(45, 30) });
  const crab = Math.asin((30 * Math.sin(45 * RAD)) / 120) / RAD;
  near(crab, 10.18, 0.005, 'ten degrees');
  near(quartering.headingTrue, 90 - crab, 1e-9, 'to the left, where the wind comes from');
  near(quartering.groundSpeedKt, 120 * Math.cos(crab * RAD) - 30 * Math.cos(45 * RAD), 1e-9);
  near(quartering.groundSpeedKt, 96.9, 0.05);
});

test('whatever the wind, the aircraft on that heading does go along the track, at that speed', () => {
  // Held against the aircraft's motion as this file works it out for itself.
  let seed = 7;
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  for (let i = 0; i < 2000; i++) {
    const track = random() * 360;
    const tas = 60 + random() * 440;
    const from = random() * 360;
    const kt = random() * tas * 0.9;
    const crabbed = headingForTrack(track, { tasKt: tas, wind: windVelocity(from, kt) });
    assert.equal(crabbed.held, true, `${tas.toFixed(0)} kt in ${kt.toFixed(0)} kt of wind`);
    const goes = moving(crabbed.headingTrue, tas, from, kt);
    near(turnAngle(track, goes.trackTrue), 0, 1e-7, `track ${track.toFixed(1)} with wind ${from.toFixed(0)}/${kt.toFixed(0)} at ${tas.toFixed(0)} kt`);
    near(goes.groundSpeedKt, crabbed.groundSpeedKt, 1e-7);
  }
});

test('a wind too strong for the aircraft: the nearest heading, and the word that the track is not held', () => {
  // 40 knots through the air and 50 across: square into the wind is the best it can do.
  const across = headingForTrack(0, { tasKt: 40, wind: windVelocity(90, 50) });
  near(across.headingTrue, 90, 1e-9);
  assert.equal(across.held, false);
  near(across.groundSpeedKt, 0, 1e-9, 'and it makes no way along the track');
  near(headingForTrack(0, { tasKt: 40, wind: windVelocity(270, 50) }).headingTrue, 270, 1e-9);
  // Just enough airspeed to hold it: a crab of ninety degrees, less a hair.
  assert.equal(headingForTrack(0, { tasKt: 50.001, wind: windVelocity(100, 50) }).held, true);

  // A headwind stronger than the aircraft is fast: it points along the track and goes backwards.
  const backwards = headingForTrack(0, { tasKt: 40, wind: windVelocity(0, 60) });
  near(turnAngle(0, backwards.headingTrue), 0, 1e-9);
  near(backwards.groundSpeedKt, -20, 1e-9);
  assert.equal(backwards.held, false);
  assert.equal(headingForTrack(0, { tasKt: 40, wind: windVelocity(0, 40) }).held, false, 'standing still over the ground is not holding a track either');

  const none = headingForTrack(77, { tasKt: 0, wind: windVelocity(0, 10) });
  assert.equal(none.held, false, 'an aircraft with no airspeed holds nothing');
  assert.equal(none.headingTrue, 77);
  // Not even where the wind happens to carry it along the track.
  const adrift = headingForTrack(0, { tasKt: 0, wind: windVelocity(180, 10) });
  near(adrift.groundSpeedKt, 10, 1e-9);
  assert.equal(adrift.held, false);
  // A crosswind stronger than the aircraft is fast, with wind behind it too: it makes headway, and still does not hold the track.
  const blown = headingForTrack(0, { tasKt: 40, wind: windVelocity(120, 58) });
  assert.ok(58 * Math.sin(120 * RAD) > 40 && blown.groundSpeedKt > 20, `${blown.groundSpeedKt.toFixed(1)} kt along the track`);
  assert.equal(blown.held, false);
});

// ------------------------------------------------------- the wind estimate

test('the wind is the simulator\'s from the first sample on, and nothing is known before one', () => {
  const estimate = new WindEstimate();
  assert.equal(airOf(estimate), null);
  estimate.update(sample(90, 150, { from: 300, kt: 18 }), 0, true);
  const air = airOf(estimate);
  assert.ok(air !== null);
  assert.equal(air.tasKt, 150);
  near(windFrom(air.wind).fromTrue, 300, 1e-9);
  near(windFrom(air.wind).kt, 18, 1e-9);
  // What the aircraft shows agrees with what the simulator says, so nothing moves.
  hold(estimate, sample(90, 150, { from: 300, kt: 18 }), 60);
  near(windFrom(airOf(estimate)?.wind ?? CALM).kt, 18, 1e-9);
  near(windFrom(airOf(estimate)?.wind ?? CALM).fromTrue, 300, 1e-9);
});

test('a simulator whose wind is not the wind that moves the aircraft is corrected by what the aircraft shows', () => {
  // The aircraft flies in 40 knots from 180; the simulator says calm.
  const real = { from: 180, kt: 40 };
  const told = sample(90, 150, real, { windFromTrue: 0, windKt: 0 });
  const estimate = new WindEstimate();
  estimate.update(told, 0, true);
  near(windFrom(airOf(estimate)?.wind ?? CALM).kt, 0, 1e-9, 'at first: as the simulator says');
  // One settling time brings it most of the way (all but 1/e), five of them all of it.
  hold(estimate, told, WIND_SETTLE_SECONDS);
  near(windFrom(airOf(estimate)?.wind ?? CALM).kt, 40 * (1 - Math.exp(-1)), 0.2);
  hold(estimate, told, WIND_SETTLE_SECONDS * 6);
  const settled = windFrom(airOf(estimate)?.wind ?? CALM);
  near(settled.kt, 40, 0.1);
  near(settled.fromTrue, 180, 0.2);
  // And the heading worked out for the track the aircraft is on is then the heading it has.
  const air = airOf(estimate);
  assert.ok(air !== null);
  near(turnAngle(90, headingForTrack(told.trackTrue, air).headingTrue), 0, 0.05);

  // A simulator that has the wind the wrong way round is no worse.
  const reversed = sample(90, 150, real, { windFromTrue: 0, windKt: 40 });
  const other = new WindEstimate();
  hold(other, reversed, 60);
  near(windFrom(airOf(other)?.wind ?? CALM).fromTrue, 180, 0.2);
  near(windFrom(airOf(other)?.wind ?? CALM).kt, 40, 0.1);
});

test('when the simulator\'s wind changes, the unit\'s follows at once, and keeps what it had learned', () => {
  // The simulator is 10 knots short of the wind that moves the aircraft.
  const estimate = new WindEstimate();
  hold(estimate, sample(0, 200, { from: 90, kt: 30 }, { windKt: 20 }), 80);
  near(windFrom(airOf(estimate)?.wind ?? CALM).kt, 30, 0.05);
  // The aircraft climbs into another wind: 60 knots from 090 really, and the simulator says 50. One sample, and no time gone by.
  estimate.update(sample(0, 200, { from: 90, kt: 60 }, { windKt: 50 }), 0, true);
  near(windFrom(airOf(estimate)?.wind ?? CALM).kt, 60, 0.05, 'the new wind, with the 10 knots that were learned');
});

test('a simulator that reports no wind: the wind is what the aircraft shows', () => {
  const real = { from: 250, kt: 55 };
  const silent = sample(20, 240, real, { windFromTrue: null, windKt: null });
  const estimate = new WindEstimate();
  estimate.update(silent, 0, true);
  near(speedOf(airOf(estimate)?.wind ?? { north: 9, east: 9 }), 0, 1e-9, 'nothing to begin with');
  hold(estimate, silent, 60);
  near(windFrom(airOf(estimate)?.wind ?? CALM).kt, 55, 0.1);
  near(windFrom(airOf(estimate)?.wind ?? CALM).fromTrue, 250, 0.1);
  // Half a wind is no wind: a direction with no speed, or a speed with no direction.
  const half = new WindEstimate();
  half.update(sample(20, 240, real, { windKt: null }), 0, true);
  near(speedOf(airOf(half)?.wind ?? { north: 9, east: 9 }), 0, 1e-9);
  half.reset();
  half.update(sample(20, 240, real, { windFromTrue: null }), 0, true);
  near(speedOf(airOf(half)?.wind ?? { north: 9, east: 9 }), 0, 1e-9);
});

test('the wind does not leap when the simulator begins to report one, or ceases to', () => {
  const real = { from: 250, kt: 55 };
  const estimate = new WindEstimate();
  hold(estimate, sample(20, 240, real, { windFromTrue: null, windKt: null }), 80);
  const learned = windFrom(airOf(estimate)?.wind ?? CALM);
  near(learned.kt, 55, 0.05);
  // Now the simulator reports one, and a wrong one: 20 knots from the north. The unit's wind stays where it was.
  estimate.update(sample(20, 240, real, { windFromTrue: 0, windKt: 20 }), 0, true);
  near(windFrom(airOf(estimate)?.wind ?? CALM).kt, learned.kt, 1e-9);
  near(windFrom(airOf(estimate)?.wind ?? CALM).fromTrue, learned.fromTrue, 1e-9);
  // And when it stops again.
  estimate.update(sample(20, 240, real, { windFromTrue: null, windKt: null }), 0, true);
  near(windFrom(airOf(estimate)?.wind ?? CALM).kt, learned.kt, 1e-9);
  near(windFrom(airOf(estimate)?.wind ?? CALM).fromTrue, learned.fromTrue, 1e-9);
});

test('a simulator that reports no true airspeed: it is what the wind leaves of the motion over the ground', () => {
  assert.equal(MIN_AIRSPEED_KT, 30);
  const real = { from: 135, kt: 45 };
  const estimate = new WindEstimate();
  estimate.update(sample(300, 180, real, { tasKt: null }), 0, true);
  near(airOf(estimate)?.tasKt ?? 0, 180, 1e-6, 'the ground speed with the reported wind taken from it');
  // An airspeed that cannot be one is as good as none.
  const slow = new WindEstimate();
  slow.update(sample(300, 180, real, { tasKt: MIN_AIRSPEED_KT - 0.1 }), 0, true);
  near(airOf(slow)?.tasKt ?? 0, 180, 1e-6);
  const just = new WindEstimate();
  just.update(sample(300, MIN_AIRSPEED_KT, real), 0, true);
  assert.equal(airOf(just)?.tasKt, MIN_AIRSPEED_KT, 'thirty knots is an airspeed');
});

test('with neither wind nor airspeed from the simulator, what is left is the drift', () => {
  const real = { from: 0, kt: 40 };
  const bare = sample(90, 150, real, { tasKt: null, windFromTrue: null, windKt: null });
  const estimate = new WindEstimate();
  hold(estimate, bare, 80);
  const air = airOf(estimate);
  assert.ok(air !== null);
  // For the track the aircraft is on, the heading worked out is the heading it has: the crosswind is known.
  near(turnAngle(90, headingForTrack(bare.trackTrue, air).headingTrue), 0, 0.05);
  // The wind along the heading is not: the airspeed is taken to be about the ground speed.
  near(air.tasKt, bare.groundSpeedKt, 3);
});

test('nothing is learned in a turn, on the ground, or in no time', () => {
  const real = { from: 180, kt: 40 };
  const told = sample(90, 150, real, { windFromTrue: 0, windKt: 0 });
  const banked = new WindEstimate();
  hold(banked, { ...told, bankDeg: 5.1 }, 60);
  near(speedOf(airOf(banked)?.wind ?? { north: 9, east: 9 }), 0, 1e-9, 'banked more than five degrees: the simulator\'s wind stands');
  hold(banked, { ...told, bankDeg: -5.1 }, 60);
  near(speedOf(airOf(banked)?.wind ?? { north: 9, east: 9 }), 0, 1e-9, 'to either side');
  hold(banked, { ...told, bankDeg: -5 }, 60);
  near(windFrom(airOf(banked)?.wind ?? CALM).kt, 40, 0.1, 'at five degrees it counts as straight');

  const grounded = new WindEstimate();
  hold(grounded, told, 60, false);
  near(speedOf(airOf(grounded)?.wind ?? { north: 9, east: 9 }), 0, 1e-9, 'on the ground the wheels decide');
  assert.equal(airOf(grounded)?.tasKt, 150, 'the airspeed is the simulator\'s all the same');
  // An aircraft that stands on the ground in a gale has no airspeed for the unit, whatever blows over it.
  const parked = new WindEstimate();
  parked.update({ trackTrue: 0, groundSpeedKt: 0, headingTrue: 0, tasKt: 0, windFromTrue: 270, windKt: 45, bankDeg: 0 }, 0.1, false);
  assert.equal(airOf(parked), null);

  const frozen = new WindEstimate();
  for (let i = 0; i < 600; i++) frozen.update(told, 0, true);
  near(speedOf(airOf(frozen)?.wind ?? { north: 9, east: 9 }), 0, 1e-9, 'samples with no time between them');
});

test('where the simulator gives no bank, a turn is seen by the heading changing', () => {
  const real = { from: 180, kt: 40 };
  // The heading goes round at three degrees a second: each sample disagrees with the last, and nothing is made of them.
  const turning = new WindEstimate();
  for (let i = 0; i < 600; i++) turning.update(sample(i * 0.3, 150, real, { windFromTrue: 0, windKt: 0, bankDeg: null }), 0.1, true);
  near(speedOf(airOf(turning)?.wind ?? { north: 9, east: 9 }), 0, 1e-9);
  // A heading that wanders by a third of a degree a second is flying straight.
  const wandering = new WindEstimate();
  for (let i = 0; i < 600; i++) wandering.update(sample(90 + (i % 2) * 0.03, 150, real, { windFromTrue: 0, windKt: 0, bankDeg: null }), 0.1, true);
  near(windFrom(airOf(wandering)?.wind ?? CALM).kt, 40, 0.5);
  // Half a degree a second is the line: just over it, nothing is learned.
  const over = new WindEstimate();
  for (let i = 0; i < 600; i++) over.update(sample(i * 0.051, 150, real, { windFromTrue: 0, windKt: 0, bankDeg: null }), 0.1, true);
  near(speedOf(airOf(over)?.wind ?? { north: 9, east: 9 }), 0, 1e-9);
});

test('an aircraft too slow through the air to tell: no air at all, and none after a reset', () => {
  const estimate = new WindEstimate();
  // No airspeed from the simulator, and 20 knots over the ground in a calm.
  estimate.update({ trackTrue: 0, groundSpeedKt: 20, headingTrue: 0, tasKt: null, windFromTrue: null, windKt: null, bankDeg: 0 }, 0.1, true);
  assert.equal(airOf(estimate), null);
  estimate.update(sample(90, 150, { from: 300, kt: 18 }), 0.1, true);
  assert.ok(airOf(estimate) !== null);
  estimate.reset();
  assert.equal(airOf(estimate), null);
  // What was learned is forgotten with it.
  const told = sample(90, 150, { from: 180, kt: 40 }, { windFromTrue: 0, windKt: 0 });
  hold(estimate, told, 80);
  near(windFrom(airOf(estimate)?.wind ?? CALM).kt, 40, 0.1);
  estimate.reset();
  estimate.update(told, 0, true);
  near(speedOf(airOf(estimate)?.wind ?? { north: 9, east: 9 }), 0, 1e-9);
  // An aircraft that has shown its air and then slows to nothing has none any more: not the air it had.
  estimate.update({ trackTrue: 0, groundSpeedKt: 5, headingTrue: 0, tasKt: 5, windFromTrue: 0, windKt: 0, bankDeg: 0 }, 0.1, true);
  assert.equal(airOf(estimate), null);
  // After a reset the heading before it is forgotten too: without a bank, the first sample cannot say whether the aircraft turns.
  const blind = { ...told, bankDeg: null };
  for (let i = 0; i < 50; i++) estimate.update(blind, 0.1, true);
  const learned = windFrom(airOf(estimate)?.wind ?? CALM).kt;
  assert.ok(learned > 10, 'flying straight, it learns');
  estimate.reset();
  estimate.update(blind, 0.1, true);
  near(speedOf(airOf(estimate)?.wind ?? { north: 9, east: 9 }), 0, 1e-9, 'a first sample, on the very heading of the last one before the reset: nothing made of it');
  estimate.update(blind, 0.1, true);
  assert.ok(speedOf(airOf(estimate)?.wind ?? CALM) > 0.1, 'the second is seen to fly straight, and teaches');
});
