/**
 * The glass (packages/glass): frames, drawing on them, bitmap fonts, and the
 * packing of pixels for sending.
 *
 * Every drawing call is held against a small picture written out here by hand, and the packing against bytes
 * worked out on paper; nothing expected is taken from the code under test.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { cellBits, frameToText, glyphCellBits, readCell } from '../../src/core/mfd/glass/dump.ts';
import { drawGlyph, drawText, glyphFromRows, makeFont, parseFace } from '../../src/core/mfd/glass/font.ts';
import { checkPalette, FrameBuffer, sameFrame } from '../../src/core/mfd/glass/frame.ts';
import { bitsFor, packedLength, packPixels, unpackPixels } from '../../src/core/mfd/glass/pack.ts';

const GREEN = ['#000000', '#00d109'];
const FOUR = ['#000000', '#00d109', '#ffb000', '#ffffff'];

/** A picture written as rows, without the indentation of the test it stands in. */
const picture = (text: string): string => text.split('\n').map((line) => line.trim()).filter((line) => line !== '').join('\n');

// --------------------------------------------------------------------- frames

test('a new frame is unlit, and a pixel is set and read by its place', () => {
  const frame = new FrameBuffer(6, 4, GREEN);
  assert.equal(frame.pixels.length, 24);
  assert.equal(frame.brightness, 1);
  assert.equal(frameToText(frame), picture(`
    ......
    ......
    ......
    ......`));
  frame.set(1, 2, 1);
  frame.set(5, 0, 1);
  assert.equal(frame.get(1, 2), 1);
  assert.equal(frame.pixels[2 * 6 + 1], 1, 'row by row from the top left');
  assert.equal(frameToText(frame), picture(`
    .....#
    ......
    .#....
    ......`));
});

test('what falls outside a frame is not drawn and reads as unlit', () => {
  const frame = new FrameBuffer(6, 4, GREEN);
  for (const [x, y] of [[-1, 0], [0, -1], [6, 0], [0, 4], [100, 100]] as const) {
    frame.set(x, y, 1);
    assert.equal(frame.get(x, y), 0);
  }
  // A pixel beyond the right edge must not turn up at the start of the next row.
  assert.equal(frame.pixels.every((pixel) => pixel === 0), true);
});

test('a rectangle is filled where it is asked for, and cut off at the edges', () => {
  const frame = new FrameBuffer(6, 4, FOUR);
  frame.fillRect(1, 1, 3, 2, 1);
  assert.equal(frameToText(frame), picture(`
    ......
    .###..
    .###..
    ......`));
  frame.fillRect(-2, -1, 4, 3, 2); // two columns and two rows of it are inside
  frame.fillRect(4, 2, 10, 10, 3); // and of this one the bottom right corner
  assert.equal(frameToText(frame), picture(`
    22....
    22##..
    .###33
    ....33`));
  const before = frameToText(frame);
  frame.fillRect(2, 2, 0, 3, 1);
  frame.fillRect(2, 2, 3, 0, 1);
  frame.fillRect(2, 2, -3, 2, 1);
  frame.fillRect(9, 9, 2, 2, 1);
  frame.fillRect(-9, -9, 2, 2, 1);
  assert.equal(frameToText(frame), before, 'a rectangle of no size, or wholly outside, draws nothing');
});

test('lines run along the grid from their starting point', () => {
  const frame = new FrameBuffer(6, 4, GREEN);
  frame.hLine(1, 3, 4, 1);
  frame.vLine(5, 0, 3, 1);
  frame.hLine(4, 0, 9, 1); // runs off the right edge
  frame.vLine(0, 2, 9, 1); // and this one off the bottom
  assert.equal(frameToText(frame), picture(`
    ....##
    .....#
    #....#
    #####.`));
});

test('clearing sets every pixel, to the unlit colour unless another is given', () => {
  const frame = new FrameBuffer(3, 2, FOUR);
  frame.fillRect(0, 0, 3, 2, 3);
  frame.clear();
  assert.equal(frameToText(frame), '...\n...');
  frame.clear(2);
  assert.equal(frameToText(frame), '222\n222');
});

test('a snapshot is the frame as it stood, whatever is drawn afterwards', () => {
  const frame = new FrameBuffer(3, 2, GREEN, 0.5);
  frame.set(0, 0, 1);
  const kept = frame.snapshot();
  frame.set(2, 1, 1);
  frame.brightness = 1;
  assert.equal(frameToText(kept), '#..\n...');
  assert.equal(kept.brightness, 0.5);
  assert.equal(frameToText(frame), '#..\n..#');
});

test('two frames are the same only if size, colours, brightness and every pixel agree', () => {
  const make = (): FrameBuffer => {
    const frame = new FrameBuffer(4, 3, GREEN);
    frame.fillRect(1, 1, 2, 1, 1);
    return frame;
  };
  assert.equal(sameFrame(make(), make()), true);
  assert.equal(sameFrame(make(), make().snapshot()), true);

  const pixel = make();
  pixel.set(3, 2, 1);
  assert.equal(sameFrame(make(), pixel), false);
  const dim = make();
  dim.brightness = 0.8;
  assert.equal(sameFrame(make(), dim), false);
  const colours = new FrameBuffer(4, 3, ['#000000', '#00d10a']);
  colours.fillRect(1, 1, 2, 1, 1);
  assert.equal(sameFrame(make(), colours), false);
  const shape = new FrameBuffer(3, 4, GREEN); // as many pixels, laid out otherwise
  assert.equal(sameFrame(new FrameBuffer(4, 3, GREEN), shape), false);
});

test('a frame cannot be made without a size and a palette that make sense', () => {
  for (const [width, height] of [[0, 4], [4, 0], [-1, 4], [2.5, 4], [4097, 4], [4, Number.NaN]] as const) {
    assert.throws(() => new FrameBuffer(width, height, GREEN), RangeError, `${width} by ${height}`);
  }
  assert.throws(() => new FrameBuffer(4, 4, []), RangeError);
  assert.throws(() => new FrameBuffer(4, 4, ['green']), RangeError);
  assert.doesNotThrow(() => new FrameBuffer(4096, 1, GREEN));
});

test('a palette from outside is taken only as a list of 1 to 256 colours written #rrggbb', () => {
  assert.deepEqual(checkPalette(['#000000', '#00D109']), ['#000000', '#00D109']);
  assert.equal(checkPalette(new Array(256).fill('#123456'))?.length, 256);
  for (const bad of [[], new Array(257).fill('#123456'), ['#fff'], ['red'], ['#12345g'], ['#1234567'], [0x00d109], 'x', null, { 0: '#000000', length: 1 }]) {
    assert.equal(checkPalette(bad), null, JSON.stringify(bad)?.slice(0, 60));
  }
});

// ------------------------------------------------------------------ the dump

test('a frame is written out as text: a mark for each colour, a region if one is asked for', () => {
  const frame = new FrameBuffer(5, 3, new Array(12).fill('#000000'));
  frame.pixels.set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0, 0, 1]);
  assert.equal(frameToText(frame), '.#234\n56789\nab..#');
  assert.equal(frameToText(frame, { x: 1, y: 1, width: 3, height: 2 }), '678\nb..');
  assert.equal(frameToText(frame, { x: 3, y: 2, width: 4, height: 2 }), '.#..\n....', 'what lies outside the frame reads as unlit');
});

test('the lit pixels of a cell are read as one number a row, the leftmost pixel in the lowest bit', () => {
  const frame = new FrameBuffer(8, 4, FOUR);
  // Rows of the cell at (2, 1), three wide: #.#, .#3 and, at the frame's bottom edge, ##.
  frame.set(2, 1, 1);
  frame.set(4, 1, 1);
  frame.set(3, 2, 1);
  frame.set(4, 2, 3);
  frame.set(2, 3, 1);
  frame.set(3, 3, 1);
  assert.deepEqual(cellBits(frame, 2, 1, 3, 3), [0b101, 0b110, 0b011]);
  assert.deepEqual(cellBits(frame, 2, 1, 3, 3, (colour) => colour === 3), [0, 0b100, 0], 'which colours count as lit can be said');
  assert.deepEqual(cellBits(frame, 6, 2, 3, 3), [0, 0, 0], 'a cell that hangs over the edge reads its outside as unlit');
});

// ---------------------------------------------------------------------- fonts

const FACE = `
;; A face of three glyphs, in a cell 5 wide and 6 high.
A
.#.
#.#
###
#.#

U+00B0 at 0,0
##
##

;; a remark between two blocks

W advance 7
#...#
#.#.#
.#.#.
`;

test('a face is read from its text: the character, its rows, where it sits and how far it advances', () => {
  const face = parseFace(FACE, 5, { x: 1, y: 2 });
  assert.deepEqual([...face.keys()], ['A', '°', 'W']);

  const a = face.get('A');
  assert.deepEqual(a, { rows: [0b010, 0b101, 0b111, 0b101], width: 3, height: 4, x: 1, y: 2, advance: 5 });
  const degree = face.get('°');
  assert.deepEqual([degree?.x, degree?.y, degree?.width, degree?.height, degree?.advance], [0, 0, 2, 2, 5], 'placed where its own line says');
  assert.deepEqual(face.get('W')?.rows, [0b10001, 0b10101, 0b01010]);
  assert.equal(face.get('W')?.advance, 7, 'wider than the cell, as its own line says');
  assert.equal(face.get('W')?.x, 1);
});

test('a glyph may be named by itself even when the name is a mark of the notation', () => {
  const face = parseFace('#\n#.#\n.#.\n\n;\n.#\n#.\n\n.\n#\n', 5, { x: 0, y: 0 });
  assert.deepEqual([...face.keys()], ['#', ';', '.']);
  assert.deepEqual(face.get('#')?.rows, [0b101, 0b010]);
  assert.deepEqual(face.get(';')?.rows, [0b10, 0b01]);
  assert.deepEqual(face.get('.')?.rows, [0b1]);
});

test('a face that cannot be right is refused, with the reason', () => {
  assert.throws(() => parseFace('A\n#\n\nA\n##\n', 5, { x: 0, y: 0 }), /two glyphs for "A"/);
  assert.throws(() => parseFace('AB\n#\n', 5, { x: 0, y: 0 }), /names no character/);
  assert.throws(() => parseFace('A at 1\n#\n', 5, { x: 0, y: 0 }), /names no character/);
  assert.throws(() => parseFace(`A\n${'#'.repeat(32)}\n`, 5, { x: 0, y: 0 }), RangeError);
  const first = parseFace('A\n#\n', 5, { x: 0, y: 0 });
  const second = parseFace('A\n##\n', 5, { x: 0, y: 0 });
  assert.throws(() => makeFont('TWICE', 5, 6, [first, second]), /two glyphs for "A"/);
});

test('rows written as text become bits, the leftmost pixel in the lowest bit', () => {
  const glyph = glyphFromRows(['#..', '.##', '', '###'], 2, 3, 9);
  assert.deepEqual(glyph, { rows: [0b001, 0b110, 0, 0b111], width: 3, height: 4, x: 2, y: 3, advance: 9 });
});

test('a glyph is drawn in its place in the cell, over what is there, and only its lit pixels', () => {
  const font = makeFont('TEST', 5, 6, [parseFace(FACE, 5, { x: 1, y: 2 })]);
  assert.deepEqual(font.characters, ['A', '°', 'W']);
  assert.deepEqual([font.name, font.cellWidth, font.cellHeight], ['TEST', 5, 6]);
  assert.equal(font.glyph('B'), undefined);

  const frame = new FrameBuffer(12, 7, FOUR);
  frame.fillRect(0, 3, 12, 1, 2); // something already on the glass
  const a = font.glyph('A');
  assert.ok(a);
  drawGlyph(frame, a, 1, 0, 1); // the cell's corner at (1, 0): the picture's corner at (2, 2)
  assert.equal(frameToText(frame), picture(`
    ............
    ............
    ...#........
    22#2#2222222
    ..###.......
    ..#.#.......
    ............`));
});

test('text is drawn cell by cell, and says where the next character would start', () => {
  const font = makeFont('TEST', 5, 6, [parseFace(FACE, 5, { x: 1, y: 2 })]);
  const frame = new FrameBuffer(24, 6, GREEN);
  // A takes a cell of 5, W advances 7, the degree sign sits in its cell's top left corner.
  assert.equal(drawText(frame, font, 'AW°A', 0, 0, 1), 5 + 7 + 5 + 5);
  assert.equal(frameToText(frame), picture(`
    ............##..........
    ............##..........
    ..#...#...#........#....
    .#.#..#.#.#.......#.#...
    .###...#.#........###...
    .#.#..............#.#...`));
});

test('a character the font does not have takes a cell, and shows the stand-in if one is given', () => {
  const font = makeFont('TEST', 5, 6, [parseFace(FACE, 5, { x: 1, y: 2 })]);
  const blank = new FrameBuffer(15, 6, GREEN);
  assert.equal(drawText(blank, font, 'A?A', 0, 0, 1), 15);
  assert.equal(frameToText(blank, { x: 5, y: 0, width: 5, height: 6 }), picture(`
    .....
    .....
    .....
    .....
    .....
    .....`));
  const marked = new FrameBuffer(15, 6, GREEN);
  const box = glyphFromRows(['###', '#.#', '###'], 1, 2, 5);
  assert.equal(drawText(marked, font, 'A?A', 0, 0, 1, box), 15);
  assert.equal(frameToText(marked, { x: 5, y: 0, width: 5, height: 6 }), picture(`
    .....
    .....
    .###.
    .#.#.
    .###.
    .....`));
});

test('a glyph is laid into a cell as the cell of a frame is read, so the two can be compared', () => {
  const face = parseFace(FACE, 5, { x: 1, y: 2 });
  const a = face.get('A');
  assert.ok(a);
  // In a cell 5 by 6 at (1, 2): two empty rows, then the four rows moved one pixel right.
  assert.deepEqual(glyphCellBits(a, 5, 6), [0, 0, 0b00100, 0b01010, 0b01110, 0b01010]);
  // A glyph that hangs out of its cell on the left or below keeps only what is inside.
  assert.deepEqual(glyphCellBits(glyphFromRows(['###', '#.#', '##.'], -1, 4, 5), 5, 6), [0, 0, 0, 0, 0b00011, 0b00010]);
});

test('the character in a cell of a frame is read back from the font, plain or inverse', () => {
  const font = makeFont('TEST', 5, 6, [parseFace(FACE, 5, { x: 1, y: 2 })]);
  const frame = new FrameBuffer(20, 6, GREEN);
  drawText(frame, font, 'A°', 0, 0, 1);
  assert.equal(readCell(frame, font, 0, 0), 'A');
  assert.equal(readCell(frame, font, 5, 0), '°');
  assert.equal(readCell(frame, font, 10, 0), ' ', 'a cell with nothing lit is a blank');
  assert.equal(readCell(frame, font, 1, 0), null, 'a cell that shows none of the font\'s pictures has no character');

  // Inverse video: the cell is lit and the character is not.
  frame.fillRect(15, 0, 5, 6, 1);
  const a = font.glyph('A');
  assert.ok(a);
  drawGlyph(frame, a, 15, 0, 0);
  assert.equal(readCell(frame, font, 15, 0, true), 'A');
  assert.equal(readCell(frame, font, 15, 0), null, 'read as plain, an inverse cell is no character of the font');
  assert.equal(readCell(frame, font, 10, 0, true), null, 'and a dark cell is not an inverse blank');
});

test('a glyph wider than a cell is not what a cell is read as', () => {
  const font = makeFont('TEST', 5, 6, [parseFace(FACE, 5, { x: 1, y: 2 })]);
  const frame = new FrameBuffer(10, 6, GREEN);
  drawText(frame, font, 'W', 0, 0, 1);
  assert.equal(readCell(frame, font, 0, 0), null);
});

// -------------------------------------------------------------------- packing

test('a palette takes the fewest of 1, 2, 4 or 8 bits a pixel that hold all its colours', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 16, 17, 256].map(bitsFor), [1, 1, 2, 2, 4, 4, 8, 8]);
});

test('each row of a packed picture starts on a byte', () => {
  assert.equal(packedLength(8, 1, 1), 1);
  assert.equal(packedLength(9, 1, 1), 2);
  assert.equal(packedLength(5, 3, 2), 6); // 10 bits a row: 2 bytes, three times
  assert.equal(packedLength(3, 2, 4), 4);
  assert.equal(packedLength(7, 2, 8), 14);
  // A screen of 207 by 91: 207 pixels are 26 bytes.
  assert.equal(packedLength(207, 91, 1), 2366);
});

test('pixels are packed row by row, the first pixel in the highest bits', () => {
  // One bit a pixel, ten wide: 1011 0001 | 10.. .... and 0000 0000 | 01.. ....
  const one = Uint8Array.from([1, 0, 1, 1, 0, 0, 0, 1, 1, 0, /* row 2 */ 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual([...packPixels(one, 10, 2, 1)], [0xb1, 0x80, 0x00, 0x40]);
  // Two bits a pixel, five wide: 00 01 10 11 | 01 .. .. ..
  assert.deepEqual([...packPixels(Uint8Array.from([0, 1, 2, 3, 1]), 5, 1, 2)], [0x1b, 0x40]);
  // Four bits a pixel, three wide: 1010 0101 | 1111 ....
  assert.deepEqual([...packPixels(Uint8Array.from([0xa, 0x5, 0xf]), 3, 1, 4)], [0xa5, 0xf0]);
  // Eight bits a pixel: as they are.
  assert.deepEqual([...packPixels(Uint8Array.from([0, 255, 7, 128]), 2, 2, 8)], [0, 255, 7, 128]);
});

test('an index too large for its bits loses its high bits and does not spill into its neighbours', () => {
  assert.deepEqual([...packPixels(Uint8Array.from([0, 3, 0, 2, 0, 0, 0, 0]), 8, 1, 1)], [0b01000000]);
  assert.deepEqual([...packPixels(Uint8Array.from([0, 7, 0, 0]), 4, 1, 2)], [0b00110000]);
});

test('unpacking gives back what was packed, at every depth and at widths that do not fill a byte', () => {
  for (const bits of [1, 2, 4, 8] as const) {
    for (const [width, height] of [[1, 1], [7, 3], [8, 2], [9, 2], [13, 5], [207, 91]] as const) {
      const pixels = new Uint8Array(width * height);
      for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 7 + (i >> 3) * 5) % (1 << bits);
      const packed = packPixels(pixels, width, height, bits);
      assert.equal(packed.length, packedLength(width, height, bits));
      assert.deepEqual(unpackPixels(packed, width, height, bits), pixels, `${bits} bits, ${width} by ${height}`);
    }
  }
});

test('bytes that are not the right number for the size are not unpacked', () => {
  const packed = packPixels(new Uint8Array(20), 10, 2, 1);
  assert.equal(unpackPixels(packed, 10, 3, 1), null);
  assert.equal(unpackPixels(packed, 20, 2, 1), null);
  assert.equal(unpackPixels(packed, 10, 2, 2), null);
  assert.equal(unpackPixels(packed.subarray(0, 3), 10, 2, 1), null);
  assert.ok(unpackPixels(packed, 16, 2, 1), 'four bytes are also two rows of sixteen');
});
