/**
 * The display's link to the unit (src/renderer/link.ts), run here in Node
 * against real sockets: Node has the same WebSocket client a browser has.
 *
 * What matters most is what a display does when the unit stops talking: it
 * must say so rather than go on showing an old screen, and it must come back
 * by itself.
 */

import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import type { ScreenModel } from '../src/core/cdu/screen.ts';
import type { FrameMessage } from '../src/core/display-protocol.ts';
import { PROTOCOL_VERSION } from '../src/core/display-protocol.ts';
import type { LampState } from '../src/core/mfd/unit/contract.ts';
import type { DisplayServer } from '../src/host/display-server.ts';
import { startDisplayServer } from '../src/host/display-server.ts';
import type { UnitHostOptions } from '../src/host/unit-host.ts';
import { UnitHost } from '../src/host/unit-host.ts';
import type { WsConnection } from '../src/host/ws.ts';
import { acceptWebSocket } from '../src/host/ws.ts';
import type { LinkStatus } from '../src/renderer/link.ts';
import { UnitLink } from '../src/renderer/link.ts';

const here = import.meta.dirname;

async function waitFor(condition: () => boolean, what: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A real unit behind a real display server, with short timings. */
async function startUnit(port = 0, options: UnitHostOptions = {}): Promise<{ unit: UnitHost; server: DisplayServer; stop(): Promise<void> }> {
  const unit = new UnitHost({ selfTestMs: 0, keepAliveMs: 50, ...options });
  unit.start();
  const server = await startDisplayServer({ root: here, port, onDisplay: (connection) => unit.attach(connection) });
  return {
    unit,
    server,
    stop: async () => {
      unit.stop();
      await server.close();
    },
  };
}

/** Follow a link's status and screens. */
function follow(link: UnitLink): { statuses: Array<{ status: LinkStatus; detail: string }>; screens: ScreenModel[] } {
  const record = { statuses: [] as Array<{ status: LinkStatus; detail: string }>, screens: [] as ScreenModel[] };
  link.onStatus((status, detail) => record.statuses.push({ status, detail }));
  link.onScreen((screen) => record.screens.push(screen));
  return record;
}

const titleOf = (screen: ScreenModel | undefined): string => (screen?.rows[0]?.spans ?? []).map((span) => span.text).join('');

test('a link reaches the unit, shows its screen, and a key press comes back on the screen', async () => {
  const { server, stop } = await startUnit();
  const link = new UnitLink(`ws://127.0.0.1:${server.port}/ws`);
  const seen = follow(link);
  try {
    link.connect();
    await waitFor(() => link.status === 'live', 'the link to go live');
    assert.match(seen.statuses.at(-1)?.detail ?? '', /^UNS-XLS \d/);
    await waitFor(() => titleOf(seen.screens.at(-1)).includes('INITIALIZATION'), 'the INITIALIZATION page');

    link.keyDown('K');
    link.keyUp('K');
    await waitFor(() => seen.screens.at(-1)?.scratchpad.text === 'K', 'K on the scratchpad');
    link.typeChar('-');
    await waitFor(() => seen.screens.at(-1)?.scratchpad.text === 'K-', 'the typed character');
  } finally {
    link.close();
    await stop();
  }
});

test('an idle unit keeps the link alive', async () => {
  const { server, stop } = await startUnit();
  // Far shorter than a minute, the only time an idle INITIALIZATION page changes by itself.
  const link = new UnitLink(`ws://127.0.0.1:${server.port}/ws`, { staleMs: 600 });
  const seen = follow(link);
  try {
    link.connect();
    await waitFor(() => link.status === 'live', 'the link to go live');
    await pause(1500); // well past the stale limit, with nothing happening on the unit
    assert.equal(link.status, 'live');
    assert.equal(seen.statuses.some((entry) => entry.status === 'down'), false, 'the link must not have dropped');
  } finally {
    link.close();
    await stop();
  }
});

test('a unit that goes silent is reported as lost, and the link tries again', async () => {
  // A stand-in for the unit that welcomes a display and then says nothing more,
  // as a frozen host or a tablet out of radio range would look.
  const connections: WsConnection[] = [];
  const silent: Server = createServer();
  silent.on('upgrade', (request, socket, head) => {
    const connection = acceptWebSocket(request, socket, head);
    connections.push(connection);
    connection.onMessage(() => connection.send(JSON.stringify({ type: 'welcome', protocol: PROTOCOL_VERSION, name: 'SILENT', version: '0' })));
  });
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  const { port } = silent.address() as AddressInfo;

  const link = new UnitLink(`ws://127.0.0.1:${port}/ws`, { staleMs: 200, firstRetryMs: 30, maxRetryMs: 60 });
  const seen = follow(link);
  try {
    link.connect();
    await waitFor(() => link.status === 'live', 'the link to go live');
    const liveAt = Date.now();
    await waitFor(() => seen.statuses.some((entry) => entry.status === 'down'), 'the silent link to be given up');
    const waited = Date.now() - liveAt;
    assert.ok(waited >= 150 && waited < 1500, `given up after ${waited} ms, expected about 200`);
    assert.equal(seen.statuses.find((entry) => entry.status === 'down')?.detail, 'no word from the unit');

    await waitFor(() => connections.length >= 2, 'a second connection attempt');
    await waitFor(() => seen.statuses.filter((entry) => entry.status === 'live').length >= 2, 'the link to go live again');
  } finally {
    link.close();
    for (const connection of connections) connection.terminate();
    await new Promise<void>((resolve) => silent.close(() => resolve()));
  }
});

test('the link comes back by itself when the unit is started again', async () => {
  const first = await startUnit();
  const port = first.server.port;
  const link = new UnitLink(`ws://127.0.0.1:${port}/ws`, { firstRetryMs: 30, maxRetryMs: 120 });
  const seen = follow(link);
  let second: Awaited<ReturnType<typeof startUnit>> | null = null;
  try {
    link.connect();
    await waitFor(() => link.status === 'live', 'the link to go live');
    link.keyDown('K');
    link.keyUp('K');
    await waitFor(() => seen.screens.at(-1)?.scratchpad.text === 'K', 'K on the scratchpad');

    await first.stop();
    await waitFor(() => link.status === 'down', 'the link to notice the unit has gone');
    await pause(200); // several failed attempts while nothing is listening
    assert.notEqual(link.status, 'live');

    second = await startUnit(port);
    await waitFor(() => link.status === 'live', 'the link to find the new unit');
    await waitFor(() => titleOf(seen.screens.at(-1)).includes('INITIALIZATION'), 'the new unit\'s screen');
    assert.equal(seen.screens.at(-1)?.scratchpad.text, '', 'a restarted unit starts fresh');
  } finally {
    link.close();
    await second?.stop();
  }
});

test('a link that shows the map gauge is sent its picture, works its buttons and knobs, and is told about the simulator, also after a restart', async () => {
  const start = (port = 0): ReturnType<typeof startUnit> => startUnit(port, { map: { quickStart: true } });
  const first = await start();
  const { port } = first.server;
  const link = new UnitLink(`ws://127.0.0.1:${port}/ws`, { gauges: ['mapdisplay'], firstRetryMs: 30, maxRetryMs: 120 });
  const [panels, frames, lamps, worlds] = [[] as string[][], [] as FrameMessage[], [] as Array<[string, LampState]>, [] as unknown[]];
  link.onGauges((gauges) => panels.push(gauges.map(({ name }) => name)));
  link.onFrame((frame) => frames.push(frame));
  link.onLamps((gauge, lit) => lamps.push([gauge, lit]));
  link.watchWorld((state) => worlds.push(state));
  const last = (): FrameMessage | undefined => frames.at(-1);
  let second: Awaited<ReturnType<typeof startUnit>> | null = null;
  try {
    link.connect();
    await waitFor(() => frames.length > 0 && lamps.length > 0 && worlds.length > 0, 'the first picture, the lamps and the simulator');
    assert.deepEqual([panels, last()?.width, lamps[0]?.[0], lamps[0]?.[1]['MAP'], worlds[0]], [[['MAP DISPLAY']], 320, 'mapdisplay', true, null]);
    const before = last()?.data;
    link.button('mapdisplay', 'KEY2', 'down');
    link.button('mapdisplay', 'KEY2', 'up');
    await waitFor(() => last()?.data !== before, 'another picture with another range');
    // The outer knob leads from the map to the airport page.
    const atRange = last()?.data;
    link.turn('mapdisplay', 'OUTER', 1);
    await waitFor(() => last()?.data !== atRange, 'the airport page');

    await first.stop();
    await waitFor(() => link.status !== 'live', 'the link to be lost');
    const [seenFrames, seenWorlds] = [frames.length, worlds.length];
    second = await start(port);
    await waitFor(() => frames.length > seenFrames && worlds.length > seenWorlds, 'the picture and the simulator again after the restart');
    assert.equal(panels.length, 2);
  } finally {
    link.close();
    await (second ?? first).stop().catch(() => {});
  }
});

test('a closed link stays closed', async () => {
  const { unit, server, stop } = await startUnit();
  const link = new UnitLink(`ws://127.0.0.1:${server.port}/ws`, { firstRetryMs: 20, maxRetryMs: 40 });
  try {
    link.connect();
    await waitFor(() => link.status === 'live' && unit.displayCount === 1, 'the link to go live');
    link.close();
    await waitFor(() => unit.displayCount === 0, 'the unit to see the display go');
    await pause(200);
    assert.equal(unit.displayCount, 0, 'it must not reconnect');
    link.keyDown('K'); // harmless when closed
    link.connect(); // and connecting again does nothing
    await pause(100);
    assert.equal(unit.displayCount, 0);
  } finally {
    link.close();
    await stop();
  }
});
