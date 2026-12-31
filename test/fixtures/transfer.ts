/**
 * Navigation data for the tests of flight plan files: the database of nav.ts
 * and, at the southern end of its airway J501, an airport that has everything
 * a file can name, so that one plan can have a departure, an airway, an
 * arrival and an approach.
 *
 *   KTST   runways 09 and 27
 *          departures TSTDP1   from either runway, no transition to choose
 *                     ALLRW2   the same from every runway, so for none
 *                     HDGON3   from runway 09 on a heading, and no waypoint at all
 *                     MIXED4   from runway 09 on a heading, from runway 27 by way of a waypoint
 *          arrivals   TESTY2   by way of RZS or BSR, for all runways
 *                     ONEWY1   one way in, which the unit offers under ONEWA
 *                     RNWAY3   by way of RZS, a different end for each runway
 *          approaches R27      RNAV, by way of LASTY or OTHER
 *                     R09-Y, R09-Z   two RNAV approaches to one runway
 *                     N09      NDB, no way in to choose
 *                     N09-Y    a second NDB approach to that runway, with a letter where the first has none
 *                     N27      NDB, with two ways in that are named for nothing a pilot flies over (ALPHA, BRAVO)
 *                     VOR-A    to the airport and to no runway of it
 *                     T09      TACAN, which MSFS has no word for
 *                     I27      ILS, which the unit does not offer
 *
 * KTST is no airport, and nothing here is navigation data: the places are set
 * by hand where a test wants them.
 */

import type { AirwaySegment, Procedure } from '../../src/core/navdb/routes.ts';
import type { NavDataInfo, WaypointRecord } from '../../src/core/navdb/types.ts';
import { MemoryNavSource } from '../../src/core/navdb/types.ts';
import { fixtureParts, J501, PROCEDURES } from './nav.ts';
import { leg, part, procedure } from './procedures.ts';

const at = (ident: string, kind: 'fix' | 'vor' | 'ndb', lat: number, lon: number): WaypointRecord => {
  const record: WaypointRecord = { ident, kind, region: 'USA', icaoRegion: 'K2', position: { lat, lon } };
  if (kind === 'vor') record.frequency = 115.4;
  if (kind === 'ndb') record.frequency = 362;
  return record;
};

const RW09: WaypointRecord = { ident: 'RW09', kind: 'runway', airport: 'KTST', position: { lat: 34.2, lon: -119.22 }, elevation: 118 };
const RW27: WaypointRecord = { ident: 'RW27', kind: 'runway', airport: 'KTST', position: { lat: 34.2, lon: -119.18 }, elevation: 122 };

export const KTST: WaypointRecord = {
  ident: 'KTST',
  kind: 'airport',
  region: 'USA',
  icaoRegion: 'K2',
  name: 'TEST FIELD',
  position: { lat: 34.2, lon: -119.2 },
  elevation: 120,
  variation: 12,
  continuation: [RW09, RW27],
};

export const MEETS = at('MEETS', 'fix', 34.4, -119.5);
export const LASTY = at('LASTY', 'fix', 34.3, -119.35);
export const OTHER = at('OTHER', 'fix', 34.1, -119.4);
export const ONEWA = at('ONEWA', 'fix', 34.6, -119.3);
export const FAF27 = at('FAF27', 'fix', 34.2, -119.05);
export const FAF09 = at('FAF09', 'fix', 34.2, -119.35);
export const HOLD1 = at('HOLD1', 'fix', 34.05, -119.2);
export const TSTND = at('TSTND', 'ndb', 34.25, -119.3);
export const TSTVR = at('TSTVR', 'vor', 34.15, -119.1);
export const CIRCL = at('CIRCL', 'fix', 34.21, -119.21);
/** A fix far from everything, of the same name as one in Canada: two places of one name. */
export const TWICE_NEAR = at('TWICE', 'fix', 36.5, -121.0);
export const TWICE_FAR: WaypointRecord = { ident: 'TWICE', kind: 'fix', region: 'CANAD', icaoRegion: 'CY', position: { lat: 55, lon: -100 } };

const named = (ident: string): WaypointRecord => J501.find((place) => place.ident === ident) as WaypointRecord;
const RZS = named('RZS');
const BSR = named('BSR');

function through(...places: WaypointRecord[]): ReturnType<typeof leg>[] {
  return places.map((place, index) => leg(index === 0 ? 'IF' : 'TF', place));
}

/** A final approach fix, the runway or the point where the approach is missed, and a hold beyond the fence. */
function final(fix: WaypointRecord, to: WaypointRecord): ReturnType<typeof leg>[] {
  return [leg('IF', fix, 'E  F'), leg('TF', to, 'GY M'), leg('CA', null, '  M'), leg('DF', HOLD1), leg('HM', HOLD1)];
}

const way = (from: WaypointRecord, to: WaypointRecord): ReturnType<typeof leg>[] => [leg('IF', from, 'E  A'), leg('TF', to)];

export const TEST_PROCEDURES: readonly Procedure[] = [
  procedure('KTST', 'sid', 'TSTDP1', [part('1', 'RW09', [leg('VI', null), leg('CF', OTHER)]), part('1', 'RW27', [leg('VI', null), leg('CF', MEETS)])]),
  procedure('KTST', 'sid', 'ALLRW2', [part('2', '', through(MEETS, RZS))]),
  procedure('KTST', 'sid', 'HDGON3', [part('1', 'RW09', [leg('VA', null), leg('VM', null)])]),
  procedure('KTST', 'sid', 'MIXED4', [part('1', 'RW09', [leg('VA', null), leg('VM', null)]), part('1', 'RW27', [leg('VI', null), leg('CF', MEETS)])]),
  procedure('KTST', 'star', 'TESTY2', [part('1', 'RZS', through(RZS, MEETS)), part('1', 'BSR', through(BSR, MEETS)), part('2', '', through(MEETS, LASTY))]),
  procedure('KTST', 'star', 'ONEWY1', [part('2', '', through(ONEWA, LASTY))]),
  procedure('KTST', 'star', 'RNWAY3', [part('1', 'RZS', through(RZS, MEETS)), part('3', 'RW27', through(MEETS, LASTY)), part('3', 'RW09', through(MEETS, OTHER))]),
  procedure('KTST', 'approach', 'R27', [part('A', 'LASTY', way(LASTY, FAF27)), part('A', 'OTHER', way(OTHER, FAF27)), part('R', '', final(FAF27, RW27))]),
  procedure('KTST', 'approach', 'R09-Y', [part('R', '', final(FAF09, RW09))]),
  procedure('KTST', 'approach', 'R09-Z', [part('R', '', final(OTHER, RW09))]),
  procedure('KTST', 'approach', 'N09', [part('N', '', final(TSTND, RW09))]),
  procedure('KTST', 'approach', 'N09-Y', [part('N', '', final(OTHER, RW09))]),
  procedure('KTST', 'approach', 'N27', [part('A', 'ALPHA', way(OTHER, TSTND)), part('A', 'BRAVO', way(LASTY, TSTND)), part('N', '', final(TSTND, RW27))]),
  procedure('KTST', 'approach', 'VOR-A', [part('V', '', final(TSTVR, CIRCL))]),
  procedure('KTST', 'approach', 'T09', [part('T', '', final(FAF09, RW09))]),
  procedure('KTST', 'approach', 'I27', [part('I', '', final(FAF27, RW27))]),
];

const OWN: readonly WaypointRecord[] = [KTST, MEETS, LASTY, OTHER, ONEWA, FAF27, FAF09, HOLD1, TSTND, TSTVR, CIRCL, TWICE_NEAR, TWICE_FAR];

const INFO: NavDataInfo = { source: 'TEST DATA', cycle: '2613', coverage: 'US', effective: '2026-12-24', expires: '2027-01-21' };

/** The database of nav.ts with KTST and what goes with it. */
export function transferNav(extra: { records?: readonly WaypointRecord[]; airways?: readonly AirwaySegment[] } = {}): MemoryNavSource {
  const parts = fixtureParts();
  return new MemoryNavSource([...parts.records, ...OWN, ...(extra.records ?? [])], '2613', INFO, [...parts.airways, ...(extra.airways ?? [])], [...PROCEDURES.procedures, ...TEST_PROCEDURES]);
}
