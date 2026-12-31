/**
 * Choosing the simulator connection: the choice and its checks
 * (src/core/sim/panel.ts), the messages of the connection page
 * (src/core/display-protocol.ts), the unit host serving that page, the
 * automatic link, and the manager that turns a choice into a running link.
 */

import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseDisplayMessage, parseUnitMessage, PROTOCOL_VERSION } from '../src/core/display-protocol.ts';
import type { SimChoice, SimPanel, SimPanelState } from '../src/core/sim/panel.ts';
import { checkSimChoice, isHostName, isRecordingName, NO_SIM_CHOICE } from '../src/core/sim/panel.ts';
import { NO_PROFILES } from '../src/core/sim/profile.ts';
import { recordingText } from '../src/core/sim/recording.ts';
import type { LinkStatus, OwnshipSample, SimLink } from '../src/core/sim/types.ts';
import { NOT_CONNECTED } from '../src/core/sim/types.ts';
import { AutoLink } from '../src/host/simlink/auto.ts';
import { FsuipcLink } from '../src/host/simlink/fsuipc.ts';
import type { OpenBridge } from '../src/host/simlink/fsuipc-bridge.ts';
import { openBridge } from '../src/host/simlink/fsuipc-bridge.ts';
import { InternalLink } from '../src/host/simlink/internal.ts';
import { SimLinkManager } from '../src/host/simlink/manager.ts';
import { ReplayLink } from '../src/host/simlink/replay.ts';
import { XPlaneBeaconListener } from '../src/host/simlink/xplane-beacon.ts';
import type { DisplayChannel } from '../src/host/unit-host.ts';
import { UnitHost } from '../src/host/unit-host.ts';
import { FakeBridge } from './support/fake-fsuipc.ts';
import { demoFlight } from './support/flight.ts';
import { HandLink } from './support/hand-link.ts';
import { demoModel, demoSample, demoSlow } from './support/sim.ts';

async function until(condition: () => boolean, what: string, limitMs: number = 10_000): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const choice = (link: SimChoice['link'], rest: Partial<SimChoice> = {}): SimChoice => ({ link, host: null, port: null, recording: null, ...rest });

// --------------------------------------------------------------- the choice

test('a choice is taken only if every part of it holds up', () => {
  assert.deepEqual(checkSimChoice({ link: 'off' }), NO_SIM_CHOICE);
  assert.deepEqual(checkSimChoice({ link: 'xplane-udp', host: '192.168.1.20', port: 49000 }), choice('xplane-udp', { host: '192.168.1.20', port: 49000 }));
  assert.deepEqual(checkSimChoice({ link: 'msfs', host: '  sim-pc.local ', port: 5111, extra: true }), choice('msfs', { host: 'sim-pc.local', port: 5111 }), 'spaces around a name are dropped, and so is anything unknown');
  assert.deepEqual(checkSimChoice({ link: 'xplane-udp', host: '', port: null }), choice('xplane-udp'), 'an empty address is no address');
  assert.deepEqual(checkSimChoice({ link: 'fsuipc', host: '192.168.1.40' }), choice('fsuipc', { host: '192.168.1.40' }));
  assert.deepEqual(checkSimChoice({ link: 'replay', recording: 'flight-20261225-184200.jsonl' }), choice('replay', { recording: 'flight-20261225-184200.jsonl' }));

  for (const bad of [
    null, 'auto', [], 7, {},
    { link: 'telnet' }, { link: 1 },
    { link: 'xplane-udp', host: 'http://192.168.1.20' }, { link: 'xplane-udp', host: '192.168.1.20:49000' }, { link: 'xplane-udp', host: 'a b' },
    { link: 'xplane-udp', host: '-leading' }, { link: 'xplane-udp', host: 'x'.repeat(254) }, { link: 'xplane-udp', host: 'a..b' }, { link: 'xplane-udp', host: 42 },
    { link: 'xplane-udp', host: '::1' }, { link: 'xplane-udp', host: 'sim/../../etc' },
    { link: 'msfs', host: 'pc', port: 0 }, { link: 'msfs', host: 'pc', port: 65_536 }, { link: 'msfs', host: 'pc', port: 500.5 }, { link: 'msfs', host: 'pc', port: '5111' },
    { link: 'replay', recording: '../../etc/passwd' }, { link: 'replay', recording: '/etc/passwd' }, { link: 'replay', recording: 'a/b.jsonl' },
    { link: 'replay', recording: 'a\\b.jsonl' }, { link: 'replay', recording: '.hidden' }, { link: 'replay', recording: 'x'.repeat(200) }, { link: 'replay', recording: 'a..jsonl' },
  ]) {
    assert.equal(checkSimChoice(bad), null, JSON.stringify(bad));
  }
  assert.equal(isHostName('192.168.1.20'), true);
  assert.equal(isHostName('SIM-PC'), true);
  assert.equal(isHostName(''), false);
  assert.equal(isRecordingName('flight 1.jsonl'), true);
  assert.equal(isRecordingName('..'), false);
});

// ------------------------------------------------------------- the messages

test('the connection page\'s messages are checked like every other message from a display', () => {
  assert.deepEqual(parseDisplayMessage('{"type":"sim","action":"watch"}'), { type: 'sim', action: 'watch' });
  assert.deepEqual(parseDisplayMessage('{"type":"sim","action":"unwatch"}'), { type: 'sim', action: 'unwatch' });
  assert.deepEqual(parseDisplayMessage('{"type":"sim","action":"record","on":true}'), { type: 'sim', action: 'record', on: true });
  assert.deepEqual(parseDisplayMessage(JSON.stringify({ type: 'sim', action: 'choose', choice: { link: 'xplane-udp', host: ' 192.168.1.20 ', port: 49000, more: 1 } })), {
    type: 'sim', action: 'choose', choice: choice('xplane-udp', { host: '192.168.1.20', port: 49000 }),
  });
  for (const bad of [
    '{"type":"sim"}',
    '{"type":"sim","action":"reboot"}',
    '{"type":"sim","action":"record"}',
    '{"type":"sim","action":"record","on":"yes"}',
    '{"type":"sim","action":"choose"}',
    '{"type":"sim","action":"choose","choice":{"link":"xplane-udp","host":"http://evil.example/"}}',
    '{"type":"sim","action":"choose","choice":{"link":"replay","recording":"../../secret"}}',
  ]) {
    assert.equal(parseDisplayMessage(bad), null, bad);
  }
  assert.equal(PROTOCOL_VERSION, 2, 'the sim messages are an addition both sides can do without; the version did not change');

  const state = { choice: NO_SIM_CHOICE, status: NOT_CONNECTED, link: null };
  assert.deepEqual(parseUnitMessage(JSON.stringify({ type: 'sim', state })), { type: 'sim', state });
  assert.equal(parseUnitMessage('{"type":"sim"}'), null);
  assert.equal(parseUnitMessage('{"type":"sim","state":{"choice":"off"}}'), null);
});

// ------------------------------------------------- the unit host and the page

class Page implements DisplayChannel {
  isOpen = true;
  bufferedAmount = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  private listener: (text: string) => void = () => {};

  send(text: string): void {
    this.sent.push(JSON.parse(text) as Record<string, unknown>);
  }

  close(): void {
    this.isOpen = false;
  }

  onMessage(listener: (text: string) => void): void {
    this.listener = listener;
  }

  onClose(): void {}

  say(message: unknown): void {
    this.listener(JSON.stringify(message));
  }

  states(): SimPanelState[] {
    return this.sent.filter((message) => message['type'] === 'sim').map((message) => message['state'] as SimPanelState);
  }
}

/** A unit that is not asked to steer and has nothing to steer. */
const NOT_STEERING: SimPanelState['steering'] = {
  unitOn: true, bug: 'none', bugShown: true, state: 'off', fault: 'no-nav', disengaged: null, mode: null, headingMag: null, trackMag: null, held: true, bugMag: null,
  crossTrackNm: null, besideNm: 0, windFromTrue: null, windKt: null, tasKt: null, turnBankDeg: null, turnsFrom: 'usual', trimDeg: 0, turns: { bankLimitDeg: 25, turnRateLimit: 3, rollRateDegPerSec: 5, bankPerDegree: 1.5 },
  test: { state: 'idle', fromMag: null, toMag: null, shownMag: null, tookMs: null },
};

class FakePanel implements SimPanel {
  note = 'first';
  readonly chosen: SimChoice[] = [];
  readonly recorded: boolean[] = [];
  /** The profiles asked for by hand, and how often the profile files were to be read again. */
  readonly profiles: Array<string | null> = [];
  reads = 0;
  private readonly listeners = new Set<() => void>();

  state(canChoose: boolean): SimPanelState {
    return {
      choice: NO_SIM_CHOICE, link: null, status: { ...NOT_CONNECTED, detail: this.note }, ownship: null, slow: null, rate: null, around: null,
      found: [], recordings: [], recording: null, canRecord: true, canChoose, steering: NOT_STEERING, profiles: NO_PROFILES, bugFault: null,
    };
  }

  useProfile(id: string | null): void {
    this.profiles.push(id);
  }

  readProfiles(): void {
    this.reads += 1;
  }

  choose(wanted: SimChoice): void {
    this.chosen.push(wanted);
  }

  record(on: boolean): void {
    this.recorded.push(on);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  change(note: string): void {
    this.note = note;
    for (const listener of this.listeners) listener();
  }
}

function hostWithPanel(): { host: UnitHost; panel: FakePanel; advance(ms: number): void } {
  let t = 1_000_000;
  const host = new UnitHost({ selfTestMs: 0, now: () => t });
  const panel = new FakePanel();
  host.setSimPanel(panel);
  host.step();
  return {
    host,
    panel,
    advance: (ms) => {
      t += ms;
      host.step();
    },
  };
}

function attach(host: UnitHost, local: boolean): Page {
  const page = new Page();
  host.attach(page, { local });
  page.say({ type: 'hello', protocol: PROTOCOL_VERSION });
  return page;
}

test('a display that asks is told about the simulator connection: at once, on a change, and no more often than needed', () => {
  const { host, panel, advance } = hostWithPanel();
  const page = attach(host, true);
  const other = attach(host, true);
  assert.equal(page.states().length, 0, 'nothing until it asks');

  page.say({ type: 'sim', action: 'watch' });
  assert.equal(page.states().length, 1, 'told at once');
  assert.equal(page.states()[0]?.status.detail, 'first');
  assert.equal(other.states().length, 0, 'a display that did not ask is not told');

  // Nothing changed: nothing is sent, however much time passes.
  advance(100);
  advance(600);
  advance(5000);
  assert.equal(page.states().length, 1);

  // A change is passed on at the next step, not half a second later.
  panel.change('second');
  advance(50);
  assert.equal(page.states().length, 2);
  assert.equal(page.states()[1]?.status.detail, 'second');

  // Found by review: a change went out at every step, however many there were. Something that changes
  // all the time (announcements from the network can be made at any rate) is passed on ten times a second.
  for (let i = 0; i < 40; i++) {
    panel.change(`flood ${i}`);
    advance(10);
  }
  assert.ok(page.states().length >= 5 && page.states().length <= 7, `${page.states().length - 2} messages for 40 changes in 400 ms`);
  advance(100);
  assert.equal(page.states().at(-1)?.status.detail, 'flood 39', 'and the last change is not lost');
  const settled = page.states().length;

  // Values that change all the time (the aircraft's position) go out at most twice a second.
  panel.note = 'third';
  advance(100);
  advance(100);
  assert.equal(page.states().length, settled, 'not yet: 200 ms since the last one');
  advance(300);
  assert.equal(page.states().length, settled + 1);

  page.say({ type: 'sim', action: 'unwatch' });
  panel.change('fourth');
  advance(1000);
  assert.equal(page.states().length, settled + 1, 'no more after unwatch');
  host.stop();
});

test('only a display on the unit\'s own computer may change the connection or record', () => {
  const { host, panel } = hostWithPanel();
  const here = attach(host, true);
  const tablet = attach(host, false);
  here.say({ type: 'sim', action: 'watch' });
  tablet.say({ type: 'sim', action: 'watch' });
  assert.equal(here.states()[0]?.canChoose, true);
  assert.equal(tablet.states()[0]?.canChoose, false, 'the page on the tablet is told that it can only watch');

  const wanted = choice('xplane-udp', { host: '192.168.1.20', port: 49000 });
  tablet.say({ type: 'sim', action: 'choose', choice: wanted });
  tablet.say({ type: 'sim', action: 'record', on: true });
  assert.deepEqual(panel.chosen, []);
  assert.deepEqual(panel.recorded, []);

  here.say({ type: 'sim', action: 'choose', choice: wanted });
  here.say({ type: 'sim', action: 'record', on: true });
  here.say({ type: 'sim', action: 'record', on: false });
  assert.deepEqual(panel.chosen, [wanted]);
  assert.deepEqual(panel.recorded, [true, false]);

  // A choice that does not hold up never reaches the manager, wherever it comes from.
  here.say({ type: 'sim', action: 'choose', choice: { link: 'replay', recording: '../../secrets' } });
  here.say({ type: 'sim', action: 'choose', choice: { link: 'xplane-udp', host: 'http://evil.example' } });
  assert.equal(panel.chosen.length, 1);

  // A display whose place is not known is taken not to be on this computer.
  const unknown = new Page();
  host.attach(unknown);
  unknown.say({ type: 'hello', protocol: PROTOCOL_VERSION });
  unknown.say({ type: 'sim', action: 'choose', choice: wanted });
  assert.equal(panel.chosen.length, 1);
  host.stop();
});

test('a display that has not said hello, or a unit with no link manager, is not upset by the page\'s messages', () => {
  const host = new UnitHost({ selfTestMs: 0 });
  host.step();
  const page = attach(host, true);
  page.say({ type: 'sim', action: 'watch' });
  page.say({ type: 'sim', action: 'choose', choice: choice('internal') });
  page.say({ type: 'sim', action: 'record', on: true });
  host.step();
  assert.equal(page.states().length, 0, 'there is nobody to ask, so nothing is said');

  const silent = new Page();
  host.attach(silent, { local: true });
  const panel = new FakePanel();
  host.setSimPanel(panel);
  silent.say({ type: 'sim', action: 'choose', choice: choice('internal') });
  assert.deepEqual(panel.chosen, [], 'no hello, no say');
  host.stop();
});

// --------------------------------------------------------- the automatic link

/** The status and the link read afresh. (Through a function, so that one assertion does not narrow the type for the next.) */
const statusOf = (link: SimLink): LinkStatus => link.status;
const activeOf = (manager: SimLinkManager): SimLink | null => manager.active;

function statuses(link: SimLink): LinkStatus[] {
  const seen: LinkStatus[] = [];
  link.onStatus((status) => seen.push(status));
  return seen;
}

test('the automatic link uses whichever candidate finds a simulator first, and stops the others', async () => {
  const web = new HandLink({ label: 'X-PLANE WEB API' });
  const udp = new HandLink({ label: 'X-PLANE UDP' });
  const msfs = new HandLink({ label: 'MSFS SIMCONNECT', kind: 'msfs' });
  const auto = new AutoLink({ candidates: [web, udp, msfs], searchAgainAfterMs: 80 });
  const seen = statuses(auto);
  const samples: OwnshipSample[] = [];
  auto.onOwnship((sample) => samples.push(sample));
  try {
    assert.deepEqual(auto.trying, ['X-PLANE WEB API', 'X-PLANE UDP', 'MSFS SIMCONNECT']);
    await auto.connect();
    assert.deepEqual(statusOf(auto), { state: 'connecting', detail: 'looking for a simulator', simulator: null, address: null });
    assert.equal(auto.label, 'AUTO');
    assert.deepEqual([web.connects, udp.connects, msfs.connects], [1, 1, 1], 'every candidate looks at once');

    // What a candidate says while it is still looking is its own business.
    udp.say('connecting', 'waiting for X-Plane to announce itself');
    assert.equal(statusOf(auto).detail, 'looking for a simulator');

    // MSFS is found.
    msfs.say('live', '', { simulator: 'MSFS 2024 1.9.37', address: null });
    msfs.sample(demoSample({ lat: 47 }));
    assert.equal(auto.label, 'MSFS SIMCONNECT');
    assert.equal(auto.kind, 'msfs');
    assert.equal(auto.inUse, msfs);
    assert.deepEqual(statusOf(auto), { state: 'live', detail: '', simulator: 'MSFS 2024 1.9.37', address: null });
    assert.equal(samples.at(-1)?.lat, 47);
    await pause(10);
    assert.deepEqual([web.disconnects, udp.disconnects, msfs.disconnects], [1, 1, 0], 'the others stop looking');

    // A candidate that is not in use is not listened to.
    udp.sample(demoSample({ lat: -10 }));
    assert.equal(samples.at(-1)?.lat, 47);

    // MSFS is quit. For a while the link waits for it; then the others look again as well.
    msfs.say('connecting', 'MSFS has closed');
    assert.equal(statusOf(auto).state, 'stale');
    assert.equal(statusOf(auto).detail, 'MSFS has closed');
    assert.deepEqual([web.connects, udp.connects], [1, 1]);
    await until(() => web.connects === 2 && udp.connects === 2, 'the other candidates to be started again');
    assert.equal(msfs.connects, 1, 'the one in use was never stopped');

    // X-Plane is started instead.
    udp.say('live', '', { simulator: 'X-Plane 12', address: '192.168.1.20:49000' });
    udp.sample(demoSample({ lat: 33 }));
    assert.equal(auto.label, 'X-PLANE UDP');
    assert.equal(auto.kind, 'xplane');
    assert.equal(statusOf(auto).state, 'live');
    assert.equal(samples.at(-1)?.lat, 33);
    await pause(10);
    assert.equal(msfs.disconnects, 1, 'and MSFS is no longer waited for');
    assert.equal(web.disconnects, 2);

    const order = seen.map((status) => status.state).filter((state, index, all) => state !== all[index - 1]);
    assert.deepEqual(order, ['connecting', 'live', 'stale', 'live']);
  } finally {
    await auto.disconnect();
  }
  assert.equal(statusOf(auto).state, 'disconnected');
  assert.equal(auto.label, 'AUTO');
  // Everything is stopped, and what a candidate does now reaches nobody.
  const count = samples.length;
  udp.sample(demoSample());
  assert.equal(samples.length, count);
});

test('when the simulator in use comes back by itself, the others are stopped again', async () => {
  const web = new HandLink({ label: 'X-PLANE WEB API' });
  const udp = new HandLink({ label: 'X-PLANE UDP' });
  const auto = new AutoLink({ candidates: [web, udp], searchAgainAfterMs: 40 });
  try {
    await auto.connect();
    web.sample(demoSample());
    assert.equal(auto.inUse, web);
    web.say('connecting', 'X-Plane closed the connection');
    await until(() => udp.connects === 2, 'the other candidate to be started again');
    web.sample(demoSample()); // X-Plane is back on the same link
    assert.equal(statusOf(auto).state, 'live');
    assert.equal(auto.inUse, web);
    await pause(10);
    assert.equal(udp.disconnects, 2);
  } finally {
    await auto.disconnect();
  }
});

test('a candidate that is still starting when another finds the simulator is stopped too', async () => {
  // Found by review: only candidates that had reported something were stopped. One that was still inside
  // connect() (waiting for its network port, say) went on looking for a simulator nobody wanted any more.
  class SlowStarter extends HandLink {
    override async connect(): Promise<void> {
      this.connects += 1;
      await pause(60); // it has not said a word yet
      this.say('connecting', 'looking');
    }
  }
  const web = new HandLink({ label: 'X-PLANE WEB API' });
  const udp = new SlowStarter({ label: 'X-PLANE UDP' });
  const auto = new AutoLink({ candidates: [web, udp], searchAgainAfterMs: 5000 });
  try {
    const connecting = auto.connect();
    await pause(10);
    assert.equal(statusOf(udp).state, 'disconnected', 'the slow one is still starting');
    web.sample(demoSample());
    assert.equal(auto.inUse, web);
    await pause(10);
    assert.equal(udp.disconnects, 1, 'and is stopped all the same');
    await connecting;
  } finally {
    await auto.disconnect();
  }
});

// ---------------------------------------------------------------- the manager

async function withManager(
  run: (things: { manager: SimLinkManager; host: UnitHost; folder: string; choices: SimChoice[]; lines: string[]; made: Map<string, HandLink>; beacons: XPlaneBeaconListener }) => Promise<void>,
  options: { platform?: string; hand?: SimChoice['link'][]; bridgeFile?: string; openBridge?: OpenBridge } = {},
): Promise<void> {
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-manager-'));
  const host = new UnitHost({ selfTestMs: 0 });
  host.step();
  const choices: SimChoice[] = [];
  const lines: string[] = [];
  const made = new Map<string, HandLink>();
  const beacons = new XPlaneBeaconListener({ port: 0 });
  const manager = new SimLinkManager({
    unit: host,
    recordingsFolder: path.join(folder, 'recordings'),
    appVersion: '9.9.9',
    log: (line) => lines.push(line),
    onChoice: (chosen) => choices.push(chosen),
    beacons,
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.bridgeFile ? { bridgeFile: options.bridgeFile } : {}),
    ...(options.openBridge ? { openBridge: options.openBridge } : {}),
    // The links that would go out on the network are replaced by ones the test drives.
    makeLink: (chosen) => {
      if (!(options.hand ?? ['xplane-web', 'xplane-udp', 'msfs']).includes(chosen.link)) return undefined;
      const link = new HandLink({ label: chosen.link.toUpperCase() });
      made.set(chosen.link, link);
      return link;
    },
  });
  try {
    await run({ manager, host, folder, choices, lines, made, beacons });
  } finally {
    await manager.close();
    host.stop();
    await rm(folder, { recursive: true, force: true });
  }
}

test('a choice becomes a running link that feeds the unit; another choice takes its place', async () => {
  await withManager(async ({ manager, host, choices, made }) => {
    assert.deepEqual(manager.choice, NO_SIM_CHOICE);
    assert.equal(activeOf(manager), null);
    assert.equal(manager.state(true).status.state, 'disconnected');

    await manager.choose(choice('internal'));
    assert.ok(activeOf(manager) instanceof InternalLink);
    assert.equal(host.sim, activeOf(manager), 'the unit is fed from it');
    assert.equal(host.cdu.system.sim.state, 'live');
    // On a computer that is busy with other work the first samples come late: it is given time to catch up.
    await until(() => (manager.state(true).rate?.samplesPerSecond ?? 0) > 10, 'the sample rate to be counted', 15_000);
    const state = manager.state(true);
    assert.deepEqual(state.link, { kind: 'internal', label: 'SIMULATOR' });
    assert.equal(state.status.state, 'live');
    assert.ok(state.ownship !== null && state.slow !== null);
    assert.ok(state.rate !== null && state.rate.samplesPerSecond > 10 && state.rate.samplesPerSecond < 30, `${state.rate?.samplesPerSecond} samples a second`);
    assert.ok(state.rate.longestGapMs > 20 && state.rate.longestGapMs < 500);
    assert.equal(state.canChoose, true);
    assert.equal(manager.state(false).canChoose, false);

    const demo = activeOf(manager);
    await manager.choose(choice('xplane-udp', { host: '192.168.1.20', port: 49000 }));
    assert.equal(demo?.status.state, 'disconnected', 'the old link was stopped');
    const udp = made.get('xplane-udp');
    assert.ok(udp);
    assert.equal(activeOf(manager), udp);
    assert.equal(host.cdu.system.sim.link?.label, 'XPLANE-UDP');
    assert.equal(host.cdu.system.sim.state, 'connecting');
    assert.equal(manager.state(true).ownship, null, 'nothing of the old link is shown as the new one\'s');

    await manager.choose(choice('off'));
    assert.equal(activeOf(manager), null);
    assert.equal(host.sim, null);
    assert.equal(udp.status.state, 'disconnected');
    assert.equal(host.cdu.system.sim.link, null);

    assert.deepEqual(choices.map((chosen) => chosen.link), ['internal', 'xplane-udp', 'off'], 'each choice is handed on to be remembered');
    assert.equal(choices[1]?.host, '192.168.1.20');
  });
});

test('what does not hold up as a choice means "off"', async () => {
  await withManager(async ({ manager, host }) => {
    await manager.choose(choice('internal'));
    await manager.choose({ link: 'xplane-udp', host: 'http://evil.example/', port: null, recording: null });
    assert.deepEqual(manager.choice, NO_SIM_CHOICE);
    assert.equal(activeOf(manager), null);
    assert.equal(host.sim, null);
    await manager.choose({ link: 'replay', host: null, port: null, recording: '../../../etc/passwd' });
    assert.deepEqual(manager.choice, NO_SIM_CHOICE);
  });
});

test('choices made in quick succession are carried out one after another, and the last one stands', async () => {
  await withManager(async ({ manager, host, made }) => {
    const all = [manager.choose(choice('internal')), manager.choose(choice('xplane-web')), manager.choose(choice('msfs', { host: 'sim-pc', port: 5111 })), manager.choose(choice('xplane-udp'))];
    await Promise.all(all);
    assert.equal(manager.choice.link, 'xplane-udp');
    assert.equal(activeOf(manager), made.get('xplane-udp'));
    assert.equal(host.sim, made.get('xplane-udp'));
    assert.equal(made.get('xplane-web')?.status.state, 'disconnected');
    assert.equal(made.get('msfs')?.status.state, 'disconnected');
    assert.deepEqual([made.get('xplane-web')?.connects, made.get('msfs')?.connects, made.get('xplane-udp')?.connects], [1, 1, 1]);
  });
});

test('X-Plane\'s announcements are listened for only while a choice needs them', async () => {
  await withManager(async ({ manager, beacons }) => {
    assert.equal(beacons.listening, false);
    await manager.choose(choice('xplane-udp', { host: '192.168.1.20' }));
    assert.equal(beacons.listening, false, 'an address was given');
    await manager.choose(choice('xplane-udp'));
    assert.equal(beacons.listening, true, 'no address: X-Plane has to be heard');
    await manager.choose(choice('internal'));
    assert.equal(beacons.listening, false);
    await manager.choose(choice('auto'));
    assert.equal(beacons.listening, true);
    assert.ok(activeOf(manager) instanceof AutoLink);
    await manager.choose(choice('off'));
    assert.equal(beacons.listening, false);
  }, { hand: [] });
});

test('the automatic search looks for MSFS and for FSUIPC only on Windows', async () => {
  await withManager(async ({ manager }) => {
    await manager.choose(choice('auto'));
    assert.deepEqual((activeOf(manager) as AutoLink).trying, ['X-PLANE WEB API', 'X-PLANE UDP']);
  }, { platform: 'darwin', hand: [] });
  await withManager(async ({ manager }) => {
    await manager.choose(choice('auto'));
    assert.deepEqual((activeOf(manager) as AutoLink).trying, ['X-PLANE WEB API', 'X-PLANE UDP', 'MSFS SIMCONNECT', 'FSUIPC']);
  }, { platform: 'win32', hand: [] });
});

test('the choice of FSUIPC makes a link to it, with an address or without, and the profiles that are for it', async () => {
  await withManager(async ({ manager, lines }) => {
    await manager.choose(choice('fsuipc'));
    assert.ok(activeOf(manager) instanceof FsuipcLink);
    assert.match(manager.state(true).status.detail, /^FSUIPC runs on Windows/);
    const { inUse, choices } = manager.state(true).profiles;
    assert.deepEqual([inUse?.id, inUse?.how, choices.map(({ id }) => id)], ['stock-fsuipc', 'FSUIPC offset 07CC, in whole degrees', ['stock-fsuipc', 'fsuipc-control']]);
    assert.ok(lines.includes('simulator connection: FSUIPC'));
    const nobody = createServer();
    await new Promise<void>((resolve) => nobody.listen(0, '127.0.0.1', resolve));
    const { port } = nobody.address() as AddressInfo;
    await new Promise<void>((resolve) => nobody.close(() => resolve()));
    await manager.choose(choice('fsuipc', { host: '127.0.0.1', port }));
    await until(() => manager.state(true).status.detail === `the bridge to FSUIPC is not answering at 127.0.0.1:${port}`, 'nobody to answer');
  }, { platform: 'darwin' });
});

test('on the simulator PC the bridge is started from its file; an FSUIPC that has MSFS is used when it was chosen, and left to MSFS\'s own link in a search', async () => {
  const model = demoModel();
  for (const link of ['fsuipc', 'auto'] as const) {
    const fake = new FakeBridge();
    await fake.listen();
    fake.table.model(model.sample(), model);
    fake.table.about(0x7510_0000, 14, 121);
    const asked: unknown[] = [];
    try {
      await withManager(async ({ manager }) => {
        await manager.choose(choice(link));
        const status = (): LinkStatus => manager.state(true).status;
        if (link === 'fsuipc') {
          await until(() => status().state === 'live', 'MSFS through FSUIPC');
          assert.equal(status().simulator, 'MSFS 2024, FSUIPC 7.5.10');
        } else {
          await until(() => fake.questions.length >= 1, 'FSUIPC to be asked');
          await pause(100);
          assert.deepEqual([status().state, status().detail, (activeOf(manager) as AutoLink).inUse?.label], ['connecting', 'looking for a simulator', undefined]);
          // Prepar3D in its place is used at once.
          fake.table.about(0x5151_0000, 12, 45);
          await until(() => status().state === 'live', 'Prepar3D');
          assert.equal(status().simulator, 'Prepar3D v4.5, FSUIPC 5.151');
        }
        assert.deepEqual(asked, [[null, '/unit/bridge/fsuipc-bridge.cs']], link);
      }, {
        platform: 'win32', hand: [], bridgeFile: '/unit/bridge/fsuipc-bridge.cs',
        openBridge: (target, options) => {
          asked.push([target, options?.source]);
          return openBridge({ host: '127.0.0.1', port: fake.port }, options);
        },
      });
    } finally {
      await fake.close();
    }
  }
});

test('what goes into the application with the bridge is there', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  assert.ok((await stat(path.join(root, 'bridge', 'fsuipc-bridge.cs'))).isFile());
  for (const user of ['src/electron/main.ts', 'tools/lite.mjs']) assert.match(await readFile(path.join(root, user), 'utf8'), /path\.join\([a-zA-Z.()]+, 'bridge', 'fsuipc-bridge\.cs'\)/, user);
});

test('an X-Plane that has announced itself is offered on the connection page', async () => {
  await withManager(async ({ manager, beacons }) => {
    let changes = 0;
    manager.onChange(() => changes++);
    await manager.choose(choice('xplane-udp'));
    const before = changes;
    // What the listener would do on hearing a beacon.
    (beacons as unknown as { receive(message: Buffer, address: string): void }).receive(
      Buffer.concat([Buffer.from('BECN\0'), Buffer.from([1, 2]), Buffer.from(new Int32Array([1, 120405, 1]).buffer), Buffer.from(new Uint16Array([49000]).buffer), Buffer.from('SIM-<PC>\0'), Buffer.from([0, 0])]),
      '192.168.1.20',
    );
    assert.equal(changes, before + 1, 'the page is told at once');
    assert.deepEqual(manager.state(true).found, [{ link: 'xplane-udp', name: 'X-Plane 12 on SIM-<PC>', host: '192.168.1.20', port: 49000 }]);
  });
});

test('a flight is recorded into the recordings folder and can be chosen for replay by its name', async () => {
  await withManager(async ({ manager, host, folder }) => {
    assert.deepEqual(manager.state(true).recordings, []);
    assert.equal(manager.state(true).canRecord, true);
    manager.record(true);
    await pause(30);
    assert.equal(manager.state(true).recording, null, 'there is no link to record');

    await manager.choose(choice('internal'));
    manager.record(true);
    await until(() => manager.state(true).recording !== null, 'the recording to start');
    const name = manager.state(true).recording?.name ?? '';
    assert.match(name, /^flight-\d{8}-\d{6}\.jsonl$/);
    await until(() => (manager.state(true).recording?.bytes ?? 0) > 2000, 'something to be recorded');
    manager.record(false);
    await until(() => manager.state(true).recording === null, 'the recording to stop');
    assert.deepEqual(await readdir(path.join(folder, 'recordings')), [name]);
    await until(() => manager.state(true).recordings.length === 1, 'the recording to be listed');
    assert.deepEqual(manager.state(true).recordings, [name]);

    await manager.choose(choice('replay', { recording: name }));
    assert.ok(activeOf(manager) instanceof ReplayLink);
    await until(() => host.cdu.system.sim.state === 'live', 'the replay to feed the unit');
    assert.equal(manager.state(true).status.address, name);
    assert.equal(manager.state(true).link?.label, 'REPLAY');
  });
});

test('changing the connection ends a recording, so that a file holds one flight', async () => {
  await withManager(async ({ manager, lines }) => {
    await manager.choose(choice('internal'));
    manager.record(true);
    await until(() => manager.state(true).recording !== null, 'the recording to start');
    await manager.choose(choice('off'));
    assert.equal(manager.state(true).recording, null);
    assert.ok(lines.some((line) => line.startsWith('recording ended')));
  });
});

test('only real recordings in the folder are listed, the newest first', async () => {
  await withManager(async ({ manager, folder }) => {
    const recordings = path.join(folder, 'recordings');
    await manager.choose(choice('internal'));
    manager.record(true);
    await until(() => manager.state(true).recording !== null, 'the folder to be made');
    manager.record(false);
    await until(() => manager.state(true).recording === null, 'the recording to stop');
    const first = (await readdir(recordings))[0] ?? '';
    await writeFile(path.join(recordings, 'notes.txt'), 'not a recording');
    await writeFile(path.join(recordings, '.hidden.jsonl'), 'not listed');
    await pause(1100); // file times have a resolution; make the next one clearly newer
    await writeFile(path.join(recordings, 'later flight.jsonl'), recordingText(demoFlight()));
    await pause(1000); // the list is read from the disk at most every two seconds
    await until(() => manager.state(true).recordings.length === 2, 'the list to be read again', 4000);
    assert.deepEqual(manager.state(true).recordings, ['later flight.jsonl', first]);
  });
});

test('a recording chosen from anywhere on the disk (the file dialog) is replayed; a missing one says so', async () => {
  await withManager(async ({ manager, host, folder }) => {
    const elsewhere = path.join(folder, 'elsewhere flight.jsonl');
    await writeFile(elsewhere, recordingText(demoFlight()));
    await manager.replayFile(elsewhere);
    assert.equal(manager.choice.link, 'replay');
    assert.equal(manager.choice.recording, 'elsewhere flight.jsonl');
    await until(() => host.cdu.system.sim.state === 'live', 'the replay to feed the unit');

    await manager.choose(choice('replay', { recording: 'no-such-flight.jsonl' }));
    await until(() => manager.state(true).status.detail !== '' && manager.state(true).status.state === 'disconnected', 'the failure to be reported');
    assert.match(manager.state(true).status.detail, /could not be read/);

    await manager.choose(choice('replay'));
    await until(() => manager.state(true).status.detail === 'no recording was chosen', 'the missing choice to be reported');
  });
});

test('the figures for the connection page do not pile up while no page is open', async () => {
  // Found by review: the arrival time of every sample was kept until a page asked for the figures. With
  // no page open that was for ever: twelve million numbers after a week.
  await withManager(async ({ manager, made }) => {
    await manager.choose(choice('xplane-web'));
    const link = made.get('xplane-web');
    assert.ok(link);
    for (let i = 0; i < 20_000; i++) link.sample(demoSample());
    const held = (manager as unknown as { arrivals: number[] }).arrivals.length;
    assert.ok(held <= 2000, `${held} arrival times are held after 20,000 samples`);
    assert.ok((manager.state(true).rate?.samplesPerSecond ?? 0) > 0, 'and the figures are still there');
  });
});

test('a choice made while "replay this file" is still waiting its turn plays what was chosen, not that file', async () => {
  // Found by review: the path of the picked file was kept beside the queue, and the next choice of a
  // recording played it under the other recording's name.
  await withManager(async ({ manager, folder }) => {
    const recordings = path.join(folder, 'recordings');
    await manager.choose(choice('internal'));
    manager.record(true);
    await until(() => manager.state(true).recording !== null, 'the folder to be made');
    manager.record(false);
    await until(() => manager.state(true).recording === null, 'the recording to stop');
    await writeFile(path.join(recordings, 'in-folder.jsonl'), recordingText(demoFlight()));
    const picked = path.join(folder, 'picked-in-dialog.jsonl');
    await writeFile(picked, recordingText(demoFlight()));

    const first = manager.replayFile(picked);
    const second = manager.choose(choice('replay', { recording: 'in-folder.jsonl' }));
    await Promise.all([first, second]);
    assert.equal(manager.choice.recording, 'in-folder.jsonl');
    assert.equal(manager.state(true).status.address, 'in-folder.jsonl', 'the link plays the recording the page names');

    // And the other way round: the picked file is played when it is what was asked for last.
    const third = manager.choose(choice('replay', { recording: 'in-folder.jsonl' }));
    const fourth = manager.replayFile(picked);
    await Promise.all([third, fourth]);
    assert.equal(manager.state(true).status.address, 'picked-in-dialog.jsonl');
  });
});

test('one entry of the recordings folder that cannot be looked at does not empty the list', async () => {
  // Found by review: a link that points nowhere made the page say there was no recording to play.
  await withManager(async ({ manager, folder }) => {
    const recordings = path.join(folder, 'recordings');
    await manager.choose(choice('internal'));
    manager.record(true);
    await until(() => manager.state(true).recording !== null, 'the folder to be made');
    manager.record(false);
    await until(() => manager.state(true).recording === null, 'the recording to stop');
    await symlink(path.join(recordings, 'nowhere.jsonl'), path.join(recordings, 'old-link.jsonl'));
    await writeFile(path.join(recordings, 'second.jsonl'), recordingText(demoFlight()));
    await pause(2100); // the list is read from the disk at most every two seconds
    const listed = manager.state(true).recordings;
    assert.equal(listed.length, 2, JSON.stringify(listed));
    assert.ok(listed.includes('second.jsonl') && !listed.includes('old-link.jsonl'));
  });
});

test('a link that never comes back from connecting or disconnecting does not hold up what waits behind it', async () => {
  // Found by review: one link stuck in connect() (its network port could not be opened) left every later
  // choice waiting for ever, and the program could not quit.
  const host = new UnitHost({ selfTestMs: 0 });
  const lines: string[] = [];
  const stuck = new (class extends HandLink {
    override connect(): Promise<void> {
      this.connects += 1;
      return new Promise(() => {}); // never
    }

    override disconnect(): Promise<void> {
      this.disconnects += 1;
      return new Promise(() => {});
    }
  })({ label: 'STUCK' });
  const manager = new SimLinkManager({
    unit: host,
    log: (line) => lines.push(line),
    linkTimeoutMs: 80,
    beacons: new XPlaneBeaconListener({ port: 0 }),
    makeLink: (chosen) => (chosen.link === 'xplane-udp' ? stuck : undefined),
  });
  try {
    const started = performance.now();
    await manager.choose(choice('xplane-udp', { host: '192.168.1.20' }));
    await manager.choose(choice('internal'));
    assert.ok(performance.now() - started < 2000, 'both choices were carried out');
    assert.equal(manager.choice.link, 'internal');
    await until(() => host.cdu.system.sim.state === 'live', 'the next link to feed the unit');
    assert.equal(stuck.disconnects, 1);
    assert.ok(lines.some((line) => line.includes('STUCK') && line.includes('did not finish')), lines.join('\n'));
    await manager.close();
    assert.ok(performance.now() - started < 3000, 'and the manager could be closed');
  } finally {
    await manager.close();
    host.stop();
  }
});

test('a manager with no folder cannot record, and says so to the page', async () => {
  const host = new UnitHost({ selfTestMs: 0 });
  const manager = new SimLinkManager({ unit: host, beacons: new XPlaneBeaconListener({ port: 0 }) });
  try {
    assert.equal(manager.state(true).canRecord, false);
    await manager.choose(choice('internal'));
    manager.record(true);
    await pause(40);
    assert.equal(manager.state(true).recording, null);
    assert.deepEqual(manager.state(true).recordings, []);
  } finally {
    await manager.close();
    host.stop();
  }
});

test('after close nothing is running and no choice is carried out', async () => {
  const host = new UnitHost({ selfTestMs: 0 });
  const beacons = new XPlaneBeaconListener({ port: 0 });
  const manager = new SimLinkManager({ unit: host, beacons });
  await manager.choose(choice('auto'));
  const auto = manager.active;
  assert.ok(auto);
  await manager.close();
  assert.equal(statusOf(auto).state, 'disconnected');
  assert.equal(beacons.listening, false);
  assert.equal(host.sim, null);
  await manager.choose(choice('internal'));
  assert.equal(activeOf(manager), null, 'closed is closed');
  host.stop();
});

test('the slow state reaches the unit through a link chosen by the manager', async () => {
  await withManager(async ({ manager, host, made }) => {
    await manager.choose(choice('xplane-web'));
    const link = made.get('xplane-web');
    assert.ok(link);
    link.slow(demoSlow());
    link.sample(demoSample());
    assert.equal(host.cdu.system.sim.slow?.radios.transponderCode, 1200);
    assert.equal(manager.state(true).slow?.radios.transponderCode, 1200);
  });
});
