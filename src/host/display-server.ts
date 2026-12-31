/**
 * The display server: one HTTP port that serves the display's web files and
 * accepts display connections on a WebSocket at /ws.
 *
 * Who may connect matters, because a display can press the unit's keys (and,
 * once guidance exists, that steers an aircraft):
 *
 *   - By default the server listens on this computer only (127.0.0.1).
 *   - With `lan` on it listens on the network too, and a display on another
 *     device must present the pairing token (it is part of the address shown
 *     to the user, as ?token=...). Displays on this computer never need it.
 *   - The Host header must name this computer. That stops DNS rebinding, where
 *     a web page makes its own domain point at 127.0.0.1.
 *   - A browser's Origin header must match the Host header. That stops any
 *     other web page open in the user's browser from connecting to the unit.
 *
 * Whoever does connect is still not trusted to behave: the number of displays
 * is limited, a refused connection costs one short answer and at most a few
 * log lines, and closing the server never waits on a display that will not go.
 */

import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import type { Duplex } from 'node:stream';

import { serveStatic } from './static-server.ts';
import type { WsConnection } from './ws.ts';
import { acceptWebSocket, CLOSE_GOING_AWAY, isWebSocketRequest, rejectUpgrade } from './ws.ts';

export const DISPLAY_SOCKET_PATH = '/ws';

const HEARTBEAT_MS = 20_000;
/** A display that has been silent this long (no message, no pong) is dropped. */
const SILENCE_LIMIT_MS = 65_000;
/** More displays than anyone has screens for; a bound on what connections can cost. */
export const MAX_DISPLAYS = 32;
/** Displays get this long to finish the closing handshake when the server stops. */
const CLOSE_GRACE_MS = 300;
/** When a name is not recognised the computer's addresses are read again, but not more often than this. */
const HOST_REFRESH_MS = 1000;
/** Refused connections are logged, up to this many in each period. */
const REFUSALS_LOGGED = 5;
const REFUSAL_LOG_PERIOD_MS = 10_000;

export interface DisplayInfo {
  remoteAddress: string;
  /** True when the display runs on this computer. */
  local: boolean;
}

export interface DisplayServerOptions {
  /** Folder with the display's web files. */
  root: string;
  /** Port to listen on; 0 picks a free one. */
  port?: number;
  /** Also accept displays on other devices on the network (they need the token). */
  lan?: boolean;
  /** Pairing token for displays on other devices. Required when `lan` is true. */
  token?: string;
  /** Most displays attached at once (default MAX_DISPLAYS). */
  maxDisplays?: number;
  onDisplay(connection: WsConnection, info: DisplayInfo): void;
  log?(message: string): void;
}

export interface DisplayServer {
  readonly port: number;
  /** Address for a display on this computer. */
  readonly localUrl: string;
  /** Addresses (with the token) for displays on other devices, as they are now; empty unless `lan` is on. */
  readonly lanUrls: string[];
  close(): Promise<void>;
}

// ------------------------------------------------------------ access policy

export interface AccessPolicy {
  port: number;
  lan: boolean;
  token: string | null;
  /** Lower-case host names and addresses that mean "this computer". */
  hostNames: { has(name: string): boolean };
}

export interface AccessRequest {
  hostHeader: string | undefined;
  originHeader: string | undefined;
  remoteAddress: string | undefined;
  /** Path and query of the request, e.g. "/ws?token=abc". */
  url: string;
}

export type AccessDecision = { ok: true; local: boolean } | { ok: false; status: number; reason: string };

const LOOPBACK_NAMES = ['localhost', '127.0.0.1', '[::1]'];

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const plain = address.startsWith('::ffff:') ? address.slice(7) : address;
  return plain === '::1' || plain.startsWith('127.');
}

/** The names by which other devices may reach this computer. */
export function lanHostNames(): string[] {
  const names = new Set<string>();
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) names.add(entry.address);
    }
  }
  const host = hostname().toLowerCase();
  if (host) {
    names.add(host);
    names.add(host.endsWith('.local') ? host.slice(0, -6) : `${host}.local`);
  }
  return [...names];
}

/**
 * The names this computer answers to. A computer's address changes (another
 * network, a new lease), so a name that is not recognised makes the list be
 * read again, at most once a second, before the answer is no.
 */
export class HostAllowList {
  private readonly source: () => string[];
  private readonly clock: () => number;
  private names: Set<string>;
  private readAt: number;

  constructor(source: () => string[], clock: () => number = () => performance.now()) {
    this.source = source;
    this.clock = clock;
    this.names = new Set(source().map((name) => name.toLowerCase()));
    this.readAt = clock();
  }

  has(name: string): boolean {
    if (this.names.has(name)) return true;
    const now = this.clock();
    if (now - this.readAt < HOST_REFRESH_MS) return false;
    this.readAt = now;
    this.names = new Set(this.source().map((entry) => entry.toLowerCase()));
    return this.names.has(name);
  }
}

function splitHost(header: string): { name: string; port: number | null } | null {
  const match = /^(\[[0-9a-fA-F:]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(header.trim());
  if (!match || match[1] === undefined) return null;
  return { name: match[1].toLowerCase(), port: match[2] === undefined ? null : Number(match[2]) };
}

function sameToken(given: string | null, expected: string): boolean {
  if (given === null) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Does the Host header name this computer on the right port? */
export function checkHost(hostHeader: string | undefined, policy: AccessPolicy): boolean {
  if (!hostHeader) return false;
  const host = splitHost(hostHeader);
  if (!host) return false;
  if (host.port !== null && host.port !== policy.port) return false;
  if (host.port === null && policy.port !== 80) return false;
  return policy.hostNames.has(host.name);
}

/** Decide whether a display connection is allowed. Pure, so the rules can be tested exhaustively. */
export function checkDisplayAccess(request: AccessRequest, policy: AccessPolicy): AccessDecision {
  let url: URL;
  try {
    url = new URL(request.url, 'http://localhost');
  } catch {
    return { ok: false, status: 400, reason: 'Bad request' };
  }
  if (url.pathname !== DISPLAY_SOCKET_PATH) return { ok: false, status: 404, reason: 'Not found' };

  if (!checkHost(request.hostHeader, policy)) return { ok: false, status: 403, reason: 'Host not allowed' };

  if (request.originHeader !== undefined) {
    let origin: URL;
    try {
      origin = new URL(request.originHeader);
    } catch {
      return { ok: false, status: 403, reason: 'Origin not allowed' };
    }
    if (origin.protocol !== 'http:' || origin.host.toLowerCase() !== request.hostHeader?.trim().toLowerCase()) {
      return { ok: false, status: 403, reason: 'Origin not allowed' };
    }
  }

  const local = isLoopbackAddress(request.remoteAddress);
  if (local) return { ok: true, local: true };

  if (!policy.lan || policy.token === null) return { ok: false, status: 403, reason: 'Network displays are off' };
  if (!sameToken(url.searchParams.get('token'), policy.token)) {
    return { ok: false, status: 403, reason: 'Pairing token missing or wrong' };
  }
  return { ok: true, local: false };
}

/** Log the first few of a kind in each period and count the rest, so that refusals cannot fill the log. */
export function limitedLog(log: (message: string) => void, clock: () => number = () => performance.now()): (message: string) => void {
  let periodStart = Number.NEGATIVE_INFINITY;
  let logged = 0;
  let held = 0;
  return (message) => {
    const now = clock();
    if (now - periodStart >= REFUSAL_LOG_PERIOD_MS) {
      if (held > 0) log(`${held} more refused in the ${Math.round(REFUSAL_LOG_PERIOD_MS / 1000)} seconds before this`);
      periodStart = now;
      logged = 0;
      held = 0;
    }
    if (logged < REFUSALS_LOGGED) {
      logged += 1;
      log(message);
    } else {
      held += 1;
    }
  };
}

// -------------------------------------------------------------------- server

export async function startDisplayServer(options: DisplayServerOptions): Promise<DisplayServer> {
  const lan = options.lan ?? false;
  if (lan && !options.token) throw new Error('A pairing token is required when network displays are on');
  const log = options.log ?? (() => {});
  const logRefusal = limitedLog(log);
  const maxDisplays = options.maxDisplays ?? MAX_DISPLAYS;
  const connections = new Set<WsConnection>();

  const hostNames = lan ? new HostAllowList(() => [...LOOPBACK_NAMES, ...lanHostNames()]) : new Set(LOOPBACK_NAMES);
  let policy: AccessPolicy = { port: 0, lan, token: options.token ?? null, hostNames };

  const server: Server = createServer(
    {
      // Only a WebSocket handshake is an upgrade. Any other Upgrade header (h2c, say) is an ordinary request.
      shouldUpgradeCallback: (request) => String(request.headers.upgrade ?? '').toLowerCase() === 'websocket',
    },
    (request, response) => {
      if (!checkHost(request.headers.host, policy)) {
        response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Host not allowed');
        return;
      }
      serveStatic(options.root, request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    },
  );

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    // From here on nobody else listens for errors on this socket, and an unheard error would stop the host.
    socket.on('error', () => {});
    const remoteAddress = request.socket.remoteAddress;
    const decision = checkDisplayAccess(
      {
        hostHeader: request.headers.host,
        originHeader: request.headers.origin,
        remoteAddress,
        url: request.url ?? '/',
      },
      policy,
    );
    if (!decision.ok) {
      logRefusal(`display refused from ${remoteAddress ?? 'unknown'}: ${decision.reason}`);
      rejectUpgrade(socket, decision.status, decision.reason);
      return;
    }
    if (!isWebSocketRequest(request)) {
      rejectUpgrade(socket, 400, 'Not a WebSocket request');
      return;
    }
    if (connections.size >= maxDisplays) {
      logRefusal(`display refused from ${remoteAddress ?? 'unknown'}: ${connections.size} displays are connected already`);
      rejectUpgrade(socket, 503, 'Too many displays');
      return;
    }
    const connection = acceptWebSocket(request, socket, head, {
      onError: (error) => log(`a display connection was closed after a fault: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`),
    });
    connections.add(connection);
    connection.onClose(() => connections.delete(connection));
    options.onDisplay(connection, { remoteAddress: remoteAddress ?? 'unknown', local: decision.local });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, lan ? '0.0.0.0' : '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const { port } = server.address() as AddressInfo;
  policy = { ...policy, port };

  // The clock here is one that does not jump when the computer wakes from sleep,
  // so a night's sleep does not look like a night's silence from every display.
  const heartbeat = setInterval(() => {
    const now = performance.now();
    for (const connection of connections) {
      if (now - connection.lastSeen > SILENCE_LIMIT_MS) connection.terminate();
      else connection.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  const token = options.token ?? '';
  let closing: Promise<void> | null = null;

  return {
    port,
    localUrl: `http://127.0.0.1:${port}/`,
    get lanUrls(): string[] {
      if (!lan) return [];
      return lanHostNames()
        .filter((name) => /^\d+\.\d+\.\d+\.\d+$/.test(name))
        .map((address) => `http://${address}:${port}/?token=${encodeURIComponent(token)}`);
    },
    close: () => {
      closing ??= new Promise<void>((resolve) => {
        clearInterval(heartbeat);
        for (const connection of connections) connection.close(CLOSE_GOING_AWAY, 'unit shutting down');
        // Displays that have not gone after a moment are cut off: stopping must never wait on a display.
        const cut = setTimeout(() => {
          for (const connection of [...connections]) connection.terminate();
        }, CLOSE_GRACE_MS);
        server.close(() => {
          clearTimeout(cut);
          resolve();
        });
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
