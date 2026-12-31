/**
 * Settings file handling and the log file. Both must be impossible to break
 * from outside: a damaged or hostile file gives defaults, never an exception.
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { createLogger } from '../src/host/log.ts';
import { DEFAULT_SETTINGS, sanitizeSettings, SettingsStore } from '../src/host/settings.ts';

const folders: string[] = [];
async function tempFolder(): Promise<string> {
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-settings-'));
  folders.push(folder);
  return folder;
}
after(async () => {
  for (const folder of folders) await rm(folder, { recursive: true, force: true });
});

test('anything that is not a settings object becomes the defaults', () => {
  for (const raw of [undefined, null, 42, 'text', [], [1, 2], true]) {
    assert.deepEqual(sanitizeSettings(raw), DEFAULT_SETTINGS);
  }
  assert.deepEqual(sanitizeSettings({}), DEFAULT_SETTINGS);
});

test('every value is checked and clamped on the way in', () => {
  const clean = sanitizeSettings({
    window: { x: 10.4, y: -20.6, width: 50, height: 99999 },
    alwaysOnTop: 'yes',
    selfTestSeconds: 300,
    networkDisplays: 1,
    port: 80,
    pairingToken: 'short',
    simulator: { link: 'xplane-udp', host: 'http://evil.example/path', port: 49000 },
    navDatabase: '../../somewhere/else.sqlite',
    somethingElse: 'dropped',
  });
  assert.deepEqual(clean, {
    window: { x: 10, y: -21, width: 320, height: 8000 },
    alwaysOnTop: false,
    selfTestSeconds: 30,
    networkDisplays: false,
    port: 0,
    pairingToken: null,
    simulator: { link: 'off', host: null, port: null, recording: null },
    navDatabase: null,
    show: 'both',
  });

  const kept = sanitizeSettings({
    window: { width: 960, height: 742 },
    alwaysOnTop: true,
    selfTestSeconds: 30,
    networkDisplays: true,
    port: 5174,
    pairingToken: 'abcDEF123_-xyz',
    simulator: { link: 'msfs', host: ' 192.168.1.30 ', port: 5111, extra: 'dropped' },
    navDatabase: 'faa-cifp-2613.sqlite',
    show: 'map',
  });
  assert.deepEqual(kept, {
    window: { x: null, y: null, width: 960, height: 742 },
    alwaysOnTop: true,
    selfTestSeconds: 30,
    networkDisplays: true,
    port: 5174,
    pairingToken: 'abcDEF123_-xyz',
    simulator: { link: 'msfs', host: '192.168.1.30', port: 5111, recording: null },
    navDatabase: 'faa-cifp-2613.sqlite',
    show: 'map',
  });

  // The navigation database is kept by the name of its file, and by nothing that could be a path.
  for (const notAName of ['/etc/passwd', 'C:\\data\\nav.sqlite', '..', 'nav.sqlite/', 'NAV.sqlite', 'nav.db', 42, { name: 'nav.sqlite' }]) {
    assert.equal(sanitizeSettings({ navDatabase: notAName }).navDatabase, null, JSON.stringify(notAName));
  }

  // What the window shows is one of three words.
  for (const show of ['both', 'map', 'unit']) assert.equal(sanitizeSettings({ show }).show, show);
  for (const show of ['neither', '', 'MAP', true, null]) assert.equal(sanitizeSettings({ show }).show, 'both', JSON.stringify(show));

  assert.equal(sanitizeSettings({ selfTestSeconds: 0 }).selfTestSeconds, 1);
  assert.equal(sanitizeSettings({ selfTestSeconds: Number.NaN }).selfTestSeconds, 3);
  assert.equal(sanitizeSettings({ port: 5174.5 }).port, 0);
  assert.equal(sanitizeSettings({ window: { width: 'wide', height: 700 } }).window, null);
  assert.equal(sanitizeSettings({ pairingToken: 'has spaces in it!' }).pairingToken, null);
});

test('settings survive a save and a reload', async () => {
  const file = path.join(await tempFolder(), 'nested', 'settings.json');
  const store = new SettingsStore(file, { saveDelayMs: 5 });
  assert.deepEqual(await store.load(), DEFAULT_SETTINGS, 'no file yet');

  store.update({ alwaysOnTop: true });
  store.update({ window: { x: 100, y: 50, width: 800, height: 619 } });
  await store.flush();

  const reloaded = new SettingsStore(file);
  const value = await reloaded.load();
  assert.equal(value.alwaysOnTop, true);
  assert.deepEqual(value.window, { x: 100, y: 50, width: 800, height: 619 });
  assert.equal(value.selfTestSeconds, 3);

  const onDisk = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  assert.equal(onDisk['alwaysOnTop'], true);
});

test('the settings file is private to its owner, because it holds the pairing token', { skip: process.platform === 'win32' }, async () => {
  const file = path.join(await tempFolder(), 'settings.json');
  const store = new SettingsStore(file, { saveDelayMs: 5 });
  store.update({ pairingToken: 'abcdefgh12345678', networkDisplays: true });
  await store.flush();
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  store.update({ alwaysOnTop: true }); // a later save replaces the file and must not loosen it
  await store.flush();
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('a settings file that cannot be written is reported and does not stop anything', async () => {
  const blocker = path.join(await tempFolder(), 'a-file-not-a-folder');
  await writeFile(blocker, 'x');
  const problems: unknown[] = [];
  const store = new SettingsStore(path.join(blocker, 'settings.json'), { saveDelayMs: 5, onError: (error) => problems.push(error) });
  store.update({ alwaysOnTop: true });
  await store.flush();
  assert.equal(problems.length, 1);
  assert.equal(store.value.alwaysOnTop, true, 'the setting still applies for this run');
  store.update({ alwaysOnTop: false }); // and the store keeps working
  await store.flush();
  assert.equal(problems.length, 2);
});

test('an update that changes nothing writes nothing', async () => {
  const file = path.join(await tempFolder(), 'settings.json');
  const store = new SettingsStore(file, { saveDelayMs: 5 });
  await store.load();
  store.update({ alwaysOnTop: false, selfTestSeconds: 3 }); // the defaults, said again
  await store.flush();
  await assert.rejects(stat(file), /ENOENT/, 'no file for settings that were never changed');

  store.update({ window: { x: 10, y: 20, width: 800, height: 619 } });
  await store.flush();
  const written = (await stat(file)).mtimeMs;
  await new Promise((resolve) => setTimeout(resolve, 30));
  store.update({ window: { x: 10, y: 20, width: 800, height: 619 } }); // the same place again, as when a window closes
  await store.flush();
  assert.equal((await stat(file)).mtimeMs, written, 'the file was not written a second time');
});

test('a damaged settings file gives the defaults and is repaired by the next save', async () => {
  const file = path.join(await tempFolder(), 'settings.json');
  await writeFile(file, '{ "alwaysOnTop": tru');
  const store = new SettingsStore(file, { saveDelayMs: 5 });
  assert.deepEqual(await store.load(), DEFAULT_SETTINGS);
  store.update({ selfTestSeconds: 10 });
  await store.flush();
  assert.equal((JSON.parse(await readFile(file, 'utf8')) as { selfTestSeconds: number }).selfTestSeconds, 10);
});

test('an update cannot push an invalid value into the store', async () => {
  const store = new SettingsStore(path.join(await tempFolder(), 'settings.json'), { saveDelayMs: 5 });
  await store.load();
  assert.equal(store.update({ selfTestSeconds: -4 }).selfTestSeconds, 1);
  assert.equal(store.update({ port: 22 }).port, 0);
  await store.flush();
});

test('the log writes timestamped lines and rolls a large file over once', async () => {
  const folder = await tempFolder();
  const file = path.join(folder, 'logs', 'uns-xls.log');

  const first = createLogger({ file, echo: false });
  first.info('unit started');
  first.warn('something odd');
  first.error('something wrong');
  await new Promise((resolve) => setTimeout(resolve, 60));
  const lines = (await readFile(file, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0] ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z INFO {2}unit started$/);
  assert.match(lines[1] ?? '', / WARN {2}something odd$/);
  assert.match(lines[2] ?? '', / ERROR something wrong$/);

  await writeFile(file, 'x'.repeat(2000));
  const second = createLogger({ file, echo: false, maxBytes: 1000 });
  second.info('after rollover');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal((await readFile(`${file}.1`, 'utf8')).length, 2000);
  assert.match(await readFile(file, 'utf8'), /after rollover/);
});

test('a log that is written to for a long time stays within two files of bounded size', async () => {
  const folder = await tempFolder();
  const file = path.join(folder, 'uns-xls.log');
  const log = createLogger({ file, echo: false, maxBytes: 2000 });
  for (let i = 0; i < 400; i++) log.info(`display refused from 192.168.1.50: line ${i}`);
  await log.flush();
  const current = await stat(file);
  const previous = await stat(`${file}.1`);
  assert.ok(current.size <= 2200, `the current file is ${current.size} bytes`);
  assert.ok(previous.size <= 2200, `the previous file is ${previous.size} bytes`);
  const last = (await readFile(file, 'utf8')).trim().split('\n').at(-1) ?? '';
  assert.match(last, /line 399$/, 'the newest line is in the current file');
});

test('a log with nowhere to write still works on the console', () => {
  const logger = createLogger({ echo: false });
  assert.equal(logger.file, null);
  logger.info('nothing to see');
});
