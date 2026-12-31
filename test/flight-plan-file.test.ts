/**
 * The file the stored flight plans are kept in. It cannot be made again from
 * anything, so what matters most here is what happens to a file that could not
 * be read: it is never written over before a copy of it has been kept.
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { PLANS_FORMAT, PLANS_VERSION, plansDocument } from '../src/core/fpl/plans-file.ts';
import { FlightPlans } from '../src/core/fpl/plans.ts';
import { FlightPlanFile, PLANS_FILE_LIMIT } from '../src/host/flight-plan-file.ts';
import { KDAL, KHPN, ROUTE_TO_KHPN, TRM_USA } from './fixtures/nav.ts';

const folders: string[] = [];
async function tempFolder(): Promise<string> {
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-plans-'));
  folders.push(folder);
  return folder;
}
after(async () => {
  for (const folder of folders) await rm(folder, { recursive: true, force: true });
});

const AT = (): Date => new Date(Date.UTC(2026, 11, 26, 18, 42, 7));
const COPY = 'flight-plans.unread-20261226T184207.json';

/** A unit's plans with two stored ones. */
function somePlans(): FlightPlans {
  const plans = new FlightPlans();
  [KDAL, ...ROUTE_TO_KHPN, KHPN].forEach((record, i) => plans.insert(6, i, record));
  [KHPN, TRM_USA].forEach((record, i) => plans.insert(2, i, record));
  return plans;
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(() => true, () => false);
}

test('with no file there are no plans, and that is no problem', async () => {
  const folder = await tempFolder();
  const store = new FlightPlanFile(path.join(folder, 'user', 'flight-plans.json'));
  assert.deepEqual(await store.load(), { plans: new Map(), procedures: new Map(), problems: [], copy: null });
  await store.flush();
  assert.deepEqual(await readdir(folder), [], 'reading makes no file and no folder');
});

test('a change to a stored plan is in the file at once, and is read back the next time', async () => {
  const folder = await tempFolder();
  const file = path.join(folder, 'user', 'flight-plans.json'); // the folder is made when it is needed
  const store = new FlightPlanFile(file);
  await store.load();
  const plans = new FlightPlans();
  store.keep(plans);

  plans.insert(6, 0, KDAL);
  await store.flush();
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), plansDocument(plans));
  plans.insert(6, 1, KHPN);
  plans.insert('active', 0, TRM_USA); // not a stored plan: nothing to write
  await store.flush();
  const onDisk = JSON.parse(await readFile(file, 'utf8')) as { plans: { waypoints: unknown[] }[] };
  assert.equal(onDisk.plans.length, 1);
  assert.equal(onDisk.plans[0]?.waypoints.length, 2);

  const again = new FlightPlanFile(file);
  const read = await again.load();
  assert.deepEqual(read.problems, []);
  assert.equal(read.copy, null);
  assert.deepEqual(plansDocument(new FlightPlans(read.plans)), plansDocument(plans));

  plans.erase(6);
  await store.flush();
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { format: PLANS_FORMAT, version: PLANS_VERSION, plans: [] }, 'the last plan erased leaves a file that says there are none');
});

test('the procedures of a stored plan are in the file with it, and are read back the next time', async () => {
  const folder = await tempFolder();
  const file = path.join(folder, 'flight-plans.json');
  const store = new FlightPlanFile(file);
  await store.load();
  const plans = somePlans();
  store.keep(plans);
  const departure = { airport: 'KDAL', ident: 'OUT1', name: 'OUT1', transition: 'TRM', runway: null };
  assert.equal(plans.setProcedure(6, 'sid', departure, [TRM_USA]), 'done');
  await store.flush();

  const read = await new FlightPlanFile(file).load();
  assert.deepEqual(read.problems, []);
  assert.deepEqual([...read.procedures], [[6, { sid: departure }]]);
  const next = new FlightPlans(read.plans, read.procedures);
  assert.deepEqual(next.procedures(6), { sid: departure });
  assert.deepEqual(next.waypoints(6).slice(0, 3).map((waypoint) => `${waypoint.ident}:${waypoint.procedure ?? ''}`), ['KDAL:', 'TRM:sid', 'LIT:']);
  assert.deepEqual(plansDocument(next), plansDocument(plans));
});

test('keeping can be stopped', async () => {
  const folder = await tempFolder();
  const file = path.join(folder, 'flight-plans.json');
  const store = new FlightPlanFile(file);
  await store.load();
  const plans = new FlightPlans();
  const stop = store.keep(plans);
  stop();
  plans.insert(1, 0, KDAL);
  await store.flush();
  assert.equal(await exists(file), false);
});

test('a change puts a whole new file in the place of the old one, and never writes into it', async () => {
  const folder = await tempFolder();
  const file = path.join(folder, 'flight-plans.json');
  const store = new FlightPlanFile(file);
  await store.load();
  const plans = new FlightPlans();
  store.keep(plans);
  plans.insert(1, 0, KDAL);
  await store.flush();
  const first = await stat(file, { bigint: true });
  plans.insert(1, 1, KHPN);
  await store.flush();
  const second = await stat(file, { bigint: true });
  // A file written in place keeps its identity. One that was put there in place of another has a new one.
  assert.notEqual(second.ino, first.ino);
});

test('many changes in a row end with the last one on disk, and a reader never sees half a file', async () => {
  const folder = await tempFolder();
  const file = path.join(folder, 'flight-plans.json');
  const errors: unknown[] = [];
  const store = new FlightPlanFile(file, { onError: (error) => errors.push(error) });
  await store.load();
  const plans = somePlans();
  store.keep(plans);

  let reading = true;
  let reads = 0;
  const reader = (async (): Promise<void> => {
    while (reading) {
      const text = await readFile(file, 'utf8').catch(() => null);
      if (text !== null) {
        reads++;
        const document = JSON.parse(text) as { format?: unknown }; // throws on half a file
        assert.equal(document.format, PLANS_FORMAT);
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  })();

  for (let round = 0; round < 40; round++) {
    // A burst of changes with no pause, as when a plan is erased and typed in again.
    plans.erase(9);
    for (let i = 0; i < 50; i++) plans.insert(9, i, { ...KDAL, ident: `W${round}X${i}` });
    await new Promise((resolve) => setImmediate(resolve));
  }
  await store.flush();
  reading = false;
  await reader;

  assert.deepEqual(errors, [], 'no change was refused, also where a file that is being read cannot be replaced at once');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), plansDocument(plans));
  assert.ok(reads > 0, 'the reader did read while the file was being written');
  assert.deepEqual((await readdir(folder)).sort(), ['flight-plans.json'], 'no temporary file is left behind');
});

test('a damaged file gives no plans, and a copy of it is kept before anything is written', async () => {
  const folder = await tempFolder();
  const file = path.join(folder, 'flight-plans.json');
  const damaged = '{"format":"uns-xls-flight-plans","version":1,"plans":[{"number":6,"waypo';
  await writeFile(file, damaged);

  const store = new FlightPlanFile(file, { now: AT });
  const read = await store.load();
  assert.equal(read.plans.size, 0);
  assert.deepEqual(read.problems, ['it is damaged: it cannot be read as JSON']);
  assert.equal(read.copy, path.join(folder, COPY));
  assert.equal(await readFile(path.join(folder, COPY), 'utf8'), damaged);
  assert.equal(await readFile(file, 'utf8'), damaged, 'the file itself is untouched until there is something to write');

  const plans = new FlightPlans();
  store.keep(plans);
  plans.insert(1, 0, KDAL);
  await store.flush();
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), plansDocument(plans), 'the next change is written as usual');
  assert.equal(await readFile(path.join(folder, COPY), 'utf8'), damaged, 'and the copy stays as it was');
});

test('a file made by a later version of the program is not read, and not lost', async () => {
  const folder = await tempFolder();
  const file = path.join(folder, 'flight-plans.json');
  const later = JSON.stringify({ format: PLANS_FORMAT, version: PLANS_VERSION + 1, plans: [{ number: 1, legs: ['something this program does not know'] }] });
  await writeFile(file, later);

  const store = new FlightPlanFile(file, { now: AT });
  const read = await store.load();
  assert.equal(read.plans.size, 0);
  assert.deepEqual(read.problems, ['it was made by another version of the program (its version is 4, this program reads up to 3)']);
  const plans = new FlightPlans();
  store.keep(plans);
  plans.insert(3, 0, KDAL);
  await store.flush();
  assert.equal(await readFile(path.join(folder, COPY), 'utf8'), later, 'what the later version wrote is still there, under another name');
});

test('a file with one plan that cannot be right gives the others, and is kept whole as a copy', async () => {
  const folder = await tempFolder();
  const file = path.join(folder, 'flight-plans.json');
  const document = plansDocument(somePlans()) as unknown as { plans: { number: number; waypoints: Record<string, unknown>[] }[] };
  const six = document.plans.find((plan) => plan.number === 6);
  if (six?.waypoints[3]) six.waypoints[3]['lat'] = 91;
  const text = JSON.stringify(document);
  await writeFile(file, text);

  const store = new FlightPlanFile(file, { now: AT });
  const read = await store.load();
  assert.deepEqual([...read.plans.keys()], [2]);
  assert.deepEqual(read.problems, ['flight plan 6 is left out: waypoint 4 has no position that can be right']);
  assert.equal(await readFile(path.join(folder, COPY), 'utf8'), text, 'plan 6 can still be got back by hand');
});

test('a file far too large to be one of flight plans is moved aside without being read', async () => {
  const folder = await tempFolder();
  const file = path.join(folder, 'flight-plans.json');
  await writeFile(file, Buffer.alloc(PLANS_FILE_LIMIT + 1, 0x20));

  const store = new FlightPlanFile(file, { now: AT });
  const read = await store.load();
  assert.equal(read.plans.size, 0);
  assert.deepEqual(read.problems, [`it is ${PLANS_FILE_LIMIT + 1} bytes, more than a file of flight plans can be`]);
  assert.equal(read.copy, path.join(folder, COPY));
  assert.deepEqual(await readdir(folder), [COPY], 'moved, not copied');
  assert.equal((await stat(path.join(folder, COPY))).size, PLANS_FILE_LIMIT + 1);

  // A file of exactly the limit is read, and found not to be one of ours.
  await writeFile(file, Buffer.alloc(PLANS_FILE_LIMIT, 0x20));
  assert.deepEqual((await new FlightPlanFile(file, { now: () => new Date(0) }).load()).problems, ['it is damaged: it cannot be read as JSON']);
});

test('when no copy can be kept, nothing is written and what is there stays', async () => {
  const folder = await tempFolder();
  const file = path.join(folder, 'flight-plans.json');
  // Something that is in the way and cannot be copied like a file: a folder of that name, with something in it.
  await mkdir(file);
  await writeFile(path.join(file, 'inside'), 'kept');

  const errors: string[] = [];
  const store = new FlightPlanFile(file, { now: AT, onError: (error) => errors.push(String(error)) });
  const read = await store.load();
  assert.equal(read.plans.size, 0);
  assert.equal(read.copy, null);
  assert.equal(read.problems.length, 2);
  assert.equal(read.problems[0], 'it is not a file');
  assert.match(read.problems[1] ?? '', /^no copy of the file could be kept \(.+\), so flight plans are not saved this time and the file stays as it is$/);

  const plans = new FlightPlans();
  store.keep(plans);
  plans.insert(1, 0, KDAL);
  plans.insert(1, 1, KHPN);
  await store.flush();
  assert.equal(await readFile(path.join(file, 'inside'), 'utf8'), 'kept');
  assert.deepEqual(await readdir(folder), ['flight-plans.json'], 'nothing was written beside it either');
  assert.deepEqual(errors, [], 'it was said once, when the file was read');
});

test('a file that has not been read is not written over', async () => {
  const folder = await tempFolder();
  const file = path.join(folder, 'flight-plans.json');
  await writeFile(file, 'whatever is here has not been looked at');
  const errors: string[] = [];
  const store = new FlightPlanFile(file, { onError: (error) => errors.push(error instanceof Error ? error.message : String(error)) });
  store.save(plansDocument(somePlans()));
  await store.flush();
  assert.equal(await readFile(file, 'utf8'), 'whatever is here has not been looked at');
  assert.deepEqual(errors, ['the file of flight plans has not been read yet, so it is not written']);
});

test('a file that cannot be written is reported and stops nothing', async () => {
  const folder = await tempFolder();
  const errors: unknown[] = [];
  const store = new FlightPlanFile(path.join(folder, 'user', 'flight-plans.json'), {
    onError: (error) => {
      errors.push(error);
      throw new Error('and the reporting fails too');
    },
  });
  assert.deepEqual((await store.load()).problems, []);
  // Between reading and writing, something takes the place where the folder would be made.
  await writeFile(path.join(folder, 'user'), 'a file where the folder should be');

  const plans = new FlightPlans();
  store.keep(plans);
  assert.equal(plans.insert(1, 0, KDAL), true, 'the unit goes on');
  assert.equal(plans.insert(1, 1, KHPN), true);
  await store.flush();
  assert.ok(errors.length >= 1 && errors.every((error) => error instanceof Error), `reported ${errors.length} time(s)`);
  assert.equal(plans.waypoints(1).length, 2);
  assert.equal(await readFile(path.join(folder, 'user'), 'utf8'), 'a file where the folder should be');
});

test('a place where no file can be is said when it is read, and nothing is written there', async () => {
  const folder = await tempFolder();
  const blocker = path.join(folder, 'not-a-folder');
  await writeFile(blocker, 'a file where the folder should be');
  const errors: unknown[] = [];
  const store = new FlightPlanFile(path.join(blocker, 'flight-plans.json'), { onError: (error) => errors.push(error) });
  const read = await store.load();
  assert.equal(read.plans.size, 0);
  assert.equal(read.copy, null);
  assert.match(read.problems[0] ?? '', /^it could not be read \(/);
  assert.match(read.problems[1] ?? '', /^no copy of the file could be kept/);
  const plans = new FlightPlans();
  store.keep(plans);
  plans.insert(1, 0, KDAL);
  await store.flush();
  assert.deepEqual(await readdir(folder), ['not-a-folder']);
  assert.deepEqual(errors, []);
});
