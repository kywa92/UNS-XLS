/**
 * The large digits of the terrain page: fifteen pixels high, for the thousands of an
 * altitude. Drawn for this project.
 *
 * Pure: no Node, no browser.
 */

import type { Glyph } from '../glass/font.ts';
import { drawGlyph, glyphFromRows } from '../glass/font.ts';
import type { FrameBuffer } from '../glass/frame.ts';

/** Written side by side, a blank between two. */
const SHEET = `
.#####. ...##.. .#####. .#####. .....## ####### .#####. ####### .#####. .#####.
####### ..###.. ####### ####### ....### ####### ####### ####### ####### #######
##...## .####.. ##...## ##...## ....### ##..... ##...## .....## ##...## ##...##
##...## ...##.. .....## .....## ...#### ##..... ##..... .....## ##...## ##...##
##...## ...##.. .....## .....## ...#.## ##..... ##..... ....##. ##...## ##...##
##...## ...##.. .....## .....## ..##.## ##..... ##..... ....##. ##...## ##...##
##...## ...##.. ....##. ..####. ..#..## ######. ######. ...##.. .#####. #######
##...## ...##.. ...##.. ..####. .##..## ####### ####### ...##.. ####### .######
##...## ...##.. ..##... .....## .#...## .....## ##...## ...##.. ##...## .....##
##...## ...##.. .##.... .....## ####### .....## ##...## ..##... ##...## .....##
##...## ...##.. ##..... .....## ####### .....## ##...## ..##... ##...## .....##
##...## ...##.. ##..... .....## .....## .....## ##...## ..##... ##...## .....##
##...## ...##.. ##..... ##...## .....## ##...## ##...## .##.... ##...## ##...##
####### ..####. ####### ####### .....## ####### ####### .##.... ####### #######
.#####. ..####. ####### .#####. .....## .#####. .#####. .##.... .#####. .#####.`;

const rows = SHEET.trim().split('\n').map((line) => line.split(' '));
const DIGITS: readonly Glyph[] = Array.from({ length: 10 }, (_each, digit) => glyphFromRows(rows.map((row) => row[digit] as string), 0, 0, 9));

/** Draw digits that end at a column. The column where they begin is given back. */
export function drawBigNumber(frame: FrameBuffer, digits: string, right: number, y: number, colour: number): number {
  let x = right + 2 - 9 * digits.length;
  const start = x;
  for (const digit of digits) {
    drawGlyph(frame, DIGITS[Number(digit)] as Glyph, x, y, colour);
    x += 9;
  }
  return start;
}
