/**
 * The ground: reading the files it is made from, packing it, and asking it for a
 * place (src/core/terrain, src/host/terrain).
 *
 * The files here are made up, in the formats of the real ones, with heights chosen so
 * that the answer is known. That the reader of the world's grid is right was shown once
 * with the real files: inside the United States it gives the same 43,200,000 heights as
 * the Geological Survey's own tiles.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { deflateRawSync } from 'node:zlib';

import type { MapLine } from '../src/core/terrain/lines.ts';
import { bordersNear, readMapLines } from '../src/core/terrain/lines.ts';
import type { TerrainSource, TerrainTile } from '../src/core/terrain/terrain.ts';
import { groundFeet, isWater, layered, levelFor, NO_TERRAIN, SEA, TerrainReader } from '../src/core/terrain/terrain.ts';
import { buildTerrainPack, Outlines } from '../src/host/terrain/build.ts';
import type { HeightGrid } from '../src/host/terrain/files.ts';
import { NO_HEIGHT, readArcGrid, readGeoTiff, readShapes, TerrainFileError, ZipFile } from '../src/host/terrain/files.ts';
import { buildMapLines, simplify } from '../src/host/terrain/lines.ts';
import { packTile, TerrainPack, TerrainPackError, unpackTile } from '../src/host/terrain/pack.ts';
import { openMapStore } from '../src/host/terrain/store.ts';

let folder: string;
before(() => {
  folder = mkdtempSync(path.join(tmpdir(), 'uns-xls-terrain-'));
});
after(() => rmSync(folder, { recursive: true, force: true }));

// -------------------------------------------------------------- made-up files

/** A zip archive with these files, deflated or stored, as the format has it. */
function zipOf(files: Record<string, Buffer>, store = false): string {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const packed = store ? data : deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(store ? 0 : 8, 10);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), packed);
    directory.push(entry, Buffer.from(name));
    offset += 30 + name.length + packed.length;
  }
  const size = directory.reduce((sum, each) => sum + each.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  const file = path.join(folder, `${Object.keys(files)[0]?.replace(/\W/g, '-')}-${store}.zip`);
  writeFileSync(file, Buffer.concat([...locals, ...directory, end]));
  return file;
}

/** A GeoTIFF as the Geological Survey writes one: whole numbers of 16 bits, a strip for each row. */
function tiffOf(columns: number, rows: number, perDegree: number, west: number, north: number, height: (x: number, y: number) => number, compression = 1): string {
  const doubles = Buffer.alloc(9 * 8);
  [1 / perDegree, 1 / perDegree, 0, 0, 0, 0, west - 0.000139, north - 0.000139, 0].forEach((value, i) => doubles.writeDoubleLE(value, i * 8));
  const cells = Buffer.alloc(columns * rows * 2);
  for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) cells.writeInt16LE(height(x, y), (y * columns + x) * 2);
  const at = { cells: 8, doubles: 8 + cells.length, strips: 8 + cells.length + doubles.length };
  const strips = Buffer.alloc(rows * 4);
  for (let y = 0; y < rows; y++) strips.writeUInt32LE(at.cells + y * columns * 2, y * 4);
  const tags: Array<[tag: number, type: number, count: number, value: number]> = [
    [256, 3, 1, columns], [257, 3, 1, rows], [258, 3, 1, 16], [259, 3, 1, compression], [273, 4, rows, rows === 1 ? at.cells : at.strips], [277, 3, 1, 1], [278, 3, 1, 1],
    [33550, 12, 3, at.doubles], [33922, 12, 6, at.doubles + 24],
  ];
  const directory = Buffer.alloc(2 + tags.length * 12 + 4);
  directory.writeUInt16LE(tags.length, 0);
  tags.forEach(([tag, type, count, value], i) => {
    directory.writeUInt16LE(tag, 2 + i * 12);
    directory.writeUInt16LE(type, 4 + i * 12);
    directory.writeUInt32LE(count, 6 + i * 12);
    directory.writeUInt32LE(value, 10 + i * 12);
  });
  const head = Buffer.alloc(8);
  head.write('II', 'latin1');
  head.writeUInt16LE(42, 2);
  head.writeUInt32LE(at.strips + strips.length, 4);
  const file = path.join(folder, `${west}-${north}-${compression}.tif`);
  writeFileSync(file, Buffer.concat([head, cells, doubles, strips, directory]));
  return file;
}

/** A grid in memory: heights in metres by the place of each cell's middle. */
function gridOf(west: number, north: number, degreesAcross: number, degreesDown: number, perDegree: number, metres: (lat: number, lon: number) => number): HeightGrid {
  return {
    columns: degreesAcross * perDegree, rows: degreesDown * perDegree, perDegree, north, west,
    row(index, out) {
      for (let x = 0; x < degreesAcross * perDegree; x++) out[x] = metres(north - (index + 0.5) / perDegree, west + (x + 0.5) / perDegree);
    },
  };
}

const box = (west: number, south: number, east: number, north: number): Float64Array => Float64Array.from([west, south, west, north, east, north, east, south, west, south]);

// ----------------------------------------------------------------- the files

test('a zip archive: files packed and stored, found by their whole name or its end', () => {
  const text = Buffer.from('the quick brown fox '.repeat(50));
  for (const stored of [false, true]) {
    const zip = new ZipFile(zipOf({ 'grid/a.adf': text, 'grid/b.adf': Buffer.from('b'), 'other/b.adf': Buffer.from('c') }, stored));
    assert.deepEqual(zip.names, ['grid/a.adf', 'grid/b.adf', 'other/b.adf']);
    assert.deepEqual(zip.read('/a.adf'), text);
    assert.equal(zip.read('grid/b.adf').toString(), 'b');
    assert.throws(() => zip.read('/b.adf'), TerrainFileError, 'two files end so');
    assert.throws(() => zip.read('c.adf'), TerrainFileError);
  }
  const none = path.join(folder, 'none.zip');
  writeFileSync(none, 'not an archive');
  assert.throws(() => new ZipFile(none), TerrainFileError);
});

test('a GeoTIFF: its place, its cells, and heights below the sea', () => {
  const grid = readGeoTiff(tiffOf(8, 4, 4, -118, 34, (x, y) => y * 100 + x - 3));
  assert.deepEqual([grid.columns, grid.rows, grid.perDegree, grid.west, grid.north], [8, 4, 4, -118, 34]);
  const row = new Int16Array(8);
  grid.row(0, row);
  assert.deepEqual([...row], [-3, -2, -1, 0, 1, 2, 3, 4]);
  grid.row(3, row);
  assert.deepEqual([...row], [297, 298, 299, 300, 301, 302, 303, 304]);
  assert.throws(() => readGeoTiff(tiffOf(8, 4, 4, -118, 34, () => 0, 5)), /compressed/);
});

test('the world\'s grid: every way its blocks are packed', () => {
  // Two halves of one row of eight blocks each, 32 cells wide and 2 high in all: 16 cells to a degree, so two degrees by a quarter.
  const [across, width, height] = [8, 4, 2];
  const block = (packing: number, least: number, body: number[]): Buffer => {
    const data = Buffer.from([packing, 2, (least >> 8) & 0xff, least & 0xff, ...body]);
    const even = data.length % 2 === 0 ? data : Buffer.concat([data, Buffer.from([0])]);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(even.length / 2);
    return Buffer.concat([length, even]);
  };
  const north = [
    block(0x00, 7, []), // one height
    block(0x04, 10, [0x01, 0x23, 0x45, 0x67]), // four bits each
    block(0x08, -5, [0, 1, 2, 3, 4, 5, 6, 255]), // eight
    block(0x10, 1000, [0, 0, 0, 1, 1, 0, 0, 3, 0, 4, 0, 5, 0, 6, 0xff, 0xff]), // sixteen, with a sign
    block(0xf0, 0, [3, 0x10, 0x00, 5, 0, 9]), // runs with two bytes
    block(0xf8, 100, [8, 200]), // with one
    block(0xfc, 0, [1, 4, 7, 5]),
    block(0xff, 3, [1, 2, 3]), // a fax picture: its lower height
  ];
  const south = Array.from({ length: across }, (_each, i) => block(0x00, -i, []));
  const file = (blocks: Buffer[]): { data: Buffer; index: Buffer } => {
    const index = Buffer.alloc(100 + blocks.length * 8);
    let at = 100;
    blocks.forEach((each, i) => {
      index.writeInt32BE(at / 2, 100 + i * 8);
      at += each.length;
    });
    return { data: Buffer.concat([Buffer.alloc(100), ...blocks]), index };
  };
  const header = Buffer.alloc(308);
  header.write('GRID1.2', 'latin1');
  header.writeInt32BE(1, 16);
  header.writeDoubleBE(1 / 16, 256);
  for (const [at, value] of [[288, across], [292, 1], [296, width], [304, height]] as const) header.writeInt32BE(value, at);
  const edges = (values: number[]): Buffer => {
    const bounds = Buffer.alloc(32);
    values.forEach((value, i) => bounds.writeDoubleBE(value, i * 8));
    return bounds;
  };
  const [up, down] = [file(north), file(south)];
  const archive = (bounds: Buffer): ZipFile => new ZipFile(zipOf({ 'g/hdr.adf': header, 'g/dblbnd.adf': bounds, 'g/w001001.adf': up.data, 'g/w001001x.adf': up.index, 'g/w001000.adf': down.data, 'g/w001000x.adf': down.index }));
  assert.throws(() => readArcGrid(archive(edges([-1, 0, 1, 1]))), /blocks/, 'a grid that is not as large as it says');
  // The format's bounds are whole degrees, and this made-up grid is a quarter of one high: 64 rows are asked for by giving 16 rows of blocks.
  header.writeInt32BE(4, 292);
  const tall = (blocks: Buffer[]): { data: Buffer; index: Buffer } => file(Array.from({ length: 4 }, () => blocks).flat());
  const [upper, lower] = [tall(north), tall(south)];
  const grid = readArcGrid(new ZipFile(zipOf({ 'h/hdr.adf': header, 'h/dblbnd.adf': edges([-1, 0, 1, 1]), 'h/w001001.adf': upper.data, 'h/w001001x.adf': upper.index, 'h/w001000.adf': lower.data, 'h/w001000x.adf': lower.index })));
  assert.deepEqual([grid.columns, grid.rows, grid.perDegree, grid.west, grid.north], [32, 16, 16, -1, 1]);
  const row = new Int16Array(32);
  grid.row(0, row);
  assert.deepEqual([...row], [7, 7, 7, 7, 10, 11, 12, 13, -5, -4, -3, -2, 1000, 1001, 1256, 1003, 4096, 4096, 4096, 9, 300, 300, 300, 300, 4, 5, 5, 5, 3, 3, 3, 3]);
  grid.row(1, row);
  assert.deepEqual([...row], [7, 7, 7, 7, 14, 15, 16, 17, -1, 0, 1, 250, 1004, 1005, 1006, 999, 9, 9, 9, 9, 300, 300, 300, 300, 5, 5, 5, 5, 3, 3, 3, 3]);
  grid.row(8, row);
  assert.deepEqual([...row.subarray(0, 12)], [0, 0, 0, 0, -1, -1, -1, -1, -2, -2, -2, -2], 'the southern half');
});

test('a shapefile: lines in parts, the numbers of its table, and a line of the table without a shape', () => {
  const shape = (type: number, parts: number[][]): Buffer => {
    if (type === 0) return Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 2]), Buffer.alloc(4)]);
    const points = parts.flat();
    const body = Buffer.alloc(44 + parts.length * 4 + points.length * 8);
    body.writeInt32LE(type, 0);
    body.writeInt32LE(parts.length, 36);
    body.writeInt32LE(points.length / 2, 40);
    let first = 0;
    parts.forEach((part, i) => {
      body.writeInt32LE(first, 44 + i * 4);
      first += part.length / 2;
    });
    points.forEach((value, i) => body.writeDoubleLE(value, 44 + parts.length * 4 + i * 8));
    const head = Buffer.alloc(8);
    head.writeInt32BE(body.length / 2, 4);
    return Buffer.concat([head, body]);
  };
  const start = Buffer.alloc(100);
  start.writeInt32BE(9994, 0);
  const shp = Buffer.concat([start, shape(3, [[-117, 33, -116, 34], [1, 2, 3, 4, 5, 6]]), shape(0, []), shape(3, [[7, 8, 9, 10]])]);
  // A table of two columns, five and four characters wide.
  const field = (name: string, length: number): Buffer => {
    const bytes = Buffer.alloc(32);
    bytes.write(name, 'latin1');
    bytes.writeUInt8(length, 16);
    return bytes;
  };
  const top = Buffer.alloc(32);
  top.writeUInt16LE(32 + 64 + 1, 8);
  top.writeUInt16LE(10, 10);
  const dbf = Buffer.concat([top, field('NAME', 5), field('MIN_ZOOM', 4), Buffer.from([0x0d]), Buffer.from(' ab    4.6 xx    9.0 cd   11.0')]);
  const zip = new ZipFile(zipOf({ 'x.shp': shp, 'x.dbf': dbf }));
  const shapes = readShapes(zip, ['min_zoom']);
  assert.deepEqual(shapes.map(({ parts, numbers }) => [parts.map((part) => [...part]), numbers]), [[[[-117, 33, -116, 34], [1, 2, 3, 4, 5, 6]], [4.6]], [[[7, 8, 9, 10]], [11]]]);
  assert.throws(() => readShapes(zip, ['rank']), /no column rank/);
});

// -------------------------------------------------------------------- packs

test('a tile comes out of its packing as it went in, in steps of twenty feet, never lower', () => {
  const size = 120;
  const tile: TerrainTile = { size, feet: new Int16Array(size * size), water: new Uint8Array(size * size) };
  for (let i = 0; i < tile.feet.length; i++) {
    tile.feet[i] = Math.round(12_000 * Math.sin(i / 700) * Math.sin(i / 13)) - 200;
    tile.water[i] = i % 7 === 0 ? 1 : 0;
  }
  const back = unpackTile(packTile(tile));
  assert.ok(back !== null);
  assert.equal(back.size, size);
  assert.deepEqual(back.water, tile.water);
  for (let i = 0; i < tile.feet.length; i++) {
    const [was, is] = [tile.feet[i] as number, back.feet[i] as number];
    assert.ok(is >= was && is - was < 20, `cell ${i}: ${was} became ${is}`);
  }
  assert.equal(unpackTile(Buffer.from('no tile')), null);
  assert.equal(unpackTile(deflateRawSync(Buffer.alloc(100))), null, 'as many bytes as no square has');
});

/**
 * A coast on the meridian of 1 degree east, with the sea to the west of it and a plain at 100 metres to the east;
 * a hill of 2,000 metres on the plain, a lake on it, land below the sea in a corner, and marsh at nought metres.
 */
function pack(): string {
  const file = path.join(folder, 'made-up.sqlite');
  const metres = (lat: number, lon: number): number => {
    if (lon < 1) return lat > 1.9 && lon > 0.95 ? NO_HEIGHT : 0;
    if (lat > 1.5 && lon > 1.5 && lat < 1.55 && lon < 1.55) return 2000;
    if (lat < 0.2 && lon > 1.8) return -50;
    // A row of marsh one cell high, and a bay the outline of the coast leaves out.
    if (Math.abs(lat - (1 - 0.5 / 120)) < 1e-9) return 0;
    if (lat > 0.4 && lat < 0.6 && lon < 1.1) return 0;
    return 100;
  };
  const report = buildTerrainPack(
    file,
    { name: 'Made up', source: 'a test', created: '2026-12-29T00:00:00.000Z' },
    { grids: [gridOf(0, 2, 2, 2, 120, metres)], land: new Outlines([box(1, -5, 5, 5)]), lakes: new Outlines([box(1.7, 1.7, 1.8, 1.8), box(1.74, 1.74, 1.76, 1.76)]) },
  );
  // The two western tiles are nothing but sea, and are left out. Of the coarser levels one tile each has it all.
  assert.deepEqual(report.tiles, [2, 1, 1]);
  assert.deepEqual([report.highestFeet, report.lowestFeet], [Math.ceil(2000 * 3.28084), Math.ceil(-50 * 3.28084)]);
  return file;
}

test('a pack knows the sea from marsh, a lake from its island, and nothing outside its own part of the earth', () => {
  const opened = TerrainPack.open(pack());
  try {
    const at = new TerrainReader(opened, 0);
    const what = (lat: number, lon: number): string => {
      const ground = at.at(lat, lon);
      return ground === NO_TERRAIN ? 'unknown' : `${groundFeet(ground)}${isWater(ground) ? ' water' : ''}`;
    };
    assert.equal(what(1.2, 0.5), '0 water', 'the sea, a tile that is not in the file');
    assert.equal(at.at(1.2, 0.5), SEA);
    assert.equal(what(1.2, 1.3), '340', '100 metres are 328.1 feet, and 340 in steps of twenty');
    assert.equal(what(1.52, 1.52), '6580');
    assert.equal(what(0.1, 1.9), '-160', 'below the sea and dry');
    assert.equal(what(1 - 0.5 / 120, 1.4), '0', 'marsh at nought metres inside the coast is land');
    assert.equal(what(0.5, 1.05), '0 water', 'a bay inside the coast\'s outline is not');
    assert.equal(what(1.72, 1.72), '340 water', 'a lake, at its height');
    assert.equal(what(1.75, 1.75), '340', 'the island in it');
    assert.equal(what(2.5, 1.2), 'unknown');
    assert.equal(what(0.5, -0.5), 'unknown');
    // A coarser cell is as high as the highest of those it is made of. The tile of level 1 reaches beyond this pack, so it is not its to give.
    assert.equal(opened.tile(1, 0, 0), null);
    assert.equal(opened.tile(3, 0, 0), null, 'there is no such level');
    assert.deepEqual(opened.info.coverage, [{ south: 0, west: 0, north: 2, east: 2 }]);
  } finally {
    opened.close();
  }
});

test('the coarse levels keep the peaks', () => {
  const file = path.join(folder, 'wide.sqlite');
  // Flat at 10 metres, with one cell of 3,000 in every degree.
  const peak = (value: number): number => Math.abs(value - Math.floor(value) - 0.504_166_666) < 0.0001 ? 1 : 0;
  buildTerrainPack(file, { name: 'Wide', source: 'a test', created: '' }, { grids: [gridOf(-20, 20, 10, 10, 120, (lat, lon) => (peak(lat) === 1 && peak(lon + 20) === 1 ? 3000 : 10))], land: new Outlines([box(-30, 0, 0, 30)]), lakes: new Outlines([]) });
  const opened = TerrainPack.open(file);
  try {
    for (const [level, degrees] of [[0, 1], [1, 4], [2, 10]] as const) {
      const tile = opened.tile(level, level === 1 ? 12 : 10, -20);
      assert.ok(tile !== null && tile !== 'sea', `level ${level}`);
      const high = [...tile.feet].filter((feet) => feet > 5000).length;
      assert.equal(high, degrees * degrees, `level ${level} has a peak for each of its square degrees`);
      assert.ok([...tile.water].every((wet) => wet === 0));
    }
  } finally {
    opened.close();
  }
});

test('a pack of another version, and a file that is none, are refused in plain words', () => {
  const file = path.join(folder, 'no-pack.sqlite');
  writeFileSync(file, 'this is no database');
  assert.throws(() => TerrainPack.open(file), TerrainPackError);
  assert.throws(() => TerrainPack.open(path.join(folder, 'missing.sqlite')), TerrainPackError);
});

test('of two sources the first is asked first, and the second where the first knows nothing', () => {
  const flat = (feet: number): TerrainTile => ({ size: 1, feet: Int16Array.of(feet), water: Uint8Array.of(0) });
  const usa: TerrainSource = { tile: (_level, south, west) => (south === 30 && west === -120 ? flat(100) : south === 30 && west === -121 ? 'sea' : null) };
  const world: TerrainSource = { tile: () => flat(200) };
  const both = new TerrainReader(layered([usa, world]), 0);
  assert.equal(groundFeet(both.at(30.5, -119.5)), 100);
  assert.equal(both.at(30.5, -120.5), SEA, 'where the first says that there is sea, there is');
  assert.equal(groundFeet(both.at(48.8, 2.3)), 200);
});

test('a place at the edge of a tile, at the date line and beyond the poles', () => {
  const asked: string[] = [];
  const source: TerrainSource = {
    tile(level, south, west) {
      asked.push(`${level}/${south}/${west}`);
      // Four cells: the northern two at 10 and 20 feet, the southern two at 30 and 40.
      return { size: 2, feet: Int16Array.of(10, 20, 30, 40), water: Uint8Array.of(0, 0, 0, 0) };
    },
  };
  const at = new TerrainReader(source, 0);
  assert.equal(groundFeet(at.at(10.75, 20.25)), 10);
  assert.equal(groundFeet(at.at(10.25, 20.75)), 40);
  assert.equal(groundFeet(at.at(10, 20)), 30, 'the south-west corner is the tile\'s own');
  assert.deepEqual(asked, ['0/10/20'], 'one tile is asked for once');
  asked.length = 0;
  at.at(0.5, 180);
  at.at(0.5, 181);
  at.at(0.5, -180.5);
  assert.deepEqual(asked, ['0/0/-180', '0/0/-179', '0/0/179']);
  assert.equal(at.at(90.1, 0), NO_TERRAIN);
  assert.equal(at.at(Number.NaN, 0), NO_TERRAIN);
});

test('how fine the ground is drawn at each range of a map', () => {
  // A range fills 136 pixels: half-mile cells to 80 miles and more, two-mile cells at 320, five-mile cells from 500 on.
  assert.deepEqual([1, 40, 160, 320, 500, 2000].map((range) => levelFor(range / 136)), [0, 0, 0, 1, 2, 2]);
});

test('the store opens what there is and says what cannot be read', () => {
  const empty = openMapStore(path.join(folder, 'nothing-here'));
  assert.deepEqual([empty.terrain, empty.borders, empty.packs], [null, [], []]);
  const place = mkdtempSync(path.join(folder, 'store-'));
  writeFileSync(path.join(place, 'terrain-us.sqlite'), 'damaged');
  writeFileSync(path.join(place, 'lines.json'), '{"format":99}');
  const said: string[] = [];
  const store = openMapStore(place, (message) => said.push(message));
  assert.equal(store.terrain, null);
  assert.equal(said.length, 2);
  store.close();
});

// ------------------------------------------------------------------ borders

test('a line keeps its bends and loses the places between them', () => {
  // A straight stretch with a wobble far below what is seen, then a corner.
  const line = Float64Array.from([0, 0, 1, 0.0001, 2, -0.0001, 3, 0, 3, 1]);
  assert.deepEqual([...simplify(line, 0.01)], [0, 0, 3, 0, 3, 1]);
  assert.deepEqual([...simplify(line, 0.000_01)], [...line]);
  const loop = Float64Array.from([0, 0, 1, 0, 1, 1, 0, 1, 0, 0]);
  assert.deepEqual([...simplify(loop, 0.01)], [...loop], 'a line that comes back to its beginning');
});

test('the borders come out of their file as they went in, and those near a place are found', () => {
  const file = buildMapLines({
    country: [{ parts: [Float64Array.from([-120, 49, -100, 49])], numbers: [] }],
    state: [
      { parts: [Float64Array.from([-114, 35, -114.5, 36, -114, 37])], numbers: [4.6] },
      { parts: [Float64Array.from([10, 50, 11, 51])], numbers: [Number.NaN] },
      { parts: [Float64Array.from([-115, 35.5, -115.001, 35.5005])], numbers: [4.6] },
    ],
  });
  const lines = readMapLines(JSON.stringify(file)) as MapLine[];
  assert.equal(lines.length, 4);
  assert.deepEqual(lines[1]?.fine, [{ lat: 35, lon: -114 }, { lat: 36, lon: -114.5 }, { lat: 37, lon: -114 }]);
  const near = (lat: number, lon: number, reach: number, range: number): number => bordersNear(lines, { lat, lon }, reach, range).length;
  assert.equal(near(36, -115, 60, 40), 1, 'the bend is near, the speck is too small to draw, the others are far');
  assert.equal(near(36, -115, 60, 1), 2, 'close up the speck is a border too');
  assert.equal(near(50.5, 10.5, 60, 40), 1);
  assert.equal(near(50.5, 10.5, 60, 500), 0, 'a border without a rank counts among the least');
  assert.equal(near(48, -110, 200, 1000), 1, 'one between countries is drawn at every range');
  for (const wrong of ['', '[]', '{"format":2,"lines":[]}', '{"format":1,"lines":[{"kind":"state","rank":1,"fine":[1,2],"coarse":[1,2,3,4]}]}', 'null']) assert.equal(readMapLines(wrong), null, wrong);
});
