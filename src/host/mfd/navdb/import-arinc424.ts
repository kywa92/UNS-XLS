/**
 * Reads an ARINC 424 file into a navigation database. The file this was built
 * on is the FAA's `FAACIFP18` (United States, free of charge, a new one every
 * 28 days); X-Plane reads the same file as one layer of its own data.
 *
 * The file is the user's own, and it is still read as somebody else's input:
 *
 *   - a piece at a time, never the whole file in memory;
 *   - a line longer than any record can be stops the import, and so does a file
 *     that does not begin as an ARINC 424 file does, or one of more than a gigabyte;
 *   - a place that cannot be right is left out and counted, and the import goes on;
 *   - an airway or a procedure of which one record cannot be right is left out
 *     whole, because one with a piece missing would lead somewhere else.
 *
 * The file is read twice. The first time takes the places: airports, runway
 * thresholds, VHF navaids, NDBs, waypoints and localizers. The second takes
 * what joins them: airways, and the legs of departures, arrivals and
 * approaches. A leg names its fix by identifier, and the fix may stand
 * anywhere in the file, also after the leg; so every place has to be known
 * before a leg can say which one it means.
 *
 * What is kept in memory is one short entry for each place taken (the FAA's
 * file: about 100,000). That is what a leg's fix is looked up in, and what
 * keeps a place that the file lists twice from going into the database twice.
 *
 * The DME of an ILS or MLS is filed among the VHF navaids. It is part of a
 * landing system and not a place to fly to, so the unit does not offer it as a
 * waypoint; but procedures measure from it, so it goes into the database for
 * them. Left out on purpose: everything under heliports.
 *
 * For what the map display shows:
 *
 *   - an airport's own record says who may use it and what its longest runway
 *     is made of, and a runway's record its length, width and displaced
 *     threshold. Between the two readings each airport is written with its
 *     runways;
 *   - what the file does not hold comes from a second source, when a folder of
 *     the public OurAirports files is given (ourairports.ts): the town an
 *     airport serves, the surface and lights of each runway, and the radio
 *     frequencies. An airport is joined to its entry there by its identifier
 *     and its position together, never by the identifier alone;
 *   - airspace: every part of a controlled or restrictive airspace is a shape
 *     of its own. An airspace of which one record cannot be right is left out
 *     whole, and so is a part that has no height;
 *   - the levels of service of an RNAV approach, which decide whether a unit
 *     without vertical guidance may fly it.
 */

import { createReadStream, existsSync } from 'node:fs';
import { mkdir, open, stat } from 'node:fs/promises';
import path from 'node:path';

import type { Position } from '../../../core/geo/position.ts';
import { distanceNm } from '../../../core/geo/position.ts';
import { airacDates } from '../../../core/mfd/navdb/airac.ts';
import type { ArincAirport, ArincAirspace, ArincAirwayFix, ArincHeader, ArincLeg, ArincPlace, ArincPlaceRef, ArincRunway } from '../../../core/mfd/navdb/arinc424.ts';
import { parseArincHeader, parseArincRecord } from '../../../core/mfd/navdb/arinc424.ts';
import type { NavBoundaryPoint, NavRunwayEnd } from '../../../core/mfd/navdb/navdata.ts';
import { pairRunways } from '../../../core/mfd/navdb/navdata.ts';
import type { PlaceKind } from '../../../core/mfd/navdb/routes.ts';
import type { NavDataInfo } from '../../../core/mfd/navdb/types.ts';
import type { NavAirspaceShape, NavFix, NavRef, NavRouteCounts, NavStoredKind } from './database.ts';
import { NavDatabaseWriter } from './database.ts';
import type { OurAirportsResult } from './ourairports.ts';
import { readOurAirports } from './ourairports.ts';

/** A record is 132 characters. A line much longer than that is not a line of this format. */
const LONGEST_LINE = 512;
/** The FAA's file is 53 MB, and a file for the whole world a few times that. */
const LARGEST_FILE_BYTES = 1024 * 1024 * 1024;
/** How much of the top of a file is looked at to find its header. */
const HEADER_BYTES = 8 * 1024;
const DAY_MS = 86_400_000;

/** An import that could not be made. The message says why, in words for the user. */
export class NavImportError extends Error {}

export interface ArincImportProgress {
  /** Bytes read so far, and to be read in all. The file is read twice, so the second is twice its size. */
  bytesRead: number;
  bytesTotal: number;
  /** Identifiers taken so far. */
  taken: number;
}

export interface ArincImportOptions {
  /** The ARINC 424 file. */
  file: string;
  /** Where the finished database goes. A file already there is replaced when the import has succeeded. */
  database: string;
  /**
   * A folder with the public OurAirports files (`airports.csv`, `runways.csv`, `airport-frequencies.csv`,
   * `regions.csv`), for what an ARINC 424 file of the FAA's does not hold: towns, runway surfaces and lights,
   * radio frequencies. Without it, or where a file is missing from it, the database is made without that.
   */
  ourAirports?: string | null;
  /** Called as the import advances, about a hundred times in all. */
  onProgress?: (progress: ArincImportProgress) => void;
  /** Stops the import. Nothing is left behind, and a database already at `database` is untouched. */
  signal?: AbortSignal;
  /** The clock, for the time of import. */
  now?: () => number;
}

export interface ArincImportResult {
  info: NavDataInfo;
  database: string;
  /** Lines of the file, headers included. */
  lines: number;
  /** Places taken: by the unit's kinds, and the DMEs of landing systems, which procedures name and the unit does not offer. */
  taken: Record<NavStoredKind, number>;
  /** Airways, procedures, legs and localizers taken, and the airways and procedures that were left out whole. */
  routes: NavRouteCounts;
  /** Records left out, by the reason. */
  leftOut: Record<string, number>;
  /** How often an airway or a leg names a place that the file does not hold. The airway or the leg is taken, without a position for that place. */
  placesNotHeld: { onAirways: number; asLegFix: number; asNavaid: number; asCenter: number };
  /** What was taken about airports and of airspace, and how much of it the second source gave. */
  details: {
    /** Airports that were found in the second source, of all that were taken. */
    airportsSupplemented: number;
    airportsWithTown: number;
    runwayEnds: number;
    runwayEndsWithSurface: number;
    frequencies: number;
    /** Shapes of airspace taken: one for each part of an airspace. */
    airspaces: number;
    /** Approaches of which the file lists the levels of service. */
    approachesWithService: number;
  };
  /** The second source, when a folder was given: which of its files were read, and which were not there or could not be used. */
  supplement: { folder: string; filesRead: string[]; filesMissing: Array<{ file: string; reason: string }> } | null;
  seconds: number;
}

function addDays(isoDate: string, days: number): string {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** What the data is, from the header at the top of the file. */
export function arincInfo(header: ArincHeader, fileLabel: string): NavDataInfo {
  const dates = airacDates(header.cycle);
  const effective = header.effective ?? dates?.effective ?? null;
  const faa = fileLabel.startsWith('FAACIFP');
  return {
    source: faa ? 'FAA CIFP' : 'ARINC 424',
    cycle: header.cycle,
    // The FAA's file covers the United States and what the FAA publishes procedures for around it.
    coverage: faa ? 'US' : 'WW',
    effective,
    // A cycle is in force for 28 days from the day the header gives, whatever the calendar of cycles says.
    expires: effective === null ? null : addDays(effective, 28),
  };
}

/**
 * Where the second source for an ARINC 424 file is looked for when nobody says: a folder `ourairports`
 * beside the file's own folder, which is where tools/dev-navdata.mjs puts the two. Null if there is none.
 */
export function ourAirportsBeside(file: string): string | null {
  const folder = path.resolve(path.dirname(path.resolve(file)), '..', 'ourairports');
  return existsSync(path.join(folder, 'airports.csv')) ? folder : null;
}

/** Read the header of an ARINC 424 file without reading the file. Null if it has none. */
export async function readArincHeader(file: string): Promise<{ header: ArincHeader; label: string } | null> {
  const handle = await open(file, 'r');
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(HEADER_BYTES), 0, HEADER_BYTES, 0);
    const lines = buffer.subarray(0, bytesRead).toString('latin1').split(/\r?\n/).filter((line) => line.startsWith('HDR'));
    const header = parseArincHeader(lines);
    if (header === null) return null;
    // The first header line names the file in columns 6 to 20.
    return { header, label: (lines[0] ?? '').slice(5, 20).trim() };
  } finally {
    await handle.close();
  }
}

/** The database's record for one place of the file. */
function toFix(record: ArincPlace): NavFix {
  const common = { ident: record.ident, region: record.region, area: record.area, position: record.position };
  switch (record.type) {
    case 'airport':
      return { ...common, kind: 'airport', airport: null, name: record.name || null, frequency: null, variation: record.variation, elevation: record.elevation, navaidClass: null };
    case 'runway':
      return { ...common, kind: 'runway', airport: record.airport, name: null, frequency: null, variation: null, elevation: record.thresholdElevation, navaidClass: null };
    case 'vhf':
      return {
        ...common,
        // The second character of the class says what measures distance: I, N and P are the DME of an ILS or MLS.
        kind: 'INP'.includes(record.navaidClass[1] ?? ' ') ? 'ils-dme' : 'vor',
        airport: record.airport,
        name: record.name || null,
        frequency: record.frequency,
        variation: record.declination,
        elevation: record.elevation,
        navaidClass: record.navaidClass,
      };
    case 'ndb':
      return { ...common, kind: 'ndb', airport: record.airport, name: record.name || null, frequency: record.frequency, variation: record.variation, elevation: null, navaidClass: record.navaidClass };
    case 'waypoint':
      return { ...common, kind: 'fix', airport: record.airport, name: record.name === '' || record.name === record.ident ? null : record.name, frequency: null, variation: record.variation, elevation: null, navaidClass: null };
  }
}

interface Held {
  id: number;
  airport: string | null;
  position: Position;
}

/**
 * Where the places of the file went, so that an airway or a leg can say which
 * row of the database it means by a name.
 */
class PlaceIndex {
  private readonly held = new Map<string, Held[]>();
  private readonly localizers = new Map<string, number>();

  add(fix: NavFix, id: number): void {
    // A leg names the DME of an ILS as it names any VHF navaid.
    const key = `${fix.kind === 'ils-dme' ? 'vor' : fix.kind} ${fix.ident} ${fix.region}`;
    const entry = { id, airport: fix.airport, position: fix.position };
    const list = this.held.get(key);
    if (list) list.push(entry);
    else this.held.set(key, [entry]);
  }

  addLocalizer(airport: string, ident: string, id: number): void {
    this.localizers.set(`${airport} ${ident}`, id);
  }

  /** Where an airport is, for choosing the nearer of two places of one name. */
  airport(ident: string, region: string): Position | null {
    return this.held.get(`airport ${ident} ${region}`)?.[0]?.position ?? null;
  }

  /**
   * The place a record means. `airport` is the airport of the procedure the
   * record belongs to (null for an airway): a runway or a terminal waypoint is
   * that airport's. Of several places that fit, the one nearest to `near`.
   */
  find(ref: ArincPlaceRef, airport: string | null, near: Position | null): NavRef & { position: Position | null } {
    const kind: PlaceKind = ref.kind === 'vhf' ? 'vor' : ref.kind === 'enroute-waypoint' || ref.kind === 'terminal-waypoint' ? 'fix' : ref.kind;
    const named = { ident: ref.ident, region: ref.region, kind };
    if (ref.kind === 'localizer') {
      const id = airport === null ? undefined : this.localizers.get(`${airport} ${ref.ident}`);
      return { ...named, fix: null, localizer: id ?? null, position: null };
    }
    const all = this.held.get(`${kind} ${ref.ident} ${ref.region}`) ?? [];
    let fitting = all;
    if (ref.kind === 'runway') fitting = all.filter((entry) => entry.airport === airport);
    else if (ref.kind === 'terminal-waypoint') {
      // The procedure's own airport first. A waypoint that serves two airports is filed under one of them only.
      const own = all.filter((entry) => entry.airport === airport);
      fitting = own.length > 0 ? own : all;
    } else if (ref.kind === 'enroute-waypoint') {
      const enroute = all.filter((entry) => entry.airport === null);
      fitting = enroute.length > 0 ? enroute : all;
    }
    let chosen = fitting[0];
    if (fitting.length > 1 && near !== null) {
      const from = near;
      chosen = fitting.reduce((best, entry) => (distanceNm(from, entry.position) < distanceNm(from, best.position) ? entry : best));
    }
    return { ...named, fix: chosen?.id ?? null, position: chosen?.position ?? null };
  }
}

/** The lines of a file, a piece of the file at a time. Stops the import at a line no record could be. */
async function* linesOf(file: string, signal: AbortSignal | undefined, onBytes: (bytes: number) => void): AsyncGenerator<string> {
  let rest = '';
  for await (const chunk of createReadStream(file, { encoding: 'latin1', ...(signal ? { signal } : {}) })) {
    const text = rest + (chunk as string);
    let start = 0;
    for (let end = text.indexOf('\n', start); end !== -1; end = text.indexOf('\n', start)) {
      if (end - start > LONGEST_LINE) throw new NavImportError('The file has a line far longer than an ARINC 424 record. It is not an ARINC 424 file.');
      yield text.slice(start, end);
      start = end + 1;
    }
    rest = text.slice(start);
    if (rest.length > LONGEST_LINE) throw new NavImportError('The file has a line far longer than an ARINC 424 record. It is not an ARINC 424 file.');
    onBytes((chunk as string).length); // latin1: one character is one byte
  }
  if (rest !== '') yield rest; // a last line with no line end after it
}

/** Import one ARINC 424 file. Rejects with a NavImportError that says, in plain words, why it could not. */
export async function importArinc424(options: ArincImportOptions): Promise<ArincImportResult> {
  const now = options.now ?? Date.now;
  const started = now();
  const file = options.file;

  let size: number;
  let changed: Date;
  try {
    const details = await stat(file);
    if (!details.isFile()) throw new NavImportError('That is not a file.');
    size = details.size;
    changed = details.mtime;
  } catch (error) {
    if (error instanceof NavImportError) throw error;
    throw new NavImportError('The file cannot be read.');
  }
  if (size > LARGEST_FILE_BYTES) throw new NavImportError('The file is larger than any ARINC 424 file should be.');

  const top = await readArincHeader(file).catch(() => null);
  if (top === null) throw new NavImportError('The file does not begin as an ARINC 424 file does, with a header that names its cycle.');
  const info = arincInfo(top.header, top.label);

  await mkdir(path.dirname(options.database), { recursive: true });
  const writer = new NavDatabaseWriter(options.database);
  const taken: Record<NavStoredKind, number> = { airport: 0, runway: 0, marker: 0, vor: 0, ndb: 0, fix: 0, 'ils-dme': 0 };
  const leftOut: Record<string, number> = {};
  const count = (reason: string): void => {
    leftOut[reason] = (leftOut[reason] ?? 0) + 1;
  };
  const placesNotHeld = { onAirways: 0, asLegFix: 0, asNavaid: 0, asCenter: 0 };
  const index = new PlaceIndex();
  const seen = new Set<string>();
  let lines = 0;
  const details: ArincImportResult['details'] = { airportsSupplemented: 0, airportsWithTown: 0, runwayEnds: 0, runwayEndsWithSurface: 0, frequencies: 0, airspaces: 0, approachesWithService: 0 };
  /** The airports and runway ends taken at the first reading, each with its row of the database. */
  const airports: Array<{ row: number; record: ArincAirport }> = [];
  const runwayEnds = new Map<string, Array<{ row: number; record: ArincRunway }>>();
  const ofAirport = (airport: string, region: string): string => `${airport} ${region}`;

  let bytesRead = 0;
  let nextReport = 0;
  const onBytes = (bytes: number): void => {
    bytesRead += bytes;
    if (options.onProgress && bytesRead >= nextReport) {
      options.onProgress({ bytesRead, bytesTotal: size * 2, taken: writer.count });
      nextReport = bytesRead + size / 50;
    }
  };

  // ------------------------------------------------------- the first reading: places
  const takePlace = (line: string): void => {
    lines++;
    const record = parseArincRecord(line);
    if (record === null) return;
    if (record.type === 'refused') {
      // What joins places is counted at the second reading, where it is dealt with.
      if (record.what === 'airway' || record.what === 'leg') return;
      count(record.what === 'line' ? 'a line too short to be a record' : `${record.what}: not usable`);
      return;
    }
    if (record.type === 'airway' || record.type === 'leg' || record.type === 'airspace' || record.type === 'approach-service') return;
    if (record.type === 'localizer') {
      const { type: _type, area: _area, ...localizer } = record;
      index.addLocalizer(record.airport, record.ident, writer.addLocalizer(localizer));
      return;
    }
    const fix = toFix(record);
    // A place can be filed twice: a locator as an enroute and as a terminal NDB, at the same spot. Roughly ten metres apart is the same spot.
    const key = `${fix.kind} ${fix.ident} ${Math.round(fix.position.lat * 1e4)} ${Math.round(fix.position.lon * 1e4)}${fix.kind === 'runway' ? ` ${fix.airport}` : ''}`;
    if (seen.has(key)) {
      count('the same place filed twice');
      return;
    }
    seen.add(key);
    const row = writer.add(fix);
    index.add(fix, row);
    taken[fix.kind]++;
    if (record.type === 'airport') airports.push({ row, record });
    else if (record.type === 'runway') {
      const own = ofAirport(record.airport, record.region);
      const list = runwayEnds.get(own);
      if (list) list.push({ row, record });
      else runwayEnds.set(own, [{ row, record }]);
    }
  };

  // ------------------------------------- between the readings: each airport with its runways
  let supplement: OurAirportsResult | null = null;

  const describeAirports = (): void => {
    for (const { row, record } of airports) {
      const more = supplement?.index.find(record.ident, record.position) ?? null;
      const ends: NavRunwayEnd[] = [];
      for (const { row: endRow, record: runway } of runwayEnds.get(ofAirport(record.ident, record.region)) ?? []) {
        // `RW02L` here is `02L` there. A runway that is closed there is believed about its surface only if no open one has that end.
        const number = runway.ident.slice(2);
        const there = more?.runways.find((each) => !each.closed && each.ends.includes(number)) ?? more?.runways.find((each) => each.ends.includes(number)) ?? null;
        const end: NavRunwayEnd = {
          ident: runway.ident,
          position: runway.position,
          lengthFeet: runway.lengthFeet,
          widthFeet: runway.widthFeet,
          bearing: runway.bearing,
          bearingIsTrue: runway.bearingIsTrue,
          elevation: runway.thresholdElevation,
          displacedFeet: runway.displacedThresholdFeet,
          surface: there?.surface ?? null,
          lighted: there?.lighted ?? null,
        };
        const { ident: _ident, position: _position, elevation: _elevation, ...detail } = end;
        writer.addRunwayEnd(endRow, detail);
        ends.push(end);
        details.runwayEnds++;
        if (end.surface !== null) details.runwayEndsWithSurface++;
      }
      const frequencies = (more?.frequencies ?? []).map((frequency) => ({ kind: frequency.kind, description: frequency.description, mhz: frequency.mhz }));
      writer.addAirport(row, {
        city: more?.city ?? null,
        state: more?.regionName ?? null,
        use: record.use,
        ifr: record.ifr,
        // A tower is known by its frequency. Where the second source does not know the airport, nothing is known of a tower.
        towered: more === null ? null : frequencies.some((frequency) => frequency.kind === 'TWR'),
        longestRunwayFeet: record.longestRunwayFeet,
        longestRunwaySurface: record.longestRunwaySurface,
        runways: pairRunways(ends, record.variation).map((runway) => ({ lengthFeet: runway.lengthFeet, surface: runway.surface })),
      });
      writer.addFrequencies(row, frequencies);
      details.frequencies += frequencies.length;
      if (more !== null) details.airportsSupplemented++;
      if ((more?.city ?? null) !== null) details.airportsWithTown++;
    }
  };

  // ------------------------------------------------------------------- airspace
  type Part = { shape: Omit<NavAirspaceShape, 'points'>; points: NavBoundaryPoint[]; closed: boolean; sequence: number };
  /** The airspace whose records are being read. It is written when the next one begins, whole or not at all. */
  let airspace: { key: string; spoiled: boolean; parts: Part[] } | null = null;
  const spoiledAirspaces = new Set<string>();
  const airspaceKey = (of: { airspace: string; region: string; code: string; designation: string }): string => `${of.airspace} ${of.region} ${of.code} ${of.designation}`;

  const finishAirspace = (): void => {
    const finished = airspace;
    airspace = null;
    if (finished === null) return;
    if (finished.spoiled || spoiledAirspaces.has(finished.key)) {
      count('airspace: left out whole, because a record of it cannot be right');
      return;
    }
    for (const part of finished.parts) {
      const { upper } = part.shape;
      if (!part.closed) count('airspace: a part whose boundary does not close');
      // Some parts are filed from the ground up to no height above it. Whatever they are for, there is no airspace in them.
      else if (upper !== null && upper.kind === 'altitude' && upper.above === 'agl' && upper.feet <= 0) count('airspace: a part with no height');
      else if (writer.addAirspace({ ...part.shape, points: part.points }) === null) count('airspace: a part whose boundary is not one');
      else details.airspaces++;
    }
  };

  const takeAirspace = (record: ArincAirspace): void => {
    const key = airspaceKey(record);
    if (airspace === null || airspace.key !== key) {
      finishAirspace();
      airspace = { key, spoiled: false, parts: [] };
    }
    let part = airspace.parts.at(-1);
    if (part === undefined || part.closed || part.shape.part !== record.part) {
      // A part begins with the record that carries its limits and its name.
      const { airspace: kind, code, classification, designation, region, name, lower, upper } = record;
      part = { shape: { kind, code, classification, designation, part: record.part, name, lower, upper, region }, points: [], closed: false, sequence: -1 };
      airspace.parts.push(part);
    } else if (record.sequence <= part.sequence) {
      // Points that are not in the order of the boundary would draw another shape.
      airspace.spoiled = true;
    }
    part.sequence = record.sequence;
    part.points.push({ via: record.via, position: record.position, arcCenter: record.arcCenter, arcRadius: record.arcRadius });
    if (record.ends) part.closed = true;
  };

  // ----------------------------------------- the second reading: what joins the places
  /** The fix of an airway that came before this one, while the airway goes on from it. */
  let before: { record: ArincAirwayFix; ref: NavRef & { position: Position | null } } | null = null;

  const takeAirwayFix = (record: ArincAirwayFix): void => {
    const sameAirway = before !== null && before.record.ident === record.ident && before.record.area === record.area;
    if (sameAirway && before !== null && record.sequence <= before.record.sequence) {
      // A file whose fixes are not in the order of the airway cannot be read as one.
      writer.spoilAirway(record.ident);
      count('airway: its fixes are out of order');
    }
    const ref = index.find(record.fix, null, sameAirway ? (before?.ref.position ?? null) : null);
    if (ref.fix === null) placesNotHeld.onAirways++;
    if (sameAirway && before !== null && !before.record.ends) {
      const from = before.record;
      const { position: _from, ...fromRef } = before.ref;
      const { position: _to, ...toRef } = ref;
      writer.addAirwaySegment({
        airway: record.ident,
        area: record.area,
        sequence: from.sequence,
        from: fromRef,
        to: toRef,
        routeType: from.routeType,
        level: from.level,
        direction: from.direction,
        course: from.courseOut,
        courseAtEnd: record.courseIn,
        distance: from.distance,
        minimumAltitude: from.minimumAltitude,
        minimumAltitude2: from.minimumAltitude2,
        maximumAltitude: from.maximumAltitude,
      });
    }
    before = { record, ref };
  };

  /** The leg before this one, to see that the legs of a part come in their order. */
  let lastLeg: { part: string; sequence: number } | null = null;

  const takeLeg = (record: ArincLeg): void => {
    const procedure = { airport: record.airport, region: record.region, kind: record.procedure, ident: record.ident };
    const part = `${record.procedure} ${record.airport} ${record.region} ${record.ident} ${record.routeType} ${record.transition}`;
    if (lastLeg !== null && lastLeg.part === part && record.sequence <= lastLeg.sequence) {
      writer.spoilProcedure(procedure);
      count('procedure: its legs are out of order');
    }
    lastLeg = { part, sequence: record.sequence };

    const near = index.airport(record.airport, record.region);
    const resolve = (ref: ArincPlaceRef | null, tally: 'asLegFix' | 'asNavaid' | 'asCenter'): NavRef | null => {
      if (ref === null) return null;
      const { position: _position, ...found } = index.find(ref, record.airport, near);
      if (found.fix === null && (found.localizer ?? null) === null) placesNotHeld[tally]++;
      return found;
    };
    const { type: _type, procedure: _kind, airport: _airport, region: _region, area: _area, ident: _ident, fix, navaid, center, ...leg } = record;
    writer.addLeg(procedure, { ...leg, fix: resolve(fix, 'asLegFix'), navaid: resolve(navaid, 'asNavaid'), center: resolve(center, 'asCenter') });
  };

  const takeRoute = (line: string): void => {
    const record = parseArincRecord(line);
    if (record === null) return;
    if (record.type === 'refused') {
      if (record.what === 'airspace') {
        // Counted at the first reading. The records of an airspace stand together: one that does not say which
        // airspace it belongs to belongs to the one being read.
        if (record.airspaceOf !== undefined) spoiledAirspaces.add(airspaceKey(record.airspaceOf));
        else if (airspace !== null) (airspace as { spoiled: boolean }).spoiled = true;
        return;
      }
      if (record.what !== 'airway' && record.what !== 'leg') return;
      count(`${record.what}: not usable`);
      // One record that cannot be read spoils the whole of what it belongs to.
      if (record.airway !== undefined) writer.spoilAirway(record.airway);
      if (record.procedure !== undefined) writer.spoilProcedure(record.procedure);
      return;
    }
    if (record.type === 'airway') takeAirwayFix(record);
    else if (record.type === 'leg') takeLeg(record);
    else if (record.type === 'airspace') takeAirspace(record);
    else if (record.type === 'approach-service') {
      writer.setService({ airport: record.airport, region: record.region, kind: 'approach', ident: record.ident }, record.authorised);
      details.approachesWithService++;
    }
  };

  let routes: NavRouteCounts;
  try {
    for await (const line of linesOf(file, options.signal, onBytes)) takePlace(line);
    if (writer.count === 0) throw new NavImportError('The file holds no airport, navaid or waypoint that could be read.');
    if (options.ourAirports) supplement = await readOurAirports(options.ourAirports, options.signal ? { signal: options.signal } : {});
    describeAirports();
    for await (const line of linesOf(file, options.signal, onBytes)) takeRoute(line);
    finishAirspace();

    routes = writer.finish(info, {
      importedAt: new Date(now()).toISOString(),
      fileName: path.basename(file),
      fileBytes: size,
      fileChanged: changed.toISOString(),
    });
    options.onProgress?.({ bytesRead: size * 2, bytesTotal: size * 2, taken: writer.count });
  } catch (error) {
    writer.abandon();
    if (error instanceof NavImportError) throw error;
    if (options.signal?.aborted) throw new NavImportError('The import was stopped.');
    throw new NavImportError('The file could not be read to its end.');
  }

  const second = supplement as OurAirportsResult | null;
  return {
    info,
    database: options.database,
    lines,
    taken,
    routes,
    leftOut,
    placesNotHeld,
    details,
    supplement: second === null || !options.ourAirports ? null : { folder: options.ourAirports, filesRead: second.filesRead, filesMissing: second.filesMissing },
    seconds: (now() - started) / 1000,
  };
}
