/**
 * How far an approach has come: armed, next, active, the
 * scale of the crosstrack that goes with it, its line on SYSTEM MESSAGES with the way to cancel it, and the two warnings
 * about speed.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Cdu } from '../src/core/cdu/cdu.ts';
import type { PlanWaypoint } from '../src/core/fpl/plans.ts';
import { planWaypoint } from '../src/core/fpl/plans.ts';
import { advance } from '../src/core/geo/course.ts';
import type { Position } from '../src/core/geo/position.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import type { ApproachPhase } from '../src/core/guidance/approach.ts';
import { APPROACH_INTERCEPT_DEG, approachPhase, FULL_SCALE_NM, interceptLimitDeg, scaleOf } from '../src/core/guidance/approach.ts';
import type { FlownLeg, LegTracker } from '../src/core/guidance/tracker.ts';
import type { HeadingVector } from '../src/core/guidance/vector.ts';
import { approachNav, DRK, KPRC, radial } from './fixtures/approach.ts';
import { onApproach } from './support/approach.ts';
import { fix } from './support/corner.ts';
import { cursorBox, overdrawn, press, screenText } from './support/unit.ts';

const nav = approachNav();

/** The approach with the arc, and a tracker that is on its way to one of its waypoints. */
const { waypoints } = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, tasKt: 150 });
function at(position: Position, to: number | null, maneuver: { last: boolean; intercepted: boolean } | null = null, vector: HeadingVector | null = null): ApproachPhase | null {
  const waypoint = to === null ? undefined : waypoints[to];
  const leg = waypoint === undefined || to === null ? null : ({ to: waypoint, toIndex: to } as FlownLeg);
  return approachPhase(waypoints, { leg, maneuver, vector } as Pick<LegTracker, 'leg' | 'maneuver' | 'vector'>, KPRC.position, position);
}
const [ARC_START, ARC_END, FAF, MAP, MISSED] = [0, 1, 2, 3, 4];

test('armed within thirty miles of the airport, next within three of the final approach fix, active from there on', () => {
  const north = (nm: number): Position => advance(KPRC.position, 0, nm);
  assert.equal(at(north(30.1), ARC_START), null);
  assert.equal(at(north(29.9), ARC_START), 'armed');
  assert.equal(at(north(29.9), null), 'armed', 'also with no leg yet: only the distance counts');
  assert.equal(at(radial(305, 3.1), FAF), 'armed');
  assert.equal(at(radial(305, 2.9), FAF), 'next');
  assert.equal(at(radial(305, 2.9), ARC_END), 'armed', 'near it, but on the way to somewhere else');
  assert.equal(at(radial(305, 2.9), FAF, { last: false, intercepted: false }), 'armed', 'on the way out from it, in its procedure turn');
  assert.equal(at(radial(305, 2.9), FAF, { last: true, intercepted: false }), 'armed', 'still in the turn back');
  assert.equal(at(radial(305, 2.9), FAF, { last: false, intercepted: true }), 'armed', 'on the course, in a pattern that the pilot has to end');
  assert.equal(at(radial(305, 2.9), FAF, { last: true, intercepted: true }), 'next', 'and on the way back');
  assert.equal(at(radial(125, 0.5), MAP), 'active');
  assert.equal(at(radial(125, 6), MAP), 'active', 'behind the missed approach point too, until the pilot does something else');
  assert.equal(at(radial(125, 6), MISSED), 'armed', 'sent on to the waypoint of the missed approach');
});

test('the scale that goes with it, and how steeply the aircraft comes back to its course', () => {
  assert.deepEqual([null, 'armed', 'next', 'active'].map((phase) => scaleOf(phase as ApproachPhase | null)), ['ENRTE', 'TRMNL', 'APRCH', 'APRCH']);
  assert.deepEqual(FULL_SCALE_NM, { ENRTE: 5, TRMNL: 1, APRCH: 0.3 });
  assert.deepEqual([null, 'armed', 'next', 'active'].map((phase) => interceptLimitDeg(phase as ApproachPhase | null, false)), [45, 45, APPROACH_INTERCEPT_DEG, APPROACH_INTERCEPT_DEG]);
  assert.deepEqual([null, 'armed', 'next', 'active'].map((phase) => interceptLimitDeg(phase as ApproachPhase | null, true)), [45, 45, 45, 45], 'a pattern and a procedure turn are laid out for the usual angle');
});

function messages(cdu: Cdu): string[] {
  press(cdu, 'MSG');
  const shown = screenText(cdu).slice(2).map((line) => line.trimEnd()).filter((line) => line !== '');
  press(cdu, 'MSG', 'MSG');
  return shown;
}

test('the lines of an approach on SYSTEM MESSAGES, without the lamp, and the scale on NAVIGATION 2/4', () => {
  const { cdu, flight } = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, awayNm: 30, tasKt: 180 });
  press(cdu, 'NAV', 'NAV');
  const scale = (): string => screenText(cdu)[8]?.slice(8, 13) ?? '';
  assert.equal(scale(), 'ENRTE');
  assert.ok(!messages(cdu).some((line) => line.includes('APRCH')));
  const lamp = cdu.system.lampState();
  for (const [phase, word, shown] of [['armed', 'APRCH ARMED', 'TRMNL'], ['next', 'APRCH NEXT', 'APRCH'], ['active', 'APRCH ACTIVE', 'APRCH']] as const) {
    assert.ok(flight.flyUntil(() => cdu.system.approach === phase, 1800), phase);
    assert.equal(scale(), shown);
    const lines = messages(cdu);
    const row = lines.findIndex((line) => line === `*${word}`);
    assert.ok(row >= 0 && lines[row + 1] === 'ENTER TO CANCEL?', `${word} with the way to cancel it below: ${lines.join(' / ')}`);
    assert.equal(lines.filter((line) => line.includes('APRCH')).length, 1, 'one of them at a time');
    // All three come without the lamp. (Whatever else makes it light or flash is the same with and without them.)
    assert.equal(cdu.system.listMessages().find((message) => message.text === word)?.lamp, false);
  }
  assert.equal(lamp === 'off', false, 'the unit of this test was never initialized, and says so');
});

test('a message below that of the approach leaves room for its second line, and what has no room is not half shown', () => {
  const { cdu } = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, tasKt: 150 });
  const { system } = cdu;
  assert.equal(system.approach, 'armed');
  // Newest first, or oldest first: the line below the approach's own is its question, wherever it stands.
  for (let n = 1; n <= 9; n++) system.postMessage({ id: `TEST${n}`, text: `TEST ${n}`, kind: 'advisory', lamp: false, color: 'green' });
  press(cdu, 'MSG');
  const all = system.listMessages();
  const rows = screenText(cdu).slice(2).map((text) => text.replace('*', '').trimEnd());
  const expected = all.flatMap(({ text, more }) => (more === undefined ? [text] : [text, more]));
  assert.ok(expected.length > 8, 'more than the page has room for');
  assert.deepEqual(rows, expected.slice(0, 8));
  assert.deepEqual(overdrawn(cdu), []);
});

test('ENTER on SYSTEM MESSAGES cancels the approach: plain waypoints, the terminal scale, and no more to cancel', () => {
  const { cdu, flight, model } = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, tasKt: 150 });
  assert.ok(flight.flyUntil(() => cdu.system.tracker.leg?.path.kind === 'arc', 600));
  flight.fly(45);
  press(cdu, 'MSG', 'ENTER');
  assert.equal(cdu.snapshot().notice, 'APPROACH CANCELED');
  assert.equal(cdu.system.approach, null);
  assert.ok(!screenText(cdu).join('').includes('CANCEL?'));
  assert.equal(cdu.system.plans.procedures('active').approach, undefined);
  // The scale goes back to the terminal one, and so it stays near the airport.
  assert.equal(cdu.system.scale, 'TRMNL');
  press(cdu, 'ENTER');
  assert.deepEqual(cursorBox(cdu), [], 'a second ENTER has nothing to do');
  assert.equal(cdu.system.plans.waypoints('active').length, waypoints.length);
  // What is being flown goes on: round the arc to its end, and from there straight to the waypoint after it.
  const { tracker } = cdu.system;
  assert.deepEqual([tracker.leg?.from?.ident, tracker.leg?.to.ident, tracker.leg?.path.kind], ['D259J', 'DILLY', 'arc']);
  let worst = 0;
  while (tracker.leg?.to.ident === 'DILLY') {
    worst = Math.max(worst, Math.abs(tracker.state(model.position)?.crossTrackNm ?? 0));
    flight.fly(1);
  }
  assert.ok(worst < 0.05, `${worst.toFixed(2)} NM beside the arc`);
  assert.deepEqual([tracker.leg?.to.ident, tracker.leg?.path.kind], ['DRK', 'track']);
  // Thirty miles from the airport the scale is the enroute one again.
  model.position = advance(KPRC.position, 180, 29.5);
  flight.fly(1);
  assert.equal(cdu.system.scale, 'TRMNL');
  model.position = advance(KPRC.position, 180, 30.5);
  flight.fly(1);
  assert.equal(cdu.system.scale, 'ENRTE');
});

test('ENTER cancels nothing that the page has no room to ask about', () => {
  const { cdu } = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, awayNm: 30, tasKt: 180 });
  // Seven other messages, and only then the approach: its two lines are the eighth and the ninth.
  // (One of the two that stand there now, that there is no heading to steer, is gone as soon as the aircraft is heard of again.)
  for (let n = 1; n <= 6; n++) cdu.system.postMessage({ id: `TEST_${n}`, text: `MESSAGE ${n}`, kind: 'advisory', lamp: false, color: 'green' });
  cdu.simOwnship({ ...(cdu.system.sim.ownship ?? assert.fail()), lat: DRK.position.lat, lon: DRK.position.lon });
  assert.equal(cdu.system.approach, 'armed');
  press(cdu, 'MSG', 'ENTER');
  assert.ok(!screenText(cdu).join('').includes('CANCEL?'));
  assert.equal(cdu.system.approach, 'armed');
  cdu.system.clearMessage('TEST_6');
  press(cdu, 'ENTER');
  assert.equal(cdu.system.approach, null);
});

test('without word of the aircraft there is no telling how near it is, and with the approach erased there is none', () => {
  const { cdu } = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, tasKt: 150 });
  assert.equal(cdu.system.approach, 'armed');
  cdu.simStatus({ state: 'stale', detail: '', simulator: null, address: null });
  assert.equal(cdu.system.approach, null);
  const other = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, tasKt: 150 }).cdu;
  other.system.plans.eraseProcedure('active', 'approach');
  assert.equal(other.system.approach, null);
  // An airport that the data does not have: about where the approach ends is near enough.
  const away = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, tasKt: 150 });
  away.cdu.setNav({ ...nav, info: null, find: () => [], nearestAirports: () => [], airway: () => [], procedures: () => [], procedure: () => null });
  away.flight.fly(1);
  assert.equal(away.cdu.system.approach, 'armed');
});

test('too fast for a holding pattern, and for a procedure turn', () => {
  const has = (cdu: Cdu, text: string): boolean => cdu.system.listMessages().some((message) => message.text === text);
  // The hold of the RNAV approach at 9,000 feet: 230 knots indicated are 263 through the air.
  const slow = onApproach({ nav, airport: 'KPRC', name: 'RNAV', transition: 'HOLDD', from: 131, tasKt: 255 });
  assert.ok(slow.flight.flyUntil(() => slow.cdu.system.tracker.holding !== null, 600));
  assert.equal(has(slow.cdu, 'HIGH HOLDING SPD'), false);
  const fast = onApproach({ nav, airport: 'KPRC', name: 'RNAV', transition: 'HOLDD', from: 131, tasKt: 275 });
  assert.equal(has(fast.cdu, 'HIGH HOLDING SPD'), false, 'not eight miles before it');
  assert.ok(fast.flight.flyUntil(() => fast.cdu.system.tracker.alert, 600));
  assert.equal(has(fast.cdu, 'HIGH HOLDING SPD'), true, 'in the last half minute');
  assert.ok(fast.flight.flyUntil(() => fast.cdu.system.tracker.holding !== null, 600));
  assert.equal(has(fast.cdu, 'HIGH HOLDING SPD'), true);
  // Once it stands it goes a little below the limit, and does not come and go with the needle on it.
  fast.model.tasKt = 262;
  fast.flight.fly(2);
  assert.equal(has(fast.cdu, 'HIGH HOLDING SPD'), true, 'two knots below it');
  // With nothing heard of the aircraft nobody knows how fast it is.
  fast.cdu.simStatus({ state: 'stale', detail: '', simulator: null, address: null });
  assert.equal(has(fast.cdu, 'HIGH HOLDING SPD'), false);
  fast.cdu.simStatus({ state: 'live', detail: '', simulator: 'built-in model', address: null });
  fast.model.tasKt = 275;
  fast.flight.fly(2);
  assert.equal(has(fast.cdu, 'HIGH HOLDING SPD'), true);
  fast.model.tasKt = 200;
  fast.flight.fly(2);
  assert.equal(has(fast.cdu, 'HIGH HOLDING SPD'), false, 'and gone when the aircraft has slowed down');

  const turn = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'DRK', from: 200, awayNm: 30, tasKt: 330 });
  assert.equal(has(turn.cdu, 'HIGH PROC TURN SPD'), false, 'five minutes before it');
  assert.ok(turn.flight.flyUntil(() => has(turn.cdu, 'HIGH PROC TURN SPD'), 600));
  const seconds = turn.cdu.system.tracker.secondsToGo() ?? 0;
  assert.ok(seconds > 170 && seconds < 183, `about three minutes before it: ${seconds.toFixed(0)} s`);
  const right = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'DRK', from: 200, tasKt: 170 });
  assert.ok(right.flight.flyUntil(() => right.cdu.system.tracker.turning !== null, 600));
  assert.equal(has(right.cdu, 'HIGH PROC TURN SPD'), false);
  const first = waypoints[0] as PlanWaypoint;
  assert.equal(first.ident, 'D259J');
  assert.equal(DRK.ident, 'DRK');
});

test('Found by review: while the aircraft holds, the approach can go and the pattern stays, as one of the pilot\'s own', () => {
  const holding = (): ReturnType<typeof onApproach> => {
    const made = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, tasKt: 150 });
    made.cdu.system.directToPlan(MISSED);
    made.model.position = advance(made.waypoints[MISSED]?.position ?? DRK.position, 319, 4);
    assert.ok(made.flight.flyUntil(() => made.cdu.system.tracker.holding !== null, 900));
    made.flight.fly(30);
    return made;
  };
  for (const [what, act] of [
    ['canceled on SYSTEM MESSAGES', ({ cdu }) => { press(cdu, 'MSG', 'ENTER'); assert.equal(cdu.snapshot().notice, 'APPROACH CANCELED'); }],
    ['erased', ({ cdu }) => void cdu.system.plans.eraseProcedure('active', 'approach')],
    ['the plan erased', ({ cdu }) => cdu.system.eraseActivePlan()],
    ['another plan selected', ({ cdu }) => void cdu.system.plans.replace('active', [waypoints[0] as PlanWaypoint])],
  ] as Array<[string, (made: ReturnType<typeof onApproach>) => void]>) {
    const made = holding();
    const { tracker, plans } = made.cdu.system;
    const pattern = tracker.holding;
    const to = tracker.leg?.to.position ?? DRK.position;
    act(made);
    assert.equal(tracker.holding, pattern, `${what}: it goes on where it is`);
    assert.equal(plans.procedures('active').approach, undefined, what);
    const row = plans.waypoints('active')[tracker.leg?.toIndex ?? -1];
    assert.deepEqual([row?.ident, row?.hold?.pilot, row?.hold?.exit, row?.procedure], ['MA12RC', true, 'MANUAL', undefined], what);
    // What changes in the plan after that is followed as ever.
    const at = tracker.leg?.toIndex ?? -1;
    plans.insert('active', 0, planWaypoint(fix('FRONT', advance(to, 180, 90))));
    assert.deepEqual([tracker.leg?.toIndex, tracker.holding], [at + 1, pattern], what);
    made.flight.fly(1200);
    assert.ok(distanceNm(made.model.position, to) < 5, `${what}: twenty minutes later ${distanceNm(made.model.position, to).toFixed(1)} NM from it`);
    // It ends as any other: taken away on its page, the aircraft goes to the waypoint and stays in no pattern.
    press(made.cdu, 'NAV', 'L2', 'HOLD', 'R5', 'R5', 'ENTER');
    assert.deepEqual([tracker.holding, tracker.leg?.to.hold], [null, undefined], what);
  }
  // The published one taken away on its page is taken away, and does not come back as the pilot's.
  const { cdu } = holding();
  press(cdu, 'NAV', 'L2', 'HOLD', 'R5', 'R5', 'ENTER');
  assert.deepEqual([cdu.system.tracker.holding, cdu.system.tracker.leg?.to.ident, cdu.system.tracker.leg?.to.hold], [null, 'MA12RC', undefined]);
  assert.notEqual(cdu.system.plans.procedures('active').approach, undefined, 'and the approach is as it was otherwise');
});

test('Found by review: a procedure turn that goes beyond its limit is always announced, and one that does not is not', () => {
  // Fast, and from a direction from which the aircraft comes over the waypoint and out far beside the way out. Reckoned beforehand from the way out itself it would fit.
  for (const [tasKt, from, windFromTrue, windKt, beyond] of [[245, 40, 129, 50, true], [260, 40, 189, 30, true], [260, 80, 189, 50, true], [275, 80, 249, 30, true], [170, 40, 189, 30, false], [200, 80, 129, 30, false], [170, 200, 229, 30, false]] as const) {
    const made = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'DRK', from, tasKt, windFromTrue, windKt });
    const { tracker } = made.cdu.system;
    const says = (): boolean => made.cdu.system.listMessages().some(({ text }) => text === 'HIGH PROC TURN SPD');
    assert.ok(made.flight.flyUntil(() => tracker.turning !== null, 600));
    assert.equal(says(), false, `${tasKt} kt from ${from}: on paper it fits`);
    let [farthest, saidAt] = [0, Number.NaN];
    while (tracker.turning !== null && !tracker.turning.intercepted) {
      made.flight.fly(1);
      farthest = Math.max(farthest, distanceNm(DRK.position, made.model.position));
      if (says() && Number.isNaN(saidAt)) saidAt = farthest;
    }
    const what = `${tasKt} kt from ${from}: ${farthest.toFixed(1)} NM out`;
    assert.equal(farthest > 10.1, beyond, what);
    assert.equal(!Number.isNaN(saidAt), beyond, beyond ? `${what}, and not a word` : `${what}: nothing to say`);
    if (beyond) assert.ok(saidAt < 10, `${what}: said when it was ${saidAt.toFixed(1)} NM out`);
    // Back on the course it has served its turn.
    made.flight.fly(1);
    assert.equal(says(), false, `${what}: gone once the aircraft is back on the course`);
  }
});

test('an approach that takes the place of one at another airport is armed by its own airport', () => {
  const away = { ident: 'KZZZ', kind: 'airport' as const, region: 'USA', variation: 11, position: advance(KPRC.position, 90, 300) };
  const source = approachNav();
  const find = source.find.bind(source);
  source.find = (ident, near) => (ident === 'KZZZ' ? [away] : find(ident, near));
  const { cdu, flight } = onApproach({ nav: source, airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, tasKt: 150 });
  assert.equal(cdu.system.approach, 'armed');
  const [first] = waypoints;
  assert.ok(first !== undefined);
  cdu.system.plans.setProcedure('active', 'approach', { airport: 'KZZZ', ident: 'R09', name: 'RNAV', transition: null, runway: null }, [{ ...first, ident: 'FARAW', position: away.position }]);
  flight.fly(1);
  assert.equal(cdu.system.approach, null, 'three hundred miles away');
});
