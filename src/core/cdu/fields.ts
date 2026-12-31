/**
 * Entry helpers shared by pages: the formats of typed values,
 * and the two-line latitude and longitude entry.
 */

import type { TurnSide } from '../geo/path.ts';
import type { Position } from '../geo/position.ts';
import { arcMinutesApart, formatLatitude, formatLongitude, parseLatitudeEntry, parseLongitudeEntry } from '../geo/position.ts';
import type { LskKey } from './keys.ts';
import type { EntryResult, Field } from './page.ts';
import { formatDate, formatTime } from './page.ts';
import { dashes } from './screen.ts';
import type { SystemState } from './system.ts';

/** A waypoint identifier: one to six letters and digits. */
export function isIdentifier(text: string): boolean {
  return /^[A-Z0-9]{1,6}$/.test(text);
}

/**
 * A date typed as six digits, day month year: 1 March 1995 is `010395`.
 * Two-digit years 80 to 99 are read as 19xx, the rest as 20xx.
 */
export function parseDateEntry(text: string): { day: number; month: number; year: number } | null {
  if (!/^\d{6}$/.test(text)) return null;
  const day = Number(text.slice(0, 2));
  const month = Number(text.slice(2, 4));
  const shortYear = Number(text.slice(4, 6));
  if (day < 1 || day > 31 || month < 1 || month > 12) return null;
  return { day, month, year: shortYear >= 80 ? 1900 + shortYear : 2000 + shortYear };
}

/** A time typed as four digits, hours then minutes: `1842`. */
export function parseTimeEntry(text: string): { hours: number; minutes: number } | null {
  if (!/^\d{4}$/.test(text)) return null;
  const hours = Number(text.slice(0, 2));
  const minutes = Number(text.slice(2, 4));
  if (hours > 23 || minutes > 59) return null;
  return { hours, minutes };
}

/** A course typed as one to three digits, 1 to 360, or 0 for north. Null for anything else. */
export function parseCourseEntry(text: string): number | null {
  if (!/^\d{1,3}$/.test(text)) return null;
  const course = Number(text);
  return course > 360 ? null : course % 360;
}

/** A heading, with the side to turn by in front of it where that matters: `205`, `R205`, `L30`. */
export function parseHeadingEntry(text: string): { degrees: number; turn: TurnSide | null } | null {
  const [, side, digits = ''] = /^([LR]?)(\d{1,3})$/.exec(text) ?? [];
  const degrees = parseCourseEntry(digits);
  return degrees === null ? null : { degrees, turn: side === 'L' || side === 'R' ? side : null };
}

/**
 * A number with one decimal, typed as digits of which the last is tenths: `15` is 1.5 and `100` is 10.0. One digit alone is a
 * whole number, `2` for 2.0. The unit has no key for a decimal point.
 */
export function parseTenthsEntry(text: string): number | null {
  if (!/^\d{1,3}$/.test(text)) return null;
  return text.length === 1 ? Number(text) : Number(text) / 10;
}

/** A distance to one side, with its last digit as tenths: `L50` is 5.0 to the left. To the right is positive. */
export function parseSideEntry(text: string): number | null {
  const [, side, digits = ''] = /^([LR])(\d{1,3})$/.exec(text) ?? [];
  const nm = parseTenthsEntry(digits);
  return nm === null ? null : side === 'L' ? -nm + 0 : nm;
}

export interface PositionEntryOptions {
  /** The position on display when entry starts, or null when the field shows dashes. */
  current(): Position | null;
  /** Both coordinates are in. */
  commit(position: Position): void;
  /**
   * Query an entry that is further than this from the displayed value (arc-minutes).
   * The unit's is 10: the coordinate flashes and a second ENTER forces it.
   * Leave undefined for no check (a new waypoint has nothing to compare with).
   */
  queryBeyondArcMinutes?: number;
}

/**
 * Latitude and longitude entry over two lines, as on INITIALIZATION and the
 * waypoint pages. The latitude is typed and entered first (`N334089`), then
 * the longitude (`W1175190`). Starting an entry with E or W goes straight to
 * the longitude, so one coordinate can be corrected alone.
 */
export class PositionEntry {
  private readonly options: PositionEntryOptions;
  /** A latitude that has been entered while the longitude is still to come. */
  private pendingLat: number | null = null;
  /** The entry that was flashed back for a second look. Entering it again forces it. */
  private queried: string | null = null;

  constructor(options: PositionEntryOptions) {
    this.options = options;
  }

  /** The two lines as they should be shown: a pending latitude, the current position, or dashes. */
  lines(): [string, string] {
    const current = this.options.current();
    const lat = this.pendingLat ?? current?.lat ?? null;
    const lon = current?.lon ?? null;
    return [lat === null ? dashes(10) : formatLatitude(lat), lon === null ? dashes(10) : formatLongitude(lon)];
  }

  /** Which line shows the text being typed. */
  entryLine(buffer: string): number {
    const first = buffer[0];
    if (first === 'E' || first === 'W') return 1;
    if (first === 'N' || first === 'S') return 0;
    return this.pendingLat === null ? 0 : 1;
  }

  /** Forget a half-finished entry (the cursor left the field). */
  reset(): void {
    this.pendingLat = null;
    this.queried = null;
  }

  accept(text: string): EntryResult {
    const first = text[0];
    if (first === 'N' || first === 'S') {
      const lat = parseLatitudeEntry(text);
      if (lat === null) return { ok: false, message: 'INVALID LATITUDE' };
      if (this.shouldQuery(text, lat, this.options.current()?.lat)) return { ok: false, message: 'CHECK POSITION' };
      this.pendingLat = lat;
      this.queried = null;
      return { ok: true, stay: true };
    }
    if (first === 'E' || first === 'W') {
      const lon = parseLongitudeEntry(text);
      if (lon === null) return { ok: false, message: 'INVALID LONGITUDE' };
      const lat = this.pendingLat ?? this.options.current()?.lat ?? null;
      if (lat === null) return { ok: false, message: 'ENTER LATITUDE FIRST' };
      if (this.shouldQuery(text, lon, this.options.current()?.lon)) return { ok: false, message: 'CHECK POSITION' };
      this.reset();
      this.options.commit({ lat, lon });
      return { ok: true };
    }
    return { ok: false, message: 'N S E OR W FIRST' };
  }

  /** ENTER with nothing typed: take what is shown. */
  verify(): EntryResult {
    const current = this.options.current();
    const lat = this.pendingLat ?? current?.lat ?? null;
    const lon = current?.lon ?? null;
    if (lat === null || lon === null) return { ok: false };
    this.reset();
    this.options.commit({ lat, lon });
    return { ok: true };
  }

  /** True when this entry should be flashed back instead of accepted (first time only). */
  private shouldQuery(text: string, value: number, shown: number | undefined): boolean {
    const limit = this.options.queryBeyondArcMinutes;
    if (limit === undefined || shown === undefined) return false;
    if (arcMinutesApart(value, shown) <= limit) return false;
    if (this.queried === text) return false; // entered a second time: the pilot means it
    this.queried = text;
    return true;
  }
}

/** The notice for a date or time typed while the simulator sets the unit's clock. */
export const CLOCK_FROM_SIMULATOR = 'TIME IS FROM SIMULATOR';

/**
 * The DATE and GMT fields, as they appear on INITIALIZATION and PLAN 5/8:
 * both on one line select key, right-aligned to `endCol`, date above time.
 * While a simulator is linked the clock is the simulator's,
 * and an entry is refused.
 */
export function clockFields(
  system: SystemState,
  place: { lsk: LskKey; dateRow: number; timeRow: number; endCol: number },
): [Field, Field] {
  const now = (): Date => new Date(system.unitNow());
  const date: Field = {
    id: 'DATE',
    lsk: place.lsk,
    row: place.dateRow,
    col: place.endCol - 8,
    width: 9,
    align: 'right',
    value: () => formatDate(now()),
    accept: (text) => {
      if (system.clockFromSimulator()) return { ok: false, message: CLOCK_FROM_SIMULATOR };
      const entry = parseDateEntry(text);
      if (entry === null || !system.setDate(entry.day, entry.month, entry.year)) {
        return { ok: false, message: 'DATE IS DDMMYY' };
      }
      return { ok: true };
    },
  };
  const time: Field = {
    id: 'GMT',
    lsk: place.lsk,
    row: place.timeRow,
    col: place.endCol - 4,
    width: 5,
    align: 'right',
    value: () => formatTime(now()),
    accept: (text) => {
      if (system.clockFromSimulator()) return { ok: false, message: CLOCK_FROM_SIMULATOR };
      const entry = parseTimeEntry(text);
      if (entry === null || !system.setTime(entry.hours, entry.minutes)) {
        return { ok: false, message: 'GMT IS HHMM' };
      }
      return { ok: true };
    },
  };
  return [date, time];
}
