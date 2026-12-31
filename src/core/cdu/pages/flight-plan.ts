/**
 * The page of one flight plan: ACTIVE FPL, and FLIGHT PLAN n for a stored plan.
 *
 *        012345678901234567890123
 *    1  |FLIGHT PLAN  6  1/2     |   or `   ACTIVE FPL   1/3`
 *    2  |   KDAL   - KHPN        |   L1; the first page names the destination beside the first waypoint
 *    3  |   LIT                  |   L2
 *    4  |   BWG     DELETE?      |   L2, second press
 *    5  |   HNN                  |   L3
 *    6  |   JST                  |   L3, second press
 *    7  |   MXE                  |   L4
 *    8  |DEPART                  |
 *    9  |ARRIVE            SELECT|   R5: SELECT? and, after BACK, INVERT? (on ACTIVE FPL: ETE, ETA, DIS or ALT)
 *   10  |APPROACH           ERASE|   R5, second press
 *
 * Six waypoints to a page. After the last comes `******`, the place where the
 * next one is typed.
 *
 *   Add      cursor on `******`, type the identifier, ENTER, check it on the waypoint page, ENTER.
 *   Insert   the same with the cursor on a waypoint: the new one goes in front of it.
 *            It never takes the other's place.
 *   Delete   cursor on the waypoint, BACK (`DELETE?` appears), ENTER.
 *   Review   cursor on a waypoint, ENTER shows its data, ENTER again comes back to the next one.
 *   Hold     cursor on a waypoint, HOLD: its HOLDING PATTERN page (holding.ts). A waypoint with a
 *            hold has `HP` in front of it.
 *   Airway   cursor on the row below the waypoint where the airway is joined, `#J501` or
 *            `#J501+RZS`, ENTER: the AIRWAY page (airway.ts) asks where it is left, and the
 *            waypoints of that stretch go in after the one where it is joined. With the
 *            cursor on a stretch of the airway that the plan already has, the same entry
 *            makes that stretch longer or shorter.
 *
 * DEPART, ARRIVE and APPROACH open the pages on which a departure, an arrival
 * and an approach are chosen (procedure.ts). The waypoints of one are drawn a
 * column further in for as long as the procedure is whole. Those of an approach
 * have in front of them what each is to it (`IAF`, `MAP`), and `++++++`, the
 * fence, stands where its missed approach begins. The fence is a line of the
 * page and no waypoint: no key reaches it.
 *
 * ACTIVE FPL with a leg being flown begins
 * with that leg, and shows the plan from its TO waypoint on:
 *
 *        012345678901234567890123
 *    1  |   ACTIVE FPL   1/2     |
 *    2  |FR HEMET                |   the waypoint the leg comes from. `DIRECT`, `DMEARC`, `PROCEDURE TURN` or `HOLD RIGHT` in its place.
 *       |                        |   It is the leg's own, not a line of the plan
 *    3  |TO CORLA    00:20       |   the waypoint it leads to, and the column chosen on line 9
 *    4  |   ------               |   a discontinuity: nothing leads on from the waypoint above it
 *    5  |   KSNA    - KDTW       |
 *
 * While the map gauge shows a flight plan in its PLAN view, the page steps it (../plan-step.ts), as
 * the LEGS page of a Boeing does:
 *
 *        012345678901234567890123
 *    3  |TO CORLA    00:20       |
 *    4  |   KSNA           <CTR>|   the waypoint in the middle of the map
 *    8  |DEPART              STEP|   R4: the next waypoint, across discontinuities; after the last, the first
 *
 * The waypoints that are behind the aircraft are not shown. Nothing is typed in
 * front of the TO waypoint, and the two waypoints of the leg cannot be deleted.
 * The column (ETE, ETA, DIS or ALT) has a value for the TO waypoint and for each
 * waypoint behind it as far as legs lead, which is to the next fence.
 */

import { indexOnPlan } from '../../fpl/legs.ts';
import type { PlanId, PlanProcedure, PlanWaypoint } from '../../fpl/plans.ts';
import { planStart, planWaypoint } from '../../fpl/plans.ts';
import { distanceNm } from '../../geo/position.ts';
import type { FlownLeg } from '../../guidance/tracker.ts';
import { airwayLines, alongLine, lineRecords, placeOnLine, runAlongLine } from '../../navdb/airways.ts';
import type { WaypointRecord } from '../../navdb/types.ts';
import { isIdentifier } from '../fields.ts';
import type { LskKey, SectionKey } from '../keys.ts';
import type { EntryResult, Field, Page, PageContext } from '../page.ts';
import { drawField, timeAfter } from '../page.ts';
import type { ShownWaypoints } from '../plan-step.ts';
import type { Color, ScreenBuilder } from '../screen.ts';
import { dashes } from '../screen.ts';
import { AirwayPage } from './airway.ts';
import { NO_HOLD_AT_FROM, openHold } from './holding.ts';
import { legBanner, tagOf, toLabel } from './leg-words.ts';
import { MISSED_APPROACH_FENCE, ProcedurePage } from './procedure.ts';
import { DatabaseWaypointPage, openWaypointPage, PilotWaypointPage } from './waypoint.ts';

/** Where the flight plan pages are in the FPL section: the active plan first, then the list of stored ones. */
export const FPL_ACTIVE = 0;
export const FPL_LIST = 1;

const FIRST_ROW = 2;
const ROWS = 6;
const WAYPOINT_COL = 3;
/** A waypoint of a departure, an arrival or an approach stands a column further in. */
const PROCEDURE_COL = 4;
/** The three words that open the procedure pages, with their keys: lines 8, 9 and 10. */
const PROCEDURE_WORDS: ReadonlyArray<{ id: string; kind: PlanProcedure; lsk: LskKey; row: number }> = [
  { id: 'DEPART', kind: 'sid', lsk: 'L4', row: 8 },
  { id: 'ARRIVE', kind: 'star', lsk: 'L5', row: 9 },
  { id: 'APPROACH', kind: 'approach', lsk: 'L5', row: 10 },
];

/**
 * What a line of the plan's page shows: the waypoint that the leg being flown comes from, a waypoint of the
 * plan, the missed-approach fence, a discontinuity, or the place for the next waypoint.
 */
type Line = { waypoint: number } | 'from' | 'fence' | 'gap' | 'end';
/** The place for the next waypoint, shown after the last one. */
const END_SLOT = '******';
/** A discontinuity: nothing leads on from the waypoint above it. */
export const DISCONTINUITY = '------';
const END_FIELD = 'END';
const FROM_FIELD = 'FR';
/** The scratchpad's words for an entry in front of the TO waypoint, and for deleting a waypoint of the leg being flown. */
const NOT_BEFORE_TO = 'NOT BEFORE THE TO WPT';
/** The column of the active plan: times begin here, distances end there, and altitudes end at the edge. */
const DATA_COL = 12;
const DISTANCE_END = 19;
const ALTITUDE_END = 22;
/** The mark of the waypoint in the middle of a map that shows the plan, and where a distance ends that has to make room for it. */
const CENTRE_MARK = '<CTR>';
const BEFORE_MARK = 17;
const STEP_KEY: LskKey = 'R4';
const STEP_ROW = 8;
const SELECT_FIELD = 'SELECT';
const OPTION_FIELD = 'OPTION';
const ERASE_FIELD = 'ERASE';
/** A typed entry may run from the waypoint column to the edge of the screen. */
const ENTRY_WIDTH = 21;
/** An airway: `#J501`, and `#J501+RZS` when the waypoint where it is left is known. */
const AIRWAY_ENTRY = /^#([A-Z0-9]{1,6})(?:\+([A-Z0-9]{1,6}))?$/;

/** What the column beside the waypoints of the active plan can show, in order. */
const DATA_OPTIONS = ['ETE', 'ETA', 'DIS', 'ALT'] as const;
type DataOption = (typeof DATA_OPTIONS)[number];

function waypointField(index: number): string {
  return `W${index}`;
}

/** The left key beside a waypoint row: L1 for row 2, L2 for rows 3 and 4, L3 for 5 and 6, L4 for row 7. */
function rowKey(row: number): LskKey {
  return `L${Math.floor((row + 1) / 2)}` as LskKey;
}

/** What of a plan its page shows: from which waypoint on, and the leg being flown, whose FROM waypoint then stands in front. */
interface View {
  first: number;
  leg: FlownLeg | null;
}

const WHOLE: View = { first: 0, leg: null };

/**
 * The lines a plan takes, in order: the waypoint the leg being flown comes from, the plan's waypoints from the
 * leg's TO waypoint on, the fence in front of the first waypoint of a missed approach, a discontinuity behind
 * the waypoint that has one, and the place for the next waypoint.
 */
function linesOf(waypoints: readonly PlanWaypoint[], view: View = WHOLE): Line[] {
  const lines: Line[] = view.leg === null ? [] : ['from'];
  let before: PlanWaypoint | undefined;
  for (const [offset, waypoint] of waypoints.slice(view.first).entries()) {
    // The fence stands between the last waypoint of the approach and the first beyond it. One that the leg has
    // been taken across is behind the aircraft, like the waypoints in front of the leg, and is not shown.
    if (waypoint.missed && before !== undefined && !before.missed) lines.push('fence');
    lines.push({ waypoint: view.first + offset });
    if (waypoint.fence) lines.push('gap');
    before = waypoint;
  }
  lines.push('end');
  return lines;
}

/** Pages a plan takes. */
function pagesFor(waypoints: readonly PlanWaypoint[], view: View = WHOLE): number {
  return Math.ceil(linesOf(waypoints, view).length / ROWS);
}

/** The line a waypoint is on, counted through all that is shown; the place for the next one for a number past the last. */
function lineOf(waypoints: readonly PlanWaypoint[], index: number, view: View = WHOLE): number {
  const lines = linesOf(waypoints, view);
  const at = lines.findIndex((line) => typeof line === 'object' && line.waypoint === index);
  return at >= 0 ? at : lines.length - 1;
}

/** `00:42`: hours and minutes, for a time to go. Past 99 hours it stays at 99:59. */
function hoursMinutes(hours: number): string {
  const minutes = Math.min(99 * 60 + 59, Math.round(hours * 60));
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

export interface FlightPlanPageOptions {
  /** The plan to show: a stored one by its number, or the active one. */
  plan: PlanId;
  /** A stored plan's page was backed out of. `plan` is the one it showed last. The page has closed when this is called. */
  onClose?(plan: number, ctx: PageContext): void;
}

export class FlightPlanPage implements Page {
  readonly id: string;
  private plan: PlanId;
  private readonly onClose: FlightPlanPageOptions['onClose'];
  private pageIndex = 0;
  /** The waypoint beside which DELETE? is showing. */
  private pendingDelete: number | null = null;
  /** INVERT? is under the cursor in place of SELECT?. */
  private inverted = false;
  /** What the data column of the active plan shows, and the choice proposed under the cursor. */
  private option: DataOption = 'ETE';
  private proposed: DataOption | null = null;

  constructor(options: FlightPlanPageOptions) {
    this.plan = options.plan;
    this.onClose = options.onClose;
    this.id = options.plan === 'active' ? 'ACTIVE_FPL' : 'FLIGHT_PLAN';
  }

  private waypoints(ctx: PageContext): readonly PlanWaypoint[] {
    return ctx.system.plans.waypoints(this.plan);
  }

  /** The active plan is shown from the leg being flown on; a stored plan, and the active one with no leg, whole. */
  private view(ctx: PageContext): View {
    const leg = this.plan === 'active' ? ctx.system.tracker.leg : null;
    return leg === null ? WHOLE : { first: leg.toIndex, leg };
  }

  /**
   * Keep what the page remembers in line with the plan and the cursor: a prompt
   * belongs to the field the cursor was on, and is gone once the cursor is not.
   */
  private settle(ctx: PageContext): void {
    this.pageIndex = Math.min(this.pageIndex, pagesFor(this.waypoints(ctx), this.view(ctx)) - 1);
    if (this.pendingDelete !== null && ctx.cursorFieldId !== waypointField(this.pendingDelete)) this.pendingDelete = null;
    if (ctx.cursorFieldId !== SELECT_FIELD) this.inverted = false;
    if (ctx.cursorFieldId !== OPTION_FIELD) this.proposed = null;
    ctx.system.stepper.pageShows(this.plan, this.shownWaypoints(ctx));
  }

  /** The first and the last waypoint of the plan on the page that is shown. */
  private shownWaypoints(ctx: PageContext): ShownWaypoints | null {
    const first = this.pageIndex * ROWS;
    const shown = linesOf(this.waypoints(ctx), this.view(ctx)).slice(first, first + ROWS).flatMap((line) => (typeof line === 'object' ? [line.waypoint] : []));
    return shown.length === 0 ? null : { first: shown[0] as number, last: shown.at(-1) as number };
  }

  /** STEP: the map goes on to the next waypoint, and the page with it. */
  onLineKey(key: LskKey, ctx: PageContext): boolean {
    if (key !== STEP_KEY || ctx.system.stepper.mode !== 'plan') return false;
    const at = ctx.system.stepper.step(this.plan);
    if (at === null) return true;
    const page = Math.floor(lineOf(this.waypoints(ctx), at, this.view(ctx)) / ROWS);
    // A cursor left on a page that is no longer shown would type into a field nobody sees.
    if (page !== this.pageIndex) ctx.nav.setCursor(null);
    this.pageIndex = page;
    return true;
  }

  /** Put the cursor on the waypoint at `index`, or on the place after the last one, and show its page. */
  private cursorTo(index: number, ctx: PageContext): void {
    const waypoints = ctx.system.plans.waypoints(this.plan);
    const view = this.view(ctx);
    const at = Math.min(Math.max(index, view.first), waypoints.length);
    this.pageIndex = Math.floor(lineOf(waypoints, at, view) / ROWS);
    ctx.nav.setCursor(at < waypoints.length ? waypointField(at) : END_FIELD);
  }

  // ------------------------------------------------------------------ entries

  /** An identifier typed on the row of the waypoint at `index`: it goes in front of that one, or at the end. */
  private enter(text: string, index: number, ctx: PageContext): EntryResult {
    if (text.startsWith('#')) return this.enterAirway(text, index, ctx);
    if (!isIdentifier(text)) return { ok: false, message: 'INVALID IDENT' };
    const plans = ctx.system.plans;
    if (plans.waypoints(this.plan).length >= plans.capacity(this.plan)) return this.full(ctx);
    openWaypointPage(text, ctx, (record: WaypointRecord, back: PageContext) => {
      if (!this.byHand(back, () => back.system.plans.insert(this.plan, index, planWaypoint(record)))) {
        this.full(back);
        return;
      }
      // The cursor ends on the waypoint that now follows the new one, so several can be put in one after another.
      this.cursorTo(index + 1, back);
    });
    return { ok: true };
  }

  private full(ctx: PageContext): EntryResult {
    ctx.nav.notice('FPL FULL');
    return { ok: false, message: 'FPL FULL' };
  }

  /**
   * Change the plan by hand. A waypoint put into an approach or taken out of it ends the
   * approach, and on the plan that is being flown the unit says so.
   */
  private byHand<T>(ctx: PageContext, change: () => T): T {
    const plans = ctx.system.plans;
    const had = plans.procedures(this.plan).approach !== undefined;
    const result = change();
    if (had && this.plan === 'active' && plans.procedures(this.plan).approach === undefined) ctx.nav.notice('APPROACH CANCELED');
    return result;
  }

  /**
   * An airway typed on the row of the waypoint at `index`. Two things it can mean:
   *
   *   - The waypoint above that row is on the airway, and the airway is joined there.
   *     The stretch chosen on the AIRWAY page goes in after it, in front of the
   *     waypoint on the row. Nothing is taken out.
   *   - The waypoint on the row is itself one of a run of the airway's waypoints in
   *     the plan. That run is then the stretch to make longer or shorter: it starts
   *     where it started, and what the plan had of it gives way to what is chosen.
   *
   * The second is looked for first, so that an entry made on a stretch never doubles it.
   */
  private enterAirway(text: string, index: number, ctx: PageContext): EntryResult {
    const typed = AIRWAY_ENTRY.exec(text);
    if (!typed) return { ok: false, message: 'INVALID AIRWAY' };
    const [, name = '', exit] = typed;
    const plan = this.plan;
    const plans = ctx.system.plans;
    const waypoints = plans.waypoints(plan);
    const lines = airwayLines(ctx.system.nav.airway(name));
    if (lines.length === 0) return { ok: false, message: 'NO SUCH AIRWAY' };

    let incomplete = false;
    for (const line of lines) {
      const onLine = waypoints.map((waypoint) => placeOnLine(line, waypoint.ident, waypoint.position));
      const where = (waypoint: number): number => onLine[waypoint] ?? -1;
      const run = runAlongLine(onLine, index);
      if (run === null && where(index - 1) < 0) continue;
      // What the plan keeps of each waypoint. A line the database does not hold whole is not offered.
      const records = lineRecords(ctx.system.nav, line);
      if (records === null) {
        incomplete = true;
        continue;
      }

      const from = run ? where(run.first) : where(index - 1);
      /** Where in the plan the stretch goes, and how many waypoints of the plan it takes the place of. */
      const at = run ? run.first + 1 : index;
      const replaced = run ? run.last - run.first : 0;
      if (!run && waypoints.length >= plans.capacity(plan)) return this.full(ctx);

      // The waypoint named after the plus is where the airway is left, if it is on the airway. If it
      // is not, the page opens as it does without one.
      const named = exit === undefined ? -1 : line.fixes.findIndex((fix) => fix.ident === exit);
      const to = named >= 0 && named !== from ? named : run ? where(run.last) : null;

      let added = 0;
      ctx.nav.open(
        new AirwayPage({
          airway: name,
          fixes: line.fixes.map((fix) => fix.ident),
          from,
          to,
          merge: (chosen, back) => {
            // Everything passed from the waypoint where the airway is joined, which the plan has already, to the one where it is left.
            const stretch = alongLine(records, from, chosen).slice(1).map(planWaypoint);
            if (!this.byHand(back, () => back.system.plans.splice(plan, at, replaced, stretch))) return false;
            added = stretch.length;
            return true;
          },
          // The cursor ends on the waypoint that follows the stretch, so another airway can be joined at its last waypoint.
          merged: (back) => this.cursorTo(at + added, back),
        }),
      );
      return { ok: true };
    }
    return { ok: false, message: incomplete ? 'AIRWAY DATA INCOMPLETE' : 'NOT ON AIRWAY' };
  }

  /** ENTER on a waypoint with nothing typed: its data, and from there on to the waypoint at `next`. */
  private review(next: number, waypoint: PlanWaypoint, ctx: PageContext): void {
    const onward = (_record: WaypointRecord, back: PageContext): void => this.cursorTo(next, back);
    if (waypoint.kind === 'pilot') {
      const existing = ctx.system.pilotWaypoint(waypoint.ident) ?? waypoint.position;
      ctx.nav.open(new PilotWaypointPage({ ident: waypoint.ident, existing, onAccept: onward }));
    } else {
      ctx.nav.open(new DatabaseWaypointPage({ candidates: [waypoint], onAccept: onward }));
    }
  }

  // ------------------------------------------------------------------- fields

  fields(ctx: PageContext): Field[] {
    this.settle(ctx);
    const plans = ctx.system.plans;
    const waypoints = this.waypoints(ctx);
    const view = this.view(ctx);
    const fields: Field[] = [];
    const typed = (id: string): boolean => ctx.cursorFieldId === id && ctx.buffer.length > 0;
    // Nothing is typed in front of the waypoint being flown to, and the leg's two waypoints stay.
    const refused = (): EntryResult => ({ ok: false, message: NOT_BEFORE_TO });

    const first = this.pageIndex * ROWS;
    for (const [shownAt, line] of linesOf(waypoints, view).slice(first, first + ROWS).entries()) {
      if (line === 'fence' || line === 'gap') continue;
      const row = FIRST_ROW + shownAt;
      if (line === 'from') {
        // The waypoint the leg comes from can be looked at. A leg flown direct has none.
        const from = view.leg?.from ?? null;
        if (from === null || legBanner(ctx.system.tracker) !== null) continue;
        fields.push({
          id: FROM_FIELD,
          lsk: rowKey(row),
          row,
          col: WAYPOINT_COL,
          width: typed(FROM_FIELD) ? Math.min(ctx.buffer.length, ENTRY_WIDTH) : from.ident.length,
          value: () => from.ident,
          accept: refused,
          verify: () => this.review(view.first, from, ctx),
        });
        continue;
      }
      const index = line === 'end' ? waypoints.length : line.waypoint;
      const waypoint = waypoints[index];
      const id = waypoint ? waypointField(index) : END_FIELD;
      const shown = waypoint ? waypoint.ident : END_SLOT;
      const flownTo = view.leg !== null && index === view.first;
      const field: Field = {
        id,
        lsk: rowKey(row),
        row,
        col: waypoint?.procedure === undefined ? WAYPOINT_COL : PROCEDURE_COL,
        // The cursor is as wide as what it covers: the identifier, or the text being typed over it.
        width: typed(id) ? Math.min(ctx.buffer.length, ENTRY_WIDTH) : shown.length,
        value: () => shown,
        accept: flownTo ? refused : (text) => this.enter(text, index, ctx),
        // ENTER on the place for the next waypoint with nothing typed: there is nothing to take, and the cursor stays.
        verify: (): EntryResult => ({ ok: true, stay: true }),
      };
      if (waypoint) {
        if (!flownTo) {
          field.cycle = () => {
            this.pendingDelete = this.pendingDelete === index ? null : index;
          };
        }
        field.verify = () => {
          if (this.pendingDelete !== index) return this.review(index + 1, waypoint, ctx);
          this.pendingDelete = null;
          this.byHand(ctx, () => plans.remove(this.plan, index));
          // The waypoint that followed has moved up under the cursor.
          this.cursorTo(index, ctx);
          return { ok: true, stay: true };
        };
      }
      fields.push(field);
    }

    for (const word of PROCEDURE_WORDS) {
      const here = ctx.cursorFieldId === word.id;
      fields.push({
        id: word.id,
        lsk: word.lsk,
        row: word.row,
        col: 0,
        width: here ? word.id.length + 1 : word.id.length,
        value: () => word.id,
        cursorText: () => `${word.id}?`,
        accept: () => ({ ok: false, message: 'ENTER OPENS THE PAGE' }),
        verify: () => {
          ctx.nav.open(
            new ProcedurePage({
              kind: word.kind,
              plan: this.plan,
              // Back on the plan, it is shown from its start and with no cursor: what has changed may be anywhere in it.
              done: (back) => {
                this.pageIndex = 0;
                back.nav.setCursor(null);
              },
            }),
          );
        },
      });
    }

    if (this.plan === 'active') {
      fields.push({
        id: OPTION_FIELD,
        lsk: 'R5',
        row: 9,
        col: 20,
        width: 4,
        align: 'right',
        value: () => this.option,
        cursorText: () => `${this.proposed ?? this.option}?`,
        accept: () => ({ ok: false, message: 'BACK FOR NEXT CHOICE' }),
        cycle: () => {
          const now = DATA_OPTIONS.indexOf(this.proposed ?? this.option);
          this.proposed = DATA_OPTIONS[(now + 1) % DATA_OPTIONS.length] ?? 'ETE';
        },
        verify: () => {
          this.option = this.proposed ?? this.option;
          this.proposed = null;
          // Not on to ERASE, which is the next field: a second ENTER must not erase the plan.
          ctx.nav.setCursor(null);
          return { ok: true, stay: true };
        },
      });
    } else {
      const number = this.plan;
      fields.push({
        id: SELECT_FIELD,
        lsk: 'R5',
        row: 9,
        col: 17,
        width: 7,
        align: 'right',
        value: () => 'SELECT',
        cursorText: () => (this.inverted ? 'INVERT?' : 'SELECT?'),
        accept: () => ({ ok: false, message: 'ENTER SELECTS THE PLAN' }),
        cycle: () => {
          this.inverted = !this.inverted;
        },
        verify: () => {
          if (!plans.select(number, this.inverted)) return { ok: false };
          ctx.nav.show('FPL', FPL_ACTIVE);
        },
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
      accept: () => ({ ok: false, message: 'ENTER ERASES THE PLAN' }),
      verify: () => {
        if (waypoints.length === 0) return { ok: false };
        // The leg being flown is not erased with the active plan: its TO waypoint stays, with a fence behind it.
        if (this.plan === 'active') ctx.system.eraseActivePlan();
        else plans.erase(this.plan);
        this.pageIndex = 0;
        // A stored plan that has been erased is a new one again, with the cursor where its first waypoint goes.
        ctx.nav.setCursor(this.plan === 'active' ? null : END_FIELD);
        return { ok: true, stay: true };
      },
    });
    return fields;
  }

  /** A new stored plan opens with the cursor where its first waypoint goes. */
  initialCursor(ctx: PageContext): string | null {
    return this.plan !== 'active' && this.waypoints(ctx).length === 0 ? END_FIELD : null;
  }

  // ------------------------------------------------------------------- paging

  /** The stored plans this page turns through as one: those from the same place to the same place. */
  private ring(ctx: PageContext): number[] {
    return this.plan === 'active' ? [] : ctx.system.plans.alike(this.plan);
  }

  /** True on the last page there is to turn forward to (`delta` 1) or back to (`delta` -1). */
  private atEnd(delta: number, ctx: PageContext): boolean {
    const ring = this.ring(ctx);
    const lastPlan = this.plan === 'active' || this.plan === (delta > 0 ? ring.at(-1) : ring[0]);
    const lastPage = delta > 0 ? this.pageIndex >= pagesFor(this.waypoints(ctx), this.view(ctx)) - 1 : this.pageIndex === 0;
    return lastPlan && lastPage;
  }

  /** One page on or back. Past the end of a stored plan comes the next plan of its kind; past the last, the first. */
  private turn(delta: number, ctx: PageContext): void {
    const plans = ctx.system.plans;
    const pages = pagesFor(this.waypoints(ctx), this.view(ctx));
    const next = this.pageIndex + delta;
    if (next >= 0 && next < pages) {
      this.pageIndex = next;
    } else if (this.plan === 'active') {
      this.pageIndex = (next + pages) % pages;
    } else {
      const ring = this.ring(ctx);
      this.plan = ring[(ring.indexOf(this.plan) + delta + ring.length) % ring.length] ?? this.plan;
      this.pageIndex = delta > 0 ? 0 : pagesFor(plans.waypoints(this.plan)) - 1;
    }
    this.pendingDelete = null;
    ctx.nav.setCursor(null);
  }

  onStep(delta: number, ctx: PageContext): boolean {
    this.turn(delta, ctx);
    return true;
  }

  /** FPL pressed again: the next page, until there is none. Then the section moves on. */
  onSelector(ctx: PageContext): boolean {
    if (this.atEnd(1, ctx)) return false;
    this.turn(1, ctx);
    return true;
  }

  /** HOLD with the cursor on a waypoint of the plan: its holding pattern. The one that the leg comes from can have none. */
  onSection(key: SectionKey, ctx: PageContext): boolean {
    if (key === 'HOLD' && ctx.cursorFieldId === FROM_FIELD) {
      ctx.nav.notice(NO_HOLD_AT_FROM);
      return true;
    }
    const own = /^W(\d+)$/.exec(ctx.cursorFieldId ?? '');
    // A waypoint that the aircraft has passed is not on the page any more, and neither is the cursor that was on it.
    if (key !== 'HOLD' || own === null || !this.fields(ctx).some(({ id }) => id === ctx.cursorFieldId)) return false;
    openHold(this.plan, Number(own[1]), ctx, 'fpl');
    return true;
  }

  /** BACK with no cursor: the page before. From the first page of a stored plan, back to the list. */
  onBack(ctx: PageContext): boolean {
    if (!this.atEnd(-1, ctx)) {
      this.turn(-1, ctx);
      return true;
    }
    if (this.plan === 'active') return false;
    const plan = this.plan;
    ctx.nav.close();
    this.onClose?.(plan, ctx);
    return true;
  }

  onLeave(): void {
    this.pageIndex = 0;
    this.pendingDelete = null;
    this.inverted = false;
    this.proposed = null;
  }

  // ------------------------------------------------------------------ drawing

  /**
   * What the column of the active plan shows beside each waypoint that lies ahead as far as legs lead, by the
   * waypoint's place in the plan: the time or the distance from the waypoint before it (from the aircraft, for
   * the TO waypoint), the time of day the aircraft will be there, or the altitude to cross it at, which the
   * unit does not have yet. Nothing without a leg being flown. Times need a ground speed, and are dashes without.
   */
  private column(ctx: PageContext): Map<number, { text: string; color: Color; end: number }> {
    const cells = new Map<number, { text: string; color: Color; end: number }>();
    const { tracker, position } = ctx.system;
    const leg = this.plan === 'active' ? tracker.leg : null;
    // The page is not shown before the unit has been told where it is.
    if (leg === null || position === null) return cells;
    const speed = ctx.system.groundSpeed();
    let miles = 0;
    // The way to the TO waypoint is the way that is flown there, round an arc or a turn too.
    const toGo = tracker.milesToWaypoint(position) ?? distanceNm(position, leg.to.position);
    for (const { index, legNm, held } of [{ index: leg.toIndex, legNm: toGo, held: false }, ...tracker.beyond()]) {
      miles += legNm;
      // Nobody knows when the aircraft leaves a pattern that the pilot has to end, and so not when it is anywhere behind it.
      const known = speed !== null && !held;
      if (this.option === 'ETE') cells.set(index, { text: speed === null ? dashes(5) : hoursMinutes(legNm / speed), color: 'cyan', end: DATA_COL + 4 });
      else if (this.option === 'ETA') cells.set(index, { text: timeAfter(ctx.now, known ? miles / speed : null), color: 'cyan', end: DATA_COL + 4 });
      else if (this.option === 'DIS') cells.set(index, { text: String(Math.round(legNm)), color: 'green', end: DISTANCE_END });
      else cells.set(index, { text: dashes(5), color: 'cyan', end: ALTITUDE_END });
    }
    return cells;
  }

  render(b: ScreenBuilder, ctx: PageContext): void {
    const fields = this.fields(ctx);
    const waypoints = this.waypoints(ctx);
    const view = this.view(ctx);
    const counter = `${this.pageIndex + 1}/${pagesFor(waypoints, view)}`;
    const stored = this.plan !== 'active';

    if (stored) b.text(1, 0, 'FLIGHT PLAN', 'white').text(1, 13, String(this.plan), 'white').text(1, 16, counter, 'white');
    else b.text(1, 3, 'ACTIVE FPL', 'white').text(1, 16, counter, 'white');

    const words = new Set(PROCEDURE_WORDS.map((word) => word.id));
    const typing = ctx.buffer.length > 0;
    const column = this.column(ctx);
    const centre = ctx.system.stepper.centreOf(this.plan);
    if (centre !== null) b.right(STEP_ROW, 'STEP', 'white').marker('R', Number(STEP_KEY[1]));
    /** The rows that are taken up by something typed or by a prompt: nothing else is drawn on them. */
    const busy = new Set<number>();
    for (const field of fields) {
      if (field.lsk[0] !== 'L') continue;
      const index = /^W(\d+)$/.exec(field.id);
      const waypoint = index ? waypoints[Number(index[1])] : undefined;
      const flownTo = view.leg !== null && Number(index?.[1]) === view.first;
      const color: Color = words.has(field.id) ? 'white' : field.id === FROM_FIELD ? 'yellow' : flownTo ? 'magenta' : 'green';
      drawField(b, ctx, field, color);
      b.marker('L', Number(field.lsk[1]));
      const typedHere = typing && ctx.cursorFieldId === field.id;
      const deleting = waypoint !== undefined && this.pendingDelete === Number(index?.[1]) && !typing;
      if (typedHere || deleting) busy.add(field.row);
      if (field.id === FROM_FIELD && !typedHere) b.text(field.row, 0, 'FR', 'yellow');
      // The waypoint being flown to is marked as that. On any other, what it is to its approach stands in front of it.
      const tag = tagOf(waypoint);
      if (flownTo && !typedHere) b.text(field.row, 0, toLabel(ctx.system.tracker), 'magenta');
      else if (tag !== undefined && !typedHere) b.text(field.row, 0, tag, 'white');
      if (deleting) b.text(field.row, 11, 'DELETE?', 'yellow');
      const cell = index ? column.get(Number(index[1])) : undefined;
      const inTheMiddle = waypoint !== undefined && Number(index?.[1]) === centre;
      if (cell !== undefined && !busy.has(field.row)) b.right(field.row, cell.text, cell.color, inTheMiddle ? Math.min(cell.end, BEFORE_MARK) : cell.end);
      if (inTheMiddle && !typedHere) b.right(field.row, CENTRE_MARK, 'white');
    }
    // Where the plan leads is named beside the waypoint it begins with, which is the first behind the last
    // discontinuity: on that waypoint's line, or on the line of the leg if the leg comes from that waypoint
    // and the line of the waypoint itself is not shown. Not where the line is busy with an entry or a prompt,
    // or has a value of the column. A plan that is one waypoint behind its last discontinuity leads nowhere yet.
    const origin = planStart(waypoints);
    const beginning = waypoints[origin];
    const destination = origin < waypoints.length - 1 ? ctx.system.plans.destination(this.plan) : '';
    const fromThere = view.leg?.from != null && beginning !== undefined && origin < view.first && indexOnPlan([beginning], view.leg.from) === 0;
    const first = this.pageIndex * ROWS;
    const banner = view.leg === null ? null : legBanner(ctx.system.tracker);
    for (const [shownAt, line] of linesOf(waypoints, view).slice(first, first + ROWS).entries()) {
      const row = FIRST_ROW + shownAt;
      if (line === 'fence') b.text(row, PROCEDURE_COL, MISSED_APPROACH_FENCE, 'green');
      else if (line === 'gap') b.text(row, WAYPOINT_COL, DISCONTINUITY, 'green');
      else if (line === 'from' && (banner !== null || view.leg?.from === null)) b.text(row, 0, banner ?? 'DIRECT', 'yellow');
      const begins = line === 'from' ? fromThere && banner === null : typeof line === 'object' && line.waypoint === origin && !column.has(origin);
      if (begins && destination !== '' && !busy.has(row)) {
        const dash = stored ? 10 : 11;
        b.text(row, dash, '-', 'green').text(row, dash + 2, destination, 'green');
      }
    }

    for (const field of fields) if (field.lsk === 'R5') drawField(b, ctx, field, 'white');
    b.marker('R', 5);
  }
}
