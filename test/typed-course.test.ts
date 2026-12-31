/**
 * A course that the pilot has typed for the leg to a waypoint, and a line beside
 * the leg: what the tracker makes of them, and flights in a closed loop.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Cdu } from '../src/core/cdu/cdu.ts';
import type { PlanWaypoint } from '../src/core/fpl/plans.ts';
import { planWaypoint } from '../src/core/fpl/plans.ts';
import { advance, bearingTrue, turnAngle } from '../src/core/geo/course.ts';
import { endCourse, pathLengthNm } from '../src/core/geo/path.ts';
import type { Position } from '../src/core/geo/position.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import { FlightModel } from '../src/core/sim/flight-model.ts';
import { approachNav, DRK } from './fixtures/approach.ts';
import { onApproach } from './support/approach.ts';
import { crabbedHeading, fix } from './support/corner.ts';
import { SteeredFlight } from './support/steered.ts';
import { poweredUnit } from './support/unit.ts';

const near = (actual: number, expected: number, within: number, what: string): void => assert.ok(Math.abs(actual - expected) <= within, `${what}: ${actual} is not within ${within} of ${expected}`);

const V = fix('VVV', { lat: 40, lon: -100 });
const W = fix('WWW', advance(V.position, 60, 50));
const X = fix('XXX', advance(W.position, 60, 50));

interface Start {
  tasKt?: number;
  windFromTrue?: number;
  windKt?: number;
  /** Where the aircraft is, as seen from VVV, and where it points. */
  bearing?: number;
  nm?: number;
  headingTrue?: number;
}

interface Flown {
  cdu: Cdu;
  model: FlightModel;
  flight: SteeredFlight;
  at(): Position;
  beside(): number;
}

/** A unit with a plan of three waypoints that is on its way direct to the first, and steers. */
function start({ tasKt = 220, windFromTrue = 0, windKt = 0, bearing = 200, nm = 25, headingTrue }: Start = {}): Flown {
  const unit = poweredUnit();
  const { cdu } = unit;
  cdu.system.plans.replace('active', [V, W, X].map(planWaypoint));
  const from = advance(V.position, bearing, nm);
  const model = new FlightModel({ position: from, tasKt, windFromTrue, windKt, altitudeFt: 9000, headingTrue: headingTrue ?? crabbedHeading(bearingTrue(from, V.position), tasKt, windFromTrue, windKt) });
  const flight = new SteeredFlight(unit, model);
  cdu.system.directTo(planWaypoint(V));
  cdu.setSteering(true);
  const at = (): Position => cdu.system.position as Position;
  return { cdu, model, flight, at, beside: () => cdu.system.tracker.state(at())?.crossTrackNm ?? Number.NaN };
}

// -------------------------------------------------------------- a typed course

test('a typed course is come to at no more than 45 degrees, and flown to its waypoint and on along the plan', () => {
  for (const tasKt of [130, 250, 430]) {
    for (const [windFromTrue, windKt] of [[0, 0], [90, 35], [300, 35]] as const) {
      for (const bearing of [160, 230]) {
        const { cdu, model, flight, beside } = start({ tasKt, windFromTrue, windKt, bearing, nm: 45 });
        const { tracker } = cdu.system;
        const what = `${tasKt} kt, wind ${windFromTrue}/${windKt}, from ${bearing}`;
        flight.fly(10);
        cdu.system.flyCourse(0, 10, 0);
        assert.deepEqual([tracker.leg?.from, tracker.leg?.to.ident, tracker.legChange, tracker.leg?.typed], [null, 'VVV', 'AUTO', { variation: 0, inbound: true }], what);
        near(turnAngle(endCourse(tracker.leg?.path ?? assert.fail()) ?? 0, 10), 0, 1e-6, `${what}: the course`);
        let steepest = 0;
        let seconds = 0;
        flight.fly(4000, () => {
          if (tracker.leg?.to.ident !== 'VVV') return;
          seconds += 0.1;
          // Not before the first turn has been made.
          if (seconds > 90) steepest = Math.max(steepest, Math.abs(turnAngle(model.sample().trackTrue, 10)));
          if (seconds > 60 && Math.abs(beside()) < 0.05) assert.ok(tracker.leg.typed !== null);
        });
        assert.ok(steepest <= 48, `${what}: ${steepest.toFixed(1)} degrees to the course`);
        assert.ok(['XXX', 'WWW'].includes(tracker.leg?.to.ident ?? ''), `${what}: ${String(tracker.leg?.to.ident)}`);
        assert.equal(tracker.leg?.typed, null);
      }
    }
  }
});

test('a typed course begins twice as far out as the aircraft is, and neither very near nor very far', () => {
  for (const [nm, miles] of [[5, 30], [40, 80], [220, 300]] as const) {
    const { cdu, flight } = start({ nm, bearing: 180 });
    flight.fly(0.1);
    cdu.system.flyCourse(0, 30, 0);
    const leg = cdu.system.tracker.leg ?? assert.fail();
    near(pathLengthNm(leg.path), miles, 0.2, `${nm} NM away`);
    assert.deepEqual(leg.start, leg.path.start);
  }
});

test('the leg by which the plan comes to a waypoint is made as any other: with the time over its beginning, and with no turn towards its end', () => {
  const { cdu, flight } = start({ bearing: 240, nm: 6 });
  const { system } = cdu;
  const leg = () => system.tracker.leg ?? assert.fail('there is a leg');
  assert.equal(system.flyInto(0), false, 'no leg leads to the first waypoint');
  assert.ok(leg().from === null && leg().to.ident === 'VVV');
  assert.ok(flight.flyUntil(() => leg().to.ident === 'WWW', 400));
  const { since } = leg();
  assert.ok(since !== null);
  flight.fly(20);
  assert.equal(system.flyInto(1), true);
  assert.deepEqual([leg().since, leg().joining, leg().from?.ident], [since, false, 'VVV']);
  assert.equal(system.flyInto(2), true);
  assert.deepEqual([leg().since, leg().from?.ident], [null, 'WWW'], 'where the aircraft has not been');
});

test('from the other side of its waypoint the course is flown away from it, and the leg waits for the pilot', () => {
  const { cdu, model, flight, beside, at } = start({ bearing: 20, nm: 12, headingTrue: 90 });
  const { tracker } = cdu.system;
  // The course of 40 leads on beyond the waypoint, and the aircraft is there already, a few miles to the side.
  cdu.system.flyCourse(0, 40, 0);
  assert.equal(tracker.legChange, 'MAN');
  flight.fly(600);
  assert.equal(tracker.leg?.to.ident, 'VVV');
  near(beside(), 0, 0.03, 'on the course');
  near(turnAngle(model.sample().trackTrue, 40), 0, 0.5, 'and along it');
  assert.ok(distanceNm(at(), V.position) > 35 && (tracker.state(at())?.alongToGoNm ?? 0) < -35, 'away from the waypoint');
  // The pilot sets AUTO: what comes after the waypoint begins at once, and the mode stays.
  cdu.system.setLegChange('AUTO');
  flight.fly(0.2);
  assert.deepEqual([tracker.leg?.from?.ident, tracker.leg?.to.ident, tracker.legChange], ['VVV', 'WWW', 'AUTO']);
});

test('the leg change mode is given back when the course is done with, whatever ends it, unless it was MAN before', () => {
  const far = (): Flown => {
    const made = start({ bearing: 20, nm: 12 });
    made.cdu.system.flyCourse(0, 40, 0);
    assert.equal(made.cdu.system.tracker.legChange, 'MAN');
    return made;
  };
  const direct = far();
  direct.cdu.system.directTo(planWaypoint(V));
  assert.deepEqual([direct.cdu.system.tracker.legChange, direct.cdu.system.tracker.leg?.typed], ['AUTO', null]);
  const leg = far();
  leg.cdu.system.flyLeg(planWaypoint(W), planWaypoint(X));
  assert.equal(leg.cdu.system.tracker.legChange, 'AUTO');
  const into = far();
  into.cdu.system.flyInto(1);
  assert.deepEqual([into.cdu.system.tracker.legChange, into.cdu.system.tracker.leg?.from?.ident], ['AUTO', 'VVV']);
  // Another course in its place, with the waypoint ahead: AUTO again, and still so after it.
  const again = far();
  again.cdu.system.flyCourse(0, 220, 0);
  assert.equal(again.cdu.system.tracker.legChange, 'AUTO');
  again.cdu.system.flyCourse(0, 40, 0);
  assert.equal(again.cdu.system.tracker.legChange, 'MAN');
  again.cdu.system.directTo(planWaypoint(V));
  assert.equal(again.cdu.system.tracker.legChange, 'AUTO');

  const manual = start({ bearing: 20, nm: 12 });
  manual.cdu.system.setLegChange('MAN');
  manual.cdu.system.flyCourse(0, 220, 0);
  assert.equal(manual.cdu.system.tracker.legChange, 'MAN', 'also with the waypoint ahead: the pilot had chosen it');
  manual.cdu.system.directTo(planWaypoint(V));
  assert.equal(manual.cdu.system.tracker.legChange, 'MAN');
});

test('the course stays when the plan changes round it, and goes with a waypoint of the pilot\'s that is moved', () => {
  const { cdu, flight } = start({ bearing: 160 });
  const { system } = cdu;
  const { tracker, plans } = system;
  flight.fly(1);
  system.flyCourse(0, 350, 3);
  const course = (): number => endCourse(tracker.leg?.path ?? assert.fail()) ?? Number.NaN;
  plans.insert('active', 1, planWaypoint(fix('NEW', advance(V.position, 90, 20))));
  assert.deepEqual([tracker.leg?.typed, tracker.leg?.toIndex, Math.round(course())], [{ variation: 3, inbound: true }, 0, 350]);
  plans.insert('active', 0, planWaypoint(fix('OLD', advance(V.position, 180, 60))));
  assert.deepEqual([tracker.leg?.typed, tracker.leg?.toIndex, Math.round(course())], [{ variation: 3, inbound: true }, 1, 350]);
  system.eraseActivePlan();
  assert.deepEqual([tracker.leg?.typed, tracker.leg?.to.ident, Math.round(course())], [{ variation: 3, inbound: true }, 'VVV', 350]);
  flight.fly(30);
  assert.ok(tracker.leg?.typed !== null);

  const own = start({ bearing: 160 });
  own.cdu.system.storePilotWaypoint('MINE', V.position);
  own.flight.fly(1);
  own.cdu.system.directTo({ ...planWaypoint(V), ident: 'MINE', kind: 'pilot' } as PlanWaypoint);
  own.cdu.system.flyCourse(own.cdu.system.tracker.leg?.toIndex ?? 0, 350, 0);
  const moved = advance(V.position, 45, 3);
  own.cdu.system.storePilotWaypoint('MINE', moved);
  const leg = own.cdu.system.tracker.leg ?? assert.fail();
  assert.ok(distanceNm(leg.path.end, moved) < 0.01 && Math.abs(turnAngle(endCourse(leg.path) ?? 0, 350)) < 0.01 && leg.typed !== null);
  assert.deepEqual(leg.start, leg.path.start, 'and it begins where the course does');
});

test('a heading can be flown to a typed course', () => {
  // Seven miles to the right of the course of 40, and at thirty degrees to it.
  const { cdu, flight, beside } = start({ bearing: 200, nm: 20 });
  const { system } = cdu;
  flight.fly(1);
  system.flyCourse(0, 40, 0);
  const said = (): string[] => system.listMessages().filter(({ id }) => id === 'INTERCEPT').map(({ text }) => text);
  system.flyHeading({ headingMag: 70, turn: null, mode: 'intercept' });
  assert.deepEqual(said(), ['NO COURSE INTERCEPT'], 'away from it');
  system.flyHeading({ headingMag: 10, turn: null, mode: 'intercept' });
  assert.deepEqual(said(), []);
  assert.ok(flight.flyUntil(() => system.tracker.vector === null, 900));
  flight.fly(60);
  near(beside(), 0, 0.1, 'on the course');
  assert.equal(system.tracker.leg?.to.ident, 'VVV');
  assert.equal(system.tracker.legChange, 'AUTO');
});

// ----------------------------------------------------------- beside the leg

test('beside the leg the aircraft flies as far from it as was asked, to either side, in any wind; and on it again when that is taken back', () => {
  for (const tasKt of [130, 250, 430]) {
    for (const [windFromTrue, windKt] of [[0, 0], [330, 40]] as const) {
      for (const nm of [5, -12.5, 0.3]) {
        const { cdu, model, flight, beside } = start({ tasKt, windFromTrue, windKt, bearing: 240, nm: 20 });
        const { system } = cdu;
        system.plans.replace('active', [V, fix('FAR', advance(V.position, 60, 400))].map(planWaypoint));
        system.flyInto(1);
        model.position = advance(V.position, 60, 5);
        flight.fly(60);
        const what = `${tasKt} kt, wind ${windFromTrue}/${windKt}, ${nm} NM`;
        assert.equal(system.flyBeside(nm), null, what);
        let most = 0;
        flight.fly(900, () => (most = Math.max(most, beside() * Math.sign(nm))));
        near(beside(), nm, 0.04, what);
        assert.ok(most < Math.abs(nm) + 0.25, `${what}: no farther out than ${most.toFixed(2)}`);
        near(turnAngle(model.sample().trackTrue, system.tracker.state(system.position as Position)?.courseTrue ?? 0), 0, 0.5, `${what}: along the leg`);
        assert.equal(system.steeringPanel().besideNm, nm);
        assert.equal(system.flownLeg()?.way, 'beside');
        assert.equal(system.flyBeside(0), null);
        flight.fly(900);
        near(beside(), 0, 0.04, `${what}: and back`);
        assert.equal(system.flownLeg()?.way, 'track');
      }
    }
  }
});

test('every leg change ends it: by itself, by a direct-to, by the pilot; and no change of the plan behind the leg does', () => {
  const { cdu, flight, model } = start({ bearing: 240, nm: 10 });
  const { system } = cdu;
  const { tracker } = system;
  system.flyInto(1);
  model.position = advance(V.position, 60, 20);
  flight.fly(1);
  system.flyBeside(4);
  system.plans.insert('active', 2, planWaypoint(fix('MORE', advance(W.position, 80, 20))));
  assert.equal(tracker.leg?.besideNm, 4);
  assert.ok(flight.flyUntil(() => tracker.leg?.to.ident === 'MORE', 900));
  assert.equal(tracker.leg?.besideNm, 0);
  for (const change of [() => system.directTo(planWaypoint(X)), () => system.flyLeg(planWaypoint(W), planWaypoint(X)), () => system.flyInto(3), () => system.flyCourse(3, 100, 0)]) {
    system.flyBeside(-3);
    assert.equal(tracker.leg?.besideNm, -3);
    change();
    assert.equal(tracker.leg?.besideNm, 0);
  }
});

test('there is none without a leg, in a pattern or a turn, or once an approach is armed', () => {
  const none = poweredUnit().cdu.system;
  assert.equal(none.flyBeside(5), 'no-leg');
  const nav = approachNav();
  const { cdu, flight } = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'DRK', from: 195, tasKt: 150 });
  const { system } = cdu;
  flight.fly(1);
  assert.equal(system.approach, 'armed');
  assert.equal(system.flyBeside(5), 'approach');
  assert.equal(system.flyBeside(0), null, 'to take one back is allowed at all times');
  system.plans.cancelProcedure('active', 'approach');
  flight.fly(1);
  assert.equal(system.flyBeside(5), null);

  const held = start({ bearing: 180, nm: 3 });
  held.cdu.system.setHold('active', 0, { inboundTrue: 0, variation: 0, turn: 'R', minutes: 1, distanceNm: null, exit: 'MANUAL', pilot: true });
  assert.ok(held.flight.flyUntil(() => held.cdu.system.tracker.holding !== null, 200));
  assert.equal(held.cdu.system.flyBeside(2), 'maneuver');
});

test('beside an arc the aircraft goes round at another distance from its middle', () => {
  const nav = approachNav();
  // In still air it is as exact as on the arc itself: farther in the aircraft comes round faster, and the bug with it.
  for (const [nm, windKt, within] of [[1.5, 20, 0.15], [-1.5, 20, 0.15], [3, 0, 0.004], [-4, 0, 0.004]] as const) {
    const { cdu, flight } = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, tasKt: 150, windFromTrue: 30, windKt });
    const { system } = cdu;
    assert.ok(flight.flyUntil(() => system.tracker.leg?.path.kind === 'arc', 600));
    // On an approach there is none. The arc of one that has been canceled is flown to its end.
    assert.equal(system.flyBeside(nm), 'approach');
    assert.equal(system.cancelApproach(), true);
    assert.equal(system.flyBeside(nm), null);
    let last = Number.NaN;
    flight.fly(400, () => {
      if (system.tracker.leg?.path.kind === 'arc') last = distanceNm(system.position as Position, DRK.position);
    });
    // The middle is on the right hand: to the right is nearer to it.
    near(last, 10 - nm, within, `${nm} NM`);
  }
});
