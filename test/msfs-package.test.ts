/**
 * The MSFS link through the real `node-simconnect` package.
 *
 * Everything on this side is the real thing: the link, the package as
 * installed, and the link's own connection to the simulator
 * (src/host/simlink/msfs-wire.ts). Only the simulator's end is a stand-in
 * (test/support/fake-simconnect-server.ts), which speaks SimConnect's wire
 * protocol as the package's source has it.
 *
 * What this shows that the stand-in for the package (test/msfs.test.ts)
 * cannot: that the link calls the package the way the package really works,
 * what really goes over the connection (and that nothing else does), and that
 * the program keeps running whatever answers at the address it was given.
 * Before the link had its own checked connection, five of the bad answers
 * below stopped the whole program.
 *
 * What it cannot show: that MSFS speaks the way the stand-in does. No test
 * here has met a real simulator.
 *
 * The tests are skipped where the package is not installed.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type * as Package from 'node-simconnect';

import type { AircraftProfile, MsfsProfile } from '../src/core/sim/profile.ts';
import { BUILT_IN_PROFILES, STOCK_MSFS } from '../src/core/sim/profile.ts';
import type { LinkStatus, OwnshipSample, SimLink, SlowState } from '../src/core/sim/types.ts';
import type { SimConnectApi } from '../src/host/simlink/msfs.ts';
import { MsfsLink } from '../src/host/simlink/msfs.ts';
import type { WireEnd } from '../src/host/simlink/msfs-wire.ts';
import { openWire } from '../src/host/simlink/msfs-wire.ts';
import { FakeSimConnect } from './support/fake-simconnect.ts';
import { CALL_ADD_TO_DATA_DEFINITION, CALL_MAP_CLIENT_EVENT, CALL_OPEN, CALL_REQUEST_DATA_ON_SIM_OBJECT, CALL_REQUEST_DATA_ON_SIM_OBJECT_TYPE, CALL_SUBSCRIBE_TO_SYSTEM_EVENT, FakeSimConnectServer, RECV_OPEN, RECV_SIMOBJECT_DATA } from './support/fake-simconnect-server.ts';

let installed = true;
try {
  import.meta.resolve('node-simconnect');
} catch {
  installed = false;
}
const skip = installed ? false : 'node-simconnect is not installed here';

/**
 * This line compiles only while the real package is, to the type checker,
 * what the link says it uses of it: the calls, their arguments, the events
 * and what they carry.
 */
const asTheLinkSeesIt = (real: typeof Package): SimConnectApi => real;

/**
 * Wait for something to become so. The limit is not a timing that anything is held to: it only ends a
 * test that would otherwise hang. It is long, so that a busy computer does not fail a test for being slow.
 */
async function until(condition: () => boolean, what: string, limitMs: number = 20000): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function collect(link: SimLink): { statuses: LinkStatus[]; samples: OwnshipSample[]; slow: SlowState[]; order(): string[] } {
  const seen = {
    statuses: [] as LinkStatus[],
    samples: [] as OwnshipSample[],
    slow: [] as SlowState[],
    order: () => seen.statuses.map((status) => status.state).filter((state, index, all) => state !== all[index - 1]),
  };
  link.onStatus((status) => seen.statuses.push(status));
  link.onOwnship((sample) => seen.samples.push(sample));
  link.onSlow((state) => seen.slow.push(state));
  return seen;
}

/** A link to the stand-in simulator, with the real package and the real wire, and short timings. */
function linkTo(server: FakeSimConnectServer, extra: ConstructorParameters<typeof MsfsLink>[0] = {}): MsfsLink {
  return new MsfsLink({ host: '127.0.0.1', port: server.port, rateHz: 100, staleAfterMs: 300, retryMs: 60, openTimeoutMs: 1000, ...extra });
}

/** Wait until a connection has been opened and set up: the four requests, the pause event, and the number for the event that sets the heading bug. */
async function setUp(server: FakeSimConnectServer, count: number = 1): Promise<void> {
  await until(
    () => server.clients.length >= count && server.client.requests.length === 4 && server.client.systemEvents.length === 1 && server.client.events.size === 1,
    'the connection to be set up',
  );
}

/**
 * Send one frame and wait for the link to go live on it. One, so that no
 * other frame is still on its way when the test goes on. What was sent before
 * it on the same connection has been read by then: a connection keeps its order.
 */
async function fly(server: FakeSimConnectServer, link: MsfsLink): Promise<void> {
  server.frame();
  await until(() => link.status.state === 'live', 'the link to go live');
}

function near(actual: number | null | undefined, expected: number, tolerance: number, what: string): void {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= tolerance, `${what}: ${actual} should be within ${tolerance} of ${expected}`);
}

// --------------------------------------------------------------- the package

test('the package installed is the one the link was written for', { skip }, async () => {
  const require = createRequire(import.meta.url);
  const about = require('node-simconnect/package.json') as { version: string; license: string; dependencies?: Record<string, string> };
  assert.match(about.version, /^4\.\d+\.\d+$/, 'the link was written against version 4.2.1');
  // The plan records why this licence is acceptable (the package is used as it comes). A change is a reason to look again.
  assert.equal(about.license, 'LGPL-3.0-or-later');
  assert.deepEqual(Object.keys(about.dependencies ?? {}).sort(), ['debug', 'ini'], 'what comes with it');

  const real = asTheLinkSeesIt(await import('node-simconnect'));
  assert.equal(typeof real.open, 'function');
  // The numbers the link passes on, as the package has them.
  assert.equal(real.Protocol.KittyHawk, 5);
  assert.deepEqual([real.SimConnectDataType.FLOAT64, real.SimConnectDataType.STRING32, real.SimConnectDataType.STRING256], [4, 6, 9]);
  assert.deepEqual([real.SimConnectPeriod.NEVER, real.SimConnectPeriod.VISUAL_FRAME, real.SimConnectPeriod.SECOND], [0, 2, 4]);
  assert.equal(real.SimConnectConstants.OBJECT_ID_USER, 0);
  // The flag the link has as a number of its own, for sending an event to the aircraft ahead of other programs. (The
  // priority that goes with it, 1 for the highest, is in the package's type declarations only: it has no value to read.)
  assert.equal((await import('node-simconnect')).EventFlag.EVENT_FLAG_GROUPID_IS_PRIORITY, 16);
  // What the link writes one number into, to send it.
  const buffer = new real.RawBuffer(8);
  buffer.writeFloat64(271.46);
  assert.equal((buffer as unknown as { getBuffer(): Buffer }).getBuffer().readDoubleLE(0), 271.46);
});

// ------------------------------------------------------------ what is sent

test('through the real package the link opens, asks for its variables, gives the heading bug event a number, and sends nothing else', { skip }, async () => {
  const server = new FakeSimConnectServer();
  await server.listen();
  const lines: string[] = [];
  const link = linkTo(server, { log: (line) => lines.push(line), othersEveryMs: 25 });
  try {
    await link.connect();
    await setUp(server);
    const client = server.client;

    assert.deepEqual(client.opened, { name: 'UNS-XLS', protocol: 5, alias: 'HK', major: 11, minor: 0, buildMajor: 62_651, buildMinor: 3 }, 'the opening of a program made for MSFS 2020, which MSFS 2024 takes as well');
    assert.equal(link.status.simulator, 'MSFS 2024 1.9.37');
    assert.equal(link.status.address, `127.0.0.1:${server.port}`, 'the address shown is the simulator\'s');
    assert.ok(lines.includes(`MSFS SIMCONNECT: the simulator was reached through 127.0.0.1:${server.port}`), lines.join('\n'));

    // The same link against the stand-in for the package: what that recorded is what really goes over the connection.
    const standIn = new FakeSimConnect();
    const second = new MsfsLink({ host: '192.168.1.30', port: 5111, load: async () => standIn.api, wire: standIn.wire });
    await second.connect();
    await until(() => standIn.handles.length === 1 && standIn.handle.requests.length === 4, 'the stand-in to be set up');
    await second.disconnect();
    for (const id of [1, 2, 3, 4, 10]) {
      const real = (client.definitions.get(id) ?? []).map((datum) => ({ name: datum.name, units: datum.units, type: datum.type }));
      const recorded = (standIn.handle.definitions.get(id) ?? []).map((datum) => ({ name: datum.name, units: datum.units ?? '', type: datum.type }));
      assert.ok(recorded.length > 0);
      assert.deepEqual(real, recorded, `definition ${id}`);
    }
    assert.equal([...client.definitions.values()].flat().length, 40);
    // Every value is asked for whether or not it has changed, and none is tagged with a number of its own.
    for (const datum of [...client.definitions.values()].flat()) assert.deepEqual([datum.epsilon, datum.datumId], [0, 0xffff_ffff], datum.name);
    assert.deepEqual(
      client.requests,
      standIn.handle.requests.map((request) => ({ ...request, flags: 0, origin: 0, interval: 0, limit: 0 })),
    );
    assert.deepEqual(client.requests.map((request) => [request.objectId, request.period]), [[0, 2], [0, 4], [0, 4], [0, 4]], 'the user\'s aircraft: every frame, and three times every second');
    assert.deepEqual(client.systemEvents, [{ id: 1, name: 'Pause' }]);
    assert.deepEqual([...client.events], [[10, 'HEADING_BUG_SET']], 'the event that sets the heading bug has a number to be sent by');
    assert.deepEqual([...client.events], [...standIn.handle.events]);

    // The calls in the order they were made, each with the next number.
    const definition = (count: number): number[] => new Array<number>(count).fill(CALL_ADD_TO_DATA_DEFINITION);
    const expected = [
      CALL_OPEN, ...definition(18), CALL_REQUEST_DATA_ON_SIM_OBJECT, ...definition(9), CALL_REQUEST_DATA_ON_SIM_OBJECT, ...definition(5), CALL_REQUEST_DATA_ON_SIM_OBJECT,
      CALL_SUBSCRIBE_TO_SYSTEM_EVENT, ...definition(5), ...definition(3), CALL_REQUEST_DATA_ON_SIM_OBJECT, CALL_MAP_CLIENT_EVENT,
    ];
    assert.deepEqual(client.calls, expected);
    assert.deepEqual(client.sendIds, expected.map((_, index) => index));

    // Fly for a while with everything happening, then look again: nothing more was sent but the questions for the aircraft near.
    await fly(server, link);
    for (let i = 0; i < 5; i++) {
      server.second();
      server.frame();
      server.pause(i % 2 === 0);
      await pause(20);
    }
    assert.deepEqual(client.calls.slice(0, expected.length), expected);
    assert.deepEqual([...new Set(client.calls.slice(expected.length))], [CALL_REQUEST_DATA_ON_SIM_OBJECT_TYPE], 'a link that is not told to set the heading bug sends the simulator nothing but its questions');
    assert.deepEqual(client.writes, [], 'and changes nothing there');
    assert.deepEqual(server.eventsReceived, []);
    assert.deepEqual(client.otherCalls, []);
    assert.deepEqual(client.faults, []);

    await link.disconnect();
    await until(() => client.closed, 'the connection to be closed');
    assert.equal(server.clients.length, 1);
  } finally {
    await link.disconnect();
    await server.close();
  }
});

test('through the real package the heading bug is set in each of the four ways, and read back', { skip }, async () => {
  // What the link sends for the heading bug, as the real package writes it and as the link's own connection lets
  // it through: the stand-in for the simulator reads the bytes by layouts written a second time, from the package's
  // source. It moves its bug for the events and the variable that MSFS moves it for.
  const server = new FakeSimConnectServer();
  await server.listen();
  const lines: string[] = [];
  const link = linkTo(server, { log: (line) => lines.push(line) });
  const seen = collect(link);
  const by = (id: string): AircraftProfile => BUILT_IN_PROFILES.find((profile) => profile.id === id) ?? assert.fail(id);
  /** The once-a-second data goes out until the link passes on where the bug is: the link takes it a few times a second at the most. */
  const readBack = async (degrees: number, tolerance: number = 1e-9): Promise<void> => {
    const deadline = performance.now() + 10_000;
    while (Math.abs((seen.slow.at(-1)?.autopilot.headingBugMag ?? -1) - degrees) > tolerance) {
      if (performance.now() > deadline) assert.fail(`timed out waiting for the bug to be read back on ${degrees}; the link last gave ${seen.slow.at(-1)?.autopilot.headingBugMag}`);
      server.second();
      await pause(40);
    }
  };
  // Frames keep coming, as from a simulator that is flying: a link that hears none for a while takes the simulator for lost.
  const frames = setInterval(() => server.frame(), 20);
  try {
    await link.connect();
    await setUp(server);
    const client = server.client;
    server.second();
    await fly(server, link);
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 77, 'the bug to be read');
    assert.equal(client.writes.length, 0);

    // The stock way: the event with one value, whole degrees.
    link.setHeadingBug(123.4);
    await until(() => client.writes.length === 1, 'the event to arrive');
    assert.deepEqual(client.writes[0], { call: 'transmitClientEvent', event: 'HEADING_BUG_SET', object: 0, value: 123, group: 1, flags: 16 });
    assert.equal(server.values['AUTOPILOT HEADING LOCK DIR'], 123);
    await readBack(123);

    // With a slot number: the event with more values.
    link.useProfile(by('msfs-slot-1'));
    link.setHeadingBug(200.6);
    await until(() => client.writes.length === 2, 'the event with its slot to arrive');
    assert.deepEqual(client.writes[1], { call: 'transmitClientEventEx', event: 'HEADING_BUG_SET', object: 0, value: 201, index: 1, group: 1, flags: 16 });
    await readBack(201);

    // In fine steps.
    link.useProfile(by('msfs-fine'));
    link.setHeadingBug(123.4);
    await until(() => client.writes.length === 3, 'the fine event to arrive');
    assert.deepEqual(client.writes[2], { call: 'transmitClientEvent', event: 'AP_HEADING_BUG_SET_EX1', object: 0, value: 5616, group: 1, flags: 16 });
    await readBack(123.4, 0.012);

    // By writing the variable: one number of eight bytes.
    link.useProfile(by('msfs-direct'));
    link.setHeadingBug(271.456);
    await until(() => client.writes.length === 4, 'the write to arrive');
    assert.deepEqual(client.writes[3], { call: 'setDataOnSimObject', variable: 'AUTOPILOT HEADING LOCK DIR', units: 'degrees', object: 0, value: 271.46 });
    await readBack(271.46);

    // All on the one connection, which the link's own connection never ended, and with nothing the stand-in could not read.
    assert.deepEqual(seen.order(), ['connecting', 'live']);
    assert.equal(server.clients.length, 1);
    assert.deepEqual(client.faults, []);
    assert.deepEqual(client.otherCalls, []);
    assert.deepEqual([...client.events], [[10, 'HEADING_BUG_SET'], [11, 'HEADING_BUG_SET'], [12, 'AP_HEADING_BUG_SET_EX1']]);
    // The requests of the profiles before were ended; the last profile's is the one that runs.
    assert.deepEqual(client.requests.map((request) => request.requestId), [1, 2, 3, 13]);
    assert.deepEqual((client.definitions.get(1_000_003) ?? []).map((datum) => [datum.name, datum.units, datum.type]), [['AUTOPILOT HEADING LOCK DIR', 'degrees', 4]]);
    assert.equal(lines.some((line) => line.includes('stopped on its way')), false, lines.join('\n'));
    assert.equal(link.bugFault, null);
  } finally {
    clearInterval(frames);
    await link.disconnect();
    await server.close();
  }
});

test('Found by review: a command, another profile and another again in one go, and profiles changed hundreds of times: every command arrives and the link is never lost', { skip }, async () => {
  // The link says what it may write the moment it takes up a profile, and what it wrote a moment before is still on its
  // way through its own connection. The connection's check used to hold those bytes against the new profile, refuse
  // them, and end: LINK FAIL, and a heading bug that a test had moved was never put back. And each change of profile
  // cost the connection a definition or two, of which its check follows 256.
  const server = new FakeSimConnectServer();
  await server.listen();
  const lines: string[] = [];
  const link = linkTo(server, { log: (line) => lines.push(line) });
  const seen = collect(link);
  const by = (id: string): AircraftProfile => BUILT_IN_PROFILES.find((profile) => profile.id === id) ?? assert.fail(id);
  const frames = setInterval(() => server.frame(), 20);
  try {
    await link.connect();
    await setUp(server);
    const client = server.client;
    server.second();
    await fly(server, link);
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 77, 'the bug to be read');

    // One command by the stock profile, and at once two other profiles: as when a test of the bug is cut short by a
    // pick from the list, or two picks arrive together.
    link.setHeadingBug(100);
    link.useProfile(by('msfs-fine'));
    link.useProfile(by('msfs-slot-1'));
    link.setHeadingBug(200);
    await until(() => client.writes.length === 2, 'both commands to arrive');
    assert.deepEqual(client.writes[0], { call: 'transmitClientEvent', event: 'HEADING_BUG_SET', object: 0, value: 100, group: 1, flags: 16 });
    assert.deepEqual(client.writes[1], { call: 'transmitClientEventEx', event: 'HEADING_BUG_SET', object: 0, value: 200, index: 1, group: 1, flags: 16 });

    // Back and forth, an event and a written variable in turn, three hundred times, with a command each time.
    /** How often a name was added to a data definition (call 0x0c). */
    const definitions = (): number => client.calls.filter((call) => call === 0x0c).length;
    const before = definitions();
    // Twenty at a time, as fast as the program can make them, and then until they have arrived: what the link wrote is
    // on its way through its own connection, and the test is of the order of things, not of how fast a computer is.
    for (let i = 0; i < 300; i++) {
      link.useProfile(by(i % 2 === 0 ? 'msfs-direct' : 'stock-msfs'));
      link.setHeadingBug(10 + (i % 300));
      if (i % 20 === 19) await until(() => client.writes.length === 2 + i + 1, `the first ${i + 1} of the three hundred commands to arrive`);
    }
    await until(() => client.writes.length === 302, 'three hundred commands more to arrive');
    assert.deepEqual(client.writes.at(-1), { call: 'transmitClientEvent', event: 'HEADING_BUG_SET', object: 0, value: 309, group: 1, flags: 16 });
    assert.ok(definitions() - before <= 4, `${definitions() - before} names were added to definitions for three hundred changes: a profile is set up once on a connection`);
    assert.deepEqual([...new Set(seen.statuses.map((status) => status.state))], ['connecting', 'live'], 'the link was never lost');
    assert.equal(lines.filter((line) => line.includes('stopped on its way')).length, 0, lines.join('\n'));
    assert.deepEqual(client.otherCalls, []);
  } finally {
    clearInterval(frames);
    await link.disconnect();
    await server.close();
  }
});

test('through the real package, an event or a variable that the simulator does not know is said to be unknown, by the number the package gave the request', { skip }, async () => {
  const server = new FakeSimConnectServer();
  server.unknownEvents.add('NO_SUCH_EVENT');
  server.unknown.add('L:NO_SUCH_BUG');
  await server.listen();
  const link = linkTo(server);
  const odd: MsfsProfile = { ...STOCK_MSFS, id: 'file:odd.json', name: 'Odd', file: 'odd.json', bug: { ...STOCK_MSFS.bug, set: { event: 'NO_SUCH_EVENT', unit: 'degrees', index: null }, read: { variable: 'L:NO_SUCH_BUG', units: 'degrees' } } };
  try {
    link.useProfile(odd);
    await link.connect();
    await until(() => server.clients.length === 1 && server.client.requests.length === 4, 'the connection to be set up');
    await until(() => link.capabilities.headingBug === 'none', 'the refusal of the event to be heard');
    assert.equal(link.bugFault, 'MSFS does not know the event NO_SUCH_EVENT');
    assert.deepEqual([...server.client.events], [], 'the simulator gave the event no number');
    assert.deepEqual((server.client.definitions.get(10) ?? []).map((datum) => datum.name), ['AUTOPILOT MASTER', 'AUTOPILOT HEADING LOCK'], 'and left the variable out');
    server.second();
    await fly(server, link);
    link.setHeadingBug(100);
    await pause(50);
    assert.deepEqual(server.client.writes, []);
    assert.equal(link.status.state, 'live');
  } finally {
    await link.disconnect();
    await server.close();
  }
});

test('a call that changes something other than the heading bug does not get past the wire, whatever the wire was told may pass', { skip }, async () => {
  // The link makes no such call. This is the real package making them, on a wire of the link's that lets the
  // heading bug event through: the package's own bytes, held against the guard.
  const real = await import('node-simconnect');
  const server = new FakeSimConnectServer();
  await server.listen();
  try {
    for (const [name, call, what] of [
      ['another event mapped by name', (handle: Package.SimConnectConnection) => handle.mapClientEventToSimEvent(6, 'AP_MASTER'), /^the event "AP_MASTER", which is not the one the heading bug is set by$/],
      ['the event sent with a value that is no heading', (handle: Package.SimConnectConnection) => handle.transmitClientEvent(0, 5, 20_000, 1, 16), /^an event with the value 20000, which is no heading$/],
      ['the event sent to another aircraft', (handle: Package.SimConnectConnection) => handle.transmitClientEvent(7, 5, 90, 1, 16), /^an event for another aircraft than the user\u2019s$/],
      ['an event that has no number', (handle: Package.SimConnectConnection) => handle.transmitClientEventEx(0, 6, 1, 16, 90, 1), /^an event that the link has not named$/],
      ['the event with a third value', (handle: Package.SimConnectConnection) => handle.transmitClientEventEx(0, 5, 1, 16, 90, 1, 4), /^an event with more than two values$/],
      ['a value set on the aircraft', (handle: Package.SimConnectConnection) => handle.setDataOnSimObject(1, 0, []), /^a call to write a value that is 36 bytes long$/],
      ['a flight plan loaded', (handle: Package.SimConnectConnection) => handle.flightPlanLoad('C:\\plan.pln'), /^call 0x3f, which this link does not make$/],
    ] as const) {
      const ends: WireEnd[] = [];
      const wire = await openWire({ host: '127.0.0.1', port: server.port }, { onEnd: (why) => ends.push(why), writes: { events: ['HEADING_BUG_SET'], variables: [] } });
      const { handle } = await real.open('UNS-XLS test', real.Protocol.KittyHawk, { host: wire.host, port: wire.port });
      handle.on('error', () => {});
      const client = server.client;
      // What the wire was told may pass does pass: the event is given a number and sent.
      handle.mapClientEventToSimEvent(5, 'HEADING_BUG_SET');
      handle.transmitClientEvent(0, 5, 90, 1, 16);
      await until(() => client.writes.length === 1, `the heading bug event to arrive (${name})`);
      assert.deepEqual(client.writes[0], { call: 'transmitClientEvent', event: 'HEADING_BUG_SET', object: 0, value: 90, group: 1, flags: 16 }, name);
      assert.equal(ends.length, 0, name);
      const before = [...client.calls];
      call(handle);
      await until(() => ends.length === 1, `the wire to end (${name})`);
      const why = ends[0];
      assert.ok(why && why.kind === 'refused', name);
      assert.match(why.what, what, name);
      await until(() => client.closed, `the connection to close (${name})`);
      assert.deepEqual(client.calls, before, `nothing of it reached the simulator (${name})`);
      assert.deepEqual(client.otherCalls, [], name);
      handle.close();
    }

    // The wire is told of another event, as when another aircraft profile is taken up. What the package wrote a moment
    // before is still on its way to the wire, and passes; once a packet of the new profile has come by, the event that
    // passed before is stopped.
    const ends: WireEnd[] = [];
    const wire = await openWire({ host: '127.0.0.1', port: server.port }, { onEnd: (why) => ends.push(why), writes: { events: ['HEADING_BUG_SET'], variables: [] } });
    const { handle } = await real.open('UNS-XLS test', real.Protocol.KittyHawk, { host: wire.host, port: wire.port });
    handle.on('error', () => {});
    const client = server.client;
    handle.mapClientEventToSimEvent(5, 'HEADING_BUG_SET');
    handle.transmitClientEvent(0, 5, 90, 1, 16);
    await until(() => client.writes.length === 1, 'the heading bug event to arrive');
    handle.transmitClientEvent(0, 5, 91, 1, 16);
    wire.allow({ events: ['AP_HEADING_BUG_SET_EX1'], variables: [] });
    handle.mapClientEventToSimEvent(6, 'AP_HEADING_BUG_SET_EX1');
    handle.transmitClientEvent(0, 6, 4096, 1, 16);
    await until(() => client.writes.length === 3, 'the command given before the change, and the one after it, to arrive');
    assert.deepEqual(client.writes.map((write) => ('event' in write ? [write.event, write.value] : null)), [['HEADING_BUG_SET', 90], ['HEADING_BUG_SET', 91], ['AP_HEADING_BUG_SET_EX1', 4096]]);
    assert.equal(ends.length, 0, 'and the wire holds');
    handle.transmitClientEvent(0, 5, 92, 1, 16);
    await until(() => ends.length === 1, 'the wire to end');
    assert.deepEqual(ends, [{ kind: 'refused', what: 'an event that the link has not named' }]);
    assert.equal(client.writes.length, 3);
    handle.close();
  } finally {
    await server.close();
  }
});

test('a call that would change something in the simulator does not get past a wire that was told nothing may', { skip }, async () => {
  // The link has no such call. This is the real package making three of them on a wire of the link's.
  const real = await import('node-simconnect');
  const server = new FakeSimConnectServer();
  await server.listen();
  try {
    for (const [name, call] of [
      ['an event sent to the aircraft', (handle: Package.SimConnectConnection) => handle.transmitClientEvent(0, 1, 0, 1, 16)],
      ['an event mapped by name', (handle: Package.SimConnectConnection) => handle.mapClientEventToSimEvent(1, 'AP_MASTER')],
      ['a value set on the aircraft', (handle: Package.SimConnectConnection) => handle.setDataOnSimObject(1, 0, [])],
    ] as const) {
      const ends: WireEnd[] = [];
      const wire = await openWire({ host: '127.0.0.1', port: server.port }, { onEnd: (why) => ends.push(why) });
      const { handle } = await real.open('UNS-XLS test', real.Protocol.KittyHawk, { host: wire.host, port: wire.port });
      handle.on('error', () => {});
      const client = server.client;
      call(handle);
      await until(() => ends.length === 1, `the wire to end (${name})`);
      assert.equal(ends[0]?.kind, 'refused', name);
      await until(() => client.closed, `the connection to close (${name})`);
      assert.deepEqual(client.calls, [CALL_OPEN], `nothing but the opening reached the simulator (${name})`);
      assert.deepEqual(client.otherCalls, [], name);
      handle.close();
    }
  } finally {
    await server.close();
  }
});

// ------------------------------------------------------------ what arrives

test('through the real package the aircraft arrives in the contract\'s units and signs', { skip }, async () => {
  const server = new FakeSimConnectServer();
  await server.listen();
  const link = linkTo(server);
  const seen = collect(link);
  try {
    await link.connect();
    await setUp(server);
    // The once-a-second data first, then a frame: the date and the radios are there when the first sample is made.
    server.second();
    await fly(server, link);
    assert.deepEqual(link.status, { state: 'live', detail: '', simulator: 'MSFS 2024 1.9.37', address: `127.0.0.1:${server.port}` });

    const sample = seen.samples[0];
    assert.ok(sample);
    assert.equal(sample.lat, 33 + 56.5 / 60);
    assert.equal(sample.lon, -(117 + 12.3 / 60));
    assert.equal(sample.altitudeFt, 8500);
    assert.equal(sample.heightFt, 7500);
    assert.equal(sample.headingTrue, 90);
    assert.equal(sample.headingMag, 78);
    near(sample.trackTrue, 97.59, 0.01, 'track');
    near(sample.groundSpeedKt, 151.327, 1e-9, 'ground speed');
    assert.equal(sample.tasKt, 150);
    assert.equal(sample.iasKt, 132);
    assert.equal(sample.mach, 0.234);
    assert.equal(sample.verticalSpeedFpm, 500);
    assert.equal(sample.bankDeg, -1.5);
    assert.equal(sample.pitchDeg, 2.5);
    assert.equal(sample.windFromTrue, 0);
    assert.equal(sample.windKt, 20);
    assert.equal(sample.onGround, false);
    assert.equal(sample.paused, false);
    // The date and time are read once a second and run on in between: a moment has gone by since.
    const read = Date.UTC(2027, 1, 14, 20, 15, 30);
    assert.ok(sample.simTime !== null && sample.simTime >= read && sample.simTime < read + 5000, `the simulator's clock: ${sample.simTime}`);

    assert.deepEqual(seen.slow[0], {
      autopilot: { engaged: true, headingMode: true, headingBugMag: 77, bankLimitDeg: 25 },
      radios: { comMhz: [121.5, 132.555], navMhz: [116.9, 114.5], adfKhz: 610, transponderCode: 1200 },
      aircraft: { title: 'Cessna Skyhawk G1000 Asobo', type: 'C172' },
    });

    // The pause arrives as an event, and the next sample carries it.
    server.pause(true);
    await until(() => {
      server.frame();
      return seen.samples.at(-1)?.paused === true;
    }, 'a paused sample');
    server.pause(false);
    await until(() => {
      server.frame();
      return seen.samples.at(-1)?.paused === false;
    }, 'a sample that is not paused');
  } finally {
    await link.disconnect();
    await server.close();
  }
});

test('a variable MSFS refuses is left out, by the number the package gave the request', { skip }, async () => {
  const server = new FakeSimConnectServer();
  server.unknown = new Set(['PLANE ALT ABOVE GROUND', 'AIRSPEED MACH', 'COM ACTIVE FREQUENCY:2', 'ZULU YEAR']);
  await server.listen();
  const lines: string[] = [];
  const link = linkTo(server, { log: (line) => lines.push(line) });
  const seen = collect(link);
  try {
    await link.connect();
    await setUp(server);
    // The exceptions are on their way back; the data that follows them leaves the refused variables out.
    await until(() => lines.filter((line) => line.includes('does not know')).length === 4, 'the four refusals to be heard');
    for (const name of server.unknown) assert.ok(lines.some((line) => line.includes(`MSFS does not know "${name}" (NAME_UNRECOGNIZED)`)), `the log names ${name}`);
    server.second();
    await fly(server, link);
    const sample = seen.samples[0];
    assert.ok(sample);
    assert.equal(sample.heightFt, null);
    assert.equal(sample.mach, null);
    assert.equal(sample.headingTrue, 90, 'what comes after the missing ones is still read as itself');
    assert.equal(sample.verticalSpeedFpm, 500);
    assert.equal(sample.windKt, 20);
    assert.equal(sample.onGround, false);
    assert.equal(sample.simTime, null, 'no year, no date');
    assert.deepEqual(seen.slow[0]?.radios, { comMhz: [121.5, null], navMhz: [116.9, 114.5], adfKhz: 610, transponderCode: 1200 });
    assert.equal(seen.slow[0]?.aircraft.title, 'Cessna Skyhawk G1000 Asobo');
  } finally {
    await link.disconnect();
    await server.close();
  }
});

test('data that arrives in pieces, or several to a piece, is read whole', { skip }, async () => {
  const server = new FakeSimConnectServer();
  await server.listen();
  const link = linkTo(server);
  const seen = collect(link);
  try {
    await link.connect();
    await setUp(server);
    await fly(server, link);
    const client = server.client;

    // One frame's packet in three pieces with a wait between them. Nothing else is on its way: the one
    // frame that was sent has become the one sample there is.
    assert.equal(seen.samples.length, 1);
    server.values['PLANE ALTITUDE'] = 9100;
    const packet = client.dataFor(2);
    client.raw(packet.subarray(0, 5));
    await pause(30);
    client.raw(packet.subarray(5, 61));
    await pause(30);
    assert.equal(seen.samples.length, 1, 'nothing is made of a part');
    client.raw(packet.subarray(61));
    await until(() => seen.samples.length === 2, 'the sample');
    assert.equal(seen.samples[1]?.altitudeFt, 9100);

    // The once-a-second data and a frame in one piece.
    server.values['AUTOPILOT HEADING LOCK DIR'] = 271;
    server.values['PLANE ALTITUDE'] = 9200;
    // Long enough after the last sample that this one is not thinned out as too soon.
    await pause(30);
    client.raw(Buffer.concat([client.dataFor(4), client.dataFor(2)]));
    await until(() => seen.samples.at(-1)?.altitudeFt === 9200 && seen.slow.at(-1)?.autopilot.headingBugMag === 271, 'both to be read');
  } finally {
    await link.disconnect();
    await server.close();
  }
});

// -------------------------------------------- losing MSFS and finding it

test('MSFS says goodbye, drops the connection, or goes quiet: lost each time, found again, and nothing left open', { skip }, async () => {
  for (const [how, detail] of [
    ['goodbye', /^MSFS has closed$/],
    ['drop', /^the connection to MSFS was closed$/],
    ['silence', /^no data from MSFS for \d+ s$/],
  ] as const) {
    const server = new FakeSimConnectServer();
    await server.listen();
    const link = linkTo(server);
    const seen = collect(link);
    try {
      await link.connect();
      await setUp(server);
      await fly(server, link);
      const first = server.client;

      if (how === 'goodbye') server.quit();
      else if (how === 'drop') first.drop();
      await until(() => link.status.state === 'stale', `the loss to be noticed (${how})`);
      assert.match(link.status.detail, detail, how);
      await until(() => first.closed, `the first connection to be closed (${how})`);

      await setUp(server, 2);
      await fly(server, link);
      assert.deepEqual(seen.order(), ['connecting', 'live', 'stale', 'live'], how);
      assert.equal(server.open.length, 1, `one connection, not two (${how})`);
    } finally {
      await link.disconnect();
      await server.close();
    }
  }
});

test('Found by review: MSFS says goodbye and closes in the same moment, and the link says that MSFS has closed', { skip }, async () => {
  // What a simulator that is being shut down does. The link said "the connection to MSFS was closed" nine
  // times of fifteen: the end of the connection was noticed before the package had passed the goodbye on.
  const server = new FakeSimConnectServer();
  await server.listen();
  const link = linkTo(server, { retryMs: 20 });
  try {
    await link.connect();
    for (let round = 1; round <= 15; round++) {
      await setUp(server, round);
      await fly(server, link);
      const said: string[] = [];
      const stop = link.onStatus((status) => {
        if (status.state === 'stale') said.push(status.detail);
      });
      server.quit();
      server.client.end();
      await until(() => said.length > 0, `the loss to be noticed (round ${round})`);
      stop();
      assert.equal(said[0], 'MSFS has closed', `round ${round}`);
    }
  } finally {
    await link.disconnect();
    await server.close();
  }
});

test('Found by review: a simulator\'s end that repeats itself without end does not fill the log or the listeners', { skip }, async () => {
  // Well-formed packets, so the wire passes them on, as it should. One refusal repeated wrote 1.5 million
  // log lines in four seconds, and the once-a-second data sent flat out reached every listener 290,000 times
  // a second.
  const server = new FakeSimConnectServer();
  server.unknown = new Set(['PLANE ALT ABOVE GROUND']);
  await server.listen();
  const lines: string[] = [];
  // The link's watch for silence is set far off. With the 300 ms of the other tests, a computer busy
  // enough to take longer than that over the 20,000 packets below had the link give the connection up
  // as silent and open another, on which the one frame this test sends never came: the test then
  // waited for a link that could not go live. What is tried here is the flood, not the watch.
  const link = linkTo(server, { log: (line) => lines.push(line), staleAfterMs: 60_000 });
  const seen = collect(link);
  try {
    await link.connect();
    await setUp(server);
    const client = server.client;
    // The opening is packet 0 and the variables follow in order: the height above ground is packet 4.
    for (let i = 0; i < 20_000; i++) client.exception(7, 4, 2);
    server.second();
    await fly(server, link);
    assert.equal(lines.filter((line) => line.includes('does not know')).length, 1, 'the refusal is written once');
    assert.ok(lines.filter((line) => line.includes('MSFS reported')).length <= 5, 'and of the repeats, a few');
    assert.equal(seen.samples[0]?.heightFt, null);
    assert.equal(seen.samples[0]?.headingTrue, 90, 'the variable was dropped once: the rest is still lined up');

    // The once-a-second data, two thousand times in a moment, then a frame that marks the end of it.
    const before = seen.slow.length;
    for (let i = 0; i < 2000; i++) server.second();
    server.values['PLANE ALTITUDE'] = 9300;
    await pause(30);
    await until(() => {
      server.frame();
      return seen.samples.at(-1)?.altitudeFt === 9300;
    }, 'the frame after the flood');
    assert.ok(seen.slow.length - before <= 3, `${seen.slow.length - before} states were passed on out of 2000`);
  } finally {
    await link.disconnect();
    await server.close();
  }
});

test('MSFS is not running yet: the link says so, keeps trying, and connects when it starts', { skip }, async () => {
  // A port with nothing behind it for now.
  const holder = createServer();
  await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve));
  const port = (holder.address() as AddressInfo).port;
  await new Promise<void>((resolve) => holder.close(() => resolve()));

  const server = new FakeSimConnectServer();
  const link = new MsfsLink({ host: '127.0.0.1', port, rateHz: 100, staleAfterMs: 300, retryMs: 60, openTimeoutMs: 1000 });
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => link.status.detail === `MSFS is not answering at 127.0.0.1:${port}`, 'the link to say that nothing answers');
    await pause(200);
    assert.equal(link.status.state, 'connecting');
    await server.listen(port);
    await setUp(server);
    await fly(server, link);
    assert.deepEqual(seen.order(), ['connecting', 'live']);
  } finally {
    await link.disconnect();
    await server.close();
  }
});

test('something takes the connection and says nothing: given up after the time allowed, and not left open', { skip }, async () => {
  const server = new FakeSimConnectServer();
  server.answering = false;
  await server.listen();
  const link = linkTo(server, { openTimeoutMs: 250 });
  try {
    await link.connect();
    await until(() => server.clients.length >= 3, 'three attempts');
    assert.equal(link.status.state, 'connecting');
    assert.equal(link.status.detail, `MSFS is not answering at 127.0.0.1:${server.port}`);
    assert.ok(server.open.length <= 1, `${server.open.length} connections open after ${server.clients.length} attempts: an attempt that is given up is closed`);
    // It was MSFS after all, still starting.
    server.answering = true;
    await until(() => server.client.requests.length === 4 && server.client.systemEvents.length === 1, 'the connection to be set up');
    await fly(server, link);
  } finally {
    await link.disconnect();
    await server.close();
  }
});

// ------------------------------------------------- what is not SimConnect

test('whatever answers at the address, the program goes on, and the link says that it is not MSFS', { skip }, async () => {
  // Each of these was tried with the package reading the network itself. The first five stopped the whole
  // program; the web server took five seconds to be given up; the last took the process to 830 MB.
  const beforeOpening: Array<[string, (client: FakeSimConnectServer['client']) => void]> = [
    ['a length of nothing', (client) => client.raw(Buffer.from([0, 0, 0, 0, 1, 2, 3, 4]))],
    ['a negative length', (client) => client.raw(Buffer.from([0xff, 0xfd, 0x18, 0xff, 0xfd, 0x20]))],
    ['the answer to the opening, cut short', (client) => client.send(RECV_OPEN, Buffer.alloc(20))],
    ['a web server', (client) => client.raw(Buffer.from('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'))],
  ];
  const afterOpening: Array<[string, (client: FakeSimConnectServer['client']) => void]> = [
    ['data too short to say what it is for', (client) => client.send(RECV_SIMOBJECT_DATA, Buffer.alloc(8))],
    ['a length shorter than the front of a packet', (client) => client.raw(Buffer.from([8, 0, 0, 0, 0, 0, 0, 0]))],
    ['a packet that claims two gigabytes, and megabytes after it', (client) => {
      client.raw(Buffer.from([0xff, 0xff, 0xff, 0x7f]));
      for (let i = 0; i < 100; i++) client.raw(Buffer.alloc(65_536, 1));
    }],
  ];

  for (const [name, send] of beforeOpening) {
    const server = new FakeSimConnectServer();
    server.answering = false;
    let bad = true;
    server.onClient = (client) => {
      if (bad) setTimeout(() => send(client), 20);
    };
    await server.listen();
    const lines: string[] = [];
    const link = linkTo(server, { log: (line) => lines.push(line) });
    try {
      await link.connect();
      await until(() => link.status.detail === `what answers at 127.0.0.1:${server.port} is not MSFS`, `the link to say so (${name})`);
      assert.equal(link.status.state, 'connecting', name);
      assert.ok(lines.some((line) => /what answered at 127\.0\.0\.1:\d+ sent a packet .*; that is not SimConnect, and the connection was ended$/.test(line)), `${name}: ${lines.join(' | ')}`);
      // The same address answers properly next time: the link is none the worse.
      bad = false;
      server.answering = true;
      await until(() => server.client.requests.length === 4 && server.client.systemEvents.length === 1, `the connection to be set up (${name})`);
      await fly(server, link);
    } finally {
      await link.disconnect();
      await server.close();
    }
  }

  for (const [name, send] of afterOpening) {
    const server = new FakeSimConnectServer();
    await server.listen();
    const link = linkTo(server);
    const seen = collect(link);
    try {
      await link.connect();
      await setUp(server);
      await fly(server, link);
      const first = server.client;
      send(first);
      await until(() => link.status.detail === `what answers at 127.0.0.1:${server.port} is not MSFS`, `the link to say so (${name})`);
      assert.equal(link.status.state, 'stale', name);
      // The connection is gone at once: there is nowhere for more to arrive, and nothing is collected.
      await until(() => first.closed, `the connection to be closed (${name})`);
      await setUp(server, 2);
      await fly(server, link);
      assert.deepEqual(seen.order(), ['connecting', 'live', 'stale', 'live'], name);
    } finally {
      await link.disconnect();
      await server.close();
    }
  }
});

test('MSFS on this computer is reached through its pipe, and a damaged SimConnect.cfg where the program was started does no harm', { skip }, async () => {
  // Left to look for MSFS itself, the package reads SimConnect.cfg from the folder the program was started in
  // (and from the home folder) before anything else, and a damaged one stopped the whole program. The link does
  // not let it look: it connects to the pipe itself. This runs the link as a program of its own, started in a
  // folder with such a file (test/support/msfs-local-child.ts).
  const folder = mkdtempSync(path.join(tmpdir(), 'uw-'));
  writeFileSync(path.join(folder, 'SimConnect.cfg'), '[SimConnect]\nProtocol=IPv4\nAddress=127.0.0.1\nPort=not a number\n');
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\uns-xls-test-${process.pid}` : path.join(folder, 'sim');
  try {
    const child = spawn(process.execPath, [path.resolve(import.meta.dirname, 'support/msfs-local-child.ts'), pipe], { cwd: folder, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    assert.equal(code, 0, `the program stopped: ${err.slice(0, 800)}`);
    const result = JSON.parse(out) as { status: LinkStatus; lines: string[]; calls: number };
    assert.deepEqual(result.status, { state: 'live', detail: '', simulator: 'MSFS 2024 1.9.37', address: null });
    assert.ok(result.lines.includes('MSFS SIMCONNECT: the simulator was reached through the SimConnect pipe'), result.lines.join(' | '));
    assert.equal(result.calls, 47, 'the opening, 40 variables, four requests, the pause event and the number for the heading bug event');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
