/**
 * Ten thousand pilot actions at random around typed headings: headings with and without a side, intercepts of legs, arcs and typed
 * courses, courses typed on NAVIGATION 1/4, flying beside a leg, direct-tos, plans that change underneath, with an aircraft that
 * now and then is put somewhere else, lands or is not heard of. After each action it is looked at whether the screen, the leg, the
 * heading, the bug, the messages, the recording and the data line still agree.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { KeyId } from '../src/core/cdu/keys.ts';
import { planWaypoint } from '../src/core/fpl/plans.ts';
import { planProcedure, procedureWaypoints } from '../src/core/fpl/procedures.ts';
import { advance, bearingTrue, turnAngle, wrap360 } from '../src/core/geo/course.ts';
import { pathPoints } from '../src/core/geo/path.ts';
import type { Position } from '../src/core/geo/position.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import type { FlownLeg } from '../src/core/guidance/tracker.ts';
import type { HeadingVector } from '../src/core/guidance/vector.ts';
import { FlightModel } from '../src/core/sim/flight-model.ts';
import { approachNav, DRK } from './fixtures/approach.ts';
import { choice } from './support/approach.ts';
import { fix } from './support/corner.ts';
import { SteeredFlight } from './support/steered.ts';
import { cursorBox, line, overdrawn, poweredUnit, press, screenText, type } from './support/unit.ts';

/** The first number anywhere in a value that is none, with the way to it. */
function notANumber(value: unknown, at: string = ''): string | null {
  if (typeof value === 'number') return Number.isFinite(value) ? null : at;
  if (value === null || typeof value !== 'object') return null;
  for (const [key, inner] of Object.entries(value)) {
    const found = notANumber(inner, `${at}.${key}`);
    if (found !== null) return found;
  }
  return null;
}

test('ten thousand pilot actions around typed headings: nothing breaks, and screen, leg, heading, bug, messages and data line agree', () => {
  let seed = 20261231;
  const random = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
  const nav = approachNav();
  const unit = poweredUnit({ nav });
  const { cdu } = unit;
  const { system } = cdu;
  system.initialized = true;
  const { tracker, plans } = system;
  const model = new FlightModel({ position: advance(DRK.position, 200, 12), tasKt: 170, windFromTrue: 240, windKt: 30, altitudeFt: 9000, headingTrue: 20, variationEast: 12 });
  const flight = new SteeredFlight(unit, model);
  const hit = (...keys: KeyId[]): void => press(cdu, ...keys);
  const LEFT: readonly KeyId[] = ['L1', 'L2', 'L3', 'L4', 'L5'];
  const NAMES = ['DRK', 'DILLY', 'HOLDD', 'FAFIX', 'ONE', 'TWO', 'THREE', 'FOUR'];
  const load = (): void => {
    if (random() < 0.5) {
      // A route of its own, farther from the airport than an approach is armed at for the most part.
      let at = advance(DRK.position, random() * 360, 20 + random() * 40);
      const route = ['ONE', 'TWO', 'THREE', 'FOUR'].map((ident) => {
        at = advance(at, random() * 360, 8 + random() * 25);
        return planWaypoint(fix(ident, at));
      });
      plans.replace('active', route);
      return;
    }
    const [name, transition] = pick([['VOR', 'D259J'], ['VOR', 'D349J'], ['VOR', 'DRK'], ['RNAV', 'HOLDD'], ['RNAV A', 'WESTT']] as const);
    const option = choice(nav, 'KPRC', name, transition);
    const made = planProcedure(nav, 'KPRC', option, procedureWaypoints(nav, 'KPRC', option) ?? []);
    plans.setProcedure('active', 'approach', made.record, made.waypoints);
  };
  const heading = (): string => `${pick(['', '', 'L', 'R'])}${Math.floor(random() * 380)}`;
  /** Something on HEADING VECTOR, in the usual order or in another. */
  const vector = (): void => {
    hit('HDG');
    if (random() < 0.85) {
      type(cdu, heading());
      hit(pick<KeyId>(['ENTER', 'ENTER', 'ENTER', 'L2']));
    } else hit(pick<KeyId>(['ENTER', 'L2', 'L3', 'L4', 'R4']));
    const roll = random();
    if (roll < 0.35) hit('ENTER');
    else if (roll < 0.85) {
      if (cdu.snapshot().cursorFieldId !== 'MODE') hit('L3');
      hit('BACK', 'ENTER');
      for (let n = Math.floor(random() * 5); n > 0; n--) hit('BACK');
      if (random() < 0.15) type(cdu, pick(NAMES));
      hit('ENTER');
      if (random() < 0.4) type(cdu, String(Math.floor(random() * 365)));
      hit('ENTER', 'ENTER');
    } else hit(pick<KeyId>([...LEFT, 'R4', 'BACK']), pick<KeyId>(['BACK', 'ENTER']), 'ENTER');
  };
  /** A controller who knows what they do: a heading to somewhere on a leg of the plan, and the pilot types it as an intercept. False where there is none to give. */
  const vectored = (): boolean => {
    const legs = plans.waypoints('active').flatMap((waypoint, index) => {
      const into = tracker.legInto(index);
      return into === null || into.turnsBack ? [] : [{ waypoint, into }];
    });
    if (legs.length === 0 || system.position === null) return false;
    const arcs = legs.filter(({ into }) => into.path.kind === 'arc');
    const { waypoint, into } = pick(arcs.length > 0 && random() < 0.6 ? arcs : legs);
    const places = pathPoints(into.path);
    const at = into.path.kind === 'arc' ? (places[Math.floor(places.length / 3)] as Position) : advance(into.path.start, bearingTrue(into.path.start, into.path.end), distanceNm(into.path.start, into.path.end) * 0.4);
    // From some miles away, on whichever side of it.
    model.position = advance(at, random() * 360, 6 + random() * 10);
    flight.fly(1);
    const to = Math.round(wrap360(bearingTrue(model.position, at) - 12)) % 360;
    // What was half typed before is in the way.
    while (cdu.snapshot().buffer !== '') hit('BACK');
    hit('HDG');
    type(cdu, String(to));
    hit('ENTER');
    if (cdu.snapshot().cursorFieldId !== 'MODE') hit('L3');
    for (let n = 0; n < 3 && !cursorBox(cdu).some((box) => box.includes('INTERCEPT')); n++) hit('BACK');
    hit('ENTER');
    type(cdu, waypoint.ident);
    hit('ENTER', 'ENTER', 'ENTER');
    return true;
  };
  load();
  system.directToPlan(0);
  cdu.setSteering(true);

  const reached = { selected: 0, intercepts: 0, met: 0, arcsMet: 0, courses: 0, outbound: 0, beside: 0, taken: 0, turns: 0, silent: 0, landed: 0, jumps: 0, faults: new Set<string>(), pages: new Set<string>(), ways: new Set<string>() };
  let silent = false;
  // After a vector the pilot leaves it alone for a while.
  let calm = 0;
  for (let i = 0; i < 10_000; i++) {
    const roll = calm > 0 && random() < 0.95 ? 0.2 : random();
    calm -= 1;
    const before: { vector: HeadingVector | null; leg: FlownLeg | null } = { vector: tracker.vector, leg: tracker.leg };
    let flew = false;
    if (roll < 0.45) {
      // It has taken off again.
      model.onGround = false;
      if (silent && random() < 0.5) {
        silent = false;
        cdu.simStatus({ state: 'live', detail: '', simulator: 'built-in model', address: null });
      }
      if (silent) unit.advance(1000);
      else flight.fly(calm > 0 ? pick([10, 30, 60]) : pick([1, 1, 5, 20, 60]));
      flew = !silent;
      if (!silent && random() < 0.015) {
        model.position = advance(tracker.leg?.to.position ?? DRK.position, random() * 360, 2 + random() * 30);
        flight.fly(1);
        reached.jumps += 1;
        flew = false;
      }
    } else if (roll < 0.48) {
      if (!silent && vectored()) calm = 14;
    } else if (roll < 0.58) vector();
    else if (roll < 0.63) {
      hit('NAV', 'R4');
      type(cdu, String(Math.floor(random() * 370)));
      hit('ENTER', pick<KeyId>(['ENTER', 'BACK']), 'ENTER');
    } else if (roll < 0.68) {
      hit('NAV', 'NXT', 'R5');
      if (random() < 0.7) type(cdu, `${pick(['L', 'R'])}${Math.floor(random() * 120)}`);
      else hit('BACK');
      hit('ENTER');
    } else if (roll < 0.74) {
      hit('DTO', pick(LEFT));
      if (random() < 0.4) hit(pick(LEFT));
      hit('ENTER');
      if (cdu.snapshot().pageId === 'HOLDING') hit(...pick<readonly KeyId[]>([['ENTER'], ['R5', 'R5', 'ENTER'], ['BACK']]));
    } else if (roll < 0.78) {
      hit('NAV', 'L1');
      type(cdu, pick(NAMES));
      hit('ENTER', 'ENTER', 'ENTER');
    } else if (roll < 0.83) hit(pick<KeyId>(['NAV', 'HDG', 'FPL', 'DTO', 'MSG', 'NXT', 'PRV']));
    else if (roll < 0.88) hit(pick<KeyId>([...LEFT, 'R1', 'R2', 'R3', 'R4', 'R5']));
    else if (roll < 0.91) hit(pick<KeyId>(['ENTER', 'ENTER', 'BACK']));
    else if (roll < 0.93) {
      load();
      if (!silent && random() < 0.9) {
        const first = plans.waypoints('active')[0];
        if (first !== undefined) model.position = advance(first.position, random() * 360, 3 + random() * 15);
        flight.fly(1);
        system.directToPlan(0);
      }
    } else if (roll < 0.935) system.eraseActivePlan();
    else if (roll < 0.94) {
      const count = plans.waypoints('active').length;
      if (count > 2) plans.remove('active', Math.floor(random() * count));
    } else if (roll < 0.945) {
      silent = true;
      cdu.simStatus({ state: 'stale', detail: '', simulator: null, address: null });
      reached.silent += 1;
    } else if (roll < 0.948) {
      model.onGround = true;
      if (!silent) flight.fly(1);
      reached.landed += 1;
    } else if (roll < 0.955) type(cdu, pick(['DRK', '125', 'L30', '7']));
    else if (roll < 0.965) hit('NAV', 'R5', 'BACK', 'ENTER');
    else for (let n = 0; n < 12; n++) hit('BACK');
    if (system.coupling.state === 'off') cdu.setSteering(true);

    // ------------------------------------------------ what must hold after every action
    const page = cdu.snapshot().pageId ?? '';
    const where = `action ${i} on ${page}`;
    const { leg, vector: flown, maneuver } = tracker;
    const waypoints = plans.waypoints('active');
    assert.deepEqual(overdrawn(cdu), [], where);
    for (const [index, text] of screenText(cdu).entries()) assert.equal(text.length, 24, `${where}, line ${index + 1}: "${text}"`);
    if (leg !== null) assert.equal(waypoints[leg.toIndex]?.ident, leg.to.ident, `${where}: the leg leads to the waypoint that the plan has there`);
    const texts = system.listMessages().map(({ text }) => text);
    assert.equal(texts.includes('NO AUTO LEG CHG'), tracker.noAutoChange() !== null, `${where}: the message and the leg agree`);
    const faults = system.listMessages().filter(({ id }) => id === 'INTERCEPT').map(({ text }) => text);
    if (flown?.mode !== 'intercept' || leg === null) assert.deepEqual(faults, [], `${where}: nothing to say of an intercept that is none`);
    for (const fault of faults) {
      assert.equal(fault === 'NO ARC INTERCEPT', leg?.path.kind === 'arc' && fault !== 'INTERCEPT PAST FIX', `${where}: ${fault}`);
      reached.faults.add(fault);
    }
    if (system.approach !== null || maneuver !== null) assert.equal(leg?.besideNm ?? 0, 0, `${where}: beside its leg on an approach, in a pattern or in a turn`);
    if (flown !== null) {
      assert.ok(flown.headingMag >= 0 && flown.headingMag < 360, where);
      assert.equal(maneuver, null, `${where}: who flies a heading is in no pattern`);
      assert.equal(tracker.alert, false, `${where}: and no leg change is near`);
      if (flown.turn !== null) {
        // All but a circle, and what an aircraft that was turning the other way when it was told still turns that way.
        assert.ok((tracker.turnLeftDeg ?? 0) >= 0 && (tracker.turnLeftDeg ?? 0) <= 380, `${where}: ${tracker.turnLeftDeg} degrees left to turn`);
        reached.turns += 1;
      }
    }
    // The leg waits for a heading that is only flown.
    if (flew && before.vector?.mode === 'select' && flown?.mode === 'select' && before.leg !== null) {
      assert.deepEqual([leg?.from?.ident, leg?.to.ident], [before.leg.from?.ident, before.leg.to.ident], `${where}: the leg has waited`);
      reached.selected += 1;
    }
    if (flew && before.vector?.mode === 'intercept') {
      reached.intercepts += 1;
      if (flown === null && !model.onGround && system.steering.fault !== 'cross-track') {
        reached.met += 1;
        if (before.leg?.path.kind === 'arc') reached.arcsMet += 1;
      }
    }
    const { command } = system.steering;
    if (flew && !model.onGround) {
      if (flown !== null) {
        assert.deepEqual([command?.mode, command?.headingMag], ['heading', flown.headingMag], `${where}: the heading is what is steered`);
      } else assert.notEqual(command?.mode, 'heading', where);
      if (command !== null && command.mode === 'heading' && system.coupling.state === 'active' && command.turn === null && Math.abs(turnAngle(model.sample().headingMag, command.headingMag)) < 1) reached.taken += 1;
    }
    if (command !== null) assert.equal(notANumber(command), null, where);
    if (leg?.typed) {
      assert.equal(leg.from, null, `${where}: a typed course comes from no waypoint`);
      if (page === 'NAV_1' && cursorBox(cdu).length === 0 && maneuver === null && leg.to.hold === undefined) assert.match(line(cdu, 2), /^PSEUDO VORTAC {11}$/, where);
      reached.courses += 1;
      if ((tracker.state(model.position)?.alongToGoNm ?? 0) < -1) reached.outbound += 1;
    }
    if (leg !== null && leg.besideNm !== 0) {
      assert.ok(Math.abs(leg.besideNm) <= 99.9, where);
      reached.beside += 1;
    }
    const recorded = system.flownLeg();
    if (recorded !== null) {
      assert.equal(recorded.way === 'heading', flown !== null, `${where}: the recording says what is flown`);
      reached.ways.add(recorded.way);
    }
    assert.equal(notANumber(recorded), null, where);
    assert.equal(notANumber(cdu.gpsData()), null, `${where}: the data line`);
    assert.equal(notANumber(system.steeringPanel()), null, `${where}: the steering panel`);
    for (const [what, value] of [['seconds', tracker.secondsToGo()], ['miles', tracker.milesToGo()]] as const) assert.ok(value === null || (Number.isFinite(value) && value >= 0), `${where}: ${what} to go: ${value}`);
    if (page === 'NAV_1' && flown !== null) assert.match(line(cdu, 4), /^HDG (SELECT   |INTERCEPT) {7}\d{3} $|^HDG (SELECT|INTERCEPT) +\d{3} $/, where);
    if (page === 'HEADING' && cdu.snapshot().buffer === '') assert.match(line(cdu, 5), /^(HDG SELECT|INTERCEPT|CANCEL)( \?)? *$/, where);
    reached.pages.add(page);
  }

  const summary = JSON.stringify({ ...reached, faults: [...reached.faults].sort(), pages: [...reached.pages].sort(), ways: [...reached.ways].sort() });
  assert.ok(reached.selected > 300 && reached.intercepts > 300 && reached.met > 40 && reached.arcsMet > 5 && reached.turns > 100, summary);
  assert.ok(reached.courses > 300 && reached.outbound > 30 && reached.beside > 100 && reached.taken > 300, summary);
  assert.ok(reached.silent > 10 && reached.jumps > 20 && reached.landed > 10, summary);
  assert.deepEqual([...reached.faults].sort(), ['INTERCEPT PAST FIX', 'NO ARC INTERCEPT', 'NO COURSE INTERCEPT'], summary);
  for (const page of ['HEADING', 'NAV_1', 'NAV_2', 'NAV_3', 'ACTIVE_FPL', 'DIRECT', 'SYSTEM_MESSAGES']) assert.ok(reached.pages.has(page), summary);
  for (const way of ['heading', 'beside', 'course', 'track', 'arc']) assert.ok(reached.ways.has(way), summary);
});
