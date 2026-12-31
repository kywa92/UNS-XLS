/**
 * What a flown turn says of the autopilot that flew it (src/core/guidance/turn-fit.ts), and how the unit learns from it
 * (src/core/guidance/learned.ts).
 *
 * The turns are flown by the built-in aircraft (src/core/sim/flight-model.ts), which is code of its own and shares nothing
 * with the turn on paper but the physics. So what comes back from a turn can be held against what the aircraft was made of.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { turnAngle, wrap360 } from '../src/core/geo/course.ts';
import { LOOK_AGAIN_SECONDS, TurnLearner } from '../src/core/guidance/learned.ts';
import type { TurnProfile } from '../src/core/guidance/turn.ts';
import { DEFAULT_TURN_PROFILE, turnBankDeg } from '../src/core/guidance/turn.ts';
import type { TurnFit, TurnFitStart, TurnMoment } from '../src/core/guidance/turn-fit.ts';
import {
  fitTurn, isTelling, LEAST_BANK_DEG, LEAST_TURN_DEG, MOST_BANK_ERROR_DEG, MOST_HEADING_ERROR_DEG, profileOfBank, profileOfTurn, TurnWatch,
} from '../src/core/guidance/turn-fit.ts';
import type { FlightModelOptions } from '../src/core/sim/flight-model.ts';
import { FlightModel } from '../src/core/sim/flight-model.ts';

const RAD = Math.PI / 180;
const KNOT = 1852 / 3600;
const G = 9.80665;

function near(actual: number, expected: number, tolerance: number, message: string): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: ${actual} is not within ${tolerance} of ${expected}`);
}

/** The rate of a coordinated turn in degrees a second, from the physics. */
function rateOf(bankDeg: number, tasKt: number): number {
  return ((G * Math.tan(bankDeg * RAD)) / (tasKt * KNOT)) / RAD;
}

/** What the unit reckons with for an aircraft it does not know, at a speed. */
function unknown(tasKt: number): TurnFitStart {
  return { bankDeg: turnBankDeg(tasKt), rollRateDegPerSec: 5, bankPerDegree: 1.5, offsetDeg: 0 };
}

/**
 * The aircraft flies on for some seconds, ten samples to each, and what it does is told to `see`: with the bug where it is
 * from that moment on, as the unit has it, which moves the bug the moment it has seen a sample.
 */
function fly(model: FlightModel, seconds: number, see: (moment: TurnMoment) => void, moveBug: () => void = () => {}): void {
  for (let i = 0; i < Math.round(seconds * 10); i++) {
    moveBug();
    see({ at: model.elapsedSeconds, headingMag: wrap360(model.headingTrue - model.variationEast), bankDeg: model.bankDeg, tasKt: model.tasKt, bugMag: model.headingBugMag });
    model.step(0.1);
  }
}

/** The history of a turn of so many degrees, from five seconds of straight flight to when it is over. */
function flown(options: FlightModelOptions, degrees: number, atMostSeconds: number = 280): TurnMoment[] {
  const model = new FlightModel({ headingTrue: 90, tasKt: 250, ...options });
  const watch = new TurnWatch();
  let whole: readonly TurnMoment[] | null = null;
  const see = (moment: TurnMoment): void => void (whole ??= watch.take(moment, options.bugOffsetDeg ?? 0));
  fly(model, 5, see);
  model.setHeadingBug(model.headingBugMag + degrees);
  fly(model, atMostSeconds, see);
  assert.ok(whole !== null, 'the turn came to an end');
  return [...(whole as readonly TurnMoment[])];
}

function fitted(turn: readonly TurnMoment[], start: TurnFitStart = unknown(turn[0]?.tasKt ?? 250)): TurnFit {
  return fitTurn(turn, start) ?? assert.fail('the turn says nothing');
}

// ------------------------------------------------------- the figures of a turn

test('the figures of the autopilot come back from a turn it has flown, whatever they are, at any speed, to either side', () => {
  const autopilots: Array<[string, FlightModelOptions, bank: number | null, roll: number, gain: number]> = [
    ['the ordinary one', {}, 25, 5, 1.5],
    ['one that banks 15 degrees', { bankLimitDeg: 15 }, 15, 5, 1.5],
    ['one that banks 32 degrees, with no limit on its rate of turn', { bankLimitDeg: 32, turnRateLimit: 0 }, 32, 5, 1.5],
    ['one that rolls slowly', { rollRateDegPerSec: 2 }, 25, 2, 1.5],
    ['one that begins to roll out with forty degrees to go', { bankPerDegree: 0.6 }, 25, 5, 0.6],
    ['a brisk one', { bankPerDegree: 3, rollRateDegPerSec: 8 }, 25, 8, 3],
    ['a gentle one in everything', { bankLimitDeg: 18, rollRateDegPerSec: 3, bankPerDegree: 0.8 }, 18, 3, 0.8],
  ];
  for (const [what, options, bank, roll, gain] of autopilots) {
    for (const tasKt of [120, 250, 450]) {
      for (const degrees of [100, -100]) {
        const which = `${what}, ${tasKt} kt, ${degrees} degrees`;
        const turn = flown({ ...options, tasKt }, degrees);
        const fit = fitted(turn);
        // At 120 knots the ordinary limit of three degrees a second comes before the bank limit, unless the aircraft has none.
        const limit = Math.min(bank ?? 45, options.turnRateLimit === 0 ? 45 : Math.atan((3 * tasKt * KNOT * RAD) / G) / RAD);
        assert.equal(fit.limitSeen, true, which);
        near(fit.bankDeg, limit, 0.3, `${which}: the bank limit`);
        near(fit.bankPerDegree, gain, gain * 0.1, `${which}: the bank for each degree`);
        near(fit.rollRateDegPerSec, roll, roll * 0.15, `${which}: the roll rate`);
        near(fit.offsetDeg, 0, 0.6, `${which}: beside the bug`);
        near(fit.tasKt, tasKt, 0.01, which);
        // The turn is over when the heading is within three degrees of the bug: that much of it may be missing. And an
        // aircraft that rolls slowly may go past its bug by as much before it is back.
        near(fit.turnedDeg, 100, 3.1, `${which}: how far it turned`);
        near(fit.steepestDeg, limit, 0.3, `${which}: the steepest bank`);
        assert.equal(fit.gainSeen, true, which);
        assert.ok(fit.bankErrorDeg < 0.4 && fit.headingErrorDeg < 0.4, `${which}: ${fit.bankErrorDeg.toFixed(2)} and ${fit.headingErrorDeg.toFixed(2)} degrees between the two turns`);
        assert.equal(isTelling(fit), true, which);
      }
    }
  }
});

test('a bank that is held because the bug is no farther away is not taken for the limit', () => {
  // The bug goes round ahead of the aircraft, as it does when the unit leads it onto a leg: always thirty degrees ahead. An
  // autopilot of six tenths of a degree for each degree then holds eighteen degrees of bank for as long as you like. It can bank 25.
  const model = new FlightModel({ headingTrue: 90, tasKt: 250, bankPerDegree: 0.6 });
  const watch = new TurnWatch();
  let whole: readonly TurnMoment[] | null = null;
  const see = (moment: TurnMoment): void => void (whole ??= watch.take(moment, 0));
  fly(model, 5, see);
  fly(model, 40, see, () => model.setHeadingBug(model.headingTrue + 30));
  near(model.bankDeg, 18, 0.2, 'the bank it holds');
  const sofar = fitTurn(watch.sofar, unknown(250)) ?? assert.fail('it has turned long enough');
  assert.equal(profileOfTurn(DEFAULT_TURN_PROFILE, { ...sofar, limitSeen: false }).bankLimitDeg, 25);
  // The end of the turn says which it was.
  fly(model, 120, see);
  const fit = fitted(whole ?? assert.fail('the turn is over'));
  assert.equal(fit.limitSeen, false, 'it was never held back');
  near(fit.bankPerDegree, 0.6, 0.03, 'the bank for each degree');
  const learned = profileOfTurn(DEFAULT_TURN_PROFILE, fit);
  assert.equal(learned.bankLimitDeg, 25, 'the limit that was reckoned with stands');
  near(learned.bankPerDegree, 0.6, 0.03, 'and the gentle end of the turn is reckoned with');
});

test('an aircraft that settles beside its bug: that is found too, and does not spoil the rest', () => {
  for (const bugOffsetDeg of [4, -6]) {
    // The watch is told where the aircraft settles, as the unit has seen it; the fit is not.
    const fit = fitted(flown({ bugOffsetDeg, bankPerDegree: 1 }, 90));
    near(fit.offsetDeg, bugOffsetDeg, 0.3, 'to the right of its bug');
    near(fit.bankPerDegree, 1, 0.06, 'the bank for each degree');
    near(fit.bankDeg, 25, 0.3, 'the bank limit');
  }
});

test('what is no turn says nothing', () => {
  assert.deepEqual([LEAST_TURN_DEG, LEAST_BANK_DEG], [20, 5]);
  const turn = flown({}, 60);
  assert.notEqual(fitTurn(turn, unknown(250)), null);
  assert.equal(fitTurn([], unknown(250)), null);
  assert.equal(fitTurn(turn.slice(0, 9), unknown(250)), null, 'nine moments');
  assert.equal(fitTurn(turn.map((moment) => ({ ...moment, headingMag: 90 })), unknown(250)), null, 'the heading went nowhere');
  assert.equal(fitTurn(turn.map((moment) => ({ ...moment, bankDeg: moment.bankDeg / 6 })), unknown(250)), null, 'four degrees of bank');
  // Nineteen degrees and a bit are not twenty, twenty and a bit are.
  const by = (degrees: number): TurnMoment[] => turn.map((moment, i) => ({ ...moment, headingMag: 90 + (degrees * i) / (turn.length - 1) }));
  assert.equal(fitTurn(by(19.9), unknown(250)), null);
  assert.notEqual(fitTurn(by(20.1), unknown(250)), null);
  // One moment of a steep bank is a gust, and no bank of the autopilot's.
  const gust = turn.map((moment, i) => ({ ...moment, bankDeg: i === 40 ? 14 : moment.bankDeg / 6 }));
  assert.equal(fitTurn(gust, unknown(250)), null);
});

test('autopilots that work on other principles than the one on paper: the figures found fly the turn they flew', () => {
  const TURN = G / KNOT / RAD;
  const laws: Array<[string, FlightModelOptions]> = [
    ['asks for a rate of turn, harder at speed', { bankLimitDeg: 22, law: (left, { tasKt }) => Math.atan(((left / 12) * tasKt) / TURN) / RAD }],
    ['takes the rate of turn off', { law: (left, { turnRateDegPerSec }) => 1.2 * left - 4 * turnRateDegPerSec }],
    ['does nothing for the last degree', { law: (left) => (Math.abs(left) < 1 ? 0 : left - Math.sign(left)) }],
  ];
  for (const [what, options] of laws) {
    for (const tasKt of [120, 250, 450]) {
      const fit = fitted(flown({ ...options, tasKt }, 100));
      assert.equal(isTelling(fit), true, `${what}, ${tasKt} kt`);
      assert.ok(fit.bankErrorDeg < 1.2 && fit.headingErrorDeg < 1.2, `${what}, ${tasKt} kt: ${fit.bankErrorDeg.toFixed(2)} and ${fit.headingErrorDeg.toFixed(2)} degrees between the two turns`);
    }
  }
});

test('in rough air a turn says less, and in very rough air nothing', () => {
  assert.deepEqual([MOST_BANK_ERROR_DEG, MOST_HEADING_ERROR_DEG], [2.5, 4]);
  // A gentle autopilot, and air in which the bank wanders by a degree or two: still the gentle autopilot.
  const rough = fitted(flown({ bankLimitDeg: 20, bankPerDegree: 0.8, roughAirDegPerSec: 2 }, 100));
  assert.equal(isTelling(rough), true);
  near(rough.bankDeg, 20, 1.5, 'the bank limit');
  near(rough.bankPerDegree, 0.8, 0.25, 'the bank for each degree');
  // Ten times as rough: the bank strays by much more than a turn on paper can follow.
  const watch = new TurnWatch();
  const wild: TurnMoment[] = [];
  const model = new FlightModel({ headingTrue: 90, tasKt: 250, roughAirDegPerSec: 20 });
  fly(model, 3, (moment) => void watch.take(moment, 0));
  model.setHeadingBug(190);
  fly(model, 60, (moment) => wild.push(moment));
  assert.equal(isTelling(fitted(wild)), false);
  // Each of the two errors counts by itself.
  const good = fitted(flown({}, 90));
  assert.equal(isTelling({ ...good, bankErrorDeg: 2.5, headingErrorDeg: 4 }), true);
  assert.equal(isTelling({ ...good, bankErrorDeg: 2.51 }), false);
  assert.equal(isTelling({ ...good, headingErrorDeg: 4.01 }), false);
});

test('where a turn does not say, what was reckoned with stands; and the rougher the turn, the more of it', () => {
  // Cut off while the bank is at its limit: nothing has been seen of how the autopilot rolls out.
  const whole = flown({ bankPerDegree: 0.7, tasKt: 450 }, 120);
  const cut = whole.filter((moment) => moment.at < 45);
  assert.ok(Math.abs(turnAngle(cut.at(-1)?.headingMag ?? 0, cut.at(-1)?.bugMag ?? 0)) > 60, 'far from the bug yet');
  assert.equal(fitted(cut).gainSeen, false);
  assert.equal(fitted(cut).limitSeen, true);
  assert.equal(fitted(cut).bankPerDegree, 1.5, 'the ordinary figure is kept');
  assert.deepEqual([fitted(cut, { ...unknown(450), bankPerDegree: 1.1, offsetDeg: 2 })].map((fit) => [fit.bankPerDegree, fit.offsetDeg]), [[1.1, 2]], 'or whatever was reckoned with');
  assert.equal(fitted(whole).gainSeen, true);
  near(fitted(whole).bankPerDegree, 0.7, 0.05, 'the whole turn says it');

  // One turn looked at by two who reckon with different figures. In calm air both come to the autopilot's own. In rough air
  // each is left nearer to what it reckoned with: one rough turn does not make either of them forget it.
  const apart = (roughAirDegPerSec: number): number => {
    const turn = flown({ bankPerDegree: 0.9, roughAirDegPerSec }, 40);
    const [brisk, gentle] = [2, 0.5].map((bankPerDegree) => fitted(turn, { ...unknown(250), bankPerDegree }).bankPerDegree);
    return Math.log((brisk ?? 0) / (gentle ?? 1));
  };
  assert.ok(Math.abs(apart(0)) < 0.01, `in calm air they agree: ${apart(0).toFixed(3)}`);
  assert.ok(apart(4) > 0.02, `in rough air they do not quite: ${apart(4).toFixed(3)}`);
});

// ---------------------------------------------------- what the unit reckons with

test('a bank that the aircraft does not go beyond corrects what was taken to hold it back at that speed', () => {
  const ordinary = DEFAULT_TURN_PROFILE;
  // At 250 knots the ordinary autopilot is at its bank limit. This one holds 15 degrees.
  assert.deepEqual(profileOfBank(ordinary, 15, 250), { ...ordinary, bankLimitDeg: 15 });
  assert.deepEqual(profileOfBank(ordinary, -15, 250), { ...ordinary, bankLimitDeg: 15 }, 'to the left as to the right');
  near(turnBankDeg(250, profileOfBank(ordinary, 15, 250)), 15, 1e-9, 'the bank then');
  // At 120 knots the ordinary one is held back by its rate of turn, at 18 degrees. This one holds 15: a rate of 2.4 degrees a second,
  // or a bank limit, and one speed does not say which. So it is taken for both.
  const slower = profileOfBank(ordinary, 15, 120);
  assert.equal(slower.bankLimitDeg, 15, 'it may bank no more at any speed');
  near(slower.turnRateLimit, rateOf(15, 120), 1e-9, 'the rate');
  near(slower.turnRateLimit, 2.44, 0.005, 'the rate');
  near(turnBankDeg(120, slower), 15, 1e-9, 'the bank then');
  // If it banks no more at 250 knots, that is no news. If it banks 24 there, it was the rate of turn, and both figures fit both speeds.
  assert.equal(profileOfBank(slower, 15, 250), slower);
  const both = profileOfBank(slower, 24, 250);
  assert.equal(both.bankLimitDeg, 24);
  near(turnBankDeg(120, both), 15, 1e-9, 'at the one speed');
  near(turnBankDeg(250, both), 24, 1e-9, 'and at the other');

  // An aircraft that banks 30 degrees at 120 knots: no standard-rate limit, and more than the 25 degrees.
  const brisk = profileOfBank(ordinary, 30, 120);
  near(brisk.turnRateLimit, rateOf(30, 120), 1e-9, 'the rate');
  assert.equal(brisk.bankLimitDeg, 30);
  near(turnBankDeg(120, brisk), 30, 1e-9, 'the bank then');
  // One that banks 22 at 120 knots: faster than a standard-rate turn, and within the bank limit, which stays.
  assert.equal(profileOfBank(ordinary, 22, 120).bankLimitDeg, 25);

  // A bank within a degree of what was reckoned with teaches nothing: the very same profile.
  assert.equal(profileOfBank(ordinary, 24.1, 250), ordinary);
  assert.equal(profileOfBank(ordinary, 25.9, 250), ordinary);
  assert.notEqual(profileOfBank(ordinary, 23.9, 250), ordinary);
  assert.equal(profileOfBank(ordinary, turnBankDeg(120) + 0.9, 120), ordinary);
  // No autopilot is taken to bank more than 45 degrees, or to turn slower than half a degree a second or faster than eight.
  assert.equal(profileOfBank(ordinary, 70, 250).bankLimitDeg, 45);
  assert.deepEqual([profileOfBank(ordinary, 1, 120).turnRateLimit, profileOfBank(ordinary, 1, 120).bankLimitDeg], [0.5, 5]);
  assert.equal(profileOfBank(ordinary, 60, 60).turnRateLimit, 8);
  // A limit on the rate of turn of less than a degree a second is a limit like any other: at 250 knots 0.8 of a degree is 10 degrees
  // of bank. An aircraft that then holds 20 is turning faster than was thought, and within its bank limit.
  const slow: TurnProfile = { ...ordinary, turnRateLimit: 0.8 };
  near(turnBankDeg(250, slow), 10.4, 0.05, 'the bank of a slow turn');
  const faster = profileOfBank(slow, 20, 250);
  near(faster.turnRateLimit, rateOf(20, 250), 1e-9, 'the rate');
  assert.equal(faster.bankLimitDeg, 25);
  // With no limit on the rate of turn, the bank limit is all there is to correct.
  const free: TurnProfile = { ...ordinary, turnRateLimit: 0 };
  assert.deepEqual(profileOfBank(free, 18, 120), { ...free, bankLimitDeg: 18 });
});

test('what a turn changes in what the unit reckons with, and what it does not', () => {
  const ordinary = DEFAULT_TURN_PROFILE;
  const fit: TurnFit = { bankDeg: 25, limitSeen: true, rollRateDegPerSec: 5, bankPerDegree: 1.5, gainSeen: true, offsetDeg: 0, steepestDeg: 25, turnedDeg: 90, tasKt: 250, bankErrorDeg: 0.1, headingErrorDeg: 0.1 };
  assert.equal(profileOfTurn(ordinary, fit), ordinary, 'the aircraft that was reckoned with: the very same profile');
  // A tenth of a figure is not worth a change. More is, and then every figure is as the turn showed it.
  assert.equal(profileOfTurn(ordinary, { ...fit, rollRateDegPerSec: 5.5, bankPerDegree: 1.35 }), ordinary);
  assert.deepEqual(profileOfTurn(ordinary, { ...fit, bankPerDegree: 1.34 }), { ...ordinary, bankPerDegree: 1.34 });
  assert.deepEqual(profileOfTurn(ordinary, { ...fit, rollRateDegPerSec: 5.51 }), { ...ordinary, rollRateDegPerSec: 5.51 });
  assert.deepEqual(profileOfTurn(ordinary, { ...fit, bankDeg: 18, bankPerDegree: 1.45 }), { ...ordinary, bankLimitDeg: 18, bankPerDegree: 1.45 });
  // The unit reckons with no quicker an autopilot than twice the bank for a degree and eight degrees a second, and with none gentler than three tenths.
  assert.deepEqual(profileOfTurn(ordinary, { ...fit, rollRateDegPerSec: 14, bankPerDegree: 4 }), { ...ordinary, rollRateDegPerSec: 8, bankPerDegree: 2 });
  assert.deepEqual(profileOfTurn(ordinary, { ...fit, bankPerDegree: 0.22 }), { ...ordinary, bankPerDegree: 0.3 });
  // A limit that was not reached: the bank found for it is only a guess, and the limit that was reckoned with stands.
  assert.equal(profileOfTurn(ordinary, { ...fit, bankDeg: 40, limitSeen: false, steepestDeg: 18 }), ordinary);
  assert.equal(profileOfTurn(ordinary, { ...fit, bankDeg: 14, limitSeen: false, steepestDeg: 12 }), ordinary);
  // But an aircraft that banked more steeply than was thought it would does so, whatever its limit is.
  assert.deepEqual(profileOfTurn(ordinary, { ...fit, bankDeg: 40, limitSeen: false, steepestDeg: 29 }), { ...ordinary, bankLimitDeg: 29 });
  // The speed of the turn decides what held the aircraft back: at 120 knots it is the rate of turn.
  near(profileOfTurn(ordinary, { ...fit, bankDeg: 15, tasKt: 120 }).turnRateLimit, rateOf(15, 120), 1e-9, 'the rate');
});

// ------------------------------------------------------------ watching a turn

const level = (at: number, headingMag: number, bugMag: number, bankDeg: number = 0): TurnMoment => ({ at, headingMag, bankDeg, tasKt: 250, bugMag });

test('a turn is watched from three seconds before the bug stands twelve degrees off, until the heading has been at the bug for three seconds', () => {
  const watch = new TurnWatch();
  assert.equal(watch.turning, false);
  assert.equal(watch.sofar.length, 0);
  // Straight flight for ten seconds, then the bug a little way off: no turn to watch.
  for (let i = 0; i <= 100; i++) assert.equal(watch.take(level(i / 10, 90, 90), 0), null);
  assert.equal(watch.take(level(10.2, 90, 101.9), 0), null);
  assert.equal(watch.turning, false, 'less than twelve degrees');
  assert.equal(watch.take(level(10.4, 90, 102), 0), null);
  assert.equal(watch.turning, true);
  assert.deepEqual([watch.sofar[0]?.at, watch.sofar.at(-1)?.at], [7.4, 10.4], 'with the three seconds before it');
  // Moments nearer than two tenths of a second to the last are passed over.
  const count = watch.sofar.length;
  assert.equal(watch.take(level(10.5, 91, 102), 0), null);
  assert.equal(watch.sofar.length, count);
  assert.equal(watch.take(level(10.6, 91, 102), 0), null);
  assert.equal(watch.sofar.length, count + 1);
  // But not one in which the bug has moved: when it moved is what the roll into the turn is measured from.
  const moving = new TurnWatch();
  for (const [at, bugMag] of [[0, 90], [0.2, 180], [0.3, 180.9], [0.35, 181], [0.4, 181.5], [0.45, 182]] as const) moving.take(level(at, 90, bugMag), 0);
  assert.deepEqual(moving.sofar.map(({ at }) => at), [0, 0.2, 0.35, 0.45], 'kept once the bug has moved by a degree since the last that was kept');
  // Near the bug, but banked: still turning. Then level: over after three seconds of it, and not before.
  for (let i = 1; i <= 25; i++) assert.equal(watch.take(level(10.6 + i * 0.2, 101, 102, 5), 0), null);
  const from = 10.6 + 25 * 0.2;
  for (let i = 1; i < 15; i++) assert.equal(watch.take(level(from + i * 0.2, 101, 102, 4.9), 0), null, `${(i * 0.2).toFixed(1)} s at the bug`);
  const whole = watch.take(level(from + 3, 101, 102, 4.9), 0) ?? assert.fail('three seconds at the bug');
  assert.deepEqual([whole[0]?.at, whole.at(-1)?.at], [7.4, from + 3]);
  assert.equal(watch.turning, false);
  assert.equal(watch.sofar.length, 0);
  // An aircraft that settles four degrees beside its bug is at it there.
  const beside = new TurnWatch();
  beside.take(level(0, 90, 90), 4);
  assert.equal(beside.turning, false);
  beside.take(level(0.2, 90, 99), 4);
  assert.equal(beside.turning, true, 'thirteen degrees from where it will settle');
  let over: readonly TurnMoment[] | null = null;
  for (let i = 1; i <= 16; i++) over ??= beside.take(level(0.2 + i * 0.2, 103, 99), 4);
  assert.notEqual(over, null);
});

test('a history with a hole in it, or one that goes back in time, is no history; a long turn is thinned out, and ends after five minutes', () => {
  const begun = (): TurnWatch => {
    const watch = new TurnWatch();
    watch.take(level(0, 90, 90), 0);
    watch.take(level(0.2, 90, 180), 0);
    assert.equal(watch.turning, true);
    return watch;
  };
  const kept = begun();
  kept.take(level(2.2, 90, 180), 0);
  assert.equal(kept.turning, true, 'two seconds without a word');
  assert.equal(kept.sofar.length, 3);
  const broken = begun();
  broken.take(level(2.3, 90, 180), 0);
  assert.equal(broken.sofar.length, 1, 'more than two: the turn is watched anew from here');
  const back = begun();
  back.take(level(0.1, 90, 180), 0);
  assert.equal(back.sofar.length, 1);
  const reset = begun();
  reset.reset();
  assert.equal(reset.turning, false);
  assert.equal(reset.sofar.length, 0);

  // An autopilot that hardly turns: five moments a second for two minutes, then every other one of them and half as many a second.
  const long = begun();
  let over: readonly TurnMoment[] | null = null;
  let most = 0;
  for (let i = 2; over === null && i < 4000; i++) {
    over = long.take(level(i * 0.2, 90 + i / 100, 180, 6), 0);
    most = Math.max(most, long.sofar.length);
  }
  const history: readonly TurnMoment[] = over ?? assert.fail('it was never over');
  assert.ok(most < 600, `${most} moments at the most`);
  near((history.at(-1)?.at ?? 0) - (history[0]?.at ?? 0), 300, 0.9, 'five minutes');
  const gaps = history.slice(1).map((moment, i) => moment.at - (history[i]?.at ?? 0));
  assert.ok(gaps.every((gap) => gap < 1.7), `the longest gap is ${Math.max(...gaps).toFixed(1)} s`);
  // Of the moments that are thinned out, the one in which the bug moved is not: the turn it begins is measured from there.
  const slow = new TurnWatch();
  for (let i = 0; i < 1000; i++) slow.take(level(i * 0.2, 90, i < 101 ? 110 : 150, 6), 0);
  assert.ok(slow.sofar.length < 600);
  near(slow.sofar.find(({ bugMag }) => bugMag === 150)?.at ?? 0, 101 * 0.2, 1e-9, 'the first moment with the bug where it was moved to');
  // And it goes on with the usual distance for the turn after it.
  long.take(level(5000, 90, 90), 0);
  long.take(level(5000.2, 90, 180), 0);
  long.take(level(5000.4, 90, 180), 0);
  assert.equal(long.sofar.length, 3);
});

// ------------------------------------------------------------ what is learned

/** The unit's learner on an aircraft's turn: what it made of the turn each time it learned something, and when. */
function learn(options: FlightModelOptions, degrees: number, seconds: number, profile: TurnProfile = DEFAULT_TURN_PROFILE): Array<{ at: number; profile: TurnProfile }> {
  const model = new FlightModel({ headingTrue: 90, tasKt: 250, ...options });
  const learner = new TurnLearner();
  const learned: Array<{ at: number; profile: TurnProfile }> = [];
  let now = profile;
  const see = ({ at, bugMag, ...sight }: TurnMoment): void => {
    const next = learner.observe(sight, bugMag, 0, at, now);
    if (next === null) return;
    now = next;
    learned.push({ at, profile: next });
  };
  fly(model, 5, see);
  model.setHeadingBug(model.headingBugMag + degrees);
  fly(model, seconds, see);
  return learned;
}

test('the unit learns all of an autopilot\'s figures from one turn, and looks at a long one while it is flown', () => {
  assert.equal(LOOK_AGAIN_SECONDS, 15);
  assert.deepEqual(learn({}, 90, 60), [], 'an aircraft that turns as was reckoned with teaches nothing');
  const [first, ...rest] = learn({ bankLimitDeg: 15, bankPerDegree: 0.7 }, 120, 150);
  assert.ok(first !== undefined);
  // It is looked at every quarter of a minute. At the first look it has turned too little to say anything. At the second the
  // bank is at its limit, and nothing has been seen of the end.
  near(first.at, 5 + 2 * LOOK_AGAIN_SECONDS, 0.4, 'the first look that taught something');
  near(first.profile.bankLimitDeg, 15, 0.3, 'the bank limit');
  assert.equal(first.profile.bankPerDegree, 1.5, 'the end is taken to be the ordinary one');
  const last = rest.at(-1)?.profile ?? assert.fail('the end of the turn taught more');
  near(last.bankLimitDeg, 15, 0.3, 'the bank limit');
  near(last.bankPerDegree, 0.7, 0.05, 'the bank for each degree');
  near(last.rollRateDegPerSec, 5, 0.8, 'the roll rate');
  assert.equal(last.turnRateLimit, 3, 'nothing was seen of a limit on the rate of turn');
});

test('each look at a turn corrects what was reckoned with when it began, not what an earlier look made of it', () => {
  // The bug goes round thirty degrees ahead, and the autopilot of six tenths holds eighteen degrees of bank: at the first look
  // that may pass for a limit. The end of the turn shows that it was none, and the limit that was reckoned with is back.
  const model = new FlightModel({ headingTrue: 90, tasKt: 250, bankPerDegree: 0.6 });
  const learner = new TurnLearner();
  let now: TurnProfile = DEFAULT_TURN_PROFILE;
  const see = ({ at, bugMag, ...sight }: TurnMoment): void => void (now = learner.observe(sight, bugMag, 0, at, now) ?? now);
  fly(model, 5, see);
  fly(model, 40, see, () => model.setHeadingBug(model.headingTrue + 30));
  fly(model, 120, see);
  assert.equal(now.bankLimitDeg, 25);
  near(now.bankPerDegree, 0.6, 0.03, 'the bank for each degree');
});

test('nothing is learned from what the autopilot does not fly, or from an aircraft that does not say how it flies', () => {
  const turn = flown({ bankLimitDeg: 15 }, 120);
  /** Show the learner the turn, with something changed in it. */
  const shown = (change: (moment: TurnMoment, i: number) => { bugMag?: number | null; bankDeg?: number | null; tasKt?: number | null }): TurnProfile | null => {
    const learner = new TurnLearner();
    let learned: TurnProfile | null = null;
    turn.forEach((moment, i) => {
      const told = { ...moment, ...change(moment, i) };
      learned = learner.observe({ headingMag: told.headingMag, bankDeg: told.bankDeg, tasKt: told.tasKt }, told.bugMag, 0, told.at, DEFAULT_TURN_PROFILE) ?? learned;
    });
    return learned;
  };
  assert.notEqual(shown(() => ({})), null, 'the turn as it was');
  assert.equal(shown(() => ({ bugMag: null })), null, 'the autopilot is not flying it in heading mode');
  assert.equal(shown(() => ({ bankDeg: null })), null, 'no bank from the simulator');
  assert.equal(shown(() => ({ tasKt: null })), null, 'no airspeed');
  assert.equal(shown(() => ({ tasKt: 29 })), null, 'too slow to be flying');
  // The autopilot is taken out of heading mode for a moment every five seconds: no stretch is a turn.
  assert.equal(shown((_, i) => (i % 25 === 0 ? { bugMag: null } : {})), null);
  // Banked away from the bug, as no autopilot does.
  assert.equal(shown((moment) => ({ bankDeg: -moment.bankDeg })), null);
  // A profile that says "at once" of the roll and of the end of a turn is corrected like any other.
  const learner = new TurnLearner();
  const sudden: TurnProfile = { ...DEFAULT_TURN_PROFILE, rollRateDegPerSec: 0, bankPerDegree: 0 };
  let learned: TurnProfile | null = null;
  for (const { at, bugMag, ...sight } of turn) learned = learner.observe(sight, bugMag, 0, at, sudden) ?? learned;
  near((learned as TurnProfile | null)?.bankPerDegree ?? 0, 1.5, 0.1, 'the bank for each degree');
  near((learned as TurnProfile | null)?.rollRateDegPerSec ?? 0, 5, 0.8, 'the roll rate');
});
