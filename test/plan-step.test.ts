/**
 * STEP: going along a flight plan on the unit while the map display shows it in its
 * PLAN view (src/core/cdu/plan-step.ts, src/core/cdu/pages/flight-plan.ts).
 *
 * The rules are those of a Boeing's RTE LEGS page: with the display switched to PLAN the
 * label <CTR> stands at the first waypoint of the page that is shown, and STEP takes it to
 * the next one that has a fixed place.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Cdu } from '../src/core/cdu/cdu.ts';
import type { PlanWaypoint } from '../src/core/fpl/plans.ts';
import { planWaypoint } from '../src/core/fpl/plans.ts';
import { advance } from '../src/core/geo/course.ts';
import { fixtureNav, KDAL, KHPN, ROUTE_TO_KHPN } from './fixtures/nav.ts';
import { hold } from './support/hold.ts';
import { colorAt, demoSample, feedDemo } from './support/sim.ts';
import type { TestUnit } from './support/unit.ts';
import { carets, cursorBox, line, overdrawn, poweredUnit, press, screenText, type } from './support/unit.ts';

/** KDAL, LIT, BWG, HNN, JST, MXE, KHPN: seven waypoints on two pages. */
const TO_KHPN: PlanWaypoint[] = [KDAL, ...ROUTE_TO_KHPN, KHPN].map(planWaypoint);

/** A unit with this plan active and its page shown. */
function onPlanPage(plan: PlanWaypoint[] = TO_KHPN, stored: [number, PlanWaypoint[]][] = []): TestUnit {
  const unit = poweredUnit({ nav: fixtureNav(), storedPlans: new Map(stored) });
  type(unit.cdu, 'KDAL');
  press(unit.cdu, 'ENTER', 'ENTER', 'ENTER');
  unit.cdu.system.plans.replace('active', plan);
  press(unit.cdu, 'FPL');
  assert.equal(unit.cdu.snapshot().pageId, 'ACTIVE_FPL');
  return unit;
}

/** The waypoint that has the mark beside it, with its line, or null. A screen has one mark at the most. */
function marked(cdu: Cdu): string | null {
  const lines = screenText(cdu).filter((text) => text.includes('<CTR>'));
  assert.ok(lines.length <= 1, `two marks: ${lines.join(' / ')}`);
  return lines[0] === undefined ? null : (/^(?:TO)?\s*(\S+)/.exec(lines[0])?.[1] ?? '');
}

const page = (cdu: Cdu): string => /\d+\/\d+/.exec(line(cdu, 1))?.[0] ?? '';
/** What the map display is told: the waypoint in the middle. */
const centre = (cdu: Cdu): string | null => {
  const review = cdu.gpsData()?.review ?? null;
  return review === null || review.centre === null ? null : (review.route[review.centre]?.ident ?? null);
};

test('with the map display in MAP the page is as ever: no mark, no STEP, and R4 does nothing', () => {
  const { cdu } = onPlanPage();
  const before = screenText(cdu);
  assert.ok(!before.join('').includes('STEP') && !before.join('').includes('<CTR>'));
  assert.deepEqual(carets(cdu), ['L1', 'L2', 'L3', 'L4', 'L5', 'R5']);
  press(cdu, 'R4');
  assert.deepEqual(screenText(cdu), before);
  assert.equal(cdu.gpsData()?.review, null);
});

test('PLAN puts the mark at the first waypoint of the page, and STEP appears beside R4', () => {
  const { cdu } = onPlanPage();
  cdu.setMapMode('plan');
  assert.deepEqual(screenText(cdu), [
    '   ACTIVE FPL   1/2     ',
    '   KDAL    - KHPN  <CTR>',
    '   LIT                  ',
    '   BWG                  ',
    '   HNN                  ',
    '   JST                  ',
    '   MXE                  ',
    'DEPART              STEP',
    'ARRIVE               ETE',
    'APPROACH           ERASE',
  ]);
  assert.deepEqual([colorAt(cdu, 2, 19), colorAt(cdu, 8, 20)], ['white', 'white']);
  assert.deepEqual(carets(cdu), ['L1', 'L2', 'L3', 'L4', 'L5', 'R4', 'R5']);
  assert.deepEqual(overdrawn(cdu), [], 'nothing is drawn on top of anything');
  assert.equal(centre(cdu), 'KDAL');
  cdu.setMapMode('map');
  assert.deepEqual([marked(cdu), centre(cdu), line(cdu, 8)], [null, null, 'DEPART                  ']);
});

test('STEP goes down the list, the page follows, and after the last waypoint comes the first', () => {
  const { cdu } = onPlanPage();
  cdu.setMapMode('plan');
  const seen: string[] = [];
  for (let i = 0; i < 8; i++) {
    screenText(cdu);
    seen.push(`${marked(cdu)} ${page(cdu)}`);
    assert.equal(marked(cdu), centre(cdu), 'the map is centred on the waypoint that is marked');
    press(cdu, 'R4');
  }
  assert.deepEqual(seen, ['KDAL 1/2', 'LIT 1/2', 'BWG 1/2', 'HNN 1/2', 'JST 1/2', 'MXE 1/2', 'KHPN 2/2', 'KDAL 1/2']);
});

test('a turned page takes the mark to its first waypoint, both ways', () => {
  const { cdu } = onPlanPage();
  cdu.setMapMode('plan');
  press(cdu, 'R4', 'R4');
  assert.equal(marked(cdu), 'BWG');
  press(cdu, 'NXT');
  assert.deepEqual([page(cdu), marked(cdu), centre(cdu)], ['2/2', 'KHPN', 'KHPN']);
  press(cdu, 'PRV');
  assert.deepEqual([page(cdu), marked(cdu)], ['1/2', 'KDAL']);
});

test('PLAN switched on while page two is shown begins there', () => {
  const { cdu } = onPlanPage();
  press(cdu, 'NXT');
  cdu.setMapMode('plan');
  assert.deepEqual([page(cdu), marked(cdu)], ['2/2', 'KHPN']);
  cdu.setMapMode('map');
  press(cdu, 'PRV');
  cdu.setMapMode('plan');
  assert.equal(marked(cdu), 'KDAL');
  press(cdu, 'R4', 'R4');
  assert.equal(marked(cdu), 'BWG');
  cdu.setMapMode('map');
  cdu.setMapMode('plan');
  assert.equal(marked(cdu), 'KDAL', 'switched on again it begins anew');
});

test('while something is typed over the waypoint that is marked, the line is the typing\'s', () => {
  const { cdu } = onPlanPage();
  cdu.setMapMode('plan');
  press(cdu, 'L2', 'R4');
  assert.equal(marked(cdu), 'LIT');
  type(cdu, 'KSNA');
  assert.equal(line(cdu, 3), '   KSNA                 ');
  assert.equal(centre(cdu), 'LIT', 'the map stays');
});

test('with another page in front the map stays where it is, and the mark is there on coming back', () => {
  const { cdu } = onPlanPage();
  cdu.setMapMode('plan');
  screenText(cdu);
  press(cdu, 'R4', 'R4', 'R4');
  press(cdu, 'NAV');
  assert.ok(!screenText(cdu).join('').includes('STEP'));
  assert.equal(centre(cdu), 'HNN');
  press(cdu, 'FPL');
  assert.deepEqual([page(cdu), marked(cdu)], ['1/2', 'HNN']);
});

test('the route can be stepped along while it is typed in: the mark keeps its waypoint, and the page follows the typing', () => {
  const { cdu } = onPlanPage([]);
  cdu.setMapMode('plan');
  assert.deepEqual([marked(cdu), centre(cdu), line(cdu, 8)], [null, null, 'DEPART                  '], 'an empty plan has nothing to step');
  press(cdu, 'L1');
  const enter = (ident: string): void => {
    type(cdu, ident);
    press(cdu, 'ENTER', 'ENTER');
  };
  enter('KDAL');
  assert.equal(marked(cdu), 'KDAL');
  enter('LIT');
  enter('BWG');
  assert.deepEqual([marked(cdu), centre(cdu)], ['KDAL', 'KDAL'], 'what is typed after it does not move it');
  assert.deepEqual(cursorBox(cdu), ['5:3:******'], 'the cursor waits for the next one');
  press(cdu, 'R4', 'R4');
  assert.equal(marked(cdu), 'BWG', 'STEP takes in what has just been typed');
  assert.deepEqual(cursorBox(cdu), ['5:3:******'], 'and leaves the cursor where it is, so that the typing can go on');
  for (const ident of ['HNN', 'JST', 'MXE', 'KHPN']) enter(ident);
  assert.deepEqual([page(cdu), marked(cdu)], ['2/2', 'KHPN'], 'the page that comes up with the typing takes the mark along');
  // A step that turns the page takes a cursor away that would be left on a page nobody sees.
  press(cdu, 'R4');
  assert.deepEqual([page(cdu), marked(cdu), cursorBox(cdu)], ['1/2', 'KDAL', []]);
  type(cdu, 'K');
  assert.equal(cdu.getScreen().scratchpad.text, 'K', 'what is typed now goes to the scratchpad');
  assert.equal(line(cdu, 2), '   KDAL    - KHPN  <CTR>');
  press(cdu, 'BACK', 'R4', 'R4', 'R4', 'R4', 'R4', 'R4');
  assert.deepEqual([page(cdu), marked(cdu), cursorBox(cdu)], ['2/2', 'KHPN', []], 'and stepped back to the page it was on, the cursor is not there again by itself');
});

test('a waypoint put in or taken out in front of the mark leaves it at its waypoint; taken out itself, the next one has it', () => {
  const { cdu } = onPlanPage();
  cdu.setMapMode('plan');
  screenText(cdu);
  press(cdu, 'R4', 'R4');
  const { plans } = cdu.system;
  plans.remove('active', 0);
  assert.equal(marked(cdu), 'BWG');
  plans.insert('active', 0, planWaypoint(KDAL));
  assert.equal(marked(cdu), 'BWG');
  plans.remove('active', 2);
  assert.equal(marked(cdu), 'HNN');
  plans.erase('active');
  assert.deepEqual([marked(cdu), centre(cdu)], [null, null]);
});

test('two waypoints of one name in different places are not taken for each other', () => {
  const [kdal, lit, bwg] = TO_KHPN as [PlanWaypoint, PlanWaypoint, PlanWaypoint];
  const { cdu } = onPlanPage([kdal, lit, bwg, { ...lit, position: advance(lit.position, 90, 200) }]);
  cdu.setMapMode('plan');
  screenText(cdu);
  press(cdu, 'R4');
  assert.equal(marked(cdu), 'LIT');
  cdu.system.plans.remove('active', 1);
  assert.equal(marked(cdu), 'BWG', 'the one that is gone is gone, and the other LIT is another place');
});

test('a waypoint that is in the plan twice is two waypoints: out and back is stepped through to the end', () => {
  const [kdal, lit, bwg] = TO_KHPN as [PlanWaypoint, PlanWaypoint, PlanWaypoint];
  const { cdu } = onPlanPage([kdal, lit, bwg, lit, kdal]);
  cdu.setMapMode('plan');
  const at = (): number | null | undefined => cdu.gpsData()?.review?.centre;
  screenText(cdu);
  const seen = [at()];
  for (let i = 0; i < 5; i++) {
    press(cdu, 'R4');
    screenText(cdu);
    seen.push(at());
  }
  assert.deepEqual(seen, [0, 1, 2, 3, 4, 0]);
  // On the way back at LIT, and the first LIT is taken out: the mark stays with the one it was on.
  press(cdu, 'R4', 'R4', 'R4');
  cdu.system.plans.remove('active', 1);
  assert.deepEqual([at(), marked(cdu)], [2, 'LIT']);
});

test('a stored plan is stepped too, and the map is told that it is not the active one', () => {
  const { cdu } = onPlanPage([KDAL, KHPN].map(planWaypoint), [[4, TO_KHPN]]);
  cdu.setMapMode('plan');
  screenText(cdu);
  assert.deepEqual([cdu.gpsData()?.review?.active, centre(cdu)], [true, 'KDAL']);
  press(cdu, 'FPL', 'R2', 'ENTER');
  assert.equal(line(cdu, 1), 'FLIGHT PLAN  4  1/2     ');
  assert.equal(line(cdu, 2), '   KDAL   - KHPN   <CTR>');
  assert.equal(line(cdu, 8), 'DEPART              STEP');
  press(cdu, 'R4');
  const review = cdu.gpsData()?.review;
  assert.deepEqual([review?.active, review?.route.length, centre(cdu)], [false, 7, 'LIT']);
  assert.deepEqual(cdu.gpsData()?.route.map(({ ident }) => ident), ['KDAL', 'KHPN'], 'the active plan is still said beside it');
  // Back on the active plan the mark is there, at its first waypoint.
  press(cdu, 'BACK', 'FPL');
  screenText(cdu);
  assert.deepEqual([cdu.snapshot().pageId, cdu.gpsData()?.review?.active, centre(cdu)], ['ACTIVE_FPL', true, 'KDAL']);
});

test('STEP crosses a discontinuity, which has no place on a map', () => {
  const { cdu } = onPlanPage();
  const { plans } = cdu.system;
  // A plan of four whose second waypoint has the discontinuity behind it, handed in by the side: `replace` takes one only from a procedure.
  const broken = TO_KHPN.slice(0, 4).map((waypoint, i) => (i === 1 ? { ...waypoint, fence: true } : waypoint));
  plans.waypoints = () => broken;
  cdu.setMapMode('plan');
  assert.deepEqual(screenText(cdu).slice(2, 5).map((text) => text.trim()), ['LIT', '------', 'BWG     - HNN']);
  assert.equal(marked(cdu), 'KDAL');
  press(cdu, 'R4');
  assert.equal(marked(cdu), 'LIT');
  press(cdu, 'R4');
  assert.deepEqual([marked(cdu), centre(cdu)], ['BWG', 'BWG']);
});

test('the waypoints behind the aircraft are not stepped to, and the mark moves on when its waypoint is passed', () => {
  const { cdu } = onPlanPage();
  feedDemo(cdu);
  const { system } = cdu;
  const [kdal, lit, bwg] = TO_KHPN as [PlanWaypoint, PlanWaypoint, PlanWaypoint];
  system.flyLeg(kdal, lit);
  cdu.setMapMode('plan');
  assert.equal(line(cdu, 2).slice(0, 7), 'FR KDAL');
  assert.deepEqual([marked(cdu), centre(cdu)], ['LIT', 'LIT'], 'the waypoint the leg comes from is behind, and has no mark');
  // All the way round: from the last waypoint to the one that is flown to, not to the first of the plan.
  for (let i = 0; i < 6; i++) press(cdu, 'R4');
  assert.equal(marked(cdu), 'LIT');
  system.flyLeg(lit, bwg);
  assert.deepEqual([marked(cdu), centre(cdu)], ['BWG', 'BWG']);
  // The same with another page in front.
  press(cdu, 'NAV');
  system.flyLeg(bwg, TO_KHPN[3] as PlanWaypoint);
  assert.equal(centre(cdu), 'HNN');
});

test('the mark has room beside each thing the column can show', () => {
  const { cdu } = onPlanPage();
  const [kdal, lit] = TO_KHPN as [PlanWaypoint, PlanWaypoint];
  const at = advance(kdal.position, 60, 40);
  feedDemo(cdu, demoSample({ lat: at.lat, lon: at.lon }));
  cdu.system.flyLeg(kdal, lit);
  cdu.setMapMode('plan');
  const seen: Record<string, string> = {};
  for (let i = 0; i < 4; i++) {
    const text = line(cdu, 9).slice(-4).trim();
    seen[text] = line(cdu, 3).slice(9);
    assert.deepEqual(overdrawn(cdu), [], text);
    // The column's name is in the cursor, BACK proposes the next, ENTER takes it.
    press(cdu, 'R5', 'BACK', 'ENTER');
  }
  assert.deepEqual(Object.keys(seen), ['ETE', 'ETA', 'DIS', 'ALT']);
  for (const [name, text] of Object.entries(seen)) assert.ok(text.endsWith('<CTR>') && /[\d-]/.test(text.slice(0, -5)), `${name}: "${text}"`);
  assert.match(seen['DIS'] ?? '', /\d <CTR>$/, 'a distance ends two columns before its usual place');
});

test('what the host looks at to tell the map at once changes with every step and every waypoint, and with nothing else', () => {
  const { cdu } = onPlanPage();
  const { stepper, plans } = cdu.system;
  assert.equal(stepper.key, 'map');
  cdu.setMapMode('plan');
  const keys = [stepper.key];
  screenText(cdu);
  assert.equal(stepper.key, keys[0], 'drawing the page again changes nothing');
  press(cdu, 'R4');
  keys.push(stepper.key);
  plans.insert('active', 7, planWaypoint(KDAL));
  keys.push(stepper.key);
  assert.equal(new Set(keys).size, 3, keys.join(' / '));
  // A hold programmed, lengthened, turned round and taken away: four times something else.
  const pattern = hold(20);
  for (const change of [pattern, { ...pattern, minutes: 2 }, { ...pattern, minutes: null, distanceNm: 4 }, { ...pattern, turn: 'L' as const }, { ...pattern, inboundTrue: 80 }, null]) {
    const before = stepper.key;
    plans.setHold('active', 2, change);
    assert.notEqual(stepper.key, before, JSON.stringify(change));
  }
  cdu.setMapMode('map');
  assert.equal(stepper.key, 'map');
  assert.equal(stepper.step('active'), null, 'in MAP there is nothing to step');
});
