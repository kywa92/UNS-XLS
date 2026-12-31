/**
 * The unit's data line as the map display hears it: what the unit says of the flight
 * (core/bus/gps-data.ts) in the words of the map display's own line (bus/gps-line.ts).
 *
 * Three things differ. The map display's line gives directions from magnetic north as well as from
 * true. It has no track for an aircraft that hardly moves, because a track of two knots points
 * anywhere. And its flight plan was a row of waypoints with a leg between each two: here a
 * waypoint can say that none leads on from it, that the leg goes another way than straight,
 * and that a holding pattern is flown there.
 */

import type { GpsData, RouteWaypoint } from '../bus/gps-data.ts';
import { wrap360 } from '../geo/course.ts';
import type { GpsLineMessage, LineWaypoint } from './bus/gps-line.ts';

/** Below this ground speed a track says nothing. */
export const TRACK_FROM_KT = 2;

function waypoints(route: readonly RouteWaypoint[]): LineWaypoint[] {
  return route.map(({ ident, position, then, way, hold }) => ({
    ident,
    position,
    ...(then === 'gap' || then === 'missed' ? { endsHere: true } : {}),
    ...(way === undefined ? {} : { way }),
    ...(hold === undefined ? {} : { hold }),
  }));
}

export function toMapDisplay({ position, trackTrue, groundSpeedKt, variationEast, leg, route, review }: GpsData): GpsLineMessage {
  const magnetic = (degreesTrue: number | null): number | null => (degreesTrue === null ? null : wrap360(degreesTrue - (variationEast ?? 0)));
  const track = (groundSpeedKt ?? 0) >= TRACK_FROM_KT ? trackTrue : null;
  const to = leg === null ? undefined : route[leg.toIndex];
  return {
    position,
    groundSpeedKt,
    trackTrue: track,
    trackMag: magnetic(track),
    variationEast,
    mode: leg !== null && leg.from === null ? 'direct' : 'leg',
    active:
      leg === null || to === undefined || leg.distanceNm === null
        ? null
        : { ident: leg.to, position: to.position, distanceNm: leg.distanceNm, bearingMag: magnetic(leg.bearingTrue), desiredTrackMag: magnetic(leg.desiredTrackTrue), crossTrackNm: leg.crossTrackNm, from: leg.start, ...(leg.way === undefined ? {} : { way: leg.way }) },
    route: route.length === 0 ? null : { waypoints: waypoints(route), active: leg?.toIndex ?? null },
    review: review === null ? null : { active: review.active, waypoints: waypoints(review.route), centre: review.centre },
  };
}
