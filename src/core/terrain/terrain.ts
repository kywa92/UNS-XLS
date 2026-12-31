/**
 * The ground under a map: how high it is, and where there is water.
 *
 * The earth is cut into tiles of whole degrees. A tile has the highest ground in
 * each of its cells, because what is drawn from it is looked at to see what stands
 * in the way. There are three levels, so that a map of two thousand miles does not
 * read a cell for every half mile of it; a cell of a coarser level is as high as the
 * highest of those it is made of.
 *
 * Who has the tiles is another matter: a `TerrainSource`. The host reads them from
 * files (src/host/terrain), a test makes them up.
 *
 * Pure: no Node, no browser.
 */

/** A level of detail: how many degrees a tile of it covers, both ways. */
export interface TerrainLevel {
  tileDegrees: number;
  /** The width of its cells in nautical miles, from north to south. A finer source can have finer ones at the first level. */
  cellNm: number;
}

export const TERRAIN_LEVELS: readonly TerrainLevel[] = [
  { tileDegrees: 1, cellNm: 0.5 },
  { tileDegrees: 4, cellNm: 2 },
  { tileDegrees: 10, cellNm: 5 },
];

export interface TerrainTile {
  /** Cells along each side. The first is the northernmost of the westernmost column; they go on to the east, row by row. */
  readonly size: number;
  /** The highest ground in each cell, in feet above the sea. */
  readonly feet: Int16Array;
  /** 1 where the cell is water: the sea, or a lake at its height. */
  readonly water: Uint8Array;
}

/**
 * Whoever has tiles. `south` and `west` are the tile's corner, a multiple of the level's tile width.
 * `sea` for a tile that is nothing but sea, null for one that nothing is known of.
 */
export interface TerrainSource {
  tile(level: number, south: number, west: number): TerrainTile | 'sea' | null;
}

/**
 * What a place is, in one number, because a map asks for tens of thousands of them each second:
 * twice the height in feet, and one more where it is water. NO_TERRAIN where nothing is known.
 */
export type Ground = number;
export const NO_TERRAIN: Ground = -0x8000_0000;
export const SEA: Ground = 1;
export const groundFeet = (ground: Ground): number => ground >> 1;
export const isWater = (ground: Ground): boolean => (ground & 1) === 1;

/** The level to draw with where a pixel is so many miles wide: the coarsest whose cells are not much larger than it. */
export function levelFor(nmPerPixel: number): number {
  let level = 0;
  for (let i = 1; i < TERRAIN_LEVELS.length; i++) if ((TERRAIN_LEVELS[i] as TerrainLevel).cellNm <= nmPerPixel * 1.4) level = i;
  return level;
}

/** Reads places from a source, one after the other. The tile of the last one is kept at hand: the next is nearly always in it. */
export class TerrainReader {
  private readonly source: TerrainSource;
  private readonly level: number;
  private readonly degrees: number;
  private south = Number.NaN;
  private west = Number.NaN;
  private tile: TerrainTile | 'sea' | null = null;

  constructor(source: TerrainSource, level: number) {
    this.source = source;
    this.level = Math.min(Math.max(0, level), TERRAIN_LEVELS.length - 1);
    this.degrees = (TERRAIN_LEVELS[this.level] as TerrainLevel).tileDegrees;
  }

  at(lat: number, lon: number): Ground {
    if (!(lat >= -90 && lat <= 90)) return NO_TERRAIN;
    const east = lon >= 180 ? lon - 360 : lon < -180 ? lon + 360 : lon;
    const south = Math.floor(lat / this.degrees) * this.degrees;
    const west = Math.floor(east / this.degrees) * this.degrees;
    if (south !== this.south || west !== this.west) {
      this.south = south;
      this.west = west;
      this.tile = this.source.tile(this.level, south, west);
    }
    const { tile } = this;
    if (tile === null) return NO_TERRAIN;
    if (tile === 'sea') return SEA;
    const { size } = tile;
    const row = Math.min(size - 1, Math.floor(((south + this.degrees - lat) / this.degrees) * size));
    const column = Math.min(size - 1, Math.floor(((east - west) / this.degrees) * size));
    const cell = Math.max(0, row) * size + Math.max(0, column);
    return (tile.feet[cell] as number) * 2 + (tile.water[cell] as number);
  }
}

/** Several sources as one: of two that know a place, the one named first is asked. */
export function layered(sources: readonly TerrainSource[]): TerrainSource {
  return {
    tile(level, south, west) {
      for (const source of sources) {
        const tile = source.tile(level, south, west);
        if (tile !== null) return tile;
      }
      return null;
    },
  };
}
