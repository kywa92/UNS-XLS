/**
 * Two values that Microsoft's simulators, and Prepar3D after them, give in a
 * form of their own. The link to MSFS (msfs.ts) and the one through FSUIPC
 * (fsuipc.ts) both read them here.
 */

/**
 * The transponder code as it reads on the panel, from MSFS's own unit for it
 * (Bco16): four octal digits, four bits to a digit, so that code 1200 arrives
 * as the number 0x1200. Anything that is not four digits of 0 to 7 is not a code.
 *
 * One reading only, on purpose. MSFS can also be asked for the code as a plain
 * number, and what it then gives is recalled differently by different sources;
 * accepting more than one form would make some codes ambiguous (0x21 is code
 * 0021, but as a decimal number it would read 0033). The bench checklist has
 * the check.
 */
export function transponderCode(value: number | null): number | null {
  if (value === null || value < 0 || value > 0x7777) return null;
  const digits = Math.round(value).toString(16);
  return /^[0-7]{1,4}$/.test(digits) ? Number(digits) : null;
}

/**
 * The ICAO type from `ATC MODEL`. Aircraft give it plainly (`C172`) or wrapped
 * in a text key (`TT:ATCCOM.AC_MODEL C172.0.text`).
 */
export function aircraftType(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const wrapped = /AC_MODEL[ _]([A-Za-z0-9]{2,6})\b/.exec(text);
  const type = wrapped?.[1] ?? (/^[A-Za-z0-9]{2,6}$/.test(text) ? text : null);
  return type === null ? null : type.toUpperCase();
}
