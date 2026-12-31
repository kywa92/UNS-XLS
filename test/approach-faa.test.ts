/**
 * The real approaches of the United States, as the unit takes them from the FAA's file: that
 * the way between their waypoints is one that can be flown, for every one of them, and that the unit flies a number of each kind.
 *
 * The file is not in the repository. Where it is missing these tests are skipped, as those of navdb-faa.test.ts are. No approach
 * is named here, because the data changes every cycle.
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';

import type { PlanWaypoint } from '../src/core/fpl/plans.ts';
import type { ProcedureOption } from '../src/core/fpl/procedures.ts';
import { planProcedure, procedureOptions, procedureWaypoints } from '../src/core/fpl/procedures.ts';
import { wayTo } from '../src/core/fpl/shapes.ts';
import { advance, turnAngle, wrap360 } from '../src/core/geo/course.ts';
import { arcSweepDeg, endCourse, pathLengthNm, pathState, startCourse } from '../src/core/geo/path.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import { turnShape } from '../src/core/guidance/procedure-turn.ts';
import { DEFAULT_TURN_PROFILE } from '../src/core/guidance/turn.ts';
import { CALM } from '../src/core/guidance/wind.ts';
import type { NavSource } from '../src/core/navdb/types.ts';
import { variationEast } from '../src/core/sim/types.ts';
import { NavDatabase } from '../src/host/navdb/database.ts';
import { importArinc424 } from '../src/host/navdb/import-arinc424.ts';
import { flyApproach, onApproach } from './support/approach.ts';
import { cachedNav } from './support/cached-nav.ts';

const CIFP = path.resolve(import.meta.dirname, '..', 'data', 'dev-navdata', 'faa-cifp', 'FAACIFP18');
const present = existsSync(CIFP);
const skip = present ? false : 'the development data is not on this computer (node tools/dev-navdata.mjs)';

let folder = '';
let db: NavDatabase;

interface Offered {
  airport: string;
  option: ProcedureOption;
  waypoints: PlanWaypoint[];
}
/** Every approach that is offered with something other than straight legs before its missed approach point. */
const shaped: Offered[] = [];
let offered = 0;
/** Found by looking at every approach that is offered: where the way turns back with nothing published there, and what it leaves out that lies beside it. */
const turnsBack: string[] = [];
const cutOff: string[] = [];
let leftOut = 0;

/** The way of the plan before the missed approach point, leg by leg. A procedure turn and a hold turn the aircraft round, and are published. */
function lookAt(nav: NavSource, one: Offered): void {
  const waypoints = one.waypoints.filter(({ missed }) => !missed);
  waypoints.forEach((waypoint, index) => {
    const [before, onward] = [waypoints[index - 1], waypoints[index + 1]];
    if (before === undefined || onward === undefined || waypoint.procedureTurn !== undefined || waypoint.hold !== undefined || before.procedureTurn !== undefined || waypoint.unnamed) return;
    const [arriving, leaving] = [endCourse(wayTo(before, waypoint)), startCourse(wayTo(waypoint, onward))];
    if (arriving !== null && leaving !== null && Math.abs(turnAngle(arriving, leaving)) > 130) turnsBack.push(`${named(one)}: ${turnAngle(arriving, leaving).toFixed(0)} degrees at ${waypoint.ident}`);
  });
  // Behind the final approach fix the plan lists no step. Each that it leaves out has to lie on the way that is flown.
  const fix = waypoints.findLastIndex(({ role }) => role === 'FAF');
  if (fix < 0) return;
  const listed = waypoints.slice(fix);
  const legs = (nav.procedure(one.airport, 'approach', one.option.ident)?.parts ?? []).filter(({ routeType }) => routeType !== 'A').flatMap((part) => part.legs);
  const [from, to] = [legs.findLastIndex((leg) => leg.fix?.ident === listed[0]?.ident && leg.description.charAt(3) === 'F'), legs.findIndex((leg) => leg.description.charAt(3) === 'M')];
  for (const leg of from < 0 || to < 0 ? [] : legs.slice(from + 1, to)) {
    const place = leg.fix?.position;
    if (!place || listed.some(({ ident }) => ident === leg.fix?.ident)) continue;
    leftOut += 1;
    const beside = Math.min(...listed.slice(1).map((waypoint, index) => Math.abs(pathState(wayTo(listed[index] ?? waypoint, waypoint), place).crossTrackNm ?? Number.POSITIVE_INFINITY)));
    if (beside > 0.1) cutOff.push(`${named(one)}: ${leg.fix?.ident} lies ${beside.toFixed(2)} NM beside the way`);
  }
}

before(async () => {
  if (!present) return;
  folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-approaches-'));
  const database = path.join(folder, 'faa.sqlite');
  await importArinc424({ file: CIFP, database });
  db = NavDatabase.open(database);
  const file = new DatabaseSync(database, { readOnly: true });
  const airports = file.prepare("select distinct airport from procedure where kind = 'approach' order by airport").all().map((row) => String(row['airport']));
  file.close();
  const nav = cachedNav(db);
  for (const airport of airports) {
    nav.forget();
    for (const option of procedureOptions(nav, airport, 'approach')) {
      const own = procedureWaypoints(nav, airport, option);
      if (own === null) continue;
      offered += 1;
      const { waypoints } = planProcedure(nav, airport, option, own);
      lookAt(nav, { airport, option, waypoints });
      const flown = waypoints.filter((waypoint) => !waypoint.missed);
      if (flown.some(({ arc, procedureTurn, hold, courseTrue }) => arc !== undefined || procedureTurn !== undefined || hold !== undefined || courseTrue !== undefined)) shaped.push({ airport, option, waypoints });
    }
  }
});
after(async () => {
  if (!present) return;
  db.close();
  await rm(folder, { recursive: true, force: true });
});

const named = ({ airport, option }: Offered): string => `${airport} ${option.name} by ${option.transition ?? '-'} to ${option.runway ?? '-'}`;

test('Found by review: no approach turns back where nothing is published for it, and none leaves out what lies beside its final approach', { skip }, (t) => {
  t.diagnostic(`${leftOut} steps behind the final approach fix are not listed`);
  assert.deepEqual(turnsBack, []);
  assert.deepEqual(cutOff, []);
  assert.ok(leftOut > 5000, 'there is enough to look at');
});

test('every arc, turn and pattern of the approaches offered can be flown as it is', { skip }, (t) => {
  const count = { dme: 0, rf: 0, turns: 0, holds: 0, waiting: 0, courses: 0, missed: 0 };
  const tight: string[] = [];
  let [smallest, longest, sharpest] = [Number.POSITIVE_INFINITY, 0, 0];
  for (const one of shaped) {
    const what = named(one);
    one.waypoints.forEach((waypoint, index) => {
      const last = one.waypoints[index - 1];
      if (waypoint.arc !== undefined) {
        assert.ok(last !== undefined && !waypoint.missed, `${what}: an arc begins at a waypoint that the plan has`);
        const { arc } = waypoint;
        const way = wayTo(last, waypoint);
        assert.ok(way.kind === 'arc');
        count[arc.dme ? 'dme' : 'rf'] += 1;
        // Both of its ends lie on it. (Two of the four hundred lie a fifth of a mile beside it, and no other more than a tenth.)
        for (const end of [last.position, waypoint.position]) assert.ok(Math.abs(distanceNm(arc.center, end) - arc.radiusNm) < 0.25, `${what}: ${waypoint.ident} is ${distanceNm(arc.center, end).toFixed(2)} NM from the middle of an arc of ${arc.radiusNm.toFixed(2)}`);
        smallest = Math.min(smallest, arc.radiusNm);
        longest = Math.max(longest, arcSweepDeg(way));
        assert.ok(pathLengthNm(way) > 0.1 && arcSweepDeg(way) < 270, `${what}: ${arcSweepDeg(way).toFixed(0)} degrees round to ${waypoint.ident}`);
        // Onto an arc with a centre of its own the aircraft comes in its direction. Onto a DME arc it turns, by about a right angle at the most.
        if (!arc.dme) {
          const before = one.waypoints[index - 2];
          const arriving = before === undefined ? null : endCourse(wayTo(before, last));
          if (arriving !== null) sharpest = Math.max(sharpest, Math.abs(turnAngle(arriving, startCourse(way) ?? arriving)));
        }
      }
      if (waypoint.courseTrue !== undefined) count.courses += 1;
      // Found on this data: a waypoint that a leg does not lead towards is behind the aircraft from the first, and would be skipped.
      if (last !== undefined && !waypoint.missed && last.procedureTurn === undefined && distanceNm(last.position, waypoint.position) > 0.1) {
        const { alongToGoNm } = pathState(wayTo(last, waypoint), last.position);
        assert.ok(alongToGoNm > 0, `${what}: ${waypoint.ident} lies behind ${last.ident}, by ${(-alongToGoNm).toFixed(1)} NM`);
      }
      if (waypoint.hold !== undefined) {
        if (waypoint.missed) count.missed += 1;
        else if (waypoint.hold.exit === 'AUTO') count.holds += 1;
        else count.waiting += 1;
        assert.ok(!waypoint.missed || waypoint.hold.exit === 'MANUAL', `${what}: the hold at ${waypoint.ident} ends by itself`);
      }
      if (waypoint.procedureTurn !== undefined) {
        const onto = one.waypoints[index + 1];
        assert.ok(onto !== undefined, `${what}: a procedure turn leads somewhere`);
        count.turns += 1;
        // At 150 knots in still air: inside the distance that it is limited to.
        const shape = turnShape(waypoint.position, waypoint.procedureTurn, onto.position, { tasKt: 150, wind: CALM }, DEFAULT_TURN_PROFILE);
        if (shape.tooFast) tight.push(what);
        // Back over the waypoint that it began at, or one that is on the way in from there: the course back leads there.
        assert.ok(Math.abs(turnAngle(waypoint.procedureTurn.inboundTrue, waypoint.procedureTurn.asideTrue)) > 90, `${what}: aside is away from the course back`);
      }
    });
  }
  t.diagnostic(`${offered} approaches offered, ${shaped.length} of them with more than straight legs: ${count.dme} DME arcs, ${count.rf} arcs round a centre of their own, ${count.turns} procedure turns, ${count.holds} patterns in the place of one, ${count.waiting} that are held in until the pilot says otherwise and ${count.missed} at the end of a missed approach, ${count.courses} courses that are intercepted`);
  t.diagnostic(`the smallest arc has ${smallest.toFixed(1)} NM, the longest goes ${longest.toFixed(0)} degrees round, and the most that one with a centre of its own is turned onto is ${sharpest.toFixed(1)} degrees; procedure turns too tight for 150 knots: ${tight.join('; ') || 'none'}`);
  assert.ok(count.dme > 300 && count.turns > 200 && count.holds > 2000 && count.rf > 2, 'there is enough to look at');
  assert.ok(tight.length <= count.turns * 0.02, `${tight.length} procedure turns do not fit their limit`);
});

test('a number of each kind is flown, in wind from every side: each to its missed approach point, on its final approach course', { skip }, (t) => {
  /** So many of a kind, from all over the list. */
  const some = (which: (waypoint: PlanWaypoint) => boolean, most: number): Offered[] => {
    const all = shaped.filter((one) => one.waypoints.some((waypoint) => !waypoint.missed && which(waypoint)));
    return Array.from({ length: Math.min(most, all.length) }, (_, index) => all[Math.floor((index * all.length) / Math.min(most, all.length))]).filter((one) => one !== undefined);
  };
  const kinds: Array<[string, Offered[]]> = [
    ['DME arcs', some((waypoint) => waypoint.arc?.dme === true, 10)],
    ['arcs round a centre of their own', some((waypoint) => waypoint.arc !== undefined && !waypoint.arc.dme, 6)],
    ['procedure turns', some((waypoint) => waypoint.procedureTurn !== undefined, 10)],
    ['patterns in the place of a turn', some((waypoint) => waypoint.hold?.exit === 'AUTO', 10)],
    ['courses that are intercepted', some((waypoint) => waypoint.courseTrue !== undefined, 6)],
  ];
  let number = 0;
  for (const [kind, list] of kinds) {
    let [worstEnd, worstFinal] = [0, 0];
    for (const one of list) {
      number += 1;
      const [first, second] = one.waypoints;
      assert.ok(first !== undefined && second !== undefined);
      const course = first.procedureTurn?.inboundTrue ?? first.hold?.inboundTrue ?? startCourse(wayTo(first, second)) ?? 0;
      // From behind the first waypoint, or from 60 degrees to either side of there; forty knots of wind, each time from another side.
      const from = wrap360(course + 180 + [0, 60, -60][number % 3]!);
      const windFromTrue = (number * 77) % 360;
      const flown = flyApproach({ nav: db, airport: one.airport, name: one.option.name, transition: one.option.transition, runway: one.option.runway, tasKt: 140, windFromTrue, windKt: 25, from });
      const what = `${named(one)}, from ${from.toFixed(0)}, wind ${windFromTrue}: ${flown.stretches.map((stretch) => stretch.what).join(', ')}`;
      assert.ok(flown.arrived, what);
      assert.ok(flown.besideNm < 0.05, `${what}: ${flown.besideNm.toFixed(3)} NM beside the course at the end`);
      worstEnd = Math.max(worstEnd, flown.besideNm);
      worstFinal = Math.max(worstFinal, flown.onApproachScaleNm);
      // In a turn, in a pattern and before a course that it has to intercept, the aircraft is on its way to where it has to be for a good part of the time. On everything else it is there.
      const intercepted = one.waypoints.filter((waypoint) => waypoint.courseTrue !== undefined).map((waypoint) => `>${waypoint.ident}`);
      for (const stretch of flown.stretches) {
        if (/procedure-turn|hold/.test(stretch.what) || intercepted.some((to) => stretch.what.endsWith(to))) continue;
        assert.ok(stretch.settledNm < 0.1, `${what}: ${stretch.settledNm.toFixed(3)} NM off on ${stretch.what}`);
      }
      assert.deepEqual(flown.phases.at(-1), 'active', what);
      assert.equal(flown.cdu.system.coupling.disengaged, null, what);
    }
    t.diagnostic(`${kind}: ${list.length} flown, at worst ${worstEnd.toFixed(3)} NM beside the course at the missed approach point, and ${worstFinal.toFixed(3)} NM on the approach scale`);
  }
  assert.ok(number > 30, `${number} flights`);
});

test('the final approach course of a number of them is joined from a radar vector, from either side and in wind from every side, and flown to the missed approach point', { skip }, (t) => {
  // Those whose way to the final approach fix is a straight one, or comes back out of a turn: an arc is joined as one, and has its own test.
  const list = Array.from({ length: 48 }, (_, index) => shaped[Math.floor((index * shaped.length) / 48)]).filter((one) => one !== undefined);
  let [flights, courses, worstAtFix, worstAtEnd] = [0, 0, 0, 0];
  for (const [number, one] of list.entries()) {
    const windFromTrue = (number * 77) % 360;
    const { cdu, model, flight, waypoints } = onApproach({ nav: db, airport: one.airport, name: one.option.name, transition: one.option.transition, runway: one.option.runway, tasKt: 140, windFromTrue, windKt: 25, from: 0 });
    const { system } = cdu;
    const { tracker } = system;
    const fix = waypoints.findLastIndex(({ role, missed }) => role === 'FAF' && !missed);
    const into = fix < 0 ? null : tracker.legInto(fix);
    const at = waypoints[fix]?.position;
    if (into === null || at === undefined || into.path.kind === 'arc') continue;
    const what = `${named(one)}, wind ${windFromTrue}`;
    const course = endCourse(into.path) ?? assert.fail(what);
    // Eight miles before the fix and four to the side, on a heading that comes to the course at forty degrees.
    const side = number % 2 === 0 ? 1 : -1;
    const heading = wrap360(course - side * 40);
    const headingMag = Math.round(wrap360(heading - variationEast(system.sim.ownship ?? assert.fail(what)))) % 360;
    // It is on its heading by then, as after the vectors before.
    system.flyHeading({ headingMag, turn: null, mode: 'select' });
    flight.fly(90);
    model.position = advance(advance(at, course + 180, 8), wrap360(course + side * 90), 4);
    flight.fly(1);
    const back = into.from.procedureTurn;
    if (into.turnsBack && back !== undefined) {
      system.flyCourse(fix, back.inboundTrue, back.variation);
      courses += 1;
    } else assert.equal(system.flyInto(fix), true, what);
    system.flyHeading({ headingMag, turn: null, mode: 'intercept' });
    flight.fly(20);
    assert.deepEqual(system.listMessages().filter(({ id }) => id === 'INTERCEPT').map(({ text }) => text), [], what);
    assert.ok(flight.flyUntil(() => tracker.vector === null, 400), `${what}: never met`);
    const beside = (): number => Math.abs(tracker.state(system.position ?? at)?.crossTrackNm ?? Number.NaN);
    let atFix = Number.NaN;
    const phases = new Set<string>();
    const arrived = flight.flyUntil(() => {
      phases.add(String(system.approach));
      if (tracker.leg?.toIndex === fix && distanceNm(system.position ?? at, at) < 0.6) atFix = beside();
      return tracker.leg?.to.role === 'MAP' && (tracker.state(system.position ?? at)?.alongToGoNm ?? 1) < 0.05;
    }, 1500);
    assert.ok(arrived, `${what}: at ${String(tracker.leg?.to.ident)}`);
    assert.ok(atFix < 0.1 || Number.isNaN(atFix), `${what}: ${atFix.toFixed(3)} NM beside the course at the final approach fix`);
    assert.ok(beside() < 0.06, `${what}: ${beside().toFixed(3)} NM beside the course at the end`);
    assert.ok(phases.has('active') && !phases.has('null'), `${what}: ${[...phases].join()}`);
    assert.equal(system.coupling.disengaged, null, what);
    if (!Number.isNaN(atFix)) worstAtFix = Math.max(worstAtFix, atFix);
    worstAtEnd = Math.max(worstAtEnd, beside());
    flights += 1;
  }
  t.diagnostic(`${flights} vectors flown, ${courses} of them to the course of a procedure turn; at worst ${worstAtFix.toFixed(3)} NM beside the course at the final approach fix, and ${worstAtEnd.toFixed(3)} NM at the end`);
  assert.ok(flights >= 30, `${flights} flights`);
});
