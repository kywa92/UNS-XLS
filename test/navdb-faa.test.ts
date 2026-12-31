/**
 * The FAA publishes the same airways, departures, arrivals and localizers
 * twice: coded leg by leg in its CIFP file, which is what the unit reads, and
 * as plain lists in its NASR files. The two are made separately, so one can be
 * held against the other: if what was read from the first agrees with the
 * second, the reading is right.
 *
 * Both sets are development data (`node tools/dev-navdata.mjs`). They are not
 * in the repository, and where they are not on the computer these tests are
 * skipped. They name no particular procedure, because the data changes every
 * 28 days; they ask how much of it agrees.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';

import { Cdu } from '../src/core/cdu/cdu.ts';
import { plansDocument, readPlansDocument } from '../src/core/fpl/plans-file.ts';
import type { PlanWaypoint } from '../src/core/fpl/plans.ts';
import { FlightPlans, PLAN_PROCEDURES, planWaypoint, STORED_PLAN_CAPACITY, WAYPOINT_ROLES } from '../src/core/fpl/plans.ts';
import { approachWords, runwayParts, WRITTEN_FORMATS } from '../src/core/fpl/portable.ts';
import { departureRunway, planProcedure, procedureOptions, procedureWaypoints } from '../src/core/fpl/procedures.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import { airwayLines, lineRecords, placeOnLine } from '../src/core/navdb/airways.ts';
import type { ProcedureKind } from '../src/core/navdb/routes.ts';
import { NavDatabase } from '../src/host/navdb/database.ts';
import { importArinc424 } from '../src/host/navdb/import-arinc424.ts';
import { cachedNav } from './support/cached-nav.ts';

const DATA = path.resolve(import.meta.dirname, '..', 'data', 'dev-navdata');
const CIFP = path.join(DATA, 'faa-cifp', 'FAACIFP18');
const NASR = path.join(DATA, 'faa-nasr');
const present = existsSync(CIFP) && ['AWY_SEG_ALT.csv', 'STAR_BASE.csv', 'STAR_RTE.csv', 'DP_BASE.csv', 'DP_RTE.csv', 'ILS_BASE.csv'].every((name) => existsSync(path.join(NASR, name)));
const skip = present ? false : 'the development data is not on this computer (node tools/dev-navdata.mjs)';

let folder = '';
let db: NavDatabase;

before(async () => {
  if (!present) return;
  folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-faa-'));
  await importArinc424({ file: CIFP, database: path.join(folder, 'faa.sqlite') });
  db = NavDatabase.open(path.join(folder, 'faa.sqlite'));
});
after(async () => {
  if (!present) return;
  db.close();
  await rm(folder, { recursive: true, force: true });
});

/** A NASR file as rows of named values. Text values are in double quotes, and a comma inside quotes is not a separator. */
function nasr(name: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  for (const line of readFileSync(path.join(NASR, name), 'latin1').split(/\r?\n/)) {
    if (line === '') continue;
    const cells: string[] = [];
    let cell = '';
    let quoted = false;
    for (const character of line) {
      if (character === '"') quoted = !quoted;
      else if (character === ',' && !quoted) {
        cells.push(cell);
        cell = '';
      } else cell += character;
    }
    cells.push(cell);
    rows.push(cells);
  }
  const head = rows.shift() ?? [];
  return rows.map((cells) => Object.fromEntries(head.map((column, index) => [column, cells[index] ?? ''])));
}

const share = (part: number, whole: number): string => `${part} of ${whole}`;

test('airways: every stretch the second listing has is in the database, as long, and no gap is closed', { skip }, (t) => {
  const byAirway = new Map<string, Array<Record<string, string>>>();
  for (const row of nasr('AWY_SEG_ALT.csv')) {
    const list = byAirway.get(row['AWY_ID'] ?? '');
    if (list) list.push(row);
    else byAirway.set(row['AWY_ID'] ?? '', [row]);
  }
  let airways = 0;
  let stretches = 0;
  let stretchesHeld = 0;
  let gaps = 0;
  let gapsClosed = 0;
  let lengths = 0;
  let lengthsAgree = 0;
  let altitudes = 0;
  let altitudesAgree = 0;
  for (const [ident, rows] of byAirway) {
    const segments = db.airway(ident);
    if (segments.length === 0) continue;
    airways++;
    const onAirway = new Set(segments.flatMap((segment) => [segment.from.ident, segment.to.ident]));
    const held = new Map(segments.flatMap((segment) => [[`${segment.from.ident}>${segment.to.ident}`, segment] as const, [`${segment.to.ident}>${segment.from.ident}`, segment] as const]));
    for (const row of rows) {
      const from = row['FROM_POINT'] ?? '';
      const to = row['TO_POINT'] ?? '';
      // The second listing also has points the first does not name, such as where an airway crosses a border.
      if (to === '' || !onAirway.has(from) || !onAirway.has(to)) continue;
      const mine = held.get(`${from}>${to}`);
      if (row['AWY_SEG_GAP_FLAG'] === 'Y') {
        gaps++;
        if (mine) gapsClosed++;
        continue;
      }
      stretches++;
      if (!mine) continue;
      stretchesHeld++;
      const length = Number(row['MAG_COURSE_DIST']);
      if (mine.distance !== null && length > 0) {
        lengths++;
        if (Math.abs(mine.distance - length) <= 0.6) lengthsAgree++;
      }
      // An airway can have one lowest altitude in each direction, and the two listings may start from opposite ends.
      const lowest = [row['MIN_ENROUTE_ALT'], row['MIN_ENROUTE_ALT_OPPOSITE']].filter((value) => value !== undefined && value !== '').map(Number);
      if (mine.minimumAltitude !== null && lowest.length > 0) {
        altitudes++;
        if (lowest.includes(mine.minimumAltitude) || (mine.minimumAltitude2 !== null && lowest.includes(mine.minimumAltitude2))) altitudesAgree++;
      }
    }
  }
  t.diagnostic(`${airways} airways; stretches in the database ${share(stretchesHeld, stretches)}; gaps closed ${share(gapsClosed, gaps)}; same length ${share(lengthsAgree, lengths)}; same lowest altitude ${share(altitudesAgree, altitudes)}`);
  assert.ok(airways > 1000 && stretches > 10_000, 'there is enough to compare');
  assert.ok(stretchesHeld >= stretches * 0.995, `only ${share(stretchesHeld, stretches)} stretches are in the database`);
  assert.ok(gaps > 50 && gapsClosed <= gaps * 0.01, `${share(gapsClosed, gaps)} gaps are joined in the database`);
  assert.ok(lengthsAgree >= lengths * 0.99, `only ${share(lengthsAgree, lengths)} stretches are as long in both`);
  assert.ok(altitudesAgree >= altitudes * 0.95, `only ${share(altitudesAgree, altitudes)} stretches have the same lowest altitude in both`);
});

/** True if the items of `few` all appear in `many`, in the same order. */
function inOrderWithin(few: readonly string[], many: readonly string[]): boolean {
  let at = 0;
  for (const item of many) if (item === few[at]) at++;
  return at === few.length;
}

/**
 * Hold the transitions of every arrival, or of every departure, against the
 * database. The second listing names a procedure by a code such as
 * `DSNEE.DSNEE6`, a transition by one such as `EMLLD.DSNEE6`, and an airport
 * without the `K` that the first puts before it.
 */
function compareTransitions(kind: ProcedureKind, baseFile: string, routeFile: string, codeColumn: string, names: (code: string, transitionCode: string) => { procedure: string; transition: string }): { compared: number; same: number; inOrder: number } {
  const served = new Map(nasr(baseFile).map((row) => [row[codeColumn] ?? '', (row['SERVED_ARPT'] ?? '').split(/\s+/).filter(Boolean)]));
  const points = new Map<string, Array<{ order: number; point: string }>>();
  for (const row of nasr(routeFile)) {
    if (row['ROUTE_PORTION_TYPE'] !== 'TRANSITION') continue;
    const key = `${row[codeColumn]}|${row['TRANSITION_COMPUTER_CODE']}`;
    const entry = { order: Number(row['POINT_SEQ']), point: row['POINT'] ?? '' };
    const list = points.get(key);
    if (list) list.push(entry);
    else points.set(key, [entry]);
  }
  let compared = 0;
  let same = 0;
  let inOrder = 0;
  for (const [key, list] of points) {
    const [code = '', transitionCode = ''] = key.split('|');
    const { procedure, transition } = names(code, transitionCode);
    const theirs = list.sort((a, b) => a.order - b.order).map((entry) => entry.point);
    let found = false;
    let exactly = false;
    let ordered = false;
    for (const airport of served.get(code) ?? []) {
      for (const ident of [`K${airport}`, airport]) {
        for (const part of db.procedure(ident, kind, procedure)?.parts ?? []) {
          if (part.transition !== transition) continue;
          found = true;
          const mine = part.legs.flatMap((leg) => (leg.fix === null ? [] : [leg.fix.ident]));
          // The second listing gives a departure's transition from the airport outwards and an arrival's inwards, as the first does.
          if (mine.length === theirs.length && mine.every((ident2, index) => ident2 === theirs[index])) exactly = true;
          if (inOrderWithin(theirs, mine)) ordered = true;
        }
      }
    }
    if (!found) continue;
    compared++;
    if (exactly) same++;
    if (ordered) inOrder++;
  }
  return { compared, same, inOrder };
}

test('airways: each one is lines the unit can list, with every stretch in a line and every fix found again', { skip }, (t) => {
  // Every airway the database has, by name. The unit never asks for this list, so the database does not offer it.
  const file = new DatabaseSync(path.join(folder, 'faa.sqlite'), { readOnly: true });
  const names = file.prepare('select distinct airway from airway_segment order by airway').all().map((row) => String(row['airway']));
  file.close();
  assert.ok(names.length > 1000, `${names.length} airways`);

  let stretches = 0;
  let lines = 0;
  let fixes = 0;
  let longest = 0;
  let inParts = 0;
  for (const name of names) {
    const segments = db.airway(name);
    stretches += segments.length;
    const made = airwayLines(segments);
    assert.equal(made.reduce((sum, line) => sum + line.fixes.length - 1, 0), segments.length, `${name}: a stretch of it is in no line`);
    if (made.length > 1) inParts++;
    for (const line of made) {
      lines++;
      fixes += line.fixes.length;
      longest = Math.max(longest, line.fixes.length);
      assert.equal(new Set(line.fixes.map((fix) => fix.ident)).size, line.fixes.length, `${name} passes a fix twice`);
      // What a flight plan would be given for each fix: the record that looking its name up finds at that place.
      const records = lineRecords(db, line);
      assert.ok(records !== null, `${name}: the database does not find one of its fixes`);
      records.forEach((record, index) => assert.equal(placeOnLine(line, record.ident, record.position), index, `${name}: ${record.ident}`));
    }
  }
  assert.ok(lines >= names.length && stretches > 10000);
  t.diagnostic(`${names.length} airways are ${lines} lines of ${fixes} fixes in all; ${inParts} airways are more than one line; the longest line has ${longest} fixes`);
});

test('arrivals: the transitions have the fixes of the second listing, in its order', { skip }, (t) => {
  const result = compareTransitions('star', 'STAR_BASE.csv', 'STAR_RTE.csv', 'STAR_COMPUTER_CODE', (code, transitionCode) => ({ procedure: code.split('.')[1] ?? '', transition: transitionCode.split('.')[0] ?? '' }));
  t.diagnostic(`${result.compared} transitions compared; the same fixes ${share(result.same, result.compared)}; the second listing's fixes in order within the database's ${share(result.inOrder, result.compared)}`);
  assert.ok(result.compared > 1500, `only ${result.compared} transitions could be compared`);
  // The coded file also has fixes that a plain list leaves out, so "the same" is asked of most and "in order" of nearly all.
  assert.ok(result.same >= result.compared * 0.95, `only ${share(result.same, result.compared)} transitions have the same fixes`);
  assert.ok(result.inOrder >= result.compared * 0.98, `only ${share(result.inOrder, result.compared)} transitions have the fixes in the same order`);
});

test('departures: the transitions have the fixes of the second listing, in its order', { skip }, (t) => {
  const result = compareTransitions('sid', 'DP_BASE.csv', 'DP_RTE.csv', 'DP_COMPUTER_CODE', (code, transitionCode) => ({ procedure: code.split('.')[0] ?? '', transition: transitionCode.split('.')[1] ?? '' }));
  t.diagnostic(`${result.compared} transitions compared; the same fixes ${share(result.same, result.compared)}; the second listing's fixes in order within the database's ${share(result.inOrder, result.compared)}`);
  assert.ok(result.compared > 1200, `only ${result.compared} transitions could be compared`);
  assert.ok(result.same >= result.compared * 0.9, `only ${share(result.same, result.compared)} transitions have the same fixes`);
  assert.ok(result.inOrder >= result.compared * 0.97, `only ${share(result.inOrder, result.compared)} transitions have the fixes in the same order`);
});

test('localizers: the same frequency, runway and place as in the second listing', { skip }, (t) => {
  let compared = 0;
  let frequency = 0;
  let runway = 0;
  let place = 0;
  for (const row of nasr('ILS_BASE.csv')) {
    const name = row['ILS_LOC_ID'] ?? '';
    const mine = [`K${row['ARPT_ID']}`, row['ARPT_ID'] ?? ''].flatMap((airport) => db.localizers(airport)).find((localizer) => localizer.ident === `I${name}` || localizer.ident === name);
    if (mine === undefined) continue;
    compared++;
    if (Math.abs(mine.frequency - Number(row['LOC_FREQ'])) < 0.006) frequency++;
    if (mine.runway === `RW${(row['RWY_END_ID'] ?? '').padStart(2, '0')}`) runway++;
    if (Math.abs(mine.position.lat - Number(row['LAT_DECIMAL'])) < 0.002 && Math.abs(mine.position.lon - Number(row['LONG_DECIMAL'])) < 0.002) place++;
  }
  t.diagnostic(`${compared} localizers compared; same frequency ${share(frequency, compared)}; same runway ${share(runway, compared)}; same place ${share(place, compared)}`);
  assert.ok(compared > 800, `only ${compared} localizers could be compared`);
  assert.ok(frequency >= compared * 0.995, `only ${share(frequency, compared)} localizers have the same frequency`);
  assert.ok(place >= compared * 0.995, `only ${share(place, compared)} localizers are in the same place`);
  // Some localizers are not lined up with a runway, and the second listing then gives a runway end of its own making.
  assert.ok(runway >= compared * 0.98, `only ${share(runway, compared)} localizers serve the same runway`);
});

test('every procedure in the database can be read back whole', { skip }, (t) => {
  // Not a comparison: every airport's procedures are listed and each is read, to see that none trips the reader.
  const airports = new Set<string>();
  for (const row of nasr('STAR_BASE.csv')) for (const airport of (row['SERVED_ARPT'] ?? '').split(/\s+/)) if (airport !== '') airports.add(`K${airport}`);
  let procedures = 0;
  let legs = 0;
  let withoutPlace = 0;
  for (const airport of airports) {
    for (const summary of db.procedures(airport)) {
      const procedure = db.procedure(airport, summary.kind, summary.ident);
      assert.ok(procedure !== null, `${summary.ident} at ${airport} is listed and cannot be read`);
      procedures++;
      assert.deepEqual(procedure.parts.map((part) => part.legs.length), summary.parts.map((part) => part.legs), `${summary.ident} at ${airport}`);
      for (const part of procedure.parts) {
        for (const leg of part.legs) {
          legs++;
          if (leg.fix !== null && leg.fix.position === null) withoutPlace++;
        }
      }
    }
  }
  t.diagnostic(`${airports.size} airports; ${procedures} procedures read; ${legs} legs; ${withoutPlace} name a fix the file does not hold`);
  assert.ok(procedures > 5000 && legs > 80_000, 'there is enough to read');
  assert.ok(withoutPlace <= legs * 0.001, `${withoutPlace} legs name a fix that the database does not have`);
});

test('departures, arrivals and approaches: every choice the unit offers gives waypoints a flight plan can hold', { skip }, (t) => {
  // Every airport that has a procedure. The unit never asks for this list, so the database does not offer it.
  const file = new DatabaseSync(path.join(folder, 'faa.sqlite'), { readOnly: true });
  const airports = file.prepare('select distinct airport from procedure order by airport').all().map((row) => String(row['airport']));
  file.close();
  assert.ok(airports.length > 2500, `${airports.length} airports`);

  const nav = cachedNav(db);

  const offered = { sid: 0, star: 0, approach: 0 };
  const given = { sid: 0, star: 0, approach: 0 };
  const waypoints = { sid: 0, star: 0, approach: 0 };
  const tags: Record<string, number> = {};
  let longest = 0;
  let longestOf = '';
  let fromRunway = 0;
  let runwayFound = 0;
  let withMap = 0;
  let withMissed = 0;
  let headings = 0;
  let kept = 0;
  const same = (a: PlanWaypoint, b: PlanWaypoint): boolean => a.ident === b.ident && distanceNm(a.position, b.position) < 1;
  for (const airport of airports) {
    nav.forget();
    for (const kind of PLAN_PROCEDURES) {
      for (const option of procedureOptions(nav, airport, kind)) {
        const what = `${airport} ${kind} ${option.ident} by ${String(option.transition)} for ${String(option.runway)}`;
        offered[kind]++;
        // What the pages show of a choice has room on them.
        assert.match(option.name, /^[A-Z0-9][A-Z0-9 -]{0,5}$/, what);
        if (option.transition !== null) assert.match(option.transition, /^[A-Z0-9]{1,5}$/, what);
        if (option.runway !== null) assert.match(option.runway, /^RW[0-9A-Z]{1,3}$/, what);

        const own = procedureWaypoints(nav, airport, option);
        if (own === null) continue;
        given[kind]++;
        waypoints[kind] += own.length;
        assert.ok(own.every((waypoint) => waypoint.procedure === kind), what);
        const runway = kind === 'sid' ? departureRunway(nav, airport, option) : null;
        if (kind === 'sid' && option.runway !== null) {
          fromRunway++;
          if (runway !== null) runwayFound++;
        }
        // A departure that is headings from the runway has no waypoint of its own. Its plan begins at the runway.
        const whole = runway === null ? own : [runway, ...own];
        if (own.length === 0) headings++;
        assert.ok(kind === 'sid' ? whole.length >= 1 : own.length >= 1, `${what} has nothing for a plan`);
        if (whole.length > longest) {
          longest = whole.length;
          longestOf = what;
        }

        const fence = own.findIndex((waypoint) => waypoint.missed);
        const before = fence < 0 ? own : own.slice(0, fence);
        if (kind === 'approach') {
          // The missed approach point is the last waypoint before the fence, and one waypoint at most is beyond it.
          const map = own.findIndex((waypoint) => waypoint.role === 'MAP');
          if (map >= 0) {
            withMap++;
            assert.equal(map, before.length - 1, `${what}: ${own.map((waypoint) => `${waypoint.role ?? ''} ${waypoint.ident}`).join(',')}`);
          }
          if (fence >= 0) {
            withMissed++;
            assert.equal(fence, own.length - 1, `${what} has more than one waypoint beyond the fence`);
          }
          for (const waypoint of own) {
            if (waypoint.role === undefined) continue;
            assert.ok(WAYPOINT_ROLES.includes(waypoint.role), what);
            tags[waypoint.role] = (tags[waypoint.role] ?? 0) + 1;
          }
          assert.ok(before.filter((waypoint) => waypoint.role === 'FAF').length <= 1 && before.filter((waypoint) => waypoint.role === 'MAP').length <= 1, `${what} has two of one tag`);
        } else {
          assert.ok(own.every((waypoint) => waypoint.role === undefined && waypoint.missed === undefined), what);
        }
        // The same place is not listed twice running, but for a procedure turn, which begins and ends at one place.
        before.forEach((waypoint, index) => {
          const next = before[index + 1];
          if (next !== undefined && same(waypoint, next)) assert.ok(waypoint.role === 'PT' || next.role === 'PT', `${what} lists ${waypoint.ident} twice running`);
        });

        // A plan takes it, and the file of stored plans gives it back as it was.
        const plans = new FlightPlans();
        const record = { airport, ident: option.ident, name: option.name, transition: option.transition, runway: option.runway };
        if (whole.length > STORED_PLAN_CAPACITY) {
          assert.equal(plans.setProcedure(1, kind, record, whole), 'no-room', what);
          continue;
        }
        assert.equal(plans.setProcedure(1, kind, record, whole), 'done', what);
        // The file is text, and it is the text that has to be the same: a variation of nothing west is written as nothing.
        const written = JSON.stringify(plansDocument(plans));
        const back = readPlansDocument(JSON.parse(written));
        assert.deepEqual(back.problems, [], what);
        assert.equal(JSON.stringify(plansDocument(new FlightPlans(back.plans, back.procedures))), written, what);
        kept++;
      }
    }
  }

  const all = offered.sid + offered.star + offered.approach;
  const made = given.sid + given.star + given.approach;
  const mean = (kind: ProcedureKind): string => (waypoints[kind] / Math.max(1, given[kind])).toFixed(1);
  t.diagnostic(`${airports.length} airports; choices: ${offered.sid} departures, ${offered.star} arrivals, ${offered.approach} approaches; waypoints given for ${share(made, all)}, on average ${mean('sid')}, ${mean('star')} and ${mean('approach')}`);
  t.diagnostic(`the longest is ${longest} waypoints (${longestOf}); ${share(kept, made)} went into a stored plan and came back from its file the same`);
  t.diagnostic(`departures from one runway whose runway the database has: ${share(runwayFound, fromRunway)}, and ${headings} of them are headings with no waypoint; approaches with a missed approach point ${share(withMap, given.approach)}, with a waypoint beyond it ${share(withMissed, given.approach)}; tags ${Object.entries(tags).sort().map(([tag, count]) => `${tag} ${count}`).join(', ')}`);
  assert.ok(offered.sid > 5000 && offered.star > 5000 && offered.approach > 10_000, 'there is enough to choose from');
  // A choice is not given when one of its fixes is not in the file. That is rare.
  assert.ok(made >= all * 0.999, `waypoints could be given for only ${share(made, all)} choices`);
  assert.ok(kept >= made * 0.999, `only ${share(kept, made)} fit a stored plan`);
  assert.ok(runwayFound >= fromRunway * 0.999, `only ${share(runwayFound, fromRunway)} departures begin at a runway the database has`);
  assert.ok(withMap >= given.approach * 0.999 && withMissed >= given.approach * 0.99, 'nearly every approach has a missed approach point and a waypoint beyond it');
});

test('flight plan files: every procedure of the file can be named in a file, and a plan that is written is read back the same', { skip }, (t) => {
  const file = new DatabaseSync(path.join(folder, 'faa.sqlite'), { readOnly: true });
  const airports = file.prepare('select distinct airport from procedure order by airport').all().map((row) => String(row['airport']));
  file.close();

  // 1. The names. A file names a procedure, its transition and its runway, and the readers take a name only if it looks
  // like one. MSFS names an approach by its kind, runway and letter: two approaches of one airport must not come to the
  // same three, or a file could not say which is meant.
  const NAME = /^[A-Z0-9-]{1,8}$/;
  let names = 0;
  let approaches = 0;
  let noWord = 0;
  const alike: string[] = [];
  const kinds = new Map<string, number>();
  for (const airport of airports) {
    const said = new Map<string, string>();
    for (const kind of PLAN_PROCEDURES) {
      for (const option of procedureOptions(db, airport, kind)) {
        names++;
        const what = `${airport} ${kind} ${option.ident}`;
        assert.match(option.ident, NAME, what);
        if (option.transition !== null) assert.match(option.transition, NAME, what);
        if (option.runway !== null) assert.ok(runwayParts(option.runway) !== null, `${what}: ${option.runway} is no runway a file can name`);
        if (kind !== 'approach') continue;
        approaches++;
        const words = approachWords(option.ident);
        if (words === null) {
          noWord++;
          continue;
        }
        kinds.set(words.type, (kinds.get(words.type) ?? 0) + 1);
        // What MSFS would call it is what the unit knows of it: the runway it leads to, and none for one that leads to the airport.
        assert.equal(words.runway, option.runway, what);
        const key = `${words.type} ${words.runway ?? ''} ${words.suffix ?? ''}`;
        const other = said.get(key);
        if (other !== undefined && other !== option.ident && !alike.includes(`${airport} ${other}`)) alike.push(`${airport} ${other}`, `${airport} ${option.ident}`);
        said.set(key, option.ident);
      }
    }
  }
  t.diagnostic(`${names} choices have names a file can carry; of ${approaches} choices of an approach, MSFS has no word for ${noWord}, and ${alike.length} are told apart by nothing MSFS names (${alike.slice(0, 6).join(', ')})`);
  t.diagnostic(`the kinds of approach in MSFS's words: ${[...kinds].map(([word, count]) => `${word} ${count}`).join(', ')}`);
  assert.ok(names > 30_000 && approaches > 10_000);
  assert.ok(noWord <= approaches * 0.01, `${noWord} approaches have no word in MSFS`);
  assert.ok(alike.length <= approaches * 0.01, `${alike.length} approaches cannot be told apart in a file for MSFS`);

  // 2. The files. At every fifth airport a plan from the airport back to itself is given one departure, one arrival and one
  // approach, another choice at each airport, written in each of the three formats and read in again by the same unit.
  let t0 = Date.UTC(2026, 11, 26, 18, 0, 0);
  const cdu = new Cdu({ nav: db, now: () => t0, selfTestMs: 0 });
  cdu.tick();
  const plans = cdu.system.plans;
  const line = (waypoints: readonly PlanWaypoint[]): string => waypoints.map((waypoint) => `${waypoint.ident}${waypoint.procedure === undefined ? '' : `:${waypoint.procedure}`}`).join(' ');
  const seen = { airports: 0, files: 0, same: 0, sid: 0, star: 0, approach: 0, withoutApproach: 0 };
  const why = new Map<string, number>();
  let turn = 0;
  for (const airport of airports.filter((_, index) => index % 5 === 0)) {
    const record = db.find(airport, null).find((found) => found.kind === 'airport');
    if (record === undefined) continue;
    plans.erase(1);
    assert.ok(plans.replace(1, [record, record].map(planWaypoint)));
    turn++;
    for (const kind of PLAN_PROCEDURES) {
      const options = procedureOptions(db, airport, kind);
      const option = options[turn % Math.max(1, options.length)];
      const own = option === undefined ? null : procedureWaypoints(db, airport, option);
      if (option === undefined || own === null) continue;
      const whole = planProcedure(db, airport, option, own);
      if (whole.waypoints.length > 0 && plans.setProcedure(1, kind, whole.record, whole.waypoints) === 'done') seen[kind]++;
    }
    seen.airports++;
    const original = { waypoints: plans.waypoints(1).map(planWaypoint), procedures: plans.procedures(1) };
    for (const format of WRITTEN_FORMATS) {
      const written = cdu.exportFile(1, format, 30_000);
      const what = `${airport} as ${format}: ${line(original.waypoints)}`;
      assert.ok(written.ok, what);
      const back = cdu.importFile(written.text, 'stored');
      assert.ok(back.ok, `${what}: ${back.ok ? '' : back.reason}`);
      seen.files++;
      const got = { waypoints: plans.waypoints(back.plan), procedures: plans.procedures(back.plan) };
      if (JSON.stringify(got) === JSON.stringify(original)) {
        seen.same++;
      } else {
        // The one thing a file for MSFS can lose is the approach: one it has no word for, and one that its words do not
        // tell from another. The older form names no way in; which one it is shows in the waypoints it lists.
        const lost = [...written.notes, ...back.notes].find((note) => /^(MSFS has no name for the approach|The approach .* It was left out)/.test(note));
        assert.ok(format !== 'fms' && original.procedures.approach !== undefined && lost !== undefined, `${what}\n came back as ${line(got.waypoints)}\n ${[...written.notes, ...back.notes].join('\n ')}`);
        const reason = lost.replace(/^The approach .*? (has \d+ transitions|is one of \d+|is not among)/, 'the approach $1').replace(/ in the unit's navigation data.*$/, '').replace(/^MSFS has no name for the approach.*$/, 'MSFS has no name for the approach');
        why.set(`${format}: ${reason}`, (why.get(`${format}: ${reason}`) ?? 0) + 1);
        // Without the approach it is the same plan: its departure and its arrival as they were, and the airport at the end.
        const { approach: _approach, ...rest } = original.procedures;
        assert.deepEqual(got.procedures, rest, what);
        const ofProcedures = (waypoints: readonly PlanWaypoint[]): string => line(waypoints.filter((waypoint) => waypoint.procedure === 'sid' || waypoint.procedure === 'star'));
        assert.equal(ofProcedures(got.waypoints), ofProcedures(original.waypoints), what);
        assert.equal(got.waypoints.at(-1)?.ident, airport, what);
        seen.withoutApproach++;
      }
      plans.erase(back.plan);
    }
    t0 += 1000;
  }
  t.diagnostic(`${seen.airports} airports, each with a plan of its own: ${seen.sid} with a departure, ${seen.star} with an arrival, ${seen.approach} with an approach; ${seen.files} files written and read`);
  t.diagnostic(`${share(seen.same, seen.files)} came back exactly the same; ${seen.withoutApproach} came back without the approach: ${[...why].map(([reason, count]) => `${count} ${reason}`).join('; ')}`);
  assert.ok(seen.airports > 500 && seen.sid > 50 && seen.star > 30 && seen.approach > 400, JSON.stringify(seen));
  assert.equal(seen.same + seen.withoutApproach, seen.files);
  // X-Plane's file names an approach as the data does, and so does the unit when it reads one. Nearly every file comes back whole.
  assert.ok(seen.same >= seen.files * 0.99, JSON.stringify(seen));
});
