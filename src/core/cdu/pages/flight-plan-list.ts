/**
 * FLIGHT PLAN LIST: the stored flight plans.
 *
 *        012345678901234567890123
 *    1  |  FLIGHT PLAN LIST 1/1  |
 *    3  |KABQ     KMSY         1 |   R2
 *    4  |KDAL     KHPN         6 |   R2, second press
 *    5  |KHPN     KORD         2 |   R3
 *    7  |NEXT FPL              5 |   a row with no plan, once the cursor is on it
 *
 * Eight plans to a page, in the order of where they start and then where they
 * end. The cursor goes on a plan's number.
 *
 *   Open a plan   line select key beside it, ENTER. Or, with the cursor on any row,
 *                 type the plan's number and press ENTER.
 *   New plan      line select key beside a row with no plan: the row reads NEXT FPL
 *                 with the lowest free number in the cursor. ENTER opens the new plan.
 *                 On a page with no such row, BACK on any plan shows the same.
 */

import type { LskKey } from '../keys.ts';
import type { EntryResult, Field, Page, PageContext } from '../page.ts';
import { drawField } from '../page.ts';
import type { ScreenBuilder } from '../screen.ts';
import { FlightPlanPage, FPL_ACTIVE } from './flight-plan.ts';

const FIRST_ROW = 3;
const ROWS = 8;
const NUMBER_COL = 21;
const DESTINATION_COL = 9;

/** The right key beside a row: R2 for rows 3 and 4, on to R5 for rows 9 and 10. */
function rowKey(row: number): LskKey {
  return `R${Math.floor((row + 1) / 2)}` as LskKey;
}

function planField(number: number): string {
  return `P${number}`;
}

export class FlightPlanListPage implements Page {
  readonly id = 'FPL_LIST';
  private pageIndex = 0;
  /** The plan row on which BACK has brought up NEXT FPL. */
  private offerOn: string | null = null;
  /** The list has not been shown since power-up. It is first shown when initialization is complete. */
  private firstShowing = true;

  private pages(ctx: PageContext): number {
    return Math.max(1, Math.ceil(ctx.system.plans.list().length / ROWS));
  }

  private open(number: number, ctx: PageContext): void {
    ctx.nav.open(
      new FlightPlanPage({
        plan: number,
        // Back from a plan, the list shows the page that plan is on, with the cursor on it.
        onClose: (plan, back) => {
          const at = back.system.plans.list().findIndex((entry) => entry.number === plan);
          if (at >= 0) this.pageIndex = Math.floor(at / ROWS);
          back.nav.setCursor(at >= 0 ? planField(plan) : null);
        },
      }),
    );
  }

  /** The new plan with the lowest free number, if there is one. */
  private openNext(ctx: PageContext): EntryResult | void {
    const number = ctx.system.plans.nextFree();
    if (number === null) return { ok: false };
    this.open(number, ctx);
  }

  /** A plan number typed with the cursor on any row. */
  private openTyped(text: string, ctx: PageContext): EntryResult {
    const number = /^\d{1,2}$/.test(text) ? Number(text) : Number.NaN;
    if (ctx.system.plans.waypoints(number).length === 0) return { ok: false, message: 'NO SUCH FPL' };
    this.open(number, ctx);
    return { ok: true };
  }

  fields(ctx: PageContext): Field[] {
    const plans = ctx.system.plans;
    this.pageIndex = Math.min(this.pageIndex, this.pages(ctx) - 1);
    if (this.offerOn !== null && ctx.cursorFieldId !== this.offerOn) this.offerOn = null;
    const shown = plans.list().slice(this.pageIndex * ROWS, (this.pageIndex + 1) * ROWS);
    const next = plans.nextFree();
    const nextText = next === null ? '' : String(next);

    const fields: Field[] = [];
    for (let i = 0; i < ROWS; i++) {
      const row = FIRST_ROW + i;
      const entry = shown[i];
      const id = entry ? planField(entry.number) : `N${row}`;
      const field: Field = {
        id,
        lsk: rowKey(row),
        row,
        col: NUMBER_COL,
        width: 2,
        align: 'right',
        value: () => (entry ? String(entry.number) : ''),
        cursorText: () => (entry && this.offerOn !== id ? String(entry.number) : nextText),
        accept: (text) => this.openTyped(text, ctx),
        verify: () => (entry && this.offerOn !== id ? this.open(entry.number, ctx) : this.openNext(ctx)),
      };
      if (entry) {
        field.cycle = () => {
          this.offerOn = this.offerOn === id ? null : id;
        };
      }
      fields.push(field);
    }
    return fields;
  }

  /**
   * After initialization the list opens with the cursor on the first plan that
   * starts where the unit was initialized: at that airport, or at one of its runways.
   */
  initialCursor(ctx: PageContext): string | null {
    if (!this.firstShowing) return null;
    this.firstShowing = false;
    const place = ctx.system.initIdent;
    if (place === null) return null;
    const plans = ctx.system.plans;
    const entries = plans.list();
    const at = entries.findIndex((entry) => entry.origin === place || plans.waypoints(entry.number)[0]?.airport === place);
    const found = entries[at];
    if (!found) return null;
    this.pageIndex = Math.floor(at / ROWS);
    return planField(found.number);
  }

  private turn(delta: number, ctx: PageContext): void {
    const pages = this.pages(ctx);
    this.pageIndex = (this.pageIndex + delta + pages) % pages;
    this.offerOn = null;
    ctx.nav.setCursor(null);
  }

  onStep(delta: number, ctx: PageContext): boolean {
    this.turn(delta, ctx);
    return true;
  }

  /** FPL pressed again: the next page of the list. After the last, the section moves on to the active plan. */
  onSelector(ctx: PageContext): boolean {
    if (this.pageIndex >= this.pages(ctx) - 1) return false;
    this.turn(1, ctx);
    return true;
  }

  /** BACK with no cursor: the page before, and from the first page the active plan. */
  onBack(ctx: PageContext): boolean {
    if (this.pageIndex > 0) this.turn(-1, ctx);
    else ctx.nav.show('FPL', FPL_ACTIVE);
    return true;
  }

  onLeave(): void {
    this.pageIndex = 0;
    this.offerOn = null;
  }

  render(b: ScreenBuilder, ctx: PageContext): void {
    const fields = this.fields(ctx);
    const plans = ctx.system.plans;
    const shown = plans.list().slice(this.pageIndex * ROWS, (this.pageIndex + 1) * ROWS);
    b.text(1, 2, 'FLIGHT PLAN LIST', 'white').right(1, `${this.pageIndex + 1}/${this.pages(ctx)}`, 'white', 21);

    fields.forEach((field, i) => {
      const entry = shown[i];
      const hasCursor = ctx.cursorFieldId === field.id;
      if (entry && this.offerOn !== field.id) {
        b.text(field.row, 0, entry.origin, 'green').text(field.row, DESTINATION_COL, entry.destination, 'green');
        drawField(b, ctx, field, 'green');
      } else if (hasCursor) {
        // The row offers a new plan, or says that every number is taken.
        b.text(field.row, 0, plans.nextFree() === null ? 'NO FPL AVAIL' : 'NEXT FPL', 'yellow');
        drawField(b, ctx, field, 'green');
      }
    });
    for (let key = 2; key <= 5; key++) b.marker('R', key);
  }
}
