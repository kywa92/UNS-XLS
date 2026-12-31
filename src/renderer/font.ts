/**
 * The display font: an original stroke font drawn for UNS-XLS.
 *
 * Each glyph is a few strokes on a 4-wide by 6-tall grid (y grows downward),
 * written as SVG-style path commands: M move, L line, Q quadratic curve, Z close.
 * Strokes are drawn with round caps and joins, which gives the rounded,
 * monospaced look of an avionics LCD without using anyone else's typeface.
 *
 * To add a character, add one line to GLYPHS.
 */

const GRID_W = 4;
const GRID_H = 6;

const O = 'M1.5 0 L2.5 0 Q4 0 4 1.5 L4 4.5 Q4 6 2.5 6 L1.5 6 Q0 6 0 4.5 L0 1.5 Q0 0 1.5 0 Z';
const P = 'M0 6 L0 0 L2.5 0 Q4 0 4 1.6 Q4 3.2 2.5 3.2 L0 3.2';

const GLYPHS: Readonly<Record<string, string>> = {
  ' ': '',
  A: 'M0 6 L0 1.8 Q0 0 2 0 Q4 0 4 1.8 L4 6 M0 3.6 L4 3.6',
  B: 'M0 0 L0 6 M0 0 L2.4 0 Q3.8 0 3.8 1.45 Q3.8 2.9 2.4 2.9 L0 2.9 M2.4 2.9 Q4 2.9 4 4.45 Q4 6 2.4 6 L0 6',
  C: 'M4 1.5 Q4 0 2.5 0 L1.5 0 Q0 0 0 1.5 L0 4.5 Q0 6 1.5 6 L2.5 6 Q4 6 4 4.5',
  D: 'M0 0 L0 6 L2 6 Q4 6 4 4 L4 2 Q4 0 2 0 L0 0',
  E: 'M4 0 L0 0 L0 6 L4 6 M0 3 L3 3',
  F: 'M4 0 L0 0 L0 6 M0 3 L3 3',
  G: 'M4 1.5 Q4 0 2.5 0 L1.5 0 Q0 0 0 1.5 L0 4.5 Q0 6 1.5 6 L2.5 6 Q4 6 4 4.5 L4 3.3 L2.3 3.3',
  H: 'M0 0 L0 6 M4 0 L4 6 M0 3 L4 3',
  I: 'M0.8 0 L3.2 0 M2 0 L2 6 M0.8 6 L3.2 6',
  J: 'M4 0 L4 4.5 Q4 6 2.5 6 L1.5 6 Q0 6 0 4.5',
  K: 'M0 0 L0 6 M4 0 L0 3.6 M1.5 2.4 L4 6',
  L: 'M0 0 L0 6 L4 6',
  M: 'M0 6 L0 0 L2 3.2 L4 0 L4 6',
  N: 'M0 6 L0 0 L4 6 L4 0',
  O,
  P,
  Q: `${O} M2.4 4.2 L4.2 6.2`,
  R: `${P} M2 3.2 L4 6`,
  S: 'M4 1.3 Q4 0 2.6 0 L1.4 0 Q0 0 0 1.4 Q0 2.8 1.4 2.9 L2.6 3.1 Q4 3.2 4 4.6 Q4 6 2.6 6 L1.4 6 Q0 6 0 4.7',
  T: 'M0 0 L4 0 M2 0 L2 6',
  U: 'M0 0 L0 4.5 Q0 6 1.5 6 L2.5 6 Q4 6 4 4.5 L4 0',
  V: 'M0 0 L2 6 L4 0',
  W: 'M0 0 L0.9 6 L2 2.6 L3.1 6 L4 0',
  X: 'M0 0 L4 6 M4 0 L0 6',
  Y: 'M0 0 L2 3 L4 0 M2 3 L2 6',
  Z: 'M0 0 L4 0 L0 6 L4 6',

  // The zero is slashed so it cannot be mistaken for the letter O.
  '0': `${O} M1.1 4.6 L2.9 1.4`,
  '1': 'M0.9 1.3 L2.2 0 L2.2 6 M0.9 6 L3.5 6',
  '2': 'M0 1.5 Q0 0 1.5 0 L2.5 0 Q4 0 4 1.5 Q4 2.7 2.9 3.5 L0 6 L4 6',
  '3': 'M0 1.2 Q0.2 0 1.5 0 L2.5 0 Q4 0 4 1.5 Q4 2.9 2.6 2.9 L1.6 2.9 M2.6 2.9 Q4 2.9 4 4.5 Q4 6 2.5 6 L1.5 6 Q0.2 6 0 4.8',
  '4': 'M3.1 6 L3.1 0 L0 4.1 L4 4.1',
  '5': 'M3.8 0 L0.4 0 L0.1 2.8 Q1 2.4 2.3 2.4 Q4 2.4 4 4.2 Q4 6 2.4 6 L1.5 6 Q0.3 6 0 4.9',
  '6': 'M3.8 1.1 Q3.5 0 2.5 0 L1.5 0 Q0 0 0 1.5 L0 4.5 Q0 6 1.5 6 L2.5 6 Q4 6 4 4.4 Q4 2.9 2.5 2.9 L1.5 2.9 Q0.4 2.9 0 3.8',
  '7': 'M0 0 L4 0 L1.5 6',
  '8': 'M1.5 0 L2.5 0 Q3.8 0 3.8 1.45 Q3.8 2.9 2.5 2.9 L1.5 2.9 Q0.2 2.9 0.2 1.45 Q0.2 0 1.5 0 Z M1.5 2.9 Q0 2.9 0 4.45 Q0 6 1.5 6 L2.5 6 Q4 6 4 4.45 Q4 2.9 2.5 2.9',
  '9': 'M0.2 4.9 Q0.5 6 1.5 6 L2.5 6 Q4 6 4 4.5 L4 1.5 Q4 0 2.5 0 L1.5 0 Q0 0 0 1.6 Q0 3.1 1.5 3.1 L2.5 3.1 Q3.6 3.1 4 2.2',

  '-': 'M0.5 3 L3.5 3',
  '+': 'M0.5 3 L3.5 3 M2 1.5 L2 4.5',
  '/': 'M0.3 6 L3.7 0',
  '.': 'M2 5.75 L2 6',
  ',': 'M2.1 5.6 L1.6 6.7',
  ':': 'M2 1.7 L2 1.95 M2 4.05 L2 4.3',
  '#': 'M1.3 0.6 L0.9 5.4 M3.1 0.6 L2.7 5.4 M0 2 L4 2 M0 4 L4 4',
  '*': 'M2 0.9 L2 5.1 M0.3 1.9 L3.7 4.1 M3.7 1.9 L0.3 4.1',
  '(': 'M2.8 0 Q1.2 1.5 1.2 3 Q1.2 4.5 2.8 6',
  ')': 'M1.2 0 Q2.8 1.5 2.8 3 Q2.8 4.5 1.2 6',
  '?': 'M0 1.4 Q0 0 1.5 0 L2.5 0 Q4 0 4 1.4 Q4 2.6 2.8 3 Q2 3.3 2 4.2 M2 5.75 L2 6',
  '!': 'M2 0 L2 4 M2 5.75 L2 6',
  '<': 'M3.4 0.8 L0.8 3 L3.4 5.2',
  '>': 'M0.6 0.8 L3.2 3 L0.6 5.2',
  '=': 'M0.5 2 L3.5 2 M0.5 4 L3.5 4',
  '%': 'M0.3 6 L3.7 0 M0.7 0.7 L0.7 1.1 M3.3 4.9 L3.3 5.3',
  "'": 'M2 0 L2 1.4',
  '"': 'M1.2 0 L1.2 1.4 M2.8 0 L2.8 1.4',
  '_': 'M0 6.6 L4 6.6',
  '@': 'M3 4.1 L3 2.4 Q3 1.9 2.3 1.9 Q1.5 1.9 1.5 3 Q1.5 4.1 2.3 4.1 Q3 4.1 3 3.5 M3 4.1 Q4 4.1 4 3 L4 1.6 Q4 0 2.4 0 L1.6 0 Q0 0 0 1.6 L0 4.4 Q0 6 1.6 6 L3.4 6',
  '[': 'M3 0 L1.4 0 L1.4 6 L3 6',
  ']': 'M1 0 L2.6 0 L2.6 6 L1 6',
  '°': 'M2 0 Q3 0 3 1 Q3 2 2 2 Q1 2 1 1 Q1 0 2 0 Z',
  '±': 'M0.6 2.2 L3.4 2.2 M2 0.8 L2 3.6 M0.6 5.4 L3.4 5.4',
  '↑': 'M2 6 L2 0 M0.4 1.8 L2 0 L3.6 1.8',
  '↓': 'M2 0 L2 6 M0.4 4.2 L2 6 L3.6 4.2',
  '←': 'M4 3 L0 3 M1.7 1.2 L0 3 L1.7 4.8',
  '→': 'M0 3 L4 3 M2.3 1.2 L4 3 L2.3 4.8',
};

/** Shown for any character the font does not have: a small empty box. */
const MISSING = 'M0.6 0.6 L3.4 0.6 L3.4 5.4 L0.6 5.4 Z';

type Command =
  | { op: 'M' | 'L'; x: number; y: number }
  | { op: 'Q'; cx: number; cy: number; x: number; y: number }
  | { op: 'Z' };

function parse(data: string): Command[] {
  const tokens = data.match(/[MLQZ]|-?\d*\.?\d+/g) ?? [];
  const commands: Command[] = [];
  let i = 0;
  const num = (): number => Number(tokens[i++]);
  while (i < tokens.length) {
    const op = tokens[i++];
    if (op === 'M' || op === 'L') commands.push({ op, x: num(), y: num() });
    else if (op === 'Q') commands.push({ op, cx: num(), cy: num(), x: num(), y: num() });
    else if (op === 'Z') commands.push({ op });
  }
  return commands;
}

const parsed = new Map<string, Command[]>();
const pathCache = new Map<string, Path2D>();

function commandsFor(char: string): Command[] {
  let commands = parsed.get(char);
  if (!commands) {
    commands = parse(GLYPHS[char] ?? MISSING);
    parsed.set(char, commands);
  }
  return commands;
}

/** Whether the font has its own drawing for a character. */
export function hasGlyph(char: string): boolean {
  return Object.prototype.hasOwnProperty.call(GLYPHS, char);
}

/**
 * A glyph as a Path2D whose box runs from (0,0) to (width,height).
 * Paths are cached per character and size.
 */
export function glyphPath(char: string, width: number, height: number): Path2D {
  const key = `${char}|${width.toFixed(2)}|${height.toFixed(2)}`;
  let path = pathCache.get(key);
  if (path) return path;
  path = new Path2D();
  const sx = width / GRID_W;
  const sy = height / GRID_H;
  for (const c of commandsFor(char)) {
    if (c.op === 'M') path.moveTo(c.x * sx, c.y * sy);
    else if (c.op === 'L') path.lineTo(c.x * sx, c.y * sy);
    else if (c.op === 'Q') path.quadraticCurveTo(c.cx * sx, c.cy * sy, c.x * sx, c.y * sy);
    else path.closePath();
  }
  if (pathCache.size > 4000) pathCache.clear();
  pathCache.set(key, path);
  return path;
}

/** Stroke one glyph centred on (cx, cy). The caller sets strokeStyle beforehand. */
export function drawGlyph(
  ctx: CanvasRenderingContext2D,
  char: string,
  cx: number,
  cy: number,
  width: number,
  height: number,
  lineWidth: number,
): void {
  if (char === ' ') return;
  ctx.save();
  ctx.translate(cx - width / 2, cy - height / 2);
  ctx.lineWidth = lineWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke(glyphPath(char, width, height));
  ctx.restore();
}
