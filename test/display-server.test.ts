/**
 * The display server: who may connect, and that it serves files and accepts
 * displays over a real socket.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import type { AccessPolicy, DisplayServer } from '../src/host/display-server.ts';
import {
  checkDisplayAccess,
  checkHost,
  HostAllowList,
  isLoopbackAddress,
  limitedLog,
  startDisplayServer,
} from '../src/host/display-server.ts';
import type { WsConnection } from '../src/host/ws.ts';

const LOCAL: AccessPolicy = {
  port: 5173,
  lan: false,
  token: null,
  hostNames: new Set(['localhost', '127.0.0.1', '[::1]']),
};

const LAN: AccessPolicy = {
  port: 5173,
  lan: true,
  token: 'pairing-token-123',
  hostNames: new Set(['localhost', '127.0.0.1', '[::1]', '192.168.1.20', 'simpc', 'simpc.local']),
};

test('a display on this computer is accepted, with or without an Origin header', () => {
  assert.deepEqual(
    checkDisplayAccess(
      { url: '/ws', hostHeader: '127.0.0.1:5173', originHeader: 'http://127.0.0.1:5173', remoteAddress: '127.0.0.1' },
      LOCAL,
    ),
    { ok: true, local: true },
  );
  assert.deepEqual(
    checkDisplayAccess({ url: '/ws', hostHeader: 'localhost:5173', originHeader: undefined, remoteAddress: '::1' }, LOCAL),
    { ok: true, local: true },
  );
  assert.deepEqual(
    checkDisplayAccess(
      { url: '/ws', hostHeader: '[::1]:5173', originHeader: 'http://[::1]:5173', remoteAddress: '::ffff:127.0.0.1' },
      LOCAL,
    ),
    { ok: true, local: true },
  );
});

test('only the display socket path is accepted', () => {
  const decision = checkDisplayAccess(
    { url: '/other', hostHeader: '127.0.0.1:5173', originHeader: undefined, remoteAddress: '127.0.0.1' },
    LOCAL,
  );
  assert.deepEqual(decision, { ok: false, status: 404, reason: 'Not found' });
});

test('a Host header that does not name this computer is refused (DNS rebinding)', () => {
  for (const hostHeader of ['evil.example:5173', 'evil.example', '127.0.0.1:9999', '127.0.0.1', '', undefined]) {
    const decision = checkDisplayAccess(
      { url: '/ws', hostHeader, originHeader: hostHeader ? `http://${hostHeader}` : undefined, remoteAddress: '127.0.0.1' },
      LOCAL,
    );
    assert.equal(decision.ok, false, `host ${String(hostHeader)} must be refused`);
  }
  assert.equal(checkHost('127.0.0.1:5173', LOCAL), true);
  assert.equal(checkHost('LOCALHOST:5173', LOCAL), true);
  assert.equal(checkHost('192.168.1.20:5173', LOCAL), false, 'LAN names are not valid while network displays are off');
  assert.equal(checkHost('192.168.1.20:5173', LAN), true);
});

test('another web page in the browser cannot connect (Origin must match Host)', () => {
  const base = { url: '/ws', hostHeader: '127.0.0.1:5173', remoteAddress: '127.0.0.1' };
  for (const originHeader of [
    'http://evil.example',
    'https://127.0.0.1:5173', // wrong scheme
    'http://localhost:5173', // same machine, but not the page that was served for this Host
    'http://127.0.0.1:8080',
    'null',
    'not a url',
  ]) {
    const decision = checkDisplayAccess({ ...base, originHeader }, LOCAL);
    assert.deepEqual(decision, { ok: false, status: 403, reason: 'Origin not allowed' }, originHeader);
  }
});

test('a display on another device needs network displays on and the right token', () => {
  const remote = { hostHeader: '192.168.1.20:5173', originHeader: 'http://192.168.1.20:5173', remoteAddress: '192.168.1.77' };

  assert.equal(checkDisplayAccess({ ...remote, url: '/ws?token=pairing-token-123' }, LOCAL).ok, false);
  assert.deepEqual(checkDisplayAccess({ ...remote, url: '/ws?token=pairing-token-123' }, LAN), { ok: true, local: false });
  assert.deepEqual(checkDisplayAccess({ ...remote, url: '/ws' }, LAN), {
    ok: false,
    status: 403,
    reason: 'Pairing token missing or wrong',
  });
  assert.equal(checkDisplayAccess({ ...remote, url: '/ws?token=pairing-token-124' }, LAN).ok, false);
  assert.equal(checkDisplayAccess({ ...remote, url: '/ws?token=' }, LAN).ok, false);

  // A display on the host computer itself never needs the token, even in network mode.
  assert.deepEqual(
    checkDisplayAccess(
      { url: '/ws', hostHeader: '127.0.0.1:5173', originHeader: 'http://127.0.0.1:5173', remoteAddress: '127.0.0.1' },
      LAN,
    ),
    { ok: true, local: true },
  );
});

test('loopback addresses are recognised', () => {
  for (const address of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopbackAddress(address), true, address);
  for (const address of ['192.168.1.5', '10.0.0.1', '::ffff:192.168.1.5', 'fe80::1', '', undefined]) {
    assert.equal(isLoopbackAddress(address), false, String(address));
  }
});

// ------------------------------------------------------------- real server

let root = '';
let server: DisplayServer | null = null;
const displays: WsConnection[] = [];

async function startServer(): Promise<DisplayServer> {
  if (server) return server;
  root = await mkdtemp(path.join(tmpdir(), 'uns-xls-test-'));
  await writeFile(path.join(root, 'index.html'), '<!doctype html><title>display</title>');
  server = await startDisplayServer({
    root,
    onDisplay: (connection) => {
      displays.push(connection);
      connection.onMessage((text) => connection.send(`unit heard: ${text}`));
    },
  });
  return server;
}

after(async () => {
  await server?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

function get(port: number, pathName: string, hostHeader?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: '127.0.0.1', port, path: pathName, headers: hostHeader ? { Host: hostHeader } : {} },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
        // Node reports an answer that was cut off before its end as an error on the response, and
        // only to a listener. Without this one the request would neither end nor fail.
        response.on('error', reject);
      },
    );
    request.on('error', reject);
    // And an answer that never comes, or stops half-way with the connection left open, must not hold the run up for good.
    request.setTimeout(5000, () => request.destroy(new Error(`no answer to GET ${pathName} within 5 s`)));
    request.end();
  });
}

test('the server serves the display page and refuses paths outside its folder', async () => {
  const { port, localUrl, lanUrls } = await startServer();
  assert.equal(localUrl, `http://127.0.0.1:${port}/`);
  assert.deepEqual(lanUrls, []);

  const page = await get(port, '/');
  assert.equal(page.status, 200);
  assert.match(page.body, /<title>display<\/title>/);

  assert.equal((await get(port, '/missing.js')).status, 404);
  assert.notEqual((await get(port, '/%2e%2e/%2e%2e/etc/hosts')).status, 200);
  assert.equal((await get(port, '/', 'evil.example')).status, 403);
});

test('a display connects over a real socket and talks to the unit', async () => {
  const { port } = await startServer();
  const client = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise<void>((resolve, reject) => {
    client.addEventListener('open', () => resolve());
    client.addEventListener('error', () => reject(new Error('could not connect')));
  });
  const reply = new Promise<string>((resolve) => {
    client.addEventListener('message', (event) => resolve(String(event.data)), { once: true });
  });
  client.send('{"type":"hello","protocol":2}');
  assert.equal(await reply, 'unit heard: {"type":"hello","protocol":2}');
  assert.equal(displays.length, 1);
  client.close();
});

test('a handshake from a foreign origin is refused before any WebSocket is opened', async () => {
  const { port } = await startServer();
  const before = displays.length;
  const socket = connect(port, '127.0.0.1');
  await new Promise<void>((resolve) => socket.once('connect', resolve));
  socket.write(
    `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://evil.example\r\nUpgrade: websocket\r\n` +
      'Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
  );
  const chunks: Buffer[] = [];
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  await new Promise<void>((resolve) => socket.once('close', () => resolve()));
  assert.match(Buffer.concat(chunks).toString(), /^HTTP\/1\.1 403 /);
  assert.equal(displays.length, before);
});

test('network displays cannot be switched on without a pairing token', async () => {
  await assert.rejects(startDisplayServer({ root: tmpdir(), lan: true, onDisplay: () => {} }), /pairing token/);
});

// ------------------------------------------------- limits and a clean stop
//
// From an independent review on 2026-12-25.

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Send a WebSocket handshake by hand. Resolves with the status line and the socket, which stays open on 101. */
function handshake(port: number, headers: string[] = [], options: { staysOpen?: boolean } = {}): Promise<{ status: number; socket: ReturnType<typeof connect> }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: options.staysOpen ?? false });
    socket.on('error', () => {});
    let text = '';
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString('latin1');
      const status = /^HTTP\/1\.1 (\d{3}) /.exec(text);
      if (status && text.includes('\r\n\r\n')) resolve({ status: Number(status[1]), socket });
    });
    socket.on('close', () => reject(new Error(`closed before an answer: ${JSON.stringify(text)}`)));
    socket.once('connect', () => {
      socket.write(
        [
          'GET /ws HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          ...headers,
          '',
          '',
        ].join('\r\n'),
      );
    });
  });
}

async function ownServer(options: { maxDisplays?: number; log?: (message: string) => void } = {}): Promise<{ server: DisplayServer; attached: WsConnection[] }> {
  const attached: WsConnection[] = [];
  const started = await startDisplayServer({
    root: await startServer().then(() => root),
    ...options,
    onDisplay: (connection) => {
      attached.push(connection);
    },
  });
  return { server: started, attached };
}

test('closing the server does not wait for a display that will not go', async () => {
  const { server: own, attached } = await ownServer();
  // One display that ignores the close and keeps its end of the connection open,
  // and one that was killed: it hung up without a closing handshake.
  const stubborn = await handshake(own.port, [], { staysOpen: true });
  const killed = await handshake(own.port);
  assert.equal(stubborn.status, 101);
  assert.equal(killed.status, 101);
  killed.socket.end();
  await pause(50);
  assert.equal(attached.length, 2);

  const started = Date.now();
  await own.close();
  const took = Date.now() - started;
  assert.ok(took < 1500, `closing took ${took} ms`);
  await own.close(); // asking twice is harmless
  stubborn.socket.destroy();
});

test('no more than the allowed number of displays can be attached', async () => {
  const lines: string[] = [];
  const { server: own, attached } = await ownServer({ maxDisplays: 2, log: (message) => lines.push(message) });
  try {
    const first = await handshake(own.port);
    const second = await handshake(own.port);
    const third = await handshake(own.port);
    assert.deepEqual([first.status, second.status, third.status], [101, 101, 503]);
    assert.equal(attached.length, 2);
    assert.ok(lines.some((line) => line.includes('2 displays are connected already')));

    first.socket.destroy(); // one leaves, so there is room again
    await pause(100);
    assert.equal((await handshake(own.port)).status, 101);
  } finally {
    await own.close();
  }
});

test('refused connections cannot fill the log', async () => {
  const lines: string[] = [];
  const { server: own } = await ownServer({ log: (message) => lines.push(message) });
  try {
    for (let i = 0; i < 40; i++) {
      assert.equal((await handshake(own.port, ['Origin: http://evil.example'])).status, 403);
    }
    assert.equal(lines.length, 5, 'the first five are logged, the rest counted');
  } finally {
    await own.close();
  }
});

test('the log limiter reports how many lines it held back', () => {
  let now = 0;
  const lines: string[] = [];
  const log = limitedLog((message) => lines.push(message), () => now);
  for (let i = 1; i <= 12; i++) log(`refused ${i}`);
  assert.deepEqual(lines, ['refused 1', 'refused 2', 'refused 3', 'refused 4', 'refused 5']);
  now += 10_000;
  log('refused 13');
  assert.deepEqual(lines.slice(5), ['7 more refused in the 10 seconds before this', 'refused 13']);
});

test('an address the computer has only just been given is recognised, without reading the list on every request', () => {
  let now = 0;
  let reads = 0;
  let addresses = ['localhost', '192.168.1.20', 'SimPC.local'];
  const names = new HostAllowList(
    () => {
      reads += 1;
      return addresses;
    },
    () => now,
  );
  assert.equal(names.has('192.168.1.20'), true);
  assert.equal(names.has('simpc.local'), true, 'names are compared in lower case');
  assert.equal(names.has('10.0.0.9'), false);

  addresses = ['localhost', '10.0.0.9']; // the computer moved to another network
  for (let i = 0; i < 100; i++) names.has('10.0.0.9'); // a burst of requests within the same second
  assert.equal(reads, 1, 'the list is not read again within a second');
  now += 1000;
  assert.equal(names.has('10.0.0.9'), true);
  assert.equal(reads, 2);
  assert.equal(names.has('192.168.1.20'), false, 'the old address is no longer this computer');

  const policy: AccessPolicy = { port: 5174, lan: true, token: 'pairing-token-123', hostNames: names };
  assert.equal(checkHost('10.0.0.9:5174', policy), true);
});

const nodeVersion = process.versions.node.split('.').map(Number);
const hasUpgradeChoice = (nodeVersion[0] ?? 0) > 24 || ((nodeVersion[0] ?? 0) === 24 && (nodeVersion[1] ?? 0) >= 9);

test('a page request that carries some other Upgrade header is still a page request', { skip: !hasUpgradeChoice }, async () => {
  const { port } = await startServer();
  const answer = await new Promise<string>((resolve) => {
    const socket = connect(port, '127.0.0.1');
    let text = '';
    socket.on('data', (chunk: Buffer) => (text += chunk.toString('latin1')));
    socket.on('close', () => resolve(text));
    socket.once('connect', () => socket.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade, close\r\nUpgrade: h2c\r\n\r\n`));
  });
  assert.match(answer, /^HTTP\/1\.1 200 /);
  assert.match(answer, /<title>display<\/title>/);
});

