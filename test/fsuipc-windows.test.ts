/**
 * The bridge to FSUIPC as Windows runs it: bridge/fsuipc-bridge.cs, compiled as C# 5 with every warning an error (which
 * is how PowerShell takes it), under Wine, against a stand-in for FSUIPC that uses Windows' own messages and shared
 * memory (tools/fsuipc-standin/standin.c). The unit's end is the real link.
 *
 * It needs Wine and two compilers, and is skipped without them. `node tools/container.mjs windows` (or npm run
 * check:windows) runs it in a container that has them.
 *
 * What is not tried here: PowerShell itself, Windows' own .NET, the rights of a program that was started as
 * administrator, the firewall, and FSUIPC.
 */

import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { LinkStatus, OtherAircraft, OwnshipSample, SlowState } from '../src/core/sim/types.ts';
import { FsuipcLink } from '../src/host/simlink/fsuipc.ts';
import { openBridge } from '../src/host/simlink/fsuipc-bridge.ts';
import { FsuipcTable } from './support/fake-fsuipc.ts';
import { aircraftBesideTheLeg, Flyer, steerThrough } from './support/link-flight.ts';
import { demoModel } from './support/sim.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HERE = process.env['UNS_XLS_WINE'] === '1';

let folder = '';
const running = new Set<ChildProcess>();
const links = new Set<FsuipcLink>();

async function until(condition: () => boolean, what: string, limitMs: number = 15_000): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A Windows program under Wine, with what it writes, line by line. */
class Program {
  readonly lines: string[] = [];
  readonly child: ChildProcess;
  ended = false;

  constructor(name: string, args: string[] = []) {
    this.child = spawn('wine', [path.join(folder, name), ...args], { stdio: ['pipe', 'pipe', 'ignore'] });
    running.add(this.child);
    this.child.on('exit', () => {
      this.ended = true;
      running.delete(this.child);
    });
    this.child.stdin?.on('error', () => {});
    let rest = '';
    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on('data', (text: string) => {
      const lines = (rest + text).split(/\r?\n/);
      rest = lines.pop() ?? '';
      this.lines.push(...lines);
    });
  }

  tell(line: string): void {
    this.child.stdin?.write(`${line}\n`);
  }

  async stop(): Promise<void> {
    this.child.kill();
    await until(() => this.ended, 'a program to end');
  }
}

/** The stand-in for FSUIPC, and the table it is given. */
class Standin extends Program {
  readonly table = new FsuipcTable();
  private given = Buffer.alloc(this.table.bytes.length);

  static async start(windowClass: string = 'UIPCMAIN'): Promise<Standin> {
    const standin = new Standin('standin.exe', [windowClass]);
    await until(() => standin.lines.includes('ready'), 'the stand-in to be ready');
    standin.give();
    return standin;
  }

  /** Hand over what has changed in the table. The heading bug is the stand-in's own: it is handed over only on request. */
  give(bug: boolean = true): void {
    const now = this.table.bytes;
    for (let at = 0; at < now.length; at += 16) {
      if (now.compare(this.given, at, at + 16, at, at + 16) === 0) continue;
      if (at === 0x07c0 && !bug) this.tell(`set 7c0 ${now.toString('hex', 0x07c0, 0x07cc)}`);
      else this.tell(`set ${at.toString(16)} ${now.toString('hex', at, at + 16)}`);
    }
    this.given = Buffer.from(now);
  }

  /** How many names of clients Windows still has: each stands for a piece of memory. */
  async names(): Promise<number> {
    const from = this.lines.length;
    this.tell('atoms');
    const answer = (): string | undefined => this.lines.slice(from).find((line) => line.startsWith('atoms '));
    await until(() => answer() !== undefined, 'the names to be counted');
    return Number(answer()?.slice(6));
  }

  get bugs(): number[] {
    return this.lines.filter((line) => line.startsWith('bug ')).map((line) => Number(line.slice(4)));
  }

  /** What the bridge asked that FSUIPC would not understand. There must be none. */
  get bad(): string[] {
    return this.lines.filter((line) => line.startsWith('bad'));
  }

  async quit(): Promise<void> {
    this.tell('quit');
    await until(() => this.ended, 'the stand-in to end');
  }
}

let nextPort = 18_507;
async function startBridge(args: string[] = []): Promise<{ program: Program; port: number }> {
  const port = nextPort++;
  const program = new Program('bridge.exe', [...args, `--port=${port}`]);
  await until(() => program.lines.some((line) => line.startsWith('Leave this window open')), 'the bridge to start');
  return { program, port };
}

/** Whether a connection to this address is taken, what comes over it, and whether it has ended. */
function knock(host: string, port: number): { text: string; closed: boolean; failed: string | null; end(): void } {
  const seen = { text: '', closed: false, failed: null as string | null, end: () => socket.destroy() };
  const socket = connect({ host, port });
  socket.setEncoding('latin1');
  socket.on('data', (more: string) => (seen.text += more));
  socket.on('error', (error: NodeJS.ErrnoException) => (seen.failed = error.code ?? 'error'));
  socket.on('close', () => (seen.closed = true));
  return seen;
}

/** This computer's own address on its network. */
const ownAddress = (): string => Object.values(networkInterfaces()).flat().find((own) => own !== undefined && own.family === 'IPv4' && !own.internal)?.address ?? '';

/** Lines said to the bridge, as any program could, and its answers to them. */
async function say(port: number, chunks: string[], answers: number): Promise<string[]> {
  const socket = connect({ host: '127.0.0.1', port });
  let text = '';
  let closed = false;
  socket.setEncoding('latin1');
  socket.on('data', (more: string) => (text += more));
  socket.on('close', () => (closed = true));
  socket.on('error', () => {});
  for (const chunk of chunks) {
    socket.write(chunk);
    await pause(20);
  }
  await until(() => closed || text.split('\n').length > answers + 1, 'the bridge to answer');
  socket.destroy();
  const lines = text.split('\n').slice(0, -1);
  assert.equal(lines.shift(), 'UNS-XLS-FSUIPC 1');
  return closed && lines.length < answers ? [...lines, 'closed'] : lines;
}

/** A link that is ended with its test, however that ends. */
function linkTo(port: number, options: ConstructorParameters<typeof FsuipcLink>[0] = {}): FsuipcLink {
  const link = new FsuipcLink({ host: '127.0.0.1', port, ...options });
  links.add(link);
  return link;
}

function watch(link: FsuipcLink): { statuses: LinkStatus[]; samples: OwnshipSample[]; slow: SlowState[]; others: Array<readonly OtherAircraft[]>; lines: string[] } {
  const seen = { statuses: [] as LinkStatus[], samples: [] as OwnshipSample[], slow: [] as SlowState[], others: [] as Array<readonly OtherAircraft[]>, lines: [] as string[] };
  link.onStatus((status) => seen.statuses.push(status));
  link.onOwnship((sample) => seen.samples.push(sample));
  link.onSlow((state) => seen.slow.push(state));
  link.onTraffic((others) => seen.others.push(others));
  return seen;
}

describe('the bridge to FSUIPC under Wine', { skip: HERE ? false : 'needs Wine: node tools/container.mjs windows' }, () => {
  before(() => {
    folder = mkdtempSync(path.join(tmpdir(), 'uns-xls-fsuipc-'));
    const main = path.join(folder, 'main.cs');
    writeFileSync(main, `
      using System; using System.Net; using System.Reflection;
      public static class Start {
        public static int Main(string[] args) {
          if (args.Length == 0 || args[0] != "--near") return UnsXls.FsuipcBridge.Run(args);
          MethodInfo near = typeof(UnsXls.FsuipcBridge).GetMethod("IsNear", BindingFlags.NonPublic | BindingFlags.Static);
          for (int i = 1; i < args.Length; i++) Console.WriteLine(args[i] + " " + near.Invoke(null, new object[] { IPAddress.Parse(args[i]) }));
          return 0;
        }
      }`);
    // C# 5 and these two libraries are all that the compiler in Windows has for it.
    execFileSync('mcs', ['-langversion:5', '-warn:4', '-warnaserror', '-r:System.dll', '-target:exe', `-out:${path.join(folder, 'bridge.exe')}`, path.join(root, 'bridge', 'fsuipc-bridge.cs'), main], { stdio: 'inherit' });
    execFileSync('x86_64-w64-mingw32-gcc', ['-std=c99', '-O2', '-Wall', '-Wextra', '-Werror', '-o', path.join(folder, 'standin.exe'), path.join(root, 'tools', 'fsuipc-standin', 'standin.c'), '-luser32'], { stdio: 'inherit' });
  });

  // There is one FSUIPC on a computer: what a test leaves behind, because it failed halfway, would be there for the next.
  afterEach(async () => {
    for (const link of links) await link.disconnect();
    links.clear();
    for (const child of running) child.kill('SIGKILL');
    try {
      execFileSync('wineserver', ['-k'], { stdio: 'ignore' });
    } catch {
      // None was running.
    }
  });

  after(() => rmSync(folder, { recursive: true, force: true }));

  test('the source is plain text that every Windows reads alike', () => {
    const source = readFileSync(path.join(root, 'bridge', 'fsuipc-bridge.cs'), 'latin1');
    assert.match(source, /^[\n\x20-\x7e]*$/);
  });

  test('questions and answers: values of every size at one moment, what may be set and what may not, and what is no question', async () => {
    const standin = await Standin.start();
    const { program, port } = await startBridge();
    for (let at = 0; at < 0x7000; at++) standin.table.bytes[0x4000 + at] = (at * 7) & 0xff;
    standin.give();
    await pause(300);

    const part = (offset: number, size: number): string => standin.table.bytes.toString('hex', offset, offset + size).toUpperCase();
    // An odd number of bytes in front puts what follows at an odd address of the shared memory.
    assert.deepEqual(await say(port, ['read 1 3304:4 3308:4\n', 'read 2 4001:1 4002:3 4100:7 5000:4096 0366:2\n', `read 3 4000:16000 7E80:16000\n`], 3), [
      `data 1 ${part(0x3304, 4)}${part(0x3308, 4)}`,
      `data 2 ${part(0x4001, 1)}${part(0x4002, 3)}${part(0x4100, 7)}${part(0x5000, 4096)}${part(0x0366, 2)}`,
      `data 3 ${part(0x4000, 16_000)}${part(0x7e80, 16_000)}`,
    ]);
    assert.equal(part(0x3304, 8), '000051510C00DEFA', 'as FSUIPC 5.151 in Prepar3D v4.5 wrote it into a log');

    // The heading bug, by both ways. Nothing else, whoever asks.
    assert.deepEqual(await say(port, ['write 4 07CC:0040\nwrite 5 3110:FA0101002C010000\n'], 2), ['done 4', 'done 5']);
    await until(() => standin.bugs.length === 2, 'the bug to be set twice');
    assert.deepEqual(standin.bugs, [90, 300]);
    // The last three are controls that add-on aircraft have: 69632 with a heading, 70320 with a one, and one before the heading bug's own.
    const refused = ['07BC:01000000', '07CC:00', '07CC:00400000', '3110:FA010100', '3110:FA01010069010000', '3110:FA010100FFFFFFFF', '3110:0000010000000000', '0D70:4C75613A78', '0560:0000000000000000', '3110:0010010068010000', '3110:B012010001000000', '3110:F901010000000000'];
    assert.deepEqual(await say(port, refused.map((item, index) => `write ${index + 1} ${item}\n`), refused.length), refused.map((_, index) => `fail ${index + 1} not-allowed`));
    // A question that has something the bridge may not set is not asked at all, whatever else is in it.
    assert.deepEqual(await say(port, ['write 1 07CC:0040 07BC:01000000\n'], 1), ['fail 1 not-allowed']);

    // A question that is asked wrongly is answered so. A line that comes in pieces is one line, and three in one piece are three.
    const wrong = ['read 1 3304', 'read 1 3304:0', 'read 1 FFFF:2', 'read 1 3304:-4', 'read 1 GGGG:4', 'read 1 4000:16000 4000:16000 4000:600', `read 1 ${'3304:4 '.repeat(200).trim()}`, 'write 1 07CC:0', 'write 1 07CC:XY00'];
    assert.deepEqual(await say(port, wrong.map((line) => `${line}\n`), wrong.length), wrong.map(() => 'fail 1 bad-request'));
    assert.deepEqual(await say(port, ['rea', 'd 7 33', '04:4\r', '\nread 8 3308:2\nread 9 330A:2\n'], 3), [`data 7 ${part(0x3304, 4)}`, 'data 8 0C00', 'data 9 DEFA']);
    // Whoever says something else is not UNS-XLS, and is not listened to any further: a web page, say, that has a browser send
    // this. What it would like to have set stands behind its first line.
    assert.deepEqual(await say(port, ['x'.repeat(5000)], 1), ['closed'], 'a line without an end');
    const strangers = ['hello', 'read', 'read 1', 'read x 3304:4', 'read 0 3304:4', 'READ 1 3304:4', '', 'POST / HTTP/1.1\r\nHost: 192.168.1.40:18507\r\nContent-Length: 20\r\n\r'];
    for (const line of strangers) assert.deepEqual(await say(port, [`${line}\nwrite 1 07CC:0040\n`], 2), ['fail 0 bad-request', 'closed'], JSON.stringify(line));
    assert.equal(standin.bugs.length, 2, 'and the bug is where it was');

    // A value that FSUIPC leaves alone is nought, and not what stood in the same place of the memory before.
    standin.tell('leave 5000');
    await pause(100);
    assert.deepEqual(await say(port, ['read 1 4100:8\n', 'read 2 5000:8\n'], 2), [`data 1 ${part(0x4100, 8)}`, 'data 2 0000000000000000']);
    standin.tell('leave 0');

    // Two that are connected at once, each with its own answers, many of them.
    const many = await Promise.all([0, 1, 2].map(async (which) => {
      const bridge = await openBridge({ host: '127.0.0.1', port });
      const began = performance.now();
      for (let round = 0; round < 100; round++) {
        const answer = await bridge.read([{ offset: 0x4000 + which * 512, size: 500 }]);
        assert.ok('bytes' in answer && Buffer.from(answer.bytes).equals(standin.table.bytes.subarray(0x4000 + which * 512, 0x4000 + which * 512 + 500)));
      }
      bridge.close();
      return (performance.now() - began) / 100;
    }));
    console.log(`one question takes ${Math.max(...many).toFixed(1)} ms here, with three asking at once`);

    // A simulator that is busy is given two seconds for the first question. After that it is only knocked at, for a quarter of a
    // second each time: nothing piles up in front of it, and as soon as it answers the knock it is asked again.
    standin.tell('busy 6000');
    await until(() => standin.lines.includes('busy'), 'the simulator to be busy');
    const patient = await openBridge({ host: '127.0.0.1', port });
    const asked = async (): Promise<[unknown, number]> => {
      const from = performance.now();
      const answer = await patient.read([{ offset: 0x3304, size: 4 }]);
      return ['fault' in answer ? answer.fault : 'an answer', performance.now() - from];
    };
    const [first, firstMs] = await asked();
    assert.ok(first === 'timeout' && firstMs > 1800, `${String(first)} after ${Math.round(firstMs)} ms`);
    for (let knocks = 0; knocks < 3; knocks++) {
      const [answer, ms] = await asked();
      assert.ok(answer === 'timeout' && ms < 1000, `${String(answer)} after ${Math.round(ms)} ms`);
    }
    await until(() => standin.lines.includes('free'), 'it to be free');
    assert.equal((await asked())[0], 'an answer');
    patient.close();
    assert.ok(Math.min(...many) >= 4.5, 'nobody asks faster than every five milliseconds, for it is the simulator that has to answer');
    assert.deepEqual(standin.bad, []);
    assert.ok(program.lines.includes('FSUIPC answers') && program.lines.some((line) => line.startsWith('UNS-XLS connected from 127.0.0.1')));
    await until(() => program.lines.filter((line) => line.endsWith(' has gone')).length === program.lines.filter((line) => line.startsWith('UNS-XLS connected from')).length, 'everybody to have gone');
    assert.equal(await standin.names(), 0, 'with the last of them goes what FSUIPC was asked through');
    await program.stop();
    await standin.quit();
  });

  test('who reaches it: this computer alone, unless it was started for the network; four at most; and nobody from outside', async () => {
    const standin = await Standin.start();
    const own = ownAddress();
    assert.ok(own !== '', 'this computer is on a network');
    const alone = await startBridge();
    const outside = knock(own, alone.port);
    await until(() => outside.closed, 'the connection to be refused');
    assert.deepEqual([outside.failed, outside.text], ['ECONNREFUSED', '']);
    assert.ok(alone.program.lines.includes(`Listening on this computer only, port ${alone.port}.`));

    const { program, port } = await startBridge(['--network']);
    const shown = program.lines.filter((line) => line.includes('Address')).map((line) => line.trim());
    assert.deepEqual(shown, [`Address  ${own}    Port  ${port}`], 'the address to type, and not the one that every computer calls itself');
    const four = Array.from({ length: 4 }, () => knock(own, port));
    await until(() => four.every(({ text }) => text === 'UNS-XLS-FSUIPC 1\n'), 'four to be let in');
    const fifth = knock(own, port);
    await until(() => fifth.closed, 'the fifth to be turned away');
    assert.equal(fifth.text, '');
    assert.ok(program.lines.includes(`Turned away: ${own}, because 4 are connected already.`));
    four[0]?.end();
    await until(() => program.lines.includes(`UNS-XLS at ${own} has gone`), 'one to have gone');
    const next = knock(own, port);
    await until(() => next.text === 'UNS-XLS-FSUIPC 1\n', 'the next to be let in');
    for (const each of [...four, next]) each.end();

    // A second one beside it says why it cannot listen.
    const second = new Program('bridge.exe', ['--network', `--port=${port}`]);
    await until(() => second.ended, 'the second to end');
    assert.match(second.lines.join('\n'), new RegExp(`Port ${port} is in use\\. The bridge is running already, in another window; or it was closed a moment ago`));
    assert.equal(second.child.exitCode, 1);

    const near = ['10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.1', '192.168.1.1', '192.168.255.1', '169.254.1.1', '127.0.0.1'];
    const far = ['9.255.255.255', '11.0.0.1', '172.15.0.1', '172.32.0.1', '192.167.1.1', '192.169.1.1', '169.253.1.1', '8.8.8.8', '100.64.0.1', '203.0.113.7', '::1', 'fe80::1'];
    const judge = new Program('bridge.exe', ['--near', ...near, ...far]);
    await until(() => judge.ended, 'the addresses to be judged');
    assert.deepEqual(judge.lines.filter((line) => / (True|False)$/.test(line)), [...near.map((address) => `${address} True`), ...far.map((address) => `${address} False`)]);
    await standin.quit();
  });

  test('through the link the aircraft is what the simulator has, and every heading is set to the degree', async () => {
    const standin = await Standin.start();
    const { program, port } = await startBridge();
    const model = demoModel();
    const sample = { ...model.sample(), bankDeg: 12.5, pitchDeg: 3.25, verticalSpeedFpm: -720, heightFt: 6000 };
    standin.table.aircraft(sample);
    standin.table.autopilot(true, true, 45);
    standin.table.radios({ com1: 0x2280, com2: 0x1807, nav1: 0x1345, nav2: 0x0835, adf: 0x0234, adfExtended: 0x0105, transponder: 0x7321 });
    standin.table.bytes.writeUInt32LE(122_805_000, 0x05c4);
    standin.table.bytes.writeInt32LE(25, 0x2e04);
    standin.table.text(0x3d00, 256, 'Beech King Air 350 Paint1');
    standin.table.text(0x3500, 24, 'B350');
    standin.table.others([
      { id: 0xffff_1234, lat: 33.9, lon: -117.1, altitudeFt: 9000, onGround: false },
      { id: 77, lat: 33.6757, lon: -117.8683, altitudeFt: 56, onGround: true },
    ]);
    standin.give();

    const link = linkTo(port, { slowEveryMs: 200, othersEveryMs: 200 });
    const seen = watch(link);
    await link.connect();
    await until(() => seen.samples.length > 5 && seen.slow.length > 1 && seen.others.length > 1, 'the link to be live, with everything there is');
    assert.deepEqual([link.status.state, link.status.simulator], ['live', 'Prepar3D v4.5, FSUIPC 5.151']);
    const got = seen.samples.at(-1);
    assert.ok(got);
    for (const [key, within] of Object.entries({ lat: 1e-9, lon: 1e-9, altitudeFt: 0.01, heightFt: 0.02, headingTrue: 1e-6, headingMag: 0.004, groundSpeedKt: 0.01, tasKt: 0.01, iasKt: 0.01, mach: 1e-4, verticalSpeedFpm: 0.5, bankDeg: 1e-6, pitchDeg: 1e-6, windFromTrue: 0.01, windKt: 0.01 }) as Array<[keyof OwnshipSample, number]>) {
      assert.ok(Math.abs(Number(got[key]) - Number(sample[key])) <= within, `${key}: ${String(got[key])} for ${String(sample[key])}`);
    }
    // This aircraft stands still in the air with a speed of 151 knots: that is a pause.
    assert.deepEqual([got.onGround, Math.abs((got.simTime ?? 0) - (sample.simTime ?? 0)) < 1000], [false, true]);
    assert.deepEqual(seen.slow.at(-1), {
      autopilot: { engaged: true, headingMode: true, headingBugMag: 45, bankLimitDeg: 25 },
      radios: { comMhz: [122.805, 118.075], navMhz: [113.45, 108.35], adfKhz: 1234.5, transponderCode: 7321 },
      aircraft: { title: 'Beech King Air 350 Paint1', type: 'B350' },
    });
    assert.deepEqual(seen.others.at(-1)?.map(({ id, onGround, altitudeFt }) => [id, onGround, altitudeFt]).sort(), [[0xffff_1234, false, 9000], [77, true, 56]].sort());

    for (const rounding of ['down', 'nearest']) {
      standin.tell(`round ${rounding}`);
      await pause(50);
      const from = standin.bugs.length;
      for (let first = 0; first < 360; first += 20) {
        for (let degrees = first; degrees < first + 20; degrees++) link.setHeadingBug(degrees + (degrees % 2 === 0 ? 0.3 : -0.3));
        await until(() => standin.bugs.length === from + first + 20, 'twenty headings to be set');
      }
      assert.deepEqual(standin.bugs.slice(from), Array.from({ length: 360 }, (_, degrees) => degrees), rounding);
    }
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 359, 'the bug to be read back');
    assert.deepEqual(standin.bad, []);
    await link.disconnect();
    await program.stop();
    await standin.quit();
  });

  test('the simulator is not there, comes, is busy, refuses, goes, and comes back; and the link says which', async () => {
    const { program, port } = await startBridge();
    const link = linkTo(port, { lookEveryMs: 100, staleAfterMs: 1500 });
    const seen = watch(link);
    const detail = (): string => link.status.detail;
    await link.connect();
    await until(() => detail().startsWith('FSUIPC is not running'), 'the link to say that there is no FSUIPC');

    // A simulator without FSUIPC, or one that WideClient stands for, has a window of another class.
    const without = await Standin.start('FS98MAIN');
    without.tell('refuse 1');
    await until(() => detail() === 'a simulator is running, but FSUIPC does not answer in it', 'a simulator without FSUIPC to be told');
    without.tell('refuse 0');
    without.table.aircraft(demoModel().sample());
    without.give();
    await until(() => link.status.state === 'live', 'WideClient to be taken for what it stands for');
    await without.quit();
    await until(() => link.status.state === 'stale' && detail().startsWith('FSUIPC is not running'), 'WideClient to be gone');

    const standin = await Standin.start();
    await until(() => detail() === 'Prepar3D v4.5 is running, but no flight is loaded yet', 'a simulator at its menu');
    const model = demoModel();
    const fly = (): void => {
      model.step(0.05);
      standin.table.model(model.sample(), model);
      standin.give(false);
    };
    fly();
    await until(() => link.status.state === 'live', 'a flight');

    // It loads something for a second: nobody notices. For four: it is lost, and there again when it is done.
    const count = seen.statuses.length;
    standin.tell('busy 1000');
    await until(() => standin.lines.includes('free'), 'a second to go by');
    await pause(300);
    assert.equal(seen.statuses.length, count, 'a second without an answer is no loss');
    standin.tell('busy 4000');
    await until(() => link.status.state === 'stale', 'a simulator that is busy for long to be missed');
    assert.match(detail(), /^(no answer from the simulator for \d s|the simulator is busy and does not answer)$/);
    await until(() => link.status.state === 'live', 'it to be there again');
    assert.ok(program.lines.includes('The simulator is busy and does not answer.'));
    assert.equal(await standin.names(), 1, 'the memory of the question that was not answered has been given back');

    standin.tell('refuse 1');
    await until(() => detail() === 'FSUIPC does not take the question: start the simulator and the bridge both as administrator, or neither of them', 'a refusal');
    standin.tell('refuse 0');
    await until(() => link.status.state === 'live', 'answers again');
    assert.deepEqual(standin.bad, []);
    await standin.quit();
    await until(() => link.status.state === 'stale' && detail().startsWith('FSUIPC is not running'), 'the simulator to be gone');

    const again = await Standin.start();
    again.table.aircraft(model.sample());
    again.give();
    await until(() => link.status.state === 'live', 'the next simulator');
    assert.equal(await again.names(), 1, 'and so has that of the simulator before');

    // The bridge itself is closed, and started again.
    await program.stop();
    await until(() => link.status.state === 'stale' && detail() === 'the bridge to FSUIPC was closed', 'the bridge to be missed');
    await link.disconnect();
    await again.quit();
    assert.deepEqual(again.bad, []);
  });

  test('started by the unit the bridge serves one, and ends with it', async () => {
    const standin = await Standin.start();
    const programs: Program[] = [];
    const bridge = await openBridge(null, {
      source: path.join(root, 'bridge', 'fsuipc-bridge.cs'),
      // In the place of PowerShell, which compiles the source and calls the same function with the same words.
      start: () => {
        const program = new Program('bridge.exe', ['--once', '--port=0']);
        programs.push(program);
        return program.child;
      },
    });
    const answer = await bridge.read([{ offset: 0x3304, size: 8 }]);
    assert.ok('bytes' in answer && Buffer.from(answer.bytes).toString('hex') === '000051510c00defa');
    assert.equal(bridge.route, 'the bridge on this computer');
    const [program] = programs;
    assert.ok(program && !program.ended);
    assert.equal(await standin.names(), 1);
    const port = Number(program.lines.find((line) => line.startsWith('listening '))?.slice(10));
    const other = knock('127.0.0.1', port);
    await until(() => other.closed, 'a second one to be refused');
    assert.deepEqual([other.failed, other.text], ['ECONNREFUSED', '']);
    bridge.close();
    await until(() => program.ended, 'the bridge to end');
    assert.deepEqual([program.child.exitCode, program.child.signalCode], [0, null], 'by itself');
    assert.equal(await standin.names(), 0, 'with nothing left behind');
    await standin.quit();
    assert.deepEqual(standin.bad, []);
  });

  test('the unit steers an aircraft through all of it; and meanwhile nobody comes to one bridge, and somebody says nothing to another', async () => {
    const standin = await Standin.start();
    const { program, port } = await startBridge();
    const began = performance.now();
    const nobody = new Program('bridge.exe', ['--once', '--port=0']);
    const silent = knock('127.0.0.1', port);
    const model = aircraftBesideTheLeg();
    const flyer = new Flyer(model);
    let deaf = false;
    let heard = 0;
    const timer = setInterval(() => {
      // What the bridge has set since: the aircraft takes it, unless it has a panel of its own.
      const bugs = standin.bugs;
      for (const bug of bugs.slice(heard)) if (!deaf) model.setHeadingBug(bug);
      const news = bugs.length > heard;
      heard = bugs.length;
      standin.table.model(flyer.advance(), model);
      standin.give(true);
      // The stand-in has moved its own bug: it hears where the aircraft's is.
      if (news || deaf) standin.tell(`set 7cc ${standin.table.bytes.toString('hex', 0x07cc, 0x07ce)}`);
    }, 20);
    standin.table.text(0x3d00, 256, 'Beech King Air 350');
    await steerThrough({
      link: linkTo(port, { staleAfterMs: 2000, slowEveryMs: 250 }),
      model,
      bugTolerance: 1,
      deaf: (on) => {
        deaf = on;
      },
      writes: () => standin.bugs.length,
      stop: async () => clearInterval(timer),
    });
    assert.deepEqual(standin.bad, []);
    // Half a minute, and neither is waited for any longer.
    await until(() => nobody.ended && silent.closed, 'both to be given up', 45_000);
    assert.ok(performance.now() - began > 29_000);
    assert.deepEqual([nobody.child.exitCode, silent.text], [1, 'UNS-XLS-FSUIPC 1\n']);
    await program.stop();
    await standin.quit();
  });
});
