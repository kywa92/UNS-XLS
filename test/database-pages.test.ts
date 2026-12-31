/**
 * The unit with a navigation database behind it: a small ARINC 424 file, made
 * by hand, is read into a database, and the pages are compared line for line
 * with what they should show for those places.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { EMPTY_NAV_SOURCE, MemoryNavSource } from '../src/core/navdb/types.ts';
import { NavDatabase } from '../src/host/navdb/database.ts';
import { importArinc424 } from '../src/host/navdb/import-arinc424.ts';
import { smallFile } from './support/arinc.ts';
import { cursorBox, line, poweredUnit, press, screenText, type } from './support/unit.ts';

const DAY_MS = 86_400_000;
let folder = '';
let db: NavDatabase;

before(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-pages-'));
  const file = path.join(folder, 'small.dat');
  await writeFile(file, smallFile(), 'latin1');
  await importArinc424({ file, database: path.join(folder, 'small.sqlite') });
  db = NavDatabase.open(path.join(folder, 'small.sqlite'));
});
after(async () => {
  db.close();
  await rm(folder, { recursive: true, force: true });
});

test('an airport from the database: its reference point, then a runway picked from its list', () => {
  const { cdu } = poweredUnit({ nav: db });
  type(cdu, 'KSNA');
  cdu.press('ENTER');
  assert.deepEqual(screenText(cdu), [
    '  DATABASE WPT   1/1    ',
    '                        ',
    'WAYPOINT        KSNA    ',
    '                ARP     ',
    '   POS     N 33 40.50   ',
    '           W117 52.10   ',
    'RW01L                   ',
    'RW01R                   ',
    'RW19L                   ',
    'RW19R                   ',
  ]);

  press(cdu, 'L5', 'L5'); // the second line of the second key on the left
  assert.deepEqual(cursorBox(cdu), ['10:0:RW19R']);
  assert.equal(line(cdu, 3), 'WAYPOINT        RW19R   ');
  assert.equal(line(cdu, 4), '                KSNA    ');
  assert.equal(line(cdu, 5), '   POS     N 33 40.89   ');
  assert.equal(line(cdu, 6), '           W117 51.90   ');

  cdu.press('ENTER');
  assert.equal(cdu.snapshot().pageId, 'INITIALIZATION');
  assert.equal(line(cdu, 6), '   IDENT  RW19R         ');
  assert.equal(line(cdu, 7), '   POS  N 33 40.89      ');
  assert.equal(line(cdu, 8), '        W117 51.90      ');
});

test('a navaid that two countries have: each on its own page, with frequency, variation and elevation', () => {
  const { cdu } = poweredUnit({ nav: db });
  type(cdu, 'TRM');
  cdu.press('ENTER');
  // The unit has no position yet, so the two come in the order the data has them.
  assert.deepEqual(screenText(cdu), [
    '  DATABASE WPT   1/2    ',
    '                        ',
    'WAYPOINT        TRM     ',
    '                USA     ',
    '   POS     N 33 37.70   ',
    '           W116 09.60   ',
    'FREQ            116.20  ',
    'VAR               E 13  ',
    'ELEV              -110  ',
    'NDB-ENTER               ',
  ]);
  cdu.press('NXT');
  assert.deepEqual(screenText(cdu), [
    '  DATABASE WPT   2/2    ',
    '                        ',
    'WAYPOINT        TRM     ',
    '              PORTU     ',
    '   POS     N 38 45.60   ',
    '           W027 05.60   ',
    'FREQ            116.20  ',
    'VAR               W 14  ',
    'ELEV               172  ',
    'NDB-ENTER               ',
  ]);
});

test('with a position, the nearer of two same-named waypoints is shown first', () => {
  const { cdu } = poweredUnit({ nav: db });
  cdu.system.position = { lat: 38.77, lon: -9.13 }; // Lisbon
  type(cdu, 'TRM');
  cdu.press('ENTER');
  assert.equal(line(cdu, 1), '  DATABASE WPT   1/2    ');
  assert.equal(line(cdu, 4), '              PORTU     ');
  cdu.press('PRV'); // and round the other way to the second
  assert.equal(line(cdu, 1), '  DATABASE WPT   2/2    ');
  assert.equal(line(cdu, 4), '                USA     ');
});

test('an NDB shows its frequency in kilohertz, and a plain waypoint has only its position', () => {
  const { cdu } = poweredUnit({ nav: db });
  type(cdu, 'ZZ');
  cdu.press('ENTER');
  assert.deepEqual(screenText(cdu).slice(2), [
    'WAYPOINT        ZZ      ',
    '                USA     ',
    '   POS     N 33 00.00   ',
    '           W117 00.00   ',
    'FREQ               278  ',
    'VAR               E 12  ',
    '                        ',
    'NDB-ENTER               ',
  ]);
  cdu.press('ENTER');
  assert.equal(line(cdu, 6), '   IDENT  ZZ            ');

  const second = poweredUnit({ nav: db }).cdu;
  type(second, 'TESTA');
  second.press('ENTER');
  assert.deepEqual(screenText(second).slice(2), [
    'WAYPOINT        TESTA   ',
    '                USA     ',
    '   POS     N 34 00.00   ',
    '           W118 00.00   ',
    '                        ',
    '                        ',
    '                        ',
    'NDB-ENTER               ',
  ]);
});

test('an identifier the database does not have is still the pilot\'s to define', () => {
  const { cdu } = poweredUnit({ nav: db });
  type(cdu, 'ISNA'); // the DME of the ILS was in the file and is not a waypoint
  cdu.press('ENTER');
  assert.equal(cdu.snapshot().pageId, 'PILOT_WPT');
  assert.equal(line(cdu, 1), '  PILOT ENTERED WPT     ');
});

test('SYSTEM MESSAGES says which data the unit has and when it runs out', () => {
  const { cdu } = poweredUnit({ nav: db });
  cdu.press('MSG');
  assert.deepEqual(screenText(cdu).slice(0, 6), [
    ' SYSTEM MESSAGES   1/2  ',
    '                        ',
    '*ENTRY REQUIRED         ',
    '*NO NAV                 ',
    '*STRG INVALID           ',
    '*NDB- US EXP 21JAN      ',
  ]);
  const database = cdu.system.listMessages().find((message) => message.id === 'NDB');
  assert.deepEqual({ ...database }, { id: 'NDB', text: 'NDB- US EXP 21JAN', kind: 'advisory', lamp: false, color: 'green', isNew: true });
});

test('data that has run out turns its line yellow and flashes the MSG lamp, and so does data not yet in force', () => {
  const { cdu, advance } = poweredUnit({ nav: db });
  press(cdu, 'MSG', 'MSG', 'MSG'); // both message pages seen
  assert.equal(cdu.system.lampState(), 'on', 'ENTRY REQUIRED keeps the lamp on, steadily');

  advance(26 * DAY_MS); // 20 January 2027: the last day
  assert.equal(cdu.system.listMessages().find((message) => message.id === 'NDB')?.color, 'green');
  assert.equal(cdu.system.lampState(), 'on');

  advance(1 * DAY_MS); // 21 January 2027: the next cycle is in force
  const expired = cdu.system.listMessages().find((message) => message.id === 'NDB');
  assert.deepEqual({ ...expired }, { id: 'NDB', text: 'NDB- US EXP 21JAN', kind: 'advisory', lamp: true, color: 'yellow', isNew: true });
  assert.equal(cdu.system.lampState(), 'flash');
  cdu.press('MSG');
  // Under ENTRY REQUIRED, NO NAV and STRG INVALID, which have been seen.
  assert.equal(line(cdu, 5), 'STRG INVALID            ');
  assert.equal(line(cdu, 6), '*NDB- US EXP 21JAN      ');
  press(cdu, 'MSG', 'MSG');
  assert.equal(cdu.system.lampState(), 'on', 'seen, so the lamp is steady again');

  // A unit whose date is before the data's first day: the same warning.
  const early = poweredUnit({ nav: db });
  assert.equal(early.cdu.system.setDate(1, 12, 2026), true);
  early.advance(0);
  assert.equal(early.cdu.system.listMessages().find((message) => message.id === 'NDB')?.color, 'yellow');
  assert.equal(early.cdu.system.setDate(25, 12, 2026), true);
  early.advance(0);
  assert.equal(early.cdu.system.listMessages().find((message) => message.id === 'NDB')?.color, 'green');
});

test('with no database there is no database line, and data that does not say when it ends is named by its cycle', () => {
  const none = poweredUnit().cdu;
  assert.equal(none.system.listMessages().some((message) => message.id === 'NDB'), false);

  const undated = new MemoryNavSource([], '2613', { source: 'TEST', cycle: '2613', coverage: 'WW', effective: null, expires: null });
  const { cdu } = poweredUnit({ nav: undated });
  assert.deepEqual({ ...cdu.system.listMessages().find((message) => message.id === 'NDB') }, { id: 'NDB', text: 'NDB- WW CYC 2613', kind: 'advisory', lamp: false, color: 'green', isNew: true });

  // What a source says about itself goes on the screen, so only what the screen can show is taken from it.
  const odd = new MemoryNavSource([], null, { source: 'TEST', cycle: '26<b>13 and more', coverage: 'the world', effective: null, expires: 'never' });
  assert.equal(poweredUnit({ nav: odd }).cdu.system.listMessages().find((message) => message.id === 'NDB')?.text, 'NDB- WW CYC 2613');
});

test('the database can be changed while the unit runs', () => {
  const { cdu } = poweredUnit();
  let changes = 0;
  cdu.onChange(() => changes++);
  type(cdu, 'KSNA');
  cdu.press('ENTER');
  assert.equal(cdu.snapshot().pageId, 'PILOT_WPT', 'no database: the pilot defines it');
  cdu.press('BACK');

  const before = changes;
  cdu.setNav(db);
  assert.ok(changes > before, 'displays are told');
  assert.equal(cdu.system.listMessages().find((message) => message.id === 'NDB')?.text, 'NDB- US EXP 21JAN');
  assert.equal(cdu.system.findWaypoint('KSNA')[0]?.kind, 'airport');

  cdu.setNav(EMPTY_NAV_SOURCE);
  assert.equal(cdu.system.listMessages().some((message) => message.id === 'NDB'), false);
  assert.equal(cdu.system.findWaypoint('KSNA').length, 0);
});

test('switching the unit off and on brings the database line back as new', () => {
  const { cdu, advance } = poweredUnit({ nav: db, holdsNeedConfirmation: false });
  press(cdu, 'MSG', 'MSG', 'MSG');
  assert.equal(cdu.system.listMessages().find((message) => message.id === 'NDB')?.isNew, false);
  cdu.keyDown('ON');
  advance(3100);
  cdu.keyUp('ON');
  advance(3000);
  assert.equal(cdu.snapshot().power, 'off');
  cdu.press('ON');
  advance(1100);
  assert.equal(cdu.snapshot().pageId, 'INITIALIZATION');
  assert.deepEqual(cdu.system.listMessages().map((message) => `${message.isNew ? '*' : ''}${message.text}`), ['*ENTRY REQUIRED', '*NO NAV', '*STRG INVALID', '*NDB- US EXP 21JAN']);
});
