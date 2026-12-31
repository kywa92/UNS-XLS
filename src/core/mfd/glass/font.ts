/**
 * Bitmap fonts: every glyph a small picture of lit and unlit pixels.
 *
 * The units' displays show text in character cells, so
 * a font here is a set of pictures in a cell of fixed size, drawn for this
 * project by hand. No font file is read from anywhere.
 *
 * A font is written as text that can be read and corrected by eye:
 *
 *     A
 *     ..###..
 *     .#...#.
 *     #######
 *
 *     U+203A at 0,3
 *     ....#....
 *
 * Each block is one glyph: a first line that names the character, then its rows,
 * `#` for a lit pixel and anything else for an unlit one. The first line is the
 * character itself, or `U+` and its code point in hexadecimal for one that is
 * awkward to type. After it may stand:
 *
 *     at X,Y       where the picture's top left corner goes in the cell, for a glyph
 *                  that is not at the face's usual place;
 *     advance N    how far the next character starts to the right, for a glyph that
 *                  is wider or narrower than the cell.
 *
 * Blank lines separate the blocks, and a line that starts with `;;` is a remark.
 *
 * Pure: no Node, no browser.
 */

import type { FrameBuffer } from './frame.ts';

export interface Glyph {
  /** The picture's rows, from the top: bit 0 is its leftmost pixel. */
  readonly rows: readonly number[];
  readonly width: number;
  readonly height: number;
  /** Where the picture's top left corner is in the cell. */
  readonly x: number;
  readonly y: number;
  /** How far the next character starts to the right, in pixels. */
  readonly advance: number;
}

export interface BitmapFont {
  readonly name: string;
  readonly cellWidth: number;
  readonly cellHeight: number;
  /** The glyph of a character, or undefined when the font has none. */
  glyph(character: string): Glyph | undefined;
  /** Every character the font has a glyph for. */
  readonly characters: readonly string[];
}

export interface FaceOptions {
  /** Where a glyph's picture goes in the cell unless its block says otherwise. */
  x: number;
  y: number;
}

/** A glyph from rows written as text. */
export function glyphFromRows(rows: readonly string[], x: number, y: number, advance: number): Glyph {
  let width = 0;
  for (const row of rows) width = Math.max(width, row.length);
  if (width > 31) throw new RangeError(`a glyph of ${width} pixels is wider than a glyph can be`);
  const bits = rows.map((row) => {
    let value = 0;
    for (let i = 0; i < row.length; i++) if (row[i] === '#') value |= 1 << i;
    return value;
  });
  return { rows: bits, width, height: rows.length, x, y, advance };
}

/**
 * Read the glyphs of one face from its text. A face is a group of glyphs with the same
 * usual place in the cell: the capitals, the small letters, the symbols.
 */
export function parseFace(text: string, cellWidth: number, options: FaceOptions): Map<string, Glyph> {
  const glyphs = new Map<string, Glyph>();
  const blocks = text.split(/\n[ \t]*\n/);
  for (const block of blocks) {
    const lines = block.split('\n').filter((line) => line.trim() !== '' && !line.trimStart().startsWith(';;'));
    const head = lines[0];
    if (head === undefined) continue;
    // The character itself may be a blank or a `#`, so the head is not trimmed on the left.
    const match = /^(U\+[0-9A-Fa-f]{4,6}|.)((?:\s+(?:at\s+-?\d+,-?\d+|advance\s+\d+))*)\s*$/u.exec(head);
    if (match === null) throw new SyntaxError(`a font block begins with a line that names no character: "${head}"`);
    const named = match[1] ?? '';
    const character = named.startsWith('U+') && named.length > 1 ? String.fromCodePoint(Number.parseInt(named.slice(2), 16)) : named;
    const rest = match[2] ?? '';
    const at = /at\s+(-?\d+),(-?\d+)/.exec(rest);
    const advance = /advance\s+(\d+)/.exec(rest);
    const rows = lines.slice(1).map((line) => line.trim());
    if (glyphs.has(character)) throw new SyntaxError(`the font has two glyphs for "${character}"`);
    glyphs.set(
      character,
      glyphFromRows(rows, at ? Number(at[1]) : options.x, at ? Number(at[2]) : options.y, advance ? Number(advance[1]) : cellWidth),
    );
  }
  return glyphs;
}

/** A font from the glyphs of its faces. A character that two faces both draw is an error. */
export function makeFont(name: string, cellWidth: number, cellHeight: number, faces: ReadonlyArray<ReadonlyMap<string, Glyph>>): BitmapFont {
  const glyphs = new Map<string, Glyph>();
  for (const face of faces) {
    for (const [character, glyph] of face) {
      if (glyphs.has(character)) throw new SyntaxError(`the font "${name}" has two glyphs for "${character}"`);
      glyphs.set(character, glyph);
    }
  }
  return {
    name,
    cellWidth,
    cellHeight,
    glyph: (character) => glyphs.get(character),
    characters: [...glyphs.keys()],
  };
}

/**
 * Draw one glyph with the cell's top left corner at (x, y): its lit pixels in `colour`,
 * the others left as they are.
 */
export function drawGlyph(frame: FrameBuffer, glyph: Glyph, x: number, y: number, colour: number): void {
  for (let row = 0; row < glyph.height; row++) {
    const bits = glyph.rows[row] ?? 0;
    if (bits === 0) continue;
    for (let column = 0; column < glyph.width; column++) {
      if ((bits & (1 << column)) !== 0) frame.set(x + glyph.x + column, y + glyph.y + row, colour);
    }
  }
}

/** How far text reaches from its first character's place to where the next would start. */
export function textWidth(font: BitmapFont, text: string, missing?: Glyph): number {
  let width = 0;
  for (const character of text) width += (font.glyph(character) ?? missing)?.advance ?? font.cellWidth;
  return width;
}

/**
 * Draw text from (x, y) to the right and return where the next character would start.
 * A character the font has no glyph for is drawn as `missing` if that is given, and
 * takes one cell.
 */
export function drawText(frame: FrameBuffer, font: BitmapFont, text: string, x: number, y: number, colour: number, missing?: Glyph): number {
  let pen = x;
  for (const character of text) {
    const glyph = font.glyph(character) ?? missing;
    if (glyph === undefined) {
      pen += font.cellWidth;
      continue;
    }
    drawGlyph(frame, glyph, pen, y, colour);
    pen += glyph.advance;
  }
  return pen;
}
