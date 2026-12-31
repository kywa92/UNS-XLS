/**
 * Helpers shared by the core tests: a unit with a hand-cranked clock, typing,
 * and reading the screen back as text.
 */

import type { CduOptions } from '../../src/core/cdu/cdu.ts';
import { Cdu } from '../../src/core/cdu/cdu.ts';
import type { KeyId } from '../../src/core/cdu/keys.ts';
import type { ScreenModel, Span } from '../../src/core/cdu/screen.ts';

/** 25 December 2026, 18:42:00 UTC: the moment every test unit is switched on. */
export const POWER_ON_TIME = Date.UTC(2026, 11, 25, 18, 41, 59);

export interface TestUnit {
  cdu: Cdu;
  /** Move the clock forward and let the unit notice. */
  advance(ms: number): void;
}

/** A unit that has finished its one-second self test and shows INITIALIZATION. */
export function poweredUnit(options: CduOptions = {}): TestUnit {
  let t = POWER_ON_TIME;
  const cdu = new Cdu({ selfTestMs: 1000, ...options, now: () => t });
  const advance = (ms: number): void => {
    t += ms;
    cdu.tick();
  };
  advance(1000);
  return { cdu, advance };
}

/** Press the keys for each character of `keys`: letters and digits only. */
export function type(cdu: Cdu, keys: string): void {
  for (const k of keys) cdu.press(k as KeyId);
}

/** Press a list of named keys in order. */
export function press(cdu: Cdu, ...keys: KeyId[]): void {
  for (const key of keys) cdu.press(key);
}

function lineOf(screen: ScreenModel, row: number): string {
  const chars = new Array<string>(24).fill(' ');
  for (const span of screen.rows[row - 1]?.spans ?? []) {
    for (let i = 0; i < span.text.length; i++) chars[span.col + i] = span.text[i] ?? ' ';
  }
  return chars.join('');
}

/** The text of one screen line (1..10), padded to the 24 columns of the display. */
export function line(cdu: Cdu, row: number): string {
  return lineOf(cdu.getScreen(), row);
}

/** All ten lines, exactly as the display shows them. */
export function screenText(cdu: Cdu): string[] {
  const screen = cdu.getScreen();
  return Array.from({ length: 10 }, (_, i) => lineOf(screen, i + 1));
}

/** Where the cursor box is: every highlighted span, as `row:col:text`. */
export function cursorBox(cdu: Cdu): string[] {
  const boxes: string[] = [];
  cdu.getScreen().rows.forEach((row, index) => {
    for (const span of row.spans) if (span.inverse) boxes.push(`${index + 1}:${span.col}:${span.text}`);
  });
  return boxes;
}

/** The highlighted spans themselves, for checking the flash flag. */
export function cursorSpans(cdu: Cdu): Span[] {
  return cdu.getScreen().rows.flatMap((row) => row.spans.filter((span) => span.inverse));
}

/**
 * Every place where one piece of text is drawn over another, as `line 3, column 0: "FR" under "DIRECT"`.
 * The display draws all the pieces of a line, each where it stands, so two in one cell show as a smudge
 * that reading the screen as text cannot see: the later one alone is read. Spaces do no harm, unless
 * they are part of a cursor, which is a filled box.
 */
export function overdrawn(cdu: Cdu): string[] {
  const found = new Set<string>();
  cdu.getScreen().rows.forEach((row, index) => {
    const cells = new Map<number, Span>();
    for (const span of row.spans) {
      for (let i = 0; i < span.text.length; i++) {
        const col = span.col + i;
        const under = cells.get(col);
        const marks = (piece: Span, at: number): boolean => piece.inverse === true || piece.text[at] !== ' ';
        if (under !== undefined && marks(under, col - under.col) && marks(span, i)) {
          found.add(`line ${index + 1}, column ${col}: "${under.text}" under "${span.text}"`);
        }
        cells.set(col, span);
      }
    }
  });
  return [...found];
}

/** Which line select keys show a caret, e.g. `['R2', 'R3', 'R4']`. */
export function carets(cdu: Cdu): string[] {
  const { left, right } = cdu.getScreen().markers;
  return [...left.map((on, i) => (on ? `L${i + 1}` : '')), ...right.map((on, i) => (on ? `R${i + 1}` : ''))].filter(Boolean);
}
