/**
 * The boundary of an airspace as places along it: for the box it lies in, and for
 * a map that draws it. The importer in the host makes the box of every shape with
 * this, and a map draws the same line, so that what is drawn and what is searched
 * for are one thing.
 *
 * Pure: no Node, no browser.
 */

import { advance, bearingTrue } from '../../geo/course.ts';
import type { Position } from '../../geo/position.ts';
import { distanceNm } from '../../geo/position.ts';
import type { NavBoundaryPoint } from './navdata.ts';

function isPosition(position: Position): boolean {
  return Number.isFinite(position.lat) && Number.isFinite(position.lon) && Math.abs(position.lat) <= 90 && Math.abs(position.lon) <= 180;
}

/** How far apart the points are that an arc or a long line is walked in, to find the box it lies in. */
const ARC_STEP_DEGREES = 2;
const LINE_STEP_NM = 10;

/**
 * The points a boundary passes through, closely enough spaced to find the box of
 * latitudes and longitudes it lies in: every corner, and points along each arc
 * and each long line between them. Empty for a boundary that is not one: an arc
 * without a centre, a line without an end.
 */
export function boundaryTrace(points: readonly NavBoundaryPoint[]): Position[] {
  const trace: Position[] = [];
  for (let index = 0; index < points.length; index++) {
    const point = points[index] as NavBoundaryPoint;
    if (point.via === 'C') {
      if (point.arcCenter === null || point.arcRadius === null || !(point.arcRadius > 0)) return [];
      for (let bearing = 0; bearing < 360; bearing += ARC_STEP_DEGREES) trace.push(advance(point.arcCenter, bearing, point.arcRadius));
      continue;
    }
    const next = (points[(index + 1) % points.length] as NavBoundaryPoint).position;
    if (point.position === null || next === null) return [];
    trace.push(point.position);
    if (point.via === 'G') {
      // A great circle between two places on one parallel bows towards the pole.
      const length = distanceNm(point.position, next);
      const course = bearingTrue(point.position, next);
      for (let along = LINE_STEP_NM; along < length; along += LINE_STEP_NM) trace.push(advance(point.position, course, along));
    } else if (point.via === 'R' || point.via === 'L') {
      if (point.arcCenter === null) return [];
      const from = bearingTrue(point.arcCenter, point.position);
      const to = bearingTrue(point.arcCenter, next);
      // The radius is the end point's, as the units that draw the arc take it.
      const radius = distanceNm(point.arcCenter, next);
      const sweep = point.via === 'R' ? (to - from + 360) % 360 : (from - to + 360) % 360;
      const whole = sweep === 0 && distanceNm(point.position, next) < 1e-6 ? 360 : sweep;
      for (let turned = ARC_STEP_DEGREES; turned < whole; turned += ARC_STEP_DEGREES) {
        trace.push(advance(point.arcCenter, point.via === 'R' ? from + turned : from - turned, radius));
      }
    }
  }
  return trace;
}

/** The box a boundary lies in, or null for a boundary that is not one. `west` is the smallest longitude and `east` the largest, also across the date line. */
export function boundaryBox(points: readonly NavBoundaryPoint[]): { north: number; south: number; west: number; east: number } | null {
  const trace = boundaryTrace(points);
  if (trace.length === 0 || trace.some((at) => !isPosition(at))) return null;
  return {
    north: Math.max(...trace.map((at) => at.lat)),
    south: Math.min(...trace.map((at) => at.lat)),
    west: Math.min(...trace.map((at) => at.lon)),
    east: Math.max(...trace.map((at) => at.lon)),
  };
}
