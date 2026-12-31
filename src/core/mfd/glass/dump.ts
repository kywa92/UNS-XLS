/**
 * Frames as text, for tests and for a person looking at a failure.
 *
 * A test compares a frame with a small picture written into the test.
 *
 * Pure: no Node, no browser.
 */

import type { BitmapFont, Glyph } from './font.ts';
import type { Frame } from './frame.ts';

/** The frame as rows of characters: `.` for colour 0, `#` for colour 1, then 2 to 9 and a to z. */
export function frameToText(frame: Frame, region?: { x: number; y: number; width: number; height: number }): string {
  const x0 = region?.x ?? 0;
  const y0 = region?.y ?? 0;
  const width = region?.width ?? frame.width;
  const height = region?.height ?? frame.height;
  const marks = '.#23456789abcdefghijklmnopqrstuvwxyz';
  const rows: string[] = [];
  for (let y = y0; y < y0 + height; y++) {
    let row = '';
    for (let x = x0; x < x0 + width; x++) {
      const inside = x >= 0 && y >= 0 && x < frame.width && y < frame.height;
      const colour = inside ? (frame.pixels[y * frame.width + x] ?? 0) : 0;
      row += marks[colour] ?? '?';
    }
    rows.push(row);
  }
  return rows.join('\n');
}

/**
 * The lit pixels of a cell as one number for each row, bit 0 at the left: the form in
 * which a glyph holds its picture, so that a cell of a frame can be compared with a font.
 */
export function cellBits(frame: Frame, x: number, y: number, width: number, height: number, lit: (colour: number) => boolean = (colour) => colour !== 0): number[] {
  const rows: number[] = [];
  for (let row = 0; row < height; row++) {
    let bits = 0;
    for (let column = 0; column < width; column++) {
      const px = x + column;
      const py = y + row;
      if (px < 0 || py < 0 || px >= frame.width || py >= frame.height) continue;
      if (lit(frame.pixels[py * frame.width + px] ?? 0)) bits |= 1 << column;
    }
    rows.push(bits);
  }
  return rows;
}

/** A glyph's picture laid into a cell of the font's size, as cellBits gives a cell of a frame. */
export function glyphCellBits(glyph: Glyph, cellWidth: number, cellHeight: number): number[] {
  const rows = new Array<number>(cellHeight).fill(0);
  const mask = cellWidth >= 31 ? 0x7fffffff : (1 << cellWidth) - 1;
  for (let row = 0; row < glyph.height; row++) {
    const at = glyph.y + row;
    if (at < 0 || at >= cellHeight) continue;
    const bits = glyph.rows[row] ?? 0;
    rows[at] = (glyph.x >= 0 ? bits << glyph.x : bits >>> -glyph.x) & mask;
  }
  return rows;
}

/**
 * Which character of a font a cell of a frame shows, or null when it shows none of
 * them. A cell with every pixel unlit reads as a blank. With `inverse`, lit and unlit
 * change places first, as in a cell shown in inverse video.
 *
 * Only glyphs that fit one cell are looked for. Where two characters have the same
 * picture, the first of them in the font's own order is the answer.
 */
export function readCell(frame: Frame, font: BitmapFont, x: number, y: number, inverse: boolean = false): string | null {
  const mask = (1 << font.cellWidth) - 1;
  const cell = cellBits(frame, x, y, font.cellWidth, font.cellHeight).map((bits) => (inverse ? ~bits & mask : bits));
  if (cell.every((bits) => bits === 0)) return ' ';
  for (const character of font.characters) {
    const glyph = font.glyph(character);
    if (glyph === undefined || glyph.advance !== font.cellWidth || glyph.x < 0 || glyph.x + glyph.width > font.cellWidth) continue;
    const picture = glyphCellBits(glyph, font.cellWidth, font.cellHeight);
    if (picture.every((bits, row) => bits === cell[row])) return character;
  }
  return null;
}
