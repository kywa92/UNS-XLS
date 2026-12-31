/**
 * X-Plane's Web API link against a stand-in server
 * (test/support/fake-xplane-web.ts) on this computer.
 *
 * None of this has met a real X-Plane. What is pinned down: the requests the
 * link makes, the units of what it delivers, that the only thing it sends over
 * the WebSocket is a subscription, and how it behaves when X-Plane is not
 * there, has no flight loaded, is paused, quits, or comes back.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { test } from 'node:test';

import { OWNSHIP_MAX_AGE_MS } from '../src/core/sim/feed.ts';
import type { LinkStatus, OwnshipSample, SimLink, SlowState } from '../src/core/sim/types.ts';
import { XPlaneWebLink } from '../src/host/simlink/xplane-web.ts';
import { FakeXPlaneWeb } from './support/fake-xplane-web.ts';

async function until(condition: () => boolean, what: string, limitMs: number = 10_000): Promise<void> {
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
    /** The states in order, each once however often it was reported with new details. */
    order: () => seen.statuses.map((status) => status.state).filter((state, index, all) => state !== all[index - 1]),
  };
  link.onStatus((status) => seen.statuses.push(status));
  link.onOwnship((sample) => seen.samples.push(sample));
  link.onSlow((state) => seen.slow.push(state));
  return seen;
}

function linkTo(xplane: FakeXPlaneWeb, extra: ConstructorParameters<typeof XPlaneWebLink>[0] = {}): XPlaneWebLink {
  return new XPlaneWebLink({ port: xplane.port, retryMs: 60, staleAfterMs: 200, requestTimeoutMs: 500, ...extra });
}

function near(actual: number | null | undefined, expected: number, tolerance: number, what: string): void {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= tolerance, `${what}: ${actual} should be within ${tolerance} of ${expected}`);
}

test('the link looks the datarefs up, subscribes once, and delivers the aircraft in the contract\'s units', async () => {
  const xplane = new FakeXPlaneWeb();
  await xplane.start();
  const link = linkTo(xplane);
  const seen = collect(link);
  try {
    await link.connect();
    assert.deepEqual(link.status, { state: 'connecting', detail: `looking for X-Plane at 127.0.0.1:${xplane.port}`, simulator: null, address: `127.0.0.1:${xplane.port}` });
    await until(() => seen.samples.length >= 3 && seen.slow.length >= 1, 'samples and a slow state');

    assert.deepEqual(link.status, { state: 'live', detail: '', simulator: 'X-Plane 12.4.5', address: `127.0.0.1:${xplane.port}` });
    assert.equal(link.label, 'X-PLANE WEB API');
    assert.deepEqual(xplane.requests.slice(0, 3), ['GET /api/capabilities', 'GET /api/v3/datarefs', 'UPGRADE /api/v3'], 'the newest API version on offer is used');

    const sample = seen.samples.at(-1);
    assert.ok(sample);
    near(sample.lat, 33 + 56.5 / 60, 1e-12, 'latitude');
    near(sample.lon, -(117 + 12.3 / 60), 1e-12, 'longitude');
    near(sample.altitudeFt, 8500, 0.1, 'altitude in feet');
    near(sample.heightFt, 7500, 0.1, 'height in feet');
    near(sample.headingTrue, 90, 1e-9, 'true heading');
    near(sample.headingMag, 78, 1e-9, 'magnetic heading');
    near(sample.trackTrue, 97.595, 1e-9, 'track');
    near(sample.groundSpeedKt, 151.327, 0.01, 'ground speed in knots');
    near(sample.tasKt, 150, 0.01, 'true airspeed in knots');
    near(sample.windKt, 20, 0.01, 'wind in knots');
    near(sample.verticalSpeedFpm, 500, 1e-9, 'vertical speed');
    near(sample.bankDeg, -1.5, 1e-9, 'bank');
    assert.equal(sample.onGround, false);
    const time = new Date(sample.simTime ?? 0);
    assert.deepEqual([time.getUTCMonth(), time.getUTCDate(), time.getUTCHours(), time.getUTCMinutes()], [1, 14, 20, 15]);

    assert.deepEqual(seen.slow.at(-1), {
      autopilot: { engaged: true, headingMode: true, headingBugMag: 77.5, bankLimitDeg: 25 },
      radios: { comMhz: [121.5, 132.555], navMhz: [116.9, 114.5], adfKhz: 610, transponderCode: 1200 },
      aircraft: { title: 'Boeing 737-800', type: 'B738' },
    });
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('the six bank limits come as one array: the chosen one is given on, and an array that is none is passed over', async () => {
  const xplane = new FakeXPlaneWeb();
  await xplane.start();
  const link = linkTo(xplane);
  const seen = collect(link);
  const said = (): number | null | undefined => seen.slow.at(-1)?.autopilot.bankLimitDeg;
  try {
    await link.connect();
    await until(() => said() === 25, 'the limit');
    xplane.datarefs['sim/cockpit2/autopilot/bank_angles_values'] = [5, 10, 17, 20, 27.5, 30];
    await until(() => said() === 27.5, 'the limit that the aircraft has under the same choice');
    xplane.datarefs['sim/cockpit2/autopilot/bank_angle_mode'] = 3;
    await until(() => said() === 17, 'the limit of a bank button');
    // Shorter than it should be, and with something in it that is no number: the values held stay as they are.
    xplane.datarefs['sim/cockpit2/autopilot/bank_angles_values'] = ['x' as unknown as number, 11];
    xplane.datarefs['sim/cockpit2/autopilot/bank_angle_mode'] = 2;
    await until(() => said() === 11, 'the one that did come');
    xplane.datarefs['sim/cockpit2/autopilot/bank_angle_mode'] = 1;
    await until(() => said() === 5, 'and the one that did not');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('once for each connection the link writes to the log what X-Plane gave, as it came', async () => {
  // Nothing here has met a real X-Plane. After the first session with one, these lines are what is read.
  const xplane = new FakeXPlaneWeb();
  delete xplane.datarefs['sim/time/zulu_date_days']; // an X-Plane before 12.4.1 does not have it
  await xplane.start();
  const lines: string[] = [];
  const link = linkTo(xplane, { describeAfterMs: 60, log: (line) => lines.push(line) });
  const seen = collect(link);
  const about = (what: string): string[] => lines.filter((line) => line.includes(what));
  try {
    await link.connect();
    await until(() => seen.samples.length >= 1, 'the first sample');
    assert.equal(about('as they came').length, 0, 'not at once');
    await until(() => about('dataref values as they came').length === 1, 'the values in the log');

    assert.equal(about('Web API').length, 1);
    assert.match(about('Web API')[0] ?? '', /^X-PLANE WEB API: Web API v3, \d+ datarefs subscribed; X-Plane has none named sim\/time\/zulu_date_days$/);
    const values = about('dataref values as they came')[0] ?? '';
    assert.match(values, / magHeading=78 /, 'the raw value, before anything is made of it');
    assert.match(values, / trueHeading=90 /);
    assert.match(values, / com1Khz=121500 /);
    assert.match(values, / type=B738 title="Boeing 737-800"$/, 'what the aircraft calls itself, quoted: it is text from the simulator');
    assert.doesNotMatch(values, /zuluDays/);

    await pause(150);
    assert.equal(about('dataref values as they came').length, 1, 'once, however long data flows');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('a link that is not told to set the heading bug sends one thing over the WebSocket: its subscription', async () => {
  const xplane = new FakeXPlaneWeb();
  await xplane.start();
  const link = linkTo(xplane);
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => seen.samples.length >= 5, 'samples');
    await pause(150);
    assert.equal(xplane.messages.length, 1);
    const message = xplane.messages[0] as { type: string; req_id: number; params: { datarefs: Array<Record<string, unknown>> } };
    assert.equal(message.type, 'dataref_subscribe_values');
    assert.equal(typeof message.req_id, 'number');
    assert.ok(message.params.datarefs.length >= 30);
    for (const entry of message.params.datarefs) assert.deepEqual(Object.keys(entry), ['id'], 'an id and nothing else: no value, so nothing is written');
    // And the only requests it makes are GETs.
    assert.ok(xplane.requests.every((request) => request.startsWith('GET ') || request.startsWith('UPGRADE ')), xplane.requests.join(', '));
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('X-Plane is not running yet: the link says so, keeps trying, and connects when it starts', async () => {
  const xplane = new FakeXPlaneWeb();
  await xplane.start();
  const port = xplane.port;
  await xplane.stop(); // now nothing listens on that port
  const link = new XPlaneWebLink({ port, retryMs: 50, staleAfterMs: 200, requestTimeoutMs: 300 });
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => link.status.detail.startsWith('X-Plane is not answering'), 'the link to say that nothing answers');
    assert.equal(link.status.state, 'connecting');
    assert.equal(link.status.detail, `X-Plane is not answering at 127.0.0.1:${port}`);
    await pause(150);
    await xplane.start(10, port);
    await until(() => link.status.state === 'live', 'the link to go live once X-Plane is there');
    assert.deepEqual(seen.order(), ['connecting', 'live']);
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('X-Plane is at its menu with no flight loaded: the link waits for one', async () => {
  const xplane = new FakeXPlaneWeb();
  xplane.flightLoaded = false;
  await xplane.start();
  const link = linkTo(xplane);
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => link.status.detail === 'X-Plane is running, but no flight is loaded yet', 'the link to say that no flight is loaded');
    assert.equal(link.status.state, 'connecting');
    assert.equal(link.status.simulator, null);
    assert.equal(xplane.connected, 0, 'no WebSocket is opened before the datarefs exist');
    xplane.flightLoaded = true;
    await until(() => link.status.state === 'live', 'the link to go live once a flight is loaded');
    assert.ok(seen.samples.length > 0);
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('X-Plane quits and is started again: lost, then found, with the ids of the new run', async () => {
  const xplane = new FakeXPlaneWeb();
  await xplane.start();
  const port = xplane.port;
  const link = linkTo(xplane);
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => link.status.state === 'live', 'the first connection');
    const firstIds = (xplane.messages[0] as { params: { datarefs: Array<{ id: number }> } }).params.datarefs.map((entry) => entry.id);

    await xplane.stop();
    await until(() => link.status.state === 'stale', 'the loss to be noticed');
    assert.match(link.status.detail, /X-Plane (closed the connection|is not answering)/);
    const lostAt = seen.samples.length;
    await pause(150);
    assert.equal(seen.samples.length, lostAt);

    xplane.datarefs['sim/flightmodel/position/latitude'] = 40;
    await xplane.start(10, port);
    await until(() => link.status.state === 'live', 'the link to come back');
    await until(() => seen.samples.at(-1)?.lat === 40, 'the new position');
    assert.deepEqual(seen.order(), ['connecting', 'live', 'stale', 'live']);
    const secondIds = (xplane.messages.at(-1) as { params: { datarefs: Array<{ id: number }> } }).params.datarefs.map((entry) => entry.id);
    assert.ok(secondIds.every((id) => !firstIds.includes(id)), 'the ids were looked up again; the old ones mean nothing in the new run');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('a paused X-Plane sends nothing, and is still not taken for lost', async () => {
  const xplane = new FakeXPlaneWeb();
  await xplane.start();
  const link = linkTo(xplane);
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => link.status.state === 'live', 'the connection');
    xplane.datarefs['sim/time/paused'] = 1;
    await pause(40);
    xplane.frozen = true; // nothing changes any more: no updates at all
    const before = seen.samples.length;
    // Well past the 200 ms after which silence is looked into, and then some.
    await pause(900);
    assert.equal(link.status.state, 'live', 'X-Plane still answers requests, so it is there');
    assert.ok(seen.samples.length > before, 'and the unit keeps being told the present (unchanged) state');
    const last = seen.samples.at(-1);
    assert.equal(last?.paused, true);
    assert.equal(last?.simTime, seen.samples.at(-2)?.simTime, 'the simulated clock stands still');
    assert.ok(xplane.requests.filter((request) => request === 'GET /api/capabilities').length >= 3, 'each look is one small request');

    xplane.frozen = false;
    xplane.datarefs['sim/time/paused'] = 0;
    xplane.datarefs['sim/flightmodel/position/latitude'] = 34;
    await until(() => seen.samples.at(-1)?.lat === 34, 'updates to resume');
    assert.deepEqual(seen.order(), ['connecting', 'live']);
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('in a pause the unit is told the unchanged state often enough that it never takes the link for lost', async () => {
  // Found by review: the link looked into a silence only when the unit had already given the last sample up
  // as too old, so every pause began with LINK FAIL and a flashing lamp for half a second.
  const usual = new XPlaneWebLink();
  assert.ok(usual.quietAfterMs + 2000 <= OWNSHIP_MAX_AGE_MS, 'with the usual timings: a look after one second, an answer within two more at the worst');
  assert.ok(usual.quietAfterMs * 2 < OWNSHIP_MAX_AGE_MS);

  const xplane = new FakeXPlaneWeb();
  await xplane.start();
  const link = linkTo(xplane, { staleAfterMs: 600 });
  assert.equal(link.quietAfterMs, 200);
  const arrivals: number[] = [];
  link.onOwnship(() => arrivals.push(performance.now()));
  try {
    await link.connect();
    await until(() => link.status.state === 'live', 'the connection');
    xplane.datarefs['sim/time/paused'] = 1;
    await pause(40);
    xplane.frozen = true;
    const frozenAt = arrivals.length - 1;
    await pause(1500);
    const waits = arrivals.slice(frozenAt).map((at, index, all) => at - (all[index - 1] ?? at));
    const longest = Math.max(...waits);
    assert.ok(waits.length >= 5, `${waits.length - 1} samples came during the pause`);
    assert.ok(longest < 400, `the longest wait between two samples was ${Math.round(longest)} ms; the link calls 600 ms of nothing a loss`);
    assert.equal(link.status.state, 'live');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('a look into a silence that is answered after the connection has gone does not bring the link back', async () => {
  // Found by review: the answer to the look arrived after X-Plane had closed the WebSocket, and the link went
  // "live" again and delivered the last values every second with no connection at all.
  const xplane = new FakeXPlaneWeb();
  await xplane.start();
  const link = linkTo(xplane, { staleAfterMs: 300, retryMs: 5000 });
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => link.status.state === 'live', 'the connection');
    await pause(40);
    xplane.frozen = true;
    // The next request for the capabilities page is the look into the silence. X-Plane cuts the WebSocket
    // when it arrives and answers it only afterwards.
    xplane.restDelayMs = 150;
    xplane.onCapabilities = () => {
      xplane.onCapabilities = null;
      xplane.dropClients();
    };
    await until(() => link.status.state === 'stale', 'the cut connection to be noticed');
    const lostAt = seen.samples.length;
    await pause(600); // the answer has long since come, and the next attempt is seconds away
    assert.equal(link.status.state, 'stale', 'there is no connection, so the link is not live');
    assert.equal(seen.samples.length, lostAt, 'and nothing is delivered as if it were current');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('after disconnect the link asks X-Plane nothing more, even from the middle of looking its datarefs up', async () => {
  // Found by review: with no flight loaded the link asks for each name in turn, and it went on asking
  // for seconds after it had been disconnected.
  const xplane = new FakeXPlaneWeb();
  xplane.flightLoaded = false;
  xplane.restDelayMs = 30;
  await xplane.start();
  const link = linkTo(xplane);
  try {
    await link.connect();
    const lookups = (): number => xplane.requests.filter((request) => request.endsWith('/datarefs')).length;
    await until(() => lookups() >= 3, 'the name-by-name lookup to be under way');
    await link.disconnect();
    const asked = xplane.requests.length;
    await pause(400);
    assert.ok(xplane.requests.length <= asked + 1, `${xplane.requests.length - asked} more requests arrived after the disconnect`);
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

/**
 * A Web API that is worse than X-Plane's can be: it opens WebSockets and then takes no notice of anything
 * the client sends, the closing handshake included. It refuses every subscription, or never answers the
 * upgrade at all. Written on the bare socket, because a proper WebSocket end would not behave like this.
 */
async function stubbornXPlane(options: { answerUpgrade: boolean }): Promise<{ port: number; open(): number; upgrades(): number; letGo(): void; stop(): Promise<void> }> {
  const sockets = new Set<Duplex>();
  let upgrades = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://x-plane');
    response.writeHead(200, { 'Content-Type': 'application/json' });
    if (url.pathname === '/api/capabilities') response.end(JSON.stringify({ api: { versions: ['v3'] }, 'x-plane': { version: '12.4.5' } }));
    else response.end(JSON.stringify({ data: url.searchParams.getAll('filter[name]').map((name, index) => ({ id: index + 1, name, value_type: 'float' })) }));
  });
  server.on('upgrade', (request, socket) => {
    upgrades += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.on('data', () => {});
    if (!options.answerUpgrade) return;
    const accept = createHash('sha1').update(`${String(request.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const refusal = Buffer.from(JSON.stringify({ req_id: 1, type: 'result', success: false, error_message: 'no' }));
    setTimeout(() => socket.write(Buffer.concat([Buffer.from([0x81, refusal.length]), refusal])), 5);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    open: () => sockets.size,
    upgrades: () => upgrades,
    letGo: () => {
      for (const socket of [...sockets]) socket.destroy();
    },
    stop: async () => {
      for (const socket of [...sockets]) socket.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('an X-Plane that never lets go of a connection is not given more and more of them', async () => {
  // Found by review: each new attempt left the old connection open on both sides, twenty a second in the probe.
  const xplane = await stubbornXPlane({ answerUpgrade: true });
  const link = new XPlaneWebLink({ port: xplane.port, retryMs: 20, staleAfterMs: 200, requestTimeoutMs: 500 });
  try {
    await link.connect();
    await pause(800);
    assert.ok(xplane.upgrades() <= 4, `${xplane.upgrades()} connections were opened while none of the earlier ones had closed`);
    assert.equal(link.status.state, 'connecting');
    assert.equal(link.status.detail, 'X-Plane is not closing earlier connections; waiting for it');

    // X-Plane lets go (it was restarted, say): the link tries again.
    const before = xplane.upgrades();
    xplane.letGo();
    await until(() => xplane.upgrades() > before, 'a new attempt once the old connections are gone');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('an X-Plane that takes the connection and never answers it is given up on and tried again', async () => {
  const xplane = await stubbornXPlane({ answerUpgrade: false });
  const link = new XPlaneWebLink({ port: xplane.port, retryMs: 10, staleAfterMs: 200, requestTimeoutMs: 20, unansweredCountsForMs: 600 });
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => xplane.upgrades() >= 2, 'a second attempt', 3000);
    assert.equal(link.status.state, 'connecting');
    assert.ok(seen.statuses.some((status) => /^X-Plane is not answering at 127\.0\.0\.1:\d+$/.test(status.detail)), 'the first attempt was given up, with the reason');

    // A connection given up before it was answered stays until X-Plane lets go of its end, and this
    // program's WebSocket has no way to cut one off or to learn when it is gone. So each counts as open
    // for a while (30 seconds as shipped, 600 ms here), and with four counted no more are made.
    await until(() => link.status.detail === 'X-Plane is not closing earlier connections; waiting for it', 'the link to hold off');
    assert.equal(xplane.upgrades(), 4);
    await pause(150);
    assert.equal(xplane.upgrades(), 4, 'no attempt while four are counted');
    await until(() => xplane.upgrades() > 4, 'attempts to go on once the count is down again', 3000);
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('an X-Plane that has stopped sending and stopped answering is lost', async () => {
  const xplane = new FakeXPlaneWeb();
  await xplane.start();
  const link = linkTo(xplane);
  try {
    await link.connect();
    await until(() => link.status.state === 'live', 'the connection');
    xplane.frozen = true;
    xplane.restStatus = 500;
    await until(() => link.status.state === 'stale', 'the loss to be noticed');
    assert.match(link.status.detail, /^(no data from X-Plane for \d+ s|X-Plane answered 500.*|X-Plane is not answering.*)$/);
    // It recovers when X-Plane does.
    xplane.restStatus = 200;
    xplane.frozen = false;
    await until(() => link.status.state === 'live', 'the link to come back');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('an X-Plane that refuses a lookup with one unknown name is asked name by name', async () => {
  const xplane = new FakeXPlaneWeb();
  xplane.strictLookup = true;
  // An X-Plane before 12.4.1 has no zulu date, and before 12.0.5 no true ground track.
  delete xplane.datarefs['sim/time/zulu_date_days'];
  delete xplane.datarefs['sim/cockpit2/gauges/indicators/ground_track_true_pilot'];
  await xplane.start();
  const link = linkTo(xplane);
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => seen.samples.length >= 2, 'samples');
    assert.ok(xplane.requests.filter((request) => request === 'GET /api/v3/datarefs').length > 20, 'one request a name after the first one failed');
    const sample = seen.samples.at(-1);
    assert.ok(sample);
    assert.equal(sample.trackTrue, sample.headingTrue, 'with no track from X-Plane, the heading stands in');
    const time = new Date(sample.simTime ?? 0);
    assert.equal(time.getUTCDate(), new Date().getUTCDate(), 'and the date is this computer\'s');
    assert.equal(time.getUTCHours(), 20);
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('older X-Planes: no capabilities page means API version 1', async () => {
  const xplane = new FakeXPlaneWeb();
  xplane.versions = null;
  await xplane.start();
  const link = linkTo(xplane);
  try {
    await link.connect();
    await until(() => link.status.state === 'live', 'the connection');
    assert.ok(xplane.requests.includes('GET /api/v1/datarefs'));
    assert.ok(xplane.requests.includes('UPGRADE /api/v1'));
    assert.equal(link.status.simulator, 'X-Plane 12', 'no version on the capabilities page; the version dataref says 12');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('incoming traffic disabled in X-Plane, or a subscription refused: the link says what X-Plane said', async () => {
  const xplane = new FakeXPlaneWeb();
  xplane.restStatus = 403;
  await xplane.start();
  const link = linkTo(xplane);
  try {
    await link.connect();
    await until(() => link.status.detail.includes('Network settings'), 'the refusal to be reported');
    assert.equal(link.status.detail, 'X-Plane refuses: incoming traffic is disabled in its Network settings');
    assert.equal(link.status.state, 'connecting');

    xplane.restStatus = 200;
    xplane.refuseSubscription = 'Too many subscriptions';
    await until(() => link.status.detail.startsWith('X-Plane refused the subscription'), 'the refused subscription to be reported');
    assert.equal(link.status.detail, 'X-Plane refused the subscription: Too many subscriptions');

    xplane.refuseSubscription = null;
    await until(() => link.status.state === 'live', 'the link to go live once X-Plane accepts');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('rubbish over the WebSocket is ignored, whatever it is', async () => {
  const xplane = new FakeXPlaneWeb();
  await xplane.start();
  const lines: string[] = [];
  const link = linkTo(xplane, { log: (line) => lines.push(line) });
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => link.status.state === 'live', 'the connection');
    for (const text of [
      'not json',
      '[]',
      'null',
      '{"type":"dataref_update_values"}',
      '{"type":"dataref_update_values","data":[1,2,3]}',
      '{"type":"dataref_update_values","data":{"999999999":"what","abc":{"x":1},"__proto__":5}}',
      '{"type":"command_update_is_active","data":{"1":true}}',
      `{"type":"dataref_update_values","data":{"1":"${'A'.repeat(50_000)}"}}`,
    ]) {
      xplane.sendRaw(text);
    }
    await pause(100);
    assert.equal(link.status.state, 'live');
    near(seen.samples.at(-1)?.headingMag, 78, 1e-9, 'the magnetic heading is untouched');
    assert.ok(!lines.some((line) => line.includes('failed')), lines.join('\n'));
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('after disconnect the link is gone from X-Plane and delivers nothing more', async () => {
  const xplane = new FakeXPlaneWeb();
  await xplane.start();
  const link = linkTo(xplane);
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => seen.samples.length >= 2, 'samples');
    await link.disconnect();
    assert.deepEqual(link.status, { state: 'disconnected', detail: '', simulator: null, address: null });
    await until(() => xplane.connected === 0, 'the WebSocket to close');
    const count = seen.samples.length;
    const requests = xplane.requests.length;
    await pause(250);
    assert.equal(seen.samples.length, count);
    assert.equal(xplane.requests.length, requests, 'no retry after a disconnect');

    // And it can be connected again.
    await link.connect();
    await until(() => link.status.state === 'live', 'the second connection');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});
