/**
 * Frames as they travel to a display: packed, deflated, written as base64.
 *
 * A frame of 18,837 pixels of one bit each is 2,366 bytes packed, a few
 * hundred deflated, and the WebSocket endpoint stays text-only. The deflate is
 * the raw kind, without a header or a checksum, which a browser undoes with
 * `new DecompressionStream('deflate-raw')` and Node with its own zlib.
 *
 * The packing is in packages/glass (pack.ts), which is pure; the deflate and
 * the base64 are here, because they are Node's.
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib';

import type { Frame } from '../../core/mfd/glass/frame.ts';
import { bitsFor, packedLength, packPixels, unpackPixels } from '../../core/mfd/glass/pack.ts';
import type { GaugeId } from '../../core/mfd/unit/contract.ts';
import type { FrameMessage } from '../../core/display-protocol.ts';

/** A frame as the message a display is sent. */
export function frameMessage(gauge: GaugeId, seq: number, frame: Frame): FrameMessage {
  const bits = bitsFor(frame.palette.length);
  const packed = packPixels(frame.pixels, frame.width, frame.height, bits);
  return {
    type: 'frame',
    gauge,
    seq,
    width: frame.width,
    height: frame.height,
    palette: [...frame.palette],
    brightness: Math.round(Math.min(1, Math.max(0, frame.brightness)) * 1000) / 1000,
    bits,
    data: deflateRawSync(packed, { level: 6 }).toString('base64'),
  };
}

/**
 * The frame a message carries, or null when the message does not hold together. For
 * tests and for tools; a display does the same in a browser (packages/display).
 */
export function frameOf(message: FrameMessage): Frame | null {
  let packed: Buffer;
  try {
    // A frame is small. Whatever the text claims, no more than its size is ever unpacked.
    packed = inflateRawSync(Buffer.from(message.data, 'base64'), { maxOutputLength: packedLength(message.width, message.height, message.bits) });
  } catch {
    return null;
  }
  const pixels = unpackPixels(packed, message.width, message.height, message.bits);
  if (pixels === null) return null;
  return { width: message.width, height: message.height, pixels, palette: message.palette, brightness: message.brightness };
}
