/**
 * A place that an airway or a leg names, found again as the record the unit
 * keeps of it.
 *
 * Airways and procedures name their places by identifier, with where the data
 * has them (`PlaceRef`, routes.ts). A flight plan keeps whole records, as
 * looking an identifier up gives them. The two are brought together by name,
 * kind and place.
 */

import { distanceNm } from '../geo/position.ts';
import type { PlaceRef } from './routes.ts';
import type { NavSource, WaypointRecord } from './types.ts';

/**
 * A waypoint of a flight plan and a place the data names are the same place
 * when they have one name and are no further apart than this, in nautical
 * miles. A plan keeps its waypoints by value, so the same fix may have been
 * taken from the data of an earlier cycle, a little way off.
 */
export const SAME_PLACE_NM = 1;

/**
 * The record of a place, as looking its identifier up gives it: of that kind,
 * and where the data has the place. Null if the data gives the place no
 * position, or if the database does not hold it.
 */
export function placeRecord(nav: NavSource, place: PlaceRef): WaypointRecord | null {
  const at = place.position;
  if (at === null) return null;
  return nav.find(place.ident, at).find((found) => found.kind === place.kind && distanceNm(found.position, at) <= SAME_PLACE_NM) ?? null;
}

/** The runway thresholds of an airport, in the order the data lists them. None if the database has no such airport. */
export function airportRunways(nav: NavSource, airport: string): WaypointRecord[] {
  const record = nav.find(airport, null).find((found) => found.kind === 'airport');
  return (record?.continuation ?? []).filter((child) => child.kind === 'runway');
}
