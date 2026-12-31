/**
 * Finding the airports nearest to a position: the grid of one-degree squares
 * that a database files its places by (src/core/navdb/grid.ts), and the
 * airports that a database held in memory gives.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { advance } from '../src/core/geo/course.ts';
import type { Position } from '../src/core/geo/position.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import type { CellRun } from '../src/core/navdb/grid.ts';
import { cellsWithin, gridCell } from '../src/core/navdb/grid.ts';
import type { WaypointRecord } from '../src/core/navdb/types.ts';
import { EMPTY_NAV_SOURCE, hasHardRunway, MemoryNavSource } from '../src/core/navdb/types.ts';

/** A square by its row from the south pole and its column from the date line. */
function cell(row: number, column: number): number {
  return row * 360 + column;
}

function holds(runs: readonly CellRun[], square: number): boolean {
  return runs.some(([first, last]) => square >= first && square <= last);
}

function count(runs: readonly CellRun[]): number {
  return runs.reduce((sum, [first, last]) => sum + last - first + 1, 0);
}

test('the squares around a position: the one it is in, and those a distance reaches into', () => {
  // Nothing but the square itself. N 33.5 is row 123 from the south pole, W 117.5 column 62 from the date line.
  assert.deepEqual(cellsWithin({ lat: 33.5, lon: -117.5 }, 0), [[cell(123, 62), cell(123, 62)]]);
  // Thirty miles are half a degree of latitude, which stays inside the row from the middle of it, and six tenths
  // of a degree of longitude at this latitude, which reaches into the squares on either side.
  assert.deepEqual(cellsWithin({ lat: 33.5, lon: -117.5 }, 30), [[cell(123, 61), cell(123, 63)]]);
  // Sixty miles are a degree: the rows above and below as well, and at the equator a degree of longitude.
  assert.deepEqual(cellsWithin({ lat: 0.5, lon: 0.5 }, 60), [
    [cell(89, 179), cell(89, 181)],
    [cell(90, 179), cell(90, 181)],
    [cell(91, 179), cell(91, 181)],
  ]);
  // A negative distance is none, and none is none: also a mile from the edge of the square.
  assert.deepEqual(cellsWithin({ lat: 33.5, lon: -117.5 }, -5), [[cell(123, 62), cell(123, 62)]]);
  assert.deepEqual(cellsWithin({ lat: 33.999, lon: -117.001 }, 0), [[cell(123, 62), cell(123, 62)]]);
  assert.deepEqual(cellsWithin({ lat: 33.999, lon: -117.001 }, -5), [[cell(123, 62), cell(123, 62)]]);
});

test('across the date line the squares are at both ends of the row, and round a pole they are the whole row', () => {
  const east = cellsWithin({ lat: 0.5, lon: 179.9 }, 30);
  assert.deepEqual(east, [[cell(90, 0), cell(90, 0)], [cell(90, 359), cell(90, 359)]]);
  assert.deepEqual(cellsWithin({ lat: 0.5, lon: -179.9 }, 30), east, 'from the other side the same squares');
  // Up to the line and not across it: one run, which begins with the first square of the row or ends with the last.
  assert.deepEqual(cellsWithin({ lat: 0.5, lon: -179.2 }, 30), [[cell(90, 0), cell(90, 1)]]);
  assert.deepEqual(cellsWithin({ lat: 0.5, lon: 179.2 }, 30), [[cell(90, 358), cell(90, 359)]]);
  // On the line itself, which belongs to the last square of the row.
  assert.deepEqual(cellsWithin({ lat: 0.5, lon: 180 }, 30), east);
  assert.deepEqual(cellsWithin({ lat: 0.5, lon: -180 }, 30), east);

  // Six miles from the north pole, thirty miles reach over it: every meridian, in the one row there is.
  assert.deepEqual(cellsWithin({ lat: 89.9, lon: 10 }, 30), [[cell(179, 0), cell(179, 359)]]);
  assert.deepEqual(cellsWithin({ lat: -89.9, lon: 10 }, 30), [[cell(0, 0), cell(0, 359)]]);
  assert.deepEqual(cellsWithin({ lat: 90, lon: 0 }, 0), [[cell(179, 0), cell(179, 359)]]);
  // Near a pole and not over it: the row is not all taken.
  const near = cellsWithin({ lat: 88.5, lon: 10 }, 30);
  assert.equal(near.length, 1);
  assert.ok(count(near) < 60, `${count(near)} squares`);
  // The whole earth is within reach of anywhere, half way round.
  assert.equal(count(cellsWithin({ lat: 20, lon: 30 }, 10_900)), 180 * 360);
});

test('every place within the distance is in one of the squares, wherever on earth', () => {
  let seed = 4242;
  const random = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const special: Position[] = [
    { lat: 0, lon: 0 }, { lat: 0, lon: 180 }, { lat: 0, lon: -180 }, { lat: 89.99, lon: 0 }, { lat: -89.99, lon: 77 }, { lat: 60, lon: 179.999 }, { lat: -45, lon: -179.999 },
    { lat: 33, lon: -118 }, { lat: 72.5, lon: -179.5 }, { lat: -72.5, lon: 179.5 },
  ];
  for (let trial = 0; trial < 400; trial++) {
    const position = special[trial] ?? { lat: random() * 180 - 90, lon: random() * 360 - 180 };
    const nm = [1, 10, 60, 180, 540, 999, 3000][trial % 7] as number;
    const runs = cellsWithin(position, nm);
    // The runs are of this grid, each in one row, in order and apart from each other.
    let before = -1;
    for (const [first, last] of [...runs].sort((a, b) => a[0] - b[0])) {
      assert.ok(Number.isInteger(first) && Number.isInteger(last) && first >= 0 && last < 180 * 360 && first <= last, `${first} to ${last}`);
      assert.equal(Math.floor(first / 360), Math.floor(last / 360), 'a run stays in its row');
      assert.ok(first > before, `squares given twice around ${JSON.stringify(position)} within ${nm}`);
      before = last;
    }
    assert.ok(holds(runs, gridCell(position)));
    for (let n = 0; n < 60; n++) {
      // At the edge of the distance more often than inside it: that is where a square would be missed.
      const there = advance(position, random() * 360, n % 3 === 0 ? nm * random() : nm * (1 - 1e-9));
      assert.ok(distanceNm(position, there) <= nm + 1e-6);
      assert.ok(holds(runs, gridCell(there)), `${JSON.stringify(there)} is ${nm} miles from ${JSON.stringify(position)} at the most, and its square ${gridCell(there)} is not given`);
    }
  }
});

test('no more squares than the distance needs', () => {
  // A hundred and eighty miles are three degrees: seven rows at the most, and at 60 degrees north twice as many degrees of longitude.
  const equator = cellsWithin({ lat: 0.5, lon: 0.5 }, 180);
  assert.equal(equator.length, 7);
  assert.equal(count(equator), 7 * 7);
  const north = cellsWithin({ lat: 60.5, lon: 0.5 }, 180);
  assert.equal(north.length, 7);
  // Three degrees of arc at N 60.5 span 6.1 degrees of longitude either way: thirteen squares, or fourteen.
  assert.ok(count(north) === 7 * 13 || count(north) === 7 * 14, `${count(north)} squares`);
});

// -------------------------------------------------------- a database in memory

function airport(ident: string, position: Position, more: Partial<WaypointRecord> = {}): WaypointRecord {
  return { ident, kind: 'airport', position, longestRunwayFt: 5000, hardRunway: true, ...more };
}

const HERE: Position = { lat: 40, lon: -100 };
const ALL = { most: 100, withinNm: 20_000, runwayFt: 3000 };

test('an airport to land on has a hard runway of the length asked for, and the data has to say so', () => {
  assert.equal(hasHardRunway(airport('A', HERE, { longestRunwayFt: 3000 }), 3000), true, 'just long enough');
  assert.equal(hasHardRunway(airport('A', HERE, { longestRunwayFt: 2999 }), 3000), false);
  assert.equal(hasHardRunway(airport('A', HERE, { longestRunwayFt: 2999 }), 2999), true, 'the length is the one asked for');
  assert.equal(hasHardRunway(airport('A', HERE, { hardRunway: false }), 3000), false, 'soft');
  assert.equal(hasHardRunway({ ident: 'A', kind: 'airport', position: HERE, longestRunwayFt: 9000 }, 3000), false, 'the data does not say what the runway is made of');
  assert.equal(hasHardRunway({ ident: 'A', kind: 'airport', position: HERE, hardRunway: true }, 3000), false, 'nor how long it is');
  assert.equal(hasHardRunway({ ident: 'A', kind: 'airport', position: HERE }, 0), false);
  assert.equal(hasHardRunway({ ...airport('RW09', HERE), kind: 'runway' }, 3000), false, 'a runway is not an airport');
});

test('the nearest airports of a database in memory: nearest first, as many as asked for, and no farther than asked for', () => {
  const places = [
    airport('FAR', advance(HERE, 10, 300)),
    airport('NEAR', advance(HERE, 200, 20)),
    airport('SHORT', advance(HERE, 90, 5), { longestRunwayFt: 2500 }),
    airport('GRASS', advance(HERE, 180, 6), { hardRunway: false }),
    airport('MID', advance(HERE, 300, 100), { continuation: [{ ident: 'RW18', kind: 'runway', airport: 'MID', position: advance(HERE, 300, 1) }] }),
    airport('AT', HERE),
    { ident: 'VOR', kind: 'vor', position: advance(HERE, 0, 1), longestRunwayFt: 9000, hardRunway: true } as WaypointRecord,
  ];
  const nav = new MemoryNavSource(places);
  const idents = (limits: typeof ALL, near: Position = HERE): string => nav.nearestAirports(near, limits).map((record) => record.ident).join(' ');
  assert.equal(idents(ALL), 'AT NEAR MID FAR', 'no runway too short, no soft one, and nothing that is no airport');
  assert.equal(idents({ ...ALL, most: 2 }), 'AT NEAR');
  assert.equal(idents({ ...ALL, most: 0 }), '');
  assert.equal(idents({ ...ALL, withinNm: 100.001 }), 'AT NEAR MID');
  assert.equal(idents({ ...ALL, withinNm: 99.999 }), 'AT NEAR');
  assert.equal(idents({ ...ALL, withinNm: 0 }), 'AT', 'an airport the position is at is within any distance');
  assert.equal(idents({ ...ALL, runwayFt: 2500 }), 'AT SHORT NEAR MID FAR');
  assert.equal(idents({ ...ALL, runwayFt: 5001 }), '');
  assert.equal(idents(ALL, advance(HERE, 10, 290)), 'FAR MID AT NEAR', 'from somewhere else, another order');
  // The record is the database's own, with what an airport lists.
  assert.equal(nav.nearestAirports(HERE, ALL)[2], places[4]);
  assert.deepEqual(EMPTY_NAV_SOURCE.nearestAirports(HERE, ALL), []);
});
