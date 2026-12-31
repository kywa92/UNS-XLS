/**
 * Flight plans: the stored ones and the active one.
 *
 * The unit keeps up to 56 stored flight plans of up to 50 waypoints each, and
 * flies one active plan of up to 100. A stored plan is kept the moment it is
 * changed: there is no step that saves it. The active plan is a copy. Selecting
 * a stored plan copies it, in its own order or reversed, and after that a change
 * to either one leaves the other alone. The active plan is gone after a
 * power-off.
 *
 * A plan holds each waypoint as the pilot confirmed it on the waypoint page: the
 * record itself and not a reference into the navigation database. A stored plan
 * therefore means the same after the navigation data has been replaced, and with
 * no navigation data at all.
 *
 * A stored plan is there when it has a waypoint. A number whose plan has none is
 * a free number, so erasing a plan gives its number back.
 *
 * The waypoints of an airway are put in as plain waypoints (`splice`): a plan
 * does not remember that they came from one.
 *
 * A departure, an arrival and an approach are remembered. Each is a record
 * that hangs off the plan (which airport, which procedure, transition and
 * runway) and a run of waypoints that are marked as its own. The record lasts
 * only while that run is whole: a waypoint put into it or taken out of it by
 * hand makes plain waypoints of the rest, and the record is gone. The
 * waypoints of an approach also say what each is to it (`IAF`, `FAF`, `MAP`
 * and so on), and which of them lie beyond the missed-approach fence.
 *
 * A waypoint also keeps how it is come to and what is flown at it, where that
 * is more than a straight track: an arc, a procedure turn, a holding pattern
 * (shapes.ts). What of that came with a procedure goes with the procedure. A
 * holding pattern of the pilot's own stays with its waypoint.
 *
 * The active plan can also hold a discontinuity: a place where one waypoint
 * does not lead to the next, shown as the fence `------`. The unit puts one
 * behind a waypoint that the pilot flies to and that the plan did not have,
 * and behind what an erased active plan keeps (guidance/tracker.ts). A
 * discontinuity is kept with the waypoint it follows. Stored plans have none.
 */

import type { Position } from '../geo/position.ts';
import type { WaypointRecord } from '../navdb/types.ts';
import type { HoldingPattern, WaypointShapes } from './shapes.ts';
import { copyHold, copyShapes } from './shapes.ts';

/** Stored plans are numbered 1 to 56. */
export const STORED_PLAN_COUNT = 56;
/** Waypoints in one stored plan. */
export const STORED_PLAN_CAPACITY = 50;
/** Waypoints in the active plan. */
export const ACTIVE_PLAN_CAPACITY = 100;
/** The unit keeps up to 999 waypoints of the pilot's own. Those that stored plans use are the ones that last. */
export const PILOT_WAYPOINT_CAPACITY = 999;

/** The procedures a plan can hold, one of each. */
export const PLAN_PROCEDURES = ['sid', 'star', 'approach'] as const;
export type PlanProcedure = (typeof PLAN_PROCEDURES)[number];

/** What a waypoint of an approach is to the approach, as the unit tags it. */
export const WAYPOINT_ROLES = ['IAF', 'ARC', 'PT', 'HP', 'FCF', 'FAF', 'MAP'] as const;
export type WaypointRole = (typeof WAYPOINT_ROLES)[number];

/**
 * A waypoint of a plan: the record the pilot confirmed, without the runways an
 * airport lists. One that came in with a departure, an arrival or an approach
 * is marked as that procedure's for as long as the procedure is whole.
 */
export type PlanWaypoint = Omit<WaypointRecord, 'continuation'> & WaypointShapes & {
  procedure?: PlanProcedure;
  /** For a waypoint of an approach: what it is to the approach. */
  role?: WaypointRole;
  /** For a waypoint of an approach: it lies beyond the missed-approach fence, which is shown in front of the first such waypoint. */
  missed?: boolean;
  /** In the active plan: a discontinuity follows. `------` is shown behind this waypoint, and nothing leads from it to the next. */
  fence?: boolean;
};

/** A departure, an arrival or an approach as a plan remembers it. */
export interface ProcedureRecord {
  airport: string;
  /** The procedure's name in the navigation data: `ELMAA5`, `MOOR3`, `N35`. */
  ident: string;
  /** What the unit calls it: a departure's or an arrival's name, or the type of an approach (`NDB`). */
  name: string;
  /** Null where the procedure has no transition, or no runway of its own. */
  transition: string | null;
  runway: string | null;
}

export type PlanProcedures = Partial<Record<PlanProcedure, ProcedureRecord>>;

/** Which plan is meant: a stored one by its number, or the active one. */
export type PlanId = number | 'active';

/** A line of FLIGHT PLAN LIST. */
export interface PlanListEntry {
  number: number;
  /** The first waypoint. */
  origin: string;
  /** The last waypoint, or nothing for a plan that has only one. */
  destination: string;
}

/**
 * The record as a plan keeps it: a copy, so that nothing done to the record later reaches the plan.
 * A discontinuity is not copied: it belongs to a place in the active plan, not to the waypoint.
 */
export function planWaypoint(record: WaypointRecord | PlanWaypoint): PlanWaypoint {
  const copy: PlanWaypoint = { ident: record.ident, kind: record.kind, position: { lat: record.position.lat, lon: record.position.lon } };
  if (record.region !== undefined) copy.region = record.region;
  if (record.icaoRegion !== undefined) copy.icaoRegion = record.icaoRegion;
  if (record.unnamed) copy.unnamed = true;
  if (record.name !== undefined) copy.name = record.name;
  if (record.airport !== undefined) copy.airport = record.airport;
  if (record.frequency !== undefined) copy.frequency = record.frequency;
  if (record.variation !== undefined) copy.variation = record.variation;
  if (record.elevation !== undefined) copy.elevation = record.elevation;
  if ('procedure' in record && record.procedure !== undefined) {
    copy.procedure = record.procedure;
    if (record.role !== undefined) copy.role = record.role;
    if (record.missed) copy.missed = true;
  }
  return { ...copy, ...copyShapes(record as WaypointShapes) };
}

/** A copy of the waypoint and nothing else: what it is by itself, in any plan. */
function bare(waypoint: WaypointRecord | PlanWaypoint): PlanWaypoint {
  const { procedure: _procedure, role: _role, missed: _missed, arc: _arc, courseTrue: _course, turnOnto: _onto, procedureTurn: _turn, overfly: _overfly, hold: _hold, ...rest } = planWaypoint(waypoint);
  return rest;
}

/**
 * A copy of the waypoint as it is when it belongs to no procedure. What came with the procedure goes with it: the
 * arc that led there, the turn that began there, the hold that was flown there. A hold of the pilot's own stays.
 */
function plain(waypoint: WaypointRecord | PlanWaypoint): PlanWaypoint {
  const hold = 'hold' in waypoint ? waypoint.hold : undefined;
  return hold?.pilot ? { ...bare(waypoint), hold: copyHold(hold) } : bare(waypoint);
}

/** The same for a waypoint that stays where it is in its plan: a discontinuity that follows it stays too. */
function unmarked(row: PlanWaypoint): PlanWaypoint {
  const copy = plain(row);
  if (row.fence) copy.fence = true;
  return copy;
}

/** A waypoint of a stored plan: those have no discontinuities. */
function unfenced(row: PlanWaypoint): PlanWaypoint {
  if (!row.fence) return row;
  const { fence: _fence, ...rest } = row;
  return rest;
}

/** Where the plan proper begins: behind the last discontinuity that has a waypoint after it. */
export function planStart(waypoints: readonly PlanWaypoint[]): number {
  for (let index = waypoints.length - 2; index >= 0; index--) if (waypoints[index]?.fence) return index + 1;
  return 0;
}

function copyRecord(record: ProcedureRecord): ProcedureRecord {
  return { airport: record.airport, ident: record.ident, name: record.name, transition: record.transition, runway: record.runway };
}

/** True for the airport itself and for a runway of it. */
function isAt(waypoint: PlanWaypoint | undefined, airport: string): boolean {
  if (waypoint === undefined) return false;
  return (waypoint.kind === 'airport' && waypoint.ident === airport) || (waypoint.kind === 'runway' && waypoint.airport === airport);
}

export function isPlanNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= STORED_PLAN_COUNT;
}

function origin(waypoints: readonly PlanWaypoint[]): string {
  return waypoints[0]?.ident ?? '';
}

/**
 * A plan's waypoints and its procedure records, made to agree: a record stays only
 * if the plan has one unbroken run of waypoints that are marked as its own, and a
 * mark stays only if there is a record for it. What says something about an
 * approach's waypoint stays only on one.
 */
function consistent(waypoints: PlanWaypoint[], procedures: PlanProcedures): { waypoints: PlanWaypoint[]; procedures: PlanProcedures } {
  const kept: PlanProcedures = {};
  for (const kind of PLAN_PROCEDURES) {
    const record = procedures[kind];
    const marked = waypoints.flatMap((waypoint, index) => (waypoint.procedure === kind ? [index] : []));
    const first = marked[0];
    const last = marked.at(-1);
    const whole = first !== undefined && last !== undefined && last - first + 1 === marked.length;
    if (record !== undefined && whole) kept[kind] = copyRecord(record);
  }
  const fitting = waypoints.map((waypoint) => {
    if (waypoint.procedure === undefined || kept[waypoint.procedure] === undefined) return unmarked(waypoint);
    if (waypoint.procedure === 'approach') return waypoint;
    const { role: _role, missed: _missed, ...rest } = waypoint;
    return rest;
  });
  return { waypoints: fitting, procedures: kept };
}

/** How a procedure was taken into a plan, or why it was not. */
export type ProcedureOutcome = 'done' | 'no-room' | 'star-runway';

export class FlightPlans {
  /** Only plans that have a waypoint are in here. */
  private readonly stored = new Map<number, PlanWaypoint[]>();
  private active: PlanWaypoint[] = [];
  /** The departure, arrival and approach of each plan that has any. */
  private readonly records = new Map<PlanId, PlanProcedures>();
  private readonly listeners = new Set<() => void>();
  private readonly activeListeners = new Set<() => void>();

  /**
   * `stored` is what was kept from the last time the unit ran, and `procedures` the records
   * that go with those plans. Both have been checked by whoever read them; a record whose
   * waypoints are not in its plan as one run is dropped here all the same.
   */
  constructor(stored: ReadonlyMap<number, readonly PlanWaypoint[]> = new Map(), procedures: ReadonlyMap<number, PlanProcedures> = new Map()) {
    for (const [number, waypoints] of stored) {
      if (waypoints.length === 0) continue;
      const fitting = consistent(waypoints.map(planWaypoint), procedures.get(number) ?? {});
      this.stored.set(number, fitting.waypoints);
      if (Object.keys(fitting.procedures).length > 0) this.records.set(number, fitting.procedures);
    }
  }

  // ------------------------------------------------------------------ reading

  /** The waypoints of a plan, in order. None for a stored plan that is not there. */
  waypoints(id: PlanId): readonly PlanWaypoint[] {
    return id === 'active' ? this.active : (this.stored.get(id) ?? []);
  }

  /** How many waypoints the plan can hold. */
  capacity(id: PlanId): number {
    return id === 'active' ? ACTIVE_PLAN_CAPACITY : STORED_PLAN_CAPACITY;
  }

  /** The departure, arrival and approach that a plan holds. */
  procedures(id: PlanId): PlanProcedures {
    const records: PlanProcedures = {};
    const own = this.records.get(id);
    for (const kind of PLAN_PROCEDURES) {
      const record = own?.[kind];
      if (record !== undefined) records[kind] = copyRecord(record);
    }
    return records;
  }

  /** Every stored plan, by number. */
  storedPlans(): ReadonlyMap<number, readonly PlanWaypoint[]> {
    return this.stored;
  }

  /**
   * Where a plan leads, as the pages name it: the airport of its approach, which has taken
   * that airport's place among the waypoints, or else its last waypoint. Nothing for a plan
   * of one waypoint.
   */
  destination(id: PlanId): string {
    const waypoints = this.waypoints(id);
    if (waypoints.length < 2) return '';
    return this.records.get(id)?.approach?.airport ?? waypoints.at(-1)?.ident ?? '';
  }

  /** The stored plans as FLIGHT PLAN LIST shows them: by origin, then destination, then number. */
  list(): PlanListEntry[] {
    const entries: PlanListEntry[] = [];
    for (const [number, waypoints] of this.stored) entries.push({ number, origin: origin(waypoints), destination: this.destination(number) });
    const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    return entries.sort((a, b) => order(a.origin, b.origin) || order(a.destination, b.destination) || a.number - b.number);
  }

  /** The lowest number with no plan, or null when all 56 are in use. */
  nextFree(): number | null {
    for (let number = 1; number <= STORED_PLAN_COUNT; number++) if (!this.stored.has(number)) return number;
    return null;
  }

  /**
   * The stored plans that lead from the same place to the same place as this one, by
   * number, this one among them. The unit pages through them as one. A plan that is
   * not there has only itself.
   */
  alike(number: number): number[] {
    const own = this.stored.get(number);
    if (!own) return [number];
    const numbers: number[] = [];
    for (const [other, waypoints] of this.stored) {
      if (origin(waypoints) === origin(own) && this.destination(other) === this.destination(number)) numbers.push(other);
    }
    return numbers.sort((a, b) => a - b);
  }

  // ------------------------------------------------------------------ changing

  /**
   * Put a waypoint in front of the one at `index`, or at the end when `index` is the
   * plan's length. Returns false, and changes nothing, when the plan is full or the
   * place is not in the plan. The first waypoint of a free number makes its plan.
   * A waypoint put into the middle of a procedure ends that procedure: its waypoints
   * are no longer together, and `put` keeps no record of one that is in pieces.
   */
  insert(id: PlanId, index: number, waypoint: PlanWaypoint): boolean {
    if (id !== 'active' && !isPlanNumber(id)) return false;
    const plan = this.waypoints(id);
    if (!Number.isInteger(index) || index < 0 || index > plan.length || plan.length >= this.capacity(id)) return false;
    const next = [...plan.slice(0, index), plain(waypoint), ...plan.slice(index)];
    this.put(id, next, this.procedures(id));
    return true;
  }

  /**
   * Take the waypoint at `index` out. Returns false when there is none. A stored plan that
   * loses its last one is gone. A waypoint taken out of a procedure ends that procedure.
   */
  remove(id: PlanId, index: number): boolean {
    const plan = this.waypoints(id);
    const gone = plan[index];
    if (!Number.isInteger(index) || gone === undefined) return false;
    const before = plan.slice(0, index);
    // A discontinuity behind the waypoint that goes is then behind the one in front of it.
    const last = before.at(-1);
    if (gone.fence && last !== undefined) before[before.length - 1] = { ...last, fence: true };
    this.put(id, [...before, ...plan.slice(index + 1)], this.without(id, gone.procedure === undefined ? [] : [gone.procedure]));
    return true;
  }

  /**
   * Take `remove` waypoints out from `index` on and put `waypoints` in their place, as
   * one change: all of it or none of it. This is how a stretch of an airway goes into
   * a plan. Returns false, and changes nothing, when the place is not in the plan or
   * the plan would then hold more than it can. A procedure that loses a waypoint by
   * it, or gets one put into its middle, is ended.
   */
  splice(id: PlanId, index: number, remove: number, waypoints: readonly PlanWaypoint[]): boolean {
    if (id !== 'active' && !isPlanNumber(id)) return false;
    const plan = this.waypoints(id);
    if (!Number.isInteger(index) || index < 0 || index > plan.length) return false;
    if (!Number.isInteger(remove) || remove < 0 || index + remove > plan.length) return false;
    if (plan.length - remove + waypoints.length > this.capacity(id)) return false;
    if (remove === 0 && waypoints.length === 0) return true;
    // What loses a waypoint is ended here. What gets one put into its middle is in pieces, and is ended by `put`.
    const taken = plan.slice(index, index + remove);
    const broken = taken.flatMap((gone) => (gone.procedure === undefined ? [] : [gone.procedure]));
    const front = [...plan.slice(0, index), ...waypoints.map(plain)];
    // A discontinuity behind a waypoint that is taken out is then behind what stands in its place.
    const last = front.at(-1);
    if (last !== undefined && taken.some((gone) => gone.fence)) front[front.length - 1] = { ...last, fence: true };
    this.put(id, [...front, ...plan.slice(index + remove)], this.without(id, broken));
    return true;
  }

  /**
   * Put a whole plan in the place of what `id` holds, as one change: its waypoints, with what
   * each is marked as, and what it remembers of its procedures. This is how a plan that was read
   * from a file of another program comes in. Returns false, and changes nothing, where there is
   * no such plan to fill, no waypoint to put in it, or more waypoints than it can hold.
   */
  replace(id: PlanId, waypoints: readonly PlanWaypoint[], procedures: PlanProcedures = {}): boolean {
    if (id !== 'active' && !isPlanNumber(id)) return false;
    if (waypoints.length === 0 || waypoints.length > this.capacity(id)) return false;
    this.put(id, waypoints.map(planWaypoint), procedures);
    return true;
  }

  /** Take every waypoint out. For a stored plan that frees its number. */
  erase(id: PlanId): void {
    if (this.waypoints(id).length > 0) this.put(id, [], {});
  }

  /**
   * Put a waypoint at the front of the active plan, with a discontinuity behind it: the waypoint
   * that the pilot flies to and that the plan did not have. With `inPlaceOfFirst` it takes the
   * place of the plan's first waypoint, which is how one such waypoint gives way to the next.
   * Returns false, and changes nothing, when the plan is full.
   */
  putAhead(waypoint: PlanWaypoint, inPlaceOfFirst: boolean = false): boolean {
    const rest = this.active.slice(inPlaceOfFirst ? 1 : 0);
    if (rest.length >= ACTIVE_PLAN_CAPACITY) return false;
    const first = inPlaceOfFirst ? this.active[0] : undefined;
    this.put('active', [{ ...plain(waypoint), fence: true }, ...rest], this.without('active', first?.procedure === undefined ? [] : [first.procedure]));
    return true;
  }

  /**
   * Make a stored plan the active one, in its own order or reversed. It is copied:
   * the stored plan stays as it is. Whatever the active plan held is replaced.
   * Returns false when there is no such stored plan. A plan that is flown the other
   * way round keeps its waypoints and none of its procedures: a departure flown
   * backwards is no arrival.
   */
  select(number: number, inverted: boolean = false): boolean {
    const plan = this.stored.get(number);
    if (!plan) return false;
    // A hold is on the course the plan comes in on: the other way round there is none.
    if (inverted) this.put('active', plan.map(bare).reverse(), {});
    else this.put('active', plan.map(planWaypoint), this.procedures(number));
    return true;
  }

  /** The unit has been switched on: the active plan of the time before is gone. */
  powerUp(): void {
    this.active = [];
    this.records.delete('active');
  }

  /**
   * Take a departure, an arrival or an approach into a plan. `waypoints` are the
   * procedure's own, in the order they are flown. What the plan has of that kind
   * already gives way to it.
   *
   *   - A departure goes to the start of the plan. One that begins at a runway takes
   *     the place of the airport, or of the runway, that the plan began with.
   *   - An arrival goes in front of the approach, or else in front of the airport the
   *     plan ends at, or else to the end.
   *   - An approach goes to the end, in the place of the airport or the runway that
   *     the plan ended at.
   *
   * An arrival and an approach are for one airport: one at another airport takes the
   * other with it. A runway chosen for the arrival that is not the approach's takes
   * the approach with it. An approach to another runway than the one the arrival is
   * for is refused (`star-runway`): the runway is changed on the arrival first.
   * `no-room` when the plan cannot hold it. A refusal changes nothing.
   */
  setProcedure(id: PlanId, kind: PlanProcedure, record: ProcedureRecord, waypoints: readonly PlanWaypoint[]): ProcedureOutcome {
    if ((id !== 'active' && !isPlanNumber(id)) || waypoints.length === 0) return 'no-room';
    const records = this.procedures(id);
    const giving = new Set<PlanProcedure>([kind]);
    if (kind !== 'sid') {
      const other = kind === 'star' ? 'approach' : 'star';
      const there = records[other];
      if (there !== undefined && there.airport !== record.airport) giving.add(other);
      else if (there !== undefined && there.runway !== null && record.runway !== null && there.runway !== record.runway) {
        if (kind === 'approach') return 'star-runway';
        giving.add(other);
      }
    }
    const plan = this.waypoints(id).filter((waypoint) => waypoint.procedure === undefined || !giving.has(waypoint.procedure));
    const own = waypoints.map((waypoint): PlanWaypoint => {
      const marked: PlanWaypoint = { ...plain(waypoint), ...copyShapes(waypoint), procedure: kind };
      if (kind === 'approach' && waypoint.role !== undefined) marked.role = waypoint.role;
      if (kind === 'approach' && waypoint.missed) marked.missed = true;
      return marked;
    });

    let at = plan.length;
    let replaced = 0;
    // The plan proper begins behind a discontinuity, and a waypoint that one follows is not where the plan ends.
    const start = planStart(plan);
    const first = plan[start];
    const last = plan.at(-1);
    const ends = last !== undefined && last.procedure === undefined && !last.fence && isAt(last, record.airport);
    if (kind === 'sid') {
      at = start;
      if (first !== undefined && first.procedure === undefined && !first.fence && isAt(first, record.airport)) {
        if (own[0]?.kind === 'runway') replaced = 1;
        else at = start + 1;
      }
    } else if (kind === 'star') {
      const approach = plan.findIndex((waypoint) => waypoint.procedure === 'approach');
      if (approach >= 0) at = approach;
      else if (ends) at = plan.length - 1;
    } else if (ends) {
      at = plan.length - 1;
      replaced = 1;
    }

    const next = [...plan.slice(0, at), ...own, ...plan.slice(at + replaced)];
    if (next.length > this.capacity(id)) return 'no-room';
    // The record of what gave way goes with its waypoints: `put` keeps none that has no waypoint in the plan.
    records[kind] = copyRecord(record);
    this.put(id, next, records);
    return 'done';
  }

  /**
   * Take a departure, an arrival or an approach out of a plan: its waypoints and its record.
   * Returns false when the plan has none. The runway a departure began at stays, as a plain
   * waypoint: it took the airport's place, and the plan still begins there.
   */
  eraseProcedure(id: PlanId, kind: PlanProcedure): boolean {
    const records = this.procedures(id);
    if (records[kind] === undefined) return false;
    delete records[kind];
    const plan = this.waypoints(id);
    const begins = kind === 'sid' ? plan.findIndex((waypoint) => waypoint.procedure === 'sid') : -1;
    const keeps = begins >= 0 && plan[begins]?.kind === 'runway' ? begins : -1;
    this.put(id, plan.flatMap((waypoint, index) => (index === keeps ? [unmarked(waypoint)] : waypoint.procedure === kind ? [] : [waypoint])), records);
    return true;
  }

  /**
   * End a departure, an arrival or an approach and leave its waypoints where they are, as plain
   * ones: the record is gone, and with it what the waypoints were to the procedure. This is what
   * a direct-to to the missed approach point does to the approach. Returns false when the plan
   * has none.
   */
  cancelProcedure(id: PlanId, kind: PlanProcedure): boolean {
    const records = this.procedures(id);
    if (records[kind] === undefined) return false;
    delete records[kind];
    this.put(id, [...this.waypoints(id)], records);
    return true;
  }

  /**
   * Program a holding pattern at the waypoint at `index`, change the one that is there, or take it away (null). The
   * plan stays as it is otherwise: a procedure is not ended by a hold at one of its waypoints. Returns false, and
   * changes nothing, for a place that is not in the plan.
   */
  setHold(id: PlanId, index: number, hold: HoldingPattern | null): boolean {
    const plan = this.waypoints(id);
    const waypoint = plan[index];
    if (!Number.isInteger(index) || waypoint === undefined) return false;
    const { hold: _hold, ...rest } = waypoint;
    const changed: PlanWaypoint = hold === null ? rest : { ...rest, hold: copyHold(hold) };
    this.put(id, plan.map((other, at) => (at === index ? changed : other)), this.procedures(id));
    return true;
  }

  /** The plan's records without those of the procedures that a change has ended. */
  private without(id: PlanId, ended: readonly PlanProcedure[]): PlanProcedures {
    const records = this.procedures(id);
    for (const kind of ended) delete records[kind];
    return records;
  }

  /**
   * The one place where a plan is changed. What is put is made to agree first (`consistent`): a procedure
   * whose waypoints are gone or in pieces has no record any more, and waypoints of one that has no record
   * are plain ones.
   */
  private put(id: PlanId, waypoints: PlanWaypoint[], procedures: PlanProcedures): void {
    const fitting = consistent(waypoints, waypoints.length > 0 ? procedures : {});
    if (Object.keys(fitting.procedures).length > 0) this.records.set(id, fitting.procedures);
    else this.records.delete(id);
    if (id === 'active') {
      this.active = fitting.waypoints;
      this.activeChanged();
      return;
    }
    if (fitting.waypoints.length > 0) this.stored.set(id, fitting.waypoints.map(unfenced));
    else this.stored.delete(id);
    this.storedChanged();
  }

  // ----------------------------------------------------------- pilot waypoints

  /**
   * The pilot's own waypoints that stored plans use, with where each is. These are
   * the ones that outlast a power-off: a pilot waypoint is kept only for as long as
   * a stored plan has it.
   */
  pilotWaypoints(): Map<string, Position> {
    const found = new Map<string, Position>();
    for (const number of [...this.stored.keys()].sort((a, b) => a - b)) {
      for (const waypoint of this.stored.get(number) ?? []) {
        if (waypoint.kind === 'pilot' && !found.has(waypoint.ident)) found.set(waypoint.ident, { ...waypoint.position });
      }
    }
    return found;
  }

  /** The pilot has given one of their waypoints another position: every plan that has it follows. */
  movePilotWaypoint(ident: string, position: Position): void {
    const moved = (plan: PlanWaypoint[]): boolean => {
      let changed = false;
      for (const waypoint of plan) {
        if (waypoint.kind !== 'pilot' || waypoint.ident !== ident) continue;
        if (waypoint.position.lat === position.lat && waypoint.position.lon === position.lon) continue;
        waypoint.position = { lat: position.lat, lon: position.lon };
        changed = true;
      }
      return changed;
    };
    if (moved(this.active)) this.activeChanged();
    let storedMoved = false;
    for (const plan of this.stored.values()) if (moved(plan)) storedMoved = true;
    if (storedMoved) this.storedChanged();
  }

  // ------------------------------------------------------------------- keeping

  /** Be told whenever a stored plan has changed, so that it can be kept. Returns the way to stop being told. */
  onStoredChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private storedChanged(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Keeping a plan is the listener's business. A fault there must not undo the change on the unit.
      }
    }
  }

  /**
   * Be told, at once, whenever the active plan has changed: its waypoints, or where one of them is.
   * The listener may change the active plan itself, and is then told again. Returns the way to stop being told.
   */
  onActiveChange(listener: () => void): () => void {
    this.activeListeners.add(listener);
    return () => this.activeListeners.delete(listener);
  }

  private activeChanged(): void {
    for (const listener of [...this.activeListeners]) listener();
  }
}
