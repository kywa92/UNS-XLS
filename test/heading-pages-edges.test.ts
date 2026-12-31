/**
 * HEADING VECTOR and the NAVIGATION pages where the pilot does something out of the ordinary: the cursor taken away, a
 * line select key in the place of ENTER, a waypoint that is flown direct, a leg that changes while the page is open, a number that
 * stands there already. Each of these was a fault once.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Cdu } from '../src/core/cdu/cdu.ts';
import type { PlanWaypoint } from '../src/core/fpl/plans.ts';
import { planWaypoint } from '../src/core/fpl/plans.ts';
import { advance } from '../src/core/geo/course.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import { FlightModel } from '../src/core/sim/flight-model.ts';
import type { LinkStatus } from '../src/core/sim/types.ts';
import { approachNav, DRK, radial } from './fixtures/approach.ts';
import { onApproach } from './support/approach.ts';
import { fix } from './support/corner.ts';
import { colorAt, loseLink } from './support/sim.ts';
import { SteeredFlight } from './support/steered.ts';
import { cursorBox, line, poweredUnit, press, screenText, type } from './support/unit.ts';
import { CAP, IAH, LFK, start, VAR } from './support/vectors.ts';

/** What the stand-in of the flights says of itself (test/support/steered.ts). */
const LIVE: LinkStatus = { state: 'live', detail: '', simulator: 'built-in model', address: null };
/** A line of the display, filled up to its end. */
const row = (text: string): string => text.padEnd(24);
const inCursor = (cdu: Cdu): string[] => cursorBox(cdu).map((box) => box.replace(/^\d+:\d+:/, ''));
const said = (cdu: Cdu): string[] => cdu.system.listMessages().filter(({ id }) => id === 'INTERCEPT').map(({ text }) => text);
/** What line 7 has of the leg: `LFK 197`. */
const legLine = (cdu: Cdu): string => `${line(cdu, 7).slice(3, 9).trim()} ${line(cdu, 7).slice(18, 23).trim()}`;

test('Found by review: for a waypoint that is flown direct it is the plan\'s own leg that an intercept is offered, and the direct one while there is none', () => {
  // Direct to the final approach fix, then turned off, and then led to the final approach course.
  const { cdu, model, flight } = onApproach({ nav: approachNav(), airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, tasKt: 150 });
  model.position = radial(330, 14);
  flight.fly(1);
  press(cdu, 'NAV', 'L2');
  type(cdu, 'DRK');
  press(cdu, 'ENTER', 'HDG');
  type(cdu, '200');
  press(cdu, 'ENTER');
  const direct = legLine(cdu);
  assert.notEqual(direct, 'DRK 128', 'a heading alone leaves the leg as it is, and the page shows it');
  press(cdu, 'ENTER');
  assert.equal(cdu.system.tracker.leg?.from, null);
  flight.fly(80);
  press(cdu, 'HDG');
  type(cdu, '170');
  press(cdu, 'ENTER');
  assert.equal(legLine(cdu).slice(0, 3), 'DRK');
  assert.notEqual(legLine(cdu), 'DRK 128');
  press(cdu, 'BACK');
  assert.equal(legLine(cdu), 'DRK 128');
  press(cdu, 'ENTER', 'ENTER', 'ENTER');
  assert.deepEqual([line(cdu, 6), legLine(cdu), line(cdu, 8), line(cdu, 10)], [row('   FAF'), 'DRK 128', row(''), row('OK? ENTER')]);
  press(cdu, 'ENTER');
  assert.deepEqual([line(cdu, 2).slice(0, 9), line(cdu, 3).slice(0, 7), line(cdu, 4)], ['FR DILLY ', 'TO DRK ', row('HDG INTERCEPT       170')], 'the waypoint before the fix is the one that the leg comes from');

  // With BACK all the way round, or by its name, a waypoint has the plan's leg also where no intercept is offered.
  const other = start({ offNm: 12 });
  press(other.cdu, 'NAV', 'L2', 'ENTER');
  other.flight.fly(1);
  press(other.cdu, 'HDG');
  type(other.cdu, '160');
  press(other.cdu, 'ENTER', 'ENTER', 'HDG', 'L4');
  assert.notEqual(legLine(other.cdu), 'LFK 197');
  press(other.cdu, 'BACK', 'BACK');
  assert.equal(legLine(other.cdu), 'LFK 197');
  press(other.cdu, 'NAV', 'HDG', 'L4');
  type(other.cdu, 'LFK');
  press(other.cdu, 'ENTER');
  assert.equal(legLine(other.cdu), 'LFK 197');
  press(other.cdu, 'ENTER', 'ENTER');
  assert.deepEqual([other.cdu.system.tracker.leg?.from?.ident, other.cdu.system.tracker.vector?.mode], ['CAP', 'select']);

  // The first waypoint of the plan has no other leg than the direct one.
  const first = start({ offNm: 5 });
  first.cdu.system.directTo(planWaypoint(CAP));
  first.flight.fly(1);
  press(first.cdu, 'HDG');
  type(first.cdu, '90');
  press(first.cdu, 'ENTER', 'BACK', 'ENTER', 'ENTER', 'ENTER', 'ENTER');
  assert.deepEqual([first.cdu.system.tracker.leg?.from, first.cdu.system.tracker.leg?.to.ident, first.cdu.system.tracker.vector?.mode], [null, 'CAP', 'intercept']);
});

test('Found by review: a typed course that is being flown stays when its waypoint is taken as it stands, and gives way to the plan\'s leg when that is stepped to', () => {
  const { cdu, flight } = start({ offNm: 8 });
  cdu.system.flyCourse(1, 180 + VAR, VAR);
  flight.fly(1);
  press(cdu, 'HDG');
  type(cdu, '240');
  press(cdu, 'ENTER', 'BACK', 'ENTER');
  assert.equal(legLine(cdu), 'LFK 180');
  press(cdu, 'ENTER');
  assert.equal(legLine(cdu), 'LFK 180');
  press(cdu, 'L4', 'BACK', 'BACK');
  assert.equal(legLine(cdu), 'LFK 197');
  press(cdu, 'ENTER', 'ENTER', 'ENTER');
  assert.deepEqual([cdu.system.tracker.leg?.typed, cdu.system.tracker.leg?.from?.ident], [null, 'CAP']);
});

test('Found by review: ENTER with no cursor does what stands on the page, once line 10 has asked', () => {
  // CANCEL is offered for a heading that was typed: nothing is flown.
  const typed = start().cdu;
  press(typed, 'HDG');
  type(typed, '205');
  press(typed, 'ENTER', 'BACK', 'BACK', 'L3');
  assert.deepEqual([line(typed, 5), line(typed, 10), typed.snapshot().cursorFieldId], [row('CANCEL ?'), row('OK? ENTER'), null]);
  press(typed, 'ENTER');
  assert.deepEqual([typed.snapshot().pageId, typed.system.tracker.vector], ['NAV_1', null]);

  // And for one that is flown, together with another leg.
  const flown = start().cdu;
  press(flown, 'HDG');
  type(flown, '205');
  press(flown, 'ENTER', 'ENTER', 'HDG', 'L4', 'BACK', 'ENTER', 'ENTER', 'L3', 'BACK', 'BACK', 'L3');
  assert.deepEqual([line(flown, 5), legLine(flown), line(flown, 10)], [row('CANCEL ?'), 'IAH 230', row('OK? ENTER')]);
  press(flown, 'ENTER');
  assert.deepEqual([flown.system.tracker.vector, flown.system.tracker.leg?.to.ident], [null, 'IAH'], 'the leg that stood there, and no heading');

  // An intercept half set up, and the cursor taken away to read a message: nothing is lost, and nothing is done unasked.
  const half = start().cdu;
  press(half, 'HDG');
  type(half, '230');
  press(half, 'ENTER', 'BACK', 'ENTER', 'L4');
  assert.deepEqual([half.snapshot().cursorFieldId, line(half, 8), line(half, 10)], [null, row('NO COURSE INTERCEPT'), row('')]);
  press(half, 'ENTER');
  assert.deepEqual([half.snapshot().pageId, line(half, 3), line(half, 5), line(half, 10), half.system.tracker.vector], ['HEADING', row('HDG  230'), row('INTERCEPT'), row('OK? ENTER'), null]);
  press(half, 'ENTER');
  assert.deepEqual([half.snapshot().pageId, half.system.tracker.vector?.mode], ['NAV_1', 'intercept']);

  // The mode that is only offered loses its question mark with the first ENTER.
  const offered = start().cdu;
  press(offered, 'HDG');
  type(offered, '230');
  press(offered, 'ENTER', 'BACK', 'L3');
  assert.deepEqual([line(offered, 5), line(offered, 10)], [row('INTERCEPT ?'), row('')]);
  press(offered, 'ENTER');
  assert.deepEqual([line(offered, 5), line(offered, 10)], [row('INTERCEPT'), row('OK? ENTER')]);
  press(offered, 'ENTER');
  assert.equal(offered.system.tracker.vector?.mode, 'intercept');

  // With nothing new on it the page is left.
  const idle = start().cdu;
  press(idle, 'HDG', 'L2', 'ENTER');
  assert.deepEqual([idle.snapshot().pageId, idle.system.tracker.vector, idle.snapshot().cursorFieldId], ['NAV_1', null, null]);

  // Another leg for the heading that is flown, and the cursor taken away: that is something new too.
  const leg = start().cdu;
  press(leg, 'HDG');
  type(leg, '205');
  press(leg, 'ENTER', 'ENTER', 'HDG', 'L4', 'BACK', 'L4', 'ENTER');
  assert.deepEqual([leg.snapshot().pageId, line(leg, 10)], ['HEADING', row('OK? ENTER')]);
  press(leg, 'ENTER');
  assert.deepEqual([leg.system.tracker.leg?.to.ident, leg.system.tracker.vector?.headingMag], ['IAH', 205]);
});

test('BACK goes round the three modes, and before there is a heading line 10 goes on asking for one', () => {
  const { cdu } = start();
  press(cdu, 'HDG', 'L3');
  const seen: string[] = [];
  for (let n = 0; n < 4; n++) {
    seen.push(`${line(cdu, 5).trim()} | ${line(cdu, 10).trim()}`);
    press(cdu, 'BACK');
  }
  assert.deepEqual(seen, ['CANCEL | ENTER HDG', 'HDG SELECT ? | ENTER HDG', 'INTERCEPT ? | ENTER HDG', 'CANCEL | ENTER HDG']);
  // With one that is flown, round to what is flown is where it began.
  press(cdu, 'NAV', 'HDG');
  type(cdu, '205');
  press(cdu, 'ENTER', 'ENTER', 'HDG', 'L3');
  const flown: string[] = [];
  for (let n = 0; n < 4; n++) {
    flown.push(`${line(cdu, 5).trim()} | ${line(cdu, 10).trim()}`);
    press(cdu, 'BACK');
  }
  assert.deepEqual(flown, ['HDG SELECT | ', 'INTERCEPT ? | ', 'CANCEL ? | OK? ENTER', 'HDG SELECT | ']);
  // An intercept that is only offered is not judged yet.
  const away = start().cdu;
  press(away, 'HDG');
  type(away, '230');
  press(away, 'ENTER', 'BACK');
  assert.deepEqual([line(away, 5), line(away, 8)], [row('INTERCEPT ?'), row('')]);
  press(away, 'ENTER');
  assert.equal(line(away, 8), row('NO COURSE INTERCEPT'));
});

test('a leg that skips waypoints of the plan stays when it is taken as it stands, and gives way to the plan\'s when its waypoint is stepped to', () => {
  const { cdu } = start({ offNm: 4 });
  const { tracker } = cdu.system;
  cdu.system.flyLeg(planWaypoint(CAP), planWaypoint(IAH));
  press(cdu, 'HDG');
  type(cdu, '205');
  press(cdu, 'ENTER', 'BACK', 'ENTER');
  const skipping = legLine(cdu);
  assert.notEqual(skipping, 'IAH 230');
  press(cdu, 'ENTER', 'ENTER', 'ENTER');
  assert.deepEqual([tracker.leg?.from?.ident, tracker.leg?.to.ident], ['CAP', 'IAH']);
  press(cdu, 'HDG', 'L4', 'BACK');
  assert.equal(legLine(cdu), 'IAH 230');
  press(cdu, 'ENTER', 'ENTER', 'ENTER');
  assert.deepEqual([tracker.leg?.from?.ident, tracker.leg?.to.ident], ['LFK', 'IAH']);
  // The plan's own leg, stepped to while it is flown, is the leg as it is, with what goes with it.
  cdu.system.flyInto(1);
  cdu.system.flyBeside(6);
  press(cdu, 'HDG', 'L4', 'BACK', 'BACK');
  assert.equal(legLine(cdu), 'LFK 197');
  press(cdu, 'ENTER', 'ENTER', 'ENTER');
  assert.deepEqual([tracker.leg?.to.ident, tracker.leg?.besideNm], ['LFK', 6]);
});

test('Found by review: what is dropped in with the line select keys is not lost', () => {
  const { cdu } = start();
  press(cdu, 'HDG');
  type(cdu, '205');
  press(cdu, 'L2');
  assert.equal(line(cdu, 10), row('OK? ENTER'));
  type(cdu, 'IAH');
  press(cdu, 'L4');
  assert.deepEqual([legLine(cdu), cdu.snapshot().cursorFieldId], ['IAH 230', 'DTK'], 'the course comes next, as after ENTER');
  press(cdu, 'ENTER');
  assert.equal(line(cdu, 10), row('OK? ENTER'));
  press(cdu, 'ENTER');
  assert.deepEqual([cdu.system.tracker.vector?.headingMag, cdu.system.tracker.leg?.to.ident], [205, 'IAH']);
});

test('Found by review: the leg gives way to the next while the page is open: what was chosen for its waypoint stays with that', () => {
  // By way of the waypoint, or straight to its course with the line select key.
  for (const [way, keys, course] of [['ENTER', '185', 'LFK 185'], ['ENTER', '', 'LFK 197'], ['R4', '185', 'LFK 185'], ['R4', '', 'LFK 197']] as const) {
    const { cdu, flight } = start({ offNm: 0, alongNm: 54 });
    const { system } = cdu;
    press(cdu, 'HDG');
    type(cdu, '205');
    press(cdu, 'ENTER', 'BACK', 'ENTER', way);
    type(cdu, keys);
    press(cdu, 'ENTER');
    assert.deepEqual([legLine(cdu), line(cdu, 10)], [course, row('OK? ENTER')]);
    assert.ok(flight.flyUntil(() => system.tracker.leg?.to.ident === 'IAH', 300));
    assert.deepEqual([legLine(cdu), line(cdu, 10)], [course, row('OK? ENTER')], 'still so');
    press(cdu, 'ENTER');
    assert.deepEqual([system.tracker.leg?.to.ident, system.tracker.leg?.typed === null], ['LFK', keys === '']);
  }
  // The waypoint alone, before its course.
  const half = start({ offNm: 0, alongNm: 54 });
  press(half.cdu, 'HDG');
  type(half.cdu, '205');
  press(half.cdu, 'ENTER', 'BACK', 'ENTER', 'ENTER');
  assert.ok(half.flight.flyUntil(() => half.cdu.system.tracker.leg?.to.ident === 'IAH', 300));
  assert.equal(legLine(half.cdu), 'LFK 197');
  // A heading alone is for whatever leg there is.
  const alone = start({ offNm: 0, alongNm: 54 });
  press(alone.cdu, 'HDG');
  type(alone.cdu, '205');
  press(alone.cdu, 'ENTER');
  assert.ok(alone.flight.flyUntil(() => alone.cdu.system.tracker.leg?.to.ident === 'IAH', 300));
  assert.equal(legLine(alone.cdu).slice(0, 3), 'IAH');
  press(alone.cdu, 'ENTER');
  assert.equal(alone.cdu.system.tracker.leg?.to.ident, 'IAH');
});

test('Found by review: the number that stands there, typed, moves nothing', () => {
  // Five degrees of variation where the aircraft is, and eight at the waypoint.
  const { cdu, flight, beside } = start({ waypoints: [CAP, { ...LFK, variation: VAR + 3 }, IAH], offNm: 3 });
  press(cdu, 'NAV', 'L2', 'ENTER');
  flight.fly(20);
  const [shown, before] = [line(cdu, 7).slice(20, 23), cdu.system.tracker.leg?.path];
  press(cdu, 'R4');
  type(cdu, shown);
  press(cdu, 'ENTER');
  assert.deepEqual([line(cdu, 2).slice(0, 6), cdu.system.tracker.leg?.path, cdu.snapshot().cursorFieldId], ['DIRECT', before, 'MODE']);
  assert.ok(Math.abs(beside()) < 0.1);
  press(cdu, 'R4');
  type(cdu, String(Number(shown) + 1));
  press(cdu, 'ENTER');
  assert.equal(line(cdu, 2), row('PSEUDO VORTAC'), 'and any other number is a course');
  // The same on HEADING VECTOR.
  const page = start();
  press(page.cdu, 'HDG');
  type(page.cdu, '230');
  press(page.cdu, 'ENTER', 'BACK', 'ENTER', 'ENTER');
  type(page.cdu, '197');
  press(page.cdu, 'ENTER', 'ENTER');
  assert.deepEqual([page.cdu.system.tracker.leg?.typed, page.cdu.system.tracker.leg?.from?.ident], [null, 'CAP']);
});

test('Found by review: a waypoint that the plan has twice is come to as the plan says, on both pages', () => {
  // A departure that ends on a course to a fix, or round an arc, and a route that begins at that fix.
  const field = fix('RW16L', { lat: 47, lon: -122 });
  const at = fix('ELMAA', advance(field.position, 222, 32));
  const onward = fix('HQM', advance(at.position, 245, 40));
  for (const twice of [false, true]) {
    const unit = poweredUnit();
    const { cdu } = unit;
    cdu.system.initialized = true;
    const sid = { procedure: 'sid' } as const;
    const plan: PlanWaypoint[] = [{ ...planWaypoint(field), ...sid }, { ...planWaypoint(at), ...sid, courseTrue: 240 }, ...(twice ? [planWaypoint(at)] : []), planWaypoint(onward)];
    cdu.system.plans.replace('active', plan, { sid: { airport: 'KSEA', ident: 'ELMAA5', name: 'ELMAA5', transition: null, runway: 'RW16L' } });
    const flight = new SteeredFlight(unit, new FlightModel({ position: advance(field.position, 158, 6), tasKt: 200, altitudeFt: 4000, headingTrue: 158 }));
    flight.fly(1);
    press(cdu, 'HDG');
    type(cdu, 'R280');
    press(cdu, 'ENTER', 'BACK', 'ENTER');
    type(cdu, 'ELMAA');
    press(cdu, 'ENTER');
    assert.equal(legLine(cdu), 'ELMAA 240', twice ? 'twice' : 'once');
    press(cdu, 'ENTER', 'ENTER');
    assert.deepEqual([line(cdu, 2).slice(0, 8), line(cdu, 7).trim()], ['FR RW16L', 'DTK                 240']);
    assert.equal(cdu.system.tracker.leg?.toIndex, twice ? 2 : 1, 'and it is the last of the two that the leg leads to');
  }
});

test('Found by review: the course of a procedure turn is the published one while it is flown too, and an arc has the direction abeam the aircraft before there is a heading', () => {
  const nav = approachNav();
  const turn = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'DRK', from: 195, tasKt: 150 });
  assert.ok(turn.flight.flyUntil(() => turn.cdu.system.tracker.turning?.phase === 'back', 900));
  press(turn.cdu, 'HDG');
  type(turn.cdu, '180');
  press(turn.cdu, 'ENTER', 'BACK', 'ENTER', 'ENTER');
  assert.equal(legLine(turn.cdu), 'DRK 125');
  press(turn.cdu, 'ENTER', 'ENTER');
  assert.deepEqual([line(turn.cdu, 2), line(turn.cdu, 7)], [row('PSEUDO VORTAC'), row('DTK                 125')]);

  const arc = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, tasKt: 150 });
  const { system } = arc.cdu;
  assert.ok(arc.flight.flyUntil(() => system.tracker.leg?.path.kind === 'arc', 900));
  arc.flight.fly(100);
  const course = line(arc.cdu, 7);
  press(arc.cdu, 'HDG');
  const page = legLine(arc.cdu);
  press(arc.cdu, 'NAV');
  assert.equal(page.slice(-3), line(arc.cdu, 7).slice(20, 23));
  assert.ok(course.length > 0);
});

test('Found by review: L1 on a typed course asks for a waypoint, and the cursor does not wait on DTK for the next leg', () => {
  const { cdu, flight } = start({ offNm: 0.5, alongNm: 50 });
  cdu.system.flyCourse(1, 197 + VAR, VAR);
  press(cdu, 'NAV', 'L1');
  assert.deepEqual(inCursor(cdu), ['------']);
  press(cdu, 'L1', 'R4');
  assert.equal(cdu.snapshot().cursorFieldId, 'DTK');
  assert.ok(flight.flyUntil(() => cdu.system.tracker.leg?.to.ident === 'IAH', 400));
  screenText(cdu);
  assert.equal(cdu.snapshot().cursorFieldId, null);
});

test('Found by review: with the simulator lost nothing is said of an intercept on either page, and it is said again when it is back', () => {
  const { cdu, flight } = start();
  press(cdu, 'HDG');
  type(cdu, '230');
  press(cdu, 'ENTER', 'BACK', 'ENTER', 'ENTER', 'ENTER', 'ENTER');
  flight.fly(1);
  assert.deepEqual(said(cdu), ['NO COURSE INTERCEPT']);
  loseLink(cdu);
  press(cdu, 'HDG');
  assert.deepEqual([said(cdu), line(cdu, 8)], [[], row('')]);
  cdu.simStatus(LIVE);
  flight.fly(1);
  assert.deepEqual([said(cdu), line(cdu, 8)], [['NO COURSE INTERCEPT'], row('NO COURSE INTERCEPT')]);
});

test('Found by review: farther than 125 miles from the leg the page says that no heading is flown there, and one to a nearer leg is', () => {
  const { cdu, model, flight } = start();
  press(cdu, 'HDG');
  type(cdu, '205');
  press(cdu, 'ENTER', 'ENTER');
  // A hundred and thirty miles from the leg to LFK, and ten less from the one behind it.
  model.position = advance(advance(CAP.position, 197 + VAR, 40), 287 + VAR, 130);
  flight.fly(1);
  assert.equal(cdu.system.tracker.vector, null);
  // An intercept of that leg neither, with the cursor taken away; and on the other side of the leg no more than on this.
  press(cdu, 'HDG');
  type(cdu, '100');
  press(cdu, 'ENTER', 'BACK', 'ENTER', 'ENTER', 'ENTER', 'ENTER');
  assert.deepEqual([cdu.snapshot().notice, cdu.snapshot().cursorFieldId, cdu.system.tracker.vector], ['OVER 125 NM FROM LEG', 'TO', null]);
  const left = start();
  left.model.position = advance(advance(CAP.position, 197 + VAR, 40), 107 + VAR, 130);
  left.flight.fly(1);
  press(left.cdu, 'HDG');
  type(left.cdu, '300');
  press(left.cdu, 'ENTER', 'ENTER');
  assert.equal(left.cdu.snapshot().notice, 'OVER 125 NM FROM LEG');
  press(cdu, 'NAV', 'HDG');
  type(cdu, '100');
  press(cdu, 'ENTER', 'ENTER');
  assert.deepEqual([cdu.snapshot().notice, cdu.snapshot().cursorFieldId, cdu.system.tracker.vector], ['OVER 125 NM FROM LEG', 'TO', null], 'and asks for another leg');
  press(cdu, 'BACK', 'ENTER', 'ENTER', 'ENTER');
  assert.deepEqual([cdu.snapshot().pageId, cdu.system.tracker.leg?.to.ident], ['NAV_1', 'IAH']);
  flight.fly(5);
  assert.equal(line(cdu, 4), row('HDG SELECT          100'));
});

test('what was typed and not taken is gone when the page is opened again', () => {
  const { cdu } = start();
  press(cdu, 'HDG');
  const opened = screenText(cdu);
  assert.deepEqual([opened[4], opened[9], legLine(cdu)], [row('CANCEL'), row('ENTER HDG'), 'LFK 197']);
  type(cdu, 'L30');
  press(cdu, 'ENTER', 'BACK', 'ENTER', 'BACK', 'ENTER');
  type(cdu, '100');
  press(cdu, 'ENTER');
  assert.deepEqual([line(cdu, 3), line(cdu, 5), legLine(cdu), line(cdu, 10)], [row('HDG  L030'), row('INTERCEPT'), 'IAH 100', row('OK? ENTER')]);
  press(cdu, 'NAV', 'HDG');
  assert.deepEqual(screenText(cdu), opened);
  assert.deepEqual([cdu.system.tracker.vector, cdu.system.tracker.leg?.to.ident, inCursor(cdu)], [null, 'LFK', ['197']]);
});

test('a course that was typed belongs to its waypoint: with another one it is gone, and with one that the plan loses', () => {
  const { cdu } = start();
  press(cdu, 'HDG');
  type(cdu, '230');
  press(cdu, 'ENTER', 'BACK', 'ENTER', 'ENTER');
  type(cdu, '185');
  press(cdu, 'ENTER', 'L4');
  assert.equal(legLine(cdu), 'LFK 185');
  press(cdu, 'ENTER');
  assert.deepEqual([legLine(cdu), line(cdu, 10)], ['LFK 185', row('')], 'taken once more as it stands, and not asked about yet');
  press(cdu, 'ENTER');
  assert.equal(line(cdu, 10), row('OK? ENTER'));
  press(cdu, 'L4', 'BACK');
  assert.deepEqual([legLine(cdu), line(cdu, 10)], ['IAH 230', row('')]);
  press(cdu, 'ENTER');
  type(cdu, '250');
  press(cdu, 'ENTER');
  assert.equal(legLine(cdu), 'IAH 250');
  cdu.system.plans.remove('active', 2);
  assert.equal(legLine(cdu), 'LFK 197');
});

test('what the keys leave in the scratchpad when the page does not take it, and what stands in the cursor while it is typed', () => {
  const { cdu } = start();
  press(cdu, 'HDG');
  type(cdu, '20');
  assert.deepEqual([cursorBox(cdu), line(cdu, 3)], [['3:5:20'], row('HDG  20')]);
  type(cdu, '5');
  press(cdu, 'ENTER');
  type(cdu, '7');
  press(cdu, 'L3');
  assert.deepEqual([cdu.snapshot().notice, cdu.snapshot().buffer], ['BACK FOR OTHER MODE', '7']);
  press(cdu, 'BACK', 'BACK', 'ENTER', 'ENTER');
  type(cdu, '19');
  assert.equal(line(cdu, 7), row('TO LFK      DTK      19'));
  // On NAVIGATION 1/4 too, on a leg that is flown direct.
  const direct = start().cdu;
  direct.system.directTo(planWaypoint(LFK));
  press(direct, 'NAV', 'R4');
  type(direct, '1');
  assert.equal(line(direct, 7), row('DTK                   1'));
  assert.deepEqual(cursorBox(direct), ['7:20:  1'], 'the box is as wide as the number will be');
  type(direct, '95X');
  press(direct, 'ENTER');
  assert.deepEqual([direct.snapshot().buffer, direct.system.tracker.leg?.typed], ['195X', null]);

  const none = poweredUnit().cdu;
  none.system.initialized = true;
  press(none, 'HDG');
  type(none, '100');
  press(none, 'R4');
  assert.deepEqual([none.snapshot().notice, none.snapshot().buffer], ['ENTER TO WPT', '100']);
  for (let n = 0; n < 3; n++) press(none, 'BACK');
  type(none, 'A-');
  press(none, 'L4');
  assert.deepEqual([none.snapshot().notice === null, none.snapshot().pageId], [false, 'HEADING']);
});

test('an intercept with no leg to meet, no course to a waypoint, or no room in the plan: line 10 is answered with what is missing', () => {
  const none = poweredUnit().cdu;
  none.system.initialized = true;
  press(none, 'HDG');
  type(none, '90');
  press(none, 'ENTER', 'BACK', 'ENTER', 'L4', 'ENTER');
  assert.equal(line(none, 10), row('OK? ENTER'));
  press(none, 'ENTER');
  assert.deepEqual([none.snapshot().notice, none.snapshot().cursorFieldId, none.system.tracker.vector], ['ENTER TO WPT', 'TO', null]);

  const { cdu } = start();
  press(cdu, 'HDG');
  type(cdu, '150');
  press(cdu, 'ENTER', 'BACK', 'ENTER');
  type(cdu, 'LCH');
  press(cdu, 'ENTER', 'ENTER', 'R4', 'ENTER', 'ENTER');
  assert.deepEqual([cdu.snapshot().notice, cdu.snapshot().cursorFieldId, cdu.system.tracker.vector, cdu.system.tracker.leg?.to.ident], ['ENTER DTK', 'DTK', null, 'LFK']);
  // And with a plan that is full.
  for (let n = 0; cdu.system.plans.waypoints('active').length < 100; n++) cdu.system.plans.insert('active', 3, planWaypoint(fix(`N${n}`, advance(IAH.position, 200, 5 + n))));
  type(cdu, '100');
  press(cdu, 'ENTER', 'ENTER');
  assert.deepEqual([cdu.snapshot().notice, cdu.system.tracker.vector, cdu.system.tracker.leg?.to.ident], ['ACTIVE FPL FULL', null, 'LFK']);
});

test('the page while a heading is flown: what is wrong with it stands there, the leg keeps its line beside it, and after a heading alone no cursor waits', () => {
  const { cdu, flight } = start();
  press(cdu, 'HDG');
  type(cdu, '230');
  press(cdu, 'ENTER', 'ENTER');
  assert.deepEqual([cdu.snapshot().pageId, cdu.snapshot().cursorFieldId], ['NAV_1', null]);
  assert.equal(cdu.system.flyBeside(-5), null);
  press(cdu, 'HDG', 'L3', 'BACK', 'ENTER', 'ENTER', 'ENTER');
  assert.equal(line(cdu, 8), row('NO COURSE INTERCEPT'));
  press(cdu, 'ENTER');
  assert.equal(cdu.system.tracker.leg?.besideNm, -5, 'the same leg, and what goes with it');
  flight.fly(1);
  press(cdu, 'HDG');
  assert.deepEqual([line(cdu, 5), line(cdu, 8), line(cdu, 10)], [row('INTERCEPT'), row('NO COURSE INTERCEPT'), row('')]);
  // From between the leg and the line to the left of it, a heading to that side leads to the line, and not to the leg.
  const between = start({ offNm: -2 });
  between.cdu.system.flyBeside(-6);
  press(between.cdu, 'HDG');
  type(between.cdu, '170');
  press(between.cdu, 'ENTER', 'BACK', 'ENTER', 'ENTER', 'ENTER');
  assert.equal(line(between.cdu, 8), row(''));
});

test('without a position and without any variation the page shows the leg all the same, and true directions', () => {
  const unit = poweredUnit();
  const { cdu } = unit;
  cdu.system.initialized = true;
  const [from, to] = [fix('AAAAAA', { lat: 40, lon: -100 }), fix('BBBBBB', { lat: 42, lon: -103 })];
  cdu.system.plans.replace('active', [from, to].map(planWaypoint));
  cdu.system.flyLeg(planWaypoint(from), planWaypoint(to));
  assert.equal(cdu.system.position, null);
  press(cdu, 'HDG');
  assert.equal(line(cdu, 7), row('TO BBBBBB   DTK    T312'));
  cdu.system.flyCourse(1, 300, null);
  press(cdu, 'NAV', 'HDG');
  assert.equal(line(cdu, 7), row('TO BBBBBB   DTK    T300'));
  type(cdu, '90');
  press(cdu, 'ENTER', 'ENTER');
  assert.deepEqual([line(cdu, 2), line(cdu, 4), line(cdu, 7)], [row('PSEUDO VORTAC'), row('HDG SELECT          090'), row('DTK                T300')]);
  // Four places for the true course that stands there, and three for a number that is typed in its place.
  press(cdu, 'R4');
  assert.deepEqual(cursorBox(cdu), ['7:19:T300']);
  type(cdu, '9');
  assert.deepEqual(cursorBox(cdu), ['7:20:  9']);
  press(cdu, 'ENTER');
  assert.deepEqual([cdu.system.tracker.leg?.typed?.variation, line(cdu, 7)], [null, row('DTK                T009')]);
});

test('before a pattern the course is the pattern\'s, and no field', () => {
  const { cdu, flight } = start({ offNm: 0.1, alongNm: 40 });
  cdu.system.setHold('active', 1, { inboundTrue: 100, variation: 0, turn: 'R', minutes: 1, distanceNm: null, exit: 'MANUAL', pilot: true });
  press(cdu, 'NAV');
  cdu.system.directToPlan(1);
  assert.ok(flight.flyUntil(() => cdu.system.tracker.alert, 600));
  assert.equal(cdu.system.tracker.maneuver, null);
  assert.equal(line(cdu, 7), row('INBOUND CRS         100'));
  press(cdu, 'R4');
  assert.equal(cdu.snapshot().cursorFieldId, null);
});

test('the heading and the leg that it is to meet are yellow on NAVIGATION 1/4, and the words of a line beside the leg are plain', () => {
  const { cdu } = start();
  press(cdu, 'HDG');
  type(cdu, '230');
  press(cdu, 'ENTER', 'BACK', 'ENTER', 'ENTER', 'ENTER', 'ENTER');
  assert.deepEqual([colorAt(cdu, 4, 0), colorAt(cdu, 4, 20), colorAt(cdu, 7, 20)], ['yellow', 'yellow', 'yellow']);
  cdu.system.leaveHeading();
  assert.equal(colorAt(cdu, 7, 20), 'green');
  const nav = approachNav();
  const held = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'DRK', from: 195, tasKt: 150 });
  held.cdu.system.plans.cancelProcedure('active', 'approach');
  held.cdu.system.setHold('active', held.cdu.system.tracker.leg?.toIndex ?? 0, { inboundTrue: 15, variation: 0, turn: 'R', minutes: 1, distanceNm: null, exit: 'MANUAL', pilot: true });
  assert.ok(held.flight.flyUntil(() => held.cdu.system.tracker.holding !== null, 600));
  press(held.cdu, 'NAV', 'NXT');
  type(held.cdu, 'L20');
  press(held.cdu, 'R5');
  assert.equal(held.cdu.snapshot().notice, 'NO SXTK IN TURN OR HOLD');
  assert.ok(distanceNm(DRK.position, held.model.position) < 10);
});
