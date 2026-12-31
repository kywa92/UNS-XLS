/**
 * The test of the heading bug (src/core/guidance/probe.ts) and what the unit
 * makes of it; an aircraft that does not take the bug while the unit steers;
 * and what the unit does when it is told that the way to the bug, or the
 * aircraft's profile, has changed.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Cdu, POWER_OFF_HOLD_MS } from '../src/core/cdu/cdu.ts';
import { turnAngle } from '../src/core/geo/course.ts';
import { BUG_GRACE_MS, BUG_TAKEN_MS } from '../src/core/guidance/coupling.ts';
import type { ProbeReport } from '../src/core/guidance/probe.ts';
import { BugProbe, PROBE_SHOW_MS, PROBE_TURN_DEG, PROBE_WAIT_MS } from '../src/core/guidance/probe.ts';
import { DEFAULT_TURN_PROFILE } from '../src/core/guidance/turn.ts';
import type { LinkStatus } from '../src/core/sim/types.ts';
import { EMPTY_SLOW_STATE } from '../src/core/sim/types.ts';
import { corner } from './support/corner.ts';
import { poweredUnit } from './support/unit.ts';

const LIVE: LinkStatus = { state: 'live', detail: '', simulator: 'built-in model', address: null };

/** What a test has come to. (Asked through this, so that what an assertion found a moment ago is not taken for what it still is.) */
const look = (probe: BugProbe): ProbeReport => probe.report;

function has(cdu: Cdu, text: string): boolean {
  return cdu.system.listMessages().some((message) => message.text === text);
}

/** An aircraft on a long leg in still air at 250 knots, and a unit that does not steer it. */
function parked(options: Partial<Parameters<typeof corner>[0]> = {}): ReturnType<typeof corner> {
  return corner({ tasKt: 250, turnDeg: 20, firstNm: 200, beforeNm: 150, steer: false, ...options });
}

// ----------------------------------------------------------------- the test

test('the test moves the bug five degrees to the right, and it is taken when the simulator shows it there', () => {
  assert.equal(PROBE_TURN_DEG, 5);
  assert.equal(PROBE_WAIT_MS, 3000);
  assert.equal(PROBE_SHOW_MS, 1000);
  const probe = new BugProbe();
  assert.deepEqual(probe.report, { state: 'idle', fromMag: null, toMag: null, shownMag: null, tookMs: null });
  assert.equal(probe.running, false);
  assert.equal(probe.readBack(90, 0), null, 'with no test under way nothing is made of where the bug is');
  assert.equal(probe.tick(10_000), null);

  assert.equal(probe.start(77.5, 'fractional', 1000), 82.5);
  assert.equal(probe.running, true);
  assert.deepEqual(probe.report, { state: 'running', fromMag: 77.5, toMag: 82.5, shownMag: 77.5, tookMs: null });
  // Still where it was, or on its way: not yet. The simulator falling silent for a moment is no answer either.
  assert.equal(probe.readBack(77.5, 1100), null);
  assert.equal(probe.readBack(80, 1200), null);
  assert.equal(look(probe).shownMag, 80);
  assert.equal(probe.readBack(null, 1300), null);
  assert.equal(look(probe).shownMag, 80);
  assert.equal(probe.tick(1000 + PROBE_WAIT_MS - 1), null);
  assert.equal(probe.running, true);
  // Shown where it was put, within what a bug in tenths can differ by. The bug stays there until a second has gone by
  // since it was moved: the pilot is to see it move in the cockpit, and only the pilot can.
  assert.equal(probe.readBack(82.7, 1450), null);
  assert.deepEqual(look(probe), { state: 'running', fromMag: 77.5, toMag: 82.5, shownMag: 82.7, tookMs: 450 });
  assert.equal(probe.running, true);
  // What the simulator shows while the bug waits to go back changes nothing: it has shown the bug there.
  assert.equal(probe.readBack(77.5, 1600), null);
  assert.equal(probe.readBack(null, 1700), null);
  assert.equal(probe.readBack(82.5, 1800), null);
  assert.equal(probe.tick(1000 + PROBE_SHOW_MS - 1), null);
  assert.deepEqual(look(probe), { state: 'running', fromMag: 77.5, toMag: 82.5, shownMag: 82.7, tookMs: 450 });
  // The second is over: taken, and the bug goes back where it was.
  assert.equal(probe.tick(1000 + PROBE_SHOW_MS), 77.5);
  assert.deepEqual(look(probe), { state: 'taken', fromMag: 77.5, toMag: 82.5, shownMag: 82.7, tookMs: 450 });
  assert.equal(probe.running, false);
  // The test is over: nothing more comes of it, and what came of it stands.
  assert.equal(probe.readBack(82.5, 1500), null);
  assert.equal(probe.tick(99_000), null);
  assert.equal(probe.cancel(99_500), null);
  assert.equal(look(probe).state, 'taken', 'giving up a test that is over changes nothing');
  probe.reset();
  assert.equal(look(probe).state, 'idle');
});

test('the test is not taken when the simulator has not shown the bug there in three seconds, and the bug is put back all the same', () => {
  const probe = new BugProbe();
  assert.equal(probe.start(358, 'whole-degrees', 0), 3, 'across north');
  assert.equal(probe.readBack(358, 500), null);
  assert.equal(probe.readBack(2, 2000), null, 'a degree beside it is not it, for a bug in whole degrees');
  assert.equal(probe.tick(PROBE_WAIT_MS - 1), null);
  // If the command arrives after all, late, the bug is not left where the pilot did not put it.
  assert.equal(probe.tick(PROBE_WAIT_MS), 358);
  assert.deepEqual(probe.report, { state: 'not-taken', fromMag: 358, toMag: 3, shownMag: 2, tookMs: null });
  assert.equal(probe.tick(PROBE_WAIT_MS + 1000), null, 'once');
  assert.equal(probe.readBack(3, PROBE_WAIT_MS + 100), null, 'and what is shown afterwards does not change what came of it');
  assert.equal(probe.readBack(200, PROBE_WAIT_MS + 200), null);
  assert.deepEqual(look(probe), { state: 'not-taken', fromMag: 358, toMag: 3, shownMag: 2, tookMs: null }, 'not a figure of it');
  // Shown in the very moment it was put there: no time at all.
  const instant = new BugProbe();
  assert.equal(instant.start(50, 'fractional', 7000), 55);
  assert.equal(instant.readBack(55, 7000), null);
  assert.equal(look(instant).tookMs, 0);

  // A bug in whole degrees lands on a whole degree; a bug that stands between two goes to the nearest five on.
  assert.equal(new BugProbe().start(77.4, 'whole-degrees', 0), 82);
  assert.equal(new BugProbe().start(77.6, 'whole-degrees', 0), 83);
  assert.equal(new BugProbe().start(355.04, 'fractional', 0), 0, 'a whole circle is north');
  // With a simulator that does not say where the bug is there is nothing to test with, and nothing is moved.
  const blind = new BugProbe();
  assert.equal(blind.start(null, 'fractional', 0), null);
  assert.deepEqual(blind.report, { state: 'not-shown', fromMag: null, toMag: null, shownMag: null, tookMs: null });
  assert.equal(blind.tick(10_000), null);
  // A test that is given up while it runs has no verdict. Whoever gave it up is told where the bug was, to put it back.
  const given = new BugProbe();
  given.start(90, 'fractional', 0);
  assert.equal(given.cancel(500), 90);
  assert.equal(given.report.state, 'idle');
  assert.equal(given.tick(10_000), null);
  assert.equal(given.cancel(600), null, 'once');
  // A second test takes the place of what the first came to. No tick is needed to end it: the simulator's next word does,
  // once the second is over.
  assert.equal(probe.start(100, 'fractional', 50_000), 105);
  assert.equal(probe.readBack(105, 50_200), null);
  assert.equal(probe.readBack(105, 50_000 + PROBE_SHOW_MS - 1), null);
  assert.equal(probe.readBack(105, 50_000 + PROBE_SHOW_MS), 100);
  assert.deepEqual(look(probe), { state: 'taken', fromMag: 100, toMag: 105, shownMag: 105, tookMs: 200 });
  // A simulator that shows the bug only after the second (MSFS says where it is once a second): the bug goes back at once.
  assert.equal(probe.start(200, 'fractional', 60_000), 205);
  assert.equal(probe.tick(60_000 + PROBE_SHOW_MS + 300), null, 'not seen there yet: the bug stays');
  assert.equal(probe.readBack(205, 61_700), 200);
  assert.deepEqual(look(probe), { state: 'taken', fromMag: 200, toMag: 205, shownMag: 205, tookMs: 1700 });
  // Seen in the last moment that the simulator has.
  assert.equal(probe.start(10, 'fractional', 70_000), 15);
  assert.equal(probe.readBack(15, 70_000 + PROBE_WAIT_MS - 1), 10);
  assert.equal(look(probe).state, 'taken');
});

test('a test asked for before the simulator has shown the bug back from the last one waits: it would begin from the last test\'s five degrees', () => {
  const probe = new BugProbe();
  assert.equal(probe.busy(0), false);
  assert.equal(probe.start(100, 'whole-degrees', 1000), 105);
  assert.equal(probe.busy(1000), true);
  assert.equal(probe.readBack(105, 1900), null);
  assert.equal(probe.tick(2000), 100, 'the bug is put back');
  assert.equal(look(probe).state, 'taken');
  // MSFS says where its bug is once a second: for a moment it still shows 105.
  assert.equal(probe.busy(2001), true);
  assert.equal(probe.readBack(105, 2500), null);
  assert.equal(probe.busy(2501), true);
  // Shown back on 100: the next test can begin.
  assert.equal(probe.readBack(100, 2900), null);
  assert.equal(probe.busy(2901), false);
  // A simulator that never shows it back does not hold the next test up for ever: three seconds.
  assert.equal(probe.start(100, 'whole-degrees', 10_000), 105);
  assert.equal(probe.tick(10_000 + PROBE_WAIT_MS), 100);
  assert.equal(look(probe).state, 'not-taken');
  assert.equal(probe.busy(10_000 + 2 * PROBE_WAIT_MS - 1), true);
  assert.equal(probe.busy(10_000 + 2 * PROBE_WAIT_MS), false);
  // A test that was given up is the same: the bug is on its way back.
  assert.equal(probe.start(200, 'whole-degrees', 30_000), 205);
  assert.equal(probe.cancel(30_400), 200);
  assert.equal(probe.busy(30_401), true);
  assert.equal(probe.readBack(200, 30_900), null);
  assert.equal(probe.busy(30_901), false);
  // Another aircraft, another way to the bug: nothing of the last test holds.
  assert.equal(probe.start(300, 'whole-degrees', 40_000), 305);
  assert.equal(probe.cancel(40_100), 300);
  probe.reset();
  assert.equal(probe.busy(40_101), false);
});

// ------------------------------------------------------------ in the unit

test('the unit tries the heading bug: five degrees and back, with what came of it for the steering panel', () => {
  const c = parked();
  const before = c.model.headingBugMag;
  assert.equal(c.cdu.system.steeringPanel().test.state, 'idle');
  assert.equal(c.cdu.probeBug(), null);
  assert.equal(c.flight.commands.length, 1);
  assert.ok(Math.abs(turnAngle(before, c.flight.commands[0]?.bug ?? 0) - 5) < 0.06, `the bug was put on ${c.flight.commands[0]?.bug}, five degrees on from ${before}`);
  assert.equal(c.cdu.system.steeringPanel().test.state, 'running');
  assert.equal(c.cdu.probeBug(), null, 'asked again while it runs: the one test goes on');
  assert.equal(c.flight.commands.length, 1);

  // The built-in aircraft shows its bug at once, and the bug stays away for the second all the same.
  c.flight.fly(0.5);
  assert.equal(c.cdu.system.steeringPanel().test.state, 'running');
  assert.equal(c.flight.commands.length, 1, 'the bug is still away');
  assert.ok(Math.abs(turnAngle(before, c.model.headingBugMag) - 5) < 0.06);
  c.flight.fly(0.7);
  const test = c.cdu.system.steeringPanel().test;
  assert.equal(test.state, 'taken');
  assert.ok(test.tookMs !== null && test.tookMs <= 200, `the built-in aircraft shows its bug at once: ${test.tookMs} ms`);
  assert.deepEqual(c.flight.commands.map((command) => command.bug), [test.toMag, test.fromMag], 'there and back');
  assert.equal(c.model.headingBugMag, before, 'the bug is where the pilot had it');
  assert.equal(c.cdu.system.coupling.state, 'off', 'and the unit does not steer for having tried');
  assert.equal(has(c.cdu, 'STRG DISENGAGED'), false);
  c.flight.fly(10);
  assert.equal(c.flight.commands.length, 2, 'nothing more comes of it');

  // A bug in whole degrees.
  const whole = parked({ loop: { bug: 'whole-degrees' } });
  whole.model.setHeadingBug(77);
  whole.flight.fly(0.2);
  assert.equal(whole.cdu.probeBug(), null);
  whole.flight.fly(1.2);
  assert.deepEqual(whole.flight.commands.map((command) => command.bug), [82, 77]);
  assert.equal(whole.cdu.system.steeringPanel().test.state, 'taken');
});

test('an aircraft that does not take the bug: the test says so after three seconds, and the simulator\'s word is shown', () => {
  const c = parked();
  const before = c.model.headingBugMag;
  // What the unit asks for goes nowhere: an aircraft whose own panel overrules the simulator's bug.
  const asked: number[] = [];
  c.cdu.onHeadingBug((bug) => asked.push(bug));
  assert.equal(c.cdu.probeBug(), null);
  c.flight.fly(2.9);
  assert.equal(c.cdu.system.steeringPanel().test.state, 'running');
  c.flight.fly(0.2);
  const test = c.cdu.system.steeringPanel().test;
  assert.equal(test.state, 'not-taken');
  assert.equal(test.shownMag, before, 'the bug is where it was');
  assert.equal(test.tookMs, null);
  assert.deepEqual(asked, [test.toMag, test.fromMag], 'and the unit asks for it to be put back, in case the first command arrives late after all');
  assert.equal(c.cdu.system.coupling.state, 'off');
});

test('when the bug cannot be tried, the unit says why, and moves nothing', () => {
  // No link at all, and a link that cannot set the bug.
  const { cdu } = poweredUnit();
  assert.equal(cdu.probeBug(), 'no-bug');
  cdu.simAttach({ kind: 'replay', label: 'RECORDING' });
  cdu.simStatus(LIVE);
  assert.equal(cdu.probeBug(), 'no-bug');

  const c = parked();
  // Nothing heard of the aircraft.
  c.cdu.simStatus({ ...LIVE, state: 'stale' });
  assert.equal(c.cdu.probeBug(), 'not-live');
  c.cdu.simStatus(LIVE);
  c.flight.fly(0.2);
  // A simulator that is paused may not take a command until it runs again: the test would say "not taken" of an aircraft that takes it.
  c.model.paused = true;
  c.flight.fly(0.2);
  assert.equal(c.cdu.probeBug(), 'paused');
  c.model.paused = false;
  c.flight.fly(0.2);
  // The unit steers, or waits to: it is stopped first.
  c.cdu.setSteering(true);
  c.flight.fly(1);
  assert.equal(c.cdu.system.coupling.state, 'active');
  const commands = c.flight.commands.length;
  assert.equal(c.cdu.probeBug(), 'steering');
  assert.equal(c.flight.commands.length, commands);
  assert.equal(c.cdu.system.steeringPanel().test.state, 'idle');
  c.cdu.setSteering(false);
  assert.equal(c.cdu.probeBug(), null, 'and once it is stopped the bug can be tried');
});

test('a simulator that does not say where the bug is: there is nothing to test with', () => {
  // It says nothing of the bug although it should.
  const silent = parked({ loop: { tamperSlow: (state) => ({ ...state, autopilot: { ...state.autopilot, headingBugMag: null } }) } });
  silent.flight.fly(1);
  assert.equal(silent.cdu.probeBug(), null);
  assert.equal(silent.cdu.system.steeringPanel().test.state, 'not-shown');
  assert.equal(silent.flight.commands.length, 0);
  // Or the aircraft's profile says that it does not show its bug: the same, whatever is read meanwhile.
  const blind = parked();
  blind.cdu.simBug('fractional', false);
  blind.flight.fly(1);
  assert.equal(blind.cdu.system.steeringPanel().bugShown, false);
  assert.equal(blind.cdu.probeBug(), null);
  assert.equal(blind.cdu.system.steeringPanel().test.state, 'not-shown');
  assert.equal(blind.flight.commands.length, 0);
});

test('a test that is under way is given up when the unit begins to steer, and when the simulator is lost', () => {
  const c = parked({ offNm: 1 });
  const asked: number[] = [];
  c.cdu.onHeadingBug((heading) => asked.push(heading));
  const before = c.model.headingBugMag;
  assert.equal(c.cdu.probeBug(), null);
  c.flight.fly(1);
  assert.equal(c.cdu.system.steeringPanel().test.state, 'running');
  assert.equal(asked.length, 1);
  assert.equal(c.cdu.setSteering(true), true);
  assert.equal(c.cdu.system.steeringPanel().test.state, 'idle', 'the bug is the steering\'s now');
  // And the bug is asked back where the pilot had it, before the steering gives its first command.
  assert.equal(asked.length, 2);
  assert.ok(Math.abs(turnAngle(before, asked[1] ?? 0)) < 0.06, `put back on ${asked[1]}, where it was (${before})`);
  c.flight.fly(5);
  assert.equal(c.cdu.system.steeringPanel().test.state, 'idle');

  // A unit that only waits to steer (no leg) leaves the bug as it found it.
  const waiting = poweredUnit().cdu;
  const heard: number[] = [];
  waiting.onHeadingBug((heading) => heard.push(heading));
  waiting.simAttach({ kind: 'internal', label: 'DEMO FLIGHT', headingBug: 'fractional' });
  waiting.simStatus(LIVE);
  waiting.simOwnship(c.model.sample());
  waiting.simSlow({ ...EMPTY_SLOW_STATE, autopilot: { engaged: true, headingMode: true, headingBugMag: 200, bankLimitDeg: null } });
  assert.equal(waiting.probeBug(), null);
  assert.deepEqual(heard, [205]);
  assert.equal(waiting.setSteering(true), true);
  assert.equal(waiting.system.coupling.state, 'armed');
  assert.deepEqual(heard, [205, 200], 'the bug goes back, and the unit gives no command of its own');
  assert.equal(waiting.setSteering(true), true);
  assert.deepEqual(heard, [205, 200], 'once');

  // With the simulator gone nothing can be put back: no command would reach it.
  const lost = parked();
  const sent: number[] = [];
  lost.cdu.onHeadingBug((heading) => sent.push(heading));
  assert.equal(lost.cdu.probeBug(), null);
  lost.flight.fly(1);
  lost.cdu.simStatus({ ...LIVE, state: 'stale' });
  lost.flight.silence(0.2);
  assert.equal(lost.cdu.system.steeringPanel().test.state, 'idle', 'nothing can be seen of the bug: no verdict');
  lost.flight.silence(5);
  assert.equal(lost.cdu.system.steeringPanel().test.state, 'idle');
  assert.equal(sent.length, 1, 'and nothing was asked of a simulator that is not there');
});

test('the unit is switched off while it tries the bug: the bug is put back as it goes dark, and a dark unit writes nothing', () => {
  const c = parked();
  const before = c.model.headingBugMag;
  // ON is held, and half a second before the unit goes dark the bug is tried: the test is under way when it does.
  c.cdu.keyDown('ON');
  c.flight.fly((POWER_OFF_HOLD_MS - 500) / 1000);
  assert.equal(c.cdu.snapshot().power, 'on');
  assert.equal(c.cdu.probeBug(), null);
  assert.equal(c.flight.commands.length, 1);
  c.flight.fly(0.7);
  c.cdu.keyUp('ON');
  assert.notEqual(c.cdu.snapshot().power, 'on');
  assert.equal(c.flight.commands.length, 2, 'put back as the unit went dark, not when the test would have ended');
  assert.equal(c.cdu.system.steeringPanel().test.state, 'idle', 'no verdict');
  c.flight.fly(0.5);
  assert.equal(c.model.headingBugMag, before, 'the bug is where the pilot had it');
  c.flight.fly(10);
  assert.equal(c.flight.commands.length, 2, 'nothing more is written by a unit that is off');
  assert.equal(c.cdu.probeBug(), 'unit-off');
});

test('the bug is tried twice in a row: the second test waits until the simulator has shown the bug back from the first', () => {
  // A simulator that says where its bug is once a second, as MSFS does: for up to a second after the first test it
  // still shows the five degrees of that test.
  const c = parked();
  const before = c.model.headingBugMag;
  assert.equal(c.cdu.probeBug(), null);
  assert.equal(c.flight.flyUntil(() => c.cdu.system.steeringPanel().test.state === 'taken', 5), true);
  assert.equal(c.flight.commands.length, 2);
  const shown = c.cdu.system.sim.slow?.autopilot.headingBugMag ?? null;
  if (shown !== null && Math.abs(turnAngle(before, shown)) > 1) {
    // Still the first test's place. Asked for now, a test would go five degrees on from there and come back to there.
    assert.equal(c.cdu.probeBug(), null);
    assert.equal(c.flight.commands.length, 2, 'the unit waits');
  }
  c.flight.fly(1.5);
  assert.equal(c.cdu.probeBug(), null);
  assert.equal(c.flight.commands.length, 3, 'shown back: the bug is tried again');
  assert.ok(Math.abs(turnAngle(before, c.flight.commands[2]?.bug ?? 0) - 5) < 0.06, 'five degrees from where the pilot has it, not ten');
  c.flight.fly(3);
  assert.equal(c.model.headingBugMag, before);
});

test('whoever shows the unit is told when a test of the bug begins, moves on and ends, and not otherwise', () => {
  // The unit says "changed" to whoever draws its pages and its panel. A test that says so when nothing happened would have
  // every display drawn again with every tick; one that does not say so when it ends would leave the panel on "Trying".
  let t = 9_000_000;
  const cdu = new Cdu({ selfTestMs: 0, now: () => t });
  cdu.tick();
  assert.equal(cdu.snapshot().power, 'on');
  const heard: number[] = [];
  cdu.onHeadingBug((heading) => heard.push(heading));
  cdu.simAttach({ kind: 'internal', label: 'DEMO FLIGHT', headingBug: 'whole-degrees' });
  cdu.simStatus(LIVE);
  const sample = parked().model.sample();
  const slow = (bug: number): boolean => cdu.simSlow({ ...EMPTY_SLOW_STATE, autopilot: { engaged: true, headingMode: true, headingBugMag: bug, bankLimitDeg: null } });
  assert.equal(cdu.simOwnship(sample), true);
  assert.equal(slow(200), true, 'a slow state that is taken in says so');
  const system = cdu.system;
  assert.equal(system.tickProbe(), false, 'no test: nothing changes');
  assert.equal(system.endProbe(), false, 'and there is none to end');
  assert.equal(cdu.endBugTest(), false);

  assert.equal(cdu.probeBug(), null);
  assert.deepEqual(heard, [205]);
  assert.equal(system.tickProbe(), false, 'under way, and nothing has happened');
  t += 400;
  cdu.simOwnship(sample);
  slow(205);
  assert.equal(system.tickProbe(), false, 'seen there; the bug stays for the second');
  t += 700;
  cdu.simOwnship(sample);
  assert.equal(system.tickProbe(), true, 'the second is over: the bug is put back, and the test has its verdict');
  assert.deepEqual(heard, [205, 200]);
  assert.equal(system.steeringPanel().test.state, 'taken');
  assert.equal(system.tickProbe(), false, 'once');

  // A test that the simulator is lost under: given up, and said.
  slow(200);
  assert.equal(cdu.probeBug(), null);
  assert.equal(system.steeringPanel().test.state, 'running');
  cdu.simStatus({ ...LIVE, state: 'stale' });
  assert.equal(system.tickProbe(), true);
  assert.equal(system.steeringPanel().test.state, 'idle');
  assert.equal(system.tickProbe(), false);
  // And one that is ended by whoever is about to change the way to the bug.
  cdu.simStatus(LIVE);
  cdu.simOwnship(sample);
  slow(200);
  t += 4000;
  cdu.simOwnship(sample);
  slow(200);
  assert.equal(cdu.probeBug(), null);
  assert.equal(cdu.endBugTest(), true);
  assert.deepEqual(heard.slice(-2), [205, 200]);
  assert.equal(cdu.endBugTest(), false);
});

test('what a test came to is forgotten with the aircraft: another link, another way to the bug, another profile', () => {
  const tried = (): ReturnType<typeof corner> => {
    const c = parked();
    assert.equal(c.cdu.probeBug(), null);
    c.flight.fly(1.2);
    assert.equal(c.cdu.system.steeringPanel().test.state, 'taken');
    return c;
  };
  const other = tried();
  other.cdu.simAttach({ kind: 'internal', label: 'DEMO FLIGHT', headingBug: 'fractional' });
  assert.equal(other.cdu.system.steeringPanel().test.state, 'idle');
  const finer = tried();
  finer.cdu.simBug('whole-degrees');
  assert.equal(finer.cdu.system.steeringPanel().test.state, 'idle');
  const profiled = tried();
  profiled.cdu.simAircraft({ turns: null });
  assert.equal(profiled.cdu.system.steeringPanel().test.state, 'idle');
  // Told again what it knows already of the bug, the unit forgets nothing.
  const same = tried();
  same.cdu.simBug('fractional', true);
  assert.equal(same.cdu.system.steeringPanel().test.state, 'taken');
});

// ------------------------------------------ an aircraft that does not listen

test('an aircraft that does not take the bug while the unit steers: the unit lets go, says STRG DISENGAGED, and says that it was not the pilot', () => {
  const c = parked({ offNm: 1 });
  const bug = c.model.headingBugMag;
  const asked: number[] = [];
  c.cdu.onHeadingBug((heading) => asked.push(heading));
  assert.equal(c.cdu.setSteering(true), true);
  c.flight.fly(1);
  assert.equal(c.cdu.system.coupling.state, 'active');
  assert.ok(asked.length >= 1);
  // The heading wanted goes on changing as the aircraft drifts on, so the unit goes on asking; the simulator shows the old bug.
  const letGo = c.flight.flyUntil(() => c.cdu.system.coupling.state === 'off', 30);
  assert.equal(letGo, true, 'the unit lets go');
  assert.equal(c.model.headingBugMag, bug);
  const panel = c.cdu.system.steeringPanel();
  assert.equal(panel.disengaged, 'bug-not-taken');
  assert.equal(has(c.cdu, 'STRG DISENGAGED'), true);
  assert.equal(c.cdu.getScreen().msgLamp, 'flash');
  const then = asked.length;
  c.flight.fly(20);
  assert.equal(asked.length, then, 'and asks for nothing more');
  // The pilot has it steer again: the message goes, and the unit tries again.
  assert.equal(c.cdu.setSteering(true), true);
  assert.equal(c.cdu.system.steeringPanel().disengaged, null);
  assert.equal(has(c.cdu, 'STRG DISENGAGED'), false);
});

test('an aircraft that does not show its bug is steered without the watch on the pilot\'s hand', () => {
  const c = parked({ offNm: 1, loop: { tamperSlow: (state) => ({ ...state, autopilot: { ...state.autopilot, headingBugMag: null } }) } });
  c.cdu.simBug('fractional', false);
  c.flight.fly(0.2);
  assert.equal(c.cdu.setSteering(true), true);
  c.flight.fly(240);
  assert.equal(c.cdu.system.coupling.state, 'active', 'the simulator says nothing of the bug, as the profile said it would');
  assert.ok(Math.abs(c.crossTrack()) < 0.05, 'and the aircraft is brought onto the leg');
  // The same simulator, with a profile that says the bug is shown: the unit lets go, for it sees nothing of what it set.
  const expected = parked({ offNm: 1, loop: { tamperSlow: (state) => ({ ...state, autopilot: { ...state.autopilot, headingBugMag: null } }) } });
  assert.equal(expected.cdu.setSteering(true), true);
  expected.flight.fly((BUG_GRACE_MS + BUG_TAKEN_MS) / 1000 + 1.5);
  assert.equal(expected.cdu.system.coupling.state, 'off');
  assert.equal(expected.cdu.system.steeringPanel().disengaged, 'bug-not-taken');
});

// ---------------------------------------------- the way to the bug changes

test('the host says that the way to the bug has changed: the unit does not steer until the pilot says so again', () => {
  const c = parked({ offNm: 1 });
  assert.equal(c.cdu.setSteering(true), true);
  c.flight.fly(5);
  assert.equal(c.cdu.system.coupling.state, 'active');

  // Told what it knows already: nothing changes, and the unit steers on.
  c.cdu.simBug('fractional');
  c.cdu.simBug('fractional', true);
  assert.equal(c.cdu.system.coupling.state, 'active');
  // Whole degrees now: another way to the bug.
  const commands = c.flight.commands.length;
  c.cdu.simBug('whole-degrees');
  assert.equal(c.cdu.system.coupling.state, 'off');
  assert.equal(c.cdu.system.steeringPanel().bug, 'whole-degrees');
  assert.equal(c.cdu.system.steeringPanel().disengaged, null, 'it was told to stop, as far as the messages go: nothing is said');
  assert.equal(has(c.cdu, 'STRG DISENGAGED'), false);
  c.flight.fly(5);
  assert.equal(c.flight.commands.length, commands);
  assert.equal(c.cdu.setSteering(true), true);
  c.flight.fly(2);
  assert.ok(Number.isInteger(c.flight.commands.at(-1)?.bug), `in whole degrees now: ${c.flight.commands.at(-1)?.bug}`);

  // The link finds that it cannot set the bug of this aircraft after all.
  c.cdu.simBug('none');
  assert.equal(c.cdu.system.coupling.state, 'off');
  assert.equal(c.cdu.system.steeringPanel().bug, 'none');
  assert.equal(c.cdu.setSteering(true), false);
  assert.equal(c.cdu.probeBug(), 'no-bug');
  // And that the simulator does not show where the bug is, for a bug that is set as finely as before.
  c.cdu.simBug('whole-degrees');
  assert.equal(c.cdu.setSteering(true), true);
  c.flight.fly(2);
  c.cdu.simBug('whole-degrees', false);
  assert.equal(c.cdu.system.coupling.state, 'off', 'the watch on the pilot\'s hand is gone: the pilot is to say that the unit may steer without it');
  assert.equal(c.cdu.system.steeringPanel().bugShown, false);
});

test('the aircraft\'s profile says how it turns: the unit reckons with that, and with what the aircraft then shows', () => {
  const c = parked({ offNm: 1 });
  assert.equal(c.cdu.setSteering(true), true);
  c.flight.fly(5);
  assert.equal(c.cdu.system.steeringPanel().turnsFrom, 'usual');
  assert.equal(c.cdu.system.tracker.turnProfile, DEFAULT_TURN_PROFILE);

  const turns = { bankLimitDeg: 30, turnRateLimit: 0, rollRateDegPerSec: 8, bankPerDegree: 2 };
  c.cdu.simAircraft({ turns });
  assert.deepEqual(c.cdu.system.tracker.turnProfile, turns);
  assert.notEqual(c.cdu.system.tracker.turnProfile, turns, 'a copy: what the unit learns later does not change the profile');
  const panel = c.cdu.system.steeringPanel();
  assert.equal(panel.turnsFrom, 'profile');
  assert.equal(panel.turnBankDeg, 30, 'with no limit on the rate of turn, the bank limit is the bank');
  assert.equal(c.cdu.system.coupling.state, 'off', 'another profile is another aircraft: not steered until the pilot says so');
  assert.equal(has(c.cdu, 'STRG DISENGAGED'), false);

  // A profile that says nothing of the turns: the usual figures. And no profile at all.
  c.cdu.simAircraft({ turns: null });
  assert.equal(c.cdu.system.tracker.turnProfile, DEFAULT_TURN_PROFILE);
  assert.equal(c.cdu.system.steeringPanel().turnsFrom, 'usual');
  c.cdu.simAircraft({ turns });
  c.cdu.simAircraft(null);
  assert.equal(c.cdu.system.tracker.turnProfile, DEFAULT_TURN_PROFILE);
  assert.equal(c.cdu.system.steeringPanel().bug, 'fractional', 'the way to the bug is the link\'s to say, not the profile\'s');
});

test('what the aircraft shows in its turns corrects the profile\'s figures, and another profile begins anew', () => {
  // The profile says 25 degrees of bank and no limit on the rate of turn; the aircraft holds 15.
  const c = corner({ tasKt: 250, turnDeg: 90, model: { bankLimitDeg: 15, turnRateLimit: 0 }, steer: false });
  c.cdu.simAircraft({ turns: { bankLimitDeg: 25, turnRateLimit: 0, rollRateDegPerSec: 5, bankPerDegree: 1.5 } });
  assert.equal(c.cdu.setSteering(true), true);
  const learned = c.flight.flyUntil(() => c.cdu.system.steeringPanel().turnsFrom === 'aircraft', 600);
  assert.equal(learned, true, 'the aircraft showed its bank in the turn');
  assert.ok(Math.abs(c.cdu.system.tracker.turnProfile.bankLimitDeg - 15) < 0.3, `learned ${c.cdu.system.tracker.turnProfile.bankLimitDeg.toFixed(2)} degrees`);
  c.cdu.simAircraft({ turns: { bankLimitDeg: 20, turnRateLimit: 3, rollRateDegPerSec: 5, bankPerDegree: 1.5 } });
  assert.equal(c.cdu.system.tracker.turnProfile.bankLimitDeg, 20);
  assert.equal(c.cdu.system.steeringPanel().turnsFrom, 'profile');
});
