/**
 * How a waypoint of a procedure is come to, and what is flown at it: from the legs of the navigation data into the flight plan
 * (src/core/fpl/procedures.ts, shapes.ts), what becomes of it there, and into the file of stored plans and back.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { planLegs } from '../src/core/fpl/legs.ts';
import { plansDocument, readPlansDocument } from '../src/core/fpl/plans-file.ts';
import type { PlanWaypoint } from '../src/core/fpl/plans.ts';
import { FlightPlans, planWaypoint } from '../src/core/fpl/plans.ts';
import { planProcedure, procedureWaypoints } from '../src/core/fpl/procedures.ts';
import type { HoldingPattern } from '../src/core/fpl/shapes.ts';
import { PROCEDURE_TURN_NM, publishedCourse, wayLengthNm, wayTo } from '../src/core/fpl/shapes.ts';
import { advance, bearingTrue, turnAngle, wrap360 } from '../src/core/geo/course.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import type { Procedure, ProcedureLeg } from '../src/core/navdb/routes.ts';
import type { WaypointRecord } from '../src/core/navdb/types.ts';
import { MemoryNavSource } from '../src/core/navdb/types.ts';
import { approachNav, ARCC3, BASE12, BENT30, D259J, DECLINATION, DILLY, DRK, FAF30, HOLD12, HOLDD, KPRC, MA11RC, RNAV30, VECTR, VOR12 } from './fixtures/approach.ts';
import { leg, part, procedure } from './fixtures/procedures.ts';
import { choice } from './support/approach.ts';
import { fix } from './support/corner.ts';

const nav = approachNav();

function near(actual: number | undefined, expected: number, tolerance: number, message: string): void {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= tolerance, `${message}: ${actual} is not within ${tolerance} of ${expected}`);
}

function waypointsOf(name: string, transition: string): PlanWaypoint[] {
  return procedureWaypoints(nav, 'KPRC', choice(nav, 'KPRC', name, transition)) ?? assert.fail('the approach is not given');
}
/** `IAF D259J, ARC DILLY(arc), FAF DRK`: each waypoint with its tag and what of a shape it has. */
function shaped(waypoints: readonly PlanWaypoint[]): string {
  return waypoints
    .map(({ ident, role, missed, arc, courseTrue, procedureTurn, hold, overfly }) => {
      const shapes = [arc && `arc ${arc.turn}`, courseTrue !== undefined && 'course', procedureTurn && `turn ${procedureTurn.turn}`, hold && `hold ${hold.turn} ${hold.exit}`, overfly && 'over'].filter(Boolean);
      return `${missed ? '| ' : ''}${role ? `${role} ` : ''}${ident}${shapes.length > 0 ? `(${shapes.join(', ')})` : ''}`;
    })
    .join(', ');
}

// ------------------------------------------------------------------ from the data

test('the VOR approach: round the arc from either side, or with the procedure turn', () => {
  assert.equal(shaped(waypointsOf('VOR', 'D259J')), 'IAF D259J, ARC DILLY(arc R), FAF DRK, MAP MA11RC(over), | HP MA12RC(hold L MANUAL)');
  assert.equal(shaped(waypointsOf('VOR', 'D349J')), 'IAF D349J, ARC DILLY(arc L), FAF DRK, MAP MA11RC(over), | HP MA12RC(hold L MANUAL)');
  // The data begins the final part of the approach at DILLY, ten miles out. The aircraft comes out of the turn inside that, and it is not listed.
  assert.equal(shaped(waypointsOf('VOR', 'DRK')), 'PT DRK(turn L), FAF DRK, MAP MA11RC(over), | HP MA12RC(hold L MANUAL)');

  const { arc } = waypointsOf('VOR', 'D259J')[1] ?? {};
  assert.deepEqual([arc?.turn, arc?.dme], ['R', true]);
  near(arc?.radiusNm, 10, 0.001, 'ten miles');
  near(distanceNm(arc?.center ?? D259J.position, DRK.position), 0, 1e-9, 'round the VOR');

  // Out on 305, aside on 350, back on 125, by the radials of the VOR, which are set 14 degrees from true.
  const turn = waypointsOf('VOR', 'DRK')[0]?.procedureTurn;
  near(turn?.inboundTrue, 139, 1e-9, 'inbound');
  near(turn?.asideTrue, 4, 1e-9, 'aside');
  assert.deepEqual([turn?.turn, turn?.withinNm, turn?.variation], ['L', 10, 14]);
  assert.equal(publishedCourse(turn?.asideTrue ?? 0, turn?.variation ?? 0), 350, 'and what a page shows of it is the number on the chart');
});

test('an RNAV approach: arcs round centres of their own, a hold that is left by itself, a course that is intercepted', () => {
  assert.equal(shaped(waypointsOf('RNAV A', 'WESTT')), 'IAF WESTT, ARCBB, ARC ARCCC(arc L), ARC ARCDD(arc R), FAF FAFIX, MAP RW30(over), | HP DRK(hold R MANUAL)');
  assert.equal(shaped(waypointsOf('RNAV', 'HOLDD')), 'HP HOLDD(hold R AUTO), FAF FAFIX, MAP RW30(over), | HP DRK(hold R MANUAL)');
  assert.equal(shaped(waypointsOf('RNAV', 'VECTR')), 'IAF VECTR, D120D, FCF HOLDD(course), FAF FAFIX, MAP RW30(over), | HP DRK(hold R MANUAL)');
  const [first] = waypointsOf('RNAV', 'HOLDD');
  assert.deepEqual(first?.hold, { inboundTrue: 311, variation: 11, turn: 'R', minutes: null, distanceNm: 4, exit: 'AUTO', pilot: false }, 'by the variation of the airport, since there is no VOR in it');
  const missed = waypointsOf('RNAV', 'HOLDD').at(-1);
  assert.deepEqual([missed?.hold?.minutes, missed?.hold?.distanceNm, missed?.hold?.inboundTrue], [1, null, 316], 'a minute, and here too: an RNAV approach flies no radial of the VOR it holds at');
  assert.equal(waypointsOf('VOR', 'DRK').at(-1)?.hold?.inboundTrue, 136, 'a hold at a fix is by the airport\'s variation where the data names no station');
  const { arc } = waypointsOf('RNAV A', 'WESTT')[3] ?? {};
  assert.deepEqual([arc?.turn, arc?.dme], ['R', undefined]);
  near(arc?.radiusNm, 2.5, 0.001, 'two and a half miles');
});

test('Found by review: behind a hold in the place of a procedure turn the way goes in, and not out again to where the data begins the final part', () => {
  const source = approachNav([HOLD12]);
  const given = procedureWaypoints(source, 'KPRC', choice(source, 'KPRC', 'VOR Z', 'DRK')) ?? [];
  // One waypoint, that is both the hold's and the final approach fix. DILLY and MIDWY lie farther out. And the missed approach has its own hold there.
  assert.equal(shaped(given), 'FAF DRK(hold R AUTO), MAP MA11RC(over), | HP DRK(hold R MANUAL)');
  near(given[0]?.hold?.inboundTrue, 125 + DECLINATION, 1e-9, 'inbound');
  near(given[2]?.hold?.inboundTrue, 305 + DECLINATION, 1e-9, 'and the other way round at the end of the missed approach');
  // Without a missed approach point in the data the leg back is still found; and what comes behind a hold farther out is all flown.
  const flat = { ...HOLD12, parts: HOLD12.parts.map((one) => ({ ...one, legs: one.legs.slice(0, 4).map((each) => ({ ...each, description: each.description.replace('M', ' ') })) })) };
  const other = approachNav([flat]);
  assert.equal(shaped(procedureWaypoints(other, 'KPRC', choice(other, 'KPRC', 'VOR Z', 'DRK')) ?? []), 'FAF DRK(hold R AUTO), MA11RC(over)');
  // A missed approach that leads back to the fix of the hold, as many do, is not the way in from it: nothing between the two is
  // left out, also where the final part does not begin at that fix.
  const final = RNAV30.parts.at(-1);
  assert.ok(final !== undefined);
  const back = final.legs.slice(1).map((one) => (one.fix?.ident === 'DRK' ? { ...one, fix: { ident: 'HOLDD', region: 'K2', kind: 'fix' as const, position: HOLDD.position } } : one));
  assert.equal(shaped(changed({ ...RNAV30, parts: [...RNAV30.parts.slice(0, -1), { ...final, legs: back }] }, 'HOLDD', (one) => one, 'RNAV') ?? []), 'HP HOLDD(hold R AUTO), FAF FAFIX, MAP RW30(over), | HP HOLDD(hold R MANUAL)');
});

test('Found by review: an arc between the final approach fix and the runway is kept with both its ends, and nothing else is listed there', () => {
  const source = approachNav([BENT30]);
  const own = (base: Procedure): string => {
    const from = approachNav([base]);
    return shaped(procedureWaypoints(from, 'KPRC', choice(from, 'KPRC', 'RNAV B', null)) ?? []);
  };
  assert.equal(shaped(procedureWaypoints(source, 'KPRC', choice(source, 'KPRC', 'RNAV B', null)) ?? []), 'FAF BENDF, BENDA, ARC BENDB(arc L), MAP RW30(over), | HP DRK(hold R MANUAL)');
  // A step on the way that is no end of an arc is not listed, before it or behind it.
  const [final] = BENT30.parts;
  assert.ok(final !== undefined);
  const step = (after: number): Procedure => ({ ...BENT30, parts: [{ ...final, legs: [...final.legs.slice(0, after), leg('TF', FAF30, 'ES  '), ...final.legs.slice(after)] }] });
  assert.equal(own(step(1)), 'FAF BENDF, BENDA, ARC BENDB(arc L), MAP RW30(over), | HP DRK(hold R MANUAL)');
  assert.equal(own(step(3)), 'FAF BENDF, BENDA, ARC BENDB(arc L), MAP RW30(over), | HP DRK(hold R MANUAL)');
  // An arc that begins at the final approach fix, and one that leads to the runway itself.
  const legs = final.legs.filter((one) => one.fix?.ident !== 'BENDA').map((one) => (one.fix?.ident === 'BENDF' ? { ...one, fix: final.legs[1]?.fix ?? null } : one));
  assert.equal(own({ ...BENT30, parts: [{ ...final, legs }] }), 'FAF BENDA, ARC BENDB(arc L), MAP RW30(over), | HP DRK(hold R MANUAL)');
  assert.equal(own({ ...BENT30, parts: [{ ...final, legs: final.legs.filter((one) => one.fix?.ident !== 'RW30').map((one) => (one.path === 'RF' ? { ...one, description: 'EY M' } : one)) }] }), 'FAF BENDF, BENDA, MAP BENDB(arc L, over), | HP DRK(hold R MANUAL)');
});

test('Found by review: the side of a turn that the data gives goes with the waypoint that the turn leads to', () => {
  const source = approachNav([BASE12]);
  const sides = (from: MemoryNavSource, name: string, transition: string): string[] => (procedureWaypoints(from, 'KPRC', choice(from, 'KPRC', name, transition)) ?? []).map(({ ident, turnOnto }) => `${ident} ${turnOnto ?? '-'}`);
  assert.deepEqual(sides(source, 'VOR Y', 'DRK'), ['DRK -', 'D290I -', 'DRK R', 'MA11RC -', 'MA12RC -']);
  // Onto the way out as well, where the data says it of that; not of an arc, a hold or a procedure turn, which have a side of their own; and not in a missed approach.
  const out = approachNav([{ ...BASE12, parts: BASE12.parts.map((one) => ({ ...one, legs: one.legs.map((each) => (each.path === 'FC' ? { ...each, turn: 'L' as const } : each)) })) }]);
  assert.deepEqual(sides(out, 'VOR Y', 'DRK').slice(0, 3), ['DRK -', 'D290I L', 'DRK R']);
  assert.deepEqual([...sides(nav, 'VOR', 'D259J'), ...sides(nav, 'VOR', 'DRK'), ...sides(nav, 'RNAV A', 'WESTT')].filter((side) => !side.endsWith('-')), []);
  // It is kept in a stored plan, goes into the file and comes back; and a side that is none makes the approach another.
  const option = choice(source, 'KPRC', 'VOR Y', 'DRK');
  const made = planProcedure(source, 'KPRC', option, procedureWaypoints(source, 'KPRC', option) ?? []);
  const plans = new FlightPlans();
  plans.setProcedure(3, 'approach', made.record, made.waypoints);
  const document = JSON.parse(JSON.stringify(plansDocument(plans))) as { plans: Array<{ waypoints: Array<Record<string, unknown>> }> };
  const read = readPlansDocument(document);
  assert.deepEqual([read.problems, read.plans.get(3)?.[2]?.turnOnto], [[], 'R']);
  for (const waypoint of document.plans[0]?.waypoints ?? []) if (waypoint['turn'] !== undefined) waypoint['turn'] = 'round';
  const broken = readPlansDocument(document);
  assert.deepEqual([broken.procedures.get(3)?.approach, broken.plans.get(3)?.[2]?.turnOnto, broken.problems.length], [undefined, undefined, 1]);
  plans.cancelProcedure(3, 'approach');
  assert.equal(plans.waypoints(3)[2]?.turnOnto, undefined, 'it goes with the approach');
});

/** The approach with some of its legs changed, as the waypoints of one way in. */
function changed(base: Procedure, transition: string | null, change: (one: ProcedureLeg) => ProcedureLeg | null, name: string = 'VOR'): PlanWaypoint[] | null {
  const parts = base.parts.map((one) => ({ ...one, legs: one.legs.map(change).filter((kept): kept is ProcedureLeg => kept !== null) }));
  const records = ['KPRC', 'DRK', 'D259J', 'D349J', 'DILLY', 'MA11RC', 'MA12RC', 'FAFIX', 'HOLDD', 'WESTT', 'ARCBB', 'ARCCC', 'ARCDD', 'VECTR'].flatMap((ident) => nav.find(ident, null).slice(0, 1));
  const source = new MemoryNavSource(records, null, null, [], [{ ...base, parts }]);
  return procedureWaypoints(source, 'KPRC', choice(source, 'KPRC', name, transition));
}

test('what the data does not say, and what it says a little differently', () => {
  // No way round: the shorter. No limit: ten miles. No length of a hold: a minute.
  assert.equal(changed(VOR12, 'D259J', (one) => ({ ...one, turn: null }))?.[1]?.arc?.turn, 'R');
  assert.equal(changed(VOR12, 'D349J', (one) => ({ ...one, turn: null }))?.[1]?.arc?.turn, 'L');
  assert.equal(changed(VOR12, 'DRK', (one) => (one.path === 'PI' ? { ...one, distance: null } : one))?.[0]?.procedureTurn?.withinNm, 10);
  assert.equal(changed(VOR12, 'DRK', (one) => (one.path === 'HM' ? { ...one, holdMinutes: null } : one))?.at(-1)?.hold?.minutes, 1);
  // No side of a hold: to the right, as is usual. A hold that is left at an altitude is held until the pilot says so: the unit knows of no altitude.
  assert.deepEqual(changed(VOR12, 'DRK', (one) => (one.path === 'HM' ? { ...one, turn: null } : one))?.at(-1)?.hold?.turn, 'R');
  const [, , , climbing] = changed(VOR12, 'DRK', (one) => (one.path === 'HM' ? { ...one, path: 'HA' } : one)) ?? [];
  assert.deepEqual([climbing?.hold?.exit, climbing?.hold?.turn], ['MANUAL', 'L']);
  // The course to the VOR is by the VOR's declination in an approach that is flown by it, also where the leg names no station.
  near(changed(VOR12, 'DRK', (one) => (one.path === 'CF' && one.fix?.ident === 'DRK' ? { ...one, navaid: null, course: 121 } : one))?.[0]?.procedureTurn?.inboundTrue, 121 + DECLINATION, 1e-9, 'with no station named');
  // Without a course back, or with one that cannot be the turn's, it follows from the leg to the side.
  for (const course of [null, 215]) near(changed(VOR12, 'DRK', (one) => (one.path === 'CF' ? { ...one, course } : one))?.[0]?.procedureTurn?.inboundTrue, 139, 1e-9, `with ${course} for the course back`);
  // A course back that is a few degrees from it is what it is.
  near(changed(VOR12, 'DRK', (one) => (one.path === 'CF' ? { ...one, course: 121 } : one))?.[0]?.procedureTurn?.inboundTrue, 135, 1e-9, 'a turn that is not quite the usual one');
  // Courses from true north are taken as they are.
  near(changed(VOR12, 'DRK', (one) => (one.course === null ? one : { ...one, courseIsTrue: true }))?.[0]?.procedureTurn?.inboundTrue, 125, 1e-9, 'true');

  // An arc is flown at the distance its ends have. A published distance that is far from that is believed, and what is behind it is the data's affair.
  near(changed(VOR12, 'D259J', (one) => (one.path === 'AF' ? { ...one, rho: 10.2 } : one))?.[1]?.arc?.radiusNm, 10, 0.001, 'a tenth or two of rounding');
  near(changed(VOR12, 'D259J', (one) => (one.path === 'AF' ? { ...one, rho: 12 } : one))?.[1]?.arc?.radiusNm, 12, 0.001, 'two miles');
  // Without its middle there is no arc, and without the arc no approach.
  assert.equal(changed(VOR12, 'D259J', (one) => (one.path === 'AF' ? { ...one, navaid: null } : one)), null);
  assert.equal(changed(VOR12, 'D259J', (one) => (one.path === 'AF' && one.navaid ? { ...one, navaid: { ...one.navaid, position: null } } : one)), null);
  assert.equal(changed(VOR12, 'D259J', (one) => (one.path === 'AF' ? { ...one, rho: null } : one)), null);

  // The final part begins at the fix of the turn itself: it is listed twice, once for the turn and once for the way on.
  const atTheFix = changed(VOR12, 'DRK', (one) => (one.path === 'IF' ? { ...one, fix: one.fix && { ...one.fix, ident: 'DRK', kind: 'vor', position: DRK.position } } : one));
  assert.equal(shaped(atTheFix ?? []), 'PT DRK(turn L), FAF DRK, MAP MA11RC(over), | HP MA12RC(hold L MANUAL)');
  // It begins at the final approach fix, and that is not where the turn is: the way back leads there.
  const elsewhere = changed(VOR12, 'DRK', (one) => (one.path === 'IF' ? { ...one, description: 'E  F' } : one.path === 'CF' && one.fix?.ident === 'DRK' ? null : one));
  assert.equal(shaped(elsewhere ?? []), 'PT DRK(turn L), FAF DILLY, MAP MA11RC(over), | HP MA12RC(hold L MANUAL)');
});

test('a base turn: the place where the aircraft turns back is worked out, and named as such places are', () => {
  const by = (base: Procedure, change: (one: ProcedureLeg) => ProcedureLeg = (one) => one): PlanWaypoint[] => {
    const source = approachNav([{ ...base, parts: base.parts.map((one) => ({ ...one, legs: one.legs.map(change) })) }]);
    return procedureWaypoints(source, 'KPRC', choice(source, 'KPRC', 'VOR Y', 'DRK')) ?? assert.fail('the approach is not given');
  };
  const out = (more: Partial<ProcedureLeg>): PlanWaypoint[] => by(BASE12, (one) => (one.path === 'FC' ? { ...one, ...more } : one));
  const plan = by(BASE12);
  assert.equal(shaped(plan), 'IAF DRK, D290I, FAF DRK(course), MAP MA11RC(over), | HP MA12RC(hold L MANUAL)');
  // Nine miles out on the radial, which is the letter I. The course back is the final approach course.
  near(distanceNm(DRK.position, plan[1]?.position ?? DRK.position), 9, 0.001, 'nine miles out');
  near(bearingTrue(DRK.position, plan[1]?.position ?? DRK.position), 290 + DECLINATION, 0.01, 'on the radial');
  near(plan[2]?.courseTrue, 125 + DECLINATION, 1e-9, 'back');
  // It says of itself that the name is the unit's own, also as a plain waypoint and in the file.
  assert.deepEqual(plan.map(({ unnamed }) => unnamed === true), [false, true, false, false, false]);
  // A distance from the station is the same thing where the leg begins at the station.
  assert.deepEqual(out({ path: 'FD' }).map(({ ident }) => ident), plan.map(({ ident }) => ident));
  // The letters go to 26 miles. Farther out it is the station's own name and the miles.
  assert.deepEqual([out({ distance: 0.6 }), out({ distance: 26.2 }), out({ distance: 31 })].map((one) => one[1]?.ident), ['D290A', 'D290Z', 'DRK31']);
  assert.equal(out({ course: 360 })[1]?.ident, 'D360I', 'north is 360');
  assert.equal(out({ course: 4 })[1]?.ident, 'D004I');

  // From a fix that is not the station: out from DILLY, ten miles from it on the radial 305, on a course of 350 until the DME says fourteen.
  const place = { ident: 'DILLY', region: 'K2', kind: 'fix', position: DILLY.position } as const;
  const beyond = out({ path: 'FD', fix: place, course: 350, distance: 14 })[1];
  near(distanceNm(DRK.position, beyond?.position ?? DRK.position), 14, 0.02, 'fourteen miles from the station');
  near(bearingTrue(DILLY.position, beyond?.position ?? DRK.position), 350 + DECLINATION - 360, 0.1, 'on the course from the fix');
  assert.match(beyond?.ident ?? '', /^D3[12]\dN$/, 'named by the radial that it is on');
  // Where the course never comes to that distance, where the data says no course or no distance, there is no such place.
  for (const nothing of [{ path: 'FD', fix: place, course: 215, distance: 5 }, { course: null }, { distance: null }, { distance: 0 }] as Array<Partial<ProcedureLeg>>) assert.ok(!out(nothing).some(({ ident }) => /^D\d\d\d[A-Z]$/.test(ident)), JSON.stringify(nothing));
  // And where it is the next waypoint there is one of them, with the name that the data has for it.
  const met = by({ ...BASE12, parts: [{ ...(BASE12.parts[0] as Procedure['parts'][number]), legs: [...(BASE12.parts[0]?.legs ?? []).map((one) => ({ ...one, course: 305, distance: 9.8 })), { ...leg('CF', DILLY), course: 305 }] }, ...BASE12.parts.slice(1)] });
  assert.equal(shaped(met), 'IAF DRK, DILLY, FAF DRK, MAP MA11RC(over), | HP MA12RC(hold L MANUAL)');
});

test('a heading that leads to a course: the place where the two meet is a waypoint, where there is one between the two', () => {
  const by = (via: number | null, course: number | null = 300, navaid: ProcedureLeg['navaid'] = null): PlanWaypoint[] =>
    changed(RNAV30, 'VECTR', (one) => (one.path === 'VI' ? { ...one, course: via } : one.path === 'CF' ? { ...one, course, navaid } : one), 'RNAV') ?? assert.fail('the approach is not given');
  // VECTR lies nine miles before HOLDD along the course, and five beside it. At 45 degrees the heading meets the course four miles before HOLDD.
  const at45 = by(255);
  near(bearingTrue(VECTR.position, at45[1]?.position ?? VECTR.position), 266, 0.1, 'on the heading, 255 magnetic');
  near(distanceNm(HOLDD.position, at45[1]?.position ?? HOLDD.position), 4, 0.05, 'four miles before the waypoint');
  near(turnAngle(131, bearingTrue(HOLDD.position, at45[1]?.position ?? HOLDD.position)), 0, 0.3, 'on the course to it');
  assert.equal(at45[1]?.ident, 'D120D', 'named by where it lies from the waypoint, by the variation of the airport');
  // At 60 degrees it meets it nearer to VECTR.
  near(distanceNm(HOLDD.position, by(240)[1]?.position ?? HOLDD.position), 9 - 5 / Math.tan(Math.PI / 3), 0.05, 'at 60 degrees');
  // Where a station is named for the course, the place is named from there.
  const station = { ident: 'DRK', region: 'K2', kind: 'vor', position: DRK.position } as const;
  const fromStation = by(255, 297, station)[1];
  assert.match(fromStation?.ident ?? '', /^D1[12]\dV$/, `22 miles out, on its radial 119 or so: ${fromStation?.ident}`);
  // No place: a heading beside the course, away from it, one that meets it only behind the waypoint, and what the data does not say.
  for (const [via, course] of [[300, 300], [345, 300], [120, 300], [285, 300], [null, 300], [255, null]] as const) assert.equal(by(via, course)[1]?.ident, 'HOLDD', `${via} onto ${course}`);
});

test('a course that the aircraft cannot be on before its waypoint is no way there: the leg is straight', () => {
  const to = (courseTrue: number): PlanWaypoint => ({ ...planWaypoint(DRK), courseTrue });
  const from = (bearing: number, nm: number): PlanWaypoint => planWaypoint(fix('FROMM', advance(DRK.position, bearing, nm)));
  // Coming in on 090, from ten miles to the west: along the course, and from up to about 40 degrees beside it.
  for (const beside of [0, 20, 35, -35]) {
    const way = wayTo(from(270 + beside, 10), to(90));
    near(turnAngle(90, bearingTrue(way.start, way.end)), 0, 0.2, `from ${beside} degrees beside it: on the course`);
  }
  // From farther to the side, from abeam, and from the far side of it: straight there. The last of these was taken to be there already, and skipped.
  for (const beside of [50, 90, 135, 180]) {
    const start = from(270 + beside, 10);
    const way = wayTo(start, to(90));
    assert.deepEqual([way.start, way.end], [start.position, DRK.position], `from ${beside} degrees beside it`);
  }
});

test('of a missed approach the last waypoint has its hold, and nothing of how it is come to: the plan does not have what comes before it', () => {
  // On a heading until told otherwise, round an arc or on a course to MA12RC, and into the pattern. (KFXY VOR-A and KGKT VORDME are published so.)
  const missed = (path: 'AF' | 'CF'): PlanWaypoint | undefined =>
    changed(VOR12, 'D259J', (one) => (one.path === 'DF' ? { ...one, path, navaid: { ident: 'DRK', region: 'K2', kind: 'vor', position: DRK.position }, turn: 'L', rho: 14, theta: 125, course: 100 } : one))?.at(-1);
  for (const path of ['AF', 'CF'] as const) {
    const last = missed(path);
    assert.deepEqual([last?.ident, last?.missed, last?.arc, last?.courseTrue, last?.hold?.turn], ['MA12RC', true, undefined, undefined, 'L'], path);
  }
});

test('departures and arrivals have their arcs and what is flown over, and no holds yet', () => {
  const [a, b, c] = [fix('AAAAA', DILLY.position), fix('BBBBB', D259J.position), fix('CCCCC', HOLDD.position)];
  const station = { ident: 'DRK', region: 'K2', kind: 'vor', position: DRK.position } as const;
  const source = new MemoryNavSource([KPRC, DRK, a, b, c], null, null, [], [
    procedure('KPRC', 'sid', 'OUT1', [part('2', '', [leg('IF', a), { ...leg('AF', b, 'EY  '), navaid: station, rho: 10, turn: 'L', course: 305, theta: 259 }, { ...leg('CF', c), course: 90 }, { ...leg('HA', c), course: 90, turn: 'R', holdMinutes: 1 }])]),
    procedure('KPRC', 'star', 'IN1', [part('1', 'AAAAA', [leg('IF', a), { ...leg('AF', b), navaid: station, rho: 10, turn: 'L' }, leg('TF', c, 'EB  ')])]),
  ]);
  const of = (kind: 'sid' | 'star', name: string, transition: string | null): string => shaped(procedureWaypoints(source, 'KPRC', { kind, ident: name, name, transition, runway: null }) ?? []);
  assert.equal(of('sid', 'OUT1', null), 'AAAAA, BBBBB(arc L, over), CCCCC');
  assert.equal(of('star', 'IN1', 'AAAAA'), 'AAAAA, BBBBB(arc L), CCCCC(over)');
});

// --------------------------------------------------------------------- in a plan

function planWith(name: string, transition: string): FlightPlans {
  const plans = new FlightPlans();
  const option = choice(nav, 'KPRC', name, transition);
  const made = planProcedure(nav, 'KPRC', option, procedureWaypoints(nav, 'KPRC', option) ?? []);
  assert.equal(plans.setProcedure(3, 'approach', made.record, made.waypoints), 'done');
  return plans;
}
const HOLD: HoldingPattern = { inboundTrue: 50, variation: 11, turn: 'R', minutes: 1, distanceNm: null, exit: 'MANUAL', pilot: true };

test('the legs of a plan: an arc is as long as it is round, and a procedure turn takes what it takes', () => {
  const arc = waypointsOf('VOR', 'D259J');
  assert.deepEqual(planLegs(arc).map((one) => one.path), ['IF', 'AF', 'TF', 'TF', 'IF']);
  near(planLegs(arc)[1]?.distanceNm, (46 * Math.PI * 10) / 180, 0.01, 'forty-six degrees round at ten miles');
  near(planLegs(arc)[1]?.courseTrue ?? 0, wrap360(259 + 14 + 90), 0.01, 'and it begins at a right angle to the radial');
  assert.ok((planLegs(arc)[1]?.distanceNm ?? 0) > distanceNm(D259J.position, DILLY.position));
  const turn = planLegs(waypointsOf('VOR', 'DRK'));
  assert.deepEqual(turn.map((one) => one.path), ['IF', 'PI', 'TF', 'IF']);
  assert.equal(turn[1]?.distanceNm, PROCEDURE_TURN_NM);
  near(turn[1]?.courseTrue ?? 0, 319, 1e-9, 'out first');
  assert.deepEqual(planLegs(waypointsOf('RNAV A', 'WESTT')).map((one) => one.path), ['IF', 'TF', 'RF', 'RF', 'TF', 'TF', 'IF']);
  assert.deepEqual(planLegs(waypointsOf('RNAV', 'VECTR')).map((one) => one.path), ['IF', 'TF', 'CF', 'TF', 'TF', 'IF']);
  // A course leads to its waypoint also from beside the one before it.
  const [vector, , onto] = waypointsOf('RNAV', 'VECTR') as [PlanWaypoint, PlanWaypoint, PlanWaypoint];
  const way = wayTo(vector, onto);
  near(turnAngle(311, bearingTrue(way.start, way.end)), 0, 0.2, 'on its course');
  near(distanceNm(way.start, VECTR.position), 5, 0.05, 'from abeam the waypoint before');
  near(wayLengthNm(vector, onto), distanceNm(VECTR.position, HOLDD.position), 1e-9, 'as long as it is straight');
  near(distanceNm(ARCC3.position, HOLDD.position), 3, 0.01, 'the fixture is what it says it is');
});

test('a selected plan has all of it; one the other way round, and an approach that has ended, have none', () => {
  const plans = planWith('VOR', 'DRK');
  const whole = shaped(plans.waypoints(3));
  assert.equal(whole, 'PT DRK(turn L), FAF DRK, MAP MA11RC(over), | HP MA12RC(hold L MANUAL)');
  plans.select(3);
  assert.equal(shaped(plans.waypoints('active')), whole);
  plans.select(3, true);
  assert.equal(shaped(plans.waypoints('active')), 'MA12RC, MA11RC, DRK, DRK');
  plans.select(3);
  plans.cancelProcedure('active', 'approach');
  assert.equal(shaped(plans.waypoints('active')), 'DRK, DRK, MA11RC, MA12RC', 'canceled: plain waypoints, and straight legs between them');
  plans.select(3);
  plans.insert('active', 2, planWaypoint(fix('NEWWW', HOLDD.position)));
  assert.equal(shaped(plans.waypoints('active')), 'DRK, DRK, NEWWW, MA11RC, MA12RC', 'and so with a waypoint put into it by hand');
  assert.equal(shaped(plans.waypoints(3)), whole, 'the stored plan is as it was');
  // Nothing that is done to the active plan's waypoint reaches the stored one's.
  plans.select(3);
  const active = plans.waypoints('active')[0]?.procedureTurn;
  assert.ok(active !== undefined && active !== plans.waypoints(3)[0]?.procedureTurn);
});

test('a hold of the pilot\'s own: on any waypoint of any plan, and it stays when a procedure goes', () => {
  const plans = planWith('RNAV', 'HOLDD');
  let told = 0;
  plans.onStoredChange(() => told++);
  assert.equal(plans.setHold(3, 1, HOLD), true);
  assert.equal(told, 1, 'a stored plan is kept with it at once');
  assert.notEqual(plans.procedures(3).approach, undefined, 'a hold at one of its waypoints does not end the approach');
  assert.equal(shaped(plans.waypoints(3)), 'HP HOLDD(hold R AUTO), FAF FAFIX(hold R MANUAL), MAP RW30(over), | HP DRK(hold R MANUAL)');
  plans.select(3);
  plans.cancelProcedure('active', 'approach');
  assert.equal(shaped(plans.waypoints('active')), 'HOLDD, FAFIX(hold R MANUAL), RW30, DRK', 'the published ones go with the approach, and the pilot\'s stays');
  plans.select(3, true);
  assert.equal(shaped(plans.waypoints('active')), 'DRK, RW30, FAFIX, HOLDD', 'the other way round its course would be against the plan\'s');
  assert.equal(plans.setHold(3, 1, null), true);
  assert.equal(plans.waypoints(3)[1]?.hold, undefined);
  for (const index of [-1, 4, 1.5, Number.NaN]) assert.equal(plans.setHold(3, index, HOLD), false, `no waypoint ${index}`);
  assert.equal(plans.setHold(9, 0, HOLD), false, 'no plan 9');
});

// --------------------------------------------------------------------- in the file

test('what a stored plan knows of its waypoints goes into the file and comes back the same', () => {
  for (const [name, transition] of [['VOR', 'D259J'], ['VOR', 'DRK'], ['RNAV A', 'WESTT'], ['RNAV', 'HOLDD'], ['RNAV', 'VECTR']] as const) {
    const plans = planWith(name, transition);
    plans.setHold(3, 1, { ...HOLD, minutes: null, distanceNm: 12.5, variation: null, exit: 'AUTO' });
    const document = plansDocument(plans);
    const read = readPlansDocument(JSON.parse(JSON.stringify(document)));
    assert.deepEqual(read.problems, [], transition);
    const again = new FlightPlans(read.plans, read.procedures);
    assert.deepEqual(again.waypoints(3), plans.waypoints(3), transition);
    assert.deepEqual(again.procedures(3), plans.procedures(3), transition);
    assert.deepEqual(plansDocument(again), document, transition);
  }
});

test('a place without a name is one after its approach has gone, and in the file', () => {
  const source = approachNav([BASE12]);
  const option = choice(source, 'KPRC', 'VOR Y', 'DRK');
  const made = planProcedure(source, 'KPRC', option, procedureWaypoints(source, 'KPRC', option) ?? []);
  const plans = new FlightPlans();
  assert.equal(plans.setProcedure(3, 'approach', made.record, made.waypoints), 'done');
  const marked = (from: FlightPlans): string[] => from.waypoints(3).filter((waypoint) => waypoint.unnamed).map(({ ident }) => ident);
  assert.deepEqual(marked(plans), ['D290I']);
  const read = readPlansDocument(JSON.parse(JSON.stringify(plansDocument(plans))));
  assert.deepEqual([read.problems, marked(new FlightPlans(read.plans, read.procedures))], [[], ['D290I']]);
  plans.cancelProcedure(3, 'approach');
  assert.deepEqual([marked(plans), plans.waypoints(3)[1]?.procedure], [['D290I'], undefined]);
});

test('a file of version 2 has an approach with none of this: it is read as it is, and flown from waypoint to waypoint as it was', () => {
  const document = JSON.parse(JSON.stringify(plansDocument(planWith('VOR', 'DRK')))) as { version: number; plans: Array<{ waypoints: Array<Record<string, unknown>> }> };
  document.version = 2;
  for (const waypoint of document.plans[0]?.waypoints ?? []) for (const key of ['arc', 'course', 'procedureTurn', 'hold', 'overfly']) delete waypoint[key];
  const read = readPlansDocument(document);
  assert.deepEqual(read.problems, []);
  assert.equal(shaped(read.plans.get(3) ?? []), 'PT DRK, FAF DRK, MAP MA11RC, | HP MA12RC');
  assert.notEqual(read.procedures.get(3)?.approach, undefined);
});

test('what cannot be right in the file: without an arc, a turn or its hold the way would be another, so the approach is forgotten; a hold of the pilot\'s is left out; and all of it is said', () => {
  const read = (transition: string, index: number, change: (waypoint: Record<string, unknown>) => void, name: string = 'VOR'): { kept: string; approach: boolean; problems: string[] } => {
    const document = JSON.parse(JSON.stringify(plansDocument(planWith(name, transition)))) as { plans: Array<{ waypoints: Array<Record<string, unknown>> }> };
    change(document.plans[0]?.waypoints[index] ?? {});
    const result = readPlansDocument(document);
    return { kept: shaped(result.plans.get(3) ?? []), approach: result.procedures.get(3)?.approach !== undefined, problems: result.problems };
  };
  const PLAIN_ARC = 'D259J, DILLY, DRK, MA11RC, MA12RC';
  for (const arc of [null, 'round', {}, { lat: 91, lon: 0, nm: 10, turn: 'R' }, { lat: 34, lon: -112, nm: 0, turn: 'R' }, { lat: 34, lon: -112, nm: 1e9, turn: 'R' }, { lat: 34, lon: -112, nm: 10, turn: 'X' }]) {
    const { kept, approach, problems } = read('D259J', 1, (waypoint) => void (waypoint['arc'] = arc));
    assert.deepEqual([kept, approach], [PLAIN_ARC, false], JSON.stringify(arc));
    assert.deepEqual(problems, ['flight plan 3: its approach cannot be right and is forgotten; its waypoints are kept']);
  }
  for (const turn of [null, {}, { inbound: 400, aside: 4, turn: 'L', within: 10, variation: 14 }, { inbound: 139, aside: 4, turn: 'L', within: -1, variation: 14 }, { inbound: 139, aside: 4, turn: 'L', within: 10 }]) {
    assert.deepEqual([read('DRK', 0, (waypoint) => void (waypoint['procedureTurn'] = turn)).approach], [false], JSON.stringify(turn));
  }
  assert.equal(read('VECTR', 1, (waypoint) => void (waypoint['course'] = 'east'), 'RNAV').approach, false);
  const good = { inbound: 50, variation: 11, turn: 'R', minutes: 1, exit: 'MANUAL' };
  for (const hold of [null, {}, { ...good, turn: 'X' }, { ...good, minutes: 0.5 }, { ...good, minutes: 12 }, { ...good, nm: 5 }, { ...good, minutes: undefined }, { ...good, exit: 'NEVER' }, { ...good, inbound: -1 }, { ...good, variation: undefined }]) {
    // The approach's own, in the place of a procedure turn: without it the aircraft would not turn round.
    const own = read('HOLDD', 0, (waypoint) => void (waypoint['hold'] = JSON.parse(JSON.stringify(hold))), 'RNAV');
    assert.deepEqual([own.kept.split(',')[0], own.approach], ['HOLDD', false], JSON.stringify(hold));
    assert.deepEqual(own.problems, ['flight plan 3: the holding pattern at HOLDD cannot be right and is left out', 'flight plan 3: its approach cannot be right and is forgotten; its waypoints are kept']);
    // The pilot's, at a waypoint of the approach: the approach is as published without it.
    if (hold === null) continue;
    const pilots = read('D259J', 2, (waypoint) => void (waypoint['hold'] = { ...JSON.parse(JSON.stringify(hold)), pilot: true }));
    assert.deepEqual([pilots.approach, pilots.problems], [true, ['flight plan 3: the holding pattern at DRK cannot be right and is left out']], JSON.stringify(hold));
  }
  assert.equal(read('HOLDD', 0, (waypoint) => void (waypoint['hold'] = good), 'RNAV').kept.split(', FAF')[0], 'HP HOLDD(hold R MANUAL)', 'and one that can be is taken');
  assert.equal(MA11RC.ident, 'MA11RC');
});

test('Found by review: a hold at a waypoint of no procedure is the pilot\'s, whether or not the file says so', () => {
  const pattern = { inbound: 50, variation: 11, turn: 'R', minutes: 1, exit: 'MANUAL' };
  const waypoints = [{ ident: 'AAA', kind: 'fix', lat: 1, lon: 1 }, { ident: 'BBB', kind: 'fix', lat: 2, lon: 1, hold: pattern }];
  const read = readPlansDocument({ format: 'uns-xls-flight-plans', version: 3, plans: [{ number: 6, waypoints }] });
  assert.deepEqual([read.problems, read.plans.get(6)?.[1]?.hold?.pilot], [[], true]);
  // And so it is still there once the unit has the plan.
  assert.equal(new FlightPlans(read.plans, read.procedures).waypoints(6)[1]?.hold?.inboundTrue, 50);
});
