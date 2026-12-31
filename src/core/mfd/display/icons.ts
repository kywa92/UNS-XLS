/**
 * The map display's symbols: what stands on the map for an airport or a navaid, the
 * aircraft, the pointer, the arrow cross and the knob of the labels, and the icons
 * of the column that says which functions there are.
 *
 * Drawn for this project.
 *
 * Pure: no Node, no browser.
 */

import type { Glyph } from '../glass/font.ts';
import { drawGlyph, glyphFromRows } from '../glass/font.ts';
import type { FrameBuffer } from '../glass/frame.ts';
import { drawArc, drawCircle, drawLine, fillCircle } from '../glass/shapes.ts';
import { COLOUR } from './panel.ts';

/** A symbol whose middle is at its own middle pixel. */
const centred = (rows: readonly string[]): Glyph => glyphFromRows(rows, -((rows[0]?.length ?? 1) >> 1), -(rows.length >> 1), 0);

/** A hexagon with a dot in it. */
export const VOR = centred(['..#####..', '.#.....#.', '.#.....#.', '#...#...#', '#..###..#', '#...#...#', '.#.....#.', '.#.....#.', '..#####..']);
/** The hexagon with a solid tab on three of its sides: the VOR measures distance too. */
export const VOR_DME = centred(['##.###.##', '###...###', '.#.....#.', '.#..#..#.', '.#.....#.', '..#...#..', '..#####..', '...###...', '...###...']);
/** A ring with a dot in it, in a circle of dots. */
export const NDB = centred(['..#.#.#..', '#.......#', '...###...', '#.#...#.#', '..#.#.#..', '#.#...#.#', '...###...', '#.......#', '..#.#.#..']);
export const INTERSECTION = centred(['...#...', '..###..', '.#####.', '#######']);
export const CITY = centred(['.#.', '###', '.#.']);
/** The other symbols of the set-up page's list, which stand there only so far. */
export const MAST = centred(['...#...', '...#...', '...#...', '...#...', '..#.#..', '.#...#.', '#.....#']);
export const BOLT = centred(['..#..', '.#...', '##...', '####.', '..##.', '..#..', '.#...', '..#..']);
export const DIAMOND = centred(['....#....', '...#.#...', '..#...#..', '.#.....#.', '#.......#', '.#.....#.', '..#...#..', '...#.#...', '....#....']);
const H = centred(['#.#', '#.#', '###', '#.#', '#.#']);

/** What an airport's symbol says of it. */
export type AirportSymbol = 'ifr' | 'hard' | 'soft';

/**
 * An airport: a disc nine pixels across with a bar along its longest runway, or a ring where the
 * runways are soft or nothing is known of them. `bar` is the runway's direction on the screen, in
 * degrees clockwise from the top, or null: the database has no runway for it.
 */
export function drawAirport(frame: FrameBuffer, x: number, y: number, symbol: AirportSymbol, bar: number | null, onLand: boolean = false): void {
  // On the tinted land every airport is black with a white edge, and its bar is light.
  const colour = onLand ? COLOUR.black : symbol === 'ifr' ? COLOUR.green : COLOUR.cyan;
  if (onLand) fillCircle(frame, x, y, 5, COLOUR.white);
  if (symbol === 'soft') drawCircle(frame, x, y, 4, colour);
  else fillCircle(frame, x, y, 4, colour);
  if (bar === null) return;
  const turn = (bar * Math.PI) / 180;
  const reach = symbol === 'soft' ? 3 : 4;
  const [dx, dy] = [Math.round(Math.sin(turn) * reach), Math.round(-Math.cos(turn) * reach)];
  drawLine(frame, x - dx, y - dy, x + dx, y + dy, symbol === 'soft' ? colour : onLand ? COLOUR.white : COLOUR.black);
}

export function drawHelipad(frame: FrameBuffer, x: number, y: number, colour: number): void {
  drawCircle(frame, x, y, 5, colour);
  drawGlyph(frame, H, x, y, colour);
}

export function drawReportingPoint(frame: FrameBuffer, x: number, y: number, colour: number): void {
  drawCircle(frame, x, y, 4, colour);
  frame.hLine(x - 4, y, 9, colour);
  frame.vLine(x, y - 4, 9, colour);
}

/** A waypoint of the flight plan: a white square nine pixels wide, empty inside. */
export function drawWaypoint(frame: FrameBuffer, x: number, y: number): void {
  frame.fillRect(x - 4, y - 4, 9, 9, COLOUR.black);
  frame.outlineRect(x - 4, y - 4, 9, 9, COLOUR.white);
}

/**
 * The aeroplane: 13 pixels across the wings and 12 long, its middle at the point. `turn` is the way
 * its nose points, in degrees clockwise from the top; straight up it is drawn pixel for pixel.
 */
export function drawAeroplane(frame: FrameBuffer, x: number, y: number, turn: number, colour: number): void {
  if (Math.abs(((turn + 540) % 360) - 180) < 1) {
    frame.vLine(x, y - 4, 12, colour);
    frame.fillRect(x - 1, y - 3, 3, 9, colour);
    frame.fillRect(x - 6, y - 1, 13, 2, colour);
    frame.fillRect(x - 3, y + 5, 7, 2, colour);
    return;
  }
  const sin = Math.sin((turn * Math.PI) / 180);
  const cos = Math.cos((turn * Math.PI) / 180);
  const stroke = (x0: number, y0: number, x1: number, y1: number, width: number): void => {
    drawLine(frame, x + x0 * cos - y0 * sin, y + x0 * sin + y0 * cos, x + x1 * cos - y1 * sin, y + x1 * sin + y1 * cos, colour, { width });
  };
  stroke(0, -5, 0, 7, 3);
  stroke(-7, 0, 7, 0, 2);
  stroke(-4, 6, 4, 6, 2);
}

const ARROW = ['#.......', '##......', '###.....', '####....', '#####...', '######..', '#######.', '####....', '#.##....', '..##....', '...##...'];
const POINTER: Glyph = glyphFromRows(ARROW, 0, 0, 0);

/** The pointer: an arrow with its tip at the point, black with a white edge. */
export function drawPointer(frame: FrameBuffer, x: number, y: number): void {
  for (const [dx, dy] of [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]] as const) drawGlyph(frame, POINTER, x + dx, y + dy, COLOUR.white);
  drawGlyph(frame, POINTER, x, y, COLOUR.black);
}

/** Four arrows from one middle: the joystick. */
export const ARROW_CROSS: Glyph = glyphFromRows([
  '......#......', '.....###.....', '....#.#.#....', '......#......', '..#...#...#..', '.#....#....#.', '#############',
  '.#....#....#.', '..#...#...#..', '......#......', '....#.#.#....', '.....###.....', '......#......',
], 0, 0, 13);

/** A knob on another, seen from the front, and that they turn. */
export function drawKnob(frame: FrameBuffer, x: number, y: number, colour: number): void {
  drawCircle(frame, x, y, 2, colour);
  drawCircle(frame, x, y, 4, colour);
  drawArc(frame, x, y, 6, 50, 130, colour);
}

/** The flight plan's icon, 15 by 15: a waypoint, the leg to it and the leg from it. In colour on cyan while the plan is drawn on this page. */
export function drawFlightPlanIcon(frame: FrameBuffer, x: number, y: number, shown: boolean): void {
  frame.fillRect(x, y, 15, 15, shown ? COLOUR.cyan : COLOUR.lightGrey);
  frame.fillRect(x + 6, y + 10, 2, 5, shown ? COLOUR.magenta : COLOUR.black);
  drawLine(frame, x + 10, y + 5, x + 14, y + 1, shown ? COLOUR.white : COLOUR.black, { width: 2 });
  frame.fillRect(x + 4, y + 5, 6, 6, COLOUR.black);
}
