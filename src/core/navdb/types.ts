/**
 * What the unit needs from a navigation database: looking an identifier up,
 * the stretches of an airway, the departures, arrivals and approaches of an
 * airport, and knowing what the data is and how long it is good for. The
 * stores are in the host (`src/host/navdb`, a file of SQLite), behind this
 * interface. With no database the unit runs with an empty one, in which every
 * identifier is a pilot-entered waypoint and there is no airway and no procedure.
 */

import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';
import type { AirwaySegment, Procedure, ProcedureKind, ProcedureSummary } from './routes.ts';

export type WaypointKind = 'airport' | 'runway' | 'marker' | 'vor' | 'ndb' | 'fix' | 'pilot';

export interface WaypointRecord {
  ident: string;
  kind: WaypointKind;
  position: Position;
  /** Country or region code shown under the identifier, e.g. `USA`. */
  region?: string;
  /**
   * The place's ICAO region as navigation data writes it: two characters such as `K2`.
   * The unit does not show it. Flight plan files of MSFS name a place by it.
   */
  icaoRegion?: string;
  /** A place of a procedure that the data gives no name: the unit has worked it out and named it (fpl/procedures.ts). No simulator knows it by that name. */
  unnamed?: true;
  /** The name the data gives the place, e.g. `SEAL BEACH`. */
  name?: string;
  /** The airport a runway threshold or outer marker belongs to. */
  airport?: string;
  /** MHz for VHF navaids, kHz for NDBs. */
  frequency?: number;
  /** Magnetic variation or station declination in degrees, east positive. */
  variation?: number;
  /** Feet. */
  elevation?: number;
  /** For an airport: the length of its longest runway in feet. Absent where the data does not say. */
  longestRunwayFt?: number;
  /** For an airport: whether that runway is hard-surfaced. Absent where the data does not say. */
  hardRunway?: boolean;
  /** For an airport: its runway thresholds and outer markers, in the order the unit lists them. */
  continuation?: WaypointRecord[];
}

/** Which airports are wanted of those around a position. */
export interface AirportLimits {
  /** No more than this many. */
  most: number;
  /** None farther away than this, in nautical miles. */
  withinNm: number;
  /** Only those whose longest runway is hard-surfaced and at least this long, in feet. */
  runwayFt: number;
}

/** True for an airport of which the data says that its longest runway is hard-surfaced and at least `runwayFt` feet long. */
export function hasHardRunway(record: WaypointRecord, runwayFt: number): boolean {
  return record.kind === 'airport' && record.hardRunway === true && record.longestRunwayFt !== undefined && record.longestRunwayFt >= runwayFt;
}

/** What a navigation database is, and how long it is good for. */
export interface NavDataInfo {
  /** Where the data came from, e.g. `FAA CIFP`. */
  source: string;
  /** The AIRAC cycle, e.g. `2613`. */
  cycle: string;
  /** Two characters for the unit's message line: `WW` for the whole world, otherwise the part it covers, e.g. `US`. */
  coverage: string;
  /** The first day the data is in force, as `YYYY-MM-DD`, or null if it does not say. */
  effective: string | null;
  /** The day the next cycle replaces it, as `YYYY-MM-DD`, or null if it does not say. */
  expires: string | null;
}

export interface NavSource {
  /** What the data is, or null when no database is loaded. */
  readonly info: NavDataInfo | null;
  /** Every record with this identifier, nearest to `near` first. Empty if the identifier is unknown. */
  find(ident: string, near: Position | null): WaypointRecord[];
  /**
   * The airports nearest to a position that have a runway to land on, nearest first, as `limits`
   * has it. An airport of which the data does not say how long and how hard its runway is, is
   * left out.
   */
  nearestAirports(near: Position, limits: AirportLimits): WaypointRecord[];
  /**
   * Every stretch of the airway of this name, in the order the data has them. Empty if the
   * name is unknown. One name can be several lines that do not meet: `airwayLines` (airways.ts)
   * puts the stretches together.
   */
  airway(ident: string): AirwaySegment[];
  /**
   * The departures, arrivals and approaches of an airport, without their legs, in the
   * order the data has them: what there is to choose from. Empty if the airport has none.
   */
  procedures(airport: string): ProcedureSummary[];
  /**
   * One procedure with every leg, in the order they are flown. Null if the airport has
   * none of that name, and null if any leg of it cannot be right: a procedure is all of
   * its legs or it is nothing.
   */
  procedure(airport: string, kind: ProcedureKind, ident: string): Procedure | null;
}

/** A database held in memory. Used by tests, and as the empty database when the unit has none. */
export class MemoryNavSource implements NavSource {
  readonly cycle: string | null;
  readonly info: NavDataInfo | null;
  private readonly byIdent = new Map<string, WaypointRecord[]>();
  private readonly records: readonly WaypointRecord[];
  private readonly airways: readonly AirwaySegment[];
  private readonly all: readonly Procedure[];

  constructor(
    records: readonly WaypointRecord[] = [],
    cycle: string | null = null,
    info: NavDataInfo | null = null,
    airways: readonly AirwaySegment[] = [],
    procedures: readonly Procedure[] = [],
  ) {
    this.cycle = cycle;
    this.info = info;
    this.records = records;
    this.airways = airways;
    this.all = procedures;
    const add = (record: WaypointRecord): void => {
      const list = this.byIdent.get(record.ident);
      if (list) list.push(record);
      else this.byIdent.set(record.ident, [record]);
    };
    for (const record of records) {
      add(record);
      // A runway or marker can also be typed directly by its own identifier.
      for (const child of record.continuation ?? []) add(child);
    }
  }

  find(ident: string, near: Position | null): WaypointRecord[] {
    const matches = [...(this.byIdent.get(ident) ?? [])];
    if (near !== null) matches.sort((a, b) => distanceNm(near, a.position) - distanceNm(near, b.position));
    return matches;
  }

  nearestAirports(near: Position, limits: AirportLimits): WaypointRecord[] {
    return this.records
      .filter((record) => hasHardRunway(record, limits.runwayFt))
      .map((record) => ({ record, nm: distanceNm(near, record.position) }))
      .filter((airport) => airport.nm <= limits.withinNm)
      .sort((a, b) => a.nm - b.nm)
      .slice(0, limits.most)
      .map((airport) => airport.record);
  }

  airway(ident: string): AirwaySegment[] {
    return this.airways.filter((segment) => segment.airway === ident);
  }

  procedures(airport: string): ProcedureSummary[] {
    return this.all
      .filter((procedure) => procedure.airport === airport)
      .map((procedure) => ({
        kind: procedure.kind,
        ident: procedure.ident,
        parts: procedure.parts.map((part) => ({ routeType: part.routeType, transition: part.transition, legs: part.legs.length })),
      }));
  }

  procedure(airport: string, kind: ProcedureKind, ident: string): Procedure | null {
    return this.all.find((procedure) => procedure.airport === airport && procedure.kind === kind && procedure.ident === ident) ?? null;
  }
}

export const EMPTY_NAV_SOURCE: NavSource = new MemoryNavSource();
