/**
 * A flight plan for the tests of the leg being flown: KSNA, MUSEL, HEMET, TRM
 * and on to KDTW, with CORLA, a waypoint off the plan.
 *
 * MUSEL is 13.1 nautical miles from KSNA on a track of 186 degrees, by a
 * variation of 13 degrees east at KSNA. The other places are near enough to the
 * real ones to be told apart, and are not navigation data.
 */

import type { PlanWaypoint } from '../../src/core/fpl/plans.ts';
import { planWaypoint } from '../../src/core/fpl/plans.ts';
import { advance } from '../../src/core/geo/course.ts';
import type { WaypointRecord } from '../../src/core/navdb/types.ts';
import { MemoryNavSource } from '../../src/core/navdb/types.ts';
import { dm, fixtureParts, KSNA, TRM_USA } from './nav.ts';

/** KSNA with 13 degrees of easterly variation. */
export const KSNA_13E: WaypointRecord = { ...KSNA, variation: 13 };

function fix(ident: string, lat: number, lon: number): WaypointRecord {
  return { ident, kind: 'fix', region: 'USA', position: { lat, lon } };
}

/** 13.1 NM from KSNA on 186 degrees magnetic, which is 199 true there. */
export const MUSEL: WaypointRecord = { ident: 'MUSEL', kind: 'fix', region: 'USA', position: advance(KSNA.position, 199, 13.1) };
export const HEMET: WaypointRecord = fix('HEMET', dm(33, 44), dm(-117, 1));
export const CORLA: WaypointRecord = fix('CORLA', dm(33, 38.3), dm(-116, 16.7));
export const EED: WaypointRecord = { ident: 'EED', kind: 'vor', region: 'USA', position: { lat: dm(34, 46), lon: dm(-114, 28) }, frequency: 115.2, variation: 13 };
export const TBC: WaypointRecord = { ident: 'TBC', kind: 'vor', region: 'USA', position: { lat: dm(36, 7), lon: dm(-111, 16) }, frequency: 113.5, variation: 12 };
export const KDTW: WaypointRecord = { ident: 'KDTW', kind: 'airport', region: 'USA', position: { lat: dm(42, 13), lon: dm(-83, 21) }, variation: -6 };

/** The plan from KSNA to KDTW. */
export const ROUTE_TO_KDTW: readonly WaypointRecord[] = [KSNA_13E, MUSEL, HEMET, TRM_USA, EED, TBC, KDTW];

export function toKdtw(): PlanWaypoint[] {
  return ROUTE_TO_KDTW.map(planWaypoint);
}

/** The small database of nav.ts with these places as well, and with a variation at KSNA. */
export function legsNav(): MemoryNavSource {
  const { records, airways } = fixtureParts();
  return new MemoryNavSource([...records.filter((record) => record.ident !== 'KSNA'), KSNA_13E, MUSEL, HEMET, CORLA, EED, TBC, KDTW], '2613', null, airways);
}
