/**
 * The screen model: what the CDU wants shown, independent of how it is drawn.
 *
 * The display is a text grid of 10 lines by 24 columns. Each line select key (LSK) serves a pair
 * of lines: LSK 1 serves lines 1-2, LSK 2 lines 3-4, and so on. Small `<` / `>`
 * carets just outside the text columns show which LSKs are live. A
 * scratchpad strip stands below line 10.
 *
 * Numbering: LINES are 1..10 from the top, COLUMNS are 0..23 from the left.
 */

export const SCREEN_ROWS = 10;
export const SCREEN_COLS = 24;
export const LSK_PER_SIDE = 5;

/** Colour roles. */
export type Color =
  | 'white'    // page titles and prompts
  | 'green'    // navigation and fuel data, general page data
  | 'cyan'     // dates, times, tuned frequencies, altitudes
  | 'magenta'  // TO waypoint
  | 'yellow'   // FROM waypoint, cautions, data typed but not yet accepted
  | 'red'      // warnings
  | 'blue'     // number of waypoints available
  | 'amber'
  | 'dim';     // UNS-XLS only: placeholders and hints

export interface Span {
  /** First column, 0..23. */
  col: number;
  text: string;
  color: Color;
  /** Yellow cursor box with dark text. */
  inverse?: boolean;
  /** Blink at about 2 Hz, used when an entry was rejected. */
  flash?: boolean;
}

export interface ScreenRow {
  spans: Span[];
}

export type LampState = 'off' | 'on' | 'flash';

export interface ScratchpadView {
  /** The entry buffer: everything typed and not yet accepted by a field. */
  text: string;
  /** A short notice shown in place of the buffer until the next key press. */
  message: string | null;
}

export interface ScreenModel {
  power: 'off' | 'on';
  /** 0..1 */
  brightness: number;
  /** Exactly SCREEN_ROWS rows. */
  rows: ScreenRow[];
  /** Which LSK markers are shown; index 0 is LSK 1. */
  markers: { left: boolean[]; right: boolean[] };
  scratchpad: ScratchpadView;
  msgLamp: LampState;
  /** True when something on screen blinks, so the renderer keeps animating. */
  animated: boolean;
}

export type LskSide = 'L' | 'R';

export interface TextOptions {
  inverse?: boolean;
  flash?: boolean;
}

/** Builds the ten text rows and the LSK markers for one frame. */
export class ScreenBuilder {
  readonly rows: ScreenRow[] = [];
  readonly markers = {
    left: new Array<boolean>(LSK_PER_SIDE).fill(false),
    right: new Array<boolean>(LSK_PER_SIDE).fill(false),
  };
  animated = false;

  constructor() {
    for (let i = 0; i < SCREEN_ROWS; i++) this.rows.push({ spans: [] });
  }

  /** Put text on a line (1..10) starting at a column (0..23). Text is clipped to the grid. */
  text(row: number, col: number, text: string, color: Color, options: TextOptions = {}): this {
    const target = this.rows[row - 1];
    if (!target || text.length === 0) return this;
    let start = col;
    let value = text;
    if (start < 0) {
      value = value.slice(-start);
      start = 0;
    }
    if (start >= SCREEN_COLS) return this;
    value = value.slice(0, SCREEN_COLS - start);
    if (value.length === 0) return this;
    const span: Span = { col: start, text: value, color };
    if (options.inverse) span.inverse = true;
    if (options.flash) {
      span.flash = true;
      this.animated = true;
    }
    target.spans.push(span);
    return this;
  }

  /** Centre text on a line. */
  center(row: number, text: string, color: Color, options: TextOptions = {}): this {
    const col = Math.floor((SCREEN_COLS - text.length) / 2);
    return this.text(row, col, text, color, options);
  }

  /** Right-align text so that its last character is in `endCol` (default: the last column, 23). */
  right(row: number, text: string, color: Color, endCol: number = SCREEN_COLS - 1, options: TextOptions = {}): this {
    return this.text(row, endCol - text.length + 1, text, color, options);
  }

  /** Show the `<` or `>` marker beside an LSK (1..5). */
  marker(side: LskSide, lsk: number): this {
    const list = side === 'L' ? this.markers.left : this.markers.right;
    if (lsk >= 1 && lsk <= LSK_PER_SIDE) list[lsk - 1] = true;
    return this;
  }
}

/** Pad or trim a string to an exact width. */
export function fit(text: string, width: number, align: 'left' | 'right' = 'left', pad: string = ' '): string {
  if (text.length >= width) return align === 'left' ? text.slice(0, width) : text.slice(text.length - width);
  return align === 'left' ? text.padEnd(width, pad) : text.padStart(width, pad);
}

/** A row of dashes, the unit's way of showing "no data". */
export function dashes(width: number): string {
  return '-'.repeat(width);
}
