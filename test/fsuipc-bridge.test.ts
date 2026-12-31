/**
 * The unit's end of the connection to the bridge (src/host/simlink/fsuipc-bridge.ts): reaching it, starting it, asking,
 * and what is made of answers that are none. The bridge itself is test/fsuipc-windows.test.ts.
 */

import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type { AddressInfo, Server, Socket } from 'node:net';
import { createServer } from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { Bridge, BridgeEnd } from '../src/host/simlink/fsuipc-bridge.ts';
import { BRIDGE_FAULTS, BRIDGE_GREETING, BRIDGE_PORT, bridgeProgram, mayWrite, NOT_THE_BRIDGE, openBridge, POWERSHELL_COMMAND, powershellExe, START_FAILED } from '../src/host/simlink/fsuipc-bridge.ts';
import { WireUnreachable } from '../src/host/simlink/reach.ts';
import { FakeBridge } from './support/fake-fsuipc.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, what: string, limitMs: number = 5000): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await pause(5);
  }
}

async function withBridge(run: (fake: FakeBridge, open: (options?: Parameters<typeof openBridge>[1]) => Promise<Bridge>) => Promise<void>): Promise<void> {
  const fake = new FakeBridge();
  await fake.listen();
  const opened: Bridge[] = [];
  try {
    await run(fake, async (options = {}) => {
      const bridge = await openBridge({ host: '127.0.0.1', port: fake.port }, { connectTimeoutMs: 400, ...options });
      opened.push(bridge);
      return bridge;
    });
  } finally {
    for (const bridge of opened) bridge.close();
    await fake.close();
  }
}

/** A server that does with each connection what the test says. */
async function serving(serve: (socket: Socket) => void): Promise<{ port: number; server: Server; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    serve(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    server,
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

const failure = (code: string | null) => (error: unknown): boolean => error instanceof WireUnreachable && error.code === code;

test('questions are answered in their order, each with its own bytes, and a fault by its word', async () => {
  await withBridge(async (fake, open) => {
    const bridge = await open();
    assert.equal(bridge.route, `the bridge at 127.0.0.1:${fake.port}`);
    const answers = await Promise.all([bridge.read([{ offset: 0x3304, size: 4 }]), bridge.read([{ offset: 0x3308, size: 2 }, { offset: 0x330a, size: 2 }]), bridge.write(0x07cc, new Uint8Array([0, 64]))]);
    assert.deepEqual(answers, [{ bytes: new Uint8Array([0, 0, 0x51, 0x51]) }, { bytes: new Uint8Array([12, 0, 0xde, 0xfa]) }, { bytes: new Uint8Array(0) }]);
    assert.deepEqual(fake.questions, ['read 3304:4', 'read 3308:2 330A:2', 'write 07CC:0040']);
    for (const fault of BRIDGE_FAULTS) {
      fake.fault = fault;
      assert.deepEqual(await bridge.read([{ offset: 0x3304, size: 4 }]), { fault });
    }
  });
});

test('more questions than the bridge could work off are not sent', async () => {
  await withBridge(async (fake, open) => {
    fake.delayMs = 50;
    const bridge = await open();
    const answers = await Promise.all(Array.from({ length: 60 }, () => bridge.read([{ offset: 0x3304, size: 4 }])));
    assert.equal(answers.filter((answer) => 'bytes' in answer).length, 32);
    assert.equal(fake.questions.length, 32);
  });
});

test('what is set is the heading bug and nothing else, by the rule that the bridge has as well', async () => {
  const control = (number: number, value: number): Uint8Array => {
    const bytes = Buffer.alloc(8);
    bytes.writeInt32LE(number, 0);
    bytes.writeInt32LE(value, 4);
    return new Uint8Array(bytes);
  };
  const yes: Array<[number, Uint8Array]> = [[0x07cc, new Uint8Array(2)], [0x3110, control(66_042, 0)], [0x3110, control(66_042, 360)]];
  const no: Array<[number, Uint8Array]> = [
    [0x07cc, new Uint8Array(1)], [0x07cc, new Uint8Array(4)], [0x07bc, new Uint8Array(4)], [0x07ca, new Uint8Array(4)], [0x0560, new Uint8Array(8)], [0x3110, new Uint8Array(4)], [0x3110, control(66_042, 361)],
    [0x3110, control(66_042, -1)], [0x3110, control(66_041, 0)], [0x3110, control(66_043, 0)], [0x3110, control(65_807, 0)], [0x3110, control(-1, 0)], [0x3114, control(66_042, 1)], [0x0d70, new Uint8Array(8)],
    // The numbers that add-on aircraft have for their switches: a heading may be among them, and so is everything else in the cockpit.
    [0x3110, control(69_632, 90)], [0x3110, control(70_320, 1)],
  ];
  for (const [offset, bytes] of yes) assert.equal(mayWrite(offset, bytes), true, `${offset.toString(16)} ${Buffer.from(bytes).toString('hex')}`);
  for (const [offset, bytes] of no) assert.equal(mayWrite(offset, bytes), false, `${offset.toString(16)} ${Buffer.from(bytes).toString('hex')}`);
  await withBridge(async (fake, open) => {
    const bridge = await open();
    assert.throws(() => bridge.write(0x0560, new Uint8Array(8)), /0560 is not set by this link/);
    assert.deepEqual(fake.questions, []);
  });
  // The two ends have the same numbers.
  const source = readFileSync(path.join(root, 'bridge', 'fsuipc-bridge.cs'), 'utf8');
  for (const line of ['HeadingBug = 0x07CC;', 'SendControl = 0x3110;', 'HeadingBugSet = 66042;', 'MostDegrees = 360;', `UsualPort = ${BRIDGE_PORT};`]) assert.ok(source.includes(line), line);
  assert.ok(source.includes('"UNS-XLS-FSUIPC " + Version') && source.includes('private const int Version = 1;') && BRIDGE_GREETING === 'UNS-XLS-FSUIPC 1');
  for (const fault of BRIDGE_FAULTS) assert.ok(source.includes(`"${fault}"`) || source.includes(` ${fault}"`), `the bridge says ${fault}`);
});

test('an answer that is none ends the connection, and whoever waits for one is told', async () => {
  for (const [what, spoil] of [
    ['another number', (answer: string) => answer.replace(/^data \d+/, 'data 999')],
    ['too few bytes', (answer: string) => answer.slice(0, -2)],
    ['too many', (answer: string) => `${answer}00`],
    ['something that is no number', (answer: string) => `${answer.slice(0, -2)}G0`],
    ['small letters', (answer: string) => answer.toLowerCase()],
    ['done, for a value that was to be read', () => 'done 1'],
    ['a fault of its own invention', () => 'fail 1 whatever'],
    ['another word', () => 'hello'],
    ['more than was asked', (answer: string) => `${answer} 00`],
    ['nothing', () => ''],
  ] as Array<[string, (answer: string) => string]>) {
    await withBridge(async (fake, open) => {
      fake.spoil = spoil;
      const ends: BridgeEnd[] = [];
      const bridge = await open({ onEnd: (why) => ends.push(why) });
      const [first, second] = await Promise.all([bridge.read([{ offset: 0x3308, size: 4 }]), bridge.read([{ offset: 0x3308, size: 2 }])]);
      assert.deepEqual([first, second], [{ fault: 'timeout' }, { fault: 'timeout' }], what);
      assert.deepEqual(ends.map(({ kind }) => kind), ['not-the-bridge'], what);
      // And from then on there is nobody to ask.
      assert.deepEqual(await bridge.read([{ offset: 0x3304, size: 4 }]), { fault: 'timeout' });
    });
  }
});

test('an answer nobody asked for, and a line without an end', async () => {
  for (const [what, says] of [['unasked', 'data 1 00\n'], ['without end', 'x'.repeat(70_000)]] as const) {
    const ends: BridgeEnd[] = [];
    const server = await serving((socket) => {
      socket.write(`${BRIDGE_GREETING}\r\n`);
      setTimeout(() => socket.write(says), 30);
    });
    const bridge = await openBridge({ host: '127.0.0.1', port: server.port }, { onEnd: (why) => ends.push(why) });
    await until(() => ends.length === 1, what);
    assert.equal(ends[0]?.kind, 'not-the-bridge', what);
    bridge.close();
    await server.close();
  }
});

test('an answer that comes in pieces, and several in one piece', async () => {
  const server = await serving((socket) => {
    socket.write(BRIDGE_GREETING.slice(0, 5));
    setTimeout(() => socket.write(`${BRIDGE_GREETING.slice(5)}\n`), 10);
    socket.setEncoding('latin1');
    let asked = 0;
    socket.on('data', (text: string) => {
      asked += text.split('\n').length - 1;
      if (asked < 2) return;
      socket.write('data 1 0A');
      setTimeout(() => socket.write('0B\ndata 2 0C\n'), 10);
    });
  });
  const bridge = await openBridge({ host: '127.0.0.1', port: server.port });
  assert.deepEqual(await Promise.all([bridge.read([{ offset: 1, size: 2 }]), bridge.read([{ offset: 5, size: 1 }])]), [{ bytes: new Uint8Array([10, 11]) }, { bytes: new Uint8Array([12]) }]);
  bridge.close();
  await server.close();
});

test('the longest answer there is, that of all the other aircraft, comes in as many pieces as a network makes of it', async () => {
  const bytes = 2 * (0x80 + 96 * 40);
  const server = await serving((socket) => {
    socket.setNoDelay(true);
    socket.write(`${BRIDGE_GREETING}\n`);
    socket.on('data', () => {
      const answer = `data 1 ${'5A'.repeat(bytes)}\n`;
      const send = (from: number): void => {
        if (from >= answer.length || socket.destroyed) return;
        socket.write(answer.slice(from, from + 1460));
        setTimeout(() => send(from + 1460), 1);
      };
      send(0);
    });
  });
  const bridge = await openBridge({ host: '127.0.0.1', port: server.port });
  const answer = await bridge.read([{ offset: 0xe000, size: bytes / 2 }, { offset: 0xf000, size: bytes / 2 }]);
  assert.ok('bytes' in answer && answer.bytes.length === bytes && answer.bytes.every((byte) => byte === 0x5a));
  bridge.close();
  await server.close();
});

test('nobody there, somebody else there, and a bridge that says nothing', async () => {
  const none = await serving(() => {});
  const { port } = none;
  await none.close();
  await assert.rejects(openBridge({ host: '127.0.0.1', port }), failure('ECONNREFUSED'));
  await assert.rejects(openBridge({ host: 'no-such-computer', port }, { lookup: () => Promise.reject(Object.assign(new Error('not found'), { code: 'ENOTFOUND' })) }), failure('ENOTFOUND'));
  await withBridge(async (fake, open) => {
    fake.greeting = 'HTTP/1.1 400 Bad Request';
    await assert.rejects(open(), (error: unknown) => failure(NOT_THE_BRIDGE)(error) && /HTTP\/1\.1 400/.test((error as Error).message));
    fake.greeting = 'UNS-XLS-FSUIPC 2';
    await assert.rejects(open(), (error: unknown) => failure(NOT_THE_BRIDGE)(error) && /another version of UNS-XLS/.test((error as Error).message));
    fake.greeting = null;
    const began = performance.now();
    await assert.rejects(open(), failure(NOT_THE_BRIDGE));
    assert.ok(performance.now() - began < 1500);
    await until(() => fake.open === 0, 'the connection to be let go');
  });
  const closes = await serving((socket) => socket.end());
  await assert.rejects(openBridge({ host: '127.0.0.1', port: closes.port }), failure('ECONNRESET'));
  await closes.close();
});

test('an attempt is given up from outside at every stage, and leaves nothing behind', async () => {
  await assert.rejects(openBridge({ host: '127.0.0.1', port: 1 }, { signal: AbortSignal.abort() }), failure('ABORT_ERR'));
  await withBridge(async (fake, open) => {
    fake.greeting = null;
    const giveUp = new AbortController();
    const attempt = open({ signal: giveUp.signal, connectTimeoutMs: 5000 });
    await until(() => fake.open === 1, 'the connection');
    giveUp.abort();
    await assert.rejects(attempt, failure('ABORT_ERR'));
    await until(() => fake.open === 0, 'the connection to be let go');
  });
});

test('the end of the connection is told once, and not when it was ended from here', async () => {
  await withBridge(async (fake, open) => {
    const ends: BridgeEnd[] = [];
    await open({ onEnd: (why) => ends.push(why) });
    fake.hangUp();
    await until(() => ends.length === 1, 'the end to be told');
    assert.equal(ends[0]?.kind, 'closed');
    const quiet: BridgeEnd[] = [];
    const bridge = await open({ onEnd: (why) => quiet.push(why) });
    const waiting = bridge.read([{ offset: 0x3304, size: 4 }]);
    bridge.close();
    bridge.close();
    assert.deepEqual(await waiting, { fault: 'timeout' });
    await pause(50);
    assert.deepEqual([quiet, ends.length], [[], 1]);
    await until(() => fake.open === 0, 'the connection to be let go');
  });
});

test('a network that goes without a word: the connection is given up when an answer is overdue, and not while answers come', { timeout: 20_000 }, async () => {
  let deaf = false;
  const server = await serving((socket) => {
    socket.write(`${BRIDGE_GREETING}\n`);
    socket.setEncoding('latin1');
    socket.on('data', (text: string) => {
      if (!deaf) setTimeout(() => socket.write(`data ${text.split(' ')[1]} 00\n`), 60);
    });
  });
  const ends: BridgeEnd[] = [];
  const bridge = await openBridge({ host: '127.0.0.1', port: server.port }, { answerTimeoutMs: 100, onEnd: (why) => ends.push(why) });
  for (let i = 0; i < 4; i++) assert.deepEqual(await bridge.read([{ offset: 0, size: 1 }]), { bytes: new Uint8Array(1) });
  await pause(150);
  assert.equal(ends.length, 0, 'nothing is overdue where nothing was asked');
  deaf = true;
  assert.deepEqual(await bridge.read([{ offset: 0, size: 1 }]), { fault: 'timeout' });
  assert.deepEqual(ends.map((why) => (why.kind === 'failed' ? why.message : why.kind)), ['no answer from the bridge for 0 s']);
  await server.close();
});

// --------------------------------------------------------- starting it here

/** The programs that a test has started. One that is left running, because the test failed, would keep the whole run from ending. */
const started = new Set<ChildProcess>();
afterEach(() => {
  for (const child of started) child.kill('SIGKILL');
  started.clear();
});

/** A program in the place of the bridge, written in a line. It is told where the source is, as PowerShell is. */
const program = (code: string): ((source: string) => ChildProcess) => (source) => {
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, UNS_XLS_BRIDGE: source } });
  started.add(child);
  return child;
};
const SERVES = `
  const server = require('node:net').createServer((socket) => {
    server.close();
    socket.write('${BRIDGE_GREETING}\\n');
    socket.on('data', (text) => socket.write('data ' + String(text).split(' ')[1] + ' ' + Buffer.from(process.env.UNS_XLS_BRIDGE).toString('hex').toUpperCase() + '\\n'));
    socket.on('close', () => process.exit(0));
    socket.on('error', () => process.exit(0));
  });
  server.listen(0, '127.0.0.1', () => { console.log('something else first'); console.log('listening ' + server.address().port); });`;

test('on this computer the bridge is started, tells where it listens, and is ended with the connection', async () => {
  const source = 'C:\\Users\\O\u2019Brien & Co\\$(bridge).cs';
  const bridge = await openBridge(null, { source, start: program(SERVES) });
  const [child] = started;
  assert.equal(bridge.route, 'the bridge on this computer');
  const name = Buffer.from(source);
  assert.deepEqual(await bridge.read([{ offset: 0, size: name.length }]), { bytes: new Uint8Array(name) }, 'the name of the file comes to it as it is');
  bridge.close();
  await until(() => child?.exitCode !== null || child.signalCode !== null, 'the program to end');
});

test('once the connection is over the bridge has time to end by itself, for it has things of Windows to give back; one that does not is ended', async () => {
  for (const [what, atTheEnd, endsWithinMs, exitCode, signalCode] of [
    ['it tidies up for a moment', 'setTimeout(() => process.exit(7), 150)', 4000, 7, null],
    ['it hangs', '', 100, null, 'SIGTERM'],
  ] as const) {
    const bridge = await openBridge(null, { source: 'x.cs', endsWithinMs, start: program(`setInterval(() => {}, 1000);${SERVES.replaceAll('process.exit(0)', `{ ${atTheEnd} }`)}`) });
    const child = [...started].at(-1);
    bridge.close();
    await until(() => child?.exitCode !== null || child.signalCode !== null, what);
    assert.deepEqual([child?.exitCode, child?.signalCode], [exitCode, signalCode], what);
  }
});

test('a bridge that cannot be started: why is told, whatever went wrong, and in time', async () => {
  const fails = async (options: Parameters<typeof openBridge>[1], words: RegExp): Promise<void> => {
    await assert.rejects(openBridge(null, { source: 'x.cs', ...options }), (error: unknown) => failure(START_FAILED)(error) && words.test((error as Error).message));
  };
  await fails({ source: null }, /file is not here/);
  await fails({ start: () => spawn('/no/such/program', [], { stdio: ['ignore', 'pipe', 'pipe'] }) }, /ENOENT/);
  await fails({ start: program('console.error("Cannot add type.\\n  Compilation errors."); process.exit(3)') }, /^it ended with code 3: Cannot add type\. Compilation errors\.$/);
  await fails({ start: program('process.exit(1)') }, /^it ended with code 1$/);
  await fails({ start: program('setTimeout(() => {}, 60000)'), startTimeoutMs: 150 }, /did not start in time/);
  await fails({ start: program('console.log("listening 99999999"); setTimeout(() => {}, 60000)'), startTimeoutMs: 300 }, /did not start in time/);
  const giveUp = new AbortController();
  const attempt = openBridge(null, { source: 'x.cs', start: program('setTimeout(() => {}, 60000)'), signal: giveUp.signal });
  const child = [...started].at(-1);
  giveUp.abort();
  await assert.rejects(attempt, failure('ABORT_ERR'));
  await until(() => child?.signalCode !== null, 'the program to be ended');
});

/** A program that ends when the test says, and whose last words come when the test says. */
function byHand(): { child: ChildProcess; stdout: PassThrough; stderr: PassThrough } {
  const [stdout, stderr] = [new PassThrough(), new PassThrough()];
  return { child: Object.assign(new EventEmitter(), { stdout, stderr, kill: () => true }) as unknown as ChildProcess, stdout, stderr };
}

test('the last words of a bridge that failed are waited for, and not for ever', async () => {
  const late = byHand();
  const first = openBridge(null, { source: 'x.cs', start: () => late.child });
  const told = assert.rejects(first, (error: unknown) => failure(START_FAILED)(error) && (error as Error).message === 'it ended with code 3: Add-Type is not allowed here.');
  late.child.emit('exit', 3, null);
  await pause(30);
  late.stderr.write('Add-Type is not allowed here.\n');
  await pause(5);
  late.child.emit('close', 3, null);
  await told;
  // Another program holds the same pipe, and it never closes.
  const held = byHand();
  const second = openBridge(null, { source: 'x.cs', start: () => held.child });
  held.child.emit('exit', 1, null);
  const began = performance.now();
  await assert.rejects(second, (error: unknown) => failure(START_FAILED)(error) && (error as Error).message === 'it ended with code 1');
  assert.ok(performance.now() - began < 3000);
});

/** The statements of a line of PowerShell: what stands between its semicolons, but for those inside brackets, braces and quotes. */
function statements(line: string): string[] {
  const all = [''];
  let depth = 0;
  let quote = false;
  for (const letter of line) {
    if (letter === "'") quote = !quote;
    else if (!quote && '({['.includes(letter)) depth += 1;
    else if (!quote && ')}]'.includes(letter)) depth -= 1;
    if (letter === ';' && depth === 0 && !quote) all.push('');
    else all[all.length - 1] += letter;
  }
  assert.deepEqual([depth, quote], [0, false], 'every bracket and quote is closed');
  return all.map((statement) => statement.trim());
}

test('what Windows is asked to run: its own PowerShell, with a command that has nothing of the user\'s in it', () => {
  assert.equal(powershellExe('D:\\Windows'), 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  for (const odd of [undefined, '', 'Windows', '\\\\server\\share', './here']) assert.equal(powershellExe(odd), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.doesNotMatch(POWERSHELL_COMMAND, /[\r\n"]|Bypass|EncodedCommand/);
  // `catch` belongs to the statement that `try` begins. With a semicolon between the two PowerShell runs nothing at all.
  const command = (words: string, says: string): string[] => [
    "$ErrorActionPreference = 'Stop'",
    `try { Add-Type -IgnoreWarnings -LiteralPath $env:UNS_XLS_BRIDGE; $code = [UnsXls.FsuipcBridge]::Run(@(${words})) } catch { ${says}; $code = 3 }`,
    'exit $code',
  ];
  assert.deepEqual(statements(POWERSHELL_COMMAND), command("'--once', '--port=0'", '[Console]::Error.WriteLine($_.Exception.Message)'));

  const env = { SystemRoot: 'D:\\Windows', PATH: 'x', PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules', psmodulepath: 'y' };
  assert.deepEqual(bridgeProgram('C:\\bridge.cs', env), {
    file: powershellExe('D:\\Windows'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', POWERSHELL_COMMAND],
    // Without a window, with nothing to read, and without the places where PowerShell 7 keeps its commands.
    options: { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { SystemRoot: 'D:\\Windows', PATH: 'x', UNS_XLS_BRIDGE: 'C:\\bridge.cs' } },
  });

  // What is double-clicked calls the same function of the same file, for other computers.
  const starter = readFileSync(path.join(root, 'bridge', 'fsuipc-bridge.cmd'), 'latin1');
  assert.ok(starter.split('\n').every((line) => line === '' || line.endsWith('\r')), 'the line ends of Windows');
  const lines = starter.split('\r\n');
  const starts = lines.filter((line) => line.includes('powershell.exe'));
  assert.equal(starts.length, 1);
  const [, ran = ''] = /^"%SystemRoot%\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe" -NoLogo -NoProfile -Command "([^"%]*)"$/.exec(starts[0] ?? '') ?? [];
  assert.deepEqual(statements(ran), command("'--network'", 'Write-Host $_.Exception.Message'));
  for (const line of ['set "UNS_XLS_BRIDGE=%~dp0fsuipc-bridge.cs"', 'set "PSModulePath="']) assert.ok(lines.indexOf(line) >= 0 && lines.indexOf(line) < lines.indexOf(starts[0] ?? ''), line);
  const source = readFileSync(path.join(root, 'bridge', 'fsuipc-bridge.cs'), 'utf8');
  assert.ok(source.includes('namespace UnsXls') && source.includes('public static class FsuipcBridge') && source.includes('public static int Run(string[] args)'));
});

test('what a person reads on the simulator PC goes with the page and with what is in the folder', () => {
  const words = readFileSync(path.join(root, 'bridge', 'README.txt'), 'latin1');
  assert.ok(words.split('\n').every((line) => line === '' || line.endsWith('\r')) && /^[\r\n\x20-\x7e]*$/.test(words) && words.split('\r\n').every((line) => line.length < 80), 'plain text that Notepad shows as it is');
  const readme = words.replace(/\s+/g, ' ');
  const page = readFileSync(path.join(root, 'src', 'renderer', 'connect.html'), 'utf8');
  const source = readFileSync(path.join(root, 'bridge', 'fsuipc-bridge.cs'), 'utf8');
  for (const label of ['Find a simulator', 'Prepar3D or MSFS, through FSUIPC']) assert.ok(page.includes(`<strong>${label}</strong>`) && readme.includes(`"${label}"`), label);
  assert.ok(source.includes('choose \\"Prepar3D or MSFS, through FSUIPC\\"'));
  for (const name of ['fsuipc-bridge.cmd', 'fsuipc-bridge.cs']) assert.ok(readme.includes(name), name);
});
