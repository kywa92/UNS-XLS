/**
 * Two approaches for tests, with everything between their waypoints that is no straight leg.
 *
 *   VOR to runway 12   at the VOR `DRK` a procedure turn,
 *                      out on 305, aside on 350, back on 125; or the ten-mile arc round it, from `D259J` to the right or from
 *                      `D349J` to the left, to `DILLY` on the final approach course; the missed approach point is `MA11RC`
 *   RNAV to runway 30  made up: a hold in the place of a procedure turn at `HOLDD`; or in from `WESTT` round two arcs with
 *                      centres of their own (`RF`); or on a heading that intercepts a course (`VECTR`)
 *
 * Every position is made up, laid out from the VOR by radial and distance: this is not
 * navigation data.
 */

import { advance, wrap360 } from '../../src/core/geo/course.ts';
import type { Position } from '../../src/core/geo/position.ts';
import type { LegPath, PlaceRef, Procedure, ProcedureLeg } from '../../src/core/navdb/routes.ts';
import type { WaypointRecord } from '../../src/core/navdb/types.ts';
import { MemoryNavSource } from '../../src/core/navdb/types.ts';
import { leg, part, procedure } from './procedures.ts';

/** The declination of the VOR, which its radials are set by, and the variation of the airport, which every other course is by. */
export const DECLINATION = 14;
export const VARIATION = 11;

export const DRK: WaypointRecord = { ident: 'DRK', kind: 'vor', region: 'USA', name: 'DRAKE', frequency: 114.1, variation: DECLINATION, position: { lat: 34.7, lon: -112.48 } };

/** A place on a radial of the VOR, so many miles out. */
export function radial(degrees: number, nm: number): Position {
  return advance(DRK.position, wrap360(degrees + DECLINATION), nm);
}

function fix(ident: string, position: Position): WaypointRecord {
  return { ident, kind: 'fix', region: 'USA', position };
}

const runway = (ident: string, position: Position): WaypointRecord => ({ ident, kind: 'runway', airport: 'KPRC', position });

export const D259J = fix('D259J', radial(259, 10));
export const D349J = fix('D349J', radial(349, 10));
export const DILLY = fix('DILLY', radial(305, 10));
export const MA11RC = fix('MA11RC', radial(125, 3));
export const MA12RC = fix('MA12RC', radial(125, 14));
const RW12 = runway('RW12', radial(125, 4));
const RW30 = runway('RW30', radial(125, 5));
export const KPRC: WaypointRecord = { ident: 'KPRC', kind: 'airport', region: 'USA', variation: VARIATION, elevation: 5045, position: radial(125, 4.5), continuation: [RW12, RW30] };

// The way in to runway 30 lies on the other side of the airport: the final approach course is 311 true.
const IN_TRUE = 311;
const before = (nm: number): Position => advance(RW30.position, IN_TRUE - 180, nm);
export const FAF30 = fix('FAFIX', before(6));
export const HOLDD = fix('HOLDD', before(13));

/** An arc that ends at a place on a course: where it begins, round which middle, for a turn of so many degrees to the right (to the left if negative). */
export function arcBefore(end: Position, courseTrue: number, radiusNm: number, turnDeg: number): { start: Position; center: Position; startCourse: number } {
  const side = turnDeg < 0 ? -1 : 1;
  const center = advance(end, wrap360(courseTrue + side * 90), radiusNm);
  const out = wrap360(courseTrue - side * 90 - turnDeg);
  return { start: advance(center, out, radiusNm), center, startCourse: wrap360(courseTrue - turnDeg) };
}

/** From WESTT straight, then left round 100 degrees and right round 60, onto the final approach course. */
const second = arcBefore(before(10), IN_TRUE, 2.5, 60);
const first = arcBefore(second.start, second.startCourse, 3, -100);
export const ARCC2 = fix('ARCCC', second.start);
export const ARCC3 = fix('ARCDD', before(10));
export const ARCC1 = fix('ARCBB', first.start);
export const WESTT = fix('WESTT', advance(first.start, wrap360(first.startCourse + 180), 8));
const MIDD1 = fix('CFONE', first.center);
const MIDD2 = fix('CFTWO', second.center);
/** For the approach with an arc on its final approach: forty degrees round to the left, from three miles behind the final approach fix to a mile and a half before the runway. */
const bend = arcBefore(before(1.5), IN_TRUE, 2, -40);
export const BENDF = fix('BENDF', advance(bend.start, wrap360(bend.startCourse + 180), 3));
export const BENDA = fix('BENDA', bend.start);
export const BENDB = fix('BENDB', before(1.5));
const MIDDB = fix('CFTRE', bend.center);
/** Half way in to the VOR on the final approach course. */
export const MIDWY = fix('MIDWY', radial(305, 5));
/** Off to the side of the way in, for the approach that is joined on a heading. */
export const VECTR = fix('VECTR', advance(before(22), IN_TRUE + 90, 5));

const ref = (place: WaypointRecord): PlaceRef => ({ ident: place.ident, region: 'K2', kind: place.kind as PlaceRef['kind'], position: place.position });
const by = (path: LegPath, to: WaypointRecord | null, mark: string, more: Partial<ProcedureLeg>): ProcedureLeg => ({ ...leg(path, to, mark), ...more });
/** A course as the data gives it for an RNAV approach: magnetic by the airport's variation. */
const mag = (trueDegrees: number): number => wrap360(trueDegrees - VARIATION);

export const VOR12: Procedure = procedure('KPRC', 'approach', 'S12', [
  part('A', 'D259J', [leg('IF', D259J, 'E  A'), by('AF', DILLY, 'EE B', { navaid: ref(DRK), turn: 'R', theta: 305, rho: 10, course: 259 })]),
  part('A', 'D349J', [leg('IF', D349J, 'E  A'), by('AF', DILLY, 'EE B', { navaid: ref(DRK), turn: 'L', theta: 305, rho: 10, course: 349 })]),
  part('A', 'DRK', [by('PI', DRK, 'VE A', { navaid: ref(DRK), turn: 'L', theta: 0, rho: 0, course: 350, distance: 10 })]),
  part('S', '', [
    by('IF', DILLY, 'E  I', { navaid: ref(DRK) }),
    by('CF', DRK, 'V  F', { navaid: ref(DRK), course: 125, distance: 10 }),
    by('CF', MA11RC, 'EY M', { navaid: ref(DRK), course: 125, distance: 3 }),
    by('CA', null, '  M', { course: 125 }),
    leg('DF', MA12RC, 'E   '),
    by('HM', MA12RC, 'EE  ', { course: 125, turn: 'L', holdMinutes: 1 }),
  ]),
]);

export const RNAV30: Procedure = procedure('KPRC', 'approach', 'R30', [
  part('A', 'HOLDD', [by('HF', HOLDD, 'EE A', { course: mag(IN_TRUE), turn: 'R', distance: 4 })]),
  part('A', 'WESTT', [
    leg('IF', WESTT, 'E  A'),
    leg('TF', ARCC1, 'E   '),
    by('RF', ARCC2, 'E   ', { center: ref(MIDD1), arcRadius: 3, turn: 'L' }),
    by('RF', ARCC3, 'EE  ', { center: ref(MIDD2), arcRadius: 2.5, turn: 'R' }),
  ]),
  part('A', 'VECTR', [leg('IF', VECTR, 'E  A'), by('VI', null, '    ', { course: mag(IN_TRUE - 45) }), by('CF', HOLDD, 'EE  ', { course: mag(IN_TRUE), distance: 4 })]),
  part('R', '', [leg('IF', HOLDD, 'E  I'), leg('TF', FAF30, 'E  F'), leg('TF', RW30, 'GY M'), leg('CA', null, '  M'), leg('DF', DRK, 'V   '), by('HM', DRK, 'VE  ', { course: 305, turn: 'R', holdMinutes: 1 })]),
]);
// An approach from the arcs meets the final part at the last of them and not at the hold.
export const RNAV30A: Procedure = procedure('KPRC', 'approach', 'R30-A', [
  RNAV30.parts[1] as Procedure['parts'][number],
  part('R', '', [leg('IF', ARCC3, 'E  I'), leg('TF', FAF30, 'E  F'), leg('TF', RW30, 'GY M'), leg('CA', null, '  M'), leg('DF', DRK, 'V   '), by('HM', DRK, 'VE  ', { course: 305, turn: 'R', holdMinutes: 1 })]),
]);

/**
 * The approach to runway 12 with a base turn, as they are common outside the United States: out from the VOR on the radial 290 for
 * nine miles, and back round to the right onto the final approach course. (`FC`, or `FD` where the distance is one from the VOR.)
 */
export const BASE12: Procedure = procedure('KPRC', 'approach', 'S12-Y', [
  part('A', 'DRK', [by('FC', DRK, 'V  A', { navaid: ref(DRK), course: 290, distance: 9 })]),
  part('S', '', [
    by('CF', DRK, 'V  F', { navaid: ref(DRK), course: 125, distance: 9, turn: 'R' }),
    by('CF', MA11RC, 'EY M', { navaid: ref(DRK), course: 125, distance: 3 }),
    by('CA', null, '  M', { course: 125 }),
    leg('DF', MA12RC, 'E   '),
    by('HM', MA12RC, 'EE  ', { course: 125, turn: 'L', holdMinutes: 1 }),
  ]),
]);

/**
 * The approach to runway 12 with a holding pattern in the place of the procedure turn, at the final approach fix itself. Real data
 * then begins the final part at a fix farther out, sometimes with another on the way in, as here. The aircraft comes to neither: it
 * has turned round in the pattern. The missed approach holds at the same VOR.
 */
export const HOLD12: Procedure = procedure('KPRC', 'approach', 'S12-Z', [
  part('A', 'DRK', [by('HF', DRK, 'VE A', { navaid: ref(DRK), course: 125, turn: 'R', holdMinutes: 1 })]),
  part('S', '', [
    by('IF', DILLY, 'E  I', { navaid: ref(DRK) }),
    by('CF', MIDWY, 'E   ', { navaid: ref(DRK), course: 125, distance: 5 }),
    by('CF', DRK, 'V  F', { navaid: ref(DRK), course: 125, distance: 5 }),
    by('CF', MA11RC, 'EY M', { navaid: ref(DRK), course: 125, distance: 3 }),
    by('CA', null, '  M', { course: 125 }),
    leg('DF', DRK, 'V   '),
    by('HM', DRK, 'VE  ', { navaid: ref(DRK), course: 305, turn: 'R', holdMinutes: 1 }),
  ]),
]);

/** An approach to runway 30 that goes round an arc between its final approach fix and the runway, as a few with a curved final approach do. */
export const BENT30: Procedure = procedure('KPRC', 'approach', 'R30-B', [
  part('R', '', [
    leg('IF', BENDF, 'E  F'), leg('TF', BENDA, 'E   '), by('RF', BENDB, 'E   ', { center: ref(MIDDB), arcRadius: 2, turn: 'L' }), leg('TF', RW30, 'GY M'),
    leg('CA', null, '  M'), leg('DF', DRK, 'V   '), by('HM', DRK, 'VE  ', { course: 305, turn: 'R', holdMinutes: 1 }),
  ]),
]);

/** A navigation database that has the airport, its VOR, every fix of the two approaches, and the approaches. */
export function approachNav(more: Procedure[] = []): MemoryNavSource {
  return new MemoryNavSource([KPRC, DRK, D259J, D349J, DILLY, MA11RC, MA12RC, FAF30, HOLDD, WESTT, ARCC1, ARCC2, ARCC3, MIDD1, MIDD2, VECTR, MIDWY, BENDF, BENDA, BENDB, MIDDB], '2613', null, [], [
    VOR12,
    { ...RNAV30, parts: RNAV30.parts.filter((one) => one.transition !== 'WESTT') },
    RNAV30A,
    ...more,
  ]);
}
