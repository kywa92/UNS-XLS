/**
 * AIRAC cycles: the rhythm on which navigation data is published.
 *
 * A cycle is named by two digits of the year and its number in that year:
 * `2613` is the thirteenth cycle of 2026. Everywhere in the world a cycle
 * comes into force on a Thursday, 28 days after the one before, so one known
 * date gives all the others.
 */

const DAY_MS = 86_400_000;
const CYCLE_DAYS = 28;
/** Cycle 2401 came into force on 25 January 2024. */
const KNOWN_CYCLE_START = Date.UTC(2024, 0, 25);

export interface AiracDates {
  /** The first day the cycle is in force, as `YYYY-MM-DD`. */
  effective: string;
  /** The day the next cycle replaces it, as `YYYY-MM-DD`. */
  expires: string;
}

function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The start of the first cycle that begins in the given year. */
function firstCycleOf(year: number): number {
  const cyclesAfterKnown = Math.ceil((Date.UTC(year, 0, 1) - KNOWN_CYCLE_START) / (CYCLE_DAYS * DAY_MS));
  return KNOWN_CYCLE_START + cyclesAfterKnown * CYCLE_DAYS * DAY_MS;
}

/** When a cycle such as `2613` begins and ends. Null if that is not the name of a cycle. */
export function airacDates(cycle: string): AiracDates | null {
  const match = /^(\d{2})(\d{2})$/.exec(cycle);
  if (!match) return null;
  const year = 2000 + Number(match[1]);
  const number = Number(match[2]);
  if (number < 1 || number > 14) return null;
  const effective = firstCycleOf(year) + (number - 1) * CYCLE_DAYS * DAY_MS;
  // Most years have thirteen cycles. A fourteenth that would begin in the next year does not exist.
  if (new Date(effective).getUTCFullYear() !== year) return null;
  return { effective: isoDate(effective), expires: isoDate(effective + CYCLE_DAYS * DAY_MS) };
}
