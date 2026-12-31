#!/usr/bin/env node
/**
 * Make and look at a navigation database from the command line.
 *
 *   node tools/navdb.mjs import <ARINC 424 file> [database file]
 *       Read the file (for example the FAA's FAACIFP18) into a database. With no
 *       database file named it goes to data/navdb/, named after the source and the
 *       cycle, e.g. data/navdb/faa-cifp-2613.sqlite. An existing file is replaced.
 *
 *   node tools/navdb.mjs info <database file>
 *       What the database holds: source, cycle, dates, and how many of what.
 *
 *   node tools/navdb.mjs find <database file> <IDENT> [latitude longitude]
 *       Every record with that identifier, nearest to the position first, as the
 *       unit's DATABASE WPT page would step through them.
 *
 *   node tools/navdb.mjs airway <database file> <AIRWAY> [FROM TO]
 *       The stretches of an airway, or the way along it from one fix to another.
 *
 *   node tools/navdb.mjs procedures <database file> <AIRPORT>
 *       The departures, arrivals and approaches of an airport, with their parts.
 *
 *   node tools/navdb.mjs procedure <database file> <AIRPORT> <NAME>
 *       Every leg of one procedure, as published.
 *
 * Then run the unit with it: node tools/lite.mjs --nav=<database file>
 *
 * The data/ folder is ignored by git, and so is every database in it: navigation
 * data is never committed.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { importArinc424, readArincHeader, arincInfo, NavImportError } = await import('../src/host/navdb/import-arinc424.ts');
const { NavDatabase, NavDatabaseError } = await import('../src/host/navdb/database.ts');
const { formatLatitude, formatLongitude, distanceNm } = await import('../src/core/geo/position.ts');
const { alongAirway } = await import('../src/core/navdb/routes.ts');

const [command, ...rest] = process.argv.slice(2);
const number = (value) => value.toLocaleString('en-US');

function usage() {
  console.error('usage: node tools/navdb.mjs import <ARINC 424 file> [database file]');
  console.error('       node tools/navdb.mjs info <database file>');
  console.error('       node tools/navdb.mjs find <database file> <IDENT> [latitude longitude]');
  console.error('       node tools/navdb.mjs airway <database file> <AIRWAY> [FROM TO]');
  console.error('       node tools/navdb.mjs procedures <database file> <AIRPORT>');
  console.error('       node tools/navdb.mjs procedure <database file> <AIRPORT> <NAME>');
  process.exit(2);
}

/** A place a leg or an airway names: its identifier, with a mark if the database does not hold it. */
const place = (ref) => (ref === null ? '' : `${ref.ident}${ref.position === null && ref.kind !== 'localizer' ? '(?)' : ''}`);

function describeRoutes(routes) {
  console.log(`  airways     ${number(routes.airways)} in ${number(routes.airwaySegments)} stretches`);
  console.log(`  departures  ${number(routes.sids)}`);
  console.log(`  arrivals    ${number(routes.stars)}`);
  console.log(`  approaches  ${number(routes.approaches)}`);
  console.log(`  legs        ${number(routes.legs)}`);
  console.log(`  localizers  ${number(routes.localizers)}`);
}

/** One leg on one line: what is flown, to where, and what it is held to. */
function describeLeg(leg) {
  const altitude = leg.altitude1 === null ? '' : `${leg.altitudeDescription || '@'}${leg.altitude1}${leg.altitude2 === null ? '' : `/${leg.altitude2}`}`;
  const parts = [
    String(leg.sequence).padStart(3, '0'),
    leg.path,
    place(leg.fix).padEnd(7),
    leg.turn ? `turn ${leg.turn}` : '',
    leg.course === null ? '' : `crs ${leg.course.toFixed(1)}${leg.courseIsTrue ? 'T' : ''}`,
    leg.distance === null ? '' : `${leg.distance.toFixed(1)} NM`,
    leg.holdMinutes === null ? '' : `${leg.holdMinutes.toFixed(1)} min`,
    altitude,
    leg.speedLimit === null ? '' : `${leg.speedLimit} kt`,
    leg.verticalAngle === null ? '' : `${leg.verticalAngle.toFixed(2)} deg`,
    leg.navaid ? `nav ${place(leg.navaid)}${leg.theta === null ? '' : ` ${leg.theta.toFixed(1)}/${(leg.rho ?? 0).toFixed(1)}`}` : '',
    leg.arcRadius === null ? '' : `arc ${leg.arcRadius.toFixed(3)} about ${place(leg.center)}`,
    leg.description ? `[${leg.description}]` : '',
  ];
  return parts.filter(Boolean).join('  ');
}

function describe(info) {
  console.log(`  source      ${info.source}`);
  console.log(`  cycle       ${info.cycle}`);
  console.log(`  covers      ${info.coverage === 'WW' ? 'the world' : info.coverage}`);
  console.log(`  in force    ${info.effective ?? 'not said'} until ${info.expires ?? 'not said'}`);
}

try {
  if (command === 'import') {
    const file = rest[0];
    if (!file) usage();
    const top = await readArincHeader(path.resolve(file)).catch(() => null);
    if (top === null) throw new NavImportError('The file does not begin as an ARINC 424 file does, with a header that names its cycle.');
    const info = arincInfo(top.header, top.label);
    const name = `${info.source.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${info.cycle}.sqlite`;
    const database = path.resolve(rest[1] ?? path.join(root, 'data', 'navdb', name));
    let shown = -1;
    const result = await importArinc424({
      file: path.resolve(file),
      database,
      onProgress: ({ bytesRead, bytesTotal }) => {
        const percent = Math.floor((bytesRead / bytesTotal) * 100);
        if (process.stdout.isTTY && percent !== shown) process.stdout.write(`\r  reading ${percent} %`);
        shown = percent;
      },
    });
    if (process.stdout.isTTY) process.stdout.write('\r');
    console.log(`Navigation database written: ${path.relative(process.cwd(), result.database)}`);
    describe(result.info);
    console.log(`  read        ${number(result.lines)} lines in ${result.seconds.toFixed(1)} s`);
    for (const [kind, count] of Object.entries(result.taken)) if (count > 0) console.log(`  ${kind.padEnd(11)} ${number(count)}`);
    describeRoutes(result.routes);
    for (const [reason, count] of Object.entries(result.leftOut)) console.log(`  left out    ${number(count)}: ${reason}`);
    if (result.routes.airwaysDropped > 0) console.log(`  left out    ${number(result.routes.airwaysDropped)} airways, whole, because a part of them could not be read`);
    if (result.routes.proceduresDropped > 0) console.log(`  left out    ${number(result.routes.proceduresDropped)} procedures, whole, because a part of them could not be read`);
    const missing = result.placesNotHeld;
    console.log(`  not held    places named by an airway ${number(missing.onAirways)} times, as a leg's fix ${number(missing.asLegFix)}, as its navaid ${number(missing.asNavaid)}, as its centre ${number(missing.asCenter)}`);
    console.log('Not for navigation.');
  } else if (command === 'info') {
    if (!rest[0]) usage();
    const db = NavDatabase.open(path.resolve(rest[0]));
    describe(db.info);
    console.log(`  read on     ${db.imported.importedAt} from ${db.imported.fileName} (${number(db.imported.fileBytes)} bytes)`);
    for (const [kind, count] of Object.entries(db.counts())) console.log(`  ${kind.padEnd(11)} ${number(count)}`);
    describeRoutes(db.routeCounts());
    db.close();
  } else if (command === 'find') {
    const [file, ident, lat, lon] = rest;
    if (!file || !ident) usage();
    const near = lat !== undefined && lon !== undefined ? { lat: Number(lat), lon: Number(lon) } : null;
    if (near && !(Math.abs(near.lat) <= 90 && Math.abs(near.lon) <= 180)) usage();
    const db = NavDatabase.open(path.resolve(file));
    const found = db.find(ident.toUpperCase(), near);
    if (found.length === 0) console.log(`${ident.toUpperCase()} is not in the database.`);
    found.forEach((record, index) => {
      const where = `${formatLatitude(record.position.lat)}  ${formatLongitude(record.position.lon)}`;
      const away = near ? `  ${distanceNm(near, record.position).toFixed(0).padStart(5)} NM` : '';
      const more = [
        record.airport ?? record.region ?? '',
        record.frequency !== undefined ? `FREQ ${record.frequency}` : '',
        // An airport's longest runway, by which the closest airports of the direct-to key are chosen.
        record.longestRunwayFt !== undefined ? `RWY ${record.longestRunwayFt} FT${record.hardRunway === true ? ' HARD' : record.hardRunway === false ? ' NOT HARD' : ''}` : '',
        record.name ?? '',
        record.continuation ? `(${record.continuation.map((child) => child.ident).join(' ')})` : '',
      ].filter(Boolean).join('  ');
      console.log(`${String(index + 1).padStart(2)}/${found.length}  ${record.ident.padEnd(6)} ${record.kind.padEnd(7)} ${where}${away}  ${more}`);
    });
    db.close();
  } else if (command === 'airway') {
    const [file, name, from, to] = rest;
    if (!file || !name) usage();
    const db = NavDatabase.open(path.resolve(file));
    const segments = db.airway(name.toUpperCase());
    if (segments.length === 0) console.log(`${name.toUpperCase()} is not in the database.`);
    else if (from && to) {
      const way = alongAirway(segments, from.toUpperCase(), to.toUpperCase());
      console.log(way === null ? `${name.toUpperCase()} does not join ${from.toUpperCase()} and ${to.toUpperCase()}.` : way.map(place).join(' '));
    } else {
      for (const segment of segments) {
        const limits = [segment.minimumAltitude === null ? '' : `from ${segment.minimumAltitude}`, segment.maximumAltitude === null ? '' : `to ${segment.maximumAltitude}`].filter(Boolean).join(' ');
        console.log(`${place(segment.from).padEnd(7)} ${place(segment.to).padEnd(7)} ${(segment.course ?? 0).toFixed(1).padStart(5)}  ${(segment.distance ?? 0).toFixed(1).padStart(6)} NM  ${segment.routeType}${segment.level}${segment.direction}  ${limits}`);
      }
    }
    db.close();
  } else if (command === 'procedures') {
    const [file, airport] = rest;
    if (!file || !airport) usage();
    const db = NavDatabase.open(path.resolve(file));
    const list = db.procedures(airport.toUpperCase());
    if (list.length === 0) console.log(`${airport.toUpperCase()} has no procedures in the database.`);
    for (const procedure of list) {
      console.log(`${procedure.kind.padEnd(8)} ${procedure.ident.padEnd(7)} ${procedure.parts.map((part) => `${part.routeType}:${part.transition || '-'}(${part.legs})`).join(' ')}`);
    }
    for (const localizer of db.localizers(airport.toUpperCase())) {
      console.log(`localizer ${localizer.ident.padEnd(5)} ${localizer.runway.padEnd(6)} ${localizer.frequency.toFixed(2)}  ${localizer.bearing === null ? '' : `${localizer.bearing.toFixed(1)}${localizer.bearingIsTrue ? 'T' : ''}`}  ${localizer.glideSlopeAngle === null ? 'no glide slope' : `glide slope ${localizer.glideSlopeAngle.toFixed(2)}`}`);
    }
    db.close();
  } else if (command === 'procedure') {
    const [file, airport, name] = rest;
    if (!file || !airport || !name) usage();
    const db = NavDatabase.open(path.resolve(file));
    const summary = db.procedures(airport.toUpperCase()).filter((one) => one.ident === name.toUpperCase());
    if (summary.length === 0) console.log(`${airport.toUpperCase()} has no procedure ${name.toUpperCase()} in the database.`);
    for (const { kind, ident } of summary) {
      const procedure = db.procedure(airport.toUpperCase(), kind, ident);
      if (procedure === null) continue;
      console.log(`${kind} ${ident} at ${procedure.airport}`);
      for (const part of procedure.parts) {
        console.log(`  part ${part.routeType} ${part.transition || '-'}`);
        for (const leg of part.legs) console.log(`    ${describeLeg(leg)}`);
      }
    }
    db.close();
  } else {
    usage();
  }
} catch (error) {
  if (error instanceof NavImportError || error instanceof NavDatabaseError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}
