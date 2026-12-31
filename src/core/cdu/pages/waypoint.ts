/**
 * The waypoint pages. An identifier entered anywhere on the unit comes through
 * one of them, so the pilot can check where it is before it is used:
 *
 *   DATABASE WPT        the identifier is in the navigation database
 *   PILOT ENTERED WPT   it is not, so the pilot defines it by coordinates
 *
 * Both are sub-pages: they return to whatever opened them, with ENTER handing
 * back the chosen record and BACK (no cursor) backing out without one.
 */

import type { Position } from '../../geo/position.ts';
import { formatLatitude, formatLongitude } from '../../geo/position.ts';
import type { WaypointRecord } from '../../navdb/types.ts';
import { PositionEntry } from '../fields.ts';
import { kilohertz } from '../format.ts';
import type { LskKey } from '../keys.ts';
import type { Field, Page, PageContext } from '../page.ts';
import { drawField } from '../page.ts';
import type { LskSide, ScreenBuilder } from '../screen.ts';
import type { SystemState } from '../system.ts';

/** Continuation records are listed in rows 7 to 10, in two columns: eight to a page. */
const LIST_FIRST_ROW = 7;
const LIST_ROWS = 4;
const LIST_COLUMNS = [0, 16] as const;
const LIST_PAGE_SIZE = LIST_ROWS * LIST_COLUMNS.length;

function listLsk(column: number, rowIndex: number): LskKey {
  const side = column === 0 ? 'L' : 'R';
  return `${side}${rowIndex < 2 ? 4 : 5}` as LskKey;
}

/**
 * Show where an identifier is, on the waypoint page that fits it: DATABASE WPT
 * when the navigation database has it, PILOT ENTERED WPT when it is the pilot's
 * own or new. `onAccept` is handed the record the pilot took.
 */
export function openWaypointPage(ident: string, ctx: PageContext, onAccept: (record: WaypointRecord, ctx: PageContext) => void): void {
  const records = ctx.system.findWaypoint(ident);
  const first = records[0];
  if (first && first.kind !== 'pilot') {
    ctx.nav.open(new DatabaseWaypointPage({ candidates: records, onAccept }));
  } else {
    ctx.nav.open(new PilotWaypointPage({ ident, existing: first?.position ?? null, onAccept }));
  }
}

export interface DatabaseWaypointOptions {
  /** Records sharing the typed identifier, nearest first. Must not be empty. */
  candidates: WaypointRecord[];
  /** The pilot accepted this record. The page has already closed when this is called. */
  onAccept(record: WaypointRecord, ctx: PageContext): void;
}

/**
 * DATABASE WPT.
 *
 *        012345678901234567890123
 *    1  |  DATABASE WPT   1/1    |
 *    3  |WAYPOINT        RW19R   |
 *    4  |                KSNA    |   ARP for the airport itself, the airport for a runway, else the region
 *    5  |   POS     N 33 40.89   |
 *    6  |           W117 51.90   |
 *    7  |OM19R           RW19R   |   an airport's runways and markers; a line select key picks one
 *   10  |RW19L                   |   (for a navaid: FREQ, VAR, ELEV and the NDB-ENTER prompt)
 */
export class DatabaseWaypointPage implements Page {
  readonly id = 'DATABASE_WPT';
  private readonly candidates: WaypointRecord[];
  private readonly onAccept: DatabaseWaypointOptions['onAccept'];
  /** Which of several same-named waypoints is shown. */
  private index = 0;
  /** Which page of a long runway and marker list is shown. */
  private listPage = 0;

  constructor(options: DatabaseWaypointOptions) {
    if (options.candidates.length === 0) throw new Error('DATABASE WPT needs at least one record');
    this.candidates = options.candidates;
    this.onAccept = options.onAccept;
  }

  private get base(): WaypointRecord {
    return this.candidates[this.index] ?? (this.candidates[0] as WaypointRecord);
  }

  private listEntries(): WaypointRecord[] {
    const all = this.base.continuation ?? [];
    return all.slice(this.listPage * LIST_PAGE_SIZE, (this.listPage + 1) * LIST_PAGE_SIZE);
  }

  /**
   * The record on show, which is the one ENTER accepts: the runway or marker
   * under the cursor, or the waypoint itself when the cursor is on none.
   */
  private shown(ctx: PageContext): WaypointRecord {
    const picked = /^LIST_(\d+)$/.exec(ctx.cursorFieldId ?? '');
    return (picked ? this.listEntries()[Number(picked[1])] : undefined) ?? this.base;
  }

  private finish(record: WaypointRecord, ctx: PageContext): void {
    ctx.nav.close();
    this.onAccept(record, ctx);
  }

  fields(ctx: PageContext): Field[] {
    return this.listEntries().map((record, i): Field => {
      const column = LIST_COLUMNS[Math.floor(i / LIST_ROWS)] ?? 0;
      const rowIndex = i % LIST_ROWS;
      return {
        id: `LIST_${i}`,
        lsk: listLsk(column, rowIndex),
        row: LIST_FIRST_ROW + rowIndex,
        col: column,
        width: record.ident.length,
        value: () => record.ident,
        // A list entry is chosen, not typed over.
        accept: () => ({ ok: false, message: 'SELECT WITH LINE KEY' }),
        verify: () => this.finish(record, ctx),
      };
    });
  }

  onEnter(ctx: PageContext): boolean {
    this.finish(this.shown(ctx), ctx);
    return true;
  }

  /** PRV / NXT: step through same-named waypoints, or through a long runway list. */
  onStep(delta: number, ctx: PageContext): boolean {
    if (this.candidates.length > 1) {
      this.index = (this.index + delta + this.candidates.length) % this.candidates.length;
      this.listPage = 0;
      ctx.nav.setCursor(null);
      return true;
    }
    const pages = Math.ceil((this.base.continuation?.length ?? 0) / LIST_PAGE_SIZE);
    if (pages > 1) {
      this.listPage = (this.listPage + delta + pages) % pages;
      ctx.nav.setCursor(null);
    }
    return true;
  }

  render(b: ScreenBuilder, ctx: PageContext): void {
    const record = this.shown(ctx);
    b.text(1, 2, 'DATABASE WPT', 'white').right(1, `${this.index + 1}/${this.candidates.length}`, 'white', 19);

    b.text(3, 0, 'WAYPOINT', 'green').text(3, 16, record.ident, 'green');
    if (record.kind === 'airport') b.text(4, 16, 'ARP', 'green');
    else if (record.airport) b.text(4, 16, record.airport, 'green');
    else if (record.region) b.right(4, record.region, 'green', 18);

    b.text(5, 3, 'POS', 'green').text(5, 11, formatLatitude(record.position.lat), 'green');
    b.text(6, 11, formatLongitude(record.position.lon), 'green');

    const fields = this.fields(ctx);
    if (fields.length > 0) {
      for (const field of fields) {
        drawField(b, ctx, field, 'green');
        b.marker(field.lsk[0] as LskSide, Number(field.lsk[1]));
      }
      return;
    }

    // The three lines of a navaid. A plain waypoint has its position and nothing more,
    // though the data knows the variation there too.
    if (record.kind === 'vor' || record.kind === 'ndb') {
      // A VHF navaid's frequency is in megahertz with two decimals; an NDB's is in kilohertz.
      if (record.frequency !== undefined) {
        const frequency = record.kind === 'ndb' ? kilohertz(record.frequency) : record.frequency.toFixed(2);
        b.text(7, 0, 'FREQ', 'green').right(7, frequency, 'green', 21);
      }
      if (record.variation !== undefined) {
        const variation = `${record.variation < 0 ? 'W' : 'E'}${String(Math.abs(Math.round(record.variation))).padStart(3)}`;
        b.text(8, 0, 'VAR', 'green').right(8, variation, 'green', 21);
      }
      if (record.elevation !== undefined) b.text(9, 0, 'ELEV', 'green').right(9, String(Math.round(record.elevation)), 'green', 21);
    }
    b.text(10, 0, 'NDB-ENTER', 'white');
  }
}

export interface PilotWaypointOptions {
  ident: string;
  /** The waypoint's coordinates if it already exists, or null for a new one. */
  existing: Position | null;
  /** The waypoint has been stored and accepted. The page has already closed when this is called. */
  onAccept(record: WaypointRecord, ctx: PageContext): void;
}

/**
 * PILOT ENTERED WPT.
 *
 *        012345678901234567890123
 *    1  |  PILOT ENTERED WPT     |
 *    3  |WAYPOINT    GLOBAL      |
 *    5  |     POS    N 33 39.70  |   R3: latitude then longitude under one two-line cursor
 *    6  |            W117 51.00  |
 *    9  |OK? ENTER               |   shown once the waypoint has coordinates
 *   10  |944 WPTS AVAIL          |
 */
export class PilotWaypointPage implements Page {
  readonly id = 'PILOT_WPT';
  private readonly ident: string;
  private readonly isNew: boolean;
  private readonly onAccept: PilotWaypointOptions['onAccept'];
  private readonly entry: PositionEntry;
  private position: Position | null;
  /** Set while a key is being handled, so the entry helper can finish the page. */
  private ctx: PageContext | null = null;

  constructor(options: PilotWaypointOptions) {
    this.ident = options.ident;
    this.isNew = options.existing === null;
    this.position = options.existing;
    this.onAccept = options.onAccept;
    this.entry = new PositionEntry({
      current: () => this.position,
      commit: (position) => {
        this.position = position;
        // Latitude ENTER, longitude ENTER, and the unit goes back to where it came from.
        if (this.ctx) this.finish(this.ctx);
      },
    });
  }

  private finish(ctx: PageContext): boolean {
    if (this.position === null) return false;
    if (!ctx.system.storePilotWaypoint(this.ident, this.position)) {
      ctx.nav.notice('MEM FULL');
      return false;
    }
    const record: WaypointRecord = { ident: this.ident, kind: 'pilot', position: this.position };
    ctx.nav.close();
    this.onAccept(record, ctx);
    return true;
  }

  private available(system: SystemState): number {
    // The count shown is what will be left once this waypoint exists.
    return system.pilotWaypointsAvailable() - (system.pilotWaypoint(this.ident) === null ? 1 : 0);
  }

  fields(ctx: PageContext): Field[] {
    this.ctx = ctx;
    return [
      {
        id: 'POS',
        lsk: 'R3',
        row: 5,
        col: 12,
        width: 10,
        height: 2,
        value: () => '',
        lines: () => this.entry.lines(),
        entryLine: (buffer) => this.entry.entryLine(buffer),
        accept: (text) => this.entry.accept(text),
        verify: () => this.entry.verify(),
      },
    ];
  }

  /** A new waypoint opens with the cursor over both position lines. */
  initialCursor(): string | null {
    return this.isNew ? 'POS' : null;
  }

  onEnter(ctx: PageContext): boolean {
    return this.finish(ctx);
  }

  onLeave(): void {
    this.entry.reset();
  }

  render(b: ScreenBuilder, ctx: PageContext): void {
    b.text(1, 2, 'PILOT ENTERED WPT', 'white');
    b.text(3, 0, 'WAYPOINT', 'green').text(3, 12, this.ident, 'green');
    b.text(5, 5, 'POS', 'green');
    const pos = this.fields(ctx)[0];
    if (pos) drawField(b, ctx, pos, 'green');
    b.marker('R', 3);
    if (this.position !== null && ctx.cursorFieldId === null) b.text(9, 0, 'OK? ENTER', 'white');
    b.text(10, 0, `${this.available(ctx.system)} WPTS AVAIL`, 'blue');
  }
}
