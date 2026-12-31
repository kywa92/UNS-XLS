/**
 * What a map gauge hears from the aircraft's own sensors: the traffic computer and
 * the receiver of weather.
 *
 * A real multi-function display has a wire from each of these beside the one from the
 * GPS, and works none of it out itself: which aircraft is a threat is the traffic
 * computer's judgement, and where it rains is the ground radars'. So it is here. Who is
 * at the other end, the built-in simulator, X-Plane or MSFS, the gauge does not know.
 *
 * Pure, and it knows no gauge.
 */

// ------------------------------------------------------------------ traffic

/** How much of a threat an aircraft is: the four classes TCAS shows. */
export type Threat = 'other' | 'proximate' | 'ta' | 'ra';

export interface TrafficTarget {
  /** The same for one aircraft as long as it is followed. */
  id: number;
  distanceNm: number;
  /** From the nose of the aircraft, clockwise in degrees. Null: the direction is not known, as happens to the antenna of a real one. */
  bearingRelative: number | null;
  /** Above the aircraft, or below it if negative. Null for one that does not say how high it is. */
  relativeAltitudeFt: number | null;
  /** Climbing or descending at more than 500 feet a minute. */
  trend: 'up' | 'down' | 'level';
  threat: Threat;
}

/** What the traffic computer is doing. `test` shows one of each symbol. */
export type TrafficMode = 'off' | 'standby' | 'test' | 'ta-only' | 'ta-ra' | 'failed';

export interface TrafficData {
  mode: TrafficMode;
  /** Which way the nose points, degrees true: what the bearings are counted from. */
  headingTrue: number;
  targets: readonly TrafficTarget[];
}

export interface TrafficSensor {
  read(): TrafficData;
  /** The switch on the display: it sets what the computer does. */
  select(mode: 'off' | 'standby' | 'test' | 'on'): void;
}

// ------------------------------------------------------------------ weather

/** How hard it rains, as the ground radars' picture has it: the four colours, and nought for none. */
export type RainLevel = 0 | 1 | 2 | 3 | 4;

/** The least echo of each level in dBZ, from the first on. */
export const RAIN_LEVEL_DBZ: readonly number[] = [15, 30, 40, 50];

/** In the place of a level: no radar sees there. */
export const NOT_SEEN = 255;

/** One picture of the ground radars, as the receiver has it: old by some minutes, and coarse. */
export interface RadarPicture {
  /** When it was made, UTC in the simulated world, milliseconds since the Unix epoch. */
  issuedAt: number;
  south: number;
  west: number;
  /** The width of a cell in degrees, both ways. */
  cellDegrees: number;
  rows: number;
  columns: number;
  /** A RainLevel for each cell, or NOT_SEEN, row by row from the south-west corner. */
  levels: Uint8Array;
}

/** What falls at a place by a picture. Null where no radar sees: outside the picture, and in the gaps it has. */
export function rainAt(picture: RadarPicture, lat: number, lon: number): RainLevel | null {
  const row = Math.floor((lat - picture.south) / picture.cellDegrees);
  // East of its western edge, also where the date line runs through the picture.
  const column = Math.floor(((((lon - picture.west) % 360) + 360) % 360) / picture.cellDegrees);
  if (row < 0 || row >= picture.rows || column >= picture.columns) return null;
  const level = picture.levels[row * picture.columns + column] ?? NOT_SEEN;
  return level === NOT_SEEN ? null : (level as RainLevel);
}

export interface LightningStrike {
  lat: number;
  lon: number;
  /** UTC in the simulated world, milliseconds since the Unix epoch. */
  at: number;
}

export interface WeatherData {
  /** The time in the simulated world, from which the age of everything else is counted. */
  now: number;
  /** Null: no picture has come yet. */
  radar: RadarPicture | null;
  /** The strikes of the last three minutes, the oldest first. Null: nothing that hears lightning is installed. */
  strikes: readonly LightningStrike[] | null;
}

export interface WeatherSensor {
  read(): WeatherData;
}

/** The sensors a gauge is wired to. Null: that one is not installed. */
export interface Sensors {
  traffic: TrafficSensor | null;
  weather: WeatherSensor | null;
}

export const NO_SENSORS: Sensors = Object.freeze({ traffic: null, weather: null });
