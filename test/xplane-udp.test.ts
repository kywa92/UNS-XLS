/**
 * X-Plane over UDP: the packets (src/host/simlink/xplane-packets.ts), the
 * beacon listener, and the link itself against a stand-in for X-Plane that
 * answers with hand-built packets (test/support/fake-xplane.ts).
 *
 * None of this has met a real X-Plane. What these tests pin down is that the
 * link does what the documented layouts ask, recovers when the simulator goes
 * away and comes back, and is not upset by anything a stranger sends.
 */

import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { test } from 'node:test';

import type { LinkStatus, OwnshipSample, SimLink, SlowState } from '../src/core/sim/types.ts';
import { XPlaneBeaconListener } from '../src/host/simlink/xplane-beacon.ts';
import type { BeaconSource, FoundXPlane } from '../src/host/simlink/xplane-beacon.ts';
import { drefRequest, parseBeacon, parseRpos, parseRref, rposRequest, rrefRequest, xplaneName } from '../src/host/simlink/xplane-packets.ts';
import { XPlaneUdpLink } from '../src/host/simlink/xplane-udp.ts';
import { XPLANE_VALUES, XPlaneValues } from '../src/host/simlink/xplane-values.ts';
import { beaconPacket, DEMO_AIRCRAFT, FakeXPlane, rposPacket, rrefPacket } from './support/fake-xplane.ts';

async function until(condition: () => boolean, what: string, limitMs: number = 10_000): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function collect(link: SimLink): { statuses: LinkStatus[]; samples: OwnshipSample[]; slow: SlowState[]; states(): string[] } {
  const seen = { statuses: [] as LinkStatus[], samples: [] as OwnshipSample[], slow: [] as SlowState[], states: () => seen.statuses.map((status) => status.state) };
  link.onStatus((status) => seen.statuses.push(status));
  link.onOwnship((sample) => seen.samples.push(sample));
  link.onSlow((state) => seen.slow.push(state));
  return seen;
}

/** A link with short timings, pointed at the stand-in. */
function linkTo(xplane: FakeXPlane, extra: ConstructorParameters<typeof XPlaneUdpLink>[0] = {}): XPlaneUdpLink {
  return new XPlaneUdpLink({ host: '127.0.0.1', port: xplane.port, rateHz: 50, staleAfterMs: 150, askEveryMs: 60, resubscribeMs: 200, ...extra });
}

function near(actual: number | null | undefined, expected: number, tolerance: number, what: string): void {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= tolerance, `${what}: ${actual} should be within ${tolerance} of ${expected}`);
}

// ----------------------------------------------------------------- packets

test('requests are laid out as X-Plane expects them', () => {
  assert.deepEqual([...rposRequest(20)], [...Buffer.from('RPOS\x0020\0', 'latin1')]);
  assert.deepEqual([...rposRequest(0)], [...Buffer.from('RPOS\x000\0', 'latin1')]);

  const request = rrefRequest(2, 7, 'sim/flightmodel/position/mag_psi');
  assert.equal(request.length, 413);
  assert.equal(request.toString('latin1', 0, 5), 'RREF\0');
  assert.equal(request.readInt32LE(5), 2, 'times a second');
  assert.equal(request.readInt32LE(9), 7, 'our index');
  assert.equal(request.toString('latin1', 13, 13 + 32), 'sim/flightmodel/position/mag_psi');
  assert.ok(request.subarray(13 + 32).every((byte) => byte === 0), 'the name is padded with zeros to 400 bytes');
  assert.throws(() => rrefRequest(1, 1, 'x'.repeat(400)), /too long/);
});

test('the one packet that changes anything in X-Plane sets a dataref; this program has none that runs a command', async () => {
  // Two packets can change something in X-Plane: DREF sets a dataref, and CMND runs a command (presses a button). The
  // link sets the heading bug with the first. The second does not exist here, so nothing can switch an autopilot on.
  const packets = await import('../src/host/simlink/xplane-packets.ts');
  const exported = Object.keys(packets);
  assert.deepEqual(exported.filter((name) => /dref|write|set/i.test(name)), ['drefRequest']);
  assert.doesNotMatch(exported.join(' ').toLowerCase(), /cmnd|command/);

  const packet = drefRequest('sim/cockpit2/autopilot/heading_dial_deg_mag_pilot', 123.4);
  assert.equal(packet.length, 509);
  assert.equal(packet.toString('latin1', 0, 5), 'DREF\0');
  assert.equal(packet.readFloatLE(5), Math.fround(123.4), 'the value, as the 4-byte float X-Plane takes every value as');
  assert.equal(packet.toString('latin1', 9, 9 + 49), 'sim/cockpit2/autopilot/heading_dial_deg_mag_pilot');
  assert.ok(packet.subarray(9 + 49).every((byte) => byte === 0), 'the name ends in a zero, and zeros fill its 500 bytes');
  assert.throws(() => drefRequest('x'.repeat(500), 1), /too long/);
  assert.throws(() => drefRequest('sim/some/dataref', Number.NaN), /only be set to a number/);
  assert.throws(() => drefRequest('sim/some/dataref', Number.POSITIVE_INFINITY), /only be set to a number/);
});

test('a position packet is read as the layout says, and anything else is refused', () => {
  const read = parseRpos(rposPacket(DEMO_AIRCRAFT));
  assert.ok(read);
  assert.equal(read.lat, DEMO_AIRCRAFT.lat, 'latitude and longitude are doubles: nothing is lost');
  assert.equal(read.lon, DEMO_AIRCRAFT.lon);
  assert.equal(read.elevationM, 2590.8);
  near(read.aglM, 2286, 1e-3, 'height');
  near(read.headingTrue, 90, 1e-6, 'heading');
  near(read.pitchDeg, 2.5, 1e-6, 'pitch');
  near(read.rollDeg, -1.5, 1e-6, 'roll');
  near(read.eastMps, 77.1666, 1e-3, 'east');
  near(read.southMps, 10.2889, 1e-3, 'south');
  near(read.upMps, 2.54, 1e-6, 'up');
  // The fifth byte differs between versions of X-Plane; only the four letters count.
  assert.ok(parseRpos(rposPacket(DEMO_AIRCRAFT, 0)));

  assert.equal(parseRpos(rposPacket(DEMO_AIRCRAFT).subarray(0, 68)), null, 'a byte short');
  assert.equal(parseRpos(Buffer.alloc(0)), null);
  assert.equal(parseRpos(Buffer.from('RPOS')), null);
  assert.equal(parseRpos(rrefPacket([[1, 2]])), null, 'another kind of packet');
  assert.equal(parseRpos(rposPacket({ ...DEMO_AIRCRAFT, lat: 91 })), null, 'not a latitude');
  assert.equal(parseRpos(rposPacket({ ...DEMO_AIRCRAFT, lon: Number.NaN })), null);
  assert.equal(parseRpos(rposPacket({ ...DEMO_AIRCRAFT, headingTrue: Number.POSITIVE_INFINITY })), null);
});

test('a dataref packet gives pairs of index and value', () => {
  assert.deepEqual(parseRref(rrefPacket([[1, 78], [9, 0], [14, 121_500]])), [{ index: 1, value: 78 }, { index: 9, value: 0 }, { index: 14, value: 121_500 }]);
  assert.deepEqual(parseRref(rrefPacket([[3, 1.5]], 0x4f)), [{ index: 3, value: 1.5 }], 'whatever the fifth byte is');
  assert.deepEqual(parseRref(rrefPacket([])), []);
  // A packet cut off in the middle of a pair gives the whole pairs before the cut.
  assert.deepEqual(parseRref(rrefPacket([[1, 2], [3, 4]]).subarray(0, 18)), [{ index: 1, value: 2 }]);
  assert.deepEqual(parseRref(rrefPacket([[1, Number.NaN], [2, 5]])), [{ index: 2, value: 5 }], 'a value that is not a number is dropped');
  assert.equal(parseRref(rposPacket(DEMO_AIRCRAFT)), null);
  assert.equal(parseRref(Buffer.from('RRE')), null);
});

test('a beacon says which X-Plane it is and where it listens', () => {
  const beacon = parseBeacon(beaconPacket({ port: 49000, version: 120405, computer: 'SIM-PC' }));
  assert.deepEqual(beacon, { application: 1, version: 120405, role: 1, port: 49000, computer: 'SIM-PC' });
  assert.equal(parseBeacon(beaconPacket({ port: 49010, minor: 1, computer: 'OLD' }))?.computer, 'OLD', 'the older beacon has no second port after the name');
  assert.equal(parseBeacon(beaconPacket({ port: 49000, computer: 'x'.repeat(200) }))?.computer.length, 64, 'a name is not taken at any length');

  assert.equal(parseBeacon(Buffer.from('BECN\0')), null);
  assert.equal(parseBeacon(Buffer.from('HELLO THIS IS NOT A BEACON AT ALL')), null);
  assert.equal(parseBeacon(beaconPacket({ port: 0 })), null, 'no port, no simulator');
  const otherFormat = beaconPacket({ port: 49000 });
  otherFormat.writeUInt8(2, 5);
  assert.equal(parseBeacon(otherFormat), null, 'a beacon format this program does not know');

  assert.equal(xplaneName(120405), 'X-Plane 12');
  assert.equal(xplaneName(104014), 'X-Plane 10');
  assert.equal(xplaneName(7), 'X-Plane');
});

// --------------------------------------------------------- date and time

/** A reading of X-Plane's clock, a second after the one before: the time of day, and the day of the year if it gives one. */
function clockOf(values: XPlaneValues, wall: Date): (timeOfDay: string, day?: number) => string {
  let now = 10_000;
  return (timeOfDay, day) => {
    now += 1000;
    const [hours, minutes, seconds] = timeOfDay.split(':').map(Number);
    values.set('zuluSeconds', (hours ?? 0) * 3600 + (minutes ?? 0) * 60 + (seconds ?? 0), now);
    if (day !== undefined) values.set('zuluDays', day, now);
    const time = values.simTime(now, wall);
    return time === null ? 'none' : new Date(time).toISOString().slice(0, 19);
  };
}

test('the date moves on at the simulator\'s midnight, and not at this computer\'s', () => {
  // Found by review. X-Plane gives the time of day, and before 12.4.1 no day at all. The date was made
  // anew for every sample from this computer's clock, so the time went back a day at the simulator's
  // midnight (a flight across it lost its flight time) and on a day at this computer's.
  const wall = new Date(Date.UTC(2026, 11, 25, 9, 0, 0));
  const read = clockOf(new XPlaneValues(), wall);
  assert.equal(read('23:59:58'), '2026-12-25T23:59:58', 'the day is this computer\'s to begin with: X-Plane gives none');
  assert.equal(read('23:59:59'), '2026-12-25T23:59:59');
  assert.equal(read('00:00:00'), '2026-12-26T00:00:00', 'midnight: the next day');
  assert.equal(read('00:00:01'), '2026-12-26T00:00:01');

  // This computer's own midnight changes nothing: the link counts its own days.
  const values = new XPlaneValues();
  values.set('zuluSeconds', 12 * 3600, 1000);
  assert.equal(new Date(values.simTime(1000, new Date(Date.UTC(2026, 11, 25, 23, 59, 50))) ?? 0).toISOString().slice(0, 19), '2026-12-25T12:00:00');
  values.set('zuluSeconds', 12 * 3600 + 20, 21_000);
  assert.equal(new Date(values.simTime(21_000, new Date(Date.UTC(2026, 11, 26, 0, 0, 10))) ?? 0).toISOString().slice(0, 19), '2026-12-25T12:00:20');

  // A new time of day picked in the simulator is not a midnight: the day stays.
  const picked = clockOf(new XPlaneValues(), wall);
  assert.equal(picked('23:00:00'), '2026-12-25T23:00:00');
  assert.equal(picked('01:00:00'), '2026-12-25T01:00:00');
  assert.equal(picked('22:00:00'), '2026-12-25T22:00:00');

  // With time acceleration the readings are further apart, and midnight is still seen.
  const fast = clockOf(new XPlaneValues(), wall);
  assert.equal(fast('23:57:30'), '2026-12-25T23:57:30');
  assert.equal(fast('00:01:46'), '2026-12-26T00:01:46');

  // Lost and found again, the link starts from this computer's date once more.
  const again = new XPlaneValues();
  again.set('zuluSeconds', 86_399, 1000);
  again.simTime(1000, wall);
  again.set('zuluSeconds', 1, 2000);
  assert.equal(new Date(again.simTime(2000, wall) ?? 0).toISOString().slice(0, 10), '2026-12-26');
  again.clear();
  again.set('zuluSeconds', 2, 9000);
  assert.equal(new Date(again.simTime(9000, wall) ?? 0).toISOString().slice(0, 10), '2026-12-25');
});

test('Found by review: a pause that begins or ends, or another pace, does not throw the clock back or on', () => {
  const values = new XPlaneValues();
  const wall = new Date(Date.UTC(2026, 11, 25, 9, 0, 0));
  /** Seconds after noon, by the simulator's clock. */
  const clock = (now: number): number => Math.round((values.simTime(now, wall) ?? 0) - Date.UTC(2026, 11, 25, 12)) / 1000;
  values.set('paused', 0, 0);
  values.set('zuluSeconds', 43_200, 0);
  values.set('simSpeed', 1, 0);
  assert.equal(clock(800), 0.8);
  // X-Plane says that it is paused before it says the time again: the clock stands where it was, not where it last was given.
  values.set('paused', 1, 800);
  values.set('paused', 1, 1300);
  assert.deepEqual([clock(800), clock(1300), clock(5000)], [0.8, 0.8, 0.8]);
  values.set('zuluSeconds', 43_200.6, 5000);
  assert.equal(clock(5500), 0.6, 'it had been paused a moment before that was said');
  assert.match(values.describe(), /zuluSeconds=43200\.6( |$)/, 'for the log it is as X-Plane gave it');
  // Ten minutes later it goes on. Over the Web API the time is not given again in a pause, because it has not changed.
  values.set('paused', 0, 605_000);
  assert.deepEqual([clock(605_000), clock(605_500)], [0.6, 1.1]);
  values.set('simSpeed', 4, 605_500);
  assert.deepEqual([clock(605_500), clock(606_500)], [1.1, 5.1], 'what has gone by was at the pace before');
  values.set('simSpeed', 1, 606_500);
  assert.deepEqual([clock(606_500), clock(607_500)], [5.1, 6.1]);
  values.clear();
  assert.equal(values.simTime(608_000, wall), null);
});

test('with X-Plane\'s day of the year: the year\'s end, a day set in the simulator, and the moment the two readings disagree', () => {
  // Found by review: at the end of 31 December the date went back a year. X-Plane has no year.
  const wall = new Date(Date.UTC(2026, 5, 1, 9, 0, 0));
  const read = clockOf(new XPlaneValues(), wall);
  assert.equal(read('23:59:58', 364), '2026-12-31T23:59:58', 'day 364 is 31 December; the year is this computer\'s');
  // The time of day and the day arrive in separate packets. Whichever comes first at midnight, the clock goes forward by a second.
  assert.equal(read('00:00:00', 364), '2027-01-01T00:00:00', 'the time of day has started again and the day has not yet followed');
  assert.equal(read('00:00:01', 0), '2027-01-01T00:00:01', 'day 0 of the next year, not of this one');
  assert.equal(read('00:00:02', 0), '2027-01-01T00:00:02');

  const dayFirst = clockOf(new XPlaneValues(), wall);
  assert.equal(dayFirst('23:59:58', 58), '2026-02-28T23:59:58');
  assert.equal(dayFirst('23:59:59', 59), '2026-02-28T23:59:59', 'the day has moved on and the time of day has not yet started again');
  assert.equal(dayFirst('00:00:00', 59), '2026-03-01T00:00:00');

  // Another day picked in the simulator is believed once it has stood for three seconds.
  const picked = clockOf(new XPlaneValues(), wall);
  assert.equal(picked('12:00:00', 100), '2026-04-11T12:00:00');
  assert.equal(picked('12:00:01', 200), '2026-04-11T12:00:01', 'not at once');
  assert.equal(picked('12:00:02', 200), '2026-04-11T12:00:02');
  assert.equal(picked('12:00:03', 200), '2026-04-11T12:00:03');
  assert.equal(picked('12:00:04', 200), '2026-07-20T12:00:04', 'day 200, in the year the link is counting in');

  // Found by review, in the first form of this: every picked date took "the nearest year", and the
  // year wandered off (2026, 2025, 2025, 2024, 2023 in the probe). The year changes at a year's end only.
  const wanderer = clockOf(new XPlaneValues(), new Date(Date.UTC(2026, 11, 25, 9, 0, 0)));
  assert.equal(wanderer('12:00:00', 358), '2026-12-25T12:00:00');
  for (const [day, date] of [[5, '2026-01-06'], [200, '2026-07-20'], [30, '2026-01-31'], [220, '2026-08-09'], [230, '2026-08-19'], [364, '2026-12-31']] as const) {
    for (let i = 0; i < 4; i++) wanderer('12:00:00', day);
    assert.equal(wanderer('12:00:00', day).slice(0, 10), date, `day ${day}`);
  }
  assert.equal(wanderer('23:59:59', 364), '2026-12-31T23:59:59');
  assert.equal(wanderer('00:00:00', 0), '2027-01-01T00:00:00', 'and at the year\'s end it does change');
  for (let i = 0; i < 4; i++) wanderer('12:00:00', 100);
  assert.equal(wanderer('12:00:00', 100).slice(0, 10), '2027-04-11', 'a date picked after that is in the new year');
});

test('a time of day that is not one is not taken for the time', () => {
  // Found by review: 3e38 "seconds since midnight" from a stand-in X-Plane ended up in the unit's clock.
  const wall = new Date(Date.UTC(2026, 11, 25, 9, 0, 0));
  for (const impossible of [3e38, 86_401, -1, 1e12]) {
    const values = new XPlaneValues();
    values.set('zuluSeconds', impossible, 1000);
    assert.equal(values.simTime(1000, wall), null, `${impossible} seconds`);
  }
  // A good time is not unseated by a bad one that follows it.
  const values = new XPlaneValues();
  values.set('zuluSeconds', 3600, 1000);
  values.set('zuluSeconds', 3e38, 2000);
  values.set('simSpeed', 1, 2000);
  assert.equal(new Date(values.simTime(2000, wall) ?? 0).toISOString().slice(0, 19), '2026-12-25T01:00:01', 'the clock runs on from the last time of day that was one');
});

// ------------------------------------------------------------- the beacon

test('the beacon listener reports X-Plane when it announces itself, and nothing else', async () => {
  const listener = new XPlaneBeaconListener({ port: 0 });
  const heard: FoundXPlane[] = [];
  listener.onBeacon((found) => heard.push(found));
  assert.equal(await listener.start(), true);
  assert.equal(await listener.start(), true, 'starting twice is harmless');
  const sender = createSocket('udp4');
  const send = (packet: Buffer): void => sender.send(packet, listener.port, '127.0.0.1');
  try {
    send(Buffer.from('not a beacon'));
    send(beaconPacket({ port: 49000, application: 2 })); // Plane Maker
    send(beaconPacket({ port: 49000, role: 2 })); // an external visual
    send(Buffer.alloc(3000, 0x42)); // far too long
    send(beaconPacket({ port: 49007, version: 120405, computer: 'SIM-PC' }));
    await until(() => heard.length === 1, 'the one real beacon');
    await pause(40);
    assert.equal(heard.length, 1);
    assert.deepEqual({ ...heard[0], seenAt: 0 }, { address: '127.0.0.1', port: 49007, version: 120405, computer: 'SIM-PC', seenAt: 0 });
    assert.deepEqual(listener.found.map((found) => `${found.address}:${found.port}`), ['127.0.0.1:49007']);

    // The same X-Plane again is still one entry.
    send(beaconPacket({ port: 49007, version: 120405, computer: 'SIM-PC' }));
    await until(() => heard.length === 2, 'the second beacon');
    assert.equal(listener.found.length, 1);
  } finally {
    await new Promise<void>((resolve) => sender.close(() => resolve()));
    await listener.stop();
  }
  assert.deepEqual(listener.found, []);
  assert.equal(listener.listening, false);
});

test('the beacon listener notes in the log what it heard, each thing once', async () => {
  // For the first session with a real X-Plane: if it is not found, the log has to say what did arrive.
  const lines: string[] = [];
  const listener = new XPlaneBeaconListener({ port: 0, log: (line) => lines.push(line) });
  const heard: FoundXPlane[] = [];
  listener.onBeacon((found) => heard.push(found));
  assert.equal(await listener.start(), true);
  const sender = createSocket('udp4');
  const send = (packet: Buffer): void => sender.send(packet, listener.port, '127.0.0.1');
  try {
    const unknownFormat = beaconPacket({ port: 49000 });
    unknownFormat.writeUInt8(2, 5); // a beacon format this program does not know
    for (let i = 0; i < 3; i++) {
      send(beaconPacket({ port: 49000, role: 2, version: 120405 })); // an external visual
      send(unknownFormat);
      send(Buffer.from('not a beacon'));
      send(beaconPacket({ port: 49007, version: 120405, computer: 'SIM-PC\n\u001b[31m' }));
    }
    await until(() => heard.length === 3, 'the three real beacons');
    await pause(30);
    assert.deepEqual(lines.filter((line) => line.includes('announced itself')), [
      'X-Plane announced itself from 127.0.0.1: port 49007, version 120405, computer "SIM-PC\\n\\u001b[31m"',
    ], 'once, and with the name quoted so that it cannot draw on the terminal');
    assert.deepEqual(lines.filter((line) => line.includes('passed over')), [
      'an announcement from 127.0.0.1 was passed over: application 1, role 2, version 120405 (X-Plane itself, flying, is application 1 with role 1)',
    ]);
    assert.equal(lines.filter((line) => line.includes('could not be read')).length, 1);
    assert.match(lines.find((line) => line.includes('could not be read')) ?? '', /from 127\.0\.0\.1 could not be read \(\d+ bytes, format 2\.\d+\)/);
    // (A computer with no network that does multicast adds a line of its own about that.)
    assert.equal(lines.filter((line) => !line.includes('multicast')).length, 3, 'and nothing about what is not a beacon at all');
  } finally {
    await new Promise<void>((resolve) => sender.close(() => resolve()));
    await listener.stop();
  }
});

test('the list of X-Planes found has room for a new one however many announce themselves', async () => {
  // Found by review: sixteen made-up announcements filled the list, and it was closed to the real
  // X-Plane from then on. Now the one that has been on the list longest makes room. (If the sixteen are
  // kept fresh, they push the real one off again within moments; nothing in an announcement tells them
  // apart. The way round that is to type the simulator's address.)
  const listener = new XPlaneBeaconListener({ port: 0 });
  assert.equal(await listener.start(), true);
  const sender = createSocket('udp4');
  const send = (port: number): void => sender.send(beaconPacket({ port, computer: `PC-${port}` }), listener.port, '127.0.0.1');
  try {
    for (let round = 0; round < 3; round++) {
      for (let port = 50_000; port < 50_016; port++) send(port);
      await pause(20);
    }
    await until(() => listener.found.length === 16, 'the list to fill');
    send(49_007);
    await until(() => listener.found.some((found) => found.port === 49_007), 'the newcomer to be listed');
    assert.equal(listener.found.length, 16, 'the one that had been on the list longest made room');
  } finally {
    await new Promise<void>((resolve) => sender.close(() => resolve()));
    await listener.stop();
  }
});

test('a network that comes up after the listener was started is listened on too', async (t) => {
  // Argued by review from the code: the multicast group was joined once, on the networks there at the
  // time. A unit started before the network was up heard no announcement until the connection was chosen anew.
  const own = Object.values(networkInterfaces()).flatMap((list) => list ?? []).find((entry) => entry.family === 'IPv4' && !entry.internal);
  if (!own) return t.skip('this computer has no network address besides its own loopback');
  let present: string[] = [];
  const listener = new XPlaneBeaconListener({ port: 0, interfaces: () => present, rejoinEveryMs: 30 });
  try {
    assert.equal(await listener.start(), true);
    assert.deepEqual(listener.joined, [], 'no network yet');
    present = [own.address];
    await until(() => listener.joined.includes(own.address), 'the new network to be joined');
    present = [];
    await until(() => listener.joined.length === 0, 'a network that has gone to be forgotten');
  } finally {
    await listener.stop();
  }
  assert.equal(listener.listening, false);
  assert.deepEqual(listener.joined, [], 'stopped, it is on no network');
});

test('two programs can listen for beacons on the same port', async () => {
  const first = new XPlaneBeaconListener({ port: 0 });
  assert.equal(await first.start(), true);
  const second = new XPlaneBeaconListener({ port: first.port });
  assert.equal(await second.start(), true, 'the port is shared, not claimed');
  await first.stop();
  await second.stop();
});

// ---------------------------------------------------------------- the link

test('the link asks X-Plane for the position stream and its datarefs, and delivers the aircraft in the contract\'s units', async () => {
  const xplane = new FakeXPlane();
  await xplane.start();
  const link = linkTo(xplane);
  const seen = collect(link);
  try {
    await link.connect();
    assert.equal(link.status.state, 'connecting');
    await until(() => seen.samples.length >= 3 && seen.slow.length >= 1, 'samples and a slow state');

    // What was asked for.
    assert.equal(xplane.positionRequested, 50);
    const wanted = Object.values(XPLANE_VALUES);
    // Each by its name once: on a busy computer the link may have asked for some of them again already, as it should.
    assert.deepEqual([...new Set(xplane.subscribed.map((subscription) => subscription.name))].sort(), wanted.map((value) => value.name).sort());
    for (const subscription of xplane.subscribed) assert.ok(subscription.hz >= 1 && subscription.hz <= 2, `${subscription.name} at ${subscription.hz} a second`);
    assert.ok(xplane.requests.every((request) => request.tag === 'RPOS' || request.tag === 'RREF'), 'nothing but requests to read');

    // What came of it.
    assert.deepEqual(link.status, { state: 'live', detail: '', simulator: 'X-Plane 12', address: `127.0.0.1:${xplane.port}` });
    const sample = seen.samples.at(-1);
    assert.ok(sample);
    assert.equal(sample.lat, DEMO_AIRCRAFT.lat);
    assert.equal(sample.lon, DEMO_AIRCRAFT.lon);
    near(sample.altitudeFt, 8500, 0.1, 'altitude in feet');
    near(sample.heightFt, 7500, 0.1, 'height in feet');
    near(sample.headingTrue, 90, 1e-4, 'true heading');
    near(sample.headingMag, 78, 1e-3, 'magnetic heading, by the simulator\'s own variation');
    near(sample.trackTrue, 97.59, 0.01, 'track, from the velocity over the ground');
    near(sample.groundSpeedKt, 151.33, 0.01, 'ground speed in knots');
    near(sample.tasKt, 150, 0.01, 'true airspeed in knots');
    near(sample.iasKt, 132, 1e-6, 'indicated airspeed');
    near(sample.mach, 0.234, 1e-6, 'Mach');
    near(sample.verticalSpeedFpm, 500, 0.5, 'vertical speed in feet a minute');
    near(sample.bankDeg, -1.5, 1e-6, 'bank');
    near(sample.pitchDeg, 2.5, 1e-6, 'pitch');
    near(sample.windFromTrue, 0, 1e-6, 'wind direction');
    near(sample.windKt, 20, 0.01, 'wind speed in knots');
    assert.equal(sample.onGround, false);
    assert.equal(sample.paused, false);

    // The date has no year in X-Plane; day 44 at 20:15:30 is 14 February of this computer's year.
    const time = new Date(sample.simTime ?? 0);
    assert.equal(time.getUTCFullYear(), new Date().getUTCFullYear());
    assert.deepEqual([time.getUTCMonth(), time.getUTCDate(), time.getUTCHours(), time.getUTCMinutes()], [1, 14, 20, 15]);

    assert.deepEqual(seen.slow.at(-1), {
      autopilot: { engaged: true, headingMode: true, headingBugMag: 77.5, bankLimitDeg: 25 },
      radios: { comMhz: [121.5, 132.555], navMhz: [116.9, 114.5], adfKhz: 610, transponderCode: 1200 },
      aircraft: { title: null, type: 'C172' },
    });
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('the bank limit of X-Plane\'s own autopilot: the one of the six that is chosen, and nothing for a choice of none', () => {
  const values = new XPlaneValues();
  const said = (): number | null => values.slow().autopilot.bankLimitDeg;
  assert.equal(said(), null, 'nothing has come');
  values.set('bankMode', 4, 0);
  assert.equal(said(), null, 'which one, but not what it is');
  for (const [i, degrees] of [5, 10, 17, 20, 25, 30].entries()) values.set(`bank${i + 1}` as 'bank1', degrees, 0);
  assert.equal(said(), 20);
  // An aircraft's author can give the six other figures: the 17 degrees of a bank button.
  values.set('bankMode', 3, 0);
  assert.equal(said(), 17);
  // 0 stands for "automatic", and X-Plane does not say what that comes to. Nor is there a seventh.
  for (const mode of [0, 7, -1, 2.4e9]) {
    values.set('bankMode', mode, 0);
    assert.equal(said(), null, `choice ${mode}`);
  }
  values.set('bankMode', 1, 0);
  values.set('bank1', 0, 0);
  assert.equal(said(), null, 'no bank at all is no limit to turn with');
});

test('once for each connection the link writes to the log what X-Plane sent, as it came', async () => {
  // Nothing here has met a real X-Plane. After the first session with one, these lines are what is read.
  const xplane = new FakeXPlane();
  delete xplane.datarefs['sim/time/zulu_date_days']; // an X-Plane before 12.4.1 does not have it
  delete xplane.datarefs['sim/cockpit2/radios/actuators/adf1_frequency_hz'];
  await xplane.start();
  const lines: string[] = [];
  const link = linkTo(xplane, { describeAfterMs: 60, log: (line) => lines.push(line) });
  const seen = collect(link);
  const about = (what: string): string[] => lines.filter((line) => line.includes(what));
  try {
    await link.connect();
    await until(() => seen.samples.length >= 1, 'the first sample');
    assert.equal(about('as it came').length + about('as they came').length, 0, 'not at once: the slow datarefs need a moment to arrive');
    await until(() => about('dataref values as they came').length === 1, 'the values in the log');

    assert.equal(about('a position packet as it came').length, 1);
    const position = JSON.parse(about('a position packet as it came')[0]?.replace(/^.*as it came: /, '') ?? 'null') as Record<string, number>;
    assert.equal(position['lat'], DEMO_AIRCRAFT.lat);
    assert.equal(position['lon'], DEMO_AIRCRAFT.lon);
    near(position['headingTrue'], 90, 1e-4, 'the heading as X-Plane sent it');
    near(position['southMps'], 10.2889, 1e-3, 'the velocity as X-Plane sent it, not yet a track');

    const total = Object.keys(XPLANE_VALUES).length;
    assert.deepEqual(about('datarefs answered'), [
      `X-PLANE UDP: datarefs answered: ${total - 2} of ${total}; no answer for sim/time/zulu_date_days, sim/cockpit2/radios/actuators/adf1_frequency_hz`,
    ]);
    const values = about('dataref values as they came')[0] ?? '';
    assert.match(values, / magHeading=78 /, 'the raw value, before anything is made of it');
    assert.match(values, / com1Khz=121500 /);
    assert.match(values, / transponder=1200 /);
    assert.match(values, / version=120405/);
    assert.doesNotMatch(values, /zuluDays|adf1/);

    // Once: not again while data flows, and not after X-Plane was lost and found again.
    xplane.quit();
    await until(() => link.status.state === 'stale', 'the link to notice');
    xplane.restart();
    await until(() => link.status.state === 'live', 'the link to be back');
    await pause(150);
    assert.equal(about('dataref values as they came').length, 1);
    assert.equal(about('a position packet as it came').length, 1);
  } finally {
    await link.disconnect();
    await xplane.stop();
  }

  // Connected anew, it says it again: the next session may be with another X-Plane.
  const again = new FakeXPlane();
  await again.start();
  const second = new XPlaneUdpLink({ host: '127.0.0.1', port: again.port, rateHz: 50, staleAfterMs: 150, askEveryMs: 60, resubscribeMs: 200, describeAfterMs: 40, log: (line) => lines.push(line) });
  try {
    await second.connect();
    await until(() => about('datarefs answered').length === 2, 'the second connection\'s lines');
    const total = Object.keys(XPLANE_VALUES).length;
    assert.equal(about('datarefs answered')[1], `X-PLANE UDP: datarefs answered: ${total} of ${total}`);
  } finally {
    await second.disconnect();
    await again.stop();
  }
});

test('on disconnect the link tells X-Plane to stop sending, and sends nothing more itself', async () => {
  const xplane = new FakeXPlane();
  await xplane.start();
  const link = linkTo(xplane);
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => seen.samples.length >= 2, 'samples');
    await link.disconnect();
    await until(() => xplane.positionRequested === 0 && xplane.subscribed.length === 0, 'the stop requests');
    assert.equal(link.status.state, 'disconnected');
    const samples = seen.samples.length;
    const requests = xplane.requests.length;
    await pause(150);
    assert.equal(seen.samples.length, samples);
    assert.equal(xplane.requests.length, requests, 'no more requests after the stop');
    assert.equal(seen.states().at(-1), 'disconnected');
  } finally {
    await xplane.stop();
  }
});

test('X-Plane quits and is started again: the link says it is lost, keeps asking, and comes back', async () => {
  const xplane = new FakeXPlane();
  await xplane.start();
  const link = linkTo(xplane);
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => link.status.state === 'live', 'the first connection');

    xplane.quit();
    await until(() => link.status.state === 'stale', 'the loss to be noticed', 1500);
    assert.match(link.status.detail, /^no data from X-Plane for \d+ s$/);
    assert.equal(link.status.address, `127.0.0.1:${xplane.port}`, 'it still says where it is looking');
    const lostAt = seen.samples.length;
    const asked = xplane.requests.length;

    // While X-Plane is away the link keeps asking.
    await until(() => xplane.requests.length > asked + 20, 'requests while X-Plane is away', 1500);
    assert.equal(seen.samples.length, lostAt);

    // Back, at another place. It has forgotten every request; the link's next round of asking brings the data back.
    xplane.aircraft = { ...DEMO_AIRCRAFT, lat: 40, lon: -100 };
    xplane.restart();
    await until(() => link.status.state === 'live', 'the link to come back', 1500);
    await until(() => seen.samples.at(-1)?.lat === 40, 'the new position');
    // The order of the states. (A state can be reported more than once, as its details fill in.)
    const order = seen.states().filter((state, index, all) => state !== all[index - 1]);
    assert.deepEqual(order, ['connecting', 'live', 'stale', 'live']);
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('a lost request is made good: X-Plane forgets one dataref and gets asked again', async () => {
  const xplane = new FakeXPlane();
  await xplane.start();
  const link = linkTo(xplane);
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => link.status.state === 'live', 'the connection');
    const before = xplane.requests.length;
    xplane.forget(); // as if every request had been lost, with X-Plane still running
    const wanted = Object.values(XPLANE_VALUES).map(({ name }) => name);
    await until(() => wanted.every((name) => xplane.subscribed.some((each) => each.name === name)), 'the requests to be sent again', 1500);
    assert.ok(xplane.requests.length > before);
    await pause(100);
    assert.equal(link.status.state, 'live');
    assert.ok(seen.samples.length > 0);
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('an X-Plane that never answers: the link goes on asking and says where', async () => {
  const xplane = new FakeXPlane();
  await xplane.start();
  xplane.quit(); // it hears, and says nothing
  const link = linkTo(xplane);
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => link.status.detail.startsWith('no answer'), 'the link to say that nothing answers', 1500);
    assert.equal(link.status.state, 'connecting', 'never found is not the same as lost');
    assert.equal(link.status.detail, 'no answer from X-Plane at 127.0.0.1');
    await until(() => xplane.requests.filter((request) => request.tag === 'RPOS').length >= 3, 'repeated requests', 1500);
    assert.equal(seen.samples.length, 0);
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('no samples go out before the magnetic heading is known', async () => {
  const xplane = new FakeXPlane();
  delete xplane.datarefs['sim/flightmodel/position/mag_psi'];
  await xplane.start();
  const link = linkTo(xplane);
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => xplane.positionRequested === 50, 'the requests');
    await pause(120);
    assert.equal(seen.samples.length, 0, 'position packets are arriving, but without the variation a magnetic heading would be a guess');
    assert.equal(link.status.state, 'connecting');
    xplane.datarefs['sim/flightmodel/position/mag_psi'] = 100;
    await until(() => seen.samples.length > 0, 'samples once the magnetic heading has come');
    near(seen.samples.at(-1)?.headingMag, 100, 1e-3, 'magnetic heading');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('an older X-Plane that gives no date, a paused one, and an aircraft standing still', async () => {
  const xplane = new FakeXPlane();
  delete xplane.datarefs['sim/time/zulu_date_days'];
  xplane.datarefs['sim/time/paused'] = 1;
  xplane.datarefs['sim/flightmodel/failures/onground_any'] = 1;
  xplane.datarefs['sim/cockpit2/autopilot/heading_status'] = 0;
  xplane.datarefs['sim/cockpit2/autopilot/servos_on'] = 0;
  xplane.aircraft = { ...DEMO_AIRCRAFT, east: 0.1, south: -0.1, up: 0, headingTrue: 271 };
  xplane.datarefs['sim/flightmodel/position/mag_psi'] = 271;
  await xplane.start();
  const link = linkTo(xplane);
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => seen.samples.length >= 20 && seen.slow.length >= 1, 'samples');
    const first = seen.samples[2];
    const last = seen.samples.at(-1);
    assert.ok(first && last);
    assert.equal(last.paused, true);
    assert.equal(last.onGround, true);
    assert.equal(last.simTime, first.simTime, 'the clock stands still in a pause');
    const time = new Date(last.simTime ?? 0);
    const today = new Date();
    assert.deepEqual([time.getUTCMonth(), time.getUTCDate()], [today.getUTCMonth(), today.getUTCDate()], 'with no date from X-Plane, the date is this computer\'s');
    assert.deepEqual([time.getUTCHours(), time.getUTCMinutes(), time.getUTCSeconds()], [20, 15, 30]);
    assert.equal(last.trackTrue, last.headingTrue, 'at a quarter of a knot the track is the heading');
    assert.deepEqual(seen.slow.at(-1)?.autopilot, { engaged: false, headingMode: false, headingBugMag: 77.5, bankLimitDeg: 25 });
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('rubbish from the simulator\'s own address is ignored, whatever it is', async () => {
  const xplane = new FakeXPlane();
  await xplane.start();
  const lines: string[] = [];
  const link = linkTo(xplane, { log: (line) => lines.push(line) });
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => link.status.state === 'live', 'the connection');
    const good = seen.samples.at(-1);
    for (const packet of [
      Buffer.alloc(0),
      Buffer.from('R'),
      Buffer.from('RPOS'),
      rposPacket(DEMO_AIRCRAFT).subarray(0, 40),
      rposPacket({ ...DEMO_AIRCRAFT, lat: 123 }),
      rposPacket({ ...DEMO_AIRCRAFT, east: Number.NaN }),
      rrefPacket([[9999, 1], [-5, 2], [0, 3]]), // indexes never asked for
      rrefPacket([[1, Number.POSITIVE_INFINITY]]),
      Buffer.from('DATA*' + 'x'.repeat(36)),
      Buffer.alloc(4000, 0x52),
      Buffer.from('{"json":"is not what X-Plane sends"}'),
    ]) {
      xplane.sendRaw(packet);
    }
    await pause(80);
    assert.equal(link.status.state, 'live');
    const after = seen.samples.at(-1);
    assert.ok(good && after);
    assert.equal(after.lat, good.lat);
    near(after.headingMag, 78, 1e-3, 'the magnetic heading is untouched');
    assert.ok(!lines.some((line) => line.includes('failed')), lines.join('\n'));
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('packets from another computer are not taken for the simulator\'s', async (t) => {
  const own = Object.values(networkInterfaces()).flatMap((list) => list ?? []).find((entry) => entry.family === 'IPv4' && !entry.internal);
  if (!own) return t.skip('this computer has no network address besides its own loopback');
  const xplane = new FakeXPlane();
  await xplane.start();
  const lines: string[] = [];
  const link = linkTo(xplane, { log: (line) => lines.push(line) });
  const seen = collect(link);
  const stranger = createSocket('udp4');
  try {
    await link.connect();
    await until(() => link.status.state === 'live', 'the connection');
    // The link asked the stand-in from some port of its own. Find it: the stand-in remembers who asked.
    const linkPort = (xplane as unknown as { client: { port: number } | null }).client?.port;
    assert.ok(linkPort);
    await new Promise<void>((resolve) => stranger.bind(0, own.address, resolve));
    for (let i = 0; i < 20; i++) stranger.send(rposPacket({ ...DEMO_AIRCRAFT, lat: -45, lon: 10 }), linkPort, own.address);
    // The note says that the packets have begun to come. A busy computer takes its time over them, also to itself.
    await until(() => lines.some((line) => line.includes('not the simulator')), 'the note about the stranger');
    await pause(100);
    assert.ok(seen.samples.every((sample) => sample.lat === DEMO_AIRCRAFT.lat), 'the stranger\'s position was never delivered');
    assert.equal(lines.filter((line) => line.includes('not the simulator')).length, 1, 'noted once, not twenty times');
  } finally {
    await new Promise<void>((resolve) => stranger.close(() => resolve()));
    await link.disconnect();
    await xplane.stop();
  }
});

test('with no address the link waits for X-Plane to announce itself, then asks there', async () => {
  const xplane = new FakeXPlane();
  await xplane.start();
  const listeners = new Set<(found: FoundXPlane) => void>();
  const beacons: BeaconSource = {
    onBeacon: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const announce = (port: number): void => {
    for (const listener of listeners) listener({ address: '127.0.0.1', port, version: 120405, computer: 'SIM-PC', seenAt: performance.now() });
  };
  const link = new XPlaneUdpLink({ beacons, rateHz: 50, staleAfterMs: 150, askEveryMs: 60, resubscribeMs: 200 });
  const seen = collect(link);
  try {
    await link.connect();
    assert.deepEqual(link.status, { state: 'connecting', detail: 'waiting for X-Plane to announce itself', simulator: null, address: null });
    await pause(250);
    assert.equal(link.status.detail, 'waiting for X-Plane to announce itself', 'silence before the first beacon is not a loss');
    assert.equal(xplane.requests.length, 0, 'nothing is sent anywhere before X-Plane has been heard');

    announce(xplane.port);
    await until(() => link.status.state === 'live', 'the link to go live');
    assert.equal(link.status.address, `127.0.0.1:${xplane.port}`);
    assert.equal(link.status.simulator, 'X-Plane 12');
    assert.ok(seen.samples.length > 0);

    // Another X-Plane announcing itself does not pull a live link away.
    announce(9);
    await pause(60);
    assert.equal(link.status.address, `127.0.0.1:${xplane.port}`);

    await link.disconnect();
    assert.equal(listeners.size, 0, 'the link no longer listens for beacons');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

/** A hand-driven source of announcements, and a UDP port that counts what arrives at it. */
function handBeacons(): { source: BeaconSource; announce(port: number): void; listening(): number } {
  const listeners = new Set<(found: FoundXPlane) => void>();
  return {
    source: {
      onBeacon: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    announce: (port) => {
      for (const listener of [...listeners]) listener({ address: '127.0.0.1', port, version: 120405, computer: 'SIM-PC', seenAt: performance.now() });
    },
    listening: () => listeners.size,
  };
}

async function countingPort(): Promise<{ port: number; datagrams(): number; bytes(): number; close(): Promise<void> }> {
  const socket = createSocket('udp4');
  let datagrams = 0;
  let bytes = 0;
  socket.on('message', (message) => {
    datagrams += 1;
    bytes += message.length;
  });
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  return { port: socket.address().port, datagrams: () => datagrams, bytes: () => bytes, close: () => new Promise((resolve) => socket.close(() => resolve())) };
}

test('announcements that are not the simulator\'s cannot keep the link from it, nor make it send without measure', async () => {
  // Found by review: while the link was not live, every announcement that named another port became the
  // one to talk to at once and was sent all 26 requests (10 KB for a forged packet of 25 bytes). A sender
  // that named two ports in turn kept the link from ever reaching the X-Plane that was there.
  const xplane = new FakeXPlane();
  await xplane.start();
  const first = await countingPort();
  const second = await countingPort();
  const beacons = handBeacons();
  const link = new XPlaneUdpLink({ beacons: beacons.source, rateHz: 50, staleAfterMs: 150, askEveryMs: 60, resubscribeMs: 200 });
  const seen = collect(link);
  let flood: ReturnType<typeof setInterval> | null = null;
  try {
    await link.connect();
    // Nobody is there yet, and two ports are announced in turn, two hundred times a second, for a second.
    let turn = 0;
    flood = setInterval(() => beacons.announce(turn++ % 2 === 0 ? first.port : second.port), 5);
    await pause(1000);
    const requests = Object.keys(XPLANE_VALUES).length + 1;
    const sent = first.datagrams() + second.datagrams();
    // All its requests once every 60 ms is what the link sends to an X-Plane that does not answer: 17 times in a second.
    assert.ok(sent <= 20 * requests, `${sent} datagrams went out in a second, ${Math.round(sent / requests)} times the full set of requests`);
    assert.ok(sent >= requests, 'an announced X-Plane is asked, all the same');
    assert.ok(seen.statuses.length <= 20, `${seen.statuses.length} status reports in a second`);

    // The real X-Plane announces itself once in the middle of all that. Each one announced gets its turn
    // and is given up when it does not answer; the one that answers is kept.
    const before = first.datagrams() + second.datagrams();
    beacons.announce(xplane.port);
    const real = setInterval(() => beacons.announce(xplane.port), 100); // as X-Plane does, about once a second (faster here)
    try {
      await until(() => link.status.state === 'live', 'the link to reach the X-Plane that answers', 4000);
    } finally {
      clearInterval(real);
    }
    assert.equal(link.status.address, `127.0.0.1:${xplane.port}`);
    // Live, it is deaf to announcements: nothing more goes to the others.
    await pause(50);
    const settled = first.datagrams() + second.datagrams();
    await pause(300);
    assert.equal(first.datagrams() + second.datagrams(), settled, 'once the link is live, the others are sent nothing');
    assert.ok(settled - before <= 40 * requests);
  } finally {
    if (flood !== null) clearInterval(flood);
    await link.disconnect();
    await xplane.stop();
    await first.close();
    await second.close();
  }
});

test('an X-Plane that has moved to another address is found again by its announcement', async () => {
  // The other side of the rule above: the one being asked is not kept for ever when it does not answer.
  const gone = await countingPort();
  const xplane = new FakeXPlane();
  await xplane.start();
  const beacons = handBeacons();
  const link = new XPlaneUdpLink({ beacons: beacons.source, rateHz: 50, staleAfterMs: 150, askEveryMs: 60, resubscribeMs: 200 });
  try {
    await link.connect();
    beacons.announce(gone.port);
    await until(() => gone.datagrams() > 0, 'the first address to be asked');
    beacons.announce(xplane.port); // too soon: the first has not had its chance yet
    assert.equal(link.status.address, `127.0.0.1:${gone.port}`);
    const again = setInterval(() => beacons.announce(xplane.port), 40);
    try {
      await until(() => link.status.state === 'live', 'the link to go to the address that answers', 3000);
    } finally {
      clearInterval(again);
    }
    assert.equal(link.status.address, `127.0.0.1:${xplane.port}`);
  } finally {
    await link.disconnect();
    await xplane.stop();
    await gone.close();
  }
});

test('disconnecting and connecting again at once leaves the new connection alone', async () => {
  // Found by review: the end of a disconnect that was still under way cleared the new connection's
  // target and reported it as disconnected; and samples went on arriving after disconnect had been called.
  const xplane = new FakeXPlane();
  await xplane.start();
  const link = linkTo(xplane);
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => link.status.state === 'live', 'the first connection');

    for (let round = 0; round < 8; round++) {
      const leaving = link.disconnect(); // takes a moment: the requests to stop have to leave first
      assert.equal(link.status.state, 'disconnected', 'disconnected from the moment it is called, not from when the tidying up is done');
      const samplesAtDisconnect = seen.samples.length;
      const arriving = link.connect(); // before the disconnect has finished
      await Promise.all([leaving, arriving]);
      await until(() => link.status.state === 'live', `connection ${round + 2}`, 3000);
      assert.ok(seen.samples.length > samplesAtDisconnect);
      await pause(40);
      assert.equal(link.status.state, 'live', 'and it stays: the end of the old disconnect does not reach into the new connection');
      assert.equal(link.status.address, `127.0.0.1:${xplane.port}`);
    }

    // Nothing is delivered once disconnect has been called, however long the tidying up takes.
    const leaving = link.disconnect();
    const count = seen.samples.length;
    await leaving;
    await pause(60);
    assert.equal(seen.samples.length, count);
    assert.equal(seen.states().at(-1), 'disconnected');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('a network port that cannot be opened is reported, and connect does not wait for ever', async () => {
  // Found by review: when the socket could not be bound, connect() never came back, and with it everything
  // that waits its turn behind it (the next choice of connection, quitting the program).
  const lines: string[] = [];
  const link = new XPlaneUdpLink({
    host: '127.0.0.1', port: 9, log: (line) => lines.push(line),
    openSocket: () => {
      const socket = createSocket('udp4');
      // A socket whose bind fails, as it does when the computer has no more to give.
      socket.bind = ((): typeof socket => {
        queueMicrotask(() => socket.emit('error', Object.assign(new Error('bind EMFILE 0.0.0.0'), { code: 'EMFILE' })));
        return socket;
      }) as typeof socket.bind;
      return socket;
    },
  });
  const connected = await Promise.race([link.connect().then(() => 'returned'), pause(1500).then(() => 'still waiting')]);
  assert.equal(connected, 'returned');
  assert.deepEqual(link.status, { state: 'disconnected', detail: 'this computer would not open a network port', simulator: null, address: null });
  assert.ok(lines.some((line) => line.includes('EMFILE')), 'the log has the system\'s own reason');
  // And the link can be connected again when the computer has ports to give.
  await link.disconnect();
});

test('a simulator given by name is looked up again when it goes quiet: its address may have changed', async () => {
  // Found by review: the name was turned into an address once, and never again.
  const xplane = new FakeXPlane();
  await xplane.start();
  let lookups = 0;
  const link = linkTo(xplane, {
    host: 'sim-pc',
    resolve: async () => {
      lookups += 1;
      return '127.0.0.1';
    },
  });
  try {
    await link.connect();
    await until(() => link.status.state === 'live', 'the connection');
    assert.equal(lookups, 1);
    assert.equal(link.status.address, `127.0.0.1:${xplane.port}`);
    xplane.quit();
    await until(() => link.status.state === 'stale', 'the loss to be noticed');
    await until(() => lookups >= 2, 'the name to be looked up again');
    xplane.restart();
    await until(() => link.status.state === 'live', 'the link to come back');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('a link given neither an address nor a way to find X-Plane says so, and opens no port', async () => {
  const link = new XPlaneUdpLink({ openSocket: () => assert.fail('a port was opened') });
  await link.connect();
  assert.deepEqual(link.status, { state: 'disconnected', detail: 'no address for X-Plane was given', simulator: null, address: null });
  await link.disconnect();
});

test('a name that cannot be found on the network is reported, and tried again', async () => {
  const link = new XPlaneUdpLink({ host: 'no-such-simulator.invalid', askEveryMs: 40, staleAfterMs: 10_000 });
  try {
    await link.connect();
    await until(() => link.status.detail.startsWith('cannot find'), 'the failed lookup', 5000);
    assert.equal(link.status.state, 'connecting');
    assert.equal(link.status.detail, 'cannot find no-such-simulator.invalid on the network');
  } finally {
    await link.disconnect();
  }
});

test('Found by review: the aircraft\'s type is not given a character at a time, and X-Plane is not called found before it has said which aircraft this is', async () => {
  // The type is four datarefs over UDP, a character each, and it is read anew after every loss of the link. A link that
  // gave "C1" on the way to "C172" made another aircraft of the same one: the profile picked for it was dropped, and
  // the unit stopped steering it.
  const third = 'sim/aircraft/view/acf_ICAO[2]';
  const xplane = new FakeXPlane();
  const kept = xplane.datarefs[third] ?? 0;
  delete xplane.datarefs[third];
  await xplane.start(10);
  const link = linkTo(xplane, { typeWaitMs: 400 });
  const seen = collect(link);
  try {
    const began = performance.now();
    await link.connect();
    await until(() => link.status.state === 'live', 'the link to call X-Plane found');
    assert.ok(performance.now() - began >= 350, `it waited for the type: ${Math.round(performance.now() - began)} ms`);
    // Found in the end, without the type: an aircraft whose type X-Plane does not give is still an aircraft.
    await until(() => seen.slow.length > 0, 'a slow state');
    assert.deepEqual([...new Set(seen.slow.map((state) => state.aircraft.type))], [null], 'no part of a type');
    // The missing character comes: the whole type, and never a piece of it.
    xplane.datarefs[third] = kept;
    await until(() => seen.slow.at(-1)?.aircraft.type === 'C172', 'the type');
    assert.deepEqual([...new Set(seen.slow.map((state) => state.aircraft.type))], [null, 'C172']);

    // X-Plane is lost and found again, with every character there: found as soon as the type is, well before the wait is over.
    xplane.quit();
    await until(() => link.status.state === 'stale', 'the link to lose X-Plane');
    seen.slow.length = 0;
    const lost = performance.now();
    xplane.restart();
    await until(() => link.status.state === 'live', 'the link to find X-Plane again');
    assert.ok(performance.now() - lost < 350, `not held up when the type is there: ${Math.round(performance.now() - lost)} ms`);
    assert.equal(seen.slow[0]?.aircraft.type, 'C172', 'and the first thing said of the aircraft names it');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});
