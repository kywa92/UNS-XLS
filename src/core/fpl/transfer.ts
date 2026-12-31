/**
 * Between a flight plan as a file of another program gives it (portable.ts)
 * and a flight plan of the unit (plans.ts), in both directions.
 *
 * A plan of the unit is waypoints that the unit knows: each is the record the
 * pilot would have confirmed on its page. So a plan that comes in is made of
 * the unit's own navigation data wherever that has the place the file names:
 *
 *   - A waypoint is the data's record of that name at that place (within a
 *     mile; an airport within five, because programs differ in which point of
 *     an airport they call the airport). What the data does not have there is
 *     kept as the file gives it: name, kind and position.
 *   - A place the file gives by position alone is a waypoint of the pilot's
 *     own. It keeps its name where that is a name the unit can have and no
 *     other place has it, and is given one where not (`WPT001`).
 *   - A file of MSFS 2024 may name a place without saying where it is. It is
 *     then looked up, and of several of one name the ones are taken that make
 *     the plan shortest.
 *   - Where a file names the airway that leads to a waypoint and does not list
 *     what lies on it, those waypoints are put in from the data, as the AIRWAY
 *     page would.
 *   - A departure, an arrival and an approach are named in a file and not
 *     listed. Each is put in from the data by its name, exactly as its page
 *     would on SELECT, where the data has one that answers to what the file
 *     says. Where it has none, the plan comes in without it and says so.
 *
 * A plan is all of this or nothing: what cannot be made whole is refused with
 * the reason, and until it is whole nothing of the unit is touched. The plan
 * is built on the side and handed over (`PlanToPlace`).
 *
 * A plan that goes out is its waypoints as a file lists them, with the two
 * airports at the ends, and the names of its procedures. A procedure that is
 * not where a file can name it (a waypoint has been put in after the
 * approach, say) goes out as the ordinary waypoints it is made of.
 */

import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';
import { airwayLines, alongLine, lineRecords, placeOnLine } from '../navdb/airways.ts';
import { SAME_PLACE_NM } from '../navdb/places.ts';
import type { NavSource, WaypointKind, WaypointRecord } from '../navdb/types.ts';
import { SAME_SPOT_NM } from './legs.ts';
import type { PlanId, PlanProcedure, PlanProcedures, PlanWaypoint, ProcedureRecord } from './plans.ts';
import { ACTIVE_PLAN_CAPACITY, FlightPlans, PILOT_WAYPOINT_CAPACITY, PLAN_PROCEDURES, planWaypoint, STORED_PLAN_CAPACITY } from './plans.ts';
import type { PlacedPlan, PortableApproach, PortableKind, PortablePlan, PortableProcedure, PortableWaypoint, WrittenFormat } from './portable.ts';
import { approachWords, emptyPortablePlan, portableWaypoint, runwayParts } from './portable.ts';
import type { ProcedureOption } from './procedures.ts';
import { arrivalHasTransition, planProcedure, procedureOptions, procedureWaypoints } from './procedures.ts';

/** An airport of one name is one airport when the two places are no further apart than this, in nautical miles. */
export const SAME_AIRPORT_NM = 5;
/** A file that lists more waypoints than this is no flight plan, and is not gone through to find that out. */
export const MOST_LISTED = 1000;

const PORTABLE_KIND: Readonly<Record<WaypointKind, PortableKind>> = { airport: 'airport', vor: 'vor', ndb: 'ndb', fix: 'fix', runway: 'user', marker: 'user', pilot: 'user' };
const WORD: Readonly<Record<PlanProcedure, string>> = { sid: 'departure', star: 'arrival', approach: 'approach' };
const KEY: Readonly<Record<PlanProcedure, string>> = { sid: 'DEPART', star: 'ARRIVE', approach: 'APPROACH' };

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

/** `runway 16L` from `RW16L`. */
function runwayWords(runway: string): string {
  const parts = runwayParts(runway);
  return parts === null ? `runway ${runway}` : `runway ${String(parts.number).padStart(2, '0')}${parts.letter}`;
}

/** Some of a list, as a sentence has room for it. */
function some(names: readonly string[], most: number = 8): string {
  const shown = names.slice(0, most).join(', ');
  return names.length > most ? `${shown} and ${names.length - most} more` : shown;
}

/** Letters and digits, in capitals, six at most: what the unit can call a waypoint. */
function unitIdent(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

function samePlace(a: PlanWaypoint, b: PlanWaypoint): boolean {
  return a.ident === b.ident && distanceNm(a.position, b.position) <= SAME_PLACE_NM;
}

// =================================================================== coming in

/** What the unit is, as far as taking a plan in needs to know. */
export interface ImportSurroundings {
  nav: NavSource;
  /** Where the unit is, or null. Of several places of one name the nearest to here is taken when nothing else says which. */
  position: Position | null;
  /** Where the pilot's own waypoint of this name is, or null if the unit has none. */
  pilotWaypoint(ident: string): Position | null;
  /** How many more waypoints of the pilot's own the unit can hold. */
  pilotRoom: number;
}

/** A plan that is ready to be put into the unit. */
export interface PlanToPlace {
  waypoints: PlanWaypoint[];
  procedures: PlanProcedures;
  /** The pilot's own waypoints that come with the plan and that the unit does not have yet. */
  pilotWaypoints: Map<string, Position>;
  /** What there is to say about how the plan differs from the file, a sentence each. */
  notes: string[];
}

export type FromPortable = { ok: true; plan: PlanToPlace } | { ok: false; reason: string };

/** The data's record of the place a file names and gives a position for, or null if the data has none there. */
function inData(nav: NavSource, point: PortableWaypoint, position: Position): WaypointRecord | null {
  const near = nav.find(point.ident, position).filter((record) => {
    const reach = record.kind === 'airport' && point.kind === 'airport' ? SAME_AIRPORT_NM : SAME_PLACE_NM;
    return distanceNm(record.position, position) <= reach;
  });
  return near.find((record) => PORTABLE_KIND[record.kind] === point.kind) ?? near[0] ?? null;
}

/** The data's records that a name without a position can mean, the likeliest kind and region only. */
function candidatesFor(nav: NavSource, point: PortableWaypoint, near: Position | null): WaypointRecord[] {
  const found = nav.find(point.ident, near).filter((record) => PORTABLE_KIND[record.kind] !== 'user');
  let fitting = found.filter((record) => PORTABLE_KIND[record.kind] === point.kind);
  // What a file calls an intersection the data may know as a beacon, and the other way round. An airport is nothing else.
  if (fitting.length === 0 && point.kind !== 'airport') fitting = found.filter((record) => record.kind !== 'airport');
  const inRegion = point.icaoRegion === null ? [] : fitting.filter((record) => record.icaoRegion === point.icaoRegion);
  return inRegion.length > 0 ? inRegion : fitting;
}

/**
 * Of the places each waypoint can be, the ones that make the way through all of them shortest:
 * for each waypoint, which of its places. A waypoint that can be in one place only has one.
 */
function shortestWay(places: readonly (readonly Position[])[]): number[] {
  let cost = (places[0] ?? []).map(() => 0);
  const came: number[][] = [];
  for (let i = 1; i < places.length; i++) {
    const before = places[i - 1] ?? [];
    const next: number[] = [];
    const from: number[] = [];
    for (const place of places[i] ?? []) {
      let best = Number.POSITIVE_INFINITY;
      let bestFrom = 0;
      before.forEach((previous, b) => {
        const total = (cost[b] ?? 0) + distanceNm(previous, place);
        if (total < best) {
          best = total;
          bestFrom = b;
        }
      });
      next.push(best);
      from.push(bestFrom);
    }
    came.push(from);
    cost = next;
  }
  let at = cost.indexOf(Math.min(...cost));
  const chosen = [at];
  for (let i = came.length - 1; i >= 0; i--) {
    at = came[i]?.[at] ?? 0;
    chosen.unshift(at);
  }
  return chosen;
}

/** Why none of an airport's choices is the one a file names, or the one that is. */
type Match = { option: ProcedureOption } | { why: string };

/**
 * What the waypoints that a file lists with a procedure say of its transition, for a file that does not name
 * one (MSFS 2020 never does): `flown` is true of the choice whose own waypoints are the listed ones, and
 * `open` is the listed waypoint at the procedure's open end, where a departure ends and an arrival or an
 * approach begins. A transition is as a rule named for that waypoint.
 */
interface Listing {
  flown(option: ProcedureOption): boolean;
  open: string | null;
}

/** Among choices that are the right procedure for the right runway: the one with the transition the file names. */
function byTransition(options: readonly ProcedureOption[], transition: string | null, listing: Listing): Match {
  let left: readonly ProcedureOption[];
  if (transition !== null) {
    left = options.filter((option) => option.transition === transition);
    if (left.length === 0) return { why: `has no transition ${transition} in the unit's navigation data` };
  } else {
    // A file that names no transition means the procedure as it is without one. Where the unit has it with
    // one transition only (an arrival with one way in is offered under the waypoint it begins at), that one
    // is meant. Where there is a choice, the waypoints that the file lists say which: best of all by being
    // the very waypoints of one choice, and failing that by the name of the one at the open end.
    const flown = options.filter((option) => listing.flown(option));
    const named = options.filter((option) => option.transition !== null && option.transition === listing.open);
    left = flown.length > 0 ? flown : named.length > 0 ? named : options;
    const ways = unique(left.map((option) => option.transition ?? ''));
    if (ways.length > 1) return { why: `has ${ways.length} transitions in the unit's navigation data (${some(ways, 6)}), and the file names none` };
  }
  const first = left[0];
  if (first === undefined || unique(left.map((option) => option.runway)).length > 1) return { why: 'is for more than one runway, and the file names none' };
  return { option: first };
}

function matchNamed(options: readonly ProcedureOption[], wanted: PortableProcedure, listing: Listing, airport: string): Match {
  const named = options.filter((option) => option.ident === wanted.name);
  if (named.length === 0) return { why: `is not in the unit's navigation data for ${airport}` };
  const runway = wanted.runway;
  // A procedure that all runways share is the same from whichever runway.
  const onRunway = runway === null ? named : named.filter((option) => option.runway === runway || option.runway === null);
  if (runway !== null && onRunway.length === 0) return { why: `is not for ${runwayWords(runway)} in the unit's navigation data` };
  return byTransition(onRunway, wanted.transition, listing);
}

function matchApproach(options: readonly ProcedureOption[], wanted: PortableApproach, listing: Listing, airport: string): Match {
  const none: Match = { why: `is not among the approaches the unit has for ${airport}` };
  let named: readonly ProcedureOption[];
  if (wanted.ident !== null) {
    // X-Plane names an approach as the data does. The hyphen is written by some and left out by others.
    const bare = (name: string): string => name.replace(/-/g, '');
    const ident = bare(wanted.ident);
    named = options.filter((option) => bare(option.ident) === ident);
  } else {
    const alike = options.filter((option) => {
      const words = approachWords(option.ident);
      return words !== null && words.type === wanted.type && words.runway === wanted.runway;
    });
    const lettered = alike.filter((option) => (approachWords(option.ident)?.suffix ?? null) === wanted.suffix);
    // A file that gives no letter means the one approach of that kind to that runway, whatever its letter.
    named = lettered.length > 0 || wanted.suffix !== null ? lettered : alike;
    const idents = unique(named.map((option) => option.ident));
    if (idents.length > 1) return { why: `is one of ${idents.length} in the unit's navigation data (${some(idents, 4)}), and the file does not say which` };
  }
  return named.length === 0 ? none : byTransition(named, wanted.transition, listing);
}

/** What the file calls an approach, for a sentence. */
function approachLabel(approach: PortableApproach): string {
  if (approach.ident !== null) return approach.ident;
  const letter = approach.suffix === null ? '' : ` ${approach.suffix}`;
  return `${approach.type ?? ''}${letter}${approach.runway === null ? '' : ` ${runwayWords(approach.runway)}`}`;
}

interface Entry {
  point: PortableWaypoint;
  /** The waypoint as the plan will hold it. Null until it is settled. */
  waypoint: PlanWaypoint | null;
  /** The records to choose among, for a waypoint the file gives no place for. */
  candidates: WaypointRecord[];
  /** For a place of the pilot's own: where it is. Its name is settled last of all. */
  own: Position | null;
}

/**
 * The plan of a file as a plan of the unit, built on the side: nothing of the unit is changed.
 * `target` says which kind of plan it is to be, and so how many waypoints it may have.
 */
export function planFromPortable(portable: PortablePlan, around: ImportSurroundings, target: 'stored' | 'active'): FromPortable {
  const refuse = (reason: string): FromPortable => ({ ok: false, reason });
  const { nav } = around;
  const notes: string[] = [];
  const points = portable.waypoints;
  if (points.length === 0) return refuse('The file lists no waypoints.');
  if (points.length > MOST_LISTED) return refuse(`The file lists ${points.length} waypoints, which is more than any flight plan has.`);

  // ---------------------------------------------------------------- waypoints
  const entries: Entry[] = [];
  const missing: string[] = [];
  const asGiven: string[] = [];
  for (const point of points) {
    const entry: Entry = { point, waypoint: null, candidates: [], own: null };
    entries.push(entry);
    const position = point.position;
    if (position === null) {
      entry.candidates = candidatesFor(nav, point, around.position);
      if (entry.candidates.length === 0 && !missing.includes(point.ident)) missing.push(point.ident);
      continue;
    }
    const record = inData(nav, point, position);
    if (record !== null) {
      entry.waypoint = planWaypoint(record);
    } else if (point.kind === 'user' || unitIdent(point.ident) !== point.ident) {
      // A place of the pilot's own, and with it whatever has a name the unit could not show.
      entry.own = { lat: position.lat, lon: position.lon };
    } else {
      const waypoint: PlanWaypoint = { ident: point.ident, kind: point.kind, position: { lat: position.lat, lon: position.lon } };
      if (point.icaoRegion !== null) waypoint.icaoRegion = point.icaoRegion;
      if (point.kind === 'airport' && point.elevationFt !== null) waypoint.elevation = point.elevationFt;
      entry.waypoint = waypoint;
      if (!asGiven.includes(point.ident)) asGiven.push(point.ident);
    }
  }
  if (missing.length > 0) {
    const they = missing.length === 1 ? ['is', 'it is'] : ['are', 'they are'];
    return refuse(`${some(missing)} ${they[0]} not in the unit's navigation data, and the file does not say where ${they[1]}.`);
  }

  // Of several places of one name, those that make the plan shortest. A waypoint that is settled is in one place.
  const places = entries.map((entry) => {
    const settled = entry.waypoint?.position ?? entry.own;
    return settled === null ? entry.candidates.map((record) => record.position) : [settled];
  });
  shortestWay(places).forEach((chosen, index) => {
    const entry = entries[index];
    const record = entry?.candidates[chosen];
    if (entry !== undefined && record !== undefined) entry.waypoint = planWaypoint(record);
  });

  // The names of the pilot's own places.
  const fresh = new Map<string, Position>();
  const renamed: string[] = [];
  for (const entry of entries) {
    const position = entry.own;
    if (position === null) continue;
    // A name that begins with a letter is a name. What begins with a sign or a digit is a position written out.
    const stem = /^[A-Z]/i.test(entry.point.ident) ? unitIdent(entry.point.ident) : '';
    let given: string | null = null;
    let place = position;
    for (let count = 0; count <= PILOT_WAYPOINT_CAPACITY && given === null; count++) {
      const name = count === 0 ? stem : stem === '' ? `WPT${String(count).padStart(3, '0')}` : `${stem.slice(0, 6 - String(count).length)}${count}`;
      if (name === '') continue;
      const there = fresh.get(name) ?? around.pilotWaypoint(name);
      if (there !== null && there !== undefined) {
        // The pilot has a waypoint of that name. If it is this place, it is this waypoint.
        if (distanceNm(there, position) > SAME_SPOT_NM) continue;
        place = { lat: there.lat, lon: there.lon };
        given = name;
      } else if (nav.find(name, null).length === 0) {
        fresh.set(name, position);
        given = name;
      }
    }
    if (given === null) return refuse('The unit could not name the places of the pilot\'s own that the file has.');
    entry.waypoint = { ident: given, kind: 'pilot', position: place };
    if (given !== entry.point.ident && !renamed.some((text) => text.startsWith(`${given} `))) renamed.push(`${given} (in the file: ${entry.point.ident.slice(0, 24)})`);
  }
  if (fresh.size > around.pilotRoom) {
    return refuse(`The file has ${fresh.size} places of the pilot's own that are new to the unit, and the unit has room for ${around.pilotRoom} more.`);
  }

  // ------------------------------------------------------------------ airways
  interface Listed {
    waypoint: PlanWaypoint;
    listedWith: PortableWaypoint['listedWith'];
  }
  const sequence: Listed[] = [];
  const noSuchAirway: string[] = [];
  const procedureNames = [portable.sid?.name, portable.star?.name, portable.approach?.ident];
  for (const entry of entries) {
    const waypoint = entry.waypoint;
    if (waypoint === null) continue;
    // The airway of the first waypoint leads to it from nowhere.
    const before = sequence.at(-1);
    const airway = entry.point.airway;
    if (airway !== null && before !== undefined && before.listedWith === null && entry.point.listedWith === null && !procedureNames.includes(airway)) {
      const segments = nav.airway(airway);
      if (segments.length === 0) {
        if (!noSuchAirway.includes(airway)) noSuchAirway.push(airway);
      } else {
        let between: PlanWaypoint[] | null = null;
        for (const line of airwayLines(segments)) {
          const from = placeOnLine(line, before.waypoint.ident, before.waypoint.position);
          const to = placeOnLine(line, waypoint.ident, waypoint.position);
          if (from < 0 || to < 0) continue;
          const records = lineRecords(nav, line);
          if (records !== null) between = alongLine(records, from, to).slice(1, -1).map(planWaypoint);
          break;
        }
        if (between === null) notes.push(`Airway ${airway} does not join ${before.waypoint.ident} and ${waypoint.ident} in the unit's navigation data: the two are joined directly.`);
        else if (between.length > 0) {
          notes.push(`Airway ${airway} from ${before.waypoint.ident} to ${waypoint.ident}: ${between.length === 1 ? 'the waypoint' : `the ${between.length} waypoints`} between them ${between.length === 1 ? 'was' : 'were'} put in.`);
          for (const added of between) sequence.push({ waypoint: added, listedWith: null });
        }
      }
    }
    sequence.push({ waypoint, listedWith: entry.point.listedWith });
  }
  if (noSuchAirway.length > 0) {
    notes.push(`The unit's navigation data has no airway ${some(noSuchAirway, 6)}: the waypoints that the file lists on ${noSuchAirway.length === 1 ? 'it' : 'them'} are joined directly.`);
  }

  // --------------------------------------------------------------- procedures
  interface Taken {
    kind: PlanProcedure;
    record: ProcedureRecord;
    waypoints: PlanWaypoint[];
    label: string;
  }
  const taken: Taken[] = [];
  const listedWith = (kind: PlanProcedure): PlanWaypoint[] => sequence.filter((listed) => listed.listedWith === kind).map((listed) => listed.waypoint);
  const leftOut = (kind: PlanProcedure, label: string, why: string): void => {
    const kept = listedWith(kind).length > 0 ? ' Its waypoints are in the plan as the file lists them.' : '';
    notes.push(`The ${WORD[kind]} ${label} ${why}. It was left out: choose one on the unit with ${KEY[kind]}.${kept}`);
  };
  const take = (kind: PlanProcedure, airport: string | null, label: string, find: (options: readonly ProcedureOption[], listing: Listing, airport: string) => Match): void => {
    if (airport === null) return leftOut(kind, label, `is named in the file, and the plan does not ${kind === 'sid' ? 'begin' : 'end'} at an airport`);
    const listed = listedWith(kind);
    const listing: Listing = {
      // A file lists neither the runway nor what lies beyond the missed-approach fence.
      flown: (option) => {
        const own = procedureWaypoints(nav, airport, option)?.filter((waypoint) => waypoint.kind !== 'runway' && waypoint.missed !== true) ?? [];
        return listed.length > 0 && own.length === listed.length && own.every((waypoint, index) => samePlace(waypoint, listed[index] as PlanWaypoint));
      },
      open: (kind === 'sid' ? listed.at(-1) : listed[0])?.ident ?? null,
    };
    const match = find(procedureOptions(nav, airport, kind), listing, airport);
    if ('why' in match) return leftOut(kind, label, match.why);
    const own = procedureWaypoints(nav, airport, match.option);
    if (own === null) return leftOut(kind, label, 'names a place that the unit\'s navigation data does not have');
    const whole = planProcedure(nav, airport, match.option, own);
    if (whole.waypoints.length === 0) return leftOut(kind, label, 'has no waypoint in the unit\'s navigation data');
    taken.push({ kind, ...whole, label });
  };
  const { sid, star, approach } = portable;
  if (sid !== null) take('sid', portable.departure, sid.name, (options, listing, airport) => matchNamed(options, sid, listing, airport));
  if (star !== null) take('star', portable.destination, star.name, (options, listing, airport) => matchNamed(options, star, listing, airport));
  if (approach !== null) take('approach', portable.destination, approachLabel(approach), (options, listing, airport) => matchApproach(options, approach, listing, airport));
  if (portable.departureRunway !== null) notes.push(`The file names ${runwayWords(portable.departureRunway)} for the departure, and no departure procedure. The plan begins at the airport.`);
  if (portable.destinationRunway !== null) notes.push(`The file names ${runwayWords(portable.destinationRunway)} for the landing, and no arrival or approach. The plan ends at the airport.`);

  // --------------------------------------------------------------------- plan
  const capacity = target === 'active' ? ACTIVE_PLAN_CAPACITY : STORED_PLAN_CAPACITY;
  const holder = target === 'active' ? 'the active flight plan' : 'a stored flight plan';
  const other = target === 'active' ? '' : ` The active flight plan holds ${ACTIVE_PLAN_CAPACITY}.`;
  const id: PlanId = target === 'active' ? 'active' : 1;
  const draft = new FlightPlans();
  // An approach to another runway than the arrival's is not taken. The plan is then built again without it,
  // so that what the file lists with that approach stays in the plan.
  for (;;) {
    const kinds = new Set(taken.map((procedure) => procedure.kind));
    const base = sequence.filter((listed) => listed.listedWith === null || !kinds.has(listed.listedWith)).map((listed) => listed.waypoint);
    if (base.length === 0) return refuse('The file lists no waypoint apart from those of its procedures.');
    if (!draft.replace(id, base)) return refuse(`The plan has ${base.length} waypoints, and ${holder} holds ${capacity}.${other}`);
    let refused: Taken | null = null;
    for (const procedure of taken) {
      const outcome = draft.setProcedure(id, procedure.kind, procedure.record, procedure.waypoints);
      if (outcome === 'no-room') return refuse(`With its ${WORD[procedure.kind]} the plan has more waypoints than ${holder} holds (${capacity}).${other}`);
      if (outcome === 'star-runway') refused = procedure;
    }
    if (refused === null) break;
    taken.splice(taken.indexOf(refused), 1);
    leftOut(refused.kind, refused.label, 'is to another runway than the arrival is for');
  }
  for (const procedure of taken) {
    const { record } = procedure;
    const from = record.runway === null ? '' : ` ${procedure.kind === 'sid' ? 'from' : 'to'} ${runwayWords(record.runway)}`;
    const by = record.transition === null ? '' : ` by way of ${record.transition}`;
    notes.push(`The ${WORD[procedure.kind]} ${procedure.kind === 'approach' ? `${record.name}${from}` : `${record.ident}${from}`}${by} was put in from the unit's navigation data.`);
  }

  // A file often lists the waypoint at which a procedure meets the rest of the plan, and the procedure has it too: it is in the plan once.
  for (let index = 0; index + 1 < draft.waypoints(id).length; ) {
    const [here, next] = [draft.waypoints(id)[index], draft.waypoints(id)[index + 1]];
    const seam = here !== undefined && next !== undefined && (here.procedure === undefined) !== (next.procedure === undefined) && samePlace(here, next);
    if (seam) draft.remove(id, here?.procedure === undefined ? index : index + 1);
    else index++;
  }

  if (asGiven.length > 0) notes.unshift(`Not in the unit's navigation data, and kept as the file gives ${asGiven.length === 1 ? 'it' : 'them'}: ${some(asGiven)}.`);
  if (renamed.length > 0) notes.unshift(`${renamed.length === 1 ? 'A place' : 'Places'} of the pilot's own: ${some(renamed)}.`);

  // Names that this plan no longer has after all are not brought along.
  const waypoints = draft.waypoints(id).map(planWaypoint);
  const pilotWaypoints = new Map([...fresh].filter(([name]) => waypoints.some((waypoint) => waypoint.kind === 'pilot' && waypoint.ident === name)));
  return { ok: true, plan: { waypoints, procedures: draft.procedures(id), pilotWaypoints, notes } };
}

// ================================================================== going out

export type ToPortable =
  | { ok: true; plan: PlacedPlan; departureName: string | null; destinationName: string | null; notes: string[] }
  | { ok: false; reason: string };

type Placed = PlacedPlan['waypoints'][number];

/**
 * A plan of the unit as a file can say it. `format` matters in two things: MSFS 2020 has the
 * waypoints of its procedures listed, and MSFS has no word for some approaches.
 */
export function portableFromPlan(plans: FlightPlans, id: PlanId, nav: NavSource, format: WrittenFormat): ToPortable {
  const waypoints = plans.waypoints(id);
  const records = plans.procedures(id);
  const notes: string[] = [];
  if (waypoints.length === 0) return { ok: false, reason: 'The flight plan has no waypoints.' };
  // A file has no discontinuity: what the active plan has on either side of one is written one after another.
  const gaps = waypoints.slice(0, -1).filter((waypoint) => waypoint.fence === true);
  if (gaps.length > 0) notes.push(`The plan has a discontinuity behind ${gaps.map((waypoint) => waypoint.ident).join(' and ')}, and a file has none: its waypoints are written one after another.`);
  // Nor has it a holding pattern. Those of a procedure the simulator has from its own data.
  const holds = waypoints.filter((waypoint) => waypoint.hold?.pilot === true);
  if (holds.length > 0) notes.push(`The plan has a holding pattern of your own at ${holds.map((waypoint) => waypoint.ident).join(' and ')}, and a file has no place for one: it is left out.`);

  /** The data's record of a waypoint of the plan, where the data has it. */
  const known = (waypoint: PlanWaypoint): WaypointRecord | null =>
    nav.find(waypoint.ident, waypoint.position).find((record) => record.kind === waypoint.kind && distanceNm(record.position, waypoint.position) <= SAME_PLACE_NM) ?? null;
  const placed = (waypoint: PlanWaypoint, listedWith: Placed['listedWith'] = null): Placed => {
    // The name of a place that the data does not name is the unit's own: the place is given by where it is, like one of the pilot's.
    const point = portableWaypoint(waypoint.ident, waypoint.unnamed ? 'user' : PORTABLE_KIND[waypoint.kind], { lat: waypoint.position.lat, lon: waypoint.position.lon }) as Placed;
    if (waypoint.kind === 'airport' && waypoint.elevation !== undefined) point.elevationFt = waypoint.elevation;
    // A waypoint that was put into a plan before the unit kept regions gets its region from the data, if that still has it.
    point.icaoRegion = waypoint.icaoRegion ?? (point.kind === 'user' ? null : (known(waypoint)?.icaoRegion ?? null));
    point.listedWith = listedWith;
    return point;
  };
  /** An airport that the plan names and does not have among its waypoints: from the data, or else where the plan is at that end. */
  const airportAt = (ident: string, end: PlanWaypoint): { point: Placed; name: string | null } => {
    const record = nav.find(ident, end.position).find((found) => found.kind === 'airport');
    const point = portableWaypoint(ident, 'airport', record === undefined ? { lat: end.position.lat, lon: end.position.lon } : { lat: record.position.lat, lon: record.position.lon }) as Placed;
    point.elevationFt = record?.elevation ?? end.elevation ?? null;
    point.icaoRegion = record?.icaoRegion ?? null;
    return { point, name: record?.name ?? null };
  };
  const isAirport = (waypoint: PlanWaypoint | undefined, ident: string): boolean => waypoint !== undefined && waypoint.procedure === undefined && waypoint.kind === 'airport' && waypoint.ident === ident;

  // Where each procedure stands in the plan, and whether that is where a file can name it.
  const block = (kind: PlanProcedure): { first: number; last: number } | null => {
    const first = waypoints.findIndex((waypoint) => waypoint.procedure === kind);
    return first < 0 ? null : { first, last: waypoints.findLastIndex((waypoint) => waypoint.procedure === kind) };
  };
  const end = waypoints.length - 1;
  const [sidAt, starAt, approachAt] = [block('sid'), block('star'), block('approach')];
  const { sid, star, approach } = records;
  // A plan remembers a procedure only while its waypoints are in the plan, so each of the three is there with its waypoints or not at all.
  const departs = sid !== undefined && sidAt !== null && (sidAt.first === 0 || (sidAt.first === 1 && isAirport(waypoints[0], sid.airport)));
  const approaches = approach !== undefined && approachAt?.last === end;
  const arrives =
    star !== undefined && starAt !== null && (starAt.last === end || (approaches && starAt.last + 1 === approachAt?.first) || (starAt.last + 1 === end && isAirport(waypoints[end], star.airport)));
  const inPlace: Record<PlanProcedure, boolean> = { sid: departs, star: arrives, approach: approaches };
  for (const kind of PLAN_PROCEDURES) {
    const record = records[kind];
    if (record !== undefined && !inPlace[kind]) {
      notes.push(`The ${WORD[kind]} ${record.ident} is not ${kind === 'sid' ? 'at the beginning' : 'at the end'} of the plan, where a file can name it: its waypoints are written as ordinary waypoints.`);
    }
  }
  // MSFS knows fewer kinds of approach than the unit.
  const words = approach === undefined ? null : approachWords(approach.ident);
  const noWord = inPlace.approach && format !== 'fms' && words === null;
  if (noWord && approach !== undefined) notes.push(`MSFS has no name for the approach ${approach.name}: it is left out of the file.`);

  // The waypoints a file lists.
  const list: Placed[] = [];
  waypoints.forEach((waypoint) => {
    const kind = waypoint.procedure;
    if (kind === undefined) list.push(placed(waypoint));
    else if (!inPlace[kind]) {
      // What lies beyond the missed-approach fence is not on the way.
      if (waypoint.missed !== true) list.push(placed(waypoint));
    } else if (format === 'pln-2020' && waypoint.kind !== 'runway' && !waypoint.unnamed && waypoint.missed !== true && !(kind === 'approach' && noWord)) {
      // MSFS 2020 lists what a procedure is flown through, and that is how its file says which transition it is.
      // A runway is no waypoint to it, and neither is what lies beyond the missed-approach fence or a place without a name.
      list.push(placed(waypoint, kind));
    }
  });
  const first = waypoints[0];
  const last = waypoints[end];
  let departureName: string | null = null;
  let destinationName: string | null = null;
  if (first !== undefined && last !== undefined) {
    if (inPlace.sid && sid !== undefined) {
      if (isAirport(first, sid.airport)) departureName = first.name ?? known(first)?.name ?? null;
      else {
        const airport = airportAt(sid.airport, first);
        list.unshift(airport.point);
        departureName = airport.name;
      }
      // A plan that is its departure and nothing more still ends somewhere.
      if (sidAt?.last === end) list.push(placed(last));
    } else {
      if (first.procedure !== undefined && inPlace[first.procedure]) list.unshift(placed(first));
      if (first.kind === 'airport') departureName = first.name ?? known(first)?.name ?? null;
    }
    const arrivesAt = (inPlace.approach ? approach?.airport : undefined) ?? (inPlace.star ? star?.airport : undefined);
    if (arrivesAt !== undefined) {
      if (isAirport(last, arrivesAt)) destinationName = last.name ?? known(last)?.name ?? null;
      else {
        const airport = airportAt(arrivesAt, last);
        list.push(airport.point);
        destinationName = airport.name;
      }
    } else if (last.kind === 'airport') destinationName = last.name ?? known(last)?.name ?? null;
  }
  if (list.length < 2) return { ok: false, reason: 'The flight plan has one waypoint: a file needs a place to begin at and a place to end at.' };

  const plan: PlacedPlan = { ...emptyPortablePlan(), waypoints: list };
  const [from, to] = [list[0], list.at(-1)];
  if (from?.kind === 'airport' && from.listedWith === null) plan.departure = from.ident;
  if (to?.kind === 'airport' && to.listedWith === null) plan.destination = to.ident;
  if (inPlace.sid && sid !== undefined) plan.sid = { name: sid.ident, transition: sid.transition, runway: sid.runway };
  if (inPlace.star && star !== undefined) {
    // An arrival with one way in is offered by the unit under the waypoint it begins at. That name is the unit's own.
    const transition = star.transition !== null && arrivalHasTransition(nav, star.airport, star.ident, star.transition) ? star.transition : null;
    plan.star = { name: star.ident, transition, runway: star.runway };
  }
  if (inPlace.approach && approach !== undefined && !noWord) {
    plan.approach = { ident: approach.ident, type: words?.type ?? null, suffix: words?.suffix ?? null, runway: approach.runway, transition: approach.transition };
  }
  if (format !== 'fms' && (plan.departure === null || plan.destination === null)) {
    const where = [plan.departure === null ? `begins at ${from?.ident ?? ''}` : '', plan.destination === null ? `ends at ${to?.ident ?? ''}` : ''].filter(Boolean).join(' and ');
    notes.push(`MSFS expects a flight plan to begin and to end at an airport. This one ${where}, and MSFS may not load it.`);
  }
  return { ok: true, plan, departureName, destinationName, notes };
}
