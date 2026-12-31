/**
 * What the simulator's page asks for and what it shows (PROTOCOL.md, section 2.8).
 *
 * A command comes from a display, so it is checked here before anything acts on it.
 *
 * Pure types and checks; world.ts does the rest.
 */

import type { AircraftKind, FlightPhase } from './flight.ts';
import { AIRCRAFT_KINDS } from './flight.ts';
import type { Intruder, TrafficDensity } from './traffic.ts';
import { INTRUDERS, TRAFFIC_DENSITIES } from './traffic.ts';
import type { WeatherKind } from './weather.ts';
import { WEATHERS } from './weather.ts';

/** How many times as fast as the clock the simulated world can go. */
export const RATES = [1, 2, 4, 8] as const;
export type Rate = (typeof RATES)[number];

export type WorldCommand =
  | { do: 'pause'; on: boolean }
  | { do: 'rate'; rate: Rate }
  /**
   * Put the aircraft at a place: an identifier (`SLI`), an airport (`KSNA`), one of its runways
   * (`KSNA 20R`), or with nothing where the active flight plan begins. `on` the runway it stands;
   * in the air it flies at the altitude it is told to, towards the next waypoint of the plan if
   * the plan begins there.
   */
  | { do: 'place'; at: string; on: 'runway' | 'air' }
  | { do: 'takeoff' }
  | { do: 'aircraft'; kind: AircraftKind }
  | { do: 'altitude'; feet: number }
  | { do: 'speed'; knots: number }
  /** The heading bug, in degrees magnetic, as a hand on its knob would set it. */
  | { do: 'heading'; magnetic: number }
  | { do: 'heading-mode'; on: boolean }
  | { do: 'wind'; fromTrue: number; knots: number }
  | { do: 'weather'; kind: WeatherKind }
  | { do: 'traffic'; density: TrafficDensity }
  | { do: 'intruder'; from: Intruder };

export interface WorldState {
  paused: boolean;
  rate: Rate;
  /** UTC in the simulated world, milliseconds since the Unix epoch. */
  time: number;
  aircraft: {
    kind: AircraftKind;
    phase: FlightPhase;
    lat: number;
    lon: number;
    /** Where that is, in words: `12 NM east of KPSP`. Empty where no airport is known near. */
    near: string;
    altitudeFt: number;
    heightFt: number;
    headingMag: number;
    trackMag: number;
    groundSpeedKt: number;
    tasKt: number;
    verticalSpeedFpm: number;
  };
  told: { altitudeFt: number; tasKt: number; bugMag: number; headingMode: boolean };
  wind: { fromTrue: number; knots: number };
  weather: { kind: WeatherKind; storms: number; nearest: { distanceNm: number; bearingMag: number } | null; pictureAgeS: number | null };
  traffic: { density: TrafficDensity; count: number; nearest: { distanceNm: number; bearingMag: number; relativeAltitudeFt: number } | null; alert: 'ta' | 'ra' | null };
  /** The highest ground at the aircraft, and where that is known from. Null: no terrain is loaded, or none for this place. */
  terrain: { feet: number; water: boolean } | null;
  /** Why the last command could not be carried out, in a sentence. Null after one that was. */
  refused: string | null;
}

const oneOf = <T extends string>(value: unknown, choices: readonly T[]): T | null => (choices.includes(value as T) ? (value as T) : null);
const number = (value: unknown, low: number, high: number): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= low && value <= high ? value : null);

/** A place as it can be typed: letters, digits and one blank. */
const PLACE = /^[A-Z0-9]{0,6}( [A-Z0-9]{1,4})?$/;

/** Check a command that came from a display. Null for anything that is not one. */
export function checkWorldCommand(value: unknown): WorldCommand | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const given = value as Record<string, unknown>;
  switch (given['do']) {
    case 'pause':
    case 'heading-mode':
      return typeof given['on'] === 'boolean' ? { do: given['do'], on: given['on'] } : null;
    case 'rate': {
      const rate = RATES.find((each) => each === given['rate']);
      return rate === undefined ? null : { do: 'rate', rate };
    }
    case 'place': {
      const at = typeof given['at'] === 'string' ? given['at'].trim().toUpperCase().replace(/\s+/g, ' ') : null;
      const on = oneOf(given['on'], ['runway', 'air']);
      return at === null || on === null || !PLACE.test(at) ? null : { do: 'place', at, on };
    }
    case 'takeoff':
      return { do: 'takeoff' };
    case 'aircraft': {
      const kind = oneOf(given['kind'], AIRCRAFT_KINDS);
      return kind === null ? null : { do: 'aircraft', kind };
    }
    case 'altitude': {
      const feet = number(given['feet'], -1000, 60_000);
      return feet === null ? null : { do: 'altitude', feet };
    }
    case 'speed': {
      const knots = number(given['knots'], 0, 1000);
      return knots === null ? null : { do: 'speed', knots };
    }
    case 'heading': {
      const magnetic = number(given['magnetic'], 0, 360);
      return magnetic === null ? null : { do: 'heading', magnetic };
    }
    case 'wind': {
      const fromTrue = number(given['fromTrue'], 0, 360);
      const knots = number(given['knots'], 0, 200);
      return fromTrue === null || knots === null ? null : { do: 'wind', fromTrue, knots };
    }
    case 'weather': {
      const kind = oneOf(given['kind'], WEATHERS);
      return kind === null ? null : { do: 'weather', kind };
    }
    case 'traffic': {
      const density = oneOf(given['density'], TRAFFIC_DENSITIES);
      return density === null ? null : { do: 'traffic', density };
    }
    case 'intruder': {
      const from = oneOf(given['from'], INTRUDERS);
      return from === null ? null : { do: 'intruder', from };
    }
    default:
      return null;
  }
}
