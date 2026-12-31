/**
 * Headings, typed courses and lines beside the leg where one thing meets another: on the ground, while the pilot flies, in the middle
 * of a turn, at the next leg, in a pattern, on an approach, and on the next flight. Each of these was a fault once.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Cdu } from '../src/core/cdu/cdu.ts';
import { planWaypoint } from '../src/core/fpl/plans.ts';
import { advance, bearingTrue, turnAngle, wrap360 } from '../src/core/geo/course.ts';
import type { TurnSide } from '../src/core/geo/path.ts';
import { pathBeside, pathLengthNm, pathState, startCourse, trackPath } from '../src/core/geo/path.ts';
import type { Position } from '../src/core/geo/position.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import { FlightModel } from '../src/core/sim/flight-model.ts';
import { approachNav, DECLINATION, DRK, radial } from './fixtures/approach.ts';
import { onApproach } from './support/approach.ts';
import { fix } from './support/corner.ts';
import { DEMO_LINK, DEMO_LIVE } from './support/sim.ts';
import { SteeredFlight } from './support/steered.ts';
import { poweredUnit } from './support/unit.ts';

const near = (actual: number, expected: number, within: number, what: string): void => assert.ok(Math.abs(actual - expected) <= within, `${what}: ${actual} is not within ${within} of ${expected}`);

const A = fix('AAA', { lat: 40, lon: -100 });
const B = fix('BBB', advance(A.position, 0, 90));
const C = fix('CCC', advance(B.position, 40, 60));
const D = fix('DDD', advance(C.position, 90, 60));

interface Start {
  tasKt?: number;
  /** How far along the leg from A to B, which leads north, and how far to the right of it. */
  alongNm?: number;
  offNm?: number;
  headingTrue?: number;
}

interface Flying {
  cdu: Cdu;
  model: FlightModel;
  flight: SteeredFlight;
  at(): Position;
  beside(): number;
  /** Fly on, and say by how many degrees the aircraft has turned meanwhile, to the right being positive. */
  turning(seconds: number): number;
}

function flying(model: FlightModel, waypoints = [A, B, C, D]): Flying {
  const unit = poweredUnit();
  const { cdu } = unit;
  cdu.system.plans.replace('active', waypoints.map(planWaypoint));
  const flight = new SteeredFlight(unit, model);
  const at = (): Position => cdu.system.position as Position;
  const turning = (seconds: number): number => {
    let [turned, last] = [0, model.headingTrue];
    flight.fly(seconds, () => {
      turned += turnAngle(last, model.headingTrue);
      last = model.headingTrue;
    });
    return turned;
  };
  return { cdu, model, flight, at, turning, beside: () => cdu.system.tracker.state(at())?.crossTrackNm ?? Number.NaN };
}

/** A unit on the leg from A to B that steers an aircraft beside it. */
function start({ tasKt = 220, alongNm = 15, offNm = 6, headingTrue = 0 }: Start = {}): Flying {
  const made = flying(new FlightModel({ position: advance(advance(A.position, 0, alongNm), 90, offNm), tasKt, altitudeFt: 9000, headingTrue }));
  made.cdu.system.flyLeg(planWaypoint(A), planWaypoint(B));
  made.cdu.setSteering(true);
  made.flight.fly(0.1);
  return made;
}

const said = (cdu: Cdu): string[] => cdu.system.listMessages().filter(({ id }) => id === 'INTERCEPT').map(({ text }) => text);
const heading = (headingMag: number, turn: TurnSide | null = null, mode: 'select' | 'intercept' = 'select') => ({ headingMag, turn, mode });

// ---------------------------------------------------------- a side that was given

test('Found by review: a side is counted from the takeoff, and not from the gate, however the aircraft taxies', () => {
  for (const [gate, taxi, runway, turn, to] of [
    [120, [[90, 'L'], [0, 'L'], [270, 'L']], 270, 'R', 30],
    [100, [[180, 'R'], [270, 'R']], 270, 'R', 200],
    [300, [[270, 'L'], [180, 'L'], [90, 'L']], 90, 'L', 200],
    [250, [[250, 'L']], 158, 'R', 250],
  ] as Array<[number, Array<[number, TurnSide]>, number, TurnSide, number]>) {
    const what = `from ${gate} to runway ${runway}, ${turn}${to}`;
    const made = flying(new FlightModel({ position: A.position, tasKt: 160, altitudeFt: 700, headingTrue: gate }), []);
    const { cdu, model, flight } = made;
    model.onGround = true;
    cdu.setSteering(true);
    cdu.system.flyHeading(heading(to, turn));
    model.rollKt = 12;
    for (const [next, way] of [...taxi, [runway, 'R']] as Array<[number, TurnSide]>) {
      const sign = way === 'R' ? 1 : -1;
      for (let left = wrap360(sign * turnAngle(model.headingTrue, next)); left > 1e-6; left -= 3) {
        model.turnTo(wrap360(model.headingTrue + sign * Math.min(left, 3)));
        flight.fly(0.1);
      }
    }
    assert.equal(cdu.system.tracker.vector?.turn, turn, `${what}: no taxiway uses the side up`);
    model.rollKt = 0;
    model.onGround = false;
    const sign = turn === 'R' ? 1 : -1;
    near(made.turning(300), sign * wrap360(sign * turnAngle(runway, to)), 1, what);
    near(turnAngle(model.headingTrue, to), 0, 0.2, what);
  }
});

test('Found by review: while the pilot turns the aircraft a side is not counted, and one that was flown by hand is used up', () => {
  // On 010, `R350` typed, and the unit does not steer. The pilot goes to 350 the short way. Minutes later the unit is told to steer.
  const made = start({ headingTrue: 10 });
  const { cdu, model, flight } = made;
  cdu.setSteering(false);
  cdu.system.flyHeading(heading(350, 'R'));
  flight.fly(1);
  model.setHeadingBug(350);
  flight.fly(60);
  near(turnAngle(model.headingTrue, 350), 0, 0.2, 'by hand');
  cdu.setSteering(true);
  near(made.turning(120), 0, 0.3, 'no circle');
  // The same on 010, where the unit begins to steer before anybody has turned: by the right, all the way.
  const other = start({ headingTrue: 10 });
  other.cdu.setSteering(false);
  other.model.setHeadingBug(10);
  other.cdu.system.flyHeading(heading(350, 'R'));
  other.flight.fly(30);
  other.cdu.setSteering(true);
  near(other.turning(240), 340, 1, 'as it was asked');
});

test('Found by review: an aircraft that is put somewhere else in the middle of a turn has the turn before it that is left from there', () => {
  const made = start({ headingTrue: 0 });
  const { cdu, model, flight } = made;
  cdu.system.flyHeading(heading(300, 'R'));
  flight.fly(20);
  assert.ok((cdu.system.tracker.turnLeftDeg ?? 0) > 200);
  model.position = advance(model.position, 90, 60);
  model.turnTo(280);
  near(made.turning(200), 20, 2, 'from 280 to 300 by the right');
});

test('Found by review: another heading in the middle of a wide turn is turned to by the shorter way, and so is the leg', () => {
  const made = start({ headingTrue: 0, offNm: 30 });
  const { cdu, model, flight } = made;
  cdu.system.flyHeading(heading(175));
  assert.ok(flight.flyUntil(() => turnAngle(0, model.headingTrue) > 25, 60) && model.headingTrue < 60);
  const from = model.headingTrue;
  cdu.system.flyHeading(heading(250));
  // The turn to the right that it is in goes on for a moment.
  near(made.turning(150), turnAngle(from, 250), 8, 'to the left');
  assert.ok(turnAngle(from, 250) < -100);
  cdu.system.flyHeading(heading(75));
  assert.ok(flight.flyUntil(() => Math.abs(turnAngle(model.headingTrue, 250)) > 25, 60));
  const [now, side] = [model.headingTrue, Math.sign(turnAngle(250, model.headingTrue))];
  const back = side > 0 ? 130 : 10;
  cdu.system.flyHeading(heading(back));
  near(made.turning(150), turnAngle(now, back), 8, 'and once more');
});

// ----------------------------------------------- whether a heading meets the leg

test('Found by review: a heading that leads away from the leg is flown, also where the turn to it goes through the other way along the leg', () => {
  for (const [tasKt, offNm, from, to, turn] of [[180, -3, 100, 265, 'R'], [250, -5, 100, 270, 'R'], [180, 3, 260, 92, 'L'], [180, 3, 260, 70, 'L'], [220, 2.7, 260, 143, null]] as Array<[number, number, number, number, TurnSide | null]>) {
    const made = start({ tasKt, offNm, headingTrue: from, alongNm: 40 });
    const { cdu, model, flight } = made;
    cdu.system.flyHeading(heading(from));
    flight.fly(2);
    cdu.system.flyHeading(heading(to, turn, 'intercept'));
    const what = `${tasKt} kt, ${offNm} NM, from ${from} to ${turn ?? ''}${to}`;
    assert.deepEqual(said(cdu), ['NO COURSE INTERCEPT'], what);
    flight.fly(240, () => assert.ok(cdu.system.tracker.vector !== null, `${what}: dropped on ${model.headingTrue.toFixed(0)}, ${made.beside().toFixed(1)} NM beside the leg`));
    near(turnAngle(model.headingTrue, to), 0, 0.3, what);
  }
});

test('what is said of a heading is what comes of it, wherever the aircraft is and whichever way it points', () => {
  let seed = 7;
  const random = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const [none, met] = [[0, 0], [0, 0]] as [[number, number], [number, number]];
  for (let flight = 0; flight < 150; flight++) {
    const from = random() * 360;
    const made = start({ tasKt: 130 + random() * 200, offNm: random() * 16 - 8, headingTrue: from, alongNm: 45 });
    const { cdu } = made;
    cdu.system.flyHeading(heading(from));
    made.flight.fly(3);
    const to = Math.round(random() * 360) % 360;
    const turn = random() < 0.5 ? null : random() < 0.5 ? 'L' : 'R';
    const beside = made.beside();
    cdu.system.flyHeading(heading(to, turn, 'intercept'));
    const nothing = said(cdu).includes('NO COURSE INTERCEPT');
    const tally = nothing ? none : met;
    tally[0] += 1;
    // One that is said to meet it meets it, if only it is given the time: the distance to go is known.
    const line = cdu.system.tracker.lineAt(made.at()) ?? assert.fail();
    const miles = cdu.system.meeting(line, to, turn)?.nm ?? 25;
    const taken = made.flight.flyUntil(() => cdu.system.tracker.vector === null, Math.min(900, ((miles + 8) / made.model.tasKt) * 3600));
    // A turn that comes to the leg by a hair may miss it by one. The unit then says so.
    if (nothing ? taken : !taken && miles < 40 && said(cdu).length === 0) tally[1] += 1;
    if (nothing && taken) assert.fail(`${made.model.tasKt.toFixed(0)} kt, ${beside.toFixed(2)} NM beside, from ${from.toFixed(0)} to ${turn ?? ''}${to}: said to lead nowhere, and taken at ${made.beside().toFixed(2)} NM`);
  }
  assert.ok(none[0] > 30 && met[0] > 60, `${none[0]} that lead nowhere, ${met[0]} that do`);
  assert.deepEqual([none[1], met[1]], [0, 0]);
});

test('Found by review: a heading the other way along the leg does not join it, and a downwind leg stays one', () => {
  for (const [to, joins] of [[181, false], [170, false], [205, false], [215, true], [145, true]] as const) {
    // On the side from which the heading would come to the leg in the end.
    const made = start({ tasKt: 180, offNm: to > 180 ? 2 : -2, headingTrue: to, alongNm: 60 });
    const { cdu } = made;
    cdu.system.flyHeading(heading(to));
    made.flight.fly(5);
    cdu.system.flyHeading(heading(to, null, 'intercept'));
    assert.deepEqual(said(cdu), joins ? [] : ['NO COURSE INTERCEPT'], `${to}`);
    made.flight.fly(20);
    assert.equal(cdu.system.tracker.vector === null, joins, `${to}: ${joins ? 'the turn is as wide as the leg is far' : 'on it goes'}`);
  }
});

test('Found by review: a heading that leads away from the leg is flown also when it is typed on the leg', () => {
  for (const [offNm, to, words, flown] of [[0.03, 40, ['NO COURSE INTERCEPT'], true], [-0.03, 320, ['NO COURSE INTERCEPT'], true], [-0.03, 40, [], false], [0.03, 1, [], false]] as const) {
    const made = start({ offNm, headingTrue: 0 });
    const { cdu } = made;
    cdu.system.flyHeading(heading(to, null, 'intercept'));
    assert.deepEqual(said(cdu), words, `${offNm} NM, ${to}`);
    made.flight.fly(20);
    assert.equal(cdu.system.tracker.vector !== null, flown, `${offNm} NM, ${to}`);
  }
});

test('an aircraft of which nothing is heard while it goes over the leg is turned onto it from the other side', () => {
  const made = start({ offNm: 5, headingTrue: 270 });
  const { cdu, model, flight } = made;
  cdu.system.flyHeading(heading(270, null, 'intercept'));
  assert.ok(flight.flyUntil(() => made.beside() < 3, 60));
  assert.ok(cdu.system.tracker.vector !== null && made.beside() > 2);
  // For seventy seconds the simulator loads scenery. The aircraft flies on.
  flight.silence(70);
  for (let second = 0; second < 70; second += 0.1) model.step(0.1);
  flight.fly(0.1);
  assert.ok(made.beside() < -1, `${made.beside()} NM`);
  assert.equal(cdu.system.tracker.vector, null);
  flight.fly(240);
  near(made.beside(), 0, 0.05, 'on the leg');
});

test('an arc is not joined on the straight way on behind its end, nor on that before its beginning', () => {
  const nav = approachNav();
  for (const [from, along] of [[305, 35], [259, 349 - 180]] as const) {
    const { cdu, flight, model } = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, tasKt: 150 });
    const { system } = cdu;
    assert.ok(flight.flyUntil(() => system.tracker.leg?.path.kind === 'arc', 600));
    // Two miles off that end of the arc, in the direction that it has there, and flying away from it.
    system.flyHeading(heading(0));
    model.position = advance(radial(from, 10), wrap360(along + DECLINATION), 2);
    model.turnTo(wrap360(along + DECLINATION));
    flight.fly(1);
    system.flyHeading(heading(Math.round(model.sample().headingMag), null, 'intercept'));
    assert.deepEqual(said(cdu), ['NO ARC INTERCEPT'], `radial ${from}`);
    flight.fly(20);
    assert.notEqual(system.tracker.vector, null, `radial ${from}`);
  }
});

// ------------------------------------------------------------------ another leg

test('Found by review: an intercept goes on when another leg takes the place of the one that it was to meet, on whatever side that lies', () => {
  const made = start({ offNm: 20, headingTrue: 330, alongNm: 30 });
  const { cdu } = made;
  const { system } = cdu;
  system.flyHeading(heading(330, null, 'intercept'));
  made.flight.fly(20);
  // The leg from C to D lies to the north, and the aircraft is to the right of it as it was to the right of the first; and of B to C it is to the right too.
  system.flyLeg(planWaypoint(C), planWaypoint(D));
  made.flight.fly(30);
  assert.equal(system.tracker.vector?.headingMag, 330);
  // One on whose other side it is.
  system.flyLeg(planWaypoint(fix('EEE', advance(A.position, 90, 60))), planWaypoint(fix('FFF', advance(B.position, 90, 60))));
  assert.ok(made.beside() < -20);
  made.flight.fly(30);
  assert.equal(system.tracker.vector?.headingMag, 330);
  assert.deepEqual(said(cdu), ['NO COURSE INTERCEPT']);
  // And a waypoint of the pilot's own that is moved under the leg.
  const own = start({ offNm: 12, headingTrue: 330 });
  own.cdu.system.storePilotWaypoint('MINE', B.position);
  own.cdu.system.flyLeg(planWaypoint(A), { ...planWaypoint(B), ident: 'MINE', kind: 'pilot' });
  own.cdu.system.flyHeading(heading(330, null, 'intercept'));
  own.flight.fly(10);
  own.cdu.system.storePilotWaypoint('MINE', advance(B.position, 90, 90));
  assert.ok(own.beside() < 0);
  own.flight.fly(10);
  assert.equal(own.cdu.system.tracker.vector?.headingMag, 330);
});

test('Found by review: with no leg any more there is nothing to meet, and the unit says so', () => {
  const made = start({ offNm: 5, headingTrue: 330 });
  const { cdu, model } = made;
  const { system } = cdu;
  model.onGround = true;
  model.rollKt = 10;
  made.flight.fly(1);
  system.flyHeading(heading(330, null, 'intercept'));
  made.flight.fly(1);
  assert.deepEqual(said(cdu), []);
  // Another departure: on the ground that ends the leg.
  system.plans.remove('active', 0);
  made.flight.fly(0.2);
  assert.ok(!system.tracker.leg);
  assert.deepEqual(said(cdu), ['NO COURSE INTERCEPT']);
  // The takeoff without one: the heading is flown all the same.
  model.onGround = false;
  made.flight.fly(20);
  assert.deepEqual([system.tracker.vector?.headingMag, system.coupling.state], [330, 'active']);
  assert.deepEqual(said(cdu), ['NO COURSE INTERCEPT']);
  // The first leg made again, to somewhere that the heading leads to.
  const W = fix('WWW', advance(A.position, 270, 20));
  system.flyLeg(planWaypoint(fix('SSS', advance(W.position, 180, 60))), planWaypoint(fix('NNN', advance(W.position, 0, 90))));
  assert.deepEqual(said(cdu), []);
});

test('an intercept waits for the takeoff: an aircraft that taxies over the line of its first leg has not met it', () => {
  const made = start({ offNm: 0.05, headingTrue: 330 });
  const { cdu, model, flight } = made;
  model.onGround = true;
  model.rollKt = 15;
  flight.fly(1);
  cdu.system.flyHeading(heading(330, null, 'intercept'));
  flight.fly(60);
  assert.ok(made.beside() < -0.05, `across: ${made.beside()}`);
  assert.equal(cdu.system.tracker.vector?.headingMag, 330);
});

test('a heading typed in the turn to a waypoint that is flown direct ends that turn: the line of the leg stays where it is, and can be met', () => {
  const { cdu, flight, beside } = start({ offNm: 0, alongNm: 30, headingTrue: 90 });
  const { system } = cdu;
  system.directToPlan(1);
  flight.fly(2);
  const path = system.tracker.leg?.path;
  assert.equal(system.tracker.leg?.joining, true);
  system.flyHeading(heading(90));
  flight.fly(90);
  assert.ok(beside() > 3);
  system.flyHeading(heading(330, null, 'intercept'));
  assert.deepEqual(said(cdu), []);
  assert.ok(flight.flyUntil(() => system.tracker.vector === null, 900));
  flight.fly(120);
  assert.deepEqual([system.tracker.leg?.joining, system.tracker.leg?.path], [false, path]);
  near(beside(), 0, 0.05, 'on that line');
});

// ------------------------------------------------------------- the leg change mode

test('Found by review: the mode that the pilot has chosen for a typed course stays when the course is corrected, and after it', () => {
  for (const [first, chosen] of [['AUTO', 'MAN'], ['MAN', 'AUTO']] as const) {
    const made = start({ offNm: 10 });
    const { system } = made.cdu;
    system.setLegChange(first);
    system.flyCourse(1, 340, 0);
    assert.equal(system.tracker.legChange, first);
    system.setLegChange(chosen);
    system.flyCourse(1, 338, 0);
    assert.equal(system.tracker.legChange, chosen, 'corrected');
    system.directTo(planWaypoint(B));
    assert.equal(system.tracker.legChange, chosen, 'and done with');
  }
});

test('Found by review: MAN for a course that led away from its waypoint is not left over for the next flight', () => {
  const made = start({ offNm: 1, alongNm: 100 });
  const { cdu, model } = made;
  const { system } = cdu;
  system.flyCourse(1, 0, 0);
  assert.equal(system.tracker.legChange, 'MAN');
  model.onGround = true;
  model.rollKt = 5;
  made.flight.fly(5);
  assert.equal(system.tracker.legChange, 'MAN', 'as long as the leg is there');
  system.plans.replace('active', [C, D].map(planWaypoint));
  assert.deepEqual([system.tracker.leg, system.tracker.legChange], [null, 'AUTO']);
  // The pilot's own choice is another thing.
  system.flyLeg(planWaypoint(C), planWaypoint(D));
  system.setLegChange('MAN');
  system.plans.replace('active', [A, B].map(planWaypoint));
  assert.equal(system.tracker.legChange, 'MAN');
});

test('Found by review: of a course that a heading is to meet it is the place where they meet that says whether the leg goes on by itself', () => {
  // Abeam the runway on a downwind leg: the waypoint is behind the aircraft as the final course goes. The base leg meets the course before it.
  const downwind = (): Flying => {
    const made = start({ tasKt: 160, offNm: 6, alongNm: 97, headingTrue: 180 });
    made.cdu.system.flyHeading(heading(180));
    made.flight.fly(1);
    return made;
  };
  const base = downwind();
  const { system } = base.cdu;
  system.flyCourse(1, 0, 0);
  assert.equal(system.tracker.legChange, 'MAN', 'the leg change mode');
  base.flight.fly(400);
  assert.equal(system.tracker.legChange, 'MAN', 'and that stays while the heading is a heading and nothing else');
  system.flyHeading(heading(270, null, 'intercept'));
  assert.deepEqual([said(base.cdu), system.tracker.legChange], [[], 'AUTO']);
  assert.ok(base.flight.flyUntil(() => system.tracker.vector === null, 900));
  assert.deepEqual([system.tracker.leg?.to.ident, system.tracker.legChange], ['BBB', 'AUTO']);
  assert.ok(base.flight.flyUntil(() => system.tracker.leg?.to.ident === 'CCC', 900), 'and at its waypoint the next leg begins');

  // One that meets it behind the waypoint is for flying away from there.
  const out = downwind();
  out.cdu.system.flyCourse(1, 0, 0);
  out.cdu.system.flyHeading(heading(320, null, 'intercept'));
  assert.deepEqual([said(out.cdu), out.cdu.system.tracker.legChange], [['INTERCEPT PAST FIX'], 'MAN']);
  assert.ok(out.flight.flyUntil(() => out.cdu.system.tracker.vector === null, 900));
  out.flight.fly(200);
  assert.deepEqual([out.cdu.system.tracker.leg?.to.ident, out.cdu.system.tracker.legChange], ['BBB', 'MAN']);
  near(out.beside(), 0, 0.05, 'on the course');

  // A heading that is only a heading decides nothing, and nor does one that leads nowhere. If the wind then brings it to the course before the waypoint after all, that does.
  const drifting = downwind();
  drifting.cdu.system.flyCourse(1, 0, 0);
  drifting.cdu.system.flyHeading(heading(220));
  assert.equal(drifting.cdu.system.tracker.legChange, 'MAN');
  drifting.cdu.system.flyHeading(heading(180));
  drifting.flight.fly(300);
  drifting.cdu.system.flyHeading(heading(195, null, 'intercept'));
  assert.deepEqual([said(drifting.cdu), drifting.cdu.system.tracker.legChange], [['NO COURSE INTERCEPT'], 'MAN']);
  drifting.model.windFromTrue = 90;
  drifting.model.windKt = 70;
  assert.ok(drifting.flight.flyUntil(() => drifting.cdu.system.tracker.vector === null, 900));
  assert.equal(drifting.cdu.system.tracker.legChange, 'AUTO');

  // On AUTO, by the pilot's own word, one that is met behind its waypoint gives way to the next leg at once; and so does any leg that was not typed.
  const own = downwind();
  own.cdu.system.flyCourse(1, 0, 0);
  own.cdu.system.setLegChange('AUTO');
  own.cdu.system.flyHeading(heading(320, null, 'intercept'));
  assert.equal(own.cdu.system.tracker.legChange, 'AUTO');
  const plain = downwind();
  plain.cdu.system.flyCourse(1, 0, 0);
  plain.cdu.system.flyInto(1);
  plain.cdu.system.flyHeading(heading(320, null, 'intercept'));
  assert.deepEqual([said(plain.cdu), plain.cdu.system.tracker.legChange], [['INTERCEPT PAST FIX'], 'AUTO']);
  assert.ok(plain.flight.flyUntil(() => plain.cdu.system.tracker.vector === null, 900));
  plain.flight.fly(0.2);
  assert.deepEqual([plain.cdu.system.tracker.legChange, plain.cdu.system.tracker.leg?.to.ident], ['AUTO', 'CCC']);

  // What the pilot has chosen meanwhile stays, whatever comes of the heading.
  const chosen = downwind();
  chosen.cdu.system.flyCourse(1, 0, 0);
  chosen.flight.fly(400);
  chosen.cdu.system.setLegChange('MAN');
  chosen.cdu.system.flyHeading(heading(270, null, 'intercept'));
  assert.ok(chosen.flight.flyUntil(() => chosen.cdu.system.tracker.vector === null, 900));
  assert.equal(chosen.cdu.system.tracker.legChange, 'MAN');

  // A heading that is taken back before the waypoint: the same as one that has met the course there.
  const taken = downwind();
  taken.cdu.system.flyCourse(1, 0, 0);
  taken.flight.fly(400);
  assert.ok((taken.cdu.system.tracker.state(taken.at())?.alongToGoNm ?? 0) > 5);
  assert.equal(taken.cdu.system.tracker.legChange, 'MAN');
  taken.cdu.system.leaveHeading();
  assert.equal(taken.cdu.system.tracker.legChange, 'AUTO');
});

// --------------------------------------------------------- patterns and turns

const HOLD = { inboundTrue: 300, variation: 0, turn: 'R', minutes: 1, distanceNm: null, exit: 'MANUAL', pilot: true } as const;

test('Found by review: a course that leads away from a waypoint with a pattern is flown, and one that leads to it ends in the pattern', () => {
  for (const exit of ['MANUAL', 'AUTO'] as const) {
    const made = start({ offNm: 2, alongNm: 100, headingTrue: 20 });
    const { cdu } = made;
    const { system } = cdu;
    system.setHold('active', 1, { ...HOLD, exit });
    system.flyCourse(1, 20, 0);
    assert.equal(system.tracker.legChange, 'MAN');
    assert.ok(system.listMessages().some(({ text }) => text === 'NO AUTO LEG CHG'), exit);
    made.flight.fly(400);
    assert.deepEqual([system.tracker.leg?.to.ident, system.tracker.leg?.typed?.inbound, system.tracker.maneuver], ['BBB', false, null], exit);
    near(made.beside(), 0, 0.05, `${exit}: on the course`);
    assert.ok(distanceNm(made.at(), B.position) > 25, exit);
    // On AUTO the pilot is done with the course, and the pattern that the aircraft never came to is not flown any more.
    system.setLegChange('AUTO');
    made.flight.fly(0.2);
    assert.equal(system.tracker.leg?.to.ident, 'CCC', exit);
  }
  const to = start({ offNm: 2, alongNm: 70, headingTrue: 0 });
  to.cdu.system.setHold('active', 1, HOLD);
  to.cdu.system.flyCourse(1, 350, 0);
  assert.ok(to.flight.flyUntil(() => to.cdu.system.tracker.holding !== null, 900));
  // Typed with the waypoint behind the aircraft, and met before it: the aircraft does come there.
  const round = start({ offNm: 6, alongNm: 70, headingTrue: 180 });
  round.cdu.system.setHold('active', 1, HOLD);
  round.cdu.system.flyHeading(heading(180));
  round.model.position = advance(advance(B.position, 0, 5), 90, 6);
  round.flight.fly(1);
  round.cdu.system.flyCourse(1, 0, 0);
  assert.equal(round.cdu.system.tracker.leg?.typed?.inbound, false);
  round.flight.fly(250);
  round.cdu.system.flyHeading(heading(270, null, 'intercept'));
  assert.ok(round.flight.flyUntil(() => round.cdu.system.tracker.holding !== null, 900));
  near(distanceNm(round.at(), B.position), 0, 0.6, 'over the waypoint');
});

test('Found by review: a pattern is entered on the course on which the aircraft comes to it after a heading', () => {
  // The leg leads north, the pattern is flown on 180: a parallel entry. But a heading has brought the aircraft to the waypoint from the north.
  const made = start({ offNm: 0.2, alongNm: 60 });
  const { system } = made.cdu;
  system.setHold('active', 1, { ...HOLD, inboundTrue: 180 });
  system.flyHeading(heading(180));
  made.model.position = advance(advance(B.position, 0, 10), 90, 0.2);
  made.model.turnTo(180);
  assert.ok(made.flight.flyUntil(() => distanceNm(made.at(), B.position) < 0.5, 400));
  system.leaveHeading();
  made.flight.fly(1);
  assert.equal(system.tracker.holding?.entry, 'direct');
});

test('Found by review: a pattern or a procedure turn that a heading has led past begins over its waypoint, and not where the heading is taken back', () => {
  const nav = approachNav();
  const { cdu, flight, model } = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'DRK', from: 195, tasKt: 150 });
  const { system } = cdu;
  model.position = advance(radial(194, 12), 104, 8);
  flight.fly(1);
  system.directToPlan(0);
  system.flyHeading(heading(3));
  const beyond = (): boolean => (system.tracker.state(system.position as Position)?.alongToGoNm ?? 0) < -6;
  assert.ok(flight.flyUntil(beyond, 900));
  system.leaveHeading();
  flight.fly(1);
  assert.deepEqual([system.tracker.maneuver, system.tracker.leg?.from, system.tracker.leg?.to.ident], [null, null, 'DRK'], 'on its way back');
  let nearest = Number.POSITIVE_INFINITY;
  assert.ok(flight.flyUntil(() => {
    nearest = Math.min(nearest, distanceNm(system.position as Position, DRK.position));
    return system.tracker.turning !== null;
  }, 900));
  assert.ok(nearest < 0.5, `over the fix: ${nearest.toFixed(2)} NM`);

  // Too fast for the turn, and on a heading past it: there is no turn to be too fast for.
  const fast = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'DRK', from: 195, tasKt: 330, awayNm: 14 });
  const slowDown = (): boolean => fast.cdu.system.listMessages().some(({ text }) => text === 'HIGH PROC TURN SPD');
  fast.flight.fly(3);
  assert.ok(slowDown());
  fast.cdu.system.flyHeading(heading(90));
  fast.flight.fly(1);
  assert.ok(!slowDown());

  // Twice in one flight: what was once sent back to a pattern is sent back again after another heading.
  const held = start({ offNm: 0, alongNm: 75 });
  held.cdu.system.setHold('active', 1, HOLD);
  for (const round of [1, 2]) {
    // The second time to the far side of the way back that the first has made.
    held.cdu.system.flyHeading(heading(round === 1 ? 30 : 210));
    held.flight.fly(round === 1 ? 700 : 500);
    assert.ok(distanceNm(held.at(), B.position) > 15);
    held.cdu.system.leaveHeading();
    held.flight.fly(1);
    assert.equal(held.cdu.system.tracker.holding, null, `round ${round}`);
    assert.ok(held.flight.flyUntil(() => held.cdu.system.tracker.holding !== null, 1500), `round ${round}`);
    near(distanceNm(held.at(), B.position), 0, 0.6, `round ${round}: over the waypoint`);
  }
});

test('an aircraft is sent back to its pattern once: where the pilot flies past it by hand after that, the pattern begins', () => {
  const { cdu, model, flight, at } = start({ offNm: 0, alongNm: 75 });
  const { system } = cdu;
  system.setHold('active', 1, HOLD);
  system.flyHeading(heading(30));
  flight.fly(700);
  system.leaveHeading();
  flight.fly(1);
  assert.deepEqual([system.tracker.leg?.from, system.tracker.leg?.to.ident, system.tracker.holding], [null, 'BBB', null], 'on its way back');
  // By hand, ten miles beside that way.
  cdu.setSteering(false);
  model.setHeadingBug(180);
  flight.fly(230);
  model.setHeadingBug(225);
  assert.ok(flight.flyUntil(() => system.tracker.holding !== null, 900));
  assert.ok(distanceNm(at(), B.position) > 6, `${distanceNm(at(), B.position).toFixed(1)} NM beside the waypoint`);
});

// -------------------------------------------------------------- beside the leg

test('a way beside a way: as far to the side, as long, and in its direction, on a line and on an arc', () => {
  const line = trackPath({ lat: 55, lon: 5 }, { lat: 58, lon: 25 });
  for (const nm of [8, -40, 99.9]) {
    for (const share of [-0.1, 0.02, 0.5, 0.9, 1.1]) {
      const on = advance(line.start, startCourse(line) ?? 0, pathLengthNm(line) * share);
      const beside = advance(on, (pathState(line, on).courseTrue ?? 0) + 90, nm - 3);
      const other = pathBeside(line, nm, beside);
      const state = pathState(other, beside);
      near(state.crossTrackNm ?? Number.NaN, -3, 0.02, `${nm} NM, ${share}`);
      near(state.alongToGoNm, pathState(line, beside).alongToGoNm, 0.1, `${nm} NM, ${share}: as much to go`);
      near(pathLengthNm(other), pathLengthNm(line), 0.1, `${nm} NM, ${share}: as long`);
    }
  }
  const arc = { kind: 'arc', center: DRK.position, start: radial(250, 10), end: radial(330, 10), radiusNm: 10, turn: 'R' } as const;
  const inside = pathBeside(arc, 2, radial(290, 10));
  assert.deepEqual([inside.kind, inside.kind === 'arc' ? Math.round(inside.radiusNm * 1000) : 0], ['arc', 8000]);
  near(pathState(inside, radial(290, 8)).crossTrackNm ?? Number.NaN, 0, 0.01, 'to the right is towards the middle');
  near(distanceNm(inside.start, radial(250, 8)), 0, 0.01, 'and it begins on the same radial');
  assert.equal(pathBeside(arc, 9.8, radial(290, 10)), arc, 'one with no room to go round is none');
  assert.equal(pathBeside(line, 0, line.start), line);
});

test('Found by review: a heading meets the line beside the leg that the aircraft is to fly', () => {
  for (const [offNm, besideNm, to] of [[20, 10, 315], [-20, -10, 50], [2, 10, 40]] as const) {
    const made = start({ offNm, headingTrue: to, alongNm: 20 });
    const { cdu } = made;
    const { system } = cdu;
    system.flyBeside(besideNm);
    system.flyHeading(heading(to, null, 'intercept'));
    assert.deepEqual(said(cdu), [], `${offNm} NM, wanted ${besideNm}`);
    assert.equal(system.steeringPanel().besideNm, 0, 'no line is flown while a heading is');
    assert.ok(made.flight.flyUntil(() => system.tracker.vector === null, 900));
    assert.equal(system.steeringPanel().besideNm, besideNm);
    let past = 0;
    const side = Math.sign(offNm - besideNm);
    made.flight.fly(240, () => (past = Math.max(past, (besideNm - made.beside()) * side)));
    near(past, 0, 0.3, `${offNm} NM, wanted ${besideNm}: across`);
    near(made.beside(), besideNm, 0.05, `${offNm} NM, wanted ${besideNm}`);
  }
});

test('Found by review: the line beside the leg ends with a pattern, and when an approach is armed; and there is none to a waypoint of an approach', () => {
  const held = start({ offNm: 0, alongNm: 80 });
  held.cdu.system.setHold('active', 1, HOLD);
  held.cdu.system.flyBeside(0.4);
  assert.ok(held.flight.flyUntil(() => held.cdu.system.tracker.holding !== null, 600));
  assert.equal(held.cdu.system.tracker.leg?.besideNm, 0);

  // Fifty miles out, on the way to where the approach begins.
  const nav = approachNav();
  const { cdu, flight, model } = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, tasKt: 200 });
  const { system } = cdu;
  const first = system.plans.waypoints('active')[0] ?? assert.fail();
  const outer = fix('OUT', advance(first.position, 250, 70));
  const inner = fix('INN', advance(first.position, 250, 5));
  system.plans.insert('active', 0, planWaypoint(outer));
  system.plans.insert('active', 1, planWaypoint(inner));
  system.flyLeg(planWaypoint(outer), planWaypoint(inner));
  model.position = advance(first.position, 250, 45);
  model.turnTo(bearingTrue(model.position, inner.position));
  flight.fly(1);
  assert.equal(system.approach, null);
  assert.equal(system.flyBeside(5), null);
  flight.fly(5);
  assert.equal(system.tracker.leg?.besideNm, 5);
  assert.ok(flight.flyUntil(() => system.approach === 'armed', 900));
  assert.deepEqual([system.tracker.leg?.to.ident, system.tracker.leg?.besideNm], ['INN', 0]);
  // And farther out still, where nothing is armed yet: the leg to a waypoint of the approach has none.
  model.position = advance(first.position, 250, 60);
  flight.fly(1);
  system.flyInto(2);
  assert.deepEqual([system.approach, system.tracker.leg?.to.ident, system.flyBeside(5)], [null, first.ident, 'approach']);
});

// ----------------------------------------------------------------- an approach

test('Found by review: an aircraft on a heading is not on the approach, however far that had come', () => {
  const nav = approachNav();
  const { cdu, flight } = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, tasKt: 150 });
  const { system } = cdu;
  assert.ok(flight.flyUntil(() => system.approach === 'active', 1500));
  assert.equal(system.scale, 'APRCH');
  system.flyHeading(heading(200));
  assert.deepEqual([system.approach, system.scale], ['armed', 'TRMNL']);
  flight.fly(60);
  assert.deepEqual([system.approach, system.scale], ['armed', 'TRMNL']);
  system.leaveHeading();
  assert.equal(system.approach, 'active');
});

test('Found by review: the simulator behind the link is another one: its aircraft was given no heading', () => {
  const made = start({ offNm: 6 });
  const { cdu } = made;
  cdu.system.flyHeading(heading(330, null, 'intercept'));
  cdu.simStatus({ ...DEMO_LIVE, simulator: 'another' }, { ...DEMO_LINK, label: 'X-PLANE WEB' });
  assert.equal(cdu.system.tracker.vector, null);
  assert.deepEqual(said(cdu), []);
});
