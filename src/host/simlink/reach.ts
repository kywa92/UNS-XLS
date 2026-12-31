/**
 * Making a connection to the computer of a simulator, for the links that hold
 * a connection of their own: msfs-wire.ts and fsuipc-bridge.ts. A name is
 * looked up, an address or a pipe is connected to, and every step has a time
 * limit and can be given up from outside.
 */

import { lookup as lookUpName } from 'node:dns';
import type { Socket } from 'node:net';
import { connect, isIP } from 'node:net';

export interface ReachOptions {
  /** How a connection is begun (`net.connect`). Tests give one that never completes. */
  connect?: (where: { host: string; port: number } | { path: string }) => Socket;
  /** How a name is turned into an address. Tests give a stand-in. */
  lookup?: (name: string) => Promise<string>;
  /** Gives the attempt up from outside. */
  signal?: AbortSignal;
}

/** The simulator could not be reached at all. */
export class WireUnreachable extends Error {
  readonly code: string | null;

  constructor(message: string, code: string | null) {
    super(message);
    this.name = 'WireUnreachable';
    this.code = code;
  }
}

/** The code of an attempt that was given up from outside. */
export const GIVEN_UP = 'ABORT_ERR';

export function givenUp(): WireUnreachable {
  return new WireUnreachable('the attempt was given up', GIVEN_UP);
}

/** Whatever went wrong on the way to the simulator, as one kind of error with the system's word for it. */
export function unreachable(error: unknown): WireUnreachable {
  if (error instanceof WireUnreachable) return error;
  // An attempt at several addresses fails with one error that holds the others, and has no words of its own.
  const known = error as { message?: unknown; code?: unknown; errors?: unknown };
  const first = Array.isArray(known.errors) ? (known.errors[0] as { message?: unknown; code?: unknown } | undefined) : undefined;
  const code = typeof known.code === 'string' ? known.code : typeof first?.code === 'string' ? first.code : null;
  const words = [known.message, first?.message, code].find((text): text is string => typeof text === 'string' && text !== '');
  return new WireUnreachable(words ?? 'the connection could not be made', code);
}

/** The outcome of some work, unless it takes longer than allowed or the attempt is given up first. */
export function within<T>(work: Promise<T>, ms: number, signal: AbortSignal | undefined): Promise<T> {
  return new Promise((resolve, reject) => {
    const done = (settle: () => void): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      settle();
    };
    const onAbort = (): void => done(() => reject(givenUp()));
    const timer = setTimeout(() => done(() => reject(new WireUnreachable('no answer', 'ETIMEDOUT'))), ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => done(() => resolve(value)),
      (error: unknown) => done(() => reject(unreachable(error))),
    );
  });
}

/** Lookups that have not come back yet, one for each name. */
const lookingUp = new Map<string, Promise<string>>();

/**
 * The address for what the user typed. An address is itself. A name is looked
 * up, for an IPv4 address (the connection page takes no other kind, and
 * SimConnect's network entry is IPv4). A lookup cannot be called off once it
 * has started, and it holds a thread until the system answers; so while one
 * is out for a name, whoever else wants that name waits for the same one.
 */
export function addressOf(host: string, options: ReachOptions): Promise<string> {
  if (isIP(host) !== 0) return Promise.resolve(host);
  const out = lookingUp.get(host);
  if (out) return out;
  const lookup = (options.lookup ?? lookUpIPv4)(host);
  lookingUp.set(host, lookup);
  const back = (): void => {
    if (lookingUp.get(host) === lookup) lookingUp.delete(host);
  };
  lookup.then(back, back);
  return lookup;
}

function lookUpIPv4(host: string): Promise<string> {
  return new Promise((resolve, reject) => {
    lookUpName(host, { family: 4 }, (error, address) => {
      if (error) reject(error);
      else resolve(address);
    });
  });
}

export function reach(where: { host: string; port: number } | { path: string }, timeoutMs: number, options: ReachOptions): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const signal = options.signal;
    let settled = false;
    let socket: Socket | null = null;
    const finish = (error: WireUnreachable | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error === null && socket !== null) {
        resolve(socket);
      } else {
        // An attempt that is given up is ended here and now: none is left waiting for the system to give up on it.
        // Should the connection come through all the same, nobody wants it any more.
        const unwanted = socket;
        unwanted?.destroy();
        unwanted?.on('connect', () => unwanted.destroy());
        reject(error ?? new WireUnreachable('no connection', null));
      }
    };
    const onAbort = (): void => finish(givenUp());
    const timer = setTimeout(() => finish(new WireUnreachable('no answer', 'ETIMEDOUT')), timeoutMs);
    if (signal?.aborted) {
      finish(givenUp());
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      socket = (options.connect ?? connect)(where);
    } catch (error) {
      // An address that cannot be one at all, such as a port out of range.
      finish(unreachable(error));
      return;
    }
    // Stays for the life of the socket: an error nobody listens for would stop the program.
    socket.on('error', (error) => finish(unreachable(error)));
    socket.once('connect', () => finish(null));
  });
}
