/**
 * Departures, arrivals and approaches: what an airport offers, in the terms the
 * pilot chooses in, and the waypoints of one choice, as a flight plan keeps them.
 *
 * A navigation database gives a procedure as parts, each a list of legs as they
 * are published (navdb/routes.ts): a part for each runway, a part that all share,
 * a part for each way in or out. The unit knows a procedure as three choices
 * (which one, which transition, which runway) and a list of waypoints. This file
 * goes from the one to the other.
 *
 * The unit flies from waypoint to waypoint. So of a procedure's legs only the
 * places they name are taken: a leg that is a heading or a course to an
 * altitude, to an intercept or until told otherwise gives no waypoint, and the
 * pilot flies that part by hand. (In an approach some of them end at a place
 * that can be worked out. It is a waypoint too, and is given a name.)
 * How the aircraft comes to a waypoint is kept with it where that is no straight
 * track (shapes.ts): along an arc, back from a procedure turn, on a course. So are
 * the holding pattern of an approach, and that a waypoint is flown over.
 *
 * Some departures are nothing else: a heading from the runway, and then as the
 * controller says. Such a departure has no waypoints. It can still be chosen
 * where it is flown from one runway, because the plan then begins at that
 * runway and remembers the departure's name.
 */

import { advance, bearingTrue, turnAngle, wrap360 } from '../geo/course.ts';
import type { TurnSide } from '../geo/path.ts';
import { pathState, trackPath, trackTo } from '../geo/path.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';
import { airportRunways, placeRecord, SAME_PLACE_NM } from '../navdb/places.ts';
import type { LegPath, PlaceRef, Procedure, ProcedureKind, ProcedureLeg, ProcedurePart, ProcedureSummary } from '../navdb/routes.ts';
import type { NavSource, WaypointRecord } from '../navdb/types.ts';
import type { PlanWaypoint, ProcedureRecord, WaypointRole } from './plans.ts';
import { planWaypoint } from './plans.ts';
import type { HoldingPattern, PlanArc, ProcedureTurn, WaypointShapes } from './shapes.ts';

/** One thing that can be chosen at an airport: a procedure with the transition and the runway it is flown with. */
export interface ProcedureOption {
  kind: ProcedureKind;
  /** The procedure's name in the navigation data: `ELMAA5`, `MOOR3`, `N35`. */
  ident: string;
  /** What the unit calls it: the name of a departure or an arrival, or the type of an approach (`NDB`, `RNAV Y`, `VOR-A`). */
  name: string;
  /** Null where the procedure has none to choose. */
  transition: string | null;
  /** Null where the procedure is not for one runway: a departure or an arrival that all runways share, or a circling approach. */
  runway: string | null;
}

/** The three things the pilot chooses, in the names this file uses for them. */
export type ProcedureField = 'name' | 'transition' | 'runway';

// The data's one-letter codes for the kind of a part (ARINC 424 "route type"), by what the part is.
const SID_PARTS = { runway: '14FT', common: '25M', enroute: '36SV' };
const STAR_PARTS = { enroute: '147F', common: '258M', runway: '369S' };
/** The part that leads to an approach. Every other part of an approach is the approach itself. */
const APPROACH_TRANSITION = 'A';

/**
 * The approaches the unit takes, by the code of the approach's own part, with what the unit
 * calls each and the shorter word that leaves room for the letter of one of several (`RNAV Y`).
 * Approaches that need a localizer or a glide path are not among them:
 * ILS, localizer, back course, LDA, SDF, IGS, MLS and GLS. Neither are the approaches
 * that need a special authorization (`H`), whose tolerances no autopilot in heading mode keeps to.
 */
const APPROACH_TYPES: Record<string, { name: string; short: string }> = {
  R: { name: 'RNAV', short: 'RNAV' },
  P: { name: 'GPS', short: 'GPS' },
  N: { name: 'NDB', short: 'NDB' },
  Q: { name: 'NDBDME', short: 'NDME' },
  V: { name: 'VOR', short: 'VOR' },
  S: { name: 'VOR', short: 'VOR' },
  D: { name: 'VORDME', short: 'VDME' },
  T: { name: 'TACAN', short: 'TACN' },
  F: { name: 'FMS', short: 'FMS' },
};

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** True if a part that the data names for `name` is flown from or to this runway: `RW16L` itself, `RW16B` for both or all of the 16s, or `ALL`. */
function covers(name: string, runway: string): boolean {
  if (name === runway || name === 'ALL') return true;
  return name.endsWith('B') && runway.length === name.length && runway.startsWith(name.slice(0, -1));
}

/**
 * The runways that parts with these names are for, in the order the airport lists its runways.
 * None if the names say nothing of a runway (there are none, or they are for all runways).
 * Where the database has no runways for the airport, the names themselves are what there is.
 */
function runwaysFor(names: readonly string[], runways: readonly string[]): string[] {
  const particular = unique(names.filter((name) => name !== '' && name !== 'ALL'));
  if (particular.length === 0) return [];
  const known = runways.filter((runway) => particular.some((name) => covers(name, runway)));
  return known.length > 0 ? known : particular;
}

function partsOf(parts: readonly { routeType: string; transition: string }[], codes: string): string[] {
  return parts.filter((part) => codes.includes(part.routeType)).map((part) => part.transition);
}

/** The first place a procedure's legs name, going through these parts in order. */
function firstFix(procedure: Procedure, codes: readonly string[]): string | null {
  for (const code of codes) {
    for (const part of procedure.parts) {
      if (!code.includes(part.routeType)) continue;
      for (const leg of part.legs) if (leg.fix !== null) return leg.fix.ident;
    }
  }
  return null;
}

function departures(nav: NavSource, airport: string, summary: ProcedureSummary, runways: readonly string[]): ProcedureOption[] {
  const transitions = unique(partsOf(summary.parts, SID_PARTS.enroute));
  const forRunways = runwaysFor([...partsOf(summary.parts, SID_PARTS.runway), ...partsOf(summary.parts, SID_PARTS.common)], runways);
  const options: ProcedureOption[] = [];
  for (const transition of transitions.length > 0 ? transitions : [null]) {
    for (const runway of forRunways.length > 0 ? forRunways : [null]) options.push({ kind: 'sid', ident: summary.ident, name: summary.ident, transition, runway });
  }
  if (forRunways.length > 0) return options;
  // For no one runway, a departure gives a plan its waypoints and nothing else. One that is all
  // headings has none, so there is nothing of it that a plan could hold, and it is not offered.
  const whole = nav.procedure(airport, 'sid', summary.ident);
  return whole === null ? options : options.filter((option) => namesPlace(whole, option, airport));
}

function arrivals(nav: NavSource, airport: string, summary: ProcedureSummary, runways: readonly string[]): ProcedureOption[] {
  let transitions = unique(partsOf(summary.parts, STAR_PARTS.enroute));
  if (transitions.length === 0) {
    // An arrival with one way in has no transition in the data. The unit asks for the transition first,
    // so such an arrival is offered under the waypoint it begins at.
    const whole = nav.procedure(airport, 'star', summary.ident);
    const begins = whole === null ? null : firstFix(whole, [STAR_PARTS.common, STAR_PARTS.runway]);
    if (begins === null) return [];
    transitions = [begins];
  }
  const forRunways = runwaysFor([...partsOf(summary.parts, STAR_PARTS.runway), ...partsOf(summary.parts, STAR_PARTS.common)], runways);
  const options: ProcedureOption[] = [];
  for (const transition of transitions) {
    for (const runway of forRunways.length > 0 ? forRunways : [null]) options.push({ kind: 'star', ident: summary.ident, name: summary.ident, transition, runway });
  }
  return options;
}

function approaches(summary: ProcedureSummary): ProcedureOption[] {
  const own = summary.parts.find((part) => part.routeType !== APPROACH_TRANSITION);
  const type = own === undefined ? undefined : APPROACH_TYPES[own.routeType];
  if (type === undefined) return [];
  let name: string;
  let runway: string | null;
  // `R35`, `R16CY`, `R31-Z`: a letter for the kind, the runway, and perhaps the letter of one of several.
  const toRunway = /^[A-Z](\d\d)([LCR]?)-?([A-Z]?)$/.exec(summary.ident);
  // `VOR-A`, `RNV-B`: an approach to the airport and to no runway of it, with its letter.
  const circling = /^([A-Z]{3})-([A-Z])$/.exec(summary.ident);
  if (toRunway) {
    const [, number = '', side = '', letter = ''] = toRunway;
    runway = `RW${number}${side}`;
    name = letter === '' ? type.name : `${type.short} ${letter}`;
  } else if (circling) {
    runway = null;
    name = circling[1] === 'RNV' ? `RNAV-${circling[2] ?? ''}` : summary.ident;
  } else {
    return [];
  }
  const transitions = unique(partsOf(summary.parts, APPROACH_TRANSITION));
  return (transitions.length > 0 ? transitions : [null]).map((transition) => ({ kind: 'approach', ident: summary.ident, name, transition, runway }));
}

/**
 * Everything of one kind that can be chosen at an airport, in the order the data has it:
 * procedure by procedure, and within each its transitions and then its runways. The lists
 * the unit shows are in this order.
 */
export function procedureOptions(nav: NavSource, airport: string, kind: ProcedureKind): ProcedureOption[] {
  const runways = airportRunways(nav, airport).map((runway) => runway.ident);
  const options: ProcedureOption[] = [];
  for (const summary of nav.procedures(airport)) {
    if (summary.kind !== kind) continue;
    if (kind === 'sid') options.push(...departures(nav, airport, summary, runways));
    else if (kind === 'star') options.push(...arrivals(nav, airport, summary, runways));
    else options.push(...approaches(summary));
  }
  if (kind !== 'approach') return options;
  // Two approaches to one runway that would be called the same are told apart by the data's own name for the later one.
  const taken = new Map<string, string>();
  for (const option of options) {
    const key = `${option.runway ?? ''}/${option.name}`;
    const first = taken.get(key);
    if (first === undefined) taken.set(key, option.ident);
    else if (first !== option.ident) option.name = option.ident;
  }
  return options;
}

/** The values there are to choose from for one field, among these options, in their order. */
export function valuesOf(options: readonly ProcedureOption[], field: ProcedureField): string[] {
  return unique(options.flatMap((option) => (option[field] === null ? [] : [option[field] as string])));
}

// ------------------------------------------------------------------ waypoints

/** The parts of a procedure that one choice is flown through, in the order they are flown. */
function partsFor(procedure: Procedure, option: ProcedureOption): ProcedurePart[] {
  const named = (codes: string, wanted: (transition: string) => boolean): ProcedurePart[] =>
    procedure.parts.filter((part) => codes.includes(part.routeType) && wanted(part.transition));
  // A choice for no one runway is of a procedure whose parts name none (see `runwaysFor`): all of them are flown.
  const forRunway = (transition: string): boolean => option.runway === null || covers(transition, option.runway);
  const shared = (transition: string): boolean => transition === '' || forRunway(transition);
  const transition = (name: string): boolean => name === option.transition;
  if (option.kind === 'sid') return [...named(SID_PARTS.runway, forRunway), ...named(SID_PARTS.common, shared), ...named(SID_PARTS.enroute, transition)];
  if (option.kind === 'star') return [...named(STAR_PARTS.enroute, transition), ...named(STAR_PARTS.common, shared), ...named(STAR_PARTS.runway, forRunway)];
  return [...named(APPROACH_TRANSITION, transition), ...procedure.parts.filter((part) => part.routeType !== APPROACH_TRANSITION)];
}

/** True if a leg that this choice is flown through names a place other than the airport itself. */
function namesPlace(procedure: Procedure, option: ProcedureOption, airport: string): boolean {
  return partsFor(procedure, option).some((part) => part.legs.some((leg) => leg.fix !== null && !(leg.fix.kind === 'airport' && leg.fix.ident === airport)));
}

/** What a leg says its fix is to an approach: by the kind of leg, and by the data's mark on the fix. */
function rolesOf(leg: ProcedureLeg): WaypointRole[] {
  const roles: WaypointRole[] = [];
  if (leg.path === 'PI') roles.push('PT');
  else if (leg.path === 'HA' || leg.path === 'HF' || leg.path === 'HM') roles.push('HP');
  else if (leg.path === 'AF' || leg.path === 'RF') roles.push('ARC');
  const mark = leg.description.charAt(3);
  if (mark === 'A' || mark === 'C' || mark === 'D') roles.push('IAF');
  else if (mark === 'I') roles.push('FCF');
  else if (mark === 'F') roles.push('FAF');
  else if (mark === 'M') roles.push('MAP');
  return roles;
}

/**
 * The runway a departure is flown from, as the waypoint the plan begins with: a
 * plan with a departure from runway 16L begins `RW16L`. Null for a departure that all
 * runways share, and where the database has no such runway.
 */
export function departureRunway(nav: NavSource, airport: string, option: ProcedureOption): PlanWaypoint | null {
  if (option.kind !== 'sid' || option.runway === null) return null;
  const runway = airportRunways(nav, airport).find((known) => known.ident === option.runway);
  return runway === undefined ? null : { ...planWaypoint(runway), procedure: 'sid' };
}

/**
 * A choice as a plan takes it: what the plan remembers of it, and every waypoint that goes in.
 * `own` is what `procedureWaypoints` gave for the choice. A departure from one runway begins at
 * that runway, and one that is all headings is that runway and nothing more; a choice with no
 * waypoint at all gives none, and there is then nothing of it that a plan could hold.
 */
export function planProcedure(nav: NavSource, airport: string, option: ProcedureOption, own: readonly PlanWaypoint[]): { record: ProcedureRecord; waypoints: PlanWaypoint[] } {
  const runway = departureRunway(nav, airport, option);
  return {
    record: { airport, ident: option.ident, name: option.name, transition: option.transition, runway: option.runway },
    waypoints: runway === null ? [...own] : [runway, ...own],
  };
}

/**
 * True if the data itself has a way in of this name for the arrival. The unit also offers an
 * arrival that has one way in under the waypoint it begins at (`arrivals`, above), and that
 * name is the unit's own: a file for another program must not pass it on as a transition.
 * True as well where the data is not there to ask.
 */
export function arrivalHasTransition(nav: NavSource, airport: string, ident: string, transition: string): boolean {
  const summary = nav.procedures(airport).find((known) => known.kind === 'star' && known.ident === ident);
  return summary === undefined || partsOf(summary.parts, STAR_PARTS.enroute).includes(transition);
}

/** A waypoint shows one tag. Where it could have two, the one further up this list is shown. */
const ROLE_ORDER: readonly WaypointRole[] = ['MAP', 'FAF', 'PT', 'HP', 'ARC', 'IAF', 'FCF'];

function better(a: WaypointRole | undefined, b: WaypointRole | undefined): WaypointRole | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return ROLE_ORDER.indexOf(a) <= ROLE_ORDER.indexOf(b) ? a : b;
}

interface Element extends WaypointShapes {
  record: WaypointRecord;
  role: WaypointRole | undefined;
  missed: boolean;
}

// -------------------------------------------------------------------- shapes

/** The approaches that are flown by a VOR, by the code of the approach's own part. */
const BY_VOR = 'VSDT';

/**
 * What makes the courses of a procedure true. A course that is measured from a VOR is by that station's own
 * declination, which is how its radials are set, and so is one to a VOR in an approach that is flown by it, where the
 * data names no station for the leg. Every other one is by the variation that the data gives the airport. (Held
 * against the ways between the fixes of the FAA's file, nineteen in twenty are within half a degree so.)
 */
type VariationOf = (leg: ProcedureLeg) => number;

function variations(nav: NavSource, airport: string, procedure: Procedure): VariationOf {
  const own = nav.find(airport, null).find((found) => found.kind === 'airport')?.variation;
  const byVor = procedure.kind === 'approach' && procedure.parts.some((part) => BY_VOR.includes(part.routeType));
  return (leg) => {
    if (leg.courseIsTrue) return 0;
    const station = leg.navaid?.kind === 'vor' ? leg.navaid : byVor && leg.fix?.kind === 'vor' ? leg.fix : null;
    return (station === null ? undefined : placeRecord(nav, station)?.variation) ?? own ?? (leg.fix === null ? undefined : placeRecord(nav, leg.fix)?.variation) ?? 0;
  };
}

function sideOf(leg: ProcedureLeg): TurnSide | null {
  return leg.turn === 'L' || leg.turn === 'R' ? leg.turn : null;
}

/** The side by which the aircraft turns onto a leg, for the waypoint that the leg leads to. Nothing where the data does not say. */
function turnOnto(leg: ProcedureLeg): Pick<WaypointShapes, 'turnOnto'> {
  const side = sideOf(leg);
  return side === null ? {} : { turnOnto: side };
}

/** An arc is flown at the distance its two ends have from its centre, where that is what the data says to within this many miles. */
const ARC_FIT_NM = 0.3;

/**
 * The arc of a leg from `start` to `end`: round the recommended navaid at a DME distance (`AF`), or round the centre
 * that the leg names (`RF`). Null if the data does not say where its centre is or how wide it is: the leg cannot be flown.
 */
function arcOf(leg: ProcedureLeg, start: Position, end: Position): PlanArc | null {
  const center = (leg.path === 'AF' ? leg.navaid : leg.center)?.position ?? null;
  const published = leg.path === 'AF' ? leg.rho : leg.arcRadius;
  if (center === null || published === null || !(published > 0)) return null;
  // A DME distance is published in tenths, and the fixes lie a few hundredths beside it: the aircraft flies from fix to fix.
  const flown = (distanceNm(center, start) + distanceNm(center, end)) / 2;
  const radiusNm = Math.abs(flown - published) <= ARC_FIT_NM ? flown : published;
  // Where the data does not say which way round, it is the shorter.
  const turn = sideOf(leg) ?? (turnAngle(bearingTrue(center, start), bearingTrue(center, end)) < 0 ? 'L' : 'R');
  return { center: { lat: center.lat, lon: center.lon }, radiusNm, turn, ...(leg.path === 'AF' ? { dme: true as const } : {}) };
}

/** The holding pattern of a leg. Null if the data gives it no course. */
function holdOf(leg: ProcedureLeg, variationOf: VariationOf): HoldingPattern | null {
  if (leg.course === null) return null;
  const variation = variationOf(leg);
  const length = leg.distance !== null && leg.distance > 0 ? { minutes: null, distanceNm: leg.distance } : { minutes: leg.holdMinutes ?? 1, distanceNm: null };
  // The one that takes the place of a procedure turn is left when the aircraft comes to the waypoint on the inbound leg.
  return { inboundTrue: wrap360(leg.course + variation), variation, turn: sideOf(leg) ?? 'R', ...length, exit: leg.path === 'HF' ? 'AUTO' : 'MANUAL', pilot: false };
}

/** The side leg of a procedure turn leads this far to one side of the way out, in degrees. */
const ASIDE_DEG = 45;
/** Where the data gives a procedure turn no limit, it is flown within this many miles of its fix. */
const TURN_WITHIN_NM = 10;

/**
 * A procedure turn (`PI`). The data gives the course of the leg to the side, and the way the aircraft turns back from it.
 * The course back is that of the leg it comes back on; where that has none, it is worked out from the leg to the side.
 */
function turnOf(leg: ProcedureLeg, back: ProcedureLeg | undefined, variationOf: VariationOf): ProcedureTurn | null {
  if (leg.course === null) return null;
  const turn = sideOf(leg) ?? 'L';
  const asideTrue = wrap360(leg.course + variationOf(leg));
  // The aircraft turns back towards the way out: a turn to the left was a leg to the right of it.
  const byTheSide = wrap360(asideTrue + (turn === 'L' ? -ASIDE_DEG : ASIDE_DEG) + 180);
  const given = back?.path === 'CF' && back.course !== null ? wrap360(back.course + variationOf(back)) : null;
  // A course back that is nowhere near is another leg's.
  const inboundTrue = given !== null && Math.abs(turnAngle(given, byTheSide)) <= ASIDE_DEG / 2 ? given : byTheSide;
  return { inboundTrue, asideTrue, turn, withinNm: leg.distance !== null && leg.distance > 0 ? leg.distance : TURN_WITHIN_NM, variation: variationOf(leg) };
}

/** A place that the data does not name is left out if the waypoint after it is nearer than this, in nautical miles: the two are one. */
const UNNAMED_NM = 0.5;

/**
 * The place where a leg ends that leads out from its fix on a course: after so many miles (`FC`), or at so many from a
 * station (`FD`). It is where an aircraft turns that has flown out from a station to come back on the final approach
 * course, a base turn. The data has no name for it. The unit names it as such places are named by those who make
 * the data: `D070N` is on the radial 070 of the station, 14 miles from it (`A` is one mile and `Z` twenty-six), and
 * `PMD31` is farther than that. Null if the data does not say enough.
 */
function outerEnd(nav: NavSource, leg: ProcedureLeg, from: WaypointRecord, variationOf: VariationOf): WaypointRecord | null {
  if (leg.course === null || leg.distance === null || !(leg.distance > 0)) return null;
  const courseTrue = wrap360(leg.course + variationOf(leg));
  const named = leg.navaid === null ? null : placeRecord(nav, leg.navaid);
  const station = named?.kind === 'vor' || named?.kind === 'ndb' ? named : from;
  let miles = leg.distance;
  if (leg.path === 'FD') {
    // Where the course goes out through the circle of that distance round the station.
    const { alongToGoNm, crossTrackNm } = pathState(trackPath(from.position, advance(from.position, courseTrue, 1)), station.position);
    const off = crossTrackNm ?? 0;
    if (Math.abs(off) >= leg.distance) return null;
    miles = 1 - alongToGoNm + Math.sqrt(leg.distance ** 2 - off ** 2);
    if (miles <= 0) return null;
  }
  return unnamedPlace(advance(from.position, courseTrue, miles), station, variationOf(leg));
}

/**
 * The place where a heading or a course (`VI`, `CI`) that leads on from a waypoint meets the course of the leg behind it. The
 * aircraft turns there. It is named by where it lies from the station of that course, or from the waypoint that the
 * course leads to. Null where the two do not meet, or not between the two waypoints.
 */
function meetingPlace(nav: NavSource, leg: ProcedureLeg, onto: ProcedureLeg | undefined, from: WaypointRecord, variationOf: VariationOf): WaypointRecord | null {
  if (leg.course === null || onto?.path !== 'CF' || onto.course === null || onto.fix === null) return null;
  const to = placeRecord(nav, onto.fix);
  if (to === null) return null;
  const viaTrue = wrap360(leg.course + variationOf(leg));
  const courseTrue = wrap360(onto.course + variationOf(onto));
  const between = turnAngle(courseTrue, viaTrue) * (Math.PI / 180);
  const { alongToGoNm, crossTrackNm } = pathState(trackTo(to.position, courseTrue, Math.max(1, distanceNm(from.position, to.position))), from.position);
  // On the way there the aircraft comes nearer to the course by the sine of the angle between the two.
  if (Math.abs(Math.sin(between)) < 0.1) return null;
  const miles = -(crossTrackNm ?? 0) / Math.sin(between);
  if (miles < UNNAMED_NM || alongToGoNm - miles * Math.cos(between) < UNNAMED_NM) return null;
  const named = onto.navaid === null ? null : placeRecord(nav, onto.navaid);
  return unnamedPlace(advance(from.position, viaTrue, miles), named?.kind === 'vor' || named?.kind === 'ndb' ? named : to, variationOf(onto));
}

/** A place with the name that the makers of navigation data give to one that has none: `outerEnd`, above, says how. */
function unnamedPlace(position: Position, station: WaypointRecord, variation: number): WaypointRecord {
  const miles = Math.max(1, Math.round(distanceNm(station.position, position)));
  const radial = Math.round(wrap360(bearingTrue(station.position, position) - (station.variation ?? variation))) || 360;
  const ident = miles <= 26 ? `D${String(radial).padStart(3, '0')}${String.fromCharCode(64 + miles)}` : `${station.ident}${miles}`.slice(0, 5);
  return { ident, kind: 'fix', position, unnamed: true, ...(station.region === undefined ? {} : { region: station.region }) };
}

function sameRef(a: PlaceRef | null, b: PlaceRef | null): boolean {
  return a !== null && b !== null && a.ident === b.ident && a.kind === b.kind;
}

/** The three legs that are a holding pattern: left by itself, at an altitude, and when the pilot ends it. */
const HOLDS: readonly LegPath[] = ['HF', 'HA', 'HM'];

/**
 * The legs of a choice, in the order they are flown. Behind a procedure turn, and behind a holding pattern in its place,
 * the aircraft is on its way in to the fix that it turned round at. The data then begins the final part of the approach
 * at a fix further out, which the aircraft does not come to: what lies out there is left out. Flown as it stands in the
 * data, the aircraft would turn round at its fix, fly out again, and come back a second time.
 */
function legsFor(procedure: Procedure, option: ProcedureOption): ProcedureLeg[] {
  const legs = partsFor(procedure, option).flatMap((part) => part.legs);
  // The missed approach may hold at the same fix. That is another matter.
  const end = legs.findIndex((leg) => leg.description.charAt(3) === 'M' || leg.description.charAt(2) === 'M');
  const onTheWayIn = end < 0 ? legs : legs.slice(0, end);
  const turned = procedure.kind === 'approach' ? onTheWayIn.findIndex((leg) => HOLDS.includes(leg.path)) : -1;
  const back = turned < 0 ? -1 : onTheWayIn.findIndex((leg, index) => index > turned && sameRef(leg.fix, legs[turned]?.fix ?? null));
  return legs.filter((leg, index) => {
    if (index > turned && index < back) return false;
    const before = legs[index - 1];
    return !(before?.path === 'PI' && leg.path === 'IF' && !sameRef(leg.fix, before.fix) && leg.description.charAt(3) !== 'F');
  });
}

function samePlace(a: WaypointRecord, b: WaypointRecord): boolean {
  return a.ident === b.ident && a.kind === b.kind && distanceNm(a.position, b.position) <= SAME_PLACE_NM;
}

/**
 * The waypoints of one choice, in the order they are flown, as a flight plan keeps them.
 * Null if the database has no such procedure, or names a place in it that it does not
 * hold: a procedure with a waypoint missing leads somewhere else, so none of it is given.
 * An empty list is not that: it is a procedure none of whose legs names a place.
 *
 * How the legs become waypoints:
 *
 *   - A leg that names no place gives nothing. Two kinds of an approach end at a place that can be
 *     worked out, and give a waypoint there: one that leads out from its fix for a distance
 *     (`outerEnd`), and a heading or a course that leads to another course (`meetingPlace`).
 *   - A leg to the place the list already ends at gives nothing new. Two parts meet at one
 *     waypoint, and it is in the list once. What the second leg says of the place is kept.
 *   - A procedure turn is a waypoint of its own, and so is the leg back to the place it
 *     began at: `CANB`, `PT CANB`, `CANB`.
 *   - The airport itself is no waypoint of its own departure or arrival: the plan has it.
 *
 * How the aircraft comes to a waypoint and what it flies there is kept with it: an arc, a waypoint
 * that is flown over, and for an approach also a course that is intercepted, a procedure turn and
 * a holding pattern. An arc whose centre the data does not give makes the procedure one with a
 * place missing: none of it is given.
 *
 * And for an approach:
 *
 *   - Each waypoint says what it is to the approach, where the data says so.
 *   - Between the final approach fix and the missed approach point nothing is listed, but for the
 *     two ends of an arc that is flown there.
 *   - Of the missed approach only its last waypoint is given, beyond the fence, with the pattern that is flown there.
 */
export function procedureWaypoints(nav: NavSource, airport: string, option: ProcedureOption): PlanWaypoint[] | null {
  const procedure = nav.procedure(airport, option.kind, option.ident);
  if (procedure === null) return null;
  const elements: Element[] = [];
  const isApproach = option.kind === 'approach';
  const variationOf = variations(nav, airport, procedure);
  const legs = legsFor(procedure, option);
  let missed = false;
  for (const [index, leg] of legs.entries()) {
    // The data marks the first leg of the missed approach. Everything from there on is beyond the fence.
    if (isApproach && leg.description.charAt(2) === 'M') missed = true;
    if (leg.fix === null) {
      const from = elements.at(-1);
      // It is reckoned from the waypoint before it, and so not behind another leg that ends at no place.
      const onward = isApproach && !missed && legs[index - 1]?.fix != null && (leg.path === 'VI' || leg.path === 'CI');
      const meets = onward && from !== undefined ? meetingPlace(nav, leg, legs[index + 1], from.record, variationOf) : null;
      if (meets !== null) elements.push({ record: meets, role: undefined, missed, ...turnOnto(leg) });
      continue;
    }
    const record = placeRecord(nav, leg.fix);
    if (record === null) return null;
    if (!isApproach && record.kind === 'airport' && record.ident === airport) continue;
    const role = isApproach ? rolesOf(leg).reduce<WaypointRole | undefined>(better, undefined) : undefined;
    const last = elements.at(-1);
    const again = last !== undefined && last.missed === missed && samePlace(last.record, record);
    let element: Element;
    if (again && leg.path !== 'PI' && last.role !== 'PT') {
      element = last;
      element.role = better(last.role, role);
    } else {
      // The end of a leg out from a fix is no place of its own where it is the next waypoint.
      let before = last;
      if (last?.record.unnamed && distanceNm(last.record.position, record.position) < UNNAMED_NM) {
        elements.pop();
        before = elements.at(-1);
      }
      // The side of a turn is said of the leg that the turn leads onto. A departure and an arrival have theirs flown by hand still.
      element = { record, role, missed, ...(isApproach && (leg.path === 'CF' || leg.path === 'TF' || leg.path === 'DF') ? turnOnto(leg) : {}) };
      if ((leg.path === 'AF' || leg.path === 'RF') && before !== undefined) {
        const arc = arcOf(leg, before.record.position, record.position);
        if (arc === null) return null;
        element.arc = arc;
      }
      // Behind a leg that names no place the course is what is flown to the waypoint, from where a heading meets it as a rule. So
      // it is on the way back from where the aircraft has flown out to.
      if (isApproach && leg.path === 'CF' && leg.course !== null && before !== undefined && (legs[index - 1]?.fix === null || before.record.unnamed)) element.courseTrue = wrap360(leg.course + variationOf(leg));
      elements.push(element);
    }
    // Two of the data's marks say that a fix is flown over: by itself, and as the last one of its part.
    if (leg.description.charAt(1) === 'Y' || leg.description.charAt(1) === 'B') element.overfly = true;
    if (!isApproach) continue;
    if (leg.path === 'PI') {
      const next = legs[index + 1];
      const turn = turnOf(leg, next?.path === 'IF' ? legs[index + 2] : next, variationOf);
      if (turn !== null) element.procedureTurn = turn;
    } else if (leg.path === 'HF' || leg.path === 'HM' || leg.path === 'HA') {
      const hold = holdOf(leg, variationOf);
      if (hold !== null) element.hold = hold;
    } else if ((leg.path === 'FC' || leg.path === 'FD') && !missed) {
      const end = outerEnd(nav, leg, record, variationOf);
      if (end !== null) elements.push({ record: end, role: undefined, missed, ...turnOnto(leg) });
    }
  }

  let kept = elements;
  if (option.kind === 'approach') {
    const point = kept.findIndex((element) => element.role === 'MAP');
    const fix = kept.findLastIndex((element, index) => element.role === 'FAF' && (point < 0 || index < point));
    if (point >= 0 && fix >= 0) {
      // Without its ends an arc on the final approach would be cut: straight to the missed approach point, and beside the published way.
      const final = kept.slice(fix + 1, point + 1);
      const ends = final.filter((element, index) => index < final.length - 1 && (element.arc !== undefined || final[index + 1]?.arc !== undefined));
      kept = [...kept.slice(0, fix + 1), ...ends, ...kept.slice(point)];
    }
    const beyond = kept.findLast((element) => element.missed);
    kept = [...kept.filter((element) => !element.missed), ...(beyond === undefined ? [] : [beyond])];
  }
  return kept.map((element) => {
    const { record, role, missed: beyondTheFence, ...shapes } = element;
    const waypoint: PlanWaypoint = { ...planWaypoint(record), ...shapes, procedure: option.kind };
    if (role !== undefined) waypoint.role = role;
    if (!beyondTheFence) return waypoint;
    // The plan does not have what the missed approach comes from to this waypoint, so how it comes from there says nothing here.
    delete waypoint.arc;
    delete waypoint.courseTrue;
    delete waypoint.turnOnto;
    return { ...waypoint, missed: true };
  });
}
