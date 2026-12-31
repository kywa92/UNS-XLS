/**
 * How places are joined, as a navigation database gives it to the unit:
 * airways, the legs of departures, arrivals and approaches, and localizers.
 *
 * These are the data as published, not yet a route to fly. A leg here still
 * says "heading 196 until 1 DME" or "direct to the fix, at or above 3,000":
 * turning that into something the unit steers along is the flight plan's work
 *
 * A leg or an airway names its places by identifier. `position` is where the
 * database has the place. It is null when the data names a place it does not
 * hold, and whatever uses the leg must then treat the whole procedure as
 * incomplete, not skip the leg.
 */

import type { Position } from '../../geo/position.ts';

export type PlaceKind = 'airport' | 'runway' | 'vor' | 'ndb' | 'fix' | 'localizer';

/** A place as an airway or a leg names it. */
export interface PlaceRef {
  ident: string;
  /** ICAO region, two characters, or empty. */
  region: string;
  kind: PlaceKind;
  position: Position | null;
  /**
   * The airport the place is filed under in the database, where the database holds the place
   * and files it under one: a runway, a terminal waypoint, a locator. With `ident`, `region`
   * and `kind` it is what the place is asked for by (navdata.ts, `NavPlaceKey`).
   */
  airport?: string;
}

/** One stretch of an airway, from a fix to the next. */
export interface AirwaySegment {
  /** The airway's name, such as `V25`. */
  airway: string;
  from: PlaceRef;
  to: PlaceRef;
  /** `O` for an airway of the ground-based system, `R` for an RNAV route, or empty. */
  routeType: string;
  /** `H` high, `L` low, `B` both, or empty where the data does not say. */
  level: string;
  /** `F`: only from `from` to `to`. `B`: only the other way. Empty: either way. */
  direction: string;
  /** Magnetic degrees, from `from` towards `to`. */
  course: number | null;
  /** Magnetic degrees, arriving at `to`: the course the other way is this plus 180. */
  courseAtEnd: number | null;
  /** Nautical miles. */
  distance: number | null;
  /** Feet. */
  minimumAltitude: number | null;
  minimumAltitude2: number | null;
  maximumAltitude: number | null;
}

export type ProcedureKind = 'sid' | 'star' | 'approach';

/** The 23 ways a leg can be flown and ended (ARINC 424 "path and termination"). */
export type LegPath =
  | 'IF' | 'TF' | 'CF' | 'DF' | 'FA' | 'FC' | 'FD' | 'FM' | 'CA' | 'CD' | 'CI' | 'CR'
  | 'RF' | 'AF' | 'VA' | 'VD' | 'VI' | 'VM' | 'VR' | 'PI' | 'HA' | 'HF' | 'HM';

export const LEG_PATHS: readonly LegPath[] = [
  'IF', 'TF', 'CF', 'DF', 'FA', 'FC', 'FD', 'FM', 'CA', 'CD', 'CI', 'CR', 'RF', 'AF', 'VA', 'VD', 'VI', 'VM', 'VR', 'PI', 'HA', 'HF', 'HM',
];

export interface ProcedureLeg {
  /** The data's own number for the leg within its part of the procedure. */
  sequence: number;
  path: LegPath;
  /** The fix the leg starts from, ends at or turns about. Null for a leg that has none (a heading to an altitude, for example). */
  fix: PlaceRef | null;
  /** Four characters that say what the fix is to the procedure: fly-over, final approach fix, missed approach point and so on. */
  description: string;
  /** `L`, `R`, `E` for either, or null. */
  turn: string | null;
  /** The turn direction is part of the procedure, and not only the shorter way round. */
  turnMustBeFlown: boolean;
  /** Required navigation performance in nautical miles. */
  rnp: number | null;
  navaid: PlaceRef | null;
  /** Nautical miles. */
  arcRadius: number | null;
  /** Magnetic bearing from the navaid, in degrees. */
  theta: number | null;
  /** Distance from the navaid, in nautical miles. */
  rho: number | null;
  /** Degrees: magnetic, unless `courseIsTrue`. */
  course: number | null;
  courseIsTrue: boolean;
  /** Nautical miles. */
  distance: number | null;
  /** The length of a holding leg in minutes, where the data gives a time and not a distance. */
  holdMinutes: number | null;
  /** How the altitudes are meant: `+` at or above, `-` at or below, `B` between the two, empty for at, and other letters the data uses on approaches. */
  altitudeDescription: string;
  /** Feet. */
  altitude1: number | null;
  altitude2: number | null;
  transitionAltitude: number | null;
  /** Knots. */
  speedLimit: number | null;
  /** `-` at or below, `+` at or above, empty where the data does not say. */
  speedDescription: string;
  /** Degrees; a descent is negative. */
  verticalAngle: number | null;
  /** The centre of an arc, or whatever else the data puts in that place. */
  center: PlaceRef | null;
  multipleCode: string;
  gnssIndicator: string;
  qualifier1: string;
  qualifier2: string;
}

/** One part of a procedure: a runway transition, the common route, an enroute transition, or the final approach. */
export interface ProcedurePart {
  /** The data's one-character code for the kind of part. */
  routeType: string;
  /** The runway (`RW20R`), the enroute fix or the approach transition the part is for; `ALL`, or empty. */
  transition: string;
  legs: ProcedureLeg[];
}

export interface Procedure {
  airport: string;
  region: string;
  kind: ProcedureKind;
  /** The procedure's name in the data, such as `CHANL3` or `I20R`. */
  ident: string;
  /** In the order the data has them. */
  parts: ProcedurePart[];
  /**
   * For an RNAV approach: the levels of service the data marks as authorised, in its own
   * words (`LPV`, `LNAV/VNAV`, `LNAV`, `LP`). Absent where the data says nothing of it.
   */
  service?: string[];
}

/** A procedure without its legs: for a list to choose from. */
export interface ProcedureSummary {
  kind: ProcedureKind;
  ident: string;
  parts: Array<{ routeType: string; transition: string; legs: number }>;
}

export interface Localizer {
  ident: string;
  airport: string;
  /** The runway it serves, such as `RW20R`. */
  runway: string;
  /** The category of the landing system, or a letter for a localizer of another kind. */
  category: string;
  /** MHz. */
  frequency: number;
  position: Position;
  /** Degrees: magnetic, unless `bearingIsTrue`. */
  bearing: number | null;
  bearingIsTrue: boolean;
  glideSlope: Position | null;
  /** Degrees. */
  glideSlopeAngle: number | null;
  declination: number | null;
  /** Feet above the threshold. */
  crossingHeight: number | null;
}

/**
 * The way along an airway from one of its fixes to another: every fix passed,
 * both ends included, or null if the airway does not join the two (or may not
 * be flown in that direction). `segments` are those of one airway.
 */
export function alongAirway(segments: readonly AirwaySegment[], from: string, to: string): PlaceRef[] | null {
  if (from === to) return null;
  // Each fix, and where the airway goes from it.
  const next = new Map<string, Array<{ at: PlaceRef; to: PlaceRef }>>();
  const join = (a: PlaceRef, b: PlaceRef): void => {
    const list = next.get(a.ident);
    if (list) list.push({ at: a, to: b });
    else next.set(a.ident, [{ at: a, to: b }]);
  };
  for (const segment of segments) {
    if (segment.direction !== 'B') join(segment.from, segment.to);
    if (segment.direction !== 'F') join(segment.to, segment.from);
  }
  // Breadth first, so that the way found is the one with the fewest fixes.
  const cameFrom = new Map<string, string>();
  const start = next.get(from)?.[0]?.at;
  if (start === undefined) return null;
  const queue: string[] = [from];
  const seen = new Set<string>([from]);
  const places = new Map<string, PlaceRef>([[from, start]]);
  while (queue.length > 0) {
    const here = queue.shift() as string;
    if (here === to) break;
    for (const step of next.get(here) ?? []) {
      if (seen.has(step.to.ident)) continue;
      seen.add(step.to.ident);
      places.set(step.to.ident, step.to);
      cameFrom.set(step.to.ident, here);
      queue.push(step.to.ident);
    }
  }
  if (!seen.has(to)) return null;
  const way: PlaceRef[] = [];
  for (let at: string | undefined = to; at !== undefined; at = cameFrom.get(at)) {
    const place = places.get(at);
    if (place) way.unshift(place);
  }
  return way;
}
