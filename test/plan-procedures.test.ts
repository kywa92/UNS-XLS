/**
 * What a flight plan keeps of a departure, an arrival and an approach, without
 * the pages: where each goes in the plan, what ends one, and how they are kept
 * in the file of stored plans.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PLANS_FORMAT, plansDocument, readPlansDocument } from '../src/core/fpl/plans-file.ts';
import type { PlanId, PlanProcedure, PlanWaypoint, ProcedureRecord } from '../src/core/fpl/plans.ts';
import { FlightPlans, planWaypoint, STORED_PLAN_CAPACITY } from '../src/core/fpl/plans.ts';
import { departureRunway, procedureOptions, procedureWaypoints } from '../src/core/fpl/procedures.ts';
import { CAP, fixtureNav, KEWK, KLAX, KORD, KSEA, PNT, TRM_USA } from './fixtures/nav.ts';

const nav = fixtureNav();

/** The waypoints of one of the fixture's procedures, as the pages would hand them to a plan. */
function run(airport: string, kind: PlanProcedure, name: string, transition: string | null, runway: string | null): PlanWaypoint[] {
  const option = procedureOptions(nav, airport, kind).find((o) => o.name === name && o.transition === transition && o.runway === runway);
  assert.ok(option, `${name} at ${airport}`);
  const own = procedureWaypoints(nav, airport, option);
  assert.ok(own);
  const first = departureRunway(nav, airport, option);
  return first === null ? own : [first, ...own];
}

const ELMAA5: ProcedureRecord = { airport: 'KSEA', ident: 'ELMAA5', name: 'ELMAA5', transition: 'HQM', runway: 'RW16L' };
const SUMMA5: ProcedureRecord = { airport: 'KSEA', ident: 'SUMMA5', name: 'SUMMA5', transition: 'LKV', runway: 'RW16L' };
const MOOR3: ProcedureRecord = { airport: 'KLAX', ident: 'MOOR3', name: 'MOOR3', transition: 'AVE', runway: null };
const NDB35: ProcedureRecord = { airport: 'KEWK', ident: 'N35', name: 'NDB', transition: 'WAIVE', runway: 'RW35' };
/** A runway of an airport that none of these procedures is for. */
const LAX_RUNWAY: PlanWaypoint = { ident: 'RW25L', kind: 'runway', airport: 'KLAX', position: { lat: KLAX.position.lat, lon: KLAX.position.lon } };
const sid = (): PlanWaypoint[] => run('KSEA', 'sid', 'ELMAA5', 'HQM', 'RW16L');
const star = (): PlanWaypoint[] => run('KLAX', 'star', 'MOOR3', 'AVE', null);
const approach = (): PlanWaypoint[] => run('KEWK', 'approach', 'NDB', 'WAIVE', 'RW35');

/** A waypoint of the pilot's own, for plans that are only there to be long or to be somewhere. */
function own(ident: string): PlanWaypoint {
  return { ident, kind: 'pilot', position: { lat: 10, lon: 20 } };
}

function plansOf(id: PlanId, ...waypoints: PlanWaypoint[]): FlightPlans {
  const plans = new FlightPlans();
  waypoints.forEach((waypoint, index) => assert.equal(plans.insert(id, index, waypoint), true));
  return plans;
}

/** A waypoint with what it has of a procedure: `ELMAA:sid`, `MAP.RW35:approach`, and `+HP.CANB:approach` beyond the fence. */
function markOf(waypoint: PlanWaypoint): string {
  return `${waypoint.missed ? '+' : ''}${waypoint.role ? `${waypoint.role}.` : ''}${waypoint.ident}${waypoint.procedure ? `:${waypoint.procedure}` : ''}`;
}

/** The plan as one line: `RW16L:sid ELMAA:sid HQM:sid KLAX`. */
function marked(plans: FlightPlans, id: PlanId): string {
  return plans.waypoints(id).map(markOf).join(' ');
}

function idents(plans: FlightPlans, id: PlanId): string {
  return plans.waypoints(id).map((waypoint) => waypoint.ident).join(' ');
}

// ---------------------------------------------------------- where they go

test('a departure goes to the start, and one from a runway takes the place of the airport', () => {
  const plans = plansOf(4, planWaypoint(KSEA), planWaypoint(KLAX));
  assert.equal(plans.setProcedure(4, 'sid', ELMAA5, sid()), 'done');
  assert.equal(marked(plans, 4), 'RW16L:sid ELMAA:sid HQM:sid KLAX', 'the runway where the airport was');
  assert.deepEqual(plans.procedures(4), { sid: ELMAA5 });
  assert.deepEqual(plans.procedures('active'), {});

  // Without a runway of its own it follows the airport.
  const after = plansOf('active', planWaypoint(KSEA), planWaypoint(KLAX));
  assert.equal(after.setProcedure('active', 'sid', { ...ELMAA5, runway: null }, sid().slice(1)), 'done');
  assert.equal(marked(after, 'active'), 'KSEA ELMAA:sid HQM:sid KLAX');

  // A plan that began at another runway of the airport: that runway gives way.
  const other = plansOf(1, { ident: 'RW34R', kind: 'runway', airport: 'KSEA', position: KSEA.position }, planWaypoint(KLAX));
  assert.equal(other.setProcedure(1, 'sid', ELMAA5, sid()), 'done');
  assert.equal(idents(other, 1), 'RW16L ELMAA HQM KLAX');

  // A plan that does not begin at the airport, and a plan that is not there yet.
  const elsewhere = plansOf(1, planWaypoint(TRM_USA), planWaypoint(KLAX));
  assert.equal(elsewhere.setProcedure(1, 'sid', ELMAA5, sid()), 'done');
  assert.equal(marked(elsewhere, 1), 'RW16L:sid ELMAA:sid HQM:sid TRM KLAX');
  assert.equal(elsewhere.setProcedure(9, 'sid', ELMAA5, sid()), 'done');
  assert.equal(idents(elsewhere, 9), 'RW16L ELMAA HQM');
  assert.deepEqual(elsewhere.list().map((entry) => entry.number), [9, 1], 'RW16L before TRM');
  // A plan that begins at another airport, or at a runway of another: that stays, and the departure is in front of it.
  for (const first of [planWaypoint(KORD), LAX_RUNWAY]) {
    const away = plansOf(1, first, planWaypoint(KLAX));
    assert.equal(away.setProcedure(1, 'sid', ELMAA5, sid()), 'done');
    assert.equal(idents(away, 1), `RW16L ELMAA HQM ${first.ident} KLAX`);
    // And a departure with no runway of its own does not go behind it.
    const behind = plansOf(1, first, planWaypoint(KLAX));
    assert.equal(behind.setProcedure(1, 'sid', { ...ELMAA5, runway: null }, sid().slice(1)), 'done');
    assert.equal(idents(behind, 1), `ELMAA HQM ${first.ident} KLAX`);
  }
});

test('another departure takes the place of the one the plan has', () => {
  const plans = plansOf(4, planWaypoint(KSEA), planWaypoint(KLAX));
  plans.setProcedure(4, 'sid', ELMAA5, sid());
  assert.equal(plans.setProcedure(4, 'sid', SUMMA5, run('KSEA', 'sid', 'SUMMA5', 'LKV', 'RW16L')), 'done');
  assert.equal(marked(plans, 4), 'RW16L:sid SUMMA:sid LKV:sid KLAX', 'nothing of the first is left, and nothing is there twice');
  assert.deepEqual(plans.procedures(4), { sid: SUMMA5 });
});

test('an arrival goes in front of the airport the plan ends at, or else to the end', () => {
  const plans = plansOf(2, planWaypoint(KSEA), planWaypoint(KLAX));
  assert.equal(plans.setProcedure(2, 'star', MOOR3, star()), 'done');
  assert.equal(idents(plans, 2), 'KSEA AVE DERBB REYES PIRUE FIM PAULA ILEAN WAKER KLAX');
  assert.ok(plans.waypoints(2).slice(1, 9).every((waypoint) => waypoint.procedure === 'star'));
  assert.equal(plans.waypoints(2)[9]?.procedure, undefined, 'the airport is the plan\'s own');

  const noAirport = plansOf(2, planWaypoint(KSEA), planWaypoint(TRM_USA));
  assert.equal(noAirport.setProcedure(2, 'star', MOOR3, star()), 'done');
  assert.equal(idents(noAirport, 2), 'KSEA TRM AVE DERBB REYES PIRUE FIM PAULA ILEAN WAKER');
  // The airport itself or a runway of it is what the arrival goes in front of; another airport is a waypoint like any other.
  const atRunway = plansOf(2, planWaypoint(KSEA), LAX_RUNWAY);
  assert.equal(atRunway.setProcedure(2, 'star', MOOR3, star()), 'done');
  assert.equal(idents(atRunway, 2), 'KSEA AVE DERBB REYES PIRUE FIM PAULA ILEAN WAKER RW25L');
  const otherAirport = plansOf(2, planWaypoint(KSEA), planWaypoint(KORD));
  assert.equal(otherAirport.setProcedure(2, 'star', MOOR3, star()), 'done');
  assert.equal(idents(otherAirport, 2), 'KSEA KORD AVE DERBB REYES PIRUE FIM PAULA ILEAN WAKER');
});

test('an approach takes the place of the airport the plan ended at, and the plan still leads there', () => {
  const plans = plansOf(5, planWaypoint(KORD), planWaypoint(PNT), planWaypoint(CAP), planWaypoint(KEWK));
  assert.equal(plans.destination(5), 'KEWK');
  assert.equal(plans.setProcedure(5, 'approach', NDB35, approach()), 'done');
  assert.equal(
    marked(plans, 5),
    'KORD PNT CAP IAF.WAIVE:approach CANB:approach PT.CANB:approach CANB:approach MAP.RW35:approach +HP.CANB:approach',
    'what each is to the approach, and what lies beyond the fence, stay on the waypoints',
  );
  assert.equal(plans.destination(5), 'KEWK', 'the airport is no waypoint any more, and the plan is still said to lead to it');
  assert.deepEqual(plans.list(), [{ number: 5, origin: 'KORD', destination: 'KEWK' }]);
  // Two plans between the same places are still alike when one has its approach.
  assert.equal(plans.insert(6, 0, planWaypoint(KORD)), true);
  assert.equal(plans.insert(6, 1, planWaypoint(KEWK)), true);
  assert.deepEqual(plans.alike(5), [5, 6]);

  const elsewhere = plansOf('active', planWaypoint(KORD), planWaypoint(PNT));
  assert.equal(elsewhere.setProcedure('active', 'approach', NDB35, approach()), 'done');
  assert.equal(idents(elsewhere, 'active'), 'KORD PNT WAIVE CANB CANB CANB RW35 CANB', 'a plan that did not end at the airport gets it at its end');
  const runway = plansOf('active', planWaypoint(KORD), { ident: 'RW17', kind: 'runway', airport: 'KEWK', position: KEWK.position });
  assert.equal(runway.setProcedure('active', 'approach', NDB35, approach()), 'done');
  assert.equal(idents(runway, 'active'), 'KORD WAIVE CANB CANB CANB RW35 CANB', 'a runway of the airport gives way as the airport does');
  // Another airport, or a runway of another, stays where it is.
  for (const end of [planWaypoint(KLAX), LAX_RUNWAY]) {
    const other = plansOf('active', planWaypoint(KORD), end);
    assert.equal(other.setProcedure('active', 'approach', NDB35, approach()), 'done');
    assert.equal(idents(other, 'active'), `KORD ${end.ident} WAIVE CANB CANB CANB RW35 CANB`);
  }
});

test('a departure, an arrival and an approach in one plan, each in its place', () => {
  const plans = plansOf('active', planWaypoint(KSEA), planWaypoint(TRM_USA), planWaypoint(KLAX));
  // An approach at KLAX, made by hand: the fixture has approaches at KEWK only.
  const lax = (ident: string, more: Partial<PlanWaypoint> = {}): PlanWaypoint => ({ ident, kind: 'fix', position: { lat: 33.9, lon: -118.4 }, ...more });
  const final = [lax('FUELR', { role: 'IAF' }), lax('LIMMA', { role: 'FAF' }), lax('RW25L', { role: 'MAP', kind: 'runway', airport: 'KLAX' }), lax('SLI', { missed: true, role: 'HP' })];
  assert.equal(plans.setProcedure('active', 'approach', { airport: 'KLAX', ident: 'R25L', name: 'RNAV', transition: 'FUELR', runway: 'RW25L' }, final), 'done');
  assert.equal(plans.setProcedure('active', 'star', MOOR3, star()), 'done');
  assert.equal(plans.setProcedure('active', 'sid', ELMAA5, sid()), 'done');
  assert.equal(idents(plans, 'active'), 'RW16L ELMAA HQM TRM AVE DERBB REYES PIRUE FIM PAULA ILEAN WAKER FUELR LIMMA RW25L SLI', 'the arrival is in front of the approach');
  assert.deepEqual(Object.keys(plans.procedures('active')).sort(), ['approach', 'sid', 'star']);
  assert.equal(plans.destination('active'), 'KLAX');
});

// ------------------------------------------------- arrival and approach

test('an arrival and an approach are for one airport, and an arrival for one runway settles the runway', () => {
  const at = (ident: string, more: Partial<PlanWaypoint> = {}): PlanWaypoint => ({ ident, kind: 'fix', position: { lat: 1, lon: 2 }, ...more });
  const arrival = (airport: string, runway: string | null): ProcedureRecord => ({ airport, ident: 'ARR1', name: 'ARR1', transition: 'IN', runway });
  const final = (airport: string, runway: string | null): ProcedureRecord => ({ airport, ident: 'R09', name: 'RNAV', transition: null, runway });
  const starOf = [at('IN'), at('MID')];
  const approachOf = [at('FAF', { role: 'FAF' }), at('RWY', { role: 'MAP' })];
  const begin = (): FlightPlans => plansOf('active', at('START'));

  // An arrival at another airport takes the approach with it, and the other way round.
  let plans = begin();
  plans.setProcedure('active', 'approach', final('KAAA', 'RW09'), approachOf);
  assert.equal(plans.setProcedure('active', 'star', arrival('KBBB', null), starOf), 'done');
  assert.equal(marked(plans, 'active'), 'START IN:star MID:star');
  assert.deepEqual(Object.keys(plans.procedures('active')), ['star']);
  assert.equal(plans.setProcedure('active', 'approach', final('KAAA', 'RW09'), approachOf), 'done');
  assert.equal(marked(plans, 'active'), 'START FAF.FAF:approach MAP.RWY:approach');
  assert.deepEqual(Object.keys(plans.procedures('active')), ['approach']);

  // At one airport they stay together, whatever the approach's runway, while the arrival is for none.
  assert.equal(plans.setProcedure('active', 'star', arrival('KAAA', null), starOf), 'done');
  assert.equal(marked(plans, 'active'), 'START IN:star MID:star FAF.FAF:approach MAP.RWY:approach');

  // A runway chosen for the arrival that is not the approach's takes the approach with it.
  assert.equal(plans.setProcedure('active', 'star', arrival('KAAA', 'RW27'), starOf), 'done');
  assert.equal(marked(plans, 'active'), 'START IN:star MID:star');
  // An approach to another runway than the arrival is for is refused, and nothing is changed.
  assert.equal(plans.setProcedure('active', 'approach', final('KAAA', 'RW09'), approachOf), 'star-runway');
  assert.equal(marked(plans, 'active'), 'START IN:star MID:star');
  assert.deepEqual(Object.keys(plans.procedures('active')), ['star']);
  // To the arrival's runway, and to the airport and no runway, it is taken.
  assert.equal(plans.setProcedure('active', 'approach', final('KAAA', null), approachOf), 'done');
  assert.equal(plans.setProcedure('active', 'approach', final('KAAA', 'RW27'), approachOf), 'done');
  assert.equal(marked(plans, 'active'), 'START IN:star MID:star FAF.FAF:approach MAP.RWY:approach');
  // The arrival again, for the approach's runway: both stay.
  assert.equal(plans.setProcedure('active', 'star', arrival('KAAA', 'RW27'), starOf), 'done');
  assert.deepEqual(Object.keys(plans.procedures('active')).sort(), ['approach', 'star']);
  // A departure has nothing to do with either.
  plans = begin();
  plans.setProcedure('active', 'approach', final('KAAA', 'RW09'), approachOf);
  assert.equal(plans.setProcedure('active', 'sid', { airport: 'KZZZ', ident: 'OUT1', name: 'OUT1', transition: null, runway: 'RW27' }, [at('OUT')]), 'done');
  assert.deepEqual(Object.keys(plans.procedures('active')).sort(), ['approach', 'sid']);
});

test('a procedure that the plan has no room for is not taken, and nothing is changed', () => {
  const plans = new FlightPlans();
  plans.insert(1, 0, planWaypoint(KSEA));
  for (let i = 1; i < STORED_PLAN_CAPACITY - 2; i++) plans.insert(1, i, own(`P${i}`));
  assert.equal(plans.waypoints(1).length, 48);
  let told = 0;
  plans.onStoredChange(() => told++);
  assert.equal(plans.setProcedure(1, 'star', MOOR3, star()), 'no-room');
  assert.equal(plans.waypoints(1).length, 48);
  assert.deepEqual(plans.procedures(1), {});
  assert.equal(told, 0, 'whoever keeps the plans is not told of what did not happen');
  // Three waypoints, of which the runway takes the airport's place: fifty.
  assert.equal(plans.setProcedure(1, 'sid', ELMAA5, sid()), 'done');
  assert.equal(plans.waypoints(1).length, 50);
  assert.equal(told, 1);
  // A longer departure in its place does not fit, and the one that is there stays whole.
  const longer = [...sid(), own('EXTRA')];
  assert.equal(plans.setProcedure(1, 'sid', SUMMA5, longer), 'no-room');
  assert.deepEqual(plans.procedures(1), { sid: ELMAA5 });
  assert.equal(idents(plans, 1).split(' ').slice(0, 3).join(' '), 'RW16L ELMAA HQM');

  assert.equal(plans.setProcedure(0, 'sid', ELMAA5, sid()), 'no-room', 'no such plan number');
  assert.equal(plans.setProcedure(3, 'sid', ELMAA5, []), 'no-room', 'a procedure of no waypoints is none');
  assert.deepEqual(plans.list().map((entry) => entry.number), [1]);
});

// ------------------------------------------------------------- erasing

test('erasing a procedure takes its waypoints out; the runway a departure began at stays', () => {
  const plans = plansOf(4, planWaypoint(KSEA), planWaypoint(KLAX));
  assert.equal(plans.eraseProcedure(4, 'sid'), false, 'none to erase');
  plans.setProcedure(4, 'sid', ELMAA5, sid());
  plans.setProcedure(4, 'star', MOOR3, star());
  assert.equal(plans.eraseProcedure(4, 'sid'), true);
  assert.equal(marked(plans, 4).split(' ').slice(0, 2).join(' '), 'RW16L AVE:star', 'the runway took the airport\'s place, and the plan still begins there');
  assert.deepEqual(Object.keys(plans.procedures(4)), ['star']);
  assert.equal(plans.eraseProcedure(4, 'star'), true);
  assert.equal(marked(plans, 4), 'RW16L KLAX');
  assert.deepEqual(plans.procedures(4), {});
  assert.equal(plans.eraseProcedure(4, 'star'), false);

  // A departure with no runway of its own goes whole.
  const noRunway = plansOf(1, planWaypoint(KSEA), planWaypoint(KLAX));
  noRunway.setProcedure(1, 'sid', { ...ELMAA5, runway: null }, sid().slice(1));
  noRunway.eraseProcedure(1, 'sid');
  assert.equal(marked(noRunway, 1), 'KSEA KLAX');

  // An approach goes whole, and the airport whose place it took does not come back.
  const end = plansOf(5, planWaypoint(KORD), planWaypoint(CAP), planWaypoint(KEWK));
  end.setProcedure(5, 'approach', NDB35, approach());
  assert.equal(end.eraseProcedure(5, 'approach'), true);
  assert.equal(marked(end, 5), 'KORD CAP');
  assert.equal(end.destination(5), 'CAP');
});

// ------------------------------------------------- what ends a procedure

test('a waypoint put into a procedure or taken out of it by hand ends the procedure', () => {
  const withSid = (): FlightPlans => {
    const plans = plansOf(4, planWaypoint(KSEA), planWaypoint(KLAX));
    plans.setProcedure(4, 'sid', ELMAA5, sid());
    return plans;
  };
  const plain = 'RW16L ELMAA HQM KLAX';

  // In front of a waypoint of the departure that is not its first: inside it.
  let plans = withSid();
  assert.equal(plans.insert(4, 1, own('NEW')), true);
  assert.equal(marked(plans, 4), 'RW16L NEW ELMAA HQM KLAX', 'the others move a column out and are plain waypoints');
  assert.deepEqual(plans.procedures(4), {});
  // In front of its first waypoint, and behind its last: beside it, and it stays whole.
  plans = withSid();
  plans.insert(4, 0, own('NEW'));
  plans.insert(4, 4, own('NEW2'));
  assert.equal(marked(plans, 4), 'NEW RW16L:sid ELMAA:sid HQM:sid NEW2 KLAX');
  assert.deepEqual(plans.procedures(4), { sid: ELMAA5 });

  // Taking one of its waypoints out, whichever.
  for (const index of [0, 1, 2]) {
    plans = withSid();
    assert.equal(plans.remove(4, index), true);
    assert.equal(marked(plans, 4), plain.split(' ').filter((_, i) => i !== index).join(' '), `waypoint ${index}`);
    assert.deepEqual(plans.procedures(4), {});
  }
  // Taking out a waypoint that is not its own.
  plans = withSid();
  plans.remove(4, 3);
  assert.deepEqual(plans.procedures(4), { sid: ELMAA5 });

  // A waypoint that comes with marks of its own is put in as a plain one: only a procedure marks waypoints.
  plans = withSid();
  assert.equal(plans.insert(4, 4, { ...own('NEW'), procedure: 'sid', role: 'MAP', missed: true }), true);
  assert.equal(plans.splice(4, 5, 0, [{ ...own('AWY1'), procedure: 'sid' }, { ...own('AWY2'), procedure: 'approach', role: 'FAF' }]), true);
  assert.equal(marked(plans, 4), 'RW16L:sid ELMAA:sid HQM:sid KLAX NEW AWY1 AWY2');
  assert.deepEqual(plans.procedures(4), { sid: ELMAA5 });

  // A stretch of an airway: into its middle, in place of one of its waypoints, and beside it.
  plans = withSid();
  assert.equal(plans.splice(4, 2, 0, [own('AWY1'), own('AWY2')]), true);
  assert.equal(marked(plans, 4), 'RW16L ELMAA AWY1 AWY2 HQM KLAX');
  plans = withSid();
  plans.splice(4, 2, 1, [own('AWY1')]);
  assert.equal(marked(plans, 4), 'RW16L ELMAA AWY1 KLAX');
  plans = withSid();
  plans.splice(4, 2, 1, []);
  assert.equal(marked(plans, 4), 'RW16L ELMAA KLAX', 'taken out with nothing put in');
  plans = withSid();
  plans.splice(4, 3, 0, [own('AWY1')]);
  plans.splice(4, 4, 1, [own('AWY2')]);
  assert.equal(marked(plans, 4), 'RW16L:sid ELMAA:sid HQM:sid AWY1 AWY2');
});

test('only the procedure that was touched is ended, and an approach loses its tags and its fence with it', () => {
  const plans = plansOf('active', planWaypoint(KSEA), planWaypoint(KORD), planWaypoint(KEWK));
  plans.setProcedure('active', 'sid', ELMAA5, sid());
  plans.setProcedure('active', 'approach', NDB35, approach());
  assert.equal(marked(plans, 'active'), 'RW16L:sid ELMAA:sid HQM:sid KORD IAF.WAIVE:approach CANB:approach PT.CANB:approach CANB:approach MAP.RW35:approach +HP.CANB:approach');
  // In front of the waypoint beyond the fence: between two waypoints of the approach.
  assert.equal(plans.insert('active', 9, own('NEW')), true);
  assert.equal(marked(plans, 'active'), 'RW16L:sid ELMAA:sid HQM:sid KORD WAIVE CANB CANB CANB RW35 NEW CANB');
  assert.deepEqual(plans.procedures('active'), { sid: ELMAA5 });
  assert.equal(plans.destination('active'), 'CANB', 'with the approach gone, the plan leads to its last waypoint');
});

test('a procedure that is ended where it stands keeps its waypoints, as plain ones', () => {
  const plans = plansOf('active', planWaypoint(KSEA), planWaypoint(KORD), planWaypoint(KEWK));
  plans.setProcedure('active', 'sid', ELMAA5, sid());
  plans.setProcedure('active', 'approach', NDB35, approach());
  let told = 0;
  plans.onActiveChange(() => told++);
  assert.equal(plans.cancelProcedure('active', 'approach'), true);
  assert.equal(marked(plans, 'active'), 'RW16L:sid ELMAA:sid HQM:sid KORD WAIVE CANB CANB CANB RW35 CANB', 'every waypoint is where it was, and the fence is gone with what they were to the approach');
  assert.deepEqual(plans.procedures('active'), { sid: ELMAA5 }, 'the departure is not touched');
  assert.equal(told, 1, 'one change');
  assert.equal(plans.destination('active'), 'CANB');
  // There is none to end now.
  assert.equal(plans.cancelProcedure('active', 'approach'), false);
  assert.equal(plans.cancelProcedure('active', 'star'), false);
  assert.equal(told, 1);
  // A discontinuity behind one of its waypoints stays where it is.
  const fenced = plansOf('active', planWaypoint(KSEA), planWaypoint(KEWK));
  fenced.setProcedure('active', 'sid', ELMAA5, sid());
  fenced.putAhead(own('AHEAD'));
  assert.equal(fenced.cancelProcedure('active', 'sid'), true);
  assert.deepEqual(fenced.waypoints('active').map((waypoint) => `${waypoint.ident}${waypoint.fence ? '|' : ''}`), ['AHEAD|', 'RW16L', 'ELMAA', 'HQM', 'KEWK']);
  // A stored plan can have one ended too.
  const stored = plansOf(4, planWaypoint(KSEA), planWaypoint(KEWK));
  stored.setProcedure(4, 'sid', ELMAA5, sid());
  assert.equal(stored.cancelProcedure(4, 'sid'), true);
  assert.equal(marked(stored, 4), 'RW16L ELMAA HQM KEWK');
  assert.deepEqual(stored.procedures(4), {});
});

test('selecting copies the procedures with the plan, and a plan flown the other way round keeps none', () => {
  const plans = plansOf(4, planWaypoint(KSEA), planWaypoint(KORD), planWaypoint(KEWK));
  plans.setProcedure(4, 'sid', ELMAA5, sid());
  plans.setProcedure(4, 'approach', NDB35, approach());
  const stored = marked(plans, 4);

  assert.equal(plans.select(4), true);
  assert.equal(marked(plans, 'active'), stored);
  assert.deepEqual(plans.procedures('active'), { sid: ELMAA5, approach: NDB35 });
  // A copy: ending the departure of one leaves the other's whole.
  plans.remove('active', 1);
  assert.deepEqual(plans.procedures('active'), { approach: NDB35 });
  assert.deepEqual(plans.procedures(4), { sid: ELMAA5, approach: NDB35 });
  assert.equal(marked(plans, 4), stored);

  assert.equal(plans.select(4, true), true);
  assert.equal(marked(plans, 'active'), 'CANB RW35 CANB CANB CANB WAIVE KORD HQM ELMAA RW16L', 'a departure flown backwards is no arrival: plain waypoints');
  assert.deepEqual(plans.procedures('active'), {});
  assert.equal(marked(plans, 4), stored);

  // Switching on again: the active plan and what it remembered are gone. Erasing a stored plan forgets its procedures.
  plans.select(4);
  plans.powerUp();
  assert.deepEqual(plans.procedures('active'), {});
  plans.erase(4);
  assert.deepEqual(plans.procedures(4), {});
  plans.insert(4, 0, planWaypoint(KSEA));
  assert.deepEqual(plans.procedures(4), {}, 'a new plan under the old number begins with none');
});

test('whoever keeps the stored plans is told once of a procedure, and the records they are given are copies', () => {
  const plans = plansOf(4, planWaypoint(KSEA), planWaypoint(KLAX));
  let told = 0;
  plans.onStoredChange(() => told++);
  plans.setProcedure(4, 'sid', ELMAA5, sid());
  assert.equal(told, 1);
  plans.eraseProcedure(4, 'sid');
  assert.equal(told, 2);
  plans.setProcedure('active', 'sid', ELMAA5, sid());
  assert.equal(told, 2, 'the active plan is not kept');
  assert.equal(plans.setProcedure(4, 'sid', ELMAA5, []), 'no-room');
  assert.equal(told, 2, 'a refusal is no change');

  plans.setProcedure(4, 'sid', ELMAA5, sid());
  const given = plans.procedures(4);
  if (given.sid) given.sid.transition = 'XXX';
  delete given.sid;
  assert.deepEqual(plans.procedures(4), { sid: ELMAA5 });
});

// ----------------------------------------------------- kept in the file

/** A unit's stored plans, kept and read back, as the next run of the unit would have them. */
function kept(plans: FlightPlans): { plans: FlightPlans; problems: string[]; document: ReturnType<typeof plansDocument> } {
  const document = plansDocument(plans);
  const read = readPlansDocument(JSON.parse(JSON.stringify(document)));
  return { plans: new FlightPlans(read.plans, read.procedures), problems: read.problems, document };
}

test('the procedures of a stored plan are kept with it and come back the same', () => {
  const plans = plansOf(4, planWaypoint(KSEA), planWaypoint(KORD), planWaypoint(KEWK));
  plans.setProcedure(4, 'sid', ELMAA5, sid());
  plans.setProcedure(4, 'approach', NDB35, approach());
  plans.insert(7, 0, planWaypoint(KLAX));
  plans.setProcedure('active', 'sid', ELMAA5, sid());

  const back = kept(plans);
  assert.deepEqual(back.problems, []);
  assert.equal(back.document.version, 3);
  assert.equal(marked(back.plans, 4), marked(plans, 4));
  assert.deepEqual(back.plans.procedures(4), { sid: ELMAA5, approach: NDB35 });
  assert.deepEqual(plansDocument(back.plans), back.document, 'and kept again it is the same document');

  const four = back.document.plans.find((plan) => plan.number === 4);
  assert.deepEqual(four?.procedures, { sid: ELMAA5, approach: NDB35 });
  assert.deepEqual(four?.waypoints[0], { ident: 'RW16L', kind: 'runway', lat: plans.waypoints(4)[0]?.position.lat, lon: plans.waypoints(4)[0]?.position.lon, airport: 'KSEA', procedure: 'sid' });
  assert.equal(four?.waypoints.at(-1)?.missed, true);
  assert.equal(four?.waypoints.at(-1)?.role, 'HP');
  assert.equal(four?.waypoints.at(-2)?.role, 'MAP');
  const seven = back.document.plans.find((plan) => plan.number === 7);
  assert.equal(seven !== undefined && 'procedures' in seven, false, 'a plan with no procedure says nothing of any');
  assert.deepEqual(back.plans.procedures('active'), {}, 'the active plan is not in the document');
});

test('a procedure that cannot be right is forgotten when the file is read, and its waypoints are kept', () => {
  const plans = plansOf(4, planWaypoint(KSEA), planWaypoint(KORD), planWaypoint(KEWK));
  plans.setProcedure(4, 'sid', ELMAA5, sid());
  plans.setProcedure(4, 'approach', NDB35, approach());
  const good = (): { format: string; version: number; plans: { number: number; waypoints: Record<string, unknown>[]; procedures?: Record<string, unknown> }[] } => JSON.parse(JSON.stringify(plansDocument(plans)));
  const read = (change: (plan: { waypoints: Record<string, unknown>[]; procedures?: Record<string, unknown> }) => void): { marks: string; records: string[]; problems: string[] } => {
    const document = good();
    const plan = document.plans[0];
    assert.ok(plan);
    change(plan);
    const result = readPlansDocument(document);
    const made = new FlightPlans(result.plans, result.procedures);
    // What is handed on is already what a unit makes of it: no mark and no record that the unit would drop.
    assert.equal((result.plans.get(4) ?? []).map(markOf).join(' '), marked(made, 4));
    assert.deepEqual(result.procedures.get(4) ?? {}, made.procedures(4));
    return { marks: marked(made, 4), records: Object.keys(made.procedures(4)), problems: result.problems };
  };
  const whole = marked(plans, 4);
  const plainSid = whole.replaceAll(':sid', '');
  const plainApproach = 'RW16L:sid ELMAA:sid HQM:sid KORD WAIVE CANB CANB CANB RW35 CANB';
  assert.deepEqual(read(() => {}), { marks: whole, records: ['sid', 'approach'], problems: [] });

  // A record that says something impossible, in each of its parts.
  const wrong: [string, unknown][] = [
    ['airport', 'toolongname'], ['airport', 7], ['ident', ''], ['ident', 'elmaa5'], ['ident', 'SEVENCH'], ['name', null], ['name', 'A NAME TOO LONG'],
    ['transition', 5], ['transition', 'NOT A NAME'], ['transition', 'SEVENCH'], ['runway', ''], ['runway', {}], ['runway', 'RW16LXX'],
  ];
  for (const [key, value] of wrong) {
    const result = read((plan) => {
      (plan.procedures?.['sid'] as Record<string, unknown>)[key] = value;
    });
    assert.deepEqual(result.problems, ['flight plan 4: its departure cannot be right and is forgotten; its waypoints are kept'], `${key} = ${JSON.stringify(value)}`);
    assert.equal(result.marks, plainSid, 'the waypoints stay, as plain ones, and the approach is untouched');
    assert.deepEqual(result.records, ['approach']);
  }
  for (const record of [null, 'ELMAA5', [], 12]) {
    assert.deepEqual(read((plan) => void (plan.procedures = { ...plan.procedures, approach: record })).problems, ['flight plan 4: its approach cannot be right and is forgotten; its waypoints are kept']);
  }

  // Waypoints marked for a procedure that the plan names none of.
  const unnamed = read((plan) => void delete plan.procedures?.['approach']);
  assert.deepEqual(unnamed.problems, ['flight plan 4: waypoints are marked as its approach, and it names none; they are kept as plain waypoints']);
  assert.equal(unnamed.marks, plainApproach);
  // What is said of the procedures is no list of them.
  const noList = read((plan) => void (plan.procedures = 'none' as unknown as Record<string, unknown>));
  assert.equal(noList.problems[0], 'flight plan 4: what it says of its procedures cannot be read, and they are forgotten');
  assert.deepEqual(noList.records, []);
  assert.equal(noList.marks, 'RW16L ELMAA HQM KORD WAIVE CANB CANB CANB RW35 CANB');

  // The waypoints of a procedure are not together: one in the middle has lost its mark.
  const split = read((plan) => void delete plan.waypoints[1]?.['procedure']);
  assert.deepEqual(split.problems, ['flight plan 4: the waypoints of its departure are not together, and it is forgotten; the waypoints are kept']);
  assert.equal(split.marks, plainSid);
  // A record with no waypoint of its own in the plan.
  const empty = read((plan) => {
    for (const waypoint of plan.waypoints) if (waypoint['procedure'] === 'sid') delete waypoint['procedure'];
  });
  assert.deepEqual(empty.problems, ['flight plan 4: the waypoints of its departure are not together, and it is forgotten; the waypoints are kept']);

  // What a waypoint says of a procedure, where it cannot be right, is left out and the waypoint kept.
  const odd = read((plan) => {
    const last = plan.waypoints.at(-1);
    if (last) Object.assign(last, { role: 'XYZ', missed: 'yes' });
    const first = plan.waypoints[0];
    if (first) Object.assign(first, { role: 'MAP', missed: true });
  });
  assert.deepEqual(odd.problems, []);
  assert.equal(odd.marks, 'RW16L:sid ELMAA:sid HQM:sid KORD IAF.WAIVE:approach CANB:approach PT.CANB:approach CANB:approach MAP.RW35:approach CANB:approach', 'a tag and a fence are an approach\'s alone');
});

test('a plan that is left out of what was read takes its procedures with it', () => {
  const pilot = (n: number): Record<string, unknown> => ({ ident: `P${n}`, kind: 'pilot', lat: 1, lon: 1 });
  const plans: unknown[] = [];
  // Twenty plans of fifty waypoints of the pilot's own are one more than the unit holds, so the twentieth is left out.
  for (let number = 1; number <= 20; number++) {
    const waypoints = Array.from({ length: 50 }, (_, i) => pilot((number - 1) * 50 + i));
    for (const waypoint of waypoints.slice(0, 2)) waypoint['procedure'] = 'sid';
    plans.push({ number, waypoints, procedures: { sid: ELMAA5 } });
  }
  const read = readPlansDocument({ format: PLANS_FORMAT, version: 2, plans });
  assert.deepEqual(read.problems, ["flight plan 20 is left out: with it there would be more than 999 waypoints of the pilot's own"]);
  assert.deepEqual([...read.plans.keys()], Array.from({ length: 19 }, (_, i) => i + 1));
  assert.deepEqual([...read.procedures.keys()], [...read.plans.keys()], 'no record of a plan that is not there');
  assert.deepEqual(read.procedures.get(19), { sid: ELMAA5 });
});

test('plans handed to a unit are made to agree: a record and its waypoints, or neither', () => {
  const marks = (waypoints: PlanWaypoint[], records: Record<string, ProcedureRecord>): string => {
    const plans = new FlightPlans(new Map([[1, waypoints]]), new Map([[1, records]]));
    return `${marked(plans, 1)} / ${Object.keys(plans.procedures(1)).join(',')}`;
  };
  const a = (more: Partial<PlanWaypoint> = {}): PlanWaypoint => ({ ...own('A'), ...more });
  assert.equal(marks([a({ procedure: 'sid' }), a({ procedure: 'sid' }), a()], { sid: ELMAA5 }), 'A:sid A:sid A / sid');
  assert.equal(marks([a({ procedure: 'sid' }), a()], {}), 'A A / ', 'marks with no record');
  assert.equal(marks([a(), a()], { sid: ELMAA5 }), 'A A / ', 'a record with no marks');
  assert.equal(marks([a({ procedure: 'sid' }), a(), a({ procedure: 'sid' })], { sid: ELMAA5 }), 'A A A / ', 'a run in two pieces');
  assert.equal(marks([a({ procedure: 'star', role: 'MAP', missed: true })], { star: MOOR3 }), 'A:star / star', 'tags and fences are for approaches');
  assert.equal(marks([a({ role: 'MAP', missed: true })], {}), 'A / ');
  assert.equal(marks([a({ procedure: 'approach', role: 'MAP' }), a({ procedure: 'approach', missed: true })], { approach: NDB35 }), 'MAP.A:approach +A:approach / approach');
  assert.equal(new FlightPlans(new Map([[1, [a()]]]), new Map([[2, { sid: ELMAA5 }]])).procedures(2).sid, undefined, 'a record for a plan that is not there');
  assert.equal(PLANS_FORMAT, 'uns-xls-flight-plans');
});
