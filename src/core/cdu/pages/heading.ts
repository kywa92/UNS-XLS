/**
 * HEADING VECTOR: a heading that is flown in the place of the leg, and the leg
 * that it is to meet.
 *
 *        012345678901234567890123
 *    1  |   HEADING VECTOR 1/1   |
 *    3  |HDG  L270               |   L2   a side in front of it: turn by that one
 *    5  |INTERCEPT ?             |   L3   BACK for the next: HDG SELECT, INTERCEPT, CANCEL
 *    6  |   FAF                  |        what the waypoint is to its approach
 *    7  |TO DRK      DTK     305 |   L4, R4
 *    8  |NO COURSE INTERCEPT     |        where the heading leads, if it does not lead to the leg
 *   10  |OK? ENTER               |        ENTER HDG until there is a heading
 *
 *   A heading     HDG, type it, ENTER, ENTER. The leg waits; NAVIGATION 1/4 says HDG SELECT.
 *   Another one   HDG, type it, ENTER: it is in force at once.
 *   An intercept  HDG, type it, ENTER, BACK: `INTERCEPT ?`, ENTER. BACK goes through the
 *                 waypoints of the active plan that are still ahead, or type one; ENTER. Then the
 *                 course: that of the plan's leg to the waypoint, or a typed one; ENTER.
 *                 ENTER once more, and the aircraft flies the heading until it meets the leg.
 *   Another leg   L4 while a heading is flown, and on as above: the heading stays.
 *   No heading    L3, BACK to `CANCEL ?`, ENTER.
 *
 * A mode with a question mark is offered and not taken yet. The leg to meet is made
 * with the last ENTER, not before: NAVIGATION 1/4 then has it as the leg being flown.
 * ENTER with no cursor does what stands on the page, whatever that is: where something
 * new stands there, line 10 asks first.
 *
 * The leg on line 7 is the one being flown, until the pilot chooses. One that is flown
 * direct began wherever the aircraft was then, and is no line that anybody would name:
 * for an intercept it is the plan's own leg to that waypoint that is offered. A waypoint
 * that BACK has brought up, or that was typed, always has the plan's own leg.
 *
 * A course that is typed makes the leg a course to its waypoint (`PSEUDO VORTAC`), and
 * so does the inbound course of a procedure turn, on which no leg comes from another
 * waypoint: it stands there as published, and ENTER takes it. The way round an arc
 * is what it is: its DTK is the arc's direction where the heading meets it, and cannot
 * be typed.
 */

import { indexOnPlan } from '../../fpl/legs.ts';
import type { PlanWaypoint } from '../../fpl/plans.ts';
import { planWaypoint } from '../../fpl/plans.ts';
import { publishedCourse } from '../../fpl/shapes.ts';
import { wrap360 } from '../../geo/course.ts';
import type { Path, TurnSide } from '../../geo/path.ts';
import { endCourse, pathState, startCourse, trackTo } from '../../geo/path.ts';
import { distanceNm } from '../../geo/position.ts';
import { CROSS_TRACK_LIMIT_NM } from '../../guidance/steering.ts';
import type { FlownLeg } from '../../guidance/tracker.ts';
import type { VectorMode } from '../../guidance/vector.ts';
import { isIdentifier, parseCourseEntry, parseHeadingEntry } from '../fields.ts';
import { bearing3 } from '../format.ts';
import type { EntryResult, Field, Page, PageContext } from '../page.ts';
import { drawField } from '../page.ts';
import type { ScreenBuilder } from '../screen.ts';
import { dashes } from '../screen.ts';
import type { InterceptFault } from '../system.ts';
import { tagOf } from './leg-words.ts';
import type { Shown } from './nav-common.ts';
import { directionText, isShownCourse, shownDirection, variationAt } from './nav-common.ts';
import { MODE_FIELD } from './navigation.ts';
import { openWaypointPage } from './waypoint.ts';

/** The heading and the names of waypoints stand here. */
const HEADING_COL = 5;
const IDENT_COL = 3;
const COURSE_COL = 12;
/** The course ends here, one column short of the edge. */
const END = 22;
const HDG = 'HDG';
const MODE = 'MODE';
const TO = 'TO';
const DTK = 'DTK';

/** What can become of a heading, in the order in which BACK offers it. `off`: there is none, and the leg is flown. */
type Mode = VectorMode | 'off';
const MODES: readonly Mode[] = ['select', 'intercept', 'off'];
const MODE_WORDS: Readonly<Record<Mode, string>> = { select: 'HDG SELECT', intercept: 'INTERCEPT', off: 'CANCEL' };
/** What line 8 says of a heading that does not lead to the leg. */
const FAULT_WORDS: Readonly<Record<InterceptFault, string>> = { beyond: 'INTERCEPT BEYOND FIX', 'no-course': 'NO COURSE INTERCEPT', 'no-arc': 'NO ARC INTERCEPT' };

/** The leg that a heading is to meet, as it stands on the page. */
interface Target {
  /** Its place in the active plan. -1: the pilot has typed a waypoint that the plan does not have. */
  index: number;
  waypoint: PlanWaypoint;
  /** The way of it. Null while no leg leads there and no course is typed. */
  path: Path | null;
  course: Shown | null;
  /** The course was typed, or is that of a procedure turn: the leg is this course to the waypoint. `variation`: what it goes by. */
  own: { trueDeg: number; variation: number | null } | null;
  /** It is the leg being flown, as it is. */
  asFlown: boolean;
}

/** A waypoint that the pilot has chosen for the leg. `anew`: stepped to, or typed, and not only taken as it stood. */
interface Chosen {
  index: number;
  waypoint: PlanWaypoint;
  anew: boolean;
}

export class HeadingVectorPage implements Page {
  readonly id = 'HEADING';
  /** The heading that was typed or verified on the page, and is not flown yet. */
  private heading: { headingMag: number; turn: TurnSide | null } | null = null;
  /** The mode that stands on line 5, if it is another than what is flown, and whether ENTER has taken it. */
  private mode: { offered: Mode; taken: boolean } | null = null;
  /** The waypoint that was chosen, and the course that was typed for it. They are kept when the leg being flown gives way to the next while the page is open. */
  private to: Chosen | null = null;
  private typed: { trueDeg: number; variation: number | null } | null = null;
  /** `OK? ENTER` stands on line 10. */
  private ready = false;

  initialCursor(): string {
    this.forget();
    return HDG;
  }

  /** What was typed and not taken is gone when the page is opened the next time. MSG and a waypoint's page come back to it as it was. */
  private forget(): void {
    this.heading = null;
    this.mode = null;
    this.to = null;
    this.typed = null;
    this.ready = false;
  }

  // ------------------------------------------------------------ what stands on the page

  /** What is flown now. */
  private flown(ctx: PageContext): Mode {
    return ctx.system.tracker.vector?.mode ?? 'off';
  }

  /** The heading that would be flown: the one that was entered, or the one that is flown. Null: none yet. */
  private wanted(ctx: PageContext): { headingMag: number; turn: TurnSide | null } | null {
    return this.heading ?? ctx.system.tracker.vector;
  }

  /** What becomes of it with the last ENTER. */
  private becomes(ctx: PageContext): Mode {
    return this.mode?.offered ?? this.flown(ctx);
  }

  /** The heading on line 3: the one that would be flown, or the one that the aircraft has now. */
  private headingText(ctx: PageContext): string {
    const wanted = this.wanted(ctx);
    if (wanted !== null) return `${wanted.turn ?? ''}${bearing3(wanted.headingMag)}`;
    const { ownship } = ctx.system.sim;
    return ownship === null ? dashes(3) : bearing3(ownship.headingMag);
  }

  /** The waypoint that was chosen, where the active plan has it now. Null, and forgotten, if the plan has lost it. */
  private chosen(ctx: PageContext): Chosen | null {
    if (this.to === null || this.to.index < 0) return this.to;
    const { index, waypoint, anew } = this.to;
    const now = ctx.system.plans.waypoints('active')[index];
    if (now !== undefined && now.ident === waypoint.ident && distanceNm(now.position, waypoint.position) < 0.01) return { index, waypoint: now, anew };
    const at = ctx.system.tracker.placeOf(waypoint);
    const found = ctx.system.plans.waypoints('active')[at];
    this.to = found === undefined ? null : { index: at, waypoint: planWaypoint(found), anew };
    if (this.to === null) this.typed = null;
    return this.to;
  }

  /** The leg to meet, as it stands on the page. Null: there is neither a leg nor a waypoint to go to. */
  private target(ctx: PageContext): Target | null {
    const { tracker } = ctx.system;
    const { leg } = tracker;
    const chosen = this.chosen(ctx) ?? (leg === null ? null : { index: leg.toIndex, waypoint: leg.to, anew: false });
    if (chosen === null) return null;
    const { index, waypoint, anew } = chosen;
    const onCourse = (trueDeg: number, variation: number | null): Pick<Target, 'path' | 'course' | 'own' | 'asFlown'> => ({
      path: trackTo(waypoint.position, trueDeg, 100),
      course: { degrees: publishedCourse(trueDeg, variation), isTrue: variation === null },
      own: { trueDeg, variation },
      asFlown: false,
    });
    if (this.typed !== null) return { index, waypoint, ...onCourse(this.typed.trueDeg, this.typed.variation) };
    const into = index < 0 ? null : tracker.legInto(index);
    // The way back out of a procedure turn is the course that was published for it, also when it is being flown.
    const flown = leg !== null && index === leg.toIndex && this.staysAsFlown(leg, into?.from ?? null, anew) ? leg : null;
    const back = (flown ?? into)?.from?.procedureTurn;
    if (back !== undefined) return { index, waypoint, ...onCourse(back.inboundTrue, back.variation) };
    if (flown !== null) {
      const course = flown.typed === null ? shownDirection(ctx, this.directionOf(flown.path, ctx), flown.from) : { degrees: publishedCourse(endCourse(flown.path) ?? 0, flown.typed.variation), isTrue: flown.typed.variation === null };
      return { index, waypoint, path: flown.path, course, own: null, asFlown: true };
    }
    if (into === null) return { index, waypoint, path: null, course: null, own: null, asFlown: false };
    return { index, waypoint, path: into.path, course: shownDirection(ctx, this.directionOf(into.path, ctx), into.from), own: null, asFlown: false };
  }

  /** Whether the leg to the waypoint being flown to is the one being flown, and not the plan's own, which comes from `planned`. */
  private staysAsFlown(leg: FlownLeg, planned: PlanWaypoint | null, anew: boolean): boolean {
    if (planned === null || (leg.from !== null && indexOnPlan([leg.from], planned) === 0)) return true;
    if (anew) return false;
    const direct = leg.from === null && leg.typed === null;
    return !direct || (this.to === null && this.mode?.offered !== 'intercept');
  }

  /** The direction of a leg as line 7 has it: abeam the aircraft; of an arc, where the heading meets it. Null where it does not. */
  private directionOf(path: Path, ctx: PageContext): number | null {
    const { position } = ctx.system;
    const wanted = path.kind === 'arc' ? this.wanted(ctx) : null;
    if (wanted !== null) return ctx.system.meeting(path, wanted.headingMag, wanted.turn)?.courseTrue ?? null;
    return position === null ? startCourse(path) : pathState(path, position).courseTrue;
  }

  /** What is wrong with the heading as an intercept: for the line below the leg. */
  private fault(ctx: PageContext, target: Target | null): InterceptFault | null {
    const wanted = this.wanted(ctx);
    const meets = this.becomes(ctx) === 'intercept' && this.mode?.taken !== false;
    if (!meets || wanted === null || target === null || target.path === null) return null;
    // The leg being flown may have a line beside it that the aircraft is to fly: it is that one which the heading is to meet.
    const { position, tracker } = ctx.system;
    const line = target.asFlown && position !== null ? tracker.lineAt(position) : null;
    return ctx.system.interceptFault(line ?? target.path, wanted.headingMag, wanted.turn);
  }

  // ------------------------------------------------------------------- the keys

  /** All that stands on the page is taken: the leg first, if it is another one, and then the heading, or that there is to be none. */
  private take(ctx: PageContext): void {
    const { system } = ctx;
    const wanted = this.wanted(ctx);
    const mode = this.becomes(ctx);
    if (mode !== 'off' && wanted === null) {
      ctx.nav.notice('ENTER HDG');
      ctx.nav.setCursor(HDG);
      return;
    }
    const target = this.target(ctx);
    // A heading alone leaves the leg as it is. One that is to meet a leg needs one, and so does a leg that was chosen.
    const needsLeg = mode === 'intercept' || this.to !== null || this.typed !== null;
    if (needsLeg && (target === null || target.path === null)) {
      ctx.nav.notice(target === null ? 'ENTER TO WPT' : 'ENTER DTK');
      ctx.nav.setCursor(target === null ? TO : DTK);
      return;
    }
    // That far from its leg no heading is flown: it would be gone with the next look at the aircraft.
    const path = needsLeg ? (target?.path ?? null) : (system.tracker.leg?.path ?? null);
    const offNm = path === null || system.position === null ? 0 : (pathState(path, system.position).crossTrackNm ?? 0);
    if (mode !== 'off' && Math.abs(offNm) > CROSS_TRACK_LIMIT_NM) {
      ctx.nav.notice('OVER 125 NM FROM LEG');
      ctx.nav.setCursor(TO);
      return;
    }
    let ownCourse = false;
    if (needsLeg && target !== null && !target.asFlown) {
      const index = target.index < 0 ? system.bringIn(target.waypoint) : target.index;
      if (index < 0) {
        ctx.nav.notice('ACTIVE FPL FULL');
        return;
      }
      if (target.own === null) system.flyInto(index);
      else {
        system.flyCourse(index, target.own.trueDeg, target.own.variation);
        ownCourse = true;
      }
    }
    if (mode === 'off' || wanted === null) system.leaveHeading();
    else system.flyHeading({ headingMag: wanted.headingMag, turn: wanted.turn, mode });
    this.leave(ctx, ownCourse);
  }

  /** To NAVIGATION 1/4. After a course of its own the cursor is on the leg change mode there, which that course may have changed. */
  private leave(ctx: PageContext, ownCourse: boolean = false): void {
    ctx.nav.show('NAV', 0);
    if (ownCourse) ctx.nav.setCursor(MODE_FIELD);
  }

  /** ENTER with no cursor: what stands on the page is flown, once line 10 has asked. With nothing new on it, it is left. */
  onEnter(ctx: PageContext): boolean {
    if (this.ready) this.take(ctx);
    else if (this.heading === null && this.mode === null && this.to === null && this.typed === null) this.leave(ctx);
    else {
      if (this.mode !== null) this.mode = { ...this.mode, taken: true };
      this.ready = true;
    }
    return true;
  }

  /** The leg has been chosen: the cursor goes, line 8 can be read, and the page asks whether all of it is right. */
  private settled(ctx: PageContext): void {
    this.ready = true;
    ctx.nav.setCursor(null);
  }

  // ------------------------------------------------------------------- fields

  fields(ctx: PageContext): Field[] {
    const target = this.target(ctx);
    const typing = (id: string): boolean => ctx.cursorFieldId === id && ctx.buffer.length > 0;
    const wide = (id: string, text: string, most: number): number => (typing(id) ? Math.min(most, Math.max(ctx.buffer.length, 1)) : text.length);
    const heading = this.headingText(ctx);
    const course = directionText(target?.course ?? null);
    const ident = target?.waypoint.ident ?? dashes(6);
    const courseWidth = wide(DTK, course, 4);
    return [
      {
        id: HDG,
        lsk: 'L2',
        row: 3,
        col: HEADING_COL,
        width: wide(HDG, heading, 4),
        value: () => heading,
        accept: (text) => this.enterHeading(text, ctx),
        // ENTER on the heading as it stands takes it: the one that the aircraft has, or that was typed before.
        verify: (): EntryResult | void => {
          const { ownship } = ctx.system.sim;
          if (this.wanted(ctx) !== null) return;
          if (ownship === null) return { ok: false };
          this.offer({ headingMag: Math.round(ownship.headingMag) % 360, turn: null });
        },
      },
      this.modeField(ctx),
      {
        id: TO,
        lsk: 'L4',
        row: 7,
        col: IDENT_COL,
        width: wide(TO, ident, 6),
        value: () => ident,
        accept: (text) => this.enterWaypoint(text, ctx),
        cycle: () => this.nextWaypoint(ctx),
        verify: (): EntryResult | void => {
          if (target === null) return { ok: false };
          this.keep(target);
          this.ready = false;
        },
      },
      {
        id: DTK,
        lsk: 'R4',
        row: 7,
        col: END + 1 - courseWidth,
        width: courseWidth,
        align: 'right',
        value: () => course,
        accept: (text): EntryResult => {
          if (target === null) return { ok: false, message: 'ENTER TO WPT' };
          if (target.path?.kind === 'arc') {
            ctx.nav.notice('DTK OF ARC IS FIXED');
            return { ok: false, message: 'DTK OF ARC IS FIXED' };
          }
          const degrees = parseCourseEntry(text);
          if (degrees === null) return { ok: false, message: 'DTK IS 1 TO 360' };
          this.keep(target);
          // The number that stands there is the course as it is.
          if (!isShownCourse(target.course, degrees)) {
            const variation = variationAt(ctx, target.waypoint);
            this.typed = { trueDeg: wrap360(degrees + (variation ?? 0)), variation };
          }
          this.settled(ctx);
          return { ok: true };
        },
        verify: (): EntryResult | void => {
          if (target === null || target.path === null) return { ok: false };
          this.keep(target);
          this.settled(ctx);
        },
      },
    ];
  }

  /** The waypoint has been taken as it stood. It is the one that is meant from now on, also when the leg being flown gives way to the next. */
  private keep({ index, waypoint }: Target): void {
    this.to ??= { index, waypoint, anew: false };
  }

  /** A heading that is not flown yet: `HDG SELECT ?` is offered for it. An intercept that was chosen before stays one. */
  private offer(heading: { headingMag: number; turn: TurnSide | null }): void {
    this.heading = heading;
    if (this.mode?.taken) return;
    this.mode = { offered: 'select', taken: false };
    this.ready = true;
  }

  private enterHeading(text: string, ctx: PageContext): EntryResult {
    const entry = parseHeadingEntry(text);
    if (entry === null) return { ok: false, message: 'HDG IS 1 TO 360' };
    const heading = { headingMag: entry.degrees, turn: entry.turn };
    const { vector } = ctx.system.tracker;
    // While a heading is flown, the new one is in force at once, and all else stays as it is.
    if (vector !== null) ctx.system.flyHeading({ ...heading, mode: vector.mode });
    else this.offer(heading);
    return { ok: true };
  }

  private modeField(ctx: PageContext): Field {
    const flown = this.flown(ctx);
    const shown = this.mode?.offered ?? flown;
    // A question mark behind what is offered. What is so already has none, and nor has what was taken and waits for the last ENTER.
    const asked = this.mode !== null && !this.mode.taken && (shown !== flown || this.heading !== null);
    const text = `${MODE_WORDS[shown]}${asked ? ' ?' : ''}`;
    return {
      id: MODE,
      lsk: 'L3',
      row: 5,
      col: 0,
      width: text.length,
      value: () => text,
      accept: () => ({ ok: false, message: 'BACK FOR OTHER MODE' }),
      cycle: () => {
        const offered = MODES[(MODES.indexOf(shown) + 1) % MODES.length] ?? 'select';
        // Round again to what is so already: nothing is offered any more.
        this.mode = offered === flown && this.heading === null ? null : { offered, taken: false };
        // For an intercept there is a leg to choose yet, and for a heading the heading.
        this.ready = this.mode !== null && offered !== 'intercept' && (offered === 'off' || this.wanted(ctx) !== null);
      },
      // An intercept goes on to its leg, which is the next field. All else is taken.
      verify: () => {
        if (shown !== 'intercept') this.take(ctx);
        else if (this.wanted(ctx) !== null) this.mode = { offered: 'intercept', taken: true };
        else {
          ctx.nav.notice('ENTER HDG');
          ctx.nav.setCursor(HDG);
        }
      },
    };
  }

  /** The waypoint has been chosen: what was typed for another one does not hold for it. */
  private choose(index: number, waypoint: PlanWaypoint): void {
    this.to = { index, waypoint, anew: true };
    this.typed = null;
    this.ready = false;
  }

  /** BACK on the waypoint: the next one of the active plan, as far as its end, and then from the leg being flown on again. */
  private nextWaypoint(ctx: PageContext): void {
    const { tracker, plans } = ctx.system;
    const waypoints = plans.waypoints('active');
    const from = tracker.leg?.toIndex ?? 0;
    const now = this.chosen(ctx)?.index ?? (tracker.leg === null ? -1 : from);
    // Of a waypoint that the plan has twice in a row, it is the last that a leg leads to.
    const ahead = waypoints.map((_, index) => index).filter((index) => index >= from && tracker.leadsTo(index) === index);
    const index = ahead.find((each) => each > now) ?? ahead[0];
    const waypoint = index === undefined ? undefined : waypoints[index];
    if (index !== undefined && waypoint !== undefined) this.choose(index, planWaypoint(waypoint));
  }

  /** A waypoint typed: the active plan's of that name, or else what its waypoint page gives. */
  private enterWaypoint(text: string, ctx: PageContext): EntryResult {
    if (!isIdentifier(text)) return { ok: false, message: 'INVALID IDENT' };
    const { tracker, plans } = ctx.system;
    // The course to it comes next, also where the waypoint was dropped in with its line select key.
    const take = (waypoint: PlanWaypoint, back: PageContext): void => {
      const index = tracker.placeOf(waypoint);
      this.choose(index, planWaypoint(plans.waypoints('active')[index] ?? waypoint));
      back.nav.setCursor(DTK);
    };
    const onPlan = tracker.onPlan(text);
    if (onPlan !== null) take(onPlan, ctx);
    else openWaypointPage(text, ctx, (record, back) => take(planWaypoint(record), back));
    return { ok: true };
  }

  // ------------------------------------------------------------------ drawing

  render(b: ScreenBuilder, ctx: PageContext): void {
    const target = this.target(ctx);
    b.text(1, 3, 'HEADING VECTOR 1/1', 'white');
    b.text(3, 0, 'HDG', 'green').text(7, 0, 'TO', 'magenta').text(7, COURSE_COL, 'DTK', 'green');
    const tag = tagOf(target?.waypoint);
    if (tag !== undefined) b.text(6, IDENT_COL, tag, 'magenta');
    for (const field of this.fields(ctx)) drawField(b, ctx, field, field.id === TO ? 'magenta' : 'green');
    b.marker('L', 2).marker('L', 3).marker('L', 4).marker('R', 4);
    const fault = this.fault(ctx, target);
    if (fault !== null) b.text(8, 0, FAULT_WORDS[fault], 'yellow');
    if (this.ready) b.text(10, 0, 'OK? ENTER', 'white');
    else if (this.wanted(ctx) === null) b.text(10, 0, 'ENTER HDG', 'white');
  }
}
