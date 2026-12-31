/**
 * Aircraft profile files as the host reads them from a folder
 * (src/host/profiles.ts), and the example files that come with the project.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { MsfsProfile, XPlaneProfile } from '../src/core/sim/profile.ts';
import { checkProfile, MAX_PROFILE_BYTES, PROFILE_FORMAT, PROFILE_VERSION, STOCK_TURNS, STOCK_XPLANE } from '../src/core/sim/profile.ts';
import { MAX_PROFILE_FILES, MAX_PROFILE_PROBLEMS, MAX_REASON_LENGTH, readProfileFolder } from '../src/host/profiles.ts';

const HEAD = { format: PROFILE_FORMAT, version: PROFILE_VERSION };

function folderWith(files: Record<string, string | object>): string {
  const folder = mkdtempSync(path.join(tmpdir(), 'uns-xls-profiles-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(folder, name), typeof content === 'string' ? content : JSON.stringify(content));
  return folder;
}

test('the profiles of a folder are read in the order of their names, and a file that does not hold up is left out with its reason', () => {
  const folder = folderWith({
    'b-second.json': { ...HEAD, name: 'Second', simulator: 'msfs', aircraft: { title: ['A320'] } },
    'a-first.json': { ...HEAD, name: 'First', simulator: 'xplane', headingBug: { set: 'my/own/bug' } },
    // Written by an editor that puts a mark in front of the text.
    'c-with-mark.json': `\ufeff${JSON.stringify({ ...HEAD, name: 'Third', simulator: 'xplane' })}`,
    'broken.json': '{ "format": "uns-xls-aircraft-profile", ',
    'refused.json': { ...HEAD, name: 'Refused', simulator: 'msfs', headingBug: { set: { event: 'AP MASTER' } } },
    'not json at all.json': 'hello',
    'too-long.json': JSON.stringify({ ...HEAD, name: 'Long', simulator: 'xplane', notes: 'x'.repeat(1999) }).padEnd(MAX_PROFILE_BYTES + 1, ' '),
    // Whatever else lies in the folder is not looked at.
    'README.txt': 'my notes',
    'a-first.json.bak': 'an old copy',
  });
  // A folder whose name ends in .json is no file.
  mkdirSync(path.join(folder, 'folder.json'));
  try {
    const read = readProfileFolder(folder);
    assert.deepEqual(read.profiles.map((profile) => `${profile.id} ${profile.name} ${profile.simulator}`), [
      'file:a-first.json First xplane', 'file:b-second.json Second msfs', 'file:c-with-mark.json Third xplane',
    ]);
    assert.equal((read.profiles[0] as XPlaneProfile).bug.set, 'my/own/bug');
    assert.deepEqual((read.profiles[1] as MsfsProfile).titles, ['a320']);
    assert.deepEqual(read.problems.map((problem) => problem.file), ['broken.json', 'not json at all.json', 'refused.json', 'too-long.json']);
    const reason = (file: string): string => read.problems.find((problem) => problem.file === file)?.reason ?? '';
    assert.match(reason('broken.json'), /^the file is not well-formed JSON \(/);
    assert.equal(reason('not json at all.json'), 'the file\u2019s name has to be letters, digits, dots, hyphens and underscores, and end in .json');
    assert.match(reason('refused.json'), /^"headingBug\.set\.event" has to be the name of an event/);
    assert.equal(reason('too-long.json'), `the file is longer than a profile can be (${MAX_PROFILE_BYTES} bytes)`);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('a folder that is not there holds no profiles, and one that is empty holds none either', () => {
  const folder = folderWith({});
  try {
    assert.deepEqual(readProfileFolder(folder), { profiles: [], problems: [] });
    assert.deepEqual(readProfileFolder(path.join(folder, 'nowhere')), { profiles: [], problems: [] });
    // A file where the folder should be.
    writeFileSync(path.join(folder, 'a-file'), 'x');
    assert.deepEqual(readProfileFolder(path.join(folder, 'a-file')), { profiles: [], problems: [] });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('a folder full of files is read up to a limit, and a folder full of bad ones is not reported at any length', () => {
  const files: Record<string, object | string> = {};
  for (let i = 0; i < MAX_PROFILE_FILES + 5; i++) files[`p${String(i).padStart(4, '0')}.json`] = { ...HEAD, name: `Profile ${i}`, simulator: 'xplane' };
  const many = folderWith(files);
  const bad: Record<string, string> = {};
  for (let i = 0; i < 60; i++) bad[`bad${String(i).padStart(2, '0')}.json`] = 'not json';
  const broken = folderWith(bad);
  try {
    const read = readProfileFolder(many);
    assert.equal(read.profiles.length, MAX_PROFILE_FILES);
    assert.equal(read.profiles.at(-1)?.name, `Profile ${MAX_PROFILE_FILES - 1}`, 'the first of them, by name');
    assert.deepEqual(read.problems, [{ file: `${MAX_PROFILE_FILES + 5} files`, reason: `only the first ${MAX_PROFILE_FILES} profile files of the folder are read` }]);

    const none = readProfileFolder(broken);
    assert.equal(none.profiles.length, 0);
    assert.equal(none.problems.length, MAX_PROFILE_PROBLEMS);
  } finally {
    rmSync(many, { recursive: true, force: true });
    rmSync(broken, { recursive: true, force: true });
  }
});

test('the limits are what they are: two hundred files, twenty problems, sixteen kibibytes to the byte, and no reason at any length', () => {
  assert.equal(MAX_PROFILE_FILES, 200);
  assert.equal(MAX_PROFILE_PROBLEMS, 20);
  assert.equal(MAX_PROFILE_BYTES, 16_384);
  assert.equal(MAX_REASON_LENGTH, 300);
  // A file of exactly the greatest length is read, and one byte more is not.
  const filled = (bytes: number): string => {
    // Notes take two thousand characters; the rest of the length is made up with spaces, which JSON allows after a value.
    const text = JSON.stringify({ ...HEAD, name: 'Exactly', simulator: 'xplane', notes: 'n'.repeat(2000) });
    return text + ' '.repeat(bytes - text.length);
  };
  // Exactly two hundred files are all read, with no word about a limit.
  const exact: Record<string, object | string> = {};
  for (let i = 0; i < MAX_PROFILE_FILES; i++) exact[`p${String(i).padStart(4, '0')}.json`] = { ...HEAD, name: `Profile ${i}`, simulator: 'xplane' };
  const full = folderWith(exact);
  const sized = folderWith({
    'fits.json': filled(MAX_PROFILE_BYTES),
    'over.json': filled(MAX_PROFILE_BYTES + 1),
    // A key of sixteen thousand characters, with what a log or a page cannot show in it.
    'longkey.json': JSON.stringify({ ...HEAD, name: 'Long key', simulator: 'xplane', [`bad\nkey\u0007${'k'.repeat(15_000)}`]: 1 }),
    // A name of sixty characters is shown whole, and one of sixty-one is cut.
    [`${'n'.repeat(55)}.json`]: 'not json',
    [`${'m'.repeat(56)}.json`]: 'not json',
  });
  try {
    const all = readProfileFolder(full);
    assert.equal(all.profiles.length, MAX_PROFILE_FILES);
    assert.deepEqual(all.problems, []);

    const read = readProfileFolder(sized);
    assert.deepEqual(read.profiles.map((profile) => profile.file), ['fits.json']);
    const reasons = new Map(read.problems.map((problem) => [problem.file, problem.reason]));
    assert.equal(reasons.get('over.json'), `the file is longer than a profile can be (${MAX_PROFILE_BYTES} bytes)`);
    const long = reasons.get('longkey.json') ?? '';
    assert.ok(long.length <= MAX_REASON_LENGTH, `${long.length} characters`);
    assert.ok(!/[\u0000-\u001f]/.test(long), 'nothing in it that a log or a page cannot show');
    assert.match(long, /^"bad\?key\?k+\.\.\." is not something a profile can say/);
    assert.ok(reasons.has(`${'n'.repeat(55)}.json`), 'sixty characters: whole');
    assert.ok(reasons.has(`${'m'.repeat(56)}.json`.slice(0, 57) + '...'), [...reasons.keys()].join(' | '));
  } finally {
    rmSync(full, { recursive: true, force: true });
    rmSync(sized, { recursive: true, force: true });
  }
});

test('a file\'s name is shown as text that can do no harm, and a link that leads nowhere is passed over', () => {
  // Windows has no file with an escape sequence in its name.
  const escapes = process.platform !== 'win32';
  const folder = folderWith({ [`${'n'.repeat(100)}.json`]: '{}', ...(escapes ? { 'esc\u001b[31m.json': '{}' } : {}) });
  try {
    symlinkSync(path.join(folder, 'no-such-file'), path.join(folder, 'dangling.json'));
    const read = readProfileFolder(folder);
    assert.equal(read.profiles.length, 0);
    assert.deepEqual(read.problems.map((problem) => problem.file).sort(), [...(escapes ? ['esc?[31m.json'] : []), `${'n'.repeat(57)}...`], 'no escape sequence, and no name at any length');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('the example profiles that come with the project hold up', () => {
  const folder = path.resolve(import.meta.dirname, '..', 'profiles', 'examples');
  const names = readdirSync(folder).filter((name) => name.endsWith('.json')).sort();
  assert.deepEqual(names, ['flybywire-a32nx.json', 'xplane-heading-bug.json']);
  const read = readProfileFolder(folder);
  assert.deepEqual(read.problems, []);
  assert.equal(read.profiles.length, 2);

  const airbus = read.profiles[0] as MsfsProfile;
  assert.equal(airbus.simulator, 'msfs');
  assert.deepEqual(airbus.bug.set, { event: 'A32NX.FCU_HDG_SET', unit: 'degrees', index: null });
  assert.deepEqual(airbus.bug.read, { variable: 'L:A32NX_FCU_AFS_DISPLAY_HDG_TRK_VALUE', units: 'number' });
  assert.deepEqual([airbus.bug.engaged, airbus.bug.headingMode, airbus.turns], [null, null, null]);
  assert.match(airbus.name, /not tried/, 'nobody has flown this aircraft with it, and its name says so');

  // The X-Plane example shows every key, and does what the stock profile does by the bug's older name.
  const shown = read.profiles[1] as XPlaneProfile;
  assert.deepEqual(shown.bug, { ...STOCK_XPLANE.bug, set: 'sim/cockpit/autopilot/heading_mag', read: 'sim/cockpit/autopilot/heading_mag' });
  assert.deepEqual(shown.turns, { ...STOCK_TURNS });
  assert.deepEqual(shown.types, ['ZZZZ'], 'it names an aircraft that does not exist, so that it is never chosen by itself');
  // And each is what it is as it stands in the file: nothing is lost on the way through the check.
  for (const name of names) {
    const raw = JSON.parse(readFileSync(path.join(folder, name), 'utf8')) as Record<string, unknown>;
    assert.equal(checkProfile(raw, name).ok, true, name);
    assert.ok(typeof raw['notes'] === 'string' && raw['notes'].length > 40, `${name} says what it is for`);
  }
});

test('the profile that the user manual shows as an example is one the unit reads', () => {
  // A reader copies it into a file. If it did not hold up, the first profile anyone wrote would be refused.
  const manual = readFileSync(path.resolve(import.meta.dirname, '..', 'user-manual.html'), 'utf8');
  const examples = [...manual.matchAll(/<pre class="command"><code>(\{[^<]*"uns-xls-aircraft-profile"[^<]*)<\/code><\/pre>/g)].map((match) => match[1] ?? '');
  assert.equal(examples.length, 1, 'the manual shows one whole profile');
  const text = (examples[0] ?? '').replaceAll('&quot;', '"').replaceAll('&amp;', '&');
  const checked = checkProfile(JSON.parse(text), 'from-the-manual.json');
  assert.ok(checked.ok, checked.ok ? '' : checked.reason);
  const profile = checked.profile as MsfsProfile;
  assert.equal(profile.simulator, 'msfs');
  assert.deepEqual(profile.titles, ['a320']);
  assert.deepEqual(profile.bug.set, { event: 'A32NX.FCU_HDG_SET', unit: 'degrees', index: null });
  assert.deepEqual(profile.bug.read, { variable: 'L:A32NX_FCU_AFS_DISPLAY_HDG_TRK_VALUE', units: 'number' });
  assert.equal(profile.bug.steps, 'whole-degrees');
  assert.equal(profile.turns?.bankLimitDeg, 25);
  // Every key the manual's table of a profile's lines names is a key the unit knows.
  for (const key of ['format', 'version', 'name', 'simulator', 'aircraft', 'headingBug', 'autopilot', 'turns', 'notes']) {
    assert.ok(manual.includes(`<code>${key}</code>`), `the manual explains "${key}"`);
  }
});
