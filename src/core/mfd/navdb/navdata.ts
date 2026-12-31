/**
 * The navigation database as the map display sees it: a place by what names it, the places whose identifier begins
 * with some letters, what lies near a position, an airport with its runways
 * and frequencies, the procedures of an airport, and airspace.
 *
 * `NavSource` (types.ts) is the smaller interface this grew from, written for
 * a unit that only looks identifiers up. A `NavData` is one too.
 *
 * Nothing here knows of a simulator.
 *
 * The stores are a file of SQLite in the host (src/host/mfd/navdb) and
 * `MemoryNavData` here, which holds a handful of places for tests and for a
 * unit that has no database.
 */

import { advance, bearingTrue, wrap360 } from '../../geo/course.ts';
import type { Position } from '../../geo/position.ts';
import { distanceNm } from '../../geo/position.ts';
import type { AirwaySegment, Procedure } from './routes.ts';
import type { NavDataInfo, NavSource, WaypointRecord } from './types.ts';

/**
 * The kinds of place that have a name of their own. `vor` is every VHF navaid:
 * a VOR, a VORTAC, a DME or TACAN standing alone, and the DME of a landing system.
 */
export type NavPlaceKind = 'airport' | 'runway' | 'vor' | 'ndb' | 'fix';

/**
 * What makes a place the one it is.
 *
 *   airport  its identifier. The region is not part of its name: `region` and `airport` are empty in a key.
 *   runway   the airport and the runway's identifier, such as `RW20R`. `region` is empty.
 *   vor      identifier and ICAO region. `airport` is empty, also for a navaid that is filed under an airport.
 *   ndb      identifier and region, and the airport for a locator that is filed under one.
 *   fix      identifier and region, and the airport for a terminal waypoint.
 */
export interface NavPlaceKey {
  kind: NavPlaceKind;
  ident: string;
  /** ICAO region, two characters such as `K2`, or empty. */
  region: string;
  /** The airport a place belongs to, or empty. */
  airport: string;
}

export interface NavPlace extends NavPlaceKey {
  position: Position;
  /** The name the data gives the place, or empty. */
  name: string;
  /** MHz for a VHF navaid, kHz for an NDB. */
  frequency: number | null;
  /** Magnetic variation in degrees, east positive; for a VHF navaid, the declination of the station. */
  variation: number | null;
  /** Feet above mean sea level. */
  elevation: number | null;
  /** The source's own class of a navaid, five characters such as `VDHW`, or empty. */
  navaidClass: string;
  /** The DME of a landing system. Procedures measure from it; it is never offered as a place to fly to. */
  landingSystem: boolean;
}

/** The surface of a runway, as far as the units tell them apart. */
export type RunwaySurface = 'asphalt' | 'concrete' | 'bituminous' | 'brick' | 'grass' | 'dirt' | 'gravel' | 'sand' | 'water' | 'snow' | 'ice' | 'mats' | 'shale';

export const RUNWAY_SURFACES: readonly RunwaySurface[] = ['asphalt', 'concrete', 'bituminous', 'brick', 'grass', 'dirt', 'gravel', 'sand', 'water', 'snow', 'ice', 'mats', 'shale'];

/** The surfaces that count as hard: the ones shown as `HRD`. */
export const HARD_SURFACES: ReadonlySet<RunwaySurface> = new Set<RunwaySurface>(['asphalt', 'concrete', 'bituminous', 'brick']);

/** One end of a runway, as the data files it: the place where landing begins. */
export interface NavRunwayEnd {
  /** `RW02L` */
  ident: string;
  /** The landing threshold. */
  position: Position;
  /** The length of the whole runway. */
  lengthFeet: number | null;
  widthFeet: number | null;
  /** Degrees: magnetic, unless `bearingIsTrue`. */
  bearing: number | null;
  bearingIsTrue: boolean;
  /** Feet above mean sea level, at the threshold. */
  elevation: number | null;
  /** Feet from the start of the runway to the landing threshold. */
  displacedFeet: number | null;
  /** Null where no source says. */
  surface: RunwaySurface | null;
  lighted: boolean | null;
}

export interface NavFrequency {
  /** What the frequency is for, in the short words of its source: `TWR`, `ATIS`, `GND`, `CTAF`, `UNIC`, `APP`, `DEP`, `CLD`, `AWOS`, `ASOS`, `FSS` and others. */
  kind: string;
  /** Who answers, or what is said: `SOCAL APP`. */
  description: string;
  mhz: number;
}

export type AirportUse = 'civil' | 'military' | 'private' | 'joint';

/** What a search for airports can choose by, without reading each airport whole. */
export interface NavAirportSummary {
  use: AirportUse | null;
  /** The airport has an instrument procedure. */
  ifr: boolean | null;
  /** A control tower has a frequency there. Null where no source says. */
  towered: boolean | null;
  /** The longest runway, and what it is made of, as the airport's own record says it. */
  longestRunwayFeet: number | null;
  longestRunwaySurface: 'hard' | 'soft' | 'water' | null;
  /** Every runway, once: its length and its surface. */
  runways: Array<{ lengthFeet: number; surface: RunwaySurface | null }>;
}

export interface NavAirport extends NavAirportSummary {
  place: NavPlace;
  /** The town the airport serves, in capitals, or empty. */
  city: string;
  /** The state or province by its full name, such as `California`, or empty. */
  state: string;
  /** The runway ends, in the order of their identifiers. */
  ends: NavRunwayEnd[];
  /** In the order their source lists them. */
  frequencies: NavFrequency[];
}

/** A place near a position. */
export interface NavNearby {
  place: NavPlace;
  distanceNm: number;
  /** For an airport. */
  airport?: NavAirportSummary;
}

/** One end of a runway, found by where it is. */
export interface NavRunwayEndNear {
  /** The identifier of its airport. */
  airport: string;
  end: NavRunwayEnd;
}

/** What the airports can be put in order by. An airport without a name, or without a town, is not in that order. */
export type AirportOrder = 'ident' | 'name' | 'city';

/**
 * A place in an order of airports: a text, and among the airports with that same text an
 * identifier. Before every airport of that text is the text with an empty identifier.
 */
export interface AirportOrderPlace {
  text: string;
  ident: string;
}

/** An upper or lower limit of an airspace. */
export type NavLimit = { kind: 'altitude'; feet: number; above: 'msl' | 'agl' } | { kind: 'ground' } | { kind: 'unlimited' };

/**
 * One closed shape of airspace with one pair of limits. An airspace that the data
 * draws in several parts (the rings of a class C area) is several of these with one
 * name.
 */
export interface NavAirspace {
  /** A number for this shape that stays the same for as long as the database does. */
  id: number;
  kind: 'controlled' | 'restrictive';
  /** The source's type letter. Restrictive: A alert, C caution, D danger, M military operations area, P prohibited, R restricted, T training, W warning, U unknown. */
  code: string;
  /** Controlled airspace: its class, `A` to `G`. Otherwise empty. */
  classification: string;
  /** Controlled: the place it is centred on. Restrictive: its designation. */
  designation: string;
  /** Which part of the airspace this shape is, in the source's lettering. */
  part: string;
  name: string;
  /** Null where the data gives none or one that could not be read. */
  lower: NavLimit | null;
  upper: NavLimit | null;
  /** The box of latitudes and longitudes the shape lies in. For a shape across the date line, `west` is still the smallest longitude and `east` the largest. */
  north: number;
  south: number;
  west: number;
  east: number;
}

/**
 * One point of a boundary, and how the boundary goes on from it to the next point:
 * `G` along a great circle, `H` along a rhumb line, `R` clockwise and `L`
 * counter-clockwise round `arcCenter`. `C` is a whole circle round `arcCenter` with
 * `arcRadius`, and has no point. After the last point the boundary returns to the first.
 */
export interface NavBoundaryPoint {
  via: 'G' | 'H' | 'R' | 'L' | 'C';
  position: Position | null;
  arcCenter: Position | null;
  /** Nautical miles. */
  arcRadius: number | null;
}

export interface NavData extends NavSource {
  /** The place of this name, or null. */
  place(key: NavPlaceKey): NavPlace | null;
  /**
   * The places of these kinds whose identifier begins with `prefix`, in the order of their
   * identifiers (digits before letters), and no more than `limit` of them. Fewer than `limit`
   * means that these are all there are. The DME of a landing system is never among them.
   */
  placesWithPrefix(prefix: string, kinds: readonly NavPlaceKind[], limit: number): NavPlace[];
  /** Every airport, VHF navaid, NDB or waypoint within `radiusNm` of a position, nearest first. No DME of a landing system. */
  nearby(kind: 'airport' | 'vor' | 'ndb' | 'fix', from: Position, radiusNm: number): NavNearby[];
  /** Every runway end within `radiusNm` of a position, in the order of the airports and of the ends of each: for a map, which draws a runway's direction at hundreds of airports. */
  runwayEndsNear(from: Position, radiusNm: number): NavRunwayEndNear[];
  /** Every stretch of an airway with an end within `radiusNm` of a position, in the order the data has them. */
  airwaysNear(from: Position, radiusNm: number): AirwaySegment[];
  /**
   * The airports in the order of their identifiers, their names or their towns (by the characters'
   * codes: digits before letters): the first `limit` of them after a place in that order, or before
   * it and going back. Two airports of one name are in the order of their identifiers.
   */
  airportsInOrder(by: AirportOrder, after: AirportOrderPlace, direction: 1 | -1, limit: number, options?: { exceptPrivate?: boolean }): NavPlace[];
  /** An airport with its runways and frequencies, or null. */
  airportDetail(ident: string): NavAirport | null;
  /** Every departure, arrival and approach of an airport, each with all of its legs. */
  proceduresOf(airport: string): Procedure[];
  /** Every shape of airspace the database holds. */
  airspaces(): readonly NavAirspace[];
  /** The boundary of one shape, or empty. */
  boundaryOf(id: number): NavBoundaryPoint[];
}

/** Whether a place is the one a key names. An airport is named by its identifier alone. */
export function isPlace(place: NavPlaceKey, key: NavPlaceKey): boolean {
  if (place.kind !== key.kind || place.ident !== key.ident) return false;
  if (key.kind === 'airport') return true;
  if (key.kind === 'runway') return place.airport === key.airport;
  if (key.kind === 'vor') return place.region === key.region;
  return place.region === key.region && place.airport === key.airport;
}

// ------------------------------------------------------------------ runways

/** A runway with both of its ends, the end with the lower number first. */
export interface NavRunway {
  primary: NavRunwayEnd;
  /** Null where the data has one end only. */
  secondary: NavRunwayEnd | null;
  /** Number and letter of each end: `02L`, `20R`. For a runway with one end in the data, the other is worked out. */
  designations: [string, string];
  /** The middle of the runway, between its two ends and not between its thresholds. */
  center: Position;
  /** The direction of the runway from its primary end, in degrees from true north. */
  directionTrue: number;
  /** The length of the whole runway, displaced thresholds included. */
  lengthFeet: number;
  widthFeet: number | null;
  surface: RunwaySurface | null;
  lighted: boolean | null;
}

const FEET_PER_NM = 6076.11549;
const OPPOSITE_SIDE: Readonly<Record<string, string>> = { L: 'R', R: 'L' };

/** `RW02L` gives `{ number: 2, letter: 'L' }`; null for what is no runway identifier. */
export function runwayDesignation(ident: string): { number: number; letter: string } | null {
  const match = /^RW(\d{2})([A-Z]?)$/.exec(ident);
  if (!match) return null;
  const number = Number(match[1]);
  return number >= 1 && number <= 36 ? { number, letter: match[2] ?? '' } : null;
}

/** The identifier of the other end of a runway: `RW02L` gives `RW20R`. */
export function oppositeRunway(ident: string): string | null {
  const own = runwayDesignation(ident);
  if (own === null) return null;
  const number = ((own.number + 17) % 36) + 1;
  return `RW${String(number).padStart(2, '0')}${OPPOSITE_SIDE[own.letter] ?? own.letter}`;
}

/**
 * The runways of an airport from its runway ends: each end joined to the one that
 * faces it. An end whose opposite the data does not have is a runway by itself, laid
 * out from its threshold along its bearing; `variation` (degrees, east positive)
 * turns a magnetic bearing into a true one then, and without it the bearing is taken
 * as it is.
 */
export function pairRunways(ends: readonly NavRunwayEnd[], variation: number | null): NavRunway[] {
  const byIdent = new Map(ends.map((end) => [end.ident, end]));
  const runways: NavRunway[] = [];
  const done = new Set<string>();
  const longer = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.max(a, b));
  for (const end of [...ends].sort((a, b) => a.ident.localeCompare(b.ident))) {
    if (done.has(end.ident)) continue;
    const own = runwayDesignation(end.ident);
    const oppositeIdent = oppositeRunway(end.ident);
    if (own === null || oppositeIdent === null) continue;
    done.add(end.ident);
    const other = byIdent.get(oppositeIdent) ?? null;
    if (other !== null) done.add(other.ident);
    const designations: [string, string] = [end.ident.slice(2), oppositeIdent.slice(2)];
    const displaced = end.displacedFeet ?? 0;
    if (other !== null) {
      const between = distanceNm(end.position, other.position) * FEET_PER_NM;
      const whole = between + displaced + (other.displacedFeet ?? 0);
      const direction = bearingTrue(end.position, other.position);
      runways.push({
        primary: end,
        secondary: other,
        designations,
        center: advance(end.position, direction, (whole / 2 - displaced) / FEET_PER_NM),
        directionTrue: direction,
        // The published length where there is one; the two thresholds are a foot or two out against it at most.
        lengthFeet: longer(end.lengthFeet, other.lengthFeet) ?? Math.round(whole),
        widthFeet: longer(end.widthFeet, other.widthFeet),
        surface: end.surface ?? other.surface,
        lighted: end.lighted ?? other.lighted,
      });
    } else if (end.lengthFeet !== null && end.bearing !== null) {
      const direction = wrap360(end.bearing + (end.bearingIsTrue ? 0 : (variation ?? 0)));
      runways.push({
        primary: end,
        secondary: null,
        designations,
        center: advance(end.position, direction, (end.lengthFeet / 2 - displaced) / FEET_PER_NM),
        directionTrue: direction,
        lengthFeet: end.lengthFeet,
        widthFeet: end.widthFeet,
        surface: end.surface,
        lighted: end.lighted,
      });
    }
  }
  return runways;
}

// ------------------------------------------------------------------- memory

/** One shape of airspace with its boundary, as a `MemoryNavData` is given it. */
export interface MemoryAirspace extends NavAirspace {
  boundary: NavBoundaryPoint[];
}

export interface MemoryNavDataContents {
  /** Every place. A runway end of an airport in `airports` need not be repeated here. */
  places?: readonly NavPlace[];
  /** Airports with their runways and frequencies. Each one's `place` is a place too. */
  airports?: readonly NavAirport[];
  procedures?: readonly Procedure[];
  airways?: readonly AirwaySegment[];
  airspaces?: readonly MemoryAirspace[];
  info?: NavDataInfo | null;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function summaryOf(airport: NavAirport): NavAirportSummary {
  const { use, ifr, towered, longestRunwayFeet, longestRunwaySurface, runways } = airport;
  return { use, ifr, towered, longestRunwayFeet, longestRunwaySurface, runways };
}

function kindOfRecord(kind: NavPlaceKind): WaypointRecord['kind'] {
  return kind;
}

/**
 * Navigation data held in memory: a handful of places, for tests and for a unit that
 * has no database. It answers as the database in the host does; test/navdata.test.ts
 * asks both the same questions.
 */
export class MemoryNavData implements NavData {
  readonly info: NavDataInfo | null;
  private readonly places: NavPlace[];
  private readonly airports = new Map<string, NavAirport>();
  private readonly procedures: readonly Procedure[];
  private readonly airways: readonly AirwaySegment[];
  private readonly shapes: NavAirspace[] = [];
  private readonly boundaries = new Map<number, NavBoundaryPoint[]>();

  constructor(contents: MemoryNavDataContents = {}) {
    this.info = contents.info ?? null;
    this.places = [...(contents.places ?? [])];
    for (const airport of contents.airports ?? []) {
      this.airports.set(airport.place.ident, airport);
      if (!this.places.some((place) => isPlace(place, airport.place))) this.places.push(airport.place);
      for (const end of airport.ends) {
        const key: NavPlaceKey = { kind: 'runway', ident: end.ident, region: '', airport: airport.place.ident };
        if (this.places.some((place) => isPlace(place, key))) continue;
        this.places.push({ ...key, position: end.position, name: '', frequency: null, variation: null, elevation: end.elevation, navaidClass: '', landingSystem: false });
      }
    }
    this.procedures = contents.procedures ?? [];
    this.airways = contents.airways ?? [];
    for (const { boundary, ...shape } of contents.airspaces ?? []) {
      this.shapes.push(shape);
      this.boundaries.set(shape.id, boundary);
    }
  }

  place(key: NavPlaceKey): NavPlace | null {
    return this.places.find((place) => isPlace(place, key)) ?? null;
  }

  placesWithPrefix(prefix: string, kinds: readonly NavPlaceKind[], limit: number): NavPlace[] {
    return this.places
      .filter((place) => !place.landingSystem && kinds.includes(place.kind) && place.ident.startsWith(prefix))
      .sort((a, b) => (a.ident < b.ident ? -1 : a.ident > b.ident ? 1 : 0))
      .slice(0, Math.max(0, limit));
  }

  nearby(kind: 'airport' | 'vor' | 'ndb' | 'fix', from: Position, radiusNm: number): NavNearby[] {
    const found: NavNearby[] = [];
    if (!Number.isFinite(from.lat) || !Number.isFinite(from.lon) || !(radiusNm >= 0)) return found;
    for (const place of this.places) {
      if (place.kind !== kind || place.landingSystem) continue;
      const distance = distanceNm(from, place.position);
      if (distance > radiusNm) continue;
      const airport = kind === 'airport' ? this.airports.get(place.ident) : undefined;
      found.push({ place, distanceNm: distance, ...(airport ? { airport: summaryOf(airport) } : {}) });
    }
    return found.sort((a, b) => a.distanceNm - b.distanceNm);
  }

  runwayEndsNear(from: Position, radiusNm: number): NavRunwayEndNear[] {
    if (!Number.isFinite(from.lat) || !Number.isFinite(from.lon) || !(radiusNm >= 0)) return [];
    return [...this.airports.values()]
      .flatMap((airport) => airport.ends.map((end) => ({ airport: airport.place.ident, end })))
      .filter(({ end }) => distanceNm(from, end.position) <= radiusNm)
      .sort((a, b) => compare(a.airport, b.airport) || compare(a.end.ident, b.end.ident));
  }

  airwaysNear(from: Position, radiusNm: number): AirwaySegment[] {
    if (!Number.isFinite(from.lat) || !Number.isFinite(from.lon) || !(radiusNm >= 0)) return [];
    return this.airways.filter((segment) => [segment.from, segment.to].some(({ position }) => position !== null && distanceNm(from, position) <= radiusNm));
  }

  airportsInOrder(by: AirportOrder, after: AirportOrderPlace, direction: 1 | -1, limit: number, options: { exceptPrivate?: boolean } = {}): NavPlace[] {
    return this.places
      .filter((place) => place.kind === 'airport')
      .map((place) => ({ place, text: by === 'ident' ? place.ident : by === 'name' ? place.name : (this.airports.get(place.ident)?.city ?? '') }))
      .filter(({ place, text }) => text !== '' && !(options.exceptPrivate === true && this.airports.get(place.ident)?.use === 'private'))
      .filter(({ place, text }) => (compare(text, after.text) || compare(place.ident, after.ident)) * direction > 0)
      .sort((a, b) => (compare(a.text, b.text) || compare(a.place.ident, b.place.ident)) * direction)
      .slice(0, Math.max(0, limit))
      .map(({ place }) => place);
  }

  airportDetail(ident: string): NavAirport | null {
    return this.airports.get(ident) ?? null;
  }

  proceduresOf(airport: string): Procedure[] {
    return this.procedures.filter((procedure) => procedure.airport === airport);
  }

  airspaces(): readonly NavAirspace[] {
    return this.shapes;
  }

  boundaryOf(id: number): NavBoundaryPoint[] {
    return this.boundaries.get(id) ?? [];
  }

  find(ident: string, near: Position | null): WaypointRecord[] {
    const matches = this.places.filter((place) => place.ident === ident && !place.landingSystem);
    if (near !== null) matches.sort((a, b) => distanceNm(near, a.position) - distanceNm(near, b.position));
    return matches.map((place) => ({
      ident: place.ident,
      kind: kindOfRecord(place.kind),
      position: place.position,
      ...(place.name === '' ? {} : { name: place.name }),
      ...(place.airport !== '' && place.kind === 'runway' ? { airport: place.airport } : {}),
      ...(place.frequency === null ? {} : { frequency: place.frequency }),
      ...(place.variation === null ? {} : { variation: place.variation }),
      ...(place.elevation === null ? {} : { elevation: place.elevation }),
    }));
  }

  airway(ident: string): AirwaySegment[] {
    return this.airways.filter((segment) => segment.airway === ident);
  }
}

/** No navigation data at all: nothing is found, and nothing is near. */
export const EMPTY_NAV_DATA: NavData = new MemoryNavData();
