/**
 * Holding patterns: how one is entered, where it lies, and how the unit flies it. First on paper, and then with the built-in aircraft, steered by its heading bug.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Cdu } from '../src/core/cdu/cdu.ts';
import { planWaypoint } from '../src/core/fpl/plans.ts';
import type { HoldingPattern } from '../src/core/fpl/shapes.ts';
import { advance, bearingTrue, turnAngle } from '../src/core/geo/course.ts';
import { arcSweepDeg, pathLengthNm } from '../src/core/geo/path.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import { drawnHold, entryOf, holdLegMinutes, holdLegNm, mostHoldingTasKt, parallelOutNm, racetrackOf, teardropOutNm } from '../src/core/guidance/holding.ts';
import { DEFAULT_TURN_PROFILE, turnRadiusNm, turnRateDegPerSec } from '../src/core/guidance/turn.ts';
import { CALM, windVelocity } from '../src/core/guidance/wind.ts';
import { approachNav, DRK } from './fixtures/approach.ts';
import { onApproach } from './support/approach.ts';
import { fix } from './support/corner.ts';
import type { InHold } from './support/hold.ts';
import { comingToHold, flyHold, hold, HOLD_AT } from './support/hold.ts';

const FIX = HOLD_AT.position;

/** The pattern that the aircraft is in now. */
function patternOf(cdu: Cdu): HoldingPattern | null {
  return cdu.system.tracker.holding?.hold ?? null;
}

function near(actual: number, expected: number, tolerance: number, message: string): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: ${actual} is not within ${tolerance} of ${expected}`);
}

// ------------------------------------------------------------------ on paper

test('the entry, by the course on which the aircraft comes to the waypoint: 70, 110 and 180 degrees', () => {
  // Right turns, inbound course north. The boundary runs 70 degrees from the inbound course.
  const right = hold(0, 'R');
  for (const [course, entry] of [[0, 'direct'], [290, 'direct'], [289, 'parallel'], [181, 'parallel'], [180, 'teardrop'], [111, 'teardrop'], [110, 'direct'], [45, 'direct']] as const) {
    assert.equal(entryOf(course, right), entry, `right turns, coming on ${course}`);
  }
  // Left turns: the same in a mirror.
  const left = hold(0, 'L');
  for (const [course, entry] of [[0, 'direct'], [70, 'direct'], [71, 'parallel'], [179, 'parallel'], [180, 'teardrop'], [249, 'teardrop'], [250, 'direct'], [315, 'direct']] as const) {
    assert.equal(entryOf(course, left), entry, `left turns, coming on ${course}`);
  }
  // It is the course against the inbound one that counts, whichever that is; and a plan that comes to the waypoint on it enters directly.
  assert.equal(entryOf(299, hold(299)), 'direct');
  assert.equal(entryOf(75, hold(300)), 'teardrop');
  assert.equal(entryOf(200, hold(300)), 'parallel');
});

test('the length of the inbound leg: a time at the speed over the ground, or a distance', () => {
  near(holdLegNm(hold(0), { tasKt: 180, wind: CALM }), 3, 1e-9, 'a minute at 180 knots');
  near(holdLegNm(hold(0, 'R', { minutes: 1.5 }), { tasKt: 180, wind: windVelocity(0, 60) }), 3, 1e-9, 'a minute and a half against sixty knots');
  near(holdLegNm(hold(0), { tasKt: 180, wind: windVelocity(180, 60) }), 4, 1e-9, 'a minute with it');
  assert.equal(holdLegNm(hold(0, 'R', { minutes: null, distanceNm: 7 }), { tasKt: 180, wind: windVelocity(0, 60) }), 7, 'a distance is a distance');
  near(holdLegMinutes(hold(0, 'R', { minutes: null, distanceNm: 6 }), { tasKt: 180, wind: windVelocity(0, 60) }) ?? 0, 3, 1e-9, 'which takes three minutes against that wind');
  assert.equal(holdLegMinutes(hold(0, 'R', { minutes: null, distanceNm: 6 }), { tasKt: 50, wind: windVelocity(0, 60) }), null, 'and for ever for an aircraft that is blown backwards');
  assert.ok(holdLegNm(hold(0), { tasKt: 50, wind: windVelocity(0, 60) }) > 0);
});

test('in still air the racetrack is one: two half circles, and two legs side by side', () => {
  for (const turn of ['R', 'L'] as const) {
    const side = turn === 'R' ? 1 : -1;
    const across = 2 * turnRadiusNm(180);
    const { legNm, inboundStart, outboundEnd, outboundStart, turnSeconds } = racetrackOf(FIX, hold(0, turn), { tasKt: 180, wind: CALM });
    near(legNm, 3, 1e-9, 'three miles');
    near(distanceNm(FIX, inboundStart), 3, 1e-6, 'before the waypoint');
    near(bearingTrue(FIX, inboundStart), 180, 1e-6, 'on the inbound course');
    near(distanceNm(inboundStart, outboundEnd), across, 0.005, 'the turn inbound begins two radii beside where it ends');
    near(turnAngle(90 * side, bearingTrue(inboundStart, outboundEnd)), 0, 0.5, `${turn}: on the holding side`);
    near(turnAngle(180, bearingTrue(outboundStart, outboundEnd)), 0, 0.5, 'and the outbound leg goes the other way');
    near(turnSeconds, 180 / turnRateDegPerSec(180), 0.1, 'and each turn takes a half circle at its rate');
  }
});

test('in a wind it lies where the wind brings the aircraft back onto the inbound course', () => {
  // Sixty seconds for a half circle at 150 knots, in which forty knots carry the aircraft two thirds of a mile.
  const drift = 40 / 60;
  const across = 2 * turnRadiusNm(150);
  const still = racetrackOf(FIX, hold(0), { tasKt: 150, wind: CALM });
  const blown = racetrackOf(FIX, hold(0), { tasKt: 150, wind: windVelocity(270, 40) });
  // From the left, towards the holding side: the turn away is wider, and the turn inbound has to begin nearer in than it would in still air.
  const besideOf = (place: { lat: number; lon: number }): number => distanceNm(FIX, place) * Math.sin((bearingTrue(FIX, place) * Math.PI) / 180);
  near(besideOf(still.outboundEnd), across, 0.02, 'in still air');
  assert.ok(besideOf(blown.outboundStart) > across + drift * 0.8, `the turn away ends ${besideOf(blown.outboundStart).toFixed(2)} NM to the side`);
  assert.ok(besideOf(blown.outboundEnd) < across - drift * 0.6, `and the turn inbound begins at ${besideOf(blown.outboundEnd).toFixed(2)}`);
});

test('a parallel entry goes out for the length of the leg, and for longer where the aircraft would not be back on the course in time', () => {
  const calm = { tasKt: 120, wind: CALM };
  assert.equal(parallelOutNm(hold(0, 'R', { minutes: null, distanceNm: 7 }), 7, calm), 7, 'a long leg is long enough');
  const blown = { tasKt: 180, wind: windVelocity(270, 40) };
  assert.ok(parallelOutNm(hold(0), 3, blown) > 3.8, 'a wind towards the holding side takes the aircraft further from the course');
  assert.ok(parallelOutNm(hold(0), 3, { tasKt: 180, wind: windVelocity(90, 40) }) < parallelOutNm(hold(0), 3, blown), 'and one from it does not');
  assert.equal(parallelOutNm(hold(0), 3, { ...blown }, { ...DEFAULT_TURN_PROFILE, bankLimitDeg: 0 }), 3, 'nothing is reckoned for an autopilot that does not turn');
});

test('the highest speed for holding: as high as the airspace allows for, in the air of the aircraft\'s height', () => {
  near(mostHoldingTasKt(0), 200, 1e-9, 'at sea level');
  // 259 knots, which is 230 indicated at eight thousand feet.
  near(mostHoldingTasKt(8000), 259, 0.6, 'at 8,000 feet');
  near(mostHoldingTasKt(6000), 200 / Math.sqrt(0.8359), 0.6, 'at 6,000 feet still 200 indicated');
  near(mostHoldingTasKt(14_001), 265 / Math.sqrt(0.6500), 1, 'above 14,000 it is 265');
  near(mostHoldingTasKt(40_000), 265 / Math.sqrt(0.2462), 3, 'and above the tropopause the air goes on thinning');
  assert.ok(mostHoldingTasKt(36_100) - mostHoldingTasKt(36_050) < 2, 'with no step where the two halves of the atmosphere meet');
});

test('a pattern as a map draws it: a ring that is closed, whatever is known of the aircraft', () => {
  for (const [tas, turn] of [[null, 'R'], [150, 'R'], [230, 'L']] as const) {
    const ways = drawnHold(FIX, hold(40, turn), tas);
    assert.deepEqual(ways.map(({ kind }) => kind), ['track', 'arc', 'track', 'arc']);
    ways.forEach((way, index) => near(distanceNm(way.end, (ways[(index + 1) % 4] as typeof way).start), 0, 0.01, 'each piece begins where the one before it ended'));
    near(distanceNm(ways[0]?.end ?? FIX, FIX), 0, 1e-9, 'the inbound leg ends at the waypoint');
    for (const way of ways) if (way.kind === 'arc') near(arcSweepDeg(way), 180, 0.5, 'half a circle');
    near(pathLengthNm(ways[0] as (typeof ways)[number]), (tas ?? 180) / 60, 1e-6, 'a minute at its speed, or at an ordinary one');
  }
});

// ------------------------------------------------------------------ in flight

test('three times round, at three speeds, in still air and in forty knots from every side, after each of the entries', () => {
  for (const [tasKt, minutes] of [[110, 1], [180, 1], [230, 1.5]] as const) {
    for (const [windFromTrue, windKt] of [[0, 0], [360, 40], [180, 40], [90, 40], [270, 40]] as const) {
      for (const [from, entry] of [[180, 'direct'], [300, 'teardrop'], [45, 'parallel']] as const) {
        const flown = flyHold({ tasKt, windFromTrue, windKt, pattern: hold(0, 'R', { minutes }), from }, 3);
        const which = `${tasKt} kt, wind ${windFromTrue}/${windKt}, ${entry}`;
        assert.equal(flown.entry, entry, which);
        assert.equal(flown.laps.length, 3, which);
        // The first time in, after an entry, the aircraft has just come back onto the course. From then on it is on it for most of the leg.
        flown.besideNm.forEach((beside, lap) => assert.ok(Math.abs(beside) <= (entry === 'parallel' && lap === 0 ? 0.16 : 0.05), `${which}: ${beside.toFixed(3)} NM beside the waypoint, time ${lap + 1}`));
        const last = flown.onCourse[2] ?? Number.NaN;
        assert.ok(last > minutes * 60 - 18 && last < minutes * 60 + 9, `${which}: on the inbound course for ${last.toFixed(0)} s, and the leg is ${minutes} min`);
        assert.ok(flown.otherSideNm <= 0.12, `${which}: ${flown.otherSideNm.toFixed(2)} NM over to the other side`);
        assert.ok(flown.wrongWayDeg < 12, `${which}: it turned ${flown.wrongWayDeg.toFixed(0)} degrees the wrong way`);
        assert.equal(flown.cdu.system.coupling.state, 'active', which);
      }
    }
  }
});

test('in still air a lap takes what it takes on paper', () => {
  // Two half circles at three degrees a second and two legs of a minute: four minutes.
  const { laps } = flyHold({ tasKt: 110, pattern: hold(0), from: 180 }, 3);
  for (const lap of laps) near(lap, 240, 3, 'four minutes');
  // Seven miles in and seven out at 180 knots, and the two turns.
  const long = flyHold({ tasKt: 180, pattern: hold(0, 'R', { minutes: null, distanceNm: 7 }), from: 180 }, 2);
  for (const lap of long.laps) near(lap, (2 * 7 * 3600) / 180 + (2 * 180) / 2.83, 8, 'six and three quarters');
});

test('left turns are the same in a mirror', () => {
  const right = flyHold({ tasKt: 150, windFromTrue: 60, windKt: 30, pattern: hold(0, 'R'), from: 200 }, 2);
  const left = flyHold({ tasKt: 150, windFromTrue: 300, windKt: 30, pattern: hold(0, 'L'), from: 160 }, 2);
  assert.equal(left.entry, right.entry);
  left.laps.forEach((lap, index) => near(lap, right.laps[index] ?? 0, 2, 'as long'));
  near(left.holdingSideNm, right.holdingSideNm, 0.05, 'as wide');
  near(left.outNm, right.outNm, 0.05, 'and as far out');
});

test('what is hard to hold in: a wind nearly as strong as the aircraft is fast, a leg shorter than the turn, a jet', () => {
  for (const [what, options, besideNm] of [
    ['100 kt with sixty on the nose inbound', { tasKt: 100, windFromTrue: 360, windKt: 60, pattern: hold(0), from: 180 }, 0.05],
    ['100 kt with sixty from behind', { tasKt: 100, windFromTrue: 180, windKt: 60, pattern: hold(0), from: 180 }, 0.05],
    ['230 kt round a leg of one mile', { tasKt: 230, windFromTrue: 90, windKt: 30, pattern: hold(0, 'R', { minutes: null, distanceNm: 1 }), from: 180 }, 0.35],
    ['450 kt and a leg of twenty miles', { tasKt: 450, windFromTrue: 300, windKt: 90, pattern: hold(0, 'R', { minutes: null, distanceNm: 20 }), from: 210, awayNm: 20 }, 0.05],
    ['a bug in whole degrees, late, with samples that come unevenly', { tasKt: 180, windFromTrue: 250, windKt: 35, pattern: hold(0), from: 170, loop: { bug: 'whole-degrees', latencyMs: 300, stepSeconds: 0.25, jitter: 0.4 } }, 0.05],
    ['an autopilot that banks 15 degrees at the most, and gently', { tasKt: 180, windFromTrue: 250, windKt: 35, pattern: hold(0), from: 170, model: { bankLimitDeg: 15, bankPerDegree: 0.8 } }, 0.3],
  ] as const) {
    const flown = flyHold(options, 3);
    assert.equal(flown.laps.length, 3, what);
    for (const beside of flown.besideNm) assert.ok(Math.abs(beside) <= besideNm, `${what}: ${beside.toFixed(2)} NM beside the waypoint`);
    assert.ok(flown.wrongWayDeg < 40, `${what}: ${flown.wrongWayDeg.toFixed(0)} degrees the wrong way`);
    assert.equal(flown.cdu.system.coupling.state, 'active', what);
  }
});

test('the exit: at the waypoint, on the inbound leg, when the pattern says so; and never before the pilot says so when it does not', () => {
  // AUTO from the beginning: a direct entry goes round once, the others leave when the entry has brought them back.
  for (const [from, entry, laps] of [[180, 'direct', 0], [300, 'teardrop', 0], [45, 'parallel', 0]] as const) {
    const flown = flyHold({ tasKt: 150, pattern: hold(0, 'R', { exit: 'AUTO' }), from }, 9);
    assert.equal(flown.entry, entry);
    assert.equal(flown.laps.length, laps, 'it is never sent round again');
    const { leg } = flown.cdu.system.tracker;
    assert.deepEqual([leg?.from?.ident, leg?.to.ident], ['HHH', 'NNN'], `${entry}: and the plan goes on`);
    near(distanceNm(flown.model.position, FIX), 0, 0.6, `${entry}: from the waypoint`);
    // After a parallel entry round a leg of a minute it is still settling on the course.
    near(turnAngle(0, flown.model.sample().trackTrue), 0, entry === 'parallel' ? 15 : 3, `${entry}: on the inbound course`);
  }
  // MANUAL, and AUTO given in the second lap: it leaves the next time it comes to the waypoint.
  const { cdu, flight, model } = flyHold({ tasKt: 150, pattern: hold(0), from: 180 }, 1);
  const tracker = cdu.system.tracker;
  flight.fly(60);
  assert.equal(tracker.holding?.phase, 'outbound');
  assert.equal(tracker.noAutoChange(), 'hold');
  cdu.system.setHold('active', 0, hold(0, 'R', { exit: 'AUTO' }));
  assert.equal(tracker.holding?.phase, 'outbound', 'it goes on where it is');
  assert.equal(tracker.noAutoChange(), null);
  assert.ok(flight.flyUntil(() => tracker.leg?.to.ident === 'NNN', 240));
  near(distanceNm(model.position, FIX), 0, 0.6, 'at the waypoint');
  // The leg change mode has no say in it.
  const man = comingToHold({ tasKt: 150, pattern: hold(0, 'R', { exit: 'AUTO' }), from: 180 });
  man.cdu.system.setLegChange('MAN');
  assert.ok(man.flight.flyUntil(() => man.cdu.system.tracker.leg?.to.ident === 'NNN', 900));
});

test('a pattern that is changed while it is flown', () => {
  const start = (): ReturnType<typeof flyHold> => {
    const made = flyHold({ tasKt: 150, pattern: hold(0), from: 180 }, 1);
    made.flight.fly(50);
    assert.equal(made.cdu.system.tracker.holding?.phase, 'outbound');
    return made;
  };
  // Another length: the same pattern goes on, and is longer from the next time round.
  const longer = start();
  const holding = (): ReturnType<typeof flyHold>['cdu']['system']['tracker']['holding'] => longer.cdu.system.tracker.holding;
  const before = holding();
  longer.cdu.system.setHold('active', 0, hold(0, 'R', { minutes: 2 }));
  assert.equal(holding(), before);
  const lapSeconds = (): number => {
    const begun = longer.model.elapsedSeconds;
    longer.flight.flyUntil(() => holding()?.phase === 'inbound', 600);
    longer.flight.flyUntil(() => holding()?.phase === 'outbound', 600);
    return longer.model.elapsedSeconds - begun;
  };
  near(50 + lapSeconds(), 240, 6, 'this time round as it was');
  near(lapSeconds(), 360, 8, 'and the next time a minute longer each way');

  // Another course or side has to be entered anew: the aircraft turns to the waypoint first.
  for (const [what, changed] of [['another course', hold(90)], ['the other side', hold(0, 'L')]] as const) {
    const made = start();
    made.cdu.system.setHold('active', 0, changed);
    assert.equal(made.cdu.system.tracker.holding, null, what);
    assert.deepEqual([made.cdu.system.tracker.leg?.from, made.cdu.system.tracker.leg?.to.ident], [null, 'HHH'], `${what}: direct to the waypoint`);
    assert.ok(made.flight.flyUntil(() => made.cdu.system.tracker.holding !== null, 300), `${what}: and in again there`);
    assert.equal(patternOf(made.cdu)?.inboundTrue, changed.inboundTrue);
    near(distanceNm(made.model.position, FIX), 0, 0.5, what);
  }

  // Taken away: the aircraft turns to the waypoint, and from there the plan goes on.
  const gone = start();
  gone.cdu.system.setHold('active', 0, null);
  assert.equal(gone.cdu.system.tracker.holding, null);
  assert.equal(gone.cdu.system.tracker.leg?.from, null);
  assert.ok(gone.flight.flyUntil(() => gone.cdu.system.tracker.leg?.to.ident === 'NNN', 300));
});

test('the waypoint alert is over with the first moment of the pattern', () => {
  const { cdu, flight } = comingToHold({ tasKt: 150, pattern: hold(0), from: 180 });
  const { tracker } = cdu.system;
  assert.ok(flight.flyUntil(() => tracker.alert, 600), 'it comes before the waypoint, as before any other');
  assert.equal(tracker.holding, null);
  let over: boolean | null = null;
  const unsubscribe = cdu.onChange(() => {
    if (over === null && tracker.holding !== null) over = !tracker.alert;
  });
  assert.ok(flight.flyUntil(() => tracker.holding !== null, 60));
  unsubscribe();
  assert.equal(tracker.alert, false);
  assert.notEqual(over, false);
});

test('what else ends a pattern, and what does not', () => {
  const inHold = (): ReturnType<typeof comingToHold> => {
    const made = comingToHold({ tasKt: 150, pattern: hold(0), from: 180 });
    assert.ok(made.flight.flyUntil(() => made.cdu.system.tracker.holding !== null, 300));
    made.flight.fly(30);
    return made;
  };
  // A direct-to to the next waypoint, and a leg that the pilot makes: at once.
  const sent = inHold();
  sent.cdu.system.directToPlan(1);
  assert.equal(sent.cdu.system.tracker.holding, null);
  const made = inHold();
  made.cdu.system.flyLeg(planWaypoint(HOLD_AT), made.cdu.system.plans.waypoints('active')[1] ?? planWaypoint(HOLD_AT));
  assert.equal(made.cdu.system.tracker.holding, null);
  assert.equal(made.cdu.system.tracker.leg?.to.ident, 'NNN');

  // The plan changed behind it: the pattern goes on. The plan erased: its waypoint stays, with its hold.
  const other = inHold();
  other.cdu.system.plans.insert('active', 2, planWaypoint(fix('LAST', advance(FIX, 90, 80))));
  assert.notEqual(other.cdu.system.tracker.holding, null);
  other.cdu.system.eraseActivePlan();
  assert.notEqual(other.cdu.system.tracker.holding, null);
  assert.equal(other.cdu.system.plans.waypoints('active').map(({ ident, fence }) => `${ident}${fence ? '|' : ''}`).join(' '), 'HHH|');

  // The aircraft put somewhere else: to the waypoint, and in anew.
  const put = inHold();
  put.model.position = advance(FIX, 270, 12);
  put.flight.fly(1);
  assert.equal(put.cdu.system.tracker.holding, null);
  assert.deepEqual([put.cdu.system.tracker.leg?.from, put.cdu.system.tracker.leg?.to.ident], [null, 'HHH']);
  assert.ok(put.flight.flyUntil(() => put.cdu.system.tracker.holding !== null, 600));

  // Landed, and no aircraft at all.
  const down = inHold();
  down.model.onGround = true;
  down.flight.fly(1);
  assert.equal(down.cdu.system.tracker.holding, null);
  const lost = inHold();
  lost.cdu.simAttach(null);
  assert.equal(lost.cdu.system.tracker.holding, null);
  assert.equal(lost.cdu.system.tracker.secondsToGo(), null);
});

test('the time to the waypoint, round the pattern: what the unit says is what it takes', () => {
  // The last two go in by a parallel entry, whose turn inbound is by the other side: with this wind that makes a difference of twelve seconds.
  for (const [from, windFromTrue, windKt] of [[180, 0, 0], [300, 70, 30], [45, 200, 30], [45, 250, 30]] as const) {
    const { cdu, flight, model } = comingToHold({ tasKt: 160, windFromTrue, windKt, pattern: hold(0), from });
    const tracker = cdu.system.tracker;
    assert.ok(flight.flyUntil(() => tracker.holding !== null, 300));
    const said: Array<{ at: number; seconds: number; phase: string }> = [];
    let arrived: number | null = null;
    for (let phase = tracker.holding?.phase ?? 'entry'; arrived === null; ) {
      said.push({ at: model.elapsedSeconds, seconds: tracker.secondsToGo() ?? Number.NaN, phase });
      flight.fly(1);
      const now = tracker.holding?.phase ?? 'entry';
      if (phase === 'inbound' && now === 'outbound') arrived = model.elapsedSeconds;
      phase = now;
      assert.ok(said.length < 900);
    }
    for (const { at, seconds, phase } of said) near(seconds, arrived - at, 14, `from ${from}, ${phase}, ${(arrived - at).toFixed(0)} s before`);
    const late = said.filter(({ at }) => (arrived ?? 0) - at < 25);
    for (const { at, seconds } of late) near(seconds, arrived - at, 5, `from ${from}, in the last seconds`);
  }
});

// ------------------------------------------------------------------ found by review

test('Found by review: a pattern that is to be left by itself is kept to while no leg leads on, and left when one does', () => {
  // At the end of the plan, in front of a discontinuity, and at a missed approach point: the aircraft would go straight on for good.
  const leavesItself = hold(0, 'R', { exit: 'AUTO' });
  const coming = (change: (cdu: Cdu) => void): InHold => {
    const made = comingToHold({ tasKt: 150, pattern: leavesItself, from: 180 });
    change(made.cdu);
    return made;
  };
  const atTheEnd = coming((cdu) => void cdu.system.plans.remove('active', 1));
  const atAGap = coming((cdu) => cdu.system.eraseActivePlan());
  const atTheMap = onApproach({ nav: approachNav(), airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, tasKt: 150 });
  const map = atTheMap.waypoints.findIndex(({ role }) => role === 'MAP');
  atTheMap.cdu.system.setHold('active', map, hold(139, 'R', { exit: 'AUTO' }));
  atTheMap.cdu.system.flyLeg(planWaypoint(DRK), atTheMap.waypoints[map] ?? planWaypoint(DRK));
  atTheMap.model.position = advance(DRK.position, 319, 5);
  for (const [what, { cdu, flight, model }, why] of [['the end of the plan', atTheEnd, 'end'], ['a discontinuity', atAGap, 'discontinuity'], ['the missed approach', atTheMap, 'missed-approach']] as const) {
    const { tracker } = cdu.system;
    const to = tracker.leg?.to;
    assert.ok(to !== undefined && flight.flyUntil(() => tracker.holding !== null, 600), what);
    assert.equal(tracker.leg?.to.hold?.exit, 'AUTO', `${what}: the pilot's choice stands`);
    assert.equal(tracker.noAutoChange(), why, `${what}: and the unit says that it goes no further`);
    let farthest = 0;
    let crossings = 0;
    let phase = tracker.holding?.phase;
    flight.fly(1500, () => {
      farthest = Math.max(farthest, distanceNm(model.position, to.position));
      if (phase === 'inbound' && tracker.holding?.phase === 'outbound') crossings += 1;
      phase = tracker.holding?.phase;
    });
    assert.ok(farthest < 5 && crossings >= 5, `${what}: ${farthest.toFixed(1)} NM away at the most, ${crossings} times round`);
    assert.equal(tracker.leg?.to.ident, to.ident, what);
  }
  // A waypoint added behind it: the aircraft leaves for it the next time round.
  const { cdu, flight, model } = comingToHold({ tasKt: 150, pattern: hold(0, 'R', { exit: 'AUTO' }), from: 180 });
  const { tracker } = cdu.system;
  cdu.system.plans.remove('active', 1);
  assert.ok(flight.flyUntil(() => tracker.holding !== null, 600));
  flight.fly(400);
  cdu.system.plans.insert('active', 1, planWaypoint(fix('NNN', advance(FIX, 0, 60))));
  assert.notEqual(tracker.holding, null, 'not at once');
  assert.ok(flight.flyUntil(() => tracker.leg?.to.ident === 'NNN', 300));
  near(distanceNm(model.position, FIX), 0, 0.6, 'at the waypoint');
  near(turnAngle(0, model.sample().trackTrue), 0, 3, 'on the inbound course');
  // And one taken away while the aircraft is in the pattern: it stays.
  const last = comingToHold({ tasKt: 150, pattern: hold(0, 'R', { exit: 'AUTO' }), from: 180 });
  assert.ok(last.flight.flyUntil(() => last.cdu.system.tracker.holding !== null, 600));
  last.flight.fly(30);
  const pattern = last.cdu.system.tracker.holding;
  last.cdu.system.plans.remove('active', 1);
  last.flight.fly(900);
  assert.equal(last.cdu.system.tracker.holding, pattern, 'in the pattern that it was in');
  assert.ok(distanceNm(last.model.position, FIX) < 5);
});

test('Found by review: a waypoint of the pilot\'s own that is moved takes its pattern with it, and the aircraft goes there', () => {
  const place = { lat: 40, lon: -100 };
  const other = advance(place, 90, 20);
  const { cdu, flight, model } = comingToHold({ tasKt: 150, pattern: hold(0), from: 180 });
  const { tracker, plans } = cdu.system;
  cdu.system.storePilotWaypoint('PPP', place);
  plans.replace('active', [planWaypoint({ ident: 'PPP', kind: 'pilot', position: place }), planWaypoint(fix('NNN', advance(place, 0, 60)))]);
  // The waypoint that was being flown to is still in front of them: a leg to the new one leaves it behind.
  cdu.system.directToPlan(1);
  cdu.system.setHold('active', 0, hold(0));
  assert.deepEqual(plans.waypoints('active').map(({ ident, hold: pattern }) => `${ident}${pattern ? ' hold' : ''}`), ['PPP hold', 'NNN']);
  assert.ok(flight.flyUntil(() => tracker.holding !== null, 600));
  flight.fly(60);
  // A hand's breadth is not another place: the pattern goes on.
  const pattern = tracker.holding;
  cdu.system.storePilotWaypoint('PPP', { lat: place.lat + 1e-6, lon: place.lon });
  assert.equal(tracker.holding, pattern);
  cdu.system.storePilotWaypoint('PPP', other);
  assert.equal(tracker.holding, null, 'the pattern at the old place is over');
  assert.deepEqual([tracker.leg?.from, tracker.leg?.to.ident], [null, 'PPP']);
  assert.ok(flight.flyUntil(() => tracker.holding !== null, 900));
  near(distanceNm(model.position, other), 0, 0.5, 'entered anew where the waypoint is now');
  flight.fly(600);
  assert.ok(distanceNm(model.position, other) < 5 && plans.waypoints('active')[0]?.hold !== undefined);
});

test('Found by review: with the leg change mode on MAN a pattern that is left by itself is no reason for NO AUTO LEG CHG', () => {
  const { cdu, flight } = comingToHold({ tasKt: 150, pattern: hold(0, 'R', { exit: 'AUTO' }), from: 180 });
  const { tracker } = cdu.system;
  const says = (): boolean => cdu.system.listMessages().some(({ text }) => text === 'NO AUTO LEG CHG');
  cdu.system.setLegChange('MAN');
  assert.deepEqual([tracker.noAutoChange(), tracker.next()?.ident, says()], [null, 'NNN', false], 'before it');
  assert.ok(flight.flyUntil(() => tracker.holding !== null, 600));
  assert.deepEqual([tracker.noAutoChange(), tracker.next()?.ident, says()], [null, 'NNN', false], 'in it');
  assert.ok(flight.flyUntil(() => tracker.leg?.to.ident === 'NNN', 600));
  assert.deepEqual([tracker.noAutoChange(), tracker.next(), says()], ['manual', null, true], 'and behind it the mode counts again');
  // One that the pilot has to end is one more reason.
  cdu.system.setHold('active', 1, hold(0));
  assert.deepEqual([tracker.noAutoChange(), says()], ['manual', true]);
});

test('a pattern programmed at a waypoint that the aircraft has passed long ago: back to it first, and in from there', () => {
  // The last waypoint of a plan, passed four minutes ago: ten miles. In a wind across the way back, and in none.
  for (const [inboundTrue, windKt] of [[0, 0], [100, 30], [180, 0], [250, 30]] as const) {
    const what = `inbound ${inboundTrue}, ${windKt} knots`;
    const made = comingToHold({ tasKt: 150, pattern: hold(0), from: 180, awayNm: 3, windFromTrue: 90, windKt });
    const { cdu, flight, model } = made;
    const { tracker, plans } = cdu.system;
    cdu.system.setHold('active', 0, null);
    plans.remove('active', 1);
    flight.fly(320);
    assert.ok(distanceNm(model.position, FIX) > 9, what);
    const coming = tracker.directCourse(FIX, model.position, { trackTrue: model.sample().trackTrue, groundSpeedKt: model.sample().groundSpeedKt, air: cdu.system.steering.air }) ?? 0;
    cdu.system.setHold('active', 0, hold(inboundTrue));
    near(turnAngle(cdu.system.arrivalCourse() ?? 0, coming), 0, 0.1, `${what}: the unit knows on which course it will come back`);
    flight.fly(1);
    assert.equal(tracker.holding, null, `${what}: it is in no pattern yet`);
    assert.deepEqual([tracker.leg?.from, tracker.leg?.to.ident, tracker.leg?.to.hold?.inboundTrue], [null, 'HHH', inboundTrue], what);
    assert.ok(flight.flyUntil(() => tracker.holding !== null, 900), what);
    near(distanceNm(model.position, FIX), 0, 0.3, `${what}: it begins over the waypoint`);
    assert.equal(cdu.system.tracker.holding?.entry, entryOf(coming, hold(inboundTrue)), what);
  }
  // A little past it is still at it: the pattern begins at once, and the aircraft does not fly a circle first.
  const near2 = comingToHold({ tasKt: 150, pattern: hold(0), from: 180, awayNm: 3 });
  near2.cdu.system.setHold('active', 0, null);
  near2.cdu.system.plans.remove('active', 1);
  near2.flight.fly(72 + 20);
  near2.cdu.system.setHold('active', 0, hold(0));
  near2.flight.fly(0.2);
  assert.equal(patternOf(near2.cdu)?.inboundTrue, 0);
  // A leg that is made again to it from the same side: the same.
  const again = comingToHold({ tasKt: 150, pattern: hold(0), from: 180, awayNm: 3 });
  again.cdu.system.setHold('active', 0, null);
  again.cdu.system.setLegChange('MAN');
  again.flight.fly(320);
  again.cdu.system.setHold('active', 0, hold(0));
  again.cdu.system.flyLeg(planWaypoint(fix('BEHIND', advance(FIX, 180, 30))), planWaypoint(HOLD_AT));
  again.flight.fly(0.2);
  assert.deepEqual([again.cdu.system.tracker.holding, again.cdu.system.tracker.leg?.from], [null, null]);
});

test('a waypoint inside the aircraft\'s turning circle has its pattern flown as near to it as the aircraft gets, and is not chased for ever', () => {
  for (const [tasKt, awayNm, aside] of [[250, 1.2, 90], [400, 3, 90], [400, 2, 180], [300, 1, 135]] as const) {
    const made = comingToHold({ tasKt, pattern: hold(0), from: 180, awayNm: 20, model: {} });
    const { cdu, flight, model } = made;
    const what = `${tasKt} knots, ${awayNm} NM away, ${aside} degrees aside`;
    model.position = advance(FIX, 180 + aside, awayNm);
    flight.fly(0.2);
    cdu.system.directToPlan(0);
    assert.ok(flight.flyUntil(() => cdu.system.tracker.holding !== null, 600), what);
    const { holding } = cdu.system.tracker;
    flight.fly(900);
    assert.equal(cdu.system.tracker.holding, holding, `${what}: and it stays in it`);
    assert.ok(flight.flyUntil(() => distanceNm(model.position, FIX) < 0.3, 600), `${what}: over the waypoint in the end`);
  }
});

test('Found by review: a teardrop entry goes out as far as it takes to be on the course at the waypoint', () => {
  const still = (tasKt: number): { tasKt: number; wind: typeof CALM } => ({ tasKt, wind: CALM });
  // A minute at the usual speeds is enough. A fast aircraft that turns wide, or one that is blown past the course, goes on for longer.
  assert.equal(teardropOutNm(hold(0), 2.5, still(150)), 2.5);
  assert.ok(teardropOutNm(hold(0), 5, still(330)) > 7, 'at 330 knots five miles are not');
  assert.ok(teardropOutNm(hold(0), 4, { tasKt: 250, wind: windVelocity(180, 50) }) > teardropOutNm(hold(0), 4, still(250)) + 0.5, 'nor four with fifty knots behind it on the way in');
  assert.equal(teardropOutNm(hold(0), 30, still(330)), 30, 'and from a long leg it comes back as it is');
  // The same in a mirror; and nothing is reckoned for an autopilot that does not turn, or an aircraft that is blown away.
  near(teardropOutNm(hold(0, 'L'), 4, { tasKt: 250, wind: windVelocity(90, 40) }), teardropOutNm(hold(0, 'R'), 4, { tasKt: 250, wind: windVelocity(270, 40) }), 1e-6, 'left turns');
  assert.equal(teardropOutNm(hold(0), 4, still(250), { ...DEFAULT_TURN_PROFILE, bankLimitDeg: 0 }), 4);
  assert.equal(teardropOutNm(hold(0), 4, { tasKt: 60, wind: windVelocity(90, 100) }), 4);
  // Flown at the speeds that the page allows for at height: the first time in, over the waypoint.
  for (const [tasKt, minutes, distance] of [[250, null, 4], [330, null, 5], [430, 1.5, null]] as const) {
    for (const [windFromTrue, windKt] of [[0, 0], [90, 50], [180, 50], [270, 50]] as const) {
      const flown = flyHold({ tasKt, windFromTrue, windKt, pattern: hold(0, 'R', { minutes, distanceNm: distance }), from: 320, awayNm: 20 }, 1);
      const what = `${tasKt} kt, wind ${windFromTrue}/${windKt}`;
      assert.equal(flown.entry, 'teardrop', what);
      assert.ok(Math.abs(flown.besideNm[0] ?? 9) < 0.25, `${what}: ${flown.besideNm[0]?.toFixed(2)} NM beside it`);
    }
  }
});

test('legs so short that the aircraft hardly comes out of its turns: it goes round all the same, and leaves on the inbound course', () => {
  // A mile, at a speed at which half a circle is nearly four across; and one with seventy knots on the nose inbound, which carry the aircraft past the outbound end before it has turned round.
  for (const [tasKt, windKt] of [[230, 0], [180, 70], [300, 0]] as const) {
    const flown = flyHold({ tasKt, windFromTrue: 0, windKt, pattern: hold(0, 'R', { minutes: null, distanceNm: 1 }), from: 180, awayNm: 10 }, 3);
    const what = `${tasKt} kt, ${windKt} kt of wind`;
    const circle = 360 / turnRateDegPerSec(tasKt);
    assert.equal(flown.laps.length, 3, what);
    for (const lap of flown.laps) assert.ok(lap > circle * 0.9 && lap < circle * 2.5, `${what}: a lap of ${lap.toFixed(0)} s, and a full circle takes ${circle.toFixed(0)}`);
    assert.ok(flown.wrongWayDeg < 60, `${what}: ${flown.wrongWayDeg.toFixed(0)} degrees the wrong way`);
    assert.ok(Math.max(flown.holdingSideNm, flown.otherSideNm, flown.outNm) < 8, `${what}: it stays near`);
  }
  for (const tasKt of [150, 230]) {
    for (const [from, windFromTrue] of [[180, 0], [180, 90], [250, 0], [300, 0], [45, 0]] as const) {
      const { cdu, flight, model } = comingToHold({ tasKt, windFromTrue, windKt: 30, pattern: hold(0, 'R', { minutes: null, distanceNm: 1, exit: 'AUTO' }), from, awayNm: 8 });
      assert.ok(flight.flyUntil(() => cdu.system.tracker.holding !== null, 600));
      while (cdu.system.tracker.leg?.to.ident !== 'NNN') {
        flight.fly(0.2);
        assert.ok(model.elapsedSeconds < 1800);
      }
      const what = `${tasKt} kt from ${from}, wind from ${windFromTrue}`;
      assert.ok(Math.abs(turnAngle(0, model.sample().trackTrue)) < 60, `${what}: it leaves on ${model.sample().trackTrue.toFixed(0)}, and not in the middle of the turn`);
      assert.ok(distanceNm(model.position, FIX) < 1.2, `${what}: ${distanceNm(model.position, FIX).toFixed(1)} NM from the waypoint`);
    }
  }
});

test('switched off and on again while it holds, the unit is in no pattern: there is no leg either', () => {
  const { cdu, flight } = comingToHold({ tasKt: 150, pattern: hold(0), from: 180 });
  assert.ok(flight.flyUntil(() => cdu.system.tracker.holding !== null, 300));
  cdu.system.powerUp();
  const { tracker } = cdu.system;
  assert.deepEqual([tracker.holding, tracker.maneuver, tracker.leg, tracker.flown], [null, null, null, null]);
  flight.fly(1);
  assert.equal(tracker.maneuver, null);
});
