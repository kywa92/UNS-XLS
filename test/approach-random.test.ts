/**
 * Ten thousand pilot actions at random while the unit flies approaches and holding patterns: programming holds and taking them away,
 * going direct in the middle of an arc or a turn, canceling, choosing another approach, with an aircraft that now and then is put
 * somewhere else, lands or is not heard of. After each action it is looked at whether the screen, the leg, the plan, the bug
 * and the data line still agree.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { KeyId } from '../src/core/cdu/keys.ts';
import { planWaypoint } from '../src/core/fpl/plans.ts';
import { planProcedure, procedureWaypoints } from '../src/core/fpl/procedures.ts';
import { sameRacetrack } from '../src/core/fpl/shapes.ts';
import { advance } from '../src/core/geo/course.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import { FlightModel } from '../src/core/sim/flight-model.ts';
import { approachNav, BASE12, DECLINATION, DRK, KPRC } from './fixtures/approach.ts';
import { choice } from './support/approach.ts';
import { fix } from './support/corner.ts';
import { hold } from './support/hold.ts';
import { SteeredFlight } from './support/steered.ts';
import { cursorBox, line, overdrawn, poweredUnit, press, screenText, type } from './support/unit.ts';

/** The first number anywhere in a value that is none, with the way to it. JSON would write it as null, and nobody would see it. */
function notANumber(value: unknown, at: string = ''): string | null {
  if (typeof value === 'number') return Number.isFinite(value) ? null : at;
  if (value === null || typeof value !== 'object') return null;
  for (const [key, inner] of Object.entries(value)) {
    const found = notANumber(inner, `${at}.${key}`);
    if (found !== null) return found;
  }
  return null;
}

test('ten thousand pilot actions while approaches and holds are flown: nothing breaks, and screen, leg, plan, bug and data line agree', () => {
  let seed = 20261231;
  const random = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
  const nav = approachNav([BASE12]);
  const unit = poweredUnit({ nav });
  const { cdu } = unit;
  cdu.system.initialized = true;
  const { tracker, plans } = cdu.system;
  const model = new FlightModel({ position: advance(DRK.position, 200, 12), tasKt: 160, windFromTrue: 240, windKt: 25, altitudeFt: 9000, headingTrue: 20, variationEast: 12 });
  const flight = new SteeredFlight(unit, model);
  const APPROACHES = [['VOR', 'D259J'], ['VOR', 'D349J'], ['VOR', 'DRK'], ['VOR', 'DRK'], ['RNAV', 'HOLDD'], ['RNAV', 'HOLDD'], ['RNAV A', 'WESTT'], ['RNAV', 'VECTR'], ['VOR Y', 'DRK']] as const;
  const load = (): void => {
    const [name, transition] = pick(APPROACHES);
    const option = choice(nav, 'KPRC', name, transition);
    const made = planProcedure(nav, 'KPRC', option, procedureWaypoints(nav, 'KPRC', option) ?? []);
    plans.setProcedure('active', 'approach', made.record, made.waypoints);
  };
  const hit = (...keys: KeyId[]): void => press(cdu, ...keys);
  const LEFT: readonly KeyId[] = ['L1', 'L2', 'L3', 'L4', 'L5'];
  /** Something on the HOLDING PATTERN page, or on whatever page there is in its place. */
  const fillIn = (): void => {
    for (let n = Math.floor(random() * 4); n > 0; n--) {
      const roll = random();
      if (roll < 0.3) {
        hit('R2');
        type(cdu, String(1 + Math.floor(random() * 380)));
        hit('ENTER');
      } else if (roll < 0.5) hit('R3', 'BACK', 'ENTER');
      else if (roll < 0.7) {
        hit('R4');
        type(cdu, pick(['1', '15', '20', '99', '05', '100']));
        hit('ENTER');
      } else if (roll < 0.8) {
        hit('R4', 'R4');
        type(cdu, pick(['1', '30', '100', '500', '501']));
        hit('ENTER');
      } else hit('R5', 'BACK', 'ENTER');
    }
    hit(...pick<readonly KeyId[]>([['ENTER', 'ENTER', 'ENTER'], ['ENTER', 'ENTER', 'ENTER'], ['ENTER'], ['R5', 'R5', 'ENTER'], ['BACK']]));
  };
  load();
  plans.insert('active', 0, planWaypoint(fix('START', advance(DRK.position, 200, 9))));
  cdu.system.directToPlan(0);
  cdu.setSteering(true);

  const reached = { holds: 0, awaited: 0, turnsToHolds: 0, turns: 0, arcs: 0, programmed: 0, exits: 0, canceled: 0, asked: 0, silent: 0, jumps: 0, commands: 0, phases: new Set<string>(), pages: new Set<string>(), entries: new Set<string>() };
  let silent = false;
  // After an approach has been chosen the pilot leaves it alone for a while, for the most part: otherwise none would ever come to its arc or its turn.
  let calm = 0;
  for (let i = 0; i < 10_000; i++) {
    const roll = calm > 0 && random() < 0.9 ? 0.2 : random();
    calm -= 1;
    const holdsBefore = plans.waypoints('active').filter((waypoint) => waypoint.hold?.pilot).length;
    let flew = false;
    /** The way out of a pattern, the next time round. */
    const leave = (): void => {
      const before = tracker.holding === null ? null : tracker.leg?.to.hold?.exit;
      hit('NAV', 'R1', 'BACK', 'ENTER');
      if (before === 'MANUAL' && tracker.holding !== null && tracker.leg?.to.hold?.exit === 'AUTO') reached.exits += 1;
    };
    if (tracker.holding !== null && random() < 0.08) leave();
    else if (roll < 0.4) {
      if (silent && random() < 0.5) {
        silent = false;
        cdu.simStatus({ state: 'live', detail: '', simulator: 'built-in model', address: null });
      }
      if (silent) unit.advance(1000);
      else flight.fly(pick([1, 1, 5, 20, 45]));
      flew = !silent && !model.onGround;
      // Now and then the aircraft has gone too far away to come to anything again, or has let go of the bug.
      if (!silent && random() < 0.02) {
        model.position = advance(DRK.position, random() * 360, 3 + random() * 20);
        reached.jumps += 1;
        // The unit has not heard of it yet.
        flew = false;
      }
      if (cdu.system.coupling.state === 'off') cdu.setSteering(true);
      model.onGround = false;
    } else if (roll < 0.5) hit(pick<KeyId>(['NAV', 'NAV', 'NAV', 'FPL', 'DTO', 'MSG', 'HOLD', 'NXT', 'PRV']));
    else if (roll < 0.6) hit(pick<KeyId>([...LEFT, 'R1', 'R2', 'R3', 'R4', 'R5']));
    else if (roll < 0.68) hit(pick<KeyId>(['ENTER', 'ENTER', 'BACK']));
    else if (roll < 0.78) {
      // A hold at the waypoint being flown to, or at one further on.
      hit(...pick<readonly KeyId[]>([['NAV', 'L2'], ['NAV', 'NXT', 'L2'], ['FPL', pick(LEFT)], ['FPL', pick(LEFT), 'L3'], ['DTO', pick(LEFT)]]), 'HOLD');
      fillIn();
    } else if (roll < 0.83) {
      // Direct to a waypoint of the list. One with a hold asks first.
      hit('DTO', pick(LEFT));
      if (random() < 0.4) hit(pick(LEFT));
      hit('ENTER');
      if (cdu.snapshot().pageId === 'HOLDING') {
        reached.asked += 1;
        hit(...pick<readonly KeyId[]>([['ENTER'], ['ENTER'], ['R5', 'R5', 'ENTER'], ['BACK']]));
      }
    } else if (roll < 0.87) {
      // The way out of a pattern: the next time round, or by a leg of the pilot's own.
      if (random() < 0.7) leave();
      else {
        hit('NAV', 'L1');
        type(cdu, pick(['DRK', 'DILLY', 'HOLDD', 'FAFIX']));
        hit('ENTER', 'ENTER', 'ENTER');
      }
    } else if (roll < 0.89) hit('MSG', 'ENTER', 'MSG', 'MSG');
    else if (roll < 0.92) {
      load();
      const first = plans.waypoints('active').findIndex((waypoint) => waypoint.procedure === 'approach');
      const begins = plans.waypoints('active')[first];
      if (begins !== undefined && !silent && random() < 0.8) {
        model.position = advance(begins.position, random() * 360, 3 + random() * 4);
        flight.fly(1);
        cdu.system.directToPlan(first);
        // Now and then with a hold where the procedure turn comes back to.
        if (begins.procedureTurn !== undefined && random() < 0.5) plans.setHold('active', first + 1, hold(125 + DECLINATION, pick(['L', 'R']), { exit: pick(['AUTO', 'MANUAL']) }));
        calm = 40;
      }
    }
    else if (roll < 0.93) plans.eraseProcedure('active', 'approach');
    else if (roll < 0.935) cdu.system.eraseActivePlan();
    else if (roll < 0.94) {
      silent = true;
      cdu.simStatus({ state: 'stale', detail: '', simulator: null, address: null });
      reached.silent += 1;
    } else if (roll < 0.943) {
      model.onGround = true;
      if (!silent) flight.fly(1);
    } else if (roll < 0.95) type(cdu, pick(['DRK', '125', 'KPRC', '7']));
    else for (let n = 0; n < 12; n++) hit('BACK');

    // ------------------------------------------------ what must hold after every action
    const page = cdu.snapshot().pageId ?? '';
    const where = `action ${i} on ${page}`;
    const { leg, holding, turning, flown } = tracker;
    const waypoints = plans.waypoints('active');
    assert.deepEqual(overdrawn(cdu), [], where);
    for (const [index, text] of screenText(cdu).entries()) assert.equal(text.length, 24, `${where}, line ${index + 1}: "${text}"`);
    if (leg !== null) assert.equal(waypoints[leg.toIndex]?.ident, leg.to.ident, `${where}: the leg leads to the waypoint that the plan has there`);
    assert.equal(leg === null, flown === null, where);
    if (holding !== null) {
      assert.ok(sameRacetrack(leg?.to.hold, holding.hold) && sameRacetrack(waypoints[leg?.toIndex ?? -1]?.hold, holding.hold), `${where}: the pattern that is flown is the plan's`);
      assert.ok(distanceNm(holding.place, leg?.to.position ?? holding.place) < 0.02, `${where}: the pattern is where its waypoint is`);
      // It is left by itself if the pilot says so and a leg leads on. If none does, the aircraft goes round until one does.
      assert.equal(holding.hold.exit === 'AUTO', leg?.to.hold?.exit === 'AUTO' && tracker.onwardLeg() !== null, where);
      assert.equal(tracker.next() !== null, holding.hold.exit === 'AUTO', where);
      reached.entries.add(holding.entry);
      reached.holds += 1;
    }
    // Nobody flies past a pattern: at its waypoint the aircraft is in it, or on its way back there.
    if (flew && leg?.to.hold !== undefined && holding === null && !leg.joining && (turning === null || turning.last)) {
      const state = tracker.state(model.position);
      assert.ok((state?.alongToGoNm ?? 0) > -0.2, `${where}: ${state?.alongToGoNm.toFixed(2)} NM to go to a pattern that is not flown`);
      reached.awaited += 1;
    }
    if (turning !== null) {
      if (leg?.to.hold !== undefined) reached.turnsToHolds += 1;
      assert.notEqual(waypoints[(leg?.toIndex ?? 0) - 1]?.procedureTurn, undefined, `${where}: the plan has the procedure turn that is flown`);
      reached.turns += 1;
    }
    if (leg?.path.kind === 'arc' && holding === null && turning === null) reached.arcs += 1;
    for (const [what, value] of [['seconds', tracker.secondsToGo()], ['miles', tracker.milesToGo()], ['miles to the waypoint', tracker.milesToWaypoint()]] as const) assert.ok(value === null || (Number.isFinite(value) && value >= 0), `${where}: ${what} to go: ${value}`);
    const { command } = cdu.system.steering;
    if (command !== null) {
      assert.equal(notANumber(command), null, where);
      assert.ok(command.headingMag >= 0 && command.headingMag < 360, `${where}: a heading of ${command.headingMag}`);
      reached.commands += 1;
    }
    assert.equal(cdu.system.listMessages().some((message) => message.text === 'NO AUTO LEG CHG'), tracker.noAutoChange() !== null, `${where}: the message and the leg agree`);
    assert.equal(cdu.system.listMessages().filter((message) => message.text.startsWith('APRCH')).length, cdu.system.approach === null ? 0 : 1, where);
    if (cdu.system.approach !== null) assert.notEqual(plans.procedures('active').approach, undefined, where);
    assert.equal(notANumber(cdu.gpsData()), null, `${where}: the data line`);
    if (page === 'NAV_1' && holding !== null && cursorBox(cdu).length === 0) assert.match(line(cdu, 2), /^HOLD (LEFT|RIGHT) .*(MANUAL|AUTO)/, where);
    reached.pages.add(page);
    if (cdu.system.approach !== null) reached.phases.add(cdu.system.approach);
    if (waypoints.filter((waypoint) => waypoint.hold?.pilot).length > holdsBefore) reached.programmed += 1;
    if (cdu.snapshot().notice === 'APPROACH CANCELED') reached.canceled += 1;
  }

  // The run has to have done what it is there to do.
  const summary = JSON.stringify({ ...reached, phases: [...reached.phases], pages: [...reached.pages].sort(), entries: [...reached.entries] });
  assert.ok(reached.holds > 500 && reached.awaited > 100 && reached.turnsToHolds > 50 && reached.turns > 100 && reached.arcs > 100, summary);
  assert.ok(reached.programmed > 50 && reached.exits > 5 && reached.canceled > 20 && reached.asked > 20, summary);
  assert.ok(reached.silent > 10 && reached.jumps > 20 && reached.commands > 5000, summary);
  assert.deepEqual([...reached.phases].sort(), ['active', 'armed', 'next'], summary);
  assert.deepEqual([...reached.entries].sort(), ['direct', 'parallel', 'teardrop'], summary);
  for (const page of ['HOLDING', 'NAV_1', 'NAV_2', 'NAV_3', 'ACTIVE_FPL', 'DIRECT', 'SYSTEM_MESSAGES']) assert.ok(reached.pages.has(page), summary);
  assert.equal(KPRC.ident, 'KPRC');
});
