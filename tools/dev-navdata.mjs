#!/usr/bin/env node
/**
 * Public navigation data for DEVELOPMENT ONLY.
 *
 *   node tools/dev-navdata.mjs fetch      download it into data/dev-navdata/ (about 150 MB on disk)
 *   node tools/dev-navdata.mjs cifp       unpack a CIFP archive from data/dev-navdata/incoming/ (see below)
 *   node tools/dev-navdata.mjs status     say what is there: sources, cycle, record counts
 *
 * Why this exists: the plan is for the unit to read the simulator's own navigation
 * data. Without
 * something to stand in for it the navigation database, flight plans and
 * procedures could only be tried on five hand-made records. This fetches free public
 * data that has the same shape as the real thing.
 *
 * It is not for flying, not for shipping, and not for the repository:
 *   - data/ is ignored by git and left out of container runs. Nothing here is bundled
 *     with the application, and the production unit will not read it.
 *   - It goes out of date every 28 days, and it covers the United States well and the
 *     rest of the world thinly (see below).
 *
 * Sources, all free and without a sign-up:
 *   OurAirports (public domain), https://ourairports.com/data/
 *     airports.csv   every airport in the world, with ICAO and IATA codes
 *     runways.csv    runways with the position of each end
 *     navaids.csv    VOR, VOR-DME, VORTAC, NDB, DME, TACAN, worldwide
 *     airport-frequencies.csv, countries.csv, regions.csv
 *   FAA NASR 28-day subscription (United States government, public),
 *     https://www.faa.gov/air_traffic/flight_info/aeronav/aero_data/NASR_Subscription/
 *     APT  airports, runways and runway ends      NAV  navigation aids
 *     FIX  fixes, reporting points, waypoints     AWY  airways
 *     DP   departure procedures (SIDs)            STAR standard terminal arrivals
 *     ILS  instrument landing systems             HPF  holding patterns
 *
 * Not fetched by this tool, on purpose: the FAA's CIFP file, which has every US
 * procedure coded leg by leg in ARINC 424.
 * Its page, https://www.faa.gov/air_traffic/flight_info/aeronav/digital_products/cifp/,
 * puts a "Customer Agreement for Error Notification" in front of the download, and
 * accepting an agreement is your decision, not a script's. Read and accept the agreement
 * on that page, put CIFP_<yymmdd>.zip in data/dev-navdata/incoming/, and run the `cifp`
 * command. Do the same for each later cycle.
 *
 * Downloaded files are other people's data: this tool writes them only under
 * data/dev-navdata/, never follows a path found inside an archive, and records the
 * address, size and SHA-256 of everything it fetched in MANIFEST.json.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = path.join(root, 'data', 'dev-navdata');
const command = process.argv[2] ?? 'status';

const OURAIRPORTS = 'https://davidmegginson.github.io/ourairports-data/';
const OURAIRPORTS_FILES = ['airports.csv', 'runways.csv', 'navaids.csv', 'airport-frequencies.csv', 'countries.csv', 'regions.csv'];
const NASR = 'https://nfdc.faa.gov/webContent/28DaySub/extra/';
const NASR_GROUPS = ['APT', 'NAV', 'FIX', 'AWY', 'DP', 'STAR', 'ILS', 'HPF'];
/** No single file here is anywhere near this; a guard against a runaway or hostile download. */
const MAX_FILE_BYTES = 400 * 1024 * 1024;

// ------------------------------------------------------------------ the cycle

/** The start of the 28-day cycle in force on a given day. Cycles are counted from 24 December 2026. */
export function cycleStart(today = new Date()) {
  const anchor = Date.UTC(2026, 11, 24);
  const day = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const cycles = Math.floor((day - anchor) / (28 * 86_400_000));
  return new Date(anchor + cycles * 28 * 86_400_000);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** 24 December 2026 is written "24_Dec_2026" in the FAA's file names. */
function nasrStamp(date) {
  return `${String(date.getUTCDate()).padStart(2, '0')}_${MONTHS[date.getUTCMonth()]}_${date.getUTCFullYear()}`;
}

// ------------------------------------------------------------------ zip and csv

/** The files in a zip archive, by base name. Folders, and any path inside the archive, are ignored. */
export function unzip(buffer) {
  const files = new Map();
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 66_000); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error('not a zip archive');
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) throw new Error('damaged zip directory');
    const method = buffer.readUInt16LE(at + 10);
    const packed = buffer.readUInt32LE(at + 20);
    const size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    at += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    total += size;
    if (size > MAX_FILE_BYTES || total > 4 * MAX_FILE_BYTES) throw new Error('the archive unpacks to more than this tool accepts');
    const dataStart = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const raw = buffer.subarray(dataStart, dataStart + packed);
    if (method !== 0 && method !== 8) throw new Error(`${name}: compression method ${method} is not supported`);
    const data = method === 0 ? Buffer.from(raw) : inflateRawSync(raw, { maxOutputLength: MAX_FILE_BYTES });
    if (data.length !== size) throw new Error(`${name}: unpacked to the wrong size`);
    // Only ever the base name: an archive cannot choose where its files are written.
    files.set(path.basename(name.replaceAll('\\', '/')), data);
  }
  return files;
}

/** Rows of a CSV file as arrays of strings; quoted fields may hold commas, quotes and line breaks. */
export function* csvRows(text) {
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') yield row;
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    yield row;
  }
}

/** Rows as objects keyed by the header line. */
export function* csvRecords(text) {
  let header = null;
  for (const row of csvRows(text)) {
    if (header === null) {
      header = row.map((name) => name.replace(/^\uFEFF/, '').trim());
      continue;
    }
    const record = {};
    for (let i = 0; i < header.length; i++) record[header[i]] = row[i] ?? '';
    yield record;
  }
}

// ------------------------------------------------------------------ fetch

async function download(url) {
  const response = await fetch(url, { headers: { 'User-Agent': 'uns-xls-dev-navdata (development data fetch)' }, redirect: 'follow' });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > MAX_FILE_BYTES) throw new Error(`${url}: ${declared} bytes is more than this tool accepts`);
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length > MAX_FILE_BYTES) throw new Error(`${url}: too large`);
  return data;
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

async function fetchAll() {
  const cycle = cycleStart();
  const cycleName = cycle.toISOString().slice(0, 10);
  const manifest = { purpose: 'Development only. Not for navigation, not for distribution, not for the repository.', fetched: new Date().toISOString(), cycle: cycleName, files: [] };
  mkdirSync(home, { recursive: true });

  const ourAirports = path.join(home, 'ourairports');
  rmSync(ourAirports, { recursive: true, force: true });
  mkdirSync(ourAirports, { recursive: true });
  for (const name of OURAIRPORTS_FILES) {
    const url = OURAIRPORTS + name;
    process.stdout.write(`${url} ... `);
    const data = await download(url);
    writeFileSync(path.join(ourAirports, name), data);
    manifest.files.push({ source: 'OurAirports (public domain)', url, file: `ourairports/${name}`, bytes: data.length, sha256: sha256(data) });
    console.log(`${data.length.toLocaleString('en-US')} bytes`);
  }

  const nasr = path.join(home, 'faa-nasr');
  rmSync(nasr, { recursive: true, force: true });
  mkdirSync(nasr, { recursive: true });
  for (const group of NASR_GROUPS) {
    const url = `${NASR}${nasrStamp(cycle)}_${group}_CSV.zip`;
    process.stdout.write(`${url} ... `);
    const archive = await download(url);
    const files = unzip(archive);
    const kept = [];
    for (const [name, data] of files) {
      if (!name.toLowerCase().endsWith('.csv')) continue; // the layout PDFs and notes that come along are not needed
      writeFileSync(path.join(nasr, name), data);
      kept.push({ file: `faa-nasr/${name}`, bytes: data.length });
    }
    manifest.files.push({ source: `FAA NASR 28-day subscription, effective ${cycleName}`, url, bytes: archive.length, sha256: sha256(archive), unpacked: kept });
    console.log(`${archive.length.toLocaleString('en-US')} bytes, ${kept.length} CSV files`);
  }

  unpackCifp(manifest);

  writeFileSync(path.join(home, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log('');
  status();
}

/**
 * Unpack the newest CIFP archive in incoming/ and note it in the manifest. The archive
 * gets there by hand, after the FAA's agreement has been accepted (see the top of this file).
 */
function unpackCifp(manifest) {
  const incoming = path.join(home, 'incoming');
  mkdirSync(incoming, { recursive: true });
  const cifpZip = readdirSync(incoming).filter((name) => /^CIFP_\d{6}\.zip$/i.test(name)).sort().at(-1);
  manifest.files = manifest.files.filter((entry) => !String(entry.source).startsWith('FAA CIFP'));
  if (!cifpZip) {
    console.log('No CIFP archive in data/dev-navdata/incoming/ (see the top of this file). Carrying on without it.');
    return;
  }
  const archive = readFileSync(path.join(incoming, cifpZip));
  const cifp = path.join(home, 'faa-cifp');
  rmSync(cifp, { recursive: true, force: true });
  mkdirSync(cifp, { recursive: true });
  const kept = [];
  for (const [name, data] of unzip(archive)) {
    if (!/^FAACIFP\d+$/i.test(name)) continue; // the readme and layout documents that come along are not needed
    writeFileSync(path.join(cifp, name), data);
    kept.push({ file: `faa-cifp/${name}`, bytes: data.length });
  }
  manifest.files.push({
    source: 'FAA CIFP (ARINC 424). Downloaded by hand, after accepting the FAA\'s Customer Agreement for Error Notification',
    url: `https://aeronav.faa.gov/Upload_313-d/cifp/${cifpZip}`,
    file: `incoming/${cifpZip}`,
    bytes: archive.length,
    sha256: sha256(archive),
    unpacked: kept,
  });
  console.log(`incoming/${cifpZip}: ${kept.length} file unpacked`);
}

function cifpOnly() {
  const file = path.join(home, 'MANIFEST.json');
  const manifest = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : { purpose: 'Development only. Not for navigation, not for distribution, not for the repository.', fetched: new Date().toISOString(), cycle: cycleStart().toISOString().slice(0, 10), files: [] };
  unpackCifp(manifest);
  mkdirSync(home, { recursive: true });
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log('');
  status();
}

// ------------------------------------------------------------------ status

function read(relative) {
  const file = path.join(home, relative);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

function tally(records, key) {
  const counts = new Map();
  for (const record of records) counts.set(key(record), (counts.get(key(record)) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]);
}

function line(label, value) {
  console.log(`  ${label.padEnd(44)} ${typeof value === 'number' ? value.toLocaleString('en-US').padStart(9) : value}`);
}

function status() {
  if (!existsSync(path.join(home, 'MANIFEST.json'))) {
    console.log('No development navigation data here yet. Run: node tools/dev-navdata.mjs fetch');
    return;
  }
  const manifest = JSON.parse(readFileSync(path.join(home, 'MANIFEST.json'), 'utf8'));
  const age = Math.floor((Date.now() - Date.parse(manifest.cycle)) / 86_400_000);
  console.log(`Development navigation data in data/dev-navdata/ (fetched ${manifest.fetched.slice(0, 10)})`);
  console.log(`FAA cycle effective ${manifest.cycle}${age >= 28 ? `, which ended ${age - 28} days ago: fetch again` : ''}. Not for navigation.`);

  const airports = read('ourairports/airports.csv');
  if (airports) {
    console.log('\nOurAirports, worldwide');
    const rows = [...csvRecords(airports)];
    line('airports and other landing sites', rows.length);
    line('  with an ICAO code', rows.filter((r) => r.icao_code !== '').length);
    line('  with an IATA code', rows.filter((r) => r.iata_code !== '').length);
    line('  large and medium airports', rows.filter((r) => r.type === 'large_airport' || r.type === 'medium_airport').length);
    line('runways', [...csvRecords(read('ourairports/runways.csv') ?? '')].length);
    const navaids = [...csvRecords(read('ourairports/navaids.csv') ?? '')];
    line('navigation aids', navaids.length);
    for (const [type, count] of tally(navaids, (r) => r.type)) line(`  ${type}`, count);
  }

  const nasrFiles = existsSync(path.join(home, 'faa-nasr')) ? readdirSync(path.join(home, 'faa-nasr')).sort() : [];
  if (nasrFiles.length > 0) {
    console.log('\nFAA NASR, United States');
    const count = (name) => {
      const text = read(`faa-nasr/${name}`);
      return text === null ? null : [...csvRecords(text)];
    };
    const base = count('APT_BASE.csv');
    if (base) {
      line('airports and other landing facilities', base.length);
      line('  with an ICAO identifier', base.filter((r) => (r.ICAO_ID ?? '') !== '').length);
    }
    const rwy = count('APT_RWY.csv');
    if (rwy) line('runways', rwy.length);
    const rwyEnd = count('APT_RWY_END.csv');
    if (rwyEnd) line('runway ends', rwyEnd.length);
    const nav = count('NAV_BASE.csv');
    if (nav) {
      line('navigation aids', nav.length);
      for (const [type, n] of tally(nav, (r) => r.NAV_TYPE)) line(`  ${type}`, n);
    }
    const fix = count('FIX_BASE.csv');
    if (fix) line('fixes, reporting points and waypoints', fix.length);
    const awy = count('AWY_BASE.csv');
    if (awy) line('airways', awy.length);
    const dp = count('DP_BASE.csv');
    if (dp) line('departure procedures (SIDs)', dp.length);
    const star = count('STAR_BASE.csv');
    if (star) line('standard terminal arrivals (STARs)', star.length);
    const ils = count('ILS_BASE.csv');
    if (ils) line('instrument landing systems', ils.length);
    const hold = count('HPF_BASE.csv');
    if (hold) line('holding patterns', hold.length);
    line('CSV files', nasrFiles.length);
  }

  const cifpFiles = existsSync(path.join(home, 'faa-cifp')) ? readdirSync(path.join(home, 'faa-cifp')) : [];
  console.log('\nFAA CIFP (procedures coded leg by leg, ARINC 424)');
  if (cifpFiles.length === 0) {
    console.log('  not here: put CIFP_<yymmdd>.zip in data/dev-navdata/incoming/ and run the cifp command (see the top of this file)');
  } else {
    for (const name of cifpFiles) {
      const text = readFileSync(path.join(home, 'faa-cifp', name), 'latin1');
      const sections = new Map();
      for (const record of text.split(/\r?\n/)) {
        if (record[0] !== 'S') continue;
        // Section in column 5; its subsection in column 6, or in column 13 for airport and heliport records.
        const section = record[4];
        const key = section === 'P' || section === 'H' ? section + record[12] : section + record[5];
        sections.set(key, (sections.get(key) ?? 0) + 1);
      }
      const names = { 'D ': 'VHF navaid records', DB: 'NDB records', EA: 'en-route waypoint records', ER: 'airway records', PA: 'airport records', PC: 'terminal waypoint records', PD: 'SID records', PE: 'STAR records', PF: 'approach records', PG: 'runway records', PI: 'localizer records' };
      for (const [key, label] of Object.entries(names)) if (sections.has(key)) line(label, sections.get(key));
      line(name, `${statSync(path.join(home, 'faa-cifp', name)).size.toLocaleString('en-US')} bytes`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (command === 'fetch') await fetchAll();
  else if (command === 'cifp') cifpOnly();
  else if (command === 'status') status();
  else {
    console.error('usage: node tools/dev-navdata.mjs [fetch|cifp|status]');
    process.exit(2);
  }
}
