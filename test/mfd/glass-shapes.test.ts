/**
 * The shapes of the glass (packages/glass/src/shapes.ts) and the clip.
 *
 * Each is held against a small picture written out by hand. Where a picture would be too large, against what makes the
 * shape what it is: every pixel of a circle within half a pixel of its radius,
 * an arc as the part of the circle between two directions, a polygon against
 * the question whether each pixel's middle is inside.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { frameToText } from '../../src/core/mfd/glass/dump.ts';
import { drawText, glyphFromRows, makeFont, textWidth } from '../../src/core/mfd/glass/font.ts';
import { FrameBuffer } from '../../src/core/mfd/glass/frame.ts';
import type { Point } from '../../src/core/mfd/glass/shapes.ts';
import { drawArc, drawCircle, drawLine, drawPolygon, drawPolyline, fillCircle, fillPolygon } from '../../src/core/mfd/glass/shapes.ts';

const TWO = ['#000000', '#ffffff'];
const picture = (text: string): string => text.split('\n').map((line) => line.trim()).filter((line) => line !== '').join('\n');
const drawn = (width: number, height: number, draw: (frame: FrameBuffer) => void): string => {
  const frame = new FrameBuffer(width, height, TWO);
  draw(frame);
  return frameToText(frame);
};
const lit = (frame: FrameBuffer): Array<[number, number]> => {
  const found: Array<[number, number]> = [];
  for (let y = 0; y < frame.height; y++) for (let x = 0; x < frame.width; x++) if (frame.get(x, y) !== 0) found.push([x, y]);
  return found;
};

test('a line lights both its ends and the pixel nearest to it in between', () => {
  assert.equal(drawn(7, 3, (frame) => drawLine(frame, 0, 0, 6, 2, 1)), picture(`
    ##.....
    ..###..
    .....##`));
  assert.equal(drawn(4, 4, (frame) => drawLine(frame, 3, 0, 0, 3, 1)), picture(`
    ...#
    ..#.
    .#..
    #...`));
  assert.equal(drawn(3, 3, (frame) => drawLine(frame, 1, 1, 1, 1, 1)), picture(`
    ...
    .#.
    ...`));
});

test('in every direction a line has one pixel in each step of its longer side, none further than half a pixel off', () => {
  for (let degrees = 0; degrees < 360; degrees += 7) {
    const frame = new FrameBuffer(61, 61, TWO);
    const x1 = Math.round(30 + 28 * Math.sin((degrees * Math.PI) / 180));
    const y1 = Math.round(30 - 28 * Math.cos((degrees * Math.PI) / 180));
    drawLine(frame, 30, 30, x1, y1, 1);
    const pixels = lit(frame);
    const [dx, dy] = [x1 - 30, y1 - 30];
    assert.equal(pixels.length, Math.max(Math.abs(dx), Math.abs(dy)) + 1, `at ${degrees} degrees`);
    for (const [x, y] of pixels) {
      const off = Math.abs(dx) >= Math.abs(dy) ? y - 30 - ((x - 30) * dy) / dx : x - 30 - ((y - 30) * dx) / dy;
      assert.ok(Math.abs(off) <= 0.5 + 1e-9, `at ${degrees} degrees the pixel ${x},${y} is ${off} off`);
    }
  }
});

test('a line can be wider, and broken', () => {
  assert.equal(drawn(6, 5, (frame) => drawLine(frame, 1, 2, 4, 2, 1, { width: 3 })), picture(`
    ......
    .####.
    .####.
    .####.
    ......`));
  assert.equal(drawn(6, 4, (frame) => drawLine(frame, 2, 0, 2, 3, 1, { width: 2 })), picture(`
    ..##..
    ..##..
    ..##..
    ..##..`));
  // Three on and one off, from the start.
  assert.equal(drawn(10, 1, (frame) => drawLine(frame, 0, 0, 9, 0, 1, { dash: [3, 1] })), '###.###.##');
  assert.equal(drawn(10, 1, (frame) => drawLine(frame, 9, 0, 0, 0, 1, { dash: [3, 1] })), '##.###.###');
});

test('the dashes of a line through many points go on round its corners', () => {
  // Three on and three off along eleven steps: right to the corner, then down.
  const bent = picture(`
    ###...#
    ......#
    ......#
    .......
    .......
    .......`);
  assert.equal(drawn(7, 6, (frame) => drawPolyline(frame, [[0, 0], [6, 0], [6, 5]], 1, { dash: [3, 3] })), bent);
  // The same line given as many short stretches, some of them nothing at all: a curve is dashed as a straight line is.
  const steps: Point[] = [[0, 0], [0.4, 0.2], [1, 0], [2, 0], [3, 0], [3, 0], [4, 0], [5, 0], [6, 0], [6, 1], [6, 2], [6, 3], [6, 4], [6, 5]];
  assert.equal(drawn(7, 6, (frame) => drawPolyline(frame, steps, 1, { dash: [3, 3] })), bent);
  assert.equal(drawn(5, 1, (frame) => drawPolyline(frame, [[2, 0]], 1)), '.....', 'one point is no line');
});

test('a line that comes from far outside is drawn where it crosses the frame, and at once', () => {
  const started = process.hrtime.bigint();
  assert.equal(drawn(5, 5, (frame) => drawLine(frame, -1_000_000_000, -1_000_000_000, 1_000_000_000, 1_000_000_000, 1)), picture(`
    #....
    .#...
    ..#..
    ...#.
    ....#`));
  assert.equal(drawn(3, 2, (frame) => drawLine(frame, -9_000_000, 50_000, 9_000_000, 50_000, 1)), picture(`
    ...
    ...`));
  assert.equal(drawn(3, 1, (frame) => drawLine(frame, Number.NaN, 0, 2, 0, 1)), '...');
  assert.ok(Number(process.hrtime.bigint() - started) < 1e9);
});

test('small circles, and one filled', () => {
  assert.equal(drawn(7, 7, (frame) => drawCircle(frame, 3, 3, 3, 1)), picture(`
    ..###..
    .#...#.
    #.....#
    #.....#
    #.....#
    .#...#.
    ..###..`));
  assert.equal(drawn(7, 7, (frame) => fillCircle(frame, 3, 3, 3, 1)), picture(`
    ..###..
    .#####.
    #######
    #######
    #######
    .#####.
    ..###..`));
  assert.equal(drawn(3, 3, (frame) => drawCircle(frame, 1, 1, 0, 1)), picture(`
    ...
    .#.
    ...`));
  assert.equal(drawn(3, 3, (frame) => drawCircle(frame, 1, 1, 1.5, 1)), drawn(3, 3, () => {}), 'a radius is a whole number of pixels');
});

test('the rings of a map: round to half a pixel, without a gap, and the same in all four quarters', () => {
  for (const radius of [52, 68, 104, 136]) {
    const size = radius * 2 + 3;
    const frame = new FrameBuffer(size, size, TWO);
    const middle = radius + 1;
    drawCircle(frame, middle, middle, radius, 1);
    const pixels = lit(frame);
    for (const [x, y] of pixels) {
      assert.ok(Math.abs(Math.hypot(x - middle, y - middle) - radius) <= 0.5 + 0.01, `radius ${radius}: ${x},${y}`);
      for (const [mx, my] of [[2 * middle - x, y], [x, 2 * middle - y], [y, x]] as const) assert.equal(frame.get(mx, my), 1);
      // Every pixel touches two others, side by side or corner to corner.
      let neighbours = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if ((dx !== 0 || dy !== 0) && frame.get(x + dx, y + dy) === 1) neighbours++;
      assert.ok(neighbours >= 2, `radius ${radius}: a gap beside ${x},${y}`);
    }
  }
});

test('an arc is the part of its circle from one direction clockwise to the other', () => {
  const quarter = drawn(7, 7, (frame) => drawArc(frame, 3, 3, 3, 0, 90, 1));
  assert.equal(quarter, picture(`
    ...##..
    .....#.
    ......#
    ......#
    .......
    .......
    .......`));
  assert.equal(drawn(7, 7, (frame) => drawArc(frame, 3, 3, 3, 270, 0, 1)), picture(`
    ..##...
    .#.....
    #......
    #......
    .......
    .......
    .......`));
  assert.equal(drawn(7, 7, (frame) => drawArc(frame, 3, 3, 3, 45, 45, 1)), drawn(7, 7, (frame) => drawCircle(frame, 3, 3, 3, 1)));
  // The two parts of a circle cut anywhere make the whole.
  for (const [from, to] of [[10, 200], [350, 20], [-90, 90]] as const) {
    assert.equal(
      drawn(43, 43, (frame) => { drawArc(frame, 21, 21, 20, from, to, 1); drawArc(frame, 21, 21, 20, to, from, 1); }),
      drawn(43, 43, (frame) => drawCircle(frame, 21, 21, 20, 1)),
    );
  }
});

test('a polygon is filled where the middle of a pixel is inside it', () => {
  // A square from corner to corner: four by four pixels, not five.
  assert.equal(drawn(6, 6, (frame) => fillPolygon(frame, [[1, 1], [5, 1], [5, 5], [1, 5]], 1)), picture(`
    ......
    .####.
    .####.
    .####.
    .####.
    ......`));
  assert.equal(drawn(6, 5, (frame) => fillPolygon(frame, [[0, 0], [5, 0], [0, 5]], 1)), picture(`
    ####..
    ###...
    ##....
    #.....
    ......`));
  // A hole, as one outline that goes in and comes back.
  assert.equal(drawn(6, 6, (frame) => fillPolygon(frame, [[0, 0], [6, 0], [6, 6], [0, 6], [0, 0], [2, 2], [2, 4], [4, 4], [4, 2], [2, 2]], 1)), picture(`
    ######
    ######
    ##..##
    ##..##
    ######
    ######`));
  assert.equal(drawn(3, 2, (frame) => fillPolygon(frame, [[0, 0], [3, 2]], 1)), drawn(3, 2, () => {}), 'two points enclose nothing');
  assert.equal(drawn(3, 2, (frame) => fillPolygon(frame, [[-50, -50], [90, -50], [90, 90], [-50, 90]], 1)), picture(`
    ###
    ###`));
});

test('two polygons that share an edge share no pixel and leave none out', () => {
  const corners: Point[] = [[2.3, 1.7], [27.1, 4.2], [24.8, 26.9], [3.6, 22.4]];
  const whole = new FrameBuffer(30, 30, TWO);
  fillPolygon(whole, corners, 1);
  const [a, b, c, d] = corners as [Point, Point, Point, Point];
  const one = new FrameBuffer(30, 30, TWO);
  const other = new FrameBuffer(30, 30, TWO);
  fillPolygon(one, [a, b, c], 1);
  fillPolygon(other, [a, c, d], 1);
  for (let i = 0; i < whole.pixels.length; i++) assert.equal((one.pixels[i] ?? 0) + (other.pixels[i] ?? 0), whole.pixels[i]);
});

test('the edge of a polygon goes back to where it began, and a rectangle has an edge of its own', () => {
  const square = picture(`
    #####
    #...#
    #...#
    #####`);
  assert.equal(drawn(5, 4, (frame) => drawPolygon(frame, [[0, 0], [4, 0], [4, 3], [0, 3]], 1)), square);
  assert.equal(drawn(5, 4, (frame) => frame.outlineRect(0, 0, 5, 4, 1)), square);
  assert.equal(drawn(5, 4, (frame) => frame.outlineRect(1, 1, 0, 4, 1)), drawn(5, 4, () => {}));
});

test('nothing is drawn outside the clip, whatever draws it, and the clip ends with what it was given for', () => {
  const frame = new FrameBuffer(8, 6, TWO);
  frame.clipped(2, 1, 4, 3, () => {
    frame.fillRect(0, 0, 8, 6, 1);
    // A clip inside another never reaches outside it.
    frame.clipped(0, 0, 3, 6, () => frame.fillRect(0, 0, 8, 6, 0));
    drawLine(frame, 0, 5, 7, 5, 1);
    drawCircle(frame, 4, 3, 3, 1);
  });
  // The circle's pixel two to the left and two up from its centre (see the small circle above) falls in the corner.
  assert.equal(frameToText(frame), picture(`
    ........
    ..####..
    ...###..
    ...###..
    ........
    ........`));
  assert.throws(() => frame.clipped(0, 0, 1, 1, () => { throw new Error('in the middle'); }), /in the middle/);
  frame.set(7, 5, 1);
  assert.equal(frame.get(7, 5), 1, 'the whole frame is drawn on again');
});

test('text can be measured before it is drawn, and ends at the edge of a clip', () => {
  const font = makeFont('test', 4, 3, [new Map([['A', glyphFromRows(['###', '#.#', '###'], 0, 0, 4)], ['I', glyphFromRows(['#', '#', '#'], 0, 0, 2)]])]);
  assert.equal(textWidth(font, 'AIA'), 10);
  assert.equal(textWidth(font, 'A?A'), 12, 'a character the font has not takes a cell');
  const frame = new FrameBuffer(10, 3, TWO);
  frame.clipped(0, 0, 8, 3, () => assert.equal(drawText(frame, font, 'AIA', 0, 0, 1), 10));
  assert.equal(frameToText(frame), picture(`
    ###.#.##..
    #.#.#.#...
    ###.#.##..`));
});
