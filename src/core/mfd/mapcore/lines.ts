/**
 * Lines on a map: a line over the earth as the pieces of it that are on the screen.
 *
 * A line is given as places close enough together that the way between two of
 * them is straight on the screen; `greatCircle` puts such places along a long
 * one. What comes out is cut to a rectangle, so that nothing is drawn, dashed or
 * measured that is not seen, and in pieces, because a boundary can leave the
 * screen and come back.
 *
 * Pure: no Node, no browser.
 */

import { advance, bearingTrue } from '../../geo/course.ts';
import type { Position } from '../../geo/position.ts';
import { distanceNm } from '../../geo/position.ts';
import type { Projection, ScreenPoint } from './projection.ts';

/** A rectangle of the screen: its first column and row, and its last. */
export interface Window {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export const isInside = ({ left, top, right, bottom }: Window, [x, y]: ScreenPoint): boolean => x >= left && x <= right && y >= top && y <= bottom;

/** The great circle from one place to another, as places no further than `stepNm` apart, both ends among them. */
export function greatCircle(from: Position, to: Position, stepNm: number): Position[] {
  const length = distanceNm(from, to);
  const places = [from];
  const steps = Math.ceil(length / stepNm);
  // From the middle of the way on it is the same line; the course is taken anew at each step, so that it stays on it.
  for (let i = 1; i < steps; i++) {
    const last = places[places.length - 1] as Position;
    places.push(advance(last, bearingTrue(last, to), length / steps));
  }
  places.push(to);
  return places;
}

/** The part of a straight line inside a window, or null (the rule of Liang and Barsky). */
export function clipSegment([x0, y0]: ScreenPoint, [x1, y1]: ScreenPoint, { left, top, right, bottom }: Window): [ScreenPoint, ScreenPoint] | null {
  const dx = x1 - x0;
  const dy = y1 - y0;
  let from = 0;
  let to = 1;
  for (const [step, room] of [[-dx, x0 - left], [dx, right - x0], [-dy, y0 - top], [dy, bottom - y0]] as const) {
    if (step === 0) {
      if (room < 0) return null;
      continue;
    }
    const at = room / step;
    if (step < 0) from = Math.max(from, at);
    else to = Math.min(to, at);
  }
  if (from > to) return null;
  return [from === 0 ? [x0, y0] : [x0 + dx * from, y0 + dy * from], to === 1 ? [x1, y1] : [x0 + dx * to, y0 + dy * to]];
}

/** The pieces of a line of screen points that are inside a window. A closed line goes on from its last point to its first. */
export function clipLine(points: readonly ScreenPoint[], closed: boolean, window: Window): ScreenPoint[][] {
  const pieces: ScreenPoint[][] = [];
  let piece: ScreenPoint[] | null = null;
  const count = closed ? points.length : points.length - 1;
  for (let i = 0; i < count; i++) {
    const from = points[i] as ScreenPoint;
    const to = points[(i + 1) % points.length] as ScreenPoint;
    const part = clipSegment(from, to, window);
    if (part === null) {
      piece = null;
      continue;
    }
    // A piece that is still open ends at this stretch's own start: the stretch before it was not cut there.
    if (piece === null) {
      piece = [part[0]];
      pieces.push(piece);
    }
    piece.push(part[1]);
    if (part[1][0] !== to[0] || part[1][1] !== to[1]) piece = null;
  }
  return pieces;
}

/** A line over the earth as pieces on the screen. */
export function projectLine(projection: Projection, places: readonly Position[], closed: boolean, window: Window): ScreenPoint[][] {
  return clipLine(places.map((place) => projection.toScreen(place)), closed, window);
}

/** How far a point is from a line of points, in pixels. */
export function distanceToLine([x, y]: ScreenPoint, line: readonly ScreenPoint[]): number {
  let nearest = Infinity;
  for (let i = 0; i + 1 < line.length; i++) {
    const [ax, ay] = line[i] as ScreenPoint;
    const [bx, by] = line[i + 1] as ScreenPoint;
    const length = (bx - ax) ** 2 + (by - ay) ** 2;
    const along = length === 0 ? 0 : Math.min(1, Math.max(0, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / length));
    nearest = Math.min(nearest, Math.hypot(x - ax - along * (bx - ax), y - ay - along * (by - ay)));
  }
  return nearest;
}
