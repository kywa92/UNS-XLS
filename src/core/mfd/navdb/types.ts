/**
 * What the unit needs from a navigation database: looking an identifier up,
 * the stretches of an airway, and knowing what the data is and how long it is
 * good for. The stores are in the host (`packages/host/src/navdb`, a file of SQLite),
 * behind this interface. With no database the unit runs with an empty one, in
 * which every identifier is a pilot-entered waypoint and there is no airway.
 */

import type { Position } from '../../geo/position.ts';
import { distanceNm } from '../../geo/position.ts';
import type { AirwaySegment } from './routes.ts';

export type WaypointKind = 'airport' | 'runway' | 'marker' | 'vor' | 'ndb' | 'fix' | 'pilot';

export interface WaypointRecord {
  ident: string;
  kind: WaypointKind;
  position: Position;
  /** Country or region code shown under the identifier, e.g. `USA`. */
  region?: string;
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
  /** For an airport: its runway thresholds and outer markers, in the order the unit lists them. */
  continuation?: WaypointRecord[];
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
   * Every stretch of the airway of this name, in the order the data has them. Empty if the
   * name is unknown. One name can be several lines that do not meet: `airwayLines` (airways.ts)
   * puts the stretches together.
   */
  airway(ident: string): AirwaySegment[];
}

/** A database held in memory. Used by tests, and as the empty database when the unit has none. */
export class MemoryNavSource implements NavSource {
  readonly cycle: string | null;
  readonly info: NavDataInfo | null;
  private readonly byIdent = new Map<string, WaypointRecord[]>();
  private readonly airways: readonly AirwaySegment[];

  constructor(
    records: readonly WaypointRecord[] = [],
    cycle: string | null = null,
    info: NavDataInfo | null = null,
    airways: readonly AirwaySegment[] = [],
  ) {
    this.cycle = cycle;
    this.info = info;
    this.airways = airways;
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

  airway(ident: string): AirwaySegment[] {
    return this.airways.filter((segment) => segment.airway === ident);
  }
}

export const EMPTY_NAV_SOURCE: NavSource = new MemoryNavSource();
