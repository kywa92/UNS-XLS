/**
 * TRIP PLAN (PLAN 2/8) and FUEL PLAN (PLAN 3/8): distance and time, and fuel,
 * for a leg and for what follows it on a flight plan. One class for the
 * two: they share their first five lines, the leg and the ground speed, and
 * what is changed on one shows on the other. They reckon, and change nothing
 * of the flight plans or of navigation.
 *
 *        012345678901234567890123          012345678901234567890123
 *    1  |        PLAN  2/8       |     1  |        PLAN  3/8       |
 *    2  |   TRIP PLAN       A    |  R1 2  |   FUEL PLAN       6    |  R1
 *    3  |DIRECT          KDAL    |  L2 3  |FR KDAL         KDAL    |  L2
 *    4  |TO LIT          KHPN    |  L2 4  |TO LIT          KHPN    |  L2
 *    5  |GS       (MAN)      407 |  R3 5  |GS                  407 |  R3
 *    6  |DIS/DTK       258.1/060 |     6  |FLOW     (MAN)     1200 |  R3
 *    7  |ETE             00:38.2 |     7  |LEG FUEL            271 |
 *    8  |FPL          1242/03+03 |     8  |FPL FUEL           2938 |
 *    9  |ETA @KHPN         04:00 |    10  |REM @ KHPN         1264 |
 *
 * Line 2 has the plan: `A` for the active one, a number for a stored one,
 * dashes for none. Lines 3 and 4 have the leg, and to their right the two ends
 * of the plan. The last line (ETA, or the fuel remaining at the end) is there
 * for a DIRECT leg only.
 *
 * The keys:
 *
 *   - `A` or a number in the plan field, ENTER: the cursor goes to TO for the
 *     active plan (a DIRECT leg) and to FR for a stored one. The figures are
 *     dashes until the leg has been entered.
 *   - ENTER on FR goes on to TO, and the cursor then covers both.
 *   - ENTER on TO enters the leg: its figures are shown. Each ENTER after
 *     that steps to the next leg of the plan.
 *   - A waypoint typed on FR or TO is looked up on its page first. A TO
 *     waypoint that is not on the plan makes it a leg of no plan.
 *   - A ground speed or a fuel flow typed on its line is marked `(MAN)`. BACK
 *     on it proposes the way back (`AUTO?`, with the unit's own value in the
 *     cursor), and ENTER takes it.
 *
 * BACK on a FR waypoint proposes `DIRECT?`, which is the way to a leg from the
 * aircraft's position when no active plan gives one.
 */

import { isPlanNumber, planWaypoint } from '../../fpl/plans.ts';
import type { DesiredTrack } from '../../planning/trip.ts';
import { isIdentifier } from '../fields.ts';
import { bearing3, hoursMinutesTenths, hoursPlusMinutes, whole } from '../format.ts';
import type { EntryResult, Field, Page, PageContext } from '../page.ts';
import { drawField, formatTime } from '../page.ts';
import type { Color, ScreenBuilder } from '../screen.ts';
import { dashes } from '../screen.ts';
import { DIGITS_ONLY } from './fuel-weight.ts';
import { AUTO_PROPOSED, drawPlanTitle, MANUAL, MANUAL_COL, PLAN_END } from './plan-common.ts';
import { openWaypointPage } from './waypoint.ts';

export type TripPageKind = 'trip' | 'fuel';

const PAGES: Record<TripPageKind, { id: string; number: number; title: string }> = {
  trip: { id: 'PLAN_2', number: 2, title: 'TRIP PLAN' },
  fuel: { id: 'PLAN_3', number: 3, title: 'FUEL PLAN' },
};

const PLAN_FIELD = 'PLAN';
const FR_FIELD = 'FR';
const TO_FIELD = 'TO';
const GS_FIELD = 'GS';
const FLOW_FIELD = 'FLOW';
/** The plan field holds two characters and ends here. */
const PLAN_COL = 18;
/** The waypoints of the leg stand here, behind `FR` and `TO`, and the two ends of the plan there. */
const LEG_COL = 3;
const ENDS_COL = 16;

/** `060`, or `T060` for a true track. */
function trackText(track: DesiredTrack | null): string {
  if (track === null) return dashes(3);
  return `${track.isTrue ? 'T' : ''}${bearing3(track.degrees)}`;
}

export class TripPlanPage implements Page {
  readonly id: string;
  private readonly kind: TripPageKind;
  /** ENTER has been pressed on TO since the cursor came to it: the next one steps to the next leg. */
  private stepping = false;
  /** `DIRECT?` stands under the cursor on FR. */
  private directProposed = false;
  /** The way back to the unit's own value is proposed for the ground speed, or for the fuel flow. */
  private autoProposed: typeof GS_FIELD | typeof FLOW_FIELD | null = null;

  constructor(kind: TripPageKind) {
    this.kind = kind;
    this.id = PAGES[kind].id;
  }

  /** The page is on show: coming from elsewhere with the active plan chosen, its leg is set anew. */
  initialCursor(ctx: PageContext): string | null {
    ctx.system.trip.arrive(ctx.system.surroundings());
    return null;
  }

  /** Going to the other of the two pages keeps the leg. Going anywhere else is leaving it. */
  onLeave(ctx: PageContext, next: Page | null): void {
    const other = PAGES[this.kind === 'trip' ? 'fuel' : 'trip'].id;
    if (next?.id !== other) ctx.system.trip.leave();
  }

  /** What belongs to the field the cursor was on is gone once the cursor is not there. */
  private settle(ctx: PageContext): void {
    ctx.system.trip.reconcile(ctx.system.surroundings());
    if (ctx.cursorFieldId !== TO_FIELD) this.stepping = false;
    if (ctx.cursorFieldId !== FR_FIELD) this.directProposed = false;
    if (ctx.cursorFieldId !== this.autoProposed) this.autoProposed = null;
  }

  // ----------------------------------------------------------------- entries

  /** `A` or the number of a stored plan, in the plan field. */
  private choose(text: string, ctx: PageContext): EntryResult {
    let selector: 'A' | number;
    if (text === 'A') selector = 'A';
    else if (/^\d{1,2}$/.test(text) && isPlanNumber(Number(text))) selector = Number(text);
    else return { ok: false, message: 'A OR FPL NUMBER' };
    const outcome = ctx.system.trip.choose(selector, ctx.system.surroundings());
    if (outcome === 'no-such-plan') return { ok: false, message: 'NO SUCH FPL' };
    if (outcome === 'no-active-plan') return { ok: false, message: 'NO ACTIVE FPL' };
    // The active plan's leg is DIRECT, which has no FR to look at.
    ctx.nav.setCursor(selector === 'A' ? TO_FIELD : FR_FIELD);
    return { ok: true };
  }

  /** An identifier typed on FR or TO: its waypoint page first, and then it is the leg's. */
  private enterWaypoint(text: string, end: typeof FR_FIELD | typeof TO_FIELD, ctx: PageContext): EntryResult {
    if (!isIdentifier(text)) return { ok: false, message: 'INVALID IDENT' };
    openWaypointPage(text, ctx, (record, back) => {
      const trip = back.system.trip;
      if (end === FR_FIELD) {
        trip.setFrom(planWaypoint(record), back.system.surroundings());
        back.nav.setCursor(TO_FIELD);
      } else {
        // The ENTER that took the waypoint has entered the leg.
        trip.setTo(planWaypoint(record), back.system.surroundings());
        this.stepping = true;
        back.nav.setCursor(TO_FIELD);
      }
    });
    return { ok: true };
  }

  /** ENTER on TO: the leg is entered, and after that each ENTER steps to the next leg of the plan. */
  private enterLeg(ctx: PageContext): EntryResult {
    const trip = ctx.system.trip;
    if (!trip.shown) {
      if (!trip.enter()) return { ok: false };
      this.stepping = true;
      return { ok: true, stay: true };
    }
    if (!this.stepping) {
      this.stepping = true;
      return { ok: true, stay: true };
    }
    return trip.nextLeg(ctx.system.surroundings()) ? { ok: true, stay: true } : { ok: false };
  }

  // ------------------------------------------------------------------ fields

  /** The fuel flow this page reckons with, in the unit in use: the one typed here, or the one of FUEL STATUS. */
  private flow(ctx: PageContext): { value: number; typed: boolean } {
    const { loading, trip } = ctx.system;
    if (trip.manualFlowPounds !== null) return { value: Math.round(loading.fromPounds(trip.manualFlowPounds)), typed: true };
    return { value: loading.value('flow'), typed: loading.flowIsManual };
  }

  fields(ctx: PageContext): Field[] {
    this.settle(ctx);
    const { trip, loading } = ctx.system;
    const typingOn = (id: string): boolean => ctx.cursorFieldId === id && ctx.buffer.length > 0;
    const fields: Field[] = [];

    const selector = trip.selector === null ? dashes(2) : String(trip.selector);
    fields.push({
      id: PLAN_FIELD,
      lsk: 'R1',
      row: 2,
      col: PLAN_COL,
      width: 2,
      align: 'right',
      value: () => selector,
      accept: (text) => this.choose(text, ctx),
      // ENTER on the plan as it stands chooses it again, which sets its leg anew.
      verify: () => (trip.selector === null ? undefined : this.choose(String(trip.selector), ctx)),
    });

    const from = trip.from;
    const typed = Math.min(ctx.buffer.length, 6);
    if (from === null) {
      // DIRECT stands where FR and its waypoint would. The cursor covers the word, and what is typed takes its place.
      fields.push({
        id: FR_FIELD,
        lsk: 'L2',
        row: 3,
        col: 0,
        width: typingOn(FR_FIELD) ? typed : 6,
        value: () => 'DIRECT',
        accept: (text) => this.enterWaypoint(text, FR_FIELD, ctx),
        // ENTER on the word has nothing to verify: the cursor goes on to TO.
      });
    } else {
      const proposed = this.directProposed;
      fields.push({
        id: FR_FIELD,
        lsk: 'L2',
        row: 3,
        col: LEG_COL,
        width: typingOn(FR_FIELD) ? typed : proposed ? 7 : from.ident.length,
        value: () => from.ident,
        cursorText: () => (proposed ? 'DIRECT?' : from.ident),
        accept: (text) => this.enterWaypoint(text, FR_FIELD, ctx),
        verify: () => {
          if (this.directProposed) trip.setFrom(null, ctx.system.surroundings());
          else trip.verifyFrom(ctx.system.surroundings());
          this.directProposed = false;
        },
        cycle: () => {
          this.directProposed = !this.directProposed;
        },
      });
    }

    const to = trip.to;
    fields.push({
      id: TO_FIELD,
      lsk: 'L2',
      row: 4,
      col: LEG_COL,
      width: typingOn(TO_FIELD) ? typed : (to?.ident.length ?? 4),
      value: () => to?.ident ?? dashes(4),
      accept: (text) => this.enterWaypoint(text, TO_FIELD, ctx),
      verify: () => this.enterLeg(ctx),
    });

    // The ground speed: the aircraft's own, or the one the pilot typed.
    const own = ctx.system.groundSpeed();
    const speed = trip.manualGroundSpeed ?? own;
    const speedText = whole(this.autoProposed === GS_FIELD ? own : speed, 3).trim();
    const speedWidth = typingOn(GS_FIELD) ? Math.min(ctx.buffer.length, 3) : speedText.length;
    fields.push({
      id: GS_FIELD,
      lsk: 'R3',
      row: 5,
      col: PLAN_END - speedWidth + 1,
      width: speedWidth,
      align: 'right',
      value: () => speedText,
      accept: (text): EntryResult => {
        const knots = /^\d{1,3}$/.test(text) ? Number(text) : 0;
        if (knots < 1) return { ok: false, message: 'GS IS 1 TO 999' };
        trip.manualGroundSpeed = knots;
        ctx.nav.setCursor(null);
        return { ok: true };
      },
      verify: (): EntryResult => {
        if (this.autoProposed === GS_FIELD) trip.manualGroundSpeed = null;
        ctx.nav.setCursor(null);
        return { ok: true, stay: true };
      },
      cycle: () => {
        if (trip.manualGroundSpeed !== null) this.autoProposed = this.autoProposed === GS_FIELD ? null : GS_FIELD;
      },
    });

    if (this.kind === 'fuel') {
      const flow = this.flow(ctx);
      const flowText = String(this.autoProposed === FLOW_FIELD ? loading.value('flow') : flow.value);
      const flowWidth = typingOn(FLOW_FIELD) ? typed : flowText.length;
      fields.push({
        id: FLOW_FIELD,
        lsk: 'R3',
        row: 6,
        col: PLAN_END - flowWidth + 1,
        width: flowWidth,
        align: 'right',
        value: () => flowText,
        accept: (text): EntryResult => {
          if (!/^\d{1,6}$/.test(text)) return { ok: false, message: DIGITS_ONLY };
          trip.manualFlowPounds = loading.toPounds(Number(text));
          ctx.nav.setCursor(null);
          return { ok: true };
        },
        verify: (): EntryResult => {
          if (this.autoProposed === FLOW_FIELD) trip.manualFlowPounds = null;
          ctx.nav.setCursor(null);
          return { ok: true, stay: true };
        },
        cycle: () => {
          if (trip.manualFlowPounds !== null) this.autoProposed = this.autoProposed === FLOW_FIELD ? null : FLOW_FIELD;
        },
      });
    }
    return fields;
  }

  // ------------------------------------------------------------------ drawing

  render(b: ScreenBuilder, ctx: PageContext): void {
    const fields = this.fields(ctx);
    const field = (id: string): Field | undefined => fields.find((candidate) => candidate.id === id);
    const { trip, loading } = ctx.system;
    const page = PAGES[this.kind];
    const figures = trip.figures(ctx.system.surroundings());
    const cursor = ctx.cursorFieldId;

    drawPlanTitle(b, page.number);
    b.text(2, 3, page.title, 'white');
    const plan = field(PLAN_FIELD);
    if (plan) drawField(b, ctx, plan, 'green');
    b.marker('R', 1);

    // The leg. With the cursor on TO, the FR waypoint stands in the cursor's colours too: the two are one leg.
    const fr = field(FR_FIELD);
    const to = field(TO_FIELD);
    if (fr) {
      if (trip.from !== null) b.text(3, 0, 'FR', 'yellow');
      if (trip.from !== null && cursor === TO_FIELD) b.text(3, fr.col, fr.value(), 'yellow', { inverse: true });
      else drawField(b, ctx, fr, 'yellow');
    }
    b.text(4, 0, 'TO', 'magenta');
    if (to) drawField(b, ctx, to, 'magenta');
    b.marker('L', 2);
    // The plan's two ends, or dashes for a leg that is on no plan.
    b.text(3, ENDS_COL, trip.selector === null ? dashes(4) : (figures.origin ?? dashes(4)), 'green');
    b.text(4, ENDS_COL, trip.selector === null ? dashes(4) : (figures.destination ?? dashes(4)), 'green');

    // The ground speed. One that the pilot typed is yellow, and so is what is reckoned from it for the arrival.
    const manualSpeed = trip.manualGroundSpeed !== null;
    const speedColor: Color = manualSpeed ? 'yellow' : 'green';
    const speed = trip.manualGroundSpeed ?? ctx.system.groundSpeed();
    b.text(5, 0, 'GS', 'green');
    if (this.autoProposed === GS_FIELD) b.text(5, MANUAL_COL, AUTO_PROPOSED, 'yellow');
    else if (manualSpeed) b.text(5, MANUAL_COL, MANUAL, 'yellow');
    const gs = field(GS_FIELD);
    if (gs) drawField(b, ctx, gs, speedColor);
    b.marker('R', 3);

    const legHours = figures.legNm !== null && speed !== null ? figures.legNm / speed : null;
    const planHours = figures.planNm !== null && speed !== null ? figures.planNm / speed : null;
    const direct = trip.from === null && trip.to !== null && trip.shown;
    const arrival = figures.destination ?? trip.to?.ident ?? '';

    if (this.kind === 'trip') {
      const distance = figures.legNm === null ? dashes(5) : figures.legNm.toFixed(1);
      b.text(6, 0, 'DIS/DTK', 'green').right(6, `${distance}/${figures.legNm === null ? dashes(3) : trackText(figures.track)}`, 'green', PLAN_END);
      b.text(7, 0, 'ETE', 'cyan').right(7, legHours === null ? dashes(6) : hoursMinutesTenths(legHours), 'cyan', PLAN_END);
      // What is left of the plan: its distance in green and its time in the colour of times.
      b.text(8, 0, 'FPL', 'green');
      b.right(8, `${figures.planNm === null ? dashes(5) : String(Math.round(figures.planNm))}/`, 'green', PLAN_END - 5);
      b.right(8, planHours === null ? dashes(5) : hoursPlusMinutes(Math.round(planHours * 60)), 'cyan', PLAN_END);
      if (direct) {
        const at = planHours === null ? `${dashes(2)}:${dashes(2)}` : formatTime(new Date(ctx.now.getTime() + planHours * 3_600_000));
        b.text(9, 0, `ETA @${arrival}`, 'cyan').right(9, at, manualSpeed ? 'yellow' : 'cyan', PLAN_END);
      }
      return;
    }

    // FUEL PLAN: what the leg and the rest of the plan burn, at this page's flow.
    const flow = this.flow(ctx);
    b.text(6, 0, 'FLOW', 'green');
    if (this.autoProposed === FLOW_FIELD) b.text(6, MANUAL_COL, AUTO_PROPOSED, 'green');
    else if (flow.typed) b.text(6, MANUAL_COL, MANUAL, 'green');
    const flowField = field(FLOW_FIELD);
    if (flowField) drawField(b, ctx, flowField, 'green');
    const burn = (hours: number | null): number | null => (hours === null || flow.value <= 0 ? null : Math.round(hours * flow.value));
    const legFuel = burn(legHours);
    const planFuel = burn(planHours);
    b.text(7, 0, 'LEG FUEL', 'green').right(7, legFuel === null ? dashes(6) : String(legFuel), 'green', PLAN_END);
    b.text(8, 0, 'FPL FUEL', 'green').right(8, planFuel === null ? dashes(6) : String(planFuel), 'green', PLAN_END);
    if (direct) {
      // What is left on board at the end of the plan, yellow when that is less than the reserve. It is
      // reckoned from two quantities that this page does not show, and waits until both have been verified.
      const sure = loading.isVerified('remaining') && loading.isVerified('reserve');
      const left = planFuel === null || !sure ? null : loading.value('remaining') - planFuel;
      const color: Color = left !== null && left < loading.value('reserve') ? 'yellow' : 'green';
      b.text(10, 0, `REM @ ${arrival}`, color).right(10, left === null ? dashes(6) : String(left), color, PLAN_END);
    }
  }
}
