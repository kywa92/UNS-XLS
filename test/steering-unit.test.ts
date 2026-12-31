/**
 * The steering as the unit has it: when it moves the heading bug and when it does not, what it says on
 * SYSTEM MESSAGES, what the page beside the display is told, and how the host passes it on to a link.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Cdu } from '../src/core/cdu/cdu.ts';
import { POWER_OFF_HOLD_MS } from '../src/core/cdu/cdu.ts';
import { parseDisplayMessage, PROTOCOL_VERSION } from '../src/core/display-protocol.ts';
import { planWaypoint } from '../src/core/fpl/plans.ts';
import { advance, bearingTrue, turnAngle, wrap360 } from '../src/core/geo/course.ts';
import { DEFAULT_TURN_PROFILE } from '../src/core/guidance/turn.ts';
import { OWNSHIP_MAX_AGE_MS } from '../src/core/sim/feed.ts';
import { FlightModel } from '../src/core/sim/flight-model.ts';
import type { SimPanelState } from '../src/core/sim/panel.ts';
import type { HeadingBugTarget, LinkCapabilities, LinkStatus } from '../src/core/sim/types.ts';
import { InternalLink } from '../src/host/simlink/internal.ts';
import { SimLinkManager } from '../src/host/simlink/manager.ts';
import type { DisplayChannel } from '../src/host/unit-host.ts';
import { UnitHost } from '../src/host/unit-host.ts';
import type { Corner } from './support/corner.ts';
import { corner, crabbedHeading, fix, MEET } from './support/corner.ts';
import { HandLink } from './support/hand-link.ts';
import { line, poweredUnit, press, screenText } from './support/unit.ts';

const LIVE: LinkStatus = { state: 'live', detail: '', simulator: 'built-in model', address: null };

/** SYSTEM MESSAGES as the unit has them, in order: `*` in front of what the page has not shown yet. */
function messages(cdu: Cdu): string {
  return cdu.system.listMessages().map((message) => `${message.isNew ? '*' : ''}${message.text}`).join(', ');
}

function has(cdu: Cdu, text: string): boolean {
  return cdu.system.listMessages().some((message) => message.text === text);
}

/** An aircraft on a long leg in still air at 250 knots, steered or not. */
function cruising(options: Partial<Parameters<typeof corner>[0]> = {}): ReturnType<typeof corner> {
  return corner({ tasKt: 250, turnDeg: 20, firstNm: 200, beforeNm: 150, ...options });
}

// ------------------------------------------------------ never unless asked

test('the unit never moves the heading bug unless the pilot has said so, and works its heading out all the same', () => {
  const c = cruising({ steer: false, offNm: 1 });
  const bug = c.model.headingBugMag;
  c.flight.fly(120);
  assert.equal(c.flight.commands.length, 0, 'not one command in two minutes');
  assert.equal(c.model.headingBugMag, bug);
  assert.ok(Math.abs(c.crossTrack() - 1) < 0.01, 'the aircraft flies on beside the leg, a mile off');
  const panel = c.cdu.system.steeringPanel();
  assert.equal(panel.state, 'off');
  assert.equal(panel.bug, 'fractional');
  assert.equal(panel.fault, null);
  assert.equal(panel.bugMag, null);
  // A mile to the right of a leg that leads 040 true, 030 on the compass: the heading wanted is to the left of that.
  assert.ok(panel.headingMag !== null && turnAngle(30, panel.headingMag) < -20 && turnAngle(30, panel.headingMag) > -30, `the heading wanted is ${panel.headingMag?.toFixed(1)}`);
  assert.equal(has(c.cdu, 'STRG INVALID'), false, 'the unit does work a heading out');

  assert.equal(c.cdu.setSteering(true), true);
  c.flight.fly(240);
  assert.ok(c.flight.commands.length > 10);
  assert.ok(Math.abs(c.crossTrack()) < 0.05, 'and once asked, it brings the aircraft onto the leg');
  assert.equal(c.cdu.setSteering(false), true);
  const then = c.flight.commands.length;
  c.cdu.system.directTo(planWaypoint(fix('ZZZ', advance(c.model.position, 180, 40))));
  c.flight.fly(60);
  assert.equal(c.flight.commands.length, then, 'told to stop, it stops: not a command more, wherever the leg now leads');
  assert.equal(c.cdu.system.coupling.state, 'off');
});

test('a connection that cannot set the heading bug: the unit cannot steer through it, and says so to the page', () => {
  const c = cruising({ steer: false });
  // The same aircraft through a link to a real simulator that only reads.
  c.cdu.simAttach({ kind: 'xplane', label: 'X-PLANE UDP' });
  c.cdu.simStatus(LIVE);
  c.cdu.simOwnship(c.model.sample());
  assert.equal(c.cdu.setSteering(true), false);
  const panel = c.cdu.system.steeringPanel();
  assert.equal(panel.bug, 'none');
  assert.equal(panel.state, 'off');
  for (const headingBug of ['none', undefined] as const) {
    c.cdu.simAttach({ kind: 'xplane', label: 'X-PLANE UDP', ...(headingBug ? { headingBug } : {}) });
    assert.equal(c.cdu.setSteering(true), false);
    assert.equal(c.cdu.system.steeringPanel().bug, 'none');
  }
  c.cdu.simAttach({ kind: 'msfs', label: 'MSFS', headingBug: 'whole-degrees' });
  assert.equal(c.cdu.system.steeringPanel().bug, 'whole-degrees');
  assert.equal(c.cdu.setSteering(true), true);
  c.cdu.simAttach(null);
  assert.equal(c.cdu.setSteering(true), false, 'and with no connection at all');
});

// ----------------------------------------------------------- STRG INVALID

test('STRG INVALID stands on SYSTEM MESSAGES for as long as the unit works out no heading, and never lights the lamp', () => {
  // On the ground at the start of the leg, the leg made, and the pilot has asked the unit to steer.
  const c = cruising({ model: { onGround: true } });
  c.flight.fly(0.1);
  assert.equal(messages(c.cdu), '*ENTRY REQUIRED, *STRG INVALID', 'on the ground');
  const strg = c.cdu.system.listMessages().find((message) => message.text === 'STRG INVALID');
  assert.deepEqual({ kind: strg?.kind, lamp: strg?.lamp, color: strg?.color }, { kind: 'advisory', lamp: false, color: 'yellow' });
  assert.equal(c.cdu.system.coupling.state, 'armed', 'asked to steer, and waiting');
  assert.equal(c.cdu.system.steeringPanel().fault, 'not-flying');
  c.flight.fly(5);
  assert.equal(c.flight.commands.length, 0, 'nothing is moved on the ground');

  // It takes off: there is a heading, the message goes, and the unit steers.
  c.model.onGround = false;
  c.flight.fly(1);
  assert.equal(has(c.cdu, 'STRG INVALID'), false);
  assert.equal(c.cdu.system.coupling.state, 'active');
  assert.ok(c.flight.commands.length >= 1);

  // The page shows it like any other line: in yellow, with the star of a new message when it comes back.
  c.model.onGround = true;
  c.flight.fly(1);
  assert.equal(c.cdu.system.coupling.state, 'armed');
  press(c.cdu, 'MSG');
  const shown = screenText(c.cdu);
  assert.equal(shown[0], ' SYSTEM MESSAGES   1/2  ');
  assert.ok(shown.includes('*STRG INVALID           '), shown.join('|'));
  press(c.cdu, 'NAV', 'MSG');
  assert.ok(screenText(c.cdu).includes('STRG INVALID            '), `seen once, it stands without the star: ${screenText(c.cdu).join('|')}`);
});

test('STRG INVALID: no word of the aircraft, no leg, and too far from the leg', () => {
  const c = cruising({ steer: false });
  assert.equal(has(c.cdu, 'STRG INVALID'), true, 'until the first sample after the leg was made');
  c.flight.fly(0.1);
  assert.equal(has(c.cdu, 'STRG INVALID'), false);
  // More than 125 nautical miles from the leg.
  c.cdu.simOwnship({ ...c.model.sample(), ...advance(c.model.position, 130, 126) });
  assert.equal(c.cdu.system.steeringPanel().fault, 'cross-track');
  assert.equal(has(c.cdu, 'STRG INVALID'), true);
  c.cdu.simOwnship({ ...c.model.sample(), ...advance(c.model.position, 130, 124) });
  assert.equal(has(c.cdu, 'STRG INVALID'), false);

  // The link is lost: NO NAV, and under it what follows from it.
  c.cdu.simStatus({ ...LIVE, state: 'stale', detail: 'no data for 3 s' });
  assert.ok(messages(c.cdu).endsWith('*NO NAV, *STRG INVALID'), messages(c.cdu));
  assert.equal(c.cdu.system.steeringPanel().fault, 'no-nav');
  c.cdu.simStatus(LIVE);
  c.cdu.simOwnship(c.model.sample());
  assert.equal(has(c.cdu, 'STRG INVALID'), false);

  // The active plan is erased on the ground... in the air the leg is kept, so: a unit switched on anew has no leg.
  c.cdu.keyDown('ON');
  c.cdu.keyHeld('ON');
  for (let i = 0; i < 40; i++) c.flight.fly(0.1);
  c.cdu.keyUp('ON');
  assert.equal(c.cdu.snapshot().power !== 'on', true, 'switched off');
  c.flight.fly(3);
  press(c.cdu, 'ON');
  c.flight.fly(2);
  assert.equal(c.cdu.snapshot().power, 'on');
  assert.equal(c.cdu.system.tracker.leg, null);
  assert.equal(c.cdu.system.steeringPanel().fault, 'no-leg');
  assert.ok(messages(c.cdu).includes('STRG INVALID'), messages(c.cdu));
});

// ------------------------------------------------------- the pilot's hand

test('the pilot moves the heading bug: the unit lets go within two seconds, says STRG DISENGAGED, and does not take the bug back', () => {
  const c = cruising();
  c.flight.fly(30);
  assert.equal(c.cdu.system.coupling.state, 'active');
  press(c.cdu, 'MSG', 'NAV');
  // The unit of these flights was never initialized: ENTRY REQUIRED keeps the lamp lit, steadily.
  assert.equal(c.cdu.getScreen().msgLamp, 'on', 'every message has been seen');
  const before = c.flight.commands.length;

  // Twenty degrees to the right, by hand.
  const byHand = wrap360(c.model.headingBugMag + 20);
  c.model.setHeadingBug(byHand);
  c.flight.fly(2.5);
  assert.equal(c.cdu.system.coupling.state, 'off');
  assert.equal(c.cdu.system.coupling.disengaged, 'bug-moved');
  assert.equal(c.cdu.system.steeringPanel().disengaged, 'bug-moved');
  assert.equal(c.flight.commands.length, before, 'not one command since the pilot touched it');
  assert.equal(c.model.headingBugMag, byHand, 'the bug is where the pilot put it');
  assert.ok(messages(c.cdu).endsWith('*STRG DISENGAGED'), messages(c.cdu));
  assert.equal(c.cdu.getScreen().msgLamp, 'flash', 'and the MSG lamp flashes for it');

  // The aircraft follows the pilot's bug away from the leg, and the unit leaves it to.
  c.flight.fly(60);
  assert.equal(c.flight.commands.length, before);
  assert.ok(c.crossTrack() > 0.5, `${c.crossTrack().toFixed(2)} NM to the right of the leg by now`);

  // SYSTEM MESSAGES shows it once. Seen, it is gone, and the lamp is off.
  press(c.cdu, 'MSG');
  assert.ok(screenText(c.cdu).includes('*STRG DISENGAGED        '), screenText(c.cdu).join('|'));
  press(c.cdu, 'NAV');
  assert.equal(has(c.cdu, 'STRG DISENGAGED'), false);
  assert.equal(c.cdu.getScreen().msgLamp, 'on', 'no longer flashing');
  assert.equal(c.cdu.system.coupling.disengaged, 'bug-moved', 'what the page beside the display says of it stays until the pilot has the unit steer again');

  // The pilot has it steer again: back onto the leg.
  assert.equal(c.cdu.setSteering(true), true);
  assert.equal(c.cdu.system.coupling.disengaged, null);
  c.flight.fly(240);
  assert.equal(c.cdu.system.coupling.state, 'active');
  assert.ok(Math.abs(c.crossTrack()) < 0.05);
});

test('STRG DISENGAGED goes when the pilot has the unit steer again or stop, seen or not', () => {
  for (const again of [true, false]) {
    const c = cruising();
    c.flight.fly(30);
    c.model.setHeadingBug(wrap360(c.model.headingBugMag + 20));
    c.flight.fly(3);
    assert.equal(has(c.cdu, 'STRG DISENGAGED'), true);
    c.cdu.setSteering(again);
    assert.equal(has(c.cdu, 'STRG DISENGAGED'), false, again ? 'steer again' : 'stop');
    assert.equal(c.cdu.system.coupling.disengaged, null);
  }
  // A bug in whole degrees, moved by a single degree: that is the pilot's hand too.
  const c = cruising({ loop: { bug: 'whole-degrees' } });
  c.flight.fly(30);
  c.model.setHeadingBug(wrap360(c.model.headingBugMag + 1));
  c.flight.fly(3);
  assert.equal(c.cdu.system.coupling.state, 'off');
});

test('the pilot turns the bug back towards where it was before a turn, and leaves it there: it is the pilot\'s, also between two places the unit had it', () => {
  // At the new leg the unit put the bug on the new heading. Five seconds on, the pilot turns it 30 degrees back: a place
  // between where the unit had the bug before the turn and where it has it now. For as long as a command can be on its
  // way that could be the bug coming round. Five seconds after the command it cannot.
  const c = corner({ tasKt: 250, turnDeg: 90, beforeNm: 3.5, firstNm: 50 });
  c.flight.flyUntil(() => c.toIdent() === 'CCC', 60);
  c.flight.fly(5);
  assert.equal(c.cdu.system.coupling.state, 'active');
  const held = wrap360(c.model.headingBugMag - 30);
  c.model.setHeadingBug(held);
  const letGo = c.flight.flyUntil(() => c.cdu.system.coupling.state === 'off', 8);
  assert.equal(letGo, true, 'the unit lets go');
  assert.equal(c.cdu.system.steeringPanel().disengaged, 'bug-moved');
  c.flight.fly(5);
  assert.equal(c.model.headingBugMag, held, 'and the bug stays where the pilot put it');
});

// --------------------------------------------- pauses, links and the switch

test('in a pause the bug is left alone, and the flight goes on as it was', () => {
  const c = cruising({ offNm: 1 });
  c.flight.fly(5);
  const before = c.flight.commands.length;
  c.model.paused = true;
  c.flight.fly(30);
  assert.equal(c.flight.commands.length, before);
  assert.equal(c.cdu.system.coupling.state, 'active');
  c.model.paused = false;
  c.flight.fly(240);
  assert.ok(c.flight.commands.length > before);
  assert.ok(Math.abs(c.crossTrack()) < 0.05);
});

test('a link that is lost: the unit waits, and steers again when it is back; another link is another aircraft', () => {
  const c = cruising();
  c.flight.fly(10);
  // The link says that it has lost its simulator.
  c.cdu.simStatus({ ...LIVE, state: 'stale', detail: 'no data for 3 s' });
  assert.equal(c.cdu.system.coupling.state, 'armed');
  assert.equal(has(c.cdu, 'STRG INVALID'), true);
  const before = c.flight.commands.length;
  c.flight.fly(10);
  assert.equal(c.flight.commands.length, before, 'samples from a link that is not live are not steered by');
  c.cdu.simStatus(LIVE);
  c.flight.fly(1);
  assert.equal(c.cdu.system.coupling.state, 'active');
  assert.equal(has(c.cdu, 'STRG INVALID'), false);

  // A link that goes on calling itself live and sends nothing: the unit sees it by its own clock after three seconds.
  const silent = cruising();
  silent.flight.fly(10);
  silent.flight.silence(OWNSHIP_MAX_AGE_MS / 1000 - 0.2);
  assert.equal(silent.cdu.system.coupling.state, 'active', 'a little short of three seconds');
  silent.flight.silence(0.4);
  assert.equal(silent.cdu.system.sim.state, 'stale');
  assert.equal(silent.cdu.system.coupling.state, 'armed');
  assert.equal(has(silent.cdu, 'STRG INVALID'), true);
  silent.flight.fly(1);
  assert.equal(silent.cdu.system.coupling.state, 'active', 'heard of again');

  // Another link: off, whatever was asked of the one before.
  c.cdu.simAttach({ kind: 'internal', label: 'DEMO FLIGHT', headingBug: 'fractional' });
  c.cdu.simStatus(LIVE);
  assert.equal(c.cdu.system.coupling.state, 'off');
  const then = c.flight.commands.length;
  c.flight.fly(30);
  assert.equal(c.flight.commands.length, then, 'the new aircraft is not steered until the pilot says so');
});

test('a unit that is switched off does not steer, and one that is switched on again does not either until it is told to', () => {
  const c = cruising({ offNm: 1 });
  c.flight.fly(5);
  assert.equal(c.cdu.system.coupling.state, 'active');
  c.cdu.keyDown('ON');
  for (let held = 0; held <= POWER_OFF_HOLD_MS; held += 100) c.flight.fly(0.1);
  c.cdu.keyUp('ON');
  assert.notEqual(c.cdu.snapshot().power, 'on');
  assert.equal(c.cdu.system.coupling.state, 'off', 'it lets go as it goes dark');
  const before = c.flight.commands.length;
  c.flight.fly(30);
  assert.equal(c.flight.commands.length, before, 'dark, and not a command');
  // Dark, it is not to be had for steering or for trying the bug, whoever asks: the steering panel is told why.
  assert.equal(c.cdu.system.steeringPanel().unitOn, false);
  assert.equal(c.cdu.setSteering(true), false);
  assert.equal(c.cdu.probeBug(), 'unit-off');
  c.flight.fly(10);
  assert.equal(c.cdu.system.coupling.state, 'off');
  assert.equal(c.flight.commands.length, before);
  assert.equal(c.cdu.setSteering(false), true, 'told to stop, it has stopped');
  press(c.cdu, 'ON');
  // Nor during the self test.
  assert.equal(c.cdu.snapshot().power, 'selftest');
  assert.equal(c.cdu.system.steeringPanel().unitOn, false);
  assert.equal(c.cdu.setSteering(true), false);
  assert.equal(c.cdu.probeBug(), 'unit-off');
  c.flight.fly(5);
  assert.equal(c.cdu.snapshot().power, 'on');
  assert.equal(c.cdu.system.steeringPanel().unitOn, true);
  assert.equal(c.cdu.system.coupling.state, 'off');
  c.flight.fly(30);
  assert.equal(c.flight.commands.length, before);
  assert.equal(c.cdu.setSteering(true), true, 'switched on again, it steers when it is told to');
});

// ----------------------------------------------------- the page beside it

test('what the page beside the display is told of the steering', () => {
  // On a leg that leads 040 true in sixty knots from the right, ten degrees of easterly variation.
  const c = corner({ tasKt: 250, turnDeg: 20, firstNm: 200, beforeNm: 150, windFromTrue: 130, windKt: 60 });
  c.flight.fly(60);
  const panel = c.cdu.system.steeringPanel();
  const course = bearingTrue(c.model.position, MEET);
  const holds = crabbedHeading(course, 250, 130, 60);
  assert.equal(panel.bug, 'fractional');
  assert.equal(panel.state, 'active');
  assert.equal(panel.fault, null);
  assert.equal(panel.disengaged, null);
  assert.equal(panel.mode, 'track');
  assert.equal(panel.held, true);
  assert.ok(Math.abs(turnAngle(wrap360(holds - 10), panel.headingMag ?? 0)) < 0.2, `heading wanted ${panel.headingMag?.toFixed(1)}, and ${wrap360(holds - 10).toFixed(1)} holds the leg`);
  assert.ok(Math.abs(turnAngle(wrap360(course - 10), panel.trackMag ?? 0)) < 0.2, `track wanted ${panel.trackMag?.toFixed(1)}`);
  assert.ok(Math.abs(turnAngle(panel.headingMag ?? 0, panel.bugMag ?? 180)) <= 0.1, 'the bug stands on the heading wanted, to the tenth of a degree');
  assert.equal(panel.bugMag, c.model.headingBugMag);
  assert.ok(Math.abs(panel.crossTrackNm ?? 1) < 0.01);
  assert.ok(Math.abs((panel.windFromTrue ?? 0) - 130) < 0.5 && Math.abs((panel.windKt ?? 0) - 60) < 0.5, `wind ${panel.windFromTrue?.toFixed(0)}/${panel.windKt?.toFixed(0)}`);
  assert.equal(panel.tasKt, 250);
  assert.equal(panel.turnBankDeg, 25);
  assert.equal(panel.turnsFrom, 'usual');
  assert.equal(panel.bugShown, true);
  assert.equal(panel.unitOn, true);
  assert.deepEqual(panel.test, { state: 'idle', fromMag: null, toMag: null, shownMag: null, tookMs: null });
  assert.ok(Math.abs(panel.trimDeg) < 0.05, `the aircraft settles on its bug: ${panel.trimDeg.toFixed(3)} degrees beside it`);

  // Turning onto a leg flown direct.
  c.cdu.system.directTo(planWaypoint(fix('ZZZ', advance(c.model.position, 180, 40))));
  c.flight.fly(5);
  assert.equal(c.cdu.system.steeringPanel().mode, 'join');
  // With no heading: nothing of it, and why.
  c.cdu.simStatus({ ...LIVE, state: 'stale' });
  const lost = c.cdu.system.steeringPanel();
  assert.deepEqual(
    { state: lost.state, fault: lost.fault, mode: lost.mode, headingMag: lost.headingMag, trackMag: lost.trackMag, bugMag: lost.bugMag, crossTrackNm: lost.crossTrackNm, held: lost.held },
    { state: 'armed', fault: 'no-nav', mode: null, headingMag: null, trackMag: null, bugMag: null, crossTrackNm: null, held: true },
  );

  // A unit that was never told where it is, with a leg made all the same: the page is told that there is nothing, not shown a fault of the unit's.
  const { cdu } = poweredUnit();
  cdu.system.plans.replace('active', [fix('AAA', advance(MEET, 220, 50)), fix('BBB', MEET)].map(planWaypoint));
  cdu.system.flyLeg(planWaypoint(fix('AAA', advance(MEET, 220, 50))), planWaypoint(fix('BBB', MEET)));
  assert.equal(cdu.system.position, null);
  const nowhere = cdu.system.steeringPanel();
  assert.deepEqual({ fault: nowhere.fault, crossTrackNm: nowhere.crossTrackNm, bug: nowhere.bug, held: nowhere.held }, { fault: 'no-nav', crossTrackNm: null, bug: 'none', held: true });
});

test('nothing is learned of an aircraft whose own autopilot does not fly it in heading mode; of one that does not say so, only what its turns show', () => {
  // The aircraft banks fifteen degrees and settles five degrees beside its bug, and the unit steers it round a right angle.
  for (const [what, autopilot, bank] of [
    ['heading mode off', { engaged: true, headingMode: false }, 25],
    ['the autopilot off', { engaged: false, headingMode: true }, 25],
    ['the autopilot off, and nothing said of the mode', { engaged: false, headingMode: null }, 25],
    ['nothing said of the mode', { engaged: true, headingMode: null }, 15],
    ['nothing said of the autopilot', { engaged: null, headingMode: true }, 15],
    ['nothing said at all', { engaged: null, headingMode: null }, 15],
  ] as const) {
    const c = corner({
      tasKt: 250, turnDeg: 90, beforeNm: 30, firstNm: 60, model: { bankLimitDeg: 15, bugOffsetDeg: 5 },
      loop: { tamperSlow: (state) => ({ ...state, autopilot: { ...state.autopilot, ...autopilot } }) },
    });
    c.flight.flyUntil(() => c.toIdent() === 'CCC', 900);
    c.flight.fly(120);
    assert.ok(Math.abs(c.cdu.system.tracker.turnProfile.bankLimitDeg - bank) < 0.5, `${what}: the bank ${c.cdu.system.tracker.turnProfile.bankLimitDeg}`);
    assert.equal(c.cdu.system.coupling.trimDeg, 0, `${what}: where the aircraft settles`);
    assert.equal(c.cdu.system.coupling.state, 'active', `${what}: the unit moves the bug all the same`);
  }
});

test('the panel says that the aircraft has shown how it turns, also when it turned just as was expected of it', () => {
  const turnedBy = (degrees: number, c: Corner): string => {
    c.model.setHeadingBug(wrap360(c.model.headingBugMag + degrees));
    c.flight.fly(90);
    return c.cdu.system.steeringPanel().turnsFrom;
  };
  const straight = { tasKt: 250, turnDeg: 10, firstNm: 200, beforeNm: 190, steer: false } as const;
  const c = corner(straight);
  c.flight.fly(20);
  assert.equal(c.cdu.system.steeringPanel().turnsFrom, 'usual', 'not on a straight course');
  assert.equal(turnedBy(10, c), 'usual', 'nor by ten degrees');
  assert.equal(turnedBy(90, c), 'aircraft');
  assert.equal(c.cdu.system.tracker.turnProfile, DEFAULT_TURN_PROFILE, 'with the figures that were reckoned with');
  // One that turns as its profile says goes on going by that, and one that does not has shown its own.
  c.cdu.simAircraft({ turns: { ...DEFAULT_TURN_PROFILE } });
  assert.equal(turnedBy(-90, c), 'profile');
  c.cdu.simAircraft({ turns: { ...DEFAULT_TURN_PROFILE, bankLimitDeg: 15 } });
  assert.equal(turnedBy(90, c), 'aircraft');
  // Another aircraft has shown nothing yet; and in air so rough that a turn says nothing, neither has this one.
  c.cdu.simAircraft({ turns: null });
  assert.equal(c.cdu.system.steeringPanel().turnsFrom, 'usual');
  c.flight.fly(30);
  assert.equal(c.cdu.system.steeringPanel().turnsFrom, 'usual', 'nor after half a minute straight on: what the one before it showed does not count');
  assert.equal(turnedBy(90, corner({ ...straight, model: { roughAirDegPerSec: 9 } })), 'usual');
});

// ------------------------------------------------------------------ the host

class Page implements DisplayChannel {
  isOpen = true;
  bufferedAmount = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  private listener: (text: string) => void = () => {};

  send(text: string): void {
    this.sent.push(JSON.parse(text) as Record<string, unknown>);
  }

  close(): void {
    this.isOpen = false;
  }

  onMessage(listener: (text: string) => void): void {
    this.listener = listener;
  }

  onClose(): void {}

  say(message: unknown): void {
    this.listener(JSON.stringify(message));
  }

  states(): SimPanelState[] {
    return this.sent.filter((message) => message['type'] === 'sim').map((message) => message['state'] as SimPanelState);
  }
}

/** A link the test moves by hand, whose heading bug can be set. */
class BugLink extends HandLink implements HeadingBugTarget {
  override readonly capabilities: LinkCapabilities;
  readonly bugs: number[] = [];
  fails = false;

  constructor(headingBug: LinkCapabilities['headingBug']) {
    super({ kind: 'internal', label: 'BUG LINK' });
    this.capabilities = { ownshipRateHz: 20, headingBug };
  }

  setHeadingBug(magneticDegrees: number): void {
    if (this.fails) throw new Error('the simulator would not have it');
    this.bugs.push(magneticDegrees);
  }
}

/** A host with a clock of its own, a link, and an aircraft in the air on the first leg of a plan. */
async function hosted(link: HandLink): Promise<{ host: UnitHost; model: FlightModel; lines: string[]; fly(seconds: number): void }> {
  let t = 1_000_000;
  const lines: string[] = [];
  const host = new UnitHost({ selfTestMs: 0, now: () => t, log: (text) => lines.push(text) });
  host.step();
  const from = fix('AAA', advance(MEET, 220, 200));
  const to = fix('BBB', MEET);
  host.cdu.system.plans.replace('active', [from, to].map(planWaypoint));
  const model = new FlightModel({ position: advance(MEET, 220, 150), headingTrue: 40, tasKt: 250, variationEast: 10 });
  await link.connect();
  host.setSimLink(link);
  link.say('live', '');
  const fly = (seconds: number): void => {
    for (let i = 0; i < seconds * 10; i++) {
      model.step(0.1);
      t += 100;
      link.sample(model.sample());
      host.step();
    }
  };
  fly(0.1);
  // The simulator says which aircraft this is and where its bug stands: until it has, the unit moves nothing in it.
  link.slow(model.slow());
  host.cdu.system.flyLeg(planWaypoint(from), planWaypoint(to));
  return { host, model, lines, fly };
}

test('the host passes the unit\'s commands to a link that can set the bug, and to no other', async () => {
  const link = new BugLink('fractional');
  const { host, model, fly } = await hosted(link);
  assert.equal(host.cdu.system.steeringPanel().bug, 'fractional');
  fly(2);
  assert.deepEqual(link.bugs, [], 'nothing unasked');

  const page = new Page();
  host.attach(page, { local: false });
  page.say({ type: 'hello', protocol: PROTOCOL_VERSION });
  page.say({ type: 'sim', action: 'steer', on: true });
  fly(1);
  assert.equal(host.cdu.system.coupling.state, 'active', 'a display on another device may ask, as it may press the unit\'s keys');
  assert.equal(link.bugs.length, 1);
  // The leg leads straight to the waypoint from where the aircraft is, and the compass is ten degrees east of true.
  const leads = wrap360(bearingTrue(model.position, MEET) - 10);
  assert.ok(Math.abs(turnAngle(leads, link.bugs[0] ?? 180)) < 0.2, `the bug put on ${link.bugs[0]}, and the leg leads ${leads.toFixed(1)}`);

  page.say({ type: 'sim', action: 'steer', on: false });
  assert.equal(host.cdu.system.coupling.state, 'off');

  // Another link takes its place: what the unit says goes to that one or to none.
  const reader = new HandLink();
  host.setSimLink(reader);
  assert.equal(host.cdu.system.steeringPanel().bug, 'none', 'a link that only reads');
  page.say({ type: 'sim', action: 'steer', on: true });
  assert.equal(host.cdu.system.coupling.state, 'off');
  assert.equal(link.bugs.length, 1);
  // A link with the means and without the word: it says it cannot, and is believed.
  const shy = new BugLink('none');
  host.setSimLink(shy);
  assert.equal(host.cdu.system.steeringPanel().bug, 'none');
  // And one with the word and without the means: it cannot.
  class Boaster extends HandLink {
    override readonly capabilities: LinkCapabilities = { ownshipRateHz: 20, headingBug: 'fractional' };
  }
  host.setSimLink(new Boaster());
  assert.equal(host.cdu.system.steeringPanel().bug, 'none');
  assert.equal(host.cdu.setSteering(true), false);
  host.setSimLink(null);
  assert.equal(host.cdu.system.steeringPanel().bug, 'none');
  host.stop();
});

test('a display that watches the connection is told of the steering, and at once when it is switched', async () => {
  const link = new BugLink('whole-degrees');
  const { host, model, fly } = await hosted(link);
  const manager = new SimLinkManager({ unit: host, makeLink: () => null });
  host.setSimPanel(manager);
  const page = new Page();
  host.attach(page, { local: true });
  page.say({ type: 'hello', protocol: PROTOCOL_VERSION });
  page.say({ type: 'sim', action: 'watch' });
  assert.equal(page.states().at(-1)?.steering.state, 'off');
  assert.equal(page.states().at(-1)?.steering.bug, 'whole-degrees');
  const told = page.states().length;
  page.say({ type: 'sim', action: 'steer', on: true });
  // Told at the next step that is a tenth of a second after it was last written to, not half a second later.
  fly(0.1);
  assert.equal(page.states().length, told + 1);
  assert.equal(page.states().at(-1)?.steering.state, 'active');
  fly(1);
  assert.equal(page.states().at(-1)?.steering.state, 'active');
  assert.ok(Number.isInteger(link.bugs[0]), `a whole degree: ${link.bugs[0]}`);

  // The same holds for a test of the bug: the panel says "Trying" with the next step, not when the test is over.
  page.say({ type: 'sim', action: 'steer', on: false });
  fly(0.1);
  link.slow({ ...model.slow(), autopilot: { engaged: true, headingMode: true, headingBugMag: 90, bankLimitDeg: null } });
  fly(0.2);
  const before = page.states().length;
  page.say({ type: 'sim', action: 'test-bug' });
  fly(0.1);
  assert.equal(page.states().length, before + 1);
  assert.equal(page.states().at(-1)?.steering.test.state, 'running');
  // And for a link that finds out that it cannot set the bug in this aircraft after all.
  fly(4);
  const then = page.states().length;
  (link as { capabilities: LinkCapabilities }).capabilities = { ownshipRateHz: 20, headingBug: 'none' };
  link.say('live', 'looked again');
  fly(0.1);
  assert.equal(page.states().length, then + 1);
  assert.equal(page.states().at(-1)?.steering.bug, 'none');
  host.stop();
  await manager.close();
});

test('a link that will not take a command does not stop the unit', async () => {
  const link = new BugLink('fractional');
  const { host, lines, fly } = await hosted(link);
  link.fails = true;
  host.cdu.setSteering(true);
  fly(2);
  assert.ok(lines.some((text) => text.includes('the simulator would not have it')), lines.join('\n'));
  assert.equal(host.cdu.system.coupling.state, 'active');
  assert.equal(host.cdu.system.sim.state, 'live', 'the samples still come in');
  host.stop();
});

test('the steer message is checked like every other message from a display', () => {
  assert.deepEqual(parseDisplayMessage('{"type":"sim","action":"steer","on":true}'), { type: 'sim', action: 'steer', on: true });
  assert.deepEqual(parseDisplayMessage('{"type":"sim","action":"steer","on":false,"more":1}'), { type: 'sim', action: 'steer', on: false });
  for (const bad of ['{"type":"sim","action":"steer"}', '{"type":"sim","action":"steer","on":1}', '{"type":"sim","action":"steer","on":"true"}', '{"type":"sim","action":"steering","on":true}']) {
    assert.equal(parseDisplayMessage(bad), null, bad);
  }
  assert.equal(PROTOCOL_VERSION, 2, 'an addition both sides can do without: the version did not change');
});

// ------------------------------------------------------ the built-in flight

async function until(done: () => boolean, what: string, timeoutMs: number = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('the unit steers the built-in flight through the host, as the application runs it', async () => {
  const model = new FlightModel({ position: advance(MEET, 220, 30), headingTrue: 70, tasKt: 250, variationEast: 10, windFromTrue: 130, windKt: 40 });
  const link = new InternalLink({ model, rateHz: 50 });
  const host = new UnitHost({ selfTestMs: 0 });
  host.start();
  host.setSimLink(link);
  await link.connect();
  // Whatever comes of it, the host and the link are stopped: a timer left running would keep this file from ending.
  try {
    const from = fix('AAA', advance(MEET, 220, 60));
    const to = fix('BBB', MEET);
    host.cdu.system.plans.replace('active', [from, to].map(planWaypoint));
    await until(() => host.cdu.system.sim.state === 'live' && host.cdu.snapshot().power === 'on', 'the link to be live, and the unit to be on');
    host.cdu.system.flyLeg(planWaypoint(from), planWaypoint(to));
    const bug = model.headingBugMag;
    assert.equal(host.cdu.setSteering(true), true);
    // The aircraft heads thirty degrees to the right of the leg. The unit puts the bug where the heading for the leg is.
    await until(() => host.cdu.system.coupling.state === 'active' && model.headingBugMag !== bug, 'the bug to be moved');
    await until(() => Math.abs(turnAngle(host.cdu.system.steeringPanel().headingMag ?? 999, model.headingBugMag)) < 1, 'the bug to be on the heading wanted');
    const wanted = host.cdu.system.steeringPanel().headingMag ?? 0;
    const holds = wrap360(crabbedHeading(bearingTrue(model.position, MEET), 250, 130, 40) - 10);
    assert.ok(Math.abs(turnAngle(holds, wanted)) < 5, `the heading wanted is ${wanted.toFixed(1)}, and ${holds.toFixed(1)} holds the leg`);
    assert.equal(host.cdu.system.coupling.state, 'active', 'and the unit does not take its own commands for the pilot\'s hand');
  } finally {
    // The link by its own hand first: a host that fails as it stops must not keep the link's timer running.
    await link.disconnect();
    host.stop();
  }
});

test('line 1 of the display stays what it was: the steering has no page of its own on the unit', () => {
  const c = cruising();
  c.flight.fly(5);
  press(c.cdu, 'NAV');
  assert.equal(line(c.cdu, 1), '    NAVIGATION 1/4      ');
});
