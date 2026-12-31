/**
 * The map display on a bench by itself, and its screen read back, for tests.
 *
 * Its letters are proportional, so there are no cells to look at: a line of
 * text is read from left to right, each time as the widest letter whose picture
 * stands there with a clear column behind it. Four clear columns or more are a
 * blank (between two ones there are three). What is found is what is on the glass: a letter the unit cut off at
 * the edge of a box does not read as one.
 */

import assert from 'node:assert/strict';

import { Cockpit } from '../../../src/core/mfd/aircraft/port.ts';
import { AvionicsBus } from '../../../src/core/mfd/bus/bus.ts';
import type { GpsLineMessage } from '../../../src/core/mfd/bus/gps-line.ts';
import { advance as along } from '../../../src/core/geo/course.ts';
import type { Position } from '../../../src/core/geo/position.ts';
import type { BitmapFont } from '../../../src/core/mfd/glass/font.ts';
import type { Frame } from '../../../src/core/mfd/glass/frame.ts';
import { BOLD, THIN } from '../../../src/core/mfd/display/font.ts';
import type { Box } from '../../../src/core/mfd/display/furniture.ts';
import { MapDisplay, START_UP_MS } from '../../../src/core/mfd/display/unit.ts';
import type { NavAirport, NavData, NavPlace } from '../../../src/core/mfd/navdb/navdata.ts';
import { MemoryNavData } from '../../../src/core/mfd/navdb/navdata.ts';
import { MemoryStore } from '../../../src/core/mfd/unit/contract.ts';

const at = (frame: Frame, x: number, y: number): number => (x < 0 || y < 0 || x >= frame.width || y >= frame.height ? -1 : (frame.pixels[y * frame.width + x] ?? -1));

/** Each letter of a font as the columns of its picture that have ink, one number for each column. */
const lettersOf = new Map<BitmapFont, Array<{ character: string; columns: number[] }>>();
function letters(font: BitmapFont): Array<{ character: string; columns: number[] }> {
  let found = lettersOf.get(font);
  if (found === undefined) {
    found = font.characters.flatMap((character) => {
      const glyph = font.glyph(character);
      if (glyph === undefined || glyph.width === 0) return [];
      const columns = Array.from({ length: glyph.width }, (_, x) => glyph.rows.reduce((bits, row, y) => (y + glyph.y < font.cellHeight ? bits | (((row >> x) & 1) << (y + glyph.y)) : bits), 0));
      while (columns[0] === 0) columns.shift();
      while (columns.at(-1) === 0) columns.pop();
      return [{ character, columns }];
    });
    found.sort((a, b) => b.columns.length - a.columns.length);
    lettersOf.set(font, found);
  }
  return found;
}

/** The text in one colour whose top row is `y`, from `left` to `right`. A picture that is no letter reads as `?`. */
export function readText(frame: Frame, y: number, left: number, right: number, ink: number, font: BitmapFont = BOLD): string {
  const column = (x: number): number => {
    let bits = 0;
    if (x > right) return 0;
    for (let row = 0; row < font.cellHeight; row++) if (at(frame, x, y + row) === ink) bits |= 1 << row;
    return bits;
  };
  let text = '';
  let clear = 0;
  for (let x = left; x <= right; ) {
    if (column(x) === 0) {
      clear++;
      x++;
      continue;
    }
    if (clear >= 4 && text !== '') text += ' ';
    clear = 0;
    const letter = letters(font).find(({ columns }) => columns.every((bits, i) => column(x + i) === bits) && column(x + columns.length) === 0);
    if (letter !== undefined) {
      text += letter.character;
      x += letter.columns.length;
    } else {
      text += '?';
      while (x <= right && column(x) !== 0) x++;
    }
  }
  return text;
}

/** The text in a data box of the map page, its label included. The small unit behind a value is left out by `right`. */
export function boxText(frame: Frame, [left, right, top]: Box, before: number = 1): string {
  return readText(frame, top + 2, left + 1, right - before, 0);
}

/** The boxes of the map page: where they are, and how much of the right end is the unit. */
export const MAP_BOXES = {
  distance: [[2, 82, 2, 15], 14],
  range: [[2, 86, 204, 217], 14],
  track: [[2, 63, 219, 232], 1],
  speed: [[65, 130, 219, 232], 14],
  position: [[132, 315, 219, 232], 1],
} as const satisfies Record<string, readonly [Box, number]>;

export function mapBox(frame: Frame, name: keyof typeof MAP_BOXES): string {
  const [box, unit] = MAP_BOXES[name];
  return boxText(frame, box, unit);
}

/** The text of the box over the middle of the map, or empty when there is no box. */
export function messageText(frame: Frame): string {
  // The box begins at row 107; its text five rows lower, black on white. Beside the letters stand the two sides of its frame.
  if (at(frame, 160, 109) !== 1) return '';
  return readText(frame, 112, 30, 290, 0).replace(/^\? | \?$/g, '');
}

// ------------------------------------------------------------------ the bench

export const HERE: Position = { lat: 38.6, lon: -95.8 };

export const place = (kind: NavPlace['kind'], ident: string, position: Position, more: Partial<NavPlace> = {}): NavPlace => ({
  kind, ident, region: 'K3', airport: '', position, name: '', frequency: null, variation: null, elevation: null, navaidClass: '', landingSystem: false, ...more,
});
export const airport = (ident: string, position: Position, name: string, use: NavAirport['use'] = 'civil'): NavAirport => ({
  place: place('airport', ident, position, { name }), use, ifr: null, towered: null, longestRunwayFeet: null, longestRunwaySurface: null, runways: [], city: '', state: '', ends: [], frequencies: [],
});

/** A database round one place: an airport five miles off, and a VOR further away. */
export const NAV = new MemoryNavData({
  airports: [airport('53K', along(HERE, 315, 5.1), 'OSAGE CITY MUN')],
  places: [place('vor', 'EMP', along(HERE, 200, 22), { name: 'EMPORIA', navaidClass: 'VTHW' })],
  info: { source: 'TEST', cycle: '0111', coverage: 'US', effective: '2001-10-04', expires: '2001-11-01' },
});

export const FLYING: GpsLineMessage = {
  position: HERE, groundSpeedKt: 174, trackTrue: 250, trackMag: 244, variationEast: 6, mode: 'leg',
  active: { ident: 'EWK', position: along(HERE, 250, 78.2), distanceNm: 78.2, bearingMag: 244, desiredTrackMag: 244, crossTrackNm: 0 }, route: null,
};

export class Bench {
  readonly unit: MapDisplay;
  readonly bus = new AvionicsBus();
  readonly cockpit = new Cockpit();
  readonly store: MemoryStore;
  now = Date.UTC(2026, 11, 28, 12, 0, 0);

  constructor(options: { nav?: NavData | null; store?: MemoryStore; quickStart?: boolean } = {}) {
    this.store = options.store ?? new MemoryStore();
    this.unit = new MapDisplay({ quickStart: options.quickStart === true });
    this.unit.connect({ aircraft: this.cockpit, bus: this.bus, store: this.store, ...(options.nav === null ? {} : { nav: options.nav ?? NAV }) });
    this.advance(0);
  }

  /** What the GPS sends again every second, and when it last did. */
  private feeding: { message: GpsLineMessage; at: number } | null = null;

  /** Send a message now and every second from now on, as a GPS does; with null, fall silent. */
  feed(message: GpsLineMessage | null): void {
    this.feeding = message === null ? null : { message, at: this.now };
    if (message !== null) this.send(message);
  }

  advance(ms: number): void {
    for (let left = ms; left > 0; left -= 50) {
      this.now += Math.min(50, left);
      if (this.feeding !== null && this.now - this.feeding.at >= 1000) {
        this.feeding.at = this.now;
        this.bus.gps.send(this.feeding.message);
      }
      this.unit.tick({ now: this.now });
    }
    if (ms === 0) this.unit.tick({ now: this.now });
  }

  press(control: string): void {
    this.unit.control({ control, action: 'down' });
    this.unit.control({ control, action: 'up' });
    this.advance(0);
  }

  /** A button held down for a time, as a display reports it: down, and every 100 ms that it still is. */
  hold(control: string, ms: number, release = true): void {
    this.unit.control({ control, action: 'down' });
    for (let held = 100; held <= ms; held += 100) {
      this.advance(100);
      this.unit.control({ control, action: 'hold' });
    }
    if (release) this.unit.control({ control, action: 'up' });
    this.advance(0);
  }

  turn(control: string, steps: number): void {
    this.unit.control({ control, action: 'turn', steps });
    this.advance(0);
  }

  /** Switched on and both displays acknowledged. */
  toMap(): this {
    this.press('POWER');
    this.advance(START_UP_MS);
    this.press('KEY1');
    this.press('KEY1');
    assert.equal(this.unit.page, 'map');
    return this;
  }

  send(message: GpsLineMessage = FLYING): void {
    this.bus.gps.send(message);
    this.advance(0);
  }

  get frame(): Frame {
    return this.unit.frame();
  }

  get message(): string {
    return messageText(this.frame);
  }

  /** The names of the lamps that are lit. */
  get lit(): string[] {
    return Object.entries(this.unit.lamps()).filter(([, lit]) => lit).map(([name]) => name);
  }

  /** What a soft label says, its two lines with a blank between them, or empty: there is none beside that key. */
  softLabel(slot: 1 | 2 | 3 | 4 | 5): string {
    const top = 56 + 33 * (slot - 1);
    const frame = this.frame;
    if (colourAt(frame, 269, top + 1) !== 1 || colourAt(frame, 269, top + 27) !== 1 || colourAt(frame, 267, top + 10) !== 0 || colourAt(frame, 313, top + 2) !== 1) return '';
    const one = readText(frame, top + 11, 268, 314, 0, THIN);
    return /^[A-Z ]+$/.test(one) ? one : `${readText(frame, top + 5, 268, 314, 0, THIN)} ${readText(frame, top + 16, 268, 314, 0, THIN)}`;
  }
}

export const colourAt = (frame: Frame, x: number, y: number): number => frame.pixels[y * frame.width + x] as number;
