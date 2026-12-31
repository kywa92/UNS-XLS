/**
 * The grid a navigation database files its places by, so that what is near a
 * position can be found without looking at every place there is.
 *
 * The earth is cut into squares of one degree of latitude by one degree of
 * longitude, numbered row by row from the south pole and, within a row, from
 * the date line eastwards: 180 rows of 360 squares. A place is in the square
 * that its position falls into (`gridCell`), and the database keeps that
 * number with the place.
 *
 * `cellsWithin` gives the squares to look in for everything within a distance
 * of a position. It gives too many rather than too few: every place within
 * the distance is in one of them, and so are places that are farther away,
 * which whoever asks has to tell apart by the distance itself.
 */

import type { Position } from '../geo/position.ts';
import { EARTH_RADIUS_NM } from '../geo/position.ts';

const ROWS = 180;
const COLUMNS = 360;

/** The one-degree square a position lies in, numbered from the south pole and the date line. */
export function gridCell(position: Position): number {
  const row = Math.min(ROWS - 1, Math.max(0, Math.floor(position.lat) + 90));
  const column = Math.min(COLUMNS - 1, Math.max(0, Math.floor(position.lon) + 180));
  return row * COLUMNS + column;
}

/** A run of squares that follow one another in a row: the first and the last, both counted in. */
export type CellRun = [first: number, last: number];

/**
 * The squares that hold every place within `nm` nautical miles of a position, as runs of
 * numbers, one or two to a row: two where the circle reaches across the date line.
 */
export function cellsWithin(position: Position, nm: number): CellRun[] {
  const toRadians = Math.PI / 180;
  // A hair more than the distance, so that arithmetic at the last digit cannot leave a square out.
  const reach = (Math.max(0, nm) / EARTH_RADIUS_NM) / toRadians + 1e-6;
  const south = position.lat - reach;
  const north = position.lat + reach;
  const firstRow = Math.max(0, Math.floor(south) + 90);
  const lastRow = Math.min(ROWS - 1, Math.floor(north) + 90);

  // How far east and west the circle reaches. Where it has a pole inside it, that is every meridian.
  // Elsewhere it is widest where a meridian touches it: no more than a quarter of the way round on each side.
  let columns: Array<[number, number]> = [[0, COLUMNS - 1]];
  if (south > -90 && north < 90) {
    const sine = Math.sin(reach * toRadians) / Math.cos(position.lat * toRadians);
    const span = Math.asin(Math.min(1, sine)) / toRadians + 1e-6;
    const west = Math.floor(position.lon - span) + 180;
    const east = Math.floor(position.lon + span) + 180;
    // Across the date line the run is in two parts, one at each end of the row.
    if (west < 0) columns = [[0, east], [west + COLUMNS, COLUMNS - 1]];
    else if (east > COLUMNS - 1) columns = [[0, east - COLUMNS], [west, COLUMNS - 1]];
    else columns = [[west, east]];
  }

  const runs: CellRun[] = [];
  for (let row = firstRow; row <= lastRow; row++) {
    for (const [first, last] of columns) runs.push([row * COLUMNS + first, row * COLUMNS + last]);
  }
  return runs;
}
