/**
 * The ARINC 424 records that say how places are joined: the fixes of airways,
 * the legs of departures, arrivals and approaches, and the localizers that
 * approaches name. One line in, one record out, as in `arinc424.ts`, which
 * calls these; nothing here throws.
 *
 * Columns, counted from 1. For airways and procedures the lines of one record
 * are numbered in column 39, for a localizer in column 22; only the first
 * line (`0` or `1`) is read.
 *
 *   ER      a fix of an airway   airway 14-18, sequence 26-29, the fix 30-34 with its region
 *                                35-36 and section 37-38, description 40-43 (`E` in 41: the
 *                                airway stops here), route type 45, level 46, direction 47,
 *                                course out 71-74, distance to the next fix 75-78, course in
 *                                79-82, lowest altitudes 84-88 and 89-93, highest 94-98
 *   P..D    a leg of a departure, airport 7-10, procedure 14-19, route type 20, transition
 *   P..E    an arrival           21-25, sequence 27-29, the fix 30-34 with region 35-36 and
 *   P..F    or an approach       section 37-38, description 40-43, turn 44, RNP 45-47, path
 *                                and termination 48-49, turn must be flown 50, recommended
 *                                navaid 51-54 with region 55-56 and section 79-80, arc radius
 *                                57-62, theta 63-66, rho 67-70, course 71-74, distance or
 *                                time 75-78, altitude description 83, altitudes 85-89 and
 *                                90-94, transition altitude 95-99, speed limit 100-102,
 *                                vertical angle 103-106, centre fix 107-111 with region
 *                                113-114 and section 115-116, multiple code 112, GNSS
 *                                indicator 117, speed description 118, qualifiers 119, 120
 *   P..I    a localizer          airport 7-10, identifier 14-17, category 18, frequency 23-27,
 *                                runway 28-32, position 33-51, bearing 52-55, glide slope
 *                                position 56-74, glide slope angle 88-90, declination 91-95,
 *                                crossing height 96-97
 *
 * Courses, distances, theta and rho are written in tenths; an arc radius in
 * thousandths of a nautical mile; a vertical angle in hundredths of a degree;
 * RNP as two digits and a power of ten to divide by (`011` is 0.1).
 *
 * A record that cannot be right is refused, and the refusal names the airway
 * or the procedure it belongs to, because one leg that cannot be read spoils
 * the whole procedure: whoever reads the file must then leave all of it out.
 */

import type { Position } from '../../geo/position.ts';
import type { ArincRefusal } from './arinc424-fields.ts';
import { altitude, columns, digits, identifier, position, refuse, tenths, trimmed, variation } from './arinc424-fields.ts';

/** What kind of record a place is filed as. */
export type ArincPlaceKind = 'vhf' | 'ndb' | 'enroute-waypoint' | 'terminal-waypoint' | 'runway' | 'airport' | 'localizer';

/** A place as another record names it: by identifier, region and the kind of record it is filed as. */
export interface ArincPlaceRef {
  ident: string;
  region: string;
  kind: ArincPlaceKind;
}

/** Section and subsection, as two characters, to the kind of place. */
const PLACE_KINDS: Readonly<Record<string, ArincPlaceKind>> = {
  'D ': 'vhf',
  DB: 'ndb',
  PN: 'ndb',
  EA: 'enroute-waypoint',
  PC: 'terminal-waypoint',
  PG: 'runway',
  PA: 'airport',
  PI: 'localizer',
};

/** The 23 ways a leg can be flown and ended ("path and termination"). */
export const ARINC_PATHS = [
  'IF', 'TF', 'CF', 'DF', 'FA', 'FC', 'FD', 'FM', 'CA', 'CD', 'CI', 'CR', 'RF', 'AF', 'VA', 'VD', 'VI', 'VM', 'VR', 'PI', 'HA', 'HF', 'HM',
] as const;
export type ArincPath = (typeof ARINC_PATHS)[number];
const PATHS: ReadonlySet<string> = new Set(ARINC_PATHS);
/** The legs that start from, end at or turn about a fix, and mean nothing without one. */
const PATHS_NEEDING_A_FIX: ReadonlySet<string> = new Set(['IF', 'TF', 'CF', 'DF', 'FA', 'FC', 'FD', 'FM', 'RF', 'AF', 'PI', 'HA', 'HF', 'HM']);

export type ArincProcedureKind = 'sid' | 'star' | 'approach';

export interface ArincAirwayFix {
  type: 'airway';
  /** The airway, such as `V25`. */
  ident: string;
  area: string;
  /** The order of the fix along the airway. */
  sequence: number;
  fix: ArincPlaceRef;
  /** The airway stops at this fix, or goes on in another part of the file. */
  ends: boolean;
  /** `O` for an airway of the ground-based system, `R` for an RNAV route. */
  routeType: string;
  /** `H` high, `L` low, `B` both, or empty. */
  level: string;
  /** `F` if it may be flown only in the order of the sequence, `B` only against it, or empty. */
  direction: string;
  /** Magnetic degrees, leaving this fix for the next. */
  courseOut: number | null;
  /** Magnetic degrees, arriving at this fix from the one before. */
  courseIn: number | null;
  /** Nautical miles to the next fix. */
  distance: number | null;
  /** Feet. */
  minimumAltitude: number | null;
  minimumAltitude2: number | null;
  maximumAltitude: number | null;
}

export interface ArincLeg {
  type: 'leg';
  procedure: ArincProcedureKind;
  airport: string;
  /** The airport's ICAO region. */
  region: string;
  area: string;
  /** The procedure, such as `CHANL3` or `I20R`. */
  ident: string;
  /** One character that says which part of the procedure this is: a runway transition, the common route, an enroute transition, a kind of final approach. */
  routeType: string;
  /** The runway, the enroute fix or the approach transition this part is for, or empty. */
  transition: string;
  sequence: number;
  fix: ArincPlaceRef | null;
  /** Four characters that say what the fix is to the procedure: fly-over, the final approach fix, the missed approach point and so on. */
  description: string;
  /** `L`, `R`, `E` for either, or null. */
  turn: string | null;
  /** The turn direction is part of the procedure, and not only the shorter way round. */
  turnMustBeFlown: boolean;
  /** Required navigation performance, in nautical miles. */
  rnp: number | null;
  path: ArincPath;
  navaid: ArincPlaceRef | null;
  /** Nautical miles. */
  arcRadius: number | null;
  /** Magnetic bearing from the recommended navaid, in degrees. */
  theta: number | null;
  /** Distance from the recommended navaid, in nautical miles. */
  rho: number | null;
  /** Degrees: magnetic, unless `courseIsTrue`. */
  course: number | null;
  courseIsTrue: boolean;
  /** Nautical miles. */
  distance: number | null;
  /** The length of a holding leg in minutes, where the record gives a time and not a distance. */
  holdMinutes: number | null;
  /** One character that says how the altitudes are meant: `+` at or above, `-` at or below, `B` between, empty for at, and others. */
  altitudeDescription: string;
  /** Feet. */
  altitude1: number | null;
  altitude2: number | null;
  transitionAltitude: number | null;
  /** Knots. */
  speedLimit: number | null;
  speedDescription: string;
  /** Degrees; a descent is negative. */
  verticalAngle: number | null;
  /** The centre of an arc, or whatever else the record puts in the centre fix columns. */
  center: ArincPlaceRef | null;
  multipleCode: string;
  gnssIndicator: string;
  qualifier1: string;
  qualifier2: string;
}

export interface ArincLocalizer {
  type: 'localizer';
  ident: string;
  airport: string;
  region: string;
  area: string;
  /** The category of the landing system, or a letter for a localizer of another kind. */
  category: string;
  /** MHz. */
  frequency: number;
  /** The runway it serves, such as `RW20R`. */
  runway: string;
  position: Position;
  /** Degrees: magnetic, unless `bearingIsTrue`. */
  bearing: number | null;
  bearingIsTrue: boolean;
  glideSlope: Position | null;
  /** Degrees. */
  glideSlopeAngle: number | null;
  declination: number | null;
  /** Feet above the threshold at which the glide slope crosses it. */
  crossingHeight: number | null;
}

// ------------------------------------------------------------------ fields

/** A reference to a place: null when the record names none, `'bad'` when what it names cannot be used. */
function placeRef(ident: string, region: string, section: string): ArincPlaceRef | null | 'bad' {
  const name = ident.trim();
  if (name === '') return section.trim() === '' ? null : 'bad';
  const kind = PLACE_KINDS[section];
  if (kind === undefined || identifier(name, 5) === null) return 'bad';
  return { ident: name, region: region.trim(), kind };
}

/** `1959` is 195.9 degrees magnetic; `347T` is 347 degrees true. */
function course(text: string): { degrees: number | null; isTrue: boolean } {
  if (text.endsWith('T')) return { degrees: digits(text.slice(0, -1)), isTrue: true };
  return { degrees: tenths(text), isTrue: false };
}

/** Two digits and a power of ten to divide them by: `011` is 0.1, `990` is 99. */
function rnp(text: string): number | null {
  if (!/^\d{3}$/.test(text)) return null;
  return Number(text.slice(0, 2)) / 10 ** Number(text[2]);
}

/** `-300` is three degrees down; ` 300` three degrees up. */
function verticalAngle(text: string): number | null {
  const match = /^([- ])(\d{3})$/.exec(text);
  if (!match) return null;
  const value = Number(match[2]) / 100;
  return match[1] === '-' ? -value : value;
}

// ----------------------------------------------------------------- records

export function airwayFix(line: string): ArincAirwayFix | ArincRefusal {
  const ident = identifier(trimmed(line, 14, 18), 5);
  if (ident === null) return refuse('airway', 'no usable airway identifier');
  const of = { airway: ident };
  const sequence = digits(columns(line, 26, 29));
  if (sequence === null) return refuse('airway', `${ident} has a fix with no sequence number`, of);
  const fix = placeRef(columns(line, 30, 34), columns(line, 35, 36), columns(line, 37, 38));
  if (fix === null || fix === 'bad') return refuse('airway', `${ident} names a fix that cannot be used`, of);
  return {
    type: 'airway',
    ident,
    area: trimmed(line, 2, 4),
    sequence,
    fix,
    ends: columns(line, 41, 41) === 'E',
    routeType: trimmed(line, 45, 45),
    level: trimmed(line, 46, 46),
    direction: trimmed(line, 47, 47),
    courseOut: tenths(columns(line, 71, 74)),
    distance: tenths(columns(line, 75, 78)),
    courseIn: tenths(columns(line, 79, 82)),
    minimumAltitude: altitude(columns(line, 84, 88)),
    minimumAltitude2: altitude(columns(line, 89, 93)),
    maximumAltitude: altitude(columns(line, 94, 98)),
  };
}

export function procedureLeg(line: string, procedure: ArincProcedureKind): ArincLeg | ArincRefusal {
  const airport = identifier(trimmed(line, 7, 10), 4);
  const ident = trimmed(line, 14, 19);
  if (airport === null || !/^[A-Z0-9-]{1,6}$/.test(ident)) return refuse('leg', 'no usable airport or procedure identifier');
  const of = { procedure: { airport, region: trimmed(line, 11, 12), kind: procedure, ident } };
  const name = `${ident} at ${airport}`;

  const routeType = columns(line, 20, 20);
  if (!/^[A-Z0-9]$/.test(routeType)) return refuse('leg', `${name} has a leg that does not say which part of the procedure it is`, of);
  const transition = trimmed(line, 21, 25);
  if (!/^[A-Z0-9]{0,5}$/.test(transition)) return refuse('leg', `${name} has a transition with an unusable name`, of);
  const sequence = digits(columns(line, 27, 29));
  if (sequence === null) return refuse('leg', `${name} has a leg with no sequence number`, of);
  const path = columns(line, 48, 49);
  if (!PATHS.has(path)) return refuse('leg', `${name} has a leg of a kind that is not known`, of);

  const fix = placeRef(columns(line, 30, 34), columns(line, 35, 36), columns(line, 37, 38));
  if (fix === 'bad') return refuse('leg', `${name} names a fix that cannot be used`, of);
  if (fix === null && PATHS_NEEDING_A_FIX.has(path)) return refuse('leg', `${name} has a ${path} leg with no fix`, of);
  const navaid = placeRef(columns(line, 51, 54), columns(line, 55, 56), columns(line, 79, 80));
  if (navaid === 'bad') return refuse('leg', `${name} names a navaid that cannot be used`, of);
  const center = placeRef(columns(line, 107, 111), columns(line, 113, 114), columns(line, 115, 116));
  if (center === 'bad') return refuse('leg', `${name} names a centre fix that cannot be used`, of);

  const turn = columns(line, 44, 44);
  const radius = digits(columns(line, 57, 62));
  const flown = course(columns(line, 71, 74));
  const length = columns(line, 75, 78);
  const timed = length.startsWith('T');
  return {
    type: 'leg',
    procedure,
    airport,
    region: trimmed(line, 11, 12),
    area: trimmed(line, 2, 4),
    ident,
    routeType,
    transition,
    sequence,
    fix,
    description: columns(line, 40, 43).trimEnd(),
    turn: turn === 'L' || turn === 'R' || turn === 'E' ? turn : null,
    turnMustBeFlown: columns(line, 50, 50) === 'Y',
    rnp: rnp(columns(line, 45, 47)),
    path: path as ArincPath,
    navaid,
    arcRadius: radius === null || radius === 0 ? null : radius / 1000,
    theta: tenths(columns(line, 63, 66)),
    rho: tenths(columns(line, 67, 70)),
    course: flown.degrees,
    courseIsTrue: flown.isTrue,
    distance: timed ? null : tenths(length),
    holdMinutes: timed ? tenths(length.slice(1)) : null,
    altitudeDescription: trimmed(line, 83, 83),
    altitude1: altitude(columns(line, 85, 89)),
    altitude2: altitude(columns(line, 90, 94)),
    transitionAltitude: digits(columns(line, 95, 99)),
    speedLimit: digits(columns(line, 100, 102)),
    speedDescription: trimmed(line, 118, 118),
    verticalAngle: verticalAngle(columns(line, 103, 106)),
    center,
    multipleCode: trimmed(line, 112, 112),
    gnssIndicator: trimmed(line, 117, 117),
    qualifier1: trimmed(line, 119, 119),
    qualifier2: trimmed(line, 120, 120),
  };
}

export function localizer(line: string): ArincLocalizer | ArincRefusal {
  const airport = identifier(trimmed(line, 7, 10), 4);
  const ident = identifier(trimmed(line, 14, 17), 4);
  if (airport === null || ident === null) return refuse('localizer', 'no usable identifier');
  const at = position(line, 33);
  if (at === null) return refuse('localizer', `${ident} at ${airport} has no usable position`);
  const hundredths = digits(columns(line, 23, 27));
  if (hundredths === null || hundredths < 10800 || hundredths > 11200) return refuse('localizer', `${ident} at ${airport} has no usable frequency`);
  const runway = trimmed(line, 28, 32);
  if (!/^RW\d{2}[LRC]?$/.test(runway)) return refuse('localizer', `${ident} at ${airport} names no runway`);
  const bearing = course(columns(line, 52, 55));
  const angle = digits(columns(line, 88, 90));
  return {
    type: 'localizer',
    ident,
    airport,
    region: trimmed(line, 11, 12),
    area: trimmed(line, 2, 4),
    category: trimmed(line, 18, 18),
    frequency: hundredths / 100,
    runway,
    position: at,
    bearing: bearing.degrees,
    bearingIsTrue: bearing.isTrue,
    glideSlope: position(line, 56),
    glideSlopeAngle: angle === null ? null : angle / 100,
    declination: variation(columns(line, 91, 95)),
    crossingHeight: digits(columns(line, 96, 97)),
  };
}
