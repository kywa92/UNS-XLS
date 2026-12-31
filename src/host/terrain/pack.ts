/**
 * A terrain pack: the ground of a part of the earth in one file of SQLite, made once
 * from what a geological survey gives out and read a tile at a time.
 *
 * Like the navigation database the file is a cache. Its layout has a version, there is
 * no way of upgrading one, and one that cannot be read is made again.
 *
 *   meta   key, value: `format`, `name`, `source`, `created`, and `coverage`, the boxes of
 *          whole degrees that it knows
 *   tile   level, south, west, cells: a tile that is nothing but sea is left out
 *
 * The cells of a tile are packed: heights in steps of 20 feet, each as its difference
 * from the one to the west of it, low bytes first and then high bytes, and behind them one
 * bit for each cell that is water. That deflates to about a tenth.
 */

import { renameSync, rmSync } from 'node:fs';
import type { StatementSync } from 'node:sqlite';
import { DatabaseSync } from 'node:sqlite';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

import type { TerrainSource, TerrainTile } from '../../core/terrain/terrain.ts';
import { TERRAIN_LEVELS } from '../../core/terrain/terrain.ts';

export const TERRAIN_PACK_FORMAT = 1;
/** Heights are kept in steps of so many feet, rounded up: a tile never says that the ground is lower than it is. */
export const HEIGHT_STEP_FEET = 20;

/** A box of whole degrees. */
export interface CoverageBox {
  south: number;
  west: number;
  north: number;
  east: number;
}

export interface PackInfo {
  name: string;
  source: string;
  created: string;
  coverage: CoverageBox[];
}

export class TerrainPackError extends Error {}

export function packTile({ size, feet, water }: TerrainTile): Buffer {
  const cells = size * size;
  const bytes = Buffer.alloc(cells * 2 + Math.ceil(cells / 8));
  for (let row = 0; row < size; row++) {
    // The first of a row is counted from the first of the row above.
    let before = row === 0 ? 0 : Math.ceil((feet[(row - 1) * size] as number) / HEIGHT_STEP_FEET);
    for (let column = 0; column < size; column++) {
      const cell = row * size + column;
      const height = Math.ceil((feet[cell] as number) / HEIGHT_STEP_FEET);
      const step = (height - before) & 0xffff;
      bytes[cell] = step & 0xff;
      bytes[cells + cell] = step >> 8;
      before = height;
      if (water[cell] === 1) bytes[cells * 2 + (cell >> 3)] = (bytes[cells * 2 + (cell >> 3)] as number) | (1 << (cell & 7));
    }
  }
  return deflateRawSync(bytes, { level: 7 });
}

/** The reverse. Null when the bytes are no tile. */
export function unpackTile(packed: Uint8Array): TerrainTile | null {
  let bytes: Buffer;
  try {
    bytes = inflateRawSync(packed, { maxOutputLength: 4_000_000 });
  } catch {
    return null;
  }
  // Seventeen bits to a cell, and a tile is a square.
  const size = Math.round(Math.sqrt((bytes.length * 8) / 17));
  const cells = size * size;
  if (size < 1 || bytes.length !== cells * 2 + Math.ceil(cells / 8)) return null;
  const feet = new Int16Array(cells);
  const water = new Uint8Array(cells);
  let rowStart = 0;
  for (let row = 0; row < size; row++) {
    let height = rowStart;
    for (let column = 0; column < size; column++) {
      const cell = row * size + column;
      const step = (bytes[cell] as number) | ((bytes[cells + cell] as number) << 8);
      height += step >= 0x8000 ? step - 0x1_0000 : step;
      if (column === 0) rowStart = height;
      feet[cell] = height * HEIGHT_STEP_FEET;
      water[cell] = ((bytes[cells * 2 + (cell >> 3)] as number) >> (cell & 7)) & 1;
    }
  }
  return { size, feet, water };
}

/** Fills a new pack beside its place and puts it there when it is whole. */
export class TerrainPackWriter {
  private readonly path: string;
  private readonly part: string;
  private readonly db: DatabaseSync;
  private readonly insert: StatementSync;
  private written = 0;

  constructor(path: string) {
    this.path = path;
    this.part = `${path}.part`;
    rmSync(this.part, { force: true });
    this.db = new DatabaseSync(this.part);
    this.db.exec('pragma journal_mode = off; pragma synchronous = off;');
    this.db.exec(`
      create table meta (key text primary key, value text not null) strict;
      create table tile (level integer not null, south integer not null, west integer not null, cells blob not null, primary key (level, south, west)) strict, without rowid;
      begin;`);
    this.insert = this.db.prepare('insert into tile (level, south, west, cells) values (?, ?, ?, ?)');
  }

  tile(level: number, south: number, west: number, tile: TerrainTile): void {
    this.insert.run(level, south, west, packTile(tile));
    this.written += 1;
  }

  /** How many tiles there are now. */
  get count(): number {
    return this.written;
  }

  finish(info: PackInfo): void {
    const meta = this.db.prepare('insert into meta (key, value) values (?, ?)');
    meta.run('format', String(TERRAIN_PACK_FORMAT));
    meta.run('name', info.name);
    meta.run('source', info.source);
    meta.run('created', info.created);
    meta.run('coverage', JSON.stringify(info.coverage));
    this.db.exec('commit;');
    this.db.close();
    renameSync(this.part, this.path);
  }

  /** Leave no half pack behind. */
  abandon(): void {
    try {
      this.db.close();
    } catch {
      // It was closed already.
    }
    rmSync(this.part, { force: true });
  }
}

function checkCoverage(text: string): CoverageBox[] | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length === 0) return null;
  for (const box of value) {
    if (typeof box !== 'object' || box === null) return null;
    const { south, west, north, east } = box as Record<string, unknown>;
    if (![south, west, north, east].every((edge) => Number.isInteger(edge)) || !((south as number) < (north as number)) || !((west as number) < (east as number))) return null;
  }
  return value as CoverageBox[];
}

/** The most tiles that are kept unpacked: about 40 KB each. A screen at the widest range of the finest level shows some fifty. */
const MOST_TILES = 400;

/** An open pack. It never throws at whoever draws: a tile that cannot be read is one that nothing is known of, and is said once in the log. */
export class TerrainPack implements TerrainSource {
  readonly info: PackInfo;
  private readonly db: DatabaseSync;
  private readonly select: StatementSync;
  private readonly log: (message: string) => void;
  private readonly kept = new Map<string, TerrainTile | 'sea' | null>();
  private complained = false;

  private constructor(db: DatabaseSync, info: PackInfo, log: (message: string) => void) {
    this.db = db;
    this.info = info;
    this.log = log;
    this.select = db.prepare('select cells from tile where level = ? and south = ? and west = ?');
  }

  static open(path: string, log: (message: string) => void = () => {}): TerrainPack {
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(path, { readOnly: true });
    } catch (error) {
      throw new TerrainPackError(`${path} could not be opened: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      const meta = new Map(db.prepare('select key, value from meta').all().map((row) => [String(row['key']), String(row['value'])]));
      if (meta.get('format') !== String(TERRAIN_PACK_FORMAT)) throw new TerrainPackError(`${path} is a terrain pack of another version (${meta.get('format') ?? 'none'}). Make it again with tools/terrain.mjs.`);
      const coverage = checkCoverage(meta.get('coverage') ?? '');
      if (coverage === null) throw new TerrainPackError(`${path} does not say what part of the earth it covers`);
      return new TerrainPack(db, { name: meta.get('name') ?? '', source: meta.get('source') ?? '', created: meta.get('created') ?? '', coverage }, log);
    } catch (error) {
      db.close();
      if (error instanceof TerrainPackError) throw error;
      throw new TerrainPackError(`${path} is no terrain pack: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Whether every degree of a tile is in one of the boxes. A tile at the edge, of which only a part is known, is left to another pack. */
  private covers(south: number, west: number, degrees: number): boolean {
    for (let lat = south; lat < south + degrees; lat++) {
      for (let lon = west; lon < west + degrees; lon++) {
        if (!this.info.coverage.some((box) => lat >= box.south && lat < box.north && lon >= box.west && lon < box.east)) return false;
      }
    }
    return true;
  }

  tile(level: number, south: number, west: number): TerrainTile | 'sea' | null {
    const key = `${level} ${south} ${west}`;
    const kept = this.kept.get(key);
    if (kept !== undefined) {
      // Asked for again: it is the last to go.
      this.kept.delete(key);
      this.kept.set(key, kept);
      return kept;
    }
    const tile = this.read(level, south, west);
    this.kept.set(key, tile);
    if (this.kept.size > MOST_TILES) this.kept.delete(this.kept.keys().next().value as string);
    return tile;
  }

  private read(level: number, south: number, west: number): TerrainTile | 'sea' | null {
    const { tileDegrees } = TERRAIN_LEVELS[level] ?? { tileDegrees: 0 };
    if (tileDegrees === 0 || !this.covers(south, west, tileDegrees)) return null;
    try {
      const cells = this.select.get(level, south, west)?.['cells'];
      if (cells === undefined) return 'sea';
      const tile = cells instanceof Uint8Array ? unpackTile(cells) : null;
      if (tile === null) throw new Error('its cells are damaged');
      return tile;
    } catch (error) {
      if (!this.complained) this.log(`terrain pack "${this.info.name}": tile ${level}/${south}/${west} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      this.complained = true;
      return null;
    }
  }

  close(): void {
    this.kept.clear();
    this.db.close();
  }
}
