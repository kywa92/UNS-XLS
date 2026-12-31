/**
 * The files the terrain and the lines of the map are made from, read without any
 * package: a zip archive, a GeoTIFF of the US Geological Survey, an Esri grid of
 * whole numbers and an Esri shapefile.
 *
 * Each reader does what the files named in tools/terrain.mjs need and no more: a
 * GeoTIFF that is not compressed, a grid in two halves. A file that is otherwise is
 * refused with a sentence that says what is wrong with it, never read half.
 */

import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

/** What a file cannot be read for, in words for whoever ran the tool. */
export class TerrainFileError extends Error {}

// ---------------------------------------------------------------------- zip

/** The files inside a zip archive, each unpacked when it is asked for. */
export class ZipFile {
  private readonly path: string;
  private readonly entries = new Map<string, { offset: number; packed: number; size: number; method: number }>();

  constructor(path: string) {
    this.path = path;
    const file = openSync(path, 'r');
    try {
      const { size } = fstatSync(file);
      // The directory is at the end, behind it a record of where it begins and at most 64 KB of remarks.
      const tail = Buffer.alloc(Math.min(size, 65_557));
      readSync(file, tail, 0, tail.length, size - tail.length);
      const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      if (end < 0) throw new TerrainFileError(`${path} is no zip archive`);
      const directory = Buffer.alloc(tail.readUInt32LE(end + 12));
      readSync(file, directory, 0, directory.length, tail.readUInt32LE(end + 16));
      for (let at = 0; at + 46 <= directory.length && directory.readUInt32LE(at) === 0x02014b50; ) {
        const nameLength = directory.readUInt16LE(at + 28);
        const name = directory.toString('utf8', at + 46, at + 46 + nameLength);
        this.entries.set(name, { offset: directory.readUInt32LE(at + 42), packed: directory.readUInt32LE(at + 20), size: directory.readUInt32LE(at + 24), method: directory.readUInt16LE(at + 10) });
        at += 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
      }
    } finally {
      closeSync(file);
    }
  }

  get names(): string[] {
    return [...this.entries.keys()];
  }

  /** The file of this name, or the only one whose name ends so. */
  read(name: string): Buffer {
    const found = [...this.entries].filter(([each]) => each === name || each.endsWith(name));
    const entry = found[0]?.[1];
    if (entry === undefined || found.length > 1) throw new TerrainFileError(`${this.path} holds ${found.length} files that end in ${name}`);
    const file = openSync(this.path, 'r');
    try {
      const head = Buffer.alloc(30);
      readSync(file, head, 0, 30, entry.offset);
      const packed = Buffer.alloc(entry.packed);
      readSync(file, packed, 0, packed.length, entry.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28));
      if (entry.method === 0) return packed;
      if (entry.method !== 8) throw new TerrainFileError(`${name} in ${this.path} is packed in a way that is not read here (${entry.method})`);
      return inflateRawSync(packed, { maxOutputLength: Math.max(1, entry.size) });
    } finally {
      closeSync(file);
    }
  }
}

// -------------------------------------------------------------------- grids

/** Heights in metres on a grid of latitude and longitude, given row by row from the north. */
export interface HeightGrid {
  readonly columns: number;
  readonly rows: number;
  /** Cells to a degree, the same both ways. */
  readonly perDegree: number;
  /** The grid's northern and western edge, in whole degrees. */
  readonly north: number;
  readonly west: number;
  /** Fill `out` with one row, counted from the north. What the source has no height for is NO_HEIGHT. */
  row(index: number, out: Int16Array): void;
}

export const NO_HEIGHT = -32768;

/** An edge that is off the whole degree by half a second of arc, as the source's are, is on it. */
function wholeDegree(value: number, what: string): number {
  const whole = Math.round(value);
  if (Math.abs(value - whole) > 0.001) throw new TerrainFileError(`${what} is at ${value} degrees, not on a whole one`);
  return whole;
}

function cellsPerDegree(cell: number, what: string): number {
  const perDegree = Math.round(1 / cell);
  if (!(cell > 0) || Math.abs(perDegree * cell - 1) > 1e-6) throw new TerrainFileError(`${what} has cells of ${cell} degrees, which do not divide a degree`);
  return perDegree;
}

/** A tile of GMTED2010 as the US Geological Survey gives it out: a GeoTIFF of whole numbers, not compressed. */
export function readGeoTiff(path: string): HeightGrid {
  const data = readFileSync(path);
  if (data.toString('latin1', 0, 2) !== 'II' || data.readUInt16LE(2) !== 42) throw new TerrainFileError(`${path} is no TIFF file with its low bytes first`);
  const directory = data.readUInt32LE(4);
  const tags = new Map<number, { type: number; count: number; at: number }>();
  const widths: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 12: 8 };
  for (let i = 0; i < data.readUInt16LE(directory); i++) {
    const at = directory + 2 + i * 12;
    const [type, count] = [data.readUInt16LE(at + 2), data.readUInt32LE(at + 4)];
    tags.set(data.readUInt16LE(at), { type, count, at: (widths[type] ?? 1) * count <= 4 ? at + 8 : data.readUInt32LE(at + 8) });
  }
  const value = (tag: number, index = 0): number => {
    const entry = tags.get(tag);
    if (entry === undefined || index >= entry.count) throw new TerrainFileError(`${path} does not say what is needed to read it (tag ${tag})`);
    if (entry.type === 3) return data.readUInt16LE(entry.at + index * 2);
    if (entry.type === 4) return data.readUInt32LE(entry.at + index * 4);
    if (entry.type === 12) return data.readDoubleLE(entry.at + index * 8);
    throw new TerrainFileError(`${path} gives tag ${tag} in a form that is not read here (${entry.type})`);
  };
  if (value(259) !== 1 || value(258) !== 16 || value(277) !== 1) throw new TerrainFileError(`${path} is compressed, or its cells are not whole numbers of 16 bits`);
  const [columns, rows, rowsPerStrip] = [value(256), value(257), value(278)];
  return {
    columns,
    rows,
    perDegree: cellsPerDegree(value(33550), path),
    west: wholeDegree(value(33922, 3), path),
    north: wholeDegree(value(33922, 4), path),
    row(index, out) {
      const start = value(273, Math.floor(index / rowsPerStrip)) + (index % rowsPerStrip) * columns * 2;
      for (let x = 0; x < columns; x++) out[x] = data.readInt16LE(start + x * 2);
    },
  };
}

/**
 * The whole world of GMTED2010 in one archive: an ArcInfo binary grid, a format its maker has not
 * published. What is known of it is from those who took it apart. The cells lie in blocks, each
 * packed by itself; two files hold the northern and the southern half of the blocks, and beside
 * each is an index of where its blocks begin.
 *
 * A block begins with its length, how it is packed, and the least height in it, which all the
 * others are counted from. One way of packing, a picture as a fax machine sends it, is not taken
 * apart here: 35 of the 177,450 blocks have it, each of heights that are one metre apart, and all
 * of such a block is given the lower one.
 */
export function readArcGrid(zip: ZipFile): HeightGrid {
  const header = zip.read('/hdr.adf');
  const bounds = zip.read('/dblbnd.adf');
  const halves = ['w001001', 'w001000'].map((name) => ({ data: zip.read(`/${name}.adf`), index: zip.read(`/${name}x.adf`) }));
  if (header.toString('latin1', 0, 7) !== 'GRID1.2' || header.readInt32BE(16) !== 1 || header.readInt32BE(20) !== 0) throw new TerrainFileError('the grid is not one of whole numbers, packed');
  const perDegree = cellsPerDegree(header.readDoubleBE(256), 'the grid');
  const [across, down, width, height] = [288, 292, 296, 304].map((at) => header.readInt32BE(at)) as [number, number, number, number];
  const [west, south, east, north] = [0, 8, 16, 24].map((at) => wholeDegree(bounds.readDoubleBE(at), 'an edge of the grid')) as [number, number, number, number];
  const columns = (east - west) * perDegree;
  const rows = (north - south) * perDegree;
  if (rows !== down * height * halves.length || columns > across * width) throw new TerrainFileError(`the grid is ${columns} by ${rows} cells, and its blocks are not`);
  /** The row of blocks that was unpacked last: whoever reads row by row has each unpacked once. */
  const band = new Int16Array(across * width * height);
  let unpacked = -1;

  return {
    columns,
    rows,
    perDegree,
    north,
    west,
    row(index, out) {
      const blockRow = Math.floor(index / height);
      if (blockRow !== unpacked) {
        const half = halves[Math.floor(blockRow / down)] as { data: Buffer; index: Buffer };
        const cells = new Int16Array(width * height);
        for (let block = 0; block < across; block++) {
          const record = 100 + ((blockRow % down) * across + block) * 8;
          unpackBlock(half.data, half.index.readInt32BE(record) * 2, cells);
          for (let y = 0; y < height; y++) band.set(cells.subarray(y * width, (y + 1) * width), (y * across + block) * width);
        }
        unpacked = blockRow;
      }
      const start = (index % height) * across * width;
      out.set(band.subarray(start, start + columns));
    },
  };
}

function unpackBlock(data: Buffer, start: number, cells: Int16Array): void {
  const end = start + 2 + data.readUInt16BE(start) * 2;
  const packing = data.readUInt8(start + 2);
  const leastBytes = data.readUInt8(start + 3);
  let at = start + 4 + leastBytes;
  const least = leastBytes === 0 ? 0 : data.readIntBE(start + 4, leastBytes);
  switch (packing) {
    case 0x00: // one height for all of it
    case 0xff: // a fax picture, see above
      cells.fill(least);
      return;
    case 0x04:
      for (let i = 0; i < cells.length; i++) cells[i] = least + ((data.readUInt8(at + (i >> 1)) >> (i % 2 === 0 ? 4 : 0)) & 15);
      return;
    case 0x08:
      for (let i = 0; i < cells.length; i++) cells[i] = least + data.readUInt8(at + i);
      return;
    case 0x10:
      for (let i = 0; i < cells.length; i++) cells[i] = least + data.readInt16BE(at + i * 2);
      return;
    case 0xf0: // runs, each a count and a height of two bytes
    case 0xf8: // the same with a height of one byte
    case 0xfc: {
      let filled = 0;
      while (filled < cells.length && at < end) {
        const count = data.readUInt8(at++);
        const above = packing === 0xf0 ? data.readInt16BE(at) : data.readUInt8(at);
        at += packing === 0xf0 ? 2 : 1;
        cells.fill(least + above, filled, filled + count);
        filled += count;
      }
      if (filled !== cells.length) throw new TerrainFileError(`a block of the grid holds ${filled} cells in place of ${cells.length}`);
      return;
    }
    default:
      throw new TerrainFileError(`a block of the grid is packed in a way that is not read here (0x${packing.toString(16)})`);
  }
}

// ---------------------------------------------------------------- shapefile

/** One line or one ring of a shape: longitude and latitude in turn. */
export type Path = Float64Array;

/** The lines or polygons of a shapefile, each as its parts, with the numbers its table gives in the columns asked for. */
export function readShapes(zip: ZipFile, columns: readonly string[] = []): Array<{ parts: Path[]; numbers: number[] }> {
  const shapes = zip.read('.shp');
  const table = zip.read('.dbf');
  if (shapes.readInt32BE(0) !== 9994) throw new TerrainFileError('the archive holds no shapefile');

  // The table: a line of fixed width for each shape.
  const fields = new Map<string, { at: number; length: number }>();
  let offset = 1;
  for (let at = 32; table[at] !== 0x0d; at += 32) {
    fields.set(table.toString('latin1', at, at + 11).replace(/\0.*$/, '').toLowerCase(), { at: offset, length: table.readUInt8(at + 16) });
    offset += table.readUInt8(at + 16);
  }
  const wanted = columns.map((name) => {
    const field = fields.get(name.toLowerCase());
    if (field === undefined) throw new TerrainFileError(`the shapefile's table has no column ${name}`);
    return field;
  });
  const [firstLine, lineLength] = [table.readUInt16LE(8), table.readUInt16LE(10)];

  const found: Array<{ parts: Path[]; numbers: number[] }> = [];
  for (let at = 100, index = 0; at < shapes.length; index++) {
    const length = shapes.readInt32BE(at + 4) * 2;
    const body = at + 8;
    at = body + length;
    const type = shapes.readInt32LE(body);
    if (type === 0) continue; // a line of the table without a shape
    if (type !== 3 && type !== 5) throw new TerrainFileError(`the shapefile holds shapes that are not read here (${type})`);
    const [partCount, pointCount] = [shapes.readInt32LE(body + 36), shapes.readInt32LE(body + 40)];
    const points = body + 44 + partCount * 4;
    const parts: Path[] = [];
    for (let part = 0; part < partCount; part++) {
      const first = shapes.readInt32LE(body + 44 + part * 4);
      const next = part + 1 < partCount ? shapes.readInt32LE(body + 48 + part * 4) : pointCount;
      const path = new Float64Array((next - first) * 2);
      for (let i = 0; i < path.length; i++) path[i] = shapes.readDoubleLE(points + first * 16 + i * 8);
      parts.push(path);
    }
    const line = firstLine + index * lineLength;
    found.push({ parts, numbers: wanted.map((field) => Number(table.toString('latin1', line + field.at, line + field.at + field.length))) });
  }
  return found;
}
