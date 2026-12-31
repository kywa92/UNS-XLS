/**
 * A frame as it arrives from the host, made into a picture a canvas can show.
 *
 * The host sends a frame's pixels packed, deflated and written as base64. A browser undoes
 * the three in the opposite order: base64 with `atob`, the deflate with a
 * `DecompressionStream`, the packing with packages/glass. Node has both of the
 * first two as well, so the tests run this very file.
 *
 * Undoing the deflate takes a moment of the browser's (it is a stream), so a
 * frame that arrives while the one before is still being unpacked must not
 * overtake it; FrameDecoder keeps them in order and drops what is stale.
 */

import type { Palette } from '../../core/mfd/glass/frame.ts';
import { packedLength, unpackPixels } from '../../core/mfd/glass/pack.ts';
import type { FrameMessage } from '../../core/display-protocol.ts';

/**
 * A frame ready to be shown: colours as red, green, blue and opacity, as a canvas takes
 * them. A pixel of the palette's first colour, the unlit one, is left clear: the glass of
 * the bezel shows through it, and a glow laid over the picture surrounds only what is lit.
 */
export interface Picture {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  brightness: number;
  seq: number;
}

function bytesFromBase64(text: string): Uint8Array<ArrayBuffer> | null {
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function inflateRaw(bytes: Uint8Array<ArrayBuffer>, expected: number): Promise<Uint8Array | null> {
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const out = new Uint8Array(expected);
    let length = 0;
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // Whatever the stream turns out to hold, no more than a frame's worth is kept.
      if (length + value.length > expected) {
        await reader.cancel();
        return null;
      }
      out.set(value, length);
      length += value.length;
    }
    return length === expected ? out : null;
  } catch {
    return null;
  }
}

function rgbOf(palette: Palette): Uint8Array {
  const out = new Uint8Array(palette.length * 3);
  palette.forEach((colour, index) => {
    const value = Number.parseInt(colour.slice(1), 16);
    out[index * 3] = (value >> 16) & 0xff;
    out[index * 3 + 1] = (value >> 8) & 0xff;
    out[index * 3 + 2] = value & 0xff;
  });
  return out;
}

/** Unpack one frame. Null when it does not hold together. */
export async function decodeFrame(message: FrameMessage): Promise<Picture | null> {
  const bytes = bytesFromBase64(message.data);
  if (bytes === null) return null;
  const packed = await inflateRaw(bytes, packedLength(message.width, message.height, message.bits));
  if (packed === null) return null;
  const pixels = unpackPixels(packed, message.width, message.height, message.bits);
  if (pixels === null) return null;
  const colours = rgbOf(message.palette);
  const rgba = new Uint8ClampedArray(message.width * message.height * 4);
  for (let i = 0; i < pixels.length; i++) {
    // An index beyond the palette shows as the palette's first colour, the unlit one.
    const index = (pixels[i] ?? 0) < message.palette.length ? (pixels[i] ?? 0) : 0;
    rgba[i * 4] = colours[index * 3] ?? 0;
    rgba[i * 4 + 1] = colours[index * 3 + 1] ?? 0;
    rgba[i * 4 + 2] = colours[index * 3 + 2] ?? 0;
    rgba[i * 4 + 3] = index === 0 ? 0 : 255;
  }
  return { width: message.width, height: message.height, rgba, brightness: message.brightness, seq: message.seq };
}

/**
 * Frames of one gauge, unpacked in the order they came and handed on one at a time. If
 * frames arrive faster than they are unpacked, the ones in between are skipped: only the
 * newest matters to someone looking at a screen.
 */
export class FrameDecoder {
  private readonly show: (picture: Picture) => void;
  private waiting: FrameMessage | null = null;
  private busy = false;

  constructor(show: (picture: Picture) => void) {
    this.show = show;
  }

  push(message: FrameMessage): void {
    this.waiting = message;
    if (!this.busy) void this.run();
  }

  private async run(): Promise<void> {
    this.busy = true;
    try {
      while (this.waiting !== null) {
        const message = this.waiting;
        this.waiting = null;
        const picture = await decodeFrame(message);
        if (picture !== null) this.show(picture);
      }
    } finally {
      this.busy = false;
    }
  }
}
