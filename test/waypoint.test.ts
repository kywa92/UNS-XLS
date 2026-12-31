/**
 * DATABASE WPT beyond what INITIALIZATION exercises:
 * the line select keys' second lines, taking the cursor off again, and an
 * airport with more runways and markers than one page of the list holds.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { WaypointRecord } from '../src/core/navdb/types.ts';
import { MemoryNavSource } from '../src/core/navdb/types.ts';
import { dm, fixtureNav } from './fixtures/nav.ts';
import { carets, cursorBox, line, poweredUnit, press, type } from './support/unit.ts';

/** An invented airport with eleven runway records: one full list page and three on the next. */
function bigAirport(): WaypointRecord {
  const runways: WaypointRecord[] = [];
  for (let n = 1; n <= 11; n++) {
    runways.push({ ident: `RW${String(n).padStart(2, '0')}`, kind: 'runway', airport: 'ZZZZ', position: { lat: dm(10, n), lon: dm(20, n) } });
  }
  return { ident: 'ZZZZ', kind: 'airport', position: { lat: 10, lon: 20 }, continuation: runways };
}

test('a line select key serves both of its lines, then takes the cursor away', () => {
  const { cdu } = poweredUnit({ nav: fixtureNav() });
  type(cdu, 'KSNA');
  cdu.press('ENTER');

  cdu.press('L4');
  assert.deepEqual(cursorBox(cdu), ['7:0:OM19R']);
  assert.equal(line(cdu, 3), 'WAYPOINT        OM19R   ');
  assert.equal(line(cdu, 5), '   POS     N 33 46.70   ');

  cdu.press('L4'); // the key's second line
  assert.deepEqual(cursorBox(cdu), ['8:0:RW01L']);
  assert.equal(line(cdu, 3), 'WAYPOINT        RW01L   ');

  cdu.press('L4');
  assert.deepEqual(cursorBox(cdu), []);
});

test('with the cursor off the list the airport itself is on show again, and ENTER takes it', () => {
  const { cdu } = poweredUnit({ nav: fixtureNav() });
  type(cdu, 'KSNA');
  press(cdu, 'ENTER', 'R4');
  assert.equal(line(cdu, 3), 'WAYPOINT        RW19R   ');

  cdu.press('R4'); // R4 has one line here, so a second press removes the cursor
  assert.deepEqual(cursorBox(cdu), []);
  assert.equal(line(cdu, 3), 'WAYPOINT        KSNA    ');
  assert.equal(line(cdu, 4), '                ARP     ');
  assert.equal(line(cdu, 5), '   POS     N 33 40.50   ');

  cdu.press('ENTER');
  assert.equal(cdu.snapshot().pageId, 'INITIALIZATION');
  assert.equal(line(cdu, 6), '   IDENT  KSNA          ');
  assert.equal(line(cdu, 7), '   POS  N 33 40.50      ');
});

test('moving the cursor from one list entry to another changes the record on show', () => {
  const { cdu } = poweredUnit({ nav: fixtureNav() });
  type(cdu, 'KSNA');
  press(cdu, 'ENTER', 'R4', 'L5');
  assert.deepEqual(cursorBox(cdu), ['9:0:RW01R']);
  assert.equal(line(cdu, 3), 'WAYPOINT        RW01R   ');
  assert.equal(line(cdu, 5), '   POS     N 33 40.05   ');
  press(cdu, 'L5', 'ENTER'); // RW19L, the key's second line
  assert.equal(line(cdu, 6), '   IDENT  RW19L         ');
});

test('a list entry cannot be typed over', () => {
  const { cdu } = poweredUnit({ nav: fixtureNav() });
  type(cdu, 'KSNA');
  cdu.press('ENTER');
  type(cdu, 'X'); // left over on the scratchpad
  cdu.press('R4');
  assert.equal(cdu.snapshot().pageId, 'DATABASE_WPT');
  assert.equal(cdu.snapshot().buffer, 'X', 'the text is kept');
  assert.equal(cdu.snapshot().notice, 'SELECT WITH LINE KEY');
  cdu.press('BACK'); // erase it
  cdu.press('ENTER'); // the cursor went to the entry, so this takes the runway
  assert.equal(cdu.snapshot().pageId, 'INITIALIZATION');
  assert.equal(line(cdu, 6), '   IDENT  RW19R         ');
});

test('a list longer than eight entries is paged with PRV and NXT', () => {
  const { cdu } = poweredUnit({ nav: new MemoryNavSource([bigAirport()]) });
  type(cdu, 'ZZZZ');
  cdu.press('ENTER');
  assert.equal(line(cdu, 1), '  DATABASE WPT   1/1    ');
  assert.equal(line(cdu, 7), 'RW01            RW05    ');
  assert.equal(line(cdu, 8), 'RW02            RW06    ');
  assert.equal(line(cdu, 9), 'RW03            RW07    ');
  assert.equal(line(cdu, 10), 'RW04            RW08    ');
  assert.deepEqual(carets(cdu), ['L4', 'L5', 'R4', 'R5']);

  press(cdu, 'R5', 'R5'); // the last entry of the first page
  assert.deepEqual(cursorBox(cdu), ['10:16:RW08']);
  assert.equal(line(cdu, 3), 'WAYPOINT        RW08    ');
  assert.equal(line(cdu, 4), '                ZZZZ    ');

  cdu.press('NXT');
  assert.equal(line(cdu, 7), 'RW09                    ');
  assert.equal(line(cdu, 8), 'RW10                    ');
  assert.equal(line(cdu, 9), 'RW11                    ');
  assert.equal(line(cdu, 10), '                        ');
  assert.deepEqual(carets(cdu), ['L4', 'L5']);
  assert.deepEqual(cursorBox(cdu), [], 'the cursor does not follow to another page');
  assert.equal(line(cdu, 3), 'WAYPOINT        ZZZZ    ', 'so the airport is on show again');

  cdu.press('R4'); // nothing beside that key on this page
  assert.deepEqual(cursorBox(cdu), []);
  cdu.press('L5');
  assert.deepEqual(cursorBox(cdu), ['9:0:RW11']);
  assert.equal(line(cdu, 5), '   POS     N 10 11.00   ');

  cdu.press('NXT'); // two pages: NXT wraps to the first
  assert.equal(line(cdu, 7), 'RW01            RW05    ');
  cdu.press('PRV'); // and PRV wraps back to the last
  assert.equal(line(cdu, 7), 'RW09                    ');

  press(cdu, 'L4', 'L4', 'ENTER'); // RW10
  assert.equal(cdu.snapshot().pageId, 'INITIALIZATION');
  assert.equal(line(cdu, 6), '   IDENT  RW10          ');
  assert.equal(line(cdu, 7), '   POS  N 10 10.00      ');
  assert.equal(line(cdu, 8), '        E020 10.00      ');
});

test('PRV and NXT do nothing on a waypoint page with one record and a short list', () => {
  const { cdu } = poweredUnit({ nav: fixtureNav() });
  type(cdu, 'KSNA');
  press(cdu, 'ENTER', 'R4');
  const before = cursorBox(cdu);
  press(cdu, 'NXT', 'PRV');
  assert.equal(cdu.snapshot().pageId, 'DATABASE_WPT');
  assert.deepEqual(cursorBox(cdu), before, 'the cursor stays where it was');
});
