/**
 * Putting a file in the place of another (src/host/replace-file.ts), also where
 * Windows refuses it because somebody has the old one open. What Windows does is
 * played here, so that every computer tests it; test/flight-plan-file.test.ts has
 * a reader that never stops, which on Windows is the real thing.
 */

import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { replaceFile } from '../src/host/replace-file.ts';

/** A rename that is refused so many times, each time with this code, and then done. */
function refusing(times: number, code: string): { rename(from: string, to: string): Promise<void>; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    rename: async (from, to) => {
      asked.push(`${from}>${to}`);
      if (asked.length <= times) throw Object.assign(new Error(`${code}: refused`), { code });
    },
  };
}

test('the new file takes the place of the old one', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-replace-'));
  try {
    const [from, to] = [path.join(folder, 'a.tmp'), path.join(folder, 'a.json')];
    await writeFile(to, 'old');
    await writeFile(from, 'new');
    await replaceFile(from, to);
    assert.equal(await readFile(to, 'utf8'), 'new');
    assert.deepEqual(await readdir(folder), ['a.json']);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('on Windows a file that somebody has open is tried again until it is free', async () => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const { rename, asked } = refusing(4, code);
    await replaceFile('a', 'b', { platform: 'win32', rename });
    assert.deepEqual(asked, Array(5).fill('a>b'), code);
  }
});

test('on Windows patience ends, and the refusal is passed on', async () => {
  const { rename, asked } = refusing(Infinity, 'EPERM');
  await assert.rejects(replaceFile('a', 'b', { platform: 'win32', rename, patienceMs: 60 }), { code: 'EPERM' });
  assert.ok(asked.length > 1, `asked ${asked.length} times`);
});

test('what waiting does not help is said at once', async () => {
  for (const [platform, code] of [['win32', 'ENOENT'], ['win32', 'ENOSPC'], ['darwin', 'EPERM'], ['linux', 'EACCES']] as const) {
    const { rename, asked } = refusing(Infinity, code);
    await assert.rejects(replaceFile('a', 'b', { platform, rename }), { code });
    assert.equal(asked.length, 1, `${platform} ${code}`);
  }
});
