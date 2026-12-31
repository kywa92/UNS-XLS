/**
 * DEPARTURE, ARRIVAL and APCH: choosing a departure, an arrival or an approach
 * for a flight plan. One class for the three: they differ in their words,
 * in the order they ask in, and in a few columns.
 *
 *        012345678901234567890123
 *    1  | DEPARTURE KSEA     1/1 |   R1, second press: the airport, to type another
 *    2  |  RUNWAY           RW16L|   R1
 *    3  |  SID             ------|   R2
 *    4  |  TRANSITION      ------|   R2, second press
 *    5  |  CVO      LKV          |   the list of what is being chosen, yellow above:
 *    6  |  HQM ?                 |   six to a column, L3 to L5 and R3 to R5
 *   10  |  BKE                   |
 *
 * and when all is chosen:
 *
 *    5  |  WAYPOINTS OF SID:     |
 *    6  |    ELMAA               |
 *    7  |    HQM                 |
 *   10  |SELECT?            ERASE|   L5 and R5
 *
 * Three things are chosen, one after another, each from a list with the line
 * select key beside it and ENTER. What is being chosen has its line in yellow.
 * The lists hold only what goes with what is chosen already, and what is left
 * with one possibility is filled in by the unit. When all three are settled the
 * waypoints are shown, and ENTER on `SELECT?` puts them into the plan.
 *
 * A plan that has the procedure already shows it, with ERASE alone. A line
 * select key beside one of the three lines opens that choice again: its value
 * goes back to dashes and its list comes up.
 */

import type { PlanId, PlanProcedure, PlanWaypoint } from '../../fpl/plans.ts';
import type { ProcedureField, ProcedureOption } from '../../fpl/procedures.ts';
import { planProcedure, procedureOptions, procedureWaypoints, valuesOf } from '../../fpl/procedures.ts';
import { isIdentifier } from '../fields.ts';
import type { LskKey } from '../keys.ts';
import type { EntryResult, Field, Page, PageContext } from '../page.ts';
import { drawField } from '../page.ts';
import type { Color, LskSide, ScreenBuilder } from '../screen.ts';
import { dashes } from '../screen.ts';
import { tagOf } from './leg-words.ts';

interface Layout {
  id: string;
  title: string;
  titleCol: number;
  /** Where the airport's identifier starts, its colour, and the column the page counter ends in. */
  identCol: number;
  identColor: Color;
  counterEnd: number;
  /** What lines 2, 3 and 4 are, and what each is called. */
  rows: readonly [ProcedureField, ProcedureField, ProcedureField];
  labels: Record<ProcedureField, string>;
  /** The order the three are asked in. */
  order: readonly ProcedureField[];
  /** How many dashes stand for a value that is not chosen. */
  dashes: number;
  heading: string;
  /** Where the waypoints stand when all is chosen: the two columns, and for an approach the tags in front of them. */
  review: readonly [number, number];
  tags: readonly [number, number] | null;
  /** What the page says of an airport that has none. */
  none: string;
}

const LAYOUTS: Record<PlanProcedure, Layout> = {
  sid: {
    id: 'DEPARTURE',
    title: 'DEPARTURE',
    titleCol: 1,
    identCol: 11,
    identColor: 'yellow',
    counterEnd: 22,
    rows: ['runway', 'name', 'transition'],
    labels: { runway: 'RUNWAY', name: 'SID', transition: 'TRANSITION' },
    order: ['name', 'transition', 'runway'],
    dashes: 6,
    heading: 'WAYPOINTS OF SID:',
    review: [4, 14],
    tags: null,
    none: 'NO SIDS AVAILABLE',
  },
  star: {
    id: 'ARRIVAL',
    title: 'ARRIVAL',
    titleCol: 2,
    identCol: 10,
    identColor: 'magenta',
    counterEnd: 21,
    rows: ['runway', 'transition', 'name'],
    labels: { runway: 'RUNWAY', name: 'STAR', transition: 'TRANSITION' },
    order: ['transition', 'name', 'runway'],
    dashes: 5,
    heading: 'WAYPOINTS OF STAR:',
    review: [5, 14],
    tags: null,
    none: 'NO STARS AVAILABLE',
  },
  approach: {
    id: 'APCH',
    title: 'APCH',
    titleCol: 2,
    identCol: 7,
    identColor: 'magenta',
    counterEnd: 20,
    rows: ['runway', 'name', 'transition'],
    labels: { runway: 'RUNWAY', name: 'TYPE', transition: 'TRANSITION' },
    order: ['runway', 'name', 'transition'],
    dashes: 6,
    heading: 'WPTS OF APPROACH:',
    review: [6, 17],
    tags: [2, 12],
    none: 'NO APPROACH AVAIL',
  },
};

/** The lists: lines 5 to 10, down the left column and then the right. */
const LIST_FIRST_ROW = 5;
const LIST_ROWS = 6;
const LIST_COLUMNS = [2, 11] as const;
const LIST_PAGE = LIST_ROWS * LIST_COLUMNS.length;
/** The waypoints of what is chosen: lines 6 to 9, two columns. */
const REVIEW_FIRST_ROW = 6;
const REVIEW_ROWS = 4;
const REVIEW_PAGE = 2 * REVIEW_ROWS;
/** The missed-approach fence, as it stands in a list of waypoints. */
export const MISSED_APPROACH_FENCE = '++++++';

const AIRPORT_FIELD = 'AIRPORT';
const SELECT_FIELD = 'SELECT';
const ERASE_FIELD = 'ERASE';

const LIST_PREFIX = 'LIST_';

function listField(slot: number): string {
  return `${LIST_PREFIX}${slot}`;
}

/** The key beside a line of the lists: lines 5 and 6 are key 3, 7 and 8 key 4, 9 and 10 key 5. */
function lineKey(side: LskSide, row: number): LskKey {
  return `${side}${Math.floor((row + 1) / 2)}` as LskKey;
}

type Chosen = Partial<Record<ProcedureField, string | null>>;

export interface ProcedurePageOptions {
  kind: PlanProcedure;
  /** The plan the procedure is for. */
  plan: PlanId;
  /** The page has closed because a procedure went into the plan or came out of it. */
  done?(ctx: PageContext): void;
}

export class ProcedurePage implements Page {
  readonly id: string;
  private readonly kind: PlanProcedure;
  private readonly plan: PlanId;
  private readonly done: ProcedurePageOptions['done'];
  private readonly layout: Layout;

  private begun = false;
  private airport: string | null = null;
  /** Everything of this kind at the airport. */
  private options: ProcedureOption[] = [];
  /** What is chosen: a value, null where there is none to choose, and nothing while it is open. */
  private chosen: Chosen = {};
  /** The one of the three whose list is showing. */
  private open: ProcedureField | null = null;
  /** True while the page shows what the plan holds, with nothing touched. */
  private untouched = false;
  /** The airport has nothing of this kind. */
  private nothing = false;
  private pageIndex = 0;

  constructor(options: ProcedurePageOptions) {
    this.kind = options.kind;
    this.plan = options.plan;
    this.done = options.done;
    this.layout = LAYOUTS[options.kind];
    this.id = this.layout.id;
  }

  // ----------------------------------------------------------------- choosing

  /**
   * The options that agree with what is chosen, leaving `except` out of account.
   * A choice that is open, or not made yet, rules none out.
   */
  private fitting(except: ProcedureField | null = null): ProcedureOption[] {
    return this.options.filter((option) => this.layout.order.every((field) => field === except || this.chosen[field] === undefined || option[field] === this.chosen[field]));
  }

  /** What the list of the open choice holds: what goes with the rest. */
  private list(): string[] {
    return this.open === null ? [] : valuesOf(this.fitting(), this.open);
  }

  /** The one option that is left when all three are settled. */
  private settled(): ProcedureOption | null {
    if (this.open !== null || this.layout.order.some((field) => this.chosen[field] === undefined)) return null;
    return this.fitting()[0] ?? null;
  }

  /**
   * Fill in what is left with one possibility, then open the next choice in the page's
   * order that is still to be made. With none left, the waypoints are on show.
   */
  private settle(): void {
    for (let filled = true; filled; ) {
      filled = false;
      for (const field of this.layout.order) {
        if (this.chosen[field] !== undefined) continue;
        const possible = [...new Set(this.fitting().map((option) => option[field]))];
        if (possible.length !== 1) continue;
        this.chosen[field] = possible[0] ?? null;
        filled = true;
      }
    }
    this.open = this.layout.order.find((field) => this.chosen[field] === undefined) ?? null;
    this.pageIndex = 0;
  }

  /** The cursor for the state the page is in: in the list, on SELECT, or nowhere. */
  private cursorFor(preferred: string | null = null): string | null {
    if (this.airport === null || this.nothing) return AIRPORT_FIELD;
    if (this.open !== null) {
      const list = this.list();
      const at = preferred === null ? -1 : list.indexOf(preferred);
      this.pageIndex = Math.floor(Math.max(at, 0) / LIST_PAGE);
      return list.length === 0 ? null : listField(Math.max(at, 0));
    }
    return this.untouched ? null : SELECT_FIELD;
  }

  /** Take an airport: what it offers is what there is to choose from. */
  private load(airport: string, ctx: PageContext, runway: string | null = null): void {
    this.airport = airport;
    this.options = procedureOptions(ctx.system.nav, airport, this.kind);
    this.nothing = this.options.length === 0;
    this.untouched = false;
    this.chosen = {};
    this.open = null;
    this.pageIndex = 0;
    if (this.nothing) return;
    // A plan that begins or ends at a runway has said which runway.
    if (runway !== null && this.options.some((option) => option.runway === runway)) this.chosen.runway = runway;
    this.settle();
  }

  /** What the plan says of the airport, before anything is chosen: the airport, and the runway if the plan names one. */
  private fromPlan(ctx: PageContext): { airport: string; runway: string | null } | null {
    const plans = ctx.system.plans;
    const records = plans.procedures(this.plan);
    const other = this.kind === 'star' ? records.approach : this.kind === 'approach' ? records.star : undefined;
    if (other !== undefined) return { airport: other.airport, runway: null };
    const waypoints = plans.waypoints(this.plan);
    const end = this.kind === 'sid' ? waypoints[0] : waypoints.at(-1);
    if (end?.kind === 'airport') return { airport: end.ident, runway: null };
    if (end?.kind === 'runway' && end.airport !== undefined) return { airport: end.airport, runway: end.ident };
    return null;
  }

  /** Called once, as the page opens. */
  private begin(ctx: PageContext): void {
    if (this.begun) return;
    this.begun = true;
    const record = ctx.system.plans.procedures(this.plan)[this.kind];
    if (record !== undefined) {
      this.airport = record.airport;
      this.options = procedureOptions(ctx.system.nav, record.airport, this.kind);
      this.chosen = { name: record.name, transition: record.transition, runway: record.runway };
      this.untouched = true;
      return;
    }
    const known = this.fromPlan(ctx);
    if (known !== null) this.load(known.airport, ctx, known.runway);
  }

  /**
   * A line select key beside one of the three lines: that choice is made again, from what goes
   * with the other two. The cursor is on what was chosen before. False, with nothing changed,
   * where there is nothing to choose: an arrival that is for no one runway has no runways to list.
   */
  private reopen(field: ProcedureField, ctx: PageContext): boolean {
    const before = this.chosen[field];
    if (valuesOf(this.fitting(field), field).length === 0) return false;
    delete this.chosen[field];
    this.untouched = false;
    this.open = field;
    ctx.nav.setCursor(this.cursorFor(before ?? null));
    return true;
  }

  /** ENTER on an entry of the list. */
  private choose(value: string, ctx: PageContext): EntryResult {
    if (this.open === null) return { ok: false };
    if (this.kind === 'approach' && this.open === 'runway') {
      // An arrival that is for one runway has settled the runway: it is changed there first.
      const arrival = ctx.system.plans.procedures(this.plan).star;
      if (arrival !== undefined && arrival.airport === this.airport && arrival.runway !== null && arrival.runway !== value) {
        ctx.nav.notice('SEL RWY FROM STAR PG');
        return { ok: false, message: 'SEL RWY FROM STAR PG' };
      }
    }
    this.chosen[this.open] = value;
    this.settle();
    ctx.nav.setCursor(this.cursorFor());
    return { ok: true, stay: true };
  }

  /** What the page would put into the plan, or what the plan already has of it. Null where the data does not give it whole. */
  private waypoints(ctx: PageContext): readonly PlanWaypoint[] | null {
    if (this.untouched) {
      const own = ctx.system.plans.waypoints(this.plan).filter((waypoint) => waypoint.procedure === this.kind);
      // The runway a departure begins at is in the plan and not in the departure's own list, here as before it went in.
      return this.kind === 'sid' && own[0]?.kind === 'runway' ? own.slice(1) : own;
    }
    const option = this.settled();
    if (option === null || this.airport === null) return null;
    return procedureWaypoints(ctx.system.nav, this.airport, option);
  }

  /** ENTER on SELECT?: the procedure goes into the plan. */
  private select(ctx: PageContext): EntryResult | void {
    const option = this.settled();
    const own = this.waypoints(ctx);
    if (option === null || own === null || this.airport === null) return { ok: false };
    // A departure from one runway begins at that runway. One that is all headings is that runway and nothing more.
    const { record, waypoints: whole } = planProcedure(ctx.system.nav, this.airport, option, own);
    if (whole.length === 0) return { ok: false };
    const outcome = ctx.system.plans.setProcedure(this.plan, this.kind, record, whole);
    if (outcome !== 'done') {
      const why = outcome === 'no-room' ? 'NO ROOM ON FPL' : 'SEL RWY FROM STAR PG';
      ctx.nav.notice(why);
      return { ok: false, message: why };
    }
    ctx.nav.close();
    this.done?.(ctx);
  }

  /** ENTER on ERASE?: the procedure comes out of the plan. With none in the plan, what was chosen here is forgotten. */
  private erase(ctx: PageContext): EntryResult | void {
    if (ctx.system.plans.eraseProcedure(this.plan, this.kind)) {
      ctx.nav.close();
      this.done?.(ctx);
      return;
    }
    if (this.airport === null) return { ok: false };
    this.load(this.airport, ctx);
    ctx.nav.setCursor(this.cursorFor());
    return { ok: true, stay: true };
  }

  // ------------------------------------------------------------------- fields

  fields(ctx: PageContext): Field[] {
    this.begin(ctx);
    const fields: Field[] = [];
    const ident = this.airport ?? dashes(4);
    const typing = ctx.cursorFieldId === AIRPORT_FIELD && ctx.buffer.length > 0;
    fields.push({
      id: AIRPORT_FIELD,
      lsk: 'R1',
      row: 1,
      col: this.layout.identCol,
      width: typing ? Math.min(ctx.buffer.length, 6) : ident.length,
      value: () => ident,
      accept: (text) => {
        if (!isIdentifier(text)) return { ok: false, message: 'INVALID IDENT' };
        this.load(text, ctx);
        if (this.nothing) {
          // The airport stays in the title, flashing, with the page's word for it. The entry itself was taken.
          ctx.nav.setCursor(AIRPORT_FIELD);
          return { ok: true, stay: true };
        }
        // The cursor goes to what the airport offers, as it does when the page opens with the plan's own airport.
        ctx.nav.setCursor(this.cursorFor());
        return { ok: true };
      },
      verify: (): EntryResult => ({ ok: true, stay: true }),
      cycle: () => ctx.nav.close(),
    });

    if (this.open !== null) {
      const list = this.list();
      const first = this.pageIndex * LIST_PAGE;
      list.slice(first, first + LIST_PAGE).forEach((value, shown) => {
        const column = Math.floor(shown / LIST_ROWS);
        const row = LIST_FIRST_ROW + (shown % LIST_ROWS);
        const id = listField(first + shown);
        // Under the cursor an entry is a question: `HQM ?`. Six characters leave no room for the space: `ELMAA5?`.
        const asked = value.length > 5 ? `${value}?` : `${value} ?`;
        const here = ctx.cursorFieldId === id;
        fields.push({
          id,
          lsk: lineKey(column === 0 ? 'L' : 'R', row),
          row,
          col: LIST_COLUMNS[column] ?? 2,
          width: here && ctx.buffer.length > 0 ? Math.min(ctx.buffer.length, 8) : here ? asked.length : value.length,
          value: () => value,
          cursorText: () => asked,
          // An entry of a list is chosen, not typed over.
          accept: () => ({ ok: false, message: 'SELECT WITH LINE KEY' }),
          verify: () => this.choose(value, ctx),
          cycle: () => ctx.nav.close(),
        });
      });
    } else if (this.airport !== null && !this.nothing) {
      if (!this.untouched) {
        fields.push({
          id: SELECT_FIELD,
          lsk: 'L5',
          row: 10,
          col: 0,
          width: ctx.cursorFieldId === SELECT_FIELD ? 7 : 6,
          value: () => 'SELECT',
          cursorText: () => 'SELECT?',
          accept: () => ({ ok: false, message: 'ENTER SELECTS IT' }),
          verify: () => this.select(ctx),
          cycle: () => ctx.nav.close(),
        });
      }
      fields.push({
        id: ERASE_FIELD,
        lsk: 'R5',
        row: 10,
        col: 18,
        width: 6,
        align: 'right',
        value: () => 'ERASE',
        cursorText: () => 'ERASE?',
        accept: () => ({ ok: false, message: 'ENTER ERASES IT' }),
        verify: () => this.erase(ctx),
        cycle: () => ctx.nav.close(),
      });
    }
    return fields;
  }

  initialCursor(ctx: PageContext): string | null {
    this.begin(ctx);
    return this.cursorFor();
  }

  /**
   * The keys beside the three lines. R2 is lines 3 and 4: a press opens the choice on line 3,
   * the next the one on line 4, the next takes the cursor away, and the one after that begins
   * again, as with every key that has two lines. R1 is the runway on line 2, and after it the
   * airport in the title, where another airport can be typed. A line that has nothing to choose
   * is passed over.
   */
  onLineKey(key: LskKey, ctx: PageContext): boolean {
    this.begin(ctx);
    if (key !== 'R1' && key !== 'R2') return false;
    // With nothing to choose from, the key beside the title is the airport's own and works as any key does.
    if (this.airport === null || this.nothing) return false;
    const [second, third, fourth] = this.layout.rows;
    const steps: readonly (ProcedureField | typeof AIRPORT_FIELD)[] = key === 'R1' ? [second, AIRPORT_FIELD] : [third, fourth];
    // Where the cursor is among the key's lines: on the airport, in the list of the choice that is open, or on neither.
    const cursor = ctx.cursorFieldId;
    const inList = cursor !== null && cursor.startsWith(LIST_PREFIX) && this.open !== null;
    const at = cursor === AIRPORT_FIELD ? steps.indexOf(AIRPORT_FIELD) : inList ? steps.indexOf(this.open as ProcedureField) : -1;
    for (const next of steps.slice(at + 1)) {
      if (next === AIRPORT_FIELD) {
        ctx.nav.setCursor(AIRPORT_FIELD);
        return true;
      }
      if (this.reopen(next, ctx)) return true;
    }
    // Past the key's last line: the cursor goes, and what was open stays as dashes until it is chosen.
    ctx.nav.setCursor(null);
    return true;
  }

  /** PRV and NXT: the other pages of a long list, or of a long procedure. */
  onStep(delta: number, ctx: PageContext): boolean {
    const pages = this.pages(ctx);
    this.pageIndex = (this.pageIndex + delta + pages) % pages;
    if (this.open !== null && pages > 1) ctx.nav.setCursor(null);
    return true;
  }

  private pages(ctx: PageContext): number {
    if (this.open !== null) return Math.max(1, Math.ceil(this.list().length / LIST_PAGE));
    return Math.max(1, Math.ceil(this.reviewRows(ctx).length / REVIEW_PAGE));
  }

  /** The waypoints as the page lists them: an approach has its tags, and the fence where the missed approach begins. */
  private reviewRows(ctx: PageContext): Array<{ tag: string; text: string }> {
    const rows: Array<{ tag: string; text: string }> = [];
    for (const waypoint of this.waypoints(ctx) ?? []) {
      if (waypoint.missed && !rows.some((row) => row.text === MISSED_APPROACH_FENCE)) rows.push({ tag: '', text: MISSED_APPROACH_FENCE });
      rows.push({ tag: tagOf(waypoint) ?? '', text: waypoint.ident });
    }
    return rows;
  }

  // ------------------------------------------------------------------ drawing

  render(b: ScreenBuilder, ctx: PageContext): void {
    const fields = this.fields(ctx);
    const layout = this.layout;
    const pages = this.pages(ctx);
    this.pageIndex = Math.min(this.pageIndex, pages - 1);

    b.text(1, layout.titleCol, layout.title, 'white').right(1, `${this.pageIndex + 1}/${pages}`, 'white', layout.counterEnd);
    const airport = fields.find((field) => field.id === AIRPORT_FIELD);
    if (airport) {
      // An airport that has none of these flashes in the title until another is typed.
      if (this.nothing && ctx.cursorFieldId !== AIRPORT_FIELD) b.text(1, airport.col, airport.value(), layout.identColor, { flash: true });
      else if (this.nothing && ctx.cursorFieldId === AIRPORT_FIELD && ctx.buffer.length === 0) b.text(1, airport.col, airport.value(), 'yellow', { inverse: true, flash: true });
      else drawField(b, ctx, airport, layout.identColor);
    }
    b.marker('R', 1);

    layout.rows.forEach((field, index) => {
      const color: Color = this.open === field ? 'yellow' : 'green';
      const value = this.chosen[field];
      b.text(2 + index, 2, layout.labels[field], color).right(2 + index, value ?? dashes(layout.dashes), color);
    });
    if (this.airport !== null && !this.nothing) b.marker('R', 2);

    if (this.nothing) {
      b.text(10, 0, layout.none, 'white');
      return;
    }
    if (this.airport === null) return;

    if (this.open !== null) {
      for (const field of fields) {
        if (!field.id.startsWith(LIST_PREFIX)) continue;
        drawField(b, ctx, field, 'green');
        b.marker(field.lsk[0] as LskSide, Number(field.lsk[1]));
      }
      return;
    }

    b.text(5, 2, layout.heading, 'white');
    const rows = this.reviewRows(ctx);
    // Not given whole by the data, or given whole and without a waypoint: a departure that is headings from the runway.
    if (this.waypoints(ctx) === null) b.text(REVIEW_FIRST_ROW, 2, 'DATA INCOMPLETE', 'yellow');
    else if (rows.length === 0) b.text(REVIEW_FIRST_ROW, layout.review[0] ?? 4, 'NONE', 'green');
    rows.slice(this.pageIndex * REVIEW_PAGE, (this.pageIndex + 1) * REVIEW_PAGE).forEach((row, shown) => {
      const column = Math.floor(shown / REVIEW_ROWS);
      const line = REVIEW_FIRST_ROW + (shown % REVIEW_ROWS);
      if (layout.tags && row.tag) b.text(line, layout.tags[column] ?? 2, row.tag, 'white');
      b.text(line, layout.review[column] ?? 4, row.text, 'green');
    });
    for (const field of fields) {
      if (field.id !== SELECT_FIELD && field.id !== ERASE_FIELD) continue;
      drawField(b, ctx, field, 'white');
      b.marker(field.lsk[0] as LskSide, 5);
    }
  }
}
