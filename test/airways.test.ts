/**
 * Airways as the unit lists them: the stretches a navigation database gives,
 * put together into lines, and a flight plan's waypoints found on a line.
 *
 * The data here is made by hand. test/navdb-faa.test.ts holds the same
 * functions against every airway of the FAA's file, where that file is present.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AirwayLine } from '../src/core/navdb/airways.ts';
import { airwayLines, alongLine, lineRecords, placeOnLine, runAlongLine, SAME_PLACE_NM } from '../src/core/navdb/airways.ts';
import type { AirwaySegment, PlaceKind, PlaceRef } from '../src/core/navdb/routes.ts';
import type { WaypointRecord } from '../src/core/navdb/types.ts';
import { EMPTY_NAV_SOURCE, MemoryNavSource } from '../src/core/navdb/types.ts';
import { airwayThrough, J501, TRM_PORTUGAL, TRM_USA } from './fixtures/nav.ts';

/** A place by its name. Each name is somewhere else: a degree of latitude for every letter of the alphabet. */
function place(ident: string, kind: PlaceKind = 'fix', region: string = ''): PlaceRef {
  return { ident, region, kind, position: { lat: (ident.codePointAt(0) ?? 65) - 65, lon: -100 } };
}

function stretch(from: PlaceRef | string, to: PlaceRef | string, airway: string = 'V1'): AirwaySegment {
  return {
    airway,
    from: typeof from === 'string' ? place(from) : from,
    to: typeof to === 'string' ? place(to) : to,
    routeType: 'O',
    level: 'L',
    direction: '',
    course: null,
    courseAtEnd: null,
    distance: null,
    minimumAltitude: null,
    minimumAltitude2: null,
    maximumAltitude: null,
  };
}

/** The lines as their names: `A B C | X Y`. */
function names(lines: readonly AirwayLine[]): string {
  return lines.map((line) => line.fixes.map((fix) => fix.ident).join(' ')).join(' | ');
}

test('the stretches of an airway make a line, in the order the data has them', () => {
  const lines = airwayLines([stretch('A', 'B'), stretch('B', 'C'), stretch('C', 'D')]);
  assert.equal(names(lines), 'A B C D');
  assert.equal(lines[0]?.airway, 'V1');
  assert.deepEqual(lines[0]?.fixes[2], place('C'), 'a fix is what the data says of it, place included');
  assert.deepEqual(airwayLines([]), []);
});

test('lines that do not meet stay apart, each where the data has it', () => {
  assert.equal(names(airwayLines([stretch('X', 'Y'), stretch('Y', 'Z'), stretch('A', 'B')])), 'X Y Z | A B');
});

test('stretches that share a fix are one line, wherever in the data they are', () => {
  // The second half of the line is listed first, as a source does that files an airway under two parts of the world.
  assert.equal(names(airwayLines([stretch('C', 'D'), stretch('D', 'E'), stretch('A', 'B'), stretch('B', 'C')])), 'A B C D E');
  // A line that another one is listed in the middle of.
  assert.equal(names(airwayLines([stretch('C', 'D'), stretch('X', 'Y'), stretch('B', 'C')])), 'B C D | X Y');
});

test('a line runs the way its first stretch in the data runs', () => {
  assert.equal(names(airwayLines([stretch('B', 'A'), stretch('B', 'C')])), 'C B A');
  assert.equal(names(airwayLines([stretch('B', 'C'), stretch('B', 'A')])), 'A B C');
  assert.equal(names(airwayLines([stretch('D', 'C'), stretch('C', 'B'), stretch('B', 'A')])), 'D C B A');
});

test('a stretch that the data gives twice is one stretch', () => {
  assert.equal(names(airwayLines([stretch('A', 'B'), stretch('B', 'A'), stretch('A', 'B'), stretch('B', 'C')])), 'A B C');
});

test('what branches or closes on itself is not a line and is left out', () => {
  assert.equal(names(airwayLines([stretch('A', 'B'), stretch('B', 'C'), stretch('B', 'D')])), '', 'three ways lead from B');
  assert.equal(names(airwayLines([stretch('A', 'B'), stretch('B', 'C'), stretch('C', 'A')])), '', 'a ring has no end to start from');
  assert.equal(names(airwayLines([stretch('A', 'B'), stretch('B', 'C'), stretch('C', 'A'), stretch('C', 'D')])), '', 'a ring with a tail');
  assert.equal(names(airwayLines([stretch('X', 'A'), stretch('A', 'B'), stretch('B', 'C'), stretch('C', 'A'), stretch('C', 'Y')])), '', 'two ends, and a ring between them');
  assert.equal(names(airwayLines([stretch('A', 'B'), stretch('B', 'C'), stretch('B', 'D'), stretch('X', 'Y')])), 'X Y', 'the line beside it is still a line');
  assert.equal(names(airwayLines([stretch('A', 'A')])), '', 'a stretch from a fix to itself joins nothing');
  assert.equal(names(airwayLines([stretch('A', 'A'), stretch('A', 'B')])), 'A B');
});

test('two fixes of one name are two places when the data files them apart', () => {
  // The same name in two regions: the airway does not pass from one to the other.
  const lines = airwayLines([stretch(place('A', 'fix', 'K1'), 'B'), stretch(place('A', 'fix', 'K2'), 'C')]);
  assert.equal(names(lines), 'A B | A C');
  assert.equal(lines[0]?.fixes[0]?.region, 'K1');
  assert.equal(lines[1]?.fixes[0]?.region, 'K2');
  // A VOR and an NDB of one name.
  assert.equal(names(airwayLines([stretch(place('A', 'vor'), 'B'), stretch(place('A', 'ndb'), 'C')])), 'A B | A C');
});

test('a waypoint is on a line when a fix has its name and is at its place', () => {
  const nowhere: PlaceRef = { ident: 'R', region: '', kind: 'fix', position: null };
  const line: AirwayLine = { airway: 'V1', fixes: [place('P'), place('Q'), nowhere] };
  const q = place('Q').position as { lat: number; lon: number };
  const northBy = (nm: number): { lat: number; lon: number } => ({ lat: q.lat + nm / 60, lon: q.lon });

  assert.equal(placeOnLine(line, 'Q', q), 1);
  assert.equal(placeOnLine(line, 'P', place('P').position as { lat: number; lon: number }), 0);
  assert.equal(placeOnLine(line, 'Q', northBy(SAME_PLACE_NM - 0.1)), 1, 'the same fix as an earlier cycle of data had it, a little way off');
  assert.equal(placeOnLine(line, 'Q', northBy(SAME_PLACE_NM + 0.1)), -1, 'further off it is another place of the same name');
  assert.equal(placeOnLine(line, 'Q', northBy(-(SAME_PLACE_NM + 0.1))), -1);
  assert.equal(placeOnLine(line, 'X', q), -1, 'the right place under another name');
  assert.equal(placeOnLine(line, 'R', q), -1, 'a fix the data has no place for is never where a waypoint is');
  assert.equal(SAME_PLACE_NM, 1);
});

test('the records of a line are what looking each fix up gives, by name, kind and place', () => {
  const at = { lat: 20, lon: 30 };
  const vor: WaypointRecord = { ident: 'ABC', kind: 'vor', region: 'USA', position: at, frequency: 112.3 };
  const ndb: WaypointRecord = { ident: 'ABC', kind: 'ndb', region: 'USA', position: at, frequency: 350 };
  const nav = new MemoryNavSource([TRM_USA, TRM_PORTUGAL, vor, ndb]);
  const ref = (record: WaypointRecord, kind: PlaceKind = record.kind as PlaceKind): PlaceRef => ({ ident: record.ident, region: '', kind, position: record.position });
  const line = (...fixes: PlaceRef[]): AirwayLine => ({ airway: 'V1', fixes });

  assert.deepEqual(lineRecords(nav, line(ref(TRM_USA), ref(ndb), ref(vor))), [TRM_USA, ndb, vor], 'the NDB and the VOR of one name are told apart');
  assert.deepEqual(lineRecords(nav, line(ref(TRM_PORTUGAL))), [TRM_PORTUGAL], 'of two with one name, the one that is there');
  assert.deepEqual(lineRecords(nav, line()), []);

  const unknown: PlaceRef = { ident: 'NOPE', region: '', kind: 'fix', position: at };
  assert.equal(lineRecords(nav, line(ref(TRM_USA), unknown)), null, 'one fix the database does not hold, and the line is not offered');
  assert.equal(lineRecords(nav, line({ ...ref(TRM_USA), position: null })), null, 'a fix with no place');
  assert.equal(lineRecords(nav, line(ref(TRM_USA, 'ndb'))), null, 'the name is there, but not as that kind of place');
  const elsewhere = { lat: TRM_USA.position.lat + (SAME_PLACE_NM + 0.5) / 60, lon: TRM_USA.position.lon };
  assert.equal(lineRecords(nav, line({ ...ref(TRM_USA), position: elsewhere })), null, 'the name is there, but somewhere else');
  assert.equal(lineRecords(EMPTY_NAV_SOURCE, line(ref(TRM_USA))), null);
});

test('along a line from one fix to another, either way, both ends included', () => {
  const fixes = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(alongLine(fixes, 1, 3), ['b', 'c', 'd']);
  assert.deepEqual(alongLine(fixes, 3, 1), ['d', 'c', 'b']);
  assert.deepEqual(alongLine(fixes, 0, 4), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(alongLine(fixes, 4, 0), ['e', 'd', 'c', 'b', 'a']);
  assert.deepEqual(alongLine(fixes, 2, 2), ['c']);
  assert.deepEqual(fixes, ['a', 'b', 'c', 'd', 'e'], 'the line itself is left as it was');
});

test('the run of a plan\'s waypoints along a line, around one of them', () => {
  // KSEA HQM OED NIECE PYE BSR ZONAL RZS KLAX, by where each is on J501: two are not on it.
  const plan = [-1, 8, 7, 5, 4, 2, 1, 0, -1];
  for (const index of [1, 2, 4, 7]) assert.deepEqual(runAlongLine(plan, index), { first: 1, last: 7 }, `asked at ${index}`);
  assert.equal(runAlongLine(plan, 0), null, 'a waypoint that is not on the line');
  assert.equal(runAlongLine(plan, 8), null);
  assert.equal(runAlongLine(plan, 9), null, 'the place after the last waypoint');
  assert.equal(runAlongLine(plan, -1), null);

  assert.deepEqual(runAlongLine([3, 4, 9], 1), { first: 0, last: 2 }, 'the other way along the line');
  assert.deepEqual(runAlongLine([4, 5, -1], 0), { first: 0, last: 1 }, 'the first waypoint of the plan, by the one after it');
  assert.deepEqual(runAlongLine([-1, 4, 5], 2), { first: 1, last: 2 }, 'the last, by the one before it');
  assert.equal(runAlongLine([-1, 5, -1], 1), null, 'one waypoint of the airway between strangers is no run');
  assert.equal(runAlongLine([5, 5], 0), null, 'the same fix twice goes nowhere along the line');
  assert.equal(runAlongLine([5, 5], 1), null);
  assert.equal(runAlongLine([], 0), null);

  // Out along the airway and back: two runs. The waypoint where the plan turns belongs to the one it is reached by.
  const outAndBack = [5, 6, 7, 6, 5];
  assert.deepEqual(runAlongLine(outAndBack, 1), { first: 0, last: 2 });
  assert.deepEqual(runAlongLine(outAndBack, 2), { first: 0, last: 2 });
  assert.deepEqual(runAlongLine(outAndBack, 3), { first: 2, last: 4 });
  // A run ends where the plan stops going the same way.
  assert.deepEqual(runAlongLine([1, 3, 2], 1), { first: 0, last: 1 });
  assert.deepEqual(runAlongLine([1, 3, 2], 2), { first: 1, last: 2 });
});

test('a database in memory gives the stretches of the airway asked for, and of no other', () => {
  const other = airwayThrough('J88', J501.slice(0, 3));
  const nav = new MemoryNavSource([...J501], '2613', null, [...airwayThrough('J501', J501), ...other]);
  assert.equal(nav.airway('J501').length, J501.length - 1);
  assert.deepEqual(nav.airway('J88'), other);
  assert.deepEqual(nav.airway('J50'), [], 'a name is the whole name');
  assert.deepEqual(nav.airway(''), []);
  assert.deepEqual(EMPTY_NAV_SOURCE.airway('J501'), [], 'with no database there is no airway');
  assert.equal(names(airwayLines(nav.airway('J501'))), J501.map((fix) => fix.ident).join(' '));
  assert.deepEqual(lineRecords(nav, airwayLines(nav.airway('J501'))[0] as AirwayLine), [...J501], 'and each fix of it is found again as its record');
});
