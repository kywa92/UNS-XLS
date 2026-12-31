/**
 * A frame's pixels, packed for sending: as few bits for each pixel as the
 * palette needs.
 *
 * A frame holds one byte for each pixel because that is easy to draw on. A
 * display does not need a byte for a pixel that is lit or not, so on the way
 * to a display the pixels are packed: 1, 2, 4 or 8 bits each, whichever is the
 * least that holds every index of the palette, row by row, each row starting
 * on a byte, the first pixel in the highest bits. That is the form PNG gives
 * its indexed pictures, chosen so that nothing new had to be invented.
 *
 * What is done to the packed bytes after that needs more than a pure package may use,
 * and is the host's and the display's business.
 *
 * Pure: no Node, no browser.
 */

/** The bits each pixel takes for a palette of so many colours. */
export function bitsFor(colours: number): 1 | 2 | 4 | 8 {
  if (colours <= 2) return 1;
  if (colours <= 4) return 2;
  if (colours <= 16) return 4;
  return 8;
}

/** How many bytes a packed picture of this size takes. */
export function packedLength(width: number, height: number, bits: number): number {
  return Math.ceil((width * bits) / 8) * height;
}

/** Pack pixels of one byte each. An index too large for the bits loses its high bits. */
export function packPixels(pixels: Uint8Array, width: number, height: number, bits: 1 | 2 | 4 | 8): Uint8Array {
  const stride = Math.ceil((width * bits) / 8);
  const out = new Uint8Array(stride * height);
  if (bits === 8) {
    out.set(pixels.subarray(0, width * height));
    return out;
  }
  const mask = (1 << bits) - 1;
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    for (let x = 0; x < width; x++) {
      const value = (pixels[y * width + x] ?? 0) & mask;
      if (value === 0) continue;
      const bit = x * bits;
      const at = row + (bit >> 3);
      out[at] = (out[at] ?? 0) | (value << (8 - bits - (bit & 7)));
    }
  }
  return out;
}

/** The reverse. Null when the bytes are not the right number for the size. */
export function unpackPixels(packed: Uint8Array, width: number, height: number, bits: 1 | 2 | 4 | 8): Uint8Array | null {
  const stride = Math.ceil((width * bits) / 8);
  if (packed.length !== stride * height) return null;
  const out = new Uint8Array(width * height);
  if (bits === 8) {
    out.set(packed);
    return out;
  }
  const mask = (1 << bits) - 1;
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    for (let x = 0; x < width; x++) {
      const bit = x * bits;
      out[y * width + x] = ((packed[row + (bit >> 3)] ?? 0) >> (8 - bits - (bit & 7))) & mask;
    }
  }
  return out;
}
