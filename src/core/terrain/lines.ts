/**
 * The borders of countries and states, for a map that shows the ground
 * (PROTOCOL.md, section 6.5). Coasts and lakes are not among them: they are where the
 * terrain's water begins (terrain.ts).
 *
 * Each border is there twice, once with every bend a map of forty miles can show and
 * once with those that are left at a thousand.
 *
 * Pure: no Node, no browser.
 */

import type { Position } from '../geo/position.ts';

export const MAP_LINES_FORMAT = 1;
/** Places in the file are whole numbers of this part of a degree: about 36 feet. */
export const LINE_UNITS_PER_DEGREE = 10_000;

/** A border as it stands in the file: latitude and longitude in turn, the first place whole and each other as its difference from the one before. */
export interface PackedLine {
  kind: 'country' | 'state';
  /** How far one has to look closely to need it: 0 for a border between countries, about 5 for the states of America, up to 11 for one between districts. */
  rank: number;
  fine: number[];
  coarse: number[];
}

export interface PackedLines {
  format: number;
  source: string;
  lines: PackedLine[];
}

export interface MapLine {
  kind: 'country' | 'state';
  rank: number;
  south: number;
  west: number;
  north: number;
  east: number;
  fine: Position[];
  coarse: Position[];
}

function places(packed: readonly number[]): Position[] {
  const line: Position[] = [];
  let [lat, lon] = [0, 0];
  for (let i = 0; i + 1 < packed.length; i += 2) {
    lat += packed[i] as number;
    lon += packed[i + 1] as number;
    line.push({ lat: lat / LINE_UNITS_PER_DEGREE, lon: lon / LINE_UNITS_PER_DEGREE });
  }
  return line;
}

/** The borders out of their file. Null for a text that is not one, or is of another version. */
export function readMapLines(text: string): MapLine[] | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const file = value as Partial<PackedLines> | null;
  if (typeof file !== 'object' || file === null || file.format !== MAP_LINES_FORMAT || !Array.isArray(file.lines)) return null;
  const numbers = (list: unknown): list is number[] => Array.isArray(list) && list.length >= 4 && list.every((each) => Number.isInteger(each));
  const found: MapLine[] = [];
  for (const line of file.lines) {
    if (typeof line !== 'object' || line === null || !numbers(line.fine) || !numbers(line.coarse) || !Number.isFinite(line.rank)) return null;
    const fine = places(line.fine);
    let [south, west, north, east] = [90, 180, -90, -180];
    for (const { lat, lon } of fine) {
      south = Math.min(south, lat);
      north = Math.max(north, lat);
      west = Math.min(west, lon);
      east = Math.max(east, lon);
    }
    found.push({ kind: line.kind === 'country' ? 'country' : 'state', rank: line.rank, south, west, north, east, fine, coarse: places(line.coarse) });
  }
  return found;
}

/** From this range on a map draws the coarse line. */
const COARSE_FROM_NM = 160;

/** The most a border's rank may be to be drawn at a range: on a map of a continent the states, on one of a county everything. */
function rankShown(rangeNm: number): number {
  return rangeNm >= 1000 ? 5 : rangeNm >= 500 ? 6.8 : rangeNm >= 160 ? 8 : 12;
}

/** The borders that come within `reachNm` of a place, each as the places a map of this range draws it through. */
export function bordersNear(lines: readonly MapLine[], centre: Position, reachNm: number, rangeNm: number): Position[][] {
  const up = reachNm / 60;
  const across = Math.abs(centre.lat) + up >= 89 ? 180 : up / Math.cos(((Math.abs(centre.lat) + up) * Math.PI) / 180);
  const most = rankShown(rangeNm);
  /** Smaller than this, in degrees, a border is a speck on a screen of so many miles. */
  const speck = rangeNm / 60 / 60;
  const found: Position[][] = [];
  for (const line of lines) {
    if (line.rank > most || (line.north - line.south < speck && line.east - line.west < speck)) continue;
    if (line.south > centre.lat + up || line.north < centre.lat - up) continue;
    const apart = Math.abs(((((line.west + line.east) / 2 - centre.lon + 540) % 360) + 360) % 360 - 180);
    if (apart > across + (line.east - line.west) / 2) continue;
    found.push(rangeNm >= COARSE_FROM_NM ? line.coarse : line.fine);
  }
  return found;
}
