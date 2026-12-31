/**
 * A flight plan in the form in which it is carried between programs: what a
 * file of X-Plane or of MSFS says, in neither program's own words.
 *
 * The files are read into this and written from it (formats/fms.ts,
 * formats/pln.ts), and transfer.ts goes between this and the unit's own
 * flight plans. So a format knows nothing of the unit, and the unit's rules
 * for a plan are in one place, whichever format a plan came in.
 *
 * What a file can say of a flight plan, and the unit cannot keep, is read and
 * then left behind: the cruising altitude, the altitudes at waypoints. What
 * the unit keeps and no file can say is left out when a plan is written: the
 * tags of an approach's waypoints, a waypoint's frequency and variation.
 *
 * A departure, an arrival and an approach are named, not listed: both
 * simulators fly a procedure from their own navigation data, and so does the
 * unit. X-Plane names an approach by the data's own name for it (`R35`,
 * `R16CY`, `VOR-A`), MSFS by its kind, its runway and its letter, each apart.
 * `approachWords` goes from the first to the second.
 */

import type { Position } from '../geo/position.ts';

/**
 * The kinds of file the unit writes: X-Plane's `.fms` in its current version, and MSFS's
 * `.pln` in the form that the flight bag of MSFS 2024 loads and in the form of MSFS 2020.
 */
export const WRITTEN_FORMATS = ['fms', 'pln-2024', 'pln-2020'] as const;
export type WrittenFormat = (typeof WRITTEN_FORMATS)[number];

/**
 * The most characters a flight plan file may have. A plan of a hundred waypoints for MSFS is
 * about 40,000; a display sends a file to the unit in one message, and a message has a limit.
 */
export const PLAN_FILE_LIMIT = 60_000;

/** What a waypoint is, as far as a file says. `user` is a place of the pilot's own, given by where it is. */
export type PortableKind = 'airport' | 'vor' | 'ndb' | 'fix' | 'user';

export interface PortableWaypoint {
  /** The name as the file has it. */
  ident: string;
  kind: PortableKind;
  /** Null where the file gives none: MSFS 2024 may name a place of its own data by name and region alone. */
  position: Position | null;
  /** Feet above sea level, for an airport, where the file gives it. */
  elevationFt: number | null;
  /** The airway that leads to this waypoint from the one before, where the file names one. */
  airway: string | null;
  /** The place's ICAO region, two characters such as `K2`, where the file gives it. */
  icaoRegion: string | null;
  /**
   * MSFS 2020 lists the waypoints of a departure, an arrival and an approach among the others,
   * each marked with the procedure it belongs to. Null for every other waypoint.
   */
  listedWith: 'sid' | 'star' | 'approach' | null;
}

/** A departure or an arrival as a file names it. */
export interface PortableProcedure {
  /** The name in the navigation data: `ELMAA5`. */
  name: string;
  /** Null where the file names none. */
  transition: string | null;
  /** The runway in the data's spelling, `RW16L`. Null where the file names none. */
  runway: string | null;
}

/** An approach as a file names it. X-Plane gives `ident`, MSFS gives `type` and `suffix`; a plan that is written has all three. */
export interface PortableApproach {
  /** The data's own name: `R35`, `R16CY`, `VOR-A`. */
  ident: string | null;
  /** The kind in MSFS's word: `RNAV`, `VOR`, `NDB` and so on. */
  type: string | null;
  /** The letter of one of several: the `Y` of RNAV Y, the `A` of VOR-A. */
  suffix: string | null;
  /** The runway in the data's spelling. Null for an approach to the airport and to no runway of it. */
  runway: string | null;
  transition: string | null;
}

export interface PortablePlan {
  /** The airport the plan begins at, and the one it ends at. Null where the file names none: the plan then begins or ends at a waypoint. */
  departure: string | null;
  destination: string | null;
  sid: PortableProcedure | null;
  star: PortableProcedure | null;
  approach: PortableApproach | null;
  /** A runway that the file names with no procedure to go with it. Read for what it says; never written. */
  departureRunway: string | null;
  destinationRunway: string | null;
  /** Feet. Null where the file gives none. The unit has no use for it; MSFS wants it in a file. */
  cruiseFt: number | null;
  /** Every waypoint the file lists, in order, with the airports at its two ends. */
  waypoints: PortableWaypoint[];
}

/** A plan every waypoint of which has a place: what a file can be written from. */
export type PlacedPlan = Omit<PortablePlan, 'waypoints'> & { waypoints: Array<PortableWaypoint & { position: Position }> };

/** A waypoint with nothing said of it but its name, kind and place. */
export function portableWaypoint(ident: string, kind: PortableKind, position: Position | null): PortableWaypoint {
  return { ident, kind, position, elevationFt: null, airway: null, icaoRegion: null, listedWith: null };
}

/** A plan with nothing in it. */
export function emptyPortablePlan(): PortablePlan {
  return {
    departure: null,
    destination: null,
    sid: null,
    star: null,
    approach: null,
    departureRunway: null,
    destinationRunway: null,
    cruiseFt: null,
    waypoints: [],
  };
}

/**
 * Where a file does not say which airport its plan begins or ends at, and the plan
 * begins or ends at one, that airport is the one. Every reader finishes with this,
 * so that the two names mean the same whatever the format.
 */
export function nameEnds(plan: PortablePlan): PortablePlan {
  const first = plan.waypoints[0];
  const last = plan.waypoints.at(-1);
  if (plan.departure === null && first?.kind === 'airport') plan.departure = first.ident;
  if (plan.destination === null && last?.kind === 'airport' && plan.waypoints.length > 1) plan.destination = last.ident;
  return plan;
}

/**
 * The elevation of an airport from the altitude a file writes with it, in feet. Nought is what a
 * file writes where it has none to give, and a number that is no height an airport lies at is no
 * elevation either.
 */
export function airportElevation(altitudeFt: number | null): number | null {
  return altitudeFt !== null && altitudeFt !== 0 && altitudeFt >= -2000 && altitudeFt <= 30000 ? altitudeFt : null;
}

// ------------------------------------------------------------------- runways

/** The letter after a runway's number: left, centre, right, or one of the rarer letters data uses. */
const RUNWAY = /^RW(\d\d)([A-Z]?)$/;

/** `RW16L` from 16 and `L`; `RW05` from 5 and nothing. Null for a number that is no runway's. */
export function runwayIdent(number: number, letter: string): string | null {
  if (!Number.isInteger(number) || number < 1 || number > 36 || !/^[A-Z]?$/.test(letter)) return null;
  return `RW${String(number).padStart(2, '0')}${letter}`;
}

/** 16 and `L` from `RW16L`. Null for anything that is not a runway in the data's spelling. */
export function runwayParts(ident: string): { number: number; letter: string } | null {
  const match = RUNWAY.exec(ident);
  const number = Number(match?.[1]);
  if (!match || number < 1 || number > 36) return null;
  return { number, letter: match[2] ?? '' };
}

// ---------------------------------------------------------------- approaches

/**
 * MSFS's word for each kind of approach, by the letter that begins the data's name of an
 * approach to a runway (`R35` is an RNAV approach to runway 35). TACAN and FMS approaches
 * have no word in MSFS.
 */
const WORD_BY_LETTER: Readonly<Record<string, string>> = {
  R: 'RNAV',
  H: 'RNAV',
  P: 'GPS',
  V: 'VOR',
  S: 'VOR',
  D: 'VORDME',
  N: 'NDB',
  Q: 'NDBDME',
  I: 'ILS',
  L: 'LOCALIZER',
  B: 'LOCALIZER_BACK_COURSE',
  X: 'LDA',
  U: 'SDF',
};

/** The same for an approach to the airport and to no runway of it, by the three letters of its name (`VOR-A`, `RNV-B`). */
const WORD_BY_NAME: Readonly<Record<string, string>> = {
  RNV: 'RNAV',
  GPS: 'GPS',
  VOR: 'VOR',
  VDM: 'VORDME',
  NDB: 'NDB',
  NDM: 'NDBDME',
  LOC: 'LOCALIZER',
  LBC: 'LOCALIZER_BACK_COURSE',
  LDA: 'LDA',
  SDF: 'SDF',
};

/** What MSFS calls the kinds of approach: the only words a file of its may have. */
export const APPROACH_WORDS: readonly string[] = [...new Set([...Object.values(WORD_BY_LETTER), ...Object.values(WORD_BY_NAME)])];

/**
 * An approach in MSFS's terms, from the data's own name for it: `R16CY` is RNAV, runway
 * `RW16C`, letter `Y`; `N35` is NDB, runway `RW35`, no letter; `VOR-A` is VOR, no runway,
 * letter `A`. Null for a name that is neither shape, or whose kind MSFS has no word for.
 */
export function approachWords(ident: string): { type: string; runway: string | null; suffix: string | null } | null {
  // A letter for the kind, the runway, and perhaps the letter of one of several: `R35`, `R16CY`, `R31-Z`.
  const toRunway = /^([A-Z])(\d\d)([LCR]?)-?([A-Z]?)$/.exec(ident);
  if (toRunway) {
    const [, kind = '', number = '', side = '', letter = ''] = toRunway;
    const type = WORD_BY_LETTER[kind];
    const runway = runwayIdent(Number(number), side);
    if (type === undefined || runway === null) return null;
    return { type, runway, suffix: letter === '' ? null : letter };
  }
  const circling = /^([A-Z]{3})-?([A-Z])$/.exec(ident);
  const type = circling === null ? undefined : WORD_BY_NAME[circling[1] ?? ''];
  if (circling === null || type === undefined) return null;
  return { type, runway: null, suffix: circling[2] ?? null };
}
