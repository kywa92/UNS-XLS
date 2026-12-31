/**
 * What becomes of an arc and of a procedure turn that is being flown when something else happens: the plan changes or is erased,
 * the approach goes, the aircraft is put somewhere else, lands, or is not heard of any more (guidance/tracker.ts). The same for a
 * holding pattern is in holding.test.ts.
 *
 * And the two things that these ways ask of the steering beside the leg: a turn by a side that is set, however far round it goes
 * (guidance/coupling.ts), and the direction of an arc a little further on (guidance/steering.ts).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { planWaypoint } from '../src/core/fpl/plans.ts';
import { advance, bearingTrue, turnAngle, wrap360 } from '../src/core/geo/course.ts';
import type { TurnSide } from '../src/core/geo/path.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import { Coupling, SLEW_DEG_PER_SECOND, WALK_AHEAD_DEG } from '../src/core/guidance/coupling.ts';
import type { SteeringCommand } from '../src/core/guidance/steering.ts';
import { trackCommand } from '../src/core/guidance/steering.ts';
import { DEFAULT_TURN_PROFILE, trailSeconds, turnRateDegPerSec } from '../src/core/guidance/turn.ts';
import { FlightModel } from '../src/core/sim/flight-model.ts';
import { approachNav, DILLY, DRK, MA11RC } from './fixtures/approach.ts';
import type { OnApproach } from './support/approach.ts';
import { onApproach } from './support/approach.ts';
import { fix } from './support/corner.ts';
import { comingToHold, hold, HOLD_AT } from './support/hold.ts';
import { SteeredFlight } from './support/steered.ts';
import { line, poweredUnit, press } from './support/unit.ts';

const nav = approachNav();
const VOR = { nav, airport: 'KPRC', name: 'VOR', tasKt: 150 };

/** A minute into the arc. */
function onArc(): OnApproach {
  const made = onApproach({ ...VOR, transition: 'D259J', from: 250 });
  assert.ok(made.flight.flyUntil(() => made.cdu.system.tracker.leg?.path.kind === 'arc', 600));
  made.flight.fly(60);
  return made;
}

/** Half a minute out in the procedure turn. */
function inTurn(): OnApproach {
  const made = onApproach({ ...VOR, transition: 'DRK', from: 200 });
  assert.ok(made.flight.flyUntil(() => made.cdu.system.tracker.turning !== null, 600));
  made.flight.fly(30);
  return made;
}
const planOf = ({ cdu }: OnApproach): string => cdu.system.plans.waypoints('active').map(({ ident, fence }) => `${ident}${fence ? '|' : ''}`).join(' ');
/** From where the aircraft is to the end of its arc: how far beside the ten-mile circle round the VOR it comes, at the most. */
function besideArc({ cdu, flight, model }: OnApproach): number {
  let worst = 0;
  for (let s = 0; s < 600 && cdu.system.tracker.leg?.path.kind === 'arc'; s++) {
    flight.fly(1);
    if (cdu.system.tracker.leg?.path.kind === 'arc' && !cdu.system.tracker.alert) worst = Math.max(worst, Math.abs(distanceNm(DRK.position, model.position) - 10));
  }
  return worst;
}

test('an arc that is being flown is flown to its end, whatever becomes of the plan', () => {
  // The rest of the plan changed.
  const longer = onArc();
  longer.cdu.system.plans.insert('active', longer.cdu.system.plans.waypoints('active').length, planWaypoint(fix('LAST', advance(DRK.position, 90, 60))));
  assert.ok(besideArc(longer) < 0.1);
  assert.equal(longer.cdu.system.tracker.leg?.to.ident, 'DRK');

  // The approach erased: its waypoints go, and the one being flown to stays, with a discontinuity behind it.
  const erased = onArc();
  erased.cdu.system.plans.eraseProcedure('active', 'approach');
  assert.deepEqual([planOf(erased), erased.cdu.system.tracker.leg?.path.kind, erased.cdu.system.tracker.leg?.to.ident], ['DILLY|', 'arc', 'DILLY']);
  // The pages go on calling it what it is, and the plan's own waypoint has nothing of it: an arc needs a beginning.
  press(erased.cdu, 'NAV');
  assert.equal(line(erased.cdu, 2).trimEnd(), 'DMEARC');
  assert.equal(erased.cdu.system.plans.waypoints('active')[0]?.arc, undefined);
  erased.flight.flyUntil(() => distanceNm(erased.model.position, DILLY.position) < 1, 600);
  assert.ok(Math.abs(distanceNm(DRK.position, erased.model.position) - 10) < 0.05, 'still on it a mile before its end');

  // The whole plan erased.
  const none = onArc();
  none.cdu.system.eraseActivePlan();
  assert.deepEqual([planOf(none), none.cdu.system.tracker.leg?.path.kind], ['DILLY|', 'arc']);

  // A waypoint put in between: the plan says another way to the end now, and the leg being flown is what it was.
  const between = onArc();
  between.cdu.system.plans.insert('active', 1, planWaypoint(fix('MIDDL', advance(DRK.position, 300, 8))));
  assert.deepEqual([between.cdu.system.tracker.leg?.from?.ident, between.cdu.system.tracker.leg?.to.ident, between.cdu.system.tracker.leg?.path.kind], ['D259J', 'DILLY', 'arc']);
  // Only the pilot makes another one of it.
  between.cdu.system.directToPlan(1);
  assert.deepEqual([between.cdu.system.tracker.leg?.to.ident, between.cdu.system.tracker.leg?.path.kind], ['MIDDL', 'track']);

  // A leg from another waypoint to the end of the arc is a straight one: the arc is the way from its beginning and from nowhere else.
  const other = onArc();
  const plan = other.cdu.system.plans.waypoints('active');
  other.cdu.system.flyLeg(planWaypoint(fix('OTHER', advance(DRK.position, 330, 14))), plan[1] ?? planWaypoint(DILLY));
  assert.deepEqual([other.cdu.system.tracker.leg?.to.ident, other.cdu.system.tracker.leg?.path.kind], ['DILLY', 'track']);
});

test('an aircraft that is put somewhere else flies back to its arc, and one that has landed holds to its leg', () => {
  const put = onArc();
  const { tracker } = put.cdu.system;
  put.model.position = advance(DRK.position, 280, 14);
  put.flight.fly(1);
  assert.equal(tracker.leg?.path.kind, 'arc');
  assert.ok(put.flight.flyUntil(() => Math.abs(tracker.state(put.model.position)?.crossTrackNm ?? 9) < 0.05, 300), 'on the arc again');
  // Farther from the arc than steering makes sense: the unit says so, and does not steer.
  put.model.position = advance(DRK.position, 280, 150);
  put.flight.fly(1);
  assert.equal(put.cdu.system.steering.fault, 'cross-track');

  const down = onArc();
  down.model.onGround = true;
  down.flight.fly(1);
  assert.equal(down.cdu.system.tracker.leg?.path.kind, 'arc');
  down.cdu.system.plans.eraseProcedure('active', 'approach');
  assert.equal(down.cdu.system.tracker.leg, null, 'on the ground a leg ends with what it led to');
});

test('a procedure turn goes on while the plan still has it, and the aircraft goes back to its waypoint when it has not', () => {
  const longer = inTurn();
  const { turning } = longer.cdu.system.tracker;
  longer.cdu.system.plans.insert('active', longer.cdu.system.plans.waypoints('active').length, planWaypoint(fix('LAST', advance(DRK.position, 90, 60))));
  assert.equal(longer.cdu.system.tracker.turning, turning, 'the same turn, where it was');

  // Canceled on SYSTEM MESSAGES, erased, the whole plan erased: direct back to the waypoint, by a turn that the aircraft makes first.
  for (const [what, act] of [
    ['canceled', (made: OnApproach) => assert.equal(made.cdu.system.cancelApproach(), true)],
    ['erased', (made: OnApproach) => made.cdu.system.plans.eraseProcedure('active', 'approach')],
    ['the plan erased', (made: OnApproach) => made.cdu.system.eraseActivePlan()],
  ] as const) {
    const made = inTurn();
    act(made);
    const { tracker } = made.cdu.system;
    assert.deepEqual([tracker.turning, tracker.leg?.from, tracker.leg?.to.ident, tracker.leg?.joining], [null, null, 'DRK', true], what);
    let nearest = Number.POSITIVE_INFINITY;
    for (let s = 0; s < 300; s++) {
      made.flight.fly(1);
      nearest = Math.min(nearest, distanceNm(made.model.position, DRK.position));
    }
    // Where the plan goes on, the aircraft turns to the next leg before it is there.
    assert.ok(nearest < (what === 'canceled' ? 1 : 0.3), `${what}: ${nearest.toFixed(2)} NM from the waypoint`);
    // Canceled, the waypoints are still there, and the plan goes on from it.
    assert.equal(tracker.leg?.to.ident === 'DRK', what !== 'canceled', `${what}: ${tracker.leg?.to.ident}`);
  }
});

test('put somewhere else in a procedure turn, the aircraft comes back onto the inbound course; landed or not heard of, it is in none', () => {
  const put = inTurn();
  const { tracker } = put.cdu.system;
  // Twelve miles out and two beside the course. It still flies outbound there, and has to come round first.
  put.model.position = advance(advance(DRK.position, 319, 12), 49, 2);
  put.flight.fly(1);
  assert.deepEqual([tracker.turning, tracker.leg?.from?.ident, tracker.leg?.to.ident], [null, 'DRK', 'DRK']);
  assert.ok(put.flight.flyUntil(() => distanceNm(put.model.position, DRK.position) < 3, 600));
  assert.ok(Math.abs(turnAngle(319, bearingTrue(DRK.position, put.model.position))) < 1, 'on the course to it, and not just on the way there');
  assert.ok(put.flight.flyUntil(() => tracker.leg?.to.ident === 'MA11RC', 300));

  const down = inTurn();
  down.model.onGround = true;
  down.flight.fly(1);
  assert.equal(down.cdu.system.tracker.turning, null);
  const lost = inTurn();
  lost.cdu.simAttach(null);
  assert.deepEqual([lost.cdu.system.tracker.turning, lost.cdu.system.tracker.secondsToGo()], [null, null]);
});

test('where a direct-to leads in a plan that has a waypoint twice: past the first of the two, unless something is flown there', () => {
  const { cdu } = onApproach({ ...VOR, transition: 'DRK', from: 200 });
  const { tracker, plans } = cdu.system;
  assert.equal(planOf({ cdu } as OnApproach), 'DRK DRK MA11RC MA12RC');
  // The first of them begins the procedure turn: that is why the plan has it twice.
  assert.equal(tracker.placeOf(DRK), 0);
  cdu.system.directTo(planWaypoint(DRK));
  assert.equal(tracker.leg?.toIndex, 0);
  // With the approach canceled both are plain, and one place.
  cdu.system.cancelApproach();
  assert.deepEqual([tracker.placeOf(DRK), tracker.placeOf(MA11RC), tracker.placeOf(DILLY)], [1, 2, -1]);
  cdu.system.directTo(planWaypoint(DRK));
  assert.deepEqual([tracker.leg?.toIndex, plans.waypoints('active').length], [1, 4]);
});

// ------------------------------------------------------------ what the bug does

const want = (headingMag: number, turn: TurnSide | null): SteeringCommand => ({ mode: 'track', trackTrue: headingMag, headingTrue: headingMag, headingMag, held: true, turn });

/** An aircraft that turns three degrees a second towards its bug, the short way: how far it has turned, to the right if positive, until it is on the heading. */
function turnBy(from: number, to: number, turn: TurnSide | null): { turned: number; bugs: number[] } {
  const coupling = new Coupling();
  coupling.attach('fractional', true);
  coupling.engage();
  let [heading, turned, now] = [from, 0, 1_000_000];
  let bug = from;
  const bugs: number[] = [];
  for (let step = 0; step < 1500 && Math.abs(turnAngle(heading, to)) > 0.5; step++, now += 200) {
    const moved = coupling.update(want(to, turn), { headingMag: heading, bankDeg: 0, paused: false }, { engaged: true, headingMode: true }, now);
    if (moved !== null) bug = moved;
    bugs.push(bug);
    const left = turnAngle(heading, bug);
    const by = Math.sign(left) * Math.min(Math.abs(left), 0.6);
    heading = wrap360(heading + by);
    turned += by;
  }
  return { turned, bugs };
}

test('a turn with a set side goes round by that side, also where it is the longer way', () => {
  for (const [from, to, side, degrees] of [[0, 90, 'L', -270], [0, 270, 'R', 270], [10, 200, 'L', -170], [10, 200, 'R', 190], [350, 300, 'R', 310], [350, 40, 'L', -310], [0, 90, 'R', 90], [0, 270, 'L', -90]] as const) {
    const { turned } = turnBy(from, to, side);
    assert.ok(Math.abs(turned - degrees) < 1.5, `${from} to ${to} by ${side}: ${turned.toFixed(0)} degrees and not ${degrees}`);
  }
  // Without a side it is the shorter way.
  assert.ok(Math.abs(turnBy(0, 90, null).turned - 90) < 1.5 && Math.abs(turnBy(0, 270, null).turned + 90) < 1.5);
  // The bug is never so far round that the autopilot would take the other way: 120 degrees ahead at the most, and a little for the step that is on its way.
  let heading = 0;
  for (const bug of turnBy(0, 90, 'L').bugs.slice(0, 200)) {
    const ahead = turnAngle(heading, bug);
    assert.ok(ahead <= 0 && ahead >= -(WALK_AHEAD_DEG + 1), `${ahead.toFixed(0)} ahead at ${heading.toFixed(0)}`);
    heading = wrap360(heading - 0.6);
    if (wrap360(-(90 - heading)) < 5) break;
  }
  assert.equal(SLEW_DEG_PER_SECOND, 90);
});

test('an aircraft that has turned a little past a heading with a set side comes back, and does not go round again', () => {
  for (const [side, past] of [['R', 20], ['L', -20], ['R', 44], ['L', -44]] as const) {
    const { turned } = turnBy(wrap360(90 + past), 90, side);
    assert.ok(Math.abs(turned + past) < 1.5, `${past} past it by ${side}: back by ${turned.toFixed(0)}`);
  }
  assert.ok(turnBy(136, 90, 'R').turned > 300, 'farther off than that it was never there');
});

test('on an arc the track to fly is the one that the arc has a little further on', () => {
  const profile = DEFAULT_TURN_PROFILE;
  const level = { courseTrue: 40, crossTrackNm: 0, bearingTrue: 90, distanceNm: 5, alongToGoNm: 6 } as Parameters<typeof trackCommand>[0];
  assert.equal(trackCommand(level, false, 150, 150, 40, profile), 40);
  assert.equal(trackCommand(level, false, 150, 150, 40, profile, 43.5), 43.5, 'the direction further on, with nothing to win back');
  // Beside the leg it is turned towards it from there, as from any other, and by no more than the limit that is given.
  const off = { ...level, crossTrackNm: 3 };
  assert.equal(trackCommand(off, false, 150, 150, 40, profile, 43.5, 30), 13.5);
  assert.ok(Math.abs(trackCommand(off, false, 150, 150, 40, profile, 43.5) - (43.5 - 45)) < 1e-9 || Math.abs(trackCommand(off, false, 150, 150, 40, profile, 43.5) - 358.5) < 0.2);
  // The bank that keeps an aircraft in its turn takes a heading that is not there yet: at ten degrees of bank for a degree of heading, and so on.
  assert.ok(trailSeconds(150, profile) > 0 && trailSeconds(300, profile) > trailSeconds(150, profile));
  assert.ok(turnRateDegPerSec(150, profile) > 0);
});

// ------------------------------------------------------------------ found by review

test('Found by review: an arc whose end the plan has twice, as where a departure ends at a waypoint of the route, is flown as an arc', () => {
  const middle = { lat: 40, lon: -100 };
  const [start, end, onward] = [fix('AAA', advance(middle, 270, 10)), fix('BBB', advance(middle, 0, 10)), fix('DDD', advance(middle, 0, 60))];
  for (const twice of [false, true]) {
    const unit = poweredUnit();
    const { system } = unit.cdu;
    const { plans, tracker } = system;
    plans.replace('active', [fix('ZZZ', advance(start.position, 180, 20)), ...(twice ? [end] : []), onward].map(planWaypoint));
    plans.setProcedure('active', 'sid', { airport: 'KAAA', ident: 'ARC1', name: 'ARC1', transition: null, runway: null }, [planWaypoint(start), { ...planWaypoint(end), arc: { center: middle, radiusNm: 10, turn: 'R', dme: true }, overfly: true }]);
    plans.remove('active', plans.waypoints('active').findIndex(({ ident }) => ident === 'ZZZ'));
    assert.deepEqual(plans.waypoints('active').map(({ ident, arc }) => `${ident}${arc ? '*' : ''}`), twice ? ['AAA', 'BBB*', 'BBB', 'DDD'] : ['AAA', 'BBB*', 'DDD']);
    const from = advance(start.position, 180, 8);
    const model = new FlightModel({ position: from, tasKt: 150, altitudeFt: 9000, headingTrue: 0 });
    const flight = new SteeredFlight(unit, model);
    system.directToPlan(0);
    unit.cdu.setSteering(true);
    assert.ok(flight.flyUntil(() => tracker.leg?.to.ident === 'BBB', 600));
    assert.deepEqual([tracker.leg?.path.kind, tracker.leg?.to.arc?.dme, tracker.leg?.to.overfly], ['arc', true, true], twice ? 'twice in the plan' : 'once');
    press(unit.cdu, 'NAV');
    let worst = 0;
    let before = Number.NaN;
    while (tracker.leg?.to.ident === 'BBB') {
      worst = Math.max(worst, Math.abs(distanceNm(middle, model.position) - 10));
      before = distanceNm(model.position, end.position);
      flight.fly(1);
    }
    assert.ok(worst < 0.4, `${worst.toFixed(2)} NM beside the arc`);
    // It is flown over: the leg changes at the waypoint, and not where the turn onto the next leg would begin.
    assert.ok(before < 0.06, `${before.toFixed(2)} NM before it`);
    assert.equal(tracker.leg?.to.ident, 'DDD');
  }
});

test('Found by review: a change of the plan in front of the leg does not make it another one of two of the same name', () => {
  const arrival = [fix('STAR1', advance(DRK.position, 200, 60)), fix('STAR2', advance(DRK.position, 200, 30))].map(planWaypoint);
  const takeIn = ({ cdu }: OnApproach): void => void cdu.system.plans.setProcedure('active', 'star', { airport: 'KPRC', ident: 'TEST1', name: 'TEST1', transition: null, runway: null }, arrival);
  // On the way back in the procedure turn, and out in it: the turn goes on, and is not flown a second time.
  for (const [what, until] of [['out', (made: OnApproach) => made.cdu.system.tracker.turning !== null], ['back', (made: OnApproach) => made.cdu.system.tracker.turning?.intercepted === true]] as const) {
    const made = onApproach({ ...VOR, transition: 'DRK', from: 200 });
    assert.ok(made.flight.flyUntil(() => until(made), 1200), what);
    const { tracker } = made.cdu.system;
    const { turning } = tracker;
    takeIn(made);
    assert.equal(planOf(made), 'STAR1 STAR2 DRK DRK MA11RC MA12RC');
    assert.deepEqual([tracker.turning, tracker.leg?.toIndex, tracker.leg?.to.procedureTurn], [turning, 3, undefined], what);
    let turns = 0;
    let was: unknown = turning;
    assert.ok(made.flight.flyUntil(() => {
      if (tracker.turning !== null && tracker.turning !== was) turns += 1;
      was = tracker.turning;
      return tracker.leg?.to.ident === 'MA11RC';
    }, 900), what);
    assert.equal(turns, 0, what);
  }
  // On the way to where it begins the aircraft still has it before it; straight in it has none.
  for (const [index, begins] of [[0, true], [1, false]] as const) {
    const made = onApproach({ ...VOR, transition: 'DRK', from: 200 });
    made.cdu.system.directToPlan(index);
    takeIn(made);
    assert.deepEqual([made.cdu.system.tracker.leg?.toIndex, made.cdu.system.tracker.leg?.to.procedureTurn !== undefined], [2 + index, begins]);
  }
});

test('put somewhere else and turned round at once, the aircraft has not turned at all: how it flew before says nothing', () => {
  // In a pattern, half way round: put a mile beyond the waypoint, going away from it. It has two thirds of a circle before it, and
  // half of that is what it seems to have turned between one sample and the next.
  const made = comingToHold({ tasKt: 150, pattern: hold(0), from: 180 });
  const { tracker } = made.cdu.system;
  assert.ok(made.flight.flyUntil(() => tracker.holding !== null, 300));
  made.flight.fly(60);
  assert.ok(Math.abs(turnAngle(180, made.model.sample().trackTrue)) < 40, 'going south');
  made.model.position = advance(HOLD_AT.position, 0, 1);
  made.model.turnTo(40);
  made.flight.fly(0.2);
  assert.deepEqual([tracker.holding, tracker.leg?.joining], [null, true]);
  while (tracker.holding === null) {
    made.flight.fly(0.5);
    assert.ok(made.model.elapsedSeconds < 1200);
  }
  const away = distanceNm(made.model.position, HOLD_AT.position);
  assert.ok(away < 0.3, `in again over the waypoint, and not ${away.toFixed(1)} NM from it`);
});

test('a hold where the approach begins is flown, also where the plan has that waypoint twice in a row', () => {
  // The route ends at the VOR, where the pilot has programmed a hold, and the approach begins there with its procedure turn.
  const made = onApproach({ ...VOR, transition: 'DRK', from: 200 });
  const { plans, tracker } = made.cdu.system;
  plans.insert('active', 0, { ...planWaypoint(DRK), hold: hold(20, 'R', { exit: 'AUTO' }) });
  assert.equal(planOf(made), 'DRK DRK DRK MA11RC MA12RC');
  made.cdu.system.directToPlan(0);
  assert.deepEqual([tracker.leg?.toIndex, tracker.leg?.to.hold?.inboundTrue, tracker.leadsTo(0), tracker.leadsTo(1)], [0, 20, 0, 1]);
  assert.ok(made.flight.flyUntil(() => tracker.holding !== null, 600), 'first the hold');
  assert.ok(made.flight.flyUntil(() => tracker.turning !== null, 600), 'and then the procedure turn');
  assert.ok(made.flight.flyUntil(() => tracker.leg?.to.ident === 'MA11RC', 1200));
});

test('a waypoint of the pilot\'s own that is moved while the aircraft flies to it: the leg leads to where it is now', () => {
  const place = { lat: 40, lon: -100 };
  const unit = poweredUnit();
  const { system } = unit.cdu;
  system.storePilotWaypoint('PPP', place);
  system.plans.replace('active', [planWaypoint({ ident: 'PPP', kind: 'pilot', position: place }), planWaypoint(fix('NNN', advance(place, 0, 60)))]);
  const model = new FlightModel({ position: advance(place, 180, 20), tasKt: 150, altitudeFt: 9000, headingTrue: 0 });
  const flight = new SteeredFlight(unit, model);
  system.directToPlan(0);
  unit.cdu.setSteering(true);
  flight.fly(10);
  const moved = advance(place, 90, 8);
  system.storePilotWaypoint('PPP', moved);
  assert.ok(distanceNm(system.tracker.leg?.path.end ?? place, moved) < 0.001, 'the way itself has moved, and not just the name');
  let nearest = Number.POSITIVE_INFINITY;
  while (system.tracker.leg?.to.ident === 'PPP') {
    flight.fly(1);
    nearest = Math.min(nearest, distanceNm(model.position, moved));
    assert.ok(model.elapsedSeconds < 1200);
  }
  assert.ok(nearest < 1, `${nearest.toFixed(1)} NM from where it is now`);
});
