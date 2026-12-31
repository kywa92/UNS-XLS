/**
 * Reads the files of OurAirports: a listing of the world's airports that
 * volunteers keep and give to the public domain. It holds what an ARINC 424
 * file does not: the town an airport serves, the surface and the lighting of
 * its runways, and its radio frequencies. The navigation data says which
 * airports there are; this adds to an airport that is already known.
 *
 * Four files of a folder are read, each if it is there:
 *
 *   regions.csv              the name of a state or province for its code: `US-CA`, `California`
 *   airports.csv             codes, position, kind, town, country and region
 *   runways.csv              the two ends, surface, lighting, length and width
 *   airport-frequencies.csv  type, description and frequency
 *
 * A runway and a frequency name their airport twice, by the number and by the
 * identifier that airports.csv gives it. The number is tried first.
 *
 * Left out on purpose: an airport the file calls closed, with its runways and
 * frequencies; and a runway whose two ends are not both a number from 01 to 36
 * with at most an L, R or C, which is how a runway is told from a helipad
 * (`H1`) and from a lane on water (`N` and `S`, `18W` and `36W`). A closed
 * runway of an open airport is taken, and says that it is closed.
 *
 * The files are public data, and they are still read as somebody else's input:
 *
 *   - a piece at a time, never a whole file in memory;
 *   - a file of more than 200 MB is not read;
 *   - columns are found by the names in the header, not by where they stand,
 *     and a file whose header lacks one of the columns read here is not used;
 *   - a row that cannot be right is left out and counted, with the reason, and
 *     the reading goes on. Nothing a file holds makes the reading fail;
 *   - a file is taken whole or not at all: one that cannot be read to its end
 *     gives nothing.
 *
 * The files are CSV in UTF-8. A field may stand in double quotes, and then it
 * may hold commas, line breaks and, written twice, the quote itself. A row
 * that breaks these rules is left out, because where its fields end is then a
 * guess: a quote inside a field that is not quoted, anything but a comma
 * after a closing quote, a quote that is never closed.
 *
 * A code alone does not say which airport is meant. The same code stands for
 * different airports in different parts of the world, and the two sources do
 * not file every airport under the same one. So an airport is looked up by a
 * code and a place: it has to lie where the navigation data has that airport.
 */

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';

import type { Position } from '../../../core/geo/position.ts';
import { distanceNm } from '../../../core/geo/position.ts';

/** The largest of the files is 13 MB. */
const LARGEST_FILE_BYTES = 200 * 1024 * 1024;
/** Characters. The longest row of the files this was built on has fewer than 500. */
const LONGEST_ROW = 16 * 1024;
/** How near to the place asked for an airport has to lie, in nautical miles, unless the caller says. */
const WITHIN_NM = 5;
/** No runway is longer or wider than this, in feet. A number beyond it is not a length or a width. */
const LONGEST_RUNWAY_FEET = 99_999;
const WIDEST_RUNWAY_FEET = 9_999;

import type { RunwaySurface } from '../../../core/mfd/navdb/navdata.ts';

/** The surface of a runway, as far as the units tell them apart: the navigation data's own list of them. */
export type { RunwaySurface } from '../../../core/mfd/navdb/navdata.ts';

export interface RunwaySupplement {
  /**
   * The two ends as runway identifiers of the unit's kind: two digits and an optional L, R or C, such as `02L` and `20R`.
   * The end the file calls the low one comes first.
   */
  ends: [string, string];
  /** The surface as the file writes it, upper case and trimmed, and what that was taken for; null where the text says nothing usable. */
  surfaceText: string;
  surface: RunwaySurface | null;
  /** True and false as the file says; null where it does not say. */
  lighted: boolean | null;
  closed: boolean;
  /** Whole feet. Null where the file has none, or has 0, or a number no runway has. */
  lengthFeet: number | null;
  widthFeet: number | null;
}

export interface FrequencySupplement {
  /**
   * The file's own type, upper case and trimmed: `TWR`, `ATIS`, `GND`, `CTAF`, `UNIC`, `APP`, `DEP`, `CLD`, `AWOS`, `ASOS`, `FSS`, `RDO`, `CNTR`, `AFIS`, `MISC` and many more.
   * It is whatever somebody typed, so a tab or a run of blanks inside it is made one blank, as in the description.
   */
  kind: string;
  /** The description, upper case, trimmed, with runs of blanks made one. */
  description: string;
  mhz: number;
}

export interface AirportSupplement {
  /**
   * Every code the file knows the airport by: ident, gps_code, icao_code, local_code, without duplicates.
   * Upper case, in that order, so the first is the file's own identifier where it has one.
   */
  codes: string[];
  position: Position;
  /** The file's own kind, in lower case: `large_airport`, `medium_airport`, `small_airport`, `heliport`, `seaplane_base`, `balloonport`. A closed airport is not taken. */
  kind: string;
  /**
   * The town, upper case with only A-Z, 0-9, blank and hyphen; null where the file has none.
   * Accents are folded to their base letters, and an apostrophe or a letter of another alphabet is dropped.
   * Anything else that stands between two words becomes one blank, so that `CHICAGO/AURORA` stays two words.
   */
  city: string | null;
  /** The state, province or region by its full name as regions.csv gives it, e.g. `California`; null where it is not known. */
  regionName: string | null;
  /** `US` */
  country: string;
  /** In the order the file has them. Closed runways are among them, marked. */
  runways: RunwaySupplement[];
  /** In the order the file has them. */
  frequencies: FrequencySupplement[];
}

export interface OurAirportsIndex {
  /**
   * The airport the navigation data means by `ident` at `near`: the one of that code (by any of its codes)
   * that lies within `withinNm` (default 5) of `near`; of several, the nearest. Null if there is none.
   * A code alone is not believed: the two sources name small airports differently.
   */
  find(ident: string, near: Position, withinNm?: number): AirportSupplement | null;
  /** How many airports, runways and frequencies were taken. */
  readonly counts: { airports: number; runways: number; frequencies: number };
}

export interface OurAirportsResult {
  index: OurAirportsIndex;
  /** Which of the files were read, by name. */
  filesRead: string[];
  /** Which were not there or could not be used, with the reason in plain words. */
  filesMissing: Array<{ file: string; reason: string }>;
  /** Rows left out, by the reason. Only the rows of files that were read are counted. */
  leftOut: Record<string, number>;
}

// ------------------------------------------------------------------- fields

/** A code or an identifier as it is compared: upper case, without the blanks around it. */
function code(text: string): string {
  return text.trim().toUpperCase();
}

/** Text for the unit to show: upper case, every run of blanks, tabs and line breaks made one blank. */
function words(text: string): string {
  return text.toUpperCase().replace(/\s+/g, ' ').trim();
}

/** A plain decimal number, or null. `Number` alone would take an empty field for 0, and a word such as `Infinity` for a number. */
function decimal(text: string): number | null {
  const value = text.trim();
  return /^[+-]?\d{1,9}(\.\d{1,20})?$/.test(value) ? Number(value) : null;
}

function positionOf(latitude: string, longitude: string): Position | null {
  const lat = decimal(latitude);
  const lon = decimal(longitude);
  if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

/** A length or a width in whole feet. The file writes 0 where it has none. */
function feet(text: string, most: number): number | null {
  const value = decimal(text);
  if (value === null) return null;
  const whole = Math.round(value);
  return whole >= 1 && whole <= most ? whole : null;
}

/**
 * One end of a runway: `2L` gives `02L`. Null for what is not a number from 1 to 36 with at most one of the letters
 * the FAA puts after one: L, R and C, and W for a lane on water, U, S and G for a strip for ultralights, short
 * take-offs or gliders. The FAA's ARINC 424 file names its runway ends the same way, and an end is joined to its
 * runway here by that name. A helipad (`H1`) and a lane named by the compass (`NE`) are no such end.
 */
function runwayEnd(text: string): string | null {
  const match = /^(\d{1,2})([LRCWUSG]?)$/.exec(code(text));
  if (!match) return null;
  const number = Number(match[1]);
  if (number < 1 || number > 36) return null;
  return `${String(number).padStart(2, '0')}${match[2] ?? ''}`;
}

/**
 * The words that name a surface, by what each is taken for.
 *
 * The file's surfaces are whatever came from its sources and from the people
 * who type into it: the FAA's abbreviations with the state of the surface
 * after them (`ASPH-G`, `TURF-GRVL-F`), the FAA's longer texts (`GRASS / SOD`),
 * three-letter codes (`ASP`, `GRS`, `PEM`), and plain words in any case. So a
 * text is read word by word, and the first word that names a surface decides:
 * `ASPH/ CONC` is asphalt. A word that names none is passed over: the state
 * of the surface (G, F, P), `TRTD`, `GRVD`, `ROOF`. A text with no such word
 * gives null: `UNK`, `X`, an empty field, a word spelled wrong, and also
 * `WOOD`, `ALUMINUM`, `PAVED` and `PER`, which say something, but not one of
 * the surfaces the units tell apart.
 *
 * A material the units do not tell apart goes with the nearest one they do:
 *
 *   - `PEM` is taken as concrete. It is given as a runway partly of concrete
 *     and partly of asphalt or bitumen-bound macadam, and it is not steel
 *     matting, whatever the letters suggest: where the FAA's own listing
 *     (NASR) has the same runway, it has asphalt with concrete (82), concrete
 *     (44), asphalt (33) or `PEM` itself (42), and mats for none. That is 201
 *     runways, compared on 2026-12-27.
 *   - `GRE` is taken as grass. By its letters it is graded or rolled earth,
 *     and the file's own description of its columns calls it gravel; but where
 *     the FAA's listing has the same runway, it says turf for 64 of 93, dirt
 *     for 18, turf and dirt for 4 and gravel for 2 (compared on 2026-12-27).
 *   - clay, caliche and laterite are earth: dirt.
 *   - coral and whatever is crushed go with gravel: one of the file's own
 *     texts names gravel, cinders, crushed rock, coral, shells and slag as one
 *     kind of surface.
 *   - tar is a bituminous binder, and a sealed runway is sealed with it.
 *   - macadam is bituminous here because the display takes it for a hard
 *     surface, and of the hard ones this is the nearest.
 *
 * No single letter is here. `G` after a hyphen is the FAA's "good", and alone
 * it is somebody's code for grass or for gravel.
 */
const SURFACE_WORDS: Readonly<Record<RunwaySurface, string>> = {
  asphalt: 'ASP ASPH ASPHALT ASFALT ASFALTO BLACKTOP TARMAC',
  concrete: 'CON CONC CONCRETE CEMENT PEM',
  bituminous: 'BIT BITUMEN BITUMINOUS TAR SEALED MAC MACADAM',
  brick: 'BRI BRICK',
  grass: 'TURF GRS GRASS GRASSED GRAS SOD GRE',
  dirt: 'DIRT EARTH SOIL CLA CLAY CALICHE LAT',
  gravel: 'GVL GRVL GRV GRAV GRAVEL COR CORAL CRUSHED',
  sand: 'SAN SAND',
  water: 'WAT WATER',
  snow: 'SNO SNOW',
  ice: 'ICE',
  mats: 'MATS MAT PSP',
  shale: 'SHALE',
};

const SURFACE_OF_WORD = new Map<string, RunwaySurface>(
  (Object.entries(SURFACE_WORDS) as Array<[RunwaySurface, string]>).flatMap(([surface, all]) => all.split(' ').map((word): [string, RunwaySurface] => [word, surface])),
);

/** What a surface text of the file is taken for: the first surface it names, or null. */
function surfaceOf(text: string): RunwaySurface | null {
  for (const word of text.toUpperCase().split(/[^A-Z]+/)) {
    const surface = SURFACE_OF_WORD.get(word);
    if (surface !== undefined) return surface;
  }
  return null;
}

/** Capital letters that are not a base letter with an accent, and so do not come apart: what each is written as without. */
const PLAIN_LETTERS = new Map<string, string>([
  ['\u00D8', 'O'], // O with a stroke
  ['\u0141', 'L'], // L with a stroke
  ['\u0110', 'D'], // D with a stroke
  ['\u00D0', 'D'], // eth
  ['\u00DE', 'TH'], // thorn
  ['\u00C6', 'AE'],
  ['\u0152', 'OE'],
  ['\u0126', 'H'], // H with a stroke
  ['\u0132', 'IJ'],
]);
/** The dashes that are a hyphen to the unit. */
const DASHES = '\u2010\u2011\u2012\u2013\u2014\u2212';
/** An apostrophe, however it was typed. `O'AHU` is one word, so it is dropped and leaves no blank. */
const APOSTROPHES = '\'`\u00B4\u2018\u2019';

/** The town of an airport in the characters the unit has: `São Paulo` gives `SAO PAULO`. Null where no letter or digit is left. */
function townOf(text: string): string | null {
  let town = '';
  // An accented letter comes apart into its base letter and the accent, and the accent is dropped.
  for (const character of text.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase()) {
    const plain = PLAIN_LETTERS.get(character);
    if (/^[A-Z0-9 -]$/.test(character)) town += character;
    else if (plain !== undefined) town += plain;
    else if (DASHES.includes(character)) town += '-';
    // An apostrophe, or a letter the unit does not have, is dropped, and the word stays in one piece.
    else if (APOSTROPHES.includes(character) || /^\p{L}$/u.test(character)) continue;
    // Whatever else it is, it stood between two words: a stroke, a comma, a bracket, a line break.
    else town += ' ';
  }
  town = town.replace(/ +/g, ' ').trim();
  return /[A-Z0-9]/.test(town) ? town : null;
}

// --------------------------------------------------------------------- CSV

const NOT_CSV = 'a row that is not CSV';
const TOO_LONG = 'a row longer than any row should be';

/** What a row of a file came to: its fields, or why it has none. */
type Row = string[] | typeof NOT_CSV | typeof TOO_LONG;

/**
 * The lines of a file, a piece of the file at a time. A line whose end has
 * not come after more characters than any row should have is given up: it
 * comes as null, once, and none of it is kept, however long it goes on.
 */
async function* linesOf(file: string, signal: AbortSignal | undefined): AsyncGenerator<string | null> {
  let rest = '';
  /** Inside a line that was given up: its end has still to come. */
  let skipping = false;
  for await (const chunk of createReadStream(file, { encoding: 'utf8', ...(signal ? { signal } : {}) })) {
    const text = rest + (chunk as string);
    let start = 0;
    for (let end = text.indexOf('\n', start); end !== -1; end = text.indexOf('\n', start)) {
      if (skipping) skipping = false;
      else yield text.slice(start, end);
      start = end + 1;
    }
    rest = skipping ? '' : text.slice(start);
    if (rest.length > LONGEST_ROW) {
      yield null;
      skipping = true;
      rest = '';
    }
  }
  if (rest !== '') yield rest; // a last line with no line end after it
}

/**
 * The rows of a CSV file, the header among them. A row is one line of the
 * file, or several where a quoted field holds line breaks. An empty line
 * between rows is not a row.
 *
 * After a row that is too long the next line of the file begins a new row,
 * whatever came before: a quote that is never closed would otherwise take the
 * rest of the file with it.
 */
async function* rowsOf(file: string, signal: AbortSignal | undefined): AsyncGenerator<Row> {
  let fields: string[] = [];
  /** The quoted field that is open, as far as it has been read. */
  let field = '';
  let quoted = false;
  let broken = false;
  /** Characters of the row so far, over all its lines. */
  let length = 0;
  let first = true;

  /** Adds one line of the file to the row. Afterwards `quoted` says whether the row goes on in the next line. */
  const take = (line: string): void => {
    let at = 0;
    if (quoted) field += '\n';
    for (;;) {
      if (!quoted) {
        // The start of a field.
        if (line[at] === '"') {
          quoted = true;
          at++;
        } else {
          const comma = line.indexOf(',', at);
          const text = line.slice(at, comma === -1 ? line.length : comma);
          if (text.includes('"')) broken = true;
          fields.push(text);
          if (comma === -1) return;
          at = comma + 1;
          continue;
        }
      }
      // Inside a quoted field.
      const quote = line.indexOf('"', at);
      if (quote === -1) {
        field += line.slice(at);
        return;
      }
      field += line.slice(at, quote);
      if (line[quote + 1] === '"') {
        field += '"';
        at = quote + 2;
        continue;
      }
      // The closing quote. A comma follows it, or the end of the line.
      quoted = false;
      fields.push(field);
      field = '';
      const comma = line.indexOf(',', quote + 1);
      if ((comma === -1 ? line.length : comma) !== quote + 1) broken = true;
      if (comma === -1) return;
      at = comma + 1;
    }
  };

  const afresh = (): void => {
    fields = [];
    field = '';
    quoted = false;
    broken = false;
    length = 0;
  };

  for await (const text of linesOf(file, signal)) {
    let line = text;
    if (first) {
      first = false;
      // Some programs put a byte order mark at the top of a UTF-8 file.
      if (line !== null && line.startsWith('\uFEFF')) line = line.slice(1);
    }
    if (line !== null && line.endsWith('\r')) line = line.slice(0, -1);
    if (line !== null && !quoted && line.trim() === '') continue;
    // A row that goes on from the line before has the line break between them as well.
    if (line !== null) length += line.length + (quoted ? 1 : 0);
    if (line === null || length > LONGEST_ROW) {
      afresh();
      yield TOO_LONG;
      continue;
    }
    take(line);
    if (quoted) continue;
    const row: Row = broken ? NOT_CSV : fields;
    afresh();
    yield row;
  }
  if (quoted) yield NOT_CSV; // the file ends inside a quoted field
}

/** One row of a file: the text of each column that is read, by the column's name. */
type Fields<Name extends string> = Record<Name, string>;

/** Where each wanted column stands in a header, or in plain words why the header will not do. */
function columnsOf<Name extends string>(header: readonly string[], wanted: readonly Name[]): Array<[Name, number]> | string {
  const names = header.map((name) => name.trim());
  const places: Array<[Name, number]> = [];
  const missing: string[] = [];
  for (const name of wanted) {
    const at = names.indexOf(name);
    if (at === -1) missing.push(name);
    else if (names.indexOf(name, at + 1) !== -1) return `its header names the column ${name} twice`;
    else places.push([name, at]);
  }
  return missing.length > 0 ? `its header has no column named ${missing.join(' or ')}` : places;
}

/**
 * Reads one file. `take` gets every row that has as many fields as the header,
 * and `count` every other row, with the reason. Returns null when the file was
 * read to its end, and otherwise, in plain words, why it cannot be used; what
 * `take` and `count` were given until then is not to be kept.
 */
async function readTable<Name extends string>(
  file: string,
  wanted: readonly Name[],
  signal: AbortSignal | undefined,
  count: (reason: string) => void,
  take: (row: Fields<Name>) => void,
): Promise<string | null> {
  try {
    const details = await stat(file);
    if (!details.isFile()) return 'not a file';
    if (details.size > LARGEST_FILE_BYTES) return 'larger than any file of OurAirports should be';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not there' : 'cannot be read';
  }
  const name = path.basename(file);
  let places: Array<[Name, number]> | null = null;
  let width = 0;
  const rows = rowsOf(file, signal);
  try {
    for (;;) {
      // Only the reading is guarded. What is done with a row cannot fail, and if it did that would be a fault of this code, not of the file.
      let next: IteratorResult<Row, void>;
      try {
        next = await rows.next();
      } catch {
        // This is also where a reading that the caller stopped ends up; `readOurAirports` tells the two apart.
        return places === null ? 'cannot be read' : 'could not be read to its end';
      }
      if (next.done) break;
      const row = next.value;
      if (places === null) {
        if (typeof row === 'string') return 'its first line is not a header';
        const found = columnsOf(row, wanted);
        if (typeof found === 'string') return found;
        places = found;
        width = row.length;
      } else if (typeof row === 'string') count(`${name}: ${row}`);
      else if (row.length !== width) count(`${name}: a row with too few or too many fields`);
      else {
        const fields = {} as Fields<Name>;
        for (const [column, at] of places) fields[column] = row[at] ?? '';
        take(fields);
      }
    }
  } finally {
    // Closes the file where the reading stopped before its end.
    await rows.return(undefined).catch(() => undefined);
  }
  return places === null ? 'empty' : null;
}

// ------------------------------------------------------------- the records

const REGIONS = 'regions.csv';
const AIRPORTS = 'airports.csv';
const RUNWAYS = 'runways.csv';
const FREQUENCIES = 'airport-frequencies.csv';

const REGION_COLUMNS = ['code', 'name'] as const;
const AIRPORT_COLUMNS = ['id', 'ident', 'type', 'latitude_deg', 'longitude_deg', 'iso_country', 'iso_region', 'municipality', 'icao_code', 'gps_code', 'local_code'] as const;
const RUNWAY_COLUMNS = ['airport_ref', 'airport_ident', 'length_ft', 'width_ft', 'surface', 'lighted', 'closed', 'le_ident', 'he_ident'] as const;
const FREQUENCY_COLUMNS = ['airport_ref', 'airport_ident', 'type', 'description', 'frequency_mhz'] as const;

/** The airport of a row, or why the row is left out. */
function airportOf(row: Fields<(typeof AIRPORT_COLUMNS)[number]>, regions: ReadonlyMap<string, string>): AirportSupplement | 'closed' | 'no identifier' | 'no usable position' {
  const kind = row.type.trim().toLowerCase();
  // The file writes `closed`; its own description of the columns says `closed_airport`.
  if (kind === 'closed' || kind === 'closed_airport') return 'closed';
  const codes = [...new Set([row.ident, row.gps_code, row.icao_code, row.local_code].map(code))].filter((one) => one !== '');
  if (codes.length === 0) return 'no identifier';
  const position = positionOf(row.latitude_deg, row.longitude_deg);
  if (position === null) return 'no usable position';
  return {
    codes,
    position,
    kind,
    city: townOf(row.municipality),
    regionName: regions.get(code(row.iso_region)) ?? null,
    country: code(row.iso_country),
    runways: [],
    frequencies: [],
  };
}

/** The runway of a row, or why the row is left out. */
function runwayOf(row: Fields<(typeof RUNWAY_COLUMNS)[number]>): RunwaySupplement | string {
  const low = runwayEnd(row.le_ident);
  const high = runwayEnd(row.he_ident);
  if (low === null || high === null) return 'its two ends are not both runway identifiers';
  const lighted = row.lighted.trim();
  const closed = row.closed.trim();
  // The file writes 1 and 0. A runway is open unless the file says otherwise; a mark that is neither cannot be read as either.
  if (closed !== '1' && closed !== '0' && closed !== '') return 'whether it is closed cannot be read';
  return {
    ends: [low, high],
    surfaceText: code(row.surface),
    surface: surfaceOf(row.surface),
    lighted: lighted === '1' ? true : lighted === '0' ? false : null,
    closed: closed === '1',
    lengthFeet: feet(row.length_ft, LONGEST_RUNWAY_FEET),
    widthFeet: feet(row.width_ft, WIDEST_RUNWAY_FEET),
  };
}

/** The frequency of a row, or why the row is left out. */
function frequencyOf(row: Fields<(typeof FREQUENCY_COLUMNS)[number]>): FrequencySupplement | string {
  const mhz = decimal(row.frequency_mhz);
  // The file has a few HF and UHF frequencies among the VHF ones, and they are kept. 0 is how it writes none.
  if (mhz === null || mhz < 0.1 || mhz > 1000) return 'not a frequency from 0.1 to 1000 MHz';
  return { kind: words(row.type), description: words(row.description), mhz };
}

/** What became of an airport of the file: it was taken, or it was not, and a runway of it is not either. */
type Fate = AirportSupplement | 'closed' | 'left out';

class Index implements OurAirportsIndex {
  readonly counts = { airports: 0, runways: 0, frequencies: 0 };
  private readonly byCode = new Map<string, AirportSupplement[]>();

  add(airport: AirportSupplement): void {
    for (const one of airport.codes) {
      const sharing = this.byCode.get(one);
      if (sharing) sharing.push(airport);
      else this.byCode.set(one, [airport]);
    }
    this.counts.airports++;
    this.counts.runways += airport.runways.length;
    this.counts.frequencies += airport.frequencies.length;
  }

  find(ident: string, near: Position, withinNm: number = WITHIN_NM): AirportSupplement | null {
    let nearest: AirportSupplement | null = null;
    let least = Infinity;
    for (const airport of this.byCode.get(code(ident)) ?? []) {
      const distance = distanceNm(near, airport.position);
      if (distance <= withinNm && distance < least) {
        nearest = airport;
        least = distance;
      }
    }
    return nearest;
  }
}

/**
 * Reads the OurAirports files of a folder. It resolves whatever the files
 * hold, and also when none of them is there: the result says what was read
 * and what was not, and the index is then empty. It rejects only when `signal`
 * stops it, with the signal's reason.
 */
export async function readOurAirports(folder: string, options: { signal?: AbortSignal } = {}): Promise<OurAirportsResult> {
  const signal = options.signal;
  const filesRead: string[] = [];
  const filesMissing: Array<{ file: string; reason: string }> = [];
  const leftOut: Record<string, number> = {};

  /** Reads one file. What was counted is kept only if the file was read to its end; the caller does the same with what `take` gathered. */
  const read = async <Name extends string>(name: string, wanted: readonly Name[], take: (row: Fields<Name>, count: (reason: string) => void) => void): Promise<boolean> => {
    const counted = new Map<string, number>();
    const count = (reason: string): void => {
      counted.set(reason, (counted.get(reason) ?? 0) + 1);
    };
    const failure = await readTable(path.join(folder, name), wanted, signal, count, (row) => take(row, count));
    // Stopped by the caller: the one thing that ends the reading, and no fault of the file, whatever it was just taken for.
    signal?.throwIfAborted();
    if (failure !== null) {
      filesMissing.push({ file: name, reason: failure });
      return false;
    }
    filesRead.push(name);
    for (const [reason, times] of counted) leftOut[reason] = (leftOut[reason] ?? 0) + times;
    return true;
  };

  // The names of the regions. Without them an airport has no region name, and is taken all the same.
  const regions = new Map<string, string>();
  const regionsRead = await read(REGIONS, REGION_COLUMNS, (row, count) => {
    const region = code(row.code);
    const name = row.name.replace(/\s+/g, ' ').trim();
    if (region === '' || name === '') count('region: no code or no name');
    else if (regions.has(region)) count('region: a code that an earlier row has');
    // `US-U-A` is the file's code for an airport it has not put into a region yet, and its name is not the name of one.
    else if (!region.endsWith('-U-A')) regions.set(region, name);
  });
  if (!regionsRead) regions.clear();

  // The airports, and what became of each, for the runways and the frequencies that name it.
  const airports: AirportSupplement[] = [];
  const byNumber = new Map<string, Fate>();
  const byIdent = new Map<string, Fate>();
  const airportsRead = await read(AIRPORTS, AIRPORT_COLUMNS, (row, count) => {
    const number = row.id.trim();
    const ident = code(row.ident);
    // Both are the file's keys. Of two rows with the same one, the second cannot be told from the first by what names them.
    if ((number !== '' && byNumber.has(number)) || (ident !== '' && byIdent.has(ident))) {
      count('airport: an id or an identifier that an earlier row has');
      return;
    }
    const airport = airportOf(row, regions);
    if (typeof airport === 'string') count(`airport: ${airport}`);
    else airports.push(airport);
    const fate: Fate = typeof airport !== 'string' ? airport : airport === 'closed' ? 'closed' : 'left out';
    if (number !== '') byNumber.set(number, fate);
    if (ident !== '') byIdent.set(ident, fate);
  });

  if (!airportsRead) {
    airports.length = 0;
    for (const name of [RUNWAYS, FREQUENCIES]) filesMissing.push({ file: name, reason: `not read: without ${AIRPORTS} there is no airport to give it to` });
  } else {
    /** The airport a runway or a frequency belongs to, or why the row is left out. */
    const owner = (reference: string, ident: string): AirportSupplement | string => {
      const fate = byNumber.get(reference.trim()) ?? byIdent.get(code(ident));
      if (fate === undefined) return 'of an airport that is not in the file';
      if (fate === 'closed') return 'of a closed airport';
      if (fate === 'left out') return 'of an airport that was left out';
      return fate;
    };

    // Whose runway it is comes first: a runway of an airport that was not taken is counted as that, whatever else is wrong with it.
    const runways: Array<[AirportSupplement, RunwaySupplement]> = [];
    const runwaysRead = await read(RUNWAYS, RUNWAY_COLUMNS, (row, count) => {
      const airport = owner(row.airport_ref, row.airport_ident);
      if (typeof airport === 'string') {
        count(`runway: ${airport}`);
        return;
      }
      const runway = runwayOf(row);
      if (typeof runway === 'string') count(`runway: ${runway}`);
      else runways.push([airport, runway]);
    });
    if (runwaysRead) for (const [airport, runway] of runways) airport.runways.push(runway);

    const frequencies: Array<[AirportSupplement, FrequencySupplement]> = [];
    const frequenciesRead = await read(FREQUENCIES, FREQUENCY_COLUMNS, (row, count) => {
      const airport = owner(row.airport_ref, row.airport_ident);
      if (typeof airport === 'string') {
        count(`frequency: ${airport}`);
        return;
      }
      const frequency = frequencyOf(row);
      if (typeof frequency === 'string') count(`frequency: ${frequency}`);
      else frequencies.push([airport, frequency]);
    });
    if (frequenciesRead) for (const [airport, frequency] of frequencies) airport.frequencies.push(frequency);
  }

  const index = new Index();
  for (const airport of airports) index.add(airport);
  return { index, filesRead, filesMissing, leftOut };
}
