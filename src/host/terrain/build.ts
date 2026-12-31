/**
 * Makes a terrain pack (pack.ts) from grids of heights and the outlines of land and
 * lakes. Run by tools/terrain.mjs.
 *
 * Where the sea is, two sources say, and neither is right by itself. The survey's grid
 * has the height nought for the sea, and for some land that is no higher. The outline
 * of the coast is drawn for maps, and is off by half a mile in places. So a cell is sea
 * when its height is nought and it lies outside the coast, or all its neighbours are at
 * nought too: a bay the outline leaves out. A lake is water wherever its outline says so,
 * at the height the grid has for it.
 */

import type { TerrainTile } from '../../core/terrain/terrain.ts';
import { TERRAIN_LEVELS } from '../../core/terrain/terrain.ts';
import type { HeightGrid, Path } from './files.ts';
import { NO_HEIGHT } from './files.ts';
import type { CoverageBox, PackInfo } from './pack.ts';
import { TerrainPackWriter } from './pack.ts';

const FEET_PER_METRE = 3.280_84;

/** Which cells of a row lie inside a set of outlines, by the even-odd rule: an island in a lake is a ring inside a ring. */
export class Outlines {
  /** The edges that cross each degree of latitude, as four numbers each, from the south pole on. */
  private readonly bands: number[][] = Array.from({ length: 180 }, () => []);

  constructor(rings: Iterable<Path>) {
    for (const ring of rings) {
      for (let i = 0; i + 3 < ring.length; i += 2) {
        const [x0, y0, x1, y1] = [ring[i], ring[i + 1], ring[i + 2], ring[i + 3]] as [number, number, number, number];
        if (y0 === y1) continue;
        const last = Math.min(179, Math.floor(Math.max(y0, y1) + 90));
        for (let band = Math.max(0, Math.floor(Math.min(y0, y1) + 90)); band <= last; band++) (this.bands[band] as number[]).push(x0, y0, x1, y1);
      }
    }
  }

  /** Mark the cells of the row at this latitude whose middle is inside: `out` begins at `west` and has `perDegree` cells to a degree. */
  row(lat: number, west: number, perDegree: number, out: Uint8Array): void {
    out.fill(0);
    const edges = this.bands[Math.min(179, Math.max(0, Math.floor(lat + 90)))] as number[];
    const crossings: number[] = [];
    for (let i = 0; i < edges.length; i += 4) {
      const y0 = edges[i + 1] as number;
      const y1 = edges[i + 3] as number;
      if (y0 <= lat === y1 <= lat) continue;
      const x0 = edges[i] as number;
      crossings.push(x0 + ((lat - y0) * ((edges[i + 2] as number) - x0)) / (y1 - y0));
    }
    crossings.sort((a, b) => a - b);
    for (let i = 0; i + 1 < crossings.length; i += 2) {
      const from = Math.max(0, Math.ceil(((crossings[i] as number) - west) * perDegree - 0.5));
      const to = Math.min(out.length, Math.ceil(((crossings[i + 1] as number) - west) * perDegree - 0.5));
      if (to > from) out.fill(1, from, to);
    }
  }
}

/** One coarse level while it is being filled: as many rows as its tiles are high, all the way across. */
class CoarseBand {
  readonly level: number;
  readonly degrees: number;
  private readonly size = 120;
  private readonly columns: number;
  private readonly west: number;
  private feet: Int16Array;
  private wet: Uint16Array;
  private all: Uint16Array;
  south = Number.NaN;

  constructor(level: number, west: number, east: number) {
    this.level = level;
    this.degrees = (TERRAIN_LEVELS[level] as { tileDegrees: number }).tileDegrees;
    this.west = Math.floor(west / this.degrees) * this.degrees;
    this.columns = Math.ceil((east - this.west) / this.degrees) * this.size;
    this.feet = new Int16Array(this.columns * this.size);
    this.wet = new Uint16Array(this.feet.length);
    this.all = new Uint16Array(this.feet.length);
  }

  begin(south: number): void {
    this.south = south;
    this.feet.fill(-0x8000);
    this.wet.fill(0);
    this.all.fill(0);
  }

  add(lat: number, lon: number, feet: number, water: number): void {
    const row = Math.min(this.size - 1, Math.floor(((this.south + this.degrees - lat) / this.degrees) * this.size));
    const cell = row * this.columns + Math.floor(((lon - this.west) / this.degrees) * this.size);
    if (feet > (this.feet[cell] as number)) this.feet[cell] = feet;
    this.wet[cell] = (this.wet[cell] as number) + water;
    this.all[cell] = (this.all[cell] as number) + 1;
  }

  /** Every tile that has any ground in it. */
  *tiles(): Generator<{ west: number; tile: TerrainTile }> {
    const { size } = this;
    for (let start = 0; start < this.columns; start += size) {
      const feet = new Int16Array(size * size);
      const water = new Uint8Array(size * size);
      let ground = false;
      for (let row = 0; row < size; row++) {
        for (let column = 0; column < size; column++) {
          const from = row * this.columns + start + column;
          const to = row * size + column;
          const all = this.all[from] as number;
          // A cell that is mostly water is water, and keeps the height of the shore: what stands up is still said.
          water[to] = all === 0 || (this.wet[from] as number) * 2 >= all ? 1 : 0;
          feet[to] = all === 0 ? 0 : (this.feet[from] as number);
          if (water[to] === 0 || feet[to] !== 0) ground = true;
        }
      }
      if (ground) yield { west: this.west + (start / size) * this.degrees, tile: { size, feet, water } };
    }
  }
}

export interface PackSources {
  /** Grids that do not overlap. */
  grids: readonly HeightGrid[];
  land: Outlines;
  lakes: Outlines;
}

export interface PackReport {
  tiles: number[];
  /** Cells of each kind at the finest level. */
  cells: { land: number; lake: number; sea: number };
  highestFeet: number;
  lowestFeet: number;
}

export function buildTerrainPack(path: string, info: Omit<PackInfo, 'coverage'>, sources: PackSources, progress: (done: number) => void = () => {}): PackReport {
  const { grids, land, lakes } = sources;
  const report: PackReport = { tiles: TERRAIN_LEVELS.map(() => 0), cells: { land: 0, lake: 0, sea: 0 }, highestFeet: Number.NEGATIVE_INFINITY, lowestFeet: Number.POSITIVE_INFINITY };
  const boxOf = (grid: HeightGrid): CoverageBox => ({ south: grid.north - grid.rows / grid.perDegree, west: grid.west, north: grid.north, east: grid.west + grid.columns / grid.perDegree });
  const coverage = grids.map(boxOf);
  const west = Math.min(...coverage.map((box) => box.west));
  const east = Math.max(...coverage.map((box) => box.east));
  const north = Math.max(...coverage.map((box) => box.north));
  const south = Math.min(...coverage.map((box) => box.south));
  const coarse = [new CoarseBand(1, west, east), new CoarseBand(2, west, east)];
  const writer = new TerrainPackWriter(path);

  const flush = (band: CoarseBand): void => {
    if (Number.isNaN(band.south)) return;
    for (const { west: corner, tile } of band.tiles()) {
      writer.tile(band.level, band.south, corner, tile);
      report.tiles[band.level] = (report.tiles[band.level] as number) + 1;
    }
  };

  try {
    // From the north to the south, a degree at a time: the coarse levels fill as they go.
    for (let degree = north - 1; degree >= south; degree--) {
      for (const band of coarse) {
        const corner = Math.floor(degree / band.degrees) * band.degrees;
        if (corner !== band.south) {
          flush(band);
          band.begin(corner);
        }
      }
      for (const grid of grids) {
        const box = boxOf(grid);
        if (degree < box.south || degree >= box.north) continue;
        const { perDegree, columns } = grid;
        // A row more above and below, for the neighbours.
        const metres = Array.from({ length: perDegree + 2 }, () => new Int16Array(columns).fill(NO_HEIGHT));
        const first = (grid.north - degree - 1) * perDegree;
        for (let row = -1; row <= perDegree; row++) if (first + row >= 0 && first + row < grid.rows) grid.row(first + row, metres[row + 1] as Int16Array);
        const insideLand = new Uint8Array(columns);
        const insideLake = new Uint8Array(columns);
        const feet = new Int16Array(perDegree * columns);
        const water = new Uint8Array(perDegree * columns);
        for (let row = 0; row < perDegree; row++) {
          const lat = degree + 1 - (row + 0.5) / perDegree;
          land.row(lat, grid.west, perDegree, insideLand);
          lakes.row(lat, grid.west, perDegree, insideLake);
          const [above, here, below] = [metres[row], metres[row + 1], metres[row + 2]] as [Int16Array, Int16Array, Int16Array];
          const flat = (value: number | undefined): boolean => value === undefined || value === 0 || value === NO_HEIGHT;
          for (let column = 0; column < columns; column++) {
            const metre = here[column] as number;
            const atSea = metre === NO_HEIGHT || (metre === 0 && (insideLand[column] === 0 || (flat(above[column]) && flat(below[column]) && flat(here[column - 1]) && flat(here[column + 1]))));
            const height = atSea ? 0 : Math.ceil(metre * FEET_PER_METRE);
            const wet = atSea || insideLake[column] === 1 ? 1 : 0;
            const cell = row * columns + column;
            feet[cell] = height;
            water[cell] = wet;
            if (atSea) report.cells.sea += 1;
            else {
              if (wet === 1) report.cells.lake += 1;
              else report.cells.land += 1;
              if (height > report.highestFeet) report.highestFeet = height;
              if (height < report.lowestFeet) report.lowestFeet = height;
            }
            for (const band of coarse) band.add(lat, grid.west + (column + 0.5) / perDegree, height, wet);
          }
        }
        for (let start = 0; start < columns; start += perDegree) {
          const tile = { size: perDegree, feet: new Int16Array(perDegree * perDegree), water: new Uint8Array(perDegree * perDegree) };
          let ground = false;
          for (let row = 0; row < perDegree; row++) {
            const from = row * columns + start;
            tile.feet.set(feet.subarray(from, from + perDegree), row * perDegree);
            tile.water.set(water.subarray(from, from + perDegree), row * perDegree);
          }
          for (let cell = 0; cell < tile.feet.length && !ground; cell++) ground = tile.water[cell] === 0 || tile.feet[cell] !== 0;
          if (!ground) continue;
          writer.tile(0, degree, grid.west + start / perDegree, tile);
          report.tiles[0] = (report.tiles[0] as number) + 1;
        }
      }
      progress((north - degree) / (north - south));
    }
    for (const band of coarse) flush(band);
    writer.finish({ ...info, coverage });
  } catch (error) {
    writer.abandon();
    throw error;
  }
  return report;
}
