/**
 * What the importer takes for the map display beyond places and
 * routes: an
 * airport with its runways, what the second source adds to it, airspace, and
 * the levels of service of an RNAV approach.
 *
 * The files are made by hand: the ARINC 424 lines of test/support/arinc.ts,
 * and a few rows in the layout of the public OurAirports files. The KSNA in
 * them is an invented one that has the real one's name. Expected values are
 * what the lines and rows say, read off them here.
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { distanceNm } from '../../src/core/geo/position.ts';
import { NavDatabase } from '../../src/host/mfd/navdb/database.ts';
import type { ArincImportResult } from '../../src/host/mfd/navdb/import-arinc424.ts';
import { importArinc424, ourAirportsBeside } from '../../src/host/mfd/navdb/import-arinc424.ts';
import { makeCard } from '../../src/host/mfd/card.ts';
import type { NavData } from '../../src/core/mfd/navdb/navdata.ts';
import { arincLine, controlledLine, fileWithRoutes, INVENTED_MOA, INVENTED_RESTRICTED, KSNA_CLASS_C, legLine, R19R_APPROACH, restrictiveLine } from './support/arinc.ts';

let folder = '';
let made = 0;
const fresh = (name: string): string => path.join(folder, `${++made}-${name}`);

before(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-navdb-details-'));
});
after(async () => {
  await rm(folder, { recursive: true, force: true });
});

async function fileOf(text: string): Promise<string> {
  const file = fresh('data.dat');
  await writeFile(file, text, 'latin1');
  return file;
}

const AIRPORTS_HEADER =
  '"id","ident","type","name","latitude_deg","longitude_deg","elevation_ft","continent","iso_country","iso_region","municipality","scheduled_service","icao_code","iata_code","gps_code","local_code","home_link","wikipedia_link","keywords"';
const RUNWAYS_HEADER =
  '"id","airport_ref","airport_ident","length_ft","width_ft","surface","lighted","closed","le_ident","le_latitude_deg","le_longitude_deg","le_elevation_ft","le_heading_degT","le_displaced_threshold_ft","he_ident","he_latitude_deg","he_longitude_deg","he_elevation_ft","he_heading_degT","he_displaced_threshold_ft"';
const FREQUENCIES_HEADER = '"id","airport_ref","airport_ident","type","description","frequency_mhz"';
const REGIONS_HEADER = '"id","code","local_code","name","continent","iso_country","wikipedia_link","keywords"';

/** A folder of the second source that knows KSNA at a latitude and longitude, with two runways and two frequencies. */
async function secondSource(lat = 33.675, lon = -117.868): Promise<string> {
  const where = fresh('ourairports');
  await mkdir(where);
  const write = (name: string, rows: string[]): Promise<void> => writeFile(path.join(where, name), `${rows.join('\n')}\n`);
  await write('regions.csv', [REGIONS_HEADER, '1,"US-CA","CA","California","NA","US",,']);
  await write('airports.csv', [AIRPORTS_HEADER, `1,"KSNA","large_airport","Orange County",${lat},${lon},56,"NA","US","US-CA","Santa Ana","yes","KSNA","SNA","KSNA","SNA",,,`]);
  await write('runways.csv', [
    RUNWAYS_HEADER,
    // The long runway of asphalt and lighted, the short one of turf and not: so that each end shows whose it is.
    '11,1,"KSNA",5700,150,"ASP",1,0,"1L",,,,,,"19R",,,,,',
    '12,1,"KSNA",2886,75,"TURF",0,0,"01R",,,,,,"19L",,,,,',
  ]);
  await write('airport-frequencies.csv', [FREQUENCIES_HEADER, '31,1,"KSNA","TWR","John Wayne Tower",126.8', '32,1,"KSNA","ATIS","ATIS",126']);
  return where;
}

async function imported(extra: readonly string[], ourAirports: string | null): Promise<{ result: ArincImportResult; db: NavDatabase }> {
  const target = fresh('nav.sqlite');
  const result = await importArinc424({ file: await fileOf(fileWithRoutes(extra)), database: target, ourAirports });
  return { result, db: NavDatabase.open(target) };
}

// ------------------------------------------------------------------ airports

test('an airport is written with what its own record and its runways\' records say, and with what the second source knows of it', async () => {
  const { result, db } = await imported([], await secondSource());
  try {
    assert.deepEqual(result.details, { airportsSupplemented: 1, airportsWithTown: 1, runwayEnds: 4, runwayEndsWithSurface: 4, frequencies: 2, airspaces: 0, approachesWithService: 0 });
    assert.deepEqual(result.supplement?.filesRead, ['regions.csv', 'airports.csv', 'runways.csv', 'airport-frequencies.csv']);
    assert.deepEqual(result.supplement?.filesMissing, []);

    const airport = db.airportDetail('KSNA');
    assert.ok(airport !== null);
    // From the airport's own record: column 31 `Y`, column 32 `H`, column 81 `C`, 57 hundred feet of runway, 56 feet up, 12 east.
    assert.deepEqual(
      [airport.place.name, airport.place.region, airport.place.elevation, airport.place.variation, airport.use, airport.ifr, airport.longestRunwayFeet, airport.longestRunwaySurface],
      ['JOHN WAYNE/ORANGE COUNTY', 'K2', 56, 12, 'civil', true, 5700, 'hard'],
    );
    // From the second source: the town in capitals, the state by its name, and a tower because a tower has a frequency.
    assert.deepEqual([airport.city, airport.state, airport.towered], ['SANTA ANA', 'California', true]);
    assert.deepEqual(airport.frequencies, [
      { kind: 'TWR', description: 'JOHN WAYNE TOWER', mhz: 126.8 },
      { kind: 'ATIS', description: 'ATIS', mhz: 126 },
    ]);
    // Each runway end: length, width, bearing, threshold elevation and displacement from its own record; surface and
    // lights from the row of the second source that names it (`1L` there is `RW01L` here).
    assert.deepEqual(
      airport.ends.map((end) => [end.ident, end.lengthFeet, end.widthFeet, end.bearing, end.bearingIsTrue, end.elevation, end.displacedFeet, end.surface, end.lighted]),
      [
        ['RW01L', 5700, 150, 16, false, 54, 0, 'asphalt', true],
        ['RW01R', 2886, 150, 16, false, 54, 0, 'grass', false],
        ['RW19L', 2886, 150, 196, false, 54, 0, 'grass', false],
        ['RW19R', 5700, 150, 196, false, 54, 0, 'asphalt', true],
      ],
    );
    // Its runways, each once, for a search that chooses by them.
    assert.deepEqual(airport.runways, [{ lengthFeet: 5700, surface: 'asphalt' }, { lengthFeet: 2886, surface: 'grass' }]);
    const [near] = db.nearby('airport', airport.place.position, 5);
    assert.deepEqual(near?.airport, { use: 'civil', ifr: true, towered: true, longestRunwayFeet: 5700, longestRunwaySurface: 'hard', runways: airport.runways });
    assert.deepEqual(db.detailCounts(), { airportsWithTown: 1, airportsWithTower: 1, runwayEnds: 4, runwayEndsWithSurface: 4, frequencies: 2, airspaces: 0, approachesWithService: 0 });
  } finally {
    db.close();
  }
});

test('without a second source, and where it does not know the airport, the database says nothing it does not know', async () => {
  const bare = (airport: NonNullable<ReturnType<NavData['airportDetail']>>): unknown[] => [
    airport.city, airport.state, airport.towered, airport.frequencies, airport.ends.map((end) => [end.surface, end.lighted]), airport.runways.map((runway) => runway.surface),
  ];
  const nothing = ['', '', null, [], [[null, null], [null, null], [null, null], [null, null]], [null, null]];

  const without = await imported([], null);
  try {
    assert.equal(without.result.supplement, null);
    assert.deepEqual(without.result.details, { airportsSupplemented: 0, airportsWithTown: 0, runwayEnds: 4, runwayEndsWithSurface: 0, frequencies: 0, airspaces: 0, approachesWithService: 0 });
    const airport = without.db.airportDetail('KSNA');
    assert.ok(airport !== null);
    assert.deepEqual(bare(airport), nothing);
    // What its own records say is there all the same.
    assert.deepEqual([airport.use, airport.longestRunwaySurface, airport.ends[0]?.lengthFeet], ['civil', 'hard', 5700]);
  } finally {
    without.db.close();
  }

  // An airport of the same name half a degree away is another airport: a name alone is not believed.
  const elsewhere = await imported([], await secondSource(34.175, -117.868));
  try {
    assert.ok(distanceNm({ lat: 34.175, lon: -117.868 }, { lat: 33.675, lon: -117.868 }) > 29);
    assert.equal(elsewhere.result.details.airportsSupplemented, 0);
    assert.deepEqual(elsewhere.result.supplement?.filesMissing, []);
    assert.deepEqual(bare(elsewhere.db.airportDetail('KSNA') as NonNullable<ReturnType<NavData['airportDetail']>>), nothing);
  } finally {
    elsewhere.db.close();
  }

  // A folder that is not there, or has not the files: the import is made without, and says which files it missed.
  const missing = await imported([], path.join(folder, 'no-such-folder'));
  try {
    assert.deepEqual(missing.result.supplement?.filesRead, []);
    assert.deepEqual(missing.result.supplement?.filesMissing.map((file) => file.file).sort(), ['airport-frequencies.csv', 'airports.csv', 'regions.csv', 'runways.csv']);
    assert.deepEqual(bare(missing.db.airportDetail('KSNA') as NonNullable<ReturnType<NavData['airportDetail']>>), nothing);
  } finally {
    missing.db.close();
  }
});

test('the second source is looked for beside the folder of the file itself, and the data card is made with it', async () => {
  // The layout the development data has: <somewhere>/faa-cifp/FAACIFP18 and <somewhere>/ourairports/.
  const base = fresh('dev-navdata');
  await mkdir(path.join(base, 'faa-cifp'), { recursive: true });
  const file = path.join(base, 'faa-cifp', 'FAACIFP18');
  await writeFile(file, fileWithRoutes(), 'latin1');
  assert.equal(ourAirportsBeside(file), null);
  const source = await secondSource();
  await mkdir(path.join(base, 'ourairports'));
  for (const name of ['regions.csv', 'airports.csv', 'runways.csv', 'airport-frequencies.csv']) {
    await writeFile(path.join(base, 'ourairports', name), await import('node:fs/promises').then((fs) => fs.readFile(path.join(source, name))));
  }
  assert.equal(ourAirportsBeside(file), path.join(base, 'ourairports'));

  const cards = fresh('mfd');
  await mkdir(cards);
  const { card, withDetails } = await makeCard(file, cards);
  assert.equal(withDetails, true);
  const db = NavDatabase.open(card);
  assert.equal(db.airportDetail('KSNA')?.city, 'SANTA ANA');
  db.close();
});

// ------------------------------------------------------------------ airspace

test('airspace: each part is a shape with its own limits and its boundary, and a line that only continues a record is passed over', async () => {
  const { result, db } = await imported([...KSNA_CLASS_C, ...INVENTED_MOA, INVENTED_RESTRICTED], null);
  try {
    assert.equal(result.details.airspaces, 4);
    assert.deepEqual(Object.keys(result.leftOut).filter((reason) => reason.startsWith('airspace')), []);
    const shapes = db.airspaces();
    assert.deepEqual(
      shapes.map((shape) => [shape.kind, shape.code, shape.classification, shape.designation, shape.part, shape.name, shape.lower, shape.upper]),
      [
        ['controlled', 'A', 'C', 'KSNA', 'A', 'INVENTED CLASS C', { kind: 'ground' }, { kind: 'altitude', feet: 3000, above: 'msl' }],
        ['controlled', 'A', 'C', 'KSNA', 'B', 'INVENTED CLASS C', { kind: 'altitude', feet: 1500, above: 'msl' }, { kind: 'altitude', feet: 3000, above: 'msl' }],
        // A flight level is feet above the sea, a hundred to the level.
        ['restrictive', 'M', '', 'INVENTED 1', 'A', 'INVENTED ONE MOA', { kind: 'altitude', feet: 500, above: 'agl' }, { kind: 'altitude', feet: 18000, above: 'msl' }],
        ['restrictive', 'R', '', 'INVENTED 2', 'A', 'INVENTED TWO', { kind: 'ground' }, { kind: 'unlimited' }],
      ],
    );
    const center = { lat: 33.675, lon: -117 - 52 / 60 - 6 / 3600 };
    const [circle, shelf, moa, restricted] = shapes.map((shape) => db.boundaryOf(shape.id));
    // A circle of four miles round the airport.
    assert.equal(circle?.length, 1);
    assert.deepEqual([circle?.[0]?.via, circle?.[0]?.position, circle?.[0]?.arcRadius], ['C', null, 4]);
    assert.ok(distanceNm(circle?.[0]?.arcCenter ?? { lat: 0, lon: 0 }, center) < 0.001);
    // The shelf: out along a great circle, clockwise along the ten mile arc, in along a rhumb line, counter-clockwise
    // along the four mile arc. Each corner is where the line says, and the arcs have the airport for their centre.
    assert.deepEqual(shelf?.map((point) => point.via), ['G', 'R', 'H', 'L']);
    const away = shelf?.map((point) => Math.round(distanceNm(center, point.position ?? center) * 10) / 10);
    assert.deepEqual(away, [4, 10, 10, 4]);
    assert.deepEqual(shelf?.map((point) => (point.arcCenter === null ? null : distanceNm(point.arcCenter, center) < 0.001)), [null, true, null, true]);
    // The box each lies in: the circle's is eight miles high, about the airport.
    const [first] = shapes;
    assert.ok(first !== undefined && Math.abs((first.north - first.south) * 60.04 - 8) < 0.01 && first.north > center.lat && first.south < center.lat);
    // The area of four corners: the line that names who controls it is no point of its boundary.
    assert.equal(moa?.length, 4);
    assert.deepEqual(moa?.map((point) => point.via), ['G', 'G', 'H', 'G']);
    assert.deepEqual([restricted?.[0]?.via, restricted?.[0]?.arcRadius], ['C', 5.5]);
  } finally {
    db.close();
  }
});

test('an airspace of which a record cannot be right is left out whole; so is a part with no height, and one that does not close', async () => {
  const somewhere = (index: number): string => `N3${index}000000W118000000`;
  const good = (designation: string): string[] => [
    restrictiveLine('R', designation, 'A', '0010', 'G', { 33: somewhere(1), 82: 'GND', 87: 'A', 88: '05000', 93: 'M', 94: designation }),
    restrictiveLine('R', designation, 'A', '0020', 'G', { 33: somewhere(2) }),
    restrictiveLine('R', designation, 'A', '0030', 'GE', { 33: somewhere(3) }),
  ];
  const extra = [
    ...good('FIRST'),
    // A boundary that goes on in a way that is not known: the record is refused, and takes its airspace with it.
    restrictiveLine('R', 'BROKEN', 'A', '0010', 'G', { 33: somewhere(1), 82: 'GND', 87: 'A', 88: '05000', 93: 'M', 94: 'BROKEN' }),
    restrictiveLine('R', 'BROKEN', 'A', '0020', 'X', { 33: somewhere(2) }),
    restrictiveLine('R', 'BROKEN', 'A', '0030', 'GE', { 33: somewhere(3) }),
    // Two parts, the second from the ground up to no height above it: that part is none.
    restrictiveLine('M', 'FLAT', 'A', '0010', 'CE', { 52: somewhere(4), 71: '0050', 82: 'GND', 87: 'A', 88: '03000', 93: 'M', 94: 'FLAT MOA' }),
    restrictiveLine('M', 'FLAT', 'B', '0020', 'CE', { 52: somewhere(5), 71: '0050', 82: 'GND', 87: 'A', 88: '00000', 93: 'A', 94: 'FLAT MOA' }),
    // A boundary that never returns to where it began.
    restrictiveLine('R', 'OPEN', 'A', '0010', 'G', { 33: somewhere(1), 82: 'GND', 87: 'A', 88: '05000', 93: 'M', 94: 'OPEN' }),
    restrictiveLine('R', 'OPEN', 'A', '0020', 'G', { 33: somewhere(2) }),
    // Points that are not in the order of their numbers would draw another shape.
    restrictiveLine('R', 'JUMBLED', 'A', '0020', 'G', { 33: somewhere(1), 82: 'GND', 87: 'A', 88: '05000', 93: 'M', 94: 'JUMBLED' }),
    restrictiveLine('R', 'JUMBLED', 'A', '0010', 'G', { 33: somewhere(2) }),
    restrictiveLine('R', 'JUMBLED', 'A', '0030', 'GE', { 33: somewhere(3) }),
    // A boundary of two corners is no shape.
    controlledLine('Z', 'KSNA', 'D', 'A', '0010', 'G', { 33: somewhere(1), 82: 'GND', 87: 'A', 88: '02500', 93: 'M', 94: 'TWO CORNERS' }),
    controlledLine('Z', 'KSNA', 'D', 'A', '0020', 'GE', { 33: somewhere(1) }),
    ...good('LAST'),
  ];
  const { result, db } = await imported(extra, null);
  try {
    assert.deepEqual(db.airspaces().map((shape) => `${shape.designation} ${shape.part}`), ['FIRST A', 'FLAT A', 'LAST A']);
    assert.equal(result.details.airspaces, 3);
    assert.deepEqual(Object.fromEntries(Object.entries(result.leftOut).filter(([reason]) => reason.startsWith('airspace'))), {
      'airspace: not usable': 1,
      'airspace: left out whole, because a record of it cannot be right': 2,
      'airspace: a part with no height': 1,
      'airspace: a part whose boundary does not close': 1,
      'airspace: a part whose boundary is not one': 1,
    });
    // Nothing of what was left out is in the file: no shape, and no point without one.
    assert.deepEqual(db.airspaces().map((shape) => db.boundaryOf(shape.id).length), [3, 1, 3]);
  } finally {
    db.close();
  }
});

// -------------------------------------------------------- levels of service

test('the levels of service of an RNAV approach go with it; listed with none is not the same as not listed', async () => {
  const fix = (ident: string, section: string): Record<number, string> => ({ 30: ident, 35: 'K2', 37: section });
  // An approach of which the file lists the levels, and marks none as authorised.
  const none = [
    legLine('F', 'R01L', 'R', '', '010', 'IF', { ...fix('TESTA', 'EA'), 40: 'E', 43: 'I' }),
    legLine('F', 'R01L', 'R', '', '020', 'TF', { ...fix('TESTB', 'PC'), 39: '1', 40: 'E', 43: 'F' }),
    legLine('F', 'R01L', 'R', '', '020', '', { ...fix('TESTB', 'PC'), 39: '2', 40: 'W', 41: 'N', 52: 'N', 63: 'N' }),
    legLine('F', 'R01L', 'R', '', '030', 'TF', { ...fix('RW01L', 'PG'), 40: 'GY', 43: 'M' }),
  ];
  const { result, db } = await imported([...R19R_APPROACH, ...none], null);
  try {
    assert.equal(result.details.approachesWithService, 2);
    const procedures = db.proceduresOf('KSNA');
    const service = (ident: string): unknown => procedures.find((procedure) => procedure.ident === ident)?.service;
    // The line of R19R marks LPV and LNAV with `A`, and what stands between them with `N`.
    assert.deepEqual(service('R19R'), ['LPV', 'LNAV']);
    assert.deepEqual(service('R01L'), []);
    // The ILS and the others have no such line.
    assert.equal(service('I19R'), undefined);
    assert.equal(service('TEST1'), undefined);
    // The line is no leg: the approach has its three.
    assert.deepEqual(procedures.find((procedure) => procedure.ident === 'R19R')?.parts.map((part) => part.legs.map((leg) => `${leg.path} ${leg.fix?.ident ?? '-'}`)), [['IF TESTA', 'TF TESTB', 'TF RW19R']]);
    // Every procedure of the airport comes with all of its legs, as many as the list of them counts.
    const summary = db.procedures('KSNA');
    assert.deepEqual(procedures.map((procedure) => `${procedure.kind} ${procedure.ident}`), summary.map((procedure) => `${procedure.kind} ${procedure.ident}`));
    for (const procedure of procedures) {
      const listed = summary.find((each) => each.kind === procedure.kind && each.ident === procedure.ident);
      assert.deepEqual(procedure.parts.map((part) => [part.routeType, part.transition, part.legs.length]), listed?.parts.map((part) => [part.routeType, part.transition, part.legs]), procedure.ident);
      assert.deepEqual(procedure, db.procedure('KSNA', procedure.kind, procedure.ident) === null ? null : { ...(db.procedure('KSNA', procedure.kind, procedure.ident) as object), ...(procedure.service === undefined ? {} : { service: procedure.service }) });
    }
    // A fix of the airport's own is named with the airport, a runway too, a waypoint en route without.
    const [, faf, map] = procedures.find((procedure) => procedure.ident === 'R19R')?.parts[0]?.legs ?? [];
    assert.deepEqual([faf?.fix?.airport, map?.fix?.airport, procedures.find((procedure) => procedure.ident === 'R19R')?.parts[0]?.legs[0]?.fix?.airport], ['KSNA', 'KSNA', undefined]);
    assert.deepEqual(db.proceduresOf('KDAL'), []);
  } finally {
    db.close();
  }
  assert.ok(arincLine({ 1: 'S' }).length === 132);
});
