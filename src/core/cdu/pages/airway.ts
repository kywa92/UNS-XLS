/**
 * AIRWAY: the waypoints of an airway, to choose where it is left.
 *
 *        012345678901234567890123
 *    1  |   AIRWAY J501    1/2   |
 *    2  |TO RZS ?       FR HQM   |   L1 and R1
 *    3  |   ZONAL          HQM31 |   L2 and R2
 *    4  |   BSR            TOU   |   L2 and R2, second press
 *    5  |   PESCA          FINGS |
 *    6  |   PYE            ZESNB |
 *    7  |   NIECE          CAFTA |
 *    8  |   COPPO          YZP   |
 *    9  |   OED            MOCA1 |   L5 and R5
 *   10  |SELECT ENDING WPT       |
 *
 * It is opened from a flight plan's page by an entry such as `#J501`. FR is the
 * waypoint where the airway is joined: it is in the plan already and stays where
 * it is. TO is where the airway is left, and it goes with the cursor: a line
 * select key beside a waypoint makes that one TO. What lies from FR to TO is
 * yellow, and ENTER puts it into the plan. BACK leaves without doing so.
 *
 * What the page lists, sixteen to a page, down the left column and then the right:
 *
 *   - the whole line of the airway, in the order the data has it;
 *   - and, when the ending is known as the page opens (`#J501+RZS`, or an entry
 *     made on a stretch that is in the plan already), that stretch once more,
 *     after the airway's own pages, in the order it is flown. The page opens there.
 *
 * So the first may be `1/2` and the second `3/3` for the same airway.
 */

import { alongLine } from '../../navdb/airways.ts';
import type { LskKey } from '../keys.ts';
import type { EntryResult, Field, Page, PageContext } from '../page.ts';
import { drawField } from '../page.ts';
import type { ScreenBuilder } from '../screen.ts';

const FIRST_ROW = 2;
/** Rows 2 to 9 of each column. */
const ROWS = 8;
const PAGE_SIZE = 2 * ROWS;
/** Where each column has its FR or TO, where its identifiers start, and how many characters they have room for. */
const COLUMNS = [
  { side: 'L', tag: 0, ident: 3, room: 12 },
  { side: 'R', tag: 15, ident: 18, room: 6 },
] as const;

function slotField(page: number, slot: number): string {
  return `S${page}_${slot}`;
}

function inPages(list: readonly number[]): number[][] {
  const pages: number[][] = [];
  for (let start = 0; start < list.length; start += PAGE_SIZE) pages.push(list.slice(start, start + PAGE_SIZE));
  return pages;
}

export interface AirwayPageOptions {
  /** The airway's name, for the title. */
  airway: string;
  /** The identifiers of the fixes of the line, from end to end, in the order the data has them. */
  fixes: readonly string[];
  /** The fix where the airway is joined, by its number in `fixes`. */
  from: number;
  /** The fix where it is left, if that is known as the page opens. */
  to: number | null;
  /**
   * ENTER on the ending waypoint: put the stretch from `from` to `to` into the plan.
   * False when the plan cannot hold it. Nothing has changed then, and the page stays.
   */
  merge(to: number, ctx: PageContext): boolean;
  /** The stretch is in the plan, and this page has closed. */
  merged(ctx: PageContext): void;
}

export class AirwayPage implements Page {
  readonly id = 'AIRWAY';
  private readonly options: AirwayPageOptions;
  /** What each page lists: fixes by their number. */
  private readonly pages: number[][];
  private pageIndex: number;
  /** The ending waypoint. Until one is chosen it is the waypoint where the airway is joined. */
  private to: number;

  constructor(options: AirwayPageOptions) {
    this.options = options;
    const whole = options.fixes.map((_, fix) => fix);
    this.pages = inPages(whole);
    this.to = options.to ?? options.from;
    if (this.to === options.from) {
      this.pageIndex = Math.floor(options.from / PAGE_SIZE);
    } else {
      // The stretch that is known already, after the airway's own pages. The page opens where its ending is.
      this.pages.push(...inPages(alongLine(whole, options.from, this.to)));
      this.pageIndex = this.pages.length - 1;
    }
  }

  private listed(): readonly number[] {
    return this.pages[this.pageIndex] ?? [];
  }

  /** The cursor on the page that is showing, for the ending waypoint: none if that page does not list it. */
  private cursorForEnding(): string | null {
    const slot = this.listed().indexOf(this.to);
    return slot < 0 ? null : slotField(this.pageIndex, slot);
  }

  /** ENTER on a waypoint: the airway is left there. */
  private choose(fix: number, ctx: PageContext): EntryResult | void {
    // The waypoint where the airway is joined is no ending: there would be nothing to put into the plan.
    if (fix === this.options.from) return { ok: false };
    if (!this.options.merge(fix, ctx)) {
      ctx.nav.notice('FPL FULL');
      return { ok: false };
    }
    ctx.nav.close();
    this.options.merged(ctx);
  }

  fields(ctx: PageContext): Field[] {
    const list = this.listed();
    // TO goes with the cursor.
    for (const [slot, fix] of list.entries()) if (ctx.cursorFieldId === slotField(this.pageIndex, slot)) this.to = fix;

    return list.map((fix, slot): Field => {
      const column = COLUMNS[slot < ROWS ? 0 : 1];
      const row = FIRST_ROW + (slot % ROWS);
      const id = slotField(this.pageIndex, slot);
      const ident = this.options.fixes[fix] ?? '';
      // Under the cursor the identifier is a question: `RZS ?`. Five letters in the right column leave no room for the space.
      const asked = ident.length + 2 <= column.room ? `${ident} ?` : `${ident}?`;
      const here = ctx.cursorFieldId === id;
      const typing = here && ctx.buffer.length > 0;
      return {
        id,
        lsk: `${column.side}${Math.floor((row + 1) / 2)}` as LskKey,
        row,
        col: column.ident,
        // The cursor is as wide as what it covers.
        width: typing ? Math.min(ctx.buffer.length, column.room) : here ? asked.length : ident.length,
        value: () => ident,
        cursorText: () => asked,
        // A waypoint of the list is chosen, not typed over.
        accept: () => ({ ok: false, message: 'SELECT WITH LINE KEY' }),
        verify: () => this.choose(fix, ctx),
        // BACK: out of the page, and the plan stays as it was.
        cycle: () => ctx.nav.close(),
      };
    });
  }

  /** The page opens with the cursor on the ending waypoint: the one named in the entry, or else the one where the airway is joined. */
  initialCursor(): string | null {
    return this.cursorForEnding();
  }

  /** PRV and NXT: the other pages. The cursor stays with the ending waypoint, so a page that does not list it has none. */
  onStep(delta: number, ctx: PageContext): boolean {
    const count = this.pages.length;
    this.pageIndex = (this.pageIndex + delta + count) % count;
    ctx.nav.setCursor(this.cursorForEnding());
    return true;
  }

  render(b: ScreenBuilder, ctx: PageContext): void {
    const fields = this.fields(ctx);
    const { airway, from } = this.options;
    b.text(1, 3, 'AIRWAY', 'white').text(1, 10, airway, 'green').text(1, 18, `${this.pageIndex + 1}/${this.pages.length}`, 'white');

    const first = Math.min(from, this.to);
    const last = Math.max(from, this.to);
    this.listed().forEach((fix, slot) => {
      const field = fields[slot];
      if (!field) return;
      const column = COLUMNS[slot < ROWS ? 0 : 1];
      const here = ctx.cursorFieldId === field.id;
      // Until an ending is chosen, the cursor is on the waypoint where the airway is joined, and asks whether that is it.
      const tag = fix === this.to && (fix !== from || here) ? 'TO' : fix === from ? 'FR' : '';
      if (tag) b.text(field.row, column.tag, tag, 'yellow');
      drawField(b, ctx, field, fix >= first && fix <= last ? 'yellow' : 'green');
      b.marker(column.side, Number(field.lsk[1]));
    });

    b.text(10, 0, 'SELECT ENDING WPT', 'white');
  }
}
