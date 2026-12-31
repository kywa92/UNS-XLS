/**
 * The ground radars' picture, put together from what X-Plane says of places one after the
 * other.
 *
 * X-Plane goes over the country round the aircraft and says of each place how much falls
 * there. It is not written down which places it takes, in what order, how far apart they are
 * or how far out it goes. So nothing is taken for granted here: every place is put into the
 * cell it lies in, a picture is made of what is known, and what nothing has been heard of
 * says so, as a stretch of country that no radar sees does.
 *
 * What X-Plane gives is a ratio, and the display has four levels of an echo in dBZ. Nobody
 * says how the one goes with the other. LEAST_RATIO is this project's own scale, and the one
 * place to change it when it has been held against X-Plane's own map. Its upper three steps are
 * those at which the radar that Laminar has published for its Baron changes from green to
 * yellow, to red and to magenta (github.com/X-Plane/RDR-2000, wxr_antenna.frag), taken as if
 * the strength of an echo there and the ratio here were one thing. The first step is lower than
 * the one of that radar, because radars on the ground see light rain that one in the nose of an
 * aircraft does not.
 *
 * Pure: no Node, no browser.
 */

import type { RadarPicture, RainLevel, WeatherData, WeatherSensor } from '../bus/sensors.ts';
import { NOT_SEEN } from '../bus/sensors.ts';
import type { Position } from '../geo/position.ts';
import type { RainPoint } from '../sim/types.ts';

/** The least ratio of each level, from light rain on. */
export const LEAST_RATIO: readonly number[] = [0.1, 0.6, 0.75, 0.88];

/** Two minutes of arc: about as fine as the datalink's own picture. */
const CELLS_PER_DEGREE = 30;
/** How far a picture reaches from the aircraft, in whole degrees north and south, and east and west. */
const REACH_LAT = 6;
const REACH_LON = 8;
/**
 * The first picture is made this long after the first word of rain, and then there is a new one every minute. While
 * X-Plane still goes over country that it had not spoken of, a picture is out of date sooner: then as often as at first.
 */
export const FILLING_EVERY_MS = 10_000;
export const PICTURE_EVERY_MS = 60_000;
/** So many cells that were not known of before are worth another picture: a corner of a degree. */
const WORTH_A_PICTURE = 100;
/**
 * What is said of one cell within this time, counted from the first word of it, is about one moment, and the greatest counts.
 * The next word after that takes the place of all of it, or rain that has stopped would never be gone from the picture.
 */
const ONE_SWEEP_MS = 20_000;
/** What was said of a cell longer ago than this is no longer believed. */
const GOOD_FOR_MS = 15 * 60_000;
/** A cell that nothing was said of takes the level of the nearest one that is no more than so many cells away: the places may be farther apart than the cells. */
const BRIDGED = 2;

/** One degree of latitude by one of longitude. */
interface Square {
  levels: Uint8Array;
  /** Since when each cell has had what it has: the first word of the sweep that it is from, by the clock in the room. */
  at: Float64Array;
}

/** The level of a ratio. */
export function rainLevel(ratio: number): RainLevel {
  let level = 0;
  for (const least of LEAST_RATIO) if (ratio >= least) level += 1;
  return level as RainLevel;
}

export class RadarMosaic implements WeatherSensor {
  private readonly squares = new Map<number, Square>();
  private picture: RadarPicture | null = null;
  /** How much of the picture says something, from 0 to 1. Null: there is no picture yet. */
  seen: number | null = null;
  private now = 0;
  private around: Position | null = null;
  /** When the first word came, and when the last picture was made, by the clock in the room; and how many cells have been spoken of since that were not known. */
  private began: number | null = null;
  private madeAt: number | null = null;
  private fresh = 0;

  /** Forget everything: the simulator is gone. */
  clear(): void {
    this.squares.clear();
    this.picture = null;
    this.seen = null;
    this.around = null;
    this.began = null;
    this.madeAt = null;
    this.fresh = 0;
  }

  /** How many square degrees something is known of. */
  get held(): number {
    return this.squares.size;
  }

  /** What falls at these places. Nothing is taken of country that is too far away to be in a picture soon, and nothing before it is known where the aircraft is. */
  hear(points: readonly RainPoint[], room: number): void {
    if (this.around === null) return;
    const corner = cornerOf(this.around);
    for (const { lat, lon, ratio } of points) {
      const south = Math.min(89, Math.floor(lat));
      const west = Math.min(179, Math.floor(lon));
      if (!isNear(corner, south, west)) continue;
      const square = this.square(south, west);
      const row = Math.min(CELLS_PER_DEGREE - 1, Math.floor((lat - south) * CELLS_PER_DEGREE));
      const column = Math.min(CELLS_PER_DEGREE - 1, Math.floor((lon - west) * CELLS_PER_DEGREE));
      const cell = row * CELLS_PER_DEGREE + column;
      const level = rainLevel(ratio);
      const before = square.levels[cell] as number;
      const again = before !== NOT_SEEN && room - (square.at[cell] as number) < ONE_SWEEP_MS;
      square.levels[cell] = again ? Math.max(before, level) : level;
      if (!again) square.at[cell] = room;
      if (before === NOT_SEEN) this.fresh += 1;
      this.began ??= room;
    }
  }

  private square(south: number, west: number): Square {
    const key = squareKey(south, west);
    const there = this.squares.get(key);
    if (there !== undefined) return there;
    const cells = CELLS_PER_DEGREE * CELLS_PER_DEGREE;
    const made = { levels: new Uint8Array(cells).fill(NOT_SEEN), at: new Float64Array(cells) };
    this.squares.set(key, made);
    return made;
  }

  /** It is now `world` (UTC in the simulated world), and the aircraft is here. A picture is made when it is time for one. */
  step(world: number, room: number, around: Position): void {
    this.now = world;
    this.around = around;
    if (this.began === null) return;
    const due = (this.madeAt ?? this.began) + (this.madeAt === null || this.fresh >= WORTH_A_PICTURE ? FILLING_EVERY_MS : PICTURE_EVERY_MS);
    // A picture from the time to come: the simulator's clock was set back. (A second or two is only its clock being read.)
    const setBack = this.picture !== null && this.picture.issuedAt > world + 5000;
    if (room < due && !setBack) return;
    this.madeAt = room;
    this.fresh = 0;
    this.picture = this.make(world, room, around);
    const { levels } = this.picture;
    this.seen = levels.reduce((sum, level) => sum + (level === NOT_SEEN ? 0 : 1), 0) / levels.length;
  }

  private make(world: number, room: number, around: Position): RadarPicture {
    const { south, west } = cornerOf(around);
    const rows = 2 * REACH_LAT * CELLS_PER_DEGREE;
    const columns = 2 * REACH_LON * CELLS_PER_DEGREE;
    const heard = new Uint8Array(rows * columns).fill(NOT_SEEN);
    for (let north = 0; north < 2 * REACH_LAT; north++) {
      for (let east = 0; east < 2 * REACH_LON; east++) {
        const square = this.squares.get(squareKey(south + north, wrapDegree(west + east)));
        if (square === undefined) continue;
        for (let cell = 0; cell < square.levels.length; cell++) {
          if (room - (square.at[cell] as number) > GOOD_FOR_MS) square.levels[cell] = NOT_SEEN;
        }
        for (let row = 0; row < CELLS_PER_DEGREE; row++) {
          const from = row * CELLS_PER_DEGREE;
          heard.set(square.levels.subarray(from, from + CELLS_PER_DEGREE), (north * CELLS_PER_DEGREE + row) * columns + east * CELLS_PER_DEGREE);
        }
      }
    }
    // The country that lies behind is let go of.
    for (const key of this.squares.keys()) if (!isNear({ south, west }, Math.floor(key / 360) - 90, (key % 360) - 180)) this.squares.delete(key);
    return { issuedAt: world, south, west, cellDegrees: 1 / CELLS_PER_DEGREE, rows, columns, levels: bridged(heard, rows, columns) };
  }

  read(): WeatherData {
    // X-Plane does not say where its lightning strikes, so nothing is wired to where a Stormscope would be.
    return { now: this.now, radar: this.picture, strikes: null };
  }
}

/** A cell between others that were heard of takes the level of the nearest: of two as near, the greater. */
function bridged(heard: Uint8Array, rows: number, columns: number): Uint8Array {
  const levels = Uint8Array.from(heard);
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      if (heard[row * columns + column] !== NOT_SEEN) continue;
      for (let far = 1; far <= BRIDGED; far++) {
        let most = -1;
        for (let y = Math.max(0, row - far); y <= Math.min(rows - 1, row + far); y++) {
          for (let x = Math.max(0, column - far); x <= Math.min(columns - 1, column + far); x++) {
            const level = heard[y * columns + x] as number;
            if (level !== NOT_SEEN && level > most) most = level;
          }
        }
        if (most < 0) continue;
        levels[row * columns + column] = most;
        break;
      }
    }
  }
  return levels;
}

/** The south-west corner of the picture for an aircraft that is here. */
function cornerOf(around: Position): { south: number; west: number } {
  return { south: Math.max(-90, Math.min(90 - 2 * REACH_LAT, Math.floor(around.lat) - REACH_LAT)), west: Math.floor(around.lon) - REACH_LON };
}

/** Whether a square degree is in the picture with that corner, or at most one degree beyond its edge: the aircraft moves, and the picture with it. */
function isNear(corner: { south: number; west: number }, south: number, west: number): boolean {
  const east = (((west - corner.west + 1) % 360) + 360) % 360;
  return south >= corner.south - 1 && south <= corner.south + 2 * REACH_LAT && east <= 2 * REACH_LON + 1;
}

const wrapDegree = (degree: number): number => ((((degree + 180) % 360) + 360) % 360) - 180;
const squareKey = (south: number, west: number): number => (south + 90) * 360 + (west + 180);
