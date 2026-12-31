/**
 * The flight plan as the pages draw it, made from what came over the data line.
 *
 * Pure: no Node, no browser.
 */

import type { GpsLineMessage, LineReview } from '../bus/gps-line.ts';
import { advance } from '../../geo/course.ts';
import type { RouteOnMap } from './map.ts';

/**
 * The flight plan of a message as the map draws it, or null: the GPS sends none. The line to the
 * active waypoint begins at the waypoint before it. Flying direct, or to the first of the plan,
 * there is none before it, and the line begins abeam the aircraft on the desired track.
 */
export function planOf(message: GpsLineMessage | null): RouteOnMap | null {
  if (message === null || message.mode === 'obs' || message.position === null) return null;
  const { route, active, position } = message;
  // Without a plan there is still the way to a place flown direct to. In any other mode a waypoint by itself is no plan.
  if (route === null && message.mode !== 'direct') return null;
  if (active === null) return route === null ? null : { route, active: null };
  const index = route?.active ?? null;
  const before = message.mode === 'leg' && index !== null && index > 0 ? route?.waypoints[index - 1] : undefined;
  // A sender that says where the leg begins knows best.
  let from = active.from ?? before?.position;
  if (from === undefined) {
    const { desiredTrackMag, crossTrackNm } = active;
    from = desiredTrackMag === null || crossTrackNm === null ? position : advance(position, desiredTrackMag + (message.variationEast ?? 0) - 90, crossTrackNm);
  }
  return { route, active: { ident: active.ident, position: active.position, from, ...(active.way === undefined ? {} : { way: active.way }) } };
}

/**
 * What a PLAN view shows beside the active plan, and the place it is centred on: the waypoint
 * the pilot has stepped to on the flight management system. A plan that is not the active one is
 * drawn as such. Null for the centre: there is no waypoint, and the view stays round the aircraft.
 */
export function reviewOf(message: GpsLineMessage | null): { other: LineReview | null; centre: { ident: string; position: { lat: number; lon: number } } | null } {
  const review = message?.review ?? null;
  const centre = review === null || review.centre === null ? undefined : review.waypoints[review.centre];
  return { other: review === null || review.active ? null : review, centre: centre === undefined ? null : { ident: centre.ident, position: centre.position } };
}
