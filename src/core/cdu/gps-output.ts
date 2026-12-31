/**
 * The unit's end of the GPS data line: what it knows, in the words of
 * bus/gps-data.ts.
 *
 * Everything here is said elsewhere in the unit too, on the NAVIGATION pages,
 * on ACTIVE FPL and to the steering, and it is taken from the same places. So
 * a map cannot show a leg that the unit does not fly, or a distance that DIS
 * does not show.
 */

import type { AfterWaypoint, GpsData, GpsLeg, RouteWaypoint } from '../bus/gps-data.ts';
import type { WayPiece } from '../bus/way.ts';
import { piecesOf } from '../bus/way.ts';
import { planLegs } from '../fpl/legs.ts';
import type { PlanWaypoint } from '../fpl/plans.ts';
import { wayTo } from '../fpl/shapes.ts';
import { advance } from '../geo/course.ts';
import type { Path } from '../geo/path.ts';
import { endCourse, pathLengthNm, pathState, trackPath } from '../geo/path.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';
import { drawnHold } from '../guidance/holding.ts';
import { drawnTurn } from '../guidance/procedure-turn.ts';
import type { LegTracker } from '../guidance/tracker.ts';
import { variationEast } from '../sim/types.ts';
import type { SystemState } from './system.ts';

/** Rounded to so many decimals: a message a second is not to be a page long. The sixth decimal of a degree is a hand's breadth. */
function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  // Adding nought makes a negative nought an ordinary one.
  return Math.round(value * factor) / factor + 0;
}

function rounded(value: number | null | undefined, decimals: number): number | null {
  return value === null || value === undefined ? null : round(value, decimals);
}

/** A direction stays below 360 when it is rounded. */
function direction(degrees: number | null | undefined): number | null {
  const value = rounded(degrees, 2);
  return value === 360 ? 0 : value;
}

function place({ lat, lon }: Position): Position {
  return { lat: round(lat, 6), lon: round(lon, 6) };
}

function pieces(paths: readonly Path[]): WayPiece[] {
  return piecesOf(paths).map(({ to, arc }) => (arc === undefined ? { to: place(to) } : { to: place(to), arc: { center: place(arc.center), turn: arc.turn } }));
}

/** A course that leads to a waypoint and is not the straight way to it: up to it at 45 degrees, and then along it. */
function interceptOf(from: Position, course: Path): Path[] {
  const state = pathState(course, from);
  const off = Math.abs(state.crossTrackNm ?? 0);
  const along = pathLengthNm(course);
  if (off < 0.1 || off >= along) return [trackPath(from, course.end)];
  const meet = advance(course.start, state.courseTrue ?? 0, off);
  return [trackPath(from, meet), trackPath(meet, course.end)];
}

/** How the leg from one waypoint of a plan to the next goes, where it is no straight line. `tasKt`: how fast the aircraft flies, for what depends on it. */
function wayBetween(before: PlanWaypoint, waypoint: PlanWaypoint, tasKt: number | null): Path[] | null {
  if (before.procedureTurn !== undefined) return drawnTurn(before.position, before.procedureTurn, waypoint.position, tasKt);
  if (waypoint.arc !== undefined) return [wayTo(before, waypoint)];
  return waypoint.courseTrue === undefined ? null : interceptOf(before.position, wayTo(before, waypoint));
}

function routeOf(waypoints: readonly PlanWaypoint[], tasKt: number | null): RouteWaypoint[] {
  const legs = planLegs(waypoints);
  return waypoints.map((waypoint, index) => {
    const { ident, kind, position, fence, hold } = waypoint;
    const next = legs[index + 1];
    const onto = waypoints[index + 1];
    // Where both begin at one waypoint, it is the discontinuity that the pilot has to close first.
    const then: AfterWaypoint = next === undefined ? 'end' : next.path !== 'IF' ? 'leg' : fence === true ? 'gap' : 'missed';
    const way = then === 'leg' && onto !== undefined ? wayBetween(waypoint, onto, tasKt) : null;
    return { ident, kind, position: place(position), then, ...(way === null ? {} : { way: pieces(way) }), ...(hold === undefined ? {} : { hold: pieces(ringOf(drawnHold(position, hold, tasKt))) }) };
  });
}

/** A pattern as a ring from its waypoint round to it again. It is given from where its inbound leg begins. */
function ringOf([inbound, ...rest]: Path[]): Path[] {
  return inbound === undefined ? rest : [...rest, inbound];
}

/** A course that is flown away from its waypoint is drawn this many times as far beyond it as the aircraft is, and for so many nautical miles at the least. */
const BEYOND_REACH = 1.5;
const BEYOND_NM = 30;

/**
 * How the leg being flown goes, where it is no straight line to its waypoint: as the aircraft flies it, in the wind of the moment.
 * A course that the pilot has typed is flown beyond its waypoint too, if the aircraft is there.
 */
function flownWay(tracker: LegTracker, position: Position | null): Path[] | null {
  const { leg, holding, turning } = tracker;
  if (leg === null) return null;
  if (holding !== null) return ringOf(holding.ways());
  if (turning !== null) return turning.ways();
  if (leg.typed !== null && position !== null && pathState(leg.path, position).alongToGoNm < 0) {
    const beyond = Math.max(BEYOND_NM, BEYOND_REACH * distanceNm(position, leg.to.position));
    return [leg.path, trackPath(leg.to.position, advance(leg.to.position, endCourse(leg.path) ?? 0, beyond))];
  }
  return leg.path.kind === 'arc' ? [leg.path] : null;
}

/** What the unit sends now. A unit that is not switched on sends nothing, and is not asked. */
export function gpsData(system: SystemState): GpsData {
  const { tracker } = system;
  // Null unless the link is live: a position from before it was lost is where the aircraft was.
  const { ownship } = system.sim;
  const position = ownship === null ? null : system.position;
  const { leg } = tracker;
  const state = leg === null || position === null ? null : tracker.state(position);
  const way = flownWay(tracker, position);
  const flown: GpsLeg | null =
    leg === null
      ? null
      : {
          from: leg.from?.ident ?? null,
          // A course to a waypoint begins abeam the waypoint before it, and a pattern at its own.
          start: place(tracker.holding !== null ? leg.to.position : way === null ? leg.path.start : leg.start),
          to: leg.to.ident,
          toIndex: leg.toIndex,
          joining: leg.joining,
          ...(way === null ? {} : { way: pieces(way) }),
          desiredTrackTrue: direction(state?.courseTrue),
          crossTrackNm: rounded(state?.crossTrackNm, 3),
          bearingTrue: direction(state?.bearingTrue),
          distanceNm: rounded(state?.distanceNm, 3),
        };
  const tasKt = system.steering.air?.tasKt ?? null;
  return {
    position: position === null ? null : place(position),
    trackTrue: direction(ownship?.trackTrue),
    groundSpeedKt: rounded(ownship?.groundSpeedKt, 1),
    variationEast: ownship === null ? null : rounded(variationEast(ownship), 2),
    leg: flown,
    route: routeOf(system.plans.waypoints('active'), tasKt),
    review: system.stepper.review((plan) => routeOf(system.plans.waypoints(plan), tasKt)),
  };
}
