/**
 * The flight plan file of Microsoft Flight Simulator, `.pln`: read in the two
 * forms MSFS has, and written in either.
 *
 * Both are XML with the same outer elements, and they differ in what they say
 * of a plan:
 *
 *   - The form of MSFS 2020 (and of the missions of MSFS 2024) lists every
 *     waypoint with where it is, the airports at the two ends among them. A
 *     departure or an arrival is said on its waypoints: each is listed and
 *     carries the procedure's name. An approach is its kind, runway and letter,
 *     on each of its waypoints. No transition is named anywhere: which one it
 *     is shows in the waypoints that are listed.
 *
 *         <ATCWaypoint id="ELMAA">
 *             <ATCWaypointType>Intersection</ATCWaypointType>
 *             <WorldPosition>N47° 8' 0.00",W123° 10' 0.00",+000000.00</WorldPosition>
 *             <DepartureFP>ELMAA5</DepartureFP>
 *             <RunwayNumberFP>16</RunwayNumberFP>
 *             <RunwayDesignatorFP>LEFT</RunwayDesignatorFP>
 *             <ICAO><ICAORegion>K1</ICAORegion><ICAOIdent>ELMAA</ICAOIdent></ICAO>
 *         </ATCWaypoint>
 *
 *   - The form that the flight bag of MSFS 2024 saves and loads names the two
 *     airports (`DepartureID`, `DestinationID`) and lists only what is flown
 *     between the procedures. A place of the simulator's own data is named by
 *     its identifier and ICAO region, and needs no position. Departure,
 *     arrival and approach each have an element of their own, with runway,
 *     name and transition (`DepartureDetails`, `ArrivalDetails`,
 *     `ApproachDetails`).
 *
 * The reader takes whatever of the two a file has, in any mixture: files made
 * by other programs are not all of one form. A position is read leniently
 * (`N47° 8' 0.00",W123° 10' 0.00",+000432.00`, with or without a space after
 * the first comma, and with whatever a program wrote for the degree sign).
 *
 * The format is Microsoft's and Asobo's, described in the MSFS SDK under
 * "Flight Plan XML (PLN File) Properties" and "EFB Flight Plan XML (PLN File)
 * Properties". Nothing here was tried with MSFS.
 */

import type { Position } from '../../geo/position.ts';
import type { PlacedPlan, PortableKind, PortablePlan, PortableWaypoint } from '../portable.ts';
import { airportElevation, APPROACH_WORDS, emptyPortablePlan, nameEnds, portableWaypoint, runwayIdent, runwayParts } from '../portable.ts';
import type { XmlElement } from './xml.ts';
import { childNamed, childrenNamed, readXml, textOfChild, xmlAttribute, xmlText } from './xml.ts';

export type PlnRead = { plan: PortablePlan; notes: string[] } | { error: string };
type Placed = PlacedPlan['waypoints'][number];
/** Which of the two forms to write. */
export type PlnForm = '2020' | '2024';

// ----------------------------------------------------------------- positions

/** Latitude, longitude and perhaps an altitude: `N47° 8' 0.00",W123° 10' 0.00",+000432.00`. Between degrees and minutes stands whatever was written for the degree sign. */
const PLACE =
  /^\s*([NS])\s*(\d{1,2})[^\d'"]{1,4}(\d{1,2})\s*'\s*(\d{1,2}(?:\.\d{1,9})?)\s*"\s*,\s*([EW])\s*(\d{1,3})[^\d'"]{1,4}(\d{1,2})\s*'\s*(\d{1,2}(?:\.\d{1,9})?)\s*"\s*(?:,\s*([+-]?\d{1,7}(?:\.\d{1,9})?))?\s*$/i;

/** A position as a file writes it, with the altitude in feet that follows it. Null for anything else. */
export function readPlace(text: string): { position: Position; altitudeFt: number | null } | null {
  const match = PLACE.exec(text);
  if (match === null) return null;
  const angle = (degrees: string | undefined, minutes: string | undefined, seconds: string | undefined, most: number): number | null => {
    const [d, m, s] = [Number(degrees), Number(minutes), Number(seconds)];
    const value = d + m / 60 + s / 3600;
    return m < 60 && s < 60 && value <= most ? value : null;
  };
  const lat = angle(match[2], match[3], match[4], 90);
  const lon = angle(match[6], match[7], match[8], 180);
  if (lat === null || lon === null) return null;
  const south = (match[1] ?? '').toUpperCase() === 'S';
  const west = (match[5] ?? '').toUpperCase() === 'W';
  return { position: { lat: south ? -lat : lat, lon: west ? -lon : lon }, altitudeFt: match[9] === undefined ? null : Number(match[9]) };
}

function angleText(value: number, positive: string, negative: string): string {
  // In hundredths of a second of arc, so that 59.995 seconds becomes the next minute and not 60.00.
  const total = Math.round(Math.abs(value) * 360_000);
  const seconds = (total % 6000) / 100;
  return `${value < 0 ? negative : positive}${Math.floor(total / 360_000)}\u00b0 ${Math.floor((total % 360_000) / 6000)}' ${seconds.toFixed(2)}"`;
}

/** A position as MSFS writes it, with an altitude in feet. */
export function writePlace(position: Position, altitudeFt: number): string {
  const altitude = `${altitudeFt < 0 ? '-' : '+'}${Math.abs(altitudeFt).toFixed(2).padStart(9, '0')}`;
  return `${angleText(position.lat, 'N', 'S')},${angleText(position.lon, 'E', 'W')},${altitude}`;
}

// ------------------------------------------------------------------- reading

const KIND_BY_TYPE: Readonly<Record<string, PortableKind>> = { airport: 'airport', vor: 'vor', ndb: 'ndb', intersection: 'fix', user: 'user' };
const TYPE_BY_KIND: Readonly<Record<PortableKind, string>> = { airport: 'Airport', vor: 'VOR', ndb: 'NDB', fix: 'Intersection', user: 'User' };
const LETTER_BY_DESIGNATOR: Readonly<Record<string, string>> = { '': '', NONE: '', LEFT: 'L', L: 'L', RIGHT: 'R', R: 'R', CENTER: 'C', CENTRE: 'C', C: 'C', WATER: 'W', W: 'W', A: 'A', B: 'B' };
const DESIGNATOR_BY_LETTER: Readonly<Record<string, string>> = { L: 'LEFT', R: 'RIGHT', C: 'CENTER', W: 'WATER', A: 'A', B: 'B' };

/** A name in the navigation data's own spelling. */
const DATA_NAME = /^[A-Z0-9-]{1,8}$/;

function dataName(element: XmlElement | null, child: string): string | null {
  const text = element === null ? null : textOfChild(element, child);
  const name = text?.toUpperCase() ?? '';
  return DATA_NAME.test(name) ? name : null;
}

/** The runway that an element names with a number and a word: `16` and `LEFT` are `RW16L`. Null where it names none the unit can spell. */
function runwayOf(element: XmlElement | null): string | null {
  if (element === null) return null;
  const number = textOfChild(element, 'RunwayNumberFP') ?? '';
  if (!/^\d{1,2}$/.test(number)) return null;
  const letter = LETTER_BY_DESIGNATOR[(textOfChild(element, 'RunwayDesignatorFP') ?? '').toUpperCase()];
  return letter === undefined ? null : runwayIdent(Number(number), letter);
}

/** One letter, as an approach has for one of several. */
function letterOf(element: XmlElement, child: string): string | null {
  const text = (textOfChild(element, child) ?? '').toUpperCase();
  return /^[A-Z]$/.test(text) ? text : null;
}

interface Listed {
  waypoint: PortableWaypoint;
  element: XmlElement;
}

export function readPln(source: string): PlnRead {
  const parsed = readXml(source);
  if ('error' in parsed) return { error: `it cannot be read as a flight plan of MSFS (${parsed.error})` };
  const flight = parsed.root.name.toLowerCase() === 'simbase.document' ? childNamed(parsed.root, 'FlightPlan.FlightPlan') : null;
  if (flight === null) return { error: 'it is not a flight plan of MSFS: it has no FlightPlan.FlightPlan' };

  const plan = emptyPortablePlan();
  const notes: string[] = [];
  const cruise = Number(textOfChild(flight, 'CruisingAlt') ?? '');
  if (Number.isFinite(cruise) && cruise > 0 && cruise <= 99_999) plan.cruiseFt = Math.round(cruise);

  // The waypoints, as listed.
  const listed: Listed[] = [];
  for (const [index, element] of childrenNamed(flight, 'ATCWaypoint').entries()) {
    const where = `waypoint ${index + 1}`;
    const icao = childNamed(element, 'ICAO');
    const named = (icao === null ? null : textOfChild(icao, 'ICAOIdent')) ?? element.attributes.get('id') ?? '';
    const ident = named.trim().toUpperCase().replace(/\s+/g, '_');
    if (!/^[\x21-\x7e]{1,32}$/.test(ident)) return { error: `${where} has no name the unit can read` };
    const type = (textOfChild(element, 'ATCWaypointType') ?? '').toLowerCase();
    // What is of no kind MSFS documents is a place like any other, as long as the file says where it is.
    const kind = KIND_BY_TYPE[type] ?? 'user';
    const placeText = textOfChild(element, 'WorldPosition');
    const place = placeText === null ? null : readPlace(placeText);
    if (placeText !== null && place === null) return { error: `${where}, ${ident}, has a position that cannot be read` };
    if (kind === 'user' && place === null) return { error: `${where}, ${ident}, is a place of the pilot's own and the file does not say where it is` };
    const waypoint = portableWaypoint(ident, kind, place?.position ?? null);
    if (kind === 'airport') waypoint.elevationFt = airportElevation(place?.altitudeFt ?? null);
    const airway = (textOfChild(element, 'ATCAirway') ?? '').toUpperCase();
    if (/^[A-Z0-9]{1,8}$/.test(airway)) waypoint.airway = airway;
    const region = (icao === null ? null : textOfChild(icao, 'ICAORegion'))?.toUpperCase() ?? '';
    if (/^[A-Z0-9]{2}$/.test(region)) waypoint.icaoRegion = region;
    if (kind !== 'airport') {
      if (dataName(element, 'DepartureFP') !== null) waypoint.listedWith = 'sid';
      else if (dataName(element, 'ArrivalFP') !== null) waypoint.listedWith = 'star';
      else if (textOfChild(element, 'ApproachTypeFP') !== null) waypoint.listedWith = 'approach';
    }
    listed.push({ waypoint, element });
  }

  // The form of MSFS 2024 names the two airports and does not list them.
  const details = { sid: childNamed(flight, 'DepartureDetails'), star: childNamed(flight, 'ArrivalDetails'), approach: childNamed(flight, 'ApproachDetails') };
  const version = Number(textOfChild(childNamed(flight, 'AppVersion') ?? flight, 'AppVersionMajor') ?? '');
  const ofFlightBag = version >= 12 || details.sid !== null || details.star !== null || details.approach !== null;
  plan.waypoints = listed.map((entry) => entry.waypoint);
  // In either form the plan begins and ends at what its list begins and ends with, once the airports that the newer
  // form names are in it. The older form's DepartureID has to be filled in even where the plan begins at no airport.
  if (ofFlightBag) {
    const departure = dataName(flight, 'DepartureID');
    const destination = dataName(flight, 'DestinationID');
    const airportAt = (ident: string, placeOf: string): PortableWaypoint => {
      const place = readPlace(textOfChild(flight, placeOf) ?? '');
      const airport = portableWaypoint(ident, 'airport', place?.position ?? null);
      airport.elevationFt = airportElevation(place?.altitudeFt ?? null);
      return airport;
    };
    const first = plan.waypoints[0];
    if (departure !== null && !(first?.kind === 'airport' && first.ident === departure)) plan.waypoints.unshift(airportAt(departure, 'DepartureLLA'));
    const last = plan.waypoints.at(-1);
    if (destination !== null && !(last?.kind === 'airport' && last.ident === destination && plan.waypoints.length > 1)) plan.waypoints.push(airportAt(destination, 'DestinationLLA'));
  }
  if (plan.waypoints.length === 0) return { error: 'it lists no waypoints' };

  // Departure, arrival and approach: from their own elements where the file has those, and otherwise from what its waypoints carry.
  const carrying = (child: string): Listed | undefined => listed.find((entry) => textOfChild(entry.element, child) !== null);
  /** The runway said with a procedure: on the waypoint that names it, or else on the airport at that end of the plan. */
  const runwayWith = (entry: Listed | undefined, end: Listed | undefined): string | null => runwayOf(entry?.element ?? null) ?? (end?.waypoint.kind === 'airport' ? runwayOf(end.element) : null);

  const sidName = details.sid !== null ? dataName(details.sid, 'DepartureFP') : dataName(carrying('DepartureFP')?.element ?? null, 'DepartureFP');
  if (details.sid !== null) {
    const runway = runwayOf(details.sid);
    if (sidName !== null) plan.sid = { name: sidName, transition: dataName(details.sid, 'TransitionFP'), runway };
    else plan.departureRunway = runway;
  } else if (sidName !== null) {
    plan.sid = { name: sidName, transition: null, runway: runwayWith(carrying('DepartureFP'), listed[0]) };
  }

  const starName = details.star !== null ? dataName(details.star, 'ArrivalFP') : dataName(carrying('ArrivalFP')?.element ?? null, 'ArrivalFP');
  if (details.star !== null) {
    const runway = runwayOf(details.star);
    if (starName !== null) plan.star = { name: starName, transition: dataName(details.star, 'TransitionFP'), runway };
    else plan.destinationRunway = runway;
  } else if (starName !== null) {
    plan.star = { name: starName, transition: null, runway: runwayWith(carrying('ArrivalFP'), listed.at(-1)) };
  }

  const approachFrom = details.approach ?? carrying('ApproachTypeFP')?.element ?? null;
  // An element for the approach that names no kind is a pattern flown by eye, which is no approach procedure.
  const approachType = approachFrom === null ? '' : (textOfChild(approachFrom, 'ApproachTypeFP') ?? '').toUpperCase();
  if (approachFrom !== null && approachType !== '') {
    if (!APPROACH_WORDS.includes(approachType)) {
      notes.push(`The file names an approach of a kind the unit does not know (${approachType.slice(0, 24)}), and it is passed over.`);
    } else {
      const runway = details.approach !== null ? runwayOf(details.approach) : runwayWith(carrying('ApproachTypeFP'), listed.at(-1));
      plan.approach = { ident: null, type: approachType, suffix: letterOf(approachFrom, 'SuffixFP'), runway, transition: details.approach !== null ? dataName(details.approach, 'TransitionFP') : null };
    }
  }

  return { plan: nameEnds(plan), notes };
}

// ------------------------------------------------------------------- writing

/** What a file says beyond the plan itself. */
export interface PlnWords {
  /** The names of the two airports, where they are known: MSFS 2020 has an element for each. */
  departureName: string | null;
  destinationName: string | null;
}

/** Lines of XML, indented as they nest. */
class Lines {
  private readonly lines: string[] = [];
  private depth = 0;

  open(name: string, attributes: string = ''): void {
    this.lines.push(`${'    '.repeat(this.depth)}<${name}${attributes}>`);
    this.depth += 1;
  }

  close(name: string): void {
    this.depth -= 1;
    this.lines.push(`${'    '.repeat(this.depth)}</${name}>`);
  }

  text(name: string, value: string): void {
    this.lines.push(`${'    '.repeat(this.depth)}<${name}>${xmlText(value)}</${name}>`);
  }

  raw(line: string): void {
    this.lines.push(line);
  }

  /** MSFS is a program of Windows, and its files end their lines as Windows does. */
  join(): string {
    return `${this.lines.join('\r\n')}\r\n`;
  }
}

function writeRunway(out: Lines, runway: string | null, form: PlnForm): void {
  const parts = runway === null ? null : runwayParts(runway);
  if (parts === null) return;
  out.text('RunwayNumberFP', String(parts.number));
  const designator = DESIGNATOR_BY_LETTER[parts.letter];
  // The older form has a word for a runway with no letter. The newer one leaves the element out.
  if (designator !== undefined) out.text('RunwayDesignatorFP', designator);
  else if (form === '2020') out.text('RunwayDesignatorFP', 'NONE');
}

/**
 * The names of the places that are the pilot's own. The flight bag knows such a place by its
 * name, so no two places of a plan may have one name: the second gets a number. A place that
 * the plan passes twice is one place, and has one name.
 */
function ownNames(waypoints: readonly Placed[]): Map<PortableWaypoint, string> {
  const names = new Map<PortableWaypoint, string>();
  const taken = new Map<string, Position>();
  for (const waypoint of waypoints) {
    if (waypoint.kind !== 'user') continue;
    const stem = waypoint.ident.replace(/[^A-Z0-9_]/g, '').slice(0, 8) || 'WPT';
    const here = waypoint.position;
    const free = (name: string): boolean => {
      const there = taken.get(name);
      return there === undefined || (there.lat === here.lat && there.lon === here.lon);
    };
    let name = stem;
    for (let count = 2; !free(name); count++) name = `${stem.slice(0, 8 - String(count).length)}${count}`;
    taken.set(name, here);
    names.set(waypoint, name);
  }
  return names;
}

function writeWaypoint(out: Lines, plan: PlacedPlan, waypoint: PlacedPlan['waypoints'][number], form: PlnForm, name: string, tags: () => void): void {
  // The older form names every waypoint in the element itself. The newer one does so for a place of the pilot's own.
  out.open('ATCWaypoint', form === '2020' || waypoint.kind === 'user' ? ` id="${xmlAttribute(name)}"` : '');
  out.text('ATCWaypointType', TYPE_BY_KIND[waypoint.kind]);
  out.text('WorldPosition', writePlace(waypoint.position, waypoint.kind === 'airport' ? (waypoint.elevationFt ?? 0) : 0));
  if (waypoint.airway !== null && plan.waypoints[0] !== waypoint) out.text('ATCAirway', waypoint.airway);
  tags();
  // A place of the pilot's own has no name in any data. The newer form still wants it named here, and the older has nothing here for it.
  if (waypoint.kind !== 'user' || form === '2024') {
    out.open('ICAO');
    // MSFS 2020 writes no region for an airport. The flight bag asks for one with everything of its own data.
    if (waypoint.icaoRegion !== null && waypoint.kind !== 'user' && (waypoint.kind !== 'airport' || form === '2024')) out.text('ICAORegion', waypoint.icaoRegion);
    out.text('ICAOIdent', name);
    out.close('ICAO');
  }
  out.close('ATCWaypoint');
}

/**
 * The plan as a file for MSFS, in the form asked for. For the older form the waypoints of a
 * departure, an arrival and an approach are expected in the list, marked (`listedWith`); for
 * the newer one they must not be in it.
 */
export function writePln(plan: PlacedPlan, form: PlnForm, words: PlnWords): string {
  const first = plan.waypoints[0];
  const last = plan.waypoints.at(-1);
  const from = plan.departure ?? first?.ident ?? '';
  const to = plan.destination ?? last?.ident ?? '';
  const cruise = String(Math.round(plan.cruiseFt ?? 0));
  // In the older form a name is a label and nothing hangs on it: every waypoint keeps its own.
  const names = form === '2024' ? ownNames(plan.waypoints) : new Map<PortableWaypoint, string>();
  const nameOf = (waypoint: PortableWaypoint): string => names.get(waypoint) ?? waypoint.ident;
  const out = new Lines();
  out.raw('<?xml version="1.0" encoding="UTF-8"?>');

  if (form === '2024') {
    out.open('SimBase.Document');
    out.open('FlightPlan.FlightPlan');
    out.text('Title', `${from} to ${to}`);
    out.text('Descr', `Flight from ${from} to ${to}`);
    out.text('FPType', 'IFR');
    out.text('CruisingAlt', cruise);
    out.open('AppVersion');
    out.text('AppVersionMajor', '12');
    out.close('AppVersion');
    if (plan.departure !== null) out.text('DepartureID', plan.departure);
    if (plan.destination !== null) out.text('DestinationID', plan.destination);
    if (plan.sid !== null) {
      out.open('DepartureDetails');
      writeRunway(out, plan.sid.runway, form);
      out.text('DepartureFP', plan.sid.name);
      if (plan.sid.transition !== null) out.text('TransitionFP', plan.sid.transition);
      out.close('DepartureDetails');
    }
    for (const waypoint of plan.waypoints) {
      // The two airports are named above, and that is where the flight bag wants them.
      if ((waypoint === first && plan.departure !== null) || (waypoint === last && plan.destination !== null)) continue;
      writeWaypoint(out, plan, waypoint, form, nameOf(waypoint), () => {});
    }
    if (plan.star !== null) {
      out.open('ArrivalDetails');
      writeRunway(out, plan.star.runway, form);
      out.text('ArrivalFP', plan.star.name);
      if (plan.star.transition !== null) out.text('TransitionFP', plan.star.transition);
      out.close('ArrivalDetails');
    }
    if (plan.approach !== null && plan.approach.type !== null) {
      out.open('ApproachDetails');
      out.text('ApproachTypeFP', plan.approach.type);
      writeRunway(out, plan.approach.runway, form);
      if (plan.approach.suffix !== null) out.text('SuffixFP', plan.approach.suffix);
      if (plan.approach.transition !== null) out.text('TransitionFP', plan.approach.transition);
      out.close('ApproachDetails');
    }
    out.close('FlightPlan.FlightPlan');
    out.close('SimBase.Document');
    return out.join();
  }

  out.open('SimBase.Document', ' Type="AceXML" version="1,0"');
  out.text('Descr', 'AceXML Document');
  out.open('FlightPlan.FlightPlan');
  out.text('Title', `${from} to ${to}`);
  out.text('FPType', 'IFR');
  out.text('RouteType', (plan.cruiseFt ?? 0) >= 18_000 ? 'HighAlt' : 'LowAlt');
  out.text('CruisingAlt', cruise);
  out.text('DepartureID', from);
  out.text('DepartureLLA', first === undefined ? '' : writePlace(first.position, first.elevationFt ?? 0));
  out.text('DestinationID', to);
  out.text('DestinationLLA', last === undefined ? '' : writePlace(last.position, last.elevationFt ?? 0));
  out.text('Descr', `${from} to ${to}`);
  out.text('DepartureName', words.departureName ?? from);
  out.text('DestinationName', words.destinationName ?? to);
  out.open('AppVersion');
  out.text('AppVersionMajor', '11');
  out.text('AppVersionBuild', '282174');
  out.close('AppVersion');
  // A procedure is said on its waypoints. One that has none in the list is said on the airport at its end of the plan.
  const sidOn = plan.waypoints.some((waypoint) => waypoint.listedWith === 'sid') ? null : first;
  const starOn = plan.waypoints.some((waypoint) => waypoint.listedWith === 'star') ? null : last;
  const approachOn = plan.waypoints.some((waypoint) => waypoint.listedWith === 'approach') ? null : last;
  for (const waypoint of plan.waypoints) {
    writeWaypoint(out, plan, waypoint, form, nameOf(waypoint), () => {
      const departs = plan.sid !== null && (waypoint.listedWith === 'sid' || waypoint === sidOn);
      const arrives = plan.star !== null && (waypoint.listedWith === 'star' || waypoint === starOn) && !departs;
      const approaches = plan.approach !== null && plan.approach.type !== null && (waypoint.listedWith === 'approach' || waypoint === approachOn) && !departs;
      if (departs && plan.sid !== null) out.text('DepartureFP', plan.sid.name);
      if (arrives && plan.star !== null) out.text('ArrivalFP', plan.star.name);
      if (approaches && plan.approach !== null && plan.approach.suffix !== null) out.text('SuffixFP', plan.approach.suffix);
      if (approaches && plan.approach !== null && plan.approach.type !== null) out.text('ApproachTypeFP', plan.approach.type);
      // One runway to a waypoint: the departure's on its waypoints, the one landed on everywhere else.
      if (departs) writeRunway(out, plan.sid?.runway ?? null, form);
      else if (approaches) writeRunway(out, plan.approach?.runway ?? null, form);
      else if (arrives) writeRunway(out, plan.star?.runway ?? null, form);
    });
  }
  out.close('FlightPlan.FlightPlan');
  out.close('SimBase.Document');
  return out.join();
}
