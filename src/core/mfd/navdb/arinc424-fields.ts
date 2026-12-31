/**
 * The small pieces every ARINC 424 record is read with: a run of columns, a
 * number written in digits, a position, a variation. See `arinc424.ts` for
 * the format and for what is read from it.
 *
 * None of these throws. A field that is blank, or is not what it should be,
 * gives null, and whoever asked decides whether the record can do without it.
 */

import type { Position } from '../../geo/position.ts';

/** The characters of columns `from` to `to`, counted from 1, both included. */
export function columns(line: string, from: number, to: number): string {
  return line.slice(from - 1, to);
}

export function trimmed(line: string, from: number, to: number): string {
  return columns(line, from, to).trim();
}

/** A whole number written in digits only, or null for blanks and for anything else. */
export function digits(text: string): number | null {
  return /^\d+$/.test(text) ? Number(text) : null;
}

/** A signed whole number such as `-0124`, or null. */
export function signedDigits(text: string): number | null {
  const match = /^(-?)(\d+)$/.exec(text.trim());
  if (!match) return null;
  return match[1] === '-' ? -Number(match[2]) : Number(match[2]);
}

/** A number written in tenths, as courses and distances are: `1959` is 195.9. */
export function tenths(text: string): number | null {
  const value = digits(text);
  return value === null ? null : value / 10;
}

function angle(match: RegExpExecArray, limit: number, negative: string): number | null {
  const degrees = Number(match[2]);
  const minutes = Number(match[3]);
  const seconds = Number(match[4]) + Number(match[5]) / 100;
  if (minutes >= 60 || seconds >= 60) return null;
  const value = degrees + minutes / 60 + seconds / 3600;
  if (value > limit) return null;
  return match[1] === negative ? -value : value;
}

/** `N33403238`: degrees, minutes, seconds and hundredths of a second. */
export function latitude(text: string): number | null {
  const match = /^([NS])(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(text);
  return match ? angle(match, 90, 'S') : null;
}

/** `W117520564` */
export function longitude(text: string): number | null {
  const match = /^([EW])(\d{3})(\d{2})(\d{2})(\d{2})$/.exec(text);
  return match ? angle(match, 180, 'W') : null;
}

/** The latitude and longitude that begin at column `from`, nineteen characters in all. */
export function position(line: string, from: number): Position | null {
  const lat = latitude(columns(line, from, from + 8));
  const lon = longitude(columns(line, from + 9, from + 18));
  return lat === null || lon === null ? null : { lat, lon };
}

/** `E0120` is 12.0 degrees east. Blank, or `T` for a station laid out to true north, gives null. */
export function variation(text: string): number | null {
  const match = /^([EW])(\d{4})$/.exec(text);
  if (!match) return null;
  const value = Number(match[2]) / 10;
  return match[1] === 'W' ? -value : value;
}

/** An identifier the unit can take: letters and digits, no longer than `longest`. */
export function identifier(text: string, longest: number): string | null {
  return text.length >= 1 && text.length <= longest && /^[A-Z0-9]+$/.test(text) ? text : null;
}

/**
 * An altitude in feet. `03000` is 3,000 feet, `FL280` is 28,000, `-0050` is
 * fifty feet below the sea. Blank, `UNKNN` and whatever else gives null.
 */
export function altitude(text: string): number | null {
  const level = /^FL(\d{3})$/.exec(text);
  if (level) return Number(level[1]) * 100;
  return /^-?\d+$/.test(text) ? Number(text) : null;
}

/** A line that claims to be a record that is read, and is not a usable one. */
export interface ArincRefusal {
  type: 'refused';
  /** Which kind of record it claimed to be, or `line` for a line too short to be any. */
  what: 'airport' | 'runway' | 'vhf' | 'ndb' | 'waypoint' | 'airway' | 'leg' | 'localizer' | 'airspace' | 'line';
  reason: string;
  /** The airway the record belongs to, where that much could be read. */
  airway?: string;
  /** The procedure the record belongs to, where that much could be read. */
  procedure?: { airport: string; region: string; kind: 'sid' | 'star' | 'approach'; ident: string };
  /** The airspace the record belongs to, where that much could be read. */
  airspaceOf?: { airspace: 'controlled' | 'restrictive'; region: string; code: string; designation: string };
}

export function refuse(what: ArincRefusal['what'], reason: string, of: Pick<ArincRefusal, 'airway' | 'procedure' | 'airspaceOf'> = {}): ArincRefusal {
  return { type: 'refused', what, reason, ...of };
}
