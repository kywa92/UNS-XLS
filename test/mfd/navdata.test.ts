/**
 * The navigation database as the units see it (packages/navdb/src/navdata.ts),
 * in its two stores: the file of SQLite in the host and the one in memory.
 *
 * Both are filled with the same made-up places and asked the same questions;
 * a unit must not be able to tell which of the two it is wired to. The
 * expected answers are worked out here, from where the places were put.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { advance } from '../../src/core/geo/course.ts';
import type { Position } from '../../src/core/geo/position.ts';
import { distanceNm } from '../../src/core/geo/position.ts';
import type { NavFix, NavRef } from '../../src/host/mfd/navdb/database.ts';
import { NavDatabase, NavDatabaseWriter } from '../../src/host/mfd/navdb/database.ts';
import { boundaryBox } from '../../src/core/mfd/navdb/boundary.ts';
import type { AirwaySegment } from '../../src/core/mfd/navdb/routes.ts';
import type { MemoryAirspace, NavAirport, NavBoundaryPoint, NavData, NavPlace, NavPlaceKey, NavPlaceKind, NavRunwayEnd } from '../../src/core/mfd/navdb/navdata.ts';
import { EMPTY_NAV_DATA, isPlace, MemoryNavData, oppositeRunway, pairRunways, runwayDesignation } from '../../src/core/mfd/navdb/navdata.ts';

const FEET_PER_NM = 6076.11549;
const HOME: Position = { lat: 34, lon: -118 };
const at = (north: number, east: number): Position => advance(advance(HOME, 0, north), 90, east);

function place(kind: NavPlaceKind, ident: string, position: Position, more: Partial<NavPlace> = {}): NavPlace {
  return { kind, ident, region: 'K2', airport: '', position, name: '', frequency: null, variation: null, elevation: null, navaidClass: '', landingSystem: false, ...more };
}

function end(ident: string, position: Position, more: Partial<NavRunwayEnd> = {}): NavRunwayEnd {
  return { ident, position, lengthFeet: 5000, widthFeet: 100, bearing: 90, bearingIsTrue: false, elevation: 120, displacedFeet: 0, surface: 'asphalt', lighted: true, ...more };
}

const KAAA: NavAirport = {
  place: place('airport', 'KAAA', HOME, { name: 'FIRST FIELD', variation: 12, elevation: 123 }),
  city: 'FIRST TOWN',
  state: 'California',
  use: 'civil',
  ifr: true,
  towered: true,
  longestRunwayFeet: 5000,
  longestRunwaySurface: 'hard',
  runways: [{ lengthFeet: 5000, surface: 'asphalt' }, { lengthFeet: 2000, surface: null }],
  ends: [
    // The runway begins 2,500 feet west of the airport's own position; landing begins 300 feet in.
    end('RW09', advance(HOME, 270, 2200 / FEET_PER_NM), { displacedFeet: 300 }),
    end('RW18', advance(HOME, 0, 1000 / FEET_PER_NM), { lengthFeet: 2000, widthFeet: null, bearing: 180, surface: null, lighted: null, elevation: null, displacedFeet: null }),
    end('RW27', advance(HOME, 90, 2500 / FEET_PER_NM), { bearing: 270 }),
  ],
  frequencies: [
    { kind: 'TWR', description: 'FIRST TOWER', mhz: 119.9 },
    { kind: 'ATIS', description: 'ATIS', mhz: 126 },
  ],
};

const KAAB: NavAirport = {
  place: place('airport', 'KAAB', at(30, 0), { name: 'SECOND FIELD', region: 'K3' }),
  city: '',
  state: '',
  use: 'private',
  ifr: null,
  towered: null,
  longestRunwayFeet: null,
  longestRunwaySurface: null,
  runways: [],
  ends: [],
  frequencies: [],
};

const PLACES: NavPlace[] = [
  place('vor', 'AAV', at(0, 10), { name: 'A VOR', frequency: 115.7, variation: -3.5, elevation: 400, navaidClass: 'VTHW' }),
  place('vor', 'AAV', at(0, 300), { region: 'K3', frequency: 110.2, navaidClass: 'VDL' }),
  place('vor', 'ABV', at(0, 20), { frequency: 112.3, navaidClass: 'V T' }),
  // The DME of a landing system: named by procedures, offered by no search.
  place('vor', 'IAAA', at(0, 1), { frequency: 109.5, navaidClass: ' IT', landingSystem: true }),
  place('ndb', 'AN', at(10, 10), { name: 'AN NDB', frequency: 345 }),
  place('ndb', 'AN', at(0.5, 0.5), { airport: 'KAAA', frequency: 201 }),
  place('fix', 'AAAAA', at(-10, 5)),
  place('fix', 'AAAAA', at(-10, 400), { region: 'K3' }),
  place('fix', 'AAAAB', at(-10, 15)),
  place('fix', '1ABCD', at(-10, 25)),
  place('fix', 'PEENA', at(1, 1), { airport: 'KAAA' }),
  // Either side of the date line, and near a pole.
  place('ndb', 'WEST', { lat: 52, lon: 179.9 }, { region: 'PA', frequency: 300 }),
  place('ndb', 'EAST', { lat: 52, lon: -179.9 }, { region: 'PA', frequency: 301 }),
  place('fix', 'POLAR', { lat: 89.5, lon: 40 }, { region: 'EN' }),
];

function ring(center: Position, inner: number, outer: number, from: number, to: number): NavBoundaryPoint[] {
  return [
    { via: 'G', position: advance(center, from, inner), arcCenter: null, arcRadius: null },
    { via: 'R', position: advance(center, from, outer), arcCenter: center, arcRadius: outer },
    { via: 'G', position: advance(center, to, outer), arcCenter: null, arcRadius: null },
    { via: 'L', position: advance(center, to, inner), arcCenter: center, arcRadius: inner },
  ];
}

function airspace(id: number, name: string, boundary: NavBoundaryPoint[], more: Partial<MemoryAirspace> = {}): MemoryAirspace {
  const box = boundaryBox(boundary);
  assert.ok(box !== null, name);
  return { id, kind: 'controlled', code: 'A', classification: 'C', designation: 'KAAA', part: 'A', name, lower: { kind: 'ground' }, upper: { kind: 'altitude', feet: 4400, above: 'msl' }, ...box, boundary, ...more };
}

const AIRSPACES: MemoryAirspace[] = [
  airspace(1, 'FIRST TOWN', [{ via: 'C', position: null, arcCenter: HOME, arcRadius: 5 }]),
  airspace(2, 'FIRST TOWN', ring(HOME, 5, 10, 0, 90), { part: 'B', lower: { kind: 'altitude', feet: 1500, above: 'msl' }, upper: { kind: 'altitude', feet: 5400, above: 'msl' } }),
  airspace(3, 'R-2501', [
    { via: 'H', position: { lat: 35, lon: -117 }, arcCenter: null, arcRadius: null },
    { via: 'G', position: { lat: 35, lon: -116 }, arcCenter: null, arcRadius: null },
    { via: 'G', position: { lat: 34.5, lon: -116.5 }, arcCenter: null, arcRadius: null },
  ], { kind: 'restrictive', code: 'R', classification: '', designation: 'R2501', lower: { kind: 'altitude', feet: 200, above: 'agl' }, upper: { kind: 'unlimited' } }),
  airspace(4, 'NO LIMITS', [{ via: 'C', position: null, arcCenter: at(100, 100), arcRadius: 3 }], { kind: 'restrictive', code: 'M', classification: '', designation: 'NOLIM', lower: null, upper: null }),
];

/** Two stretches of one airway, away to the east, and one of another right across the date line. */
const stretch = (airway: string, from: NavPlace, to: NavPlace): AirwaySegment => ({
  airway,
  from: { ident: from.ident, region: from.region, kind: from.kind, position: from.position },
  to: { ident: to.ident, region: to.region, kind: to.kind, position: to.position },
  routeType: 'O', level: 'L', direction: '', course: 90, courseAtEnd: 91, distance: 10, minimumAltitude: 5000, minimumAltitude2: null, maximumAltitude: null,
});
const placed = (ident: string, region = 'K2'): NavPlace => PLACES.find((each) => each.ident === ident && each.region === region) as NavPlace;
const AIRWAYS: AirwaySegment[] = [
  stretch('V1', placed('AAV'), placed('ABV')),
  stretch('V1', placed('ABV'), placed('AAV', 'K3')),
  stretch('V2', placed('WEST', 'PA'), placed('EAST', 'PA')),
];

const memory = new MemoryNavData({ places: PLACES, airports: [KAAA, KAAB], airspaces: AIRSPACES, airways: AIRWAYS });

let folder: string;
let database: NavDatabase;

/** A place as a row of the file: the importer's kinds, where the DME of a landing system is a kind of its own. */
function fixOf(given: NavPlace): NavFix {
  return {
    ident: given.ident, kind: given.landingSystem ? 'ils-dme' : given.kind, region: given.region, area: 'USA', airport: given.airport === '' ? null : given.airport,
    position: given.position, name: given.name === '' ? null : given.name, frequency: given.frequency, variation: given.variation, elevation: given.elevation,
    navaidClass: given.navaidClass === '' ? null : given.navaidClass,
  };
}

before(() => {
  folder = mkdtempSync(path.join(tmpdir(), 'uns-xls-navdata-'));
  const file = path.join(folder, 'test-2613.sqlite');
  const writer = new NavDatabaseWriter(file);
  // In the order the store in memory holds them: the places, then each airport with its runway ends.
  const rows = new Map<string, number>();
  for (const each of PLACES) {
    const row = writer.add(fixOf(each));
    const key = `${each.ident} ${each.region}`;
    if (!rows.has(key)) rows.set(key, row);
  }
  for (const airport of [KAAA, KAAB]) {
    const row = writer.add(fixOf(airport.place));
    const { city, state, use, ifr, towered, longestRunwayFeet, longestRunwaySurface, runways } = airport;
    writer.addAirport(row, { city: city || null, state: state || null, use, ifr, towered, longestRunwayFeet, longestRunwaySurface, runways });
    writer.addFrequencies(row, airport.frequencies);
    for (const each of airport.ends) {
      const endRow = writer.add({ ident: each.ident, kind: 'runway', region: airport.place.region, area: 'USA', airport: airport.place.ident, position: each.position, name: null, frequency: null, variation: null, elevation: each.elevation, navaidClass: null });
      const { ident: _ident, position: _position, elevation: _elevation, ...detail } = each;
      writer.addRunwayEnd(endRow, detail);
    }
  }
  AIRWAYS.forEach((each, index) => {
    const ref = ({ ident, region, kind }: AirwaySegment['from']): NavRef => ({ ident, region, kind, fix: rows.get(`${ident} ${region}`) ?? null });
    writer.addAirwaySegment({ ...each, from: ref(each.from), to: ref(each.to), area: 'USA', sequence: (index + 1) * 10 });
  });
  for (const shape of AIRSPACES) {
    const { id: _id, north: _north, south: _south, west: _west, east: _east, boundary, ...rest } = shape;
    assert.equal(writer.addAirspace({ ...rest, region: 'K2', points: boundary }), shape.id);
  }
  writer.finish({ source: 'TEST', cycle: '2613', coverage: 'US', effective: '2026-12-24', expires: '2027-01-21' }, { importedAt: '2026-12-27T00:00:00.000Z', fileName: 'none', fileBytes: 0, fileChanged: '2026-12-27T00:00:00.000Z' });
  database = NavDatabase.open(file);
});

after(() => {
  database.close();
  rmSync(folder, { recursive: true, force: true });
});

/** Both stores, to ask the same thing of. */
function both<T>(ask: (nav: NavData) => T, what: string): T {
  const fromMemory = ask(memory);
  assert.deepEqual(ask(database), fromMemory, `${what}: the file answers as the store in memory does`);
  return fromMemory;
}

// -------------------------------------------------------------------- places

test('a place is found by what names it: an airport by its identifier alone, the others by region and airport too', () => {
  const key = (kind: NavPlaceKind, ident: string, region = 'K2', airport = ''): NavPlaceKey => ({ kind, ident, region, airport });
  assert.deepEqual(both((nav) => nav.place(key('airport', 'KAAA', '')), 'an airport'), KAAA.place);
  // An airport is the same airport with a region in its name, and with another one.
  assert.deepEqual(both((nav) => nav.place(key('airport', 'KAAB', 'K2')), 'an airport by another region')?.region, 'K3');
  assert.deepEqual(both((nav) => nav.place(key('vor', 'AAV')), 'a VOR')?.frequency, 115.7);
  assert.deepEqual(both((nav) => nav.place(key('vor', 'AAV', 'K3')), 'its namesake in another region')?.frequency, 110.2);
  // A locator filed under an airport and an NDB of the same identifier en route are two places.
  assert.deepEqual(both((nav) => nav.place(key('ndb', 'AN')), 'the NDB en route')?.frequency, 345);
  assert.deepEqual(both((nav) => nav.place(key('ndb', 'AN', 'K2', 'KAAA')), 'the locator at the airport')?.frequency, 201);
  assert.deepEqual(both((nav) => nav.place(key('fix', 'PEENA', 'K2', 'KAAA')), 'a terminal waypoint')?.position, at(1, 1));
  assert.deepEqual(both((nav) => nav.place(key('runway', 'RW27', '', 'KAAA')), 'a runway end')?.position, KAAA.ends[2]?.position);
  // The DME of a landing system is found when it is named, and says what it is.
  assert.deepEqual(both((nav) => nav.place(key('vor', 'IAAA')), 'the DME of a landing system')?.landingSystem, true);

  const none: NavPlaceKey[] = [key('airport', 'KZZZ'), key('vor', 'AAV', 'K9'), key('ndb', 'AAV'), key('fix', 'PEENA'), key('fix', 'AAAAA', 'K2', 'KAAA'), key('runway', 'RW27', '', 'KAAB'), key('runway', 'RW36', '', 'KAAA')];
  for (const each of none) assert.equal(both((nav) => nav.place(each), `${each.kind} ${each.ident}`), null);
  assert.equal(isPlace(KAAA.place, key('airport', 'KAAA', 'ZZ', 'ANY')), true);
});

test('the places whose identifier begins with some letters: in order, digits first, and no more than asked for', () => {
  const idents = (kinds: NavPlaceKind[], prefix: string, limit: number): string[] => both((nav) => nav.placesWithPrefix(prefix, kinds, limit), `"${prefix}" among ${kinds.join(',')}`).map((each) => `${each.ident}/${each.region}`);
  const all: NavPlaceKind[] = ['airport', 'vor', 'ndb', 'fix'];
  assert.deepEqual(idents(all, '', 100), ['1ABCD/K2', 'AAAAA/K2', 'AAAAA/K3', 'AAAAB/K2', 'AAV/K2', 'AAV/K3', 'ABV/K2', 'AN/K2', 'AN/K2', 'EAST/PA', 'KAAA/K2', 'KAAB/K3', 'PEENA/K2', 'POLAR/EN', 'WEST/PA']);
  assert.deepEqual(idents(all, 'A', 4), ['AAAAA/K2', 'AAAAA/K3', 'AAAAB/K2', 'AAV/K2']);
  assert.deepEqual(idents(all, 'AA', 100), ['AAAAA/K2', 'AAAAA/K3', 'AAAAB/K2', 'AAV/K2', 'AAV/K3']);
  assert.deepEqual(idents(['vor'], 'A', 100), ['AAV/K2', 'AAV/K3', 'ABV/K2']);
  assert.deepEqual(idents(['ndb', 'airport'], '', 100), ['AN/K2', 'AN/K2', 'EAST/PA', 'KAAA/K2', 'KAAB/K3', 'WEST/PA']);
  assert.deepEqual(idents(['fix'], 'AAAAA', 100), ['AAAAA/K2', 'AAAAA/K3']);
  // A runway is named by its airport, not by a region.
  assert.deepEqual(idents(['runway'], 'RW', 100), ['RW09/', 'RW18/', 'RW27/']);
  // The DME of a landing system is never among them.
  assert.deepEqual(idents(['vor'], 'I', 100), []);
  // Nothing begins so; nothing is asked for; no kind is asked for.
  assert.deepEqual(idents(all, 'Q', 100), []);
  assert.deepEqual(idents(all, 'A', 0), []);
  assert.deepEqual(idents([], 'A', 100), []);
  // A blank is a character like another, and what a pilot cannot type finds nothing and harms nothing.
  assert.deepEqual(idents(all, 'AA ', 100), []);
  assert.deepEqual(idents(all, "A' or 1=1; drop table fix; --", 100), []);
  assert.deepEqual(idents(all, '%', 100), []);
  assert.equal(database.counts()['fix'], 6);
});

test('what lies near a position: everything within the distance, nearest first, across the date line and at a pole too', () => {
  const near = (kind: 'airport' | 'vor' | 'ndb' | 'fix', from: Position, radius: number): Array<[string, number]> =>
    both((nav) => nav.nearby(kind, from, radius), `${kind} within ${radius}`).map((each) => [each.place.ident, Math.round(each.distanceNm * 10) / 10]);
  assert.deepEqual(near('vor', HOME, 100), [['AAV', 10], ['ABV', 20]]);
  assert.deepEqual(near('vor', HOME, 15), [['AAV', 10]]);
  assert.deepEqual(near('vor', HOME, 500), [['AAV', 10], ['ABV', 20], ['AAV', 300]]);
  assert.deepEqual(near('vor', HOME, 5), []);
  assert.deepEqual(near('airport', at(20, 0), 100), [['KAAB', 10], ['KAAA', 20]]);
  assert.deepEqual(near('ndb', HOME, 50).map(([ident]) => ident), ['AN', 'AN']);
  assert.deepEqual(near('fix', HOME, 20).map(([ident]) => ident), ['PEENA', 'AAAAA', 'AAAAB']);
  // An airport comes with what a search chooses by; another kind of place does not.
  const [first, second] = both((nav) => nav.nearby('airport', HOME, 100), 'airports');
  assert.deepEqual(first?.airport, { use: 'civil', ifr: true, towered: true, longestRunwayFeet: 5000, longestRunwaySurface: 'hard', runways: [{ lengthFeet: 5000, surface: 'asphalt' }, { lengthFeet: 2000, surface: null }] });
  assert.deepEqual(second?.airport, { use: 'private', ifr: null, towered: null, longestRunwayFeet: null, longestRunwaySurface: null, runways: [] });
  assert.equal(both((nav) => nav.nearby('vor', HOME, 100), 'VORs')[0]?.airport, undefined);

  // Two NDBs a fifth of a degree of longitude apart, the date line between them: 7.4 miles at 52 north.
  const apart = distanceNm({ lat: 52, lon: 179.9 }, { lat: 52, lon: -179.9 });
  assert.ok(Math.abs(apart - 7.39) < 0.02, String(apart));
  assert.deepEqual(near('ndb', { lat: 52, lon: 179.95 }, 20).map(([ident]) => ident), ['WEST', 'EAST']);
  assert.deepEqual(near('ndb', { lat: 52, lon: -179.95 }, 20).map(([ident]) => ident), ['EAST', 'WEST']);
  assert.deepEqual(near('ndb', { lat: 52, lon: -179.95 }, 3).map(([ident]) => ident), ['EAST']);
  // The whole earth, and a search from the pole.
  assert.equal(near('ndb', { lat: 0, lon: 0 }, 11_000).length, 4);
  assert.equal(near('vor', { lat: 90, lon: 0 }, 4000).length, 3);
  // What cannot be a search finds nothing.
  assert.deepEqual(near('vor', HOME, -1), []);
  assert.deepEqual(near('vor', { lat: Number.NaN, lon: 0 }, 100), []);
});

test('the stretches of airways near a position: every one with an end within the distance, once', () => {
  const near = (from: Position, radius: number): string[] =>
    both((nav) => nav.airwaysNear(from, radius), `airways within ${radius}`).map((each) => `${each.airway} ${each.from.ident} ${each.to.ident}`);
  assert.deepEqual(near(HOME, 15), ['V1 AAV ABV']);
  assert.deepEqual(near(HOME, 25), ['V1 AAV ABV', 'V1 ABV AAV'], 'the second has its far end 300 miles away');
  assert.deepEqual(near(HOME, 5), []);
  assert.deepEqual(near({ lat: 52, lon: 180 }, 20), ['V2 WEST EAST'], 'found from both sides of the date line, and given once');
  assert.deepEqual(near(HOME, -1), []);
  assert.deepEqual(both((nav) => nav.airway('V1'), 'V1').length, 2);
});

// ------------------------------------------------------------------ airports

test('the airports in order of identifier, name and town: on from a place in the order, and back from it', () => {
  const step = (by: 'ident' | 'name' | 'city', text: string, ident: string, direction: 1 | -1, exceptPrivate = false): string[] =>
    both((nav) => nav.airportsInOrder(by, { text, ident }, direction, 5, { exceptPrivate }), `${by} from ${text}`).map((each) => each.ident);
  assert.deepEqual(step('ident', '', '', 1), ['KAAA', 'KAAB']);
  assert.deepEqual(step('ident', 'KAAA', '', 1), ['KAAA', 'KAAB'], 'a text without an identifier comes before every airport of that text');
  assert.deepEqual(step('ident', 'KAAA', 'KAAA', 1), ['KAAB']);
  assert.deepEqual(step('ident', 'KAAB', 'KAAB', -1), ['KAAA']);
  assert.deepEqual(step('ident', 'Z', '', -1), ['KAAB', 'KAAA'], 'going back, the nearest comes first');
  assert.deepEqual(step('name', 'G', '', 1), ['KAAB']);
  assert.deepEqual(step('name', 'SECOND FIELD', 'KAAB', -1), ['KAAA']);
  assert.deepEqual(step('city', '', '', 1), ['KAAA'], 'an airport without a town is not in the order of towns');
  assert.deepEqual(step('ident', '', '', 1, true), ['KAAA'], 'without the private ones');
  assert.deepEqual(both((nav) => nav.airportsInOrder('ident', { text: '', ident: '' }, 1, 0), 'none asked for'), []);
});

test('the runway ends near a position, with the airport of each', () => {
  const near = (radius: number): string[] => both((nav) => nav.runwayEndsNear(HOME, radius), `ends within ${radius}`).map((each) => `${each.airport} ${each.end.ident}`);
  assert.deepEqual(near(1), ['KAAA RW09', 'KAAA RW18', 'KAAA RW27']);
  assert.deepEqual(near(0.2), ['KAAA RW18']);
  assert.deepEqual(both((nav) => nav.runwayEndsNear(HOME, 0.2), 'one end')[0]?.end, KAAA.ends[1], 'with all that is known of it');
  assert.deepEqual(near(-1), []);
});

test('an airport with its runway ends and its frequencies, as they were given', () => {
  assert.deepEqual(both((nav) => nav.airportDetail('KAAA'), 'KAAA'), KAAA);
  assert.deepEqual(both((nav) => nav.airportDetail('KAAB'), 'KAAB'), KAAB);
  assert.equal(both((nav) => nav.airportDetail('KZZZ'), 'no such airport'), null);
  assert.equal(both((nav) => nav.airportDetail('AAV'), 'a VOR is no airport'), null);
  assert.deepEqual(both((nav) => nav.proceduresOf('KAAA'), 'procedures'), []);
});

test('runway ends are joined into runways: the middle between the two ends, the true direction, the whole length', () => {
  const [long, short] = pairRunways(KAAA.ends, 12);
  assert.ok(long !== undefined && short !== undefined && pairRunways(KAAA.ends, 12).length === 2);
  assert.deepEqual(long.designations, ['09', '27']);
  assert.equal(long.primary.ident, 'RW09');
  assert.equal(long.secondary?.ident, 'RW27');
  // The threshold of 09 is 300 feet in: the two thresholds are 4,700 feet apart, and the middle of the runway is
  // 2,200 feet from the first and 2,500 from the second, which here is the airport's own position.
  assert.ok(distanceNm(long.center, HOME) * FEET_PER_NM < 1);
  assert.ok(Math.abs(distanceNm(long.center, long.primary.position) * FEET_PER_NM - 2200) < 1);
  assert.ok(Math.abs(distanceNm(long.center, (long.secondary as NavRunwayEnd).position) * FEET_PER_NM - 2500) < 1);
  assert.ok(Math.abs(long.directionTrue - 90) < 0.01, String(long.directionTrue));
  assert.deepEqual([long.lengthFeet, long.widthFeet, long.surface, long.lighted], [5000, 100, 'asphalt', true]);
  // An end whose opposite the data does not have: laid out along its own bearing, 180 magnetic with 12 east is 192 true.
  assert.deepEqual(short.designations, ['18', '36']);
  assert.equal(short.secondary, null);
  assert.equal(short.directionTrue, 192);
  assert.ok(Math.abs(distanceNm(short.center, short.primary.position) * FEET_PER_NM - 1000) < 1);
  assert.deepEqual([short.lengthFeet, short.surface], [2000, null]);

  // Which end faces which.
  const opposites: Array<[string, string]> = [['RW02L', 'RW20R'], ['RW20R', 'RW02L'], ['RW18C', 'RW36C'], ['RW36', 'RW18'], ['RW01', 'RW19'], ['RW09W', 'RW27W']];
  for (const [one, other] of opposites) assert.equal(oppositeRunway(one), other);
  for (const none of ['RW00', 'RW37', 'RW9', '09', 'RW09LL', '']) assert.equal(runwayDesignation(none), null, none);
  // Two parallel runways: left faces right.
  const parallel = pairRunways([end('RW02L', at(0, 0)), end('RW02R', at(0, 0.2)), end('RW20L', at(1, 0.5)), end('RW20R', at(1, 0.3))], null);
  assert.deepEqual(parallel.map((runway) => runway.designations), [['02L', '20R'], ['02R', '20L']]);
  assert.deepEqual(pairRunways([], null), []);
});

// ------------------------------------------------------------------ airspace

test('airspace: every shape with its limits and the box it lies in, and its boundary point by point', () => {
  const shapes = both((nav) => nav.airspaces(), 'the shapes');
  assert.deepEqual(shapes.map((shape) => [shape.id, shape.name, shape.part, shape.kind]), [[1, 'FIRST TOWN', 'A', 'controlled'], [2, 'FIRST TOWN', 'B', 'controlled'], [3, 'R-2501', 'A', 'restrictive'], [4, 'NO LIMITS', 'A', 'restrictive']]);
  assert.deepEqual(shapes.map((shape) => [shape.lower, shape.upper]), [
    [{ kind: 'ground' }, { kind: 'altitude', feet: 4400, above: 'msl' }],
    [{ kind: 'altitude', feet: 1500, above: 'msl' }, { kind: 'altitude', feet: 5400, above: 'msl' }],
    [{ kind: 'altitude', feet: 200, above: 'agl' }, { kind: 'unlimited' }],
    [null, null],
  ]);
  for (const shape of AIRSPACES) assert.deepEqual(both((nav) => nav.boundaryOf(shape.id), shape.name), shape.boundary);
  assert.deepEqual(both((nav) => nav.boundaryOf(99), 'no such shape'), []);
});

test('the box a boundary lies in: an arc reaches as far as it goes and no farther, and a great circle bows towards the pole', () => {
  const degrees = (miles: number): number => miles / 60.04;
  const close = (actual: number, expected: number, tolerance: number, what: string): void => assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual}, expected ${expected}`);

  // A circle of 5 miles: 5 minutes of latitude either way, and 5 miles of longitude at 34 north.
  const circle = boundaryBox([{ via: 'C', position: null, arcCenter: HOME, arcRadius: 5 }]);
  assert.ok(circle !== null);
  close(circle.north, 34 + degrees(5), 0.001, 'north');
  close(circle.south, 34 - degrees(5), 0.001, 'south');
  close(circle.east, -118 + degrees(5) / Math.cos((34 * Math.PI) / 180), 0.001, 'east');
  close(circle.west, -118 - degrees(5) / Math.cos((34 * Math.PI) / 180), 0.001, 'west');

  // The quarter of a ring from north round to east: it lies north-east of the centre, although its arcs are of whole circles.
  const quarter = boundaryBox(ring(HOME, 5, 10, 0, 90));
  assert.ok(quarter !== null);
  close(quarter.north, 34 + degrees(10), 0.001, 'north: the outer arc at its start');
  close(quarter.south, 34, 0.001, 'south: no farther than the centre');
  close(quarter.west, -118, 0.001, 'west: no farther than the centre');
  close(quarter.east, -118 + degrees(10) / Math.cos((34 * Math.PI) / 180), 0.002, 'east: the outer arc at its end');
  // The other way round the same two points, it is the other three quarters, and reaches as far south and west as the ring does.
  const rest = boundaryBox(ring(HOME, 5, 10, 90, 0));
  assert.ok(rest !== null);
  close(rest.south, 34 - degrees(10), 0.001, 'south');
  close(rest.west, -118 - degrees(10) / Math.cos((34 * Math.PI) / 180), 0.002, 'west');

  // Along the 49th parallel for five degrees: a rhumb line stays on it, a great circle rises 1.6 miles above it.
  const along = (via: 'G' | 'H'): NavBoundaryPoint[] => [
    { via, position: { lat: 49, lon: -123 }, arcCenter: null, arcRadius: null },
    { via: 'G', position: { lat: 49, lon: -118 }, arcCenter: null, arcRadius: null },
    { via: 'G', position: { lat: 48, lon: -120.5 }, arcCenter: null, arcRadius: null },
  ];
  close(boundaryBox(along('H'))?.north ?? 0, 49, 1e-9, 'a rhumb line');
  close(boundaryBox(along('G'))?.north ?? 0, 49.027, 0.001, 'a great circle');

  // Across the date line the box is told by its smallest and its largest longitude, as the units expect it.
  const across = boundaryBox([
    { via: 'G', position: { lat: 52, lon: 179.5 }, arcCenter: null, arcRadius: null },
    { via: 'G', position: { lat: 52, lon: -179.5 }, arcCenter: null, arcRadius: null },
    { via: 'G', position: { lat: 51, lon: 180 }, arcCenter: null, arcRadius: null },
  ]);
  assert.ok(across !== null && across.east - across.west > 180, JSON.stringify(across));

  // What is no boundary has no box.
  assert.equal(boundaryBox([]), null);
  assert.equal(boundaryBox([{ via: 'C', position: null, arcCenter: HOME, arcRadius: null }]), null);
  assert.equal(boundaryBox([{ via: 'R', position: HOME, arcCenter: null, arcRadius: 5 }, { via: 'G', position: at(1, 1), arcCenter: null, arcRadius: null }]), null);
  assert.equal(boundaryBox([{ via: 'G', position: HOME, arcCenter: null, arcRadius: null }, { via: 'G', position: null, arcCenter: null, arcRadius: null }]), null);
});

// ------------------------------------------------------------- the two stores

test('no navigation data at all finds nothing, and a database that was closed finds nothing more', () => {
  assert.equal(EMPTY_NAV_DATA.info, null);
  assert.equal(EMPTY_NAV_DATA.place({ kind: 'airport', ident: 'KAAA', region: '', airport: '' }), null);
  assert.deepEqual([EMPTY_NAV_DATA.placesWithPrefix('', ['airport'], 10), EMPTY_NAV_DATA.nearby('airport', HOME, 1000), EMPTY_NAV_DATA.airspaces(), EMPTY_NAV_DATA.proceduresOf('KAAA')], [[], [], [], []]);
  assert.equal(EMPTY_NAV_DATA.airportDetail('KAAA'), null);

  assert.deepEqual(database.info, { source: 'TEST', cycle: '2613', coverage: 'US', effective: '2026-12-24', expires: '2027-01-21' });
  const file = path.join(folder, 'test-2613.sqlite');
  const closed = NavDatabase.open(file);
  closed.close();
  assert.equal(closed.place({ kind: 'airport', ident: 'KAAA', region: '', airport: '' }), null);
  assert.deepEqual([closed.placesWithPrefix('A', ['vor'], 10), closed.nearby('vor', HOME, 100), closed.airspaces(), closed.proceduresOf('KAAA'), closed.boundaryOf(1)], [[], [], [], [], []]);
  assert.equal(closed.airportDetail('KAAA'), null);
});

test('a shape that is not one is not taken into the file', () => {
  const file = path.join(folder, 'shapes.sqlite');
  const writer = new NavDatabaseWriter(file);
  writer.add({ ident: 'KAAA', kind: 'airport', region: 'K2', area: 'USA', airport: null, position: HOME, name: null, frequency: null, variation: null, elevation: null, navaidClass: null });
  const shape = { kind: 'restrictive' as const, code: 'R', classification: '', designation: 'R1', part: 'A', name: 'R-1', lower: null, upper: null, region: 'K2' };
  const point = (position: Position | null, via: NavBoundaryPoint['via'] = 'G'): NavBoundaryPoint => ({ via, position, arcCenter: null, arcRadius: null });
  assert.equal(writer.addAirspace({ ...shape, points: [] }), null);
  assert.equal(writer.addAirspace({ ...shape, points: [point(HOME)] }), null);
  assert.equal(writer.addAirspace({ ...shape, points: [point(HOME), point(null)] }), null);
  assert.equal(writer.addAirspace({ ...shape, points: [point(HOME), point(at(1, 1), 'R')] }), null);
  // Two corners joined by straight lines enclose nothing; joined by a line and an arc they do.
  assert.equal(writer.addAirspace({ ...shape, points: [point(HOME), point(at(1, 1))] }), null);
  // A circle among other points is no shape either: a circle is a shape by itself.
  assert.equal(writer.addAirspace({ ...shape, points: [point(HOME), { via: 'C', position: null, arcCenter: HOME, arcRadius: 5 }] }), null);
  assert.equal(writer.addAirspace({ ...shape, points: [point(HOME), point(at(1, 1)), point(at(0, 2))] }), 1);
  assert.equal(writer.addAirspace({ ...shape, points: [point(at(0, 5)), { via: 'R', position: at(0, -5), arcCenter: HOME, arcRadius: 5 }] }), 2);
  writer.finish({ source: 'TEST', cycle: '2613', coverage: 'US', effective: null, expires: null }, { importedAt: '', fileName: '', fileBytes: 0, fileChanged: '' });
  const opened = NavDatabase.open(file);
  try {
    assert.deepEqual(opened.airspaces().map((each) => each.id), [1, 2]);
    assert.deepEqual([opened.boundaryOf(1).length, opened.boundaryOf(2).length], [3, 2]);
    // The half circle north of the line from east to west through its centre: its box reaches 5 miles north and no way south.
    const half = opened.airspaces()[1];
    assert.ok(half !== undefined && Math.abs((half.north - HOME.lat) * 60.04 - 5) < 0.01 && Math.abs(half.south - HOME.lat) < 0.001, JSON.stringify(half));
  } finally {
    opened.close();
  }
});
