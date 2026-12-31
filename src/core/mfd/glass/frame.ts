/**
 * A frame: the finished picture of one display, as pixels.
 *
 * A unit hands its host a frame and nothing else of its screen. A frame is the display's own pixels, at the
 * display's own size, each one an index into a small palette. A host shows it
 * by scaling it and adding the look of the panel; it never draws text or lines
 * for a unit.
 *
 * Pure: no Node, no browser, no time. The same calls give the same pixels
 * wherever this runs.
 *
 * Everything is drawn through `set` and `fillRect`, and both keep to the clip:
 * a rectangle outside which nothing is drawn, for text that ends at the edge of
 * its box and for a map that ends at the edge of its window. Slanted lines,
 * circles and polygons are in shapes.ts, text is in font.ts.
 */

/** Colours as `#rrggbb`. Index 0 is what an unlit pixel shows. At most 256. */
export type Palette = readonly string[];

/** What a host needs to show a display. */
export interface Frame {
  readonly width: number;
  readonly height: number;
  /** One byte for each pixel, row by row from the top left: an index into the palette. */
  readonly pixels: Uint8Array;
  readonly palette: Palette;
  /** How bright the whole screen is, from 0 (dark) to 1. A unit that is off gives 0. */
  readonly brightness: number;
}

const HEX_COLOUR = /^#[0-9a-f]{6}$/i;

/** A palette that came from outside, checked: null unless it is a list of 1 to 256 colours of the form `#rrggbb`. */
export function checkPalette(value: unknown): Palette | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 256) return null;
  for (const colour of value) if (typeof colour !== 'string' || !HEX_COLOUR.test(colour)) return null;
  return value as string[];
}

/** A frame that can be drawn on. Everything outside its edges is silently not drawn. */
export class FrameBuffer implements Frame {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
  readonly palette: Palette;
  brightness: number;
  /** The rectangle that is drawn in: its first column and row, and the ones just past its last. */
  private left = 0;
  private top = 0;
  private right: number;
  private bottom: number;

  constructor(width: number, height: number, palette: Palette, brightness: number = 1) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 4096 || height > 4096) {
      throw new RangeError(`a frame of ${width} by ${height} cannot be made`);
    }
    if (checkPalette(palette) === null) throw new RangeError('a palette is 1 to 256 colours of the form #rrggbb');
    this.width = width;
    this.height = height;
    this.pixels = new Uint8Array(width * height);
    this.palette = palette;
    this.brightness = brightness;
    this.right = width;
    this.bottom = height;
  }

  /**
   * Draw with everything outside a rectangle left as it is. The rectangle is cut down to the
   * one in force, so a clip inside a clip never reaches further, and the one in force before
   * is back when `draw` returns or throws. `clear` does not keep to it.
   */
  clipped(x: number, y: number, width: number, height: number, draw: () => void): void {
    const { left, top, right, bottom } = this;
    this.left = Math.max(left, Math.trunc(x));
    this.top = Math.max(top, Math.trunc(y));
    this.right = Math.min(right, Math.trunc(x) + Math.trunc(width));
    this.bottom = Math.min(bottom, Math.trunc(y) + Math.trunc(height));
    try {
      draw();
    } finally {
      this.left = left;
      this.top = top;
      this.right = right;
      this.bottom = bottom;
    }
  }

  /** Every pixel to one colour. */
  clear(colour: number = 0): void {
    this.pixels.fill(colour);
  }

  get(x: number, y: number): number {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return 0;
    return this.pixels[y * this.width + x] ?? 0;
  }

  set(x: number, y: number, colour: number): void {
    if (x < this.left || y < this.top || x >= this.right || y >= this.bottom) return;
    this.pixels[y * this.width + x] = colour;
  }

  /** A filled rectangle. The part of it outside the frame is left out. */
  fillRect(x: number, y: number, width: number, height: number, colour: number): void {
    const left = Math.max(this.left, Math.trunc(x));
    const top = Math.max(this.top, Math.trunc(y));
    const right = Math.min(this.right, Math.trunc(x) + Math.trunc(width));
    const bottom = Math.min(this.bottom, Math.trunc(y) + Math.trunc(height));
    for (let row = top; row < bottom; row++) this.pixels.fill(colour, row * this.width + left, row * this.width + Math.max(left, right));
  }

  /** A horizontal line of `length` pixels to the right of (x, y). */
  hLine(x: number, y: number, length: number, colour: number): void {
    this.fillRect(x, y, length, 1, colour);
  }

  /** A vertical line of `length` pixels down from (x, y). */
  vLine(x: number, y: number, length: number, colour: number): void {
    this.fillRect(x, y, 1, length, colour);
  }

  /** The edge of a rectangle, one pixel wide, inside its width and height. */
  outlineRect(x: number, y: number, width: number, height: number, colour: number): void {
    if (width < 1 || height < 1) return;
    this.hLine(x, y, width, colour);
    this.hLine(x, y + height - 1, width, colour);
    this.vLine(x, y, height, colour);
    this.vLine(x + width - 1, y, height, colour);
  }

  /** The frame as it stands, apart from this buffer: for a host that keeps what it was given. */
  snapshot(): Frame {
    return { width: this.width, height: this.height, pixels: this.pixels.slice(), palette: this.palette, brightness: this.brightness };
  }
}

/** Whether two frames show the same thing. */
export function sameFrame(a: Frame, b: Frame): boolean {
  if (a.width !== b.width || a.height !== b.height || a.brightness !== b.brightness || a.palette.length !== b.palette.length) return false;
  for (let i = 0; i < a.palette.length; i++) if (a.palette[i] !== b.palette[i]) return false;
  const pa = a.pixels;
  const pb = b.pixels;
  if (pa.length !== pb.length) return false;
  for (let i = 0; i < pa.length; i++) if (pa[i] !== pb[i]) return false;
  return true;
}
