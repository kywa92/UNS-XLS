/**
 * An autopilot's own figures, worked out from a turn it has flown.
 *
 * The unit reckons with four figures of how an aircraft's autopilot turns in
 * heading mode (turn.ts). Where a turn has to begin, and how far ahead the
 * steering aims, depends on two of them above all: how steeply the autopilot
 * banks, and how gently it rolls out as the heading nears the bug. No
 * simulator says either. The aircraft does, in every turn it flies.
 *
 * A turn leaves a history: where the bug was, and what the heading and the
 * bank did. `fitTurn` flies the same turn on paper, with an autopilot of the
 * kind that turn.ts reckons with, from the same start and with the same bug,
 * and looks for the figures with which the turn on paper comes nearest to the
 * one that was flown. A bank that is held for a while does not say by itself
 * whether it is the autopilot's limit or only what it banks for a bug that far
 * away; the whole turn, with its end, does.
 *
 * Real autopilots work in other ways than the one on paper. The figures found
 * are then those of the nearest one of this kind, which is what the unit needs
 * to know: they go into the same reckoning again. `TurnFit` says how near the
 * two turns came, and a turn in air so rough that they stay apart says nothing.
 *
 * `TurnWatch` keeps the history while a turn is flown and says when it is over.
 *
 * Pure. The unit learns from it in flight (learned.ts), and a recorded flight
 * is read with it afterwards (src/host/flight-report.ts).
 */

import { turnAngle } from '../geo/course.ts';
import type { TurnProfile } from './turn.ts';
import { bankOfTurnRate, turnBankDeg, turnRateOfBank } from './turn.ts';

/** One moment of a turn. */
export interface TurnMoment {
  /** When, in seconds, on any clock that does not go back. */
  at: number;
  headingMag: number;
  bankDeg: number;
  tasKt: number;
  /** Where the heading bug was, degrees magnetic. */
  bugMag: number;
}

/** What a turn says of the autopilot that flew it. */
export interface TurnFit {
  /** The bank it does not go beyond, in degrees, if `limitSeen`; otherwise all that is known is that it went as far as `steepestDeg`. */
  bankDeg: number;
  /** True if the autopilot was held back by its bank limit (or its limit on the rate of turn) for some seconds of the turn. */
  limitSeen: boolean;
  rollRateDegPerSec: number;
  bankPerDegree: number;
  /**
   * True if the turn showed how gently the autopilot turns near its bug: it had its bank on for some seconds and was
   * not held back by its limit. If not, `bankPerDegree` and `offsetDeg` are what was reckoned with already.
   */
  gainSeen: boolean;
  /** How far to the right of its bug the autopilot takes the aircraft, in degrees. */
  offsetDeg: number;
  /** The steepest bank of the turn (one that was held for a second, not a gust), how far the heading went, and the mean airspeed. */
  steepestDeg: number;
  turnedDeg: number;
  tasKt: number;
  /** How far the turn on paper is from the one flown: the root of the mean square of the difference, in degrees. */
  bankErrorDeg: number;
  headingErrorDeg: number;
}

/** What is reckoned with already: what is looked for first, and what is kept where the turn does not say. */
export interface TurnFitStart {
  bankDeg: number;
  rollRateDegPerSec: number;
  bankPerDegree: number;
  offsetDeg: number;
}

/** The bank follows what the autopilot asks for with this lag, in seconds: as the built-in aircraft's does. */
const BANK_LAG_SECONDS = 0.7;
/** The turn on paper is flown in steps of no more than this, and a gap in the history is bridged for no longer than the second figure, in seconds. */
const STEP_SECONDS = 0.1;
const LONGEST_GAP_SECONDS = 2;
/** The figures are looked for between these. */
const BANK_RANGE: readonly [number, number] = [5, 45];
const ROLL_RANGE: readonly [number, number] = [1, 15];
const GAIN_RANGE: readonly [number, number] = [0.2, 5];
const OFFSET_LIMIT_DEG = 10;
/** The autopilot counts as held back by its limit once it has asked for this much more than the limit, for this long. */
const BEYOND_LIMIT = 1.05;
const LIMIT_SECONDS = 2;
/** And as seen near its bug once it has asked for less than its limit for this long, with more bank on than this, in degrees. */
const GAIN_SECONDS = 3;
const GAIN_BANK_DEG = 2;

/** A turn worth looking at: the heading goes this far and the bank this steep, in degrees. */
export const LEAST_TURN_DEG = 20;
export const LEAST_BANK_DEG = 5;
/** The turn on paper has to come this near to the one flown, in degrees, or the turn says nothing: the air was too rough, or something else flew the aircraft. */
export const MOST_BANK_ERROR_DEG = 2.5;
export const MOST_HEADING_ERROR_DEG = 4;

function within(value: number, [low, high]: readonly [number, number]): number {
  return Math.min(high, Math.max(low, value));
}

interface OnPaper {
  /** The mean square of the differences in bank and in heading, in square degrees. */
  bank: number;
  heading: number;
  /** For how many seconds the autopilot asked for clearly more bank than its limit, and for how many for less, with its bank on. */
  beyondSeconds: number;
  withinSeconds: number;
}

/** Fly the turn on paper: from where the turn began, with the bug and the airspeed that it had, and these figures. */
function flyOnPaper(turn: readonly TurnMoment[], figures: TurnFitStart): OnPaper {
  const first = turn[0];
  if (first === undefined) return { bank: 0, heading: 0, beyondSeconds: 0, withinSeconds: 0 };
  const { bankDeg: limit, rollRateDegPerSec: roll, bankPerDegree: gain, offsetDeg } = figures;
  let heading = first.headingMag;
  let bank = first.bankDeg;
  let bankSquares = 0;
  let headingSquares = 0;
  let beyondSeconds = 0;
  let withinSeconds = 0;
  let now = first;
  for (let i = 1; i < turn.length; i++) {
    const next = turn[i] ?? now;
    let left = Math.min(LONGEST_GAP_SECONDS, Math.max(0, next.at - now.at));
    while (left > 1e-9) {
      const dt = Math.min(left, STEP_SECONDS);
      const wanted = gain * turnAngle(heading, now.bugMag + offsetDeg);
      if (Math.abs(wanted) > limit * BEYOND_LIMIT) beyondSeconds += dt;
      else if (Math.abs(wanted) < limit && Math.abs(bank) > GAIN_BANK_DEG) withinSeconds += dt;
      const lagged = (within(wanted, [-limit, limit]) - bank) * (1 - Math.exp(-dt / BANK_LAG_SECONDS));
      bank += within(lagged, [-roll * dt, roll * dt]);
      heading += turnRateOfBank(bank, now.tasKt) * dt;
      left -= dt;
    }
    bankSquares += (bank - next.bankDeg) ** 2;
    headingSquares += turnAngle(next.headingMag, heading) ** 2;
    now = next;
  }
  const count = Math.max(1, turn.length - 1);
  return { bank: bankSquares / count, heading: headingSquares / count, beyondSeconds, withinSeconds };
}

/**
 * How strongly the figures are pulled towards what is reckoned with already, for a figure that differs by a factor
 * of e. The first is just enough to settle a figure that the turn says nothing of. The second is for each square
 * degree by which the turn on paper differs from the one flown, over the seconds the turn lasted: gusts can be
 * explained by the oddest autopilots, and the rougher and the shorter a turn was, the less it may change. Measured
 * on forty turns in air in which the bank wanders by about three degrees: without it the bank for each degree came
 * back 27 % off, and 120 % at the worst; with it 9 % and 22 %. In calm air it changes nothing.
 */
const PULL = 0.01;
const PULL_OF_ROUGHNESS = 40;

/**
 * The figures with which a turn on paper comes nearest to this one. Null for a history that is no turn: too
 * short, or with too little bank or change of heading in it to say anything.
 *
 * Looked for by trying: each figure a little more and a little less, for as long as that brings the two turns
 * nearer to each other, and then by smaller steps. It is begun twice, from what is reckoned with already and
 * from a gentle autopilot, because a turn can look like either from the other's side; and once more from the
 * better of the two, when it is known how rough the turn was. A few hundred turns are flown on paper for it,
 * which takes a few thousandths of a second, and some hundredths for five minutes of turning in rough air.
 */
export function fitTurn(turn: readonly TurnMoment[], start: TurnFitStart): TurnFit | null {
  if (turn.length < 10) return null;
  let steepestDeg = 0;
  let headingWent = 0;
  let turnedDeg = 0;
  let speeds = 0;
  turn.forEach((moment, i) => {
    // Held for five moments, not for one: a gust is no bank of the autopilot's.
    if (i >= 4) steepestDeg = Math.max(steepestDeg, Math.min(...turn.slice(i - 4, i + 1).map(({ bankDeg }) => Math.abs(bankDeg))));
    speeds += moment.tasKt;
    const before = turn[i - 1];
    if (before !== undefined) headingWent += turnAngle(before.headingMag, moment.headingMag);
    turnedDeg = Math.max(turnedDeg, Math.abs(headingWent));
  });
  if (steepestDeg < LEAST_BANK_DEG || turnedDeg < LEAST_TURN_DEG) return null;

  const known: TurnFitStart = {
    bankDeg: within(start.bankDeg, BANK_RANGE),
    rollRateDegPerSec: within(start.rollRateDegPerSec, ROLL_RANGE),
    bankPerDegree: within(start.bankPerDegree, GAIN_RANGE),
    offsetDeg: within(start.offsetDeg, [-OFFSET_LIMIT_DEG, OFFSET_LIMIT_DEG]),
  };
  const price = (figures: TurnFitStart, pull: number): number => {
    const { bank, heading } = flyOnPaper(turn, figures);
    const away =
      Math.log(figures.bankDeg / known.bankDeg) ** 2 +
      Math.log(figures.rollRateDegPerSec / known.rollRateDegPerSec) ** 2 +
      Math.log(figures.bankPerDegree / known.bankPerDegree) ** 2 +
      ((figures.offsetDeg - known.offsetDeg) / 2) ** 2;
    return bank + heading + pull * away;
  };
  const search = (from: TurnFitStart, pull: number): { figures: TurnFitStart; price: number } => {
    let best = from;
    let least = price(best, pull);
    let better = false;
    const attempt = (figures: TurnFitStart): void => {
      const cost = price(figures, pull);
      if (cost >= least - 1e-9) return;
      best = figures;
      least = cost;
      better = true;
    };
    for (let factor = 1.6, shift = 2; factor > 1.02; ) {
      better = false;
      for (const by of [factor, 1 / factor]) {
        attempt({ ...best, bankDeg: within(best.bankDeg * by, BANK_RANGE) });
        attempt({ ...best, bankPerDegree: within(best.bankPerDegree * by, GAIN_RANGE) });
        attempt({ ...best, rollRateDegPerSec: within(best.rollRateDegPerSec * by, ROLL_RANGE) });
      }
      for (const by of [shift, -shift]) attempt({ ...best, offsetDeg: within(best.offsetDeg + by, [-OFFSET_LIMIT_DEG, OFFSET_LIMIT_DEG]) });
      if (better) continue;
      factor = Math.sqrt(factor);
      shift /= 2;
    }
    return { figures: best, price: least };
  };
  const bankDeg = within(steepestDeg, BANK_RANGE);
  const usual = search({ ...known, bankDeg }, PULL);
  const gentle = search({ ...known, bankDeg, rollRateDegPerSec: 3, bankPerDegree: 0.8 }, PULL);
  const nearest = (gentle.price < usual.price ? gentle : usual).figures;
  const roughness = flyOnPaper(turn, nearest);
  const seconds = Math.max(1, (turn.at(-1)?.at ?? 0) - (turn[0]?.at ?? 0));
  const { figures } = search(nearest, PULL + (PULL_OF_ROUGHNESS * (roughness.bank + roughness.heading)) / seconds);
  const flown = flyOnPaper(turn, figures);
  const gainSeen = flown.withinSeconds >= GAIN_SECONDS;
  return {
    ...figures,
    ...(gainSeen ? {} : { bankPerDegree: known.bankPerDegree, offsetDeg: known.offsetDeg }),
    gainSeen,
    limitSeen: flown.beyondSeconds >= LIMIT_SECONDS,
    steepestDeg,
    turnedDeg,
    tasKt: speeds / turn.length,
    bankErrorDeg: Math.sqrt(flown.bank),
    headingErrorDeg: Math.sqrt(flown.heading),
  };
}

/** Whether the turn on paper came near enough to the one flown to go by. */
export function isTelling(fit: TurnFit): boolean {
  return fit.bankErrorDeg <= MOST_BANK_ERROR_DEG && fit.headingErrorDeg <= MOST_HEADING_ERROR_DEG;
}

/** A bank this near to what was reckoned with, in degrees, teaches nothing. */
const WORTH_DEG = 1;
/** No autopilot is taken to bank more than this (or less than makes a turn worth looking at), or to hold a turn slower or faster than the second and third figures, in degrees a second. */
const MOST_BANK_DEG = 45;
const RATE_RANGE: readonly [number, number] = [0.5, 8];
/**
 * The unit reckons with no quicker an autopilot than this, however quick it looks. A quick one that is taken for
 * an ordinary one begins its turns a few seconds early and nothing is lost; an ordinary one that is taken for a
 * quick one swings wide, and is steered at a point too near ahead.
 */
const TRUSTED_ROLL_RANGE: readonly [number, number] = [1, 8];
const TRUSTED_GAIN_RANGE: readonly [number, number] = [0.3, 2];
/** A figure of the roll or the roll-out has to differ by this share of itself to be worth a change. */
const WORTH_SHARE = 0.1;

/**
 * The profile as a bank that the autopilot does not go beyond, at a speed, corrects it. A limit is a bank or a
 * rate of turn, and one speed does not say which. What was taken to hold the aircraft back at that speed is set
 * to what the aircraft showed. A bank above the bank limit raises that as well. And one below it, where the rate
 * of turn was taken to be the limit, as at a low speed, lowers both: an aircraft that banks fifteen degrees at a
 * hundred and twenty knots may bank no more at two hundred and fifty, and if it does, its turn there begins too
 * early, which costs little, and not too late, which costs a mile. An aircraft flown at two speeds teaches both.
 */
export function profileOfBank(profile: TurnProfile, bankDeg: number, tasKt: number): TurnProfile {
  const bank = Math.abs(bankDeg);
  if (Math.abs(bank - turnBankDeg(tasKt, profile)) < WORTH_DEG) return profile;
  const byRate = profile.turnRateLimit > 0 && bankOfTurnRate(profile.turnRateLimit, tasKt) < profile.bankLimitDeg;
  const limit = within(bank, [LEAST_BANK_DEG, MOST_BANK_DEG]);
  if (!byRate) return { ...profile, bankLimitDeg: limit };
  const less = bank < turnBankDeg(tasKt, profile);
  return { ...profile, turnRateLimit: within(turnRateOfBank(bank, tasKt), RATE_RANGE), bankLimitDeg: less ? limit : Math.max(profile.bankLimitDeg, limit) };
}

/** The profile as a turn corrects it: the same object where the turn shows nothing that was not reckoned with. */
export function profileOfTurn(profile: TurnProfile, fit: TurnFit): TurnProfile {
  // A limit that was not reached is not known. But the aircraft did bank as steeply as it did.
  const steeper = fit.limitSeen || fit.steepestDeg > turnBankDeg(fit.tasKt, profile);
  const banked = steeper ? profileOfBank(profile, fit.limitSeen ? fit.bankDeg : fit.steepestDeg, fit.tasKt) : profile;
  const rollRateDegPerSec = within(fit.rollRateDegPerSec, TRUSTED_ROLL_RANGE);
  const bankPerDegree = within(fit.bankPerDegree, TRUSTED_GAIN_RANGE);
  const same = (figure: number, reckoned: number): boolean => Math.abs(figure - reckoned) <= WORTH_SHARE * reckoned;
  if (banked === profile && same(rollRateDegPerSec, profile.rollRateDegPerSec) && same(bankPerDegree, profile.bankPerDegree)) return profile;
  return { ...banked, rollRateDegPerSec, bankPerDegree };
}

/** A turn begins when the bug stands this far from the heading, in degrees, and is watched from this many seconds before. */
const BEGIN_DEG = 12;
const BEFORE_SECONDS = 3;
/** It is over when the heading is this near the bug with no more bank than the second figure, for so many seconds; or when it has gone on this long. */
const SETTLED_DEG = 3;
const SETTLED_BANK_DEG = 5;
const SETTLED_SECONDS = 3;
const LONGEST_TURN_SECONDS = 300;
/** Moments are kept this far apart, in seconds, and no more of them than this: a longer turn is kept at twice the distance. */
const APART_SECONDS = 0.2;
const MOST_MOMENTS = 600;
/** The bug has moved, for the history of a turn, once it stands this far from where it was, in degrees. */
const MOVED_DEG = 1;
/** With nothing heard for longer than this, in seconds, the turn is not one history any more. */
const LOST_SECONDS = 2;

export class TurnWatch {
  private before: TurnMoment[] = [];
  private turn: TurnMoment[] | null = null;
  private apart = APART_SECONDS;
  private settled = 0;

  /** True while a turn is being watched. */
  get turning(): boolean {
    return this.turn !== null;
  }

  /** The turn so far. Empty while there is none. */
  get sofar(): readonly TurnMoment[] {
    return this.turn ?? [];
  }

  /** Something else than the autopilot flies the aircraft, or nothing is known of it: what was seen is no part of a turn. */
  reset(): void {
    this.before = [];
    this.turn = null;
    this.apart = APART_SECONDS;
    this.settled = 0;
  }

  /**
   * A moment of the flight, while the aircraft's autopilot flies it in heading mode. `offsetDeg`: how far to the
   * right of its bug the aircraft is known to settle. Returns the whole history of a turn when it is over.
   */
  take(moment: TurnMoment, offsetDeg: number): readonly TurnMoment[] | null {
    const last = (this.turn ?? this.before).at(-1);
    if (last !== undefined) {
      const gap = moment.at - last.at;
      if (gap > LOST_SECONDS || gap < 0) this.reset();
      // Tenths of a second do not add up exactly. A moment in which the bug has moved is kept however near it is to the last:
      // when the bug moved is what the roll into a turn is measured from.
      else if (gap < this.apart - 1e-6 && Math.abs(turnAngle(last.bugMag, moment.bugMag)) < MOVED_DEG) return null;
    }
    const left = Math.abs(turnAngle(moment.headingMag, moment.bugMag + offsetDeg));
    if (this.turn === null) {
      this.before.push(moment);
      while (moment.at - (this.before[0]?.at ?? moment.at) > BEFORE_SECONDS) this.before.shift();
      if (left < BEGIN_DEG) return null;
      this.turn = this.before;
      this.before = [];
      this.settled = 0;
      return null;
    }
    const turn = this.turn;
    const since = moment.at - (turn.at(-1)?.at ?? moment.at);
    turn.push(moment);
    this.settled = left < SETTLED_DEG && Math.abs(moment.bankDeg) < SETTLED_BANK_DEG ? this.settled + since : 0;
    if (this.settled >= SETTLED_SECONDS - 1e-6 || moment.at - (turn[0]?.at ?? moment.at) >= LONGEST_TURN_SECONDS) {
      this.reset();
      return turn;
    }
    if (turn.length >= MOST_MOMENTS) {
      this.turn = thinned(turn);
      this.apart *= 2;
    }
    return null;
  }
}

/** One moment of every two: the first, unless the bug moved with the second. */
function thinned(turn: readonly TurnMoment[]): TurnMoment[] {
  const kept: TurnMoment[] = [];
  for (let i = 0; i < turn.length; i += 2) {
    const [first, second] = [turn[i], turn[i + 1]];
    if (first === undefined) break;
    kept.push(second !== undefined && Math.abs(turnAngle(first.bugMag, second.bugMag)) >= MOVED_DEG ? second : first);
  }
  return kept;
}
