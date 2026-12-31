/**
 * The stored flight plans as they are kept between one run and the next: a
 * document of JSON, written by the host whenever a stored plan changes.
 *
 *   { "format": "uns-xls-flight-plans", "version": 3,
 *     "plans": [ { "number": 6,
 *                  "waypoints": [ { "ident": "KDAL", "kind": "airport", "lat": 32.84717,
 *                                   "lon": -96.85183, "region": "USA" }, ... ],
 *                  "procedures": { "sid": { "airport": "KSEA", "ident": "ELMAA5", "name": "ELMAA5",
 *                                           "transition": "HQM", "runway": "RW16L" } } } ] }
 *
 * Version 2 added what a plan remembers of a departure, an arrival and an
 * approach: the records under `procedures`, and on each waypoint of one the
 * `procedure` it belongs to, with `role` and `missed` for those of an approach.
 * A document of version 1 has none of that and is read as it always was.
 *
 * Version 3 added how a waypoint is come to and what is flown at it, where that
 * is more than a straight track (shapes.ts):
 *
 *   "arc": { "lat": 34.70, "lon": -112.48, "nm": 10, "turn": "R", "dme": true }
 *   "course": 156.9
 *   "procedureTurn": { "inbound": 139, "aside": 4, "turn": "L", "within": 10, "variation": 14 }
 *   "hold": { "inbound": 222.4, "variation": 14, "turn": "R", "minutes": 1, "exit": "MANUAL", "pilot": true }
 *   "overfly": true
 *   "turn": "R"
 *
 * and "unnamed": true for a place that the navigation data gives no name.
 *
 * Directions are true. A hold has `minutes` or `nm`, whichever was given. An
 * approach in a document of version 2 has its waypoints and none of this: it is
 * read as it is, and flown from waypoint to waypoint as it was, until it is
 * chosen again.
 *
 * A waypoint may also say which ICAO region the navigation data has it in
 * (`"icaoRegion": "K1"`), which a flight plan file for MSFS wants to be told.
 * That came without a new version: a program that does not know it leaves it
 * out, and a waypoint that does not say it is as good a waypoint.
 *
 * Unlike a navigation database this cannot be made again from anything, so it is
 * read with care, and what cannot be read is said:
 *
 * - A document of a later version is not read at all. Whoever holds the file must
 *   then leave it as it is: a later version of the program wrote it.
 * - A plan is all of its waypoints or it is nothing. A waypoint with no name, kind
 *   or position that can be right leaves its whole plan out, because a plan with a
 *   waypoint missing leads somewhere else. The other plans are still read.
 * - Anything else about a waypoint (its region, name, frequency and so on) is left
 *   out when it cannot be right, and the waypoint is kept. Not so an arc, a course
 *   or a procedure turn: without it the plan would lead another way, so the
 *   procedure it belongs to is forgotten and its waypoints are kept as plain ones.
 * - A departure, an arrival or an approach that cannot be right, or whose waypoints
 *   are not together in the plan, is forgotten: its waypoints stay, as plain ones.
 */

import type { TurnSide } from '../geo/path.ts';
import type { Position } from '../geo/position.ts';
import type { WaypointKind } from '../navdb/types.ts';
import type { PlanProcedure, PlanProcedures, PlanWaypoint, ProcedureRecord, WaypointRole } from './plans.ts';
import { FlightPlans, isPlanNumber, PILOT_WAYPOINT_CAPACITY, PLAN_PROCEDURES, STORED_PLAN_CAPACITY, WAYPOINT_ROLES } from './plans.ts';
import type { HoldExit, HoldingPattern, PlanArc, ProcedureTurn, WaypointShapes } from './shapes.ts';
import { HOLD_MINUTES, HOLD_NM } from './shapes.ts';

export const PLANS_FORMAT = 'uns-xls-flight-plans';
/** The version this program writes. */
export const PLANS_VERSION = 3;
/** The versions it reads. */
const READABLE_VERSIONS: readonly unknown[] = [1, 2, 3];

/** A waypoint as the document holds it: one flat object. */
interface DocumentWaypoint {
  ident: string;
  kind: WaypointKind;
  lat: number;
  lon: number;
  region?: string;
  icaoRegion?: string;
  unnamed?: true;
  name?: string;
  airport?: string;
  frequency?: number;
  variation?: number;
  elevation?: number;
  procedure?: PlanProcedure;
  role?: WaypointRole;
  missed?: true;
  arc?: { lat: number; lon: number; nm: number; turn: TurnSide; dme?: true };
  course?: number;
  procedureTurn?: { inbound: number; aside: number; turn: TurnSide; within: number; variation: number };
  hold?: { inbound: number; variation: number | null; turn: TurnSide; minutes?: number; nm?: number; exit: HoldExit; pilot?: true };
  overfly?: true;
  turn?: TurnSide;
}

export interface PlansDocument {
  format: typeof PLANS_FORMAT;
  version: typeof PLANS_VERSION;
  plans: { number: number; waypoints: DocumentWaypoint[]; procedures?: PlanProcedures }[];
}

/** What a document gave. */
export interface PlansRead {
  /** The plans that could be read, by number. */
  plans: Map<number, PlanWaypoint[]>;
  /** The departure, arrival and approach of the plans that have any, by number. */
  procedures: Map<number, PlanProcedures>;
  /** What could not be read, one sentence each. Empty when the document was read whole. */
  problems: string[];
}

const KINDS: readonly WaypointKind[] = ['airport', 'runway', 'marker', 'vor', 'ndb', 'fix', 'pilot'];
const IDENT = /^[A-Z0-9]{1,6}$/;
/** An ICAO region as navigation data writes it: two letters or digits, such as `K2`. */
export const ICAO_REGION = /^[A-Z0-9]{2}$/;

/** The stored plans of a unit, as the document to keep. */
export function plansDocument(plans: FlightPlans): PlansDocument {
  const numbers = [...plans.storedPlans().keys()].sort((a, b) => a - b);
  return {
    format: PLANS_FORMAT,
    version: PLANS_VERSION,
    plans: numbers.map((number) => {
      const procedures = plans.procedures(number);
      return {
        number,
        waypoints: plans.waypoints(number).map((waypoint): DocumentWaypoint => {
          const { position, ...rest } = waypoint;
          return { ident: rest.ident, kind: rest.kind, lat: position.lat, lon: position.lon, ...optional(rest) };
        }),
        ...(Object.keys(procedures).length > 0 ? { procedures } : {}),
      };
    }),
  };
}

function optional(waypoint: Omit<PlanWaypoint, 'position'>): Partial<DocumentWaypoint> {
  const values: Partial<DocumentWaypoint> = {};
  if (waypoint.region !== undefined) values.region = waypoint.region;
  if (waypoint.icaoRegion !== undefined) values.icaoRegion = waypoint.icaoRegion;
  if (waypoint.unnamed) values.unnamed = true;
  if (waypoint.name !== undefined) values.name = waypoint.name;
  if (waypoint.airport !== undefined) values.airport = waypoint.airport;
  if (waypoint.frequency !== undefined) values.frequency = waypoint.frequency;
  if (waypoint.variation !== undefined) values.variation = waypoint.variation;
  if (waypoint.elevation !== undefined) values.elevation = waypoint.elevation;
  if (waypoint.procedure !== undefined) values.procedure = waypoint.procedure;
  if (waypoint.role !== undefined) values.role = waypoint.role;
  if (waypoint.missed) values.missed = true;
  const { arc, courseTrue, procedureTurn: turn, hold } = waypoint;
  if (arc !== undefined) values.arc = { lat: arc.center.lat, lon: arc.center.lon, nm: arc.radiusNm, turn: arc.turn, ...(arc.dme ? { dme: true as const } : {}) };
  if (courseTrue !== undefined) values.course = courseTrue;
  if (turn !== undefined) values.procedureTurn = { inbound: turn.inboundTrue, aside: turn.asideTrue, turn: turn.turn, within: turn.withinNm, variation: turn.variation };
  if (hold !== undefined) {
    values.hold = {
      inbound: hold.inboundTrue,
      variation: hold.variation,
      turn: hold.turn,
      ...(hold.minutes !== null ? { minutes: hold.minutes } : {}),
      ...(hold.distanceNm !== null ? { nm: hold.distanceNm } : {}),
      exit: hold.exit,
      ...(hold.pilot ? { pilot: true as const } : {}),
    };
  }
  if (waypoint.overfly) values.overfly = true;
  if (waypoint.turnOnto !== undefined) values.turn = waypoint.turnOnto;
  return values;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberWithin(value: unknown, low: number, high: number): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= low && value <= high ? value : null;
}

function text(value: unknown, pattern: RegExp): string | null {
  return typeof value === 'string' && pattern.test(value) ? value : null;
}

function direction(value: unknown): number | null {
  const degrees = numberWithin(value, 0, 360);
  return degrees === null ? null : degrees % 360;
}

function side(value: unknown): TurnSide | null {
  return value === 'L' || value === 'R' ? value : null;
}

/** The widest arc there is a use for, in nautical miles, and the farthest a procedure turn goes. */
const WIDEST_NM = 250;

function readArc(raw: unknown): PlanArc | null {
  if (!isRecord(raw)) return null;
  const lat = numberWithin(raw['lat'], -90, 90);
  const lon = numberWithin(raw['lon'], -180, 180);
  const radiusNm = numberWithin(raw['nm'], 0.1, WIDEST_NM);
  const turn = side(raw['turn']);
  if (lat === null || lon === null || radiusNm === null || turn === null) return null;
  return { center: { lat, lon }, radiusNm, turn, ...(raw['dme'] === true ? { dme: true as const } : {}) };
}

function readProcedureTurn(raw: unknown): ProcedureTurn | null {
  if (!isRecord(raw)) return null;
  const inboundTrue = direction(raw['inbound']);
  const asideTrue = direction(raw['aside']);
  const turn = side(raw['turn']);
  const withinNm = numberWithin(raw['within'], 0.1, WIDEST_NM);
  const variation = numberWithin(raw['variation'], -180, 180);
  if (inboundTrue === null || asideTrue === null || turn === null || withinNm === null || variation === null) return null;
  return { inboundTrue, asideTrue, turn, withinNm, variation };
}

function readHold(raw: unknown): HoldingPattern | null {
  if (!isRecord(raw)) return null;
  const inboundTrue = direction(raw['inbound']);
  const turn = side(raw['turn']);
  const variation = raw['variation'] === null ? null : numberWithin(raw['variation'], -180, 180);
  const minutes = raw['minutes'] === undefined ? null : numberWithin(raw['minutes'], HOLD_MINUTES.least, HOLD_MINUTES.most);
  const distanceNm = raw['nm'] === undefined ? null : numberWithin(raw['nm'], HOLD_NM.least, HOLD_NM.most);
  const exit = raw['exit'] === 'AUTO' || raw['exit'] === 'MANUAL' ? raw['exit'] : null;
  // One length and not two, and a course that says by which variation it was given, or that there was none.
  if (inboundTrue === null || turn === null || exit === null || (minutes === null) === (distanceNm === null)) return null;
  if (variation === null && raw['variation'] !== null) return null;
  return { inboundTrue, variation, turn, minutes, distanceNm, exit, pilot: raw['pilot'] === true };
}

/** How a waypoint is come to and what is flown at it. `broken`: something of it is there, cannot be right, and the way would be another without it. */
function readShapes(raw: Record<string, unknown>): { shapes: WaypointShapes; broken: boolean } {
  const shapes: WaypointShapes = {};
  let broken = false;
  if (raw['arc'] !== undefined) {
    const arc = readArc(raw['arc']);
    if (arc === null) broken = true;
    else shapes.arc = arc;
  }
  if (raw['course'] !== undefined) {
    const course = direction(raw['course']);
    if (course === null) broken = true;
    else shapes.courseTrue = course;
  }
  if (raw['procedureTurn'] !== undefined) {
    const turn = readProcedureTurn(raw['procedureTurn']);
    if (turn === null) broken = true;
    else shapes.procedureTurn = turn;
  }
  if (raw['hold'] !== undefined) {
    const hold = readHold(raw['hold']);
    if (hold !== null) shapes.hold = hold;
    // The pilot's own hold is something more: without it the way to the waypoint and from it is the same. One that came with
    // the procedure is part of its way.
    else if (!isRecord(raw['hold']) || raw['hold']['pilot'] !== true) broken = true;
  }
  if (raw['overfly'] === true) shapes.overfly = true;
  if (raw['turn'] !== undefined) {
    const turn = side(raw['turn']);
    if (turn === null) broken = true;
    else shapes.turnOnto = turn;
  }
  return { shapes, broken };
}

/** One waypoint, or the reason it cannot be one. */
function readWaypoint(raw: unknown): PlanWaypoint | string {
  if (!isRecord(raw)) return 'is not a waypoint';
  const ident = text(raw['ident'], IDENT);
  if (ident === null) return 'has no identifier of one to six letters and digits';
  const kind = KINDS.find((k) => k === raw['kind']);
  if (kind === undefined) return 'is of no kind the unit knows';
  const lat = numberWithin(raw['lat'], -90, 90);
  const lon = numberWithin(raw['lon'], -180, 180);
  if (lat === null || lon === null) return 'has no position that can be right';

  const waypoint: PlanWaypoint = { ident, kind, position: { lat, lon } };
  const region = text(raw['region'], /^[A-Z0-9]{1,5}$/);
  if (region !== null) waypoint.region = region;
  const icaoRegion = text(raw['icaoRegion'], ICAO_REGION);
  if (icaoRegion !== null) waypoint.icaoRegion = icaoRegion;
  if (raw['unnamed'] === true) waypoint.unnamed = true;
  const name = text(raw['name'], /^[\x20-\x7e]{1,40}$/);
  if (name !== null) waypoint.name = name;
  const airport = text(raw['airport'], IDENT);
  if (airport !== null) waypoint.airport = airport;
  const frequency = numberWithin(raw['frequency'], 100, 2000);
  if (frequency !== null) waypoint.frequency = frequency;
  const variation = numberWithin(raw['variation'], -180, 180);
  if (variation !== null) waypoint.variation = variation;
  const elevation = numberWithin(raw['elevation'], -2000, 30000);
  if (elevation !== null) waypoint.elevation = elevation;
  const procedure = PLAN_PROCEDURES.find((kind) => kind === raw['procedure']);
  if (procedure !== undefined) waypoint.procedure = procedure;
  const role = WAYPOINT_ROLES.find((known) => known === raw['role']);
  if (role !== undefined) waypoint.role = role;
  if (raw['missed'] === true) waypoint.missed = true;
  const { shapes } = readShapes(raw);
  // A hold at a waypoint that belongs to no procedure can only be the pilot's own.
  if (shapes.hold !== undefined && procedure === undefined) shapes.hold.pilot = true;
  return { ...waypoint, ...shapes };
}

/** The procedures of a plan of which a waypoint says how it is come to, and says it in a way that cannot be right. */
function brokenProcedures(waypoints: readonly unknown[]): Set<unknown> {
  return new Set(waypoints.flatMap((raw) => (isRecord(raw) && readShapes(raw).broken ? [raw['procedure']] : [])));
}

/** A name in the navigation data's own spelling: a procedure, a transition or a runway. */
const DATA_NAME = /^[A-Z0-9-]{1,6}$/;

/** What a plan remembers of one procedure, or null if it cannot be right. */
function readRecord(raw: unknown): ProcedureRecord | null {
  if (!isRecord(raw)) return null;
  const airport = text(raw['airport'], IDENT);
  const ident = text(raw['ident'], DATA_NAME);
  const name = text(raw['name'], /^[A-Z0-9][A-Z0-9 -]{0,7}$/);
  const transition = raw['transition'] === null ? null : text(raw['transition'], DATA_NAME);
  const runway = raw['runway'] === null ? null : text(raw['runway'], DATA_NAME);
  if (airport === null || ident === null || name === null) return null;
  if ((transition === null && raw['transition'] !== null) || (runway === null && raw['runway'] !== null)) return null;
  return { airport, ident, name, transition, runway };
}

const PROCEDURE_WORDS: Record<PlanProcedure, string> = { sid: 'departure', star: 'arrival', approach: 'approach' };

/** Read a document. Never throws: whatever it is given, it says what it could make of it. */
export function readPlansDocument(raw: unknown): PlansRead {
  const plans = new Map<number, PlanWaypoint[]>();
  const procedures = new Map<number, PlanProcedures>();
  const problems: string[] = [];
  const nothing = (problem: string): PlansRead => ({ plans: new Map(), procedures: new Map(), problems: [problem] });

  if (!isRecord(raw) || raw['format'] !== PLANS_FORMAT) return nothing('it is not a file of flight plans');
  if (!READABLE_VERSIONS.includes(raw['version'])) {
    const version = typeof raw['version'] === 'number' || typeof raw['version'] === 'string' ? String(raw['version']).slice(0, 12) : '?';
    return nothing(`it was made by another version of the program (its version is ${version}, this program reads up to ${PLANS_VERSION})`);
  }
  const list = raw['plans'];
  if (!Array.isArray(list)) return nothing('it has no list of plans');

  list.forEach((entry: unknown, position) => {
    if (!isRecord(entry) || !isPlanNumber(entry['number'])) {
      problems.push(`entry ${position + 1} is left out: it has no plan number from 1 to 56`);
      return;
    }
    const number = entry['number'];
    const leftOut = (why: string): void => void problems.push(`flight plan ${number} is left out: ${why}`);
    if (plans.has(number)) return leftOut('the file has that number twice, and the first one was taken');
    const waypoints = entry['waypoints'];
    if (!Array.isArray(waypoints) || waypoints.length === 0) return leftOut('it has no waypoints');
    if (waypoints.length > STORED_PLAN_CAPACITY) return leftOut(`it has ${waypoints.length} waypoints, and a stored plan holds ${STORED_PLAN_CAPACITY}`);
    const read: PlanWaypoint[] = [];
    const holdsLost: string[] = [];
    for (const [index, item] of waypoints.entries()) {
      const waypoint = readWaypoint(item);
      if (typeof waypoint === 'string') return leftOut(`waypoint ${index + 1} ${waypoint}`);
      read.push(waypoint);
      if (isRecord(item) && item['hold'] !== undefined && waypoint.hold === undefined) holdsLost.push(waypoint.ident);
    }
    plans.set(number, read);
    for (const ident of holdsLost) problems.push(`flight plan ${number}: the holding pattern at ${ident} cannot be right and is left out`);

    // What the plan remembers of its procedures. One that cannot be right is forgotten, and the plan is kept.
    const records: PlanProcedures = {};
    const given = entry['procedures'];
    const broken = brokenProcedures(waypoints);
    if (given !== undefined && !isRecord(given)) problems.push(`flight plan ${number}: what it says of its procedures cannot be read, and they are forgotten`);
    for (const kind of PLAN_PROCEDURES) {
      const marked = read.some((waypoint) => waypoint.procedure === kind);
      const record = isRecord(given) && given[kind] !== undefined ? (broken.has(kind) ? null : readRecord(given[kind])) : undefined;
      if (record) records[kind] = record;
      if (record === null) problems.push(`flight plan ${number}: its ${PROCEDURE_WORDS[kind]} cannot be right and is forgotten; its waypoints are kept`);
      else if (record === undefined && marked) problems.push(`flight plan ${number}: waypoints are marked as its ${PROCEDURE_WORDS[kind]}, and it names none; they are kept as plain waypoints`);
    }
    if (Object.keys(records).length > 0) procedures.set(number, records);
  });

  agreeOnPilotWaypoints(plans, problems);
  // A plan that was left out after all takes what it remembered with it.
  for (const number of [...procedures.keys()]) if (!plans.has(number)) procedures.delete(number);
  // A record whose waypoints are not together in its plan cannot be kept either. The plans themselves say which
  // those are: what a unit would make of this document is what is handed on.
  const made = new FlightPlans(plans, procedures);
  for (const number of plans.keys()) {
    const kept = made.procedures(number);
    for (const kind of PLAN_PROCEDURES) {
      if (procedures.get(number)?.[kind] !== undefined && kept[kind] === undefined) {
        problems.push(`flight plan ${number}: the waypoints of its ${PROCEDURE_WORDS[kind]} are not together, and it is forgotten; the waypoints are kept`);
      }
    }
    plans.set(number, made.waypoints(number).map((waypoint) => ({ ...waypoint, position: { ...waypoint.position } })));
    if (Object.keys(kept).length > 0) procedures.set(number, kept);
    else procedures.delete(number);
  }
  return { plans, procedures, problems };
}

/**
 * A waypoint of the pilot's own is one place, whichever plans have it. Plans are
 * gone through by number: the first to name a pilot waypoint says where it is,
 * and a later plan that puts it elsewhere is brought into line. A plan that would
 * take the pilot's waypoints past what the unit can hold is left out.
 */
function agreeOnPilotWaypoints(plans: Map<number, PlanWaypoint[]>, problems: string[]): void {
  const places = new Map<string, Position>();
  for (const number of [...plans.keys()].sort((a, b) => a - b)) {
    const plan = plans.get(number) ?? [];
    const fresh = new Set(plan.filter((w) => w.kind === 'pilot' && !places.has(w.ident)).map((w) => w.ident));
    if (places.size + fresh.size > PILOT_WAYPOINT_CAPACITY) {
      plans.delete(number);
      problems.push(`flight plan ${number} is left out: with it there would be more than ${PILOT_WAYPOINT_CAPACITY} waypoints of the pilot's own`);
      continue;
    }
    for (const waypoint of plan) {
      if (waypoint.kind !== 'pilot') continue;
      const known = places.get(waypoint.ident);
      if (!known) {
        places.set(waypoint.ident, { ...waypoint.position });
      } else if (known.lat !== waypoint.position.lat || known.lon !== waypoint.position.lon) {
        waypoint.position = { ...known };
        problems.push(`flight plan ${number} had the pilot's waypoint ${waypoint.ident} in another place than an earlier plan: the earlier plan's place was taken`);
      }
    }
  }
}
