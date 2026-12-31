import assert from 'node:assert/strict';
import { test } from 'node:test';

import { turnAngle, wrap360 } from '../src/core/geo/course.ts';
import type { AutopilotSight, BugSight } from '../src/core/guidance/coupling.ts';
import { BUG_GRACE_MS, BUG_TAKEN_MS, BUG_TOLERANCE_DEG, BUG_TRANSIT_MS, bugStandsOn, COMMAND_INTERVAL_MS, Coupling, onBugStep, SLEW_DEG_PER_SECOND, TRIM_CALM_MS, TRIM_LIMIT_DEG, TRIM_SECONDS, TYPED_WITHIN_DEG, WALK_AHEAD_DEG, WALK_FROM_DEG } from '../src/core/guidance/coupling.ts';
import type { SteeringCommand } from '../src/core/guidance/steering.ts';

function near(actual: number, expected: number, tolerance: number, message?: string): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? 'value'}: ${actual} is not within ${tolerance} of ${expected}`);
}

/** The steering wants this heading, degrees magnetic. */
function want(headingMag: number): SteeringCommand {
  return { mode: 'track', trackTrue: headingMag, headingTrue: headingMag, headingMag, held: true, turn: null };
}

/** The aircraft on a heading, wings level. */
function on(headingMag: number, more: Partial<BugSight> = {}): BugSight {
  return { headingMag, bankDeg: 0, paused: false, ...more };
}

/** The aircraft's own autopilot flies it in heading mode. */
const FLOWN: AutopilotSight = { engaged: true, headingMode: true };

/**
 * A coupling whose clock did not begin at nothing: the times in these tests are counted from a moment long
 * after zero, as a host's clock is. Nothing in the coupling may depend on when the clock began.
 */
class Later extends Coupling {
  static readonly BEGAN = 7_000_000;

  override update(command: SteeringCommand | null, sample: BugSight, autopilot: AutopilotSight | null, now: number, followSeconds?: number): number | null {
    return super.update(command, sample, autopilot, Later.BEGAN + now, followSeconds);
  }

  override readBack(bugMag: number | null, now: number): void {
    super.readBack(bugMag, Later.BEGAN + now);
  }
}

/** A coupling the pilot has asked to steer, through a link that sets the bug this finely. */
function coupled(bug: 'fractional' | 'whole-degrees' = 'fractional', shown: boolean = true): Coupling {
  const coupling = new Later();
  coupling.attach(bug, shown);
  assert.equal(coupling.engage(), true);
  return coupling;
}

// ------------------------------------------------------------------- states

test('off until the pilot says so; armed while there is no heading to give; active while the bug is moved', () => {
  const coupling = new Coupling();
  assert.equal(coupling.state, 'off');
  assert.equal(coupling.bug, null);
  assert.equal(coupling.bugMag, null);
  assert.equal(coupling.disengaged, null);
  assert.equal(coupling.trimDeg, 0, 'and nothing is known of an aircraft that no link has shown');
  assert.equal(coupling.engage(), false, 'a link that cannot set the bug: the unit cannot steer through it');
  assert.equal(coupling.state, 'off');
  assert.equal(coupling.update(want(90), on(80), FLOWN, 0), null, 'and it never moves a bug');

  coupling.attach('fractional', true);
  assert.equal(coupling.bug, 'fractional');
  assert.equal(coupling.state, 'off', 'a link that can: still off');
  assert.equal(coupling.update(want(90), on(80), FLOWN, 0), null, 'nothing is written unasked');
  assert.equal(coupling.bugMag, null);

  assert.equal(coupling.engage(), true);
  assert.equal(coupling.state, 'armed', 'asked to steer: waiting, until the next sample says whether there is a heading');
  assert.equal(coupling.update(null, on(80), FLOWN, 100), null);
  assert.equal(coupling.state, 'armed', 'no heading to give');
  assert.equal(coupling.bugMag, null);

  assert.equal(coupling.update(want(90), on(80), FLOWN, 200), 90, 'a heading: the bug goes there at once');
  assert.equal(coupling.state, 'active');
  assert.equal(coupling.bugMag, 90);

  assert.equal(coupling.update(null, on(80), FLOWN, 300), null);
  assert.equal(coupling.state, 'armed', 'the heading is gone: waiting again');
  assert.equal(coupling.bugMag, null);
  assert.equal(coupling.update(want(95), on(80), FLOWN, 310), 95, 'back again, and the first word is said at once');

  coupling.disengage();
  assert.equal(coupling.state, 'off');
  assert.equal(coupling.update(want(120), on(80), FLOWN, 2000), null, 'the pilot has it stop');
  assert.equal(coupling.disengaged, null, 'which is not the unit letting go by itself');

  coupling.standBy();
  assert.equal(coupling.state, 'off', 'standing by is no wish to steer');
  coupling.engage();
  coupling.standBy();
  assert.equal(coupling.state, 'armed');
});

test('another link is another aircraft, and a unit switched on does not steer: off until the pilot says so again', () => {
  const coupling = coupled();
  assert.equal(coupling.update(want(90), on(80), FLOWN, 0), 90);
  coupling.attach('whole-degrees', true);
  assert.equal(coupling.state, 'off');
  assert.equal(coupling.bug, 'whole-degrees');
  assert.equal(coupling.update(want(90), on(80), FLOWN, 1000), null);
  coupling.engage();
  assert.equal(coupling.update(want(90.4), on(80), FLOWN, 2000), 90);

  coupling.powerUp();
  assert.equal(coupling.state, 'off');
  assert.equal(coupling.bug, 'whole-degrees', 'the link is the same');
  assert.equal(coupling.update(want(90), on(80), FLOWN, 3000), null);

  coupling.attach(null, true);
  assert.equal(coupling.engage(), false);
});

// ------------------------------------------------------------------ the bug

test('the bug is moved only when it has to move, in tenths of a degree, and no more than five times a second', () => {
  const coupling = coupled();
  assert.equal(coupling.update(want(123.4321), on(120), FLOWN, 0), 123.4, 'in tenths');
  assert.equal(coupling.update(want(123.4321), on(120), FLOWN, 1000), null, 'the same heading: nothing to say');
  assert.equal(coupling.update(want(123.459), on(120), FLOWN, 2000), null, 'within six hundredths of where the bug is: left alone');
  near(coupling.update(want(123.47), on(120), FLOWN, 3000) ?? Number.NaN, 123.5, 1e-9, 'clearly nearer the next tenth');
  near(coupling.update(want(123.2), on(120), FLOWN, 4000) ?? Number.NaN, 123.2, 1e-9, 'and down again');

  // A heading that changes all the time: a command every fifth of a second, and none in between.
  const sent: number[] = [];
  for (let t = 5000; t < 7000; t += 50) {
    if (coupling.update(want(123.2 + (t - 5000) / 100), on(120), FLOWN, t) !== null) sent.push(t);
  }
  assert.deepEqual(sent, [5050, 5250, 5450, 5650, 5850, 6050, 6250, 6450, 6650, 6850], 'the heading was the same at 5000 as before; from the first change on, every 200 ms');
  assert.equal(COMMAND_INTERVAL_MS, 200);
  assert.equal(coupling.update(want(200), on(120), FLOWN, 7049), null, 'one millisecond short of the fifth of a second');
  assert.notEqual(coupling.update(want(200), on(120), FLOWN, 7050), null);
});

test('across north the bug goes the short way and stays between 0 and 360', () => {
  const coupling = coupled();
  assert.equal(coupling.update(want(359.96), on(350), FLOWN, 0), 0, 'a heading a hair short of north is north, not 360');
  near(coupling.update(want(0.5), on(350), FLOWN, 1000) ?? Number.NaN, 0.5, 1e-9);
  near(coupling.update(want(359.3), on(350), FLOWN, 2000) ?? Number.NaN, 359.3, 1e-9, 'back across north by 1.2 degrees, not round by 358.8');
});

test('a bug that moves in whole degrees is left where it is until the heading wanted is clearly nearer the next degree', () => {
  const coupling = coupled('whole-degrees');
  assert.equal(coupling.update(want(123.4), on(120), FLOWN, 0), 123);
  assert.equal(coupling.update(want(123.59), on(120), FLOWN, 1000), null, 'just under six tenths from the bug: not yet');
  assert.equal(coupling.update(want(122.41), on(120), FLOWN, 2000), null, 'nor the other way');
  assert.equal(coupling.update(want(123.61), on(120), FLOWN, 3000), 124, 'clearly nearer 124');
  assert.equal(coupling.update(want(123.45), on(120), FLOWN, 4000), null, 'and it does not flicker back: 123.45 is within six tenths of 124');
  assert.equal(coupling.update(want(123.39), on(120), FLOWN, 5000), 123);
  assert.equal(coupled('whole-degrees').update(want(359.7), on(350), FLOWN, 0), 0, 'north is 0, not 360');
});

test('the bug is turned no faster than a hand would turn it', () => {
  assert.equal(SLEW_DEG_PER_SECOND, 90);
  const coupling = coupled();
  assert.equal(coupling.update(want(10), on(10), FLOWN, 0), 10);
  // The heading wanted leaps by ninety degrees: eighteen degrees with every command, a fifth of a second apart.
  const sent: number[] = [];
  for (let t = 200; t <= 1400; t += 200) {
    const bug = coupling.update(want(100), on(10), FLOWN, t);
    if (bug !== null) sent.push(bug);
  }
  assert.deepEqual(sent, [28, 46, 64, 82, 100], 'there in a second, and then nothing more to say');
  // After a silence the bug may go as far as a second's worth at once, and no farther.
  assert.equal(coupling.update(want(250), on(10), FLOWN, 60_000), 190, 'ninety degrees, however long the silence was');
  assert.equal(coupling.update(want(250), on(10), FLOWN, 60_500), 235, 'and forty-five in the next half second');
  // To the left as to the right.
  assert.equal(coupling.update(want(145), on(10), FLOWN, 60_700), 217);
});

test('a turn of all but a half circle: a side is picked once, and the bug is walked round ahead of the aircraft', () => {
  assert.equal(WALK_AHEAD_DEG, 120);
  assert.equal(WALK_FROM_DEG, 150);
  const coupling = coupled();
  // Flying 000, and the heading wanted is 180: the autopilot would turn either way. Round by the right, the bug 120 degrees ahead.
  assert.equal(coupling.update(want(180), on(0), FLOWN, 0), 120);
  // The heading wanted moves across to the other side of straight behind, as it does when the aircraft drifts. The side stays.
  assert.equal(coupling.update(want(183), on(1), FLOWN, 1000), 121, 'still round by the right, 120 ahead of the aircraft');
  assert.equal(coupling.update(want(183), on(30), FLOWN, 2000), 150);
  assert.equal(coupling.update(want(183), on(62), FLOWN, 3000), 182, 'one degree more than 120 to go');
  // 120 degrees to go: the rest is plain, and the bug goes onto the heading wanted.
  assert.equal(coupling.update(want(183), on(63), FLOWN, 4000), 183);
  assert.equal(coupling.update(want(183), on(100), FLOWN, 5000), null, 'and stays there');

  // The same to the left: 181 is 179 degrees to the left of north.
  const left = coupled();
  assert.equal(left.update(want(181), on(0), FLOWN, 0), 240);
  assert.equal(left.update(want(178), on(359), FLOWN, 1000), 239, 'the heading wanted is now nearer by the right: still round by the left');
  assert.equal(left.update(want(178), on(300), FLOWN, 2000), 180);
  assert.equal(left.update(want(178), on(298), FLOWN, 3000), 178);

  // Up to 150 degrees there is no doubt which way is the short one: the bug goes straight there.
  const plain = coupled();
  assert.equal(plain.update(want(150), on(0), FLOWN, 0), 150);
  const more = coupled();
  assert.equal(more.update(want(150.1), on(0), FLOWN, 0), 120, 'beyond it the bug is walked');
  const other = coupled();
  assert.equal(other.update(want(209.9), on(0), FLOWN, 0), 240);
});

test('a turn by a side that was given: the bug is walked round by it, and a turn that somebody has counted however far it goes', () => {
  const by = (headingMag: number, turn: 'L' | 'R', leftDeg?: number): SteeringCommand => ({ ...want(headingMag), turn, ...(leftDeg === undefined ? {} : { leftDeg }) });
  // Two hundred and seventy degrees to the right, for what is ninety to the left.
  const coupling = coupled();
  assert.equal(coupling.update(by(270, 'R'), on(0), FLOWN, 0), 120);
  assert.equal(coupling.update(by(270, 'R'), on(90), FLOWN, 2000), 210);
  assert.equal(coupling.update(by(270, 'R'), on(149), FLOWN, 3000), 269);
  assert.equal(coupling.update(by(270, 'R'), on(151), FLOWN, 4000), 270);
  // An aircraft that has turned a little too far is not sent round again.
  assert.equal(coupled().update(by(270, 'R'), on(300), FLOWN, 0), 270);
  // Who has counted knows better: 330 degrees to go, or none.
  const counted = coupled();
  assert.equal(counted.update(by(270, 'R', 330), on(300), FLOWN, 0), 60);
  assert.equal(counted.update(by(270, 'R', 270), on(0), FLOWN, 1000), 120);
  assert.equal(counted.update(by(270, 'R', 180), on(90), FLOWN, 2000), 210);
  assert.equal(counted.update(by(270, 'R', 119), on(151), FLOWN, 3000), 270);
  assert.equal(coupled().update(by(270, 'L', 200), on(110), FLOWN, 0), 350, 'and to the left');
});

test('a walk that the heading wanted has made pointless is given up', () => {
  const coupling = coupled();
  assert.equal(coupling.update(want(180), on(0), FLOWN, 0), 120, 'round by the right');
  // The pilot goes direct to something else: the heading wanted is now a little to the left. Not round by the right for 350 degrees.
  assert.equal(coupling.update(want(350), on(5), FLOWN, 2000), 30, 'towards 350 the short way, as fast as a hand turns the bug: ninety degrees in the second allowed');
  assert.equal(coupling.update(want(350), on(5), FLOWN, 3000), 350);
  // And a walk begun the one way is begun anew the other way if that is where the heading wanted now lies, well clear of straight behind.
  const again = coupled();
  assert.equal(again.update(want(180), on(0), FLOWN, 0), 120);
  assert.equal(again.update(want(250), on(0), FLOWN, 5000), 210, 'the heading wanted is 110 degrees to the left: plain, and the bug goes there by the left, ninety degrees at a time');
  assert.equal(turnAngle(0, 250), -110);

  // A walk does not outlast the steering it was begun for: stopped and told to steer again, the unit picks its side anew.
  const stopped = coupled();
  assert.equal(stopped.update(want(180), on(0), FLOWN, 0), 120, 'round by the right');
  stopped.disengage();
  stopped.engage();
  assert.equal(stopped.update(want(200), on(0), FLOWN, 1000), 240, '160 degrees to the left: round by the left');
});

test('in a pause the bug stays where it is', () => {
  const coupling = coupled();
  assert.equal(coupling.update(want(90), on(80), FLOWN, 0), 90);
  assert.equal(coupling.update(want(100), on(80, { paused: true }), FLOWN, 1000), null);
  assert.equal(coupling.state, 'active', 'the unit is still the one that moves it');
  assert.equal(coupling.bugMag, 90);
  assert.equal(coupling.update(want(100), on(80), FLOWN, 2000), 100, 'and goes on when the flight does');
});

test('an aircraft that was put somewhere else: the bug begins anew', () => {
  const coupling = coupled();
  assert.equal(coupling.update(want(90), on(90), FLOWN, 0), 90);
  coupling.jumped();
  assert.equal(coupling.state, 'active');
  assert.equal(coupling.update(want(250), on(250), FLOWN, 10), 250, 'at once, and straight there: no fifth of a second to wait, and nothing to turn it from');
});

// ------------------------------------------------------- the pilot's hand

/** A coupling that has put the bug on 90 at time 0 and whose simulator has shown it there since the grace was over. */
function settledOn90(bug: 'fractional' | 'whole-degrees' = 'fractional'): Coupling {
  const coupling = coupled(bug);
  assert.equal(coupling.update(want(90), on(90), FLOWN, 0), 90);
  coupling.readBack(90, BUG_GRACE_MS);
  assert.equal(coupling.update(want(90), on(90), FLOWN, BUG_GRACE_MS), null);
  return coupling;
}

test('the pilot moves the bug: after a second of it being where the unit did not put it, the unit lets go', () => {
  assert.equal(BUG_TAKEN_MS, 1000);
  assert.equal(BUG_GRACE_MS, 1500);
  const coupling = settledOn90();
  coupling.readBack(100, 5000);
  assert.equal(coupling.update(want(90), on(90), FLOWN, 5000), null);
  assert.equal(coupling.state, 'active', 'seen once: not yet');
  assert.equal(coupling.update(want(90), on(90), FLOWN, 5999), null);
  assert.equal(coupling.state, 'active', 'a millisecond short of the second');
  assert.equal(coupling.update(want(90), on(90), FLOWN, 6000), null);
  assert.equal(coupling.state, 'off');
  assert.equal(coupling.disengaged, 'bug-moved');
  assert.equal(coupling.bugMag, null);
  // And it stays off, whatever heading there is, until the pilot has it steer again.
  assert.equal(coupling.update(want(120), on(90), FLOWN, 20_000), null);
  assert.equal(coupling.state, 'off');
  assert.equal(coupling.engage(), true);
  assert.equal(coupling.disengaged, null);
  assert.equal(coupling.update(want(120), on(90), FLOWN, 21_000), 120);
});

test('while the bug is where the unit did not put it, the unit keeps its hands off it', () => {
  const coupling = settledOn90();
  coupling.readBack(100, 5000);
  // The heading wanted changes meanwhile, as it does when the aircraft follows the pilot's bug away from the leg.
  assert.equal(coupling.update(want(85), on(92), FLOWN, 5300), null, 'no command: it would undo what the pilot is doing');
  assert.equal(coupling.update(want(80), on(95), FLOWN, 5900), null);
  assert.equal(coupling.state, 'active');
  assert.equal(coupling.update(want(80), on(96), FLOWN, 6000), null);
  assert.equal(coupling.state, 'off', 'and a second after it was seen, the unit lets go');
});

test('a bug that is shown where the unit put it is the unit\'s: now, a moment ago, or on its way between the two', () => {
  assert.equal(BUG_TOLERANCE_DEG, 0.75);
  const coupling = settledOn90();
  coupling.readBack(90.74, 5000);
  assert.equal(coupling.update(want(90), on(90), FLOWN, 6500), null);
  assert.equal(coupling.state, 'active', 'within three quarters of a degree is what an aircraft may round to, whatever steps its simulator takes');
  coupling.readBack(89.26, 7000);
  coupling.update(want(90), on(90), FLOWN, 8500);
  assert.equal(coupling.state, 'active');
  coupling.readBack(90.76, 9000);
  coupling.update(want(90), on(90), FLOWN, 10_500);
  assert.equal(coupling.state, 'off', 'a hair more is someone else');
  // One click of a heading knob is a degree: the pilot's hand, for a bug in tenths as for one in whole degrees.
  for (const kind of ['fractional', 'whole-degrees'] as const) {
    for (const click of [1, -1]) {
      const clicked = settledOn90(kind);
      clicked.readBack(90 + click, 5000);
      clicked.update(want(90), on(90), FLOWN, 6500);
      assert.equal(clicked.state, 'off', `${kind}, a click of ${click}`);
      assert.equal(clicked.disengaged, 'bug-moved');
    }
  }

  // The bug on its way from one command to the next: a simulator that turns its bug as a knob is turned.
  const moving = settledOn90();
  assert.equal(moving.update(want(130), on(90), FLOWN, 20_000), 130);
  moving.readBack(110, 20_100);
  moving.update(want(130), on(90), FLOWN, 21_500);
  assert.equal(moving.state, 'active', 'between 90 and 130');
  moving.readBack(131, 22_000);
  moving.update(want(130), on(90), FLOWN, 23_500);
  assert.equal(moving.state, 'off', 'beyond 130 by more than the simulator rounds');

  // The command before the last one counts however old it is: a simulator that has not taken the last one yet.
  const slow = settledOn90();
  assert.equal(slow.update(want(95), on(90), FLOWN, 60_000), 95);
  slow.readBack(90, 60_050);
  slow.update(want(95), on(90), FLOWN, 62_000);
  assert.equal(slow.state, 'active');

  // A whole-degree bug may be shown three quarters of a degree from what was asked.
  const whole = settledOn90('whole-degrees');
  whole.readBack(90.74, 5000);
  whole.update(want(90), on(90), FLOWN, 6500);
  assert.equal(whole.state, 'active');
  whole.readBack(90.76, 7000);
  whole.update(want(90), on(90), FLOWN, 8500);
  assert.equal(whole.state, 'off');
});

test('what the simulator showed before the unit last moved the bug says nothing, and neither does what it shows right after the unit begins', () => {
  // The pilot had the bug on 200 when the unit began. The simulator still shows that for a moment.
  const coupling = coupled();
  assert.equal(coupling.update(want(90), on(90), FLOWN, 0), 90);
  coupling.readBack(200, 100);
  assert.equal(coupling.update(want(90), on(90), FLOWN, 1200), null);
  assert.equal(coupling.state, 'active', 'within the grace after the first command: the bug is still where the pilot had left it');
  coupling.readBack(200, BUG_GRACE_MS - 1);
  coupling.update(want(90), on(90), FLOWN, 5000);
  assert.equal(coupling.state, 'active', 'a millisecond inside the grace, however long ago');
  coupling.readBack(200, BUG_GRACE_MS);
  coupling.update(want(90), on(90), FLOWN, BUG_GRACE_MS + 999);
  assert.equal(coupling.state, 'active');
  coupling.update(want(90), on(90), FLOWN, BUG_GRACE_MS + 1000);
  assert.equal(coupling.state, 'off', 'after the grace it counts');

  // Seen where the unit did not put it, and then the unit moved it (it had not looked yet): the old sight is no evidence.
  const other = settledOn90();
  other.readBack(100, 5000);
  assert.equal(other.update(want(90), on(90), FLOWN, 5100), null);
  other.readBack(90, 5200);
  assert.equal(other.update(want(90), on(90), FLOWN, 9000), null);
  assert.equal(other.state, 'active', 'shown where the unit put it again: the doubt is gone, and the second begins anew');
  other.readBack(100, 9500);
  other.update(want(90), on(90), FLOWN, 10_400);
  assert.equal(other.state, 'active', 'nine tenths of a second after it was seen there again');
  other.update(want(90), on(90), FLOWN, 10_500);
  assert.equal(other.state, 'off');

  // An aircraft that does not say where its bug is, and whose profile says so: nothing to go by, and the unit steers on.
  const blind = coupled('fractional', false);
  assert.equal(blind.watched, false);
  assert.equal(blind.update(want(90), on(90), FLOWN, 0), 90);
  blind.readBack(null, 5000);
  blind.update(want(90), on(90), FLOWN, 9000);
  assert.equal(blind.state, 'active');
  assert.equal(blind.update(want(91), on(90), FLOWN, 9500), 91);
});

test('what the unit asked for counts for three seconds, and its last two commands for as long as they are the last two', () => {
  const coupling = settledOn90();
  assert.equal(coupling.update(want(95), on(90), FLOWN, 20_000), 95);
  assert.equal(coupling.update(want(100), on(90), FLOWN, 21_000), 100);
  assert.equal(coupling.update(want(105), on(90), FLOWN, 22_000), 105);
  // The simulator is two commands behind: 95, asked for two and a half seconds ago.
  coupling.readBack(95, 22_500);
  coupling.update(want(105), on(90), FLOWN, 24_000);
  assert.equal(coupling.state, 'active');
  // Eight seconds on, another command. 100 is now neither one of the last two nor of the last three seconds.
  assert.equal(coupling.update(want(110), on(90), FLOWN, 30_000), 110);
  coupling.readBack(105, 30_200);
  coupling.update(want(110), on(90), FLOWN, 31_400);
  assert.equal(coupling.state, 'active', 'the command before the last');
  coupling.readBack(100, 31_500);
  coupling.update(want(110), on(90), FLOWN, 32_499);
  assert.equal(coupling.state, 'active');
  coupling.update(want(110), on(90), FLOWN, 32_500);
  assert.equal(coupling.state, 'off', 'a bug on 100, where the unit had it nine seconds ago, is not where the unit put it');

  // And 90, where the bug rested before all of that: it stands there until the first of the new commands has arrived, which can
  // take three seconds. Three seconds after the newest, it does not.
  const other = settledOn90();
  other.update(want(95), on(90), FLOWN, 20_000);
  other.update(want(100), on(90), FLOWN, 21_000);
  other.readBack(90, 21_100);
  other.update(want(100), on(90), FLOWN, 22_100);
  assert.equal(other.state, 'active');
  other.readBack(90, 24_001);
  other.update(want(100), on(90), FLOWN, 25_000);
  assert.equal(other.state, 'active', 'a second has not gone by');
  other.update(want(100), on(90), FLOWN, 25_001);
  assert.equal(other.state, 'off');
});

test('Found by review: at the start of a turn a simulator that is a moment behind still shows the bug where it rested, and that is nobody\'s hand', () => {
  // As it was seen: a minute at rest on 161.3, then a turn. The second command follows the first by a fifth of a second; the simulator is read once a second.
  const coupling = coupled();
  coupling.update(want(150), on(150), FLOWN, 0);
  coupling.update(want(161.3), on(150), FLOWN, 1000);
  coupling.readBack(161.3, 2000);
  for (let now = 3000; now <= 60_000; now += 1000) {
    coupling.readBack(161.3, now);
    assert.equal(coupling.update(want(161.3), on(161.3), FLOWN, now), null);
  }
  assert.equal(coupling.update(want(140), on(161.3), FLOWN, 60_800), 140);
  assert.equal(coupling.update(want(139.8), on(161.3), FLOWN, 61_000), 139.8);
  coupling.readBack(161.3, 61_000);
  for (let now = 61_200; now <= 62_000; now += 200) coupling.update(want(139.8), on(161.3), FLOWN, now);
  assert.deepEqual([coupling.state, coupling.disengaged], ['active', null]);
  // It goes on turning, a command after another, and the bug comes after it. The place it rested on is let go of when it can be there no more.
  coupling.readBack(139.8, 62_000);
  for (let now = 62_200; now <= 70_000; now += 200) coupling.update(want(139.8 - (now - 62_000) / 500), on(150), FLOWN, now);
  coupling.readBack(161.3, 70_000);
  coupling.update(want(123.8), on(150), FLOWN, 71_000);
  assert.deepEqual([coupling.state, coupling.disengaged], ['off', 'bug-moved'], 'a bug that is back there ten seconds later was turned back');
});

test('long after the unit last moved the bug, only where it last put it is the unit\'s: an older place, or one on the way there, is the pilot\'s hand', () => {
  assert.equal(BUG_TRANSIT_MS, 3000);
  // The unit had the bug on 90 and turned it to 180 for a new leg, and the aircraft took it.
  const turned = (): Coupling => {
    const coupling = settledOn90();
    assert.equal(coupling.update(want(180), on(90), FLOWN, 20_000), 180);
    coupling.readBack(180, 20_500);
    assert.equal(coupling.update(want(180), on(90), FLOWN, 21_000), null);
    return coupling;
  };
  // Ten seconds on the pilot turns it back to 135, which is on the way from 90 to 180, and leaves it there.
  const between = turned();
  between.readBack(135, 30_000);
  assert.equal(between.update(want(180), on(120), FLOWN, 30_999), null);
  assert.equal(between.state, 'active', 'a second has not gone by');
  assert.equal(between.update(want(175), on(120), FLOWN, 31_000), null, 'and no command meanwhile, whatever the heading wanted does');
  assert.equal(between.state, 'off');
  assert.equal(between.disengaged, 'bug-moved');
  // Or right back to 90, where the unit had it before.
  const back = turned();
  back.readBack(90, 30_000);
  back.update(want(180), on(120), FLOWN, 31_000);
  assert.equal(back.state, 'off');
  assert.equal(back.disengaged, 'bug-moved');
  // For as long as the command can be on its way, such a sight is the bug coming round: three seconds, and not a moment more.
  const onItsWay = settledOn90();
  assert.equal(onItsWay.update(want(180), on(90), FLOWN, 20_000), 180);
  onItsWay.readBack(135, 20_000 + BUG_TRANSIT_MS);
  onItsWay.update(want(180), on(90), FLOWN, 29_000);
  assert.equal(onItsWay.state, 'active', 'seen three seconds after the command, whenever it is looked at');
  onItsWay.readBack(135, 20_000 + BUG_TRANSIT_MS + 1);
  onItsWay.update(want(180), on(90), FLOWN, 20_000 + BUG_TRANSIT_MS + BUG_TAKEN_MS);
  assert.equal(onItsWay.state, 'active');
  onItsWay.update(want(180), on(90), FLOWN, 20_000 + BUG_TRANSIT_MS + 1 + BUG_TAKEN_MS);
  assert.equal(onItsWay.state, 'off');
});

test('which reason the unit gives: an aircraft that has followed its first command has shown that it takes them, and where the bug stands is held against the newest', () => {
  // The bug stood on 90; the first command put it on 120, and there it went. Turned back to 90 later, it was turned by hand.
  const followed = coupled();
  followed.readBack(90, 0);
  assert.equal(followed.update(want(120), on(90), FLOWN, 1000), 120);
  for (const now of [2000, 3000]) {
    followed.readBack(120, now);
    followed.update(want(120), on(100), FLOWN, now + 100);
  }
  followed.readBack(90, 12_000);
  followed.update(want(120), on(120), FLOWN, 13_000);
  assert.deepEqual([followed.state, followed.disengaged], ['off', 'bug-moved']);
  // One that takes nothing: the pilot moved its bug from 90 to 100 in the moment before the second command, and it has stood there ever since.
  const deaf = coupled();
  deaf.readBack(90, 0);
  assert.equal(deaf.update(want(120), on(90), FLOWN, 1000), 120);
  deaf.readBack(90, 1100);
  deaf.readBack(100, 1200);
  assert.equal(deaf.update(want(125), on(90), FLOWN, 1600), 125);
  deaf.readBack(100, 2600);
  deaf.update(want(125), on(90), FLOWN, 2700);
  assert.equal(deaf.state, 'active');
  deaf.update(want(125), on(90), FLOWN, 3600);
  assert.deepEqual([deaf.state, deaf.disengaged], ['off', 'bug-not-taken']);
});

test('an aircraft whose bug happens to stand where the unit first puts it has shown nothing: when it takes no command, that is what the unit says', () => {
  // The pilot had the bug on the heading, 100, and that is where the unit's first command puts it. The aircraft takes nothing.
  const deaf = coupled();
  deaf.readBack(100, 0);
  assert.equal(deaf.update(want(100), on(100), FLOWN, 100), 100);
  deaf.readBack(100, 100 + BUG_GRACE_MS);
  assert.equal(deaf.update(want(100), on(100), FLOWN, 5000), null);
  assert.equal(deaf.state, 'active');
  // The heading wanted moves on, and so does the unit's bug. The simulator goes on showing 100.
  assert.equal(deaf.update(want(104), on(100), FLOWN, 20_000), 104);
  deaf.readBack(100, 20_500);
  assert.equal(deaf.update(want(104), on(100), FLOWN, 22_900), null);
  assert.equal(deaf.state, 'active', 'the command may still be on its way');
  deaf.readBack(100, 20_000 + BUG_TRANSIT_MS + 100);
  deaf.update(want(104), on(100), FLOWN, 20_000 + BUG_TRANSIT_MS + 100 + BUG_TAKEN_MS - 1);
  assert.equal(deaf.state, 'active');
  deaf.update(want(104), on(100), FLOWN, 20_000 + BUG_TRANSIT_MS + 100 + BUG_TAKEN_MS);
  assert.equal(deaf.state, 'off', 'four seconds after the command that was not taken, not a minute');
  assert.equal(deaf.disengaged, 'bug-not-taken', 'and nobody moved the bug: it stands where it stood');

  // The same aircraft with a hand on it: the bug goes somewhere the unit never asked for. That was moved.
  const moved = coupled();
  moved.readBack(100, 0);
  assert.equal(moved.update(want(100), on(100), FLOWN, 100), 100);
  moved.readBack(100, 100 + BUG_GRACE_MS);
  moved.update(want(100), on(100), FLOWN, 5000);
  moved.readBack(130, 6000);
  moved.update(want(100), on(100), FLOWN, 7000);
  assert.equal(moved.state, 'off');
  assert.equal(moved.disengaged, 'bug-moved');

  // An aircraft that has followed the unit from one place to another has not stopped listening: a bug that then
  // stays behind is held there.
  const followed = settledOn90();
  assert.equal(followed.update(want(180), on(90), FLOWN, 20_000), 180);
  followed.readBack(180, 20_500);
  followed.update(want(180), on(90), FLOWN, 21_000);
  assert.equal(followed.update(want(185), on(150), FLOWN, 40_000), 185);
  followed.readBack(180, 40_000 + BUG_TRANSIT_MS + 100);
  followed.update(want(185), on(150), FLOWN, 40_000 + BUG_TRANSIT_MS + 100 + BUG_TAKEN_MS);
  assert.equal(followed.state, 'off');
  assert.equal(followed.disengaged, 'bug-moved');
});

test('another aircraft begins with nothing known of its bug: where the last one\'s stood says nothing of whether this one follows', () => {
  // The aircraft before had its bug on 200. Another aircraft is attached, and the pilot has the unit steer it before the
  // simulator has said where its bug is. Its bug stands where the unit's first command puts it, and it takes nothing.
  const coupling = coupled();
  coupling.readBack(200, 0);
  coupling.attach('fractional', true);
  assert.equal(coupling.shownMag, null, 'what was seen of the bug before is not this aircraft\'s');
  assert.equal(coupling.engage(), true);
  assert.equal(coupling.update(want(100), on(100), FLOWN, 1000), 100);
  coupling.readBack(100, 1000 + BUG_GRACE_MS);
  coupling.update(want(100), on(100), FLOWN, 5000);
  assert.equal(coupling.update(want(104), on(100), FLOWN, 20_000), 104);
  coupling.readBack(100, 20_000 + BUG_TRANSIT_MS + 100);
  coupling.update(want(104), on(100), FLOWN, 20_000 + BUG_TRANSIT_MS + 100 + BUG_TAKEN_MS);
  assert.equal(coupling.state, 'off');
  assert.equal(coupling.disengaged, 'bug-not-taken', 'the bug of the aircraft before, 200, is no place that this one moved from');
});

test('a sight of the bug from before the last command is no evidence against it', () => {
  const coupling = settledOn90();
  // The simulator shows 100 at 5000; the unit, not having looked yet, is told so only after it has moved the bug at 5050.
  assert.equal(coupling.update(want(92), on(90), FLOWN, 5050), 92);
  coupling.readBack(100, 5049);
  coupling.update(want(92), on(90), FLOWN, 7000);
  assert.equal(coupling.state, 'active');
});

// -------------------------------------------------------------- the trim

/** Hold a heading wanted for a number of seconds, ten samples a second, with the aircraft settled beside its bug by `beside` degrees. */
function settle(coupling: Coupling, from: number, seconds: number, headingWanted: number, beside: number, sight: Partial<BugSight> = {}, autopilot: AutopilotSight | null = FLOWN): number {
  let now = from;
  for (let i = 0; i < seconds * 10; i++) {
    now += 100;
    const bug = coupling.bugMag ?? headingWanted;
    coupling.update(want(headingWanted), on(wrap360(bug + beside), sight), autopilot, now);
  }
  return now;
}

test('an aircraft that settles beside its bug is seen to, and the bug is put that much to the other side', () => {
  // The direction gyro has drifted: the autopilot holds the aircraft four degrees to the right of the bug.
  const coupling = coupled();
  assert.equal(coupling.update(want(90), on(94), FLOWN, 0), 90);
  assert.equal(coupling.trimDeg, 0);
  assert.equal(TRIM_CALM_MS, 8000);
  assert.equal(TRIM_SECONDS, 60);
  let now = settle(coupling, 0, 7.9, 90, 4);
  assert.equal(coupling.trimDeg, 0, 'the heading wanted has to have been the same for eight seconds first');
  now = settle(coupling, now, 0.1, 90, 4);
  near(coupling.trimDeg, 4 * (1 - Math.exp(-0.1 / TRIM_SECONDS)), 1e-9, 'the sample at eight seconds learns a tenth of a second\'s worth');
  // A sample that comes ten seconds after the one before teaches a second's worth and no more.
  const before = coupling.trimDeg;
  coupling.update(want(90), on(94), FLOWN, now + 10_000);
  now += 10_000;
  near(coupling.trimDeg, before + (4 - before) * (1 - Math.exp(-1 / TRIM_SECONDS)), 1e-9);
  now = settle(coupling, now, TRIM_SECONDS, 90, 4);
  near(coupling.trimDeg, 4 * (1 - Math.exp(-1)), 0.1, 'most of it in a minute');
  now = settle(coupling, now, 5 * TRIM_SECONDS, 90, 4);
  near(coupling.trimDeg, 4, 0.05, 'all of it in a few');
  near(coupling.bugMag ?? Number.NaN, 86, 0.1, 'and the bug stands four degrees to the left of the heading wanted');
  assert.equal(coupling.state, 'active');
  // What was learned of the aircraft holds when the pilot stops the unit and has it steer again, and through a jump.
  coupling.disengage();
  coupling.engage();
  near(coupling.update(want(120), on(90), FLOWN, now + 1000) ?? Number.NaN, 116, 0.1);
  // On that heading for a quarter of a minute, the aircraft four degrees beside its bug as before.
  now = settle(coupling, now + 1000, 15, 120, 4);
  near(coupling.trimDeg, 4, 0.05);
  coupling.jumped();
  near(coupling.trimDeg, 4, 0.05);
  // But after a leap the watch begins anew, on the very same heading: for eight seconds nothing more is learned, though the aircraft
  // now settles six degrees beside.
  const kept = coupling.trimDeg;
  now = settle(coupling, now, 7.8, 120, 6);
  assert.equal(coupling.trimDeg, kept);
  now = settle(coupling, now, 60, 120, 6);
  assert.ok(coupling.trimDeg > kept + 1, `then it is: ${coupling.trimDeg.toFixed(2)} degrees`);
  // Another aircraft: nothing is known of it.
  coupling.attach('fractional', true);
  assert.equal(coupling.trimDeg, 0);
});

test('for a heading that was typed the bug stands on the number, unless the aircraft settles well beside its bug', () => {
  const typed = (headingMag: number): SteeringCommand => ({ ...want(headingMag), mode: 'heading' });
  assert.equal(TYPED_WITHIN_DEG, 0.5);
  for (const [beside, stands] of [[0.4, 60], [-0.4, 60], [4, 56.5], [-4, 63.5]] as const) {
    const coupling = coupled();
    coupling.update(want(90), on(90 + beside), FLOWN, 0);
    const now = settle(coupling, 0, 400, 90, beside);
    near(coupling.trimDeg, beside, 0.03);
    const sent = [1, 2, 3].map((second) => coupling.update(typed(60), on(90), FLOWN, now + second * 1000)).filter((bug) => bug !== null).at(-1);
    near(sent ?? Number.NaN, stands, beside * beside < 1 ? 0 : 0.11, `an aircraft that settles ${beside} degrees beside its bug`);
    // On a leg all of it counts, as before.
    near(coupling.update(want(80), on(60), FLOWN, now + 9000) ?? Number.NaN, 80 - beside, 0.11);
  }
});

test('nothing is made of an aircraft beside its bug unless its own autopilot is holding it there, wings level', () => {
  const tries: Array<[string, Partial<BugSight>, AutopilotSight | null]> = [
    ['the autopilot is off', {}, { engaged: false, headingMode: true }],
    ['it is not in heading mode', {}, { engaged: true, headingMode: false }],
    ['the simulator does not say whether it is engaged', {}, { engaged: null, headingMode: true }],
    ['nor in which mode', {}, { engaged: true, headingMode: null }],
    ['nothing is known of the autopilot', {}, null],
    ['banked more than three degrees', { bankDeg: 3.1 }, FLOWN],
    ['banked the other way', { bankDeg: -3.1 }, FLOWN],
    ['no bank from the simulator', { bankDeg: null }, FLOWN],
  ];
  for (const [why, sight, autopilot] of tries) {
    const coupling = coupled();
    coupling.update(want(90), on(94), autopilot, 0);
    settle(coupling, 0, 400, 90, 4, sight, autopilot);
    assert.equal(coupling.trimDeg, 0, why);
  }
  // At three degrees of bank it counts as level.
  const level = coupled();
  level.update(want(90), on(94), FLOWN, 0);
  settle(level, 0, 400, 90, 4, { bankDeg: 3 });
  near(level.trimDeg, 4, 0.05);

  // An aircraft more than fifteen degrees from its bug is not holding it, whatever the autopilot says.
  assert.equal(TRIM_LIMIT_DEG, 15);
  const far = coupled();
  far.update(want(90), on(106), FLOWN, 0);
  settle(far, 0, 400, 90, 15.1);
  assert.equal(far.trimDeg, 0);
  const just = coupled();
  just.update(want(90), on(105), FLOWN, 0);
  settle(just, 0, 500, 90, 14.9);
  near(just.trimDeg, 14.9, 0.05);
});

test('the trim is learned only while the bug is all but still', () => {
  // A heading wanted that moves by a degree and a half every five seconds is never the same for eight.
  const coupling = coupled();
  coupling.update(want(90), on(94), FLOWN, 0);
  let now = 0;
  for (let step = 0; step < 100; step++) now = settle(coupling, now, 5, 90 + step * 1.5, 4);
  assert.equal(coupling.trimDeg, 0);
  // One that wanders within a degree is the same enough.
  const calm = coupled();
  calm.update(want(90), on(94), FLOWN, 0);
  now = 0;
  for (let step = 0; step < 100; step++) now = settle(calm, now, 5, 90 + (step % 2) * 0.8, 4);
  near(calm.trimDeg, 4, 0.1);
  // The bug moves as the trim is learned, by the whole four degrees here, and that does not stop the learning.
  near(calm.bugMag ?? Number.NaN, 86.8, 0.15);
});

/** An aircraft whose heading closes on where its autopilot wants it by the same share in every stretch of so many seconds. */
interface Slow {
  now: number;
  heading: number;
  followSeconds: number;
  /** How far to the right of its bug it settles. */
  beside: number;
}

/**
 * Fly it for a while along a heading wanted, ten samples a second, with a degree and a half of bank for each degree left to turn and
 * no more than twenty-five. `told`: how slowly the unit takes it to follow. Returns the offset that was learned farthest from the start.
 */
function trail(coupling: Coupling, aircraft: Slow, seconds: number, wanted: (at: number) => number, told: number = aircraft.followSeconds, autopilot: AutopilotSight = FLOWN): number {
  const began = coupling.trimDeg;
  let farthest = began;
  for (let i = 1; i <= seconds * 10; i++) {
    aircraft.now += 100;
    const left = autopilot.engaged ? turnAngle(aircraft.heading, (coupling.bugMag ?? aircraft.heading) + aircraft.beside) : 0;
    const turning = Math.min(16, Math.max(-16, left));
    aircraft.heading = wrap360(aircraft.heading + turning * (1 - Math.exp(-0.1 / aircraft.followSeconds)));
    coupling.update(want(wrap360(wanted(i / 10))), on(aircraft.heading, { bankDeg: turning * 1.5 }), autopilot, aircraft.now, told);
    if (Math.abs(coupling.trimDeg - began) > Math.abs(farthest - began)) farthest = coupling.trimDeg;
  }
  return farthest;
}

test('Found in a rehearsal: an aircraft that trails a bug which creeps is not taken for one that settles beside it', () => {
  // As it slides onto its leg the heading wanted creeps from 100 to 90, and an autopilot that takes thirteen seconds to follow is a few degrees behind.
  const onto = (at: number): number => 90 + 10 * Math.exp(-at / 40);
  const aircraft = (beside: number): Slow => ({ now: 0, heading: 100, followSeconds: 13, beside });
  const seen = trail(coupled(), aircraft(0), 300, onto);
  assert.ok(Math.abs(seen) < 0.1, `an offset of ${seen.toFixed(2)} degrees that the aircraft does not have`);
  // Not told how slowly it follows, the unit takes the lag for an offset: that is what this is about.
  const untold = trail(coupled(), aircraft(0), 300, onto, 0);
  assert.ok(untold > 0.3, `${untold.toFixed(2)} degrees`);
  // One that does settle beside its bug is seen to, no less and no more than it does.
  const coupling = coupled();
  const farthest = trail(coupling, aircraft(5), 400, onto);
  near(coupling.trimDeg, 5, 0.1, 'five degrees beside');
  assert.ok(farthest < 5.2, `at the most ${farthest.toFixed(2)}`);
  // To the other side, and through north.
  const left = coupled();
  trail(left, { now: 0, heading: 10, followSeconds: 13, beside: -5 }, 400, (at) => 10 * Math.exp(-at / 40));
  near(left.trimDeg, -5, 0.1);
});

test('the end of a turn, and a bug that the autopilot comes back to, say nothing of where the aircraft settles', () => {
  // A right angle: the aircraft rolls out over the last ten degrees, wings level to the eye, for half a minute.
  const coupling = coupled();
  const aircraft: Slow = { now: 0, heading: 90, followSeconds: 13, beside: 0 };
  trail(coupling, aircraft, 30, () => 90);
  assert.ok(Math.abs(trail(coupling, aircraft, 200, () => 180)) < 0.05, `${coupling.trimDeg}`);
  // The autopilot is switched off; the aircraft is turned off by hand, by a little or by more, and the autopilot brings it back.
  for (const heading of [168, 175]) {
    trail(coupling, aircraft, 20, () => 180, 13, { engaged: false, headingMode: true });
    aircraft.heading = heading;
    assert.ok(Math.abs(trail(coupling, aircraft, 120, () => 180)) < 0.05, `from ${heading}: ${coupling.trimDeg}`);
  }
  assert.equal(coupling.state, 'active');
});

// ------------------------------------------ an aircraft that does not listen

test('an aircraft that never shows the bug where the unit put it: the unit lets go, and says that the aircraft did not take it', () => {
  // The pilot had the bug on 200. The unit puts it on 90, and the simulator goes on showing 200: this aircraft does not listen.
  const deaf = coupled();
  assert.equal(deaf.update(want(90), on(80), FLOWN, 0), 90);
  deaf.readBack(200, 400);
  deaf.readBack(200, BUG_GRACE_MS);
  assert.equal(deaf.update(want(90), on(80), FLOWN, BUG_GRACE_MS + BUG_TAKEN_MS - 1), null);
  assert.equal(deaf.state, 'active', 'a second has not gone by yet');
  assert.equal(deaf.update(want(90), on(80), FLOWN, BUG_GRACE_MS + BUG_TAKEN_MS), null);
  assert.equal(deaf.state, 'off');
  assert.equal(deaf.disengaged, 'bug-not-taken');

  // The same sight of the bug, after the simulator had shown it where the unit put it: that is the pilot's hand.
  const taken = settledOn90();
  taken.readBack(200, 5000);
  taken.update(want(90), on(90), FLOWN, 6000);
  assert.equal(taken.state, 'off');
  assert.equal(taken.disengaged, 'bug-moved');

  // What was shown once does not count for the next time the unit steers: each time begins anew.
  assert.equal(taken.engage(), true);
  assert.equal(taken.disengaged, null);
  assert.equal(taken.update(want(120), on(90), FLOWN, 10_000), 120);
  taken.readBack(200, 10_000 + BUG_GRACE_MS);
  taken.update(want(120), on(90), FLOWN, 10_000 + BUG_GRACE_MS + BUG_TAKEN_MS);
  assert.equal(taken.state, 'off');
  assert.equal(taken.disengaged, 'bug-not-taken', 'this time the simulator never showed the bug where the unit put it');

  // An aircraft that takes the bug late, within the grace: it is the unit's, and stays so.
  const late = coupled();
  assert.equal(late.update(want(90), on(80), FLOWN, 0), 90);
  late.readBack(200, 700);
  late.readBack(90, 1400);
  late.readBack(90, BUG_GRACE_MS + 10);
  late.update(want(90), on(80), FLOWN, 60_000);
  assert.equal(late.state, 'active');
  // A bug in whole degrees that the aircraft does not take.
  const whole = coupled('whole-degrees');
  assert.equal(whole.update(want(90.4), on(80), FLOWN, 0), 90);
  whole.readBack(91, BUG_GRACE_MS);
  whole.update(want(90.4), on(80), FLOWN, BUG_GRACE_MS + BUG_TAKEN_MS);
  assert.equal(whole.disengaged, 'bug-not-taken', 'a degree beside what was asked is not what was asked');
});

test('a simulator that is to say where the bug is and says nothing: the unit lets go, and does not blame the pilot', () => {
  // The profile names a place to read the bug from, and the simulator has nothing there.
  const silent = coupled();
  assert.equal(silent.watched, true);
  assert.equal(silent.update(want(90), on(80), FLOWN, 0), 90);
  silent.readBack(null, 500);
  assert.equal(silent.shownMag, null);
  assert.equal(silent.update(want(91), on(80), FLOWN, BUG_GRACE_MS - 1), 91, 'within the grace the unit steers on');
  silent.readBack(null, BUG_GRACE_MS);
  assert.equal(silent.update(want(92), on(80), FLOWN, BUG_GRACE_MS), null, 'after it, no more commands');
  assert.equal(silent.state, 'active');
  silent.update(want(92), on(80), FLOWN, BUG_GRACE_MS + BUG_TAKEN_MS - 1);
  assert.equal(silent.state, 'active');
  silent.update(want(92), on(80), FLOWN, BUG_GRACE_MS + BUG_TAKEN_MS);
  assert.equal(silent.state, 'off');
  assert.equal(silent.disengaged, 'bug-not-taken');

  // The bug was shown where the unit put it, and then the simulator stops saying: that is no hand on the bug either.
  const lost = settledOn90();
  lost.readBack(null, 5000);
  lost.update(want(90), on(90), FLOWN, 5000);
  assert.equal(lost.state, 'active');
  lost.update(want(90), on(90), FLOWN, 6000);
  assert.equal(lost.state, 'off');
  assert.equal(lost.disengaged, 'bug-not-taken');
  // It says where the bug is again in time: the doubt is gone.
  const back = settledOn90();
  back.readBack(null, 5000);
  back.update(want(90), on(90), FLOWN, 5500);
  back.readBack(90, 5800);
  assert.equal(back.shownMag, 90);
  back.update(want(90), on(90), FLOWN, 9000);
  assert.equal(back.state, 'active');

  // A coupling that is told nothing at all of the bug (nothing has been heard of the autopilot yet) is not held to this.
  const untold = coupled();
  assert.equal(untold.update(want(90), on(80), FLOWN, 0), 90);
  assert.equal(untold.update(want(95), on(80), FLOWN, 60_000), 95);
  assert.equal(untold.state, 'active');
  // Another way to the bug begins without the silence of the one before.
  silent.attach('fractional', true);
  assert.equal(silent.engage(), true);
  assert.equal(silent.update(want(90), on(80), FLOWN, 100_000), 90);
  assert.equal(silent.update(want(95), on(80), FLOWN, 160_000), 95);
  assert.equal(silent.state, 'active');
});

test('a bug stands on its steps, and is where it was put if it is shown within its tolerance of that', () => {
  assert.equal(onBugStep(123.44, 'fractional'), 123.4);
  near(onBugStep(123.46, 'fractional'), 123.5, 1e-9);
  assert.equal(onBugStep(123.5, 'whole-degrees'), 124);
  assert.equal(onBugStep(359.96, 'fractional'), 0, 'a whole circle is north');
  assert.equal(onBugStep(359.6, 'whole-degrees'), 0);
  assert.equal(onBugStep(-0.4, 'whole-degrees'), 0);
  near(onBugStep(-10.04, 'fractional'), 350, 1e-9);

  // Three quarters of a degree either way, whatever steps the bug takes.
  assert.equal(bugStandsOn(90.74, 90), true);
  assert.equal(bugStandsOn(90.75, 90), true, 'three quarters to the hair is still on it');
  assert.equal(bugStandsOn(89.25, 90), true);
  assert.equal(bugStandsOn(90.76, 90), false);
  assert.equal(bugStandsOn(89.26, 90), true);
  assert.equal(bugStandsOn(89.24, 90), false);
  assert.equal(bugStandsOn(90, 90), true);
  assert.equal(bugStandsOn(359.9, 0.1), true, 'across north');
  assert.equal(bugStandsOn(0.5, 359.9), true);
  assert.equal(bugStandsOn(0.7, 359.9), false);
  assert.equal(bugStandsOn(180, 0), false);
});
