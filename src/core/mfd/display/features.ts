/**
 * What of the navigation database is near the map: airports with the direction of
 * their longest runway, navaids, waypoints, airways and airspace.
 *
 * The database is asked for somewhat more than the screen shows and the answer is
 * kept until the map has moved out of it, so that a map redrawn every second does
 * not read the database every second.
 *
 * Fields for private use are left out.
 *
 * Pure: no Node, no browser.
 */

import type { Position } from '../../geo/position.ts';
import { distanceNm } from '../../geo/position.ts';
import { boundaryTrace } from '../navdb/boundary.ts';
import type { NavAirportSummary, NavAirspace, NavData, NavPlace, NavRunway, NavRunwayEnd } from '../navdb/navdata.ts';
import { HARD_SURFACES, pairRunways } from '../navdb/navdata.ts';
import type { AirwaySegment } from '../navdb/routes.ts';
import type { AirportSymbol } from './icons.ts';
import type { ItemId } from './settings.ts';

export interface AirportOnMap {
  place: NavPlace;
  symbol: AirportSymbol;
  /** The direction of its longest runway, degrees true, or null: the database has none for it. */
  runwayTrue: number | null;
  runways: NavRunway[];
}

export interface AirspaceOnMap {
  shape: NavAirspace;
  item: ItemId;
  /** The short word on its boundary. */
  label: string;
  /** Its boundary, closed. */
  trace: Position[];
}

/** Which row of the set-up page an airspace belongs to, and the word on its boundary. */
export function airspaceKind(shape: NavAirspace): { item: ItemId; label: string } {
  if (shape.kind === 'controlled') {
    const letter = shape.classification;
    // The set-up page has no row for class D. It is drawn as a tower's zone, dotted in green.
    return { item: letter === 'C' ? 'classC' : letter === 'A' || letter === 'B' ? 'classB' : 'tower', label: letter };
  }
  switch (shape.code) {
    case 'D': return { item: 'danger', label: 'DGR' };
    case 'R': return { item: 'restricted', label: 'RES' };
    case 'P': return { item: 'prohibited', label: 'PHB' };
    case 'M': return { item: 'military', label: 'MIL' };
    case 'A': return { item: 'otherSua', label: 'ALT' };
    case 'C': return { item: 'otherSua', label: 'CTN' };
    case 'T': return { item: 'otherSua', label: 'TNG' };
    case 'W': return { item: 'otherSua', label: 'WNG' };
    default: return { item: 'otherSua', label: 'UNS' };
  }
}

function symbolOf(airport: NavAirportSummary | undefined): AirportSymbol {
  const hard = airport?.longestRunwaySurface === 'hard' || (airport?.runways.some(({ surface }) => surface !== null && HARD_SURFACES.has(surface)) ?? false);
  return !hard ? 'soft' : airport?.ifr === true ? 'ifr' : 'hard';
}

/** An answer of the database for a circle, kept for as long as what is asked lies inside it. */
class Kept<T> {
  private centre: Position | null = null;
  private radius = 0;
  private items: T[] = [];
  private readonly ask: (centre: Position, radius: number) => T[];

  constructor(ask: (centre: Position, radius: number) => T[]) {
    this.ask = ask;
  }

  near(centre: Position, reach: number): T[] {
    // A circle much larger than what is asked for is not kept either: every item in it would be looked at each time.
    if (this.centre === null || distanceNm(this.centre, centre) + reach > this.radius || this.radius > reach * 4 + 10) {
      this.centre = { ...centre };
      this.radius = reach * 1.4 + 2;
      this.items = this.ask(centre, this.radius);
    }
    return this.items;
  }
}

export class MapFeatures {
  private readonly nav: NavData;
  private readonly traces = new Map<number, Position[]>();
  private readonly cities = new Map<string, string>();
  private readonly airportsKept: Kept<AirportOnMap>;
  private readonly vorsKept: Kept<NavPlace>;
  private readonly ndbsKept: Kept<NavPlace>;
  private readonly fixesKept: Kept<NavPlace>;
  private readonly airwaysKept: Kept<AirwaySegment>;

  constructor(nav: NavData) {
    this.nav = nav;
    this.airportsKept = new Kept((centre, radius) => this.findAirports(centre, radius));
    // A TACAN or a DME by itself is no VOR and has no symbol of its own.
    this.vorsKept = new Kept((centre, radius) => nav.nearby('vor', centre, radius).map(({ place }) => place).filter((place) => place.navaidClass.startsWith('V')));
    this.ndbsKept = new Kept((centre, radius) => nav.nearby('ndb', centre, radius).map(({ place }) => place));
    // The five letters of a name: the others are numbers a computer gave, for points along a procedure.
    this.fixesKept = new Kept((centre, radius) => nav.nearby('fix', centre, radius).map(({ place }) => place).filter((place) => /^[A-Z]{5}$/.test(place.ident)));
    this.airwaysKept = new Kept((centre, radius) => nav.airwaysNear(centre, radius).filter((segment) => /^V\d/.test(segment.airway) && segment.from.position !== null && segment.to.position !== null));
  }

  /** The more important first: with instrument approaches before without, and the longer runway before the shorter. */
  airports(centre: Position, reach: number): readonly AirportOnMap[] {
    return this.airportsKept.near(centre, reach);
  }

  /** The town of an airport, or empty. Asked for one airport at a time: only a map that names its airports so needs it. */
  cityOf(ident: string): string {
    let city = this.cities.get(ident);
    if (city === undefined) {
      city = this.nav.airportDetail(ident)?.city ?? '';
      this.cities.set(ident, city);
    }
    return city;
  }

  vors(centre: Position, reach: number): readonly NavPlace[] {
    return this.vorsKept.near(centre, reach);
  }

  ndbs(centre: Position, reach: number): readonly NavPlace[] {
    return this.ndbsKept.near(centre, reach);
  }

  intersections(centre: Position, reach: number): readonly NavPlace[] {
    return this.fixesKept.near(centre, reach);
  }

  airways(centre: Position, reach: number): readonly AirwaySegment[] {
    return this.airwaysKept.near(centre, reach);
  }

  /** Every shape of these kinds whose box comes within reach. */
  airspaces(centre: Position, reach: number, wanted: (item: ItemId) => boolean): AirspaceOnMap[] {
    const up = reach / 60;
    const across = Math.abs(centre.lat) + up >= 89 ? 180 : up / Math.cos(((Math.abs(centre.lat) + up) * Math.PI) / 180);
    const found: AirspaceOnMap[] = [];
    for (const shape of this.nav.airspaces()) {
      if (shape.south > centre.lat + up || shape.north < centre.lat - up) continue;
      // A shape across the date line has a box right round the earth, and is looked at each time.
      const middle = (shape.west + shape.east) / 2;
      const apart = Math.abs(((((middle - centre.lon) % 360) + 540) % 360) - 180);
      if (apart > across + (shape.east - shape.west) / 2) continue;
      const kind = airspaceKind(shape);
      if (!wanted(kind.item)) continue;
      let trace = this.traces.get(shape.id);
      if (trace === undefined) {
        trace = boundaryTrace(this.nav.boundaryOf(shape.id));
        this.traces.set(shape.id, trace);
      }
      if (trace.length > 1) found.push({ shape, ...kind, trace });
    }
    return found;
  }

  private findAirports(centre: Position, radius: number): AirportOnMap[] {
    const ends = new Map<string, NavRunwayEnd[]>();
    // A runway can lie a mile or two from the airport's own position.
    for (const { airport, end } of this.nav.runwayEndsNear(centre, radius + 3)) {
      const list = ends.get(airport);
      if (list === undefined) ends.set(airport, [end]);
      else list.push(end);
    }
    const airports = this.nav.nearby('airport', centre, radius).filter(({ airport }) => airport?.use !== 'private').map(({ place, airport }) => {
      const runways = pairRunways(ends.get(place.ident) ?? [], place.variation).sort((a, b) => b.lengthFeet - a.lengthFeet);
      return { place, symbol: symbolOf(airport), runwayTrue: runways[0]?.directionTrue ?? null, runways, length: airport?.longestRunwayFeet ?? runways[0]?.lengthFeet ?? 0 };
    });
    airports.sort((a, b) => Number(b.symbol === 'ifr') - Number(a.symbol === 'ifr') || b.length - a.length || (a.place.ident < b.place.ident ? -1 : 1));
    return airports;
  }
}
