/**
 * The flight plan files page: what it shows, what it may ask of the unit, and
 * what the unit answers.
 *
 * The page lets a flight plan that another program made be read into the unit
 * and a plan of the unit be written for another program (formats/). It is a
 * display like any other and talks to the unit over the display link. What it
 * asks arrives from outside the unit, so it is checked here before anything
 * acts on it.
 *
 * A file is sent to the unit as its text, and the unit reads it: the page
 * knows nothing of the formats. Any display that the unit serves may ask. It
 * can do no more with a file than with the unit's own keys, by which a plan
 * can be put together and read off waypoint by waypoint.
 *
 * Pure types and checks; the unit does the rest (`Cdu.importFile`,
 * `Cdu.exportFile`).
 */

import type { PlanId } from './plans.ts';
import { isPlanNumber } from './plans.ts';
import type { WrittenFormat } from './portable.ts';
import { PLAN_FILE_LIMIT, WRITTEN_FORMATS } from './portable.ts';

/** A flight plan in one line. */
export interface PlanSummary {
  /** The first waypoint, and where the plan leads: nothing for a plan of one waypoint. */
  origin: string;
  destination: string;
  waypoints: number;
}

/** Everything the page shows of the unit. The unit sends it to displays that ask, and again when it changes. */
export interface PlansPanelState {
  /** The active flight plan, or null while it has no waypoint. */
  active: PlanSummary | null;
  /** The stored flight plans, by number. */
  stored: Array<PlanSummary & { number: number }>;
  /** The number a plan that is read in would get: the lowest that is free. Null when all are in use. */
  nextFree: number | null;
  /** False while the unit is switched off: it has no active flight plan then. */
  powered: boolean;
}

/** Where a plan that is read in goes: a stored plan of the next free number, or the active plan in the place of what that holds. */
export type ImportTarget = 'stored' | 'active';

/**
 * What the page asks for. `id` is the page's own number for the request, and comes back
 * with the answer: a page that asked twice knows which answer is which.
 */
export type PlansRequest =
  | { action: 'import'; id: number; name: string; text: string; target: ImportTarget }
  | { action: 'export'; id: number; plan: PlanId; format: WrittenFormat; cruiseFt: number | null };

/** What reading a file into the unit gave. */
export type FileImport =
  | { ok: true; plan: PlanId; origin: string; destination: string; waypoints: number; /** What the file was: `X-Plane .fms file, version 1100`. */ fileKind: string; notes: string[] }
  | { ok: false; reason: string };

/** A plan of the unit as a file: the name it should have, and what is in it. */
export type FileExport = { ok: true; name: string; text: string; notes: string[] } | { ok: false; reason: string };

/** The unit's answer to a request. */
export type PlansResult = ({ kind: 'import' } & FileImport & { id: number }) | ({ kind: 'export' } & FileExport & { id: number });

/** The highest cruising altitude a file can be given, in feet. */
export const CRUISE_MAX_FT = 60_000;
/** A file's own name is shown and logged, never used: anything that is not plainly a name is not taken. */
const FILE_NAME = /^[\x20-\x7e]{1,120}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Check a request that came from a display. Null for anything that is not one. */
export function checkPlansRequest(value: unknown): PlansRequest | null {
  if (!isRecord(value)) return null;
  const id = value['id'];
  if (typeof id !== 'number' || !Number.isInteger(id) || id < 0 || id > 1e9) return null;
  if (value['action'] === 'import') {
    const { name, text, target } = value;
    if (typeof text !== 'string' || text.length > PLAN_FILE_LIMIT) return null;
    if (target !== 'stored' && target !== 'active') return null;
    return { action: 'import', id, name: typeof name === 'string' && FILE_NAME.test(name) ? name : 'a file', text, target };
  }
  if (value['action'] === 'export') {
    const { plan, format, cruiseFt } = value;
    if (plan !== 'active' && !isPlanNumber(plan)) return null;
    const known = WRITTEN_FORMATS.find((candidate) => candidate === format);
    if (known === undefined) return null;
    const cruise = cruiseFt === null || cruiseFt === undefined ? null : cruiseFt;
    if (cruise !== null && !(typeof cruise === 'number' && Number.isInteger(cruise) && cruise >= 0 && cruise <= CRUISE_MAX_FT)) return null;
    return { action: 'export', id, plan, format: known, cruiseFt: cruise };
  }
  return null;
}
