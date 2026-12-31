/**
 * Skeleton pages.
 *
 * Every section of the unit has its real title and page count here so that the
 * function keys, PRV/NXT and BACK paging can be exercised from the first build.
 * Each skeleton is replaced by a real page as its function is built.
 */

import { clockFields } from '../fields.ts';
import { hoursPlusMinutes } from '../format.ts';
import type { Field, Page, PageContext } from '../page.ts';
import { drawField, formatTime } from '../page.ts';
import type { ScreenBuilder } from '../screen.ts';
import { dashes } from '../screen.ts';
import { drawPlanTitle, PLAN_END } from './plan-common.ts';

export interface PlaceholderSpec {
  id: string;
  /** Title on line 1, without the page counter. */
  title: string;
  /** Page counter shown after the title, e.g. "2/8". */
  counter?: string;
  /** Sub-title on line 2 (PLAN and TUNE pages have one). */
  subtitle?: string;
  /** A line shown in place of the default "PAGE NOT BUILT YET" note. */
  note?: string;
}

export class PlaceholderPage implements Page {
  readonly id: string;
  private readonly spec: PlaceholderSpec;

  constructor(spec: PlaceholderSpec) {
    this.id = spec.id;
    this.spec = spec;
  }

  render(b: ScreenBuilder): void {
    drawTitle(b, this.spec.title, this.spec.counter);
    if (this.spec.subtitle) b.center(2, this.spec.subtitle, 'white');
    b.center(6, this.spec.note ?? 'PAGE NOT BUILT YET', 'dim');
  }
}

/**
 * PLAN 5/8: date and time.
 * DATE and GMT can be corrected here after initialization: R2, six digits for
 * the date (day month year) or four for the time, ENTER. While a simulator is
 * linked the clock is the simulator's and an entry is refused.
 *
 * The three times below come from the simulator's on-ground flag
 * (src/core/sim/flight-times.ts): TAKEOFF ten seconds after the wheels leave
 * the ground, LAND once the aircraft has been down for ten seconds.
 *
 *        012345678901234567890123
 *    1  |        PLAN  5/8       |
 *    3  |DATE          25 DEC 26 |   R2, first press
 *    4  |GMT               18:42 |   R2, second press
 *    6  |TAKEOFF           20:43 |
 *    7  |LAND              22:45 |
 *    9  |FLIGHT TIME       02+02 |
 */
export class PlanDateTimePage implements Page {
  readonly id = 'PLAN_5';

  fields(ctx: PageContext): Field[] {
    return clockFields(ctx.system, { lsk: 'R2', dateRow: 3, timeRow: 4, endCol: PLAN_END });
  }

  render(b: ScreenBuilder, ctx: PageContext): void {
    const end = PLAN_END;
    const [date, time] = this.fields(ctx);
    drawPlanTitle(b, 5);
    b.text(3, 0, 'DATE', 'cyan');
    if (date) drawField(b, ctx, date, 'cyan');
    b.text(4, 0, 'GMT', 'cyan');
    if (time) drawField(b, ctx, time, 'cyan');
    b.marker('R', 2);
    const { takeoffAt, landAt } = ctx.system.flight;
    const clock = (at: number | null): string => (at === null ? `${dashes(2)}:${dashes(2)}` : formatTime(new Date(at)));
    b.text(6, 0, 'TAKEOFF', 'cyan').right(6, clock(takeoffAt), 'cyan', end);
    b.text(7, 0, 'LAND', 'cyan').right(7, clock(landAt), 'cyan', end);
    const flown = ctx.system.flight.flightTime();
    b.text(9, 0, 'FLIGHT TIME', 'cyan').right(9, hoursPlusMinutes(flown === null ? null : flown / 60_000), 'cyan', end);
  }
}

/** A title and its page counter are centred together as one phrase ("NAVIGATION 1/4"). */
function drawTitle(b: ScreenBuilder, title: string, counter: string | undefined): void {
  b.center(1, counter ? `${title} ${counter}` : title, 'white');
}
