/**
 * X-Plane's flight plan file, `.fms`: read in its two versions, written in the
 * current one.
 *
 * Version 1100 is what X-Plane 11 and 12 read and write. It is lines of text:
 *
 *     I
 *     1100 Version
 *     CYCLE 2613
 *     ADEP KSEA
 *     DEPRWY RW16L
 *     SID ELMAA5
 *     SIDTRANS HQM
 *     ADES KLAX
 *     DESRWY RW25L
 *     STAR MOOR3
 *     STARTRANS AVE
 *     APP R25L
 *     APPTRANS FIM
 *     NUMENR 4
 *     1 KSEA ADEP 433.000000 47.450000 -122.316667
 *     3 OED DRCT 0.000000 42.483333 -122.916667
 *     11 COPPO J501 0.000000 41.000000 -122.916667
 *     1 KLAX ADES 126.000000 33.950000 -118.400000
 *
 * The lines above `NUMENR` say where the plan begins and ends and name its
 * procedures; `DEP` and `DES` stand for `ADEP` and `ADES` where it begins or
 * ends at something that is no airport. Each line below is a waypoint: its
 * kind (1 airport, 2 NDB, 3 VOR, 11 a named fix, 28 a place given by latitude
 * and longitude alone), its name, how it is reached (`ADEP` and `ADES` at the
 * two ends, `DRCT` for direct, or the name of an airway), an altitude in feet,
 * and the latitude and longitude in degrees, south and west negative. The
 * waypoints of a departure, an arrival and an approach are not listed:
 * X-Plane takes those from its own navigation data by their names.
 *
 * Version 3, of X-Plane 10 and before, is a list of waypoints and nothing
 * else: four lines at the top (`I`, `3 version`, `1`, a count) and then lines
 * without the third column. X-Plane 11 still reads it and no longer writes
 * it, and neither does the unit.
 *
 * The format is Laminar Research's, described in their article "Flightplan
 * files - v11 .fms file format". Nothing here was tried with X-Plane.
 */

import type { PlacedPlan, PortableKind, PortablePlan, PortableWaypoint } from '../portable.ts';
import { airportElevation, emptyPortablePlan, nameEnds, portableWaypoint, runwayIdent } from '../portable.ts';

/** What reading a file gave: the plan and what there is to say about it, or why there is none. */
export type FmsRead = { plan: PortablePlan; version: 3 | 1100; notes: string[] } | { error: string };

const KIND_BY_TYPE: Readonly<Record<string, PortableKind>> = { '1': 'airport', '2': 'ndb', '3': 'vor', '11': 'fix', '28': 'user', '13': 'user' };
const TYPE_BY_KIND: Readonly<Record<PortableKind, number>> = { airport: 1, ndb: 2, vor: 3, fix: 11, user: 28 };

/** What stands in the third column of a waypoint's line and is no airway. */
const NOT_AN_AIRWAY: readonly string[] = ['DRCT', 'DIRECT', 'DCT', 'ADEP', 'ADES', 'DEP', 'DES'];
/** The words that begin a line above the waypoints. */
const KEYWORDS = ['CYCLE', 'ADEP', 'DEP', 'DEPRWY', 'SID', 'SIDTRANS', 'ADES', 'DES', 'DESRWY', 'STAR', 'STARTRANS', 'APP', 'APPTRANS', 'NUMENR'] as const;
type Keyword = (typeof KEYWORDS)[number];

/** A name in a file: a waypoint, a procedure, a transition. Anything longer or stranger is no name. */
const NAME = /^[\x21-\x7e]{1,32}$/;
/** A name in the navigation data's own spelling: letters and digits, with the hyphen that approaches have. */
const DATA_NAME = /^[A-Z0-9-]{1,8}$/;

function number(text: string | undefined): number | null {
  if (text === undefined || !/^[+-]?(\d+\.?\d*|\.\d+)$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/** `RW05L`, also where a file has it as `RW5L`. Null for what is no runway. */
function runway(text: string | undefined): string | null {
  const match = /^RW(\d{1,2})([A-Z]?)$/.exec(text ?? '');
  return match === null ? null : runwayIdent(Number(match[1]), match[2] ?? '');
}

export function readFms(source: string): FmsRead {
  // A mark at the very beginning that says how the file is written counts as space, and goes with the space around each line.
  const lines = source
    .split(/\r\n|\n|\r/)
    .map((text, index) => ({ text: text.trim(), number: index + 1 }))
    .filter((line) => line.text !== '');
  const [first, second, ...rest] = lines;
  if (first === undefined || !/^[IA]$/i.test(first.text)) return { error: 'it does not begin with the line I, as a flight plan of X-Plane does' };
  const versionLine = /^(\d+)\s+version\b/i.exec(second?.text ?? '');
  if (versionLine === null) return { error: 'its second line does not say which version of the format it is' };
  const version = Number(versionLine[1]);
  if (version !== 3 && version !== 1100) return { error: `it is version ${String(version).slice(0, 8)} of the format, and the unit reads versions 3 and 1100` };

  // Version 3 has two more lines at the top: a number that is always 1, and a count.
  const body = version === 3 ? rest.slice(2) : rest;
  if (version === 3 && rest.slice(0, 2).some((line) => !/^\d+$/.test(line.text))) return { error: 'the two lines of numbers that follow the version are not there' };

  const plan = emptyPortablePlan();
  const notes: string[] = [];
  const said = new Map<Keyword, string>();
  const unknown: string[] = [];

  for (const line of body) {
    const tokens = line.text.split(/\s+/);
    const head = (tokens[0] ?? '').toUpperCase();
    if (!/^\d+$/.test(head)) {
      if (version === 3) return { error: `line ${line.number} is not a waypoint` };
      const keyword = KEYWORDS.find((known) => known === head);
      const value = (tokens[1] ?? '').toUpperCase();
      if (keyword === undefined) {
        // A word that goes on and on is cut short for the note.
        const word = head.slice(0, 16);
        if (!unknown.includes(word)) unknown.push(word);
      } else if (!said.has(keyword) && NAME.test(value)) {
        said.set(keyword, value);
      }
      continue;
    }

    // A waypoint. Version 3 pads its list with lines of kind 0, which are nothing.
    if (head === '0') continue;
    const kind = KIND_BY_TYPE[String(Number(head))];
    if (kind === undefined) return { error: `line ${line.number}: ${head.slice(0, 8)} is no kind of waypoint (it is 1, 2, 3, 11 or 28)` };
    const columns = version === 3 ? 5 : 6;
    if (tokens.length < columns) return { error: `line ${line.number}: a waypoint has ${columns} values, and this line has ${tokens.length}` };
    const ident = (tokens[1] ?? '').toUpperCase();
    if (!NAME.test(ident)) return { error: `line ${line.number}: the waypoint has no name the unit can read` };
    // The last three values, in either version: the altitude, the latitude and the longitude.
    const [altitude, lat, lon] = [number(tokens[columns - 3]), number(tokens[columns - 2]), number(tokens[columns - 1])];
    if (lat === null || lat < -90 || lat > 90 || lon === null || lon < -180 || lon > 180) {
      return { error: `line ${line.number}: ${ident} has no latitude and longitude that can be right` };
    }
    const waypoint = portableWaypoint(ident, kind, { lat, lon });
    // The altitude of an airport's line is its elevation, where the file gives one.
    if (kind === 'airport') waypoint.elevationFt = airportElevation(altitude);
    const via = version === 3 ? '' : (tokens[2] ?? '').toUpperCase();
    if (/^[A-Z0-9]{1,8}$/.test(via) && !NOT_AN_AIRWAY.includes(via)) waypoint.airway = via;
    plan.waypoints.push(waypoint);
  }

  if (plan.waypoints.length === 0) return { error: 'it lists no waypoints' };
  const count = number(said.get('NUMENR'));
  if (count !== null && count !== plan.waypoints.length) {
    return { error: `it says it has ${count} waypoints and lists ${plan.waypoints.length}: the file is not whole` };
  }

  const named = (keyword: Keyword): string | null => {
    const value = said.get(keyword);
    return value !== undefined && DATA_NAME.test(value) ? value : null;
  };
  plan.departure = named('ADEP');
  plan.destination = named('ADES');
  const departureRunway = runway(said.get('DEPRWY'));
  const destinationRunway = runway(said.get('DESRWY'));
  const sid = named('SID');
  const star = named('STAR');
  const approach = named('APP');
  if (sid !== null) plan.sid = { name: sid, transition: named('SIDTRANS'), runway: departureRunway };
  else plan.departureRunway = departureRunway;
  if (star !== null) plan.star = { name: star, transition: named('STARTRANS'), runway: destinationRunway };
  if (approach !== null) plan.approach = { ident: approach, type: null, suffix: null, runway: destinationRunway, transition: named('APPTRANS') };
  if (star === null && approach === null) plan.destinationRunway = destinationRunway;

  if (unknown.length > 0) notes.push(`The file has lines the unit does not know, and they were passed over: ${unknown.slice(0, 6).join(', ')}.`);
  return { plan: nameEnds(plan), version, notes };
}

/** A name as a line of the file takes it: no space in it. */
function word(text: string): string {
  return text.trim().replace(/\s+/g, '_');
}

function waypointLine(waypoint: PortableWaypoint & { position: { lat: number; lon: number } }, via: string): string {
  const altitude = waypoint.kind === 'airport' ? (waypoint.elevationFt ?? 0) : 0;
  return [TYPE_BY_KIND[waypoint.kind], word(waypoint.ident), via, altitude.toFixed(6), waypoint.position.lat.toFixed(6), waypoint.position.lon.toFixed(6)].join(' ');
}

/**
 * The plan as a file of version 1100. `cycle` is the cycle of the navigation data the
 * plan was made with, four digits: X-Plane wants the line and does not hold a plan to it.
 */
export function writeFms(plan: PlacedPlan, cycle: string): string {
  const first = plan.waypoints[0];
  const last = plan.waypoints.at(-1);
  const lines = ['I', '1100 Version', `CYCLE ${cycle}`];
  // Where the plan begins: at an airport, or at whatever its first waypoint is.
  lines.push(plan.departure !== null ? `ADEP ${plan.departure}` : `DEP ${word(first?.ident ?? '')}`);
  if (plan.sid !== null) {
    if (plan.sid.runway !== null) lines.push(`DEPRWY ${plan.sid.runway}`);
    lines.push(`SID ${plan.sid.name}`);
    if (plan.sid.transition !== null) lines.push(`SIDTRANS ${plan.sid.transition}`);
  }
  lines.push(plan.destination !== null ? `ADES ${plan.destination}` : `DES ${word(last?.ident ?? '')}`);
  // X-Plane has one runway for the arrival and the approach: the one that is landed on.
  const landing = plan.approach?.runway ?? plan.star?.runway ?? null;
  if (landing !== null) lines.push(`DESRWY ${landing}`);
  if (plan.star !== null) {
    lines.push(`STAR ${plan.star.name}`);
    if (plan.star.transition !== null) lines.push(`STARTRANS ${plan.star.transition}`);
  }
  if (plan.approach !== null && plan.approach.ident !== null) {
    lines.push(`APP ${plan.approach.ident}`);
    if (plan.approach.transition !== null) lines.push(`APPTRANS ${plan.approach.transition}`);
  }
  lines.push(`NUMENR ${plan.waypoints.length}`);
  plan.waypoints.forEach((waypoint, index) => {
    let via = waypoint.airway ?? 'DRCT';
    if (index === 0) via = plan.departure !== null ? 'ADEP' : 'DEP';
    else if (index === plan.waypoints.length - 1) via = plan.destination !== null ? 'ADES' : 'DES';
    lines.push(waypointLine(waypoint, via));
  });
  return `${lines.join('\n')}\n`;
}
