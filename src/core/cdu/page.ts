/**
 * Page and field contracts.
 *
 * A page draws ten lines of text and declares its enterable fields. The CDU
 * (cdu.ts) owns the entry buffer and the cursor and decides which field
 * receives typed text; a page contains layout and validation only.
 *
 * A page can open another page on top of itself (the waypoint confirmation
 * page, for instance). That sub-page returns to whatever opened it, either by
 * finishing or because the pilot backs out.
 */

import type { LskKey, SectionKey } from './keys.ts';
import type { Color, ScreenBuilder } from './screen.ts';
import { fit } from './screen.ts';
import type { SystemState } from './system.ts';

export interface EntryResult {
  ok: boolean;
  /** Short reason shown in the scratchpad when a dropped-in entry is refused. */
  message?: string;
  /** Accepted, but the cursor stays on this field for the next part (latitude, then longitude). */
  stay?: boolean;
}

export interface Field {
  /** Unique within its page. */
  id: string;
  /** The line select key that addresses this field. */
  lsk: LskKey;
  /** Where the cursor box is drawn: line (1..10), first column (0..23), width in columns. */
  row: number;
  col: number;
  width: number;
  align?: 'left' | 'right';
  /** Number of lines the cursor box covers. 2 for a latitude and longitude pair. Default 1. */
  height?: number;
  /** The committed value, as text exactly as it should appear on screen (one-line fields). */
  value(): string;
  /** The committed value of each line, for fields with a height above 1. */
  lines?(): string[];
  /** Which line of a multi-line field shows the text being typed (0-based), given that text. */
  entryLine?(buffer: string): number;
  /** Shown in the cursor box in place of value() while the cursor is on the field, e.g. `SELECT?`. */
  cursorText?(): string;
  /** Try to accept typed text. Return ok:false to refuse it (the field then flashes). */
  accept(text: string): EntryResult;
  /**
   * ENTER with nothing typed. Without this hook the value shown is taken as
   * verified and the cursor moves on. Return ok:false to flash instead, or
   * stay:true to keep the cursor here.
   */
  verify?(): EntryResult | void;
  /** BACK with nothing typed: this field's own alternative (next option, DELETE?, back to automatic). */
  cycle?(): void;
}

/** What a page may ask the CDU to do. */
export interface PageNavigator {
  /** Show another page on top of the current one. It returns here when it closes. */
  open(page: Page): void;
  /** Leave the current sub-page and return to the page that opened it. */
  close(): void;
  /** Go to a page of a section, leaving any sub-pages behind. */
  show(section: SectionKey, index?: number): void;
  /** Put the cursor on a field of the current page, or remove it with null. */
  setCursor(fieldId: string | null): void;
  /** Show a short notice in the scratchpad until the next key press. */
  notice(message: string): void;
}

export interface PageContext {
  /** The unit's clock (UTC). */
  now: Date;
  /** The field the cursor box is on, if any. */
  cursorFieldId: string | null;
  /** Typed text that has not been accepted yet. */
  buffer: string;
  /** True for about two seconds after an entry was refused. */
  rejectFlash: boolean;
  system: SystemState;
  nav: PageNavigator;
}

export interface Page {
  id: string;
  render(b: ScreenBuilder, ctx: PageContext): void;
  /** Enterable fields in the order the cursor advances through them after ENTER. */
  fields?(ctx: PageContext): Field[];
  /** Field that receives the cursor when the page is shown. */
  initialCursor?(ctx: PageContext): string | null;
  /** ENTER pressed while no cursor is shown. Return true if the page used it. */
  onEnter?(ctx: PageContext): boolean;
  /** PRV (-1) or NXT (+1). Return true if the page used it; otherwise the section's pages are stepped. */
  onStep?(delta: number, ctx: PageContext): boolean;
  /**
   * The selector key of the section this page is in was pressed again. Return true if the page used it,
   * because it has more of itself to show; otherwise the section's next page is shown.
   */
  onSelector?(ctx: PageContext): boolean;
  /**
   * A selector key was pressed while the page is shown. Return true if the page used it, because the key has a
   * meaning of its own there: HOLD with the cursor on a waypoint shows that waypoint's holding pattern. Otherwise the
   * section of the key is shown.
   */
  onSection?(key: SectionKey, ctx: PageContext): boolean;
  /** BACK with nothing typed and no cursor. Return true if the page used it. */
  onBack?(ctx: PageContext): boolean;
  /**
   * A line select key pressed with nothing typed. Return true if the page used it;
   * otherwise the cursor goes to the key's next field, as on every page. For a key
   * that does more than move the cursor: the keys beside RUNWAY, SID and TRANSITION
   * open that choice and put the cursor into its list.
   */
  onLineKey?(key: LskKey, ctx: PageContext): boolean;
  /**
   * Called when the page stops being displayed. `next` is the page shown in its place, where
   * the unit goes straight to one. It is null when the unit is switched off, and for a page
   * that MSG would have come back to and now will not.
   */
  onLeave?(ctx: PageContext, next: Page | null): void;
}

/**
 * Draw a field's value, or the yellow cursor box when the cursor is on it.
 * While the cursor is on the field, typed text replaces the value inside the box.
 */
export function drawField(b: ScreenBuilder, ctx: PageContext, field: Field, color: Color): void {
  const align = field.align ?? 'left';
  const hasCursor = ctx.cursorFieldId === field.id;
  const height = field.height ?? 1;
  const committed = height > 1 ? (field.lines?.() ?? []) : [hasCursor ? (field.cursorText?.() ?? field.value()) : field.value()];
  const typingLine = hasCursor && ctx.buffer.length > 0 ? (field.entryLine?.(ctx.buffer) ?? 0) : -1;

  for (let line = 0; line < height; line++) {
    let shown = line === typingLine ? ctx.buffer : (committed[line] ?? '');
    if (shown.length > field.width) shown = shown.slice(shown.length - field.width);
    if (hasCursor) {
      b.text(field.row + line, field.col, fit(shown, field.width, align), 'yellow', {
        inverse: true,
        flash: ctx.rejectFlash,
      });
    } else {
      b.text(field.row + line, field.col, fit(shown, field.width, align), color);
    }
  }
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'] as const;

function two(n: number): string {
  return String(n).padStart(2, '0');
}

/** `25 DEC 26`: day, month, two-digit year, in UTC. */
export function formatDate(d: Date): string {
  const month = MONTHS[d.getUTCMonth()] ?? '---';
  return `${two(d.getUTCDate())} ${month} ${two(d.getUTCFullYear() % 100)}`;
}

/** `18:42`: hours and minutes, in UTC. */
export function formatTime(d: Date): string {
  return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}

/** The time of day a number of hours after `now`, as `19:37`, or five dashes where the hours are not known. */
export function timeAfter(now: Date, hours: number | null): string {
  return hours === null ? '-----' : formatTime(new Date(now.getTime() + hours * 3_600_000));
}
