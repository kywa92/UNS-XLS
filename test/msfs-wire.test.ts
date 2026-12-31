/**
 * The wire to MSFS (src/host/simlink/msfs-wire.ts): the link's own connection
 * to the simulator, which checks everything that crosses it, so that the
 * node-simconnect package never reads from the network itself.
 *
 * Both ends here are plain sockets on this computer: a server that plays the
 * simulator and a client that plays the package. The package itself is not
 * involved (that is test/msfs-package.test.ts), and neither is MSFS, which
 * these layouts have never met.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import { connect, createServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { Wire, WireEnd, WireOptions } from '../src/host/simlink/msfs-wire.ts';
import { CALLS_ALLOWED, FROM_PACKAGE_AT_MOST, FROM_SIMULATOR_AT_MOST, MSFS_PIPE, notTooOften, openWire, parseRegistryPort, regExe, registryPort, WireUnreachable } from '../src/host/simlink/msfs-wire.ts';

async function until(condition: () => boolean, what: string, limitMs: number = 10_000): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A packet as the simulator sends it: its length, the protocol, what it is, then the contents. */
function fromSimulator(kind: number, body: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(12);
  head.writeInt32LE(12 + body.length, 0);
  head.writeInt32LE(5, 4);
  head.writeInt32LE(kind, 8);
  return Buffer.concat([head, body]);
}

/** A packet as the package sends it: its length, the protocol, the call marked with 0xF, its number, then the contents. */
function fromPackage(call: number, sendId: number, body: Buffer = Buffer.alloc(0), mark: number = 0xf000_0000): Buffer {
  const head = Buffer.alloc(16);
  head.writeInt32LE(16 + body.length, 0);
  head.writeInt32LE(5, 4);
  head.writeUInt32LE((mark | call) >>> 0, 8);
  head.writeInt32LE(sendId, 12);
  return Buffer.concat([head, body]);
}

const OPEN_ANSWER = fromSimulator(2, Buffer.alloc(296, 0x41));
const DATA = (marker: number): Buffer => {
  const body = Buffer.alloc(28 + 16);
  body.writeUInt32LE(1, 0);
  body.writeDoubleLE(marker, 28);
  return fromSimulator(8, body);
};

/** One end of a connection, with everything it has received. */
interface End {
  socket: Socket;
  received(): Buffer;
  closed: boolean;
}

function watch(socket: Socket): End {
  const chunks: Buffer[] = [];
  const end: End = { socket, received: () => Buffer.concat(chunks), closed: false };
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  socket.on('error', () => {});
  socket.on('close', () => {
    end.closed = true;
  });
  return end;
}

/** One end of a connection that takes nothing in until it is told to: no listener for data, so nothing is read. */
function hold(socket: Socket): End {
  const end: End = { socket, received: () => Buffer.alloc(0), closed: false };
  socket.on('error', () => {});
  socket.on('close', () => {
    end.closed = true;
  });
  return end;
}

interface Rigging {
  /** Whether a client that plays the package connects to the wire. */
  takeUp?: boolean;
  /** Whether each end reads what it is sent. An end that does not is how a slow reader is played. */
  simulatorReads?: boolean;
  packageReads?: boolean;
}

/** A server that plays the simulator, a wire to it, and a client that plays the package. */
async function rig(options: WireOptions = {}, how: Rigging = {}): Promise<{ simulator: End; pkg: End; wire: Wire; ends: WireEnd[]; lines: string[]; close(): Promise<void> }> {
  const takeUp = how.takeUp ?? true;
  const arrivals: End[] = [];
  const server = createServer((socket) => arrivals.push(how.simulatorReads === false ? hold(socket) : watch(socket)));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const ends: WireEnd[] = [];
  const lines: string[] = [];
  const wire = await openWire({ host: '127.0.0.1', port: (server.address() as AddressInfo).port }, { onEnd: (why) => ends.push(why), log: (line) => lines.push(line), ...options });
  await until(() => arrivals.length === 1, 'the wire to reach the simulator');
  const simulator = arrivals[0];
  assert.ok(simulator);
  const pkg = !takeUp ? watch(new Socket()) : how.packageReads === false ? hold(connect(wire.port, wire.host)) : watch(connect(wire.port, wire.host));
  if (takeUp) await new Promise<void>((resolve) => pkg.socket.once('connect', resolve));
  return {
    simulator,
    pkg,
    wire,
    ends,
    lines,
    close: async () => {
      wire.close();
      pkg.socket.destroy();
      simulator.socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ------------------------------------------------------------- passing on

test('the calls this link makes go to the simulator, and its answers come back, however the stream is cut up', async () => {
  const { simulator, pkg, wire, ends, close } = await rig();
  try {
    assert.equal(wire.host, '127.0.0.1', 'the package connects on this computer');
    assert.match(wire.route, /^127\.0\.0\.1:\d+$/);

    // The five calls that only ask, first in one piece, then a byte at a time, then all at once.
    const near = Buffer.alloc(16);
    [5, 4, 80_000, 2].forEach((value, index) => near.writeUInt32LE(value, index * 4));
    const calls = [fromPackage(0x01, 0, Buffer.alloc(280, 1)), fromPackage(0x0c, 1, Buffer.alloc(528, 2)), fromPackage(0x0e, 2, Buffer.alloc(32, 3)), fromPackage(0x17, 3, Buffer.alloc(260, 4)), fromPackage(0x0f, 4, near)];
    // Those five, and the four that set the heading bug (an event given a number, an event sent with one value
    // or with more, a value written), each of which is read before it is let through.
    assert.deepEqual([...CALLS_ALLOWED.keys()], [0x01, 0x04, 0x05, 0x0c, 0x0e, 0x0f, 0x10, 0x17, 0x44]);
    pkg.socket.write(calls[0] ?? Buffer.alloc(0));
    for (const byte of calls[1] ?? []) pkg.socket.write(Buffer.from([byte]));
    pkg.socket.write(Buffer.concat(calls.slice(2)));
    const sent = Buffer.concat(calls);
    await until(() => simulator.received().length >= sent.length, 'the calls to arrive');
    assert.ok(simulator.received().equals(sent), 'byte for byte, in order');

    // The six kinds of answer: several in one piece, one cut in odd places, one a byte at a time.
    const answers = [OPEN_ANSWER, DATA(1), fromSimulator(4, Buffer.alloc(12, 5)), fromSimulator(1, Buffer.alloc(12, 6)), DATA(2), fromSimulator(9, Buffer.alloc(68, 7)), fromSimulator(3)];
    simulator.socket.write(Buffer.concat(answers.slice(0, 2)));
    const event = answers[2] ?? Buffer.alloc(0);
    simulator.socket.write(event.subarray(0, 3));
    await pause(10);
    simulator.socket.write(event.subarray(3, 13));
    await pause(10);
    simulator.socket.write(event.subarray(13));
    for (const byte of answers[3] ?? []) simulator.socket.write(Buffer.from([byte]));
    simulator.socket.write(Buffer.concat(answers.slice(4)));
    const expected = Buffer.concat(answers);
    await until(() => pkg.received().length >= expected.length, 'the answers to arrive');
    assert.ok(pkg.received().equals(expected), 'byte for byte, in order');
    assert.deepEqual(ends, []);
    assert.equal(wire.over, null);
  } finally {
    await close();
  }
});

test('a flood of well-formed data arrives whole and in order', async () => {
  const { simulator, pkg, close } = await rig();
  try {
    const count = 20_000;
    const packets: Buffer[] = [];
    for (let i = 0; i < count; i++) packets.push(DATA(i));
    simulator.socket.write(Buffer.concat(packets));
    const size = DATA(0).length;
    await until(() => pkg.received().length >= count * size, 'everything to arrive', 10_000);
    const received = pkg.received();
    assert.equal(received.length, count * size);
    // Every one of them, in the order it was sent.
    let wrong = -1;
    for (let index = 0; index < count && wrong < 0; index++) if (received.readDoubleLE(index * size + 12 + 28) !== index) wrong = index;
    assert.equal(wrong, -1, `packet ${wrong} is not the one that was sent`);
  } finally {
    await close();
  }
});

test('packets nobody asked for are passed over, and the first few kinds are named in the log', async () => {
  const { simulator, pkg, ends, lines, close } = await rig();
  try {
    // An event frame twice, a system state, an empty packet, a kind that does not exist, a jetway, then data.
    for (const kind of [7, 7, 15, 0, 999, 31]) simulator.socket.write(fromSimulator(kind, Buffer.alloc(40)));
    simulator.socket.write(DATA(42));
    await until(() => pkg.received().length >= DATA(42).length, 'the data to arrive');
    assert.ok(pkg.received().equals(DATA(42)), 'only what the link has a use for reaches the package');
    assert.deepEqual(lines, [
      'the simulator sent a packet of kind 7, which this link did not ask for; passed over',
      'the simulator sent a packet of kind 15, which this link did not ask for; passed over',
      'the simulator sent a packet of kind 999, which this link did not ask for; passed over',
    ]);
    assert.deepEqual(ends, [], 'none of this ends the connection');
  } finally {
    await close();
  }
});

// ------------------------------------------------ what is not SimConnect

test('what is not SimConnect ends the wire, and the package never sees a byte of it', async () => {
  const size = (value: number): Buffer => {
    const bytes = Buffer.alloc(8);
    bytes.writeInt32LE(value, 0);
    return bytes;
  };
  // Found by running the link through the real package: each of the first five stopped the whole program.
  const cases: Array<[string, Buffer, RegExp]> = [
    ['a length of nothing', size(0), /^a packet that gives its length as 0 bytes$/],
    ['a negative length (a Telnet server says hello like this)', Buffer.from([0xff, 0xfd, 0x18, 0xff, 0xfd, 0x20]), /^a packet that gives its length as -15139329 bytes$/],
    ['a length shorter than the front of a packet', size(8), /^a packet that gives its length as 8 bytes$/],
    ['the answer to the opening, cut short', fromSimulator(2, Buffer.alloc(20)), /^a packet of kind 2 that is only 32 bytes long$/],
    ['data too short to say what it is for', fromSimulator(8, Buffer.alloc(8)), /^a packet of kind 8 that is only 20 bytes long$/],
    ['an event and an exception, each a number short', Buffer.concat([fromSimulator(4, Buffer.alloc(8))]), /^a packet of kind 4 that is only 20 bytes long$/],
    ['a web server', Buffer.from('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'), /^a packet that gives its length as 1347703880 bytes$/],
    ['one byte more than the most a packet may be', size(FROM_SIMULATOR_AT_MOST + 1), /^a packet that gives its length as 65537 bytes$/],
  ];
  for (const [name, bytes, what] of cases) {
    const { simulator, pkg, wire, ends, close } = await rig();
    try {
      simulator.socket.write(bytes);
      await until(() => ends.length === 1, `the wire to end (${name})`);
      const why = ends[0];
      assert.ok(why && why.kind === 'not-simconnect', name);
      assert.match(why.what, what, name);
      assert.deepEqual(wire.over, why);
      await until(() => simulator.closed && pkg.closed, `both connections to close (${name})`);
      assert.equal(pkg.received().length, 0, name);
      await pause(20);
      assert.equal(ends.length, 1, 'said once');
    } finally {
      await close();
    }
  }
});

test('good packets before the bad one are passed on; nothing after it is', async () => {
  const { simulator, pkg, ends, close } = await rig();
  try {
    simulator.socket.write(Buffer.concat([OPEN_ANSWER, DATA(1), Buffer.from([3, 0, 0, 0]), DATA(2)]));
    await until(() => ends.length === 1, 'the wire to end');
    await until(() => pkg.closed, 'the package\'s connection to close');
    assert.ok(pkg.received().equals(Buffer.concat([OPEN_ANSWER, DATA(1)])));
  } finally {
    await close();
  }
});

test('a packet that claims to be huge is refused at its first four bytes, not collected', async () => {
  const { simulator, pkg, ends, close } = await rig();
  try {
    // Only the four bytes that claim the length. With the package reading the network itself, it would now
    // wait for two gigabytes and keep whatever came (13 MB of it took the process to 830 MB).
    simulator.socket.write(Buffer.from([0xff, 0xff, 0xff, 0x7f]));
    await until(() => ends.length === 1, 'the wire to end on the length alone');
    assert.deepEqual(ends[0], { kind: 'not-simconnect', what: 'a packet that gives its length as 2147483647 bytes' });
    // And the connection is gone, so there is nowhere for the rest to arrive.
    await until(() => simulator.closed && pkg.closed, 'both connections to close');
    assert.equal(pkg.received().length, 0);
  } finally {
    await close();
  }
});

// ------------------------------------------------- nothing but what is named

test('a call this link does not make is stopped before any of it reaches the simulator', async () => {
  // This wire was asked for with nothing that it may write: no event and no variable is named.
  const open = fromPackage(0x01, 0, Buffer.alloc(280, 1));
  const cases: Array<[string, Buffer, RegExp]> = [
    ['an event sent to the aircraft', fromPackage(0x05, 1, Buffer.alloc(20)), /^an event that the link has not named$/],
    ['an event with more values sent to the aircraft', fromPackage(0x44, 1, Buffer.alloc(36)), /^an event that the link has not named$/],
    ['data set on the aircraft', fromPackage(0x10, 1, Buffer.alloc(28)), /^a value written to what is not the heading bug\u2019s variable$/],
    ['an event mapped by name', fromPackage(0x04, 1, Buffer.concat([Buffer.alloc(4), Buffer.from('AP_MASTER'), Buffer.alloc(247)])), /^the event "AP_MASTER", which is not the one the heading bug is set by$/],
    ['a key pressed in the simulator', fromPackage(0x11, 1, Buffer.alloc(280)), /^call 0x11, which this link does not make$/],
    ['a flight plan loaded', fromPackage(0x3f, 1, Buffer.alloc(260)), /^call 0x3f, which this link does not make$/],
    ['a call without its mark', fromPackage(0x0e, 1, Buffer.alloc(32), 0), /^call 0xe, which this link does not make$/],
    ['a packet shorter than its own front', Buffer.from([8, 0, 0, 0, 0, 0, 0, 0]), /^a packet that gives its length as 8 bytes$/],
    ['a packet longer than any call this link makes', Buffer.from([0, 0, 1, 0]), /^a packet that gives its length as 65536 bytes$/],
  ];
  for (const [name, bytes, what] of cases) {
    const { simulator, pkg, ends, close } = await rig();
    try {
      pkg.socket.write(Buffer.concat([open, bytes]));
      await until(() => ends.length === 1, `the wire to end (${name})`);
      const why = ends[0];
      assert.ok(why && why.kind === 'refused', name);
      assert.match(why.what, what, name);
      await until(() => simulator.closed && pkg.closed, `both connections to close (${name})`);
      assert.ok(simulator.received().equals(open), `only the opening went out (${name})`);
    } finally {
      await close();
    }
  }
});

// ------------------------------------------------------------ how it ends

test('the simulator closes the connection, or the connection breaks: the wire says which', async () => {
  const closing = await rig();
  try {
    closing.simulator.socket.end();
    await until(() => closing.ends.length === 1, 'the wire to end');
    assert.deepEqual(closing.ends, [{ kind: 'closed', goodbye: false }]);
    await until(() => closing.pkg.closed, 'the package\'s connection to close');
  } finally {
    await closing.close();
  }

  const breaking = await rig();
  try {
    breaking.simulator.socket.resetAndDestroy();
    await until(() => breaking.ends.length === 1, 'the wire to end');
    assert.equal(breaking.ends[0]?.kind, 'failed');
    await until(() => breaking.pkg.closed, 'the package\'s connection to close');
    await pause(20);
    assert.equal(breaking.ends.length, 1, 'said once');
  } finally {
    await breaking.close();
  }
});

test('close() ends both connections and reports nothing; the package letting go does the same', async () => {
  const closed = await rig();
  try {
    closed.wire.close();
    closed.wire.close();
    await until(() => closed.simulator.closed && closed.pkg.closed, 'both connections to close');
    await pause(20);
    assert.deepEqual(closed.ends, []);
    assert.equal(closed.wire.over, null);
  } finally {
    await closed.close();
  }

  const letGo = await rig();
  try {
    letGo.pkg.socket.destroy();
    await until(() => letGo.simulator.closed, 'the connection to the simulator to close');
    await pause(20);
    assert.deepEqual(letGo.ends, [], 'the package knows that it let go');
  } finally {
    await letGo.close();
  }
});

/**
 * What becomes of a connection made to a port on this computer: the error's
 * code if it is refused or thrown out, `dropped` if it is closed again without
 * a word, `taken` if it is still open after a moment.
 */
function connectingTo(port: number): Promise<string> {
  return new Promise((resolve) => {
    const probe = connect(port, '127.0.0.1');
    let timer: ReturnType<typeof setTimeout> | null = null;
    const done = (result: string): void => {
      if (timer !== null) clearTimeout(timer);
      probe.destroy();
      resolve(result);
    };
    probe.once('connect', () => {
      timer = setTimeout(() => done('taken'), 200);
    });
    probe.once('close', () => done('dropped'));
    probe.once('error', (error: NodeJS.ErrnoException) => done(error.code ?? 'error'));
  });
}

test('one connection is taken and no more, and the port does not stay open', async () => {
  const { wire, pkg, simulator, ends, close } = await rig();
  try {
    // Straight after the package: thrown out, whether or not the port has been closed yet.
    assert.notEqual(await connectingTo(wire.port), 'taken', 'nothing else on this computer can come in after the package');
    // Once the wire carries data it has taken its one connection, and the port is closed.
    simulator.socket.write(DATA(7));
    await until(() => pkg.received().length > 0, 'data to arrive');
    assert.equal(await connectingTo(wire.port), 'ECONNREFUSED');
    // The one that was taken still works.
    simulator.socket.write(DATA(8));
    await until(() => pkg.received().length >= 2 * DATA(7).length, 'more data to arrive');
    assert.deepEqual(ends, []);
  } finally {
    await close();
  }

  // Closed before anything connected: the port is closed with it.
  const unused = await rig({}, { takeUp: false });
  try {
    unused.wire.close();
    await until(() => unused.simulator.closed, 'the connection to the simulator to close');
    assert.equal(await connectingTo(unused.wire.port), 'ECONNREFUSED');
  } finally {
    await unused.close();
  }
});

test('if nothing takes up the connection, the wire ends itself', async () => {
  const { wire, simulator, ends, close } = await rig({ takeUpTimeoutMs: 80 }, { takeUp: false });
  try {
    await until(() => ends.length === 1, 'the wire to end');
    assert.deepEqual(ends, [{ kind: 'failed', message: 'the connection made for the package was not taken up' }]);
    await until(() => simulator.closed, 'the connection to the simulator to close');
    assert.equal(await connectingTo(wire.port), 'ECONNREFUSED');
  } finally {
    await close();
  }
});

test('what the simulator sends before the package is there waits for it', async () => {
  const { wire, simulator, ends, close } = await rig({}, { takeUp: false });
  try {
    simulator.socket.write(Buffer.concat([OPEN_ANSWER, DATA(3)]));
    await pause(50);
    const pkg = watch(connect(wire.port, wire.host));
    await until(() => pkg.received().length >= OPEN_ANSWER.length + DATA(3).length, 'what was waiting to arrive');
    assert.ok(pkg.received().equals(Buffer.concat([OPEN_ANSWER, DATA(3)])));
    assert.deepEqual(ends, []);
    pkg.socket.destroy();
  } finally {
    await close();
  }
});

// ------------------------------------------------- reaching the simulator

test('a simulator that is not there is reported at once', async () => {
  // A port that was open a moment ago and is closed now.
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));

  const started = performance.now();
  await assert.rejects(openWire({ host: '127.0.0.1', port }, { connectTimeoutMs: 5000 }), (error: unknown) => {
    assert.ok(error instanceof WireUnreachable);
    assert.equal(error.code, 'ECONNREFUSED');
    return true;
  });
  assert.ok(performance.now() - started < 2000);

  // An address that cannot be one.
  await assert.rejects(openWire({ host: '127.0.0.1', port: 70_000 }), WireUnreachable);
});

test('an attempt that gets no answer is given up after the time allowed, and is ended there and then', async () => {
  // A connection that never completes, as when a firewall swallows the attempt. The system would wait a
  // minute or more by itself; attempts made every few seconds would pile up behind each other.
  const begun: Socket[] = [];
  const started = performance.now();
  await assert.rejects(
    openWire(
      { host: '192.0.2.1', port: 500 },
      {
        connectTimeoutMs: 120,
        connect: () => {
          const socket = new Socket();
          begun.push(socket);
          return socket;
        },
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof WireUnreachable);
      assert.equal(error.code, 'ETIMEDOUT');
      return true;
    },
  );
  const took = performance.now() - started;
  assert.ok(took >= 100 && took < 3000, `given up after ${Math.round(took)} ms`);
  assert.equal(begun.length, 1);
  assert.equal(begun[0]?.destroyed, true, 'not left waiting');
});

/** A name for a pipe of this test's own: a socket file, or on Windows a named pipe. */
function pipeName(folder: string, name: string): string {
  return process.platform === 'win32' ? `\\\\.\\pipe\\uns-xls-test-${process.pid}-${name}` : path.join(folder, name);
}

test('MSFS on this computer: its pipe first, then the port it has written to the registry', async () => {
  assert.equal(MSFS_PIPE, '\\\\.\\pipe\\Microsoft Flight Simulator\\SimConnect');
  const folder = mkdtempSync(path.join(tmpdir(), 'uw-'));
  const arrivals: Array<{ by: string; end: End }> = [];
  const pipeServer: Server = createServer((socket) => arrivals.push({ by: 'pipe', end: watch(socket) }));
  const portServer: Server = createServer((socket) => arrivals.push({ by: 'port', end: watch(socket) }));
  const pipe = pipeName(folder, 'sim');
  await new Promise<void>((resolve) => pipeServer.listen(pipe, resolve));
  await new Promise<void>((resolve) => portServer.listen(0, '127.0.0.1', resolve));
  const port = (portServer.address() as AddressInfo).port;
  let registryRead = 0;
  const registry = async (): Promise<number | null> => {
    registryRead += 1;
    return port;
  };
  try {
    // The pipe is there: it is used, and the registry is not read.
    const byPipe = await openWire(null, { pipe, registryPort: registry });
    assert.equal(byPipe.route, 'the SimConnect pipe');
    await until(() => arrivals.length === 1, 'the pipe to be connected to');
    assert.equal(arrivals[0]?.by, 'pipe');
    assert.equal(registryRead, 0);
    // It carries packets like any other.
    const pkg = watch(connect(byPipe.port, byPipe.host));
    arrivals[0]?.end.socket.write(DATA(9));
    await until(() => pkg.received().length > 0, 'data to arrive over the pipe');
    assert.ok(pkg.received().equals(DATA(9)));
    pkg.socket.destroy();
    byPipe.close();

    // No pipe: the port from the registry.
    const byPort = await openWire(null, { pipe: pipeName(folder, 'none'), registryPort: registry });
    assert.equal(byPort.route, `port ${port} on this computer`);
    await until(() => arrivals.length === 2, 'the port to be connected to');
    assert.equal(arrivals[1]?.by, 'port');
    assert.equal(registryRead, 1);
    byPort.close();

    // Neither: MSFS is not running.
    await assert.rejects(openWire(null, { pipe: pipeName(folder, 'none'), registryPort: async () => null }), WireUnreachable);
    // On a system that is not Windows there is no registry to read, and nothing is run to find that out.
    await assert.rejects(openWire(null, { pipe: pipeName(folder, 'none'), platform: 'darwin' }), WireUnreachable);
    assert.equal(await registryPort('darwin'), null);
    assert.equal(await registryPort('linux'), null);
  } finally {
    for (const arrival of arrivals) arrival.end.socket.destroy();
    await new Promise<void>((resolve) => pipeServer.close(() => resolve()));
    await new Promise<void>((resolve) => portServer.close(() => resolve()));
    rmSync(folder, { recursive: true, force: true });
  }
});

test('Found by review: a pipe that is there but will not be opened does not shut out the port', { skip: process.platform === 'win32' }, async () => {
  // MSFS started as administrator and this program not, for one: the pipe's name exists and opening it is
  // refused. The port in the registry has no such rule, and used not to be tried.
  const folder = mkdtempSync(path.join(tmpdir(), 'uw-'));
  const pipe = path.join(folder, 'refuses');
  writeFileSync(pipe, '');
  const arrivals: End[] = [];
  const portServer: Server = createServer((socket) => arrivals.push(watch(socket)));
  await new Promise<void>((resolve) => portServer.listen(0, '127.0.0.1', resolve));
  const port = (portServer.address() as AddressInfo).port;
  try {
    const byPort = await openWire(null, { pipe, registryPort: async () => port });
    assert.equal(byPort.route, `port ${port} on this computer`);
    await until(() => arrivals.length === 1, 'the port to be connected to');
    byPort.close();

    // Neither will do: the reason given is the pipe's, which is not "there is no pipe". (Which word the system
    // has for it differs from one system to the next; that it is about the pipe shows in what it names.)
    const aboutThePipe = (error: unknown): boolean => error instanceof WireUnreachable && error.code !== 'ENOENT' && error.code !== null && error.message.includes(pipe);
    await assert.rejects(openWire(null, { pipe, registryPort: async () => null }), aboutThePipe);
    // A port that is in the registry and closed: still the pipe's reason, the more telling of the two.
    await new Promise<void>((resolve) => portServer.close(() => resolve()));
    for (const arrival of arrivals) arrival.socket.destroy();
    await assert.rejects(openWire(null, { pipe, registryPort: async () => port }), aboutThePipe);
    // With no pipe at all, it is the port's.
    await assert.rejects(
      openWire(null, { pipe: path.join(folder, 'none'), registryPort: async () => port }),
      (error: unknown) => error instanceof WireUnreachable && error.code === 'ECONNREFUSED' && error.message.includes(String(port)),
    );
  } finally {
    for (const arrival of arrivals) arrival.socket.destroy();
    if (portServer.listening) await new Promise<void>((resolve) => portServer.close(() => resolve()));
    rmSync(folder, { recursive: true, force: true });
  }
});

test('the registry is not read every time the link looks for MSFS', async () => {
  // Each reading starts a program on Windows, and the link looks every few seconds for as long as MSFS is not running.
  let readings = 0;
  const read = notTooOften(async () => ++readings, 80);
  assert.deepEqual([await read(), await read(), await read()], [1, 1, 1], 'the last answer stands');
  await pause(100);
  assert.deepEqual([await read(), await read()], [2, 2], 'until it is old enough to ask again');
  // Asked twice at the same moment, it is read once.
  await pause(100);
  assert.deepEqual(await Promise.all([read(), read()]), [3, 3]);
});

test('the registry\'s answer is read as a port, or not at all', () => {
  const answer = (line: string): string => `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Microsoft Games\\Flight Simulator\r\n${line}\r\n\r\n`;
  assert.equal(parseRegistryPort(answer('    SimConnect_Port_IPv4    REG_SZ    51234')), 51_234);
  assert.equal(parseRegistryPort(answer('    SimConnect_Port_IPv4    REG_DWORD    0xc822')), 51_234, 'a number value is printed in hexadecimal');
  assert.equal(parseRegistryPort(answer('    simconnect_port_ipv4    REG_SZ    500')), 500, 'the registry does not care about capitals');
  assert.equal(parseRegistryPort('    SimConnect_Port_IPv4    REG_SZ    2048\n'), 2048, 'with either kind of line end');
  for (const [line, why] of [
    ['    SimConnect_Port_IPv6    REG_SZ    51234', 'another value'],
    ['    SimConnect_Port_IPv4    REG_SZ    0', 'not a port'],
    ['    SimConnect_Port_IPv4    REG_SZ    70000', 'not a port'],
    ['    SimConnect_Port_IPv4    REG_SZ    51234abc', 'not a number'],
    ['    SimConnect_Port_IPv4    REG_SZ    -1', 'not a number'],
    ['    SimConnect_Port_IPv4    REG_DWORD    51234', 'a number value that is not in hexadecimal'],
    ['    SimConnect_Port_IPv4    REG_DWORD    0xfffffffff', 'too long'],
    ['    SimConnect_Port_IPv4    REG_SZ', 'no value'],
    ['ERROR: The system was unable to find the specified registry key or value.', 'not there'],
    ['', 'nothing'],
  ] as const) {
    assert.equal(parseRegistryPort(answer(line)), null, why);
  }
});

// ---------------------------------------------- found by the second review
//
// The review could not get anything past the wire. What it found here was in the tests: one-line slips in
// the wire that every test passed, some of which bring back the stop of the whole program that the wire is
// there to prevent. Each test below fails with one of those slips made.

test('Found by review: each kind of packet is passed on at its least length and refused one byte below it', async () => {
  // The package reads this many bytes of each kind without asking whether they are there. One byte short
  // and it throws inside its own network code.
  const kinds: Array<[string, number, number]> = [
    ['an exception', 1, 24],
    ['the answer to the opening', 2, 308],
    ['the goodbye', 3, 12],
    ['an event', 4, 24],
    ['data', 8, 40],
  ];
  for (const [name, kind, least] of kinds) {
    const whole = await rig();
    try {
      const packet = fromSimulator(kind, Buffer.alloc(least - 12, 7));
      whole.simulator.socket.write(packet);
      await until(() => whole.pkg.received().length >= least, `${name} to arrive`);
      assert.ok(whole.pkg.received().equals(packet), name);
      assert.deepEqual(whole.ends, [], name);
    } finally {
      await whole.close();
    }

    const short = await rig();
    try {
      // The goodbye is nothing but the front of a packet: a byte less is no packet at all.
      const bytes = least > 12 ? fromSimulator(kind, Buffer.alloc(least - 13, 7)) : Buffer.from([11, 0, 0, 0, 5, 0, 0, 0, 3, 0, 0]);
      short.simulator.socket.write(bytes);
      await until(() => short.ends.length === 1, `the wire to end (${name}, a byte short)`);
      const why = short.ends[0];
      assert.ok(why && why.kind === 'not-simconnect', name);
      assert.equal(why.what, least > 12 ? `a packet of kind ${kind} that is only ${least - 1} bytes long` : 'a packet that gives its length as 11 bytes', name);
      await until(() => short.pkg.closed, `the package's connection to close (${name})`);
      assert.equal(short.pkg.received().length, 0, `${name}: not a byte of it reaches the package`);
    } finally {
      await short.close();
    }
  }
});

test('Found by review: the longest packet allowed each way is passed on, and one byte more is not', async () => {
  const fromBelow = await rig();
  try {
    const longest = fromSimulator(8, Buffer.alloc(FROM_SIMULATOR_AT_MOST - 12, 3));
    assert.equal(longest.length, 65_536);
    fromBelow.simulator.socket.write(longest);
    await until(() => fromBelow.pkg.received().length >= longest.length, 'the longest packet to arrive');
    assert.ok(fromBelow.pkg.received().equals(longest));
    assert.deepEqual(fromBelow.ends, []);
  } finally {
    await fromBelow.close();
  }

  const fromAbove = await rig();
  try {
    const longest = fromPackage(0x0c, 0, Buffer.alloc(FROM_PACKAGE_AT_MOST - 16, 4));
    assert.equal(longest.length, 4096);
    fromAbove.pkg.socket.write(longest);
    await until(() => fromAbove.simulator.received().length >= longest.length, 'the longest call to arrive');
    assert.ok(fromAbove.simulator.received().equals(longest));
    // One byte more ends it, and none of that call goes out.
    fromAbove.pkg.socket.write(fromPackage(0x0c, 1, Buffer.alloc(FROM_PACKAGE_AT_MOST - 15, 4)));
    await until(() => fromAbove.ends.length === 1, 'the wire to end');
    assert.deepEqual(fromAbove.ends, [{ kind: 'refused', what: 'a packet that gives its length as 4097 bytes' }]);
    await until(() => fromAbove.simulator.closed, 'the connection to the simulator to close');
    assert.equal(fromAbove.simulator.received().length, longest.length);
  } finally {
    await fromAbove.close();
  }
});

test('Found by review: a connection that the package has taken up is not ended by the wait for it to be taken up', async () => {
  // With the wait left running, every session ended itself after five seconds, over and over.
  const { simulator, pkg, ends, close } = await rig({ takeUpTimeoutMs: 60 });
  try {
    await pause(250);
    assert.deepEqual(ends, []);
    simulator.socket.write(DATA(5));
    await until(() => pkg.received().length > 0, 'data to arrive after the wait would have run out');
    assert.ok(pkg.received().equals(DATA(5)));
  } finally {
    await close();
  }
});

test('Found by review: the package\'s end going away in the middle of things does no harm', async () => {
  // Without a listener for it on that connection, the reset stopped the whole program.
  const { simulator, pkg, ends, close } = await rig();
  try {
    for (let i = 0; i < 200; i++) simulator.socket.write(DATA(i));
    pkg.socket.resetAndDestroy();
    await until(() => simulator.closed, 'the connection to the simulator to close');
    await pause(30);
    assert.deepEqual(ends, [], 'the package knows that it let go');
  } finally {
    await close();
  }
});

/** Write for as long as the writing is taken. Resolves with the bytes handed over and whether it came to a stop. */
async function writeUntilHeldBack(socket: Socket, piece: (index: number) => Buffer, atMost: number): Promise<{ written: number; pieces: number; heldBack: boolean }> {
  let written = 0;
  let pieces = 0;
  while (written < atMost) {
    const bytes = piece(pieces);
    const taken = socket.write(bytes);
    written += bytes.length;
    pieces += 1;
    if (taken) continue;
    const drained = await Promise.race([
      new Promise<boolean>((resolve) => socket.once('drain', () => resolve(true))),
      pause(500).then(() => false),
    ]);
    if (!drained) return { written, pieces, heldBack: true };
  }
  return { written, pieces, heldBack: false };
}

test('Found by review: a package that is slow to read holds the simulator back, and nothing is lost when it reads again', async () => {
  // With nothing holding the simulator back, the wire kept whatever came: 8 GB in seven seconds.
  const { simulator, pkg, ends, close } = await rig({}, { packageReads: false });
  try {
    const size = DATA(0).length;
    const each = 1000;
    const piece = (index: number): Buffer => {
      const packets: Buffer[] = [];
      for (let i = 0; i < each; i++) packets.push(DATA(index * each + i));
      return Buffer.concat(packets);
    };
    const sent = await writeUntilHeldBack(simulator.socket, piece, 300e6);
    assert.ok(sent.heldBack, `the simulator was not held back: it sent ${Math.round(sent.written / 1e6)} MB to a package that reads nothing`);
    assert.ok(sent.written < 100e6, `${Math.round(sent.written / 1e6)} MB were taken before the simulator was held back`);

    // The package reads again: everything that was sent arrives, in order.
    let received = 0;
    let next = 0;
    let wrong = -1;
    let rest: Buffer = Buffer.alloc(0);
    pkg.socket.on('data', (chunk: Buffer) => {
      received += chunk.length;
      rest = Buffer.concat([rest, chunk]);
      while (rest.length >= size) {
        if (rest.readDoubleLE(12 + 28) !== next && wrong < 0) wrong = next;
        next += 1;
        rest = rest.subarray(size);
      }
    });
    await until(() => received >= sent.written, 'everything that was held back to arrive', 20_000);
    assert.equal(received, sent.written);
    assert.equal(wrong, -1, `packet ${wrong} is not the one that was sent`);
    assert.equal(next, sent.pieces * each);
    assert.deepEqual(ends, []);
  } finally {
    await close();
  }
});

test('Found by review: a simulator that is slow to read holds the package back, and nothing is lost when it reads again', async () => {
  // No test reached this path at all.
  const { simulator, pkg, ends, close } = await rig({}, { simulatorReads: false });
  try {
    const each = 100;
    const size = 16 + 528;
    const piece = (index: number): Buffer => {
      const calls: Buffer[] = [];
      for (let i = 0; i < each; i++) calls.push(fromPackage(0x0c, index * each + i, Buffer.alloc(528, 9)));
      return Buffer.concat(calls);
    };
    const sent = await writeUntilHeldBack(pkg.socket, piece, 300e6);
    assert.ok(sent.heldBack, `the package was not held back: it sent ${Math.round(sent.written / 1e6)} MB to a simulator that reads nothing`);
    assert.ok(sent.written < 100e6, `${Math.round(sent.written / 1e6)} MB were taken before the package was held back`);

    let received = 0;
    let next = 0;
    let wrong = -1;
    let rest: Buffer = Buffer.alloc(0);
    simulator.socket.on('data', (chunk: Buffer) => {
      received += chunk.length;
      rest = Buffer.concat([rest, chunk]);
      while (rest.length >= size) {
        // The number the package gave the call.
        if (rest.readInt32LE(12) !== next && wrong < 0) wrong = next;
        next += 1;
        rest = rest.subarray(size);
      }
    });
    await until(() => received >= sent.written, 'everything that was held back to arrive', 20_000);
    assert.equal(received, sent.written);
    assert.equal(wrong, -1, `call ${wrong} is not the one that was sent`);
    assert.equal(next, sent.pieces * each);
    assert.deepEqual(ends, []);
  } finally {
    await close();
  }
});

test('Found by review: the simulator says goodbye and closes in the same moment: the wire says both', async () => {
  const { simulator, pkg, ends, close } = await rig();
  try {
    simulator.socket.write(Buffer.concat([DATA(1), fromSimulator(3)]));
    simulator.socket.end();
    await until(() => ends.length === 1, 'the wire to end');
    assert.deepEqual(ends, [{ kind: 'closed', goodbye: true }]);
    await until(() => pkg.closed, 'the package\'s connection to close');
  } finally {
    await close();
  }
});

test('Found by review: a connection the simulator has ended is closed, not failed, whatever the package was sending', async () => {
  // A call on its way to the simulator at the moment the simulator closes used to turn "closed" into "failed".
  const open = fromPackage(0x01, 0, Buffer.alloc(280, 1));
  for (let round = 0; round < 40; round++) {
    const { simulator, pkg, ends, close } = await rig();
    try {
      simulator.socket.end();
      for (let i = 0; i < 20; i++) pkg.socket.write(open);
      await until(() => ends.length === 1, 'the wire to end');
      assert.equal(ends[0]?.kind, 'closed', `round ${round}: ${JSON.stringify(ends[0])}`);
    } finally {
      await close();
    }
  }
});

test('Found by review: an attempt that is given up from outside is ended there and then, at whatever stage it is', async () => {
  // Given up before it began: nothing is begun.
  let begun = 0;
  const never = (): Socket => {
    begun += 1;
    return new Socket();
  };
  const before = new AbortController();
  before.abort();
  await assert.rejects(openWire({ host: '127.0.0.1', port: 500 }, { signal: before.signal, connect: never }), (error: unknown) => error instanceof WireUnreachable && error.code === 'ABORT_ERR');
  assert.equal(begun, 0);

  // Given up while the connection is being made (to an address that swallows the attempt): at once, not when
  // the time allowed is over, and the attempt is not left waiting.
  const during = new AbortController();
  const sockets: Socket[] = [];
  const started = performance.now();
  const attempt = openWire(
    { host: '127.0.0.1', port: 500 },
    {
      signal: during.signal,
      connectTimeoutMs: 30_000,
      connect: () => {
        const socket = new Socket();
        sockets.push(socket);
        return socket;
      },
    },
  );
  await pause(20);
  during.abort();
  await assert.rejects(attempt, (error: unknown) => error instanceof WireUnreachable && error.code === 'ABORT_ERR');
  assert.ok(performance.now() - started < 2000);
  assert.equal(sockets[0]?.destroyed, true);
  // Should that connection come through after all, nobody wants it: it is closed again at once.
  const seenBySimulator: End[] = [];
  const late = createServer((socket) => seenBySimulator.push(watch(socket)));
  await new Promise<void>((resolve) => late.listen(0, '127.0.0.1', resolve));
  try {
    sockets[0]?.connect((late.address() as AddressInfo).port, '127.0.0.1');
    await until(() => seenBySimulator.length === 1 && seenBySimulator[0]?.closed === true, 'the late connection to be closed again');
  } finally {
    for (const end of seenBySimulator) end.socket.destroy();
    await new Promise<void>((resolve) => late.close(() => resolve()));
  }

  // Given up when the wire is up: both connections close, and nothing is reported, as with close().
  const after = new AbortController();
  const { simulator, pkg, wire, ends, close } = await rig({ signal: after.signal });
  try {
    after.abort();
    await until(() => simulator.closed && pkg.closed, 'both connections to close');
    await pause(20);
    assert.deepEqual(ends, []);
    assert.equal(wire.over, null);
  } finally {
    await close();
  }
});

test('Found by review: a name is looked up one lookup at a time, and a lookup that hangs does not multiply', async () => {
  // A lookup that has started cannot be called off, and each holds one of four threads that the log file,
  // the settings and the recorder also need. Attempts come every few seconds for as long as the link is on.
  const server = createServer((socket) => socket.on('error', () => {}));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    // A name that is known: looked up, and the connection goes to what the lookup said.
    const asked: string[] = [];
    const known = await openWire({ host: 'sim-pc.test', port }, { lookup: async (name) => (asked.push(name), '127.0.0.1') });
    assert.equal(known.route, `sim-pc.test:${port}`, 'the log names what the user typed');
    assert.deepEqual(asked, ['sim-pc.test']);
    known.close();

    // An address in numbers is not looked up at all.
    const numbers = await openWire({ host: '127.0.0.1', port }, { lookup: async (name) => (asked.push(name), '127.0.0.1') });
    assert.deepEqual(asked, ['sim-pc.test']);
    numbers.close();

    // A lookup that does not come back.
    let lookups = 0;
    let answer: (address: string) => void = () => {};
    const hangs = (): Promise<string> => {
      lookups += 1;
      return new Promise((resolve) => {
        answer = resolve;
      });
    };
    await assert.rejects(openWire({ host: 'slow-pc.test', port }, { lookup: hangs, connectTimeoutMs: 60 }), (error: unknown) => error instanceof WireUnreachable && error.code === 'ETIMEDOUT');
    await assert.rejects(openWire({ host: 'slow-pc.test', port }, { lookup: hangs, connectTimeoutMs: 60 }), (error: unknown) => error instanceof WireUnreachable && error.code === 'ETIMEDOUT');
    const third = openWire({ host: 'slow-pc.test', port }, { lookup: hangs, connectTimeoutMs: 5000 });
    await pause(20);
    assert.equal(lookups, 1, 'three attempts, one lookup');
    // It comes back at last: whoever is still waiting has the address.
    answer('127.0.0.1');
    (await third).close();
    // And the next attempt asks again: an answer is not kept.
    const fourth = openWire({ host: 'slow-pc.test', port }, { lookup: hangs, connectTimeoutMs: 5000 });
    await pause(20);
    assert.equal(lookups, 2);
    answer('127.0.0.1');
    (await fourth).close();

    // A name nobody knows.
    const unknown = Object.assign(new Error('getaddrinfo ENOTFOUND nowhere.test'), { code: 'ENOTFOUND' });
    await assert.rejects(openWire({ host: 'nowhere.test', port }, { lookup: () => Promise.reject(unknown) }), (error: unknown) => error instanceof WireUnreachable && error.code === 'ENOTFOUND');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Found by review: a reason with no words of its own still says something', async () => {
  // An attempt at a name with two addresses fails with one error that holds the two and says nothing itself.
  const pair = Object.assign(new AggregateError([Object.assign(new Error('connect EHOSTUNREACH 10.0.0.1:500'), { code: 'EHOSTUNREACH' })], ''), {});
  await assert.rejects(
    openWire(
      { host: '127.0.0.1', port: 500 },
      {
        connect: () => {
          const socket = new Socket();
          setImmediate(() => socket.destroy(pair));
          return socket;
        },
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof WireUnreachable);
      assert.equal(error.message, 'connect EHOSTUNREACH 10.0.0.1:500');
      assert.equal(error.code, 'EHOSTUNREACH');
      return true;
    },
  );
});

test('Found by review: reg.exe is run by its full path, whatever SystemRoot says', () => {
  assert.equal(regExe(undefined), 'C:\\Windows\\System32\\reg.exe');
  assert.equal(regExe('C:\\Windows'), 'C:\\Windows\\System32\\reg.exe');
  assert.equal(regExe('D:\\WinNT'), 'D:\\WinNT\\System32\\reg.exe');
  // Empty or not a full path: a reg.exe in the folder the program was started in would have been run.
  assert.equal(regExe(''), 'C:\\Windows\\System32\\reg.exe');
  assert.equal(regExe('Windows'), 'C:\\Windows\\System32\\reg.exe');
  assert.equal(regExe('.'), 'C:\\Windows\\System32\\reg.exe');
  assert.equal(regExe('\\Windows'), 'C:\\Windows\\System32\\reg.exe');
});
