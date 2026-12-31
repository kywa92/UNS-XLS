/**
 * The WebSocket endpoint in src/host/ws.ts, tested two ways: with Node's own
 * WebSocket client (a real, independent implementation of the protocol), and
 * with hand-built frames over a raw socket for the cases a well-behaved client
 * never produces.
 */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import { after, test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import type { WsConnection } from '../src/host/ws.ts';
import {
  acceptKey,
  acceptWebSocket,
  isWebSocketRequest,
  MAX_BACKLOG_BYTES,
  MAX_CLIENT_MESSAGE_BYTES,
  MAX_FRAGMENTS,
  rejectUpgrade,
} from '../src/host/ws.ts';

interface EchoServer {
  port: number;
  server: Server;
  /** Everything the server received, in order. */
  received: string[];
  closes: number;
  /** The server's end of each connection, in the order they were made. */
  connections: WsConnection[];
  sockets: Duplex[];
  /** What listeners threw, as reported by the endpoint. */
  errors: unknown[];
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What nobody holds any more counts as memory in use until it is collected, and on a busy computer that can be a while. Once is not always enough. */
setFlagsFromString('--expose-gc');
const collectGarbage = runInNewContext('gc') as () => void;

async function waitFor(condition: () => boolean, what: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(10);
  }
}

function within<T>(promise: Promise<T>, what: string, timeoutMs = 4000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

const servers: Server[] = [];
after(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

/**
 * A server that echoes what it is sent, except: "big" is answered with a
 * 70,000-character message, "refuse me" closes the connection with code 1002
 * (as the unit does to a display it will not accept), and "boom" makes the
 * listener throw.
 */
async function startEcho(options: { closeTimeoutMs?: number } = {}): Promise<EchoServer> {
  const state: EchoServer = { port: 0, server: createServer(), received: [], closes: 0, connections: [], sockets: [], errors: [] };
  state.server.on('upgrade', (request, socket, head) => {
    if (!isWebSocketRequest(request)) {
      rejectUpgrade(socket, 400, 'Not a WebSocket request');
      return;
    }
    const connection: WsConnection = acceptWebSocket(request, socket, head, {
      ...(options.closeTimeoutMs === undefined ? {} : { closeTimeoutMs: options.closeTimeoutMs }),
      onError: (error) => state.errors.push(error),
    });
    state.connections.push(connection);
    state.sockets.push(socket);
    connection.onMessage((text) => {
      state.received.push(text);
      if (text === 'boom') throw new Error('a listener went wrong');
      if (text === 'refuse me') {
        connection.close(1002, 'refused');
        return;
      }
      connection.send(text === 'big' ? 'x'.repeat(70_000) : `echo:${text}`);
    });
    connection.onClose(() => {
      state.closes += 1;
    });
  });
  await new Promise<void>((resolve) => state.server.listen(0, '127.0.0.1', resolve));
  state.port = (state.server.address() as AddressInfo).port;
  servers.push(state.server);
  return state;
}

function openClient(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    client.addEventListener('open', () => resolve(client));
    client.addEventListener('error', () => reject(new Error('client could not connect')));
  });
}

function nextMessage(client: WebSocket): Promise<string> {
  return new Promise((resolve) => {
    client.addEventListener('message', (event) => resolve(String(event.data)), { once: true });
  });
}

function nextClose(client: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    client.addEventListener('close', (event) => resolve({ code: event.code, reason: event.reason }), { once: true });
  });
}

// ------------------------------------------------------------ raw-socket side

/** A masked frame as a client must send it (or unmasked, to test the refusal). */
function clientFrame(opcode: number, payload: Buffer, options: { fin?: boolean; mask?: boolean } = {}): Buffer {
  const fin = options.fin ?? true;
  const mask = options.mask ?? true;
  const header: number[] = [(fin ? 0x80 : 0) | opcode];
  if (payload.length < 126) header.push((mask ? 0x80 : 0) | payload.length);
  else header.push((mask ? 0x80 : 0) | 126, payload.length >> 8, payload.length & 0xff);
  if (!mask) return Buffer.concat([Buffer.from(header), payload]);
  const key = randomBytes(4);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] = (masked[i] ?? 0) ^ (key[i & 3] ?? 0);
  return Buffer.concat([Buffer.from(header), key, masked]);
}

interface RawClient {
  socket: Socket;
  /** The next frame the server sends: opcode and payload. */
  frame(): Promise<{ opcode: number; payload: Buffer }>;
}

/**
 * Do the opening handshake by hand and return the bare socket. `withHandshake`
 * is sent in the same write as the handshake, as an impatient client might.
 */
async function rawClient(port: number, withHandshake: Buffer = Buffer.alloc(0), options: { staysOpen?: boolean } = {}): Promise<RawClient> {
  // staysOpen: this client does not hang up when the server does, as a stubborn or broken one would not.
  const socket = connect({ port, host: '127.0.0.1', allowHalfOpen: options.staysOpen ?? false });
  socket.on('error', () => {}); // being cut off by the server is an expected outcome in these tests
  await new Promise<void>((resolve) => socket.once('connect', resolve));
  const key = randomBytes(16).toString('base64');
  socket.write(
    Buffer.concat([
      Buffer.from(
        `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      ),
      withHandshake,
    ]),
  );

  let buffer = Buffer.alloc(0);
  let wake: (() => void) | null = null;
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    wake?.();
  });
  socket.on('close', () => wake?.());
  const more = (): Promise<void> =>
    new Promise((resolve) => {
      wake = () => {
        wake = null;
        resolve();
      };
    });

  // Read the HTTP response headers.
  while (!buffer.includes('\r\n\r\n')) await more();
  const headerEnd = buffer.indexOf('\r\n\r\n');
  const head = buffer.subarray(0, headerEnd).toString('latin1');
  assert.match(head, /^HTTP\/1\.1 101 /);
  assert.ok(head.includes(`Sec-WebSocket-Accept: ${acceptKey(key)}`), 'accept key must match the request key');
  buffer = buffer.subarray(headerEnd + 4);

  return {
    socket,
    async frame() {
      for (;;) {
        if (buffer.length >= 2) {
          const opcode = (buffer[0] ?? 0) & 0x0f;
          let length = (buffer[1] ?? 0) & 0x7f;
          let offset = 2;
          if (length === 126 && buffer.length >= 4) {
            length = buffer.readUInt16BE(2);
            offset = 4;
          }
          if (buffer.length >= offset + length) {
            const payload = Buffer.from(buffer.subarray(offset, offset + length));
            buffer = buffer.subarray(offset + length);
            return { opcode, payload };
          }
        }
        if (socket.destroyed) throw new Error('socket closed before a frame arrived');
        await more();
      }
    },
  };
}

const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

// --------------------------------------------------------------------- tests

test('the accept key matches the worked example in RFC 6455', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('a real client exchanges short, medium and long messages', async () => {
  const echo = await startEcho();
  const client = await openClient(echo.port);

  client.send('hello');
  assert.equal(await nextMessage(client), 'echo:hello');

  const medium = 'm'.repeat(300); // needs the 16-bit length form in both directions
  client.send(medium);
  assert.equal(await nextMessage(client), `echo:${medium}`);

  client.send('Ünïcödé ✈ → 10°'); // multi-byte UTF-8 survives the round trip
  assert.equal(await nextMessage(client), 'echo:Ünïcödé ✈ → 10°');

  client.send('big'); // the server's reply needs the 64-bit length form
  const big = await nextMessage(client);
  assert.equal(big.length, 70_000);

  const closed = nextClose(client);
  client.close(1000, 'done');
  assert.equal((await closed).code, 1000);
  assert.deepEqual(echo.received.slice(0, 2), ['hello', medium]);
});

test('the server tells its listeners when a client goes away', async () => {
  const echo = await startEcho();
  const client = await openClient(echo.port);
  const closed = nextClose(client);
  client.close();
  await closed;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(echo.closes, 1);
});

test('a message over the size limit closes the connection with code 1009', async () => {
  const echo = await startEcho();
  const client = await openClient(echo.port);
  const closed = nextClose(client);
  client.send('z'.repeat(MAX_CLIENT_MESSAGE_BYTES + 1));
  assert.equal((await closed).code, 1009);
  assert.equal(echo.received.length, 0);
});

test('a fragmented message is reassembled, and a ping in the middle is answered', async () => {
  const echo = await startEcho();
  const raw = await rawClient(echo.port);
  raw.socket.write(clientFrame(OP_TEXT, Buffer.from('Hel'), { fin: false }));
  raw.socket.write(clientFrame(OP_CONTINUATION, Buffer.from('lo '), { fin: false }));
  raw.socket.write(clientFrame(OP_PING, Buffer.from('are you there')));
  raw.socket.write(clientFrame(OP_CONTINUATION, Buffer.from('world')));

  const pong = await raw.frame();
  assert.equal(pong.opcode, OP_PONG);
  assert.equal(pong.payload.toString(), 'are you there');
  const reply = await raw.frame();
  assert.equal(reply.opcode, OP_TEXT);
  assert.equal(reply.payload.toString(), 'echo:Hello world');
  raw.socket.destroy();
});

test('a frame that arrives one byte at a time is still understood', async () => {
  const echo = await startEcho();
  const raw = await rawClient(echo.port);
  const frame = clientFrame(OP_TEXT, Buffer.from('slow'));
  for (const byte of frame) {
    raw.socket.write(Buffer.from([byte]));
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal((await raw.frame()).payload.toString(), 'echo:slow');
  raw.socket.destroy();
});

test('two frames in one packet are both handled', async () => {
  const echo = await startEcho();
  const raw = await rawClient(echo.port);
  raw.socket.write(Buffer.concat([clientFrame(OP_TEXT, Buffer.from('one')), clientFrame(OP_TEXT, Buffer.from('two'))]));
  assert.equal((await raw.frame()).payload.toString(), 'echo:one');
  assert.equal((await raw.frame()).payload.toString(), 'echo:two');
  raw.socket.destroy();
});

async function closeCodeAfter(frame: Buffer): Promise<number> {
  const echo = await startEcho();
  const raw = await rawClient(echo.port);
  raw.socket.write(frame);
  const close = await raw.frame();
  assert.equal(close.opcode, OP_CLOSE);
  raw.socket.destroy();
  return close.payload.readUInt16BE(0);
}

test('protocol violations are refused with the right close code', async () => {
  assert.equal(await closeCodeAfter(clientFrame(OP_TEXT, Buffer.from('no mask'), { mask: false })), 1002);
  assert.equal(await closeCodeAfter(clientFrame(OP_BINARY, Buffer.from([1, 2, 3]))), 1003);
  assert.equal(await closeCodeAfter(clientFrame(OP_TEXT, Buffer.from([0xff, 0xfe, 0xfd]))), 1007);
  assert.equal(await closeCodeAfter(clientFrame(OP_CONTINUATION, Buffer.from('orphan'))), 1002);
  assert.equal(await closeCodeAfter(clientFrame(0x3, Buffer.from('reserved opcode'))), 1002);
});

test('the closing handshake echoes the client close code', async () => {
  const echo = await startEcho();
  const raw = await rawClient(echo.port);
  const body = Buffer.alloc(2);
  body.writeUInt16BE(1000, 0);
  raw.socket.write(clientFrame(OP_CLOSE, body));
  const close = await raw.frame();
  assert.equal(close.opcode, OP_CLOSE);
  assert.equal(close.payload.readUInt16BE(0), 1000);
  raw.socket.destroy();
});

test('a request that is not a WebSocket handshake gets a plain HTTP refusal', async () => {
  const echo = await startEcho();
  const socket = connect(echo.port, '127.0.0.1');
  await new Promise<void>((resolve) => socket.once('connect', resolve));
  // Version 8 instead of 13.
  socket.write(
    `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${echo.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 8\r\n\r\n',
  );
  const chunks: Buffer[] = [];
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  await new Promise<void>((resolve) => socket.once('close', () => resolve()));
  assert.match(Buffer.concat(chunks).toString(), /^HTTP\/1\.1 400 /);
});

// ------------------------------------------------- a client that misbehaves
//
// Found by an independent review on 2026-12-25. Each of these ended the host
// process, or left it holding memory or sockets, before the fix.

function closeBody(code: number, reason = ''): Buffer {
  const body = Buffer.alloc(2 + Buffer.byteLength(reason));
  body.writeUInt16BE(code, 0);
  body.write(reason, 2, 'utf8');
  return body;
}

test('a message sent in the same packet as the handshake is not lost', async () => {
  const echo = await startEcho();
  const raw = await rawClient(echo.port, clientFrame(OP_TEXT, Buffer.from('early')));
  const reply = await within(raw.frame(), 'the echo of the early message');
  assert.equal(reply.payload.toString(), 'echo:early');
  raw.socket.write(clientFrame(OP_TEXT, Buffer.from('later')));
  assert.equal((await within(raw.frame(), 'the echo of the later message')).payload.toString(), 'echo:later');
  raw.socket.destroy();
});

test('a message cannot be stretched with endless empty fragments', async () => {
  const echo = await startEcho();
  const raw = await rawClient(echo.port);
  raw.socket.write(clientFrame(OP_TEXT, Buffer.from('a'), { fin: false }));
  const empty = clientFrame(OP_CONTINUATION, Buffer.alloc(0), { fin: false });
  raw.socket.write(Buffer.concat(Array.from({ length: MAX_FRAGMENTS + 50 }, () => empty)));
  const close = await within(raw.frame(), 'the connection to be closed');
  assert.equal(close.opcode, OP_CLOSE);
  assert.equal(close.payload.readUInt16BE(0), 1008);
  assert.equal(echo.received.length, 0);
  raw.socket.destroy();
});

test('a message of many small fragments within the limits is still accepted', async () => {
  const echo = await startEcho();
  const raw = await rawClient(echo.port);
  const pieces = 200;
  raw.socket.write(clientFrame(OP_TEXT, Buffer.from('0'), { fin: false }));
  for (let i = 1; i < pieces - 1; i++) raw.socket.write(clientFrame(OP_CONTINUATION, Buffer.from(String(i % 10)), { fin: false }));
  raw.socket.write(clientFrame(OP_CONTINUATION, Buffer.from('!')));
  const reply = await within(raw.frame(), 'the reassembled echo');
  assert.equal(reply.payload.length, 'echo:'.length + pieces);
  raw.socket.destroy();
});

test('a client that pings without ever reading the answers is dropped', async () => {
  const echo = await startEcho();
  const raw = await rawClient(echo.port);
  raw.socket.pause(); // never read another byte
  const ping = clientFrame(OP_PING, Buffer.alloc(125, 1));
  const burst = Buffer.concat(Array.from({ length: 500 }, () => ping));
  // Far more answers than the limit allows to wait, sent until the server gives up on us.
  const wanted = Math.ceil((MAX_BACKLOG_BYTES * 8) / 127 / 500);
  for (let i = 0; i < wanted && !raw.socket.destroyed && echo.closes === 0; i++) {
    if (!raw.socket.write(burst)) await Promise.race([new Promise((resolve) => raw.socket.once('drain', resolve)), pause(200)]);
  }
  await waitFor(() => echo.closes === 1, 'the server to drop the connection');
  assert.equal(echo.sockets[0]?.destroyed, true);
  raw.socket.destroy();
});

test('a client that vanishes without a closing handshake does not keep its socket', async () => {
  const echo = await startEcho();
  const raw = await rawClient(echo.port);
  raw.socket.write(clientFrame(OP_TEXT, Buffer.from('hello')));
  await within(raw.frame(), 'the echo');
  raw.socket.end(); // no close frame: what a killed process looks like
  await waitFor(() => echo.closes === 1, 'the server to notice');
  await waitFor(() => echo.sockets[0]?.destroyed === true, 'the server to let go of the socket', 1500);
  raw.socket.destroy();
});

test('after the closing handshake the server lets go even if the client does not', async () => {
  const echo = await startEcho();
  const raw = await rawClient(echo.port, Buffer.alloc(0), { staysOpen: true });
  raw.socket.write(clientFrame(OP_CLOSE, closeBody(1000)));
  assert.equal((await within(raw.frame(), 'the close reply')).opcode, OP_CLOSE);
  // The client keeps its end of the connection open.
  await waitFor(() => echo.sockets[0]?.destroyed === true, 'the server to let go of the socket', 1500);
  assert.equal(echo.closes, 1);
  raw.socket.destroy();
});

test('a server-side close is not left waiting for a client that ignores it', async () => {
  const echo = await startEcho({ closeTimeoutMs: 150 });
  const raw = await rawClient(echo.port, Buffer.alloc(0), { staysOpen: true });
  raw.socket.write(clientFrame(OP_TEXT, Buffer.from('refuse me')));
  assert.equal((await within(raw.frame(), 'the close frame')).payload.readUInt16BE(0), 1002);
  // The client neither answers nor hangs up.
  await waitFor(() => echo.sockets[0]?.destroyed === true, 'the server to let go of the socket', 1500);
  assert.equal(echo.closes, 1);
  raw.socket.destroy();
});

test('nothing is delivered once a connection has been closed or refused', async () => {
  const echo = await startEcho({ closeTimeoutMs: 400 });

  // Refused by the server, then the client carries on as if nothing had happened.
  const refused = await rawClient(echo.port);
  refused.socket.write(clientFrame(OP_TEXT, Buffer.from('refuse me')));
  assert.equal((await within(refused.frame(), 'the close frame')).opcode, OP_CLOSE);
  refused.socket.write(clientFrame(OP_TEXT, Buffer.from('still here')));
  refused.socket.write(Buffer.concat([clientFrame(OP_TEXT, Buffer.from('and here')), clientFrame(OP_TEXT, Buffer.from('and here too'))]));
  await pause(150);
  assert.deepEqual(echo.received, ['refuse me']);
  refused.socket.destroy();

  // Closed by the client, which then goes on sending, in the same packet and afterwards.
  const closing = await rawClient(echo.port);
  closing.socket.write(Buffer.concat([clientFrame(OP_CLOSE, closeBody(1001)), clientFrame(OP_TEXT, Buffer.from('same packet'))]));
  assert.equal((await within(closing.frame(), 'the close reply')).opcode, OP_CLOSE);
  if (!closing.socket.destroyed) closing.socket.write(clientFrame(OP_TEXT, Buffer.from('afterwards')));
  await pause(150);
  assert.deepEqual(echo.received, ['refuse me']);
  closing.socket.destroy();
});

test('after a protocol violation, what the client goes on sending is thrown away', async () => {
  const echo = await startEcho({ closeTimeoutMs: 2500 });
  const raw = await rawClient(echo.port);
  const megabyte = Buffer.alloc(1024 * 1024, 0x41);
  const megabytes = 48;
  raw.socket.pause(); // the answers do not matter here
  raw.socket.write(clientFrame(OP_TEXT, Buffer.from('no mask'), { mask: false }));
  await waitFor(() => echo.connections[0]?.isOpen === false, 'the violation to be noticed');

  const heldMb = (): number => {
    collectGarbage();
    return process.memoryUsage().arrayBuffers / (1024 * 1024);
  };
  const before = heldMb();
  for (let i = 0; i < megabytes && !raw.socket.destroyed; i++) {
    if (!raw.socket.write(megabyte)) await Promise.race([new Promise((resolve) => raw.socket.once('drain', resolve)), pause(500)]);
  }
  // What the server throws away goes from the count within a few collections. What it holds stays.
  let held = Number.POSITIVE_INFINITY;
  for (let looks = 0; held >= megabytes / 2 && looks < 40; looks++) {
    await pause(50);
    held = heldMb() - before;
  }
  assert.ok(held < megabytes / 2, `the server is holding about ${Math.round(held)} MB of what was sent after the violation`);
  raw.socket.destroy();
});

test('a listener that throws closes that connection and nothing else', async () => {
  const echo = await startEcho();
  const raw = await rawClient(echo.port);
  raw.socket.write(clientFrame(OP_TEXT, Buffer.from('boom')));
  const close = await within(raw.frame(), 'the close frame');
  assert.equal(close.opcode, OP_CLOSE);
  assert.equal(close.payload.readUInt16BE(0), 1011);
  assert.equal(echo.errors.length, 1);
  assert.match(String(echo.errors[0]), /a listener went wrong/);
  raw.socket.destroy();

  const next = await openClient(echo.port); // the server is still there
  const reply = nextMessage(next);
  next.send('fine');
  assert.equal(await reply, 'echo:fine');
  next.close();
});

test('a malformed close frame is answered with a protocol error, a valid one is echoed', async () => {
  const replyTo = async (payload: Buffer): Promise<Buffer> => {
    const echo = await startEcho();
    const raw = await rawClient(echo.port);
    raw.socket.write(clientFrame(OP_CLOSE, payload));
    const close = await within(raw.frame(), 'the close reply');
    assert.equal(close.opcode, OP_CLOSE);
    raw.socket.destroy();
    return close.payload;
  };
  assert.equal((await replyTo(Buffer.from([0x03]))).readUInt16BE(0), 1002, 'half a close code');
  for (const code of [0, 999, 1004, 1005, 1006, 1015, 2999, 5000, 65535]) {
    assert.equal((await replyTo(closeBody(code))).readUInt16BE(0), 1002, `close code ${code} may not be sent`);
  }
  assert.equal((await replyTo(Buffer.concat([closeBody(1000), Buffer.from([0xff, 0xfe])]))).readUInt16BE(0), 1007, 'a reason that is not text');
  for (const code of [1000, 1001, 1011, 3000, 4999]) assert.equal((await replyTo(closeBody(code, 'bye'))).readUInt16BE(0), code);
  assert.equal((await replyTo(Buffer.alloc(0))).length, 0, 'a close with no code gets a close with no code');
});

test('a byte order mark at the start of a message is delivered, not swallowed', async () => {
  const echo = await startEcho();
  const client = await openClient(echo.port);
  const reply = nextMessage(client);
  client.send('\uFEFFhello');
  assert.equal(await reply, 'echo:\uFEFFhello');
  assert.equal(echo.received[0]?.charCodeAt(0), 0xfeff);
  client.close();
});

