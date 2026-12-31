/**
 * HOLDING PATTERN: a hold at a waypoint of a flight plan.
 *
 *        012345678901234567890123
 *    1  |HOLDING PATTERN   1/1   |
 *    2  |AT CAP      (USA)       |   the country only where the name is not the only one
 *    3  |      DIRECT ENTRY      |   how the pattern will be entered; `HOLDING`, or `EXIT HOLD` and the time, in it
 *    4  |INBOUND CRS         013 |   R2
 *    5  |MAX HOLDING TAS     259 |   worked out from the aircraft's height
 *    6  |TURN DIR          RIGHT |   R3
 *    7  |LEG TIME            1.0 |   R4
 *    8  |LEG DIS           (3.2) |   R4, second press; the one that was not given stands in brackets
 *    9  |EXIT MODE        MANUAL |   R5
 *   10  |OK? ENTER        CANCEL |   R5, second press
 *
 * It is opened with HOLD while the cursor is on a waypoint: of a flight plan
 * page, of the DIRECT page, or on the TO waypoint of a NAVIGATION page. And a
 * direct-to to a waypoint with a hold passes through it: ENTER keeps the hold,
 * and CANCEL takes it away; either way the aircraft then goes direct.
 *
 *   A new hold    the cursor is on INBOUND CRS, which has the course on which the plan comes
 *                 to the waypoint. ENTER, or a course typed and ENTER; the entry appears.
 *                 LEG TIME, ENTER. `OK? ENTER` appears, and ENTER once more programs it.
 *   Anything else a line select key, a value typed or BACK for the other choice, ENTER.
 *   Change, end   the same page shows a hold that is there: ENTER leaves it as it is.
 *
 * Times and distances are typed as digits, the last of which is tenths: `15` is
 * 1.5. One digit alone is whole minutes or miles, since nothing less than one can
 * be given.
 */

import { runAround } from '../../fpl/legs.ts';
import type { PlanId, PlanWaypoint } from '../../fpl/plans.ts';
import type { HoldExit, HoldingPattern } from '../../fpl/shapes.ts';
import { HOLD_MINUTES, HOLD_NM, publishedCourse, wayTo } from '../../fpl/shapes.ts';
import { wrap360 } from '../../geo/course.ts';
import type { TurnSide } from '../../geo/path.ts';
import { endCourse, otherSide } from '../../geo/path.ts';
import { distanceNm } from '../../geo/position.ts';
import { entryOf, holdLegMinutes, holdLegNm, mostHoldingTasKt } from '../../guidance/holding.ts';
import { parseCourseEntry, parseTenthsEntry } from '../fields.ts';
import { hoursMinutesTenths, whole } from '../format.ts';
import type { LskKey } from '../keys.ts';
import type { EntryResult, Field, Page, PageContext } from '../page.ts';
import { drawField } from '../page.ts';
import type { ScreenBuilder } from '../screen.ts';
import { dashes } from '../screen.ts';
import { ENTRY_WORDS } from './leg-words.ts';
import { directionText, legMade, variationAt } from './nav-common.ts';

/** Values end here, one column short of the edge. */
const END = 22;
const COUNTRY_COL = 12;
const COURSE = 'CRS';
const TURN = 'TURN';
const TIME = 'TIME';
const DISTANCE = 'DIS';
const EXIT = 'EXIT';
const CANCEL = 'CANCEL';
const WORD: Readonly<Record<TurnSide, string>> = { L: 'LEFT', R: 'RIGHT' };

/** The waypoint that the leg comes from is behind the aircraft: a hold there would never be flown. */
export const NO_HOLD_AT_FROM = 'NO HOLD AT FR WPT';

/** What comes of leaving the page: back to the page it was opened from, or direct to the waypoint. */
type Then = 'back' | 'direct';

export interface HoldingPageOptions {
  plan: PlanId;
  /** The waypoint, by its place in the plan. */
  index: number;
  onOk: Then;
  onCancel: Then;
  /** The hold can be looked at and not changed: that of the TO waypoint, seen from ACTIVE FPL. */
  readOnly?: boolean;
}

/** The course on which a plan comes to one of its waypoints, degrees true: along the leg being flown, if it is that one, or else along the leg from the waypoint before. Null where nothing leads there. */
function arrivingTrue(ctx: PageContext, plan: PlanId, index: number): number | null {
  const { tracker, plans } = ctx.system;
  const { leg } = tracker;
  if (plan === 'active' && leg !== null && leg.toIndex === index) return endCourse(leg.path);
  const waypoints = plans.waypoints(plan);
  const [before, waypoint] = [waypoints[index - 1], waypoints[index]];
  if (before === undefined || waypoint === undefined || runAround(waypoints, index).first === index) return null;
  if (before.procedureTurn !== undefined) return before.procedureTurn.inboundTrue;
  return endCourse(wayTo(before, waypoint));
}

/** Two patterns are the same in everything, or there is none in either place. */
function isSameHold(one: HoldingPattern | null | undefined, other: HoldingPattern | null | undefined): boolean {
  if (!one || !other) return !one && !other;
  return one.inboundTrue === other.inboundTrue && one.variation === other.variation && one.turn === other.turn && one.minutes === other.minutes && one.distanceNm === other.distanceNm && one.exit === other.exit;
}

export class HoldingPatternPage implements Page {
  readonly id = 'HOLDING';
  private readonly options: HoldingPageOptions;
  private readonly waypoint: PlanWaypoint;
  /** The hold as the plan has it, if it has one. */
  private readonly existing: HoldingPattern | null;
  /** The hold as it stands on the page. The course is null until one is known. */
  private course: { trueDeg: number; variation: number | null } | null;
  private turn: TurnSide;
  private minutes: number | null;
  private nm: number | null;
  private exit: HoldExit;
  private changed = false;
  /** The waypoint was still ahead of the aircraft when the page was opened, or being flown to. */
  private readonly ahead: boolean;
  /** The course has been verified or typed: the entry is known. */
  private entered: boolean;
  /** `OK? ENTER` stands on line 10. */
  private ready: boolean;

  constructor(options: HoldingPageOptions, ctx: PageContext) {
    this.options = options;
    const waypoint = ctx.system.plans.waypoints(options.plan)[options.index] as PlanWaypoint;
    this.waypoint = waypoint;
    const hold = waypoint.hold ?? null;
    this.existing = hold;
    this.ahead = !this.isBehind(ctx);
    const arriving = hold === null ? arrivingTrue(ctx, options.plan, options.index) : null;
    this.course = hold !== null ? { trueDeg: hold.inboundTrue, variation: hold.variation } : arriving === null ? null : { trueDeg: arriving, variation: variationAt(ctx, waypoint) };
    this.turn = hold?.turn ?? 'R';
    this.minutes = hold === null ? HOLD_MINUTES.least : hold.minutes;
    this.nm = hold?.distanceNm ?? null;
    this.exit = hold?.exit ?? 'MANUAL';
    this.entered = hold !== null;
    this.ready = hold !== null;
  }

  /** True while the aircraft flies the pattern of this page. */
  private flown(ctx: PageContext): boolean {
    const { holding, leg } = ctx.system.tracker;
    return this.existing !== null && this.options.plan === 'active' && holding !== null && leg?.toIndex === this.options.index;
  }

  /** The cursor is on the course of a new hold. For one that is being flown, and that the pilot has gone direct to, it is on CANCEL. */
  initialCursor(ctx: PageContext): string | null {
    if (this.existing === null) return COURSE;
    return this.options.onOk === 'direct' && this.flown(ctx) ? CANCEL : null;
  }

  private draft(): HoldingPattern | null {
    if (this.course === null) return null;
    return { inboundTrue: this.course.trueDeg, variation: this.course.variation, turn: this.turn, minutes: this.minutes, distanceNm: this.nm, exit: this.exit, pilot: this.changed || this.existing === null || this.existing.pilot };
  }

  /** The entry of a field has been taken: the cursor goes, and the page asks whether all of it is right. */
  private settled(ctx: PageContext): void {
    this.changed = true;
    this.ready = this.course !== null;
    ctx.nav.setCursor(null);
  }

  /** The aircraft has left the waypoint behind, as the plan goes. */
  private isBehind(ctx: PageContext): boolean {
    const { leg } = ctx.system.tracker;
    return this.options.plan === 'active' && leg !== null && leg.toIndex > this.options.index;
  }

  /**
   * What the page was opened for is still as it was: the waypoint is where it was, in the plan and on the map, and has the hold
   * that the page began with. If not, a word in the scratchpad says so.
   */
  private stands(ctx: PageContext): boolean {
    const now = ctx.system.plans.waypoints(this.options.plan)[this.options.index];
    if (now !== undefined && now.ident === this.waypoint.ident && distanceNm(now.position, this.waypoint.position) < 0.01 && isSameHold(now.hold, this.existing)) return true;
    ctx.nav.notice('FPL HAS CHANGED');
    return false;
  }

  private leave(then: Then, ctx: PageContext): void {
    if (then === 'direct') {
      if (legMade(ctx.system.directToPlan(this.options.index), ctx)) ctx.nav.show('NAV', 0);
      return;
    }
    ctx.nav.close();
    ctx.nav.setCursor(null);
  }

  /** ENTER with no cursor: what stands on the page is what is flown. */
  onEnter(ctx: PageContext): boolean {
    if (this.options.readOnly) {
      this.leave('back', ctx);
      return true;
    }
    const hold = this.draft();
    if (hold === null) {
      ctx.nav.notice('ENTER INBOUND CRS');
      return true;
    }
    if (!this.ready) {
      this.entered = true;
      this.ready = true;
      return true;
    }
    if (!this.stands(ctx)) return true;
    if (this.changed || this.existing === null) {
      // The aircraft has come past the waypoint while the page stood open: a hold there would never be flown. A direct-to turns back to it.
      if (this.options.onOk === 'back' && this.ahead && this.isBehind(ctx)) {
        ctx.nav.notice('WPT PASSED');
        return true;
      }
      ctx.system.setHold(this.options.plan, this.options.index, hold);
    }
    this.leave(this.options.onOk, ctx);
    return true;
  }

  private cancel(ctx: PageContext): EntryResult | void {
    if (!this.stands(ctx)) return { ok: false };
    ctx.system.setHold(this.options.plan, this.options.index, null);
    this.leave(this.options.onCancel, ctx);
  }

  // ------------------------------------------------------------------- fields

  fields(ctx: PageContext): Field[] {
    return this.options.readOnly ? [] : this.values(ctx);
  }

  /** Every value of the page, as the field it is where it can be changed. */
  private values(ctx: PageContext): Field[] {
    const air = ctx.system.steering.air;
    const hold = this.draft();
    /** A field on the right of its line, as wide as what it shows or what is typed on it. */
    const field = (id: string, lsk: LskKey, row: number, text: string, more: Partial<Field> & Pick<Field, 'accept'>): Field => {
      const typing = ctx.cursorFieldId === id && ctx.buffer.length > 0;
      const width = typing ? Math.min(6, Math.max(ctx.buffer.length, 3)) : text.length;
      return { id, lsk, row, col: END + 1 - width, width, align: 'right', value: () => text, ...more };
    };
    const inBrackets = (value: number | null): string => (value === null ? `(${dashes(3)})` : `(${value.toFixed(1)})`);
    const minutes = this.minutes !== null ? this.minutes.toFixed(1) : inBrackets(hold === null || air === null ? null : holdLegMinutes(hold, air));
    const miles = this.nm !== null ? this.nm.toFixed(1) : inBrackets(hold === null || air === null ? null : holdLegNm(hold, air));
    const shown = this.course === null ? null : { degrees: publishedCourse(this.course.trueDeg, this.course.variation), isTrue: this.course.variation === null };
    const fields: Field[] = [
      field(COURSE, 'R2', 4, directionText(shown), {
        accept: (text) => {
          const course = parseCourseEntry(text);
          if (course === null) return { ok: false, message: 'CRS IS 1 TO 360' };
          const variation = variationAt(ctx, this.waypoint);
          this.course = { trueDeg: wrap360(course + (variation ?? 0)), variation };
          this.entered = true;
          // A new hold goes on to its leg time. Of one that is there the page asks at once whether all of it is right.
          if (this.existing !== null) this.settled(ctx);
          return { ok: true };
        },
        verify: (): EntryResult | void => {
          if (this.course === null) return { ok: false };
          this.entered = true;
          if (this.existing !== null) ctx.nav.setCursor(null);
        },
      }),
      field(TIME, 'R4', 7, minutes, {
        accept: (text) => {
          const value = parseTenthsEntry(text);
          if (value === null || value < HOLD_MINUTES.least || value > HOLD_MINUTES.most) return { ok: false, message: '1.0 TO 9.9 AS 10 TO 99' };
          this.minutes = value;
          this.nm = null;
          this.settled(ctx);
          return { ok: true };
        },
        verify: () => {
          this.ready = this.course !== null;
          ctx.nav.setCursor(null);
        },
      }),
      field(TURN, 'R3', 6, WORD[this.turn], {
        accept: () => ({ ok: false, message: 'BACK FOR OTHER SIDE' }),
        cycle: () => {
          this.turn = otherSide(this.turn);
          this.changed = true;
        },
        verify: () => this.settled(ctx),
      }),
      field(DISTANCE, 'R4', 8, miles, {
        accept: (text) => {
          const value = parseTenthsEntry(text);
          if (value === null || value < HOLD_NM.least || value > HOLD_NM.most) return { ok: false, message: '1.0 TO 50.0 AS 10 TO 500' };
          this.nm = value;
          this.minutes = null;
          this.settled(ctx);
          return { ok: true };
        },
        verify: () => {
          this.ready = this.course !== null;
          ctx.nav.setCursor(null);
        },
      }),
      field(EXIT, 'R5', 9, this.exit, {
        accept: () => ({ ok: false, message: 'BACK FOR OTHER MODE' }),
        cycle: () => {
          this.exit = this.exit === 'MANUAL' ? 'AUTO' : 'MANUAL';
          this.changed = true;
        },
        verify: () => this.settled(ctx),
      }),
    ];
    if (this.existing !== null) {
      fields.push(field(CANCEL, 'R5', 10, ctx.cursorFieldId === CANCEL ? 'CANCEL ?' : 'CANCEL', { accept: () => ({ ok: false, message: 'ENTER CANCELS THE HOLD' }), verify: () => this.cancel(ctx) }));
    }
    return fields;
  }

  // ------------------------------------------------------------------ drawing

  /** Line 3: how the pattern will be entered, once its course is known; or how it is being flown. */
  private drawStatus(b: ScreenBuilder, ctx: PageContext): void {
    const { tracker } = ctx.system;
    if (this.flown(ctx)) {
      // With the simulator silent nobody knows how far round the aircraft is.
      const seconds = ctx.system.groundSpeed() === null ? null : tracker.secondsToGo();
      if (tracker.holding?.hold.exit === 'AUTO') b.text(3, 0, 'EXIT HOLD', 'cyan').right(3, seconds === null ? dashes(6) : hoursMinutesTenths(seconds / 3600), 'cyan', END);
      else b.center(3, tracker.holding?.established ? 'HOLDING' : ENTRY_WORDS[tracker.holding?.entry ?? 'direct'], 'green');
      return;
    }
    // On the way to a direct-to the aircraft will come from where it is, and not from the waypoint before. So it will to a
    // waypoint that it is flying to and has passed.
    const { plan, index, onOk } = this.options;
    const flownTo = plan === 'active' && tracker.leg?.toIndex === index;
    const arriving = onOk === 'direct' ? ctx.system.directCourse(this.waypoint.position) : flownTo ? ctx.system.arrivalCourse() : arrivingTrue(ctx, plan, index);
    if (!this.entered || this.course === null || arriving === null) return;
    b.center(3, ENTRY_WORDS[entryOf(arriving, { inboundTrue: this.course.trueDeg, turn: this.turn })], 'green');
  }

  render(b: ScreenBuilder, ctx: PageContext): void {
    const { waypoint } = this;
    b.text(1, 0, 'HOLDING PATTERN', 'white').text(1, 18, '1/1', 'white');
    b.text(2, 0, 'AT', 'magenta').text(2, 3, waypoint.ident, 'magenta');
    if (waypoint.region !== undefined && ctx.system.nav.find(waypoint.ident, null).length > 1) b.text(2, COUNTRY_COL, `(${waypoint.region})`, 'green');
    this.drawStatus(b, ctx);
    const altitude = ctx.system.sim.ownship?.altitudeFt ?? null;
    b.text(4, 0, 'INBOUND CRS', 'green').text(5, 0, 'MAX HOLDING TAS', 'green').text(6, 0, 'TURN DIR', 'green');
    b.text(7, 0, 'LEG TIME', 'cyan').text(8, 0, 'LEG DIS', 'green').text(9, 0, 'EXIT MODE', 'green');
    b.right(5, whole(altitude === null ? null : mostHoldingTasKt(altitude), 3), 'green', END);
    // A page that is only looked at has its values in the same places, with no key beside them and nothing to cancel.
    const readOnly = this.options.readOnly === true;
    for (const field of this.values(ctx)) {
      if (readOnly && field.id === CANCEL) continue;
      drawField(b, ctx, field, field.id === TIME ? 'cyan' : field.id === CANCEL ? 'white' : 'green');
      if (!readOnly) b.marker('R', Number(field.lsk[1]));
    }
    if (this.ready) b.text(10, 0, 'OK? ENTER', 'white');
  }
}

/**
 * HOLD was pressed with the cursor on a waypoint of a plan: its holding pattern, or a word in the scratchpad where it can
 * have none. `from`: the page it was pressed on. ACTIVE FPL shows the hold of the TO waypoint and changes nothing of it.
 */
export function openHold(plan: PlanId, index: number, ctx: PageContext, from: 'nav' | 'fpl' | 'direct' = 'nav'): void {
  const waypoints = ctx.system.plans.waypoints(plan);
  const waypoint = waypoints[index];
  if (waypoint === undefined) return;
  const flownTo = plan === 'active' && ctx.system.tracker.leg?.toIndex === index;
  if (waypoint.hold === undefined) {
    if (from === 'fpl' && flownTo) return ctx.nav.notice('USE NAV PAGE FOR TO WPT');
    // Where an arc ends on the final approach course there is no room for one.
    if (waypoint.arc !== undefined && waypoint.procedure === 'approach' && waypoints[index + 1]?.arc === undefined) return ctx.nav.notice('NO HOLD AT END OF ARC');
  }
  ctx.nav.open(new HoldingPatternPage({ plan, index, onOk: 'back', onCancel: from === 'direct' ? 'direct' : 'back', readOnly: from === 'fpl' && flownTo }, ctx));
}

/**
 * The pilot goes direct to a waypoint: one by its name, wherever the active plan has it, or the plan's at `index`. If a hold
 * is flown where that leads to, its page is shown first: ENTER keeps the hold, CANCEL takes it away, and the aircraft goes
 * direct after either. False where there is no hold to ask about.
 */
export function openDirectHold(to: Pick<PlanWaypoint, 'ident' | 'position'> | number, ctx: PageContext): boolean {
  const { tracker, plans, position } = ctx.system;
  // Of a waypoint that the plan has twice in a row, the hold can be at the second.
  const index = typeof to === 'number' ? tracker.leadsTo(to) : tracker.placeOf(to);
  if (plans.waypoints('active')[index]?.hold === undefined || position === null) return false;
  ctx.nav.open(new HoldingPatternPage({ plan: 'active', index, onOk: 'direct', onCancel: 'direct' }, ctx));
  return true;
}
