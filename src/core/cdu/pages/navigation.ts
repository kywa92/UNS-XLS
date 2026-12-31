/**
 * The four NAVIGATION pages.
 *
 * Pages 1 to 3 begin with the leg being flown, and it is made on them:
 *
 *        012345678901234567890123          012345678901234567890123
 *    1  |    NAVIGATION 1/4      |     1  |    NAVIGATION 2/4      |
 *    2  |FR HEMET          00:43 |  L1 2  |FR TBC            15:41 |
 *    3  |TO CORLA          01:01 |  L2 3  |TO FMN            16:00 |
 *    4  |NX MEI            21:49 |     4  |                        |
 *    5  |DIS   (42)        120.4 |     5  |WIND  ↓ 11          8← |
 *    6  |ETE             00:17.4 |     6  |ETA-KDTW          18:59 |
 *    7  |DTK   (90)          069 |     7  |FUEL-KDTW          1377 |
 *    8  |GS                  119 |     8  |TKE              R  008 |
 *    9  |WIND            327/ 13 |     9  |XTK     ENRTE    L 5.00 |
 *   10  |        -AUTO-          |  R5 10 |SXTK             ------ |
 *
 *        012345678901234567890123          012345678901234567890123
 *    1  |    NAVIGATION 3/4      |     1  |    NAVIGATION 4/4      |
 *    2  |FR ABQ            01:09 |     3  |   IDENT  ------        |
 *    3  |TO PGS            01:57 |     5  |   POS  N 33 40.50      |
 *    5  |DRIFT            R  002 |     6  |        W117 52.10      |
 *    6  |VAR              E   12 |     9  |            SIM     0.0 |
 *    7  |TAS                 420 |
 *    8  |HDG                 269 |
 *    9  |BRG                 219 |
 *   10  |TK                  267 |
 *
 * Line 2 has the waypoint the leg comes from, and the time the aircraft was
 * there; `DIRECT` for a leg flown from where the aircraft was. Line 3 has the
 * waypoint it leads to, and the time the aircraft will be there. Line 4 is
 * for the thirty seconds before a leg change: the waypoint after that, with
 * the length and the track of the leg to it in brackets on page 1.
 *
 * In an arc, a procedure turn and a holding pattern lines 2 to 7 say what is
 * flown (leg-words.ts), and line 10 of page 1 is empty while the aircraft holds.
 *
 *        012345678901234567890123          012345678901234567890123
 *    2  |PSEUDO VORTAC           |     9  |XTK     ENRTE    R 4.98 |
 *    3  |TO LNK             14:02|    10  |SXTK             R  5.0 |  R5
 *    4  |HDG SELECT          205 |
 *    7  |DTK                 210 |  R4
 *
 * While a heading is flown that was typed on HEADING VECTOR, line 4 has it, in
 * yellow: `HDG SELECT`, or `HDG INTERCEPT` for one that is to meet the leg.
 *
 * The keys:
 *
 *   - With no leg yet, page 1 opens with the cursor on FR and the first leg of
 *     the active plan on show. ENTER, ENTER makes it the leg.
 *   - ENTER on FR goes on to TO, and the cursor then covers both: ENTER there
 *     makes the leg from the one to the other. A waypoint typed on either is
 *     taken from the active plan if the plan has one of that name, and is
 *     looked up on its page otherwise.
 *   - The cursor put on TO alone, and ENTER: direct to that waypoint from
 *     where the aircraft is.
 *   - On page 1, BACK on the leg change mode proposes the other one (`MAN?`,
 *     `AUTO?`) and ENTER takes it.
 *   - On a leg flown direct, R4 puts the cursor on DTK: a course typed there is the one
 *     on which the aircraft comes to the waypoint, and line 2 says `PSEUDO VORTAC`. The
 *     cursor goes on to the leg change mode, which is MAN then if the waypoint lies
 *     behind the aircraft, as that course goes.
 *   - On page 2, R5 puts the cursor on SXTK: `L50` has the aircraft fly 5.0 miles to
 *     the left of the leg. BACK proposes `CANCEL?`, and ENTER takes it. XTK goes on
 *     being measured from the leg itself.
 *   - In a holding pattern, R1 puts the cursor on the way it is left: BACK proposes
 *     the other one, and ENTER takes it. With AUTO the aircraft leaves the pattern
 *     when it next comes to the waypoint.
 *   - HOLD with the cursor on the TO waypoint shows its HOLDING PATTERN page. The
 *     FROM waypoint is behind the aircraft and can have none, and nor can the waypoints
 *     of a leg that is not made yet: the scratchpad says so.
 *     A direct-to to a waypoint with a hold asks there first whether to keep it.
 *
 * Right-hand values end in column 22.
 *
 * Not here yet: the altitude in the place of the time on line 3.
 */

import type { PlanWaypoint } from '../../fpl/plans.ts';
import { planWaypoint } from '../../fpl/plans.ts';
import { runAround } from '../../fpl/legs.ts';
import { turnAngle, windComponents, wrap360 } from '../../geo/course.ts';
import { formatLatitude, formatLongitude } from '../../geo/position.ts';
import type { LegState } from '../../guidance/tracker.ts';
import { legState } from '../../guidance/tracker.ts';
import { driftAngle, toMagnetic, variationEast } from '../../sim/types.ts';
import { isIdentifier, parseCourseEntry, parseSideEntry } from '../fields.ts';
import { bearing3, hoursMinutesTenths, sided, whole } from '../format.ts';
import type { SectionKey } from '../keys.ts';
import type { EntryResult, Field, Page, PageContext } from '../page.ts';
import { drawField, formatTime, timeAfter } from '../page.ts';
import type { ScreenBuilder } from '../screen.ts';
import { dashes } from '../screen.ts';
import type { BesideRefusal } from '../system.ts';
import { NO_HOLD_AT_FROM, openDirectHold, openHold } from './holding.ts';
import type { LegWords } from './leg-words.ts';
import { holdOnShow, legBanner, legWords, toLabel } from './leg-words.ts';
import type { Shown } from './nav-common.ts';
import { directionText, isShownCourse, legMade, positionColor, shownDirection, variationAt } from './nav-common.ts';
import { openWaypointPage } from './waypoint.ts';

/** Right-hand values end here, one column short of the edge. */
const END = 22;
const TITLE_COL = 4;
const FR_FIELD = 'FR';
const TO_FIELD = 'TO';
/** The leg change mode on page 1. HEADING VECTOR puts the cursor there, after a course was typed. */
export const MODE_FIELD = 'MODE';
const EXIT_FIELD = 'EXIT';
const COURSE_FIELD = 'DTK';
const BESIDE_FIELD = 'SXTK';
/** The two waypoints of the leg stand here, behind `FR` and `TO`. */
const LEG_COL = 3;
const IDENT_WIDTH = 6;
/** What the waypoint alert adds to DIS and DTK stands here, in brackets. */
const NEXT_COL = 6;
/** The leg change mode stands in the middle of line 10: `-AUTO-` from this column, and the shorter words a column further in. */
const MODE_COL = 8;
const MODE_WIDTH = 6;
/** The letter that says to which side stands here, on the lines that have one. */
const SIDE_COL = 17;

const NOT_BESIDE: Readonly<Record<BesideRefusal, string>> = { 'no-leg': 'NO SXTK WITHOUT A LEG', approach: 'NO SXTK IN AN APPROACH', maneuver: 'NO SXTK IN TURN OR HOLD' };

/** The four arrows of the wind line. The display's font has them. */
export const ARROW = { up: '↑', down: '↓', left: '←', right: '→' } as const;

/** The leg on show and where the unit is on it: the leg being flown, or while there is none the first leg of the plan as it is offered. */
interface LegOnShow {
  from: PlanWaypoint | null;
  to: PlanWaypoint | null;
  /** True for the leg being flown. */
  flown: boolean;
  /** Null while there is no TO waypoint to measure to. */
  state: LegState | null;
  /** The way the aircraft is going over the ground, degrees true, while it moves fast enough to reckon with. */
  trackTrue: number | null;
  /**
   * Hours to the TO waypoint of the leg being flown and on for `moreNm` nautical miles, at the aircraft's
   * ground speed. Null where the unit has no position or the aircraft no speed to reckon with, and for a
   * leg that is only offered.
   */
  hoursTo(moreNm: number): number | null;
}

function legOnShow(ctx: PageContext): LegOnShow {
  const { tracker, position } = ctx.system;
  const speed = ctx.system.groundSpeed();
  const trackTrue = speed === null ? null : (ctx.system.sim.ownship?.trackTrue ?? null);
  const leg = tracker.leg;
  if (leg !== null) {
    const state = position === null ? null : tracker.state(position);
    // Round an arc, a turn or a pattern where there is one.
    const nm = state === null ? null : tracker.milesToWaypoint(ctx.system.position);
    const hoursTo = (moreNm: number): number | null => (nm === null || speed === null ? null : (nm + moreNm) / speed);
    return { from: leg.from, to: leg.to, flown: true, state, trackTrue, hoursTo };
  }
  const offered = tracker.proposal();
  const from = offered?.from ?? null;
  const to = offered?.to ?? null;
  // Before the first leg is made, it is measured as it would be: from where the unit is, or from its first waypoint.
  const state = from === null || to === null ? null : legState(from.position, to.position, position ?? from.position);
  return { from, to, flown: false, state, trackTrue, hoursTo: () => null };
}

/**
 * Lines 2 to 4 of NAVIGATION 1, 2 and 3: the leg being flown, the two keys that make a leg, and
 * the line of the waypoint alert.
 */
class LegLines {
  /** The FROM waypoint that has been entered or verified. The cursor is on TO and covers both, and ENTER there makes the leg. */
  private from: PlanWaypoint | null = null;
  /** The other way to leave the holding pattern stands under the cursor, to be taken with ENTER. */
  private otherExit = false;

  /** What belongs to the cursor goes when the cursor goes: also when the leg has been made, and when the page is left. */
  private settle(ctx: PageContext): void {
    if (ctx.cursorFieldId !== TO_FIELD) this.from = null;
    // The pattern is over, and the way to leave it is not on the page any more: the cursor does not wait there for the next one.
    if (ctx.cursorFieldId === EXIT_FIELD && !holdOnShow(ctx.system.tracker)) {
      ctx.nav.setCursor(null);
      this.otherExit = false;
    }
    if (ctx.cursorFieldId !== EXIT_FIELD) this.otherExit = false;
  }

  /** An identifier typed on FR or TO: the active plan's waypoint of that name, or else what its waypoint page gives. */
  private enter(text: string, ctx: PageContext, then: (waypoint: PlanWaypoint, ctx: PageContext) => boolean): EntryResult {
    if (!isIdentifier(text)) return { ok: false, message: 'INVALID IDENT' };
    const onPlan = ctx.system.tracker.onPlan(text);
    if (onPlan !== null) return then(planWaypoint(onPlan), ctx) ? { ok: true } : { ok: false };
    openWaypointPage(text, ctx, (record, back) => {
      then(planWaypoint(record), back);
    });
    return { ok: true };
  }

  /** The leg is made: from the FROM waypoint that was entered, or direct. False, with a notice, where it cannot be. */
  private go(to: PlanWaypoint, ctx: PageContext): boolean {
    // Direct to a waypoint with a hold: its page asks first whether the hold is to be kept.
    if (this.from === null && openDirectHold(to, ctx)) return true;
    if (!legMade(this.from !== null ? ctx.system.flyLeg(this.from, to) : ctx.system.directTo(to), ctx)) return false;
    ctx.nav.setCursor(null);
    return true;
  }

  fields(ctx: PageContext): Field[] {
    this.settle(ctx);
    const tracker = ctx.system.tracker;
    const leg = legOnShow(ctx);
    const typing = (id: string): boolean => ctx.cursorFieldId === id && ctx.buffer.length > 0;
    const typed = Math.min(ctx.buffer.length, IDENT_WIDTH);
    // A leg flown direct has the word where the FROM waypoint would stand. So has an arc, a turn or a pattern, until the
    // cursor comes there: then it is the FROM waypoint of the next leg that is asked for, and in a pattern there is none yet.
    const banner = this.from === null && ctx.cursorFieldId !== FR_FIELD ? legBanner(tracker) : null;
    const holding = this.from === null && tracker.holding !== null;
    // A course that was typed comes from no waypoint either, and is not flown direct.
    const direct = leg.flown && leg.from === null && this.from === null && banner === null && !holding && !tracker.leg?.typed;
    const from = this.from ?? (holding ? null : leg.from);
    const to = this.from === null ? leg.to : (tracker.following(this.from) ?? leg.to);
    // In a procedure turn the aircraft is on its way to the inbound course first.
    const place = this.from === null && ctx.cursorFieldId !== TO_FIELD ? legWords(ctx.system).place : null;

    const fr: Field = {
      id: FR_FIELD,
      lsk: 'L1',
      row: 2,
      col: direct || banner !== null ? 0 : LEG_COL,
      width: typing(FR_FIELD) ? typed : (banner?.length ?? from?.ident.length ?? IDENT_WIDTH),
      value: () => banner ?? (direct ? 'DIRECT' : (from?.ident ?? dashes(IDENT_WIDTH))),
      accept: (text) =>
        this.enter(text, ctx, (waypoint, back) => {
          this.from = waypoint;
          back.nav.setCursor(TO_FIELD);
          return true;
        }),
      // ENTER on the waypoint as it stands: it is the one the leg comes from, and the cursor goes on to cover TO as well.
      verify: (): EntryResult | void => {
        if (direct || from === null) return { ok: false };
        this.from = planWaypoint(from);
        ctx.nav.setCursor(TO_FIELD);
      },
    };
    const toField: Field = {
      id: TO_FIELD,
      lsk: 'L2',
      row: 3,
      col: LEG_COL,
      width: typing(TO_FIELD) ? typed : (place ?? to?.ident ?? dashes(IDENT_WIDTH)).length,
      value: () => place ?? to?.ident ?? dashes(IDENT_WIDTH),
      accept: (text) => this.enter(text, ctx, (waypoint, back) => this.go(waypoint, back)),
      // ENTER on the waypoint as it stands makes the leg, and takes the cursor away. Dashes are no waypoint.
      verify: (): EntryResult | void => {
        if (to === null || !this.go(planWaypoint(to), ctx)) return { ok: false };
      },
    };
    return holdOnShow(tracker) ? [fr, toField, this.exitField(ctx)] : [fr, toField];
  }

  /** How the pattern is left: `MANUAL`, not before the pilot says so, or `AUTO`, the next time the aircraft comes to the waypoint. */
  private exitField(ctx: PageContext): Field {
    const { tracker } = ctx.system;
    const exit = tracker.leg?.to.hold?.exit ?? 'MANUAL';
    const other = exit === 'MANUAL' ? 'AUTO' : 'MANUAL';
    const text = this.otherExit ? `${other}?` : exit;
    return {
      id: EXIT_FIELD,
      lsk: 'R1',
      row: 2,
      col: END + 1 - text.length,
      width: text.length,
      value: () => text,
      accept: () => ({ ok: false, message: 'BACK FOR OTHER MODE' }),
      cycle: () => {
        this.otherExit = !this.otherExit;
      },
      verify: () => {
        const { leg } = tracker;
        const hold = leg?.to.hold;
        if (this.otherExit && leg !== null && hold !== undefined) ctx.system.setHold('active', leg.toIndex, { ...hold, exit: other, pilot: true });
        ctx.nav.setCursor(null);
      },
    };
  }

  /** HOLD with the cursor on the TO waypoint of the leg being flown: its holding pattern. On any other waypoint of the page, why there can be none. */
  onSection(key: SectionKey, ctx: PageContext): boolean {
    if (key !== 'HOLD') return false;
    const { leg, holding } = ctx.system.tracker;
    if (ctx.cursorFieldId === FR_FIELD && holding === null && legOnShow(ctx).from !== null) {
      ctx.nav.notice(NO_HOLD_AT_FROM);
      return true;
    }
    if (ctx.cursorFieldId !== TO_FIELD) return false;
    if (leg !== null && this.from === null) {
      openHold('active', leg.toIndex, ctx);
      return true;
    }
    if (this.from === null && legOnShow(ctx).to === null) return false;
    ctx.nav.notice('MAKE THE LEG FIRST');
    return true;
  }

  draw(b: ScreenBuilder, ctx: PageContext, fields: readonly Field[]): void {
    const tracker = ctx.system.tracker;
    const leg = legOnShow(ctx);
    const fr = fields.find((field) => field.id === FR_FIELD);
    const to = fields.find((field) => field.id === TO_FIELD);
    const exit = fields.find((field) => field.id === EXIT_FIELD);
    const flown = tracker.leg;
    const words = legWords(ctx.system);
    const banner = legBanner(tracker);

    // With the cursor on TO after FR, the FROM waypoint stands in the cursor's colours too: the two are one leg.
    if (fr !== undefined) {
      if (fr.col === LEG_COL) b.text(2, 0, 'FR', 'yellow');
      if (this.from !== null && ctx.cursorFieldId === TO_FIELD) b.text(2, LEG_COL, this.from.ident, 'yellow', { inverse: true });
      else drawField(b, ctx, fr, 'yellow');
    }
    b.text(3, 0, this.from === null ? toLabel(tracker) : 'TO', 'magenta');
    if (to !== undefined) drawField(b, ctx, to, 'magenta');
    b.marker('L', 1).marker('L', 2);
    if (exit !== undefined) {
      drawField(b, ctx, exit, 'white');
      b.marker('R', 1);
    }

    // The time at the start of the leg, and the time at its end. Neither without a speed to reckon with; and what is no leg
    // from a waypoint has no time at its start.
    const moving = leg.trackTrue !== null;
    const since = flown !== null && flown.since !== null && moving ? formatTime(new Date(flown.since)) : dashes(5);
    if (banner === null) b.right(2, since, 'cyan', END);
    b.right(3, words.timed ? timeAfter(ctx.now, leg.hoursTo(0)) : dashes(5), 'cyan', END);

    // A heading that is flown in the place of the leg.
    const { vector } = tracker;
    if (vector !== null) {
      b.text(4, 0, vector.mode === 'select' ? 'HDG SELECT' : 'HDG INTERCEPT', 'yellow').right(4, bearing3(vector.headingMag), 'yellow', END);
      return;
    }
    // What comes next: in a turn or a pattern, and before an arc.
    const { news } = words;
    if (news !== null) {
      if (news.centred) b.center(4, news.text, 'green');
      else b.text(4, 0, news.text, news.secondsToGo === undefined ? 'green' : 'cyan');
      if (news.course !== undefined) b.right(4, directionText(news.course), 'green', END);
      else if (news.courseTrue !== undefined) b.right(4, directionText(shownDirection(ctx, news.courseTrue, leg.to)), 'green', END);
      else if (news.secondsToGo !== undefined) b.right(4, news.secondsToGo === null ? dashes(6) : hoursMinutesTenths(news.secondsToGo / 3600), 'cyan', END);
      return;
    }
    // The waypoint alert: the waypoint after this one, and when the aircraft will be there.
    const next = tracker.alert ? tracker.nextLeg() : null;
    if (next !== null) {
      b.text(4, 0, 'NX', 'green').text(4, LEG_COL, next.to.ident, 'green').right(4, timeAfter(ctx.now, leg.hoursTo(next.lengthNm)), 'cyan', END);
    }
  }
}

/** The course on line 7: as it was published or typed, or the leg's own, abeam the aircraft. */
function shownCourse(ctx: PageContext, leg: LegOnShow, words: LegWords): Shown | null {
  return words.course === null ? shownDirection(ctx, leg.state?.courseTrue ?? null, leg.from) : words.course.shown;
}

/** The bracket on line 5: the length of the next leg during the alert, or what the leg being flown has to say there. */
function milesAside(words: LegWords, nextNm: number | null): string | null {
  if (nextNm !== null && words.news === null) return `(${Math.round(nextNm)})`;
  return words.aside === null ? null : `(${words.aside})`;
}

export class NavigationPage1 implements Page {
  readonly id = 'NAV_1';
  private readonly lines = new LegLines();
  /** The other leg change mode stands under the cursor, to be taken with ENTER. */
  private proposed = false;

  /** With no leg yet and a plan to make one of, the page opens with the cursor on the waypoint the first leg comes from. */
  initialCursor(ctx: PageContext): string | null {
    return ctx.system.tracker.proposal() === null ? null : FR_FIELD;
  }

  onSection(key: SectionKey, ctx: PageContext): boolean {
    return this.lines.onSection(key, ctx);
  }

  /**
   * The course to the waypoint, where the pilot can type it: on a leg flown direct, and on one that is such a course already. Not while the aircraft holds, or comes back in a procedure turn.
   */
  private courseField(ctx: PageContext): Field[] {
    const { tracker } = ctx.system;
    const { leg } = tracker;
    if (leg === null || leg.from !== null || tracker.maneuver !== null || holdOnShow(tracker)) {
      // The leg has given way to another, and the cursor does not wait there for the next one of its kind.
      if (ctx.cursorFieldId === COURSE_FIELD) ctx.nav.setCursor(null);
      return [];
    }
    const shown = shownCourse(ctx, legOnShow(ctx), legWords(ctx.system));
    const text = directionText(shown);
    const typing = ctx.cursorFieldId === COURSE_FIELD && ctx.buffer.length > 0;
    const width = typing ? Math.min(4, Math.max(3, ctx.buffer.length)) : text.length;
    return [
      {
        id: COURSE_FIELD,
        lsk: 'R4',
        row: 7,
        col: END + 1 - width,
        width,
        align: 'right',
        value: () => text,
        accept: (entry) => {
          const course = parseCourseEntry(entry);
          if (course === null) return { ok: false, message: 'DTK IS 1 TO 360' };
          // The number that stands there: the aircraft is on that course already.
          if (!isShownCourse(shown, course)) {
            const variation = variationAt(ctx, leg.to);
            ctx.system.flyCourse(leg.toIndex, wrap360(course + (variation ?? 0)), variation);
          }
          ctx.nav.setCursor(MODE_FIELD);
          return { ok: true };
        },
        // The course as it stands is the one that is flown.
        verify: () => ctx.nav.setCursor(null),
      },
    ];
  }

  fields(ctx: PageContext): Field[] {
    // While the aircraft holds, there is no leg change to choose for, and the cursor does not wait for the end of it.
    const { holding } = ctx.system.tracker;
    if (holding !== null && ctx.cursorFieldId === MODE_FIELD) {
      ctx.nav.setCursor(null);
      this.proposed = false;
    }
    if (ctx.cursorFieldId !== MODE_FIELD) this.proposed = false;
    if (holding !== null) return this.lines.fields(ctx);
    const mode = ctx.system.tracker.legChange;
    const other = mode === 'AUTO' ? 'MAN' : 'AUTO';
    const text = this.proposed ? `${other}?` : `-${mode}-`;
    const col = text.length === MODE_WIDTH ? MODE_COL : MODE_COL + 1;
    return [
      ...this.lines.fields(ctx),
      ...this.courseField(ctx),
      {
        id: MODE_FIELD,
        lsk: 'R5',
        row: 10,
        col,
        width: text.length,
        value: () => text,
        accept: () => ({ ok: false, message: 'BACK FOR OTHER MODE' }),
        cycle: () => {
          this.proposed = !this.proposed;
        },
        // ENTER takes the mode that is proposed, or leaves the one that stands. Either way the cursor goes.
        verify: () => {
          if (this.proposed) ctx.system.setLegChange(other);
          ctx.nav.setCursor(null);
        },
      },
    ];
  }

  render(b: ScreenBuilder, ctx: PageContext): void {
    const fields = this.fields(ctx);
    const ownship = ctx.system.sim.ownship;
    const tracker = ctx.system.tracker;
    const leg = legOnShow(ctx);
    const measured = positionColor(ctx);
    const words = legWords(ctx.system);
    b.text(1, TITLE_COL, 'NAVIGATION 1/4', 'white');
    this.lines.draw(b, ctx, fields);

    // During the alert: the length of the next leg in whole miles, and its track, as plain numbers. Not where line 4 says something else.
    const next = tracker.alert && words.news === null ? tracker.nextLeg() : null;
    // In a procedure turn the time and the distance are those to the inbound course.
    const seconds = words.place === null || ctx.system.groundSpeed() === null ? null : tracker.secondsToGo(ctx.system.position);
    const hours = words.place === null ? leg.hoursTo(0) : seconds === null ? null : seconds / 3600;
    const distance = words.distanceNm ?? leg.state?.distanceNm ?? null;
    const aside = milesAside(words, next?.lengthNm ?? null);
    b.text(5, 0, 'DIS', 'green').right(5, distance === null ? dashes(5) : distance.toFixed(1), distance === null ? 'green' : measured, END);
    if (aside !== null) b.text(5, NEXT_COL, aside, 'green');
    b.text(6, 0, 'ETE', 'cyan').right(6, hours === null ? dashes(6) : hoursMinutesTenths(hours), 'cyan', END);
    // A course that the heading is still to meet stands in yellow, as the heading does.
    const color = tracker.vector?.mode === 'intercept' ? 'yellow' : 'green';
    const course = fields.find((field) => field.id === COURSE_FIELD);
    b.text(7, 0, words.course?.label ?? 'DTK', 'green');
    if (course === undefined) b.right(7, directionText(shownCourse(ctx, leg, words)), color, END);
    else {
      drawField(b, ctx, course, color);
      b.marker('R', 4);
    }
    if (next !== null) {
      const track = shownDirection(ctx, next.courseTrue, leg.to);
      if (track !== null) b.text(7, NEXT_COL, `(${track.isTrue ? 'T' : ''}${Number(bearing3(track.degrees))})`, 'green');
    }
    b.text(8, 0, 'GS', 'green').right(8, whole(ownship?.groundSpeedKt ?? null, 3), 'green', END);

    const from = ownship?.windFromTrue ?? null;
    const speed = ownship?.windKt ?? null;
    let wind = `${dashes(3)}/${dashes(3)}`;
    if (from !== null && speed !== null) {
      // A calm has no direction: 000, as a weather report writes it.
      wind = `${Math.round(speed) === 0 ? '000' : bearing3(from)}/${whole(speed, 3)}`;
    }
    b.text(9, 0, 'WIND', 'green').right(9, wind, 'green', END);

    const mode = fields.find((field) => field.id === MODE_FIELD);
    if (mode === undefined) return;
    drawField(b, ctx, mode, 'white');
    b.marker('R', 5);
  }
}

/** A distance to the side in four characters at most: `0.06`, `5.00`, `12.5`, `125`. */
function sideways(nm: number): string {
  const size = Math.abs(nm);
  if (size < 9.995) return size.toFixed(2);
  if (size < 99.95) return size.toFixed(1);
  return String(Math.round(size));
}

/** How far beside the leg the aircraft is to fly, as wide as the dashes that stand there where it flies on it: `R  5.0`, `L 12.5`. */
function besideText(nm: number): string {
  return nm === 0 ? dashes(6) : `${nm < 0 ? 'L' : 'R'}${Math.abs(nm).toFixed(1).padStart(5)}`;
}

export class NavigationPage2 implements Page {
  readonly id = 'NAV_2';
  private readonly lines = new LegLines();
  /** `CANCEL?` stands under the cursor, to be taken with ENTER. */
  private canceling = false;

  onSection(key: SectionKey, ctx: PageContext): boolean {
    return this.lines.onSection(key, ctx);
  }

  fields(ctx: PageContext): Field[] {
    if (ctx.cursorFieldId !== BESIDE_FIELD) this.canceling = false;
    const { leg } = ctx.system.tracker;
    const beside = leg?.besideNm ?? 0;
    if (beside === 0) this.canceling = false;
    const text = this.canceling ? 'CANCEL?' : besideText(beside);
    const set = (nm: number): EntryResult => {
      const refused = ctx.system.flyBeside(nm);
      return refused === null ? { ok: true } : { ok: false, message: NOT_BESIDE[refused] };
    };
    return [
      ...this.lines.fields(ctx),
      {
        id: BESIDE_FIELD,
        lsk: 'R5',
        row: 10,
        col: END + 1 - text.length,
        width: text.length,
        align: 'right',
        value: () => text,
        accept: (entry) => {
          // Three digits with the last as tenths: 99.9 at the most.
          const nm = parseSideEntry(entry);
          if (nm === null) return { ok: false, message: 'L OR R AND NM, AS L50' };
          const result = set(nm);
          if (!result.ok && result.message !== undefined) ctx.nav.notice(result.message);
          return result;
        },
        cycle: () => {
          this.canceling = beside !== 0 && !this.canceling;
        },
        verify: () => {
          if (this.canceling) set(0);
          ctx.nav.setCursor(null);
        },
      },
    ];
  }

  render(b: ScreenBuilder, ctx: PageContext): void {
    const fields = this.fields(ctx);
    const { tracker, loading, plans } = ctx.system;
    const ownship = ctx.system.sim.ownship;
    const leg = legOnShow(ctx);
    const measured = positionColor(ctx);
    b.text(1, TITLE_COL, 'NAVIGATION 2/4', 'white');
    this.lines.draw(b, ctx, fields);

    // The wind along and across the way the aircraft is going: the arrows show which way it blows.
    b.text(5, 0, 'WIND', 'green');
    if (ownship !== null && ownship.windFromTrue !== null && ownship.windKt !== null) {
      const { head, cross } = windComponents(ownship.windFromTrue, ownship.windKt, ownship.trackTrue);
      const along = Math.round(Math.abs(head));
      const across = Math.round(Math.abs(cross));
      if (along > 0) b.text(5, 6, head > 0 ? ARROW.down : ARROW.up, 'green');
      b.right(5, String(along), 'green', 9).right(5, String(across), 'green', END - 1);
      if (across > 0) b.text(5, END, cross > 0 ? ARROW.left : ARROW.right, 'green');
    } else {
      b.right(5, dashes(3), 'green', 9).right(5, dashes(3), 'green', END - 1);
    }

    // The end of the plan, as far as legs lead: when the aircraft will be there, and with how much fuel.
    // That is the way to the TO waypoint and the legs that follow it.
    const flown = tracker.leg;
    const waypoints = plans.waypoints('active');
    const destination = flown === null ? undefined : waypoints[runAround(waypoints, flown.toIndex).last];
    const beyond = tracker.beyond();
    // Nobody knows when the aircraft leaves a pattern that the pilot has to end, and so not when it is anywhere behind it.
    const hours = beyond.at(-1)?.held ? null : leg.hoursTo(beyond.reduce((sum, row) => sum + row.legNm, 0));
    b.text(6, 0, destination === undefined ? 'ETA' : `ETA-${destination.ident}`, 'cyan').right(6, timeAfter(ctx.now, hours), 'cyan', END);
    // What is on board is the pilot's figure, and counts once it has been verified.
    const flow = loading.value('flow');
    const left = hours === null || flow <= 0 || !loading.isVerified('remaining') ? null : Math.round(loading.value('remaining') - hours * flow);
    b.text(7, 0, destination === undefined ? 'FUEL' : `FUEL-${destination.ident}`, 'green').right(7, left === null ? dashes(4) : String(left), 'green', END);

    // The track angle error: how far the aircraft's track lies to the right or left of the leg's.
    b.text(8, 0, 'TKE', 'green');
    const course = leg.flown ? (leg.state?.courseTrue ?? null) : null;
    if (course !== null && leg.trackTrue !== null) {
      const error = sided(turnAngle(course, leg.trackTrue));
      b.text(8, SIDE_COL, error.letter, 'green').right(8, String(error.degrees).padStart(3, '0'), 'green', END);
    } else {
      b.right(8, dashes(3), 'green', END);
    }

    // The crosstrack: how far the aircraft is to the right or left of the leg, and the scale it is shown at.
    b.text(9, 0, 'XTK', 'green');
    const off = leg.flown ? (leg.state?.crossTrackNm ?? null) : null;
    if (off !== null) {
      const text = sideways(off);
      b.text(9, 8, ctx.system.scale, 'green');
      if (Number(text) !== 0) b.text(9, SIDE_COL, off < 0 ? 'L' : 'R', measured);
      b.right(9, text, measured, END);
    } else {
      b.right(9, dashes(4), 'green', END);
    }
    b.text(10, 0, 'SXTK', 'green');
    const beside = fields.find((field) => field.id === BESIDE_FIELD);
    if (beside !== undefined) drawField(b, ctx, beside, 'green');
    b.marker('R', 5);
  }
}

export class NavigationPage3 implements Page {
  readonly id = 'NAV_3';
  private readonly lines = new LegLines();

  onSection(key: SectionKey, ctx: PageContext): boolean {
    return this.lines.onSection(key, ctx);
  }

  fields(ctx: PageContext): Field[] {
    return this.lines.fields(ctx);
  }

  render(b: ScreenBuilder, ctx: PageContext): void {
    const fields = this.fields(ctx);
    const ownship = ctx.system.sim.ownship;
    const leg = legOnShow(ctx);
    b.text(1, TITLE_COL, 'NAVIGATION 3/4', 'white');
    this.lines.draw(b, ctx, fields);

    b.text(5, 0, 'DRIFT', 'green');
    b.text(6, 0, 'VAR', 'green');
    b.text(7, 0, 'TAS', 'green');
    b.text(8, 0, 'HDG', 'green');
    b.text(9, 0, 'BRG', 'green');
    b.text(10, 0, 'TK', 'green');
    // The bearing is to the TO waypoint of the leg being flown, from where the unit is.
    const bearing = leg.flown ? shownDirection(ctx, leg.state?.bearingTrue ?? null, leg.from) : null;
    b.right(9, directionText(bearing), bearing === null ? 'green' : positionColor(ctx), END);

    if (ownship === null) {
      for (const row of [5, 6, 7, 8, 10]) b.right(row, dashes(3), 'green', END);
      return;
    }
    // Drift: the track lies this far to the left or right of the heading.
    const drift = sided(driftAngle(ownship));
    b.text(5, SIDE_COL, drift.letter, 'green').right(5, String(drift.degrees).padStart(3, '0'), 'green', END);
    // Variation is the simulator's own: true heading minus magnetic heading.
    const variation = sided(variationEast(ownship), 'W', 'E');
    b.text(6, SIDE_COL, variation.letter, 'green').right(6, String(variation.degrees), 'green', END);
    b.right(7, whole(ownship.tasKt, 3), 'green', END);
    b.right(8, bearing3(ownship.headingMag), 'green', END);
    b.right(10, bearing3(toMagnetic(ownship.trackTrue, ownship)), 'green', END);
  }
}

export class NavigationPage4 implements Page {
  readonly id = 'NAV_4';

  render(b: ScreenBuilder, ctx: PageContext): void {
    const live = ctx.system.sim.ownship !== null;
    const position = ctx.system.position;
    b.text(1, TITLE_COL, 'NAVIGATION 4/4', 'white');
    // Updating the position over a known fix arrives with POSITION FIX.
    b.text(3, 3, 'IDENT', 'green').text(3, 10, dashes(6), 'green');

    // The present position while the link is live. Without it, the last position known,
    // in yellow: it is where the aircraft was, not where it is.
    const color = live ? 'green' : 'yellow';
    b.text(5, 3, 'POS', 'green');
    b.text(5, 8, position ? formatLatitude(position.lat) : dashes(10), position ? color : 'green');
    b.text(6, 8, position ? formatLongitude(position.lon) : dashes(10), position ? color : 'green');

    // The sensors, and how far each one's position is from the unit's. There is one, and the unit
    // takes its position as it comes, so the distance is nothing while it is in use.
    b.text(9, 12, 'SIM', 'green');
    if (live) b.right(9, '0.0', 'green', END);
    else b.right(9, dashes(3), 'yellow', END);
  }
}
