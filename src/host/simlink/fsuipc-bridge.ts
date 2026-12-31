/**
 * The way to FSUIPC: the link's connection to the bridge.
 *
 * FSUIPC talks only to programs on the simulator's own computer, and only
 * through calls of Windows that Node does not have. So a small program stands
 * between: `bridge/fsuipc-bridge.cs`, which makes those calls and passes the
 * answers on over TCP. This module is the unit's end of that connection.
 *
 *   On the simulator's own computer (no address given) it starts the bridge
 *   itself. The bridge is C#, and Windows brings what compiles it: PowerShell
 *   reads the source file and runs it, so nothing is installed. It listens on
 *   this computer only, says on which port, takes one connection, and ends when
 *   that ends.
 *
 *   On another computer the user starts the bridge there, by a double click on
 *   `bridge/fsuipc-bridge.cmd`, and gives its address.
 *
 * Either way the two speak lines of plain text, one answer to one question
 * (PROTOCOL.md, section 9). What arrives is checked like anything else from the
 * network: a line of more than a sane length, or one that is no answer to
 * what was asked, ends the connection.
 *
 * What can be set through it is the heading bug. `mayWrite` below holds every
 * write to that before it is sent, and the bridge holds it to the same again
 * at its end.
 */

import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { spawn } from 'node:child_process';
import type { Socket } from 'node:net';
import path from 'node:path';

import { bytesOf, CONTROL_OFFSET, HEADING_BUG_OFFSET, HEADING_BUG_SET, TABLE_SIZE } from './fsuipc-values.ts';
import type { OffsetRange } from './fsuipc-values.ts';
import type { ReachOptions } from './reach.ts';
import { addressOf, givenUp, reach, unreachable, WireUnreachable, within } from './reach.ts';

/** Where a bridge listens that was started by hand. */
export const BRIDGE_PORT = 18_507;
/** What the bridge says first: its name, and the version of the language it speaks. */
export const BRIDGE_GREETING = 'UNS-XLS-FSUIPC 1';

/**
 * Why a question was not answered, in the bridge's own words.
 *
 *   no-fsuipc         FSUIPC is not running on the simulator's computer
 *   no-fsuipc-inside  a simulator is, but FSUIPC does not answer in it
 *   refused           Windows keeps the question from a simulator that runs as administrator
 *   timeout           the simulator is busy (it loads, say)
 *   failed            FSUIPC took the question and refused it
 *   not-allowed       the bridge does not set this
 *   bad-request       the bridge does not understand the question
 */
export const BRIDGE_FAULTS = ['no-fsuipc', 'no-fsuipc-inside', 'refused', 'timeout', 'failed', 'not-allowed', 'bad-request'] as const;
export type BridgeFault = (typeof BRIDGE_FAULTS)[number];

export type BridgeAnswer = { bytes: Uint8Array } | { fault: BridgeFault };

/** Why the connection to the bridge ended, when it was not closed from this side. */
export type BridgeEnd =
  /** The bridge ended it, or was closed: with a goodbye or, as a program that is stopped, without one. */
  | { kind: 'closed' }
  | { kind: 'failed'; message: string }
  /** What answers is not the bridge, or not one that this version understands. */
  | { kind: 'not-the-bridge'; what: string };

export interface Bridge {
  /** How it was reached, for the log. */
  readonly route: string;
  /** Read stretches of FSUIPC's table, all at one moment. The bytes come one stretch behind the other. */
  read(ranges: readonly OffsetRange[]): Promise<BridgeAnswer>;
  /** Set a value. Throws for one that is not the heading bug: that is a fault in this program. */
  write(offset: number, bytes: Uint8Array): Promise<BridgeAnswer>;
  /** End the connection, and the bridge if this side has started it. Nothing is reported. */
  close(): void;
}

/** Where the bridge is. Null: on this computer, where it is started. */
export type BridgeTarget = { host: string; port: number } | null;

export interface BridgeOptions extends ReachOptions {
  /** How long reaching the bridge may take. */
  connectTimeoutMs?: number;
  /** How long Windows may take to compile and start it. */
  startTimeoutMs?: number;
  /**
   * How long an answer may take. The bridge itself has one within two seconds, whatever the simulator does, for each of the four it
   * serves at most. No answer in this time is a network that has gone without a word: Wi-Fi switched off, a computer asleep.
   */
  answerTimeoutMs?: number;
  /** How long a bridge that was started here has to end by itself once the connection is over. */
  endsWithinMs?: number;
  /** The bridge's source file, for one that is started here. */
  source?: string | null;
  /** How a program is started. Tests give one that needs no Windows. */
  start?: (source: string) => ChildProcess;
  log?(line: string): void;
  /** Called once if the connection ends other than by close(). */
  onEnd?(why: BridgeEnd): void;
}

export type OpenBridge = (target: BridgeTarget, options?: BridgeOptions) => Promise<Bridge>;

// -------------------------------------------------------------- what is set

/** The greatest value that goes with the control for the heading bug: a whole circle in degrees. */
const MOST_DEGREES = 360;

/**
 * May this be set? The heading bug's own place in the table; and through the place for controls, the
 * simulator's own control that sets the heading bug. The bridge has the same rule. (An add-on aircraft may have a
 * control of its own for its heading, under a number of its own: but the same numbers are its other switches as well.)
 */
export function mayWrite(offset: number, bytes: Uint8Array): boolean {
  if (offset === HEADING_BUG_OFFSET) return bytes.length === 2;
  if (offset !== CONTROL_OFFSET || bytes.length !== 8) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const [control, value] = [view.getInt32(0, true), view.getInt32(4, true)];
  return control === HEADING_BUG_SET && value >= 0 && value <= MOST_DEGREES;
}

// --------------------------------------------------------- starting it here

/**
 * Windows' own PowerShell by its full path, so that no other program of that name is run instead.
 * `SystemRoot` is believed only if it is a full path itself.
 */
export function powershellExe(systemRoot: string | undefined): string {
  const root = systemRoot !== undefined && /^[A-Za-z]:[\\/]/.test(systemRoot) ? systemRoot : 'C:\\Windows';
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * What PowerShell is told. The file's name goes to it in the environment and not in this line, so that nothing in the
 * name of a folder can be taken for a part of the command. Given as a command and not as a script file, it does not
 * depend on whether this Windows allows script files. There is no double quote in it, so that nothing depends on how one
 * is written into a command line of Windows and read out of it again. `catch` belongs to the statement that `try` begins:
 * a semicolon between the two would end that statement, and PowerShell would run nothing at all.
 */
export const POWERSHELL_COMMAND = [
  "$ErrorActionPreference = 'Stop'",
  "try { Add-Type -IgnoreWarnings -LiteralPath $env:UNS_XLS_BRIDGE; $code = [UnsXls.FsuipcBridge]::Run(@('--once', '--port=0')) } catch { [Console]::Error.WriteLine($_.Exception.Message); $code = 3 }",
  'exit $code',
].join('; ');

/** The program that Windows is asked to start, with its arguments and what surrounds it. */
export function bridgeProgram(source: string, env: NodeJS.ProcessEnv): { file: string; args: string[]; options: SpawnOptions } {
  // Where PowerShell looks for its own commands. From a window of PowerShell 7 this comes down with the places of that one,
  // and Windows' own then does not find `Add-Type`. Without it, it knows by itself.
  const surroundings = Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== 'PSMODULEPATH'));
  return {
    file: powershellExe(env['SystemRoot']),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', POWERSHELL_COMMAND],
    // PowerShell would read what comes in as its own input: it is given none.
    options: { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...surroundings, UNS_XLS_BRIDGE: source } },
  };
}

function startHere(source: string): ChildProcess {
  const { file, args, options } = bridgeProgram(source, process.env);
  return spawn(file, args, options);
}

/** No more of what the program writes is kept than this. */
const MOST_OUTPUT = 4000;
/** What a program wrote last can come after the word that it has ended: so long is waited for it. */
const LAST_WORDS_MS = 500;
/** A bridge whose only client has gone ends by itself, and gives back what it has of Windows. One that has not by now is ended. */
const ENDS_WITHIN_MS = 5000;

interface Started {
  child: ChildProcess;
  port: number;
}

/** Start the bridge on this computer, and wait until it says where it listens. */
function startBridge(source: string, timeoutMs: number, options: BridgeOptions): Promise<Started> {
  return new Promise((resolve, reject) => {
    const { signal } = options;
    let child: ChildProcess;
    try {
      child = (options.start ?? startHere)(source);
    } catch (error) {
      reject(unreachable(error));
      return;
    }
    let said = '';
    let complained = '';
    let settled = false;
    const finish = (error: WireUnreachable | null, port: number = 0): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error === null) {
        resolve({ child, port });
      } else {
        child.kill();
        reject(error);
      }
    };
    const onAbort = (): void => finish(givenUp());
    const timer = setTimeout(() => finish(new WireUnreachable('it did not start in time', START_FAILED)), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      finish(givenUp());
      return;
    }
    // Stays for the life of the program: an error that nobody listens for would stop this one.
    child.on('error', (error) => finish(new WireUnreachable(error.message, START_FAILED)));
    const ended = (code: number | null): void => {
      const words = `${complained} ${said}`.replace(/\s+/g, ' ').trim().slice(0, 600);
      finish(new WireUnreachable(`it ended with ${code === null ? 'no code' : `code ${code}`}${words === '' ? '' : `: ${words}`}`, START_FAILED));
    };
    child.on('close', ended);
    child.on('exit', (code) => setTimeout(() => ended(code), LAST_WORDS_MS).unref());
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (text: string) => {
      if (settled) return;
      said = (said + text).slice(-MOST_OUTPUT);
      const port = Number(/(?:^|\n)\uFEFF?listening (\d{1,5})\r?\n/.exec(said)?.[1]);
      if (port >= 1 && port <= 65_535) finish(null, port);
    });
    child.stderr?.on('data', (text: string) => {
      complained = (complained + text).slice(-MOST_OUTPUT);
    });
  });
}

/** The code of an attempt that failed because the bridge could not be started on this computer. The words say what "it" did. */
export const START_FAILED = 'BRIDGE_NOT_STARTED';

// ------------------------------------------------------------ the connection

/** No line of the bridge is nearly this long: the longest is that of the other aircraft, two characters to a byte. */
const LONGEST_LINE = 4 * 16_384;
/** More questions than this are never open at once. */
const MOST_OPEN = 32;

interface Question {
  id: number;
  /** How many bytes the answer has. Null for a value that is set: the answer has none. */
  bytes: number | null;
  answer(answer: BridgeAnswer): void;
}

/**
 * Reach the bridge, or start it, and hear its greeting. Rejects with WireUnreachable if it is not there, if all of
 * this takes longer than allowed, or if the attempt is given up.
 */
export const openBridge: OpenBridge = async (target, options = {}) => {
  if (options.signal?.aborted) throw givenUp();
  if (target !== null) {
    const deadline = performance.now() + (options.connectTimeoutMs ?? 10_000);
    const left = (): number => Math.max(1, deadline - performance.now());
    const address = await within(addressOf(target.host, options), left(), options.signal);
    const socket = await reach({ host: address, port: target.port }, left(), options);
    return greet(socket, `the bridge at ${target.host}:${target.port}`, left(), options, null);
  }
  const { source } = options;
  if (source === undefined || source === null) throw new WireUnreachable('its file is not here', START_FAILED);
  const { child, port } = await startBridge(source, options.startTimeoutMs ?? 30_000, options);
  try {
    const timeoutMs = options.connectTimeoutMs ?? 10_000;
    const socket = await reach({ host: '127.0.0.1', port }, timeoutMs, options);
    return await greet(socket, 'the bridge on this computer', timeoutMs, options, child);
  } catch (error) {
    child.kill();
    throw error;
  }
};

function greet(socket: Socket, route: string, timeoutMs: number, options: BridgeOptions, child: ChildProcess | null): Promise<Bridge> {
  return new Promise((resolve, reject) => {
    const { signal } = options;
    let greeted = false;
    let over = false;
    let rest = '';
    let lastId = 0;
    const open: Question[] = [];
    const patienceMs = options.answerTimeoutMs ?? 12_000;
    let patience: ReturnType<typeof setTimeout> | null = null;
    /** Begin to wait for the answer to the oldest question, if there is one. */
    const wait = (): void => {
      if (patience !== null) clearTimeout(patience);
      patience = open.length === 0 ? null : setTimeout(() => end({ kind: 'failed', message: `no answer from the bridge for ${Math.round(patienceMs / 1000)} s` }), patienceMs);
    };

    /** Let go of everything. Whoever still waits for an answer hears that there is none. */
    const end = (why: BridgeEnd | null): void => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      if (patience !== null) clearTimeout(patience);
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      if (child !== null) {
        const hangs = setTimeout(() => child.kill(), options.endsWithinMs ?? ENDS_WITHIN_MS);
        hangs.unref();
        child.once('exit', () => clearTimeout(hangs));
      }
      for (const question of open.splice(0)) question.answer({ fault: 'timeout' });
      if (!greeted) reject(why === null ? givenUp() : why.kind === 'not-the-bridge' ? new WireUnreachable(why.what, NOT_THE_BRIDGE) : new WireUnreachable(why.kind === 'failed' ? why.message : 'the connection was closed', 'ECONNRESET'));
      else if (why !== null) options.onEnd?.(why);
    };
    const onAbort = (): void => end(null);
    const timer = setTimeout(() => end({ kind: 'not-the-bridge', what: 'nothing' }), timeoutMs);

    const ask = (line: string, bytes: number | null): Promise<BridgeAnswer> => {
      if (over) return Promise.resolve({ fault: 'timeout' });
      if (open.length >= MOST_OPEN) return Promise.resolve({ fault: 'timeout' });
      lastId = (lastId % 999_999) + 1;
      const id = lastId;
      return new Promise((answered) => {
        open.push({ id, bytes, answer: answered });
        if (open.length === 1) wait();
        const [word, ...others] = line.split(' ');
        socket.write(`${word} ${id} ${others.join(' ')}\n`);
      });
    };

    const bridge: Bridge = {
      route,
      read: (ranges) => ask(`read ${ranges.map(({ offset, size }) => `${hex(offset)}:${size}`).join(' ')}`, bytesOf(ranges)),
      write: (offset, bytes) => {
        if (!mayWrite(offset, bytes)) throw new Error(`offset ${hex(offset)} is not set by this link`);
        return ask(`write ${hex(offset)}:${Buffer.from(bytes).toString('hex').toUpperCase()}`, null);
      },
      close: () => end(null),
    };

    const hear = (line: string): void => {
      if (!greeted) {
        if (line !== BRIDGE_GREETING) {
          end({ kind: 'not-the-bridge', what: line.startsWith('UNS-XLS-FSUIPC ') ? 'the bridge of another version of UNS-XLS' : quoted(line) });
          return;
        }
        greeted = true;
        clearTimeout(timer);
        resolve(bridge);
        return;
      }
      const question = open.shift();
      const answer = question === undefined ? null : readAnswer(line, question);
      if (question === undefined || answer === null) {
        if (question !== undefined) question.answer({ fault: 'timeout' });
        end({ kind: 'not-the-bridge', what: quoted(line) });
        return;
      }
      wait();
      question.answer(answer);
    };

    socket.setNoDelay(true);
    // The bridge writes nothing but plain characters.
    socket.setEncoding('latin1');
    socket.on('data', (text: string) => {
      const lines = (rest + text).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        if (over) return;
        hear(line.endsWith('\r') ? line.slice(0, -1) : line);
      }
      if (!over && rest.length > LONGEST_LINE) end({ kind: 'not-the-bridge', what: `a line of more than ${LONGEST_LINE} characters` });
    });
    // A program whose window is closed is ended by Windows, and says no goodbye: its connections are reset.
    socket.on('error', (error: NodeJS.ErrnoException) => end(error.code === 'ECONNRESET' || error.code === 'EPIPE' ? { kind: 'closed' } : { kind: 'failed', message: error.message }));
    socket.on('close', () => end({ kind: 'closed' }));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) end(null);
    // It may have ended before anybody listened.
    else if (socket.destroyed) end({ kind: 'closed' });
  });
}

/** The code of an attempt that reached something else than the bridge. */
export const NOT_THE_BRIDGE = 'NOT_THE_BRIDGE';

const hex = (offset: number): string => offset.toString(16).toUpperCase().padStart(4, '0');

/** What somebody else said, for the log: short, and with nothing in it that is not a plain character. */
function quoted(line: string): string {
  return JSON.stringify(line.slice(0, 60).replace(/[^\x20-\x7e]/g, '?'));
}

/** The answer to a question, or null for what is none. */
function readAnswer(line: string, { id, bytes }: Question): BridgeAnswer | null {
  const [word, number, value, ...more] = line.split(' ');
  if (more.length > 0 || number !== String(id)) return null;
  if (word === 'fail') {
    const fault = BRIDGE_FAULTS.find((known) => known === value);
    return fault === undefined ? null : { fault };
  }
  if (bytes === null) return word === 'done' && value === undefined ? { bytes: new Uint8Array(0) } : null;
  if (word !== 'data' || value === undefined || value.length !== bytes * 2 || !/^[0-9A-F]*$/.test(value)) return null;
  return { bytes: new Uint8Array(Buffer.from(value, 'hex')) };
}

/** True for stretches that can be asked for: inside the table, and not too many bytes for one answer. */
export function canRead(ranges: readonly OffsetRange[]): boolean {
  return ranges.length > 0 && ranges.length <= 128 && ranges.every(({ offset, size }) => offset >= 0 && size > 0 && offset + size <= TABLE_SIZE) && ranges.reduce((all, { size }) => all + 16 + size, 4) <= 0x7f00;
}
