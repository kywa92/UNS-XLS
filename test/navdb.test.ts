/**
 * The navigation database in the host: the file of SQLite, the import of an
 * ARINC 424 file into it, and the manager that decides which database the
 * unit uses. Every file is made here, by hand, in a folder of its own; the
 * last test alone reads real data, and only where that happens to exist.
 */

import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';

import { advance } from '../src/core/geo/course.ts';
import type { Position } from '../src/core/geo/position.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import { alongAirway } from '../src/core/navdb/routes.ts';
import type { AirportLimits, NavDataInfo, NavSource, WaypointRecord } from '../src/core/navdb/types.ts';
import { EMPTY_NAV_SOURCE, MemoryNavSource } from '../src/core/navdb/types.ts';
import type { NavFix } from '../src/host/navdb/database.ts';
import { gridCell, MOST_SAME_NAMED, NAV_SCHEMA_VERSION, NavDatabase, NavDatabaseError, NavDatabaseWriter } from '../src/host/navdb/database.ts';
import { importArinc424, NavImportError, readArincHeader } from '../src/host/navdb/import-arinc424.ts';
import { NavDataManager } from '../src/host/navdb/manager.ts';
import { isNavDatabaseName, navDatabaseName } from '../src/host/navdb/names.ts';
import { dm } from './fixtures/nav.ts';
import { airwayLine, arincLine, FAA_HEADER, fileWithRoutes, KSNA_AIRPORT, legLine, smallFile, TRM_USA } from './support/arinc.ts';

let folder = '';
let made = 0;
/** A path in this test's folder that nothing else uses. */
const fresh = (name: string): string => path.join(folder, `${++made}-${name}`);

before(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-navdb-'));
});
after(async () => {
  await rm(folder, { recursive: true, force: true });
});

const INFO: NavDataInfo = { source: 'TEST DATA', cycle: '2613', coverage: 'WW', effective: '2026-12-24', expires: '2027-01-21' };
const READ = { importedAt: '2026-12-25T18:42:00.000Z', fileName: 'made-by-hand.dat', fileBytes: 1234, fileChanged: '2026-12-03T12:18:09.000Z' };
const KSNA_POSITION = { lat: dm(33, 40.5), lon: dm(-117, 52.1) };
const LISBON = { lat: 38.77, lon: -9.13 };

function fix(given: Partial<NavFix> & Pick<NavFix, 'ident' | 'kind'>): NavFix {
  return { region: 'K2', area: 'USA', airport: null, position: { lat: 33, lon: -117 }, name: null, frequency: null, variation: null, elevation: null, navaidClass: null, runwayFeet: null, runwaySurface: null, ...given };
}

/** A finished database holding the given records. */
function database(file: string, fixes: readonly NavFix[], info: NavDataInfo = INFO): string {
  const writer = new NavDatabaseWriter(file);
  for (const one of fixes) writer.add(one);
  writer.finish(info, READ);
  return file;
}

const TRM_FIXES: readonly NavFix[] = [
  fix({ ident: 'TRM', kind: 'vor', region: 'K2', position: { lat: dm(33, 37.7), lon: dm(-116, 9.6) }, name: 'THERMAL', frequency: 116.2, variation: 13, elevation: -110, navaidClass: 'VTHW' }),
  fix({ ident: 'TRM', kind: 'vor', region: 'LP', area: 'EUR', position: { lat: dm(38, 45.6), lon: dm(-27, 5.6) }, name: 'TERCEIRA', frequency: 116.2, variation: -14, elevation: 172, navaidClass: 'VDHW' }),
];

function partFiles(): string[] {
  return readdirSync(folder).filter((name) => name.endsWith('.part'));
}

// ------------------------------------------------------------ the database

test('a database that was written says what it holds when it is opened', () => {
  const file = database(fresh('written.sqlite'), [...TRM_FIXES, fix({ ident: 'KSNA', kind: 'airport', position: KSNA_POSITION })]);
  const db = NavDatabase.open(file);
  try {
    assert.deepEqual(db.info, INFO);
    assert.deepEqual({ ...db.imported }, READ);
    assert.deepEqual(db.counts(), { airport: 1, vor: 2 });
    assert.equal(db.find('NOSUCH', null).length, 0);
  } finally {
    db.close();
  }
  assert.deepEqual(partFiles(), [], 'nothing unfinished is left beside it');
});

test('a place whose data has no region, or something that is none, has none', () => {
  const db = NavDatabase.open(database(fresh('regions.sqlite'), [fix({ ident: 'NONE', kind: 'fix', region: '' }), fix({ ident: 'ODD', kind: 'fix', region: 'k2' }), fix({ ident: 'LONG', kind: 'fix', region: 'K22' }), fix({ ident: 'GOOD', kind: 'fix', region: 'P8' })]));
  try {
    assert.deepEqual(['NONE', 'ODD', 'LONG', 'GOOD'].map((ident) => db.find(ident, null)[0]?.icaoRegion), [undefined, undefined, undefined, 'P8']);
  } finally {
    db.close();
  }
});

test('same-named waypoints come nearest first, each with the country the unit shows', () => {
  const db = NavDatabase.open(database(fresh('trm.sqlite'), TRM_FIXES));
  try {
    const fromKsna = db.find('TRM', KSNA_POSITION);
    assert.deepEqual(fromKsna.map((record) => record.region), ['USA', 'PORTU']);
    assert.deepEqual(fromKsna[0], {
      ident: 'TRM',
      kind: 'vor',
      position: { lat: dm(33, 37.7), lon: dm(-116, 9.6) },
      region: 'USA',
      // The data's own two characters for where it is, which the unit does not show and a flight plan file of MSFS asks for.
      icaoRegion: 'K2',
      name: 'THERMAL',
      frequency: 116.2,
      variation: 13,
      elevation: -110,
    });
    assert.deepEqual(fromKsna.map((record) => record.icaoRegion), ['K2', 'LP']);
    assert.deepEqual(db.find('TRM', LISBON).map((record) => record.region), ['PORTU', 'USA']);
    // With no position to measure from, they come in the order the data has them.
    assert.deepEqual(db.find('TRM', null).map((record) => record.region), ['USA', 'PORTU']);
  } finally {
    db.close();
  }
});

test('an airport comes with its runways in the order the unit lists them, and a runway with its airport', () => {
  const db = NavDatabase.open(
    database(fresh('airport.sqlite'), [
      fix({ ident: 'KSNA', kind: 'airport', position: KSNA_POSITION, name: 'JOHN WAYNE/ORANGE COUNTY', variation: 12, elevation: 56 }),
      fix({ ident: 'RW19R', kind: 'runway', airport: 'KSNA', position: { lat: dm(33, 40.89), lon: dm(-117, 51.9) }, elevation: 54 }),
      fix({ ident: 'RW01L', kind: 'runway', airport: 'KSNA', position: { lat: dm(33, 40.11), lon: dm(-117, 52.3) } }),
      fix({ ident: 'OM19R', kind: 'marker', airport: 'KSNA', position: { lat: dm(33, 46.7), lon: dm(-117, 48.3) } }),
      fix({ ident: 'TESTB', kind: 'fix', airport: 'KSNA', position: { lat: 33.5, lon: -117.5 } }),
      // Another airport of the same name in another part of the world, and its runway.
      fix({ ident: 'KSNA', kind: 'airport', region: 'ZZ', area: 'XXX', position: { lat: -10, lon: 100 } }),
      fix({ ident: 'RW09', kind: 'runway', region: 'ZZ', area: 'XXX', airport: 'KSNA', position: { lat: -10, lon: 100.01 } }),
    ]),
  );
  try {
    const [here, there] = db.find('KSNA', KSNA_POSITION);
    assert.equal(here?.kind, 'airport');
    assert.deepEqual(here?.continuation?.map((record) => record.ident), ['OM19R', 'RW01L', 'RW19R']);
    assert.deepEqual(here?.continuation?.map((record) => record.airport), ['KSNA', 'KSNA', 'KSNA']);
    assert.deepEqual(there?.continuation?.map((record) => record.ident), ['RW09'], 'each airport has its own runways only');
    assert.equal(there?.region, 'ZZ');

    const [runway] = db.find('RW19R', null);
    assert.equal(runway?.airport, 'KSNA');
    assert.equal(runway?.elevation, 54);
    assert.equal(runway?.continuation, undefined);

    // A waypoint that belongs to an airport is shown like any other waypoint, by where in the world it is.
    const [terminal] = db.find('TESTB', null);
    assert.equal(terminal?.airport, undefined);
    assert.equal(terminal?.region, 'USA');
  } finally {
    db.close();
  }
});

test(`no more than ${MOST_SAME_NAMED} same-named records are given, and they are the nearest`, () => {
  const runways: NavFix[] = [];
  for (let n = 0; n < 150; n++) runways.push(fix({ ident: 'RW18', kind: 'runway', airport: `A${String(n).padStart(3, '0')}`, position: { lat: 10 + n * 0.1, lon: 20 } }));
  const db = NavDatabase.open(database(fresh('many.sqlite'), runways));
  try {
    const found = db.find('RW18', { lat: 25, lon: 20 }); // the last one written is the nearest
    assert.equal(found.length, MOST_SAME_NAMED);
    assert.equal(found[0]?.airport, 'A149');
    assert.equal(found[1]?.airport, 'A148');
    assert.equal(found.at(-1)?.airport, 'A051');
    assert.equal(db.find('RW18', null).length, MOST_SAME_NAMED);
  } finally {
    db.close();
  }
});

test('a database that is given up leaves nothing, and what was there before stays', () => {
  const file = database(fresh('kept.sqlite'), TRM_FIXES);
  const writer = new NavDatabaseWriter(file);
  writer.add(fix({ ident: 'OTHER', kind: 'fix' }));
  assert.equal(writer.count, 1);
  writer.abandon();
  writer.abandon(); // twice does no harm
  assert.deepEqual(partFiles(), []);
  assert.throws(() => writer.add(fix({ ident: 'LATE', kind: 'fix' })), /finished/);
  const db = NavDatabase.open(file);
  assert.equal(db.find('TRM', null).length, 2);
  assert.equal(db.find('OTHER', null).length, 0);
  db.close();
});

test('a finished database takes the place of the one that was there', () => {
  const file = database(fresh('replaced.sqlite'), TRM_FIXES);
  database(file, [fix({ ident: 'NEWER', kind: 'fix' })], { ...INFO, cycle: '2701' });
  const db = NavDatabase.open(file);
  assert.equal(db.info.cycle, '2701');
  assert.equal(db.find('TRM', null).length, 0);
  assert.equal(db.find('NEWER', null).length, 1);
  db.close();
  assert.deepEqual(partFiles(), []);
});

test('the writer does not take a position that is not on the earth', () => {
  const writer = new NavDatabaseWriter(fresh('range.sqlite'));
  for (const position of [{ lat: 91, lon: 0 }, { lat: 0, lon: 181 }, { lat: Number.NaN, lon: 0 }, { lat: 0, lon: Number.POSITIVE_INFINITY }]) {
    assert.throws(() => writer.add(fix({ ident: 'BAD', kind: 'fix', position })), RangeError);
  }
  writer.abandon();
});

test('every position has its one-degree square', () => {
  assert.equal(gridCell({ lat: -90, lon: -180 }), 0);
  assert.equal(gridCell({ lat: -90, lon: 179.9 }), 359);
  assert.equal(gridCell({ lat: 0.5, lon: 0.5 }), 90 * 360 + 180);
  assert.equal(gridCell({ lat: 33.67, lon: -117.87 }), 123 * 360 + 62);
  // The pole and the date line belong to the last square, not to one beyond it.
  assert.equal(gridCell({ lat: 90, lon: 180 }), 179 * 360 + 359);
});

test('a file that is no database, one of another version and one that is not there are each refused in plain words', async () => {
  const garbage = fresh('garbage.sqlite');
  await writeFile(garbage, 'this is not a database, it is a sentence');
  assert.throws(() => NavDatabase.open(garbage), (error) => error instanceof NavDatabaseError && /not a navigation database/.test(error.message));

  const empty = fresh('empty.sqlite');
  await writeFile(empty, '');
  assert.throws(() => NavDatabase.open(empty), NavDatabaseError);

  const other = fresh('other-version.sqlite');
  const raw = new DatabaseSync(other);
  raw.exec(`create table meta (key text primary key, value text not null); insert into meta values ('schema', '${NAV_SCHEMA_VERSION + 1}'), ('cycle', '2613')`);
  raw.close();
  assert.throws(() => NavDatabase.open(other), (error) => error instanceof NavDatabaseError && /another version/.test(error.message));
  // The layout before this one had nothing of an airport's runway: a file of it has to be made again.
  assert.equal(NAV_SCHEMA_VERSION, 3);
  const older = fresh('older-version.sqlite');
  const old = new DatabaseSync(older);
  old.exec("create table meta (key text primary key, value text not null); insert into meta values ('schema', '2'), ('cycle', '2613')");
  old.close();
  assert.throws(() => NavDatabase.open(older), (error) => error instanceof NavDatabaseError && /another version.*Import the data again/.test(error.message));

  const noCycle = fresh('no-cycle.sqlite');
  const second = new DatabaseSync(noCycle);
  second.exec(`create table meta (key text primary key, value text not null); insert into meta values ('schema', '${NAV_SCHEMA_VERSION}'), ('cycle', 'soon')`);
  second.close();
  assert.throws(() => NavDatabase.open(noCycle), (error) => error instanceof NavDatabaseError && /which cycle/.test(error.message));

  const noTable = fresh('no-table.sqlite');
  const third = new DatabaseSync(noTable);
  third.exec(`create table meta (key text primary key, value text not null); insert into meta values ('schema', '${NAV_SCHEMA_VERSION}'), ('cycle', '2613')`);
  third.close();
  assert.throws(() => NavDatabase.open(noTable), (error) => error instanceof NavDatabaseError && /not a navigation database/.test(error.message));

  assert.throws(() => NavDatabase.open(fresh('missing.sqlite')), (error) => error instanceof NavDatabaseError && /cannot be opened/.test(error.message));
  assert.throws(() => NavDatabase.open(folder), NavDatabaseError, 'a folder');
});

test('what the file says about itself is checked before it is believed', () => {
  const file = database(fresh('meta.sqlite'), TRM_FIXES);
  const raw = new DatabaseSync(file);
  raw.exec(`update meta set value = 'the whole world, more or less' where key = 'coverage'; update meta set value = 'next week' where key = 'expires'; update meta set value = '${'S'.repeat(500)}' where key = 'source'`);
  raw.close();
  const db = NavDatabase.open(file);
  assert.equal(db.info.coverage, 'WW');
  assert.equal(db.info.expires, null);
  assert.equal(db.info.effective, '2026-12-24');
  assert.equal(db.info.source.length, 40);
  db.close();
});

test('rows that cannot be right are left out, and the rest are found', () => {
  const file = database(fresh('rows.sqlite'), [fix({ ident: 'GOOD', kind: 'fix', position: { lat: 1, lon: 2 } })]);
  const raw = new DatabaseSync(file);
  raw.exec(`
    insert into fix (ident, kind, region, area, lat, lon, cell) values ('GOOD', 'banana', 'K2', 'USA', 1, 2, 0);
    insert into fix (ident, kind, region, area, lat, lon, cell) values ('GOOD', 'fix', 'K2', 'USA', 200, 2, 0);
    insert into fix (ident, kind, region, area, lat, lon, cell) values ('GOOD', 'fix', 'K2', 'USA', 1, -500, 0);
    insert into fix (ident, kind, region, area, lat, lon, cell, frequency, airport) values ('GOOD', 'vor', 'K2', 'USA', 3, 4, 0, 9e999, '../../etc');
    insert into fix (ident, kind, region, area, lat, lon, cell) values ('not one', 'fix', 'K2', 'USA', 1, 2, 0);
    insert into fix (ident, kind, region, area, lat, lon, cell, airport) values ('RW09', 'runway', 'K2', 'USA', 5, 6, 0, '../../etc');
  `);
  raw.close();
  const db = NavDatabase.open(file);
  const found = db.find('GOOD', null);
  assert.deepEqual(found.map((record) => `${record.kind} ${record.position.lat},${record.position.lon}`), ['fix 1,2', 'vor 3,4']);
  assert.equal(found[1]?.frequency, undefined, 'a frequency that is no number is left out');
  assert.equal(found[1]?.airport, undefined);
  assert.deepEqual(db.find('not one', null), [], 'what is no identifier is not a place');
  assert.deepEqual(db.find('RW09', null).map((record) => `${record.kind} ${String(record.airport)}`), ['runway undefined'], 'an airport that is no identifier is left out, and the runway kept');
  db.close();
});

test('what the database says of an airport\'s runway is checked too, and an airport of which it says too little is not one to land on', () => {
  const at = (ident: string, nm: number, runwayFeet: number | null, runwaySurface: string | null): NavFix => fix({ ident, kind: 'airport', position: advance(KSNA_POSITION, 90, nm), runwayFeet, runwaySurface });
  const file = database(fresh('runways.sqlite'), [
    at('KHARD', 1, 3000, 'H'),
    at('KSOFT', 2, 9000, 'S'),
    at('KLAKE', 3, 9000, 'W'),
    at('KUNKN', 4, 9000, 'U'),
    at('KNONE', 5, 9000, null),
    at('KNOLEN', 6, null, 'H'),
    at('KZERO', 7, 0, 'H'),
    at('KSHORT', 8, 2999, 'H'),
    at('KLOWER', 9, 9000, 'h'),
    at('KHALF', 10, 4000.4, 'H'),
    at('KONE', 11, 1, 'H'),
    fix({ ident: 'RW09', kind: 'runway', airport: 'KHARD', position: advance(KSNA_POSITION, 90, 1), runwayFeet: 3000, runwaySurface: 'H' }),
  ]);
  const db = NavDatabase.open(file);
  try {
    const limits = { most: 20, withinNm: 100, runwayFt: 3000 };
    assert.deepEqual(db.nearestAirports(KSNA_POSITION, limits).map((record) => record.ident), ['KHARD', 'KHALF'], 'hard, and long enough');
    const told = (ident: string): string => {
      const record = db.find(ident, null)[0];
      return `${String(record?.longestRunwayFt)} ${String(record?.hardRunway)}`;
    };
    assert.equal(told('KHARD'), '3000 true');
    assert.equal(told('KSOFT'), '9000 false');
    assert.equal(told('KLAKE'), '9000 false', 'water is not hard');
    assert.equal(told('KUNKN'), '9000 undefined', 'the data says that it does not know');
    assert.equal(told('KNONE'), '9000 undefined');
    assert.equal(told('KNOLEN'), 'undefined true');
    assert.equal(told('KZERO'), 'undefined true', 'a runway of no length is no length');
    assert.equal(told('KLOWER'), '9000 undefined', 'a letter that is none of the three');
    assert.equal(told('KHALF'), '4000 true', 'whole feet');
    assert.equal(told('KONE'), '1 true', 'a foot is a length');
    assert.equal(db.find('KSOFT', null)[0]?.continuation, undefined, 'an airport with no runway in the data lists none');
    // An airport comes with its runways, and a runway says nothing of itself that the unit shows.
    const [hard] = db.nearestAirports(KSNA_POSITION, limits);
    assert.deepEqual(hard?.continuation?.map((record) => `${record.ident} ${String(record.longestRunwayFt)} ${String(record.hardRunway)}`), ['RW09 undefined undefined']);
    assert.equal(db.find('RW09', null)[0]?.longestRunwayFt, undefined);
  } finally {
    db.close();
  }
  // A database that can no longer be read has no airports either, and a closed one none.
  const gone = NavDatabase.open(file);
  const other = new DatabaseSync(file);
  other.exec('drop table fix');
  other.close();
  assert.deepEqual(gone.nearestAirports(KSNA_POSITION, { most: 9, withinNm: 999, runwayFt: 3000 }), []);
  gone.close();
  assert.deepEqual(gone.nearestAirports(KSNA_POSITION, { most: 9, withinNm: 999, runwayFt: 3000 }), []);
});

test('the nearest airports from the database are those that a look at every airport gives, wherever on earth', () => {
  let seed = 9001;
  const random = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  // Seven hundred airports: thick around one place, thin over the rest of the earth, with some at the poles and on the date line.
  const places: Position[] = [{ lat: 89.7, lon: 20 }, { lat: -89.7, lon: -100 }, { lat: 10, lon: 179.95 }, { lat: 10, lon: -179.95 }, { lat: 10.4, lon: 180 }, { lat: 0, lon: 0 }];
  for (let n = 0; n < 300; n++) places.push(advance({ lat: 48, lon: 11 }, random() * 360, random() * 400));
  while (places.length < 700) places.push({ lat: Math.asin(random() * 2 - 1) * (180 / Math.PI), lon: random() * 360 - 180 });
  const fixes = places.map((position, index): NavFix => {
    const kind = index % 10;
    // Seven in ten are airports to land on. The rest are too short, soft or unknown.
    return fix({ ident: `A${index}`, kind: 'airport', position, runwayFeet: kind === 7 ? 2000 : 3000 + index, runwaySurface: kind === 8 ? 'S' : kind === 9 ? null : 'H' });
  });
  const records = fixes.map((given): WaypointRecord => {
    const record: WaypointRecord = { ident: given.ident, kind: 'airport', position: given.position };
    if (given.runwayFeet !== null) record.longestRunwayFt = given.runwayFeet;
    if (given.runwaySurface !== null) record.hardRunway = given.runwaySurface === 'H';
    return record;
  });
  const memory = new MemoryNavSource(records);
  const db = NavDatabase.open(database(fresh('nearest.sqlite'), fixes));
  try {
    const limits: AirportLimits[] = [
      { most: 9, withinNm: 999, runwayFt: 3000 },
      { most: 3, withinNm: 50, runwayFt: 3000 },
      { most: 40, withinNm: 150, runwayFt: 3200 },
      { most: 5, withinNm: 6000, runwayFt: 3000 },
      { most: 1000, withinNm: 11_000, runwayFt: 0 },
      { most: 0, withinNm: 999, runwayFt: 3000 },
    ];
    const from: Position[] = [{ lat: 48, lon: 11 }, { lat: 89.9, lon: -160 }, { lat: -89.95, lon: 0 }, { lat: 10.1, lon: 179.99 }, { lat: 10.1, lon: -179.99 }, { lat: 0, lon: 0 }, { lat: 90, lon: 0 }, { lat: -90, lon: 180 }];
    for (let n = 0; n < 60; n++) from.push(n % 2 === 0 ? advance({ lat: 48, lon: 11 }, random() * 360, random() * 600) : { lat: random() * 180 - 90, lon: random() * 360 - 180 });
    let listed = 0;
    for (const near of from) {
      for (const limit of limits) {
        const expected = memory.nearestAirports(near, limit).map((record) => record.ident);
        const found = db.nearestAirports(near, limit).map((record) => record.ident);
        assert.deepEqual(found, expected, `from ${JSON.stringify(near)} with ${JSON.stringify(limit)}`);
        listed += found.length;
      }
    }
    assert.ok(listed > 5000, `${listed} airports were listed in all`);
    // What is given is the database's record of the airport, with its position.
    const [nearest] = db.nearestAirports({ lat: 48, lon: 11 }, { most: 1, withinNm: 999, runwayFt: 3000 });
    const same = records.find((record) => record.ident === nearest?.ident);
    assert.ok(nearest !== undefined && same !== undefined && distanceNm(nearest.position, same.position) < 1e-6);
    assert.equal(nearest.longestRunwayFt, same.longestRunwayFt);
    assert.equal(nearest.hardRunway, true);
  } finally {
    db.close();
  }
});

test('a database that can no longer be read finds nothing, and says so once', () => {
  const file = database(fresh('gone-bad.sqlite'), TRM_FIXES);
  const said: string[] = [];
  const db = NavDatabase.open(file, (message) => said.push(message));
  assert.equal(db.find('TRM', null).length, 2);
  const other = new DatabaseSync(file);
  other.exec('drop table fix');
  other.close();
  assert.deepEqual(db.find('TRM', null), []);
  assert.deepEqual(db.find('TRM', KSNA_POSITION), []);
  assert.deepEqual(db.counts(), {});
  assert.equal(said.length, 1);
  assert.match(said[0] ?? '', /^navigation database: cannot be read/);
  db.close();
  db.close(); // twice does no harm
  assert.deepEqual(db.find('TRM', null), [], 'and a closed database finds nothing either');
});

// -------------------------------------------------------------- the import

async function fileOf(text: string, name = 'data.dat'): Promise<string> {
  const file = fresh(name);
  await writeFile(file, text, 'latin1');
  return file;
}

test('a small file is read: what is taken, what is left out and why, and what the data is', async () => {
  const file = await fileOf(smallFile());
  const target = fresh('small.sqlite');
  const result = await importArinc424({ file, database: target, now: () => Date.UTC(2026, 11, 25, 18, 42) });

  assert.deepEqual(result.info, { source: 'FAA CIFP', cycle: '2613', coverage: 'US', effective: '2026-12-24', expires: '2027-01-21' });
  assert.deepEqual(result.taken, { airport: 1, runway: 4, marker: 0, vor: 2, ndb: 1, fix: 2, 'ils-dme': 1 });
  assert.deepEqual(result.leftOut, { 'the same place filed twice': 1 });
  assert.deepEqual(result.routes, { airways: 0, airwaySegments: 0, sids: 0, stars: 0, approaches: 0, legs: 0, localizers: 0, airwaysDropped: 0, proceduresDropped: 0 });
  assert.deepEqual(result.placesNotHeld, { onAirways: 0, asLegFix: 0, asNavaid: 0, asCenter: 0 });
  assert.equal(result.lines, 14);
  assert.equal(result.database, target);

  const db = NavDatabase.open(target);
  try {
    assert.deepEqual(db.info, result.info);
    assert.equal(db.imported.importedAt, '2026-12-25T18:42:00.000Z');
    assert.equal(db.imported.fileName, path.basename(file));
    assert.equal(db.imported.fileBytes, smallFile().length);

    const [airport] = db.find('KSNA', null);
    assert.equal(airport?.kind, 'airport');
    assert.equal(airport?.region, 'USA');
    assert.equal(airport?.name, 'JOHN WAYNE/ORANGE COUNTY');
    assert.equal(airport?.elevation, 56);
    assert.deepEqual(airport?.continuation?.map((record) => record.ident), ['RW01L', 'RW01R', 'RW19L', 'RW19R']);
    // The airport's longest runway and what it is made of, which the closest airports are chosen by.
    assert.equal(airport?.longestRunwayFt, 5700);
    assert.equal(airport?.hardRunway, true);
    assert.deepEqual(db.nearestAirports(KSNA_POSITION, { most: 9, withinNm: 999, runwayFt: 3000 }).map((record) => record.ident), ['KSNA']);
    assert.deepEqual(db.nearestAirports(KSNA_POSITION, { most: 9, withinNm: 999, runwayFt: 5701 }), []);
    // Each runway has its own length in the file, for whatever will want it.
    const raw = new DatabaseSync(target, { readOnly: true });
    const lengths = raw.prepare("select ident, runway_length, runway_surface from fix where kind in ('airport', 'runway') order by ident").all();
    raw.close();
    assert.deepEqual(lengths.map((row) => `${String(row['ident'])} ${String(row['runway_length'])} ${String(row['runway_surface'])}`), ['KSNA 5700 H', 'RW01L 5700 null', 'RW01R 2886 null', 'RW19L 2886 null', 'RW19R 5700 null']);

    assert.deepEqual(db.find('TRM', KSNA_POSITION).map((record) => `${record.region} ${record.frequency} ${record.variation} ${record.elevation} ${record.name}`), ['USA 116.2 13 -110 THERMAL', 'PORTU 116.2 -14 172 TERCEIRA']);
    const [ndb] = db.find('ZZ', null);
    assert.deepEqual([ndb?.kind, ndb?.frequency, ndb?.name], ['ndb', 278, 'INVENTED']);
    assert.equal(db.find('ZZ', null).length, 1, 'filed twice, found once');
    assert.equal(db.find('ISNA', null).length, 0, 'the DME of the ILS is not offered as a waypoint');
    assert.equal(db.counts()['ils-dme'], 1, 'but it is in the database, for the procedures that measure from it');
    assert.deepEqual(db.find('TESTA', null).map((record) => record.kind), ['fix']);
    assert.equal(db.find('TESTA', null)[0]?.name, undefined, 'a name that only repeats the identifier is not kept');
  } finally {
    db.close();
  }
  assert.deepEqual(partFiles(), []);
});

test('a waypoint keeps a name of its own, and not one that only repeats its identifier or is empty', async () => {
  const named = (ident: string, name: string): string => arincLine({ 1: 'SUSAEAENRT', 14: ident, 20: 'K2', 22: '0', 27: 'W', 33: 'N34000000W118000000', 75: 'E0120', 99: name });
  const file = await fileOf(`${[...FAA_HEADER, named('TESTE', 'EAST GATE'), named('TESTF', 'TESTF'), named('TESTG', '')].join('\n')}\n`);
  const target = fresh('names.sqlite');
  await importArinc424({ file, database: target });
  const db = NavDatabase.open(target);
  try {
    assert.deepEqual(['TESTE', 'TESTF', 'TESTG'].map((ident) => String(db.find(ident, null)[0]?.name)), ['EAST GATE', 'undefined', 'undefined']);
  } finally {
    db.close();
  }
});

test('records that cannot be right are counted, and the import goes on', async () => {
  const badAirport = KSNA_AIRPORT.replace('KSNA', 'KBAD').replace('N33403000', 'N99403000');
  const short = TRM_USA.slice(0, 90);
  const waterRunway = arincLine({ 1: 'SUSAP KSNAK2GNE', 22: '0', 33: 'N33400660W117521800' });
  const file = await fileOf(smallFile([badAirport, short, waterRunway, '', 'a line of something else']));
  const result = await importArinc424({ file, database: fresh('bad-records.sqlite') });
  assert.deepEqual(result.leftOut, {
    'the same place filed twice': 1,
    'airport: not usable': 1,
    'a line too short to be a record': 1,
    'runway: not usable': 1,
  });
  assert.equal(result.taken.airport, 1);
});

test('progress is reported, and ends at the whole file', async () => {
  const many: string[] = [];
  for (let n = 0; n < 3000; n++) {
    const ident = `W${String(n).padStart(4, '0')}`;
    many.push(arincLine({ 1: 'SUSAEAENRT', 14: ident, 20: 'K2', 22: '0', 27: 'W', 33: `N${String(10 + (n % 60)).padStart(2, '0')}${String(n % 60).padStart(2, '0')}0000W100000000` }));
  }
  const file = await fileOf(smallFile(many));
  const seen: Array<{ bytesRead: number; bytesTotal: number; taken: number }> = [];
  const result = await importArinc424({ file, database: fresh('progress.sqlite'), onProgress: (progress) => seen.push({ ...progress }) });
  assert.ok(seen.length >= 2 && seen.length <= 110, `${seen.length} reports`);
  for (let i = 1; i < seen.length; i++) assert.ok((seen[i]?.bytesRead ?? 0) >= (seen[i - 1]?.bytesRead ?? 0), 'never backwards');
  const last = seen.at(-1);
  assert.equal(last?.bytesRead, last?.bytesTotal);
  assert.equal(last?.bytesTotal, (await stat(file)).size * 2, 'the file is read twice');
  assert.equal(last?.taken, Object.values(result.taken).reduce((sum, count) => sum + count, 0));
  assert.equal(result.taken.fix, 3002);
});

test('a file with no line end after its last record is read to its last record', async () => {
  const whole = smallFile().slice(0, -1);
  const result = await importArinc424({ file: await fileOf(whole), database: fresh('no-newline.sqlite') });
  assert.equal(result.lines, 14);
  assert.equal(result.leftOut['the same place filed twice'], 1, 'the last line is the NDB filed a second time');

  // And a file that stops in the middle of its last record: that record is counted as one that could not be read.
  const cut = await importArinc424({ file: await fileOf(whole.slice(0, -60)), database: fresh('cut-short.sqlite') });
  assert.equal(cut.leftOut['a line too short to be a record'], 1);
  assert.equal(cut.leftOut['the same place filed twice'], undefined);
  assert.equal(cut.taken.ndb, 1);
});

test('a file with Windows line ends is read the same', async () => {
  const file = await fileOf(smallFile().replace(/\n/g, '\r\n'));
  const result = await importArinc424({ file, database: fresh('crlf.sqlite') });
  assert.deepEqual(result.taken, { airport: 1, runway: 4, marker: 0, vor: 2, ndb: 1, fix: 2, 'ils-dme': 1 });
  assert.equal(result.info.cycle, '2613');
});

test('what is not an ARINC 424 file is refused in plain words, and leaves nothing behind', async () => {
  const cases: Array<[string, string, RegExp]> = [
    ['no header', [KSNA_AIRPORT, TRM_USA].join('\n'), /does not begin as an ARINC 424 file/],
    ['empty', '', /does not begin as an ARINC 424 file/],
    ['something else', 'PK\u0003\u0004 this is a zip file, or a picture, or a letter\n'.repeat(50), /does not begin as an ARINC 424 file/],
    ['one endless line', `${FAA_HEADER.join('\n')}\n${'S'.repeat(5000)}`, /far longer than an ARINC 424 record/],
    ['an endless line in the middle', `${FAA_HEADER.join('\n')}\n${KSNA_AIRPORT}\n${'X'.repeat(200_000)}\n${TRM_USA}\n`, /far longer than an ARINC 424 record/],
    ['a header and nothing to read', `${FAA_HEADER.join('\n')}\n${arincLine({ 1: 'SUSAER', 14: 'J1' })}\n`, /holds no airport, navaid or waypoint/],
  ];
  for (const [name, text, reason] of cases) {
    const target = fresh('refused.sqlite');
    await assert.rejects(importArinc424({ file: await fileOf(text), database: target }), (error) => error instanceof NavImportError && reason.test(error.message), name);
    assert.equal(existsSync(target), false, `${name}: no database`);
  }
  await assert.rejects(importArinc424({ file: folder, database: fresh('folder.sqlite') }), /not a file/);
  await assert.rejects(importArinc424({ file: fresh('missing.dat'), database: fresh('missing.sqlite') }), /cannot be read/);
  assert.deepEqual(partFiles(), []);
});

test('an import that fails leaves the database that was there', async () => {
  const target = fresh('survives.sqlite');
  await importArinc424({ file: await fileOf(smallFile()), database: target });
  await assert.rejects(importArinc424({ file: await fileOf(`${FAA_HEADER.join('\n')}\n${KSNA_AIRPORT}\n${'S'.repeat(5000)}\n`), database: target }), NavImportError);
  const db = NavDatabase.open(target);
  assert.equal(db.find('TRM', null).length, 2);
  db.close();
  assert.deepEqual(partFiles(), []);
});

test('an import that is stopped leaves nothing', async () => {
  const target = fresh('stopped.sqlite');
  await assert.rejects(importArinc424({ file: await fileOf(smallFile()), database: target, signal: AbortSignal.abort() }), (error) => error instanceof NavImportError && /stopped/.test(error.message));
  assert.equal(existsSync(target), false);
  assert.deepEqual(partFiles(), []);
});

test('the header is believed about its date, and a file that is not the FAA\'s is taken for the world', async () => {
  const laterDate = [FAA_HEADER[0] as string, arincLine({ 1: 'HDR04', 39: 'VOLUME 2613  EFFECTIVE 01 JAN 2027' })];
  const believed = await importArinc424({ file: await fileOf(`${laterDate.join('\n')}\n${KSNA_AIRPORT}\n`), database: fresh('date.sqlite') });
  assert.deepEqual([believed.info.effective, believed.info.expires], ['2027-01-01', '2027-01-29']);

  const other = arincLine({ 1: 'HDR01WORLDFILE', 21: '001P0132', 29: '0000001', 36: '2701' });
  const world = await importArinc424({ file: await fileOf(`${other}\n${KSNA_AIRPORT}\n`), database: fresh('world.sqlite') });
  assert.deepEqual(world.info, { source: 'ARINC 424', cycle: '2701', coverage: 'WW', effective: '2027-01-21', expires: '2027-02-18' });

  const top = await readArincHeader(await fileOf(smallFile()));
  assert.deepEqual(top, { header: { cycle: '2613', records: 12, effective: '2026-12-24' }, label: 'FAACIFP18' });
  assert.equal(await readArincHeader(await fileOf('nothing of the kind')), null);
});

// ------------------------------------------- airways, procedures, localizers

const NO_ROUTES_DROPPED = { airwaysDropped: 0, proceduresDropped: 0 };

/** A position to a millionth of a degree, so that two ways of writing the same spot compare equal. */
function spot(lat: number, lon: number): { lat: number; lon: number } {
  return { lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6 };
}

/** A place with its position rounded in the same way. */
function rounded<T extends { position: { lat: number; lon: number } | null }>(place: T | null | undefined): T | null | undefined {
  if (place === null || place === undefined || place.position === null) return place;
  return { ...place, position: spot(place.position.lat, place.position.lon) };
}

test('a file with an airway and procedures: every stretch and every leg is taken, with where its places are', async () => {
  const target = fresh('routes.sqlite');
  const result = await importArinc424({ file: await fileOf(fileWithRoutes()), database: target });
  assert.deepEqual(result.taken, { airport: 1, runway: 4, marker: 0, vor: 2, ndb: 1, fix: 4, 'ils-dme': 1 });
  assert.deepEqual(result.routes, { airways: 1, airwaySegments: 3, sids: 1, stars: 1, approaches: 2, legs: 18, localizers: 1, ...NO_ROUTES_DROPPED });
  assert.deepEqual(result.placesNotHeld, { onAirways: 0, asLegFix: 0, asNavaid: 0, asCenter: 0 });
  assert.deepEqual(result.leftOut, { 'the same place filed twice': 1 });

  const db = NavDatabase.open(target);
  try {
    assert.deepEqual(db.routeCounts(), { airways: 1, airwaySegments: 3, sids: 1, stars: 1, approaches: 2, legs: 18, localizers: 1 });

    // The airway: three stretches, and none across the gap.
    const v999 = db.airway('V999');
    assert.deepEqual(v999.map((segment) => `${segment.from.ident}>${segment.to.ident}`), ['TRM>TESTA', 'TESTA>TESTC', 'TESTD>ZZ']);
    assert.deepEqual({ ...v999[0], from: rounded(v999[0]?.from), to: rounded(v999[0]?.to) }, {
      airway: 'V999',
      from: { ident: 'TRM', region: 'K2', kind: 'vor', position: spot(dm(33, 37.7), dm(-116, 9.6)) },
      to: { ident: 'TESTA', region: 'K2', kind: 'fix', position: spot(34, -118) },
      routeType: 'O',
      level: 'L',
      direction: '',
      course: 304,
      courseAtEnd: 303.3,
      distance: 13.4,
      minimumAltitude: 3000,
      minimumAltitude2: null,
      maximumAltitude: 17500,
    });
    assert.deepEqual([v999[1]?.minimumAltitude, v999[1]?.minimumAltitude2, v999[2]?.minimumAltitude], [6000, 7000, null]);
    assert.equal(v999[2]?.to.kind, 'ndb');
    assert.deepEqual(alongAirway(v999, 'TRM', 'TESTC')?.map((fix) => fix.ident), ['TRM', 'TESTA', 'TESTC']);
    assert.deepEqual(alongAirway(v999, 'ZZ', 'TESTD')?.map((fix) => fix.ident), ['ZZ', 'TESTD']);
    assert.equal(alongAirway(v999, 'TRM', 'ZZ'), null, 'the airway has a gap between TESTC and TESTD');
    assert.deepEqual(db.airway('V1'), []);

    // What the airport has, for a list to choose from.
    assert.deepEqual(db.procedures('KSNA'), [
      { kind: 'approach', ident: 'H19R', parts: [{ routeType: 'H', transition: '', legs: 2 }] },
      { kind: 'approach', ident: 'I19R', parts: [{ routeType: 'A', transition: 'TESTA', legs: 2 }, { routeType: 'I', transition: '', legs: 5 }] },
      { kind: 'sid', ident: 'TEST1', parts: [{ routeType: '2', transition: 'RW19R', legs: 2 }, { routeType: '3', transition: 'TESTA', legs: 2 }] },
      { kind: 'star', ident: 'TEST2', parts: [{ routeType: '1', transition: 'TRM', legs: 2 }, { routeType: '2', transition: 'ALL', legs: 3 }] },
    ]);
    assert.deepEqual(db.procedures('KDAL'), []);

    // The departure: a heading until one mile from the DME of the ILS, then direct to a waypoint of the airport.
    const departure = db.procedure('KSNA', 'sid', 'TEST1');
    assert.deepEqual([departure?.airport, departure?.region, departure?.kind, departure?.ident], ['KSNA', 'K2', 'sid', 'TEST1']);
    assert.deepEqual(departure?.parts.map((part) => `${part.routeType} ${part.transition}: ${part.legs.map((leg) => `${leg.path} ${leg.fix?.ident ?? '-'}`).join(', ')}`), ['2 RW19R: VD -, DF TESTB', '3 TESTA: IF TESTB, TF TESTA']);
    const [heading, direct] = departure?.parts[0]?.legs ?? [];
    assert.deepEqual(rounded(heading?.navaid), { ident: 'ISNA', region: 'K2', kind: 'vor', position: spot(dm(33, 40.89), dm(-117, 51.9)) });
    assert.deepEqual([heading?.sequence, heading?.course, heading?.distance, heading?.transitionAltitude, heading?.fix], [10, 196, 1, 18000, null]);
    assert.deepEqual(direct?.fix, { ident: 'TESTB', region: 'K2', kind: 'fix', position: { lat: 33.5, lon: -117.5 } });
    assert.deepEqual([direct?.turn, direct?.turnMustBeFlown, direct?.altitudeDescription, direct?.altitude1, direct?.speedLimit, direct?.speedDescription, direct?.description], ['L', true, '+', 3000, 250, '-', 'E']);

    // The arrival ends at the airport itself.
    const arrival = db.procedure('KSNA', 'star', 'TEST2');
    assert.deepEqual(rounded(arrival?.parts[1]?.legs.at(-1)?.fix), { ident: 'KSNA', region: 'K2', kind: 'airport', position: spot(dm(33, 40.5), dm(-117, 52.1)) });
    assert.deepEqual([arrival?.parts[0]?.legs[1]?.altitudeDescription, arrival?.parts[0]?.legs[1]?.altitude1, arrival?.parts[0]?.legs[1]?.altitude2], ['B', 19000, 17000]);

    // The approach: the localizer it is flown on, the runway, the climb after a miss, the hold.
    const approach = db.procedure('KSNA', 'approach', 'I19R');
    const final = approach?.parts[1]?.legs ?? [];
    assert.equal(final[0]?.navaid?.kind, 'localizer');
    assert.ok(Math.abs((final[0]?.navaid?.position?.lat ?? 0) - (33 + 39 / 60 + 54 / 3600)) < 1e-9, 'the localizer is where its own record says');
    assert.deepEqual(rounded(final[1]?.fix), { ident: 'RW19R', region: 'K2', kind: 'runway', position: spot(dm(33, 40.89), dm(-117, 51.9)) });
    assert.deepEqual([final[1]?.verticalAngle, final[1]?.altitude1, final[1]?.description], [-3, 92, 'GY M']);
    assert.deepEqual([final[2]?.path, final[2]?.fix, final[2]?.altitude1], ['CA', null, 520]);
    assert.deepEqual([final[4]?.path, final[4]?.holdMinutes, final[4]?.distance, final[4]?.turn, final[4]?.course], ['HM', 1, null, 'R', 16]);
    assert.deepEqual([final[0]?.gnssIndicator, final[0]?.qualifier1, final[0]?.qualifier2], ['0', 'N', 'S']);

    // The turn of constant radius, about a fix.
    const turn = db.procedure('KSNA', 'approach', 'H19R')?.parts[0]?.legs[1];
    assert.deepEqual([turn?.path, turn?.arcRadius, turn?.rnp, turn?.center?.ident, turn?.center?.position], ['RF', 2.5, 0.1, 'TESTC', { lat: 35, lon: -119 }]);

    assert.equal(db.procedure('KSNA', 'sid', 'NOSUCH'), null);
    assert.equal(db.procedure('KSNA', 'star', 'TEST1'), null, 'a departure is not found as an arrival');

    const [localizer] = db.localizers('KSNA');
    assert.deepEqual([localizer?.ident, localizer?.runway, localizer?.frequency, localizer?.bearing, localizer?.glideSlopeAngle, localizer?.crossingHeight, localizer?.category], ['ISNA', 'RW19R', 111.75, 196, 3, 51, '1']);
    assert.deepEqual(db.localizers('KDAL'), []);
  } finally {
    db.close();
  }
  assert.deepEqual(db.airway('V999'), [], 'a closed database gives nothing');
  assert.equal(db.procedure('KSNA', 'sid', 'TEST1'), null);
  assert.deepEqual(db.procedures('KSNA'), []);
});

test('a place that the file names and does not hold: the leg and the stretch are taken, without a position for it', async () => {
  const target = fresh('not-held.sqlite');
  const result = await importArinc424({
    file: await fileOf(
      fileWithRoutes([
        legLine('D', 'TEST3', '2', 'RW19R', '010', 'IF', { 30: 'TESTB', 35: 'K2', 37: 'PC' }),
        legLine('D', 'TEST3', '2', 'RW19R', '020', 'CF', { 30: 'NOFIX', 35: 'K2', 37: 'EA', 51: 'NONV', 55: 'K2', 79: 'D', 107: 'NOCTR', 113: 'K2', 115: 'PC' }),
        airwayLine('V998', '0100', 'TRM', 'K2', 'D '),
        airwayLine('V998', '0110', 'NOFIX', 'K2', 'EA', { 41: 'E' }),
      ]),
    ),
    database: target,
  });
  assert.deepEqual(result.placesNotHeld, { onAirways: 1, asLegFix: 1, asNavaid: 1, asCenter: 1 });
  assert.equal(result.routes.sids, 2);
  assert.equal(result.routes.proceduresDropped, 0);

  const db = NavDatabase.open(target);
  const leg = db.procedure('KSNA', 'sid', 'TEST3')?.parts[0]?.legs[1];
  assert.deepEqual(leg?.fix, { ident: 'NOFIX', region: 'K2', kind: 'fix', position: null });
  assert.deepEqual(leg?.navaid, { ident: 'NONV', region: 'K2', kind: 'vor', position: null });
  assert.deepEqual(leg?.center, { ident: 'NOCTR', region: 'K2', kind: 'fix', position: null });
  assert.deepEqual(db.airway('V998')[0]?.to, { ident: 'NOFIX', region: 'K2', kind: 'fix', position: null });
  db.close();
});

test('of two places of one name, a leg means the one at its own airport, or else the nearer', async () => {
  // TESTB exists at KSNA and, a long way off, at another airport; RW19R exists at both; and there are two enroute NEARR.
  const other = KSNA_AIRPORT.replace('KSNA', 'KZZZ').replace('N33403000W117520600', 'N45000000W100000000');
  const otherRunway = arincLine({ 1: 'SUSAP KZZZK2GRW19R', 22: '0', 23: '05000', 28: '1960', 33: 'N45000000W100003000' });
  const otherTestB = arincLine({ 1: 'SUSAP KZZZK2CTESTB', 20: 'K2', 22: '0', 27: 'W', 33: 'N45100000W100100000' });
  const nearr = (position: string): string => arincLine({ 1: 'SUSAEAENRT', 14: 'NEARR', 20: 'K2', 22: '0', 27: 'W', 33: position });
  const target = fresh('two-of-a-name.sqlite');
  await importArinc424({
    file: await fileOf(
      fileWithRoutes([
        other,
        otherTestB,
        otherRunway,
        nearr('N46000000W101000000'),
        nearr('N33000000W118000000'),
        legLine('D', 'TEST6', '2', 'RW19R', '010', 'IF', { 30: 'RW19R', 35: 'K2', 37: 'PG' }),
        legLine('D', 'TEST6', '2', 'RW19R', '020', 'TF', { 30: 'TESTB', 35: 'K2', 37: 'PC' }),
        legLine('D', 'TEST6', '2', 'RW19R', '030', 'TF', { 30: 'NEARR', 35: 'K2', 37: 'EA' }),
      ]),
    ),
    database: target,
  });
  const db = NavDatabase.open(target);
  const legs = db.procedure('KSNA', 'sid', 'TEST6')?.parts[0]?.legs ?? [];
  assert.deepEqual(rounded(legs[0]?.fix)?.position, spot(dm(33, 40.89), dm(-117, 51.9)), "the airport's own runway");
  assert.deepEqual(legs[1]?.fix?.position, { lat: 33.5, lon: -117.5 }, "the airport's own waypoint");
  assert.deepEqual(legs[2]?.fix?.position, { lat: 33, lon: -118 }, 'the nearer of the two enroute waypoints');
  db.close();
});

test('a procedure or an airway of which one record cannot be read is left out whole', async () => {
  const target = fresh('spoiled.sqlite');
  const at = (ident: string): Record<number, string> => ({ 30: ident, 35: 'K2', 37: 'EA' });
  const result = await importArinc424({
    file: await fileOf(
      fileWithRoutes([
        // A departure whose second leg is of no known kind.
        legLine('D', 'TEST4', '2', 'RW19R', '010', 'IF', at('TESTA')),
        legLine('D', 'TEST4', '2', 'RW19R', '020', 'XX', at('TESTC')),
        legLine('D', 'TEST4', '2', 'RW19R', '030', 'TF', at('TESTD')),
        // One whose legs are not in their order.
        legLine('D', 'TEST5', '2', 'RW19R', '020', 'IF', at('TESTA')),
        legLine('D', 'TEST5', '2', 'RW19R', '010', 'TF', at('TESTC')),
        // An airway with a fix that names no kind of place, and one whose fixes are out of order.
        airwayLine('V997', '0100', 'TRM', 'K2', 'D '),
        airwayLine('V997', '0110', 'TESTA', 'K2', 'XX'),
        airwayLine('V997', '0120', 'TESTC', 'K2', 'EA', { 41: 'E' }),
        airwayLine('V996', '0120', 'TESTA', 'K2', 'EA'),
        airwayLine('V996', '0110', 'TESTC', 'K2', 'EA', { 41: 'E' }),
      ]),
    ),
    database: target,
  });
  assert.equal(result.leftOut['leg: not usable'], 1);
  assert.equal(result.leftOut['procedure: its legs are out of order'], 1);
  assert.equal(result.leftOut['airway: not usable'], 1);
  assert.equal(result.leftOut['airway: its fixes are out of order'], 1);
  assert.deepEqual(result.routes, { airways: 1, airwaySegments: 3, sids: 1, stars: 1, approaches: 2, legs: 18, localizers: 1, airwaysDropped: 2, proceduresDropped: 2 });

  const db = NavDatabase.open(target);
  assert.equal(db.procedure('KSNA', 'sid', 'TEST4'), null);
  assert.equal(db.procedure('KSNA', 'sid', 'TEST5'), null);
  assert.deepEqual(db.procedures('KSNA').map((one) => one.ident), ['H19R', 'I19R', 'TEST1', 'TEST2'], 'the others are whole');
  assert.deepEqual(db.airway('V997'), []);
  assert.deepEqual(db.airway('V996'), []);
  assert.equal(db.airway('V999').length, 3);
  db.close();
});

test('a leg or a stretch in the database that cannot be right makes the whole procedure or airway unusable', async () => {
  const target = fresh('bad-rows.sqlite');
  await importArinc424({ file: await fileOf(fileWithRoutes()), database: target });
  const raw = new DatabaseSync(target);
  raw.exec(`
    update leg set path = 'XX' where rowid = (select min(l.rowid) + 1 from leg l join procedure p on p.id = l.procedure where p.ident = 'TEST2');
    update leg set fix_kind = 'banana' where rowid = (select min(l.rowid) from leg l join procedure p on p.id = l.procedure where p.ident = 'H19R');
    update airway_segment set to_ident = 'far too long a name' where seq = 110;
  `);
  raw.close();
  const said: string[] = [];
  const db = NavDatabase.open(target, (message) => said.push(message));
  assert.equal(db.procedure('KSNA', 'star', 'TEST2'), null);
  assert.equal(db.procedure('KSNA', 'approach', 'H19R'), null);
  assert.deepEqual(db.airway('V999'), []);
  assert.equal(db.procedure('KSNA', 'sid', 'TEST1')?.parts.length, 2, 'a procedure that is whole is still given');
  assert.deepEqual(said, ['navigation database: TEST2 at KSNA has a part that cannot be right and is not used'], 'said once');
  db.close();
});

// ------------------------------------------------------------- the manager

/** What a manager is given in place of the unit and the settings: both only remember what they were told. */
function surroundings(): { unit: { setNav(nav: NavSource): void }; navs: NavSource[]; names: Array<string | null>; log: string[] } {
  const navs: NavSource[] = [];
  const names: Array<string | null> = [];
  return { unit: { setNav: (nav) => navs.push(nav) }, navs, names, log: [] };
}

test('importing a file gives the unit its data and the settings the name of the database, never a path', async () => {
  const around = surroundings();
  const home = fresh('manager');
  const manager = new NavDataManager({ unit: around.unit, folder: home, log: (message) => around.log.push(message), onChange: (name) => around.names.push(name) });
  assert.equal(manager.inUse, null);

  const outcome = await manager.importArinc(await fileOf(smallFile()));
  assert.ok(outcome.ok);
  assert.deepEqual(outcome.inUse, { name: 'faa-cifp-2613.sqlite', info: { source: 'FAA CIFP', cycle: '2613', coverage: 'US', effective: '2026-12-24', expires: '2027-01-21' } });
  assert.equal(outcome.imported?.taken.airport, 1);
  assert.deepEqual(manager.inUse, outcome.inUse);
  assert.deepEqual(around.names, ['faa-cifp-2613.sqlite']);
  assert.equal(existsSync(path.join(home, 'faa-cifp-2613.sqlite')), true);
  assert.equal(around.navs.at(-1)?.find('KSNA', null).length, 1, 'the unit can look identifiers up in it');
  assert.ok(around.log.some((line) => line === 'navigation database: FAA CIFP, cycle 2613, in force 2026-12-24 until 2027-01-21'));

  manager.useNone();
  assert.equal(manager.inUse, null);
  assert.equal(around.navs.at(-1), EMPTY_NAV_SOURCE);
  assert.deepEqual(around.names, ['faa-cifp-2613.sqlite', null]);
  manager.useNone(); // none in use already: nothing is said twice
  assert.deepEqual(around.names, ['faa-cifp-2613.sqlite', null]);

  // The file is still in the folder, and can be used again by its name.
  const again = manager.use('faa-cifp-2613.sqlite');
  assert.ok(again.ok);
  assert.equal(around.navs.at(-1)?.find('TRM', null).length, 2);
  manager.close();
  assert.equal(around.navs.at(-1), EMPTY_NAV_SOURCE, 'a closed manager leaves the unit holding nothing of its own');
});

test('a database is used by its name only: a path is refused before any file is touched', async () => {
  const around = surroundings();
  const home = fresh('names');
  await mkdir(home, { recursive: true });
  const manager = new NavDataManager({ unit: around.unit, folder: home, onChange: (name) => around.names.push(name) });
  const outside = database(fresh('outside.sqlite'), TRM_FIXES);
  for (const name of [outside, `../${path.basename(outside)}`, '..\\x.sqlite', 'UPPER.sqlite', 'no-ending', '.sqlite', 'a b.sqlite', `${'x'.repeat(80)}.sqlite`, '']) {
    const outcome = manager.use(name);
    assert.deepEqual(outcome, { ok: false, reason: 'That is not the name of a navigation database.' }, name);
  }
  assert.deepEqual(around.navs, []);

  // A good name for a file that is not there, and for one that is no database.
  const missing = manager.use('faa-cifp-2613.sqlite');
  assert.ok(!missing.ok && /cannot be opened/.test(missing.reason));
  await writeFile(path.join(home, 'broken-2613.sqlite'), 'not a database');
  const broken = manager.use('broken-2613.sqlite');
  assert.ok(!broken.ok && /not a navigation database/.test(broken.reason));
  assert.deepEqual(around.navs, []);
  assert.deepEqual(around.names, []);
  manager.close();

  assert.equal(isNavDatabaseName('faa-cifp-2613.sqlite'), true);
  for (const notAName of [null, 7, {}, 'faa-cifp-2613.sqlite/', '/faa.sqlite', 'faa.SQLITE']) assert.equal(isNavDatabaseName(notAName), false, String(notAName));
  assert.equal(navDatabaseName({ ...INFO, source: 'FAA CIFP' }), 'faa-cifp-2613.sqlite');
  assert.equal(navDatabaseName({ ...INFO, source: '../../Élan Data!!' }), 'lan-data-2613.sqlite');
  assert.equal(navDatabaseName({ ...INFO, source: '***' }), 'navdata-2613.sqlite');
});

test('an import that fails leaves the unit with the data it had, also when the same cycle was being replaced', async () => {
  const around = surroundings();
  const manager = new NavDataManager({ unit: around.unit, folder: fresh('keeps'), log: (message) => around.log.push(message), onChange: (name) => around.names.push(name) });
  assert.ok((await manager.importArinc(await fileOf(smallFile()))).ok);

  // Not an ARINC file at all: nothing is touched.
  const notOne = await manager.importArinc(await fileOf('a letter to somebody'));
  assert.ok(!notOne.ok && /does not begin as an ARINC 424 file/.test(notOne.reason));
  assert.equal(manager.inUse?.name, 'faa-cifp-2613.sqlite');

  // The same source and cycle, and nothing in it that can be read: the database in use had to be let go for the import, and is taken up again.
  const hollow = await manager.importArinc(await fileOf(`${FAA_HEADER.join('\n')}\n${arincLine({ 1: 'SUSAER', 14: 'J1' })}\n`));
  assert.ok(!hollow.ok && /holds no airport, navaid or waypoint/.test(hollow.reason));
  assert.equal(manager.inUse?.name, 'faa-cifp-2613.sqlite');
  assert.equal(around.navs.at(-1)?.find('KSNA', null).length, 1, 'the unit has its data back');
  assert.deepEqual(around.names, ['faa-cifp-2613.sqlite'], 'the settings were told once, and never that there was none');
  assert.ok(around.log.some((line) => line.startsWith('navigation database: import failed')));

  // And a good file of the same cycle replaces it.
  const better = await manager.importArinc(await fileOf(smallFile([arincLine({ 1: 'SUSAEAENRT', 14: 'ADDED', 20: 'K2', 22: '0', 27: 'W', 33: 'N35000000W119000000' })])));
  assert.ok(better.ok);
  assert.equal(around.navs.at(-1)?.find('ADDED', null).length, 1);
  manager.close();
});

test('one import at a time', async () => {
  const around = surroundings();
  const manager = new NavDataManager({ unit: around.unit, folder: fresh('one-at-a-time') });
  const file = await fileOf(smallFile());
  const [first, second] = await Promise.all([manager.importArinc(file), manager.importArinc(file)]);
  assert.ok(first.ok);
  assert.deepEqual(second, { ok: false, reason: 'Navigation data is already being imported.' });
  assert.ok((await manager.importArinc(file)).ok, 'and afterwards another can be made');
  manager.close();
});

// --------------------------------------------------------------- real data

const FAA_FILE = path.resolve(import.meta.dirname, '..', 'data', 'dev-navdata', 'faa-cifp', 'FAACIFP18');

test("the FAA's own file, where this computer has it", { skip: existsSync(FAA_FILE) ? false : 'the development data is not on this computer (node tools/dev-navdata.mjs)' }, async () => {
  const target = fresh('faa.sqlite');
  const result = await importArinc424({ file: FAA_FILE, database: target });
  assert.equal(result.info.source, 'FAA CIFP');
  assert.match(result.info.cycle, /^\d{4}$/);
  assert.ok(result.info.effective !== null && result.info.expires !== null);
  assert.ok(result.taken.airport > 10_000 && result.taken.runway > 10_000 && result.taken.fix > 50_000 && result.taken.vor > 800 && result.taken.ndb > 100, JSON.stringify(result.taken));
  assert.ok(result.routes.airways > 1000 && result.routes.sids > 1500 && result.routes.stars > 1500 && result.routes.approaches > 8000 && result.routes.localizers > 1000, JSON.stringify(result.routes));
  assert.ok(result.routes.proceduresDropped < 10 && result.routes.airwaysDropped < 5, 'far more left out whole than a good file gives cause for');
  const notHeld = Object.values(result.placesNotHeld).reduce((sum, count) => sum + count, 0);
  assert.ok(notHeld < 100, `the file names ${notHeld} places it does not hold`);
  const refused = Object.entries(result.leftOut).filter(([reason]) => reason.endsWith('not usable') || reason.includes('too short'));
  assert.ok(refused.reduce((sum, [, count]) => sum + count, 0) < 500, `far more records refused than a good file has: ${JSON.stringify(result.leftOut)}`);

  const db = NavDatabase.open(target);
  try {
    const [ksna] = db.find('KSNA', null);
    assert.equal(ksna?.kind, 'airport');
    assert.equal(ksna?.region, 'USA');
    assert.ok(Math.abs((ksna?.position.lat ?? 0) - 33.676) < 0.02 && Math.abs((ksna?.position.lon ?? 0) + 117.868) < 0.02, 'John Wayne is where it is');
    assert.ok((ksna?.continuation?.length ?? 0) >= 2 && ksna?.continuation?.every((record) => /^RW\d\d[LRC]?$/.test(record.ident) && record.airport === 'KSNA'));
    const trm = db.find('TRM', ksna?.position ?? null);
    assert.equal(trm[0]?.kind, 'vor');
    assert.ok(Math.abs((trm[0]?.frequency ?? 0) - 116.2) < 0.001, 'Thermal is on 116.2');
    // Looking up is quick enough to do at every key press.
    const started = performance.now();
    for (let i = 0; i < 200; i++) db.find('RW18', ksna?.position ?? null);
    assert.ok(performance.now() - started < 2000, `200 look-ups of a runway that more than a thousand airports have took ${Math.round(performance.now() - started)} ms`);

    // The closest airports with a hard runway of 3,000 feet: the same nine that a look at every airport of the file gives.
    assert.ok(ksna !== undefined);
    assert.ok((ksna.longestRunwayFt ?? 0) >= 5000 && ksna.hardRunway === true, 'John Wayne has a long hard runway');
    const limits = { most: 9, withinNm: 999, runwayFt: 3000 };
    const raw = new DatabaseSync(target, { readOnly: true });
    const every = raw.prepare("select ident, lat, lon from fix where kind = 'airport' and runway_surface = 'H' and runway_length >= 3000").all();
    const soft = raw.prepare("select count(*) as n from fix where kind = 'airport' and (runway_surface is not 'H' or runway_length < 3000)").get();
    raw.close();
    assert.ok(every.length > 3000 && Number(soft?.['n']) > 5000, `${every.length} airports to land on, ${String(soft?.['n'])} others`);
    for (const from of [ksna.position, { lat: 64.8, lon: -147.9 }, { lat: 21.3, lon: -157.9 }, { lat: 44.5, lon: -100.0 }]) {
      const byHand = every
        .map((row) => ({ ident: String(row['ident']), nm: distanceNm(from, { lat: Number(row['lat']), lon: Number(row['lon']) }) }))
        .filter((airport) => airport.nm <= limits.withinNm)
        .sort((a, b) => a.nm - b.nm)
        .slice(0, limits.most)
        .map((airport) => airport.ident);
      assert.equal(byHand.length, 9);
      assert.deepEqual(db.nearestAirports(from, limits).map((record) => record.ident), byHand, `from ${JSON.stringify(from)}`);
    }
    assert.equal(db.nearestAirports(ksna.position, limits)[0]?.ident, 'KSNA');
    const searching = performance.now();
    for (let i = 0; i < 200; i++) db.nearestAirports({ lat: 30 + (i % 20), lon: -120 + (i % 50) }, limits);
    assert.ok(performance.now() - searching < 2000, `200 searches for the closest airports took ${Math.round(performance.now() - searching)} ms`);
  } finally {
    db.close();
  }
});
