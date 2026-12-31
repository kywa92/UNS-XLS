/**
 * Flight plan files of other programs, whichever kind: telling what a file
 * is, reading it, and writing one.
 *
 * What a file is, is told from what is in it and not from its name: a file of
 * X-Plane begins with a line that is `I` or `A`, a file of MSFS with `<`.
 */

import type { PlacedPlan, PortablePlan, WrittenFormat } from '../portable.ts';
import { PLAN_FILE_LIMIT } from '../portable.ts';
import { readFms, writeFms } from './fms.ts';
import type { PlnWords } from './pln.ts';
import { readPln, writePln } from './pln.ts';

export type PlanFileRead =
  | { plan: PortablePlan; /** What the file is, in words: `X-Plane .fms file, version 1100`. */ kind: string; notes: string[] }
  | { error: string };

/** Read a flight plan file. Never throws: whatever it is given, it says what it could make of it. */
export function readPlanFile(source: string): PlanFileRead {
  if (source.length > PLAN_FILE_LIMIT) return { error: `it is ${source.length} characters long, and a flight plan file has ${PLAN_FILE_LIMIT} at most` };
  // A mark at the very beginning that says how the file is written counts as space.
  const start = source.trimStart();
  if (start.startsWith('<')) {
    const read = readPln(source);
    return 'error' in read ? read : { plan: read.plan, kind: 'MSFS .pln file', notes: read.notes };
  }
  if (/^[IA]\s*[\r\n]/i.test(start)) {
    const read = readFms(source);
    return 'error' in read ? read : { plan: read.plan, kind: `X-Plane .fms file, version ${read.version}`, notes: read.notes };
  }
  // FSX and Prepar3D write two bytes to a character. Read as plain text that leaves a nought after every letter.
  if (source.includes('\u0000')) return { error: 'it is not written as the unit reads text (a flight plan of FSX or Prepar3D is written that way, and the unit does not read those)' };
  return { error: 'it is neither a flight plan of X-Plane (.fms) nor one of MSFS (.pln)' };
}

/** What a file needs to be told beyond the plan. */
export interface FileWords extends PlnWords {
  /** The cycle of the navigation data the plan was made with, four digits, for X-Plane. */
  cycle: string;
}

/** The plan as a file of the kind asked for. */
export function writePlanFile(plan: PlacedPlan, format: WrittenFormat, words: FileWords): string {
  if (format === 'fms') return writeFms(plan, words.cycle);
  return writePln(plan, format === 'pln-2024' ? '2024' : '2020', words);
}

/** What comes after the dot in the name of a file of that kind. */
export function fileExtension(format: WrittenFormat): string {
  return format === 'fms' ? 'fms' : 'pln';
}

/** What each kind of file is called, for whoever chooses one. */
export const FORMAT_NAMES: Readonly<Record<WrittenFormat, string>> = {
  fms: 'X-Plane 11 and 12 (.fms)',
  'pln-2024': 'MSFS 2024 (.pln)',
  'pln-2020': 'MSFS 2020 (.pln)',
};
