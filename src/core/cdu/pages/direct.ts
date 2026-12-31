/**
 * The DIRECT pages, behind the direct-to key.
 *
 *        012345678901234567890123          012345678901234567890123
 *    1  |     DIRECT   1/2       |     1  |  DIR CLOSEST ARP 2/2   |
 *    2  |   KSNA           PWE   |     2  |TO KSNA         034/ 13 |   L1
 *    3  |TO MUSEL          LMN   |     3  |   KNZJ         057/ 17 |   L2
 *    4  |   HEMET          BURKK |     4  |   KSLI         360/ 20 |   L2, second press
 *    5  |   TRM            BDF   |     5  |   KLGB         349/ 23 |
 *    6  |   -----          GSH   |     6  |   KNFG         123/ 32 |
 *    7  |   TBC            KDTW  |     7  |   KCNO         041/ 34 |
 *    8  |   FMN            ***** |     8  |   KLAX         335/ 36 |
 *    9  |   PUB                  |     9  |   KRAL         055/ 39 |
 *   10  |   HLC                  |    10  |   KONT         040/ 39 |   L5, second press
 *
 * The first pages list the active flight plan, all of it, also what is behind
 * the aircraft: eighteen lines to a page, down the left column and then the
 * right. A discontinuity is a line `-----`, the missed-approach fence a line
 * `+++++`, and after the last waypoint stands `*****`, the place for a new
 * one at the end. The page opens with the cursor on the waypoint being flown
 * to, or on the plan's first one while there is no leg. `TO` stands beside the
 * cursor: that waypoint is flown to when ENTER is pressed.
 *
 *   Direct to a waypoint of the plan   a line select key puts the cursor on it, ENTER.
 *   Direct to another waypoint         the cursor on the waypoint that is to follow it (or on
 *                                      `*****`), the identifier typed, ENTER, its waypoint page
 *                                      checked, ENTER. It then stands in the list under the
 *                                      cursor, and ENTER puts it into the plan there and flies to
 *                                      it. Until that ENTER the plan is as it was: the cursor
 *                                      moved away, BACK, or another page, and it is forgotten.
 *   A waypoint with a hold (`HP`)      ENTER shows its HOLDING PATTERN page (holding.ts): ENTER
 *                                      there keeps the hold and goes direct, CANCEL takes it away
 *                                      and goes direct. HOLD shows the page of any waypoint, to
 *                                      program a hold there or to change it.
 *
 * The last page lists the airports nearest to the unit that have a hard runway
 * of 3,000 feet or more, nine at most and the nearest first, each with its
 * bearing and its distance. The list is made when the page is shown and stays
 * as it is until the page is left. ENTER flies direct to the airport under the
 * cursor; one that the plan does not have is put at the front of the plan,
 * with a discontinuity behind it, as from the TO field of a NAVIGATION page.
 *
 * After a direct-to the unit shows NAVIGATION 1/4. The direct-to key again, NXT
 * and PRV turn the pages, round and round.
 *
 * Not here: a waypoint's VNAV page and offset waypoints.
 */

import type { PlanWaypoint } from '../../fpl/plans.ts';
import { planStart, planWaypoint } from '../../fpl/plans.ts';
import { SAME_SPOT_NM } from '../../fpl/legs.ts';
import { bearingTrue } from '../../geo/course.ts';
import { distanceNm } from '../../geo/position.ts';
import type { WaypointRecord } from '../../navdb/types.ts';
import { isIdentifier } from '../fields.ts';
import type { LskKey, SectionKey } from '../keys.ts';
import type { EntryResult, Field, Page, PageContext } from '../page.ts';
import { drawField } from '../page.ts';
import type { Color, ScreenBuilder } from '../screen.ts';
import type { DirectOutcome } from '../system.ts';
import { openDirectHold, openHold } from './holding.ts';
import { tagOf } from './leg-words.ts';
import { directionText, legMade, positionColor, shownDirection } from './nav-common.ts';
import { openWaypointPage } from './waypoint.ts';

const FIRST_ROW = 2;
/** Lines 2 to 10 of each column. */
const ROWS = 9;
const PAGE_SIZE = 2 * ROWS;
/** Where each column has what stands in front of a waypoint, where its identifiers start, and how much room something typed has. */
const COLUMNS = [
  { side: 'L', label: 0, ident: 3, room: 12 },
  { side: 'R', label: 15, ident: 18, room: 6 },
] as const;
/** The place for a new waypoint, after the last one. */
const END_SLOT = '*****';
const DISCONTINUITY = '-----';
const MISSED_APPROACH_FENCE = '+++++';
const END_FIELD = 'END';
const NEW_FIELD = 'NEW';

/** The airports of the last page: how many, how far away at the most, and how long a hard runway they must have. */
export const CLOSEST_AIRPORTS = { most: 9, withinNm: 999, runwayFt: 3000 } as const;
/** Bearing and distance end here, one column short of the edge, as the right-hand values of the NAVIGATION pages do. */
const END = 22;

/** A waypoint that has been typed and checked, and where in the plan it will go: in front of the waypoint with that number, or at the end for the plan's length. */
interface Typed {
  waypoint: PlanWaypoint;
  at: number;
}

/**
 * What a line of the list shows: a waypoint of the plan, the waypoint that has been typed and is not in
 * the plan yet, the missed-approach fence, a discontinuity, or the place for a new waypoint at the end.
 */
type Line = { waypoint: number } | { typed: Typed } | 'fence' | 'gap' | 'end';

/** A line of the page that is showing: where it stands, and the field of it if a key reaches it. */
interface Slot {
  line: Line;
  row: number;
  column: (typeof COLUMNS)[number];
  field: Field | null;
}

/** One airport of the last page, as it was when the page was shown. */
interface Closest {
  record: WaypointRecord;
  /** `034/ 13`: the bearing and the whole miles. */
  text: string;
  color: Color;
}

function waypointField(index: number): string {
  return `W${index}`;
}

function airportField(index: number): string {
  return `A${index}`;
}

/** The key beside a line: 1 for line 2, 2 for lines 3 and 4, and so on to 5 for lines 9 and 10. */
function rowKey(side: 'L' | 'R', row: number): LskKey {
  return `${side}${Math.floor((row + 1) / 2)}` as LskKey;
}

/** The lines of the list, in order, with the waypoint that has been typed where it would go into the plan. */
function linesOf(waypoints: readonly PlanWaypoint[], typed: Typed | null): Line[] {
  const lines: Line[] = [];
  let before: PlanWaypoint | undefined;
  for (const [index, waypoint] of waypoints.entries()) {
    if (waypoint.missed && before !== undefined && !before.missed) lines.push('fence');
    if (typed !== null && index === typed.at) lines.push({ typed });
    lines.push({ waypoint: index });
    if (waypoint.fence) lines.push('gap');
    before = waypoint;
  }
  if (typed !== null && typed.at === waypoints.length) lines.push({ typed });
  lines.push('end');
  return lines;
}

export class DirectPage implements Page {
  /** The list of the plan, or the closest airports. */
  private view: 'list' | 'closest' = 'list';
  private listIndex = 0;
  /** The waypoint that has been typed. It lasts while the cursor is on it. */
  private typed: Typed | null = null;
  /** The closest airports as they were when their page was last shown. */
  private airports: Closest[] = [];

  get id(): string {
    return this.view === 'list' ? 'DIRECT' : 'DIR_CLOSEST';
  }

  private waypoints(ctx: PageContext): readonly PlanWaypoint[] {
    return ctx.system.plans.waypoints('active');
  }

  private lines(ctx: PageContext): Line[] {
    return linesOf(this.waypoints(ctx), this.typed);
  }

  private listPages(ctx: PageContext): number {
    return Math.ceil(this.lines(ctx).length / PAGE_SIZE);
  }

  /**
   * Keep what the page remembers in line with the plan and the cursor: the waypoint that was typed
   * belongs to the cursor on it, and is forgotten once the cursor is elsewhere. If the plan has
   * become shorter under it, it stands at the end; and the page shown is one that the list has.
   */
  private settle(ctx: PageContext): void {
    if (ctx.cursorFieldId !== NEW_FIELD) this.typed = null;
    if (this.typed !== null) this.typed.at = Math.min(this.typed.at, this.waypoints(ctx).length);
    this.listIndex = Math.min(this.listIndex, this.listPages(ctx) - 1);
  }

  /** The field of a waypoint of the plan by its number, or of the place for a new waypoint for a number past the last. */
  private fieldOf(index: number, ctx: PageContext): string {
    return index < this.waypoints(ctx).length ? waypointField(index) : END_FIELD;
  }

  // ------------------------------------------------------------------ entries

  /** An identifier typed on a line of the list: once it has been checked on its waypoint page, it stands in front of the waypoint at `index`. */
  private enter(text: string, index: number, ctx: PageContext): EntryResult {
    if (!isIdentifier(text)) return { ok: false, message: 'INVALID IDENT' };
    const plans = ctx.system.plans;
    if (plans.waypoints('active').length >= plans.capacity('active')) {
      ctx.nav.notice('ACTIVE FPL FULL');
      return { ok: false, message: 'ACTIVE FPL FULL' };
    }
    openWaypointPage(text, ctx, (record, back) => {
      // It takes the line it was typed on, so the page that is showing has it.
      this.typed = { waypoint: planWaypoint(record), at: index };
      back.nav.setCursor(NEW_FIELD);
    });
    return { ok: true };
  }

  /** ENTER on a waypoint: the direct-to has been asked for. If it was made, the unit shows NAVIGATION 1/4. */
  private go(outcome: DirectOutcome, ctx: PageContext): EntryResult | void {
    if (!legMade(outcome, ctx)) return { ok: false };
    ctx.nav.show('NAV', 0);
  }

  // ------------------------------------------------------------------- fields

  /** The lines of the page of the list that is showing, each with its place and, where a key reaches it, its field. */
  private slots(ctx: PageContext): Slot[] {
    const waypoints = this.waypoints(ctx);
    const first = this.listIndex * PAGE_SIZE;
    return this.lines(ctx).slice(first, first + PAGE_SIZE).map((line, slot): Slot => {
      const column = COLUMNS[slot < ROWS ? 0 : 1];
      const row = FIRST_ROW + (slot % ROWS);
      if (line === 'fence' || line === 'gap') return { line, row, column, field: null };
      const typed = typeof line === 'object' && 'typed' in line ? line.typed : null;
      const own = typeof line === 'object' && 'waypoint' in line ? line.waypoint : null;
      /** Where in the plan something typed on this line goes: in front of its waypoint, or at the end. */
      const index = typed !== null ? typed.at : (own ?? waypoints.length);
      const id = typed !== null ? NEW_FIELD : own !== null ? waypointField(own) : END_FIELD;
      const shown = typed !== null ? typed.waypoint.ident : own !== null ? (waypoints[own]?.ident ?? '') : END_SLOT;
      const typing = ctx.cursorFieldId === id && ctx.buffer.length > 0;
      const field: Field = {
        id,
        lsk: rowKey(column.side, row),
        row,
        col: column.ident,
        // The cursor is as wide as what it covers: the identifier, or the text being typed over it.
        width: typing ? Math.min(ctx.buffer.length, column.room) : shown.length,
        value: () => shown,
        accept: (text) => this.enter(text, index, ctx),
        // ENTER on the place for a new waypoint with nothing typed: there is nothing to fly to, and the cursor stays.
        verify: (): EntryResult | void => ({ ok: true, stay: true }),
      };
      if (typed !== null) {
        field.verify = () => this.go(ctx.system.directToNew(typed.waypoint, typed.at), ctx);
        // BACK: it is not wanted after all. The cursor goes back to the line it was typed on, and with that it is forgotten.
        field.cycle = () => ctx.nav.setCursor(this.fieldOf(typed.at, ctx));
      } else if (own !== null) {
        // One with a hold: its page asks first whether the hold is to be kept.
        field.verify = () => (openDirectHold(own, ctx) ? undefined : this.go(ctx.system.directToPlan(own), ctx));
      }
      return { line, row, column, field };
    });
  }

  /** The closest airports, as they are now. With no position there is none to measure from. */
  private snapshot(ctx: PageContext): Closest[] {
    const position = ctx.system.position;
    if (position === null) return [];
    const color = positionColor(ctx);
    return ctx.system.nav.nearestAirports(position, CLOSEST_AIRPORTS).map((record) => {
      const nm = distanceNm(position, record.position);
      // An airport that the unit is at lies in no direction.
      const bearing = nm < SAME_SPOT_NM ? null : shownDirection(ctx, bearingTrue(position, record.position), record);
      return { record, text: `${directionText(bearing)}/${String(Math.round(nm)).padStart(3)}`, color };
    });
  }

  /** The airports of the last page, each with its field. */
  private closest(ctx: PageContext): Array<{ airport: Closest; field: Field }> {
    return this.airports.map((airport, index) => {
      const row = FIRST_ROW + index;
      const field: Field = {
        id: airportField(index),
        lsk: rowKey('L', row),
        row,
        col: COLUMNS[0].ident,
        width: airport.record.ident.length,
        value: () => airport.record.ident,
        // An airport of the list is chosen, not typed over.
        accept: () => ({ ok: false, message: 'SELECT WITH LINE KEY' }),
        // The plan can have it already, and a hold there: that is asked about first.
        verify: () => (openDirectHold(airport.record, ctx) ? undefined : this.go(ctx.system.directTo(planWaypoint(airport.record)), ctx)),
      };
      return { airport, field };
    });
  }

  fields(ctx: PageContext): Field[] {
    this.settle(ctx);
    if (this.view === 'closest') return this.closest(ctx).map((entry) => entry.field);
    return this.slots(ctx).flatMap((slot) => (slot.field === null ? [] : [slot.field]));
  }

  /**
   * The direct-to key shows the list where the waypoint being flown to is, with the cursor on it. With no
   * leg yet the cursor is on the waypoint the plan begins with, and with no plan on the place for a waypoint.
   */
  initialCursor(ctx: PageContext): string | null {
    const waypoints = this.waypoints(ctx);
    const at = ctx.system.tracker.leg?.toIndex ?? planStart(waypoints);
    // The page of the list that has that line. Nothing is typed yet, so the lines are the plan's own.
    const lines = linesOf(waypoints, null);
    const line = lines.findIndex((other) => typeof other === 'object' && 'waypoint' in other && other.waypoint === at);
    this.listIndex = Math.floor((line >= 0 ? line : lines.length - 1) / PAGE_SIZE);
    return this.fieldOf(at, ctx);
  }

  // ------------------------------------------------------------------- paging

  /** One page on or back: the pages of the list, then the closest airports, and round again. */
  private turn(delta: number, ctx: PageContext): void {
    // A waypoint that was typed is forgotten first: the pages are counted without it.
    this.typed = null;
    const list = this.listPages(ctx);
    const now = this.view === 'list' ? this.listIndex : list;
    const next = (now + delta + list + 1) % (list + 1);
    if (next < list) {
      this.view = 'list';
      this.listIndex = next;
      ctx.nav.setCursor(null);
      return;
    }
    // The closest airports are looked for when their page is shown, and the cursor is on the nearest.
    this.view = 'closest';
    this.airports = this.snapshot(ctx);
    ctx.nav.setCursor(this.airports.length > 0 ? airportField(0) : null);
  }

  onStep(delta: number, ctx: PageContext): boolean {
    this.turn(delta, ctx);
    return true;
  }

  /** HOLD with the cursor on a waypoint of the plan: its holding pattern. */
  onSection(key: SectionKey, ctx: PageContext): boolean {
    const own = this.view === 'list' ? /^W(\d+)$/.exec(ctx.cursorFieldId ?? '') : null;
    if (key !== 'HOLD' || own === null) return false;
    openHold('active', Number(own[1]), ctx, 'direct');
    return true;
  }

  /** The direct-to key again: the next page. */
  onSelector(ctx: PageContext): boolean {
    this.turn(1, ctx);
    return true;
  }

  /** BACK with no cursor: the page before, as far as the first. */
  onBack(ctx: PageContext): boolean {
    if (this.view === 'list' && this.listIndex === 0) return false;
    this.turn(-1, ctx);
    return true;
  }

  /** The page is left: the next time it is the list again. The rest is set anew when the page is shown. */
  onLeave(): void {
    this.view = 'list';
  }

  // ------------------------------------------------------------------ drawing

  private drawList(b: ScreenBuilder, ctx: PageContext): void {
    const waypoints = this.waypoints(ctx);
    b.text(1, 5, 'DIRECT', 'white').text(1, 14, `${this.listIndex + 1}/${this.listPages(ctx) + 1}`, 'white');
    for (const { line, row, column, field } of this.slots(ctx)) {
      if (field === null) {
        b.text(row, column.ident, line === 'gap' ? DISCONTINUITY : MISSED_APPROACH_FENCE, 'green');
        continue;
      }
      drawField(b, ctx, field, 'green');
      b.marker(column.side, Number(field.lsk[1]));
      // What a waypoint is to its approach stands in front of it. On any other, `TO` goes with the cursor.
      const tag = typeof line === 'object' && 'waypoint' in line ? tagOf(waypoints[line.waypoint]) : undefined;
      if (tag !== undefined) b.text(row, column.label, tag, 'white');
      else if (ctx.cursorFieldId === field.id && field.id !== END_FIELD) b.text(row, column.label, 'TO', 'magenta');
    }
  }

  private drawClosest(b: ScreenBuilder, ctx: PageContext): void {
    const pages = this.listPages(ctx) + 1;
    b.text(1, 2, 'DIR CLOSEST ARP', 'white').text(1, 18, `${pages}/${pages}`, 'white');
    const airports = this.closest(ctx);
    if (airports.length === 0) b.center(5, ctx.system.position === null ? 'NO POSITION' : 'NO AIRPORTS FOUND', 'dim');
    for (const { airport, field } of airports) {
      drawField(b, ctx, field, 'green');
      b.marker('L', Number(field.lsk[1]));
      if (ctx.cursorFieldId === field.id) b.text(field.row, COLUMNS[0].label, 'TO', 'magenta');
      b.right(field.row, airport.text, airport.color, END);
    }
  }

  render(b: ScreenBuilder, ctx: PageContext): void {
    this.settle(ctx);
    if (this.view === 'list') this.drawList(b, ctx);
    else this.drawClosest(b, ctx);
  }
}
