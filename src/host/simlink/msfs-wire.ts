/**
 * The wire to MSFS: the link's own connection to the simulator, with a check
 * on everything that crosses it.
 *
 * Why it exists. The `node-simconnect` package reads whatever arrives on its
 * connection, and data that is not what it expects makes it throw from inside
 * its own network code, where nothing can catch it: the whole program stops.
 * Found on 2026-12-25 by running the link through the real package
 * (test/msfs-package.test.ts): a packet that gives its own length as less
 * than twelve bytes, or a packet of a known kind that is cut short, each ended
 * the host process, and a packet claiming a huge length made it buffer without
 * end. Left to find MSFS on its own computer by itself, the package also reads
 * a `SimConnect.cfg` from the folder the program was started in and from the
 * home folder, and a damaged one ended the process in the same way.
 *
 * So the package is never given the network, and never looks for the
 * simulator itself. This module connects to the simulator, and gives the
 * package a connection to this computer instead (a port on 127.0.0.1 that
 * takes one connection and then stops listening). Between the two:
 *
 *   From the simulator, a packet is passed on only if it says it is between 12
 *   bytes and 64 KiB long, is one of the six kinds this link has a use for
 *   (the answer to the opening, data, data of another aircraft, a system event,
 *   an exception, the goodbye), and is at least as long as the package will read. Other kinds of
 *   a sane size are passed over: the simulator may have news nobody asked for.
 *   Anything else is not SimConnect: the wire ends, and the link looks again.
 *
 *   From the package, only the calls this link makes are let through. Five of
 *   them change nothing in the simulator: open, add to a data definition,
 *   request data, request data of the aircraft near (aeroplanes and helicopters, as
 *   far as MSFS allows), subscribe to a system event. Four can, and are let through
 *   for one thing only, the heading bug: give an
 *   event a number, send an event with one value or with two, and write a
 *   value. Each of those is read before it is sent on, and passes only if
 *
 *     - the event, or the variable written to, is one the link has named for
 *       this connection (`writes`: what the aircraft's profile sets the
 *       heading bug by, and nothing else);
 *     - it is for the user's own aircraft;
 *     - the value can be a heading (0 to 360 degrees, or 0 to 16384 parts of a
 *       circle), and what goes with it can be a heading slot (0 to 8).
 *
 *   Any other call, or one of these that does not pass, ends the wire before a
 *   byte of it is sent on. So whatever the code above this module does, the
 *   one thing that can be changed in the simulator through it is the heading
 *   bug of the aircraft: no autopilot is switched on and no mode is selected.
 *
 * Three smaller things this module also sees to. An attempt that is given up
 * (its time is over, or the link was switched off) is ended there and then:
 * no connection is left for the system to give up on in its own time. A name
 * is looked up one lookup at a time: a lookup that has started cannot be
 * called off, so a second one for the same name waits for the first and does
 * not take another of the few threads that file work also needs. And the port
 * on 127.0.0.1 is open for the moment it takes the package to connect: another
 * program on this computer that got there first would have the checked,
 * read-only connection until the link noticed, a moment later, that the
 * package had been turned away, and dropped it.
 *
 * Nothing here has met a real MSFS or run on Windows yet.
 * The layouts and the pipe's name were read from the package's source,
 * version 4.2.1; the simulator's end in the tests is a stand-in.
 */

import { execFile } from 'node:child_process';
import type { AddressInfo, Socket } from 'node:net';
import { createServer } from 'node:net';
import path from 'node:path';

import type { ReachOptions } from './reach.ts';
import { addressOf, GIVEN_UP, givenUp, reach, unreachable, WireUnreachable, within } from './reach.ts';

export { WireUnreachable } from './reach.ts';

/** Where MSFS listens for programs on its own computer. */
export const MSFS_PIPE = '\\\\.\\pipe\\Microsoft Flight Simulator\\SimConnect';
/** Where MSFS writes the port it listens on for programs on its own computer. */
const REGISTRY_KEY = 'HKCU\\Software\\Microsoft\\Microsoft Games\\Flight Simulator';
const REGISTRY_VALUE = 'SimConnect_Port_IPv4';

/** The calls of SimConnect that may go to the simulator, by their number on the wire. */
export const CALLS_ALLOWED: ReadonlyMap<number, string> = new Map([
  [0x01, 'open'],
  [0x04, 'give an event a number'],
  [0x05, 'send an event'],
  [0x0c, 'add to a data definition'],
  [0x0e, 'request data on an object'],
  [0x0f, 'request data on the aircraft near'],
  [0x10, 'write a value'],
  [0x17, 'subscribe to a system event'],
  [0x44, 'send an event with more values'],
]);
const CALL_MAP_EVENT = 0x04;
const CALL_SEND_EVENT = 0x05;
const CALL_ADD_TO_DEFINITION = 0x0c;
const CALL_REQUEST_NEAR = 0x0f;
const CALL_WRITE = 0x10;
const CALL_SEND_EVENT_EX = 0x44;

/**
 * What the link may send that changes something in the simulator: the events it may send, and the
 * variables it may write, each by its name as it goes over the wire. Both empty: nothing.
 */
export interface WireWrites {
  events: readonly string[];
  variables: readonly string[];
}

/** The user's own aircraft, as SimConnect numbers it. */
const USER_AIRCRAFT = 0;
/** The kinds of object the link asks about beside it, and how far away MSFS lets a program ask, in metres. */
const KIND_AIRCRAFT = 2;
const KIND_HELICOPTER = 3;
export const FARTHEST_REQUEST_M = 200_000;
/** The greatest value an event may carry: a circle in the parts `AP_HEADING_BUG_SET_EX1` counts in. Whole degrees are well inside it. */
const MOST_EVENT_VALUE = 16_384;
/** The greatest second value: MSFS has a handful of heading slots. */
const MOST_EVENT_INDEX = 8;
/** How an event is sent: to the aircraft's own handling of it, ahead of other programs. */
const GROUP_PRIORITY_HIGHEST = 1;
const EVENT_FLAG_GROUPID_IS_PRIORITY = 0x10;
/** No more definitions than this are followed for what they hold, and no more events given a number. A link makes a handful. */
const MAX_DEFINITIONS_FOLLOWED = 256;
const MAX_EVENTS_NAMED = 256;
/**
 * No more changes of what the link may send than this wait for a packet that needs them. Many, so that a
 * burst of profile changes with commands between them (a display that sends them by the hundred) does not
 * outrun the packets on their way here and have them refused; not without end, so that nothing grows without end.
 */
const MAX_ALLOWANCES_WAITING = 256;
/** What the link wrote before it changed what it may send has this long to come by. On one computer it takes a millisecond. */
export const WRITES_IN_FLIGHT_MS = 5000;

/** What the link may send under one aircraft profile, and when it said so. */
interface Allowance {
  events: ReadonlySet<string>;
  variables: ReadonlySet<string>;
  at: number;
}

/** The text in a field of fixed length: up to its first zero. */
function fieldText(packet: Buffer, at: number, length: number): string {
  const field = packet.subarray(at, at + length);
  const end = field.indexOf(0);
  return field.toString('latin1', 0, end < 0 ? field.length : end);
}

/**
 * Looks at each call that can change something in the simulator, and says what is wrong with it,
 * or null if it may go on. It follows what the package has set up on this connection (which event
 * each number stands for, which variables each data definition holds), because a call to send or
 * to write names only a number.
 */
export class WriteGuard {
  /**
   * What the link may send: the allowance in force first, then those the link has asked for since
   * that no packet has needed yet. The link says "from now on" the moment it takes up another
   * aircraft profile, and what it wrote a moment before is still on its way here. So a packet is
   * held against the allowance in force, and only if that one does not have it against the ones that
   * wait, in their order; the first that has it is in force from then on, and the ones before it are
   * gone for good. Nothing gets through that the link did not name, and nothing of an older profile
   * gets through once a packet of a newer one has been seen, or five seconds after the link changed.
   */
  private allowances: Allowance[] = [];
  private readonly now: () => number;
  /** The event that each number stands for on this connection. A number is given once. */
  private readonly mapped = new Map<number, string>();
  /** The names each data definition holds, in the order they were added. */
  private readonly definitions = new Map<number, string[]>();

  constructor(writes: WireWrites = { events: [], variables: [] }, now: () => number = () => performance.now()) {
    this.now = now;
    this.allow(writes);
  }

  /** Other events and variables for what the link writes from now on. What it wrote before this is judged as before. */
  allow(writes: WireWrites): void {
    this.allowances.push({ events: new Set(writes.events), variables: new Set(writes.variables), at: this.now() });
    // Too many that wait: the oldest go. What was written under them and has not come by yet is then refused.
    if (this.allowances.length > MAX_ALLOWANCES_WAITING) this.allowances.splice(0, this.allowances.length - MAX_ALLOWANCES_WAITING);
  }

  /** True if an allowance has this, the one in force or one that waits; the first that has it is in force from now on. */
  private allowed(has: (allowance: Allowance) => boolean): boolean {
    // An allowance that has waited long enough is in force without a packet's help: nothing older is still on its way.
    const now = this.now();
    while (this.allowances.length > 1 && now - (this.allowances[1]?.at ?? now) >= WRITES_IN_FLIGHT_MS) this.allowances.shift();
    const index = this.allowances.findIndex(has);
    if (index < 0) return false;
    if (index > 0) this.allowances.splice(0, index);
    return true;
  }

  /** What is wrong with this packet from the package, or null. `call` is its number; the packet is whole. */
  check(call: number, packet: Buffer): string | null {
    const body = packet.length - 16;
    const at = (index: number): number => packet.readUInt32LE(16 + index * 4);
    switch (call) {
      case CALL_ADD_TO_DEFINITION: {
        // Not a write. But what a definition holds decides later whether it may be written through.
        if (body < 260) return `a call to add to a data definition that is ${packet.length} bytes long`;
        const names = this.definitions.get(at(0)) ?? [];
        if (!this.definitions.has(at(0)) && this.definitions.size >= MAX_DEFINITIONS_FOLLOWED) return `more than ${MAX_DEFINITIONS_FOLLOWED} data definitions`;
        // A definition is never written through once it holds more than one name, so more need not be kept.
        if (names.length < 2) names.push(fieldText(packet, 20, 256));
        this.definitions.set(at(0), names);
        return null;
      }
      case CALL_REQUEST_NEAR: {
        // Not a write either. Held to what the link asks: other aircraft, within the distance that MSFS answers for.
        if (body !== 16) return `a call to request data on the objects near that is ${packet.length} bytes long`;
        if (at(3) !== KIND_AIRCRAFT && at(3) !== KIND_HELICOPTER) return `a request for data on objects of the kind ${at(3)}, which are no aircraft`;
        if (at(2) > FARTHEST_REQUEST_M) return `a request for data on objects within ${at(2)} metres, which is more than MSFS allows`;
        return null;
      }
      case CALL_MAP_EVENT: {
        if (body !== 260) return `a call to give an event a number that is ${packet.length} bytes long`;
        const name = fieldText(packet, 20, 256);
        if (!this.allowed((allowance) => allowance.events.has(name))) return `the event "${name.slice(0, 60)}", which is not the one the heading bug is set by`;
        // MSFS keeps the first event a number was given to. A number given twice would stand for one event here and another there.
        if (this.mapped.has(at(0))) return 'a number given to an event that was given to one before';
        if (this.mapped.size >= MAX_EVENTS_NAMED) return `more than ${MAX_EVENTS_NAMED} events given a number`;
        this.mapped.set(at(0), name);
        return null;
      }
      case CALL_SEND_EVENT: {
        if (body !== 20) return `a call to send an event that is ${packet.length} bytes long`;
        if (at(0) !== USER_AIRCRAFT) return 'an event for another aircraft than the user\u2019s';
        if (!this.named(at(1))) return 'an event that the link has not named';
        if (at(2) > MOST_EVENT_VALUE) return `an event with the value ${at(2)}, which is no heading`;
        if (at(3) !== GROUP_PRIORITY_HIGHEST || at(4) !== EVENT_FLAG_GROUPID_IS_PRIORITY) return 'an event sent in another way than the link sends one';
        return null;
      }
      case CALL_SEND_EVENT_EX: {
        if (body !== 36) return `a call to send an event that is ${packet.length} bytes long`;
        if (at(0) !== USER_AIRCRAFT) return 'an event for another aircraft than the user\u2019s';
        if (!this.named(at(1))) return 'an event that the link has not named';
        if (at(2) !== GROUP_PRIORITY_HIGHEST || at(3) !== EVENT_FLAG_GROUPID_IS_PRIORITY) return 'an event sent in another way than the link sends one';
        if (at(4) > MOST_EVENT_VALUE) return `an event with the value ${at(4)}, which is no heading`;
        if (at(5) > MOST_EVENT_INDEX) return `an event with the second value ${at(5)}, which is no heading slot`;
        if (at(6) !== 0 || at(7) !== 0 || at(8) !== 0) return 'an event with more than two values';
        return null;
      }
      case CALL_WRITE: {
        // One 8-byte number, for the user's aircraft, through a definition that holds one variable the link may write.
        if (body !== 28) return `a call to write a value that is ${packet.length} bytes long`;
        const names = this.definitions.get(at(0));
        const name = names?.length === 1 ? names[0] : undefined;
        if (name === undefined || !this.allowed((allowance) => allowance.variables.has(name))) return 'a value written to what is not the heading bug\u2019s variable';
        if (at(1) !== USER_AIRCRAFT) return 'a value written for another aircraft than the user\u2019s';
        if (at(2) !== 0 || at(3) !== 1 || at(4) !== 8) return 'a value written in another way than the link writes one';
        const value = packet.readDoubleLE(36);
        if (!(value >= 0 && value <= 360)) return `the value ${value}, which is no heading`;
        return null;
      }
      default:
        return null;
    }
  }

  /** True if this number stands for an event that the link may send, now or under an allowance that waits. */
  private named(event: number): boolean {
    const name = this.mapped.get(event);
    return name !== undefined && this.allowed((allowance) => allowance.events.has(name));
  }
}

/** What the simulator sends that this link has a use for, and the least each must be long (its 12 bytes at the front included). */
const KINDS_PASSED_ON: ReadonlyMap<number, number> = new Map([
  [1, 24], // an exception: three numbers
  [2, 308], // the answer to the opening: a name of 256 bytes and ten numbers
  [3, 12], // the goodbye
  [4, 24], // an event: three numbers
  [8, 40], // data: seven numbers, then the values
  [9, 40], // data of another aircraft: the same
]);
/** Sent by the simulator to say nothing. */
const KIND_NOTHING = 0;
/** Sent by the simulator when it closes. */
const KIND_GOODBYE = 3;

const FROM_SIMULATOR_AT_LEAST = 12;
export const FROM_SIMULATOR_AT_MOST = 65_536;
const FROM_PACKAGE_AT_LEAST = 16;
export const FROM_PACKAGE_AT_MOST = 4096;
/** Kinds of packet nobody asked for are named in the log this many times for each connection. */
const KINDS_LOGGED = 3;

/** Why a wire ended, when it was not closed from this side. */
export type WireEnd =
  /** The simulator ended the connection. `goodbye`: it had said that it was closing. */
  | { kind: 'closed'; goodbye: boolean }
  /** The connection broke. */
  | { kind: 'failed'; message: string }
  /** What arrived is not what SimConnect sends. */
  | { kind: 'not-simconnect'; what: string }
  /** The package tried to send what this link does not send. A fault in this program. */
  | { kind: 'refused'; what: string };

export interface Wire {
  /** Where the node-simconnect package is to connect: on this computer, never at the simulator. */
  readonly host: string;
  readonly port: number;
  /** How the simulator was reached, for the log. */
  readonly route: string;
  /** Why the wire ended, once it has. Stays null after close(). */
  readonly over: WireEnd | null;
  /** Let other events and variables through from now on, in place of those so far: the aircraft has another profile. */
  allow(writes: WireWrites): void;
  /** End both connections. Nothing is reported. */
  close(): void;
}

/** Where MSFS is. Null: on this computer. */
export type WireTarget = { host: string; port: number } | null;

export interface WireOptions extends ReachOptions {
  /** How long the simulator's end may take to accept the connection. */
  connectTimeoutMs?: number;
  /** How long the package may take to connect to this computer's end. */
  takeUpTimeoutMs?: number;
  /** Called once if the wire ends other than by close(). */
  onEnd?(why: WireEnd): void;
  /** What the link may send that changes something in the simulator. Left out: nothing. */
  writes?: WireWrites;
  log?(line: string): void;
  /** The system this program runs on (`process.platform`). The registry is read only on Windows. */
  platform?: string;
  /** The pipe MSFS listens on. Tests give a socket of their own. */
  pipe?: string;
  /** How the port is read from the registry. Tests give a stand-in. */
  registryPort?: () => Promise<number | null>;
  /**
   * Gives the attempt up from outside. While the simulator is still being
   * reached, the attempt is ended at once and the promise rejects; afterwards
   * it does what close() does.
   */
  signal?: AbortSignal;
}

export type OpenWire = (target: WireTarget, options?: WireOptions) => Promise<Wire>;

/**
 * Connect to the simulator and make the place where the package connects.
 * Rejects with WireUnreachable if the simulator is not there, if it could not
 * be reached within the time allowed (all of it together: the name, the pipe,
 * the port), or if the attempt was given up (`signal`).
 */
export const openWire: OpenWire = async (target, options = {}) => {
  const deadline = performance.now() + (options.connectTimeoutMs ?? 10_000);
  const left = (): number => Math.max(1, deadline - performance.now());
  if (options.signal?.aborted) throw givenUp();
  if (target !== null) {
    const address = await within(addressOf(target.host, options), left(), options.signal);
    const socket = await reach({ host: address, port: target.port }, left(), options);
    return relay(socket, `${target.host}:${target.port}`, options);
  }
  const local = await reachLocal(options, left);
  return relay(local.socket, local.route, options);
};

// ------------------------------------------------------ reaching the simulator

/**
 * MSFS on this computer: its pipe, or failing that the port it has written to
 * the registry. Those are the places the node-simconnect package looks; the
 * `SimConnect.cfg` files it reads first are left alone on purpose (the
 * address of a simulator elsewhere is given on the connection page).
 *
 * The port is tried whatever was wrong with the pipe. A pipe that is there but
 * will not be opened (MSFS started as administrator and this program not, for
 * one) says nothing about the port, which has no such rule.
 */
async function reachLocal(options: WireOptions, left: () => number): Promise<{ socket: Socket; route: string }> {
  let pipeFault: WireUnreachable;
  try {
    return { socket: await reach({ path: options.pipe ?? MSFS_PIPE }, left(), options), route: 'the SimConnect pipe' };
  } catch (error) {
    pipeFault = unreachable(error);
    if (pipeFault.code === GIVEN_UP) throw pipeFault;
  }
  const noPipe = pipeFault.code === 'ENOENT';
  let port: number | null = null;
  try {
    port = await within((options.registryPort ?? registryReader(options.platform ?? process.platform))(), left(), options.signal);
  } catch (error) {
    if (unreachable(error).code === GIVEN_UP) throw error;
  }
  if (port !== null) {
    try {
      return { socket: await reach({ host: '127.0.0.1', port }, left(), options), route: `port ${port} on this computer` };
    } catch (error) {
      const portFault = unreachable(error);
      // With no pipe at all, why the port did not answer is the reason to give. Otherwise the pipe's is.
      if (noPipe || portFault.code === GIVEN_UP) throw portFault;
    }
  }
  throw noPipe ? new WireUnreachable('no SimConnect pipe, and no port in the registry', 'ENOENT') : pipeFault;
}

/**
 * A reading that is made at most once in `everyMs`. In between, the last
 * answer stands.
 */
export function notTooOften<T>(read: () => Promise<T>, everyMs: number): () => Promise<T> {
  let at = Number.NEGATIVE_INFINITY;
  let last: Promise<T> | null = null;
  return () => {
    const now = performance.now();
    if (last === null || now - at >= everyMs) {
      at = now;
      last = read();
    }
    return last;
  };
}

/**
 * While MSFS is not running the link looks for it every few seconds, and each
 * look at the registry starts a program (reg.exe). Once in this long is
 * enough: a port that has just appeared is found that much later at worst.
 */
const REGISTRY_EVERY_MS = 15_000;
const registryReaders = new Map<string, () => Promise<number | null>>();

function registryReader(platform: string): () => Promise<number | null> {
  let reader = registryReaders.get(platform);
  if (!reader) {
    reader = notTooOften(() => registryPort(platform), REGISTRY_EVERY_MS);
    registryReaders.set(platform, reader);
  }
  return reader;
}

/** What `reg query` printed for the value, as a port number; null if it is not there or is not one. */
export function parseRegistryPort(output: string): number | null {
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s+SimConnect_Port_IPv4\s+(REG_[A-Z_]+)\s+(\S+)\s*$/i.exec(line);
    if (!match) continue;
    const type = (match[1] ?? '').toUpperCase();
    const text = match[2] ?? '';
    // reg prints a number value in hexadecimal and a text value as it is.
    const numeric = type === 'REG_DWORD' || type === 'REG_QWORD';
    if (numeric ? !/^0x[0-9a-f]{1,8}$/i.test(text) : !/^\d{1,5}$/.test(text)) return null;
    const port = Number.parseInt(text, numeric ? 16 : 10);
    return port >= 1 && port <= 65_535 ? port : null;
  }
  return null;
}

/**
 * Windows' own reg.exe by its full path, so that no other program of that
 * name, on the search path or in the folder this program was started in, is
 * run instead. `SystemRoot` is believed only if it is a full path itself.
 */
export function regExe(systemRoot: string | undefined): string {
  const root = systemRoot !== undefined && /^[A-Za-z]:[\\/]/.test(systemRoot) ? systemRoot : 'C:\\Windows';
  return path.win32.join(root, 'System32', 'reg.exe');
}

/** The port MSFS has written to the registry, if this is Windows and there is one. */
export function registryPort(platform: string, systemRoot: string | undefined = process.env['SystemRoot']): Promise<number | null> {
  if (platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(regExe(systemRoot), ['query', REGISTRY_KEY, '/v', REGISTRY_VALUE], { windowsHide: true, timeout: 3000, maxBuffer: 65_536 }, (error, stdout) => {
      resolve(error ? null : parseRegistryPort(String(stdout)));
    });
  });
}

// ------------------------------------------------------------------ packets

/**
 * Cuts a stream of bytes into the packets it is made of. Each packet starts
 * with its own length. A length outside the limits is the end: `fault` is
 * called and nothing more is taken. Memory is one packet at most, and every
 * byte is copied once, however the stream is cut into pieces.
 */
class Packets {
  private readonly least: number;
  private readonly most: number;
  private readonly packet: (whole: Buffer) => boolean;
  private readonly fault: (what: string) => void;
  private readonly head = Buffer.alloc(4);
  private headFilled = 0;
  private current: Buffer | null = null;
  private filled = 0;
  private stopped = false;

  constructor(least: number, most: number, packet: (whole: Buffer) => boolean, fault: (what: string) => void) {
    this.least = least;
    this.most = most;
    this.packet = packet;
    this.fault = fault;
  }

  take(chunk: Buffer): void {
    let at = 0;
    while (at < chunk.length && !this.stopped) {
      if (this.current === null) {
        const count = Math.min(4 - this.headFilled, chunk.length - at);
        chunk.copy(this.head, this.headFilled, at, at + count);
        this.headFilled += count;
        at += count;
        if (this.headFilled < 4) return;
        const size = this.head.readInt32LE(0);
        if (size < this.least || size > this.most) {
          this.stopped = true;
          this.fault(`a packet that gives its length as ${size} bytes`);
          return;
        }
        this.current = Buffer.alloc(size);
        this.head.copy(this.current, 0);
        this.filled = 4;
        this.headFilled = 0;
      }
      const count = Math.min(this.current.length - this.filled, chunk.length - at);
      chunk.copy(this.current, this.filled, at, at + count);
      this.filled += count;
      at += count;
      if (this.filled === this.current.length) {
        const whole = this.current;
        this.current = null;
        if (!this.packet(whole)) this.stopped = true;
      }
    }
  }
}

// -------------------------------------------------------------------- the relay

function relay(upstream: Socket, route: string, options: WireOptions): Promise<Wire> {
  return new Promise((resolve, reject) => {
    const log = (line: string): void => {
      try {
        options.log?.(line);
      } catch {
        // Logging must not become a fault of its own.
      }
    };
    let over: WireEnd | null = null;
    let closed = false;
    let handedOver = false;
    let client: Socket | null = null;
    let port = 0;
    /** The simulator has said that it is closing. */
    let goodbye = false;
    /** The simulator has ended its side of the connection. What goes wrong after that is the end, not a fault. */
    let ended = false;
    const signal = options.signal;
    const server = createServer();
    server.maxConnections = 1;

    const close = (): void => {
      if (closed) return;
      closed = true;
      clearTimeout(takeUp);
      signal?.removeEventListener('abort', onAbort);
      upstream.destroy();
      client?.destroy();
      if (server.listening) server.close();
    };
    /** The attempt is given up from outside: before the wire is handed over that is a failed attempt, afterwards a close. */
    const onAbort = (): void => {
      const pending = !handedOver;
      close();
      if (pending) reject(givenUp());
    };
    const end = (why: WireEnd): void => {
      if (closed) return;
      if (!handedOver) {
        // Ended before anybody had it: to the caller, the simulator was not there.
        close();
        reject(new WireUnreachable(why.kind === 'failed' ? why.message : 'the connection ended at once', null));
        return;
      }
      over = why;
      // Said first, then closed: whoever listens hears why before the package notices that its connection is gone.
      try {
        options.onEnd?.(why);
      } catch {
        // A listener's fault is not the wire's.
      }
      close();
    };
    const takeUp = setTimeout(() => end({ kind: 'failed', message: 'the connection made for the package was not taken up' }), options.takeUpTimeoutMs ?? 5000);
    takeUp.unref?.();

    upstream.on('end', () => {
      ended = true;
    });
    upstream.on('close', () => end({ kind: 'closed', goodbye }));
    upstream.on('error', (error) => end(ended ? { kind: 'closed', goodbye } : { kind: 'failed', message: error.message || 'the connection broke' }));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    // From the simulator to the package.
    const passedOver = new Set<number>();
    const toPackage = new Packets(
      FROM_SIMULATOR_AT_LEAST,
      FROM_SIMULATOR_AT_MOST,
      (packet) => {
        if (closed) return false;
        const kind = packet.readInt32LE(8);
        const least = KINDS_PASSED_ON.get(kind);
        if (least === undefined) {
          if (kind !== KIND_NOTHING && !passedOver.has(kind) && passedOver.size < KINDS_LOGGED) {
            passedOver.add(kind);
            log(`the simulator sent a packet of kind ${kind}, which this link did not ask for; passed over`);
          }
          return true;
        }
        if (packet.length < least) {
          end({ kind: 'not-simconnect', what: `a packet of kind ${kind} that is only ${packet.length} bytes long` });
          return false;
        }
        if (kind === KIND_GOODBYE) goodbye = true;
        // If the package is slow to read, the simulator is not read from until it has caught up.
        if (client !== null && !client.write(packet)) upstream.pause();
        return true;
      },
      (what) => end({ kind: 'not-simconnect', what }),
    );

    // From the package to the simulator.
    const guard = new WriteGuard(options.writes);
    const toSimulator = new Packets(
      FROM_PACKAGE_AT_LEAST,
      FROM_PACKAGE_AT_MOST,
      (packet) => {
        if (closed) return false;
        const marked = packet.readUInt32LE(8);
        const call = marked & 0x0fff_ffff;
        if (marked >>> 28 !== 0xf || !CALLS_ALLOWED.has(call)) {
          end({ kind: 'refused', what: `call 0x${call.toString(16)}, which this link does not make` });
          return false;
        }
        // A call that can change something in the simulator is read before it goes on.
        const wrong = guard.check(call, packet);
        if (wrong !== null) {
          end({ kind: 'refused', what: wrong });
          return false;
        }
        if (!upstream.write(packet)) client?.pause();
        return true;
      },
      (what) => end({ kind: 'refused', what }),
    );

    server.on('connection', (socket) => {
      if (client !== null || closed) {
        socket.destroy();
        return;
      }
      client = socket;
      clearTimeout(takeUp);
      // One connection is all there ever is: nothing else on this computer can come in after it.
      server.close();
      // Each packet goes on its way at once. Held back to be sent together with the next, frames would arrive in bunches.
      socket.setNoDelay(true);
      upstream.setNoDelay(true);
      socket.on('error', () => close());
      socket.on('close', () => close()); // the package let go: nothing to report
      socket.on('drain', () => upstream.resume());
      upstream.on('drain', () => socket.resume());
      socket.on('data', (chunk: Buffer) => toSimulator.take(chunk));
      // Only now is the simulator read from: until the package is there, nothing it sends is taken in.
      upstream.on('data', (chunk: Buffer) => toPackage.take(chunk));
    });
    server.on('error', (error) => end({ kind: 'failed', message: error.message }));
    server.listen(0, '127.0.0.1', () => {
      if (closed) {
        // Ended while the port was being opened: it is not left open behind.
        server.close();
        return;
      }
      port = (server.address() as AddressInfo).port;
      handedOver = true;
      resolve({
        host: '127.0.0.1',
        get port() {
          return port;
        },
        route,
        get over() {
          return over;
        },
        allow: (writes) => guard.allow(writes),
        close,
      });
    });
  });
}
