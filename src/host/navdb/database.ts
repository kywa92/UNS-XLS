/**
 * The navigation database: one file of SQLite for one source and one cycle.
 *
 * The file is a cache. Everything in it was read from files the user already
 * has (a simulator's navigation data, the FAA's file), so it can be thrown away
 * and built again at any time. That is why its layout has a version and no way
 * of being upgraded: a file of another version is refused, and the importer
 * makes a new one.
 *
 * Two classes:
 *
 *   NavDatabaseWriter  fills a new file. It writes beside the target and puts the
 *                      finished file in its place in one step, so that an import
 *                      that is interrupted leaves no half database behind.
 *   NavDatabase        opens a finished file, read-only, and is the unit's
 *                      `NavSource`. It never throws at the unit: a file is
 *                      somebody else's input even when this program wrote it,
 *                      and a damaged one finds nothing and says so once in the log.
 *
 * Tables, layout version 3 (the columns are in PROTOCOL.md, section 6.1):
 *
 *   meta            key, value: `schema`, and what the data is (source, cycle, coverage,
 *                   effective, expires), when it was read and from what file
 *   fix             every identifier that can be typed: ident, kind (the unit's own kinds:
 *                   airport, runway, marker, vor, ndb, fix; and ils-dme, which procedures
 *                   name and the unit does not offer), ICAO region, area, the airport it
 *                   belongs to, latitude, longitude, the one-degree cell it lies in, name,
 *                   frequency (MHz, or kHz for an NDB), variation, elevation in feet, navaid class,
 *                   and for an airport the length of its longest runway in feet and what that
 *                   runway is made of (for a runway, its own length)
 *   airway_segment  one stretch of an airway, from a fix to the next
 *   procedure, leg  departures, arrivals and approaches, and their legs as published
 *   localizer       the localizers that approaches name
 *
 * A segment or a leg names its places twice: by identifier, region and kind, as
 * the source does, and by the row of `fix` (or `localizer`) that the importer found
 * for them. The second is null when the source names a place it does not hold.
 *
 * A procedure is all of its legs or it is nothing. The writer drops a procedure of
 * which a leg could not be read (`spoilProcedure`), and the reader gives none of a
 * procedure of which a row cannot be right.
 */

import { renameSync, rmSync } from 'node:fs';
import type { StatementSync } from 'node:sqlite';
import { DatabaseSync } from 'node:sqlite';

import type { Position } from '../../core/geo/position.ts';
import { distanceNm } from '../../core/geo/position.ts';
import { cellsWithin, gridCell } from '../../core/navdb/grid.ts';
import { regionLabel } from '../../core/navdb/regions.ts';
import type { AirwaySegment, LegPath, Localizer, PlaceKind, PlaceRef, Procedure, ProcedureKind, ProcedureLeg, ProcedurePart, ProcedureSummary } from '../../core/navdb/routes.ts';
import { LEG_PATHS } from '../../core/navdb/routes.ts';
import type { AirportLimits, NavDataInfo, NavSource, WaypointKind, WaypointRecord } from '../../core/navdb/types.ts';

export { gridCell } from '../../core/navdb/grid.ts';

/** Raised when the layout of the file changes. A file with another number is not opened. */
export const NAV_SCHEMA_VERSION = 3;

/**
 * The most same-named waypoints the unit is given, nearest first. Named fixes
 * and navaids repeat a few times round the world; a runway identifier typed by
 * itself (`RW18`) exists at more than a thousand airports in the United States alone,
 * and nobody steps through those.
 */
export const MOST_SAME_NAMED = 99;

const SCHEMA = `
create table meta (key text primary key, value text not null) strict;
create table fix (
  id integer primary key,
  ident text not null,
  kind text not null,
  region text not null,
  area text not null,
  airport text,
  lat real not null,
  lon real not null,
  cell integer not null,
  name text,
  frequency real,
  variation real,
  elevation real,
  class text,
  runway_length integer,
  runway_surface text
) strict;
create table airway_segment (
  airway text not null,
  area text not null,
  seq integer not null,
  from_ident text not null,
  from_region text not null,
  from_kind text not null,
  from_fix integer,
  to_ident text not null,
  to_region text not null,
  to_kind text not null,
  to_fix integer,
  route_type text not null,
  level text not null,
  direction text not null,
  course real,
  course_at_end real,
  distance real,
  min_altitude integer,
  min_altitude2 integer,
  max_altitude integer
) strict;
create table procedure (
  id integer primary key,
  airport text not null,
  region text not null,
  kind text not null,
  ident text not null
) strict;
create table leg (
  procedure integer not null,
  route_type text not null,
  transition text not null,
  seq integer not null,
  path text not null,
  fix_ident text,
  fix_region text,
  fix_kind text,
  fix integer,
  description text not null,
  turn text,
  turn_flown integer not null,
  rnp real,
  navaid_ident text,
  navaid_region text,
  navaid_kind text,
  navaid integer,
  navaid_localizer integer,
  arc_radius real,
  theta real,
  rho real,
  course real,
  course_true integer not null,
  distance real,
  hold_minutes real,
  altitude_description text not null,
  altitude1 integer,
  altitude2 integer,
  transition_altitude integer,
  speed_limit integer,
  speed_description text not null,
  vertical_angle real,
  center_ident text,
  center_region text,
  center_kind text,
  center integer,
  multiple_code text not null,
  gnss text not null,
  qualifier1 text not null,
  qualifier2 text not null
) strict;
create table localizer (
  id integer primary key,
  airport text not null,
  region text not null,
  ident text not null,
  category text not null,
  frequency real not null,
  runway text not null,
  lat real not null,
  lon real not null,
  bearing real,
  bearing_true integer not null,
  gs_lat real,
  gs_lon real,
  gs_angle real,
  declination real,
  crossing_height integer
) strict;
`;

/** Made after the rows are in: filling a table and then indexing it is much the faster order. */
const INDEXES = `
create index fix_ident on fix (ident);
create index fix_airport on fix (airport, kind);
create index fix_cell on fix (cell, kind);
create index airway_segment_airway on airway_segment (airway, area, seq);
create index procedure_airport on procedure (airport, kind, ident);
create index leg_procedure on leg (procedure);
create index localizer_airport on localizer (airport, ident);
`;

const SEGMENT_COLUMNS = [
  'airway', 'area', 'seq', 'from_ident', 'from_region', 'from_kind', 'from_fix', 'to_ident', 'to_region', 'to_kind', 'to_fix',
  'route_type', 'level', 'direction', 'course', 'course_at_end', 'distance', 'min_altitude', 'min_altitude2', 'max_altitude',
] as const;
const LEG_COLUMNS = [
  'procedure', 'route_type', 'transition', 'seq', 'path', 'fix_ident', 'fix_region', 'fix_kind', 'fix', 'description', 'turn', 'turn_flown', 'rnp',
  'navaid_ident', 'navaid_region', 'navaid_kind', 'navaid', 'navaid_localizer', 'arc_radius', 'theta', 'rho', 'course', 'course_true', 'distance',
  'hold_minutes', 'altitude_description', 'altitude1', 'altitude2', 'transition_altitude', 'speed_limit', 'speed_description', 'vertical_angle',
  'center_ident', 'center_region', 'center_kind', 'center', 'multiple_code', 'gnss', 'qualifier1', 'qualifier2',
] as const;
const LOCALIZER_COLUMNS = [
  'airport', 'region', 'ident', 'category', 'frequency', 'runway', 'lat', 'lon', 'bearing', 'bearing_true', 'gs_lat', 'gs_lon', 'gs_angle', 'declination', 'crossing_height',
] as const;

function insertInto(table: string, columns: readonly string[]): string {
  return `insert into ${table} (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`;
}

/** The kinds of waypoint a database holds: all of the unit's but the pilot's own. */
export type NavFixKind = Exclude<WaypointKind, 'pilot'>;
const FIX_KINDS: ReadonlySet<string> = new Set<NavFixKind>(['airport', 'runway', 'marker', 'vor', 'ndb', 'fix']);
/**
 * What a row of `fix` can be. Besides the unit's kinds there is the DME of an
 * ILS: procedures measure from it ("heading 196 until 1 mile from I-SNA"), so
 * it has to be in the database, but it is not a place to fly to, and looking
 * an identifier up passes it over.
 */
export type NavStoredKind = NavFixKind | 'ils-dme';

/** One place, as an importer hands it over: an identifier that can be typed, or the DME of an ILS. */
export interface NavFix {
  ident: string;
  kind: NavStoredKind;
  /** ICAO region, two characters, or empty. */
  region: string;
  /** The area the source files it under, or empty. */
  area: string;
  /** The airport a runway, marker, terminal waypoint or terminal navaid belongs to. */
  airport: string | null;
  position: Position;
  name: string | null;
  /** MHz for a VHF navaid, kHz for an NDB. */
  frequency: number | null;
  /** Magnetic variation or station declination in degrees, east positive. */
  variation: number | null;
  /** Feet. */
  elevation: number | null;
  /** The source's own class for a navaid, kept for what will draw it. */
  navaidClass: string | null;
  /** Feet: for an airport the length of its longest runway, for a runway its own. */
  runwayFeet: number | null;
  /** For an airport, what its longest runway is made of: `H` hard, `S` soft, `W` water. Null where the source does not say. */
  runwaySurface: string | null;
}

/** A place that a segment or a leg names, as an importer hands it over. */
export interface NavRef {
  ident: string;
  region: string;
  kind: PlaceKind;
  /** The row of `fix` that is this place, where the importer found one. */
  fix: number | null;
  /** The row of `localizer`, for a localizer the importer found. */
  localizer?: number | null;
}

export interface NavAirwaySegment extends Omit<AirwaySegment, 'from' | 'to'> {
  area: string;
  /** The source's own number for the fix the segment starts from. */
  sequence: number;
  from: NavRef;
  to: NavRef;
}

/** What makes a procedure the one it is. */
export interface NavProcedureKey {
  airport: string;
  region: string;
  kind: ProcedureKind;
  ident: string;
}

export interface NavLeg extends Omit<ProcedureLeg, 'fix' | 'navaid' | 'center'> {
  routeType: string;
  transition: string;
  fix: NavRef | null;
  navaid: NavRef | null;
  center: NavRef | null;
}

export interface NavLocalizer extends Localizer {
  region: string;
}

/** What a finished database holds besides its places, and what was dropped on the way. */
export interface NavRouteCounts {
  airways: number;
  airwaySegments: number;
  sids: number;
  stars: number;
  approaches: number;
  legs: number;
  localizers: number;
  /** Airways and procedures that were left out whole because a part of them could not be read. */
  airwaysDropped: number;
  proceduresDropped: number;
}

/** What the importer records about the file it read. */
export interface NavImportRecord {
  /** When the import was made, as an ISO time. */
  importedAt: string;
  /** The file's name without its folder, its size in bytes and its time of last change. */
  fileName: string;
  fileBytes: number;
  fileChanged: string;
}

function isPosition(position: Position): boolean {
  return Number.isFinite(position.lat) && Number.isFinite(position.lon) && Math.abs(position.lat) <= 90 && Math.abs(position.lon) <= 180;
}

// ------------------------------------------------------------------ writing

export class NavDatabaseWriter {
  /** How many identifiers have been added. */
  count = 0;
  private readonly file: string;
  private readonly part: string;
  private readonly db: DatabaseSync;
  private readonly insert: StatementSync;
  private readonly insertSegment: StatementSync;
  private readonly insertProcedure: StatementSync;
  private readonly insertLeg: StatementSync;
  private readonly insertLocalizer: StatementSync;
  /** The row of each procedure that has a leg so far. */
  private readonly procedureIds = new Map<string, number>();
  private readonly spoiledProcedures = new Set<string>();
  private readonly spoiledAirways = new Set<string>();
  private open = true;

  /** Start a new database that will end up at `file`. Whatever is there stays until `finish`. */
  constructor(file: string) {
    this.file = file;
    this.part = `${file}.part`;
    rmSync(this.part, { force: true });
    this.db = new DatabaseSync(this.part);
    // No journal and no waiting for the disk: if this is interrupted the part file is thrown away, not repaired.
    this.db.exec('pragma journal_mode = off; pragma synchronous = off;');
    this.db.exec(SCHEMA);
    this.db.exec('begin');
    this.insert = this.db.prepare(
      'insert into fix (ident, kind, region, area, airport, lat, lon, cell, name, frequency, variation, elevation, class, runway_length, runway_surface) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    this.insertSegment = this.db.prepare(insertInto('airway_segment', SEGMENT_COLUMNS));
    this.insertProcedure = this.db.prepare('insert into procedure (airport, region, kind, ident) values (?, ?, ?, ?)');
    this.insertLeg = this.db.prepare(insertInto('leg', LEG_COLUMNS));
    this.insertLocalizer = this.db.prepare(insertInto('localizer', LOCALIZER_COLUMNS));
  }

  private mustBeOpen(): void {
    if (!this.open) throw new Error('this database is finished');
  }

  private static key(procedure: NavProcedureKey): string {
    return `${procedure.kind} ${procedure.airport} ${procedure.region} ${procedure.ident}`;
  }

  /** One identifier that can be typed. Returns the number of its row, by which a segment or a leg can name it. */
  add(fix: NavFix): number {
    this.mustBeOpen();
    if (!isPosition(fix.position)) throw new RangeError(`${fix.ident} has a position that is not on the earth`);
    const row = this.insert.run(
      fix.ident,
      fix.kind,
      fix.region,
      fix.area,
      fix.airport,
      fix.position.lat,
      fix.position.lon,
      gridCell(fix.position),
      fix.name,
      fix.frequency,
      fix.variation,
      fix.elevation,
      fix.navaidClass,
      fix.runwayFeet === null ? null : Math.round(fix.runwayFeet),
      fix.runwaySurface,
    );
    this.count++;
    return Number(row.lastInsertRowid);
  }

  /** A localizer. Returns the number of its row. */
  addLocalizer(given: NavLocalizer): number {
    this.mustBeOpen();
    if (!isPosition(given.position)) throw new RangeError(`${given.ident} has a position that is not on the earth`);
    const glideSlope = given.glideSlope !== null && isPosition(given.glideSlope) ? given.glideSlope : null;
    const row = this.insertLocalizer.run(
      given.airport,
      given.region,
      given.ident,
      given.category,
      given.frequency,
      given.runway,
      given.position.lat,
      given.position.lon,
      given.bearing,
      given.bearingIsTrue ? 1 : 0,
      glideSlope?.lat ?? null,
      glideSlope?.lon ?? null,
      given.glideSlopeAngle,
      given.declination,
      given.crossingHeight,
    );
    return Number(row.lastInsertRowid);
  }

  /** One stretch of an airway. A stretch of an airway that has been spoiled is not taken. */
  addAirwaySegment(segment: NavAirwaySegment): void {
    this.mustBeOpen();
    if (this.spoiledAirways.has(segment.airway)) return;
    this.insertSegment.run(
      segment.airway,
      segment.area,
      segment.sequence,
      segment.from.ident,
      segment.from.region,
      segment.from.kind,
      segment.from.fix,
      segment.to.ident,
      segment.to.region,
      segment.to.kind,
      segment.to.fix,
      segment.routeType,
      segment.level,
      segment.direction,
      segment.course,
      segment.courseAtEnd,
      segment.distance,
      segment.minimumAltitude,
      segment.minimumAltitude2,
      segment.maximumAltitude,
    );
  }

  /** One leg of a procedure, in the order the procedure is flown. A leg of a procedure that has been spoiled is not taken. */
  addLeg(procedure: NavProcedureKey, leg: NavLeg): void {
    this.mustBeOpen();
    const key = NavDatabaseWriter.key(procedure);
    if (this.spoiledProcedures.has(key)) return;
    let id = this.procedureIds.get(key);
    if (id === undefined) {
      id = Number(this.insertProcedure.run(procedure.airport, procedure.region, procedure.kind, procedure.ident).lastInsertRowid);
      this.procedureIds.set(key, id);
    }
    this.insertLeg.run(
      id,
      leg.routeType,
      leg.transition,
      leg.sequence,
      leg.path,
      leg.fix?.ident ?? null,
      leg.fix?.region ?? null,
      leg.fix?.kind ?? null,
      leg.fix?.fix ?? null,
      leg.description,
      leg.turn,
      leg.turnMustBeFlown ? 1 : 0,
      leg.rnp,
      leg.navaid?.ident ?? null,
      leg.navaid?.region ?? null,
      leg.navaid?.kind ?? null,
      leg.navaid?.fix ?? null,
      leg.navaid?.localizer ?? null,
      leg.arcRadius,
      leg.theta,
      leg.rho,
      leg.course,
      leg.courseIsTrue ? 1 : 0,
      leg.distance,
      leg.holdMinutes,
      leg.altitudeDescription,
      leg.altitude1,
      leg.altitude2,
      leg.transitionAltitude,
      leg.speedLimit,
      leg.speedDescription,
      leg.verticalAngle,
      leg.center?.ident ?? null,
      leg.center?.region ?? null,
      leg.center?.kind ?? null,
      leg.center?.fix ?? null,
      leg.multipleCode,
      leg.gnssIndicator,
      leg.qualifier1,
      leg.qualifier2,
    );
  }

  /**
   * A part of this procedure could not be read. None of it goes into the
   * database: what was added is taken out again at the end, and what is still
   * to come is not taken. A procedure with a leg missing is worse than none.
   */
  spoilProcedure(procedure: NavProcedureKey): void {
    this.spoiledProcedures.add(NavDatabaseWriter.key(procedure));
  }

  /** The same for an airway, in every part of the world it is filed under. */
  spoilAirway(airway: string): void {
    this.spoiledAirways.add(airway);
  }

  /** Write what the data is, take out what was spoiled, index it, and put the file in its place. */
  finish(info: NavDataInfo, record: NavImportRecord): NavRouteCounts {
    this.mustBeOpen();
    const meta = this.db.prepare('insert into meta (key, value) values (?, ?)');
    const values: Record<string, string | null> = {
      schema: String(NAV_SCHEMA_VERSION),
      source: info.source,
      cycle: info.cycle,
      coverage: info.coverage,
      effective: info.effective,
      expires: info.expires,
      imported: record.importedAt,
      file: record.fileName,
      fileBytes: String(record.fileBytes),
      fileChanged: record.fileChanged,
    };
    for (const [key, value] of Object.entries(values)) if (value !== null) meta.run(key, value);
    this.db.exec('commit');
    this.db.exec(INDEXES);

    // What was spoiled goes out whole, now that there are indexes to find it by.
    this.db.exec('begin');
    const removeLegs = this.db.prepare('delete from leg where procedure = ?');
    const removeProcedure = this.db.prepare('delete from procedure where id = ?');
    for (const key of this.spoiledProcedures) {
      const id = this.procedureIds.get(key);
      if (id === undefined) continue;
      removeLegs.run(id);
      removeProcedure.run(id);
    }
    const removeSegments = this.db.prepare('delete from airway_segment where airway = ?');
    for (const airway of this.spoiledAirways) removeSegments.run(airway);
    this.db.exec('commit');
    this.db.exec('analyze');

    const counts = routeCounts(this.db);
    this.open = false;
    this.db.close();
    renameSync(this.part, this.file);
    return { ...counts, airwaysDropped: this.spoiledAirways.size, proceduresDropped: this.spoiledProcedures.size };
  }

  /** Give up: nothing is left of what was written, and the file that was there before is untouched. */
  abandon(): void {
    if (!this.open) return;
    this.open = false;
    try {
      this.db.close();
    } catch {
      // closing a database that failed half-way may fail too; the part file goes either way
    }
    rmSync(this.part, { force: true });
  }
}

/** How many airways, procedures, legs and localizers a database holds. */
function routeCounts(db: DatabaseSync): Omit<NavRouteCounts, 'airwaysDropped' | 'proceduresDropped'> {
  const one = (sql: string): number => {
    const value = (db.prepare(sql).get() as Record<string, unknown> | undefined)?.['n'];
    return typeof value === 'number' ? value : 0;
  };
  const byKind = new Map<string, number>();
  for (const row of db.prepare('select kind, count(*) as n from procedure group by kind').all()) {
    const { kind, n } = row as Record<string, unknown>;
    if (typeof kind === 'string' && typeof n === 'number') byKind.set(kind, n);
  }
  return {
    airways: one('select count(distinct airway) as n from airway_segment'),
    airwaySegments: one('select count(*) as n from airway_segment'),
    sids: byKind.get('sid') ?? 0,
    stars: byKind.get('star') ?? 0,
    approaches: byKind.get('approach') ?? 0,
    legs: one('select count(*) as n from leg'),
    localizers: one('select count(*) as n from localizer'),
  };
}

// ------------------------------------------------------------------ reading

/** A file that cannot be used as a navigation database. The message says why, in words for the user. */
export class NavDatabaseError extends Error {}

interface FixRow {
  ident: string;
  kind: NavFixKind;
  region: string;
  airport: string | null;
  lat: number;
  lon: number;
  name: string | null;
  frequency: number | null;
  variation: number | null;
  elevation: number | null;
  runwayFeet: number | null;
  runwaySurface: string | null;
}

const FIX_COLUMNS = 'ident, kind, region, airport, lat, lon, name, frequency, variation, elevation, runway_length, runway_surface';

/** The distances within which the nearest airports are looked for, one after another, until enough are found. */
const AIRPORT_REACHES_NM = [60, 180, 540];

/** A row as SQLite gives it is checked before it is believed: the file may have been written by anyone. */
function fixRow(raw: unknown): FixRow | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Record<string, unknown>;
  const text = (value: unknown): value is string => typeof value === 'string';
  const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  const { ident, kind, region, airport, lat, lon, name, frequency, variation, elevation, runway_length: runwayFeet, runway_surface: runwaySurface } = row;
  if (!text(ident) || !/^[A-Z0-9]{1,6}$/.test(ident)) return null;
  if (!text(kind) || !FIX_KINDS.has(kind)) return null;
  if (!number(lat) || !number(lon) || !isPosition({ lat, lon })) return null;
  return {
    ident,
    kind: kind as NavFixKind,
    region: text(region) ? region : '',
    airport: text(airport) && /^[A-Z0-9]{1,6}$/.test(airport) ? airport : null,
    lat,
    lon,
    name: text(name) ? name : null,
    frequency: number(frequency) ? frequency : null,
    variation: number(variation) ? variation : null,
    elevation: number(elevation) ? elevation : null,
    runwayFeet: number(runwayFeet) && runwayFeet > 0 ? runwayFeet : null,
    runwaySurface: text(runwaySurface) ? runwaySurface : null,
  };
}

const PLACE_KINDS: ReadonlySet<string> = new Set<PlaceKind>(['airport', 'runway', 'vor', 'ndb', 'fix', 'localizer']);
const PATHS: ReadonlySet<string> = new Set<string>(LEG_PATHS);
const PROCEDURE_KINDS: ReadonlySet<string> = new Set<ProcedureKind>(['sid', 'star', 'approach']);

type Row = Record<string, unknown>;
const isText = (value: unknown): value is string => typeof value === 'string';
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const numberOrNull = (value: unknown): number | null => (isNumber(value) ? value : null);
const textOrEmpty = (value: unknown): string => (isText(value) ? value : '');

/** Where a row says a place is, when the columns hold a position on the earth. */
function positionOf(row: Row, latColumn: string, lonColumn: string): Position | null {
  const lat = row[latColumn];
  const lon = row[lonColumn];
  return isNumber(lat) && isNumber(lon) && isPosition({ lat, lon }) ? { lat, lon } : null;
}

/**
 * The place a row names in its `<prefix>_ident`, `_region` and `_kind` columns.
 * Null when it names none; undefined when what it names cannot be right.
 */
function placeOf(row: Row, prefix: string, latColumn: string, lonColumn: string): PlaceRef | null | undefined {
  const ident = row[`${prefix}_ident`];
  if (ident === null || ident === undefined) return null;
  const kind = row[`${prefix}_kind`];
  if (!isText(ident) || !/^[A-Z0-9]{1,6}$/.test(ident) || !isText(kind) || !PLACE_KINDS.has(kind)) return undefined;
  return { ident, region: textOrEmpty(row[`${prefix}_region`]), kind: kind as PlaceKind, position: positionOf(row, latColumn, lonColumn) };
}

/** One row of `airway_segment` with the positions of its two fixes, or null if it cannot be right. */
function segmentOf(row: Row): AirwaySegment | null {
  const from = placeOf(row, 'from', 'from_lat', 'from_lon');
  const to = placeOf(row, 'to', 'to_lat', 'to_lon');
  if (!isText(row['airway']) || !from || !to) return null;
  return {
    airway: row['airway'],
    from,
    to,
    routeType: textOrEmpty(row['route_type']),
    level: textOrEmpty(row['level']),
    direction: textOrEmpty(row['direction']),
    course: numberOrNull(row['course']),
    courseAtEnd: numberOrNull(row['course_at_end']),
    distance: numberOrNull(row['distance']),
    minimumAltitude: numberOrNull(row['min_altitude']),
    minimumAltitude2: numberOrNull(row['min_altitude2']),
    maximumAltitude: numberOrNull(row['max_altitude']),
  };
}

/** One row of `leg` with the positions of the places it names, or null if it cannot be right. */
function legOf(row: Row): (ProcedureLeg & { routeType: string; transition: string }) | null {
  const { path, seq, route_type: routeType, transition } = row;
  if (!isText(path) || !PATHS.has(path) || !isNumber(seq) || !isText(routeType) || !isText(transition)) return null;
  const fix = placeOf(row, 'fix', 'fix_lat', 'fix_lon');
  // A recommended navaid is a navaid in `fix`, or a localizer in a table of its own.
  const navaid = placeOf(row, 'navaid', row['navaid_kind'] === 'localizer' ? 'localizer_lat' : 'navaid_lat', row['navaid_kind'] === 'localizer' ? 'localizer_lon' : 'navaid_lon');
  const center = placeOf(row, 'center', 'center_lat', 'center_lon');
  if (fix === undefined || navaid === undefined || center === undefined) return null;
  const turn = row['turn'];
  return {
    routeType,
    transition,
    sequence: seq,
    path: path as LegPath,
    fix,
    description: textOrEmpty(row['description']),
    turn: turn === 'L' || turn === 'R' || turn === 'E' ? turn : null,
    turnMustBeFlown: row['turn_flown'] === 1,
    rnp: numberOrNull(row['rnp']),
    navaid,
    arcRadius: numberOrNull(row['arc_radius']),
    theta: numberOrNull(row['theta']),
    rho: numberOrNull(row['rho']),
    course: numberOrNull(row['course']),
    courseIsTrue: row['course_true'] === 1,
    distance: numberOrNull(row['distance']),
    holdMinutes: numberOrNull(row['hold_minutes']),
    altitudeDescription: textOrEmpty(row['altitude_description']),
    altitude1: numberOrNull(row['altitude1']),
    altitude2: numberOrNull(row['altitude2']),
    transitionAltitude: numberOrNull(row['transition_altitude']),
    speedLimit: numberOrNull(row['speed_limit']),
    speedDescription: textOrEmpty(row['speed_description']),
    verticalAngle: numberOrNull(row['vertical_angle']),
    center,
    multipleCode: textOrEmpty(row['multiple_code']),
    gnssIndicator: textOrEmpty(row['gnss']),
    qualifier1: textOrEmpty(row['qualifier1']),
    qualifier2: textOrEmpty(row['qualifier2']),
  };
}

function localizerOf(row: Row): Localizer | null {
  const { ident, airport, runway, frequency } = row;
  const at = positionOf(row, 'lat', 'lon');
  if (!isText(ident) || !isText(airport) || !isText(runway) || !isNumber(frequency) || at === null) return null;
  return {
    ident,
    airport,
    runway,
    category: textOrEmpty(row['category']),
    frequency,
    position: at,
    bearing: numberOrNull(row['bearing']),
    bearingIsTrue: row['bearing_true'] === 1,
    glideSlope: positionOf(row, 'gs_lat', 'gs_lon'),
    glideSlopeAngle: numberOrNull(row['gs_angle']),
    declination: numberOrNull(row['declination']),
    crossingHeight: numberOrNull(row['crossing_height']),
  };
}

export class NavDatabase implements NavSource {
  readonly info: NavDataInfo;
  /** When the data was read into this file, and from which file. */
  readonly imported: Readonly<NavImportRecord>;
  private readonly db: DatabaseSync;
  private readonly byIdent: StatementSync;
  private readonly ofAirport: StatementSync;
  private readonly airportsIn: StatementSync;
  private readonly segmentsOf: StatementSync;
  private readonly proceduresOf: StatementSync;
  private readonly procedureRow: StatementSync;
  private readonly legsOf: StatementSync;
  private readonly localizersOf: StatementSync;
  private readonly log: (message: string) => void;
  private closed = false;
  private faultSaid = false;
  private unusableSaid = false;

  /** Open a finished database. Throws a NavDatabaseError that says, in plain words, why a file cannot be used. */
  static open(file: string, log: (message: string) => void = () => {}): NavDatabase {
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(file, { readOnly: true });
    } catch {
      throw new NavDatabaseError('The navigation database file cannot be opened.');
    }
    try {
      const meta = new Map<string, string>();
      for (const row of db.prepare('select key, value from meta').all()) {
        const { key, value } = row as Record<string, unknown>;
        if (typeof key === 'string' && typeof value === 'string') meta.set(key, value);
      }
      if (meta.get('schema') !== String(NAV_SCHEMA_VERSION)) {
        throw new NavDatabaseError('The navigation database was made by another version of the program. Import the data again.');
      }
      const cycle = meta.get('cycle');
      if (cycle === undefined || !/^\d{4}$/.test(cycle)) throw new NavDatabaseError('The navigation database does not say which cycle it holds.');
      const date = (key: string): string | null => {
        const value = meta.get(key);
        return value !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
      };
      const info: NavDataInfo = {
        source: (meta.get('source') ?? '').slice(0, 40),
        cycle,
        coverage: /^[A-Z]{2}$/.test(meta.get('coverage') ?? '') ? (meta.get('coverage') as string) : 'WW',
        effective: date('effective'),
        expires: date('expires'),
      };
      const imported: NavImportRecord = {
        importedAt: meta.get('imported') ?? '',
        fileName: meta.get('file') ?? '',
        fileBytes: Number(meta.get('fileBytes') ?? 0) || 0,
        fileChanged: meta.get('fileChanged') ?? '',
      };
      return new NavDatabase(db, info, imported, log);
    } catch (error) {
      db.close();
      if (error instanceof NavDatabaseError) throw error;
      throw new NavDatabaseError('The file is not a navigation database.');
    }
  }

  private constructor(db: DatabaseSync, info: NavDataInfo, imported: NavImportRecord, log: (message: string) => void) {
    this.db = db;
    this.info = info;
    this.imported = imported;
    this.log = log;
    this.byIdent = db.prepare(`select ${FIX_COLUMNS} from fix where ident = ? order by id`);
    this.ofAirport = db.prepare(`select ${FIX_COLUMNS} from fix where airport = ? and region = ? and kind in ('runway', 'marker') order by ident`);
    this.airportsIn = db.prepare(`select ${FIX_COLUMNS} from fix where cell between ? and ? and kind = 'airport' and runway_surface = 'H' and runway_length >= ? order by id`);
    this.segmentsOf = db.prepare(
      `select s.*, a.lat as from_lat, a.lon as from_lon, b.lat as to_lat, b.lon as to_lon
       from airway_segment s left join fix a on a.id = s.from_fix left join fix b on b.id = s.to_fix
       where s.airway = ? order by s.rowid`,
    );
    this.proceduresOf = db.prepare(
      `select p.id, p.kind, p.ident, l.route_type, l.transition, count(*) as legs, min(l.rowid) as first
       from procedure p join leg l on l.procedure = p.id
       where p.airport = ? group by p.id, l.route_type, l.transition order by p.kind, p.ident, p.id, first`,
    );
    this.procedureRow = db.prepare('select id, region from procedure where airport = ? and kind = ? and ident = ? order by id limit 1');
    this.legsOf = db.prepare(
      `select l.*, f.lat as fix_lat, f.lon as fix_lon, n.lat as navaid_lat, n.lon as navaid_lon,
              z.lat as localizer_lat, z.lon as localizer_lon, c.lat as center_lat, c.lon as center_lon
       from leg l
       left join fix f on f.id = l.fix
       left join fix n on n.id = l.navaid
       left join localizer z on z.id = l.navaid_localizer
       left join fix c on c.id = l.center
       where l.procedure = ? order by l.rowid`,
    );
    this.localizersOf = db.prepare('select * from localizer where airport = ? order by ident, id');
  }

  /** Every record with this identifier, nearest to `near` first, and no more than MOST_SAME_NAMED of them. */
  find(ident: string, near: Position | null): WaypointRecord[] {
    let rows = this.rows(this.byIdent, ident);
    if (near !== null) {
      const from = near;
      const distance = new Map(rows.map((row) => [row, distanceNm(from, { lat: row.lat, lon: row.lon })]));
      rows = rows.sort((a, b) => (distance.get(a) ?? 0) - (distance.get(b) ?? 0));
    }
    return rows.slice(0, MOST_SAME_NAMED).map((row) => (row.kind === 'airport' ? this.airport(row) : this.record(row)));
  }

  /** An airport's record, with its runways and markers. */
  private airport(row: FixRow): WaypointRecord {
    const record = this.record(row);
    const list = this.rows(this.ofAirport, row.ident, row.region).map((child) => this.record(child));
    if (list.length > 0) record.continuation = list;
    return record;
  }

  /**
   * The airports nearest to a position whose longest runway is hard-surfaced and long enough, nearest first.
   * They are looked for in the squares around the position, a little way out first and then farther, until
   * there are as many as wanted within the distance that has been looked through.
   */
  nearestAirports(near: Position, limits: AirportLimits): WaypointRecord[] {
    for (const reach of [...AIRPORT_REACHES_NM, limits.withinNm]) {
      const within = Math.min(reach, limits.withinNm);
      const found: Array<{ row: FixRow; nm: number }> = [];
      for (const [first, last] of cellsWithin(near, within)) {
        for (const row of this.rows(this.airportsIn, first, last, limits.runwayFt)) {
          const nm = distanceNm(near, { lat: row.lat, lon: row.lon });
          if (nm <= within) found.push({ row, nm });
        }
      }
      // Every airport within the distance has been seen: if there are enough, no other can be nearer than these.
      if (found.length >= limits.most || within >= limits.withinNm) {
        return found.sort((a, b) => a.nm - b.nm).slice(0, limits.most).map((airport) => this.airport(airport.row));
      }
    }
    return [];
  }

  /** How many identifiers of each kind the database holds. */
  counts(): Record<string, number> {
    const counts: Record<string, number> = {};
    if (this.closed) return counts;
    try {
      for (const row of this.db.prepare('select kind, count(*) as n from fix group by kind').all()) {
        const { kind, n } = row as Record<string, unknown>;
        if (typeof kind === 'string' && typeof n === 'number') counts[kind] = n;
      }
    } catch (error) {
      this.fault(error);
    }
    return counts;
  }

  /** How many airways, procedures, legs and localizers the database holds. */
  routeCounts(): Omit<NavRouteCounts, 'airwaysDropped' | 'proceduresDropped'> {
    const none = { airways: 0, airwaySegments: 0, sids: 0, stars: 0, approaches: 0, legs: 0, localizers: 0 };
    if (this.closed) return none;
    try {
      return routeCounts(this.db);
    } catch (error) {
      this.fault(error);
      return none;
    }
  }

  /**
   * Every stretch of the airway of this name, in the order the data has them.
   * Empty if the name is unknown, and empty if any one stretch cannot be right:
   * an airway with a hole in it is not an airway.
   */
  airway(ident: string): AirwaySegment[] {
    const segments: AirwaySegment[] = [];
    for (const row of this.plain(this.segmentsOf, ident)) {
      const segment = segmentOf(row);
      if (segment === null) return this.unusable(`airway ${ident}`, []);
      segments.push(segment);
    }
    return segments;
  }

  /** The departures, arrivals and approaches of an airport, without their legs: for a list to choose from. */
  procedures(airport: string): ProcedureSummary[] {
    const list: ProcedureSummary[] = [];
    let last: { id: unknown; summary: ProcedureSummary } | null = null;
    for (const row of this.plain(this.proceduresOf, airport)) {
      const { id, kind, ident, route_type: routeType, transition, legs } = row;
      if (!isText(kind) || !PROCEDURE_KINDS.has(kind) || !isText(ident) || !isText(routeType) || !isText(transition) || !isNumber(legs)) continue;
      if (last === null || last.id !== id) {
        last = { id, summary: { kind: kind as ProcedureKind, ident, parts: [] } };
        list.push(last.summary);
      }
      last.summary.parts.push({ routeType, transition, legs });
    }
    return list;
  }

  /**
   * One procedure with every leg, in the order they are flown. Null if the
   * airport has none of that name, and null if any one leg cannot be right:
   * a procedure is all of its legs or it is nothing.
   */
  procedure(airport: string, kind: ProcedureKind, ident: string): Procedure | null {
    const [found] = this.plain(this.procedureRow, airport, kind, ident);
    if (found === undefined || !isNumber(found['id'])) return null;
    const parts: ProcedurePart[] = [];
    for (const row of this.plain(this.legsOf, found['id'])) {
      const read = legOf(row);
      if (read === null) return this.unusable(`${ident} at ${airport}`, null);
      const { routeType, transition, ...leg } = read;
      const part = parts.at(-1);
      if (part !== undefined && part.routeType === routeType && part.transition === transition) part.legs.push(leg);
      else parts.push({ routeType, transition, legs: [leg] });
    }
    if (parts.length === 0) return null;
    return { airport, region: textOrEmpty(found['region']), kind, ident, parts };
  }

  /** The localizers of an airport. */
  localizers(airport: string): Localizer[] {
    const list: Localizer[] = [];
    for (const row of this.plain(this.localizersOf, airport)) {
      const read = localizerOf(row);
      if (read) list.push(read);
    }
    return list;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /** The rows of a statement as they come, or none if the database is closed or cannot be read. */
  private plain(statement: StatementSync, ...values: Array<string | number>): Row[] {
    if (this.closed) return [];
    try {
      return statement.all(...values) as Row[];
    } catch (error) {
      this.fault(error);
      return [];
    }
  }

  /** Something in the database cannot be right. It is not used, and the log says so once. */
  private unusable<T>(what: string, instead: T): T {
    if (!this.unusableSaid) {
      this.unusableSaid = true;
      this.log(`navigation database: ${what.replace(/[^A-Za-z0-9 -]/g, '?').slice(0, 60)} has a part that cannot be right and is not used`);
    }
    return instead;
  }

  private rows(statement: StatementSync, ...values: Array<string | number>): FixRow[] {
    if (this.closed) return [];
    try {
      const rows: FixRow[] = [];
      for (const raw of statement.all(...values)) {
        const row = fixRow(raw);
        if (row) rows.push(row);
      }
      return rows;
    } catch (error) {
      this.fault(error);
      return [];
    }
  }

  private record(row: FixRow): WaypointRecord {
    const record: WaypointRecord = { ident: row.ident, kind: row.kind, position: { lat: row.lat, lon: row.lon } };
    const region = regionLabel(row.region);
    if (region !== '') record.region = region;
    // The data's own two characters go along unshown: a flight plan file of MSFS names a place by them.
    if (/^[A-Z0-9]{2}$/.test(row.region)) record.icaoRegion = row.region;
    // A runway or a marker is shown with its airport; anything else with where in the world it is.
    if (row.airport !== null && (row.kind === 'runway' || row.kind === 'marker')) record.airport = row.airport;
    if (row.name !== null && row.name !== '') record.name = row.name;
    if (row.frequency !== null) record.frequency = row.frequency;
    if (row.variation !== null) record.variation = row.variation;
    if (row.elevation !== null) record.elevation = row.elevation;
    if (row.kind === 'airport') {
      if (row.runwayFeet !== null) record.longestRunwayFt = row.runwayFeet;
      // `U` is the data saying that it does not know.
      if (row.runwaySurface === 'H' || row.runwaySurface === 'S' || row.runwaySurface === 'W') record.hardRunway = row.runwaySurface === 'H';
    }
    return record;
  }

  /** A database that cannot be read finds nothing. It says so once, not at every key press. */
  private fault(error: unknown): void {
    if (this.faultSaid) return;
    this.faultSaid = true;
    const reason = error instanceof Error ? error.message : String(error);
    this.log(`navigation database: cannot be read (${reason.slice(0, 200)}); identifiers will not be found in it`);
  }
}
