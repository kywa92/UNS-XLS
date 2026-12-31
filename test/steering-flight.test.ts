/**
 * The unit steers the built-in flight model: the closed-loop flights.
 *
 * Each flight is the whole unit (the leg, the wind, the steering, the coupling) and an aircraft that
 * does nothing but follow its heading bug, as an autopilot in heading mode does. What is held is how
 * near the aircraft stays to the leg: on a straight leg, round a corner, in strong winds, with a bug
 * that moves in whole degrees, with commands that arrive late.
 *
 * The bounds are what the flights showed when they were first flown, with room to spare, and well
 * inside what the plan asks of a real simulator (a tenth of a mile on a straight leg, two tenths
 * beyond the new leg after a turn at 250 knots). The figures in the messages are for whoever sees one fail.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { planWaypoint } from '../src/core/fpl/plans.ts';
import { advance, bearingTrue, turnAngle, wrap360 } from '../src/core/geo/course.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import { leadDistanceNm, turnRadiusNm, turnTowards } from '../src/core/guidance/turn.ts';
import { FlightModel } from '../src/core/sim/flight-model.ts';
import type { OwnshipSample, SlowState } from '../src/core/sim/types.ts';
import type { Corner, CornerOptions } from './support/corner.ts';
import { corner, crabbedHeading, fix, flyCorner, MEET } from './support/corner.ts';
import { SteeredFlight } from './support/steered.ts';
import { poweredUnit } from './support/unit.ts';
import type { ZigzagOptions } from './support/zigzag.ts';
import { flyZigzag, zigzag } from './support/zigzag.ts';

/** Sixty knots from four sides of a first leg that leads north-east (040), and still air. */
type Wind = readonly [fromTrue: number, kt: number, what: string];
const STILL: Wind = [0, 0, 'still air'];
const ON_THE_NOSE: Wind = [40, 60, 'on the nose'];
const FROM_THE_RIGHT: Wind = [130, 60, 'from the right'];
const FROM_BEHIND: Wind = [220, 60, 'from behind'];
const FROM_THE_LEFT: Wind = [310, 60, 'from the left'];
const WINDS: readonly Wind[] = [STILL, ON_THE_NOSE, FROM_THE_RIGHT, FROM_BEHIND, FROM_THE_LEFT];

/** How far before the waypoint a flight begins, so that the aircraft is settled on the leg when the turn comes. */
function runUp(tasKt: number): number {
  return tasKt > 400 ? 22 : tasKt > 200 ? 10 : 5;
}

// ---------------------------------------------------------------- corners

test('round a corner at 120, 250 and 450 knots, in still air and in sixty knots of wind from every side: on the first leg, round, and on the second', () => {
  // The most each speed is allowed: beyond the new leg on the outside of the turn, off it in the last minute flown,
  // and seconds from the leg change until it is within a tenth of a mile for good.
  const allowed: Record<number, { beyond: number; after: number; settled: number }> = {
    120: { beyond: 0.01, after: 0.01, settled: 75 },
    250: { beyond: 0.03, after: 0.02, settled: 120 },
    450: { beyond: 0.1, after: 0.04, settled: 220 },
  };
  let flights = 0;
  let worst = 0;
  for (const tasKt of [120, 250, 450]) {
    for (const turnDeg of [10, 30, 90, 115, -90]) {
      for (const [windFromTrue, windKt, what] of WINDS) {
        const c = corner({ tasKt, turnDeg, windFromTrue, windKt, beforeNm: runUp(tasKt), firstNm: 50, secondNm: tasKt > 400 ? 120 : 60 });
        const flown = flyCorner(c, tasKt > 400 ? 300 : 180);
        const which = `${tasKt} kt, ${turnDeg} degrees, ${what}`;
        assert.equal(c.toIdent(), 'CCC', which);
        assert.ok(flown.firstLegNm <= 0.01, `${which}: ${flown.firstLegNm.toFixed(3)} NM off the first leg`);
        assert.ok(flown.overshootNm <= (allowed[tasKt]?.beyond ?? 0), `${which}: ${flown.overshootNm.toFixed(3)} NM beyond the new leg`);
        assert.ok(flown.lastMinuteNm <= (allowed[tasKt]?.after ?? 0), `${which}: ${flown.lastMinuteNm.toFixed(3)} NM off the new leg at the end`);
        assert.ok(flown.settledSeconds <= (allowed[tasKt]?.settled ?? 0), `${which}: ${flown.settledSeconds} s to settle`);
        assert.ok(flown.commands > 10, `${which}: the unit moved the bug ${flown.commands} times`);
        assert.equal(c.cdu.system.coupling.state, 'active', which);
        // The aircraft did turn: it ends on the heading that holds the second leg in that wind.
        const holds = crabbedHeading(bearingTrue(c.model.position, c.to.position), tasKt, windFromTrue, windKt);
        assert.ok(Math.abs(turnAngle(holds, c.model.headingTrue)) < 1.5, `${which}: heading ${c.model.headingTrue.toFixed(1)}, and ${holds.toFixed(1)} holds the leg`);
        flights++;
        worst = Math.max(worst, flown.overshootNm);
      }
    }
  }
  assert.equal(flights, 75);
  assert.ok(worst > 0.01, `the largest swing beyond a new leg was ${worst.toFixed(3)} NM: the measure does measure`);
});

test('the wind moves the place where the turn begins, by a mile and more at 250 knots, and the aircraft comes out on the new leg all the same', () => {
  const turn = (windFromTrue: number, windKt: number): ReturnType<typeof flyCorner> => flyCorner(corner({ tasKt: 250, turnDeg: 90, windFromTrue, windKt, beforeNm: 10, firstNm: 50 }), 180);
  const still = turn(0, 0);
  // The first leg leads 040 and the second 130. Wind from 220 is behind the aircraft on the way in; from 040 it is on the nose.
  const behind = turn(220, 60);
  const ahead = turn(40, 60);
  const stillAir = leadDistanceNm(250, 90, 50);
  assert.ok(Math.abs(still.leadNm - stillAir) < 0.05, `in still air the leg changed ${still.leadNm.toFixed(2)} NM before the waypoint, and ${stillAir.toFixed(2)} is what was reckoned`);
  assert.ok(behind.leadNm > still.leadNm + 0.7, `with sixty knots behind, ${behind.leadNm.toFixed(2)} NM before it`);
  assert.ok(ahead.leadNm < still.leadNm - 0.6, `with sixty knots on the nose, ${ahead.leadNm.toFixed(2)} NM`);
  for (const flown of [still, behind, ahead]) assert.ok(flown.overshootNm < 0.03, `${flown.overshootNm.toFixed(3)} NM beyond the new leg`);

  // What that is worth: the same turn by a unit that is told nothing of the wind or the airspeed and can only see the drift.
  // On the way in, with the wind straight behind, it sees none. It comes out of the turn with sixty knots across and no word of it.
  const blind = (sample: OwnshipSample): OwnshipSample => ({ ...sample, tasKt: null, windFromTrue: null, windKt: null });
  const untold = flyCorner(corner({ tasKt: 250, turnDeg: 90, windFromTrue: 220, windKt: 60, beforeNm: 10, firstNm: 50, loop: { tamper: blind } }), 240);
  assert.ok(untold.overshootNm > 0.25, `told nothing of the wind, it swings ${untold.overshootNm.toFixed(2)} NM beyond the new leg`);
  assert.ok(untold.lastMinuteNm < 0.05, 'and is back on it once the drift has shown the wind');
});

// --------------------------------------------------------- a straight leg

test('back onto a leg from the side: at 45 degrees to it at most, and with no swing through it', () => {
  // Seconds until the aircraft is within a tenth of a mile for good, from half a mile and from three miles to the right.
  const allowed: Record<number, [fromHalf: number, fromThree: number]> = { 120: [60, 250], 250: [70, 140], 450: [100, 170] };
  for (const tasKt of [120, 250, 450]) {
    for (const [windFromTrue, windKt, what] of [STILL, FROM_THE_RIGHT, FROM_THE_LEFT]) {
      for (const offNm of [0.5, 3, -3]) {
        const c = corner({ tasKt, turnDeg: 1, firstNm: 200, beforeNm: 150, offNm, windFromTrue, windKt });
        const course = bearingTrue(c.from.position, c.meet.position);
        let through = 0;
        let within = 0;
        let steepest = 0;
        c.flight.fly(360, (elapsed) => {
          const off = c.crossTrack();
          through = Math.max(through, -off * Math.sign(offNm));
          if (Math.abs(off) > 0.1) within = elapsed;
          steepest = Math.max(steepest, Math.abs(turnAngle(course, c.model.sample().trackTrue)));
        });
        const which = `${tasKt} kt, ${offNm} NM to the side, ${what}`;
        const limit = allowed[tasKt]?.[Math.abs(offNm) < 1 ? 0 : 1] ?? 0;
        assert.ok(through <= 0.03, `${which}: ${through.toFixed(3)} NM through the leg`);
        assert.ok(within <= limit, `${which}: within a tenth of a mile after ${within.toFixed(0)} s`);
        assert.ok(within > 10, `${which}: and not at once, which would be no test`);
        assert.ok(steepest <= 46.5, `${which}: the steepest it came back was ${steepest.toFixed(1)} degrees`);
        assert.ok(Math.abs(c.crossTrack()) < 0.02, `${which}: ${c.crossTrack().toFixed(3)} NM off after six minutes`);
      }
    }
  }
  // From far enough off for the aircraft to settle on it, the way back is 45 degrees to the leg: over the ground, whatever the wind.
  for (const [windFromTrue, windKt, what] of [STILL, FROM_THE_RIGHT, FROM_BEHIND]) {
    const c = corner({ tasKt: 120, turnDeg: 1, firstNm: 200, beforeNm: 150, offNm: 8, windFromTrue, windKt });
    const course = bearingTrue(c.from.position, c.meet.position);
    c.flight.fly(90);
    const coming = turnAngle(course, c.model.sample().trackTrue);
    assert.ok(Math.abs(coming + 45) < 0.5, `eight miles to the right at 120 kt, ${what}: after a minute and a half the track is ${coming.toFixed(1)} degrees from the leg's`);
    assert.ok(c.crossTrack() > 3, 'and the aircraft is still miles away');
  }
});

test('the unit begins to steer an aircraft whose nose is along the leg in a strong crosswind', () => {
  // The heading that the aircraft has is not the one it needs: it is carried off while it turns into the wind, and comes back.
  for (const [tasKt, windKt, carried] of [[120, 60, 0.2], [250, 60, 0.2], [450, 100, 0.5]] as const) {
    const c = corner({ tasKt, turnDeg: 5, firstNm: 200, beforeNm: 150, windFromTrue: 130, windKt, headingTrue: 40 });
    let worst = 0;
    c.flight.fly(360, () => {
      worst = Math.max(worst, Math.abs(c.crossTrack()));
    });
    const which = `${tasKt} kt, ${windKt} kt across`;
    assert.ok(worst > 0.05 && worst <= carried, `${which}: carried ${worst.toFixed(3)} NM off`);
    assert.ok(Math.abs(c.crossTrack()) < 0.02, `${which}: ${c.crossTrack().toFixed(3)} NM off after six minutes`);
    const holds = crabbedHeading(bearingTrue(c.model.position, c.meet.position), tasKt, 130, windKt);
    assert.ok(Math.abs(turnAngle(holds, c.model.headingTrue)) < 0.5, `${which}: on ${c.model.headingTrue.toFixed(1)}, and ${holds.toFixed(1)} holds the leg`);
    assert.ok(Math.abs(turnAngle(40, holds)) > 12, 'a crab worth the name');
  }
});

// ------------------------------------------- what stands between the two

test('a heading bug in whole degrees, commands that arrive late, and samples that come unevenly or seldom', () => {
  // Beyond the new leg, and off either leg once on it, in nautical miles at 120 and 250 knots; twice that at 450.
  // Flown first, the worst of these was 0.005 at 250 knots and 0.023 at 450.
  const kinds: Array<[string, CornerOptions['loop'], beyond: number, after: number]> = [
    ['a bug in whole degrees', { bug: 'whole-degrees' }, 0.01, 0.02],
    ['commands 300 ms late', { latencyMs: 300 }, 0.01, 0.02],
    ['two samples a second', { stepSeconds: 0.5 }, 0.01, 0.02],
    ['samples up to 40 % early or late', { jitter: 0.4 }, 0.01, 0.02],
    ['all of it at once, five samples a second', { bug: 'whole-degrees', latencyMs: 300, stepSeconds: 0.2, jitter: 0.4 }, 0.02, 0.02],
  ];
  for (const tasKt of [120, 250, 450]) {
    for (const [what, loop, beyond, after] of kinds) {
      const c = corner({ tasKt, turnDeg: 90, windFromTrue: 220, windKt: 60, beforeNm: runUp(tasKt), firstNm: 50, secondNm: tasKt > 400 ? 120 : 60, loop });
      const flown = flyCorner(c, tasKt > 400 ? 300 : 180);
      const which = `${tasKt} kt, ${what}`;
      const scale = tasKt > 400 ? 2 : 1;
      assert.equal(c.toIdent(), 'CCC', which);
      assert.ok(flown.firstLegNm <= after * scale, `${which}: ${flown.firstLegNm.toFixed(3)} NM off the first leg`);
      assert.ok(flown.overshootNm <= beyond * scale, `${which}: ${flown.overshootNm.toFixed(3)} NM beyond the new leg`);
      assert.ok(flown.lastMinuteNm <= after * scale, `${which}: ${flown.lastMinuteNm.toFixed(3)} NM off the new leg at the end`);
      assert.equal(c.cdu.system.coupling.state, 'active', `${which}: and the unit never took its own late or rounded bug for the pilot's hand`);
      if (loop?.bug === 'whole-degrees') {
        assert.ok(c.flight.commands.every((command) => Number.isInteger(command.bug)), `${which}: every command a whole degree`);
        assert.ok(c.flight.commands.length < 150, `${which}: ${c.flight.commands.length} commands, a fraction of what a finer bug takes`);
      }
      // Never more than five commands in a second.
      const times = c.flight.commands.map((command) => command.at);
      for (let i = 5; i < times.length; i++) assert.ok((times[i] ?? 0) - (times[i - 5] ?? 0) >= 0.99, `${which}: six commands within ${((times[i] ?? 0) - (times[i - 5] ?? 0)).toFixed(2)} s`);
    }
  }
});

test('a bug that is read back once a second, as from MSFS, and commands that take a while to be shown: nobody\'s hand is seen on it', () => {
  // Found by review. With commands shown a second and a half late or more, every second flight ended with the unit letting go in a turn.
  for (const latencyMs of [300, 1500, 2500]) {
    for (const bug of ['fractional', 'whole-degrees'] as const) {
      for (const readBackFromMs of [0, 300, 600, 900]) {
        const { cdu, beyondNm } = flyZigzag({ tasKt: 250, turns: 3, legNm: 14, windFromTrue: 200, windKt: 40, loop: { latencyMs, bug, readBackFromMs } });
        const what = `${bug}, shown ${latencyMs} ms late, read from ${readBackFromMs} ms on`;
        assert.deepEqual([cdu.system.coupling.state, cdu.system.coupling.disengaged], ['active', null], what);
        assert.equal(beyondNm.length, 3, what);
      }
    }
  }
});

test('an aircraft that keeps its heading bug in whole degrees, although its simulator takes tenths: the unit steers it all the same, and never takes the rounding for the pilot\'s hand', () => {
  // The way to the bug says tenths, as X-Plane's does, and the unit asks for tenths. The aircraft keeps the nearest whole
  // degree of what it is given, and that is what the simulator shows. Flown first with three tenths of a degree allowed
  // between what was asked and what is shown, the unit let go within half a minute, most often saying "moved by hand".
  // Flown with three quarters, the worst of these was 0.009 NM at 250 knots and 0.034 at 450.
  for (const tasKt of [120, 250, 450]) {
    for (const [windFromTrue, windKt, what] of [FROM_BEHIND, STILL, FROM_THE_RIGHT]) {
      const c = corner({ tasKt, turnDeg: 90, windFromTrue, windKt, beforeNm: runUp(tasKt), firstNm: 50, secondNm: tasKt > 400 ? 120 : 60 });
      const asked: number[] = [];
      c.cdu.onHeadingBug((heading) => {
        asked.push(heading);
        c.model.setHeadingBug(Math.round(heading));
      });
      const flown = flyCorner(c, tasKt > 400 ? 300 : 180);
      const which = `${tasKt} kt, ${what}`;
      const bound = tasKt > 400 ? 0.06 : 0.02;
      assert.equal(c.toIdent(), 'CCC', which);
      assert.equal(c.cdu.system.coupling.state, 'active', `${which}: the unit steers to the end`);
      assert.equal(c.cdu.system.steeringPanel().disengaged, null, which);
      assert.ok(asked.filter((heading) => !Number.isInteger(heading)).length > asked.length / 2, `${which}: the unit went on asking for tenths`);
      assert.ok(Number.isInteger(c.model.headingBugMag), `${which}: and the aircraft kept whole degrees`);
      assert.ok(flown.firstLegNm <= bound, `${which}: ${flown.firstLegNm.toFixed(3)} NM off the first leg`);
      assert.ok(flown.overshootNm <= bound, `${which}: ${flown.overshootNm.toFixed(3)} NM beyond the new leg`);
      assert.ok(flown.lastMinuteNm <= bound, `${which}: ${flown.lastMinuteNm.toFixed(3)} NM off the new leg at the end`);
    }
  }
});

// ----------------------------------------------------------- sharp turns

test('a turn of more than 120 degrees is begun at the waypoint: the aircraft swings wide and comes back', () => {
  for (const [tasKt, settled] of [[120, 160], [250, 260]] as const) {
    const c = corner({ tasKt, turnDeg: 150, beforeNm: runUp(tasKt), firstNm: 50, secondNm: 90 });
    const flown = flyCorner(c, 420);
    assert.ok(flown.leadNm < 0.05, `${tasKt} kt: the leg changed ${flown.leadNm.toFixed(3)} NM from the waypoint`);
    // It cannot do otherwise: a turn of 150 degrees takes a diameter and more.
    assert.ok(flown.overshootNm > turnRadiusNm(tasKt), `${tasKt} kt: ${flown.overshootNm.toFixed(2)} NM beyond the new leg`);
    assert.ok(flown.settledSeconds <= settled, `${tasKt} kt: ${flown.settledSeconds} s to settle`);
    assert.ok(flown.lastMinuteNm < 0.02, `${tasKt} kt: ${flown.lastMinuteNm.toFixed(3)} NM off at the end`);
  }
});

// ---------------------------------------------------------------- direct

/** Fly north for twenty seconds, then go direct to a place a bearing and a distance from the aircraft, and fly on. */
function goDirect(options: Omit<CornerOptions, 'turnDeg'>, bearingFromAircraft: number, distance: number, seconds: number): {
  c: Corner; turnedDeg: number; againstDeg: number; joinedAfter: number | null; besideAtTheEndNm: number; worstAfterNm: number; firstBug: number; headingAtDirect: number;
} {
  const c = corner({ courseTrue: 0, beforeNm: 30, firstNm: 60, ...options, turnDeg: 10 });
  c.flight.fly(20);
  const there = fix('ZZZ', advance(c.model.position, bearingFromAircraft, distance));
  const before = c.flight.commands.length;
  const headingAtDirect = c.model.sample().headingMag;
  assert.equal(c.cdu.system.directTo(planWaypoint(there)), 'done');
  const out = { c, turnedDeg: 0, againstDeg: 0, joinedAfter: null as number | null, besideAtTheEndNm: 0, worstAfterNm: 0, firstBug: Number.NaN, headingAtDirect };
  let last = c.model.headingTrue;
  c.flight.fly(seconds, (elapsed) => {
    const step = turnAngle(last, c.model.headingTrue);
    last = c.model.headingTrue;
    out.turnedDeg += step;
    const joining = c.cdu.system.tracker.leg?.joining === true;
    if (joining && Math.sign(step) !== Math.sign(out.turnedDeg)) out.againstDeg += Math.abs(step);
    if (joining) out.besideAtTheEndNm = c.crossTrack();
    else if (out.joinedAfter === null) out.joinedAfter = elapsed;
    if (out.joinedAfter !== null && elapsed > out.joinedAfter + 5) out.worstAfterNm = Math.max(out.worstAfterNm, Math.abs(c.crossTrack()));
  });
  out.firstBug = c.flight.commands[before]?.bug ?? Number.NaN;
  return out;
}

test('direct to a waypoint straight behind: one turn the whole way, the bug walked round ahead of the aircraft, and the leg begins where the turn ends', () => {
  const still = goDirect({ tasKt: 250 }, 180, 40, 400);
  const { c } = still;
  assert.equal(c.toIdent(), 'ZZZ');
  // Flying north with 10 degrees of easterly variation: 350 on the compass. The bug was on that. A hand turns it ninety degrees in the
  // second the unit allows itself, on the way to 120 degrees ahead of the aircraft, round by the right.
  assert.ok(Math.abs(turnAngle(350, still.headingAtDirect)) < 0.5);
  assert.ok(Math.abs(turnAngle(80, still.firstBug)) < 1, `the first command after the direct-to puts the bug on ${still.firstBug}`);
  assert.ok(still.turnedDeg > 182 && still.turnedDeg < 192, `turned ${still.turnedDeg.toFixed(1)} degrees: half a circle, and the few more that the turn's own width takes`);
  assert.ok(still.againstDeg < 0.05, `never the other way (${still.againstDeg.toFixed(2)} degrees)`);
  assert.ok(still.joinedAfter !== null && still.joinedAfter > 60 && still.joinedAfter < 130, `the turn was over after ${still.joinedAfter?.toFixed(0)} s`);
  // Where the turn was reckoned to end when the pilot went direct, and where it did end.
  assert.ok(Math.abs(still.besideAtTheEndNm) < 0.15, `the aircraft came out of its turn ${still.besideAtTheEndNm.toFixed(3)} NM beside the leg as it had been reckoned`);
  assert.ok(still.worstAfterNm < 0.05, `and was never more than ${still.worstAfterNm.toFixed(3)} NM off the leg from then on`);
  const leg = c.cdu.system.tracker.leg;
  assert.equal(leg?.from, null, 'a leg flown direct');
  assert.equal(leg?.joining, false);
  // The leg begins well to the east of where the pilot went direct: the turn is four miles wide at 250 knots.
  const started = leg?.start ?? c.model.position;
  const width = 2 * turnRadiusNm(250);
  assert.ok(distanceNm(started, c.to.position) > 30, 'far from the old plan');
  const east = (started.lon - c.meet.position.lon) * 60 * Math.cos((35 * Math.PI) / 180);
  assert.ok(east > 0.9 * width && east < 1.2 * width, `the leg begins ${east.toFixed(2)} NM east of the old leg, and the turn is ${width.toFixed(2)} NM wide`);
});

test('direct to a waypoint behind, in strong winds and at other speeds, and to one off to the side', () => {
  const flights: Array<[what: string, options: Omit<CornerOptions, 'turnDeg'>, bearing: number, beside: number, after: number]> = [
    ['250 kt, 60 kt from the west, straight behind', { tasKt: 250, windFromTrue: 270, windKt: 60 }, 180, 0.15, 0.05],
    ['120 kt, 50 kt from the east, straight behind', { tasKt: 120, windFromTrue: 90, windKt: 50 }, 180, 0.1, 0.03],
    ['450 kt, 80 kt from behind, straight behind', { tasKt: 450, windFromTrue: 180, windKt: 80 }, 180, 0.6, 0.15],
    ['250 kt, still air, 100 degrees to the right', { tasKt: 250 }, 100, 0.1, 0.05],
    ['250 kt, 70 kt from the north-west, behind on the left', { tasKt: 250, windFromTrue: 315, windKt: 70 }, 225, 0.1, 0.05],
    ['120 kt, 40 kt, a degree left of straight behind', { tasKt: 120, windFromTrue: 200, windKt: 40 }, 181, 0.1, 0.03],
    ['450 kt, 100 kt across, a degree right of straight behind', { tasKt: 450, windFromTrue: 90, windKt: 100 }, 179, 0.6, 0.15],
  ];
  for (const [what, options, bearing, beside, after] of flights) {
    const flown = goDirect(options, bearing, 40, 500);
    assert.equal(flown.c.toIdent(), 'ZZZ', what);
    assert.ok(flown.joinedAfter !== null, `${what}: the turn came to an end`);
    assert.ok(Math.abs(flown.turnedDeg) > 90 && Math.abs(flown.turnedDeg) < 200, `${what}: turned ${flown.turnedDeg.toFixed(1)} degrees`);
    assert.ok(flown.againstDeg < 0.05, `${what}: ${flown.againstDeg.toFixed(2)} degrees against the turn`);
    assert.ok(Math.abs(flown.besideAtTheEndNm) < beside, `${what}: out of the turn ${flown.besideAtTheEndNm.toFixed(3)} NM beside the leg as reckoned`);
    assert.ok(flown.worstAfterNm < after, `${what}: ${flown.worstAfterNm.toFixed(3)} NM off the leg after the turn`);
    assert.equal(flown.c.cdu.system.coupling.state, 'active', what);
  }
});

test('direct to a waypoint too near to turn to: the aircraft comes round as near as it can and does not circle', () => {
  // A mile to the right, abeam, at 250 knots: the turn is two miles in radius.
  const flown = goDirect({ tasKt: 250 }, 90, 1, 300);
  const { c } = flown;
  assert.ok(flown.joinedAfter !== null && flown.joinedAfter < 60, `the turn towards it was given up after ${flown.joinedAfter?.toFixed(0)} s, abeam the waypoint`);
  assert.ok(Math.abs(flown.turnedDeg) < 100, `turned ${flown.turnedDeg.toFixed(0)} degrees in all: no circles`);
  // From then on it follows the leg as it was made, from where the pilot went direct through the waypoint, and on beyond it.
  assert.ok(Math.abs(c.crossTrack()) < 0.02, `${c.crossTrack().toFixed(3)} NM off that leg`);
  assert.equal(c.toIdent(), 'ZZZ', 'the waypoint has a discontinuity behind it: nothing follows by itself');
  assert.ok(c.cdu.system.listMessages().some((message) => message.text === 'NO AUTO LEG CHG'));
});

// ------------------------------------------------- aircraft that differ

test('Found while approaches were built: direct to a waypoint that the aircraft has just passed, it turns right round and is there before the plan goes on', () => {
  // The leg that such a turn ends on has the aircraft beyond its waypoint at first, and the unit took it to have been there.
  let flights = 0;
  for (const tasKt of [120, 250]) {
    for (const [windFromTrue, windKt, what] of [STILL, [90, 40, 'forty knots from the right'], [270, 40, 'forty knots from the left']] as Wind[]) {
      const radius = turnRadiusNm(tasKt);
      for (const away of [1.6, 2.2, 3]) {
        for (let bearing = 90; bearing <= 270; bearing += 30) {
          const unit = poweredUnit();
          const { cdu } = unit;
          const model = new FlightModel({ position: MEET, tasKt, windFromTrue, windKt, headingTrue: 0 });
          const flight = new SteeredFlight(unit, model);
          flight.fly(20); // the unit has seen the wind
          const at = advance(model.position, bearing, away * radius);
          // One that lies inside the turn is another matter: the test before this one.
          if (turnTowards(model.position, model.sample().trackTrue, at, cdu.system.steering.air ?? assert.fail()) === null) continue;
          cdu.system.plans.replace('active', [fix('AAA', at), fix('BBB', advance(at, 135, 30))].map(planWaypoint));
          cdu.system.directToPlan(0);
          cdu.setSteering(true);
          let nearest = Number.POSITIVE_INFINITY;
          let seconds = 0;
          for (let after = 0; seconds < 400 && after < 60; ) {
            flight.fly(1);
            nearest = Math.min(nearest, distanceNm(model.position, at));
            if (cdu.system.tracker.leg?.to.ident === 'AAA') seconds += 1;
            else after += 1;
          }
          const which = `${tasKt} kt, ${what}, ${away} turning radii away at ${bearing} degrees: ${nearest.toFixed(2)} NM from it after ${seconds} s`;
          assert.equal(cdu.system.tracker.leg?.to.ident, 'BBB', which);
          // As near as the turn to the next leg cuts the corner: a turn of 120 degrees passes its waypoint at one radius, and no sharper one is begun early.
          assert.ok(nearest < 1.02 * radius, which);
          assert.ok(seconds > 10, which);
          flights += 1;
        }
      }
    }
  }
  assert.ok(flights > 100, `${flights} flights`);
});

test('an aircraft that banks fifteen degrees where twenty-five were reckoned with: the first turn is wide, and the next is not', () => {
  // Three legs: a right angle to the right, then one to the left.
  const c = corner({ tasKt: 250, turnDeg: 90, beforeNm: 10, firstNm: 50, secondNm: 40, model: { bankLimitDeg: 15 } });
  const last = fix('DDD', advance(c.to.position, wrap360(c.leavingTrue - 90), 60));
  assert.equal(c.cdu.system.plans.insert('active', 3, planWaypoint(last)), true);
  assert.equal(c.cdu.system.tracker.turnProfile.bankLimitDeg, 25);
  const first = flyCorner(c, 200);
  assert.ok(first.overshootNm > 0.7, `the first turn: ${first.overshootNm.toFixed(2)} NM beyond the new leg`);
  // The aircraft held fifteen degrees while the bug stood far ahead of it, and that is what the unit reckons with now.
  const learned = c.cdu.system.tracker.turnProfile;
  assert.ok(Math.abs(learned.bankLimitDeg - 15) < 0.3, `learned ${learned.bankLimitDeg.toFixed(2)} degrees`);
  assert.equal(learned.turnRateLimit, 3);
  assert.equal(c.cdu.system.steeringPanel().turnsFrom, 'aircraft');
  assert.ok(Math.abs((c.cdu.system.steeringPanel().turnBankDeg ?? 0) - 15) < 0.3);

  let beyond = 0;
  let changed = false;
  c.flight.fly(700, () => {
    if (c.toIdent() !== 'DDD') return;
    changed = true;
    // A left turn swings out to the right of the new leg.
    beyond = Math.max(beyond, c.crossTrack());
  });
  assert.equal(changed, true);
  assert.ok(beyond < 0.03, `the second turn: ${beyond.toFixed(3)} NM beyond the new leg`);
  assert.ok(Math.abs(c.crossTrack()) < 0.02);

  // Another aircraft comes with another link: the ordinary figures again.
  c.cdu.simAttach({ kind: 'internal', label: 'DEMO FLIGHT', headingBug: 'fractional' });
  assert.equal(c.cdu.system.tracker.turnProfile.bankLimitDeg, 25);
  assert.equal(c.cdu.system.steeringPanel().turnsFrom, 'usual');
});

/** What the unit has to hold the aircraft to at 250 knots, beyond a new leg. */
const OVERSHOOT_LIMIT_NM = 0.2;

test('autopilots that turn otherwise than was reckoned with: known after one turn, whatever is different about them, and within the limit from then on', () => {
  const TURN = 9.80665 / (1852 / 3600) / (Math.PI / 180);
  // What each swings beyond the first new leg, at 250 knots, is what the unit cannot help: it has not seen this autopilot turn.
  const autopilots: Array<[string, ZigzagOptions['model'], NonNullable<ZigzagOptions['loop']>]> = [
    ['banks 15 degrees', { bankLimitDeg: 15 }, {}],
    ['begins to roll out with forty degrees to go', { bankPerDegree: 0.6 }, {}],
    ['the same, with a bug in whole degrees', { bankPerDegree: 0.6 }, { bug: 'whole-degrees' }],
    ['gentle in everything, and a second late', { bankLimitDeg: 15, rollRateDegPerSec: 2, bankPerDegree: 0.7 }, { latencyMs: 1000 }],
    ['asks for a rate of turn', { bankLimitDeg: 22, law: (left, { tasKt }) => Math.atan(((left / 12) * tasKt) / TURN) / (Math.PI / 180) }, {}],
    ['takes the rate of turn off', { law: (left, { turnRateDegPerSec }) => 1.2 * left - 4 * turnRateDegPerSec }, {}],
    ['does nothing for the last degree', { law: (left) => (Math.abs(left) < 1 ? 0 : left - Math.sign(left)) }, {}],
    ['banks 20 degrees and rolls out early, in rough air', { bankLimitDeg: 20, bankPerDegree: 0.8, roughAirDegPerSec: 2.5 }, {}],
  ];
  for (const [what, model, loop] of autopilots) {
    for (const [windFromTrue, windKt, wind] of [STILL, FROM_BEHIND]) {
      const flown = flyZigzag({ tasKt: 250, turns: 3, windFromTrue, windKt: Math.min(windKt, 40), loop, ...(model === undefined ? {} : { model }) });
      const which = `${what}, ${wind}`;
      const [first, ...rest] = flown.beyondNm;
      assert.equal(flown.beyondNm.length, 3, which);
      assert.ok(Math.max(...rest) <= OVERSHOOT_LIMIT_NM, `${which}: ${flown.beyondNm.map((nm) => nm.toFixed(3)).join(', ')} NM beyond the new leg in turn`);
      assert.ok(Math.max(...rest) <= Math.max(0.15, (first ?? 0) / 2), `${which}: the turns after the first are the better for it: ${flown.beyondNm.map((nm) => nm.toFixed(3)).join(', ')}`);
      assert.ok(flown.lateNm < 0.1, `${which}: ${flown.lateNm.toFixed(3)} NM off a leg in the last third of it`);
      assert.equal(flown.cdu.system.coupling.state, 'active', which);
      assert.equal(flown.cdu.system.steeringPanel().turnsFrom, 'aircraft', which);
    }
  }
});

test('an aircraft that does not say what its autopilot does: its turns say it, while the unit steers it', () => {
  // As with an add-on aircraft whose panel is its own. Until this was so, every turn of it was as wide as the first.
  const silent = (state: SlowState): SlowState => ({ ...state, autopilot: { ...state.autopilot, engaged: null, headingMode: null } });
  const { beyondNm, cdu } = flyZigzag({ tasKt: 250, turns: 3, model: { bankLimitDeg: 15, bankPerDegree: 1 }, loop: { tamperSlow: silent } });
  assert.ok((beyondNm[0] ?? 0) > 0.8, `${beyondNm[0]?.toFixed(3)} NM beyond the first new leg`);
  assert.ok((beyondNm[1] ?? 1) < 0.02 && (beyondNm[2] ?? 1) < 0.02, `and then ${beyondNm.slice(1).map((nm) => nm.toFixed(3)).join(' and ')}`);
  assert.equal(cdu.system.steeringPanel().turnsFrom, 'aircraft');
  // With the steering off nothing is known of who turns it and towards what: the pilot's turns by hand teach nothing.
  const c = corner({ tasKt: 250, turnDeg: 10, firstNm: 200, beforeNm: 190, steer: false, model: { bankLimitDeg: 15 }, loop: { tamperSlow: silent } });
  c.model.setHeadingBug(wrap360(c.model.headingBugMag + 90));
  c.flight.fly(120);
  assert.equal(c.cdu.system.tracker.turnProfile.bankLimitDeg, 25);
});

test('the pilot turns the aircraft with the bug before the unit steers it: the unit has seen how it turns, and its first turn is right', () => {
  for (const [what, model, loop, unseen] of [
    ['banks 15 degrees', { bankLimitDeg: 15 }, {}, 1],
    ['gentle in everything, and a second late', { bankLimitDeg: 15, rollRateDegPerSec: 2, bankPerDegree: 0.7 }, { latencyMs: 1000 }, 1.2],
    ['banks 20 degrees, with a bug in whole degrees', { bankLimitDeg: 20, bankPerDegree: 1 }, { bug: 'whole-degrees' }, 0.2],
  ] as const) {
    const without = flyZigzag({ tasKt: 250, turns: 1, model, loop });
    assert.ok((without.beyondNm[0] ?? 0) > unseen, `${what}: ${without.beyondNm[0]?.toFixed(3)} NM beyond the leg for an autopilot that the unit has not seen turn`);
    const flown = flyZigzag({ tasKt: 250, turns: 1, model, loop, pilotTurnsFirst: true });
    assert.ok((flown.beyondNm[0] ?? 1) < 0.1, `${what}: ${flown.beyondNm[0]?.toFixed(3)} NM`);
    assert.equal(flown.cdu.system.coupling.state, 'active', what);
  }
});

test('an aircraft that was seen turning only at the speed of a climb: its first corner at 250 knots is not wide for it', () => {
  // It banks 15 degrees at any speed. At 140 knots that could as well be a limit on the rate of turn, and then it would bank 25 at 250 knots. Taken so, the
  // corner was a mile wide, though the pilot had turned once after the takeoff.
  for (const model of [{ bankLimitDeg: 15 }, { turnRateLimit: 2 }]) {
    const c = corner({ tasKt: 250, turnDeg: 90, firstNm: 120, beforeNm: 60, secondNm: 80, steer: false, model });
    c.model.tasKt = 140;
    for (const degrees of [60, -60]) {
      c.model.setHeadingBug(wrap360(c.model.headingBugMag + degrees));
      c.flight.fly(70);
    }
    assert.equal(c.cdu.system.steeringPanel().turnsFrom, 'aircraft');
    // On the leg, thirty miles before the waypoint: nothing more of its turns is seen before the corner.
    c.model.tasKt = 250;
    c.model.position = advance(MEET, 220, 30);
    c.flight.fly(20);
    c.cdu.setSteering(true);
    assert.ok(c.flight.flyUntil(() => c.toIdent() === 'CCC', 900));
    let beyondNm = 0;
    c.flight.fly(240, () => void (beyondNm = Math.max(beyondNm, -(c.cdu.system.tracker.state(c.model.position)?.crossTrackNm ?? 0))));
    assert.ok(beyondNm < 0.05, `${JSON.stringify(model)}: ${beyondNm.toFixed(3)} NM beyond the new leg`);
    // And by then it is known which of the two it was.
    const { bankLimitDeg, turnRateLimit } = c.cdu.system.tracker.turnProfile;
    if ('bankLimitDeg' in model) assert.ok(Math.abs(bankLimitDeg - 15) < 0.5, `${bankLimitDeg}`);
    else assert.ok(bankLimitDeg > 23 && Math.abs(turnRateLimit - 2) < 0.1, `${bankLimitDeg} degrees, ${turnRateLimit} a second`);
  }
});

test('an aircraft whose autopilot holds it five degrees beside its bug: off the leg at first, and on it once that has been seen', () => {
  const c = corner({ tasKt: 250, turnDeg: 5, firstNm: 200, beforeNm: 150, model: { bugOffsetDeg: 5 } });
  let early = 0;
  let late = 0;
  c.flight.fly(720, (elapsed) => {
    const off = Math.abs(c.crossTrack());
    if (elapsed > 20 && elapsed < 60) early = Math.max(early, off);
    if (elapsed > 600) late = Math.max(late, off);
  });
  assert.ok(early > 0.1, `in the first minute ${early.toFixed(3)} NM off: the aircraft has to stand beside the leg for the unit to ask for five degrees more`);
  assert.ok(late < 0.01, `after ten minutes ${late.toFixed(3)} NM`);
  assert.ok(Math.abs(c.cdu.system.coupling.trimDeg - 5) < 0.1, `the unit has seen ${c.cdu.system.coupling.trimDeg.toFixed(2)} degrees`);
  // The bug stands five degrees to the left of the heading the unit wants.
  const panel = c.cdu.system.steeringPanel();
  assert.ok(Math.abs(turnAngle(panel.bugMag ?? 0, panel.headingMag ?? 0) - 5) < 0.2);
});

// ------------------------------------------------ what the simulator says

test('rough air does not teach the unit an offset that is not there', () => {
  for (const bugOffsetDeg of [0, 4]) {
    const flight = zigzag({ tasKt: 250, turns: 1, legNm: 40, windFromTrue: 130, windKt: 40, model: { roughAirDegPerSec: 3, bugOffsetDeg } });
    let [sum, looks] = [0, 0];
    for (let s = 1; flight.second(); s++) {
      if (s < 200) continue;
      const wrong = flight.cdu.system.coupling.trimDeg - bugOffsetDeg;
      assert.ok(Math.abs(wrong) < 1.2, `after ${s} seconds, settling ${bugOffsetDeg} beside its bug: ${wrong.toFixed(2)} wrong`);
      sum += wrong;
      looks += 1;
    }
    assert.ok(Math.abs(sum / looks) < 0.35, `settling ${bugOffsetDeg} beside its bug: ${(sum / looks).toFixed(2)} wrong on average`);
    assert.ok(flight.lateNm < 0.06, `${flight.lateNm.toFixed(3)} NM off, late on the legs`);
  }
});

test('an aircraft that comes to its heading slowly is not taken for one that settles beside its bug, on its way onto a leg or round a corner', () => {
  for (const tasKt of [250, 450]) {
    for (const [bugOffsetDeg, bankPerDegree] of [[0, 0.8], [0, 1.25], [5, 1]] as const) {
      const what = `${tasKt} knots, ${bankPerDegree} degrees of bank for each degree, ${bugOffsetDeg} beside its bug`;
      const flight = zigzag({ tasKt, turns: 2, windFromTrue: 220, windKt: 40, offNm: 1, model: { bankPerDegree, bugOffsetDeg } });
      // From the second corner on: by then the unit knows how slowly this aircraft comes to its heading.
      let farthest = 0;
      while (flight.second()) {
        const beside = flight.cdu.system.coupling.trimDeg - bugOffsetDeg;
        if (flight.beyondNm.length > 1 && Math.abs(beside) > Math.abs(farthest)) farthest = beside;
      }
      assert.ok(Math.abs(farthest) < 0.2, `${what}: an offset that is ${farthest.toFixed(2)} degrees wrong was believed in`);
      assert.ok(flight.lateNm < 0.1, `${what}: ${flight.lateNm.toFixed(3)} NM off a leg in the last third of it`);
    }
  }
});

test('a simulator that says nothing of the wind, or the wrong thing: the aircraft shows the unit, and the turn is flown as with the right wind', () => {
  const says: Array<[string, (sample: OwnshipSample) => OwnshipSample, firstLeg: number]> = [
    ['calm, in sixty knots', (sample) => ({ ...sample, windFromTrue: 0, windKt: 0 }), 0.3],
    ['the wind the wrong way round', (sample) => ({ ...sample, windFromTrue: wrap360((sample.windFromTrue ?? 0) + 180) }), 0.8],
    ['no wind at all', (sample) => ({ ...sample, windFromTrue: null, windKt: null }), 0.3],
    ['no true airspeed', (sample) => ({ ...sample, tasKt: null }), 0.01],
    ['no bank', (sample) => ({ ...sample, bankDeg: null }), 0.01],
  ];
  for (const [what, tamper, firstLeg] of says) {
    for (const windFromTrue of [220, 130]) {
      const c = corner({ tasKt: 250, turnDeg: 90, windFromTrue, windKt: 60, beforeNm: 25, firstNm: 50, loop: { tamper } });
      const flown = flyCorner(c, 240);
      const which = `${what}, wind from ${windFromTrue}`;
      // What it costs: the aircraft is carried off the first leg while the unit finds the wind out. Nothing, where the wind is along the leg.
      assert.ok(flown.firstLegNm <= (windFromTrue === 220 ? 0.01 : firstLeg), `${which}: ${flown.firstLegNm.toFixed(3)} NM off the first leg`);
      assert.ok(flown.overshootNm <= 0.03, `${which}: ${flown.overshootNm.toFixed(3)} NM beyond the new leg`);
      assert.ok(flown.lastMinuteNm <= 0.02, `${which}: ${flown.lastMinuteNm.toFixed(3)} NM off at the end`);
    }
  }
});

// ------------------------------------------------------- the end of a plan

test('past the last waypoint the aircraft flies on along the leg', () => {
  const c = corner({ tasKt: 250, turnDeg: 30, beforeNm: 10, firstNm: 50, secondNm: 12, windFromTrue: 130, windKt: 40 });
  flyCorner(c, 60);
  assert.equal(c.toIdent(), 'CCC');
  // Twelve miles to the last waypoint, and on for another twenty.
  const passed = c.flight.flyUntil(() => (c.cdu.system.tracker.state(c.model.position)?.alongToGoNm ?? 1) < -20, 600);
  assert.equal(passed, true);
  assert.equal(c.toIdent(), 'CCC', 'nothing follows the last waypoint');
  assert.ok(Math.abs(c.crossTrack()) < 0.01, `${c.crossTrack().toFixed(3)} NM off the leg, twenty miles beyond its end`);
  assert.equal(c.cdu.system.coupling.state, 'active');
  assert.equal(c.cdu.system.steering.fault, null);
});

// ------------------------------------------------------------ a whole flight

test('a flight along a plan of five legs in a forty-knot wind, from the takeoff on: every leg in its turn, and never far from any', () => {
  // From KSNA by the plan's first waypoints towards the desert, with a sharp corner at the end: the turns are 13, 48, 62 and 110 degrees.
  const c = corner({ tasKt: 240, turnDeg: 13, courseTrue: 70, firstNm: 30, secondNm: 40, beforeNm: 29.9, windFromTrue: 300, windKt: 40, model: { onGround: true } });
  const { cdu, model, flight } = c;
  const third = fix('DDD', advance(c.to.position, wrap360(c.leavingTrue - 48), 50));
  const fourth = fix('EEE', advance(third.position, wrap360(bearingTrue(c.to.position, third.position) + 62), 35));
  const fifth = fix('FFF', advance(fourth.position, wrap360(bearingTrue(third.position, fourth.position) - 110), 45));
  for (const [index, waypoint] of [third, fourth, fifth].entries()) assert.equal(cdu.system.plans.insert('active', 3 + index, planWaypoint(waypoint)), true);

  // On the runway, pointing along the first leg, and asked to steer: the unit waits.
  flight.fly(5);
  assert.equal(cdu.system.coupling.state, 'armed');
  assert.equal(flight.commands.length, 0);
  assert.equal(c.toIdent(), 'BBB', 'the plan grew behind the waypoint being flown to, and the leg stands');

  // Off the ground. Each leg in its turn: how far the aircraft was from it at the most, once it had a minute and a half to come onto it.
  model.onGround = false;
  const legs: string[] = [];
  const settled = new Map<string, number>();
  let since = 0;
  let last = 0;
  const done = (): boolean => c.toIdent() === 'FFF' && (cdu.system.tracker.state(model.position)?.alongToGoNm ?? 1) < -2;
  for (let seconds = 0; seconds < 3600 && !done(); seconds += 1) {
    flight.fly(1, (elapsed) => {
      const to = c.toIdent();
      if (legs.at(-1) !== to) {
        legs.push(to);
        since = last + elapsed;
      }
      if (last + elapsed - since > 90) settled.set(to, Math.max(settled.get(to) ?? 0, Math.abs(c.crossTrack())));
    });
    last = seconds + 1;
  }
  assert.deepEqual(legs, ['BBB', 'CCC', 'DDD', 'EEE', 'FFF']);
  for (const [to, off] of settled) assert.ok(off < 0.02, `on the leg to ${to}: ${off.toFixed(3)} NM off at the most, a minute and a half after the turn onto it`);
  assert.equal(settled.size, 5);
  assert.equal(cdu.system.coupling.state, 'active');
  assert.equal(cdu.system.coupling.disengaged, null);
  assert.ok(Math.abs(cdu.system.coupling.trimDeg) < 0.1, 'an aircraft that settles on its bug is not taken to settle beside it');
  assert.equal(cdu.system.tracker.turnProfile.bankLimitDeg, 25, 'and one that turns as the ordinary one does has taught the unit nothing new');
  assert.deepEqual(cdu.system.listMessages().map((message) => message.text).filter((text) => text.startsWith('STRG')), []);
  // Two miles past the last waypoint, still on the leg, and SYSTEM MESSAGES says that nothing follows.
  assert.ok(Math.abs(c.crossTrack()) < 0.01);
  assert.ok(cdu.system.listMessages().some((message) => message.text === 'NO AUTO LEG CHG'));
  // The heading it holds is the one that holds the last leg in this wind.
  const course = bearingTrue(model.position, advance(fifth.position, bearingTrue(fourth.position, fifth.position), 50));
  assert.ok(Math.abs(turnAngle(crabbedHeading(course, 240, 300, 40), model.headingTrue)) < 1);
});
