/**
 * From places on the earth to pixels on a map, and back.
 *
 * The projection is azimuthal equidistant about the map's centre: every place
 * stands in its true direction from the centre and at its true distance, so a
 * range ring drawn as a circle is true at every range up to the map display's 2000
 * miles. The earth is a sphere, as in packages/geo.
 *
 * Pixels are given as fractions: whoever draws rounds them.
 *
 * Pure: no Node, no browser.
 */

import type { Position } from '../../geo/position.ts';
import { EARTH_RADIUS_NM } from '../../geo/position.ts';

/** A place on the screen, in pixels from its top left corner; not a whole number as a rule. */
export type ScreenPoint = readonly [x: number, y: number];

export interface MapView {
  /** The place the map is drawn round. */
  centre: Position;
  /** Where that place stands on the screen. */
  origin: ScreenPoint;
  /** Which way is up, in degrees from true north. */
  up: number;
  pixelsPerNm: number;
}

const RAD = Math.PI / 180;

export class Projection {
  readonly view: MapView;
  private readonly sinLat: number;
  private readonly cosLat: number;
  private readonly sinUp: number;
  private readonly cosUp: number;
  private readonly scale: number;

  constructor(view: MapView) {
    this.view = view;
    this.sinLat = Math.sin(view.centre.lat * RAD);
    this.cosLat = Math.cos(view.centre.lat * RAD);
    this.sinUp = Math.sin(view.up * RAD);
    this.cosUp = Math.cos(view.up * RAD);
    this.scale = view.pixelsPerNm * EARTH_RADIUS_NM;
  }

  /** Where a place stands on the screen, however far outside it. */
  toScreen(place: Position): ScreenPoint {
    const lat = place.lat * RAD;
    const lon = (place.lon - this.view.centre.lon) * RAD;
    const cos = Math.cos(lat);
    // East and north of the centre, on a sphere of radius one, and how much of the way round it is.
    const east = cos * Math.sin(lon);
    const north = this.cosLat * Math.sin(lat) - this.sinLat * cos * Math.cos(lon);
    const along = this.sinLat * Math.sin(lat) + this.cosLat * cos * Math.cos(lon);
    const across = Math.hypot(east, north);
    const factor = across < 1e-12 ? (along > 0 ? 1 : 0) : Math.atan2(across, along) / across;
    const e = east * factor * this.scale;
    const n = north * factor * this.scale;
    return [this.view.origin[0] + e * this.cosUp - n * this.sinUp, this.view.origin[1] - e * this.sinUp - n * this.cosUp];
  }

  /** The place that stands at a point of the screen. */
  toPlace([x, y]: ScreenPoint): Position {
    const right = x - this.view.origin[0];
    const ahead = this.view.origin[1] - y;
    const e = right * this.cosUp + ahead * this.sinUp;
    const n = ahead * this.cosUp - right * this.sinUp;
    const distance = Math.hypot(e, n);
    if (distance < 1e-9) return { ...this.view.centre };
    const angle = distance / this.scale;
    const sin = Math.sin(angle);
    const cos = Math.cos(angle);
    const lat = Math.asin(Math.min(1, Math.max(-1, cos * this.sinLat + (n / distance) * sin * this.cosLat)));
    const lon = Math.atan2((e / distance) * sin, this.cosLat * cos - (n / distance) * sin * this.sinLat);
    const degrees = this.view.centre.lon + lon / RAD;
    return { lat: lat / RAD, lon: ((((degrees + 180) % 360) + 360) % 360) - 180 };
  }

  /** How far the furthest corner of a screen of this size is from the map's centre: how far to look for what is on it. */
  reachNm(width: number, height: number): number {
    const [x, y] = this.view.origin;
    return Math.hypot(Math.max(x, width - x), Math.max(y, height - y)) / this.view.pixelsPerNm;
  }
}
