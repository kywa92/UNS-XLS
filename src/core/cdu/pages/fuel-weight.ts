/**
 * FUEL STATUS (PLAN 1/8) and AIRCRAFT WEIGHT (PLAN 6/8): the fuel and the
 * weights that the pilot gives the unit.
 *
 *        012345678901234567890123          012345678901234567890123
 *    1  |        PLAN  1/8       |     1  |        PLAN  6/8       |
 *    2  | FUEL STATUS       LB   |  R1 3  |   AIRCRAFT WEIGHT      |
 *    3  |REMAINING          5000 |  R2 5  |BASIC OP WT        7400 |  R3
 *    4  |RESERVE            1000 |  R2 6  |PAYLOAD             400 |  R3
 *    5  |FLOW     (MAN)     1200 |  R3 7  |FUEL ON BOARD      1600 |  R4
 *    6  |LAST INPUT:       00:05 |     8  |VERIFY INPUTS           |
 *    8  | HOURS            03+19 |     9  |FUEL USED       ------- |
 *    9  | RANGE             1341 |    10  |GROSS WT           9400 |
 *   10  | NM/LB            0.335 |
 *
 * A value that the pilot has not looked at since power-up flashes. ENTER on it
 * verifies it as it stands, and a typed value takes its place; either way the
 * cursor goes on to the next. What follows from the values (HOURS, RANGE and
 * NM/LB, GROSS WT) is dashes until they have all been verified.
 *
 * The fuel flow is the pilot's own until the simulator's arrives: it is
 * marked `(MAN)`, line 6 says how long ago the three were looked at, and after
 * fifteen minutes they flash again. For the same reason FUEL USED is dashes
 * and has no key yet.
 *
 * R1 reaches the unit of weight only while the cursor is on REMAINING,
 * and has its caret for as long as it does. BACK then proposes
 * the other unit, and ENTER takes it.
 */

import type { Loading, LoadingField, WeightUnit } from '../../planning/loading.ts';
import { FUEL_FIELDS, WEIGHT_FIELDS } from '../../planning/loading.ts';
import { hoursPlusMinutes } from '../format.ts';
import type { LskKey } from '../keys.ts';
import type { EntryResult, Field, Page, PageContext } from '../page.ts';
import { drawField } from '../page.ts';
import type { ScreenBuilder } from '../screen.ts';
import { dashes } from '../screen.ts';
import { drawPlanTitle, MANUAL, MANUAL_COL, PLAN_END } from './plan-common.ts';

/** The notice for an entry that is no whole number of up to six digits. */
export const DIGITS_ONLY = 'DIGITS ONLY';

const UNIT_FIELD = 'UNIT';
const UNIT_COL = 19;

interface WeightSpec {
  id: string;
  quantity: LoadingField;
  lsk: LskKey;
  row: number;
  label: string;
}

/** A weight that the pilot enters or verifies: a whole number that ends in column 22. */
function weightField(loading: Loading, ctx: PageContext, spec: WeightSpec): Field {
  const text = String(loading.value(spec.quantity));
  const typing = ctx.cursorFieldId === spec.id && ctx.buffer.length > 0;
  const width = typing ? Math.min(ctx.buffer.length, 6) : text.length;
  return {
    id: spec.id,
    lsk: spec.lsk,
    row: spec.row,
    col: PLAN_END - width + 1,
    width,
    align: 'right',
    value: () => text,
    accept: (typed): EntryResult => {
      if (!/^\d{1,6}$/.test(typed) || !loading.enter(spec.quantity, Number(typed))) return { ok: false, message: DIGITS_ONLY };
      return { ok: true };
    },
    verify: () => loading.verify(spec.quantity),
  };
}

/** A label, and its value: in the cursor, or flashing until it has been looked at. */
function drawWeights(b: ScreenBuilder, ctx: PageContext, loading: Loading, specs: readonly WeightSpec[], fields: readonly Field[]): void {
  for (const spec of specs) {
    b.text(spec.row, 0, spec.label, 'green');
    const field = fields.find((candidate) => candidate.id === spec.id);
    if (field === undefined) continue;
    if (ctx.cursorFieldId === field.id) drawField(b, ctx, field, 'green');
    else b.right(spec.row, field.value(), 'green', PLAN_END, { flash: !loading.isVerified(spec.quantity) });
    b.marker('R', Number(spec.lsk[1]));
  }
}

const FUEL_SPECS: readonly WeightSpec[] = [
  { id: 'REMAINING', quantity: 'remaining', lsk: 'R2', row: 3, label: 'REMAINING' },
  { id: 'RESERVE', quantity: 'reserve', lsk: 'R2', row: 4, label: 'RESERVE' },
  { id: 'FLOW', quantity: 'flow', lsk: 'R3', row: 5, label: 'FLOW' },
];

export class FuelStatusPage implements Page {
  readonly id = 'PLAN_1';
  /** The other unit of weight stands under the cursor as a question: `KG?`. */
  private otherProposed = false;

  fields(ctx: PageContext): Field[] {
    const loading = ctx.system.loading;
    const onUnit = ctx.cursorFieldId === UNIT_FIELD;
    if (!onUnit) this.otherProposed = false;
    const fields: Field[] = [];
    // The unit has its key only while the cursor is on REMAINING, or on the unit itself.
    if (onUnit || ctx.cursorFieldId === 'REMAINING') {
      const other: WeightUnit = loading.unit === 'LB' ? 'KG' : 'LB';
      const proposed = this.otherProposed;
      fields.push({
        id: UNIT_FIELD,
        lsk: 'R1',
        row: 2,
        col: UNIT_COL,
        width: proposed ? 3 : 2,
        value: () => loading.unit,
        cursorText: () => (proposed ? `${other}?` : loading.unit),
        accept: () => ({ ok: false, message: 'BACK FOR OTHER UNIT' }),
        verify: (): EntryResult => {
          if (!this.otherProposed) return { ok: true, stay: true };
          loading.setUnit(other);
          this.otherProposed = false;
          ctx.nav.setCursor(null);
          return { ok: true, stay: true };
        },
        cycle: () => {
          this.otherProposed = !this.otherProposed;
        },
      });
    }
    for (const spec of FUEL_SPECS) fields.push(weightField(loading, ctx, spec));
    return fields;
  }

  render(b: ScreenBuilder, ctx: PageContext): void {
    const loading = ctx.system.loading;
    const fields = this.fields(ctx);
    drawPlanTitle(b, 1);
    b.text(2, 1, 'FUEL STATUS', 'white');
    const unit = fields.find((field) => field.id === UNIT_FIELD);
    if (unit !== undefined && ctx.cursorFieldId === UNIT_FIELD) drawField(b, ctx, unit, 'green');
    else b.text(2, UNIT_COL, loading.unit, 'green');
    // The key beside the unit has its caret for as long as it reaches the unit.
    if (unit !== undefined) b.marker('R', 1);

    drawWeights(b, ctx, loading, FUEL_SPECS, fields);
    if (loading.flowIsManual) b.text(5, MANUAL_COL, MANUAL, 'green');

    // Line 6: how long ago a manual flow and what goes with it were looked at, or the call to look at them.
    if (loading.flowIsManual) {
      const minutes = Math.floor((loading.sinceLastInput() ?? 0) / 60_000);
      const clock = `${String(Math.min(99, Math.floor(minutes / 60))).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
      b.text(6, 0, 'LAST INPUT:', 'green').right(6, clock, 'green', PLAN_END);
    } else if (!FUEL_FIELDS.every((field) => loading.isVerified(field))) {
      b.text(6, 0, 'VERIFY INPUTS', 'yellow');
    }

    // To the reserve, not to empty tanks. The range and the miles for each pound need the aircraft's own ground speed.
    const hours = loading.enduranceHours();
    const speed = ctx.system.groundSpeed();
    const flow = loading.value('flow');
    b.text(8, 1, 'HOURS', 'cyan').right(8, hours === null ? dashes(5) : hoursPlusMinutes(hours * 60), 'cyan', PLAN_END);
    const reckoned = hours !== null && speed !== null && flow > 0;
    b.text(9, 1, 'RANGE', 'green').right(9, reckoned ? String(Math.round(hours * speed)) : dashes(5), 'green', PLAN_END);
    b.text(10, 1, `NM/${loading.unit}`, 'green').right(10, reckoned ? (speed / flow).toFixed(3) : dashes(5), 'green', PLAN_END);
  }
}

const WEIGHT_SPECS: readonly WeightSpec[] = [
  { id: 'BASIC_WEIGHT', quantity: 'basicWeight', lsk: 'R3', row: 5, label: 'BASIC OP WT' },
  { id: 'PAYLOAD', quantity: 'payload', lsk: 'R3', row: 6, label: 'PAYLOAD' },
  { id: 'FUEL_ON_BOARD', quantity: 'remaining', lsk: 'R4', row: 7, label: 'FUEL ON BOARD' },
];

export class AircraftWeightPage implements Page {
  readonly id = 'PLAN_6';

  fields(ctx: PageContext): Field[] {
    return WEIGHT_SPECS.map((spec) => weightField(ctx.system.loading, ctx, spec));
  }

  render(b: ScreenBuilder, ctx: PageContext): void {
    const loading = ctx.system.loading;
    drawPlanTitle(b, 6);
    b.text(3, 3, 'AIRCRAFT WEIGHT', 'white');
    drawWeights(b, ctx, loading, WEIGHT_SPECS, this.fields(ctx));

    // With a manual fuel flow the fuel is what has to be looked at again and again, and the page says so.
    if (!WEIGHT_FIELDS.every((field) => loading.isVerified(field))) {
      const fuel = loading.flowIsManual && !loading.isVerified('remaining');
      b.text(8, 0, fuel ? 'VERIFY FUEL' : 'VERIFY INPUTS', 'yellow');
    }
    // The fuel used is counted from the simulator's fuel flow, which the unit does not read yet.
    b.text(9, 0, 'FUEL USED', 'green').right(9, dashes(7), 'green', PLAN_END);
    const gross = loading.grossWeight();
    b.text(10, 0, 'GROSS WT', 'green').right(10, gross === null ? dashes(4) : String(gross), 'green', PLAN_END);
  }
}
