/**
 * How the unit writes numbers and outside text on its screen.
 */

import { wrap360 } from '../geo/course.ts';
import { dashes } from './screen.ts';

/** A direction in three digits, 001 to 360. North is 360, as on a compass card. */
export function bearing3(degrees: number): string {
  const whole = Math.round(wrap360(degrees)) % 360;
  return String(whole === 0 ? 360 : whole).padStart(3, '0');
}

/** A whole number right-aligned in a width, or dashes for null. */
export function whole(value: number | null, width: number): string {
  if (value === null || !Number.isFinite(value)) return dashes(width);
  return String(Math.round(value)).padStart(width, ' ');
}

/** `02+02`: hours and minutes, the unit's way of writing a length of time. Dashes for none. Past 99 hours it stays at 99+59. */
export function hoursPlusMinutes(minutes: number | null): string {
  if (minutes === null || !Number.isFinite(minutes)) return `${dashes(2)}+${dashes(2)}`;
  const whole = Math.min(99 * 60 + 59, Math.max(0, Math.floor(minutes)));
  return `${String(Math.floor(whole / 60)).padStart(2, '0')}+${String(whole % 60).padStart(2, '0')}`;
}

/** `00:38.2`: hours, minutes and tenths of a minute, the unit's way of writing a time to go. Past 99 hours it stays at 99:59.9. */
export function hoursMinutesTenths(hours: number): string {
  const tenths = Math.min(99 * 600 + 599, Math.max(0, Math.round(hours * 600)));
  const minutes = tenths % 600;
  return `${String(Math.floor(tenths / 600)).padStart(2, '0')}:${String(Math.floor(minutes / 10)).padStart(2, '0')}.${minutes % 10}`;
}

/**
 * An angle to one side or the other: the letter (`L` or `R`, or whichever pair
 * is given) and the whole number of degrees. No letter at zero.
 */
export function sided(angle: number, negative: string = 'L', positive: string = 'R'): { letter: string; degrees: number } {
  const degrees = Math.round(Math.abs(angle));
  return { letter: degrees === 0 ? ' ' : angle < 0 ? negative : positive, degrees };
}

/**
 * A radio frequency in megahertz as the unit shows it: `121.50`. The third
 * decimal of an 8.33 kHz channel is cut off, not rounded, the way a radio
 * with two decimals shows it (118.025 reads 118.02).
 */
export function megahertz(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return dashes(6);
  const hundredths = Math.floor(value * 100 + 1e-6);
  return `${Math.floor(hundredths / 100)}.${String(hundredths % 100).padStart(2, '0')}`;
}

/** An ADF frequency in kilohertz: `610`, or `300.5` when it has a half. */
export function kilohertz(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return dashes(5);
  const tenths = Math.round(value * 10);
  return tenths % 10 === 0 ? String(tenths / 10) : (tenths / 10).toFixed(1);
}

/** A transponder code in four digits: `1200`, `0421`. */
export function transponder(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return dashes(5);
  return String(Math.round(value)).padStart(4, '0').slice(-4);
}

/** Characters the display's font can draw and that may come from outside the unit. */
const SCREEN_SAFE = /[^A-Z0-9 \-+/.,:#*()?=%_@]/g;

/**
 * Text that did not come from the unit itself (a simulator's name, a network
 * address, a file name) made fit for the screen: upper case, the font's
 * characters only, single spaces, at most `width` characters.
 */
export function screenSafe(text: string | null | undefined, width: number): string {
  if (!text) return '';
  return text.toUpperCase().replace(SCREEN_SAFE, ' ').replace(/\s+/g, ' ').trim().slice(0, width).trimEnd();
}

/** Words that say nothing at the end of a line that was cut short: `WAITING FOR X-PLANE TO` reads better without the last one. */
const LEFT_HANGING = new Set(['A', 'AN', 'AND', 'AT', 'BUT', 'BY', 'FOR', 'FROM', 'IN', 'IS', 'ITS', 'NOT', 'OF', 'ON', 'OR', 'THE', 'TO', 'WITH']);

/**
 * The same for a few words of explanation: when they do not fit, whole words
 * are left off the end, so that the line does not stop in the middle of one,
 * and then any small words and punctuation that the cut left hanging.
 */
export function screenWords(text: string | null | undefined, width: number): string {
  const whole = screenSafe(text, 1000);
  if (whole.length <= width) return whole;
  const cut = whole.slice(0, width + 1);
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace <= 0) return whole.slice(0, width);
  const words = cut.slice(0, lastSpace).split(' ');
  while (words.length > 1 && LEFT_HANGING.has((words.at(-1) ?? '').replace(/[^A-Z0-9]+$/, ''))) words.pop();
  return words.join(' ').replace(/[^A-Z0-9]+$/, '');
}
