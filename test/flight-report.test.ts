/**
 * What a recorded flight shows (src/host/flight-report.ts): held against flights of which it is known how they went, because
 * the test flew them and measured them in its own way.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { planWaypoint } from '../src/core/fpl/plans.ts';
import { advance, bearingTrue, wrap360 } from '../src/core/geo/course.ts';
import { DEFAULT_TURN_PROFILE } from '../src/core/guidance/turn.ts';
import type { AircraftProfile } from '../src/core/sim/profile.ts';
import { BUILT_IN_PROFILES, checkProfile } from '../src/core/sim/profile.ts';
import type { SlowState } from '../src/core/sim/types.ts';
import { statusLine } from '../src/core/sim/recording.ts';
import { bugLine, legLine, profileLine, readUnitLine, steeringLine } from '../src/core/sim/unit-lines.ts';
import type { AircraftReport, FlightReport } from '../src/host/flight-report.ts';
import { BEYOND_LIMIT_NM, FlightReportReader, STRAIGHT_LIMIT_NM, suggestedProfile } from '../src/host/flight-report.ts';
import { reportText } from '../src/host/flight-report-text.ts';
import { FlightRecorder } from '../src/host/simlink/recorder.ts';
import { approachNav, BASE12 } from './fixtures/approach.ts';
import { onApproach } from './support/approach.ts';
import { corner, fix } from './support/corner.ts';
import { HandLink } from './support/hand-link.ts';
import { record, reportOf, STOCK } from './support/recorded.ts';
import type { Zigzag, ZigzagOptions } from './support/zigzag.ts';
import { zigzag } from './support/zigzag.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

function near(actual: number | null | undefined, expected: number, tolerance: number, message: string): void {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= tolerance, `${message}: ${actual} is not within ${tolerance} of ${expected}`);
}

/** The one aircraft of a report. */
function only(report: FlightReport): AircraftReport {
  assert.equal(report.aircraft.length, 1);
  return report.aircraft[0] ?? assert.fail();
}

/** Fly a zigzag with a recording running, to its end. */
function flown(options: ZigzagOptions): { report: FlightReport; aircraft: AircraftReport; beyondNm: readonly number[]; lateNm: number; lines: string[] } {
  const flight = zigzag(options);
  const recording = record(flight);
  while (flight.second());
  const report = recording.report();
  return { report, aircraft: only(report), beyondNm: flight.beyondNm, lateNm: flight.lateNm, lines: recording.lines };
}

test('the recording of a test\'s flight is the one that the recorder makes of it, line for line', async () => {
  // Everything below stands on test/support/recorded.ts writing what src/host/simlink/recorder.ts writes.
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-report-'));
  try {
    const flight = zigzag({ tasKt: 250, turns: 1, legNm: 12, loop: { latencyMs: 300 }, model: { bankLimitDeg: 15 } });
    const { cdu } = flight;
    const link = new HandLink({ label: 'MSFS SIMCONNECT', kind: 'msfs' });
    link.say('live', '', { simulator: 'a stand-in' });
    const file = path.join(folder, 'flight.jsonl');
    const recorder = new FlightRecorder(file, { app: '0.1.0', now: () => flight.flight.elapsedMs });
    recorder.start(link, {
      onBug: (listener) => {
        flight.flight.onCommand = listener;
        return () => {};
      },
      steering: () => cdu.system.steeringPanel(),
      leg: () => cdu.system.flownLeg(),
      profile: () => STOCK,
    });
    // The unit takes in what the simulator says before the recorder hears of it.
    const { simOwnship, simSlow } = cdu;
    cdu.simOwnship = (sample) => {
      const taken = simOwnship.call(cdu, sample);
      link.sample(sample);
      return taken;
    };
    cdu.simSlow = (state) => {
      const taken = simSlow.call(cdu, state);
      link.slow(state);
      return taken;
    };
    const recording = record(flight);
    while (flight.second());
    flight.model.setHeadingBug(wrap360(flight.model.headingBugMag + 30));
    flight.flight.fly(5);
    await recorder.stop();
    const written = (await readFile(file, 'utf8')).trimEnd().split('\n');
    assert.equal(written.length, recording.lines.length);
    // The header says when; the rest is the same to the last character.
    assert.deepEqual(written.slice(1), recording.lines.slice(1));
    assert.deepEqual({ ...JSON.parse(written[0] ?? ''), started: '' }, { ...JSON.parse(recording.lines[0] ?? ''), started: '' });
    // The leg after the one being flown, as long as there is one.
    const legs = written.flatMap((line) => {
      const event = readUnitLine(line);
      return event?.type === 'leg' ? [`${event.leg?.from} ${event.leg?.to} ${event.leg?.next}`] : [];
    });
    assert.deepEqual([...new Set(legs)], ['W0 W1 W2', 'W1 W2 null']);
    for (const kind of ['"b":', '"g":', '"w":', '"p":', '"s":', '"o":']) assert.ok(written.some((line) => line.includes(kind)), kind);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

// ----------------------------------------------------------- the three numbers

test('a flight that goes well: the report finds what the test measured, and two of the three numbers met', () => {
  assert.deepEqual([STRAIGHT_LIMIT_NM, BEYOND_LIMIT_NM], [0.1, 0.2]);
  const { report, aircraft, beyondNm, lateNm } = flown({ tasKt: 250, turns: 3, windFromTrue: 220, windKt: 40, offNm: 1 });
  assert.deepEqual([report.label, report.kind, report.started, report.app, report.simulator, report.hasLegs], ['MSFS SIMCONNECT', 'msfs', '2026-12-28T19:02:11.000Z', '0.1.0', 'a stand-in', true]);
  assert.deepEqual([report.damagedLines, report.timesLost, report.pausedSeconds], [0, 0, 0]);
  near(report.samplesPerSecond, 10, 0.1, 'samples a second');
  near(report.longestGapMs, 100, 1, 'the longest wait');
  assert.deepEqual([aircraft.title, aircraft.type], ['UNS-XLS built-in aircraft', 'DEMO']);

  const { straight, corners, hand } = aircraft.acceptance;
  assert.equal(straight.verdict, 'met');
  assert.equal(straight.legs, 4);
  assert.ok((straight.worstNm ?? 1) >= lateNm - 1e-4, 'at the worst no better than the test saw late on the legs');
  assert.ok((straight.worstNm ?? 1) <= STRAIGHT_LIMIT_NM);
  assert.equal(corners.verdict, 'met');
  assert.equal(corners.turns, 3);
  near(corners.worstNm, Math.max(...beyondNm), 0.002, 'beyond the new leg');
  // Forty knots from behind on the way in: 290 over the ground, and about 247 across the wind.
  near(corners.fastestKt, 290, 1.5, 'the fastest turn');
  assert.deepEqual([hand.verdict, hand.times], ['not-flown', 0]);

  // The legs: a mile off the first when the unit began, and on the others from inside the turn.
  assert.deepEqual(aircraft.legs.map((leg) => `${leg.from} ${leg.to}`), ['W0 W1', 'W1 W2', 'W2 W3', 'W3 W4']);
  near(aircraft.legs[0]?.beganNm, 1, 0.02, 'to the right of the first leg');
  assert.ok(aircraft.legs.every((leg) => (leg.onLegAfterSeconds ?? 0) > 20 && (leg.onLegAfterSeconds ?? 999) < 240));
  assert.ok(aircraft.legs.every((leg) => (leg.worstNm ?? 1) <= 0.06 && (leg.usualNm ?? 1) < 0.02 && (leg.commandsPerMinute ?? 999) < 60 && (leg.reversalsPerMinute ?? 999) < 20));
  assert.deepEqual(aircraft.corners.map((turn) => [turn.at, Math.round(turn.turnDeg), turn.notJudged]), [['W1', 90, null], ['W2', -90, null], ['W3', 90, null]]);
  for (const [i, turn] of aircraft.corners.entries()) {
    near(turn.beyondNm, beyondNm[i] ?? 0, 0.002, `beyond the leg after ${turn.at}`);
    // The alert comes thirty seconds before the leg change; what is left of it is what the aircraft's track changes meanwhile.
    near(turn.alertSeconds, 30, 1.5, 'the alert');
    assert.ok((turn.onLegAfterSeconds ?? 0) > 40 && (turn.onLegAfterSeconds ?? 999) < 150, `on the new leg after ${turn.onLegAfterSeconds} s`);
    assert.ok(turn.leadNm > 1.5 && turn.leadNm < 4, `begun ${turn.leadNm.toFixed(2)} NM before the waypoint`);
    near(turn.reckonedBankDeg, 25, 0.3, 'the bank that the unit expected');
    near(turn.usedBankDeg, 25, 0.3, 'and the aircraft used');
  }
  assert.equal(aircraft.autopilot?.profile, DEFAULT_TURN_PROFILE, 'an aircraft as the unit takes it to be');
  assert.equal(suggestedProfile(report, aircraft), null, 'and one that needs no profile');
  near(aircraft.wind?.windKt, 40, 0.1, 'the wind');
  assert.ok((aircraft.wind?.offKt ?? 9) < 0.5, 'which is the wind that moves it');
});

/** A flight's recording with its legs moved sideways, to the right by so many miles: as if the aircraft had flown beside them. */
function moved(lines: readonly string[], offNm: (to: string) => number): string[] {
  return lines.map((line) => {
    const event = readUnitLine(line);
    if (event?.type !== 'leg' || event.leg === null) return line;
    const { start, end } = event.leg;
    const across = wrap360(bearingTrue(start, end) + 90);
    const off = offNm(event.leg.to);
    return legLine(event.t, { ...event.leg, start: advance(start, across, off), end: advance(end, across, off) });
  });
}

test('an aircraft that flies along beside its leg has missed it: that is not the same as not flown', () => {
  const { lines } = flown({ tasKt: 250, turns: 1 });
  // A third of a mile to the left of the first leg all the way, and never within a tenth of it.
  const beside = only(reportOf(moved(lines, (to) => (to === 'W1' ? 0.33 : 0))));
  const [first, second] = beside.legs;
  assert.deepEqual([first?.onLegAfterSeconds, first?.notJudged], [null, null]);
  near(first?.worstNm, 0.33, 0.02, 'as far off as it was');
  assert.ok((first?.straightSeconds ?? 0) > 60, `for ${first?.straightSeconds} seconds`);
  assert.ok((second?.worstNm ?? 1) < 0.05);
  assert.equal(beside.acceptance.straight.verdict, 'missed');
  near(beside.acceptance.straight.worstNm, 0.33, 0.02, 'and the worst of all');
  assert.ok(reportText(reportOf(moved(lines, () => 0.33))).some((line) => /W0 to W1.* never /.test(line)));
  // On its way in from a mile and a half, for as long as that takes, it is not beside the leg.
  const coming = zigzag({ tasKt: 250, turns: 1, legNm: 60, offNm: 3 });
  const recording = record(coming);
  coming.flight.fly(80);
  assert.deepEqual([only(recording.report()).legs[0]?.straightSeconds, only(recording.report()).acceptance.straight.verdict], [0, 'not-flown']);

  // Out of the turn a third of a mile beyond the new leg, along it, and never back on it: missed, and not "cut short".
  const wide = only(reportOf(moved(lines, (to) => (to === 'W2' ? 0.33 : 0))));
  assert.deepEqual([wide.corners[0]?.notJudged, wide.corners[0]?.onLegAfterSeconds, wide.acceptance.corners.verdict], [null, null, 'missed']);
  near(wide.corners[0]?.beyondNm, 0.33, 0.02, 'beyond the new leg');
});

test('a slow turn or a small one does not show that the second number is met, and can show that it is missed', () => {
  const slow = flown({ tasKt: 120, turns: 1 });
  assert.deepEqual([slow.aircraft.acceptance.corners.verdict, slow.aircraft.acceptance.corners.turns], ['not-flown', 1]);
  assert.ok(reportText(slow.report).some((line) => /not flown +so far at worst 0\.\d{3} NM, in 1 turn of up to 90° at 120 knots; it takes a turn from leg to leg of 40° or more, at 200 to 290 knots/.test(line)));
  const small = flown({ tasKt: 250, turns: 1, turnDeg: 25 }).aircraft.acceptance.corners;
  assert.deepEqual([small.verdict, small.turns], ['not-flown', 1]);
  assert.equal(flown({ tasKt: 250, turns: 1, turnDeg: 45 }).aircraft.acceptance.corners.verdict, 'met');
  assert.equal(flown({ tasKt: 180, turns: 1, model: { bankLimitDeg: 8 } }).aircraft.acceptance.corners.verdict, 'missed');
});

test('a hand on the bug ends the steering: the third number', () => {
  const flight = zigzag({ tasKt: 250, turns: 1 });
  const recording = record(flight);
  flight.flight.fly(45);
  flight.model.setHeadingBug(wrap360(flight.model.headingBugMag + 30));
  const moved = flight.flight.elapsedMs;
  flight.flight.fly(20);
  assert.equal(flight.cdu.system.coupling.state, 'off');
  const { acceptance, bug } = only(recording.report());
  assert.deepEqual([acceptance.hand.verdict, acceptance.hand.times], ['met', 1]);
  assert.equal(bug.letGo.length, 1);
  const [letGo] = bug.letGo;
  assert.equal(letGo?.why, 'bug-moved');
  near(letGo?.afterSeconds, 1, 1.1, 'a second after it was seen, and up to a second more until it is written down');
  assert.ok((letGo?.t ?? 0) > moved && (letGo?.t ?? 0) < moved + 3000);
  // A recording that is begun after that has no hand on the bug in it, though the unit still says why it let go.
  const later = record(flight);
  flight.flight.fly(5);
  assert.ok(later.lines.some((line) => line.includes('"disengaged":"bug-moved"')));
  assert.deepEqual([only(later.report()).bug.letGo, only(later.report()).acceptance.hand.verdict], [[], 'not-flown']);
  // The leg that ended with it is judged as far as it was flown.
  assert.equal(acceptance.straight.verdict, 'not-flown', 'less than a minute on the leg');
  assert.equal(acceptance.corners.verdict, 'not-flown');
});

// ------------------------------------------------------ tuning an aircraft

test('the tuning, from end to end: an aircraft that turns otherwise is flown, its profile written from the recording, and flown again with it', () => {
  const autopilots: Array<[string, NonNullable<ZigzagOptions['model']>, NonNullable<ZigzagOptions['loop']>, bank: number]> = [
    ['banks 15 degrees', { bankLimitDeg: 15 }, {}, 15],
    ['gentle in everything, a second late, in whole degrees', { bankLimitDeg: 18, rollRateDegPerSec: 3, bankPerDegree: 0.7 }, { latencyMs: 1000, bug: 'whole-degrees' }, 18],
  ];
  for (const [what, model, loop, bank] of autopilots) {
    const { report, aircraft, beyondNm } = flown({ tasKt: 250, turns: 3, model, loop });
    // The first turn comes out wide: the unit had not seen this autopilot turn.
    assert.ok((beyondNm[0] ?? 0) > 0.5, `${what}: ${beyondNm[0]?.toFixed(2)} NM beyond the first new leg`);
    assert.equal(aircraft.acceptance.corners.verdict, 'missed', what);
    near(aircraft.acceptance.corners.worstNm, beyondNm[0] ?? 0, 0.002, what);
    assert.equal(aircraft.acceptance.straight.verdict, 'met', what);
    // Why: the unit expected 25 degrees of bank, and from the second turn on what the aircraft uses.
    near(aircraft.corners[0]?.reckonedBankDeg, 25, 0.1, what);
    for (const [i, turn] of aircraft.corners.entries()) {
      near(turn.usedBankDeg, bank, 0.5, what);
      if (i > 0) near(turn.reckonedBankDeg, bank, 0.5, `${what}, turn ${i + 1}`);
    }
    const [wide, next] = aircraft.corners;
    assert.ok((wide?.lateNm ?? 0) > 0.8 && Math.abs(next?.lateNm ?? 9) < 0.1, `${what}: ${wide?.lateNm?.toFixed(2)} NM too late, and then ${next?.lateNm?.toFixed(2)}`);
    near(wide?.usedLevelDeg, bank / (model.bankPerDegree ?? 1.5), 2, `${what}: where its bank comes off`);
    assert.ok(reportText(report).some((line) => line.includes('The turn at W1 came out wide because it began') && line.includes(`the unit expected 25° of bank, taken off from 17° before the bug, and the aircraft used ${bank}°`)), what);
    // What the aircraft is made of comes back from its turns.
    const profile = aircraft.autopilot?.profile ?? assert.fail(what);
    near(profile.bankLimitDeg, bank, 0.5, `${what}: the bank limit`);
    near(profile.bankPerDegree, model.bankPerDegree ?? 1.5, 0.08, `${what}: the bank for each degree`);
    assert.ok(aircraft.turns.every(({ telling, by }) => telling && by === 'unit'), what);

    // The file that the report writes is one that the program takes, and it is chosen for this aircraft by its name.
    const file = suggestedProfile(report, aircraft) ?? assert.fail(what);
    const checked = checkProfile(JSON.parse(JSON.stringify(file)), 'measured.json');
    assert.ok(checked.ok, checked.ok ? '' : checked.reason);
    assert.deepEqual([checked.profile.titles, checked.profile.types, checked.profile.simulator], [['uns-xls built-in aircraft'], ['DEMO'], 'msfs']);
    const { turns } = checked.profile;
    assert.ok(turns !== null);

    // Flown again with it, the very first turn is within the limit.
    const again = zigzag({ tasKt: 250, turns: 1, model, loop });
    again.cdu.simAircraft({ turns });
    assert.equal(again.cdu.setSteering(true), true);
    const recording = record(again);
    while (again.second());
    const second = only(recording.report());
    assert.equal(second.acceptance.corners.verdict, 'met', `${what}: ${second.acceptance.corners.worstNm?.toFixed(3)} NM with its profile`);
    assert.ok((again.beyondNm[0] ?? 1) < 0.1, `${what}: ${again.beyondNm[0]?.toFixed(3)} NM`);
    // And there is nothing more to suggest: the profile that it flew with fits.
    const after = recording.report();
    assert.deepEqual([aircraft.profileFits, second.profileFits, suggestedProfile(after, only(after))], [null, true, null], what);
    assert.ok(reportText(after).some((line) => line.includes('The profile in use fits')), what);
  }
});

test('a turn that is wide because the wings come level early, and not because the bank is less, is told as that', () => {
  const { report, aircraft } = flown({ tasKt: 250, turns: 1, model: { bankPerDegree: 0.6 } });
  assert.equal(aircraft.acceptance.corners.verdict, 'missed');
  const [turn] = aircraft.corners;
  near(turn?.usedBankDeg, 25, 0.7, 'the bank that was expected');
  near(turn?.usedLevelDeg, 25 / 0.6, 3, 'taken off from far before the bug');
  assert.ok(reportText(report).some((line) => /The turn at W1 came out wide because it began \d\.\d NM too late: .*the aircraft used 25°, taken off from 4\d°/.test(line)), reportText(report).filter((line) => line.includes('came out wide')).join('\n'));
});

test('an aircraft that turns nearly as an unknown one is taken to turn needs no profile', () => {
  // As the avionics of many MSFS aircraft are said to: 25 degrees of bank, no limit on the rate of turn, and a degree and a quarter for each degree.
  const { report, aircraft } = flown({ tasKt: 250, turns: 2, model: { turnRateLimit: 0, bankPerDegree: 1.25 } });
  near(aircraft.autopilot?.profile.bankPerDegree, 1.25, 0.08, 'seen to be another one');
  assert.deepEqual([aircraft.profileFits, suggestedProfile(report, aircraft)], [null, null], 'and near enough all the same');
  assert.ok(reportText(report).some((line) => line.endsWith('near enough.')));
  assert.ok(reportText(report).every((line) => !line.includes('A profile for this aircraft')));
});

test('the turns that the pilot flies with the bug say how the autopilot turns, with the steering off', () => {
  // Step 14.9 of the bench checklist: the bug ninety degrees away, once at a low speed and once at a high one.
  const c = corner({ tasKt: 130, turnDeg: 10, firstNm: 200, beforeNm: 190, steer: false, model: { bankLimitDeg: 20, bankPerDegree: 1 } });
  const recording = record(c);
  for (const tasKt of [130, 300]) {
    c.model.tasKt = tasKt;
    c.flight.fly(20);
    c.model.setHeadingBug(wrap360(c.model.headingBugMag + 90));
    c.flight.fly(120);
  }
  const { turns, autopilot, legs, corners, acceptance } = only(recording.report());
  assert.deepEqual(turns.map(({ by, telling }) => [by, telling]), [['pilot', true], ['pilot', true]]);
  near(turns[0]?.fit.tasKt, 130, 0.1, 'the first at a low speed');
  // At 130 knots three degrees a second are 19.7 degrees of bank; at 300 the bank limit comes first.
  near(turns[0]?.fit.bankDeg, 19.65, 0.3, 'held back by the rate of turn');
  near(turns[1]?.fit.bankDeg, 20, 0.3, 'held back by the bank limit');
  near(autopilot?.profile.bankLimitDeg, 20, 0.3, 'the bank limit');
  assert.equal(autopilot?.profile.turnRateLimit, 3, 'and the rate of turn as it was reckoned with');
  near(autopilot?.profile.bankPerDegree, 1, 0.06, 'the bank for each degree');
  assert.deepEqual([legs, corners], [[], []], 'the unit steered along no leg');
  assert.deepEqual([acceptance.straight.verdict, acceptance.corners.verdict, acceptance.hand.verdict], ['not-flown', 'not-flown', 'not-flown']);
});

test('an aircraft that does not say what its autopilot does: the turns that the unit steered are looked at, and the report says so', () => {
  const silent = (state: SlowState): SlowState => ({ ...state, autopilot: { ...state.autopilot, engaged: null, headingMode: null } });
  const { report, aircraft } = flown({ tasKt: 250, turns: 2, model: { bankLimitDeg: 15 }, loop: { tamperSlow: silent } });
  assert.equal(aircraft.modeSaid, false);
  assert.equal(aircraft.turns.length, 2);
  near(aircraft.autopilot?.profile.bankLimitDeg, 15, 0.3, 'the bank limit');
  assert.ok(reportText(report).some((line) => line.includes('does not say whether its autopilot is in heading mode')));
  // One that says that its autopilot is off has flown no turn in heading mode, whatever it says or does not say of the mode.
  const off = (state: SlowState): SlowState => ({ ...state, autopilot: { ...state.autopilot, engaged: false, headingMode: null } });
  const other = flown({ tasKt: 250, turns: 1, loop: { tamperSlow: off } }).aircraft;
  assert.deepEqual([other.modeSaid, other.turns.length, other.legs.length], [true, 0, 0]);
});

test('the simulator\'s own figure for the bank limit is held against the turns', () => {
  const telling = (bankLimitDeg: number, tasKt: number, saidDeg: number | null): AircraftReport['saidLimit'] => {
    const loop = { tamperSlow: (state: SlowState): SlowState => ({ ...state, autopilot: { ...state.autopilot, bankLimitDeg: saidDeg } }) };
    return flown({ tasKt, turns: 1, model: { bankLimitDeg }, loop }).aircraft.saidLimit;
  };
  const right = telling(15, 250, 15);
  assert.deepEqual([right?.saidDeg, right?.turns, right?.right], [15, 1, true]);
  near(right?.usedDeg, 15, 0.3, 'what the aircraft used');
  // Low bank chosen on the panel of an aircraft with an autopilot of its own: MSFS goes on giving its own figure.
  const wrong = telling(15, 250, 25);
  assert.deepEqual([wrong?.saidDeg, wrong?.right], [25, false]);
  assert.equal(telling(25, 250, null), null, 'nothing said');
  assert.equal(telling(25, 120, 25), null, 'at 120 knots the rate of turn comes before the bank limit: nothing was seen of that');
});

test('the bank that a turn from leg to leg was flown with is that turn\'s, and not another\'s', () => {
  // At 130 knots the rate of turn holds the aircraft at 20 degrees of bank; at 250 it banks 25.
  const c = corner({ tasKt: 250, turnDeg: 90, firstNm: 120, beforeNm: 60, secondNm: 60, steer: false });
  const recording = record(c);
  c.model.tasKt = 130;
  for (const degrees of [60, -60]) {
    c.model.setHeadingBug(wrap360(c.model.headingBugMag + degrees));
    c.flight.fly(60);
  }
  c.model.tasKt = 250;
  c.cdu.setSteering(true);
  c.flight.flyUntil(() => c.toIdent() === 'CCC', 1200);
  c.flight.fly(150);
  const { turns, corners } = only(recording.report());
  assert.ok(turns.length >= 3 && Math.abs((turns[0]?.fit.bankDeg ?? 0) - 20) < 1, `${turns.map(({ fit }) => fit.bankDeg.toFixed(1)).join(', ')}`);
  near(corners[0]?.usedBankDeg, 25, 0.5, 'the bank of the turn at the waypoint');
});

test('turns that say nothing are shown and left out: rough air, and a simulator that runs at another speed', () => {
  const wild = flown({ tasKt: 250, turns: 1, model: { roughAirDegPerSec: 9 } }).aircraft;
  assert.ok(wild.turns.length > 0 && wild.turns.every(({ telling }) => !telling));
  assert.equal(wild.autopilot, null);
  // The simulator at four times the speed: its own clock runs away from the unit's.
  const c = corner({ tasKt: 250, turnDeg: 10, firstNm: 200, beforeNm: 190, steer: false });
  const fast = c.model.step.bind(c.model);
  c.model.step = (seconds) => fast(seconds * 4);
  const recording = record(c);
  c.flight.fly(10);
  c.model.setHeadingBug(wrap360(c.model.headingBugMag + 90));
  c.flight.fly(40);
  const quick = only(recording.report());
  assert.equal(quick.turns.length, 1);
  near(quick.turns[0]?.simSpeed, 4, 0.05, 'the speed of its time');
  assert.equal(quick.turns[0]?.telling, false);
});

// ------------------------------------------------------------ the heading bug

const profileOf = (id: string): { id: string; name: string } => BUILT_IN_PROFILES.find((profile) => profile.id === id) ?? assert.fail(id);

test('the bug tried by one profile after another, and the profile file that comes of it', () => {
  // On the ground: the stock way is not taken, the second is, as step 15.3 of the bench checklist has it.
  const c = corner({ tasKt: 250, turnDeg: 10, steer: false, loop: { bug: 'whole-degrees' } });
  const recording = record(c, { aircraft: { title: 'Cessna Citation CJ4', type: 'C25C' } });
  let deaf = true;
  const set = c.model.setHeadingBug.bind(c.model);
  c.model.setHeadingBug = (heading) => {
    if (!deaf) set(heading);
  };
  c.flight.fly(2);
  assert.equal(c.cdu.probeBug(), null);
  c.flight.fly(5);
  deaf = false;
  const slot = { ...STOCK, ...profileOf('msfs-slot-1'), by: 'hand' as const, how: 'event HEADING_BUG_SET, slot 1, in whole degrees' };
  recording.profile({ id: slot.id, name: slot.name, simulator: 'msfs', by: slot.by, how: slot.how, readBack: true, fault: null });
  c.cdu.simAircraft({ turns: null });
  c.flight.fly(3);
  assert.equal(c.cdu.probeBug(), null);
  c.flight.fly(5);
  const report = recording.report();
  const aircraft = only(report);
  assert.deepEqual(aircraft.bug.tests.map(({ verdict, profile }) => [verdict, profile]), [['not-taken', 'MSFS heading bug'], ['taken', 'MSFS heading bug, slot 1']]);
  near(aircraft.bug.tests[1]?.tookMs, 100, 101, 'shown at once');
  assert.deepEqual(aircraft.profiles.map(({ id, by }) => [id, by]), [['stock-msfs', 'stock'], ['msfs-slot-1', 'hand']]);
  assert.equal(aircraft.bug.commands, 4, 'there and back, twice');

  const checked = checkProfile(JSON.parse(JSON.stringify(suggestedProfile(report, aircraft))), 'cj4.json');
  assert.ok(checked.ok, checked.ok ? '' : checked.reason);
  const built = BUILT_IN_PROFILES.find(({ id }) => id === 'msfs-slot-1') ?? assert.fail();
  assert.deepEqual([checked.profile.bug.set, checked.profile.bug.read, checked.profile.bug.steps], [built.bug.set, built.bug.read, built.bug.steps]);
  assert.equal(checked.profile.turns, null, 'nothing was seen of its turns');
  assert.deepEqual([checked.profile.titles, checked.profile.types], [['cessna citation cj4'], ['C25C']]);
});

test('the simulator is the one that the profile in use is for, whatever the header says', () => {
  // As a recording was that the automatic connection began: it calls itself X-Plane's until it has found MSFS, and goes by a profile of X-Plane's until then.
  const flight = zigzag({ tasKt: 250, turns: 1, model: { bankLimitDeg: 15 } });
  const recording = record(flight, { kind: 'xplane' });
  while (flight.second());
  const begun = recording.lines.findIndex((line) => line.includes('"p":'));
  recording.lines.splice(begun, 0, profileLine(0, { ...STOCK, id: 'stock-xplane', name: 'X-Plane heading bug', simulator: 'xplane' }));
  const report = recording.report();
  const aircraft = only(report);
  assert.deepEqual([report.kind, aircraft.simulator], ['xplane', 'msfs']);
  assert.deepEqual(aircraft.profiles.map(({ id }) => id), ['stock-msfs'], 'the one of before the simulator was found is not the aircraft\'s');
  assert.equal(suggestedProfile(report, aircraft)?.['simulator'], 'msfs');
  // A recording that says nothing of a profile: what the header says. And the built-in aircraft is flown in no simulator.
  const without = (kind: 'xplane' | 'internal'): AircraftReport => {
    const lines = record(zigzag({ tasKt: 250, turns: 1 }), { kind });
    return only(reportOf([...lines.lines.filter((line) => !line.includes('"p":')), ...recording.lines.filter((line) => line.includes('"o":')).slice(0, 5)]));
  };
  assert.deepEqual([without('xplane').simulator, without('internal').simulator], ['xplane', null]);
});

test('an aircraft that has a file of its own gets the figures for that file, and no second file', () => {
  const flight = zigzag({ tasKt: 250, turns: 2, model: { bankLimitDeg: 15 } });
  const own = { bankLimitDeg: 30, turnRateLimit: 3, rollRateDegPerSec: 5, bankPerDegree: 1.5 };
  flight.cdu.simAircraft({ turns: own });
  flight.cdu.setSteering(true);
  const recording = record(flight);
  recording.profile({ ...STOCK, id: 'file:a320.json', name: 'My A320', by: 'aircraft', how: 'event A32NX.FCU_HDG_SET, in whole degrees' });
  while (flight.second());
  const report = recording.report();
  const aircraft = only(report);
  assert.deepEqual([aircraft.profileFits, suggestedProfile(report, aircraft)], [false, null]);
  const text = reportText(report);
  assert.ok(text.some((line) => line.includes('The profile in use does not fit')));
  const at = text.findIndex((line) => line.includes('Put how it turned into the file of the profile in use, "My A320":'));
  const turns = JSON.parse(`{${text[at + 1] ?? ''}}`) as { turns: { bankLimitDeg: number } };
  near(turns.turns.bankLimitDeg, 15, 0.5, 'the line that goes into the file');
});

test('another way to the bug that was picked by hand goes into the profile with the figures', () => {
  const flight = zigzag({ tasKt: 250, turns: 2, model: { bankLimitDeg: 15 } });
  const recording = record(flight);
  recording.profile({ ...STOCK, ...profileOf('msfs-fine'), simulator: 'msfs', by: 'hand', how: '' });
  while (flight.second());
  const report = recording.report();
  const checked = checkProfile(JSON.parse(JSON.stringify(suggestedProfile(report, only(report)))), 'fine.json');
  assert.ok(checked.ok, checked.ok ? '' : checked.reason);
  assert.deepEqual(checked.profile.bug.set, BUILT_IN_PROFILES.find(({ id }) => id === 'msfs-fine')?.bug.set);
  near(checked.profile.turns?.bankLimitDeg, 15, 0.5, 'the bank limit');
});

test('every built-in way to the bug can be written into a file and read back as it was', () => {
  for (const profile of BUILT_IN_PROFILES as readonly AircraftProfile[]) {
    if (profile.id.startsWith('stock-')) continue;
    const stock = BUILT_IN_PROFILES.find(({ id }) => id === `stock-${profile.simulator}`) ?? assert.fail();
    const test_ = (state: 'taken' | 'not-taken') => ({ state, fromMag: 90, toMag: 95, shownMag: 95, tookMs: state === 'taken' ? 300 : null });
    const line = (state: 'taken' | 'not-taken', t: number): string => {
      const c = corner({ tasKt: 250, turnDeg: 10, steer: false });
      return steeringLine(t, { ...c.cdu.system.steeringPanel(), test: test_(state) });
    };
    const named = (one: AircraftProfile, t: number): string => profileLine(t, { id: one.id, name: one.name, simulator: one.simulator, by: 'hand', how: '', readBack: true, fault: null });
    const flight = zigzag({ tasKt: 250, turns: 1 });
    const recording = record(flight, { kind: profile.simulator });
    flight.flight.fly(1);
    const report = reportOf([...recording.lines, named(stock, 2000), line('not-taken', 2001), named(profile, 3000), line('taken', 3001)]);
    const checked = checkProfile(JSON.parse(JSON.stringify(suggestedProfile(report, only(report)))), 'made.json');
    assert.ok(checked.ok, checked.ok ? '' : `${profile.id}: ${checked.reason}`);
    assert.deepEqual([checked.profile.simulator, checked.profile.bug.set, checked.profile.bug.read, checked.profile.bug.steps], [profile.simulator, profile.bug.set, profile.bug.read, profile.bug.steps], profile.id);
  }
});

test('how soon the simulator shows the bug, what the aircraft keeps of a heading in tenths, and commands that get lost', () => {
  // The aircraft gets each command three tenths of a second late, and keeps whole degrees.
  const late = zigzag({ tasKt: 250, turns: 2, windFromTrue: 130, windKt: 30, loop: { latencyMs: 300 } });
  const set = late.model.setHeadingBug.bind(late.model);
  late.model.setHeadingBug = (heading) => set(Math.round(heading));
  const recording = record(late);
  while (late.second());
  const { bug, acceptance } = only(recording.report());
  assert.equal(bug.keeps, 'whole-degrees');
  assert.ok((bug.shownAfterMs?.count ?? 0) >= 2, 'one for each turn at the least');
  near(bug.shownAfterMs?.median, 300, 101, 'three tenths, and up to a tenth until the next sample');
  assert.equal(bug.neverShown, 0);
  assert.equal(acceptance.straight.verdict, 'met', 'and the unit steers it all the same');

  const plain = flown({ tasKt: 250, turns: 2, windFromTrue: 130, windKt: 30 }).aircraft.bug;
  assert.equal(plain.keeps, 'tenths');
  assert.ok((plain.shownAfterMs?.median ?? 999) <= 110);
  // A bug that is only ever asked for in whole degrees says nothing of tenths.
  assert.equal(flown({ tasKt: 250, turns: 1, loop: { bug: 'whole-degrees' } }).aircraft.bug.keeps, null);

  // An aircraft that does not show its bug: nothing is known of its commands, and nothing is said of them.
  const blind = zigzag({ tasKt: 250, turns: 1, loop: { tamperSlow: (state) => ({ ...state, autopilot: { ...state.autopilot, headingBugMag: null } }) } });
  blind.cdu.simBug('fractional', false);
  blind.cdu.setSteering(true);
  const dark = record(blind);
  while (blind.second());
  const unseen = only(dark.report());
  assert.deepEqual([unseen.bug.neverShown, unseen.bug.shownAfterMs, unseen.bug.letGo], [0, null, []]);
  assert.ok(unseen.bug.commands > 10 && unseen.acceptance.corners.verdict === 'met');
  // How it turned is known all the same: the bug was where the unit put it.
  near(unseen.autopilot?.profile.bankLimitDeg, 25, 0.5, 'the bank limit');

  // One command in the middle of nothing, which the simulator never shows.
  const flight = zigzag({ tasKt: 250, turns: 1 });
  const lost = record(flight);
  flight.cdu.setSteering(false);
  flight.flight.fly(5);
  lost.lines.push(bugLine(flight.flight.elapsedMs, 200));
  flight.flight.fly(5);
  const seen = only(lost.report()).bug;
  assert.deepEqual([seen.neverShown, seen.shownAfterMs], [1, null]);
  // The same with the simulator gone in the moment after: what was on its way went with it.
  const gone = record(flight);
  flight.flight.fly(5);
  gone.lines.push(bugLine(flight.flight.elapsedMs, 200));
  gone.status({ state: 'stale' });
  flight.flight.fly(5);
  gone.status({});
  flight.flight.fly(5);
  assert.equal(only(gone.report()).bug.neverShown, 0);
});

test('an aircraft that does not take the bug while the unit steers: let go, and not by a hand', () => {
  const flight = zigzag({ tasKt: 250, turns: 1, offNm: 1 });
  const recording = record(flight);
  flight.model.setHeadingBug = () => {};
  flight.flight.fly(30);
  const { bug, acceptance } = only(recording.report());
  assert.deepEqual(bug.letGo.map(({ why }) => why), ['bug-not-taken']);
  assert.equal(acceptance.hand.verdict, 'not-flown', 'that is no hand on the bug');
});

// ------------------------------------------------------------- the flight itself

test('a leg flown direct: the turn towards its waypoint is no part of it, and it has no waypoint that it comes from', () => {
  const c = corner({ tasKt: 250, turnDeg: 10, firstNm: 60, beforeNm: 40, secondNm: 40 });
  const recording = record(c);
  c.flight.fly(70);
  c.cdu.system.directTo(planWaypoint(fix('DDD', advance(c.model.position, 130, 40))));
  c.flight.fly(200);
  const { legs, corners } = only(recording.report());
  assert.deepEqual(legs.map(({ from, to }) => [from, to]), [['AAA', 'BBB'], [null, 'DDD']]);
  // Ninety degrees at three degrees a second or so: half a minute that is not counted, and then it is on the leg nearly at once.
  assert.ok((legs[1]?.t ?? 0) > 90_000, `from ${legs[1]?.t} ms`);
  assert.ok((legs[1]?.onLegAfterSeconds ?? 99) < 30 && (legs[1]?.worstNm ?? 1) < 0.05, `on it after ${legs[1]?.onLegAfterSeconds} s, and ${legs[1]?.worstNm} NM off it`);
  assert.deepEqual(corners, [], 'and it is no turn from leg to leg');
});

test('an aircraft that settles five degrees beside its bug: its turns end, and its offset is seen', () => {
  const { aircraft } = flown({ tasKt: 250, turns: 3, model: { bugOffsetDeg: 5 } });
  assert.equal(aircraft.turns.length, 3);
  assert.ok(aircraft.turns.every(({ telling }) => telling));
  near(aircraft.turns.at(-1)?.fit.offsetDeg, 5, 0.3, 'beside its bug');
  near(aircraft.autopilot?.profile.bankPerDegree, 1.5, 0.1, 'and the bank for each degree is its own');
});

test('leg changes with the steering off: how far before the waypoint, and how long after the alert', () => {
  // Part 12 of the bench checklist: the pilot flies, and the unit only follows. At the leg change the pilot turns.
  const c = corner({ tasKt: 150, turnDeg: 45, firstNm: 40, beforeNm: 6, steer: false });
  const recording = record(c);
  c.flight.flyUntil(() => c.toIdent() === 'CCC', 400);
  const changedAt = c.model.position;
  c.flight.fly(30);
  const { corners, legs } = only(recording.report());
  assert.equal(corners.length, 1);
  assert.equal(corners[0]?.at, 'BBB');
  near(corners[0]?.turnDeg, 45, 0.5, 'the turn');
  near(corners[0]?.groundSpeedKt, 150, 0.1, 'the ground speed');
  near(corners[0]?.alertSeconds, 30, 1, 'the alert');
  assert.ok((corners[0]?.leadNm ?? 0) > 0.4 && (corners[0]?.leadNm ?? 9) < 0.9, `${corners[0]?.leadNm.toFixed(2)} NM before the waypoint`);
  assert.deepEqual([corners[0]?.notJudged, corners[0]?.beyondNm], ['not-steered', null]);
  assert.deepEqual(legs, []);
  assert.ok(changedAt.lat > 0);
});

test('the speed of the simulator\'s time is told by how the aircraft moves, and not by its clock', () => {
  // Found in a rehearsal: with the time of day stopped in the simulator, the clock stands still and the aircraft flies. Nothing of that flight was judged.
  for (const simTime of [1_800_000_000_000, null]) {
    const { aircraft } = flown({ tasKt: 250, turns: 1, loop: { tamper: (sample) => ({ ...sample, simTime }) } });
    assert.deepEqual([aircraft.acceptance.straight.verdict, aircraft.acceptance.corners.verdict], ['met', 'met'], `${simTime}`);
    assert.ok(aircraft.turns.every(({ telling, simSpeed }) => telling && Math.abs((simSpeed ?? 0) - 1) < 0.01));
    // And with the clock stopped while time runs three times as fast, that is seen all the same.
    const flight = zigzag({ tasKt: 250, turns: 1, loop: { tamper: (sample) => ({ ...sample, simTime }) } });
    const step = flight.model.step.bind(flight.model);
    flight.model.step = (seconds) => step(seconds * 3);
    const recording = record(flight);
    flight.flight.fly(60);
    near(only(recording.report()).legs[0]?.straightSeconds, 60, 1, 'a minute on the leg');
    assert.equal(only(recording.report()).legs[0]?.notJudged, 'other-time');
  }
});

test('Found by review: only what was flown at another speed of time is left out, and not all that came before or after it', () => {
  /** A leg of eighty miles, a turn and another leg, with the simulator's time sped up for as long as that is asked for. */
  const sped = (times: number, while_: (toGoNm: number, sinceTurn: number | null) => boolean): AircraftReport => {
    const flight = zigzag({ tasKt: 250, turns: 1, legNm: 80 });
    const step = flight.model.step.bind(flight.model);
    let now = 1;
    flight.model.step = (seconds) => step(seconds * now);
    const recording = record(flight);
    let turned: number | null = null;
    for (let s = 0; s < 900; s++) {
      flight.second();
      if (flight.beyondNm.length > 0) turned ??= s;
      now = while_(flight.cdu.system.tracker.state(flight.model.position)?.alongToGoNm ?? 0, turned === null ? null : s - turned) ? times : 1;
    }
    return only(recording.report());
  };
  // The cruise four times as fast, and the usual speed from twelve miles before the turn on, as a pilot does it: the turn counts, and so does the leg from there on.
  const cruise = sped(4, (toGoNm, sinceTurn) => sinceTurn === null && toGoNm > 12);
  assert.deepEqual([cruise.corners[0]?.notJudged, cruise.acceptance.corners.verdict], [null, 'met']);
  assert.deepEqual(cruise.legs.map(({ to, notJudged }) => [to, notJudged]), [['W1', 'other-time'], ['W1', null], ['W2', null]]);
  near(cruise.legs[1]?.straightSeconds, ((12 - 2.44) / 250) * 3600 - 20, 5, 'from where it was slow again, less the twenty seconds that the speed of time is looked at over');
  // Sped up when the turn had just begun: it is known how it began, and not how it would have ended.
  const begun = sped(4, (_toGoNm, sinceTurn) => sinceTurn !== null && sinceTurn > 4);
  assert.deepEqual([begun.corners[0]?.notJudged, begun.acceptance.corners.verdict], ['other-time', 'not-flown']);
  // Only the turn, from six miles before it: neither the turn nor what lies next to it says anything, and the legs do.
  for (const times of [2, 8]) {
    const turn = sped(times, (toGoNm, sinceTurn) => (sinceTurn === null ? toGoNm < 6 : sinceTurn < 120 / times));
    assert.deepEqual([turn.corners[0]?.notJudged, turn.acceptance.corners.verdict, turn.acceptance.straight.verdict], ['other-time', 'not-flown', 'met'], `${times} times`);
    assert.deepEqual([turn.legs[0]?.notJudged, turn.legs.at(-1)?.notJudged], [null, null], `${times} times`);
    assert.ok(turn.legs.some(({ notJudged }) => notJudged === 'other-time'), `${times} times`);
  }
});

test('Found by review: the swing out of a turn is held against the limit for turns, and not against the one for straight legs too', () => {
  // A gentle autopilot that the unit knows already swings out by more than a tenth of a mile, takes two minutes to come back, and then holds the leg.
  for (const windFromTrue of [220, 310]) {
    const { aircraft } = flown({ tasKt: 250, turns: 2, windFromTrue, windKt: 30, pilotTurnsFirst: true, model: { bankPerDegree: 0.5, bankLimitDeg: 20, rollRateDegPerSec: 2 } });
    const { straight, corners } = aircraft.acceptance;
    const what = `wind from ${windFromTrue}: ${straight.worstNm?.toFixed(3)} and ${corners.worstNm?.toFixed(3)} NM`;
    assert.ok((corners.worstNm ?? 0) > STRAIGHT_LIMIT_NM && (corners.worstNm ?? 1) <= BEYOND_LIMIT_NM, what);
    assert.deepEqual([straight.verdict, corners.verdict], ['met', 'met'], what);
    assert.ok((straight.worstNm ?? 1) <= STRAIGHT_LIMIT_NM, what);
  }
});

test('a leg that ends while the aircraft still comes nearer has no figure for how far off it was', () => {
  const flight = zigzag({ tasKt: 250, turns: 1, offNm: 0.5 });
  const recording = record(flight);
  let on: number | null = null;
  // Eight seconds from where the aircraft is first on the leg.
  for (let s = 0; s < 200 && (on === null || s < on + 8); s++) {
    flight.second();
    const [leg] = only(recording.report()).legs;
    if (on === null && leg !== undefined && leg.onLegAfterSeconds !== null) on = s;
  }
  const [leg] = only(recording.report()).legs;
  assert.ok((leg?.straightSeconds ?? 0) >= 7 && (leg?.straightSeconds ?? 99) < 12, `${leg?.straightSeconds} seconds on the leg`);
  assert.deepEqual([leg?.worstNm, leg?.usualNm], [null, null]);
  // Two minutes later it has one, of the time since it settled, and that is a small one.
  flight.flight.fly(120);
  const [later] = only(recording.report()).legs;
  assert.ok((later?.worstNm ?? 1) < 0.03, `${later?.worstNm}`);
});

test('what nothing better could be expected of is shown, and not held against the limit', () => {
  const seen = (options: ZigzagOptions, change?: (flight: Zigzag) => void): AircraftReport => {
    const flight = zigzag(options);
    change?.(flight);
    const recording = record(flight);
    while (flight.second());
    return only(recording.report());
  };
  // Faster than the limit is meant for.
  const fast = seen({ tasKt: 450, turns: 1 });
  assert.deepEqual([fast.corners[0]?.notJudged, fast.acceptance.corners.verdict], ['fast', 'not-flown']);
  assert.ok((fast.corners[0]?.beyondNm ?? 1) < 0.1, 'the figures are there all the same');
  assert.equal(fast.acceptance.straight.verdict, 'met', 'a straight leg is a straight leg at any speed');
  // A turn of 150 degrees is begun at the waypoint, and swings wide.
  const back = seen({ tasKt: 250, turns: 1, turnDeg: 150 });
  assert.deepEqual([back.corners[0]?.notJudged, back.acceptance.corners.verdict], ['turns-back', 'not-flown']);
  assert.ok((back.corners[0]?.beyondNm ?? 0) > 1);
  // A turn of ten degrees is none to look at.
  assert.deepEqual(seen({ tasKt: 250, turns: 1, turnDeg: 10 }).corners, []);
  // Sixty miles to the waypoint and four from it to the next: it is the shorter leg that the turn has no room on.
  const uneven = corner({ tasKt: 250, turnDeg: 90, firstNm: 60, beforeNm: 12, secondNm: 4 });
  const along = record(uneven);
  uneven.flight.fly(240);
  assert.equal(only(along.report()).corners[0]?.notJudged, 'short-leg');
  // Four miles from waypoint to waypoint, where the turn wants two and a half before it.
  const short = seen({ tasKt: 250, turns: 2, legNm: 4 });
  assert.deepEqual([short.corners[0]?.notJudged, short.acceptance.corners.verdict], ['short-leg', 'not-flown']);
  // Seven miles are enough: half of them are the turn's to use.
  const enough = seen({ tasKt: 250, turns: 1, legNm: 7 });
  assert.deepEqual([enough.corners[0]?.notJudged, enough.acceptance.corners.verdict], [null, 'met']);
  // A mile off the leg when the turn comes: the unit was told to steer only then.
  const late = seen({ tasKt: 250, turns: 1, turnDeg: 45, offNm: 1, legNm: 20 }, ({ cdu, flight }) => {
    cdu.setSteering(false);
    flight.fly(130);
    cdu.setSteering(true);
  });
  assert.deepEqual([late.corners[0]?.notJudged, late.acceptance.corners.verdict], ['off-leg', 'not-flown']);
  // Found by review: direct to a place that the plan does not have, and the leg on from it made by the pilot when it has been passed.
  for (const secondsLate of [2, 20]) {
    const direct = corner({ tasKt: 250, turnDeg: 90, beforeNm: 40, firstNm: 80 });
    const { model, cdu, flight } = direct;
    const seenAll = record(direct);
    flight.fly(20);
    const place = fix('ZZZ', advance(model.position, 60, 15));
    cdu.system.directTo(planWaypoint(place));
    flight.flyUntil(() => cdu.system.tracker.leg?.joining === false && (cdu.system.tracker.state(model.position)?.alongToGoNm ?? 1) < 0, 600);
    flight.fly(secondsLate);
    cdu.system.flyLeg(planWaypoint(place), planWaypoint(fix('YYY', advance(place.position, 150, 60))));
    flight.fly(300);
    const { corners, acceptance } = only(seenAll.report());
    const last = corners.at(-1);
    assert.deepEqual([last?.at, last?.notJudged, acceptance.corners.verdict, acceptance.straight.verdict], ['ZZZ', 'by-hand', 'not-flown', 'met'], `${secondsLate} seconds late`);
    assert.ok((last?.beyondNm ?? 0) > 2, 'the figures are there all the same');
  }
  // The leg after the next waypoint, made by the pilot long before the aircraft was there.
  const early = zigzag({ tasKt: 250, turns: 1 });
  const chosen = record(early);
  early.flight.fly(30);
  const [, middle, end] = early.cdu.system.plans.waypoints('active');
  assert.ok(middle !== undefined && end !== undefined);
  early.cdu.system.flyLeg(middle, end);
  early.flight.fly(300);
  const ahead = only(chosen.report());
  assert.deepEqual([ahead.corners[0]?.notJudged, ahead.acceptance.corners.verdict], ['by-hand', 'not-flown']);
  // Let go of in the middle of the turn, by the pilot's hand, which has to hold the bug: the unit is turning it.
  const taken = zigzag({ tasKt: 250, turns: 1 });
  const recording = record(taken);
  while (taken.beyondNm.length === 0) taken.second();
  taken.flight.fly(10);
  const held = wrap360(taken.model.headingBugMag - 40);
  taken.flight.fly(4, () => taken.model.setHeadingBug(held));
  taken.flight.fly(20);
  const cut = only(recording.report());
  assert.deepEqual([cut.corners[0]?.notJudged, cut.acceptance.corners.verdict, cut.acceptance.hand.verdict], ['cut-short', 'not-flown', 'met']);
  // Two seconds of the simulator's for each of the clock's.
  const quick = seen({ tasKt: 250, turns: 1 }, ({ model }) => {
    const step = model.step.bind(model);
    model.step = (seconds) => step(seconds * 2);
  });
  assert.ok(quick.legs.length >= 2 && quick.legs.every(({ notJudged }) => notJudged === 'other-time'));
  assert.deepEqual([quick.corners[0]?.notJudged, quick.acceptance.corners.verdict, quick.acceptance.straight.verdict], ['other-time', 'not-flown', 'not-flown']);
});

test('a pause, a link that is lost, and an aircraft that is put somewhere else are no part of a leg', () => {
  const flight = zigzag({ tasKt: 250, turns: 1, legNm: 60 });
  const recording = record(flight);
  flight.flight.fly(120);
  flight.model.paused = true;
  flight.flight.fly(60);
  flight.model.paused = false;
  flight.flight.fly(60);
  // Lost for ten seconds, in which the aircraft flies on.
  recording.status({ state: 'stale', detail: 'no data' });
  flight.model.step(10);
  flight.flight.silence(10);
  recording.status({});
  flight.flight.fly(60);
  const report = recording.report();
  near(report.pausedSeconds, 60, 0.2, 'paused');
  assert.equal(report.timesLost, 1);
  assert.equal(reportOf([...recording.lines, statusLine(flight.flight.elapsedMs, { state: 'disconnected', detail: '', simulator: null, address: null })]).timesLost, 1, 'switched off is not lost');
  const [first, second, ...rest] = only(report).legs;
  assert.deepEqual(rest, []);
  near(first?.straightSeconds, 180, 1, 'the pause does not count');
  near(second?.straightSeconds, 60, 1.5, 'the leg is begun anew after the link was lost');
  // Put ten miles ahead: another stretch of the leg.
  flight.model.position = advance(flight.model.position, 40, 10);
  flight.flight.fly(30);
  assert.equal(only(recording.report()).legs.length, 3);
});

test('an aircraft that is not in heading mode does not follow the bug: what it does meanwhile is not held against the unit', () => {
  const flight = zigzag({ tasKt: 250, turns: 1, legNm: 60 });
  const recording = record(flight);
  flight.flight.fly(90);
  flight.model.headingMode = false;
  // The simulator says so within a second; an aircraft takes longer than that to be off its leg.
  flight.flight.fly(2);
  flight.model.position = advance(flight.model.position, 130, 0.4);
  flight.flight.fly(60);
  const { legs, acceptance } = only(recording.report());
  assert.equal(legs.length, 1);
  near(legs[0]?.straightSeconds, 90, 2, 'as long as it followed the bug');
  assert.equal(acceptance.straight.verdict, 'met');
});

test('two aircraft in one recording are two reports', () => {
  const first = zigzag({ tasKt: 250, turns: 1 });
  const recording = record(first, { aircraft: { title: 'Cessna Citation CJ4', type: 'C25C' } });
  first.flight.fly(30);
  const begun = recording.lines.length;
  first.flight.fly(20);
  // The same lines go on with another aircraft in them, and with a moment in which the simulator says nothing of it.
  const lines = recording.lines.map((line, i) => (i < begun ? line : i < begun + 15 ? line.replace(/"aircraft":\{[^}]*\}/, '"aircraft":{"title":null,"type":null}') : line.replaceAll('Cessna Citation CJ4', 'Beechcraft King Air 350i').replaceAll('C25C', 'B350')));
  const report = reportOf(lines);
  assert.deepEqual(report.aircraft.map(({ title, type }) => [title, type]), [['Cessna Citation CJ4', 'C25C'], ['Beechcraft King Air 350i', 'B350']]);
  assert.deepEqual(report.aircraft.map(({ profiles }) => profiles.map(({ id }) => id)), [['stock-msfs'], ['stock-msfs']], 'the profile that was in use still is');
  assert.ok((report.aircraft[0]?.minutes ?? 0) > (report.aircraft[1]?.minutes ?? 9));
});

test('a wind that is taken from the wrong side is told by the aircraft\'s motion', () => {
  const flight = zigzag({ tasKt: 250, turns: 1, windFromTrue: 130, windKt: 30, loop: { tamper: (sample) => ({ ...sample, windFromTrue: wrap360((sample.windFromTrue ?? 0) + 180) }) } });
  const recording = record(flight);
  flight.flight.fly(120);
  const report = recording.report();
  const { wind } = only(report);
  near(wind?.windKt, 30, 0.1, 'the wind');
  near(wind?.offKt, 60, 1, 'twice its strength');
  assert.ok(reportText(report).some((line) => line.includes('WRONG WAY ROUND')));
});

// ------------------------------------------------------------- the file itself

test('a recording from before the leg was written down says so; one that is damaged is read as far as it goes; and what is no recording is refused', () => {
  const { lines } = flown({ tasKt: 250, turns: 1 });
  const older = reportOf(lines.filter((line) => !line.includes('"w":')));
  assert.equal(older.hasLegs, false);
  assert.deepEqual([only(older).legs, only(older).corners], [[], []]);
  assert.ok(reportText(older).some((line) => line.includes('does not say which leg was flown')));
  assert.ok(only(older).turns.length > 0, 'how the autopilot turns is there all the same');

  const damaged = [...lines.slice(0, 200), 'not a line', '{"t":5,"o":[1]}', ...lines.slice(200)];
  assert.equal(reportOf(damaged).damagedLines, 2);
  assert.equal(only(reportOf(damaged)).legs.length, 2);
  assert.throws(() => reportOf(['{"format":"something else"}']), /not a UNS-XLS flight recording/);
  assert.throws(() => reportOf([]), /empty/);
  // A header and nothing else.
  const empty = reportOf(lines.slice(0, 1));
  assert.deepEqual([empty.aircraft, empty.minutes, empty.samplesPerSecond, empty.longestGapMs], [[], 0, null, null]);
  assert.ok(reportText(empty).some((line) => line === 'There is no aircraft in it.'));
});

test('a file made to be endless work is not: a new leg at every sample, times that run backwards, and no end', { timeout: 60_000 }, () => {
  const { lines } = flown({ tasKt: 250, turns: 1 });
  const header = lines[0] ?? '';
  const sample = lines.find((line) => line.includes('"o":')) ?? '';
  const steered = lines.find((line) => line.includes('"g":') && line.includes('"state":"active"')) ?? '';
  const many: string[] = [header, steered.replace(/^\{"t":\d+/, '{"t":0')];
  for (let i = 0; i < 60_000; i++) {
    const t = i * 6000;
    many.push(`{"t":${t},"w":{"from":"A","to":"B${i}","start":[33,-117],"end":[34,-116]}}`, `{"t":${t},"b":${i % 360}}`, sample.replace(/^\{"t":\d+/, `{"t":${t}`), sample.replace(/^\{"t":\d+/, `{"t":${t + 5500}`));
  }
  const began = performance.now();
  const report = reportOf(many);
  assert.equal(report.aircraft.length, 1);
  assert.ok(only(report).legs.length > 50_000, `${only(report).legs.length} legs`);
  // Found by review: with some more of them, the report could be made and not be printed.
  const [leg] = only(report).legs;
  assert.ok(leg !== undefined);
  const more = { ...report, aircraft: report.aircraft.map((aircraft) => ({ ...aircraft, legs: Array.from({ length: 300_000 }, () => leg) })) };
  assert.ok(reportText(more).length > 300_000);
  assert.ok(performance.now() - began < 20_000, `${Math.round(performance.now() - began)} ms`);

  // Lines of the unit's with times that cannot be: counted as damaged, and the flight goes on as it was.
  const odd = [...lines.slice(0, 300), '{"t":1,"b":90}', '{"t":999999999,"b":91}', ...lines.slice(300)];
  assert.deepEqual(reportOf(odd), { ...reportOf(lines), damagedLines: 2 });
  // One that is longer than a line of a recording can be is damaged as well, and is not made use of.
  const long = legLine(60_000, null).replace('null', `null${' '.repeat(20_000)}`);
  assert.deepEqual(reportOf([...lines.slice(0, 700), long, ...lines.slice(700)]), { ...reportOf(lines), damagedLines: 1 });
  const reader = new FlightReportReader(1000);
  assert.throws(() => {
    for (const line of lines) reader.take(line);
  }, /too long for a report/);
});

test('the report in words: the three numbers first, and nothing in it that a terminal would act on', () => {
  const { report } = flown({ tasKt: 250, turns: 2, model: { bankLimitDeg: 15 } });
  const text = reportText(report).join('\n');
  assert.match(text, /^Flight recorded on 2026-12-28 at 19:02 UTC, [\d.]+ minutes, from MSFS SIMCONNECT \(a stand-in\), by UNS-XLS 0\.1\.0\n/);
  assert.match(text, /Within 0\.1 NM of a straight leg +MET +at worst 0\.\d{3} NM, on 3 legs/);
  assert.match(text, /No more than 0\.2 NM beyond a new leg +MISSED +at worst 1\.\d{3} NM, in 2 turns of up to 90° at 250 knots/);
  assert.match(text, /A hand on the bug ends the steering +not flown/);
  assert.match(text, /In all: 15\.0° of bank at 250 knots, rolled on at \d\.\d° a second and taken off from 10° before the bug\./);
  assert.match(text, /the first turn of a flight may come out wide/);
  assert.match(text, /"bankLimitDeg": 15/);

  const nasty = { ...report, label: 'A\u001b[2JB', simulator: 'x\u0007y', aircraft: report.aircraft.map((aircraft) => ({ ...aircraft, title: `evil\u001b]0;title\u0007 ${'long '.repeat(100)}`, type: 'A\u009bB' })) };
  const shown = reportText(nasty).join('\n');
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(shown), 'no control characters');
  assert.ok(reportText(nasty).every((line) => line.length < 420));
});

// ----------------------------------------------------------------- the tool

test('the tool reads the file it is given, writes the profile once, and says plainly what is wrong', { timeout: 60_000 }, async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-report-'));
  const run = async (...args: string[]): Promise<{ code: number; out: string; err: string }> => {
    try {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [path.join(ROOT, 'tools', 'flight-report.mjs'), ...args], { cwd: folder });
      return { code: 0, out: stdout, err: stderr };
    } catch (error) {
      const failed = error as { code: number; stdout: string; stderr: string };
      return { code: failed.code, out: failed.stdout, err: failed.stderr };
    }
  };
  try {
    const { lines } = flown({ tasKt: 250, turns: 1, model: { bankLimitDeg: 15 } });
    // As a Windows editor may have saved it.
    await writeFile(path.join(folder, 'flight.jsonl'), lines.join('\r\n'));
    await writeFile(path.join(folder, 'notes.txt'), 'a shopping list');
    // Found by review: what a terminal would act on came out of --json as it was in the file, where JSON does not forbid it.
    await writeFile(path.join(folder, 'evil.jsonl'), lines.map((line) => line.replaceAll('MSFS SIMCONNECT', 'M\u009b2J\u009d0;x\u007fM').replaceAll('a stand-in', 'a\u009b31m stand-in')).join('\n'));
    const [plain, json, written, unknown, wrong, missing, evil, evilJson] = await Promise.all([
      run('flight.jsonl'), run('flight.jsonl', '--json'), run('flight.jsonl', '--profile=own/profiles/mine.json'), run('--jsn'), run('notes.txt'), run('nowhere.jsonl'), run('evil.jsonl'), run('evil.jsonl', '--json'),
    ]);
    for (const { code, out, err } of [evil, evilJson]) assert.ok(code === 0 && !/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/.test(out), err || JSON.stringify(out.slice(0, 200)));
    assert.equal((JSON.parse(evilJson.out) as FlightReport).label, 'M\u009b2J\u009d0;x\u007fM', 'and nothing of it is lost');
    assert.equal(plain.code, 0, plain.err);
    assert.match(plain.out, /^flight\.jsonl\nFlight recorded on /);
    assert.match(plain.out, /WHAT THE TUNING HAS TO MEET/);
    assert.equal((JSON.parse(json.out) as FlightReport).aircraft[0]?.acceptance.corners.verdict, 'missed');
    assert.match(written.err, /was written to .*mine\.json\./);
    const checked = checkProfile(JSON.parse(await readFile(path.join(folder, 'own', 'profiles', 'mine.json'), 'utf8')), 'mine.json');
    assert.ok(checked.ok, checked.ok ? '' : checked.reason);
    near(checked.profile.turns?.bankLimitDeg, 15, 0.3, 'the bank limit');
    assert.deepEqual([unknown.code, wrong.code, missing.code], [1, 1, 1]);
    assert.match(unknown.err, /--jsn is not something this tool knows/);
    assert.match(wrong.err, /notes\.txt could not be read: this file is not a UNS-XLS flight recording/);
    assert.match(missing.err, /nowhere\.jsonl could not be read/);
    // A file that is there is not written over.
    const again = await run('flight.jsonl', '--profile=own/profiles/mine.json');
    assert.equal(again.code, 1);
    assert.match(again.err, /there is a file of that name already/);
    assert.deepEqual((await readdir(folder)).sort(), ['evil.jsonl', 'flight.jsonl', 'notes.txt', 'own']);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('a heading that was typed, a line beside the leg and a course to a waypoint are not held against the aircraft', () => {
  const flight = zigzag({ tasKt: 220, turns: 1, legNm: 40 });
  const recording = record(flight);
  const { system } = flight.cdu;
  flight.flight.fly(60);
  system.flyHeading({ headingMag: wrap360((system.sim.ownship?.headingMag ?? 0) + 60), turn: null, mode: 'select' });
  flight.flight.fly(90);
  system.flyHeading({ headingMag: wrap360((system.sim.ownship?.headingMag ?? 0) - 100), turn: null, mode: 'intercept' });
  assert.ok(flight.flight.flyUntil(() => system.tracker.vector === null, 600));
  flight.flight.fly(60);
  system.flyBeside(3);
  flight.flight.fly(120);
  system.flyBeside(0);
  flight.flight.fly(200);
  // A course that was typed is a straight leg like any other, and is named for what it is.
  const to = system.tracker.leg ?? assert.fail();
  system.flyCourse(to.toIndex, wrap360(bearingTrue(system.position ?? assert.fail(), to.to.position) - 2), 0);
  flight.flight.fly(240);
  // And a leg that is flown direct is one of the other kind.
  system.directTo(to.to);
  flight.flight.fly(60);
  const report = recording.report();
  const aircraft = only(report);
  assert.deepEqual(aircraft.curved, { arc: 0, hold: 0, 'procedure-turn': 0, heading: 1, beside: 1 }, 'one heading after another is one stretch');
  assert.deepEqual(aircraft.legs.slice(-2).map(({ from, typed }) => [from, typed]), [[null, true], [null, false]]);
  assert.equal(aircraft.legs.slice(0, -2).some(({ typed }) => typed), false);
  assert.match(reportText(report).join('\n'), new RegExp(`course to ${to.to.ident}[^]*direct to ${to.to.ident}`));
  assert.notEqual(aircraft.acceptance.straight.verdict, 'missed', JSON.stringify(aircraft.legs));
  assert.match(reportText(report).join('\n'), /Also flown, and not measured here: 1 stretch on a typed heading, 1 stretch beside a leg\./);
});

test('arcs, holding patterns and procedure turns are counted and not measured: the numbers stay those of straight legs', () => {
  const nav = approachNav();
  const reported = (name: string, transition: string, from: number): { report: FlightReport; aircraft: AircraftReport; lines: string[] } => {
    const made = onApproach({ nav, airport: 'KPRC', name, transition, from, tasKt: 250, awayNm: 14 });
    const recording = record(made);
    const { tracker } = made.cdu.system;
    const end = made.waypoints.findIndex((waypoint) => waypoint.role === 'MAP');
    assert.ok(made.flight.flyUntil(() => tracker.leg?.toIndex === end && (tracker.state(made.model.position)?.alongToGoNm ?? 1) < 0, 3600), `${name} by ${transition}`);
    const report = recording.report();
    return { report, aircraft: only(report), lines: recording.lines };
  };
  const arc = reported('VOR', 'D259J', 250);
  assert.deepEqual(arc.aircraft.curved, { arc: 1, hold: 0, 'procedure-turn': 0, heading: 0, beside: 0 });
  const turn = reported('VOR', 'DRK', 200);
  assert.deepEqual(turn.aircraft.curved, { arc: 0, hold: 0, 'procedure-turn': 1, heading: 0, beside: 0 });
  const held = reported('RNAV', 'HOLDD', 300);
  assert.deepEqual(held.aircraft.curved, { arc: 0, hold: 1, 'procedure-turn': 0, heading: 0, beside: 0 });
  const two = reported('RNAV A', 'WESTT', 100);
  assert.deepEqual(two.aircraft.curved, { arc: 2, hold: 0, 'procedure-turn': 0, heading: 0, beside: 0 }, 'one arc straight after another is two');

  for (const [what, { report, aircraft }] of Object.entries({ arc, turn, held, two })) {
    // What is judged is straight, and none of what lies between is held against the aircraft.
    assert.notEqual(aircraft.acceptance.straight.verdict, 'missed', what);
    assert.notEqual(aircraft.acceptance.corners.verdict, 'missed', what);
    assert.ok(aircraft.legs.length > 0 && aircraft.legs.every((leg) => (leg.worstNm ?? 0) < 0.1), what);
    assert.equal(report.damagedLines, 0, what);
    assert.match(reportText(report).join('\n'), /Also flown, and not measured here: (1 arc|2 arcs|1 procedure turn|1 holding pattern)\. The numbers are for straight legs/, what);
  }
  // The line that says which leg is flown says how; one that an older version wrote says nothing of it, and was straight.
  const ways = arc.lines.flatMap((line) => {
    const event = readUnitLine(line);
    return event?.type === 'leg' && event.leg !== null ? [`${event.leg.from ?? 'direct'} ${event.leg.to} ${event.leg.way}`] : [];
  });
  assert.deepEqual([...new Set(ways)], ['direct D259J track', 'D259J DILLY arc', 'DILLY DRK track', 'DRK MA11RC track']);
  const line = arc.lines.find((text) => text.includes('"way":"arc"')) ?? assert.fail();
  const older = readUnitLine(line.replace(',"way":"arc"', '').replace('"way":"arc",', ''));
  assert.equal(older?.type === 'leg' && older.leg !== null ? older.leg.way : null, 'track');
  const course = readUnitLine(line.replace('"way":"arc"', '"way":"course"'));
  assert.equal(course?.type === 'leg' && course.leg !== null ? course.leg.way : null, 'course');
  const strange = readUnitLine(line.replace('"way":"arc"', '"way":"loop"'));
  assert.equal(strange?.type === 'leg' && strange.leg !== null ? strange.leg.way : null, 'track');
});

test('Found by review: a leg on a course is held against the course, and the turn onto it against nothing where it begins beside the waypoint', () => {
  // The base turn: out on the radial 290 for nine miles, and back on the final approach course, which lies more than two miles beside its end.
  const made = onApproach({ nav: approachNav([BASE12]), airport: 'KPRC', name: 'VOR Y', transition: 'DRK', from: 100, tasKt: 150, awayNm: 12, model: { variationEast: 14 } });
  const recording = record(made);
  const { tracker } = made.cdu.system;
  assert.ok(made.flight.flyUntil(() => tracker.leg?.to.role === 'MAP' && (tracker.state(made.model.position)?.alongToGoNm ?? 1) < 0, 3600));
  const report = recording.report();
  const { legs, corners } = only(report);
  const back = legs.find(({ from, to }) => from === 'D290I' && to === 'DRK') ?? assert.fail();
  assert.ok(Math.abs(back.beganNm) > 2, `it began ${back.beganNm.toFixed(2)} NM beside the course`);
  assert.ok(back.onLegAfterSeconds !== null && back.onLegAfterSeconds > 30 && back.onLegAfterSeconds < 200, `on it after ${back.onLegAfterSeconds} s`);
  assert.ok(back.straightSeconds > 60 && back.worstNm !== null && back.worstNm < 0.05, `and along it for ${back.straightSeconds} s, ${back.worstNm} NM beside it at the most`);
  const onto = corners.find(({ at }) => at === 'D290I') ?? assert.fail();
  assert.deepEqual([onto.notJudged, onto.beyondNm], ['beside', null]);
  assert.ok(onto.leadNm < 0.1, `begun ${onto.leadNm.toFixed(2)} NM before the waypoint, and not that far before the course`);
  assert.match(reportText(report).join('\n'), /D290I .* not judged: the new leg is a course that does not begin at the waypoint/);

  // A smaller turn of the kind, one that would have been judged: from a waypoint three miles beside the course, and 60 degrees to the right.
  const meet = { lat: 35, lon: -100 };
  const course = advance(advance(meet, 180, 3), 60, 25);
  const flight = corner({ tasKt: 200, turnDeg: 60, courseTrue: 0 });
  const { plans } = flight.cdu.system;
  const [from, at] = plans.waypoints('active');
  assert.ok(from !== undefined && at !== undefined);
  flight.cdu.system.eraseActivePlan();
  plans.setProcedure('active', 'approach', { airport: 'KAAA', ident: 'R06', name: 'RNAV', transition: 'AAA', runway: null }, [from, { ...at }, { ...planWaypoint(fix('FAFFF', course)), courseTrue: 60, role: 'FAF' }]);
  flight.cdu.system.flyLeg(from, at);
  assert.deepEqual(plans.waypoints('active').map(({ ident }) => ident), ['AAA', 'BBB', 'FAFFF']);
  const lines = record(flight);
  assert.ok(flight.flight.flyUntil(() => flight.cdu.system.tracker.leg?.to.ident === 'FAFFF', 1500));
  flight.flight.fly(240);
  const small = only(lines.report());
  assert.ok(small.corners.length > 0 && small.corners.every(({ notJudged }) => notJudged === 'beside'), JSON.stringify(small.corners));
  assert.notEqual(small.acceptance.corners.verdict, 'missed');
  assert.ok(small.legs.some(({ to, worstNm }) => to === 'FAFFF' && worstNm !== null && worstNm < 0.05), JSON.stringify(small.legs));
});
