/**
 * The runner of the browser version, tools/lite.mjs, as a program: what it does
 * when its port is taken, and that it still starts when the port is free.
 *
 * A unit that is already running holds the port. The runner then has to say so
 * in plain words, and it has to say so before it builds: what it builds are the
 * files the running unit is serving.
 */

import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { Server } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runner = path.join(root, 'tools', 'lite.mjs');

/** A server on a port of the computer's choosing, on this computer's own address. */
function listenSomewhere(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') reject(new Error('no port'));
      else resolve({ server, port: address.port });
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

interface Run {
  child: ChildProcess;
  out(): string;
  err(): string;
  /** The exit code, or the signal that ended it. */
  ended: Promise<number | string | null>;
  /** Resolves once the program has printed this. */
  printed(text: string): Promise<void>;
}

/**
 * One program cannot send another a Ctrl+C on Windows: `kill('SIGINT')` ends it there and then, and nothing in it runs. So
 * there the runner is started with a line of code that takes a message for the signal, and what the signal sets going is the runner's own.
 */
const BY_MESSAGE = process.platform === 'win32';
const TAKE_MESSAGE = `data:text/javascript,${encodeURIComponent('process.on("message", (signal) => process.emit(signal, signal)); process.channel.unref();')}`;

/** What Ctrl+C in its terminal does. */
function interrupt(run: Run): void {
  if (BY_MESSAGE) run.child.send('SIGINT');
  else run.child.kill('SIGINT');
}

function start(args: string[]): Run {
  const child = BY_MESSAGE
    ? spawn(process.execPath, ['--import', TAKE_MESSAGE, runner, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    : spawn(process.execPath, [runner, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  const waiting: Array<{ text: string; done: () => void }> = [];
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    out += chunk;
    for (const wait of [...waiting]) {
      if (!out.includes(wait.text)) continue;
      waiting.splice(waiting.indexOf(wait), 1);
      wait.done();
    }
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    err += chunk;
  });
  const ended = new Promise<number | string | null>((resolve) => child.once('exit', (code, signal) => resolve(code ?? signal)));
  return {
    child,
    out: () => out,
    err: () => err,
    ended,
    printed: (text) =>
      new Promise<void>((resolve, reject) => {
        if (out.includes(text)) return resolve();
        waiting.push({ text, done: resolve });
        void ended.then(() => reject(new Error(`the runner ended without printing "${text}":\n${out}\n${err}`)));
      }),
  };
}

test('a port that is taken: said in plain words, and nothing is built', async () => {
  const { server, port } = await listenSomewhere();
  const folder = path.join(root, 'dist', `lite-${port}`);
  try {
    assert.equal(existsSync(folder), false, 'nothing has been built for this port before');
    const run = start([`--port=${port}`]);
    assert.equal(await run.ended, 1, `it stops with an error:\n${run.out()}\n${run.err()}`);

    const said = run.err();
    assert.match(said, new RegExp(`^Port ${port} is already in use on this computer, so the unit was not started\\.$`, 'm'));
    assert.match(said, /Stop it there with Ctrl\+C/);
    assert.match(said, new RegExp(`--port=${port + 1}\\b`), 'it names a port that would do');
    assert.doesNotMatch(said, /EADDRINUSE|\n\s+at |node:net|Node\.js v/, 'no error of the program itself is shown');

    assert.equal(run.out(), '', 'it says nothing else');
    assert.equal(existsSync(folder), false, 'and it has built nothing, so a unit that is running keeps its files');
  } finally {
    await close(server);
  }
});

test('a port that is free: the unit starts, says where it is, and stops when told to', async () => {
  const held = await listenSomewhere();
  const port = held.port;
  await close(held.server);
  const scratch = await mkdtemp(path.join(tmpdir(), 'uns-xls-runner-'));
  const folder = path.join(root, 'dist', `lite-${port}`);
  const run = start([`--port=${port}`, `--plans=${path.join(scratch, 'flight-plans.json')}`]);
  try {
    await run.printed(`UNS-XLS display: http://127.0.0.1:${port}/`);
    assert.match(run.out(), /^built \d+ modules in \d+ ms$/m);
    assert.equal(run.err(), '');

    // It is serving: the display's page comes back.
    const page = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<html/i);

    // A second one on the same port is turned away while the first goes on serving.
    const second = start([`--port=${port}`]);
    assert.equal(await second.ended, 1);
    assert.match(second.err(), new RegExp(`^Port ${port} is already in use`, 'm'));
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200, 'the first unit still has its files');

    interrupt(run);
    assert.equal(await run.ended, 0, 'Ctrl+C ends it without an error');
  } finally {
    run.child.kill('SIGKILL');
    await run.ended;
    await rm(folder, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
});

test('a flight recorded from the first moment on, as the bench flight is: Ctrl+C ends the recording, and the report reads it', async () => {
  const held = await listenSomewhere();
  const port = held.port;
  await close(held.server);
  const scratch = await mkdtemp(path.join(tmpdir(), 'uns-xls-runner-'));
  const run = start([`--port=${port}`, `--plans=${path.join(scratch, 'flight-plans.json')}`, `--profiles=${scratch}`, '--sim=internal', '--record']);
  let file: string | null = null;
  try {
    await run.printed(`UNS-XLS display: http://127.0.0.1:${port}/`);
    file = /^recording the flight to (.+)$/m.exec(run.out())?.[1] ?? null;
    assert.ok(file !== null, run.out());
    assert.equal(path.dirname(file), path.join(root, 'dist', 'recordings'));
    await new Promise((resolve) => setTimeout(resolve, 1200));
    interrupt(run);
    assert.equal(await run.ended, 0);
    assert.match(run.out(), /^recording ended: .+ \(\d+ KB\)$/m);
    const text = await readFile(file, 'utf8');
    assert.ok(text.endsWith('\n'), 'the last line is whole');
    const samples = text.split('\n').filter((line) => line.includes('"o":')).length;
    assert.ok(samples >= 10, `${samples} samples`);
    const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')) as { version: string };
    const report = await promisify(execFile)(process.execPath, [path.join(root, 'tools', 'flight-report.mjs'), file]);
    assert.match(report.stdout, new RegExp(`from SIMULATOR .*by UNS-XLS ${version.replaceAll('.', '\\.')}$`, 'm'));
  } finally {
    run.child.kill('SIGKILL');
    await run.ended;
    if (file !== null) await rm(file, { force: true });
    await rm(path.join(root, 'dist', `lite-${port}`), { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
});

test('a recording of nothing: the runner says what is missing', async () => {
  const held = await listenSomewhere();
  const port = held.port;
  await close(held.server);
  const scratch = await mkdtemp(path.join(tmpdir(), 'uns-xls-runner-'));
  try {
    // Found by review: with no link at all it said so, and with a link that delivers nothing to record it said nothing and recorded nothing.
    for (const source of [[], ['--sim=off'], [`--replay=${path.join(root, 'test', 'fixtures', 'flight-demo.jsonl')}`]]) {
      const run = start([`--port=${port}`, `--plans=${path.join(scratch, 'flight-plans.json')}`, ...source, '--record']);
      assert.equal(await run.ended, 1, source.join(' '));
      assert.match(run.err(), /--record records what a simulator link delivers: say which with --sim/, source.join(' '));
    }
  } finally {
    await rm(path.join(root, 'dist', `lite-${port}`), { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
});
