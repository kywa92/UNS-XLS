/**
 * A tiny navigation database for tests and for trying the unit out. The
 * positions are near enough to the real places for that, and are not navigation
 * data. Neither are the magnetic variations, which are whole degrees.
 *
 * There is a route from KDAL to KHPN, and airway J501 with KSEA, ELMAA and KLAX.
 *
 * The departures of KSEA, the arrivals of KLAX and the approaches of KEWK are
 * in procedures.ts, beside this file.
 *
 * The airports say how long their longest runway is and that it is hard, which
 * is what the closest airports of the DIRECT pages are chosen by, and six more
 * airports stand around KSNA for that list. The lengths are round numbers near
 * the real ones. KEWK and KORD say nothing of their runways, as data may.
 */

import type { PlanWaypoint } from '../../src/core/fpl/plans.ts';
import { planWaypoint } from '../../src/core/fpl/plans.ts';
import type { AirwaySegment, PlaceKind } from '../../src/core/navdb/routes.ts';
import type { WaypointRecord } from '../../src/core/navdb/types.ts';
import { MemoryNavSource } from '../../src/core/navdb/types.ts';
import { procedureFixture } from './procedures.ts';

/** Degrees and decimal minutes to decimal degrees; south and west are negative degrees. */
export function dm(degrees: number, minutes: number): number {
  const sign = degrees < 0 || Object.is(degrees, -0) ? -1 : 1;
  return sign * (Math.abs(degrees) + minutes / 60);
}

function atKsna(ident: string, kind: 'runway' | 'marker', lat: number, lon: number): WaypointRecord {
  return { ident, kind, airport: 'KSNA', position: { lat, lon } };
}

export const KSNA: WaypointRecord = {
  ident: 'KSNA',
  kind: 'airport',
  region: 'USA',
  position: { lat: dm(33, 40.5), lon: dm(-117, 52.1) },
  longestRunwayFt: 5700,
  hardRunway: true,
  continuation: [
    atKsna('OM19R', 'marker', dm(33, 46.7), dm(-117, 48.3)),
    atKsna('RW01L', 'runway', dm(33, 40.11), dm(-117, 52.3)),
    atKsna('RW01R', 'runway', dm(33, 40.05), dm(-117, 52.2)),
    atKsna('RW19L', 'runway', dm(33, 40.8), dm(-117, 51.8)),
    atKsna('RW19R', 'runway', dm(33, 40.89), dm(-117, 51.9)),
  ],
};

export const KDAL: WaypointRecord = {
  ident: 'KDAL',
  kind: 'airport',
  region: 'USA',
  position: { lat: dm(32, 50.83), lon: dm(-96, 51.11) },
  variation: 3,
  longestRunwayFt: 8800,
  hardRunway: true,
};

export const TRM_USA: WaypointRecord = {
  ident: 'TRM',
  kind: 'vor',
  region: 'USA',
  position: { lat: dm(33, 37.7), lon: dm(-116, 9.6) },
  frequency: 116.2,
  variation: 13,
  elevation: -110,
};

export const TRM_PORTUGAL: WaypointRecord = {
  ident: 'TRM',
  kind: 'vor',
  region: 'PORTU',
  position: { lat: dm(38, 45.6), lon: dm(-27, 5.6) },
  frequency: 116.2,
  variation: -14,
  elevation: 172,
};

function navaid(ident: string, lat: number, lon: number, frequency: number, variation?: number): WaypointRecord {
  return { ident, kind: 'vor', region: 'USA', position: { lat, lon }, frequency, ...(variation === undefined ? {} : { variation }) };
}

/** The waypoints between KDAL and KHPN on the example flight plan, in order. */
export const ROUTE_TO_KHPN: readonly WaypointRecord[] = [
  navaid('LIT', dm(34, 40.66), dm(-92, 10.83), 113.9, 1),
  navaid('BWG', dm(36, 55.72), dm(-86, 26.6), 117.9, -3),
  navaid('HNN', dm(38, 45.25), dm(-82, 1.57), 115.9, -7),
  navaid('JST', dm(40, 19), dm(-78, 50.05), 113, -9),
  navaid('MXE', dm(39, 55.08), dm(-75, 40.25), 113.2, -11),
];

export const KHPN: WaypointRecord = {
  ident: 'KHPN',
  kind: 'airport',
  region: 'USA',
  position: { lat: dm(41, 4.02), lon: dm(-73, 42.45) },
  variation: -13,
  longestRunwayFt: 6500,
  hardRunway: true,
};

function fix(ident: string, lat: number, lon: number, region: string = 'USA'): WaypointRecord {
  return { ident, kind: 'fix', region, position: { lat, lon } };
}

/**
 * Airway J501, from its first waypoint on: sixteen for the first page of the
 * list, and three more for a second page. Where a name is that of a real place the position is
 * that place to the nearest minute; the others are set between them by eye.
 */
export const J501: readonly WaypointRecord[] = [
  navaid('RZS', dm(34, 31), dm(-119, 46), 114.9),
  fix('ZONAL', dm(35, 20), dm(-120, 40)),
  navaid('BSR', dm(36, 11), dm(-121, 39), 114),
  fix('PESCA', dm(37, 5), dm(-122, 10)),
  navaid('PYE', dm(38, 5), dm(-122, 52), 113.7),
  fix('NIECE', dm(39, 20), dm(-122, 55)),
  fix('COPPO', dm(41, 0), dm(-122, 55)),
  navaid('OED', dm(42, 29), dm(-122, 55), 113.6),
  navaid('HQM', dm(46, 57), dm(-124, 9), 117.7),
  fix('HQM31', dm(47, 25), dm(-124, 25)),
  navaid('TOU', dm(48, 18), dm(-124, 38), 112.2),
  fix('FINGS', dm(49, 30), dm(-126, 30), 'CANAD'),
  fix('ZESNB', dm(50, 40), dm(-128, 10), 'CANAD'),
  fix('CAFTA', dm(52, 0), dm(-130, 0), 'CANAD'),
  { ...navaid('YZP', dm(53, 15), dm(-131, 48), 114.1), region: 'CANAD' },
  fix('MOCA1', dm(54, 10), dm(-131, 45)),
  navaid('ANN', dm(55, 4), dm(-131, 35), 117.1),
  navaid('BKA', dm(56, 52), dm(-135, 33), 113.8),
  navaid('YAK', dm(59, 31), dm(-139, 39), 113.3),
];

export const KSEA: WaypointRecord = {
  ident: 'KSEA',
  kind: 'airport',
  region: 'USA',
  position: { lat: dm(47, 27), lon: dm(-122, 19) },
  longestRunwayFt: 11900,
  hardRunway: true,
};

/** A waypoint between KSEA and HQM. */
export const ELMAA: WaypointRecord = fix('ELMAA', dm(47, 8), dm(-123, 10));

export const KLAX: WaypointRecord = {
  ident: 'KLAX',
  kind: 'airport',
  region: 'USA',
  position: { lat: dm(33, 57), lon: dm(-118, 24) },
  longestRunwayFt: 12900,
  hardRunway: true,
};

function airport(ident: string, lat: number, lon: number, longestRunwayFt: number): WaypointRecord {
  return { ident, kind: 'airport', region: 'USA', position: { lat, lon }, variation: 12, longestRunwayFt, hardRunway: true };
}

/** Six airports around KSNA, for the closest airports of the DIRECT pages. Their positions are to the nearest minute or so. */
export const AROUND_KSNA: readonly WaypointRecord[] = [
  airport('KLGB', dm(33, 49), dm(-118, 9), 10000),
  airport('KSLI', dm(33, 47), dm(-118, 3), 8000),
  airport('KCNO', dm(33, 58), dm(-117, 38), 7000),
  airport('KONT', dm(34, 3), dm(-117, 36), 12200),
  airport('KRAL', dm(33, 57), dm(-117, 27), 5400),
  airport('KPSP', dm(33, 50), dm(-116, 30), 10000),
];

/** An airway that passes these places one after another and may be flown either way. */
export function airwayThrough(airway: string, places: readonly WaypointRecord[], direction: string = ''): AirwaySegment[] {
  const place = (record: WaypointRecord): AirwaySegment['from'] => ({
    ident: record.ident,
    region: '',
    kind: record.kind as PlaceKind,
    position: record.position,
  });
  return places.slice(1).map((to, i) => ({
    airway,
    from: place(places[i] as WaypointRecord),
    to: place(to),
    routeType: 'O',
    level: 'H',
    direction,
    course: null,
    courseAtEnd: null,
    distance: null,
    minimumAltitude: null,
    minimumAltitude2: null,
    maximumAltitude: null,
  }));
}

/** Departures at KSEA, arrivals at KLAX and approaches at KEWK (procedures.ts). */
export const PROCEDURES = procedureFixture({
  KSEA,
  KLAX,
  HQM: J501.find((place) => place.ident === 'HQM') as WaypointRecord,
  TOU: J501.find((place) => place.ident === 'TOU') as WaypointRecord,
  RZS: J501.find((place) => place.ident === 'RZS') as WaypointRecord,
});
// An airport lists its runways: a departure names the one it is flown from.
KSEA.continuation = PROCEDURES.runways.KSEA;
export const { KEWK, KORD, PNT, CAP } = PROCEDURES;

const ALL: readonly WaypointRecord[] = [KSNA, KDAL, TRM_USA, TRM_PORTUGAL, ...ROUTE_TO_KHPN, KHPN, ...J501, KSEA, ELMAA, KLAX, ...AROUND_KSNA, ...PROCEDURES.records];
const AIRWAYS: readonly AirwaySegment[] = airwayThrough('J501', J501);

export function fixtureNav(): MemoryNavSource {
  return new MemoryNavSource(ALL, '2613', null, AIRWAYS, PROCEDURES.procedures);
}

/** What the database above is made of, for a test that needs the same and more (transfer.ts, beside this file). */
export function fixtureParts(): { records: WaypointRecord[]; airways: AirwaySegment[] } {
  return { records: [...ALL], airways: [...AIRWAYS] };
}

/**
 * Three stored flight plans, by number: the example from KDAL to KHPN as
 * plan 6, and two short ones. For the pictures of the user manual and for tests.
 */
export function fixturePlans(): Map<number, PlanWaypoint[]> {
  return new Map([
    [6, [KDAL, ...ROUTE_TO_KHPN, KHPN].map(planWaypoint)],
    [2, [KDAL, TRM_USA, KSNA].map(planWaypoint)],
    [4, [KSNA, TRM_USA, KDAL].map(planWaypoint)],
  ]);
}

/**
 * The same database, saying of itself what real data says: where it is from
 * and when it runs out. The dates are those of cycle 2613, which is in force
 * at the moment the test units are switched on.
 */
export function fixtureNavDated(): MemoryNavSource {
  return new MemoryNavSource(
    ALL,
    '2613',
    {
      source: 'FAA CIFP',
      cycle: '2613',
      coverage: 'US',
      effective: '2026-12-24',
      expires: '2027-01-21',
    },
    AIRWAYS,
    PROCEDURES.procedures,
  );
}
