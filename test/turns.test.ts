import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bearingTrue, turnAngle, wrap360 } from '../src/core/geo/course.ts';
import type { Position } from '../src/core/geo/position.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import type { TurnProfile } from '../src/core/guidance/turn.ts';
import {
  bankOfTurnRate, DEFAULT_TURN_PROFILE, FLY_BY_LIMIT_DEG, leadDistanceInWindNm, leadDistanceNm, responseSeconds, settleSeconds,
  turnBankDeg, turnRadiusNm, turnRateDegPerSec, turnRateOfBank, turnTowards,
} from '../src/core/guidance/turn.ts';
import { CALM, windVelocity } from '../src/core/guidance/wind.ts';
import { crabbedHeading } from './support/corner.ts';

const RAD = Math.PI / 180;
const KNOT = 1852 / 3600; // metres a second
const G = 9.80665;

function near(actual: number, expected: number, tolerance: number, message?: string): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? 'value'}: ${actual} is not within ${tolerance} of ${expected}`);
}

/** The rate of a coordinated turn in degrees a second, from the physics: g times the tangent of the bank over the speed. */
function rateOf(bankDeg: number, tasKt: number): number {
  return ((G * Math.tan(bankDeg * RAD)) / (tasKt * KNOT)) / RAD;
}

/** The bank of the ordinary autopilot at a speed: 25 degrees, or less where that would turn faster than three degrees a second. */
function ordinaryBank(tasKt: number): number {
  return Math.min(25, Math.atan((3 * RAD * tasKt * KNOT) / G) / RAD);
}

// ---------------------------------------------------------------- the model

test('the ordinary autopilot, and what follows from its figures at a speed', () => {
  assert.deepEqual({ ...DEFAULT_TURN_PROFILE }, { bankLimitDeg: 25, turnRateLimit: 3, rollRateDegPerSec: 5, bankPerDegree: 1.5 });
  near(bankOfTurnRate(3, 150), ordinaryBank(150), 1e-9);
  near(bankOfTurnRate(3, 150), 22.4, 0.05, 'a standard-rate turn at 150 knots');
  near(turnRateOfBank(25, 250), rateOf(25, 250), 1e-9);
  near(turnRateOfBank(25, 250), 2.04, 0.005, '25 degrees of bank at 250 knots: two degrees a second');
  assert.equal(turnRateOfBank(25, 0), 0, 'an aircraft that does not move through the air does not turn');
  near(turnRateDegPerSec(150), 3, 1e-9, 'below about 170 knots the rate of turn is the limit');
  near(turnRateDegPerSec(450), rateOf(25, 450), 1e-9, 'above it the bank');
  near(turnRateDegPerSec(450), 1.13, 0.005);
  // The radius through the air: the speed over the rate of turn.
  near(turnRadiusNm(250), 250 / 3600 / (rateOf(25, 250) * RAD), 1e-9);
});

test('how long the heading takes to settle on the bug, and how far a turn lags', () => {
  // With a degree and a half of bank for each degree still to turn, what is left to turn shrinks by the same share
  // in every stretch of V / (g x 1.5) seconds: 5.2 at 150 knots, 15.7 at 450. And a second for the autopilot to begin.
  for (const tas of [120, 150, 250, 450]) near(settleSeconds(tas), 1 + (tas * KNOT) / (G * 1.5), 1e-9, `${tas} kt`);
  near(settleSeconds(150), 6.25, 0.005);
  near(settleSeconds(450), 16.74, 0.005);
  near(settleSeconds(250, { ...DEFAULT_TURN_PROFILE, bankPerDegree: 3 }), 1 + (250 * KNOT) / (G * 3), 1e-9, 'an autopilot that turns twice as hard settles in half the time');
  assert.equal(settleSeconds(250, { ...DEFAULT_TURN_PROFILE, bankPerDegree: 0 }), 0, 'one that is on its heading at once');
  near(settleSeconds(250, { ...DEFAULT_TURN_PROFILE, bankPerDegree: 0.5 }), 1 + (250 * KNOT) / (G * 0.5), 1e-9, 'and one that turns gently for what is left: half a minute at 250 knots');

  // A turn is behind by half the time the bank takes to come on and half of what the heading takes to settle.
  for (const tas of [120, 150, 250, 450]) near(responseSeconds(tas), (ordinaryBank(tas) / 5 + settleSeconds(tas)) / 2, 1e-9, `${tas} kt`);
  near(responseSeconds(250), 7.37, 0.005);
  near(responseSeconds(450), 10.87, 0.005);
  const instant: TurnProfile = { bankLimitDeg: 30, turnRateLimit: 0, rollRateDegPerSec: 0, bankPerDegree: 0 };
  assert.equal(responseSeconds(250, instant), 0, 'an autopilot that has its bank on at once and is on its heading at once');
  near(responseSeconds(250, { ...instant, rollRateDegPerSec: 10 }), 30 / 10 / 2, 1e-9, 'the roll alone');
  near(responseSeconds(250, { ...instant, rollRateDegPerSec: 0.5 }), 30 / 0.5 / 2, 1e-9, 'a roll of half a degree a second: a minute to get the bank on');
});

// ------------------------------------------------------ the lead in a wind

/**
 * Where a turn ends that begins `leadNm` before the waypoint: how far to the right of the next leg, in
 * nautical miles. Worked out here by moving the aircraft a hundredth of a second at a time over flat
 * ground with the waypoint at its middle: straight on while the autopilot responds, then round at the
 * rate of turn from the heading that holds the first track to the heading that holds the second.
 */
function endsBeside(leadNm: number, arriving: number, leaving: number, tas: number, windFromTrue: number, windKt: number, rate: number, response: number): number {
  const windEast = -windKt * Math.sin(windFromTrue * RAD);
  const windNorth = -windKt * Math.cos(windFromTrue * RAD);
  const first = crabbedHeading(arriving, tas, windFromTrue, windKt);
  const second = crabbedHeading(leaving, tas, windFromTrue, windKt);
  let east = -leadNm * Math.sin(arriving * RAD);
  let north = -leadNm * Math.cos(arriving * RAD);
  const dt = 0.01;
  const move = (heading: number): void => {
    east += ((tas * Math.sin(heading * RAD) + windEast) * dt) / 3600;
    north += ((tas * Math.cos(heading * RAD) + windNorth) * dt) / 3600;
  };
  for (let t = 0; t < response - dt / 2; t += dt) move(first);
  const swing = turnAngle(first, second);
  const steps = Math.round(Math.abs(swing) / rate / dt);
  for (let i = 0; i < steps; i++) move(first + (swing * (i + 0.5)) / steps);
  // To the right of the leg that leaves the waypoint.
  return east * Math.cos(leaving * RAD) - north * Math.sin(leaving * RAD);
}

/** The lead at which the turn ends on the next leg, found by halving. */
function leadByTrial(arriving: number, leaving: number, tas: number, windFromTrue: number, windKt: number): number {
  const rate = rateOf(ordinaryBank(tas), tas);
  const response = responseSeconds(tas);
  // The response is the unit's figure, and it is stepped through here: one that is no response of an autopilot must not take all day.
  assert.ok(response > 0 && response < 60, `a response of ${response} seconds`);
  const side = turnAngle(arriving, leaving) < 0 ? -1 : 1;
  let low = -5;
  let high = 60;
  for (let i = 0; i < 60; i++) {
    const middle = (low + high) / 2;
    // Begun too late, a right turn ends to the left of the next leg.
    if (endsBeside(middle, arriving, leaving, tas, windFromTrue, windKt, rate, response) * side < 0) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

test('in still air the turn begins before the waypoint by what the turn and the autopilot take', () => {
  const radius = turnRadiusNm(250);
  const response = (250 * responseSeconds(250)) / 3600;
  near(radius, 250 ** 2 / (68625 * Math.tan(25 * RAD)), 0.001, 'the radius at 25 degrees of bank');
  near(leadDistanceNm(250, 90, 1000), radius + response, 1e-9, 'a right angle: the radius, and what the aircraft covers while the autopilot responds');
  near(leadDistanceNm(250, 90, 1000), 2.47, 0.005);
  near(leadDistanceNm(250, -90, 1000), radius + response, 1e-9, 'either way');
  near(leadDistanceNm(250, 0, 1000), response, 1e-9, 'straight on: the response alone');
  near(leadDistanceNm(250, 60, 1000), radius * Math.tan(30 * RAD) + response, 1e-9, 'sixty degrees');
  near(leadDistanceNm(250, FLY_BY_LIMIT_DEG, 1000), radius * Math.tan(60 * RAD) + response, 1e-9, 'up to 120 degrees the waypoint is flown by');
  assert.equal(leadDistanceNm(250, FLY_BY_LIMIT_DEG + 1, 1000), 0, 'a sharper turn begins at the waypoint');
  assert.equal(leadDistanceNm(250, -150, 1000), 0);
  near(leadDistanceNm(250, 90, 3), 1.5, 1e-9, 'never more than half of the shorter leg');
  assert.equal(leadDistanceNm(0, 90, 1000), 0, 'an aircraft that stands still turns on the spot');
  assert.ok(leadDistanceNm(450, 90, 1000) > leadDistanceNm(250, 90, 1000) && leadDistanceNm(250, 90, 1000) > leadDistanceNm(120, 90, 1000), 'the faster, the earlier');
  // The same figure, found by moving the aircraft through the turn step by step.
  for (const [tas, change] of [[120, 45], [250, 90], [250, -30], [450, 115]] as const) {
    near(leadDistanceNm(tas, change, 1000), leadByTrial(0, wrap360(change), tas, 0, 0), 0.002, `${tas} kt, ${change} degrees`);
  }
});

test('with no wind the reckoning in a wind is the reckoning in still air', () => {
  for (const tas of [100, 180, 250, 450]) {
    for (const change of [-120, -90, -45, -10, -0.5, 0, 0.5, 5, 30, 60, 90, 119]) {
      for (const arriving of [0, 77, 200, 359]) {
        const air = { tasKt: tas, wind: CALM };
        near(leadDistanceInWindNm(arriving, wrap360(arriving + change), air, 1000), leadDistanceNm(tas, change, 1000), 1e-9, `${tas} kt, from ${arriving} by ${change}`);
      }
    }
  }
});

test('a wind moves the place where the turn has to begin: later into the wind, earlier with the wind behind on the new leg', () => {
  // 250 knots, north and then east, a right angle. In still air 2.47 nautical miles before the waypoint.
  const lead = (from: number, kt: number): number => leadDistanceInWindNm(0, 90, { tasKt: 250, wind: windVelocity(from, kt) }, 1000);
  near(lead(0, 0), 2.47, 0.005);
  // Sixty knots from the west: behind the aircraft on the new leg. It is carried on eastwards through the turn.
  assert.ok(lead(270, 60) > lead(0, 0) + 0.3, `with the wind behind on the new leg: ${lead(270, 60).toFixed(2)} NM`);
  // From the east: the new leg is into the wind, and the turn comes out tight.
  assert.ok(lead(90, 60) < lead(0, 0) - 0.3, `into the wind: ${lead(90, 60).toFixed(2)} NM`);
  // From the south: a tailwind on the way in. The aircraft arrives faster and is carried past the corner.
  assert.ok(lead(180, 60) > lead(0, 0) + 0.3, `a tailwind on the way in: ${lead(180, 60).toFixed(2)} NM`);
  assert.ok(lead(0, 60) < lead(0, 0) - 0.3, `a headwind on the way in: ${lead(0, 60).toFixed(2)} NM`);
  // The stronger the wind, the more.
  assert.ok(lead(270, 100) > lead(270, 60) && lead(270, 60) > lead(270, 20));
  // A mirror image is the same turn: left for right, and the wind from the other side.
  near(leadDistanceInWindNm(0, 270, { tasKt: 250, wind: windVelocity(90, 60) }, 1000), lead(270, 60), 1e-9);
});

test('the lead in a wind is where a turn flown step by step does end on the next leg', () => {
  // Held against the aircraft moved through the turn a hundredth of a second at a time: the arc through the air and the wind's drift.
  const cases: Array<[tas: number, arriving: number, change: number, windFrom: number, windKt: number]> = [
    [250, 0, 90, 270, 60],
    [250, 0, 90, 90, 60],
    [250, 40, 90, 220, 60],
    [250, 40, -90, 130, 60],
    [120, 40, 115, 310, 60],
    [120, 300, -60, 20, 45],
    [450, 180, 30, 250, 120],
    [450, 90, 110, 0, 100],
    [180, 10, 10, 100, 70],
    // So fast that the aircraft turns at less than a degree a second: 700 knots at 25 degrees of bank.
    [700, 0, 90, 270, 100],
    [700, 200, -60, 0, 0],
    // So slow, into so strong a wind, that the heading swings a third of what the track turns.
    [90, 350, 20, 0, 60],
  ];
  for (const [tas, arriving, change, windFromTrue, windKt] of cases) {
    const leaving = wrap360(arriving + change);
    const reckoned = leadDistanceInWindNm(arriving, leaving, { tasKt: tas, wind: windVelocity(windFromTrue, windKt) }, 1000);
    const tried = leadByTrial(arriving, leaving, tas, windFromTrue, windKt);
    near(reckoned, tried, 0.003, `${tas} kt from ${arriving} by ${change} in ${windFromTrue}/${windKt}`);
    assert.ok(reckoned > 0, 'and it is a distance before the waypoint');
  }
  // The last of them: the two headings. The turn that is reckoned is the turn of the heading, not of the track.
  const first = crabbedHeading(350, 90, 0, 60);
  const second = crabbedHeading(10, 90, 0, 60);
  near(turnAngle(first, second), 6.7, 0.05, `the heading goes from ${first.toFixed(1)} to ${second.toFixed(1)} for a track that turns by twenty degrees`);
});

test('the lead in a wind: its limits', () => {
  const air = { tasKt: 250, wind: windVelocity(270, 60) };
  assert.equal(leadDistanceInWindNm(0, 121, air, 1000), 0, 'a turn of more than 120 degrees begins at the waypoint');
  assert.equal(leadDistanceInWindNm(0, 239, air, 1000), 0, 'the other way round as well');
  assert.ok(leadDistanceInWindNm(0, 120, air, 1000) > 0);
  near(leadDistanceInWindNm(0, 90, air, 3), 1.5, 1e-9, 'never more than half of the shorter leg');
  // Straight on: what the aircraft covers while the autopilot responds, at the speed the wind leaves it over the ground.
  near(leadDistanceInWindNm(0, 0, { tasKt: 250, wind: windVelocity(0, 50) }, 1000), (200 * responseSeconds(250)) / 3600, 1e-9);
  near(leadDistanceInWindNm(0, 0, { tasKt: 250, wind: windVelocity(0, 50) }, 0.2), 0.1, 1e-9, 'and that too within the room there is');
  // An autopilot that does not bank does not turn: the response alone.
  const stiff: TurnProfile = { ...DEFAULT_TURN_PROFILE, bankLimitDeg: 0 };
  near(leadDistanceInWindNm(0, 90, { tasKt: 250, wind: CALM }, 1000, stiff), (250 * responseSeconds(250, stiff)) / 3600, 1e-9);
  // A wind that the aircraft cannot hold one of the tracks in: the figure for still air.
  const gale = { tasKt: 60, wind: windVelocity(270, 70) };
  near(leadDistanceInWindNm(0, 90, gale, 1000), leadDistanceNm(60, 90, 1000), 1e-9);
  // A wind that would have the turn end before it began asks for no lead at all, not for a negative one.
  for (const from of [0, 45, 90, 135, 180, 225, 270, 315]) {
    for (const change of [-110, -30, 30, 110]) {
      const lead = leadDistanceInWindNm(0, wrap360(change), { tasKt: 70, wind: windVelocity(from, 60) }, 1000);
      assert.ok(lead >= 0 && Number.isFinite(lead), `wind from ${from}, turn ${change}: ${lead}`);
    }
  }
});

// ----------------------------------------------- the turn towards a waypoint

/** A place as nautical miles east and north of another, over ground taken to be flat: good to a part in a thousand over a few miles. */
function flat(origin: Position, place: Position): { east: number; north: number } {
  return { east: (place.lon - origin.lon) * 60 * Math.cos(origin.lat * RAD), north: (place.lat - origin.lat) * 60 };
}

test('a turn towards a waypoint straight behind, in still air: half a circle and a little more', () => {
  const here: Position = { lat: 35, lon: -100 };
  const behind: Position = { lat: 34.5, lon: -100 }; // thirty miles south
  const air = { tasKt: 250, wind: CALM };
  const turn = turnTowards(here, 0, behind, air);
  const ends = turn?.end ?? null;
  assert.ok(ends !== null);
  const radius = turnRadiusNm(250);
  const straight = (250 * responseSeconds(250)) / 2 / 3600;
  // Straight on for half the autopilot's response, then round to the right: on a circle whose middle is a radius to the east of there.
  const at = flat(here, ends);
  near(Math.hypot(at.east - radius, at.north - straight), radius, 0.02, 'on the circle');
  assert.ok(at.east > 1.9 * radius && at.east < 2.05 * radius, `the far side of it: ${at.east.toFixed(2)} NM east for a radius of ${radius.toFixed(2)}`);
  // And from there the waypoint lies along the circle's tangent: the aircraft goes straight at it.
  const target = flat(here, behind);
  const spoke = { east: at.east - radius, north: at.north - straight };
  const onward = { east: target.east - at.east, north: target.north - at.north };
  near((spoke.east * onward.east + spoke.north * onward.north) / (radius * Math.hypot(onward.east, onward.north)), 0, 0.01, 'the tangent');
  near(turnAngle(180, bearingTrue(ends, behind)), 7.6, 0.6, 'a few degrees past south, since the turn has carried the aircraft four miles east');
  near(turn?.degrees ?? 0, 187.6, 1.5, 'and it has turned as far round as that');
});

test('the turn goes the short way round, and the wind carries it', () => {
  const here: Position = { lat: 35, lon: -100 };
  const air = { tasKt: 250, wind: CALM };
  const toTheLeft = turnTowards(here, 0, { lat: 35, lon: -100.6 }, air)?.end ?? null;
  const toTheRight = turnTowards(here, 0, { lat: 35, lon: -99.4 }, air)?.end ?? null;
  assert.ok(toTheLeft !== null && toTheRight !== null);
  assert.ok(flat(here, toTheLeft).east < -0.5, 'a waypoint to the west: round by the left');
  assert.ok(flat(here, toTheRight).east > 0.5, 'one to the east: round by the right');
  near(flat(here, toTheLeft).east, -flat(here, toTheRight).east, 0.01, 'the two are mirror images');
  near(flat(here, toTheLeft).north, flat(here, toTheRight).north, 0.01);

  // Thirty miles behind, with 60 knots from the south: the aircraft is blown north for as long as the turn takes.
  const behind: Position = { lat: 34.5, lon: -100 };
  const calm = turnTowards(here, 0, behind, air)?.end ?? null;
  const blown = turnTowards(here, 0, behind, { tasKt: 250, wind: windVelocity(180, 60) })?.end ?? null;
  assert.ok(calm !== null && blown !== null);
  const seconds = 180 / rateOf(25, 250);
  const carried = flat(here, blown).north - flat(here, calm).north;
  assert.ok(carried > (0.7 * 60 * seconds) / 3600 && carried < (1.4 * 60 * seconds) / 3600, `carried ${carried.toFixed(2)} NM north in a turn of about ${seconds.toFixed(0)} seconds`);
  // And a wind from the north holds it back.
  const held = turnTowards(here, 0, behind, { tasKt: 250, wind: windVelocity(0, 60) })?.end ?? null;
  assert.ok(held !== null && flat(here, held).north < flat(here, calm).north - 0.5);
});

test('no turn leads to a waypoint inside the turn, and none for an aircraft that cannot turn or cannot hold its track', () => {
  const here: Position = { lat: 35, lon: -100 };
  const air = { tasKt: 250, wind: CALM };
  const radius = turnRadiusNm(250);
  // A radius to the right, abeam where the turn begins: the middle of the circle.
  const straight = (250 * responseSeconds(250)) / 2 / 3600;
  const middle: Position = { lat: 35 + straight / 60, lon: -100 + radius / 60 / Math.cos(35 * RAD) };
  assert.equal(turnTowards(here, 0, middle, air), null);
  // Just outside the circle on the far side there is a turn, of nearly a full circle.
  const outside: Position = { lat: 35 + straight / 60, lon: -100 + (2.2 * radius) / 60 / Math.cos(35 * RAD) };
  const nearly = turnTowards(here, 0, outside, air);
  assert.ok(nearly !== null && nearly.degrees > 120 && nearly.degrees < 360, `${nearly?.degrees.toFixed(0)} degrees`);

  assert.equal(turnTowards(here, 0, { lat: 34.5, lon: -100 }, air, { ...DEFAULT_TURN_PROFILE, bankLimitDeg: 0 }), null, 'an autopilot that does not bank');
  assert.equal(turnTowards(here, 0, { lat: 34.5, lon: -100 }, { tasKt: 40, wind: windVelocity(90, 50) }), null, 'a wind it cannot hold its track in');
  // A waypoint straight ahead: the turn is over before it begins, where the autopilot would have begun it.
  const ahead = turnTowards(here, 0, { lat: 36, lon: -100 }, air)?.end ?? null;
  assert.ok(ahead !== null);
  near(distanceNm(here, ahead), straight, 0.001);

  // An aircraft that turns at less than a degree a second still has its turn reckoned: 700 knots, 0.73 degrees a second.
  const fast = { tasKt: 700, wind: CALM };
  near(turnRateDegPerSec(700), rateOf(25, 700), 1e-9);
  assert.ok(turnRateDegPerSec(700) < 0.8);
  const wide = turnTowards(here, 0, { lat: 33, lon: -100 }, fast)?.end ?? null;
  assert.ok(wide !== null);
  near(flat(here, wide).east, 2 * turnRadiusNm(700), 0.6, 'half a circle of fifteen miles radius');
  // One that would take more than ten minutes for a circle has no turn worth the name, and the reckoning does not go on for ever:
  // a bank of a twentieth of a degree at 250 knots is 360 degrees in a day.
  const began = Date.now();
  assert.equal(turnTowards(here, 0, { lat: 33, lon: -100 }, air, { ...DEFAULT_TURN_PROFILE, bankLimitDeg: 0.05, turnRateLimit: 0 }), null);
  assert.ok(Date.now() - began < 1000, 'given up at once');
  // Ten minutes are enough for half a circle at 0.4 degrees a second, and that turn is reckoned.
  assert.ok(turnTowards(here, 0, { lat: 31, lon: -100 }, air, { ...DEFAULT_TURN_PROFILE, turnRateLimit: 0.4 }) !== null);
});
