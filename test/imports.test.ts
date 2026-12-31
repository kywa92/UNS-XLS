/**
 * The module boundaries hold for the code as it
 * stands. The rules themselves are in tools/check-imports.mjs.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('no source file breaks the import rules', () => {
  const run = spawnSync(process.execPath, [path.join(root, 'tools', 'check-imports.mjs')], { encoding: 'utf8' });
  assert.equal(run.status, 0, `import rule violations:\n${run.stderr}`);
  assert.match(run.stdout, /import rules: ok/);
});
