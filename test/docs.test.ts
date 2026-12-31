/**
 * PROTOCOL.md and ARCHITECTURE.md describe the code. A description that is no
 * longer true is worse than none, so these checks fail when the code moves on
 * and the documents do not: a new protocol version, message or timing, a new
 * key, or a new source folder or host module.
 *
 * They check that the documents mention what exists, not that what they say
 * about it is right. That part is for whoever makes the change.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { ALL_KEYS } from '../src/core/cdu/keys.ts';
import {
  KEEP_ALIVE_MS,
  KEY_HOLD_REFRESH_MS,
  KEY_HOLD_TIMEOUT_MS,
  LINK_STALE_MS,
  PROTOCOL_VERSION,
} from '../src/core/display-protocol.ts';
import { RECORDING_FORMAT, RECORDING_VERSION } from '../src/core/sim/recording.ts';

const root = path.resolve(import.meta.dirname, '..');
const read = (file: string): string => readFileSync(path.join(root, file), 'utf8');
const protocol = read('PROTOCOL.md');
const architecture = read('ARCHITECTURE.md');

/** Folders directly inside a folder of the project. */
function folders(relative: string): string[] {
  return readdirSync(path.join(root, relative), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** Source files directly inside a folder of the project. */
function files(relative: string): string[] {
  return readdirSync(path.join(root, relative), { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ts|html|css)$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

test('PROTOCOL.md is about the display protocol version in force', () => {
  const row = /\| Display link \|[^\n]*\| (\d+) \| in use/.exec(protocol);
  assert.equal(Number(row?.[1]), PROTOCOL_VERSION, 'the table at the top names another version');
  assert.ok(protocol.includes(`{"type":"hello","protocol":${PROTOCOL_VERSION}}`), 'the hello example has another version');
  assert.match(protocol, new RegExp(`^\\| ${PROTOCOL_VERSION} \\|`, 'm'), 'the version history has no row for this version');
});

test('PROTOCOL.md gives the timings both sides rely on, with their present values', () => {
  const timings = { KEEP_ALIVE_MS, LINK_STALE_MS, KEY_HOLD_REFRESH_MS, KEY_HOLD_TIMEOUT_MS };
  for (const [name, value] of Object.entries(timings)) {
    assert.ok(protocol.includes(`| \`${name}\` | ${value} |`), `${name} is ${value} in the code; PROTOCOL.md says otherwise or does not list it`);
  }
});

test('PROTOCOL.md has every message of the display link', () => {
  const source = read('src/core/display-protocol.ts');
  const types = new Set([...source.matchAll(/\{ type: '([a-z]+)'/g)].map((match) => match[1] ?? ''));
  assert.ok(types.size >= 7, 'the message types could not be read from display-protocol.ts');
  for (const type of types) {
    assert.ok(protocol.includes(`| \`${type}\` |`), `the message "${type}" is not in a table in PROTOCOL.md`);
  }
  const actions = /type: 'key'; action: ([^;]+);/.exec(source)?.[1] ?? '';
  for (const action of actions.matchAll(/'([a-z]+)'/g)) {
    assert.ok(protocol.includes(`\`${action[1]}\``), `the key action "${action[1]}" is not in PROTOCOL.md`);
  }
});

test('PROTOCOL.md counts the keys as the code has them', () => {
  assert.ok(protocol.includes(`${ALL_KEYS.length} in all`), `the unit has ${ALL_KEYS.length} keys`);
  assert.ok(protocol.includes(`| \`keys\` | ${ALL_KEYS.length} entries`), 'the skin section gives another number of keys');
});

test('PROTOCOL.md names the recording format and version in force', () => {
  assert.ok(protocol.includes(`format name \`${RECORDING_FORMAT}\`, version ${RECORDING_VERSION}`));
});

test('ARCHITECTURE.md mentions every source folder', () => {
  for (const folder of folders('src')) {
    assert.ok(architecture.includes(`\`src/${folder}\``), `src/${folder} is not in ARCHITECTURE.md`);
    for (const inner of folders(`src/${folder}`)) {
      const named = architecture.includes(`\`src/${folder}/${inner}\``) || architecture.includes(`\`${inner}/\``);
      assert.ok(named, `src/${folder}/${inner} is not in ARCHITECTURE.md`);
    }
  }
});

test('ARCHITECTURE.md mentions every module of the host and of the display', () => {
  for (const folder of ['src/host', 'src/renderer']) {
    for (const file of files(folder)) {
      assert.ok(architecture.includes(`\`${file}\``), `${folder}/${file} is not in ARCHITECTURE.md`);
    }
  }
});

test('the two documents point at each other', () => {
  assert.ok(protocol.includes('(ARCHITECTURE.md)'));
  assert.ok(architecture.includes('(PROTOCOL.md)'));
});
