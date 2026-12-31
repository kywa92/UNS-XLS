/**
 * Angles, courses and movement over a spherical earth.
 *
 * Bearings and tracks are in degrees clockwise from north. Distances are in
 * nautical miles. A sphere is within about 0.3 % of the simulators' earth,
 * which is an ellipsoid. That is ample for where an aircraft is against a leg
 * (`pathOffset`), for the built-in flight model and for the wind arrows; the
 * distances the unit shows are off by as much, which is a mile in three
 * hundred. The ellipsoid is still to come.
 */

import type { Position } from './position.ts';
import { EARTH_RADIUS_NM } from './position.ts';

const RAD = Math.PI / 180;

/** An angle brought into 0 (included) to 360 (not included). */
export function wrap360(degrees: number): number {
  const wrapped = degrees % 360;
  // Adding zero turns the -0 that a negative multiple of 360 leaves into a plain 0.
  const positive = wrapped < 0 ? wrapped + 360 : wrapped + 0;
  // An angle a hair below zero has no neighbour below 360 to land on: the sum rounds up to 360 itself.
  return positive >= 360 ? 0 : positive;
}

/**
 * The turn from one direction to another, the short way round: positive to the
 * right (clockwise), from -180 (not included) to 180 (included).
 */
export function turnAngle(from: number, to: number): number {
  const difference = wrap360(to - from);
  return difference > 180 ? difference - 360 : difference;
}

/** The initial great-circle bearing from one position to another, degrees true. */
export function bearingTrue(from: Position, to: Position): number {
  const lat1 = from.lat * RAD;
  const lat2 = to.lat * RAD;
  const dLon = (to.lon - from.lon) * RAD;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return wrap360(Math.atan2(y, x) / RAD);
}

/** Where a great circle leads: the position a distance away along an initial track. */
export function advance(from: Position, trackTrue: number, distanceNm: number): Position {
  const angular = distanceNm / EARTH_RADIUS_NM;
  const track = trackTrue * RAD;
  const lat1 = from.lat * RAD;
  const sinLat2 = Math.sin(lat1) * Math.cos(angular) + Math.cos(lat1) * Math.sin(angular) * Math.cos(track);
  const lat2 = Math.asin(Math.min(1, Math.max(-1, sinLat2)));
  const lon2 =
    from.lon * RAD +
    Math.atan2(Math.sin(track) * Math.sin(angular) * Math.cos(lat1), Math.cos(angular) - Math.sin(lat1) * Math.sin(lat2));
  let lon = lon2 / RAD;
  // Keep the longitude between -180 and 180 across the date line.
  lon = ((((lon + 180) % 360) + 360) % 360) - 180;
  return { lat: lat2 / RAD, lon };
}

type Vector = readonly [number, number, number];

function unitVector(position: Position): Vector {
  const lat = position.lat * RAD;
  const lon = position.lon * RAD;
  return [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
}

function cross(a: Vector, b: Vector): Vector {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function dot(a: Vector, b: Vector): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/** Where a position is, measured against the great circle that leads from one place to another. */
export interface PathOffset {
  /** Nautical miles from the start to the point of the path that the position is abeam of. Negative behind the start. */
  alongNm: number;
  /** Nautical miles to the side of the path: positive to the right of it, looking along it. */
  crossNm: number;
  /** The direction of the path at that point, degrees true. A great circle changes its direction as it goes. */
  courseTrue: number;
  /** The length of the path from its start to its end, nautical miles. */
  lengthNm: number;
}

/** Two places nearer to each other than this have no path between them to measure against: about two metres. */
const NO_PATH_NM = 0.001;

/**
 * A position measured against the great circle from `start` to `end`: how far along it, how far to
 * the side, and which way the path leads there. Null where the two are one place, or opposite ends
 * of the earth: no one path leads from the one to the other.
 */
export function pathOffset(start: Position, end: Position, position: Position): PathOffset | null {
  const a = unitVector(start);
  const b = unitVector(end);
  const across = cross(a, b);
  const size = Math.hypot(across[0], across[1], across[2]);
  if (size * EARTH_RADIUS_NM < NO_PATH_NM) return null;
  // The pole of the path: the point a quarter of the way round the earth to the left of it.
  const pole: Vector = [across[0] / size, across[1] / size, across[2] / size];
  const p = unitVector(position);
  const off = Math.min(1, Math.max(-1, dot(p, pole)));
  // The point of the path abeam the position. Straight above the pole there is none: every point of the path is as near.
  const reach = Math.sqrt(1 - off * off);
  const foot: Vector = reach < 1e-12 ? a : [(p[0] - off * pole[0]) / reach, (p[1] - off * pole[1]) / reach, (p[2] - off * pole[2]) / reach];
  const along = Math.atan2(dot(cross(a, foot), pole), dot(a, foot));
  // The way the path leads at that point, split into north and east there.
  const ahead = cross(pole, foot);
  const footLat = Math.asin(Math.min(1, Math.max(-1, foot[2])));
  const footLon = Math.atan2(foot[1], foot[0]);
  const north = ahead[0] * -Math.sin(footLat) * Math.cos(footLon) + ahead[1] * -Math.sin(footLat) * Math.sin(footLon) + ahead[2] * Math.cos(footLat);
  const east = ahead[0] * -Math.sin(footLon) + ahead[1] * Math.cos(footLon);
  // Adding zero makes a plain 0 of the -0 that a position on the path, or at its start, would give.
  return {
    alongNm: along * EARTH_RADIUS_NM + 0,
    crossNm: -Math.asin(off) * EARTH_RADIUS_NM + 0,
    courseTrue: wrap360(Math.atan2(east, north) / RAD),
    lengthNm: Math.atan2(size, dot(a, b)) * EARTH_RADIUS_NM,
  };
}

/**
 * How far ahead a great circle, begun from a position along a track, crosses the one that leads from `start` to
 * `end`, in nautical miles. Two great circles always cross, if not here then on the far side of the earth: whoever
 * asks says how far is too far. Null where `start` and `end` are one place, and where the two are one line.
 */
export function crossingAhead(from: Position, trackTrue: number, start: Position, end: Position): number | null {
  const across = cross(unitVector(start), unitVector(end));
  const size = Math.hypot(across[0], across[1], across[2]);
  if (size * EARTH_RADIUS_NM < NO_PATH_NM) return null;
  const at = unitVector(from);
  const [lat, lon, track] = [from.lat * RAD, from.lon * RAD, trackTrue * RAD];
  // The way ahead, along the surface: so much of north and so much of east.
  const ahead: Vector = [
    -Math.sin(lat) * Math.cos(lon) * Math.cos(track) - Math.sin(lon) * Math.sin(track),
    -Math.sin(lat) * Math.sin(lon) * Math.cos(track) + Math.cos(lon) * Math.sin(track),
    Math.cos(lat) * Math.cos(track),
  ];
  // How far each of the two lies above the plane of the other circle: nought where the way ahead comes through it.
  const [now, then] = [dot(across, at) / size, dot(across, ahead) / size];
  if (Math.hypot(now, then) < 1e-12) return null;
  const angle = Math.atan2(-now, then);
  return (angle <= 0 ? angle + Math.PI : angle) * EARTH_RADIUS_NM;
}

/**
 * A wind split along and across a direction of travel.
 * `head` is positive for a headwind and negative for a tailwind; `cross` is
 * positive for wind from the right and negative for wind from the left.
 */
export function windComponents(windFromTrue: number, windKt: number, alongTrue: number): { head: number; cross: number } {
  const angle = turnAngle(alongTrue, windFromTrue) * RAD;
  return { head: windKt * Math.cos(angle), cross: windKt * Math.sin(angle) };
}
