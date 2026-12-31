/**
 * INITIALIZATION page: shown after the self test.
 *
 *        012345678901234567890123
 *    1  |     INITIALIZATION     |
 *    3  |DATE          25 DEC 26 |   R2, first press
 *    4  |GMT               18:42 |   R2, second press
 *    6  |   IDENT  KDAL          |   R3
 *    7  |   POS  N 32 50.83      |   R4: both lines under one cursor
 *    8  |        W096 51.11      |
 *   10  |UNS-XLS          V0.1.0 |
 *
 * Two ways to give the position:
 *
 *   IDENT  Type an identifier and ENTER. The waypoint page shows where it is
 *          (and, for an airport, lets a runway be picked). ENTER there comes
 *          back with the position under the cursor. ENTER again accepts it.
 *   POS    Type the latitude (`N334089`), ENTER, the longitude (`W1175190`),
 *          ENTER. An entry more than 10 arc-minutes from the position shown
 *          flashes; ENTER again forces it.
 *
 * Accepting the position completes initialization. The page then goes away for
 * good and FLIGHT PLAN LIST follows. POS is dashed while the
 * cursor is on IDENT, and IDENT is dashed while a position is typed by hand.
 */

import type { Position } from '../../geo/position.ts';
import { clockFields, isIdentifier, PositionEntry } from '../fields.ts';
import type { EntryResult, Field, Page, PageContext } from '../page.ts';
import { drawField } from '../page.ts';
import type { ScreenBuilder } from '../screen.ts';
import { dashes } from '../screen.ts';
import { APP_NAME, APP_VERSION } from '../system.ts';
import type { WaypointRecord } from '../../navdb/types.ts';
import { FPL_LIST } from './flight-plan.ts';
import { openWaypointPage } from './waypoint.ts';

const IDENT_FIELD = 'IDENT';
const POS_FIELD = 'POS';
/** Right-hand values on this page end one column short of the edge. */
const VALUE_END_COL = 22;
/** A coordinate further than this from the one shown is flashed back for a second look. */
const QUERY_BEYOND_ARC_MINUTES = 10;

export class InitializationPage implements Page {
  readonly id = 'INITIALIZATION';

  /** A position waiting to be accepted: handed back by a waypoint page. */
  private candidate: Position | null = null;
  /** The context of the key being handled, for the position entry's commit. */
  private ctx: PageContext | null = null;
  private readonly entry = new PositionEntry({
    current: () => this.candidate ?? this.ctx?.system.position ?? null,
    commit: (position) => {
      if (this.ctx) this.complete(position, this.ctx);
    },
    queryBeyondArcMinutes: QUERY_BEYOND_ARC_MINUTES,
  });

  /** The position is accepted: initialization is done and the next page appears. */
  private complete(position: Position, ctx: PageContext): void {
    ctx.system.position = position;
    ctx.system.initialized = true;
    ctx.system.clearMessage('ENTRY_REQUIRED');
    this.candidate = null;
    ctx.nav.show('FPL', FPL_LIST);
  }

  /** Show where an identifier is, on the waypoint page that fits it. */
  private lookUp(ident: string, ctx: PageContext): void {
    const take = (record: WaypointRecord, back: PageContext): void => {
      back.system.initIdent = record.ident;
      this.candidate = record.position;
      this.entry.reset();
      back.nav.setCursor(POS_FIELD);
    };
    openWaypointPage(ident, ctx, take);
  }

  fields(ctx: PageContext): Field[] {
    this.ctx = ctx;
    const system = ctx.system;
    const [date, time] = clockFields(system, { lsk: 'R2', dateRow: 3, timeRow: 4, endCol: VALUE_END_COL });

    const ident: Field = {
      id: IDENT_FIELD,
      lsk: 'R3',
      row: 6,
      col: 10,
      width: 6,
      // Dashed while a position is being typed by hand; kept while the position that came with this identifier is being confirmed.
      value: () =>
        ctx.cursorFieldId === POS_FIELD && this.candidate === null ? dashes(6) : (system.initIdent ?? dashes(6)),
      accept: (text): EntryResult => {
        if (!isIdentifier(text)) return { ok: false, message: 'INVALID IDENT' };
        this.lookUp(text, ctx);
        return { ok: true };
      },
      // ENTER on an identifier that is already there shows its data; with none, the cursor moves on to POS.
      verify: () => {
        if (system.initIdent !== null) this.lookUp(system.initIdent, ctx);
      },
    };

    const position: Field = {
      id: POS_FIELD,
      lsk: 'R4',
      row: 7,
      col: 8,
      width: 10,
      height: 2,
      value: () => '',
      lines: () => (ctx.cursorFieldId === IDENT_FIELD ? [dashes(10), dashes(10)] : this.entry.lines()),
      entryLine: (buffer) => this.entry.entryLine(buffer),
      accept: (text) => this.entry.accept(text),
      verify: () => this.entry.verify(),
    };

    return [date, time, ident, position];
  }

  /** The page opens with the cursor on IDENT. */
  initialCursor(ctx: PageContext): string | null {
    return ctx.system.initialized ? null : IDENT_FIELD;
  }

  render(b: ScreenBuilder, ctx: PageContext): void {
    const [date, time, ident, position] = this.fields(ctx);
    b.center(1, 'INITIALIZATION', 'white');

    b.text(3, 0, 'DATE', 'cyan');
    if (date) drawField(b, ctx, date, 'cyan');
    b.text(4, 0, 'GMT', 'cyan');
    if (time) drawField(b, ctx, time, 'cyan');
    b.marker('R', 2);

    b.text(6, 3, 'IDENT', 'green');
    if (ident) drawField(b, ctx, ident, 'green');
    b.marker('R', 3);

    b.text(7, 3, 'POS', 'green');
    if (position) drawField(b, ctx, position, 'green');
    b.marker('R', 4);

    b.text(10, 0, APP_NAME, 'green').right(10, `V${APP_VERSION}`, 'green', VALUE_END_COL);
  }
}
