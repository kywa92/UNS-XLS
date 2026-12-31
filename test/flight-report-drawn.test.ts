/**
 * What a recorded flight shows, on recordings drawn by hand: an aircraft that flies eastwards along the equator at four
 * miles a minute, so that where it is, how far off its leg, and how long everything took can be worked out on paper.
 * The flights of flight-report.test.ts are flown by a unit; these are not, and so they hold the measuring itself.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_TURN_PROFILE } from '../src/core/guidance/turn.ts';
import type { SteeringPanelState } from '../src/core/sim/panel.ts';
import { BUILT_IN_PROFILES } from '../src/core/sim/profile.ts';
import { headerLine, ownshipLine, slowLine, statusLine } from '../src/core/sim/recording.ts';
import type { OwnshipSample, SlowState } from '../src/core/sim/types.ts';
import { EMPTY_SLOW_STATE } from '../src/core/sim/types.ts';
import type { RecordedLeg } from '../src/core/sim/unit-lines.ts';
import { bugLine, legLine, profileLine, steeringLine } from '../src/core/sim/unit-lines.ts';
import type { AircraftReport, FlightReport } from '../src/host/flight-report.ts';
import { suggestedProfile } from '../src/host/flight-report.ts';
import { reportText } from '../src/host/flight-report-text.ts';
import { reportOf, STOCK } from './support/recorded.ts';

const KNOTS = 240;
/** Degrees of longitude (or latitude) for a nautical mile on the unit's sphere, near enough: a minute of arc. */
const MILE = 1 / 60;

/** Where the aircraft is after so many seconds, so many miles to the right of the equator. */
function at(second: number, offNm: number = 0, more: Partial<OwnshipSample> = {}): OwnshipSample {
  return {
    simTime: 1_800_000_000_000 + second * 1000, lat: -offNm * MILE, lon: ((second * KNOTS) / 3600) * MILE, altitudeFt: 9000, heightFt: 8000,
    headingTrue: 90, headingMag: 90, trackTrue: 90, groundSpeedKt: KNOTS, tasKt: KNOTS, iasKt: 210, mach: 0.4, verticalSpeedFpm: 0,
    bankDeg: 0, pitchDeg: 0, windFromTrue: 0, windKt: 0, onGround: false, paused: false, ...more,
  };
}

const EAST: RecordedLeg = { from: 'A', to: 'B', start: { lat: 0, lon: 0 }, end: { lat: 0, lon: 2 }, joining: false, change: 'AUTO', alert: false, next: 'C', way: 'track' };

function slowAt(bugMag: number | null, autopilot: Partial<SlowState['autopilot']> = {}, aircraft: SlowState['aircraft'] = { title: 'Drawn', type: 'DRWN' }): SlowState {
  return { ...EMPTY_SLOW_STATE, autopilot: { engaged: true, headingMode: true, headingBugMag: bugMag, bankLimitDeg: null, ...autopilot }, aircraft };
}

function steering(more: Partial<SteeringPanelState> = {}): SteeringPanelState {
  return {
    unitOn: true, bug: 'fractional', bugShown: true, state: 'active', fault: null, disengaged: null, mode: 'track', headingMag: 90, trackMag: 90, held: true, bugMag: 90, crossTrackNm: 0, besideNm: 0,
    windFromTrue: 0, windKt: 0, tasKt: KNOTS, turnBankDeg: 25, turnsFrom: 'usual', trimDeg: 0, turns: { ...DEFAULT_TURN_PROFILE }, test: { state: 'idle', fromMag: null, toMag: null, shownMag: null, tookMs: null }, ...more,
  };
}

/** The start of every drawing: live, on the leg, with the unit steering. */
const BEGIN = [
  headerLine({ kind: 'msfs', label: 'MSFS SIMCONNECT', started: '2026-12-28T19:02:11.000Z', app: '0.1.0' }),
  statusLine(0, { state: 'live', detail: '', simulator: 'MSFS 2024', address: null }), legLine(0, EAST), profileLine(0, STOCK), slowLine(0, slowAt(90)), steeringLine(0, steering()),
];

function draw(seconds: number, each: (second: number) => string[]): string[] {
  const lines = [...BEGIN];
  for (let second = 0; second <= seconds; second++) lines.push(...each(second));
  return lines;
}

function only(report: FlightReport): AircraftReport {
  assert.equal(report.aircraft.length, 1);
  return report.aircraft[0] ?? assert.fail();
}

function near(actual: number | null | undefined, expected: number, tolerance: number, message: string): void {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= tolerance, `${message}: ${actual} is not within ${tolerance} of ${expected}`);
}

test('a straight leg, second by second: when the aircraft is on it, how far off it is then, and how the bug moves', () => {
  // In from 0.395 miles at a hundredth a second: within a tenth at 30 seconds, nearest at 37, and from there between 0.01 and 0.05, four times.
  const off = (second: number): number => (second < 37 ? 0.395 - 0.01 * second : 0.03 + 0.02 * Math.sin(((second - 37) * Math.PI) / 20));
  const bugs = new Map([[10, 85], [40, 90], [50, 91], [60, 90.5], [70, 90.5], [80, 92]]);
  const report = reportOf(draw(197, (second) => [...(bugs.has(second) ? [bugLine(second * 1000, bugs.get(second) ?? 0)] : []), ownshipLine(second * 1000, at(second, off(second)))]));
  const [leg, ...others] = only(report).legs;
  assert.deepEqual([others.length, leg?.from, leg?.to, leg?.t, leg?.notJudged], [0, 'A', 'B', 0, null]);
  near(leg?.beganNm, 0.395, 0.001, 'where it began');
  assert.equal(leg?.onLegAfterSeconds, 30);
  assert.deepEqual([leg?.straightSeconds, leg?.countedSeconds], [167, 160], 'on it from the thirtieth second on, and counted from the nearest');
  near(leg?.worstNm, 0.05, 0.0005, 'the farthest, and not the tenth of a mile that it came in from');
  near(leg?.usualNm, 0.03, 0.0005, 'the usual: as often more as less');
  // Five commands after it was on the leg; up, down, not at all, and up: twice the other way.
  near(leg?.commandsPerMinute, (5 / 167) * 60, 1e-9, 'commands a minute');
  near(leg?.reversalsPerMinute, (2 / 167) * 60, 1e-9, 'to and fro');
  const { straight } = only(report).acceptance;
  assert.deepEqual([straight.verdict, straight.legs], ['met', 1]);
  near(straight.minutes, 160 / 60, 1e-9, 'minutes');
  near(report.minutes, 197 / 60, 1e-9, 'the whole flight');
  near(only(report).minutes, 197 / 60, 1e-9, 'the aircraft\'s part');
  assert.deepEqual([report.samplesPerSecond, report.longestGapMs, report.pausedSeconds], [1, 1000, 0]);
  // To the left of the leg it is the same, with the sign turned.
  near(only(reportOf(draw(197, (second) => [ownshipLine(second * 1000, at(second, -off(second)))]))).legs[0]?.beganNm, -0.395, 0.001, 'to the left');
});

test('what counts as on the leg: near it, along it, and with the wings about level, all at once', () => {
  const from = (more: (second: number) => Partial<OwnshipSample>, off: number = 0.05): number | null | undefined => only(reportOf(draw(100, (second) => [ownshipLine(second * 1000, at(second, off, more(second)))]))).legs[0]?.onLegAfterSeconds;
  assert.equal(from(() => ({})), 0);
  assert.equal(from((second) => (second < 20 ? { trackTrue: 84.9 } : {})), 20, 'across it');
  assert.equal(from((second) => (second < 20 ? { trackTrue: 94.9 } : {})), 0);
  assert.equal(from((second) => (second < 20 ? { trackTrue: 270 } : {})), 20, 'the other way along it');
  assert.equal(from((second) => (second < 20 ? { bankDeg: -5.5 } : {})), 20, 'banked');
  assert.equal(from((second) => (second < 20 ? { bankDeg: 4.9 } : {})), 0);
  assert.equal(from(() => ({ bankDeg: null })), 0, 'a simulator that does not give the bank');
  assert.equal(from(() => ({}), 0.11), null);
  // A quarter of a mile off all the way: never on the leg, and a miss from the first second.
  const beside = only(reportOf(draw(100, (second) => [ownshipLine(second * 1000, at(second, 0.25))])));
  assert.deepEqual([beside.legs[0]?.straightSeconds, beside.acceptance.straight.verdict], [100, 'missed']);
  near(beside.legs[0]?.worstNm, 0.25, 0.001, 'as far off as it was');
  // Coming in by a hundredth of a mile a second it is not beside it, however long that takes.
  const coming = only(reportOf(draw(100, (second) => [ownshipLine(second * 1000, at(second, 1.2 - 0.01 * second))])));
  assert.deepEqual([coming.legs[0]?.straightSeconds, coming.acceptance.straight.verdict], [0, 'not-flown']);
  // A minute is what it takes: fifty-nine seconds are none.
  assert.equal(only(reportOf(draw(59, (second) => [ownshipLine(second * 1000, at(second))]))).acceptance.straight.verdict, 'not-flown');
  assert.equal(only(reportOf(draw(60, (second) => [ownshipLine(second * 1000, at(second))]))).acceptance.straight.verdict, 'met');
  // Too short to show that it is met, and long enough to show that it is not: on the leg, and then a quarter of a mile off it.
  const wandering = only(reportOf(draw(50, (second) => [ownshipLine(second * 1000, at(second, second < 20 ? 0.02 : 0.02 + 0.01 * (second - 20)))]))).acceptance.straight;
  assert.deepEqual([wandering.verdict, wandering.legs], ['missed', 1]);
  near(wandering.worstNm, 0.32, 0.001, 'as far as it went');
});

test('Found by review: a swing out of the turn is the turn\'s for a minute, and is not held against the straight leg as well', () => {
  /** On the leg from the first second on, off it by so much from the twentieth second to the one given, and close to it again. */
  const swung = (offNm: number, until: number, seconds: number): AircraftReport => only(reportOf(draw(seconds, (second) => [ownshipLine(second * 1000, at(second, second < 20 || second >= until ? 0.03 * Math.sign(offNm) : offNm))])));
  const back = swung(0.15, 50, 100);
  assert.deepEqual([back.acceptance.straight.verdict, back.legs[0]?.onLegAfterSeconds, back.legs[0]?.straightSeconds, back.legs[0]?.countedSeconds], ['met', 0, 100, 50]);
  near(back.legs[0]?.worstNm, 0.03, 0.0005, 'counted from where it was back');
  near(back.acceptance.straight.minutes, 50 / 60, 1e-9, 'and so are the minutes');
  assert.equal(swung(-0.15, 50, 100).acceptance.straight.verdict, 'met', 'to the other side');
  // It has a minute. If it is coming nearer when that is over, it is on its way back.
  assert.equal(swung(0.15, 62, 120).acceptance.straight.verdict, 'met');
  const late = swung(0.15, 63, 120);
  assert.equal(late.acceptance.straight.verdict, 'missed', 'still out, and coming no nearer: that is how it holds the leg');
  near(late.legs[0]?.worstNm, 0.15, 0.001, 'as far as that is');
  // The minute is counted from where the swing turns round: at four miles a minute, where the track is within 1.43 degrees of the leg's direction.
  const swinging = (outUntil: number, trackDeg: number, until: number, seconds: number): AircraftReport => only(reportOf(draw(seconds, (second) => [
    ownshipLine(second * 1000, at(second, second < outUntil ? (0.15 * second) / outUntil : second < until ? 0.15 : 0.03, { trackTrue: 90 + (second < outUntil ? trackDeg : 0) })),
  ])));
  assert.equal(swinging(45, 1.5, 106, 160).acceptance.straight.verdict, 'met');
  assert.equal(swinging(45, 1.5, 108, 160).acceptance.straight.verdict, 'missed');
  assert.equal(swinging(45, 1.4, 63, 160).acceptance.straight.verdict, 'missed', 'one that has turned round already');
  // Without a turn before it there is nothing else that a wide swing is held against: it is a miss, however soon it is back.
  assert.equal(swung(0.199, 30, 100).acceptance.straight.verdict, 'met');
  assert.equal(swung(0.201, 30, 100).acceptance.straight.verdict, 'missed');
  // Half a minute has to be left to go by.
  assert.equal(swung(0.15, 50, 79).acceptance.straight.verdict, 'not-flown');
  assert.equal(swung(0.15, 50, 80).acceptance.straight.verdict, 'met');
  assert.deepEqual([swung(0.15, 99, 49).legs[0]?.worstNm, swung(0.15, 99, 49).acceptance.straight.verdict], [null, 'not-flown'], 'it ended in the swing');
});

test('Found by review: only a leg change that the unit announced and made is held against the second number', () => {
  // Twelve miles east to B in three minutes, and south from there.
  const first: RecordedLeg = { ...EAST, end: { lat: 0, lon: 0.2 } };
  const second: RecordedLeg = { ...EAST, from: 'B', to: 'C', start: first.end, end: { lat: -0.5, lon: 0.2 }, next: null };
  /** On the new leg from the turn on; or, for a flight that has a swing in it, as far to the left of it as that says so many seconds later, with the track that goes with it. */
  const flight = (before: Partial<RecordedLeg>, seconds: number = 300, swing: (after: number) => number = () => 0): AircraftReport => only(reportOf(draw(seconds, (s) => {
    const after = s - 180;
    const place = at(180 + (swing(after) * 3600) / KNOTS, (after * KNOTS) / 3600, { headingTrue: 180, headingMag: 180, trackTrue: 180 - (Math.asin((swing(after + 1) - swing(after)) / (KNOTS / 3600)) * 180) / Math.PI });
    return [
      ...(s === 0 ? [legLine(0, first)] : s === 150 ? [legLine(150_000, { ...first, alert: true, ...before })] : s === 180 ? [legLine(180_000, second)] : []),
      ownshipLine(s * 1000, s < 180 ? at(s) : place),
    ];
  })));
  const changed = (before: Partial<RecordedLeg>): unknown => {
    const { corners, acceptance } = flight(before);
    assert.equal(corners.length, 1);
    near(corners[0]?.turnDeg, 90, 0.1, 'to the right');
    return [corners[0]?.notJudged, acceptance.corners.verdict, acceptance.corners.turns];
  };
  assert.deepEqual(changed({}), [null, 'met', 1]);
  assert.deepEqual(changed({ alert: false }), ['by-hand', 'not-flown', 0], 'it had not said that it would');
  assert.deepEqual(changed({ change: 'MAN' }), ['by-hand', 'not-flown', 0], 'it leaves that to the pilot');
  assert.deepEqual(changed({ next: null }), ['by-hand', 'not-flown', 0], 'the plan ended at B when the aircraft came to it');
  assert.deepEqual(changed({ next: 'D' }), ['by-hand', 'not-flown', 0], 'it would have gone somewhere else');
  // The steering taken away at the very moment of the leg change, and given only then: the unit has flown into the turn, or out of it, and not round it.
  const drawn = (more: (s: number) => string[]): AircraftReport => only(reportOf(draw(300, (s) => [
    ...(s === 0 ? [legLine(0, first)] : s === 150 ? [legLine(150_000, { ...first, alert: true })] : []), ...more(s), ...(s === 180 ? [legLine(180_000, second)] : []),
    ownshipLine(s * 1000, s < 180 ? at(s) : at(180, ((s - 180) * KNOTS) / 3600, { headingTrue: 180, headingMag: 180, trackTrue: 180 })),
  ])));
  assert.equal(drawn((s) => (s === 180 ? [steeringLine(180_000, steering({ state: 'off' }))] : [])).corners[0]?.notJudged, 'not-steered');
  assert.equal(drawn((s) => (s === 0 ? [steeringLine(0, steering({ state: 'off' }))] : s === 180 ? [steeringLine(180_000, steering())] : [])).corners[0]?.notJudged, 'not-steered');
  // No leg at all for the last five seconds before it: the flight did not come from one leg onto the other.
  assert.deepEqual(drawn((s) => (s === 175 ? [legLine(175_000, null)] : [])).corners, []);

  // It passes over the new leg at three degrees, goes out beyond it until it turns round after so many seconds, and comes back.
  const out = (turnsRound: number) => (after: number): number => 0.0035 * Math.max(0, after < turnsRound ? after : Math.max(4, 2 * turnsRound - after));
  const both = (seconds: number, turnsRound: number): unknown => {
    const { acceptance, corners: [turn], legs: [, leg] } = flight({}, 180 + seconds, out(turnsRound));
    return [turn?.notJudged, turn?.onLegAfterSeconds, acceptance.corners.verdict, leg?.straightSeconds, leg?.worstNm?.toFixed(2)];
  };
  assert.deepEqual(both(30, 40), ['cut-short', 0, 'not-flown', 30, undefined], 'it was on the leg, and nobody knows how far beyond it it would have gone');
  assert.deepEqual(both(150, 40), [null, 0, 'met', 150, '0.01'], '0.14 of a mile beyond it, and back: that is the turn\'s, and it may');
  assert.deepEqual(both(200, 70), [null, 0, 'missed', 200, '0.01'], '0.24 of a mile: that is the turn\'s too, and the leg was held well after it');
});

test('of several legs the worst counts, a leg of no length says nothing, and a flight with no leg for a while goes on after it', () => {
  // A minute and a half each: 0.02 off, no leg at all for ten seconds, and 0.06 off.
  const report = reportOf(draw(200, (second) => [
    ...(second === 90 ? [legLine(90_000, null)] : second === 100 ? [legLine(100_000, { ...EAST, to: 'D' })] : []),
    ownshipLine(second * 1000, at(second, second < 95 ? 0.02 : 0.06)),
  ]));
  const { legs, acceptance } = only(report);
  assert.deepEqual(legs.map(({ to, straightSeconds }) => [to, straightSeconds]), [['B', 89], ['D', 100]]);
  assert.equal(acceptance.straight.legs, 2);
  near(acceptance.straight.worstNm, 0.06, 0.0005, 'the worst of the two');
  near(acceptance.straight.minutes, 189 / 60, 1e-9, 'both together');
  // From a place to the same place: there is nothing to be on, and an aircraft that circles there is not on it either.
  for (const end of [EAST.start, { lat: 0.0001, lon: 0 }]) {
    const none = only(reportOf(draw(100, (second) => [...(second === 0 ? [legLine(0, { ...EAST, end })] : []), ownshipLine(second * 1000, at(second, 0))])));
    assert.deepEqual([none.legs.length, none.acceptance.straight.verdict, none.acceptance.straight.minutes], [0, 'not-flown', 0]);
  }
});

test('how soon the bug is shown: the middle of the delays, and the longest of nine in ten', () => {
  // Four commands, ten seconds apart, shown after 0.3, 0.9, 0.1 and 0.5 seconds.
  const lines = draw(60, (second) => [ownshipLine(second * 1000, at(second))]);
  const extra: Array<[number, string]> = [];
  for (const [i, delay] of [300, 900, 100, 500].entries()) {
    const t = 10_000 * (i + 1);
    extra.push([t, bugLine(t, 100 + 10 * i)], [t + delay, slowLine(t + delay, slowAt(100 + 10 * i))]);
  }
  const all = [...BEGIN, ...[...lines.slice(BEGIN.length).map((line): [number, string] => [Number(/^\{"t":(\d+)/.exec(line)?.[1]), line]), ...extra].sort(([a], [b]) => a - b).map(([, line]) => line)];
  const { bug } = only(reportOf(all));
  assert.deepEqual([bug.commands, bug.shownAfterMs, bug.neverShown], [4, { median: 300, most: 900, count: 4 }, 0]);
  // The last of them not shown at all: three delays, and one command that was lost.
  const lost = only(reportOf(all.filter((line) => !line.includes('"headingBugMag":130')))).bug;
  assert.deepEqual([lost.shownAfterMs, lost.neverShown], [{ median: 300, most: 900, count: 3 }, 1]);
});

test('the hand on the bug: each time is counted, with the longest that the unit took to let go', () => {
  const lines = draw(100, (second) => {
    const t = second * 1000;
    const said = (more: Partial<SteeringPanelState>, bug: number): string[] => [slowLine(t, slowAt(bug)), steeringLine(t, steering(more))];
    const extra =
      second === 1 ? [bugLine(t, 90), ...said({}, 90)] :
      second === 10 ? said({}, 100) : // a nudge, and it stands where it stood
      second === 11 ? said({}, 90) :
      second === 20 ? said({}, 120) : // the pilot turns the bug
      second === 22 ? said({ state: 'off', disengaged: 'bug-moved' }, 120) :
      second === 40 ? [bugLine(t, 90), ...said({}, 90)] : // told to steer again
      second === 60 ? said({}, 70) :
      second === 61 ? said({ state: 'off', disengaged: 'bug-moved' }, 70) : [];
    return [...extra, ownshipLine(t, at(second))];
  });
  const { bug, acceptance } = only(reportOf(lines));
  assert.deepEqual(bug.letGo, [{ t: 22_000, why: 'bug-moved', afterSeconds: 2 }, { t: 61_000, why: 'bug-moved', afterSeconds: 1 }]);
  assert.deepEqual(acceptance.hand, { verdict: 'met', times: 2, longestSeconds: 2 });
});

test('the wind: only level flight, and not the first ten seconds of it', () => {
  // Heading 090 at 240 knots of airspeed with 20 knots from the north: the ground goes by as the sum of the two.
  const drifting = (windFromTrue: number, windKt: number, banked: (second: number) => boolean = () => false, tasKt: number = KNOTS) => (second: number): string[] => {
    const south = 20;
    return [ownshipLine(second * 1000, at(second, 0, { windFromTrue, windKt, tasKt, trackTrue: 90 + (Math.atan2(south, KNOTS) * 180) / Math.PI, groundSpeedKt: Math.hypot(south, KNOTS), bankDeg: banked(second) ? 10 : 0 }))];
  };
  const right = only(reportOf(draw(100, drifting(0, 20)))).wind;
  // The first moment has none before it, so level flight begins with the second.
  assert.equal(right?.seconds, 89);
  near(right?.windKt, 20, 1e-6, 'the wind');
  near(right?.offKt, 0, 0.05, 'which explains the drift');
  near(only(reportOf(draw(100, drifting(180, 20)))).wind?.offKt, 40, 0.1, 'from the other side: twice its strength');
  near(only(reportOf(draw(100, drifting(0, 20, () => false, KNOTS - 30)))).wind?.offKt, 30, 0.1, 'an airspeed that is thirty knots wrong');
  // Banked from the fortieth second to the forty-fifth: 28 seconds before that, and 44 from ten seconds after it.
  assert.equal(only(reportOf(draw(100, drifting(0, 20, (second) => second >= 40 && second <= 45)))).wind?.seconds, 72);
  assert.equal(only(reportOf(draw(39, drifting(0, 20)))).wind, null, 'under half a minute is too little to say');
});

test('what the recording does not say was so is not taken to have been so: a flight without a word of the steering', () => {
  const lines = draw(100, (second) => [ownshipLine(second * 1000, at(second))]).filter((line) => !line.includes('"g":'));
  const { legs, acceptance } = only(reportOf(lines));
  assert.deepEqual([legs, acceptance.straight.verdict], [[], 'not-flown']);
});

test('the speed of time is looked at for each aircraft by itself', () => {
  // A hundred seconds in one, at the usual speed, and a hundred in the next, which goes twice as far as its speed says.
  const other = { title: 'Another', type: 'ANTR' };
  const report = reportOf(draw(200, (second) => [
    ...(second === 100 ? [slowLine(100_000, slowAt(90, {}, other))] : []),
    ownshipLine(second * 1000, at(second < 100 ? second : 100 + 2 * (second - 100))),
  ]));
  assert.deepEqual(report.aircraft.map(({ title, legs }) => [title, legs.map(({ notJudged }) => notJudged)]), [['Drawn', [null]], ['Another', ['other-time']]]);
});

test('aircraft are told apart by name and by type, also where a simulator gives only one of them', () => {
  const flight = (aircraft: (second: number) => SlowState['aircraft']): Array<[string | null, string | null, number]> =>
    reportOf(draw(100, (second) => [...(second % 10 === 0 ? [slowLine(second * 1000, slowAt(90, {}, aircraft(second)))] : []), ownshipLine(second * 1000, at(second))]))
      .aircraft.filter(({ title }) => title !== 'Drawn').map(({ title, type, t }) => [title, type, t]);
  // X-Plane over UDP gives the type alone.
  assert.deepEqual(flight((second) => ({ title: null, type: second < 50 ? 'C172' : 'B738' })), [[null, 'C172', 0], [null, 'B738', 50_000]]);
  assert.deepEqual(flight((second) => ({ title: second < 50 ? 'One' : 'Two', type: null })), [['One', null, 0], ['Two', null, 50_000]]);
  assert.deepEqual(flight((second) => ({ title: 'The same', type: second < 50 ? 'C172' : 'B738' })), [['The same', 'C172', 0], ['The same', 'B738', 50_000]]);
  // A moment in which the simulator says nothing is no other aircraft.
  assert.deepEqual(flight((second) => (second === 50 ? { title: null, type: null } : { title: 'One', type: 'C172' })), [['One', 'C172', 0]]);
});

test('whether the autopilot was in heading mode: yes, no, or not said', () => {
  const said = (autopilot: Partial<SlowState['autopilot']>): boolean => only(reportOf(draw(20, (second) => [slowLine(second * 1000, slowAt(90, autopilot)), ownshipLine(second * 1000, at(second))]).filter((line, i) => i !== 4))).modeSaid;
  assert.deepEqual([said({}), said({ engaged: false, headingMode: null }), said({ engaged: null, headingMode: false })], [true, true, true]);
  assert.deepEqual([said({ engaged: null, headingMode: null }), said({ engaged: true, headingMode: null }), said({ engaged: null, headingMode: true })], [false, false, false]);
});

test('which way to the bug goes into a profile', () => {
  const [stock, slot, fine] = ['stock-msfs', 'msfs-slot-1', 'msfs-fine'].map((id) => BUILT_IN_PROFILES.find((profile) => profile.id === id) ?? assert.fail(id));
  type Tried = [typeof stock, 'taken' | 'not-taken' | 'not-shown'];
  const way = (tried: Tried[], by: 'stock' | 'hand' = 'stock', last = stock): unknown => {
    const lines = draw(20, (second) => [ownshipLine(second * 1000, at(second))]);
    tried.forEach(([profile, state], i) => {
      const t = 20_100 + i * 100;
      lines.push(profileLine(t, { ...STOCK, id: profile?.id ?? '', name: profile?.name ?? '', by: 'hand' }), steeringLine(t + 50, steering({ state: 'off', test: { state, fromMag: 90, toMag: 95, shownMag: 95, tookMs: i } })));
    });
    lines.push(profileLine(21_000, { ...STOCK, id: last?.id ?? '', name: last?.name ?? '', by }));
    const report = reportOf(lines);
    return (suggestedProfile(report, only(report))?.['headingBug'] as { set?: unknown } | undefined)?.set;
  };
  assert.equal(way([[stock, 'taken']]), undefined);
  assert.equal(way([[stock, 'not-taken']]), undefined, 'nothing else was tried');
  assert.equal(way([[stock, 'not-taken'], [slot, 'not-taken'], [fine, 'not-shown']]), undefined, 'and nothing else was taken');
  assert.deepEqual(way([[stock, 'not-taken'], [slot, 'not-taken'], [fine, 'taken']]), { event: 'AP_HEADING_BUG_SET_EX1', unit: 'ex1' });
  assert.equal(way([[slot, 'taken']]), undefined, 'the usual way was not tried, and may do as well');
  assert.equal(way([[slot, 'not-taken'], [fine, 'taken']]), undefined, 'nor here');
  assert.equal(way([[stock, 'not-taken'], [stock, 'taken'], [slot, 'taken']]), undefined, 'it was, the second time');
  assert.deepEqual(way([[slot, 'taken']], 'hand', slot), slot?.bug.set, 'picked by hand, and flown with');
});

test('Found by review: a verdict that still stands when another profile is taken up is not that one\'s', () => {
  // The usual way is tried and not taken. For a moment after slot 1 has been picked, the unit still says so; then slot 1 is tried and taken, and the usual one is picked again.
  const said = (t: number, state: 'idle' | 'running' | 'taken' | 'not-taken', tookMs: number | null): string =>
    steeringLine(t, steering({ state: 'off', test: { state, fromMag: 90, toMag: 95, shownMag: state === 'taken' ? 95 : 90, tookMs } }));
  const [stock, slot] = ['stock-msfs', 'msfs-slot-1'].map((id) => BUILT_IN_PROFILES.find((profile) => profile.id === id) ?? assert.fail(id));
  const pick = (t: number, profile: typeof stock): string => profileLine(t, { ...STOCK, id: profile?.id ?? '', name: profile?.name ?? '', by: 'hand' });
  const report = reportOf([
    ...draw(20, (second) => [ownshipLine(second * 1000, at(second))]),
    said(21_000, 'running', null), said(24_000, 'not-taken', null), said(25_000, 'not-taken', null),
    pick(26_000, slot), said(26_020, 'not-taken', null), said(26_040, 'idle', null),
    said(27_000, 'running', null), said(27_600, 'taken', 480), said(28_600, 'taken', 480),
    pick(29_000, stock), said(29_020, 'taken', 480), said(29_040, 'idle', null),
    // Tried once more, with the same outcome to the millisecond: that is another test.
    said(30_000, 'running', null), said(33_000, 'not-taken', null),
  ]);
  assert.deepEqual(only(report).bug.tests, [
    { t: 24_000, verdict: 'not-taken', tookMs: null, profile: stock?.name },
    { t: 27_600, verdict: 'taken', tookMs: 480, profile: slot?.name },
    { t: 33_000, verdict: 'not-taken', tookMs: null, profile: stock?.name },
  ]);
  assert.deepEqual((suggestedProfile(report, only(report))?.['headingBug'] as { set?: unknown } | undefined)?.set, slot?.bug.set);
});

test('the profiles that were in use, each once, the last one last; and what a file says of an aircraft that is not named', () => {
  const [stock, slot, fine] = ['stock-msfs', 'msfs-slot-1', 'msfs-fine'];
  const used = (id: string | null, second: number): string => profileLine(second * 1000, id === null ? null : { ...STOCK, id, name: id });
  const inUse = new Map([[10, slot], [20, fine], [30, null], [40, stock], [50, slot], [60, stock]] as Array<[number, string | null]>);
  const lines = draw(70, (second) => [...(inUse.has(second) ? [used(inUse.get(second) ?? null, second)] : []), ownshipLine(second * 1000, at(second))]);
  assert.deepEqual(only(reportOf(lines)).profiles.map(({ id }) => id), [fine, slot, stock]);
  assert.ok(reportText(reportOf(lines)).length > 10);

  // One that turns otherwise than usual, with a name and a type, with one of the two, and with neither.
  const calledFor = (aircraft: SlowState['aircraft']): unknown => {
    const report = reportOf(lines);
    const gentle = { ...only(report), ...aircraft, autopilot: { profile: { ...DEFAULT_TURN_PROFILE, bankLimitDeg: 15 }, turns: 1, tasKt: 250 } };
    return suggestedProfile(report, gentle)?.['aircraft'];
  };
  assert.deepEqual(calledFor({ title: 'Cessna Citation CJ4', type: 'c25c' }), { title: ['Cessna Citation CJ4'], type: ['C25C'] });
  assert.deepEqual(calledFor({ title: 'Cessna Citation CJ4', type: 'not a type' }), { title: ['Cessna Citation CJ4'] });
  assert.deepEqual(calledFor({ title: 'X', type: 'C25C' }), { type: ['C25C'] }, 'a name of one letter would fit half the aircraft there are');
  assert.equal(calledFor({ title: null, type: null }), undefined);
});

test('the wait for a simulator that was lost is no gap between samples, and what was on its way to it is not counted as never shown', () => {
  const lost = (second: number): boolean => second > 40 && second < 80;
  const lines = draw(120, (second) => {
    const t = second * 1000;
    return [
      ...(second === 40 ? [bugLine(t, 130)] : second === 41 ? [statusLine(t, { state: 'stale', detail: '', simulator: null, address: null })] : second === 80 ? [statusLine(t, { state: 'live', detail: '', simulator: null, address: null }), slowLine(t, slowAt(90))] : []),
      ...(lost(second) ? [] : [ownshipLine(t, at(second))]),
    ];
  });
  const report = reportOf(lines);
  assert.deepEqual([report.timesLost, report.longestGapMs, only(report).bug.neverShown], [1, 1000, 0]);
  assert.deepEqual(only(report).legs.map(({ straightSeconds }) => straightSeconds), [40, 40], 'and the leg is begun anew after it');
});

// ------------------------------------------------------------- in words

test('a whole report, as it is printed', () => {
  const fit = { bankDeg: 15.04, limitSeen: true, rollRateDegPerSec: 3.12, bankPerDegree: 0.987, gainSeen: true, offsetDeg: 0, steepestDeg: 15.02, turnedDeg: 91.6, tasKt: 251.3, bankErrorDeg: 0.21, headingErrorDeg: 0.34 };
  const full: AircraftReport = {
    title: 'Cessna Citation CJ4', type: 'C25C', simulator: 'msfs', t: 0, minutes: 31.24,
    profiles: [{ ...STOCK }, { ...STOCK, id: 'msfs-fine', name: 'MSFS heading bug, fine steps', by: 'hand', how: 'event AP_HEADING_BUG_SET_EX1, in tenths of a degree', fault: 'MSFS does not know the event X' }, { ...STOCK, id: 'x', name: 'Mine', by: 'aircraft' }],
    acceptance: {
      straight: { verdict: 'met', worstNm: 0.0312, legs: 3, minutes: 9.04 },
      corners: { verdict: 'missed', worstNm: 0.4271, turns: 2, slowestKt: 247.6, fastestKt: 262.2, largestDeg: 90.4 },
      hand: { verdict: 'met', times: 1, longestSeconds: 1.52 },
    },
    bug: {
      tests: [{ t: 61_000, verdict: 'not-taken', tookMs: null, profile: 'MSFS heading bug' }, { t: 74_400, verdict: 'taken', tookMs: 840, profile: 'MSFS heading bug, fine steps' }, { t: 80_000, verdict: 'taken', tookMs: null, profile: null }, { t: 90_000, verdict: 'not-shown', tookMs: null, profile: 'Mine' }],
      letGo: [{ t: 1_800_000, why: 'bug-moved', afterSeconds: 1.52 }, { t: 1_860_000, why: 'bug-not-taken', afterSeconds: null }],
      commands: 412, shownAfterMs: { median: 640, most: 1010, count: 7 }, neverShown: 2, keeps: 'whole-degrees',
    },
    turns: [
      { t: 605_000, by: 'pilot', fit, telling: true, saidBankDeg: 25, simSpeed: 1 },
      { t: 702_000, by: 'unit', fit: { ...fit, limitSeen: false, gainSeen: false, steepestDeg: 11.6, turnedDeg: 24 }, telling: true, saidBankDeg: 25, simSpeed: null },
      { t: 801_000, by: 'unit', fit, telling: false, saidBankDeg: 25, simSpeed: 1.02 },
      { t: 901_000, by: 'unit', fit, telling: false, saidBankDeg: 25, simSpeed: 4.04 },
    ],
    modeSaid: false,
    autopilot: { profile: { bankLimitDeg: 15, turnRateLimit: 3, rollRateDegPerSec: 3.1, bankPerDegree: 0.99 }, turns: 2, tasKt: 251 },
    profileFits: null,
    saidLimit: { saidDeg: 25, usedDeg: 15.04, turns: 2, right: false },
    legs: [
      { t: 700_000, from: 'KSNA', to: 'SLI', typed: false, beganNm: 1.04, onLegAfterSeconds: 71.6, straightSeconds: 185, countedSeconds: 171, worstNm: 0.0312, usualNm: 0.0071, commandsPerMinute: 11.6, reversalsPerMinute: 1.4, notJudged: null },
      { t: 905_000, from: null, to: 'TRM', typed: false, beganNm: -0.21, onLegAfterSeconds: null, straightSeconds: 0, countedSeconds: 0, worstNm: null, usualNm: null, commandsPerMinute: null, reversalsPerMinute: null, notJudged: 'other-time' },
    ],
    corners: [
      { t: 1_000_000, at: 'SLI', turnDeg: 90.4, groundSpeedKt: 247.6, tasKt: 250, leadNm: 2.532, alertSeconds: 29.8, notJudged: null, beyondNm: 0.4271, onLegAfterSeconds: 142.2, reckonedBankDeg: 25, usedBankDeg: 15.04, reckonedLevelDeg: 16.7, usedLevelDeg: 15.2, lateNm: 1.56 },
      { t: 1_300_000, at: 'TRM', turnDeg: -44.7, groundSpeedKt: 262.2, tasKt: 250, leadNm: 1.114, alertSeconds: null, notJudged: 'off-leg', beyondNm: null, onLegAfterSeconds: null, reckonedBankDeg: null, usedBankDeg: null, reckonedLevelDeg: null, usedLevelDeg: null, lateNm: null },
    ],
    curved: { arc: 2, hold: 1, 'procedure-turn': 0, heading: 0, beside: 0 },
    wind: { seconds: 640, windKt: 24.4, offKt: 47.2 },
  };
  const report: FlightReport = {
    label: 'MSFS SIMCONNECT', kind: 'msfs', started: '2026-12-28T19:02:11.000Z', app: '0.1.0', simulator: 'MSFS 2024 1.9.37', minutes: 31.24, damagedLines: 1,
    samplesPerSecond: 19.64, longestGapMs: 230, timesLost: 1, pausedSeconds: 61.4, hasLegs: true, aircraft: [full],
  };
  assert.deepEqual(reportText(report), `
Flight recorded on 2026-12-28 at 19:02 UTC, 31.2 minutes, from MSFS SIMCONNECT (MSFS 2024 1.9.37), by UNS-XLS 0.1.0
  19.6 samples a second, the longest wait 0.2 s; the simulator was lost 1 time; paused for 61 s; 1 line of the file could not be read.

=== Cessna Citation CJ4, type C25C

WHAT THE TUNING HAS TO MEET
  Within 0.1 NM of a straight leg        MET         at worst 0.031 NM, on 3 legs, 9.0 minutes in all
  No more than 0.2 NM beyond a new leg   MISSED      at worst 0.427 NM, in 2 turns of up to 90° at 248 to 262 knots
  A hand on the bug ends the steering    MET         1 time, 1.5 s after the simulator showed it moved, at the most. Each should have been yours

THE HEADING BUG
  By the profile "MSFS heading bug": event HEADING_BUG_SET, in whole degrees.
  By the profile "MSFS heading bug, fine steps": event AP_HEADING_BUG_SET_EX1, in tenths of a degree, picked by hand. The link says: MSFS does not know the event X.
  By the profile "Mine": event HEADING_BUG_SET, in whole degrees, chosen for this aircraft.
  1:01  tried by "MSFS heading bug": NOT taken.
  1:14  tried by "MSFS heading bug, fine steps": taken, shown after 0.8 s. Did you see it move in the cockpit? The recording cannot tell.
  1:20  tried: taken. Did you see it move in the cockpit? The recording cannot tell.
  1:30  tried by "Mine": the simulator does not say where the bug is.
  The unit moved it 412 times. The simulator showed the bug where the unit put it after 0.6 s, at times after 1.0 s (measured on 7 commands that stood alone).
  2 commands never shown, though nothing followed for three seconds: lost on the way, or not taken.
  The aircraft keeps whole degrees of the tenths that the unit asks for. That is allowed for.
  30:00  the unit let go: the bug was moved by hand, 1.5 s after it was seen elsewhere. If no hand touched it, that is a fault.
  31:00  the unit let go: the aircraft did not take the bug.

HOW THE AUTOPILOT TURNS IN HEADING MODE
  This aircraft does not say whether its autopilot is in heading mode. Its turns while the unit steered it are taken for turns in heading mode.
  at        bug by   knots   turned       bank    rolls   per degree       off by
  10:05       hand     251      92°      15.0°   3.1°/s        0.99°   0.2°, 0.3°
  11:42   the unit     251      24°   over 12°   3.1°/s     not seen   0.2°, 0.3°
  13:21   the unit     251      92°      15.0°   3.1°/s        0.99°   0.2°, 0.3°   left out: too rough to say
  15:01   the unit     251      92°      15.0°   3.1°/s        0.99°   0.2°, 0.3°   left out: 4.0 times the usual speed
  (bank: the most it uses. per degree: the bank for each degree left to turn. off by: how far the same turn on paper is from the one flown, in bank and heading.)
  In all: 15.0° of bank at 251 knots, rolled on at 3.1° a second and taken off from 15° before the bug.
  A right-angle turn at that speed has to begin 4.1 NM before the waypoint. For an unknown aircraft the unit begins it at 2.5 NM: the first turn of a flight may come out wide, unless the aircraft has turned in heading mode before it or has a profile.
  The simulator gives 25.0° as its autopilot's limit. This aircraft used 15.0°: its autopilot goes by something else, and the figure is not to be relied on.

THE TURNS FROM LEG TO LEG
  at      waypoint        turn   knots   begun before it   after the alert   beyond the new leg   on it after   bank expected    used
  16:40   SLI        90° right     248           2.53 NM              30 s             0.427 NM         142 s           25.0°   15.0°
  21:40   TRM         45° left     262           1.11 NM                 -                    -             -               -       -   not judged: the aircraft was not on the leg before it

THE LEGS THE UNIT STEERED ALONG
  at      leg              began off it   on it after   then for   farthest off    usually     bug moved   to and fro
  11:40   KSNA to SLI     1.04 NM right          72 s       3:05       0.031 NM   0.007 NM   12 a minute   1 a minute
  15:05   direct to TRM    0.21 NM left         never       0:00              -          -             -            -   not judged: the simulator did not run at its usual speed
  Also flown, and not measured here: 2 arcs, 1 holding pattern. The numbers are for straight legs and the turns between them.

THE WIND
  In 10.7 minutes of level flight the simulator reported 24 knots. The aircraft moved over the ground as in that wind, to within 47.2 knots.
  THAT IS THE WRONG WAY ROUND: a wind taken from the wrong side is off by twice its strength.

WHAT TO DO
  A number was missed. Keep this recording: the tuning is done from it.
  The turn at SLI came out wide because it began 1.6 NM too late: the unit expected 25° of bank, taken off from 17° before the bug, and the aircraft used 15°, taken off from 15°. With a profile the unit knows that beforehand.
  A profile for this aircraft (tools/flight-report.mjs <recording> --profile=<file> writes it):
`.split('\n').slice(1, -1).concat(JSON.stringify(suggestedProfile(report, full), null, 2).split('\n').map((line) => `    ${line}`), '  It is for an aircraft of just this name. A word or two of the name have it chosen for other liveries as well.'));
});

test('the other things a report can say', () => {
  const quiet: AircraftReport = {
    title: null, type: null, simulator: null, t: 65_000, minutes: 3.26, profiles: [],
    acceptance: { straight: { verdict: 'not-flown', worstNm: null, legs: 0, minutes: 0 }, corners: { verdict: 'not-flown', worstNm: 0.0123, turns: 1, slowestKt: 120.2, fastestKt: 120.2, largestDeg: 90 }, hand: { verdict: 'not-flown', times: 0, longestSeconds: null } },
    bug: { tests: [], letGo: [], commands: 0, shownAfterMs: null, neverShown: 0, keeps: null },
    turns: [], modeSaid: true, autopilot: null, profileFits: null, saidLimit: null, legs: [], corners: [], curved: { arc: 0, hold: 0, 'procedure-turn': 0, heading: 0, beside: 0 }, wind: null,
  };
  const report = (aircraft: AircraftReport[], more: Partial<FlightReport> = {}): string[] =>
    reportText({ label: 'X-PLANE UDP', kind: 'xplane', started: '2026-12-28T19:02:11.000Z', app: '', simulator: null, minutes: 3.26, damagedLines: 0, samplesPerSecond: null, longestGapMs: null, timesLost: 0, pausedSeconds: 0.4, hasLegs: true, aircraft, ...more });
  assert.deepEqual(report([quiet]), `
Flight recorded on 2026-12-28 at 19:02 UTC, 3.3 minutes, from X-PLANE UDP, by UNS-XLS of an unknown version
  No samples of the aircraft; the simulator was never lost.

=== An aircraft that the simulator did not name

WHAT THE TUNING HAS TO MEET
  Within 0.1 NM of a straight leg        not flown   the unit has to steer along a leg for a minute after the aircraft is on it
  No more than 0.2 NM beyond a new leg   not flown   so far at worst 0.012 NM, in 1 turn of up to 90° at 120 knots; it takes a turn from leg to leg of 40° or more, at 200 to 290 knots
  A hand on the bug ends the steering    not flown   turn the heading bug by hand while the unit steers, and leave it there

THE HEADING BUG
  Nothing was asked of it.

HOW THE AUTOPILOT TURNS IN HEADING MODE
  No turn of twenty degrees or more was flown in heading mode.

THE LEGS THE UNIT STEERED ALONG
  None.

WHAT TO DO
  None of the three numbers has been flown yet.
`.split('\n').slice(1, -1));
  /** What a report says that the quiet one does not. */
  const also = (change: Partial<AircraftReport>, more: Partial<FlightReport> = {}): string[] => {
    const before = new Set(report([quiet], more));
    return report([{ ...quiet, ...change }], more).filter((line) => !before.has(line)).map((line) => line.trim());
  };
  const { acceptance, bug } = quiet;
  assert.deepEqual(also({ bug: { ...bug, commands: 1 } }), ['The unit moved it 1 time. None stood alone for long enough to tell how soon the simulator shows it.']);
  assert.deepEqual(also({ bug: { ...bug, commands: 2, shownAfterMs: { median: 60, most: 90, count: 1 }, neverShown: 1, keeps: 'tenths' } }), [
    'The unit moved it 2 times. The simulator showed the bug where the unit put it after less than 0.1 s (measured on 1 command that stood alone).',
    '1 command never shown, though nothing followed for three seconds: lost on the way, or not taken.', 'The aircraft keeps the tenths of a degree that the unit asks for.',
  ]);
  assert.deepEqual(also({ bug: { ...bug, tests: [{ t: 0, verdict: 'not-taken', tookMs: null, profile: null }] } }), [
    '0:00  tried: NOT taken.',
    'The aircraft took the heading bug by none of the profiles that were tried. It needs one of its own: which event, variable or dataref its panel listens to is what has to be found out.',
  ]);
  const met = { straight: { ...acceptance.straight, verdict: 'met' as const, worstNm: 0.01 }, corners: { ...acceptance.corners, verdict: 'met' as const } };
  assert.ok(also({ acceptance: { ...acceptance, ...met } }).includes('1 of the three numbers is still to be flown.'));
  assert.ok(also({ acceptance: { ...acceptance, straight: met.straight } }).includes('2 of the three numbers are still to be flown.'));
  assert.equal(also({ acceptance: { ...met, hand: { verdict: 'met', times: 2, longestSeconds: null } } }).at(-1), 'Nothing: the unit flies this aircraft as it is.');
  assert.ok(also({ acceptance: { ...met, hand: { verdict: 'met', times: 2, longestSeconds: null } } }).includes('A hand on the bug ends the steering    MET         2 times. Each should have been yours'));
  // The wind: right, wrong by a little, and too little of it to say.
  assert.deepEqual(also({ wind: { seconds: 60, windKt: 20, offKt: 1.2 } }), ['THE WIND', 'In 1.0 minutes of level flight the simulator reported 20 knots. The aircraft moved over the ground as in that wind, to within 1.2 knots.']);
  assert.equal(also({ wind: { seconds: 60, windKt: 20, offKt: 29 } }).at(-1), 'That is a lot: the wind, the airspeed or the heading is not what it is taken for.');
  assert.equal(also({ wind: { seconds: 60, windKt: 4.9, offKt: 2 } }).at(-1), 'With so little wind that says nothing of the side it is taken from: fly once with twenty knots across the leg.');
  // A turn that came out wide though the bank was right, one of which nothing is known, one that is not judged and one that is within the limit.
  const wide = { t: 0, at: 'TRM', turnDeg: 90, groundSpeedKt: 250, tasKt: 250, leadNm: 2, alertSeconds: 30, notJudged: null, beyondNm: 0.3, onLegAfterSeconds: 90, reckonedBankDeg: 25, usedBankDeg: 24, reckonedLevelDeg: 17, usedLevelDeg: 17, lateNm: 0.1 };
  const reasons = also({ corners: [wide, { ...wide, at: 'ABC', lateNm: null }, { ...wide, at: 'DEF', notJudged: 'fast' }, { ...wide, at: 'GHI', beyondNm: 0.2 }, { ...wide, at: 'JKL', usedBankDeg: 25, usedLevelDeg: 41.7, lateNm: 0.62 }] }).filter((line) => line.startsWith('The turn at'));
  assert.deepEqual(reasons, [
    'The turn at TRM came out wide, though the aircraft turned as the unit expected: the reason has to be looked for in the recording.',
    'The turn at ABC came out wide: the reason has to be looked for in the recording.',
    'The turn at JKL came out wide because it began 0.6 NM too late: the unit expected 25° of bank, taken off from 17° before the bug, and the aircraft used 25°, taken off from 42°. With a profile the unit knows that beforehand.',
  ]);
  // Figures that are the usual ones, and figures that are the simulator's.
  const usual = also({ autopilot: { profile: DEFAULT_TURN_PROFILE, turns: 1, tasKt: 250 }, turns: [{ t: 0, by: 'unit', fit: { bankDeg: 25, limitSeen: true, rollRateDegPerSec: 5, bankPerDegree: 1.5, gainSeen: true, offsetDeg: 0, steepestDeg: 25, turnedDeg: 90, tasKt: 250, bankErrorDeg: 0, headingErrorDeg: 0 }, telling: true, saidBankDeg: 25, simSpeed: 1 }], saidLimit: { saidDeg: 25, usedDeg: 25, turns: 1, right: true } });
  assert.ok(usual.includes('In all: 25.0° of bank at 250 knots, rolled on at 5.0° a second and taken off from 17° before the bug. That is what the unit takes an unknown aircraft for.'));
  assert.ok(usual.includes("The simulator gives 25.0° as its autopilot's limit. That is what this aircraft uses (seen in 1 turn)."));
  // Two aircraft are told apart, and a flight of none says so.
  assert.ok(report([quiet, { ...quiet, type: 'B738' }]).includes('=== type B738, from 1:05, 3.3 minutes'));
  assert.equal(report([]).at(-1), 'There is no aircraft in it.');
  assert.ok(report([quiet], { timesLost: 3, damagedLines: 2, pausedSeconds: 1.2, samplesPerSecond: 10, longestGapMs: 1240 })[1]?.endsWith('10.0 samples a second, the longest wait 1.2 s; the simulator was lost 3 times; paused for 1 s; 2 lines of the file could not be read.'));
});
