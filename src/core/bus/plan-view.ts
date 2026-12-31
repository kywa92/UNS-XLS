/**
 * The flight plan seen from above: what a map would draw of the GPS data line,
 * worked out from the line alone (bus/gps-data.ts).
 *
 * This is for the page that shows what is on the line (src/renderer/mapdata.ts).
 * It is no map: there is no coast, no airport and no airspace on it. It is here
 * so that somebody can see whether the line says the right thing, beside the
 * simulator's own map if need be, before there is a gauge that listens to it.
 *
 * The picture is flat and the earth is not. It is drawn as the aircraft would
 * see it from its own place: every point is in its true direction and at its true
 * distance from the middle (the azimuthal equidistant projection), so a ring
 * round the middle is a ring on the earth. A leg is a great circle, and drawn as one,
 * unless the line says how it goes (way.ts).
 *
 * Pure.
 */

import { advance, bearingTrue } from '../geo/course.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';
import type { GpsData } from './gps-data.ts';
import type { WayPiece } from './way.ts';
import { isPattern, wayLines } from './way.ts';

/** How far the view reaches from its middle, in nautical miles: the map display's own ranges. */
export const VIEW_RANGES_NM = [1, 2.5, 5, 10, 20, 40, 80, 160, 320, 500, 1000, 2000] as const;

/** A point of the view in nautical miles from its middle: to the right, and down, as a screen counts. */
export type ViewPoint = [x: number, y: number];

/**
 * What a line is.
 *   active   the leg being flown
 *   leg      another leg of the flight plan
 *   missed   a leg of the missed approach
 *   hold     the holding pattern at a waypoint that is not being flown
 *   turn     from the aircraft to where its turn onto a leg flown direct is reckoned to end
 */
export type ViewLineKind = 'active' | 'leg' | 'missed' | 'hold' | 'turn';

export interface PlanView {
  lines: Array<{ kind: ViewLineKind; points: ViewPoint[] }>;
  waypoints: Array<{ ident: string; at: ViewPoint; active: boolean }>;
}

/** Two places nearer to each other than this are one, in nautical miles. */
const SAME_PLACE_NM = 0.01;
/** A leg is drawn in pieces of this length, in nautical miles, and in no more than so many. */
const PIECE_NM = 60;
const MOST_PIECES = 48;

/** A place as the view has it, for a view from `middle` with the direction `upTrue` at the top. */
export function viewPoint(middle: Position, upTrue: number, place: Position): ViewPoint {
  const distance = distanceNm(middle, place);
  if (distance < 1e-9) return [0, 0];
  const angle = ((bearingTrue(middle, place) - upTrue) * Math.PI) / 180;
  return [distance * Math.sin(angle), -distance * Math.cos(angle)];
}

/** The great circle from one place to another, as a line of the view. */
function curve(middle: Position, upTrue: number, from: Position, to: Position): ViewPoint[] {
  const length = distanceNm(from, to);
  const pieces = Math.min(MOST_PIECES, Math.max(1, Math.ceil(length / PIECE_NM)));
  const course = bearingTrue(from, to);
  const points: ViewPoint[] = [viewPoint(middle, upTrue, from)];
  for (let piece = 1; piece < pieces; piece++) points.push(viewPoint(middle, upTrue, advance(from, course, (length * piece) / pieces)));
  points.push(viewPoint(middle, upTrue, to));
  return points;
}

/** A way that is no straight leg, or one that is, as one line of the view. */
function along(middle: Position, upTrue: number, from: Position, to: Position, way: readonly WayPiece[] | undefined): ViewPoint[] {
  if (way === undefined) return curve(middle, upTrue, from, to);
  const points = wayLines(from, way).flatMap((line) => (line.length === 2 ? curve(middle, upTrue, line[0] as Position, line[1] as Position) : line.map((place) => viewPoint(middle, upTrue, place))));
  // Each piece begins where the one before it ended: that place is there once.
  return points.filter(([x, y], index) => index === 0 || x !== points[index - 1]?.[0] || y !== points[index - 1]?.[1]);
}

/** The flight plan as seen from `middle`, with the direction `upTrue` (degrees true) at the top. */
export function planView(data: GpsData, middle: Position, upTrue: number): PlanView {
  const lines: PlanView['lines'] = [];
  const { leg, route } = data;
  const active = leg === null ? undefined : route[leg.toIndex];
  let missed = false;
  route.forEach((from, index) => {
    const to = route[index + 1];
    if (to === undefined || from.then === 'end') return;
    if (from.then === 'gap') {
      missed = false;
      return;
    }
    if (from.then === 'missed') missed = true;
    // The leg being flown is drawn once, as that.
    if (leg !== null && to === active && distanceNm(from.position, leg.start) < SAME_PLACE_NM) return;
    lines.push({ kind: missed ? 'missed' : 'leg', points: along(middle, upTrue, from.position, to.position, from.way) });
  });
  // The pattern that the aircraft is in is drawn as what is being flown.
  const inPattern = leg !== null && isPattern(leg.way) && active?.hold !== undefined && distanceNm(leg.start, active.position) < SAME_PLACE_NM;
  for (const waypoint of route) {
    if (waypoint.hold !== undefined && !(inPattern && waypoint === active)) lines.push({ kind: 'hold', points: along(middle, upTrue, waypoint.position, waypoint.position, waypoint.hold) });
  }
  if (leg !== null && active !== undefined) {
    if (leg.joining && data.position !== null) lines.push({ kind: 'turn', points: curve(middle, upTrue, data.position, leg.start) });
    // Last, so that it lies on top of the others.
    lines.push({ kind: 'active', points: along(middle, upTrue, leg.start, active.position, leg.way) });
  }
  return { lines, waypoints: route.map((waypoint) => ({ ident: waypoint.ident, at: viewPoint(middle, upTrue, waypoint.position), active: waypoint === active })) };
}

/**
 * The smallest range at which the waypoint being flown to is on the view; without one, the smallest at which any
 * waypoint is. The largest there is where that is not enough.
 */
export function rangeToFit(data: GpsData, middle: Position): number {
  const active = data.leg === null ? undefined : data.route[data.leg.toIndex];
  const wanted = active !== undefined ? [active] : data.route;
  if (wanted.length === 0) return 10;
  const nearest = Math.min(...wanted.map(({ position }) => distanceNm(middle, position)));
  return VIEW_RANGES_NM.find((range) => range >= nearest) ?? 2000;
}
