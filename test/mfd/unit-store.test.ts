/**
 * A unit's memory in a file.
 *
 * What a unit keeps there, a user cannot make again: waypoints, flight plans,
 * settings. The rules are the ones UNS-XLS keeps for its flight plans: written whole or not at all, and a file that
 * cannot be read is never written over.
 */

import assert from 'node:assert/strict';
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { FileUnitStore, UNIT_MEMORY_FORMAT, UNIT_MEMORY_VERSION } from '../../src/host/mfd/unit-store.ts';

async function inFolder(run: (folder: string) => Promise<void>): Promise<void> {
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-store-'));
  try {
    await run(folder);
  } finally {
    chmodSync(folder, 0o700);
    await rm(folder, { recursive: true, force: true });
  }
}

const store = (file: string, errors: unknown[] = []): FileUnitStore => new FileUnitStore(file, { unit: 'unit-a', saveDelayMs: 5, onError: (error) => errors.push(error) });

test('what a unit keeps is written a moment later and found again by the next run', async () => {
  await inFolder(async (folder) => {
    const file = path.join(folder, 'deeper', 'unit-a.json');
    const first = store(file);
    assert.deepEqual(first.load(), { problems: [], copy: null }, 'no file yet is not a problem');
    first.set('persistent-setting.profile_1.powercycles', '3');
    first.set('fpl1', 'KSNA KPSP');
    first.set('gone', 'x');
    first.delete('gone');
    assert.equal(existsSync(file), false, 'not written within the call that changed it');
    await first.flush();

    const written = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(written, {
      format: UNIT_MEMORY_FORMAT,
      version: UNIT_MEMORY_VERSION,
      unit: 'unit-a',
      entries: { fpl1: 'KSNA KPSP', 'persistent-setting.profile_1.powercycles': '3' },
    });
    assert.deepEqual([UNIT_MEMORY_FORMAT, UNIT_MEMORY_VERSION], ['uns-xls-unit-memory', 1]);
    assert.deepEqual(readdirSync(path.dirname(file)), ['unit-a.json'], 'nothing is left beside it');

    const second = store(file);
    assert.deepEqual(second.load(), { problems: [], copy: null });
    assert.deepEqual(new Map(second.entries()), new Map([['fpl1', 'KSNA KPSP'], ['persistent-setting.profile_1.powercycles', '3']]));
    assert.equal(second.size, 2);
  });
});

test('a change is written by itself after the delay, and many changes are one write', async () => {
  await inFolder(async (folder) => {
    const file = path.join(folder, 'unit-a.json');
    const kept = store(file);
    kept.load();
    for (let i = 0; i < 50; i++) kept.set('count', String(i));
    kept.set('count', '49'); // the same value again is no change
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal((JSON.parse(readFileSync(file, 'utf8')) as { entries: Record<string, string> }).entries['count'], '49');
    await kept.flush(); // nothing is owed: this is quick and changes nothing
    assert.deepEqual(readdirSync(folder), ['unit-a.json']);
  });
});

test('a file that cannot be read is put aside, never written over, and the unit starts empty', async () => {
  const cases: Array<[string, string, RegExp]> = [
    ['not JSON at all', '{"format": "uns-xls-unit-memory", "entr', /could not be read/],
    ['another program\'s file', JSON.stringify({ format: 'something-else', version: 1, unit: 'unit-a', entries: {} }), /not a memory file of this program/],
    ['a later version', JSON.stringify({ format: UNIT_MEMORY_FORMAT, version: 2, unit: 'unit-a', entries: {} }), /version 2 of the memory file, and this program reads version 1/],
    ['another unit\'s memory', JSON.stringify({ format: UNIT_MEMORY_FORMAT, version: 1, unit: 'unit-b', entries: { a: 'b' } }), /the memory of "unit-b", not of "unit-a"/],
    ['no entries', JSON.stringify({ format: UNIT_MEMORY_FORMAT, version: 1, unit: 'unit-a' }), /no entries/],
    ['an entry that is not text', JSON.stringify({ format: UNIT_MEMORY_FORMAT, version: 1, unit: 'unit-a', entries: { good: 'yes', bad: 7 } }), /entry "bad" is not text/],
    ['a list', '[1, 2, 3]', /not a memory file/],
  ];
  for (const [what, text, problem] of cases) {
    await inFolder(async (folder) => {
      const file = path.join(folder, 'unit-a.json');
      writeFileSync(file, text);
      const kept = store(file);
      const loaded = kept.load();
      assert.equal(loaded.problems.length, 1, what);
      assert.match(loaded.problems[0] ?? '', problem, what);
      assert.ok(loaded.copy !== null && path.dirname(loaded.copy) === folder && /unit-a\.json\.unreadable-\d{8}T\d{6}$/.test(loaded.copy), `${what}: kept as ${loaded.copy}`);
      assert.equal(readFileSync(loaded.copy, 'utf8'), text, `${what}: the file as it was`);
      assert.equal(kept.size, 0, `${what}: nothing of it is taken, not even the part that read well`);
      kept.set('new', 'life');
      await kept.flush();
      assert.equal((JSON.parse(readFileSync(file, 'utf8')) as { entries: Record<string, string> }).entries['new'], 'life');
      assert.equal(readFileSync(loaded.copy, 'utf8'), text, `${what}: and the copy stays`);
    });
  }
});

test('if the unreadable file cannot be put aside either, nothing is written for the rest of the run', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  await inFolder(async (folder) => {
    const file = path.join(folder, 'unit-a.json');
    writeFileSync(file, 'what a user would not want to lose, in a form this program cannot read');
    chmodSync(folder, 0o500); // the folder takes no new names: no rename, no temporary file
    const errors: unknown[] = [];
    const kept = store(file, errors);
    const loaded = kept.load();
    assert.equal(loaded.copy, null);
    assert.equal(loaded.problems.length, 2);
    assert.match(loaded.problems[1] ?? '', /could not be put aside .* so nothing will be written to it/);
    kept.set('new', 'life');
    await kept.flush();
    await new Promise((resolve) => setTimeout(resolve, 30));
    chmodSync(folder, 0o700);
    assert.equal(readFileSync(file, 'utf8'), 'what a user would not want to lose, in a form this program cannot read');
    assert.deepEqual(readdirSync(folder), ['unit-a.json']);
    assert.deepEqual(errors, [], 'not writing is the rule here, not a fault to report');
    assert.equal(new Map(kept.entries()).get('new'), 'life', 'the unit itself goes on with what it has');
  });
});

test('a write that fails is reported and owed, and goes out with the next change', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  await inFolder(async (folder) => {
    const file = path.join(folder, 'unit-a.json');
    const errors: unknown[] = [];
    const kept = store(file, errors);
    kept.load();
    kept.set('a', '1');
    await kept.flush();
    chmodSync(folder, 0o500);
    kept.set('b', '2');
    await kept.flush();
    assert.equal(errors.length, 1, 'the unit\'s host is told');
    assert.deepEqual((JSON.parse(readFileSync(file, 'utf8')) as { entries: Record<string, string> }).entries, { a: '1' }, 'the file is the old one, whole');
    chmodSync(folder, 0o700);
    kept.set('c', '3');
    await kept.flush();
    assert.deepEqual((JSON.parse(readFileSync(file, 'utf8')) as { entries: Record<string, string> }).entries, { a: '1', b: '2', c: '3' });
    assert.equal(errors.length, 1);
  });
});

test('what no unit would keep is not taken', async () => {
  await inFolder(async (folder) => {
    const kept = store(path.join(folder, 'unit-a.json'));
    kept.load();
    kept.set('k'.repeat(401), 'a key no unit has');
    kept.set('huge', 'x'.repeat(1_000_001));
    kept.set('fine', 'x'.repeat(1000));
    assert.deepEqual([...kept.entries()].map(([key]) => key), ['fine']);
    kept.delete('never there'); // no change, so no write is owed
    await kept.flush();
  });
});
