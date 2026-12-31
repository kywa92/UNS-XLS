/**
 * The AUX function: its cover page, the four map set-up pages, and a page that says
 * what data the unit has.
 *
 * The joystick works them: up and down go from row to row while a row's name is dark. To the right the
 * dark field moves on to the row's values, one after the other, and there up and
 * down change the value; to the left it comes back.
 *
 * The data page is under the key SYSTEM CONFIG. The labels of what is not built, WX SETUP, TRFC SETUP and TERR
 * SETUP, are not drawn.
 *
 * Pure: no Node, no browser.
 */

import { drawGlyph, drawText, textWidth } from '../glass/font.ts';
import type { FrameBuffer } from '../glass/frame.ts';
import { fillCircle } from '../glass/shapes.ts';
import { BOLD, SMALL } from './font.ts';
import type { Box } from './furniture.ts';
import { drawBox, drawCentred, drawJoystickLabel, drawPanel, drawSoftLabel } from './furniture.ts';
import { BOLT, CITY, DIAMOND, drawHelipad, drawReportingPoint, INTERSECTION, MAST, NDB, VOR } from './icons.ts';
import { COLOUR, MAP_RANGES } from './panel.ts';
import type { ItemDef, ItemId, Limits, MapSettings } from './settings.ts';
import { AIRSPACE_ITEMS, copySettings, firstGeneral, firstLimits, LINE_ITEMS, POINT_ITEMS, writeSettings } from './settings.ts';
import type { ButtonEvent, Shared } from './shared.ts';

export const SETTINGS_KEY = 'map.setup';

export type AuxPage = 'cover' | 'setup 1' | 'setup 2' | 'setup 3' | 'setup 4' | 'data';

/** Held longer than this, the joystick goes on by itself on these pages. */
const REPEAT_AFTER_MS = 500;

interface Choice {
  title: string;
  value(settings: MapSettings): string;
  step(settings: MapSettings, direction: 1 | -1): void;
}

function choice<K extends 'orientation' | 'airportName' | 'extendedTrack' | 'rangeRings' | 'declutter' | 'reference'>(title: string, key: K, values: ReadonlyArray<readonly [MapSettings[K], string]>): Choice {
  const index = (settings: MapSettings): number => Math.max(0, values.findIndex(([value]) => value === settings[key]));
  return {
    title,
    value: (settings) => (values[index(settings)] as readonly [MapSettings[K], string])[1],
    step: (settings, direction) => {
      settings[key] = (values[(index(settings) + direction + values.length) % values.length] as readonly [MapSettings[K], string])[0];
    },
  };
}

const YES_NO = [[true, 'YES'], [false, 'NO']] as const;

/**
 * Page 1. Of the systems of coordinates only latitude and longitude is built.
 */
const GENERAL: readonly Choice[] = [
  choice('ORIENTATION', 'orientation', [['north', 'NORTH UP'], ['track', 'TRACK UP']]),
  choice('AIRPORT NAME', 'airportName', [['code', 'ICAO CODE'], ['name', 'AIRPORT NAME'], ['city', 'CITY NAME']]),
  { title: 'COORD SYSTEM', value: () => 'LAT / LONG', step: () => {} },
  choice('EXTENDED TRACK', 'extendedTrack', YES_NO),
  choice('RANGE RINGS', 'rangeRings', YES_NO),
  choice('AUTO DECLUTTER', 'declutter', YES_NO),
  choice('POSITION REF.', 'reference', [['all', 'ALL DATA'], ['vors-airports', 'VORs & AIRPORTS'], ['vors', 'VORs ONLY']]),
];

/** A page of ranges: where its columns begin, and what stands under the table. */
interface RangePage {
  items: readonly ItemDef[];
  /** The left edge of each column and the right edge of the last; without a sample column the second is left out. */
  columns: { item: number; sample: number | null; on: number; off: number; symbol: number; name: number; min: number; end: number };
  top: number;
  /** The first row, and from one row to the next. */
  first: number;
  pitch: number;
  sample: string;
  message: { box: Box; lines: readonly string[] };
  heading: string;
}

const RANGE_PAGES: Readonly<Record<'setup 2' | 'setup 3' | 'setup 4', RangePage>> = {
  'setup 2': {
    items: POINT_ITEMS, columns: { item: 10, sample: 80, on: 108, off: 132, symbol: 156, name: 189, min: 222, end: 256 }, top: 7, first: 41, pitch: 13, sample: 'ICON', heading: 'ICON',
    message: { box: [59, 207, 178, 222], lines: ['Map Setup page (2).', 'Use joystick to adjust', 'point feature zoom levels.'] },
  },
  'setup 3': {
    items: LINE_ITEMS, columns: { item: 3, sample: 87, on: 115, off: 139, symbol: 163, name: 196, min: 229, end: 263 }, top: 20, first: 54, pitch: 13, sample: 'LINE', heading: 'LINE',
    message: { box: [49, 216, 165, 209], lines: ['Map Setup page (3).', 'Use joystick to adjust line', 'and area feature zoom levels.'] },
  },
  'setup 4': {
    items: AIRSPACE_ITEMS, columns: { item: 18, sample: null, on: 99, off: 123, symbol: 147, name: 180, min: 213, end: 247 }, top: 16, first: 50, pitch: 13, sample: '', heading: 'LINE',
    message: { box: [10, 253, 183, 214], lines: ['Map Setup page (4).', 'Use joystick to adjust airspace zoom levels.'] },
  },
};

const ORDER: readonly AuxPage[] = ['setup 1', 'setup 2', 'setup 3', 'setup 4'];

export class AuxPages {
  private readonly shared: Shared;
  private readonly settingsSaved: () => void;
  private current: AuxPage = 'cover';
  /** The settings while they are changed. They count from SAVE & EXIT on. */
  private draft: MapSettings;
  private row = 0;
  /** 0 is the row's name; after it come its values. */
  private column = 0;

  constructor(shared: Shared, settingsSaved: () => void) {
    this.shared = shared;
    this.settingsSaved = settingsSaved;
    this.draft = copySettings(shared.settings);
  }

  get page(): AuxPage {
    return this.current;
  }

  open(): void {
    this.go('cover');
  }

  private go(page: AuxPage): void {
    this.current = page;
    this.row = 0;
    this.column = 0;
    this.shared.stale = true;
  }

  // ------------------------------------------------------------------ controls

  button({ control, action, heldMs }: ButtonEvent): void {
    if (action === 'up' || (action === 'hold' && (heldMs < REPEAT_AFTER_MS || !control.startsWith('JOY_')))) return;
    if (this.current === 'cover') {
      if (control === 'KEY1') {
        this.draft = copySettings(this.shared.settings);
        this.go('setup 1');
      } else if (control === 'KEY5') this.go('data');
      return;
    }
    if (this.current === 'data') {
      if (control === 'KEY1') this.go('cover');
      return;
    }
    switch (control) {
      case 'KEY1':
        this.shared.settings = copySettings(this.draft);
        this.shared.store.set(SETTINGS_KEY, writeSettings(this.draft));
        this.settingsSaved();
        this.go('cover');
        return;
      case 'KEY3':
        if (this.current === 'setup 1') Object.assign(this.draft, firstGeneral());
        else Object.assign(this.draft.limits, firstLimits(RANGE_PAGES[this.current].items));
        break;
      case 'KEY5':
        this.go(ORDER[(ORDER.indexOf(this.current) + 1) % ORDER.length] as AuxPage);
        return;
      case 'JOY_UP':
      case 'JOY_DOWN':
        if (this.column === 0) this.row = Math.min(this.rows - 1, Math.max(0, this.row + (control === 'JOY_DOWN' ? 1 : -1)));
        else this.change(control === 'JOY_UP' ? 1 : -1);
        break;
      case 'JOY_LEFT':
      case 'JOY_RIGHT':
        this.moveAcross(control === 'JOY_RIGHT' ? 1 : -1);
        break;
      default:
        return;
    }
    this.shared.stale = true;
  }

  private get rows(): number {
    return this.current === 'setup 1' ? GENERAL.length : this.rangePage.items.length;
  }

  private get rangePage(): RangePage {
    return RANGE_PAGES[this.current as keyof typeof RANGE_PAGES];
  }

  private moveAcross(direction: 1 | -1): void {
    const last = this.current === 'setup 1' ? 1 : 3;
    let next = this.column + direction;
    // A name that an item cannot have is a dash, and is passed over.
    if (last === 3 && next === 2 && this.rangePage.items[this.row]?.named === false) next += direction;
    this.column = Math.min(last, Math.max(0, next));
  }

  private change(direction: 1 | -1): void {
    if (this.current === 'setup 1') {
      GENERAL[this.row]?.step(this.draft, direction);
      return;
    }
    const { id } = this.rangePage.items[this.row] as { id: ItemId };
    const limits: Limits = this.draft.limits[id];
    const step = <T extends number | null>(values: readonly T[], now: T): T => values[Math.min(values.length - 1, Math.max(0, values.indexOf(now) + direction))] as T;
    if (this.column === 3) limits.min = step(MAP_RANGES, limits.min);
    else {
      const key = this.column === 1 ? 'symbol' : 'name';
      limits[key] = step([null, ...MAP_RANGES], limits[key]);
    }
  }

  // ----------------------------------------------------------------- picture

  draw(frame: FrameBuffer): void {
    frame.clear(COLOUR.blue);
    if (this.current === 'cover') this.drawCover(frame);
    else if (this.current === 'data') this.drawData(frame);
    else {
      drawJoystickLabel(frame, 'EDIT');
      drawSoftLabel(frame, 1, 'SAVE & EXIT');
      drawSoftLabel(frame, 3, 'RESET VALUES');
      drawSoftLabel(frame, 5, 'NEXT');
      if (this.current === 'setup 1') this.drawGeneral(frame);
      else this.drawRanges(frame, this.rangePage);
    }
  }

  private drawCover(frame: FrameBuffer): void {
    drawPanel(frame, [22, 243, 74, 159]);
    drawCentred(frame, BOLD, 'Auxiliary mode cover page.', 22, 243, 79, COLOUR.blue);
    const lines = ['From this page you can:-', '\u2022 Set the parameters relating to the', '   main functions', '\u2022 View data input/output status', 'Press AUX again to view external video.'];
    lines.forEach((line, index) => drawText(frame, SMALL, line, 25, 94 + 13 * index, COLOUR.blue));
    drawSoftLabel(frame, 1, 'MAP SETUP');
    drawSoftLabel(frame, 5, 'SYSTEM CONFIG');
  }

  private drawData(frame: FrameBuffer): void {
    const { info } = this.shared.nav;
    drawPanel(frame, [10, 255, 40, 132]);
    drawCentred(frame, BOLD, 'NAVIGATION DATA', 10, 255, 46, COLOUR.blue);
    frame.hLine(10, 60, 246, COLOUR.blue);
    const lines = info === null ? ['NO DATABASE'] : [`SOURCE: ${info.source}`, `CYCLE: ${info.cycle}`, `COVERAGE: ${info.coverage}`, `EFFECTIVE: ${info.effective ?? '----------'}`, `EXPIRES: ${info.expires ?? '----------'}`];
    lines.forEach((line, index) => drawText(frame, SMALL, line.toUpperCase(), 16, 66 + 13 * index, COLOUR.black));
    drawSoftLabel(frame, 1, 'EXIT');
  }

  private drawMessage(frame: FrameBuffer, box: Box, lines: readonly string[]): void {
    const [left, right, top] = box;
    drawPanel(frame, box);
    lines.forEach((line, index) => {
      if (index === 0) drawCentred(frame, BOLD, line, left, right, top + 4, COLOUR.blue);
      else drawText(frame, SMALL, line, left + 3, top + 8 + 12 * index, COLOUR.blue);
    });
  }

  private drawGeneral(frame: FrameBuffer): void {
    // Digest: x 23 to 242, y 30 to 139; a header and seven rows 13 pixels apart, the second column from x 123.
    drawPanel(frame, [23, 242, 30, 139]);
    frame.vLine(123, 30, 110, COLOUR.black);
    frame.hLine(23, 46, 220, COLOUR.black);
    drawCentred(frame, SMALL, 'ITEM', 23, 123, 35, COLOUR.black);
    drawCentred(frame, SMALL, 'SETTING', 123, 242, 35, COLOUR.black);
    GENERAL.forEach((each, index) => {
      const y = 51 + 13 * index;
      this.drawCell(frame, each.title, 26, y, index, 0);
      this.drawCell(frame, each.value(this.draft), 126, y, index, 1);
    });
    this.drawMessage(frame, [46, 220, 169, 200], ['Map Setup page (1).', 'Use joystick to adjust settings.']);
  }

  /** A text of the table, white on black where the cursor is. */
  private drawCell(frame: FrameBuffer, text: string, x: number, y: number, row: number, column: number): void {
    const chosen = row === this.row && column === this.column;
    if (chosen) frame.fillRect(x - 1, y - 1, textWidth(SMALL, text) + 1, 10, COLOUR.black);
    drawText(frame, SMALL, text, x, y, chosen ? COLOUR.white : COLOUR.black);
  }

  private drawRanges(frame: FrameBuffer, page: RangePage): void {
    const { items, columns, top, first, pitch } = page;
    const bottom = first + pitch * items.length;
    drawPanel(frame, [columns.item, columns.end, top, bottom]);
    frame.hLine(columns.item, first - 5, columns.end - columns.item + 1, COLOUR.black);
    for (const x of [columns.sample, columns.on, columns.symbol, columns.name, columns.min]) if (x !== null) frame.vLine(x, top, bottom - top + 1, COLOUR.black);
    frame.vLine(columns.off, top + 15, bottom - top - 14, COLOUR.black);
    const head = (text: string, left: number, right: number, y: number): void => drawCentred(frame, SMALL, text, left, right, y, COLOUR.black);
    const [above, below] = [top + 5, top + 18];
    head('ITEM', columns.item, columns.sample ?? columns.on, below);
    if (columns.sample !== null) head(page.sample, columns.sample, columns.on, below);
    head('TOPO', columns.on, columns.symbol, above);
    head('ON', columns.on, columns.off, below);
    head('OFF', columns.off, columns.symbol, below);
    head(page.heading, columns.symbol, columns.name, above);
    head('MAX', columns.symbol, columns.name, below);
    head('NAME', columns.name, columns.min, above);
    head('MAX', columns.name, columns.min, below);
    head('MIN', columns.min, columns.end, below);
    items.forEach((item, index) => {
      const y = first + pitch * index;
      this.drawCell(frame, item.title, columns.item + 3, y, index, 0);
      if (columns.sample !== null) drawSample(frame, item.id, (columns.sample + columns.on) >> 1, y + 4);
      for (const [colour, left, right] of [[item.on, columns.on, columns.off], [item.off, columns.off, columns.symbol]] as const) {
        if (colour === null) head('-', left, right, y);
        else drawBox(frame, [left + 4, right - 4, y - 1, y + 8], colour, colour === COLOUR.white ? COLOUR.black : colour);
      }
      const { symbol, name, min } = this.draft.limits[item.id];
      const value = (text: string, left: number, right: number, column: number): void => this.drawCell(frame, text, left + ((right - left + 2 - textWidth(SMALL, text)) >> 1), y, index, column);
      value(symbol === null ? 'OFF' : String(symbol), columns.symbol, columns.name, 1);
      value(!item.named ? '-' : name === null ? 'OFF' : String(name), columns.name, columns.min, 2);
      value(String(min), columns.min, columns.end, 3);
    });
    this.drawMessage(frame, page.message.box, page.message.lines);
  }
}

/** What stands for an item in the second column of pages 2 and 3. */
function drawSample(frame: FrameBuffer, id: ItemId, x: number, y: number): void {
  const { black } = COLOUR;
  switch (id) {
    case 'airports': fillCircle(frame, x, y, 4, black); return;
    case 'vors': drawGlyph(frame, VOR, x, y, black); return;
    case 'ndbs': drawGlyph(frame, NDB, x, y, black); return;
    case 'ints': drawGlyph(frame, INTERSECTION, x, y, black); return;
    case 'cities': drawGlyph(frame, CITY, x, y, black); return;
    case 'obstacles': drawGlyph(frame, MAST, x, y, black); return;
    case 'lightning': drawGlyph(frame, BOLT, x, y, black); return;
    case 'helipads': drawHelipad(frame, x, y, black); return;
    case 'traffic': drawGlyph(frame, DIAMOND, x, y, black); return;
    case 'vrps': drawReportingPoint(frame, x, y, black); return;
    case 'airways': for (const dx of [-6, -1, 4]) frame.fillRect(x + dx, y - 1, 3, 3, black); return;
    case 'majorRoads': frame.hLine(x - 6, y - 1, 13, black); frame.hLine(x - 6, y + 2, 13, black); return;
    case 'primeRoads': frame.fillRect(x - 6, y - 1, 13, 2, black); return;
    case 'otherRoads':
    case 'water': frame.hLine(x - 6, y, 13, black); return;
    case 'railroads': frame.hLine(x - 6, y, 13, black); for (const dx of [-4, 0, 4]) frame.vLine(x + dx, y - 2, 5, black); return;
    default: // an area has no sample
  }
}
