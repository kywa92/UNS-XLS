/**
 * ARINC 424 records: navigation data as text, one record to a line of 132
 * characters in fixed columns. It is the format of the FAA's Coded Instrument
 * Flight Procedures file (`FAACIFP18`), which X-Plane also reads as one of the
 * layers of its own navigation data.
 *
 * This file turns one line into one record. It reads no file and keeps no
 * state, and it never throws, because a line is somebody else's input. A line
 * of a kind this reader does not take gives null. A line that says it is of a
 * kind it does take, and cannot be right, gives a refusal with the reason.
 *
 * Columns are counted from 1, as the standard counts them. The section is in
 * column 5; the subsection is in column 6, or in column 13 for what belongs to
 * an airport. What is read here, and from where (airways, the legs of
 * procedures and localizers are in `arinc424-routes.ts`, airspace is in
 * `arinc424-airspace.ts`):
 *
 *   D       VHF navaid         ident 14-17, region 20-21, frequency 23-27 (hundredths of MHz),
 *                              class 28-32, VOR position 33-51, DME position 56-74,
 *                              declination 75-79, DME elevation 80-84, name 94-123
 *   DB, PN  NDB                ident 14-17, region 20-21, frequency 23-27 (tenths of kHz),
 *                              class 28-32, position 33-51, variation 75-79, name 94-123;
 *                              a PN record has its airport in 7-10
 *   EA      enroute waypoint   ident 14-18, region 20-21, type 27-29, position 33-51,
 *                              variation 75-79, name 99-123
 *   P..A    airport            ident 7-10, region 11-12, IATA code 14-16, longest runway 28-30
 *                              (hundreds of feet), instrument procedures 31 (`Y` or `N`),
 *                              surface of the longest runway 32, position 33-51,
 *                              variation 52-56, elevation 57-61, transition altitude 71-75,
 *                              transition level 76-80, who may use it 81, name 94-123
 *   P..C    terminal waypoint  airport 7-10, and the rest as an enroute waypoint
 *   P..G    runway             airport 7-10, ident 14-18 (`RW02L`), length 23-27 (feet),
 *                              bearing 28-31 (tenths of a degree), threshold 33-51,
 *                              threshold elevation 67-71, displaced threshold 72-75
 *                              (feet), width 78-80 (feet)
 *   P..F    levels of service  a further line of a leg of an approach, with `W` in column 40:
 *                              airport 7-10, approach 14-19, and four levels, each a flag
 *                              (`A` authorised, `N` not) and after it a name: 41 and 42-51,
 *                              52 and 53-62, 63 and 64-73, 74 and 75-84
 *
 * A position is written `N33403238` and `W117520564`: degrees, minutes, and
 * seconds to hundredths. A variation is `E0120`, tenths of a degree.
 *
 * A record may run over several lines. They are numbered in column 22, in
 * column 39 for an airway or a procedure, and in column 25 for airspace. Only
 * the first line (`0` or `1`) is read, with one exception: the levels of
 * service above, which are a further line of a leg of an approach.
 */

import type { Position } from '../../geo/position.ts';
import type { ArincAirspace } from './arinc424-airspace.ts';
import { airspace } from './arinc424-airspace.ts';
import type { ArincRefusal } from './arinc424-fields.ts';
import { columns, digits, identifier, position, refuse, signedDigits, trimmed, variation } from './arinc424-fields.ts';
import type { ArincAirwayFix, ArincLeg, ArincLocalizer } from './arinc424-routes.ts';
import { airwayFix, localizer, procedureLeg } from './arinc424-routes.ts';

export type { ArincAirspace, ArincAirspaceKind, ArincBoundaryVia, ArincLimit } from './arinc424-airspace.ts';
export type { ArincRefusal } from './arinc424-fields.ts';
export type { ArincAirwayFix, ArincLeg, ArincLocalizer, ArincPath, ArincPlaceKind, ArincPlaceRef, ArincProcedureKind } from './arinc424-routes.ts';
export { ARINC_PATHS } from './arinc424-routes.ts';

/** Every record is this long. A line may carry more (a carriage return), never less. */
export const ARINC_RECORD_LENGTH = 132;

interface Common {
  /** The identifier, as it is typed on the unit. */
  ident: string;
  /** ICAO region, two characters such as `K2`, or empty where the data has none. */
  region: string;
  /** The area the record is filed under, such as `USA` or `CAN`. */
  area: string;
  position: Position;
}

export interface ArincAirport extends Common {
  type: 'airport';
  iata: string | null;
  /** Magnetic variation in degrees, east positive. */
  variation: number | null;
  /** Feet above mean sea level. */
  elevation: number | null;
  longestRunwayFeet: number | null;
  /** Whether the airport is marked as one with instrument procedures. */
  ifr: boolean | null;
  /** What the longest runway is made of: a hard surface, a soft one such as grass or gravel, or water. */
  longestRunwaySurface: 'hard' | 'soft' | 'water' | null;
  /** Who may use the airport: `civil` is open to the public, `private` is not, `military` is a military field, `joint` is civil and military together. */
  use: 'civil' | 'military' | 'private' | 'joint' | null;
  /** Feet. */
  transitionAltitude: number | null;
  /** Feet, as written. */
  transitionLevel: number | null;
  name: string;
}

export interface ArincRunway extends Common {
  type: 'runway';
  /** The airport the runway belongs to. */
  airport: string;
  lengthFeet: number | null;
  /** The direction of the runway in degrees: magnetic, unless `bearingIsTrue`. */
  bearing: number | null;
  bearingIsTrue: boolean;
  /** Feet above mean sea level at the landing threshold. */
  thresholdElevation: number | null;
  /** Feet from the end of the runway to the landing threshold, where the two are not the same place; 0 where they are. */
  displacedThresholdFeet: number | null;
  widthFeet: number | null;
}

export interface ArincVhfNavaid extends Common {
  type: 'vhf';
  /** The airport a terminal navaid belongs to, or null for an enroute one. */
  airport: string | null;
  /** MHz. */
  frequency: number;
  /** The five characters of the navaid class, such as `VTHW`: VOR, TACAN, high altitude, with weather. */
  navaidClass: string;
  /** The direction of the station's north in degrees from true north, east positive. */
  declination: number | null;
  /** Feet above mean sea level, of the DME where there is one. */
  elevation: number | null;
  name: string;
}

export interface ArincNdb extends Common {
  type: 'ndb';
  airport: string | null;
  /** kHz. */
  frequency: number;
  navaidClass: string;
  variation: number | null;
  name: string;
}

export interface ArincWaypoint extends Common {
  type: 'waypoint';
  /** The airport a terminal waypoint belongs to, or null for an enroute one. */
  airport: string | null;
  /** The three characters of the waypoint type, such as `W` (RNAV) or `C` (a named intersection and RNAV). */
  waypointType: string;
  variation: number | null;
  name: string;
}

/** A place: something with an identifier of its own that can be typed on the unit. */
export type ArincPlace = ArincAirport | ArincRunway | ArincVhfNavaid | ArincNdb | ArincWaypoint;

/** Which levels of service of an RNAV approach are authorised: a continuation line of one of its legs. */
export interface ArincApproachService {
  type: 'approach-service';
  airport: string;
  /** The airport's ICAO region. */
  region: string;
  area: string;
  /** The approach, such as `R20R`. */
  ident: string;
  /** The names of the levels that are marked authorised, as the file writes them, trimmed: `LPV`, `LNAV/VNAV`, `LNAV`, `LP`. */
  authorised: string[];
}

export type ArincRecord = ArincPlace | ArincAirwayFix | ArincLeg | ArincLocalizer | ArincAirspace | ArincApproachService;

export interface ArincHeader {
  /** The AIRAC cycle, such as `2613`. */
  cycle: string;
  /** The number of records the file says it holds, header lines not counted. */
  records: number | null;
  /** The first day in force as `YYYY-MM-DD`, where the header gives it in words. */
  effective: string | null;
}

// ----------------------------------------------------------------- records

/** Column 32 of an airport. `U` is a surface the data does not know, and gives nothing. */
const SURFACES: Readonly<Record<string, 'hard' | 'soft' | 'water'>> = { H: 'hard', S: 'soft', W: 'water' };
/** Column 81 of an airport. */
const USES: Readonly<Record<string, 'civil' | 'military' | 'private' | 'joint'>> = { C: 'civil', M: 'military', P: 'private', J: 'joint' };

function airport(line: string): ArincRecord | ArincRefusal {
  const ident = identifier(trimmed(line, 7, 10), 4);
  if (ident === null) return refuse('airport', 'no usable identifier');
  const at = position(line, 33);
  if (at === null) return refuse('airport', `${ident} has no usable position`);
  const longest = digits(columns(line, 28, 30));
  const ifr = columns(line, 31, 31);
  return {
    type: 'airport',
    ident,
    region: trimmed(line, 11, 12),
    area: trimmed(line, 2, 4),
    iata: identifier(trimmed(line, 14, 16), 3),
    position: at,
    variation: variation(columns(line, 52, 56)),
    elevation: signedDigits(columns(line, 57, 61)),
    longestRunwayFeet: longest === null ? null : longest * 100,
    ifr: ifr === 'Y' ? true : ifr === 'N' ? false : null,
    longestRunwaySurface: SURFACES[columns(line, 32, 32)] ?? null,
    use: USES[columns(line, 81, 81)] ?? null,
    transitionAltitude: digits(columns(line, 71, 75)),
    transitionLevel: digits(columns(line, 76, 80)),
    name: trimmed(line, 94, 123),
  };
}

function runway(line: string): ArincRecord | ArincRefusal {
  const owner = identifier(trimmed(line, 7, 10), 4);
  const ident = identifier(trimmed(line, 14, 18), 5);
  if (owner === null || ident === null) return refuse('runway', 'no usable identifier');
  if (!/^RW\d{2}[LRCTWGUS]?$/.test(ident)) return refuse('runway', `${ident} at ${owner} is not a runway identifier`);
  const at = position(line, 33);
  if (at === null) return refuse('runway', `${ident} at ${owner} has no usable position`);
  const bearing = columns(line, 28, 31);
  const isTrue = bearing.endsWith('T');
  const bearingValue = isTrue ? digits(bearing.slice(0, 3)) : digits(bearing);
  return {
    type: 'runway',
    ident,
    airport: owner,
    region: trimmed(line, 11, 12),
    area: trimmed(line, 2, 4),
    position: at,
    lengthFeet: digits(columns(line, 23, 27)),
    bearing: bearingValue === null ? null : isTrue ? bearingValue : bearingValue / 10,
    bearingIsTrue: isTrue,
    thresholdElevation: signedDigits(columns(line, 67, 71)),
    displacedThresholdFeet: digits(columns(line, 72, 75)),
    widthFeet: digits(columns(line, 78, 80)),
  };
}

function vhfNavaid(line: string): ArincRecord | ArincRefusal {
  const ident = identifier(trimmed(line, 14, 17), 4);
  if (ident === null) return refuse('vhf', 'no usable identifier');
  // A station without a VOR (a TACAN or a DME on its own) is where its DME is.
  const at = position(line, 33) ?? position(line, 56);
  if (at === null) return refuse('vhf', `${ident} has no usable position`);
  const hundredths = digits(columns(line, 23, 27));
  if (hundredths === null || hundredths < 10800 || hundredths > 13600) return refuse('vhf', `${ident} has no usable frequency`);
  const owner = trimmed(line, 7, 10);
  return {
    type: 'vhf',
    ident,
    region: trimmed(line, 20, 21),
    area: trimmed(line, 2, 4),
    airport: owner === '' ? null : identifier(owner, 4),
    position: at,
    frequency: hundredths / 100,
    navaidClass: columns(line, 28, 32).trimEnd(),
    declination: variation(columns(line, 75, 79)),
    elevation: signedDigits(columns(line, 80, 84)),
    name: trimmed(line, 94, 123),
  };
}

function ndb(line: string): ArincRecord | ArincRefusal {
  const ident = identifier(trimmed(line, 14, 17), 4);
  if (ident === null) return refuse('ndb', 'no usable identifier');
  const at = position(line, 33);
  if (at === null) return refuse('ndb', `${ident} has no usable position`);
  const tenths = digits(columns(line, 23, 27));
  if (tenths === null || tenths < 1900 || tenths > 17500) return refuse('ndb', `${ident} has no usable frequency`);
  const owner = columns(line, 6, 6) === 'N' ? trimmed(line, 7, 10) : '';
  return {
    type: 'ndb',
    ident,
    region: trimmed(line, 20, 21),
    area: trimmed(line, 2, 4),
    airport: owner === '' ? null : identifier(owner, 4),
    position: at,
    frequency: tenths / 10,
    navaidClass: columns(line, 28, 32).trimEnd(),
    variation: variation(columns(line, 75, 79)),
    name: trimmed(line, 94, 123),
  };
}

function waypoint(line: string, terminal: boolean): ArincRecord | ArincRefusal {
  const ident = identifier(trimmed(line, 14, 18), 5);
  if (ident === null) return refuse('waypoint', 'no usable identifier');
  const at = position(line, 33);
  if (at === null) return refuse('waypoint', `${ident} has no usable position`);
  const owner = terminal ? identifier(trimmed(line, 7, 10), 4) : null;
  if (terminal && owner === null) return refuse('waypoint', `${ident} names no usable airport`);
  return {
    type: 'waypoint',
    ident,
    region: trimmed(line, 20, 21),
    area: trimmed(line, 2, 4),
    airport: owner,
    position: at,
    waypointType: columns(line, 27, 29).trimEnd(),
    variation: variation(columns(line, 75, 79)),
    name: trimmed(line, 99, 123),
  };
}

/** Where a line of levels of service has the flag of each of its four levels. The name is in the ten columns after it. */
const SERVICE_FLAGS = [41, 52, 63, 74] as const;

function approachService(line: string): ArincRecord | ArincRefusal {
  const owner = identifier(trimmed(line, 7, 10), 4);
  const ident = trimmed(line, 14, 19);
  // The line belongs to a leg, and is refused as a leg is when it does not say of which approach.
  if (owner === null || !/^[A-Z0-9-]{1,6}$/.test(ident)) return refuse('leg', 'levels of service with no usable airport or procedure identifier');
  const authorised: string[] = [];
  for (const flag of SERVICE_FLAGS) {
    const name = trimmed(line, flag + 1, flag + 10);
    if (columns(line, flag, flag) === 'A' && name !== '') authorised.push(name);
  }
  return { type: 'approach-service', airport: owner, region: trimmed(line, 11, 12), area: trimmed(line, 2, 4), ident, authorised };
}

/**
 * One line of an ARINC 424 file. Null for a kind of line that is not taken
 * (headers, other sections, the further lines of a record but for the levels
 * of service of an approach, tailored records).
 */
export function parseArincRecord(text: string): ArincRecord | ArincRefusal | null {
  const line = text.endsWith('\r') ? text.slice(0, -1) : text;
  if (line[0] !== 'S') return null; // `S` is a standard record; `T` is one tailored to a customer, and `HDR` a header
  if (line.length < ARINC_RECORD_LENGTH) return refuse('line', `${line.length} characters where a record has ${ARINC_RECORD_LENGTH}`);

  const section = line[4];
  const subsection = line[5];
  // The first line of a record is numbered 0 when it is the only one, and 1 when others follow.
  const first = line[21] === '0' || line[21] === '1';

  if (section === 'D') {
    if (!first) return null;
    if (subsection === ' ') return vhfNavaid(line);
    if (subsection === 'B') return ndb(line);
    return null;
  }
  if (section === 'U') {
    // Airspace numbers the lines of a record in column 25.
    if (line[24] !== '0' && line[24] !== '1') return null;
    if (subsection === 'C') return airspace(line, 'controlled');
    if (subsection === 'R') return airspace(line, 'restrictive');
    return null;
  }
  // Airways and procedures number the lines of a record in column 39.
  const firstOfRoute = line[38] === '0' || line[38] === '1';
  if (section === 'E') {
    if (subsection === 'A') return first ? waypoint(line, false) : null;
    if (subsection === 'R') return firstOfRoute ? airwayFix(line) : null;
    return null;
  }
  if (section === 'P') {
    if (subsection === 'N') return first ? ndb(line) : null;
    if (subsection !== ' ') return null;
    const kind = line[12];
    if (kind === 'D') return firstOfRoute ? procedureLeg(line, 'sid') : null;
    if (kind === 'E') return firstOfRoute ? procedureLeg(line, 'star') : null;
    if (kind === 'F') {
      if (firstOfRoute) return procedureLeg(line, 'approach');
      // A further line is numbered from 2, and says in column 40 what it holds: `W` is the levels of service.
      return /^[2-9A-Z]W$/.test(columns(line, 39, 40)) ? approachService(line) : null;
    }
    if (!first) return null;
    if (kind === 'A') return airport(line);
    if (kind === 'C') return waypoint(line, true);
    if (kind === 'G') return runway(line);
    if (kind === 'I') return localizer(line);
  }
  return null;
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/**
 * What the `HDR` lines at the top of a file say. The first has the cycle in
 * columns 36 to 39 and the number of records in 29 to 35; the FAA's file also
 * gives the first day in force in words, on a later line. Null if the lines
 * are not a header.
 */
export function parseArincHeader(lines: readonly string[]): ArincHeader | null {
  const first = lines.find((line) => line.startsWith('HDR01'));
  if (first === undefined) return null;
  const cycle = columns(first, 36, 39);
  if (!/^\d{4}$/.test(cycle)) return null;
  let effective: string | null = null;
  for (const line of lines) {
    const match = /EFFECTIVE\s+(\d{1,2})\s+([A-Z]{3})\s+(\d{4})/.exec(line);
    const month = match ? MONTHS.indexOf(match[2] ?? '') : -1;
    if (match && month >= 0) {
      const day = Number(match[1]);
      const date = new Date(Date.UTC(Number(match[3]), month, day));
      // A day the month does not have rolls over into the next month: not a date to trust.
      if (date.getUTCDate() === day) effective = date.toISOString().slice(0, 10);
      break;
    }
  }
  return { cycle, records: digits(columns(first, 29, 35)), effective };
}
