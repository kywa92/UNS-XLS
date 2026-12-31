/**
 * Lines, circles and polygons on a frame, in whole pixels.
 *
 * The units' displays are small and have no shades between two colours, so a
 * shape here is a choice of pixels and nothing else: the same call lights the
 * same pixels in Node, in a browser, inside MSFS and in the X-Plane helper. Places and sizes are whole numbers; a caller
 * that works in fractions rounds them itself, because only it knows whether
 * two shapes that belong together must be rounded together.
 *
 * Everything keeps to the frame's clip.
 *
 * Pure: no Node, no browser.
 */

import type { FrameBuffer } from './frame.ts';

/** How a line is drawn. */
export interface LineStyle {
  /** Pixels across, odd or even; an even line has its extra pixel to the right or below. Default 1. */
  width?: number;
  /** Pixels lit and pixels skipped, in turn, counted along the line from its start. Default: all lit. */
  dash?: readonly [on: number, off: number];
  /** How far into its dashes the line begins, in pixels. Default 0. */
  dashStart?: number;
}

/** Further from a frame than this, a line's end is brought in before it is walked: no display is this large. */
const FAR = 8192;

/** The part of a line within `FAR` of the frame's corner, or null. Only a line that reaches beyond it is touched. */
function near(x0: number, y0: number, x1: number, y1: number): [number, number, number, number] | null {
  if (Math.max(Math.abs(x0), Math.abs(y0), Math.abs(x1), Math.abs(y1)) <= FAR) return [x0, y0, x1, y1];
  // Liang and Barsky's rule: how much of the way from the start to the end lies inside each edge.
  const dx = x1 - x0;
  const dy = y1 - y0;
  let from = 0;
  let to = 1;
  for (const [step, room] of [[-dx, x0 + FAR], [dx, FAR - x0], [-dy, y0 + FAR], [dy, FAR - y0]] as const) {
    if (step === 0) {
      if (room < 0) return null;
      continue;
    }
    const at = room / step;
    if (step < 0) from = Math.max(from, at);
    else to = Math.min(to, at);
  }
  if (from > to) return null;
  return [Math.round(x0 + dx * from), Math.round(y0 + dy * from), Math.round(x0 + dx * to), Math.round(y0 + dy * to)];
}

/**
 * A line from one pixel to another, both of them lit. It has one pixel in each column, or in
 * each row where it is steeper than a half right angle, the one nearest to the true line
 * (Bresenham's rule). A wider line has as many pixels across in that column or row.
 * Returns how many steps it is from its first pixel to its last.
 */
export function drawLine(frame: FrameBuffer, x0: number, y0: number, x1: number, y1: number, colour: number, style: LineStyle = {}): number {
  if (![x0, y0, x1, y1].every(Number.isFinite)) return 0;
  const part = near(Math.round(x0), Math.round(y0), Math.round(x1), Math.round(y1));
  if (part === null) return 0;
  let [x, y] = part;
  const [, , endX, endY] = part;
  const width = Math.max(1, Math.trunc(style.width ?? 1));
  const before = (width - 1) >> 1;
  const [on, off] = style.dash ?? [1, 0];
  const period = Math.max(1, on + off);
  const start = Math.max(0, Math.trunc(style.dashStart ?? 0));
  const dx = Math.abs(endX - x);
  const dy = Math.abs(endY - y);
  const stepX = x < endX ? 1 : -1;
  const stepY = y < endY ? 1 : -1;
  const flat = dx >= dy;
  let error = dx - dy;
  for (let count = 0; ; count++) {
    if ((start + count) % period < on) {
      if (width === 1) frame.set(x, y, colour);
      else if (flat) frame.vLine(x, y - before, width, colour);
      else frame.hLine(x - before, y, width, colour);
    }
    if (x === endX && y === endY) return count;
    const twice = error * 2;
    if (twice > -dy) {
      error -= dy;
      x += stepX;
    }
    if (twice < dx) {
      error += dx;
      y += stepY;
    }
  }
}

/** The pixels of a circle, each once: `visit` is given how far each is from the centre. */
function walkCircle(radius: number, visit: (dx: number, dy: number) => void): void {
  if (radius === 0) {
    visit(0, 0);
    return;
  }
  // The eighth from the top clockwise to the diagonal, and its seven mirror images. The midpoint rule: go
  // down a row when the point half way between the two candidates is outside the circle.
  let x = 0;
  let y = radius;
  let middle = 1 - radius;
  while (x <= y) {
    for (const [dx, dy] of x === 0 ? [[0, -y], [y, 0], [0, y], [-y, 0]] : x === y ? [[x, -y], [x, y], [-x, y], [-x, -y]] : [[x, -y], [y, -x], [y, x], [x, y], [-x, y], [-y, x], [-y, -x], [-x, -y]]) visit(dx as number, dy as number);
    x += 1;
    if (middle < 0) middle += 2 * x + 1;
    else {
      y -= 1;
      middle += 2 * (x - y) + 1;
    }
  }
}

/** A circle one pixel wide. Its topmost pixel is `radius` above the centre's. */
export function drawCircle(frame: FrameBuffer, centreX: number, centreY: number, radius: number, colour: number): void {
  if (!Number.isInteger(radius) || radius < 0) return;
  walkCircle(radius, (dx, dy) => frame.set(centreX + dx, centreY + dy, colour));
}

/**
 * The part of a circle from one direction clockwise to another. Directions are in degrees
 * clockwise from the top of the screen. From a direction to itself is the whole circle.
 */
export function drawArc(frame: FrameBuffer, centreX: number, centreY: number, radius: number, from: number, to: number, colour: number): void {
  if (!Number.isInteger(radius) || radius < 0) return;
  const turn = (((to - from) % 360) + 360) % 360 || 360;
  walkCircle(radius, (dx, dy) => {
    const direction = (Math.atan2(dx, -dy) * 180) / Math.PI;
    // A hair is allowed for, so that an end that falls exactly on a pixel is not lost to rounding.
    const past = (((direction - from) % 360) + 720 + 1e-9) % 360;
    if (past <= turn + 2e-9) frame.set(centreX + dx, centreY + dy, colour);
  });
}

/** A filled circle: the circle of the same radius and everything inside it. */
export function fillCircle(frame: FrameBuffer, centreX: number, centreY: number, radius: number, colour: number): void {
  if (!Number.isInteger(radius) || radius < 0) return;
  const reach = new Map<number, number>();
  walkCircle(radius, (dx, dy) => reach.set(dy, Math.max(reach.get(dy) ?? 0, Math.abs(dx))));
  for (const [dy, half] of reach) frame.hLine(centreX - half, centreY + dy, half * 2 + 1, colour);
}

export type Point = readonly [x: number, y: number];

/**
 * A line through points, one after the other. Its dashes go on round the corners, so that a
 * curve of many short stretches is dashed as a straight line is.
 */
export function drawPolyline(frame: FrameBuffer, points: readonly Point[], colour: number, style: LineStyle = {}): void {
  let along = style.dashStart ?? 0;
  let last: Point | null = null;
  for (const [x, y] of points) {
    const point: Point = [Math.round(x), Math.round(y)];
    if (last !== null && (last[0] !== point[0] || last[1] !== point[1])) along += drawLine(frame, last[0], last[1], point[0], point[1], colour, { ...style, dashStart: along });
    else if (last !== null) continue;
    last = point;
  }
}

/** The edge of a polygon, back to its first point. */
export function drawPolygon(frame: FrameBuffer, points: readonly Point[], colour: number, style: LineStyle = {}): void {
  points.forEach((point, index) => {
    const next = points[(index + 1) % points.length] as Point;
    drawLine(frame, point[0], point[1], next[0], next[1], colour, style);
  });
}

/**
 * A filled polygon: the pixels whose middle is inside it, by the even-odd rule, so that a
 * hole can be drawn as part of the same outline. A pixel's middle is at its own coordinates
 * plus a half. Two polygons that share an edge share no pixel and leave none out.
 */
export function fillPolygon(frame: FrameBuffer, points: readonly Point[], colour: number): void {
  if (points.length < 3) return;
  let top = Infinity;
  let bottom = -Infinity;
  for (const [x, y] of points) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  const lastRow = Math.min(frame.height - 1, Math.ceil(bottom));
  const crossings: number[] = [];
  for (let row = Math.max(0, Math.floor(top)); row <= lastRow; row++) {
    const middle = row + 0.5;
    crossings.length = 0;
    for (let i = 0; i < points.length; i++) {
      const [ax, ay] = points[i] as Point;
      const [bx, by] = points[(i + 1) % points.length] as Point;
      if (ay <= middle === by <= middle) continue;
      crossings.push(ax + ((middle - ay) * (bx - ax)) / (by - ay));
    }
    crossings.sort((a, b) => a - b);
    for (let i = 0; i + 1 < crossings.length; i += 2) {
      const start = Math.max(0, Math.ceil((crossings[i] as number) - 0.5));
      const end = Math.min(frame.width, Math.ceil((crossings[i + 1] as number) - 0.5));
      if (end > start) frame.hLine(start, row, end - start, colour);
    }
  }
}
