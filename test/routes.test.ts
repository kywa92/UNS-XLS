/**
 * Finding the way along an airway from one fix to another. The airways here
 * are made by hand.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AirwaySegment, PlaceRef } from '../src/core/navdb/routes.ts';
import { alongAirway, LEG_PATHS } from '../src/core/navdb/routes.ts';

function place(ident: string, index = 0): PlaceRef {
  return { ident, region: 'K2', kind: 'fix', position: { lat: 30 + index, lon: -100 } };
}

/** An airway through the given fixes, in order. A `|` breaks it: the airway does not join the fixes on either side. */
function airway(name: string, fixes: string, direction = ''): AirwaySegment[] {
  const segments: AirwaySegment[] = [];
  const names = fixes.split(' ');
  for (let i = 0; i + 1 < names.length; i++) {
    const from = names[i] as string;
    const to = names[i + 1] as string;
    if (from === '|' || to === '|') continue;
    segments.push({
      airway: name,
      from: place(from, i),
      to: place(to, i + 1),
      routeType: 'O',
      level: 'L',
      direction,
      course: 360,
      courseAtEnd: 360,
      distance: 60,
      minimumAltitude: 3000,
      minimumAltitude2: null,
      maximumAltitude: 17500,
    });
  }
  return segments;
}

const names = (way: PlaceRef[] | null): string | null => (way === null ? null : way.map((fix) => fix.ident).join(' '));

test('the way along an airway is every fix from the one to the other, both ends included', () => {
  const v1 = airway('V1', 'ALPHA BRAVO CHARL DELTA ECHOO');
  assert.equal(names(alongAirway(v1, 'BRAVO', 'DELTA')), 'BRAVO CHARL DELTA');
  assert.equal(names(alongAirway(v1, 'ALPHA', 'ECHOO')), 'ALPHA BRAVO CHARL DELTA ECHOO');
  assert.equal(names(alongAirway(v1, 'CHARL', 'DELTA')), 'CHARL DELTA');
  // The fixes come with where they are.
  assert.deepEqual(alongAirway(v1, 'BRAVO', 'CHARL')?.[1], place('CHARL', 2));
});

test('an airway is flown either way unless it says otherwise', () => {
  const v1 = airway('V1', 'ALPHA BRAVO CHARL DELTA');
  assert.equal(names(alongAirway(v1, 'DELTA', 'ALPHA')), 'DELTA CHARL BRAVO ALPHA');

  const forward = airway('J1', 'ALPHA BRAVO CHARL', 'F');
  assert.equal(names(alongAirway(forward, 'ALPHA', 'CHARL')), 'ALPHA BRAVO CHARL');
  assert.equal(alongAirway(forward, 'CHARL', 'ALPHA'), null, 'only in the order it is listed');

  const backward = airway('J2', 'ALPHA BRAVO CHARL', 'B');
  assert.equal(alongAirway(backward, 'ALPHA', 'CHARL'), null);
  assert.equal(names(alongAirway(backward, 'CHARL', 'ALPHA')), 'CHARL BRAVO ALPHA');
});

test('there is no way across a gap, to a fix the airway does not have, or from a fix to itself', () => {
  const broken = airway('J10', 'ALPHA BRAVO CHARL | DELTA ECHOO');
  assert.equal(alongAirway(broken, 'ALPHA', 'ECHOO'), null);
  assert.equal(names(alongAirway(broken, 'ALPHA', 'CHARL')), 'ALPHA BRAVO CHARL');
  assert.equal(names(alongAirway(broken, 'ECHOO', 'DELTA')), 'ECHOO DELTA');
  assert.equal(alongAirway(broken, 'ALPHA', 'ZULUU'), null);
  assert.equal(alongAirway(broken, 'ZULUU', 'ALPHA'), null);
  assert.equal(alongAirway(broken, 'BRAVO', 'BRAVO'), null);
  assert.equal(alongAirway([], 'ALPHA', 'BRAVO'), null);
});

test('two airways of one name, in two parts of the world, do not lead into each other', () => {
  // The contiguous United States and Hawaii each have a V2.
  const both = [...airway('V2', 'SEA ELN GEG MSO'), ...airway('V2', 'HNL CKH MUE ITO')];
  assert.equal(names(alongAirway(both, 'SEA', 'MSO')), 'SEA ELN GEG MSO');
  assert.equal(names(alongAirway(both, 'ITO', 'HNL')), 'ITO MUE CKH HNL');
  assert.equal(alongAirway(both, 'SEA', 'HNL'), null);
});

test('an airway filed in two parts that share a fix is one airway', () => {
  // As the FAA's file has an airway that crosses from one area into another: the fix on the line is in both parts.
  const twoParts = [...airway('A342', 'ONEEE TWOOO THREE'), ...airway('A342', 'THREE FOURR FIVEE')];
  assert.equal(names(alongAirway(twoParts, 'ONEEE', 'FIVEE')), 'ONEEE TWOOO THREE FOURR FIVEE');
  assert.equal(names(alongAirway(twoParts, 'FOURR', 'TWOOO')), 'FOURR THREE TWOOO');
});

test('where an airway forks, the way with the fewest fixes is taken', () => {
  const forked = [...airway('T1', 'ALPHA BRAVO CHARL DELTA ECHOO'), ...airway('T1', 'BRAVO ECHOO')];
  assert.equal(names(alongAirway(forked, 'ALPHA', 'ECHOO')), 'ALPHA BRAVO ECHOO');
});

test('there are 23 kinds of leg', () => {
  assert.equal(LEG_PATHS.length, 23);
  assert.equal(new Set(LEG_PATHS).size, 23);
});
