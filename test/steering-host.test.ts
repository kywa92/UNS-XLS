/**
 * The host's part in the steering: what it tells the unit
 * of a link whose way to the heading bug changes, what it does with what the
 * steering panel asks for, which aircraft profile the link manager chooses,
 * and how the automatic link passes the bug and the profile on.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { parseDisplayMessage, PROTOCOL_VERSION } from '../src/core/display-protocol.ts';
import { planWaypoint } from '../src/core/fpl/plans.ts';
import { advance } from '../src/core/geo/course.ts';
import { DEFAULT_TURN_PROFILE } from '../src/core/guidance/turn.ts';
import { readUnitLine } from '../src/core/sim/unit-lines.ts';
import { FlightModel } from '../src/core/sim/flight-model.ts';
import type { SimChoice, SimPanelState } from '../src/core/sim/panel.ts';
import type { AircraftProfile } from '../src/core/sim/profile.ts';
import { PROFILE_FORMAT, PROFILE_VERSION, STOCK_MSFS, STOCK_XPLANE } from '../src/core/sim/profile.ts';
import type { HeadingBugTarget, LinkCapabilities, LinkKind, OwnshipSample, ProfiledLink, SimLink, SlowState } from '../src/core/sim/types.ts';
import { EMPTY_SLOW_STATE } from '../src/core/sim/types.ts';
import { AutoLink } from '../src/host/simlink/auto.ts';
import { LinkBase } from '../src/host/simlink/base.ts';
import { InternalLink } from '../src/host/simlink/internal.ts';
import { SimLinkManager } from '../src/host/simlink/manager.ts';
import type { DisplayChannel } from '../src/host/unit-host.ts';
import { UnitHost } from '../src/host/unit-host.ts';
import { fix, MEET } from './support/corner.ts';
import { HandLink } from './support/hand-link.ts';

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

/**
 * A link to a simulator that the test moves by hand: its heading bug can be set, and it takes an aircraft
 * profile. What it can do with the bug is what the test says, or what the profile in use says.
 */
class SimHand extends LinkBase implements HeadingBugTarget, ProfiledLink {
  /** Not fixed: a link that looks for any simulator is the one it finds, and may go over to another. */
  kind: LinkKind;
  label: string;
  /** What the link says it can do with the bug. Null: as the profile in use says. */
  can: LinkCapabilities['headingBug'] | null = null;
  shown: boolean | null = null;
  readonly bugs: number[] = [];
  readonly profiles: AircraftProfile[] = [];
  /** Commands and profiles in the order they came. */
  readonly order: string[] = [];
  bugFault: string | null = null;

  constructor(kind: LinkKind, label: string = 'SIM HAND') {
    super();
    this.kind = kind;
    this.label = label;
  }

  get capabilities(): LinkCapabilities {
    const profile = this.profiles.at(-1);
    return { ownshipRateHz: 20, headingBug: this.can ?? profile?.bug.steps ?? 'none', headingBugShown: this.shown ?? (profile === undefined ? true : profile.bug.read !== null) };
  }

  async connect(): Promise<void> {
    this.report('connecting', 'looking');
  }

  async disconnect(): Promise<void> {
    this.report('disconnected');
  }

  say(...args: Parameters<LinkBase['report']>): void {
    this.report(...args);
  }

  sample(sample: OwnshipSample): void {
    this.emitOwnship(sample);
  }

  slow(state: SlowState): void {
    this.emitSlow(state);
  }

  setHeadingBug(magneticDegrees: number): void {
    this.bugs.push(magneticDegrees);
    this.order.push(`bug ${magneticDegrees}`);
  }

  useProfile(profile: AircraftProfile): void {
    this.profiles.push(profile);
    this.order.push(`profile ${profile.id}`);
  }
}

const slowOf = (title: string | null, type: string | null, bug: number | null = 77): SlowState => ({
  ...EMPTY_SLOW_STATE,
  autopilot: { engaged: true, headingMode: true, headingBugMag: bug, bankLimitDeg: null },
  aircraft: { title, type },
});

/** A host with a clock of its own and a link, with an aircraft in the air on the first leg of a plan. */
function hosted(link: SimHand): { host: UnitHost; model: FlightModel; lines: string[]; fly(seconds: number): void } {
  let t = 1_000_000;
  const lines: string[] = [];
  const host = new UnitHost({ selfTestMs: 0, now: () => t, log: (text) => lines.push(text) });
  host.step();
  const from = fix('AAA', advance(MEET, 220, 200));
  const to = fix('BBB', MEET);
  host.cdu.system.plans.replace('active', [from, to].map(planWaypoint));
  const model = new FlightModel({ position: advance(MEET, 220, 150), headingTrue: 40, tasKt: 250, variationEast: 10 });
  host.setSimLink(link);
  link.say('live', '');
  const fly = (seconds: number): void => {
    for (let i = 0; i < seconds * 10; i++) {
      model.step(0.1);
      t += 100;
      link.sample(model.sample());
      host.step();
    }
  };
  fly(0.1);
  // The simulator says which aircraft this is and where its bug stands: until it has, the unit moves nothing in it.
  link.slow(slowOf(null, null));
  host.cdu.system.flyLeg(planWaypoint(from), planWaypoint(to));
  return { host, model, lines, fly };
}

// ------------------------------------------------------------------ the host

test('the host tells the unit when what the link can do with the heading bug changes, and passes a command on only while the link says that it can', () => {
  const link = new SimHand('xplane');
  link.can = 'none';
  const { host, fly } = hosted(link);
  const panel = (): SimPanelState['steering'] => host.cdu.system.steeringPanel();
  assert.equal(panel().bug, 'none');
  assert.equal(host.cdu.setSteering(true), false);

  // The link finds what it is talking to and how its bug is set: said with its next report.
  link.can = 'fractional';
  assert.equal(panel().bug, 'none', 'not until the link has reported');
  link.say('live', 'another word');
  assert.equal(panel().bug, 'fractional');
  assert.equal(panel().bugShown, true);
  assert.equal(host.cdu.setSteering(true), true);
  fly(1);
  assert.equal(host.cdu.system.coupling.state, 'active');
  assert.equal(link.bugs.length, 1);

  // The same again with every report: nothing changes, and the unit steers on.
  link.say('live', 'a third word');
  link.slow(slowOf('Some aircraft', 'B738', link.bugs.at(-1) ?? 0));
  assert.equal(host.cdu.system.coupling.state, 'active');
  // Whole degrees from now on (another aircraft, another profile): another way to the bug. Said with the slow state.
  link.can = 'whole-degrees';
  link.slow(slowOf('Another aircraft', 'C172'));
  assert.equal(panel().bug, 'whole-degrees');
  assert.equal(host.cdu.system.coupling.state, 'off', 'the unit does not steer until the pilot says so again');
  // And an aircraft that does not show its bug.
  link.shown = false;
  link.slow(slowOf('Another aircraft', 'C172', null));
  assert.equal(panel().bugShown, false);

  // A link that says it cannot, at the moment of a command, is given none: whatever the unit thinks it can.
  link.shown = null;
  link.slow(slowOf('Another aircraft', 'C172'));
  assert.equal(host.cdu.setSteering(true), true);
  const before = link.bugs.length;
  link.can = 'none';
  fly(2);
  assert.equal(link.bugs.length, before, 'not one command reached the link');
  // The next report brings the unit into line.
  link.say('live', '');
  link.say('live', 'again');
  assert.equal(panel().bug, 'none');
  assert.equal(host.cdu.system.coupling.state, 'off');
  host.stop();
});

test('after a link was lost and is back, the unit moves nothing until the simulator has said which aircraft it is', () => {
  const link = new SimHand('xplane');
  link.can = 'fractional';
  const { host, fly } = hosted(link);
  assert.equal(host.cdu.setSteering(true), true);
  fly(2);
  assert.equal(host.cdu.system.coupling.state, 'active');
  const before = link.bugs.length;
  assert.ok(before >= 1);
  // The simulator is lost for a while (another aircraft may be loading), and comes back.
  link.say('stale', 'no data');
  fly(1);
  assert.equal(host.cdu.system.coupling.state, 'armed');
  link.say('live', '');
  fly(2);
  assert.equal(host.cdu.system.coupling.state, 'armed', 'samples alone say nothing of which aircraft this is');
  assert.equal(link.bugs.length, before, 'not one command meanwhile');
  // It says so: the same aircraft. The unit steers on, as the pilot had asked.
  link.slow(slowOf(null, null, link.bugs.at(-1) ?? 77));
  fly(1);
  assert.equal(host.cdu.system.coupling.state, 'active');
  host.stop();
});

test('another aircraft loaded while the link was away: its profile is taken up before anything is written to it, and the unit does not steer it', async () => {
  let t = 2_000_000;
  const m = managed({ 'b738.json': profileFile('My 737', 'xplane', { aircraft: { type: ['B738'] }, headingBug: { set: 'laminar/B738/heading', read: 'laminar/B738/heading' } }) }, () => t);
  m.next.kind = 'xplane';
  const model = new FlightModel({ position: advance(MEET, 220, 150), headingTrue: 40, tasKt: 250, variationEast: 10 });
  try {
    await m.manager.choose({ ...ANY_LINK, link: 'xplane-udp' });
    const link = m.links[0] ?? assert.fail('no link was made');
    const fly = (seconds: number): void => {
      for (let i = 0; i < seconds * 10; i++) {
        model.step(0.1);
        t += 100;
        link.sample(model.sample());
        m.host.step();
      }
    };
    const from = fix('AAA', advance(MEET, 220, 200));
    const to = fix('BBB', MEET);
    m.host.cdu.system.plans.replace('active', [from, to].map(planWaypoint));
    link.say('live', '');
    fly(0.1);
    link.slow(slowOf(null, 'C172'));
    m.host.cdu.system.flyLeg(planWaypoint(from), planWaypoint(to));
    assert.equal(m.host.cdu.setSteering(true), true);
    fly(2);
    assert.equal(m.host.cdu.system.coupling.state, 'active');
    assert.equal(link.profiles.at(-1)?.id, 'stock-xplane');
    link.order.length = 0;

    // The pilot loads a 737, for which there is a profile. The link is lost while it loads.
    link.say('stale', 'no data');
    fly(1);
    link.say('live', '');
    fly(1);
    assert.deepEqual(link.order, [], 'nothing is asked of an aircraft that has not been named');
    link.slow(slowOf(null, 'B738'));
    assert.deepEqual(link.order, ['profile file:b738.json'], 'its profile, and no command by the profile before');
    assert.equal(m.host.cdu.system.coupling.state, 'off', 'another aircraft is not steered until the pilot says so');
    fly(2);
    assert.deepEqual(link.order, ['profile file:b738.json']);
  } finally {
    await m.end();
  }
});

test('Found by review: a link that goes over to another connection is another aircraft to the unit, which does not steer it until the pilot says so', () => {
  // The link that looks for any simulator had X-Plane through its Web API, lost it, and finds an X-Plane over UDP:
  // the same one, or another on the network. What it can do with the bug is the same, and so is the profile.
  const link = new SimHand('xplane', 'X-PLANE WEB (this PC)');
  link.can = 'fractional';
  const { host, fly } = hosted(link);
  assert.equal(host.cdu.setSteering(true), true);
  fly(2);
  assert.equal(host.cdu.system.coupling.state, 'active');
  // Lost and found through the same connection: the unit steers on, as the pilot had asked.
  link.say('stale', 'no data');
  fly(1);
  link.say('live', '');
  link.slow(slowOf(null, null, link.bugs.at(-1) ?? 77));
  fly(1);
  assert.equal(host.cdu.system.coupling.state, 'active');
  const before = link.bugs.length;

  // Lost again, and this time found through the other connection.
  link.say('stale', 'no data');
  fly(1);
  link.label = 'X-PLANE UDP (another PC)';
  link.say('live', 'found');
  link.slow(slowOf(null, null, 77));
  fly(3);
  assert.equal(host.cdu.system.coupling.state, 'off');
  assert.equal(host.cdu.system.steeringPanel().disengaged, null, 'nobody moved the bug: the unit was never steering this one');
  assert.equal(link.bugs.length, before, 'and nothing was written through it');
  // Told to, it steers.
  assert.equal(host.cdu.setSteering(true), true);
  fly(1);
  assert.equal(host.cdu.system.coupling.state, 'active');
  host.stop();

  // The first simulator such a link finds is not another one: a pilot who asked the unit to steer while the link
  // was still looking is not asked again.
  let t = 4_000_000;
  const looking = new SimHand('xplane', 'AUTO');
  looking.can = 'fractional';
  const waiting = new UnitHost({ selfTestMs: 0, now: () => t });
  waiting.step();
  waiting.setSimLink(looking);
  looking.say('connecting', 'looking for a simulator');
  assert.equal(waiting.cdu.setSteering(true), true);
  assert.equal(waiting.cdu.system.coupling.state, 'armed');
  looking.label = 'X-PLANE WEB (this PC)';
  looking.say('live', '');
  t += 100;
  waiting.step();
  assert.equal(waiting.cdu.system.coupling.state, 'armed', 'still waiting to steer, as asked');
  waiting.stop();
});

test('whoever asks is told of every heading the unit has a link set the bug to, and of no other', () => {
  const link = new SimHand('xplane');
  link.can = 'fractional';
  const { host, fly } = hosted(link);
  const heard: number[] = [];
  const stop = host.onHeadingBugSet((heading) => heard.push(heading));
  fly(1);
  assert.deepEqual(heard, []);
  assert.equal(host.cdu.setSteering(true), true);
  fly(2);
  assert.ok(heard.length >= 1);
  assert.deepEqual(heard, link.bugs, 'each as the link was given it');
  // The test of the bug is a command like any other.
  host.cdu.setSteering(false);
  link.slow(slowOf(null, null, 100));
  assert.equal(host.cdu.probeBug(), null);
  assert.equal(heard.at(-1), 105);
  // No longer asked: no longer told.
  stop();
  const told = heard.length;
  link.slow(slowOf(null, null, 105));
  assert.equal(link.bugs.at(-1), 105, 'the bug stays for the pilot to see');
  fly(1.1);
  assert.equal(link.bugs.at(-1), 100, 'the bug is put back');
  assert.equal(heard.length, told);
  host.stop();
});

test('what the steering panel asks for: the bug is tried by the unit, and the profile is the link manager\'s to choose, for a display on any device', () => {
  const link = new SimHand('msfs');
  link.can = 'whole-degrees';
  const { host, fly } = hosted(link);
  const asked: Array<string | null> = [];
  let reads = 0;
  const chosen: SimChoice[] = [];
  host.setSimPanel({
    state: () => assert.fail('nobody watches'),
    choose: (choice) => void chosen.push(choice),
    record: () => assert.fail('nobody records'),
    useProfile: (id) => void asked.push(id),
    readProfiles: () => void (reads += 1),
    onChange: () => () => {},
  });
  // A display on another device: it may press the unit's keys, so it may ask for these.
  const page = new Page();
  host.attach(page, { local: false });
  page.say({ type: 'hello', protocol: PROTOCOL_VERSION });

  link.slow(slowOf('Some aircraft', 'C172', 77));
  page.say({ type: 'sim', action: 'test-bug' });
  assert.deepEqual(link.bugs, [82], 'the bug is moved five degrees');
  assert.equal(host.cdu.system.steeringPanel().test.state, 'running');
  link.slow(slowOf('Some aircraft', 'C172', 82));
  assert.deepEqual(link.bugs, [82], 'shown there, and it stays for the second');
  assert.equal(host.cdu.system.steeringPanel().test.state, 'running');
  fly(1.1);
  assert.deepEqual(link.bugs, [82, 77]);
  assert.equal(host.cdu.system.steeringPanel().test.state, 'taken');

  page.say({ type: 'sim', action: 'profile', id: 'msfs-fine' });
  page.say({ type: 'sim', action: 'profile', id: 'file:a320.json' });
  page.say({ type: 'sim', action: 'profile', id: null });
  page.say({ type: 'sim', action: 'read-profiles' });
  assert.deepEqual(asked, ['msfs-fine', 'file:a320.json', null]);
  assert.equal(reads, 1);
  // What is not an id is not passed on, and neither is a choice of connection from a display that is not on this computer.
  page.say({ type: 'sim', action: 'profile', id: '../../etc/passwd' });
  page.say({ type: 'sim', action: 'profile', id: 'file:../a320.json' });
  page.say({ type: 'sim', action: 'profile' });
  page.say({ type: 'sim', action: 'profile', id: 5 });
  page.say({ type: 'sim', action: 'choose', choice: { link: 'internal', host: null, port: null, recording: null } });
  assert.equal(asked.length, 3);
  assert.deepEqual(chosen, []);
  fly(0.1);
  host.stop();
});

test('the new requests of the steering panel are checked like every other message from a display', () => {
  assert.deepEqual(parseDisplayMessage('{"type":"sim","action":"test-bug"}'), { type: 'sim', action: 'test-bug' });
  assert.deepEqual(parseDisplayMessage('{"type":"sim","action":"test-bug","on":true,"more":1}'), { type: 'sim', action: 'test-bug' }, 'what does not belong is left out');
  assert.deepEqual(parseDisplayMessage('{"type":"sim","action":"read-profiles"}'), { type: 'sim', action: 'read-profiles' });
  assert.deepEqual(parseDisplayMessage('{"type":"sim","action":"profile","id":"stock-xplane"}'), { type: 'sim', action: 'profile', id: 'stock-xplane' });
  assert.deepEqual(parseDisplayMessage('{"type":"sim","action":"profile","id":"file:Zibo_737-800.json"}'), { type: 'sim', action: 'profile', id: 'file:Zibo_737-800.json' });
  assert.deepEqual(parseDisplayMessage('{"type":"sim","action":"profile","id":null}'), { type: 'sim', action: 'profile', id: null });
  for (const text of [
    '{"type":"sim","action":"profile"}',
    '{"type":"sim","action":"profile","id":""}',
    '{"type":"sim","action":"profile","id":7}',
    '{"type":"sim","action":"profile","id":["stock-xplane"]}',
    '{"type":"sim","action":"profile","id":"file:/etc/passwd"}',
    '{"type":"sim","action":"profile","id":"file:..\\\\a.json"}',
    '{"type":"sim","action":"profile","id":"STOCK"}',
    `{"type":"sim","action":"profile","id":"${'x'.repeat(200)}"}`,
    '{"type":"sim","action":"test"}',
    '{"type":"sim","action":"profiles"}',
  ]) {
    assert.equal(parseDisplayMessage(text), null, text);
  }
});

// ------------------------------------------------------------- the manager

async function until(condition: () => boolean, what: string): Promise<void> {
  const from = performance.now();
  while (!condition()) {
    assert.ok(performance.now() - from < 3000, `waited in vain for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function profileFile(name: string, simulator: 'xplane' | 'msfs', rest: Record<string, unknown>): string {
  return JSON.stringify({ format: PROFILE_FORMAT, version: PROFILE_VERSION, name, simulator, ...rest });
}

/** A manager whose links are the test's own, with a folder of profile files. */
function managed(files: Record<string, string>, now?: () => number, profilesReadEveryMs: number = 0): { manager: SimLinkManager; host: UnitHost; folder: string; lines: string[]; links: SimHand[]; next: { kind: LinkKind }; end(): Promise<void> } {
  const folder = mkdtempSync(path.join(tmpdir(), 'uns-xls-manager-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(folder, name), text);
  const lines: string[] = [];
  const host = new UnitHost({ selfTestMs: 0, log: (line) => lines.push(line), ...(now === undefined ? {} : { now }) });
  // The self test is over with the first step: the unit is on.
  host.step();
  const links: SimHand[] = [];
  const next = { kind: 'msfs' as LinkKind };
  const manager = new SimLinkManager({
    unit: host,
    profilesFolder: folder,
    profilesReadEveryMs,
    recordingsFolder: path.join(folder, 'recordings'),
    log: (line) => lines.push(line),
    makeLink: (choice) => {
      if (choice.link === 'off') return null;
      const link = new SimHand(next.kind);
      links.push(link);
      return link;
    },
  });
  host.setSimPanel(manager);
  return {
    manager,
    host,
    folder,
    lines,
    links,
    next,
    end: async () => {
      await manager.close();
      host.stop();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

const ANY_LINK: SimChoice = { link: 'msfs', host: '192.168.1.30', port: 5111, recording: null };

test('a recording that the link manager makes says which aircraft profile was in use, for which simulator, and what was wrong with it', async () => {
  const m = managed({ 'a320.json': profileFile('My A320', 'msfs', { aircraft: { title: ['A320'] }, headingBug: { set: { event: 'A32NX.FCU_HDG_SET' } } }) });
  try {
    await m.manager.choose(ANY_LINK);
    const link = m.links[0] ?? assert.fail('no link was made');
    link.say('live', '');
    m.manager.record(true);
    await until(() => m.manager.state(true).recording !== null, 'the recording to begin');
    link.slow(slowOf('Cessna Skyhawk G1000 Asobo', 'C172'));
    link.slow(slowOf('FlyByWire A320neo (LEAP)', 'A20N'));
    link.bugFault = 'MSFS does not know the event A32NX.FCU_HDG_SET';
    link.slow(slowOf('FlyByWire A320neo (LEAP)', 'A20N'));
    m.manager.useProfile('msfs-fine');
    await until(() => link.profiles.at(-1)?.id === 'msfs-fine', 'the profile to be taken up');
    link.slow(slowOf('FlyByWire A320neo (LEAP)', 'A20N'));
    m.manager.record(false);
    await until(() => m.manager.state(true).recording === null, 'the recording to end');
    const [name] = readdirSync(path.join(m.folder, 'recordings'));
    const told = readFileSync(path.join(m.folder, 'recordings', name ?? ''), 'utf8').split('\n').flatMap((line) => {
      const event = readUnitLine(line);
      return event?.type === 'profile' ? [[event.profile?.id, event.profile?.simulator, event.profile?.by, event.profile?.fault]] : [];
    });
    assert.deepEqual(told, [
      ['stock-msfs', 'msfs', 'stock', null],
      ['file:a320.json', 'msfs', 'aircraft', null],
      ['file:a320.json', 'msfs', 'aircraft', 'MSFS does not know the event A32NX.FCU_HDG_SET'],
      ['msfs-fine', 'msfs', 'hand', 'MSFS does not know the event A32NX.FCU_HDG_SET'],
    ]);
  } finally {
    await m.end();
  }
});

test('the link manager gives a link its simulator\'s stock profile, and the profile that names the aircraft once the simulator says which it is', async () => {
  const m = managed({
    'a320.json': profileFile('My A320', 'msfs', { aircraft: { title: ['A320'] }, headingBug: { set: { event: 'A32NX.FCU_HDG_SET' } }, turns: { bankLimitDeg: 30, turnRateLimit: 0 } }),
    'zibo.json': profileFile('My Zibo', 'xplane', { aircraft: { type: ['B738'] } }),
    'broken.json': '{',
  });
  try {
    assert.ok(m.lines.some((line) => line.startsWith('aircraft profiles: 2 read from ') && line.endsWith('; 1 could not be used')), m.lines.join('\n'));
    assert.deepEqual(m.manager.state(true).profiles, { inUse: null, byHand: null, choices: [], problems: [{ file: 'broken.json', reason: m.manager.state(true).profiles.problems[0]?.reason ?? '' }], hasFolder: true });

    await m.manager.choose(ANY_LINK);
    const link = m.links[0] ?? assert.fail('no link was made');
    assert.deepEqual(link.profiles, [STOCK_MSFS], 'the stock profile from the start: nothing is known of the aircraft yet');
    let profiles = m.manager.state(true).profiles;
    assert.deepEqual(profiles.inUse, { id: 'stock-msfs', name: 'MSFS heading bug', by: 'stock', how: 'event HEADING_BUG_SET, in whole degrees', readBack: true });
    assert.deepEqual(profiles.choices.map((choice) => choice.id), ['stock-msfs', 'msfs-slot-1', 'msfs-fine', 'msfs-direct', 'file:a320.json'], 'the profiles for this simulator, and none of the other\'s');
    assert.deepEqual(profiles.choices.at(-1), { id: 'file:a320.json', name: 'My A320', file: 'a320.json' });
    assert.equal(m.host.cdu.system.steeringPanel().bug, 'whole-degrees');
    assert.equal(m.host.cdu.system.tracker.turnProfile, DEFAULT_TURN_PROFILE);

    // The simulator says which aircraft is loaded: a Cessna first, which no profile names.
    link.say('live', '');
    link.slow(slowOf('Cessna Skyhawk G1000 Asobo', 'C172'));
    assert.equal(link.profiles.length, 1, 'nothing changes');
    // Then the Airbus.
    link.slow(slowOf('FlyByWire A320neo (LEAP)', 'A20N'));
    assert.equal(link.profiles.length, 2);
    assert.equal(link.profiles[1]?.name, 'My A320');
    profiles = m.manager.state(true).profiles;
    assert.deepEqual(profiles.inUse, { id: 'file:a320.json', name: 'My A320', by: 'aircraft', how: 'event A32NX.FCU_HDG_SET, in whole degrees', readBack: true });
    assert.deepEqual(m.host.cdu.system.tracker.turnProfile, { bankLimitDeg: 30, turnRateLimit: 0, rollRateDegPerSec: 5, bankPerDegree: 1.5 }, 'and the unit reckons its turns with the profile\'s figures');
    assert.equal(m.host.cdu.system.steeringPanel().turnsFrom, 'profile');
    assert.ok(m.lines.includes('aircraft profile: My A320 (for the aircraft "FlyByWire A320neo (LEAP)"); the heading bug is set by event A32NX.FCU_HDG_SET, in whole degrees'), m.lines.join('\n'));
    // The same aircraft, said again every second, changes nothing; and neither does a second in which the simulator says nothing of it.
    link.slow(slowOf('FlyByWire A320neo (LEAP)', 'A20N'));
    link.slow(slowOf(null, null));
    assert.equal(link.profiles.length, 2);
    // Back to an aircraft that no profile names: the stock one again, and the usual turns.
    link.slow(slowOf('Cessna Skyhawk G1000 Asobo', 'C172'));
    assert.deepEqual(link.profiles.at(-1), STOCK_MSFS);
    assert.equal(m.host.cdu.system.tracker.turnProfile, DEFAULT_TURN_PROFILE);

    // Why the link cannot set the bug as its profile says goes to the panel with the rest.
    assert.equal(m.manager.state(true).bugFault, null);
    link.bugFault = 'MSFS does not know the event A32NX.FCU_HDG_SET';
    assert.equal(m.manager.state(true).bugFault, 'MSFS does not know the event A32NX.FCU_HDG_SET');
  } finally {
    await m.end();
  }
});

test('a profile picked by hand holds for the aircraft and the connection it was picked for', async () => {
  const n = managed({ 'a320.json': profileFile('My A320', 'msfs', { aircraft: { title: ['A320'] } }) });
  /** What was asked of the manager is done in its turn, a moment later. */
  const done = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));
  try {
    await n.manager.choose(ANY_LINK);
    const link = n.links[0] ?? assert.fail('no link was made');
    link.say('live', '');
    link.slow(slowOf('FlyByWire A320neo (LEAP)', 'A20N'));
    assert.equal(link.profiles.at(-1)?.name, 'My A320');
    // The pilot has the unit steer (it waits: nothing flies), and then picks another profile.
    assert.equal(n.host.cdu.setSteering(true), true);
    assert.equal(n.host.cdu.system.coupling.state, 'armed');
    n.manager.useProfile('msfs-fine');
    await done();
    assert.equal(link.profiles.at(-1)?.id, 'msfs-fine');
    const picked = n.manager.state(true).profiles;
    assert.deepEqual([picked.inUse?.id, picked.inUse?.by, picked.inUse?.how, picked.byHand], ['msfs-fine', 'hand', 'event AP_HEADING_BUG_SET_EX1, in tenths of a degree', 'msfs-fine']);
    assert.equal(n.host.cdu.system.coupling.state, 'off', 'another profile is another way to the bug: the unit does not steer until the pilot says so again');
    // The unit knows at once in what steps the bug is set now, not with the link's next report: a pilot who has it steer
    // right away is not let down a moment later (found while a test was written for something else).
    assert.equal(n.host.cdu.system.steeringPanel().bug, 'fractional');
    assert.equal(n.host.cdu.setSteering(true), true);
    link.say('live', 'another word');
    link.slow(slowOf('FlyByWire A320neo (LEAP)', 'A20N'));
    assert.equal(n.host.cdu.system.coupling.state, 'armed', 'and the link\'s next report changes nothing');
    assert.ok(n.lines.includes('aircraft profile: MSFS heading bug, fine steps (picked by hand); the heading bug is set by event AP_HEADING_BUG_SET_EX1, in tenths of a degree'), n.lines.join('\n'));
    // The stock profile can be picked against the one that names the aircraft.
    n.manager.useProfile('stock-msfs');
    await done();
    assert.deepEqual([link.profiles.at(-1)?.id, n.manager.state(true).profiles.inUse?.by], ['stock-msfs', 'hand']);
    assert.equal(n.host.cdu.system.steeringPanel().bug, 'whole-degrees');
    // Back to what the aircraft calls for.
    n.manager.useProfile(null);
    await done();
    assert.deepEqual([link.profiles.at(-1)?.name, n.manager.state(true).profiles.inUse?.by, n.manager.state(true).profiles.byHand], ['My A320', 'aircraft', null]);
    // A profile that is not there, and one of the other simulator: no choice.
    const count = link.profiles.length;
    n.manager.useProfile('file:gone.json');
    n.manager.useProfile('stock-xplane');
    n.manager.useProfile('xplane-copilot');
    await done();
    assert.equal(link.profiles.length, count);
    assert.equal(n.manager.state(true).profiles.byHand, null);

    // Picked by hand again, and then another aircraft is loaded: what was picked for the one before does not hold.
    n.manager.useProfile('msfs-direct');
    await done();
    assert.equal(link.profiles.at(-1)?.id, 'msfs-direct');
    link.slow(slowOf('Cessna Skyhawk G1000 Asobo', 'C172'));
    assert.deepEqual([link.profiles.at(-1)?.id, n.manager.state(true).profiles.inUse?.by, n.manager.state(true).profiles.byHand], ['stock-msfs', 'stock', null]);

    // And another connection: nothing picked for the one before holds either.
    n.manager.useProfile('msfs-slot-1');
    await done();
    assert.equal(n.manager.state(true).profiles.byHand, 'msfs-slot-1');
    await n.manager.choose({ ...ANY_LINK, port: 5112 });
    const second = n.links[1] ?? assert.fail('no second link was made');
    assert.deepEqual(second.profiles, [STOCK_MSFS]);
    assert.equal(n.manager.state(true).profiles.byHand, null);
    // The aircraft of the connection before is not taken for this one's: nothing is known until this link says.
    assert.equal(n.manager.state(true).profiles.inUse?.by, 'stock');
    second.say('live', '');
    second.slow(slowOf('FlyByWire A320neo (LEAP)', 'A20N'));
    assert.equal(second.profiles.at(-1)?.name, 'My A320');
  } finally {
    await n.end();
  }
});

test('a test of the bug that another profile or another connection cuts short puts the bug back first, by the way it was moved', async () => {
  const n = managed({});
  const done = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));
  const model = new FlightModel({ position: advance(MEET, 220, 150), headingTrue: 40, tasKt: 250, variationEast: 10 });
  try {
    await n.manager.choose(ANY_LINK);
    const link = n.links[0] ?? assert.fail('no link was made');
    link.say('live', '');
    link.sample(model.sample());
    link.slow(slowOf('Cessna Skyhawk G1000 Asobo', 'C172', 77));
    link.order.length = 0;
    assert.equal(n.host.cdu.probeBug(), null);
    assert.deepEqual(link.order, ['bug 82']);
    assert.equal(n.host.cdu.system.steeringPanel().test.state, 'running');
    // The pilot picks another profile while the bug is away. The profile before moved it, and puts it back.
    n.manager.useProfile('msfs-fine');
    await done();
    assert.deepEqual(link.order, ['bug 82', 'bug 77', 'profile msfs-fine']);
    assert.equal(n.host.cdu.system.steeringPanel().test.state, 'idle', 'no verdict comes of a test that was cut short');
    // The same profile picked again is no change, and with no test under way nothing is put anywhere.
    n.manager.useProfile('msfs-fine');
    n.manager.useProfile('msfs-slot-1');
    await done();
    assert.deepEqual(link.order, ['bug 82', 'bug 77', 'profile msfs-fine', 'profile msfs-slot-1']);

    // Another connection while the bug is away: put back through the link that is about to go.
    link.slow(slowOf('Cessna Skyhawk G1000 Asobo', 'C172', 200));
    link.order.length = 0;
    assert.equal(n.host.cdu.probeBug(), null);
    assert.deepEqual(link.order, ['bug 205']);
    await n.manager.choose({ ...ANY_LINK, port: 5112 });
    assert.deepEqual(link.order, ['bug 205', 'bug 200']);
    assert.equal(n.links.length, 2);
    assert.deepEqual(n.links[1]?.order, ['profile stock-msfs'], 'and the new link is asked for nothing');
    assert.equal(n.host.cdu.system.steeringPanel().test.state, 'idle');
  } finally {
    await n.end();
  }
});

test('Found by review: another aircraft is another aircraft to the unit, also when the same profile goes for it; the first word of the aircraft is not another', async () => {
  let t = 3_000_000;
  const m = managed(
    {
      'a320.json': profileFile('My A320', 'msfs', { aircraft: { title: ['A320'] } }),
      'kingair.json': profileFile('King Air by its type', 'msfs', { aircraft: { type: ['BE20'] } }),
    },
    () => t,
  );
  const done = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));
  const model = new FlightModel({ position: advance(MEET, 220, 150), headingTrue: 40, tasKt: 250, variationEast: 10 });
  let changes = 0;
  m.manager.onChange(() => (changes += 1));
  const inUse = (): Array<string | null | undefined> => {
    const profiles = m.manager.state(true).profiles;
    return [profiles.inUse?.id, profiles.inUse?.by, profiles.byHand];
  };
  try {
    await m.manager.choose(ANY_LINK);
    const link = m.links[0] ?? assert.fail('no link was made');
    const fly = (seconds: number): void => {
      for (let i = 0; i < seconds * 10; i++) {
        model.step(0.1);
        t += 100;
        link.sample(model.sample());
        m.host.step();
      }
    };
    const steering = (): void => {
      assert.equal(m.host.cdu.setSteering(true), true);
      fly(1);
      assert.equal(m.host.cdu.system.coupling.state, 'active');
    };
    const from = fix('AAA', advance(MEET, 220, 200));
    const to = fix('BBB', MEET);
    m.host.cdu.system.plans.replace('active', [from, to].map(planWaypoint));
    link.say('live', '');
    fly(0.1);

    // A profile picked before the simulator has said which aircraft this is. Its first word of the aircraft is not
    // another aircraft: what was picked holds.
    m.manager.useProfile('msfs-fine');
    await done();
    link.slow(slowOf('Cessna Skyhawk G1000 Asobo', 'C172'));
    assert.deepEqual(inUse(), ['msfs-fine', 'hand', 'msfs-fine']);
    m.manager.useProfile(null);
    await done();
    assert.deepEqual(inUse(), ['stock-msfs', 'stock', null]);
    m.host.cdu.system.flyLeg(planWaypoint(from), planWaypoint(to));
    steering();

    // The simulator is lost for a moment and is back with the same aircraft: nothing has changed, and the unit steers on
    // as the pilot had asked. (The manager looks at the profile again with every report of the link.)
    link.say('stale', 'no data');
    fly(1);
    assert.equal(m.host.cdu.system.coupling.state, 'armed');
    link.say('live', '');
    link.slow(slowOf('Cessna Skyhawk G1000 Asobo', 'C172', link.bugs.at(-1) ?? 77));
    fly(1);
    assert.equal(m.host.cdu.system.coupling.state, 'active');

    // Another aircraft, which no profile names either: the same stock profile, so the link is told nothing. The unit
    // is: it does not steer this one until the pilot says so.
    const told = link.profiles.length;
    link.slow(slowOf('Beechcraft Baron G58', 'BE58'));
    assert.equal(link.profiles.length, told);
    assert.equal(m.host.cdu.system.coupling.state, 'off');
    assert.equal(m.host.cdu.system.steeringPanel().disengaged, null);
    // The same aircraft said again is no news.
    steering();
    link.slow(slowOf('Beechcraft Baron G58', 'BE58'));
    link.slow(slowOf(null, null));
    fly(1);
    assert.equal(m.host.cdu.system.coupling.state, 'active');

    // An aircraft of which only the type is said (X-Plane over UDP gives no name), and one of which only the name is.
    link.slow(slowOf(null, 'BE20'));
    assert.deepEqual(inUse(), ['file:kingair.json', 'aircraft', null]);
    link.slow(slowOf('FlyByWire A320neo (LEAP)', null));
    assert.deepEqual(inUse(), ['file:a320.json', 'aircraft', null]);
    // The same name with another type is another aircraft, though the same profile names it.
    steering();
    const before = changes;
    link.slow(slowOf('FlyByWire A320neo (LEAP)', 'A20N'));
    assert.deepEqual(inUse(), ['file:a320.json', 'aircraft', null]);
    assert.equal(m.host.cdu.system.coupling.state, 'off');
    assert.ok(changes > before, 'and whoever watches is told');
    // And so is the same type with another name.
    steering();
    link.slow(slowOf('Airbus A320 Neo Asobo', 'A20N'));
    assert.equal(m.host.cdu.system.coupling.state, 'off');

    // The profile that names the aircraft, picked by hand as well: the same profile for another reason. The panel is told.
    const then = changes;
    m.manager.useProfile('file:a320.json');
    await done();
    assert.deepEqual(inUse(), ['file:a320.json', 'hand', 'file:a320.json']);
    assert.ok(changes > then);
    // Another A320 is loaded: what was picked for the one before goes, and the profile is this one's by its name.
    steering();
    const again = changes;
    link.slow(slowOf('FlyByWire A320neo (CFM)', 'A20N'));
    assert.deepEqual(inUse(), ['file:a320.json', 'aircraft', null]);
    assert.equal(m.host.cdu.system.coupling.state, 'off');
    assert.ok(changes > again);

    // Another connection: the aircraft of the one before is not this one's, though a profile names it.
    await m.manager.choose({ ...ANY_LINK, port: 5112 });
    assert.deepEqual(inUse(), ['stock-msfs', 'stock', null]);
  } finally {
    await m.end();
  }
});

test('the profile files are read again when asked, and what has changed is taken up', async () => {
  const m = managed({ 'a320.json': profileFile('My A320', 'msfs', { aircraft: { title: ['A320'] }, turns: { bankLimitDeg: 30 } }) });
  const done = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));
  try {
    await m.manager.choose(ANY_LINK);
    const link = m.links[0] ?? assert.fail('no link was made');
    link.say('live', '');
    link.slow(slowOf('FlyByWire A320neo (LEAP)', 'A20N'));
    assert.equal(m.host.cdu.system.tracker.turnProfile.bankLimitDeg, 30);
    const count = link.profiles.length;

    // Read again with nothing changed: the same profile, and the link is not told twice.
    m.manager.readProfiles();
    await done();
    assert.equal(link.profiles.length, count);
    // The file is corrected, and another is written that does not hold up.
    writeFileSync(path.join(m.folder, 'a320.json'), profileFile('My A320', 'msfs', { aircraft: { title: ['A320'] }, turns: { bankLimitDeg: 20 } }));
    writeFileSync(path.join(m.folder, 'pmdg.json'), profileFile('PMDG', 'msfs', { headingBug: { set: { event: 'no such event!' } } }));
    m.manager.readProfiles();
    await done();
    assert.equal(link.profiles.length, count + 1);
    assert.equal(m.host.cdu.system.tracker.turnProfile.bankLimitDeg, 20);
    const problems = m.manager.state(true).profiles.problems;
    assert.deepEqual(problems.map((problem) => problem.file), ['pmdg.json']);
    assert.match(problems[0]?.reason ?? '', /^"headingBug\.set\.event" has to be the name of an event/);
    // The file is taken away: the aircraft has the stock profile again.
    rmSync(path.join(m.folder, 'a320.json'));
    m.manager.readProfiles();
    await done();
    assert.deepEqual(link.profiles.at(-1), STOCK_MSFS);
    assert.equal(m.host.cdu.system.tracker.turnProfile, DEFAULT_TURN_PROFILE);
  } finally {
    await m.end();
  }
});

test('Found by review: asked a thousand times in a moment to read the profile files again, the manager reads them once, and once more when the moment is over', async () => {
  // Any display may ask, also one on another device, and each reading is up to two hundred files read from the disk
  // while nothing else moves: no sample is taken in, and no command given.
  const m = managed({ 'a320.json': profileFile('My A320', 'msfs', { aircraft: { title: ['A320'] } }) }, undefined, 150);
  const readings = (): number => m.lines.filter((line) => line.startsWith('aircraft profiles: ')).length;
  try {
    assert.equal(readings(), 1, 'when the manager was made');
    await new Promise((resolve) => setTimeout(resolve, 160));
    for (let i = 0; i < 1000; i++) m.manager.readProfiles();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(readings(), 2, 'the first of them is carried out at once');
    // What was changed after that reading is not missed: one more follows.
    writeFileSync(path.join(m.folder, 'b738.json'), profileFile('My 737', 'msfs', { aircraft: { type: ['B738'] } }));
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(readings(), 3);
    assert.ok(m.lines.includes(`aircraft profiles: 2 read from ${m.folder}`), m.lines.join('\n'));
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(readings(), 3, 'and no more');
    // The same again later: the first at once, and one more for the rest.
    for (let i = 0; i < 50; i++) m.manager.readProfiles();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(readings(), 4);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(readings(), 5);
    await new Promise((resolve) => setTimeout(resolve, 160));
    // A reading that waits its turn when the manager is closed is not made.
    m.manager.readProfiles();
    m.manager.readProfiles();
  } finally {
    await m.end();
  }
  const then = readings();
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(readings(), then);
});

test('a link that profiles do not apply to has none, and a manager without a folder has the built-in ones', async () => {
  const m = managed({});
  try {
    // The built-in flight and a recording: no profile, nothing to choose from.
    m.next.kind = 'internal';
    await m.manager.choose({ link: 'internal', host: null, port: null, recording: null });
    const link = m.links[0] ?? assert.fail('no link was made');
    assert.deepEqual(link.profiles, []);
    assert.deepEqual(m.manager.state(true).profiles, { inUse: null, byHand: null, choices: [], problems: [], hasFolder: true });
    // X-Plane next: its own profiles.
    m.next.kind = 'xplane';
    await m.manager.choose({ link: 'xplane-udp', host: '192.168.1.20', port: null, recording: null });
    assert.deepEqual(m.links[1]?.profiles, [STOCK_XPLANE]);
    assert.deepEqual(m.manager.state(true).profiles.choices.map((choice) => choice.id), ['stock-xplane', 'xplane-copilot']);
    // And off: none again, and the unit is told.
    await m.manager.choose({ link: 'off', host: null, port: null, recording: null });
    assert.equal(m.manager.state(true).profiles.inUse, null);
  } finally {
    await m.end();
  }

  const host = new UnitHost({ selfTestMs: 0 });
  const manager = new SimLinkManager({ unit: host, makeLink: () => new SimHand('msfs') });
  try {
    await manager.choose(ANY_LINK);
    const profiles = manager.state(true).profiles;
    assert.equal(profiles.hasFolder, false);
    assert.deepEqual(profiles.choices.map((choice) => choice.id), ['stock-msfs', 'msfs-slot-1', 'msfs-fine', 'msfs-direct']);
    manager.readProfiles();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(manager.state(true).profiles.problems, []);
  } finally {
    await manager.close();
    host.stop();
  }
});

test('a flight that is recorded while the unit steers holds what the unit asked for and what it steered by', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'uns-xls-recorded-'));
  const host = new UnitHost({ selfTestMs: 0 });
  host.step();
  const model = new FlightModel({ position: advance(advance(MEET, 220, 150), 130, 1), headingTrue: 40, tasKt: 250, variationEast: 10 });
  const manager = new SimLinkManager({ unit: host, recordingsFolder: folder, makeLink: () => new InternalLink({ model, rateHz: 50 }) });
  host.start();
  try {
    await manager.choose({ link: 'internal', host: null, port: null, recording: null });
    const from = fix('AAA', advance(MEET, 220, 200));
    const to = fix('BBB', MEET);
    host.cdu.system.plans.replace('active', [from, to].map(planWaypoint));
    const until = async (condition: () => boolean, what: string): Promise<void> => {
      const deadline = performance.now() + 5000;
      while (!condition()) {
        if (performance.now() > deadline) assert.fail(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    await until(() => host.cdu.system.sim.state === 'live' && host.cdu.snapshot().power === 'on', 'the flight to be live');
    host.cdu.system.flyLeg(planWaypoint(from), planWaypoint(to));
    manager.record(true);
    await until(() => manager.state(true).recording !== null, 'the recording to begin');
    assert.equal(host.cdu.setSteering(true), true);
    await until(() => host.cdu.system.coupling.state === 'active' && (manager.state(true).recording?.bytes ?? 0) > 20_000, 'the unit to steer for a while');
    const asked = host.cdu.system.coupling.bugMag;
    manager.record(false);
    await until(() => manager.state(true).recording === null && manager.state(true).recordings.length === 1, 'the recording to end');

    const name = manager.state(true).recordings[0] ?? '';
    const lines = readFileSync(path.join(folder, name), 'utf8').trim().split('\n').slice(1).map((line) => JSON.parse(line) as { t: number; b?: number; g?: { state: string; headingMag: number | null; crossTrackNm: number | null; bugMag: number | null } });
    const bugs = lines.flatMap((line) => (line.b === undefined ? [] : [line.b]));
    const steered = lines.flatMap((line) => (line.g === undefined ? [] : [line.g]));
    assert.ok(bugs.length >= 1, 'the headings the unit had the bug set to');
    assert.ok(asked !== null && bugs.some((bug) => Math.abs(bug - asked) < 0.011), `among them the one it last asked for, ${asked}: ${bugs.join(' ')}`);
    assert.ok(steered.length >= 1, 'and what it steered by, with each slow state');
    const active = steered.find((entry) => entry.state === 'active') ?? assert.fail('no line says that the unit steered');
    assert.ok(active.headingMag !== null && active.bugMag !== null && active.crossTrackNm !== null && Math.abs(active.crossTrackNm - 1) < 0.3, JSON.stringify(active));
  } finally {
    await manager.close();
    host.stop();
    rmSync(folder, { recursive: true, force: true });
  }
});

// ------------------------------------------------------- the automatic link

test('the automatic link sets the bug through the link in use and no other, and hands a profile to every candidate', async () => {
  const xplane = new SimHand('xplane', 'X-PLANE HAND');
  const msfs = new SimHand('msfs', 'MSFS HAND');
  const reader: SimLink = new HandLink({ kind: 'xplane', label: 'READER' });
  const auto = new AutoLink({ candidates: [xplane, msfs, reader] });
  try {
    await auto.connect();
    assert.deepEqual(auto.capabilities, { ownshipRateHz: 20, headingBug: 'none' }, 'until a simulator is found, there is no bug to set');
    auto.setHeadingBug(100);
    assert.deepEqual([xplane.bugs, msfs.bugs], [[], []]);
    assert.equal(auto.bugFault, null);

    // A profile is for the simulator it names: each candidate is told, and takes it or not as it sees fit.
    auto.useProfile(STOCK_MSFS);
    assert.deepEqual([xplane.profiles, msfs.profiles], [[STOCK_MSFS], [STOCK_MSFS]]);

    // MSFS is found: its bug, its capabilities, its fault.
    msfs.say('live', '');
    assert.equal(auto.inUse, msfs);
    assert.equal(auto.kind, 'msfs');
    assert.deepEqual(auto.capabilities, { ownshipRateHz: 20, headingBug: 'whole-degrees', headingBugShown: true });
    auto.setHeadingBug(123);
    assert.deepEqual([xplane.bugs, msfs.bugs], [[], [123]]);
    msfs.bugFault = 'MSFS does not know the event X';
    xplane.bugFault = 'X-Plane has no dataref named y';
    assert.equal(auto.bugFault, 'MSFS does not know the event X');

    // Switched off: nothing is passed on any more.
    await auto.disconnect();
    auto.setHeadingBug(200);
    assert.deepEqual(msfs.bugs, [123]);
    assert.equal(auto.bugFault, null);
  } finally {
    await auto.disconnect();
  }

  // A link in use that cannot set the bug: the command goes nowhere.
  const plain = new HandLink({ kind: 'xplane', label: 'READER' });
  const only = new AutoLink({ candidates: [plain] });
  try {
    await only.connect();
    plain.say('live', '');
    assert.equal(only.capabilities.headingBug, 'none');
    only.setHeadingBug(100);
    only.useProfile(STOCK_XPLANE);
    assert.equal(only.bugFault, null);
  } finally {
    await only.disconnect();
  }
});
