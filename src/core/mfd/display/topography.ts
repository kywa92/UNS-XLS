/**
 * The land under the map: the TOPO ON page's tints, water and borders, and the walk
 * over the screen that the terrain page uses too.
 *
 * The seven tints, their heights and the way each is drawn, most of them a checkerboard
 * of two colours of the palette, are for a card of the Americas.
 *
 * Pure: no Node, no browser.
 */

import type { MapLine } from '../../terrain/lines.ts';
import { bordersNear } from '../../terrain/lines.ts';
import type { Ground, TerrainSource } from '../../terrain/terrain.ts';
import { groundFeet, isWater, levelFor, NO_TERRAIN, TerrainReader } from '../../terrain/terrain.ts';
import type { FrameBuffer } from '../glass/frame.ts';
import type { Point } from '../glass/shapes.ts';
import { drawPolyline } from '../glass/shapes.ts';
import type { Window } from '../mapcore/lines.ts';
import { projectLine } from '../mapcore/lines.ts';
import type { Projection } from '../mapcore/projection.ts';
import { COLOUR } from './panel.ts';

/** A tint: the lower limit of its band in feet, and the two colours of its checkerboard. */
export const TINTS: ReadonlyArray<{ from: number; colours: readonly [number, number] }> = [
  { from: 13_000, colours: [COLOUR.black, COLOUR.dustyRed] },
  { from: 9000, colours: [COLOUR.olive, COLOUR.darkOlive] },
  { from: 5000, colours: [COLOUR.brown, COLOUR.yellow] },
  { from: 3000, colours: [COLOUR.lightGrey, COLOUR.olive] },
  { from: 2000, colours: [COLOUR.green, COLOUR.green] },
  { from: 1000, colours: [COLOUR.green, COLOUR.olive] },
  { from: Number.NEGATIVE_INFINITY, colours: [COLOUR.lightGrey, COLOUR.green] },
];

/** The place on the earth is worked out at every so many pixels, and between them it is taken to go evenly. */
const GRID = 8;

/** Go over the whole screen and ask what is at each pixel's place. `paint` gives the colour to put there, or -1 to leave it as it is. */
export function walkPlaces(frame: FrameBuffer, projection: Projection, paint: (lat: number, lon: number, x: number, y: number) => number): void {
  const { width, height, pixels } = frame;
  const columns = Math.ceil(width / GRID) + 1;
  const place = (row: number): Float64Array => {
    const line = new Float64Array(columns * 2);
    for (let column = 0; column < columns; column++) {
      const { lat, lon } = projection.toPlace([column * GRID + 0.5, row * GRID + 0.5]);
      line[column * 2] = lat;
      // Across the date line the longitudes go on, so that what lies between two of them does too.
      const before = column === 0 ? lon : (line[column * 2 - 1] as number);
      line[column * 2 + 1] = lon - before > 180 ? lon - 360 : lon - before < -180 ? lon + 360 : lon;
    }
    return line;
  };
  let above = place(0);
  for (let top = 0; top < height; top += GRID) {
    const below = place(top / GRID + 1);
    if ((below[1] as number) - (above[1] as number) > 180) for (let i = 1; i < below.length; i += 2) below[i] = (below[i] as number) - 360;
    else if ((below[1] as number) - (above[1] as number) < -180) for (let i = 1; i < below.length; i += 2) below[i] = (below[i] as number) + 360;
    for (let y = top; y < Math.min(height, top + GRID); y++) {
      const down = (y - top) / GRID;
      for (let column = 0; column + 1 < columns; column++) {
        const at = (index: number): number => (above[index] as number) + ((below[index] as number) - (above[index] as number)) * down;
        const i = column * 2;
        let [lat, lon] = [at(i), at(i + 1)];
        const [latStep, lonStep] = [(at(i + 2) - lat) / GRID, (at(i + 3) - lon) / GRID];
        for (let x = column * GRID; x < Math.min(width, (column + 1) * GRID); x++) {
          const colour = paint(lat, lon, x, y);
          if (colour >= 0) pixels[y * width + x] = colour;
          lat += latStep;
          lon += lonStep;
        }
      }
    }
    above = below;
  }
}

/** The same with what the ground is there. */
export function walkGround(frame: FrameBuffer, projection: Projection, source: TerrainSource, paint: (ground: Ground, x: number, y: number) => number): void {
  const reader = new TerrainReader(source, levelFor(1 / projection.view.pixelsPerNm));
  walkPlaces(frame, projection, (lat, lon, x, y) => paint(reader.at(lat, lon), x, y));
}

/** The colour of the land at a pixel. Where nothing is known of the height it is the lowest tint. */
export function tintAt(ground: Ground, x: number, y: number): number {
  if (ground !== NO_TERRAIN && isWater(ground)) return COLOUR.blue;
  const feet = ground === NO_TERRAIN ? 0 : groundFeet(ground);
  for (const { from, colours } of TINTS) if (feet >= from) return colours[(x + y) & 1] as number;
  return COLOUR.black;
}

/** The land with its borders, over the whole screen. */
export function drawTopography(frame: FrameBuffer, projection: Projection, source: TerrainSource, borders: readonly MapLine[], rangeNm: number, window: Window): void {
  walkGround(frame, projection, source, tintAt);
  drawBorders(frame, projection, borders, rangeNm, window, COLOUR.black);
}

export function drawBorders(frame: FrameBuffer, projection: Projection, borders: readonly MapLine[], rangeNm: number, window: Window, colour: number): void {
  const reach = projection.reachNm(frame.width, frame.height);
  for (const border of bordersNear(borders, projection.view.centre, reach, rangeNm)) {
    for (const piece of projectLine(projection, border, false, window)) drawPolyline(frame, piece as Point[], colour, { dash: [4, 3] });
  }
}
