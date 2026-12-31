/**
 * Other aircraft from MSFS: asked for once a second through the link's own checked
 * connection, against a stand-in for the node-simconnect package, and through the real
 * package against a stand-in for the simulator's end of the connection.
 *
 * What neither can show is what MSFS answers: whether the user's own aircraft is among the
 * aeroplanes, what comes when there is none of a kind, and what other people's aircraft look
 * like.
 */

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

import type { OtherAircraft } from '../src/core/sim/types.ts';
import { MsfsLink } from '../src/host/simlink/msfs.ts';
import { FARTHEST_REQUEST_M, WriteGuard } from '../src/host/simlink/msfs-wire.ts';
import { FakeSimConnect, otherAt, TYPE_AIRCRAFT, TYPE_HELICOPTER } from './support/fake-simconnect.ts';
import { FakeSimConnectServer } from './support/fake-simconnect-server.ts';

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, what: string, limitMs: number = 10_000): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await pause(3);
  }
}

/** The user's own aircraft in the stand-ins: N 33 56.50 W 117 12.30, 8,500 feet. */
const OWN = { lat: 33 + 56.5 / 60, lon: -(117 + 12.3 / 60), altitude: 8500 };

/** A link to the stand-in, live, with what it says of others. */
async function flying(msfs: FakeSimConnect, extra: ConstructorParameters<typeof MsfsLink>[0] = {}): Promise<{ link: MsfsLink; reports: OtherAircraft[][]; lines: string[]; keep(): void; end(): Promise<void> }> {
  const lines: string[] = [];
  const link = new MsfsLink({ host: '192.168.1.30', port: 5111, load: async () => msfs.api, wire: msfs.wire, rateHz: 100, staleAfterMs: 400, retryMs: 40, othersEveryMs: 20, log: (line) => lines.push(line), ...extra });
  const reports: OtherAircraft[][] = [];
  link.onTraffic((others) => reports.push([...others]));
  await link.connect();
  await until(() => msfs.handles.length > 0 && msfs.handle.requests.length === 4, 'the connection to be set up');
  // Frames go on arriving, as from a simulator that runs.
  const timer = setInterval(() => msfs.frame(), 10);
  await until(() => link.status.state === 'live', 'the link to go live');
  return {
    link, reports, lines,
    keep: () => clearInterval(timer),
    end: async () => {
      clearInterval(timer);
      await link.disconnect();
    },
  };
}

test('every aeroplane and helicopter near is passed on once a second, without the user\'s own', async () => {
  const msfs = new FakeSimConnect();
  msfs.others = [otherAt(40, 34, -117, 12_000), otherAt(41, 34.1, -117.1, 1250, { 'SIM ON GROUND': 1 }), otherAt(50, 33.9, -117.2, 9000, {}, 'helicopter')];
  const { link, reports, lines, end } = await flying(msfs);
  try {
    assert.deepEqual([link.capabilities.traffic, link.capabilities.rain], [true, undefined], 'MSFS says of no place but the user\'s own whether it rains there');
    await until(() => reports.length >= 3, 'three reports');
    assert.deepEqual(
      [...(reports.at(-1) ?? [])].sort((a, b) => a.id - b.id),
      [
        { id: 40, lat: 34, lon: -117, altitudeFt: 12_000, onGround: false, threat: null },
        { id: 41, lat: 34.1, lon: -117.1, altitudeFt: 1250, onGround: true, threat: null },
        { id: 50, lat: 33.9, lon: -117.2, altitudeFt: 9000, onGround: false, threat: null },
      ],
    );
    const [helicopters, aeroplanes] = msfs.handle.nearRequests;
    assert.deepEqual([helicopters?.type, aeroplanes?.type], [TYPE_HELICOPTER, TYPE_AIRCRAFT]);
    assert.ok((aeroplanes?.radius ?? 0) > 40 * 1852 && (aeroplanes?.radius ?? 0) <= 200_000, 'farther than the traffic computer hears, and no farther than MSFS allows');
    assert.equal(helicopters?.definitionId, aeroplanes?.definitionId);
    assert.deepEqual(msfs.handle.writes, []);
    assert.equal(lines.filter((line) => line.includes('other aircraft within 80 km: MSFS gave 3 aeroplanes')).length, 1, lines.join('\n'));
  } finally {
    await end();
  }
});

test('an empty sky is said to be one: MSFS answers with the user\'s own aircraft alone, with nothing, or that there are none', async () => {
  const msfs = new FakeSimConnect();
  const { reports, end } = await flying(msfs);
  try {
    await until(() => reports.length >= 2, 'reports');
    assert.deepEqual(reports.at(-1), []);
    // Not a word in answer: with the next question the last one is over.
    msfs.answersNear = false;
    await pause(30);
    const before = reports.length;
    await until(() => reports.length >= before + 2, 'reports without an answer');
    assert.deepEqual(reports.at(-1), []);
    // An answer that counts none and has no values.
    const nothing = { readFloat64: () => assert.fail('there is nothing to read'), readString32: () => '', readString256: () => '' };
    const counted = reports.length;
    msfs.handle.emit('simObjectDataByType', { requestID: 5, objectID: 0, defineID: 4, entryNumber: 0, outOf: 0, data: nothing });
    assert.equal(reports.length, counted + 1);
    assert.deepEqual(reports.at(-1), []);
  } finally {
    await end();
  }
});

test('one that is where the user\'s own aircraft is, is the user\'s own under another number; one at nowhere is none', async () => {
  const msfs = new FakeSimConnect();
  // Another person in a multiplayer flight, whom MSFS gives with the user's own position; one with none; one that flies close beside.
  msfs.others = [otherAt(60, OWN.lat, OWN.lon, OWN.altitude), otherAt(61, 0, 0, 0), otherAt(62, OWN.lat + 0.05 / 60, OWN.lon, OWN.altitude), otherAt(63, OWN.lat, OWN.lon, OWN.altitude + 500), otherAt(64, Number.NaN, 0, 0), otherAt(65, 95, 0, 0), otherAt(66, 10, 200, 0), otherAt(67, 10, Number.NaN, 0)];
  // On the equator, and at Greenwich, there are aircraft; one says of itself that it is the user's own; one has no height that is a number.
  msfs.others.push(otherAt(70, 0, 100, 9000), otherAt(71, 51, 0, 9000), otherAt(72, 34, -117, 9000, { 'IS USER SIM': 1 }), otherAt(73, 34, -117, Number.NaN));
  const { reports, end } = await flying(msfs);
  try {
    await until(() => reports.length >= 2, 'reports');
    assert.deepEqual(reports.at(-1)?.map(({ id, altitudeFt }) => [id, altitudeFt]), [[62, OWN.altitude], [63, OWN.altitude + 500], [70, 9000], [71, 9000], [73, null]]);
  } finally {
    await end();
  }
});

test('an answer that comes in part is passed on with the next question, and one that comes late is left out', async () => {
  const msfs = new FakeSimConnect();
  msfs.answersNear = false;
  msfs.others = [otherAt(40, 34, -117, 12_000), otherAt(41, 34.1, -117.1, 11_000)];
  const { reports, end } = await flying(msfs, { othersEveryMs: 60 });
  try {
    await until(() => msfs.handle.nearRequests.length >= 2, 'the first question');
    const begun = reports.length;
    // The user's own and one other come; the second is lost.
    msfs.handle.answerNear(5, 4, TYPE_AIRCRAFT, 2);
    assert.equal(reports.length, begun, 'not yet whole');
    await until(() => reports.length > begun, 'the next question');
    assert.deepEqual(reports.at(-1)?.map(({ id }) => id), [40]);
    msfs.handle.answerNear(5, 4, TYPE_AIRCRAFT);
    assert.deepEqual(reports.at(-1)?.map(({ id }) => id), [40, 41]);
    const whole = reports.length;
    msfs.handle.answerNear(5, 4, TYPE_AIRCRAFT);
    assert.equal(reports.length, whole, 'nobody asked for this one');
  } finally {
    await end();
  }
});

test('an answer that the next question cuts in two loses nobody, and tells of nobody twice', async () => {
  // A network does this when the two come close together: Linux holds back all but the first of many small packets
  // until that one is confirmed, for some 40 ms.
  const msfs = new FakeSimConnect();
  msfs.answersNear = false;
  msfs.others = [otherAt(40, 34, -117, 12_000), otherAt(41, 34.1, -117.1, 11_000), otherAt(42, 34.2, -117.2, 10_000)];
  const { reports, end } = await flying(msfs, { othersEveryMs: 60 });
  try {
    await until(() => msfs.handle.nearRequests.length >= 2, 'the first question');
    const begun = reports.length;
    // The user's own and one other come before the next question, the other two after it, and the answer to that one close behind.
    msfs.handle.answerNear(5, 4, TYPE_AIRCRAFT, 2);
    await until(() => reports.length > begun, 'the next question');
    msfs.handle.answerNear(5, 4, TYPE_AIRCRAFT, Number.POSITIVE_INFINITY, 2);
    msfs.handle.answerNear(5, 4, TYPE_AIRCRAFT);
    assert.deepEqual(reports.slice(begun).filter(({ length }) => length > 0).map((report) => report.map(({ id }) => id)), [[40], [41, 42]]);
  } finally {
    await end();
  }
});

test('nothing is asked before there is an aircraft, nor after it is gone', async () => {
  const msfs = new FakeSimConnect();
  msfs.values['PLANE LATITUDE'] = 0;
  msfs.values['PLANE LONGITUDE'] = 0;
  const link = new MsfsLink({ host: '192.168.1.30', port: 5111, load: async () => msfs.api, wire: msfs.wire, rateHz: 100, staleAfterMs: 5000, retryMs: 40, othersEveryMs: 10 });
  try {
    await link.connect();
    await until(() => msfs.handles.length > 0 && msfs.handle.requests.length === 4, 'the connection');
    msfs.frame();
    await pause(60);
    assert.deepEqual([link.status.state, msfs.handle.nearRequests.length], ['connecting', 0], 'at the menus');
    msfs.values['PLANE LATITUDE'] = OWN.lat;
    msfs.values['PLANE LONGITUDE'] = OWN.lon;
    msfs.frame();
    await until(() => msfs.handle.nearRequests.length > 0, 'the first question');
    const first = msfs.handle;
    first.emit('quit');
    await until(() => msfs.handles.length === 2 && msfs.handle.requests.length === 4, 'another connection');
    const asked = first.nearRequests.length;
    await pause(50);
    assert.deepEqual([first.nearRequests.length, msfs.handle.nearRequests.length], [asked, 0]);
  } finally {
    await link.disconnect();
  }
});

test('an MSFS that refuses the question is asked no more on that connection, and everything else goes on', async () => {
  const msfs = new FakeSimConnect();
  msfs.refusesNear = true;
  const { link, reports, lines, end } = await flying(msfs);
  try {
    await until(() => lines.some((line) => line.includes('MSFS does not give the other aircraft (UNRECOGNIZED_ID)')), 'the line in the log');
    const asked = msfs.handle.nearRequests.length;
    await pause(80);
    assert.deepEqual([msfs.handle.nearRequests.length, reports.length, link.status.state], [asked, 0, 'live']);
    assert.equal(lines.filter((line) => line.includes('does not give the other aircraft')).length, 1);
  } finally {
    await end();
  }
});

test('a variable that MSFS does not know is left out, and the others stay lined up', async () => {
  const msfs = new FakeSimConnect();
  msfs.unknown.add('SIM ON GROUND');
  msfs.others = [otherAt(40, 34, -117, 12_000, { 'SIM ON GROUND': 1 })];
  const { reports, end } = await flying(msfs);
  try {
    await until(() => reports.length > 0, 'a report');
    assert.deepEqual(reports.at(-1), [{ id: 40, lat: 34, lon: -117, altitudeFt: 12_000, onGround: false, threat: null }], 'and the user\'s own is still known by the variable behind it');
  } finally {
    await end();
  }
});

test('the connection lets the question through for aircraft within the distance MSFS answers for, and for nothing else', () => {
  const guard = new WriteGuard();
  const request = (radius: number, type: number, bytes = 16): Buffer => {
    const packet = Buffer.alloc(16 + bytes);
    [5, 4, radius, type].forEach((value, index) => packet.writeUInt32LE(value, 16 + index * 4));
    return packet;
  };
  assert.equal(guard.check(0x0f, request(80_000, 2)), null);
  assert.equal(guard.check(0x0f, request(FARTHEST_REQUEST_M, 3)), null);
  assert.equal(guard.check(0x0f, request(FARTHEST_REQUEST_M + 1, 2)), 'a request for data on objects within 200001 metres, which is more than MSFS allows');
  for (const type of [0, 1, 4, 5, 6, 8]) assert.equal(guard.check(0x0f, request(80_000, type)), `a request for data on objects of the kind ${type}, which are no aircraft`);
  assert.equal(guard.check(0x0f, request(80_000, 2, 20)), 'a call to request data on the objects near that is 36 bytes long');
});

const installed = (() => {
  try {
    createRequire(import.meta.url).resolve('node-simconnect');
    return true;
  } catch {
    return false;
  }
})();

test('through the real package: two hundred others in one answer, and the heading bug beside them', { skip: installed ? false : 'node-simconnect is not installed' }, async () => {
  const server = new FakeSimConnectServer();
  await server.listen();
  server.others = Array.from({ length: 200 }, (_, index) => otherAt(100 + index, 33 + index / 200, -117 - index / 400, 3000 + index * 100, {}, index % 10 === 0 ? 'helicopter' : 'aircraft'));
  // Asked for far enough apart for an answer to come whole over a real connection, also where that holds small packets back (see "cuts in two").
  const link = new MsfsLink({ host: '127.0.0.1', port: server.port, rateHz: 100, staleAfterMs: 1000, retryMs: 60, openTimeoutMs: 1000, othersEveryMs: 300 });
  const reports: OtherAircraft[][] = [];
  link.onTraffic((others) => reports.push([...others]));
  try {
    await link.connect();
    await until(() => server.clients.length > 0 && server.client.requests.length === 4 && server.client.events.size === 1, 'the connection to be set up');
    server.frame();
    await until(() => reports.some(({ length }) => length === server.others.length), 'a report of all of them');
    const whole = [...(reports.find(({ length }) => length === server.others.length) ?? [])].sort((a, b) => a.id - b.id);
    assert.deepEqual(whole, server.others.map(({ id, values }) => ({ id, lat: values['PLANE LATITUDE'], lon: values['PLANE LONGITUDE'], altitudeFt: values['PLANE ALTITUDE'], onGround: false, threat: null })));
    link.setHeadingBug(123);
    await until(() => server.values['AUTOPILOT HEADING LOCK DIR'] === 123, 'the heading bug');
    assert.deepEqual([server.client.faults, server.client.otherCalls], [[], []]);
    assert.equal(link.status.state, 'live');
  } finally {
    await link.disconnect();
    await server.close();
  }
});
