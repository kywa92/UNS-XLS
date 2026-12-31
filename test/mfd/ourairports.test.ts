/**
 * The reader of the OurAirports files: the town of an airport, the surface
 * and lighting of its runways, and its frequencies, to add to what an
 * ARINC 424 file holds.
 *
 * Every file here is written by hand, in a folder of its own. The headers are
 * the ones the real files have; the rows are made up, around a few airports
 * everybody knows, with round numbers. What a test expects is read off the
 * rows it wrote. The last test alone reads the real files, and only where
 * they happen to be on the computer.
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import type { AirportSupplement, OurAirportsResult, RunwaySurface } from '../../src/host/mfd/navdb/ourairports.ts';
import { readOurAirports } from '../../src/host/mfd/navdb/ourairports.ts';
import { dm } from '../fixtures/nav.ts';

const REGIONS_HEADER = '"id","code","local_code","name","continent","iso_country","wikipedia_link","keywords"';
const AIRPORTS_HEADER =
  '"id","ident","type","name","latitude_deg","longitude_deg","elevation_ft","continent","iso_country","iso_region","municipality","scheduled_service","icao_code","iata_code","gps_code","local_code","home_link","wikipedia_link","keywords"';
const RUNWAYS_HEADER =
  '"id","airport_ref","airport_ident","length_ft","width_ft","surface","lighted","closed","le_ident","le_latitude_deg","le_longitude_deg","le_elevation_ft","le_heading_degT","le_displaced_threshold_ft","he_ident","he_latitude_deg","he_longitude_deg","he_elevation_ft","he_heading_degT","he_displaced_threshold_ft"';
const FREQUENCIES_HEADER = '"id","airport_ref","airport_ident","type","description","frequency_mhz"';

const REGIONS = 'regions.csv';
const AIRPORTS = 'airports.csv';
const RUNWAYS = 'runways.csv';
const FREQUENCIES = 'airport-frequencies.csv';

// Two airports as the file would write them: numbers bare, text in quotes, nothing where there is nothing.
const KSNA_ROW = '1,"KSNA","large_airport","Orange County",33.68,-117.87,56,"NA","US","US-CA","Santa Ana","yes","KSNA","SNA","KSNA","SNA",,,';
const KLAX_ROW = '2,"KLAX","large_airport","Los Angeles",33.94,-118.41,125,"NA","US","US-CA","Los Angeles","yes","KLAX","LAX","KLAX","LAX",,,';
const KSNA_AT = { lat: 33.68, lon: -117.87 };
const KLAX_AT = { lat: 33.94, lon: -118.41 };
const CALIFORNIA_ROW = '1,"US-CA","CA","California","NA","US",,';

let root = '';
let made = 0;

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'uns-xls-ourairports-'));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A folder of its own with the given files, each given as its lines or as its whole text. */
async function folderOf(files: Record<string, readonly string[] | string>): Promise<string> {
  const folder = path.join(root, String(++made));
  await mkdir(folder);
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(folder, name), typeof content === 'string' ? content : `${content.join('\n')}\n`);
  return folder;
}

/** A text field as CSV writes it when it has to: in quotes, a quote inside it written twice. */
const quoted = (text: string): string => `"${text.replaceAll('"', '""')}"`;

/** A row of airports.csv for a small airport, with what a test varies. */
function airportRow(id: number, ident: string, lat: number, lon: number, more: { town?: string; region?: string; gps?: string; local?: string } = {}): string {
  return `${id},${quoted(ident)},"small_airport","Airport ${id}",${lat},${lon},100,"NA","US",${quoted(more.region ?? 'US-CA')},${quoted(more.town ?? '')},"no",,,${quoted(more.gps ?? '')},${quoted(more.local ?? '')},,,`;
}

/** A row of runways.csv for the airport numbered 1, KSNA, with what a test varies. */
function runwayRow(id: number, more: { surface?: string; lighted?: string; closed?: string; length?: string; width?: string; low?: string; high?: string }): string {
  return `${id},1,"KSNA",${more.length ?? '3000'},${more.width ?? '60'},${quoted(more.surface ?? 'ASP')},${more.lighted ?? '0'},${more.closed ?? '0'},${quoted(more.low ?? '09')},,,,,,${quoted(more.high ?? '27')},,,,,`;
}

function found(result: OurAirportsResult, ident: string, near: { lat: number; lon: number }): AirportSupplement {
  const airport = result.index.find(ident, near);
  assert.ok(airport, `${ident} is not found`);
  return airport;
}

// ------------------------------------------------------------ a whole folder

test('the four files of a folder make airports with their town, region, runways and frequencies', async () => {
  const result = await readOurAirports(
    await folderOf({
      [REGIONS]: [REGIONS_HEADER, CALIFORNIA_ROW, '2,"US-AK","AK","Alaska","NA","US",,'],
      [AIRPORTS]: [AIRPORTS_HEADER, KSNA_ROW, '3,"PAJN","medium_airport","Juneau",58.35,-134.58,25,"NA","US","US-AK","Juneau","yes","PAJN","JNU","PAJN","JNU",,,'],
      [RUNWAYS]: [
        RUNWAYS_HEADER,
        '11,1,"KSNA",5700,150,"ASP",1,0,"2L",,,,,,"20R",,,,,',
        '12,3,"PAJN",8850,150,"ASPH-G",1,0,"08",,,,,,"26",,,,,',
        '13,1,"KSNA",2890,75,"CONC",0,0,"2R",,,,,,"20L",,,,,',
      ],
      // The frequencies of the two airports are mixed, as they may be in the file.
      [FREQUENCIES]: [FREQUENCIES_HEADER, '21,1,"KSNA","ATIS","ATIS",126', '22,1,"KSNA","TWR","JOHN WAYNE TWR",126.8', '23,3,"PAJN","CTAF","CTAF",118.7', '24,1,"KSNA","GND","GND",120.8'],
    }),
  );

  assert.deepEqual(result.filesRead, [REGIONS, AIRPORTS, RUNWAYS, FREQUENCIES]);
  assert.deepEqual(result.filesMissing, []);
  assert.deepEqual(result.leftOut, {});
  assert.deepEqual(result.index.counts, { airports: 2, runways: 3, frequencies: 4 });
  assert.deepEqual(found(result, 'KSNA', KSNA_AT), {
    codes: ['KSNA', 'SNA'],
    position: { lat: 33.68, lon: -117.87 },
    kind: 'large_airport',
    city: 'SANTA ANA',
    regionName: 'California',
    country: 'US',
    runways: [
      { ends: ['02L', '20R'], surfaceText: 'ASP', surface: 'asphalt', lighted: true, closed: false, lengthFeet: 5700, widthFeet: 150 },
      { ends: ['02R', '20L'], surfaceText: 'CONC', surface: 'concrete', lighted: false, closed: false, lengthFeet: 2890, widthFeet: 75 },
    ],
    frequencies: [
      { kind: 'ATIS', description: 'ATIS', mhz: 126 },
      { kind: 'TWR', description: 'JOHN WAYNE TWR', mhz: 126.8 },
      { kind: 'GND', description: 'GND', mhz: 120.8 },
    ],
  });
  assert.deepEqual(found(result, 'PAJN', { lat: 58.35, lon: -134.58 }), {
    codes: ['PAJN', 'JNU'],
    position: { lat: 58.35, lon: -134.58 },
    kind: 'medium_airport',
    city: 'JUNEAU',
    regionName: 'Alaska',
    country: 'US',
    runways: [{ ends: ['08', '26'], surfaceText: 'ASPH-G', surface: 'asphalt', lighted: true, closed: false, lengthFeet: 8850, widthFeet: 150 }],
    frequencies: [{ kind: 'CTAF', description: 'CTAF', mhz: 118.7 }],
  });
});

// ------------------------------------------------------------------ finding

test('an airport is found by any of its codes, and only where it lies', async () => {
  // A minute of latitude is a nautical mile: on the sphere the project measures on, 3440.065 x pi / 10800 = 1.0007 NM.
  const minutes = (count: number): number => count / 60;
  const result = await readOurAirports(
    await folderOf({
      [AIRPORTS]: [
        AIRPORTS_HEADER,
        KSNA_ROW,
        // Filed under a number of the file's own, and known to pilots by two other codes.
        airportRow(5, 'US-0042', 40, -100, { gps: 'K55X', local: '55X' }),
        // No identifier of the file's own, and one code, typed small: it is still an airport.
        airportRow(6, '', 45, -90, { local: ' 66y ' }),
      ],
    }),
  );
  const strip = { lat: 40, lon: -100 };

  for (const ident of ['KSNA', 'SNA', 'ksna', ' sna ']) assert.equal(found(result, ident, KSNA_AT).city, 'SANTA ANA', ident);
  for (const ident of ['US-0042', 'K55X', '55X']) assert.deepEqual(found(result, ident, strip).codes, ['US-0042', 'K55X', '55X'], ident);
  assert.deepEqual(found(result, '66Y', { lat: 45, lon: -90 }).codes, ['66Y']);
  assert.deepEqual(result.leftOut, {});
  assert.equal(result.index.find('JNU', KSNA_AT), null, 'a code that no airport has');
  assert.equal(result.index.find('', KSNA_AT), null);

  // The code alone is not enough: the place has to agree, to within 5 NM unless the caller says.
  assert.ok(result.index.find('55X', { lat: 40 + minutes(4), lon: -100 }), '4.003 NM away');
  assert.equal(result.index.find('55X', { lat: 40 + minutes(6), lon: -100 }), null, '6.004 NM away');
  assert.ok(result.index.find('55X', { lat: 40 + minutes(6), lon: -100 }, 7), '6.004 NM away, and 7 allowed');
  assert.equal(result.index.find('55X', { lat: 40 + minutes(4), lon: -100 }, 3.9), null, '4.003 NM away, and 3.9 allowed');
  assert.equal(result.index.find('KSNA', strip), null, 'the right code on the wrong side of the country');
  assert.equal(result.index.find('KSNA', { lat: Number.NaN, lon: -117.87 }), null, 'a place that is none');
});

test('of several airports with one code, the nearest within reach is the one meant', async () => {
  const minutes = (count: number): number => count / 60;
  const result = await readOurAirports(
    await folderOf({
      [AIRPORTS]: [
        AIRPORTS_HEADER,
        // Three airports that their countries all call ABC: two of them 3 NM apart, the third on another continent.
        airportRow(1, 'ZZ01', 40, -100, { local: 'ABC', town: 'Alpha' }),
        airportRow(2, 'ZZ02', 40 + minutes(3), -100, { local: 'ABC', town: 'Bravo' }),
        airportRow(3, 'ZZ03', 50, 10, { local: 'ABC', town: 'Charlie' }),
      ],
    }),
  );
  assert.equal(found(result, 'ABC', { lat: 40 + minutes(1), lon: -100 }).city, 'ALPHA', '1 NM from the first and 2 from the second');
  assert.equal(found(result, 'ABC', { lat: 40 + minutes(2), lon: -100 }).city, 'BRAVO', '2 NM from the first and 1 from the second');
  assert.equal(found(result, 'ABC', { lat: 50, lon: 10 }).city, 'CHARLIE');
  assert.equal(result.index.find('ABC', { lat: 45, lon: -50 }), null, 'far from all three');
  assert.deepEqual(result.index.counts, { airports: 3, runways: 0, frequencies: 0 });
});

// ---------------------------------------------------------------------- CSV

test('a field in quotes may hold commas, quotes written twice, and line breaks', async () => {
  const result = await readOurAirports(
    await folderOf({
      [AIRPORTS]: [
        AIRPORTS_HEADER,
        // A comma in the town, a quote in the name, and keywords that run over three lines of the file.
        '1,"KSNA","large_airport","John ""Duke"" Wayne, Orange County",33.68,-117.87,56,"NA","US","US-CA","Santa Ana, Orange County","yes","KSNA","SNA","KSNA","SNA",,,"first line',
        'second line, with a comma and a ""quote""',
        'third line"',
        KLAX_ROW,
      ],
      [FREQUENCIES]: [
        FREQUENCIES_HEADER,
        // A line break in a field that is read: it is a blank to the unit.
        '21,1,"KSNA","CLD","CLNC',
        'DEL",118',
        '22,1,"KSNA","TWR","TWR ""NORTH"", ""SOUTH""",126.8',
        '23,2,"KLAX","TWR","",133.9',
      ],
    }),
  );
  assert.deepEqual(result.leftOut, {});
  assert.deepEqual(result.index.counts, { airports: 2, runways: 0, frequencies: 3 });
  const ksna = found(result, 'KSNA', KSNA_AT);
  assert.equal(ksna.city, 'SANTA ANA ORANGE COUNTY');
  assert.deepEqual(ksna.frequencies, [
    { kind: 'CLD', description: 'CLNC DEL', mhz: 118 },
    { kind: 'TWR', description: 'TWR "NORTH", "SOUTH"', mhz: 126.8 },
  ]);
  assert.deepEqual(found(result, 'KLAX', KLAX_AT).frequencies, [{ kind: 'TWR', description: '', mhz: 133.9 }], 'the row after the ones with line breaks');
});

test('line ends of either kind, a byte order mark, empty lines and a last line without an end are all read', async () => {
  const lines = [AIRPORTS_HEADER, KSNA_ROW, '', KLAX_ROW];
  for (const [what, text] of [
    ['carriage return and line feed', `${lines.join('\r\n')}\r\n`],
    ['a byte order mark before the header', `\uFEFF${lines.join('\n')}\n`],
    ['no line end after the last row', lines.join('\n')],
    ['empty lines at the end', `${lines.join('\n')}\n\n   \n`],
  ] as const) {
    const result = await readOurAirports(await folderOf({ [AIRPORTS]: text }));
    assert.deepEqual(result.filesRead, [AIRPORTS], what);
    assert.deepEqual(result.leftOut, {}, what);
    assert.deepEqual(result.index.counts, { airports: 2, runways: 0, frequencies: 0 }, what);
    assert.equal(found(result, 'KSNA', KSNA_AT).city, 'SANTA ANA', what);
    assert.equal(found(result, 'LAX', KLAX_AT).city, 'LOS ANGELES', what);
  }
});

test('columns are found by their names in the header, wherever they stand', async () => {
  const result = await readOurAirports(
    await folderOf({
      // Other columns, in another order, with one the reader has never heard of, and names without quotes.
      [REGIONS]: ['name,added_later,code', '"California","x","US-CA"'],
      [AIRPORTS]: [
        'municipality,local_code,gps_code,icao_code,iso_region,iso_country,longitude_deg,latitude_deg,type,ident,id,added_later',
        '"Santa Ana","SNA","KSNA","KSNA","US-CA","US",-117.87,33.68,"large_airport","KSNA",1,"x"',
      ],
      [RUNWAYS]: ['he_ident,le_ident,closed,lighted,surface,width_ft,length_ft,airport_ident,airport_ref', '"20R","2L",0,1,"ASP",150,5700,"KSNA",1'],
      [FREQUENCIES]: ['frequency_mhz,description,type,airport_ident,airport_ref', '126.8,"TWR","TWR","KSNA",1'],
    }),
  );
  assert.deepEqual(result.filesMissing, []);
  assert.deepEqual(result.leftOut, {});
  assert.deepEqual(found(result, 'SNA', KSNA_AT), {
    codes: ['KSNA', 'SNA'],
    position: { lat: 33.68, lon: -117.87 },
    kind: 'large_airport',
    city: 'SANTA ANA',
    regionName: 'California',
    country: 'US',
    runways: [{ ends: ['02L', '20R'], surfaceText: 'ASP', surface: 'asphalt', lighted: true, closed: false, lengthFeet: 5700, widthFeet: 150 }],
    frequencies: [{ kind: 'TWR', description: 'TWR', mhz: 126.8 }],
  });
});

test('a file whose header lacks a column that is read is not used, and says which', async () => {
  const withoutSurface = RUNWAYS_HEADER.replace('"surface",', '');
  const result = await readOurAirports(
    await folderOf({
      [AIRPORTS]: [AIRPORTS_HEADER, KSNA_ROW],
      // A file without the column, and a file that calls it something else. Neither is read by where a column used to stand.
      [RUNWAYS]: [withoutSurface, '11,1,"KSNA",5700,150,1,0,"2L",,,,,,"20R",,,,,'],
      [FREQUENCIES]: [FREQUENCIES_HEADER.replace('"type"', '"kind"'), '21,1,"KSNA","TWR","TWR",126.8'],
    }),
  );
  assert.deepEqual(result.filesRead, [AIRPORTS]);
  assert.deepEqual(result.filesMissing, [
    { file: REGIONS, reason: 'not there' },
    { file: RUNWAYS, reason: 'its header has no column named surface' },
    { file: FREQUENCIES, reason: 'its header has no column named type' },
  ]);
  assert.deepEqual(result.index.counts, { airports: 1, runways: 0, frequencies: 0 });
  assert.deepEqual(found(result, 'KSNA', KSNA_AT).runways, []);
});

test('a header that names a column twice, a file that is empty and one that is not a table are not used', async () => {
  const twice = await readOurAirports(await folderOf({ [AIRPORTS]: [AIRPORTS_HEADER.replace('"name"', '"ident"'), KSNA_ROW] }));
  assert.deepEqual(twice.filesMissing.find((entry) => entry.file === AIRPORTS), { file: AIRPORTS, reason: 'its header names the column ident twice' });

  const empty = await readOurAirports(await folderOf({ [AIRPORTS]: '' }));
  assert.deepEqual(empty.filesMissing.find((entry) => entry.file === AIRPORTS), { file: AIRPORTS, reason: 'empty' });

  const prose = await readOurAirports(await folderOf({ [AIRPORTS]: ['This is not the file you are looking for.', KSNA_ROW] }));
  assert.deepEqual(prose.filesMissing.find((entry) => entry.file === AIRPORTS), {
    file: AIRPORTS,
    reason: 'its header has no column named id or ident or type or latitude_deg or longitude_deg or iso_country or iso_region or municipality or icao_code or gps_code or local_code',
  });
  // A first line that is not even a row of CSV: something follows a closing quote.
  const broken = await readOurAirports(await folderOf({ [AIRPORTS]: [AIRPORTS_HEADER.replace('"ident",', '"ident"x,'), KSNA_ROW] }));
  assert.deepEqual(broken.filesMissing.find((entry) => entry.file === AIRPORTS), { file: AIRPORTS, reason: 'its first line is not a header' });
  for (const result of [twice, empty, prose, broken]) assert.deepEqual(result.index.counts, { airports: 0, runways: 0, frequencies: 0 });

  // A header and nothing under it is a file with no rows, which is no fault.
  const bare = await readOurAirports(await folderOf({ [AIRPORTS]: [AIRPORTS_HEADER] }));
  assert.deepEqual(bare.filesRead, [AIRPORTS]);
  assert.deepEqual(bare.leftOut, {});
});

// ------------------------------------------------------------ missing files

test('a file that is not there is not an error: the result says so, and has what the others give', async () => {
  const onlyAirports = await readOurAirports(await folderOf({ [AIRPORTS]: [AIRPORTS_HEADER, KSNA_ROW] }));
  assert.deepEqual(onlyAirports.filesRead, [AIRPORTS]);
  assert.deepEqual(onlyAirports.filesMissing, [
    { file: REGIONS, reason: 'not there' },
    { file: RUNWAYS, reason: 'not there' },
    { file: FREQUENCIES, reason: 'not there' },
  ]);
  assert.deepEqual(found(onlyAirports, 'KSNA', KSNA_AT), {
    codes: ['KSNA', 'SNA'],
    position: { lat: 33.68, lon: -117.87 },
    kind: 'large_airport',
    city: 'SANTA ANA',
    regionName: null,
    country: 'US',
    runways: [],
    frequencies: [],
  });

  // Without the airports there is nothing to give a runway to, and the two files that need them are not opened.
  const noAirports = await readOurAirports(
    await folderOf({ [REGIONS]: [REGIONS_HEADER, CALIFORNIA_ROW], [RUNWAYS]: [RUNWAYS_HEADER, '11,1,"KSNA",5700,150,"ASP",1,0,"2L",,,,,,"20R",,,,,'], [FREQUENCIES]: [FREQUENCIES_HEADER] }),
  );
  assert.deepEqual(noAirports.filesRead, [REGIONS]);
  assert.deepEqual(noAirports.filesMissing, [
    { file: AIRPORTS, reason: 'not there' },
    { file: RUNWAYS, reason: 'not read: without airports.csv there is no airport to give it to' },
    { file: FREQUENCIES, reason: 'not read: without airports.csv there is no airport to give it to' },
  ]);
  assert.deepEqual(noAirports.leftOut, {});
  assert.deepEqual(noAirports.index.counts, { airports: 0, runways: 0, frequencies: 0 });
  assert.equal(noAirports.index.find('KSNA', KSNA_AT), null);

  const noFolder = await readOurAirports(path.join(root, 'no-such-folder'));
  assert.deepEqual(noFolder.filesRead, []);
  assert.deepEqual(noFolder.filesMissing.map((entry) => entry.file), [REGIONS, AIRPORTS, RUNWAYS, FREQUENCIES]);
  assert.equal(noFolder.index.find('KSNA', KSNA_AT), null);
});

test('a folder where a file should be, and a file of more than 200 MB, are not read', async () => {
  const folder = await folderOf({ [AIRPORTS]: [AIRPORTS_HEADER, KSNA_ROW], [FREQUENCIES]: [FREQUENCIES_HEADER, '21,1,"KSNA","TWR","TWR",126.8'] });
  await mkdir(path.join(folder, REGIONS));
  // A good header and a good row, and then nothing for 200 MB: the size alone decides. The file takes no room on the disk.
  await writeFile(path.join(folder, RUNWAYS), `${RUNWAYS_HEADER}\n11,1,"KSNA",5700,150,"ASP",1,0,"2L",,,,,,"20R",,,,,\n`);
  await truncate(path.join(folder, RUNWAYS), 200 * 1024 * 1024 + 1);

  const result = await readOurAirports(folder);
  assert.deepEqual(result.filesRead, [AIRPORTS, FREQUENCIES]);
  assert.deepEqual(result.filesMissing, [
    { file: REGIONS, reason: 'not a file' },
    { file: RUNWAYS, reason: 'larger than any file of OurAirports should be' },
  ]);
  assert.deepEqual(result.index.counts, { airports: 1, runways: 0, frequencies: 1 });
});

test('a file that cannot be opened is reported, not thrown', { skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'needs a file that its owner cannot read' : false }, async () => {
  const folder = await folderOf({ [AIRPORTS]: [AIRPORTS_HEADER, KSNA_ROW], [RUNWAYS]: [RUNWAYS_HEADER, '11,1,"KSNA",5700,150,"ASP",1,0,"2L",,,,,,"20R",,,,,'] });
  await chmod(path.join(folder, RUNWAYS), 0o000);
  try {
    const result = await readOurAirports(folder);
    assert.deepEqual(result.filesRead, [AIRPORTS]);
    assert.deepEqual(result.filesMissing.find((entry) => entry.file === RUNWAYS), { file: RUNWAYS, reason: 'cannot be read' });
    assert.deepEqual(result.index.counts, { airports: 1, runways: 0, frequencies: 0 });
  } finally {
    await chmod(path.join(folder, RUNWAYS), 0o600);
  }
});

// ------------------------------------------------------------ rows left out

test('the kind of an airport is the file\'s own word in lower case, and a closed one is closed however it is typed', async () => {
  const kinds = ['large_airport', 'medium_airport', 'small_airport', 'heliport', 'seaplane_base', 'balloonport', 'Heliport', ' SEAPLANE_BASE ', 'Closed', ' CLOSED_AIRPORT '];
  const result = await readOurAirports(
    await folderOf({ [AIRPORTS]: [AIRPORTS_HEADER, ...kinds.map((kind, index) => `${index + 1},"ZZ${index}","${kind}","Airport",10,${index},100,"NA","US","US-CA","Somewhere","no",,,,,,,`)] }),
  );
  assert.deepEqual(result.leftOut, { 'airport: closed': 2 });
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 7].map((index) => found(result, `ZZ${index}`, { lat: 10, lon: index }).kind),
    ['large_airport', 'medium_airport', 'small_airport', 'heliport', 'seaplane_base', 'balloonport', 'heliport', 'seaplane_base'],
  );
  assert.equal(result.index.find('ZZ8', { lat: 10, lon: 8 }), null);
  assert.equal(result.index.find('ZZ9', { lat: 10, lon: 9 }), null);
});

test('an airport that is closed, has no place or no code, or repeats a key of the file is left out and counted', async () => {
  const result = await readOurAirports(
    await folderOf({
      [AIRPORTS]: [
        AIRPORTS_HEADER,
        KSNA_ROW,
        '3,"KOLD","closed","Gone",33.5,-117.5,10,"NA","US","US-CA","Somewhere","no",,,"KOLD","OLD",,,',
        // The file's own description of its columns spells the kind this way.
        '4,"KOLE","closed_airport","Gone as well",33.5,-117.6,10,"NA","US","US-CA","Somewhere","no",,,"KOLE",,,,',
        // No latitude: an empty field is not the equator.
        '5,"ZZ05","small_airport","No latitude",,-117.5,10,"NA","US","US-CA","Somewhere","no",,,,,,,',
        '6,"ZZ06","small_airport","A word for a latitude",north,-117.5,10,"NA","US","US-CA","Somewhere","no",,,,,,,',
        '7,"ZZ07","small_airport","North of the pole",91,-117.5,10,"NA","US","US-CA","Somewhere","no",,,,,,,',
        '8,"ZZ08","small_airport","East of the date line",33.5,180.5,10,"NA","US","US-CA","Somewhere","no",,,,,,,',
        '9,,"small_airport","No code of any kind",33.1,-117.1,10,"NA","US","US-CA","Somewhere","no",,,,,,,',
        // The number of KSNA again, and then its identifier again.
        '1,"ZZ10","small_airport","The number of another",33.2,-117.2,10,"NA","US","US-CA","Somewhere","no",,,,,,,',
        '11,"KSNA","small_airport","The identifier of another",33.3,-117.3,10,"NA","US","US-CA","Somewhere","no",,,,,,,',
        KLAX_ROW,
      ],
    }),
  );
  assert.deepEqual(result.leftOut, {
    'airport: closed': 2,
    'airport: no usable position': 4,
    'airport: no identifier': 1,
    'airport: an id or an identifier that an earlier row has': 2,
  });
  assert.deepEqual(result.index.counts, { airports: 2, runways: 0, frequencies: 0 });
  assert.equal(found(result, 'KSNA', KSNA_AT).kind, 'large_airport');
  assert.equal(found(result, 'KLAX', KLAX_AT).city, 'LOS ANGELES', 'the row after the bad ones');
  assert.equal(result.index.find('KOLD', { lat: 33.5, lon: -117.5 }), null);
  assert.equal(result.index.find('KOLE', { lat: 33.5, lon: -117.6 }), null);
  assert.equal(result.index.find('ZZ05', { lat: 0, lon: -117.5 }), null);
  assert.equal(result.index.find('ZZ10', { lat: 33.2, lon: -117.2 }), null);
  assert.equal(result.index.find('KSNA', { lat: 33.3, lon: -117.3 }), null);
});

test('a runway or a frequency that cannot be right, or belongs to no airport that was taken, is left out and counted', async () => {
  const result = await readOurAirports(
    await folderOf({
      [AIRPORTS]: [
        AIRPORTS_HEADER,
        KSNA_ROW,
        KLAX_ROW,
        '3,"KOLD","closed","Gone",33.5,-117.5,10,"NA","US","US-CA","Somewhere","no",,,"KOLD","OLD",,,',
        '5,"ZZ05","small_airport","No latitude",,-117.5,10,"NA","US","US-CA","Somewhere","no",,,,,,,',
      ],
      [RUNWAYS]: [
        RUNWAYS_HEADER,
        '11,1,"KSNA",5700,150,"ASP",1,0,"2L",,,,,,"20R",,,,,',
        '12,3,"KOLD",3000,60,"ASP",0,0,"09",,,,,,"27",,,,,',
        '13,5,"ZZ05",3000,60,"ASP",0,0,"09",,,,,,"27",,,,,',
        '14,99,"NONE",3000,60,"ASP",0,0,"09",,,,,,"27",,,,,',
        // A helipad, a lane on water named by the compass, and numbers no runway has. A lane on water with a number is a runway.
        '15,1,"KSNA",60,60,"CONC",1,0,"H1",,,,,,,,,,,',
        '16,1,"KSNA",4000,300,"WATER",0,0,"N",,,,,,"S",,,,,',
        '17,1,"KSNA",4000,300,"WATER",0,0,"18W",,,,,,"36W",,,,,',
        '18,1,"KSNA",3000,60,"ASP",0,0,"00",,,,,,"18",,,,,',
        '19,1,"KSNA",3000,60,"ASP",0,0,"19",,,,,,"37",,,,,',
        '20,1,"KSNA",3000,60,"ASP",0,0,"09",,,,,,"",,,,,',
        '21,1,"KSNA",3000,60,"ASP",0,maybe,"09",,,,,,"27",,,,,',
        '22,2,"KLAX",12000,150,"CON",1,0,"7L",,,,,,"25R",,,,,',
      ],
      [FREQUENCIES]: [
        FREQUENCIES_HEADER,
        '31,1,"KSNA","TWR","TWR",126.8',
        '32,3,"KOLD","CTAF","CTAF",122.9',
        '33,5,"ZZ05","CTAF","CTAF",122.9',
        '34,99,"NONE","CTAF","CTAF",122.9',
        // None, as the file writes it; too high; nothing; and a comma for the decimal point.
        '35,1,"KSNA","ATIS","ATIS",0',
        '36,1,"KSNA","A/G","SATCOM",1132.1',
        '37,1,"KSNA","GND","GND",',
        '38,1,"KSNA","GND","GND","121,9"',
        '39,2,"KLAX","TWR","TWR",133.9',
      ],
    }),
  );
  assert.deepEqual(result.leftOut, {
    'airport: closed': 1,
    'airport: no usable position': 1,
    'runway: of a closed airport': 1,
    'runway: of an airport that was left out': 1,
    'runway: of an airport that is not in the file': 1,
    'runway: its two ends are not both runway identifiers': 5,
    'runway: whether it is closed cannot be read': 1,
    'frequency: of a closed airport': 1,
    'frequency: of an airport that was left out': 1,
    'frequency: of an airport that is not in the file': 1,
    'frequency: not a frequency from 0.1 to 1000 MHz': 4,
  });
  assert.deepEqual(result.index.counts, { airports: 2, runways: 3, frequencies: 2 });
  assert.deepEqual(found(result, 'KSNA', KSNA_AT).runways.map((runway) => runway.ends), [['02L', '20R'], ['18W', '36W']]);
  assert.deepEqual(found(result, 'KLAX', KLAX_AT).runways.map((runway) => runway.ends), [['07L', '25R']]);
  assert.deepEqual(found(result, 'KSNA', KSNA_AT).frequencies, [{ kind: 'TWR', description: 'TWR', mhz: 126.8 }]);
  assert.deepEqual(found(result, 'KLAX', KLAX_AT).frequencies, [{ kind: 'TWR', description: 'TWR', mhz: 133.9 }]);
});

test('a row that is not CSV, or has too few or too many fields, is left out, and the reading goes on after it', async () => {
  const result = await readOurAirports(
    await folderOf({
      [AIRPORTS]: [AIRPORTS_HEADER, KSNA_ROW],
      [FREQUENCIES]: [
        FREQUENCIES_HEADER,
        '41,1,"KSNA","TWR","TWR",126.8',
        '42,1,"KSNA","GND"',
        '43,1,"KSNA","GND","GND",121.9,extra',
        // Something after a closing quote, and a quote inside a field that does not begin with one.
        '44,1,"KSNA","GND","GND"x,121.9',
        '45,1,"KSNA",G"N"D,"GND",121.9',
        '46,1,"KSNA","CLD","CLNC DEL",118',
        // A quote that is never closed takes the next line with it, up to that line's first quote. Both are lost, as one row.
        '47,1,"KSNA","ATIS","never closed,126',
        '48,1,"KSNA","APP","SOCAL APP",124.1',
        '49,1,"KSNA","DEP","SOCAL DEP",128.1',
        // And the file ends inside this one.
        '50,1,"KSNA","UNIC","the file ends in this field',
      ],
    }),
  );
  assert.deepEqual(result.leftOut, {
    'airport-frequencies.csv: a row with too few or too many fields': 2,
    'airport-frequencies.csv: a row that is not CSV': 4,
  });
  assert.deepEqual(found(result, 'KSNA', KSNA_AT).frequencies, [
    { kind: 'TWR', description: 'TWR', mhz: 126.8 },
    { kind: 'CLD', description: 'CLNC DEL', mhz: 118 },
    { kind: 'DEP', description: 'SOCAL DEP', mhz: 128.1 },
  ]);
});

test('a row longer than any row should be is left out, and the rows after it are read', async () => {
  const strip = (id: number, keywords: string): string => `${airportRow(id, `ZZ${id}`, 10 + id, 20)}${keywords}`;
  const result = await readOurAirports(
    await folderOf({
      [AIRPORTS]: [
        AIRPORTS_HEADER,
        strip(1, ''),
        // 20,000 characters on one line; then 200,000, more than the file is read in at a time.
        strip(2, 'x'.repeat(20_000)),
        strip(3, ''),
        strip(4, `"${'y'.repeat(200_000)}"`),
        strip(5, ''),
        // 10,000 on each of two lines of one field: either line alone would pass.
        strip(6, `"${'z'.repeat(10_000)}`),
        `${'z'.repeat(10_000)}"`,
        strip(7, ''),
        // 10,000 characters are no trouble.
        strip(8, 'w'.repeat(10_000)),
      ],
    }),
  );
  assert.deepEqual(result.leftOut, { 'airports.csv: a row longer than any row should be': 3 });
  assert.deepEqual(result.index.counts, { airports: 5, runways: 0, frequencies: 0 });
  for (const id of [1, 3, 5, 7, 8]) assert.ok(result.index.find(`ZZ${id}`, { lat: 10 + id, lon: 20 }), `ZZ${id}`);
  for (const id of [2, 4, 6]) assert.equal(result.index.find(`ZZ${id}`, { lat: 10 + id, lon: 20 }), null, `ZZ${id}`);
});

test('a line that goes on for 150 MB is given up and not gathered, and the rows on either side of it are read', async () => {
  const folder = await folderOf({ [AIRPORTS]: [AIRPORTS_HEADER, KSNA_ROW] });
  // After the first row, 150 MB of nothing with no line end in it, and then another row. The nothing takes no room on the disk.
  // The odd bytes put its end in the middle of a piece the file is read in, not at the edge of one.
  const handle = await open(path.join(folder, AIRPORTS), 'r+');
  try {
    await handle.write(`\n${KLAX_ROW}\n`, 150 * 1024 * 1024 + 12_345);
  } finally {
    await handle.close();
  }
  const started = performance.now();
  const result = await readOurAirports(folder);
  const seconds = (performance.now() - started) / 1000;
  assert.deepEqual(result.filesRead, [AIRPORTS]);
  assert.deepEqual(result.leftOut, { 'airports.csv: a row longer than any row should be': 1 });
  assert.deepEqual(result.index.counts, { airports: 2, runways: 0, frequencies: 0 });
  assert.equal(found(result, 'KSNA', KSNA_AT).city, 'SANTA ANA');
  assert.equal(found(result, 'KLAX', KLAX_AT).city, 'LOS ANGELES');
  // A line that is given up costs nothing. Gathered into one string, this one took 24 seconds and 600 MB of memory when that was tried; given up, 0.04 seconds.
  assert.ok(seconds < 5, `it took ${seconds.toFixed(1)} s`);
});

// ------------------------------------------------------------------ runways

test('the ends of a runway are two digits and at most one of the letters the FAA puts after them', async () => {
  const result = await readOurAirports(
    await folderOf({
      [AIRPORTS]: [AIRPORTS_HEADER, KSNA_ROW],
      [RUNWAYS]: [
        RUNWAYS_HEADER,
        runwayRow(11, { low: '2L', high: '20R' }),
        runwayRow(12, { low: '9', high: '27' }),
        runwayRow(13, { low: '01', high: '19' }),
        runwayRow(14, { low: '18C', high: '36C' }),
        runwayRow(15, { low: ' 7r ', high: '25l' }),
        runwayRow(16, { low: '1', high: '36' }),
        // A lane on water, and strips for ultralights, short take-offs and gliders: the FAA's own file names them so.
        runwayRow(17, { low: '9w', high: '27W' }),
        runwayRow(18, { low: '12U', high: '30U' }),
        runwayRow(19, { low: '3S', high: '21S' }),
        runwayRow(20, { low: '15G', high: '33G' }),
      ],
    }),
  );
  assert.deepEqual(result.leftOut, {});
  assert.deepEqual(
    found(result, 'KSNA', KSNA_AT).runways.map((runway) => runway.ends),
    [
      ['02L', '20R'],
      ['09', '27'],
      ['01', '19'],
      ['18C', '36C'],
      ['07R', '25L'],
      ['01', '36'],
      ['09W', '27W'],
      ['12U', '30U'],
      ['03S', '21S'],
      ['15G', '33G'],
    ],
  );
});

/** Surface texts of the kinds the file has, and what each is to be taken for. */
const SURFACES: ReadonlyArray<readonly [text: string, surface: RunwaySurface | null]> = [
  // The FAA's abbreviations, some with the state of the surface after a hyphen. Of two materials, the first.
  ['ASPH', 'asphalt'],
  ['ASPH-G', 'asphalt'],
  ['ASPH-F', 'asphalt'],
  ['ASPH/ CONC', 'asphalt'],
  ['ASPH-TURF', 'asphalt'],
  ['CONC', 'concrete'],
  ['CONC-G', 'concrete'],
  ['CONC-TURF', 'concrete'],
  ['TURF', 'grass'],
  ['TURF-G', 'grass'],
  ['TURF-GRVL-F', 'grass'],
  ['TURF-DIRT', 'grass'],
  ['GRVL', 'gravel'],
  ['GRVL-G', 'gravel'],
  ['GRVL-DIRT', 'gravel'],
  ['GRAVEL', 'gravel'],
  ['DIRT', 'dirt'],
  ['DIRT-P', 'dirt'],
  ['WATER', 'water'],
  ['WATER-E', 'water'],
  ['SAND', 'sand'],
  ['SNOW', 'snow'],
  ['ICE', 'ice'],
  ['MATS', 'mats'],
  ['MATS-G', 'mats'],
  ['BRICK', 'brick'],
  // Grooved is not gravel, and treated is no material: the next word decides, and alone they say nothing.
  ['CONC-GRVD', 'concrete'],
  ['GRVD', null],
  ['TRTD-DIRT', 'dirt'],
  ['OILED DIRT', 'dirt'],
  // The FAA's longer texts.
  ['GRASS / SOD', 'grass'],
  ['NATURAL SOIL', 'dirt'],
  ['GRAVEL / CINDERS / CRUSHED ROCK / CORAL/SHELLS / SLAG', 'gravel'],
  ['PIERCED STEEL PLANKING / LANDING MATS / MEMBRANES', 'mats'],
  // Three-letter codes.
  ['ASP', 'asphalt'],
  ['CON', 'concrete'],
  ['GRS', 'grass'],
  ['GVL', 'gravel'],
  ['GRE', 'grass'],
  ['WAT', 'water'],
  ['BIT', 'bituminous'],
  ['PSP', 'mats'],
  ['SAN', 'sand'],
  ['SNO', 'snow'],
  ['BRI', 'brick'],
  // Partly concrete and partly asphalt, and not steel matting, whatever the letters suggest.
  ['PEM', 'concrete'],
  // Words, in whatever case they were typed.
  ['Asphalt', 'asphalt'],
  ['asphalt', 'asphalt'],
  ['Concrete', 'concrete'],
  ['Grass', 'grass'],
  ['Turf', 'grass'],
  ['Sod', 'grass'],
  ['Earth', 'dirt'],
  ['Dirt', 'dirt'],
  ['Clay', 'dirt'],
  ['Gravel', 'gravel'],
  ['Coral', 'gravel'],
  ['Bitumen', 'bituminous'],
  ['Shale', 'shale'],
  ['Asphalt/Concrete', 'asphalt'],
  ['Concrete/Turf', 'concrete'],
  ['Turf/Dirt', 'grass'],
  ['Winter snow', 'snow'],
  ['Blacktop on granite', 'asphalt'],
  // Nothing the units can use: not known, a single letter, a material they do not tell apart, a word for a class of surfaces.
  ['', null],
  ['UNK', null],
  ['X', null],
  ['U', null],
  ['G', null],
  ['N', null],
  ['C', null],
  ['WOOD', null],
  ['ROOF-TOP', null],
  ['ALUMINUM', null],
  ['TRTD', null],
  ['PER', null],
  ['COM', null],
  ['COP', null],
  ['PAVED', null],
];

test('the surface of a runway is the first material its text names, and null where it names none', async () => {
  const result = await readOurAirports(
    await folderOf({
      [AIRPORTS]: [AIRPORTS_HEADER, KSNA_ROW],
      [RUNWAYS]: [RUNWAYS_HEADER, ...SURFACES.map(([text], index) => runwayRow(100 + index, { surface: text }))],
    }),
  );
  assert.deepEqual(result.leftOut, {});
  const runways = found(result, 'KSNA', KSNA_AT).runways;
  assert.equal(runways.length, SURFACES.length);
  for (const [index, [text, surface]] of SURFACES.entries()) assert.equal(runways[index]?.surface, surface, `"${text}"`);
});

test('the text of a surface is kept as the file writes it, upper case and trimmed', async () => {
  const result = await readOurAirports(
    await folderOf({
      [AIRPORTS]: [AIRPORTS_HEADER, KSNA_ROW],
      [RUNWAYS]: [RUNWAYS_HEADER, runwayRow(11, { surface: ' Asphalt/Concrete ' }), runwayRow(12, { surface: 'turf-g' }), runwayRow(13, { surface: 'Roof-Top' }), runwayRow(14, { surface: '' })],
    }),
  );
  assert.deepEqual(
    found(result, 'KSNA', KSNA_AT).runways.map((runway) => [runway.surfaceText, runway.surface]),
    [
      ['ASPHALT/CONCRETE', 'asphalt'],
      ['TURF-G', 'grass'],
      ['ROOF-TOP', null],
      ['', null],
    ],
  );
});

test('lighting, closing, length and width are what the file says, and null where it says nothing usable', async () => {
  const result = await readOurAirports(
    await folderOf({
      [AIRPORTS]: [AIRPORTS_HEADER, KSNA_ROW],
      [RUNWAYS]: [
        RUNWAYS_HEADER,
        runwayRow(11, { lighted: '1', closed: '0', length: '5700', width: '150' }),
        runwayRow(12, { lighted: '0', closed: '1', length: '2890', width: '75' }),
        // Nothing said. A runway is open unless the file says otherwise, and the file writes 0 for a length it does not have.
        runwayRow(13, { lighted: '', closed: '', length: '', width: '' }),
        runwayRow(14, { lighted: 'yes', closed: '0', length: '0', width: '0' }),
        runwayRow(15, { lighted: '1', closed: '0', length: '-1', width: '-1' }),
        runwayRow(16, { lighted: '1', closed: '0', length: 'long', width: 'wide' }),
        // More than any runway has; and the most that is taken.
        runwayRow(17, { lighted: '1', closed: '0', length: '100000', width: '10000' }),
        runwayRow(18, { lighted: '1', closed: '0', length: '99999', width: '9999' }),
      ],
    }),
  );
  assert.deepEqual(result.leftOut, {});
  assert.deepEqual(
    found(result, 'KSNA', KSNA_AT).runways.map((runway) => [runway.lighted, runway.closed, runway.lengthFeet, runway.widthFeet]),
    [
      [true, false, 5700, 150],
      [false, true, 2890, 75],
      [null, false, null, null],
      [null, false, null, null],
      [true, false, null, null],
      [true, false, null, null],
      [true, false, null, null],
      [true, false, 99999, 9999],
    ],
  );
});

// -------------------------------------------------------------- frequencies

test('frequencies keep the order of the file, and their type and description are made fit for the unit', async () => {
  const result = await readOurAirports(
    await folderOf({
      [AIRPORTS]: [AIRPORTS_HEADER, KSNA_ROW, KLAX_ROW],
      [FREQUENCIES]: [
        FREQUENCIES_HEADER,
        '21,1,"KSNA"," twr ","Orange  County\tTower",126.8',
        '22,2,"KLAX","TWR","TWR",133.9',
        '23,1,"KSNA","Info",,123.45',
        '24,1,"KSNA","app  dep","SoCal   App/Dep",124.1',
        // Not only VHF: the file has a few HF and UHF frequencies, and they are kept. 0.1 and 1000 are the least and the most.
        '25,1,"KSNA","HF","Oceanic",5.55',
        '26,1,"KSNA","PTD","Dispatch",372.2',
        '27,1,"KSNA","NDB","The least",0.1',
        '28,1,"KSNA","MISC","The most",1000',
        '29,1,"KSNA","MISC","Under the least",0.09',
        '30,1,"KSNA","MISC","Over the most",1000.1',
        '31,1,"KSNA","GND","GND",120.8',
      ],
    }),
  );
  assert.deepEqual(result.leftOut, { 'frequency: not a frequency from 0.1 to 1000 MHz': 2 });
  assert.deepEqual(found(result, 'KSNA', KSNA_AT).frequencies, [
    { kind: 'TWR', description: 'ORANGE COUNTY TOWER', mhz: 126.8 },
    { kind: 'INFO', description: '', mhz: 123.45 },
    { kind: 'APP DEP', description: 'SOCAL APP/DEP', mhz: 124.1 },
    { kind: 'HF', description: 'OCEANIC', mhz: 5.55 },
    { kind: 'PTD', description: 'DISPATCH', mhz: 372.2 },
    { kind: 'NDB', description: 'THE LEAST', mhz: 0.1 },
    { kind: 'MISC', description: 'THE MOST', mhz: 1000 },
    { kind: 'GND', description: 'GND', mhz: 120.8 },
  ]);
});

test('a runway and a frequency go to the airport of their number, and to the one of their identifier where the number finds none', async () => {
  const result = await readOurAirports(
    await folderOf({
      [AIRPORTS]: [AIRPORTS_HEADER, KSNA_ROW, KLAX_ROW],
      [RUNWAYS]: [
        RUNWAYS_HEADER,
        // The number says KSNA and the identifier KLAX: the number is believed.
        '11,1,"KLAX",3000,60,"ASP",0,0,"01",,,,,,"19",,,,,',
        // No number, a number no airport has, and an identifier typed small: the identifier decides.
        '12,,"KLAX",3000,60,"ASP",0,0,"02",,,,,,"20",,,,,',
        '13,77,"KLAX",3000,60,"ASP",0,0,"03",,,,,,"21",,,,,',
        '14,," klax ",3000,60,"ASP",0,0,"04",,,,,,"22",,,,,',
        // A number and no identifier.
        '15,2,,3000,60,"ASP",0,0,"05",,,,,,"23",,,,,',
      ],
      [FREQUENCIES]: [FREQUENCIES_HEADER, '21,1,"KLAX","TWR","BY NUMBER",126.8', '22,,"KLAX","TWR","BY IDENTIFIER",133.9', '23,2,,"GND","BY NUMBER ALONE",121.65'],
    }),
  );
  assert.deepEqual(result.leftOut, {});
  assert.deepEqual(found(result, 'KSNA', KSNA_AT).runways.map((runway) => runway.ends[0]), ['01']);
  assert.deepEqual(found(result, 'KLAX', KLAX_AT).runways.map((runway) => runway.ends[0]), ['02', '03', '04', '05']);
  assert.deepEqual(found(result, 'KSNA', KSNA_AT).frequencies.map((frequency) => frequency.description), ['BY NUMBER']);
  assert.deepEqual(found(result, 'KLAX', KLAX_AT).frequencies.map((frequency) => frequency.description), ['BY IDENTIFIER', 'BY NUMBER ALONE']);
});

// ------------------------------------------------------- towns and regions

/** Names of towns as the file may write them, and what the unit can show of each. */
const TOWNS: ReadonlyArray<readonly [municipality: string, city: string | null]> = [
  ['Santa Ana', 'SANTA ANA'],
  // Accents go, and the letter under them stays.
  ['S\u00E3o Paulo', 'SAO PAULO'],
  ['La Ca\u00F1ada Flintridge', 'LA CANADA FLINTRIDGE'],
  ['Z\u00FCrich', 'ZURICH'],
  ['\u0130stanbul', 'ISTANBUL'],
  // Letters that are no accented letter are written out.
  ['\u0141\u00F3d\u017A', 'LODZ'],
  ['Troms\u00F8', 'TROMSO'],
  ['\u00C6r\u00F8sk\u00F8bing', 'AEROSKOBING'],
  ['We\u00DFling', 'WESSLING'],
  ['\u00DE\u00F3rsh\u00F6fn', 'THORSHOFN'],
  // What stands between two words becomes one blank; a hyphen stays, and a dash is one.
  ['Wilkes-Barre/Scranton', 'WILKES-BARRE SCRANTON'],
  ['Waimea (Kamuela)', 'WAIMEA KAMUELA'],
  ['La Jolla, San Diego', 'LA JOLLA SAN DIEGO'],
  ['St. Louis', 'ST LOUIS'],
  ['  Kot  Addu ', 'KOT ADDU'],
  ['Aix\u2013Marseille', 'AIX-MARSEILLE'],
  // An apostrophe, of whatever kind, goes without a trace.
  ["Coeur d'Alene", 'COEUR DALENE'],
  ['Kaho\u02BBolawe', 'KAHOOLAWE'],
  ['29 Palms', '29 PALMS'],
  // Another alphabet has no letters the unit can show.
  ['Moscow (\u041C\u043E\u0441\u043A\u0432\u0430)', 'MOSCOW'],
  ['\u041C\u043E\u0441\u043A\u0432\u0430', null],
  ['', null],
  ['-', null],
  ['?', null],
];

test('the town is written in the capitals, digits, blanks and hyphens the unit has', async () => {
  const result = await readOurAirports(await folderOf({ [AIRPORTS]: [AIRPORTS_HEADER, ...TOWNS.map(([town], index) => airportRow(index + 1, `T${index + 1}`, 10, index, { town }))] }));
  assert.deepEqual(result.leftOut, {});
  for (const [index, [town, city]] of TOWNS.entries()) assert.equal(found(result, `T${index + 1}`, { lat: 10, lon: index }).city, city, `"${town}"`);
});

test('the region of an airport is named in full, and not at all where the file has no name for it', async () => {
  const result = await readOurAirports(
    await folderOf({
      [REGIONS]: [
        REGIONS_HEADER,
        CALIFORNIA_ROW,
        '2,"AU-NSW","NSW","New  South   Wales","OC","AU",,',
        // The file's own code for an airport it has put into no region yet.
        '3,"US-U-A","U-A","(unassigned)","NA","US",,',
        '4,"US-XX","XX","","NA","US",,',
        '5,"US-CA","CA","California again","NA","US",,',
      ],
      [AIRPORTS]: [
        AIRPORTS_HEADER,
        airportRow(1, 'ZZ01', 10, 1, { region: 'US-CA' }),
        airportRow(2, 'ZZ02', 10, 2, { region: 'AU-NSW' }),
        airportRow(3, 'ZZ03', 10, 3, { region: 'US-U-A' }),
        airportRow(4, 'ZZ04', 10, 4, { region: 'US-ZZ' }),
        airportRow(5, 'ZZ05', 10, 5, { region: '' }),
        // Typed small, with blanks around it, and the country likewise.
        '6,"ZZ06","small_airport","Airport 6",10,6,100,"NA"," us "," us-ca ","Somewhere","no",,,,,,,',
      ],
    }),
  );
  assert.deepEqual(result.leftOut, { 'region: no code or no name': 1, 'region: a code that an earlier row has': 1 });
  const airports = [1, 2, 3, 4, 5, 6].map((id) => found(result, `ZZ0${id}`, { lat: 10, lon: id }));
  assert.deepEqual(airports.map((airport) => airport.regionName), ['California', 'New South Wales', null, null, null, 'California']);
  assert.deepEqual(airports.map((airport) => airport.country), ['US', 'US', 'US', 'US', 'US', 'US']);
});

// ----------------------------------------------------------------- stopping

test('the reading is stopped by its signal, and only by that', async () => {
  const folder = await folderOf({ [REGIONS]: [REGIONS_HEADER, CALIFORNIA_ROW], [AIRPORTS]: [AIRPORTS_HEADER, KSNA_ROW] });

  await assert.rejects(readOurAirports(folder, { signal: AbortSignal.abort(new Error('stopped before it began')) }), /stopped before it began/);

  const controller = new AbortController();
  const reading = readOurAirports(folder, { signal: controller.signal });
  controller.abort(new Error('stopped on the way'));
  await assert.rejects(reading, /stopped on the way/);

  // A signal that never fires changes nothing.
  const result = await readOurAirports(folder, { signal: new AbortController().signal });
  assert.deepEqual(result.filesRead, [REGIONS, AIRPORTS]);
  assert.equal(found(result, 'KSNA', KSNA_AT).regionName, 'California');
});

// ------------------------------------------------------------ the real files

const REAL = path.resolve(import.meta.dirname, '..', '..', 'data', 'dev-navdata', 'ourairports');
const realFiles = [REGIONS, AIRPORTS, RUNWAYS, FREQUENCIES].every((name) => existsSync(path.join(REAL, name)));

test('the real files, where they are on this computer, are read whole and know where KSNA is', { skip: realFiles ? false : 'the development data is not on this computer (node tools/dev-navdata.mjs)' }, async () => {
  const result = await readOurAirports(REAL);
  assert.deepEqual(result.filesRead, [REGIONS, AIRPORTS, RUNWAYS, FREQUENCIES]);
  assert.deepEqual(result.filesMissing, []);
  // The data changes from day to day, so nothing here counts exactly. No row of it should be beyond reading as CSV.
  const unreadable = Object.keys(result.leftOut).filter((reason) => reason.includes('.csv'));
  assert.deepEqual(unreadable, []);
  assert.ok(result.index.counts.airports > 50_000, `${result.index.counts.airports} airports`);
  assert.ok(result.index.counts.runways > 25_000, `${result.index.counts.runways} runways`);
  assert.ok(result.index.counts.frequencies > 20_000, `${result.index.counts.frequencies} frequencies`);

  // John Wayne Airport (test/fixtures/nav.ts) is in Santa Ana, California.
  const ksna = found(result, 'KSNA', { lat: dm(33, 40.5), lon: dm(-117, 52.1) });
  assert.ok(ksna.codes.includes('SNA'));
  assert.equal(ksna.city, 'SANTA ANA');
  assert.equal(ksna.regionName, 'California');
  assert.equal(ksna.country, 'US');
  assert.ok(ksna.runways.some((runway) => !runway.closed && runway.lighted === true && (runway.surface === 'asphalt' || runway.surface === 'concrete')), 'a lit runway with a hard surface');
  assert.ok(ksna.frequencies.some((frequency) => frequency.kind === 'TWR' && frequency.mhz >= 118 && frequency.mhz <= 137), 'a tower frequency');
  assert.equal(result.index.find('KSNA', { lat: dm(40, 38.4), lon: dm(-73, 46.7) }), null, 'not at New York');
});
