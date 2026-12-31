/**
 * Made-up weather around the simulated aircraft: storms that grow, move with the wind
 * and die, the picture the ground radars give of them every five minutes, and their
 * lightning.
 *
 * It is there so that the weather pages of the map gauge have something true to
 * themselves to show: what the radar picture has at a place, the lightning has too, and
 * both move on as the time goes by. It does nothing to the aircraft.
 *
 * Pure and repeatable, as the flight model is.
 */

import type { LightningStrike, RadarPicture, WeatherData, WeatherSensor } from '../bus/sensors.ts';
import { RAIN_LEVEL_DBZ } from '../bus/sensors.ts';
import { advance, bearingTrue, wrap360 } from '../geo/course.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';
import { Chance } from './chance.ts';

/**
 *   clear      nothing
 *   scattered  single thunderstorms here and there
 *   line       a line of them across the way ahead, two hundred miles long
 *   rain       wide rain with a few storms in it
 */
export const WEATHERS = ['clear', 'scattered', 'line', 'rain'] as const;
export type WeatherKind = (typeof WEATHERS)[number];

interface Storm {
  position: Position;
  /** How old it is and how old it gets, in seconds. */
  age: number;
  life: number;
  /** The echo in its middle at its height. */
  peakDbz: number;
  /** How far from the middle the echo has fallen to six tenths, along the storm and across it. */
  alongNm: number;
  acrossNm: number;
  /** Which way it is drawn out, degrees true. */
  lies: number;
}

/** The ground radars give a new picture this often. */
export const PICTURE_EVERY_MS = 5 * 60_000;
/** A strike is remembered this long: the display's red bolt speaks of the last three minutes. */
export const STRIKES_KEPT_MS = 3 * 60_000;
const CELL_DEGREES = 0.04;
/** How far the picture reaches from the aircraft, north and south, and east and west. */
const REACH_LAT = 7;
const REACH_LON = 9;
/** A storm that is farther off than this is forgotten. */
const GONE_NM = 330;
/** A storm has lightning from this echo on. */
const LIGHTNING_DBZ = 46;
const STEPS_PER_SECOND = 1;

export class Weather implements WeatherSensor {
  private readonly chance: Chance;
  private kind: WeatherKind;
  private storms: Storm[] = [];
  private picture: RadarPicture | null = null;
  private struck: LightningStrike[] = [];
  private now = 0;
  /** The wind the storms go with: where they go to, and how fast. */
  private driftTrue = 60;
  private driftKt = 22;
  private waiting = 0;
  /** The storms are to be made when it is known where the aircraft is. */
  private fresh = true;

  constructor(seed: number = 1, kind: WeatherKind = 'clear') {
    this.chance = new Chance(seed);
    this.kind = kind;
  }

  get scenario(): WeatherKind {
    return this.kind;
  }

  get stormCount(): number {
    return this.storms.length;
  }

  /** Another weather, made round the aircraft at once, with a new picture of it. */
  choose(kind: WeatherKind): void {
    this.kind = kind;
    this.clear();
  }

  /** Begin again: the aircraft has been put somewhere else. */
  clear(): void {
    this.storms = [];
    this.struck = [];
    this.picture = null;
    this.fresh = true;
  }

  /** Time has passed: it is now `now` (UTC in the simulated world), and the aircraft is here and goes that way. */
  step(seconds: number, now: number, around: Position, trackTrue: number, wind: { fromTrue: number; knots: number }): void {
    this.now = now;
    // Storms go with the wind higher up: to the right of the wind the aircraft has, and faster.
    this.driftTrue = wrap360(wind.fromTrue + 180 + 20);
    this.driftKt = 12 + wind.knots * 0.7;
    if (this.fresh) {
      this.fresh = false;
      this.make(around, trackTrue);
      this.photograph(around);
    }
    // Storms are slow: they are moved once a second, however often the aircraft is.
    this.waiting += seconds;
    if (this.waiting < 1 / STEPS_PER_SECOND) return;
    const passed = this.waiting;
    this.waiting = 0;
    for (const storm of this.storms) {
      storm.age += passed;
      storm.position = advance(storm.position, this.driftTrue, (this.driftKt * passed) / 3600);
      this.strike(storm, passed);
    }
    const alive = this.storms.filter((storm) => storm.age < storm.life && distanceNm(storm.position, around) < GONE_NM);
    // One that dies has a daughter beside it, on the side the storms go to; one that is left behind has a new one ahead.
    for (const storm of this.storms) {
      if (alive.includes(storm)) continue;
      const near = distanceNm(storm.position, around) < GONE_NM;
      const position = near ? advance(storm.position, this.driftTrue + this.chance.between(-60, 60), this.chance.between(4, 14)) : advance(around, trackTrue + this.chance.between(-70, 70), this.chance.between(120, 220));
      alive.push({ ...this.storm(position, storm.lies), age: 0 });
    }
    this.storms = alive;
    this.struck = this.struck.filter(({ at }) => now - at < STRIKES_KEPT_MS && at <= now);
    if (this.picture === null || now - this.picture.issuedAt >= PICTURE_EVERY_MS || now < this.picture.issuedAt) this.photograph(around);
  }

  private storm(position: Position, lies: number): Storm {
    const { chance } = this;
    const size = chance.between(2.6, 6);
    const life = chance.between(35, 95) * 60;
    return { position, age: chance.between(0.15, 0.7) * life, life, peakDbz: chance.between(46, 62), alongNm: size * chance.between(1, 1.9), acrossNm: size, lies };
  }

  private make(around: Position, trackTrue: number): void {
    const { chance } = this;
    if (this.kind === 'scattered') {
      // More of them near, where they are looked at, than their share of the ground.
      for (let i = 0; i < 26; i++) this.storms.push(this.storm(advance(around, chance.between(0, 360), 12 + 190 * chance.next() ** 1.3), chance.between(0, 180)));
    } else if (this.kind === 'line') {
      const middle = advance(around, trackTrue, 65);
      const lies = wrap360(trackTrue + 90 + chance.between(-25, 25));
      for (let along = -110; along <= 110; along += 8) {
        const place = advance(advance(middle, lies, along), lies + 90, chance.spread() * 4 + (along * along) / 900);
        this.storms.push({ ...this.storm(place, lies), peakDbz: chance.between(50, 64) });
      }
      // Behind the line the rain it has left.
      for (let along = -80; along <= 80; along += 40) this.storms.push(this.shield(advance(advance(middle, lies, along), trackTrue, 28), lies, 24));
    } else if (this.kind === 'rain') {
      for (let i = 0; i < 7; i++) this.storms.push(this.shield(advance(around, trackTrue + chance.between(-90, 90), chance.between(10, 110)), chance.between(20, 70), chance.between(22, 42)));
      for (let i = 0; i < 8; i++) this.storms.push({ ...this.storm(advance(around, trackTrue + chance.between(-80, 80), chance.between(20, 110)), chance.between(0, 180)), peakDbz: chance.between(42, 52) });
    }
  }

  /** Wide rain: no heavier than moderate anywhere, and long-lived. */
  private shield(position: Position, lies: number, size: number): Storm {
    return { position, age: 3600, life: 5 * 3600, peakDbz: this.chance.between(30, 37), alongNm: size * 1.5, acrossNm: size, lies };
  }

  /** The echo in the middle of a storm now: it grows, stays and falls. */
  private static strength(storm: Storm): number {
    return storm.peakDbz * Math.min(1, Math.sin((Math.PI * storm.age) / storm.life) ** 0.35);
  }

  private strike(storm: Storm, seconds: number): void {
    const dbz = Weather.strength(storm);
    if (dbz < LIGHTNING_DBZ) return;
    // From one in two minutes in a storm that has just begun to flash to two or three a minute in a great one.
    let expected = ((0.5 + (dbz - LIGHTNING_DBZ) * 0.12) * seconds) / 60;
    while (this.chance.next() < expected) {
      expected -= 1;
      const place = advance(advance(storm.position, storm.lies, this.chance.spread() * storm.alongNm * 0.45), storm.lies + 90, this.chance.spread() * storm.acrossNm * 0.45);
      this.struck.push({ lat: place.lat, lon: place.lon, at: this.now });
    }
  }

  /** The ground radars make their picture. */
  private photograph(around: Position): void {
    const south = Math.max(-90, Math.floor((around.lat - REACH_LAT) / CELL_DEGREES) * CELL_DEGREES);
    const west = Math.floor((around.lon - REACH_LON) / CELL_DEGREES) * CELL_DEGREES;
    const rows = Math.round((2 * REACH_LAT) / CELL_DEGREES);
    const columns = Math.round((2 * REACH_LON) / CELL_DEGREES);
    const echo = new Float32Array(rows * columns);
    for (const storm of this.storms) {
      const strength = Weather.strength(storm);
      const reach = Math.max(storm.alongNm, storm.acrossNm) * 1.9;
      const narrow = Math.max(0.1, Math.cos((storm.position.lat * Math.PI) / 180));
      const [sin, cos] = [Math.sin((storm.lies * Math.PI) / 180), Math.cos((storm.lies * Math.PI) / 180)];
      const row = (storm.position.lat - south) / CELL_DEGREES;
      const column = (storm.position.lon - west) / CELL_DEGREES;
      const [up, across] = [reach / 60 / CELL_DEGREES, reach / 60 / CELL_DEGREES / narrow];
      for (let y = Math.max(0, Math.floor(row - up)); y < Math.min(rows, row + up); y++) {
        for (let x = Math.max(0, Math.floor(column - across)); x < Math.min(columns, column + across); x++) {
          const north = (y + 0.5 - row) * CELL_DEGREES * 60;
          const east = (x + 0.5 - column) * CELL_DEGREES * 60 * narrow;
          const along = (north * cos + east * sin) / storm.alongNm;
          const side = (east * cos - north * sin) / storm.acrossNm;
          const dbz = strength * Math.exp(-(along * along + side * side) / 2);
          const cell = y * columns + x;
          if (dbz > (echo[cell] as number)) echo[cell] = dbz;
        }
      }
    }
    const levels = new Uint8Array(echo.length);
    const roughness = this.chance.next() * 1000;
    for (let cell = 0; cell < echo.length; cell++) {
      if ((echo[cell] as number) < 8) continue;
      // Real rain is ragged: up to eight dBZ more or less than the smooth shape.
      const dbz = (echo[cell] as number) + 16 * (ragged(Math.floor(cell / columns), cell % columns, roughness) - 0.5);
      let level = 0;
      for (const least of RAIN_LEVEL_DBZ) if (dbz >= least) level += 1;
      levels[cell] = level;
    }
    this.picture = { issuedAt: this.now, south, west, cellDegrees: CELL_DEGREES, rows, columns, levels };
  }

  /** The storm nearest to a place, for whoever sits at the controls. */
  nearest(from: Position): { distanceNm: number; bearingTrue: number; dbz: number } | null {
    let found: { distanceNm: number; bearingTrue: number; dbz: number } | null = null;
    for (const storm of this.storms) {
      const distance = distanceNm(from, storm.position);
      if (found === null || distance < found.distanceNm) found = { distanceNm: distance, bearingTrue: bearingTrue(from, storm.position), dbz: Weather.strength(storm) };
    }
    return found;
  }

  read(): WeatherData & { strikes: readonly LightningStrike[] } {
    return { now: this.now, radar: this.picture, strikes: this.struck };
  }
}

/** A number from 0 to 1 for a cell that has something of its neighbours': half of it the cell's own, half of a wider pattern. */
function ragged(row: number, column: number, seed: number): number {
  const wide = 3;
  const [y, x] = [row / wide, column / wide];
  const [y0, x0] = [Math.floor(y), Math.floor(x)];
  const [fy, fx] = [y - y0, x - x0];
  const at = (r: number, c: number): number => scattered(r, c, seed);
  const smooth = (at(y0, x0) * (1 - fx) + at(y0, x0 + 1) * fx) * (1 - fy) + (at(y0 + 1, x0) * (1 - fx) + at(y0 + 1, x0 + 1) * fx) * fy;
  return smooth * 0.65 + scattered(row, column, seed + 77) * 0.35;
}

/** A number from 0 to 1 that a cell has always, and that says nothing of its neighbours'. */
function scattered(row: number, column: number, seed: number): number {
  let h = Math.imul(row + 0x4f1b, 0x9e3779b1) ^ Math.imul(column + 0x1c3d, 0x85ebca77) ^ Math.imul(Math.floor(seed * 1000), 0xc2b2ae3d);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 4_294_967_296;
}
