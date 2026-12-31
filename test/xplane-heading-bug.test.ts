/**
 * The heading bug in X-Plane: how the two links write it, read it back, and
 * take up an aircraft profile, against the stand-ins for X-Plane
 * (test/support/fake-xplane.ts and fake-xplane-web.ts).
 *
 * None of this has met a real X-Plane. What is pinned down here is what the
 * links send, when they send it and when they do not, and that a profile
 * changes what is read and written without the simulator being lost for it.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { XPlaneProfile } from '../src/core/sim/profile.ts';
import { STOCK_MSFS, STOCK_XPLANE } from '../src/core/sim/profile.ts';
import type { LinkStatus, OwnshipSample, SimLink, SlowState } from '../src/core/sim/types.ts';
import { isHeadingBugTarget, isProfiledLink } from '../src/core/sim/types.ts';
import { XPlaneUdpLink } from '../src/host/simlink/xplane-udp.ts';
import { XPLANE_VALUES } from '../src/host/simlink/xplane-values.ts';
import { XPlaneWebLink } from '../src/host/simlink/xplane-web.ts';
import { FakeXPlane, rrefPacket } from './support/fake-xplane.ts';
import { FakeXPlaneWeb } from './support/fake-xplane-web.ts';

const BUG = 'sim/cockpit2/autopilot/heading_dial_deg_mag_pilot';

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
    order: () => seen.statuses.map((status) => status.state).filter((state, index, all) => state !== all[index - 1]),
  };
  link.onStatus((status) => seen.statuses.push(status));
  link.onOwnship((sample) => seen.samples.push(sample));
  link.onSlow((state) => seen.slow.push(state));
  return seen;
}

/** An aircraft with an autopilot panel of its own: its bug is written in one place and shown in another, in whole degrees. */
const OWN_PANEL: XPlaneProfile = {
  ...STOCK_XPLANE,
  id: 'file:own.json',
  name: 'Own panel',
  file: 'own.json',
  bug: { set: 'my/ap/hdg_dial', read: 'my/ap/hdg_shown', steps: 'whole-degrees', engaged: 'my/ap/servos', headingMode: { dataref: 'my/ap/lateral_mode', on: [4, 5] } },
};
const OWN_DATAREFS: Readonly<Record<string, number>> = { 'my/ap/hdg_dial': 200, 'my/ap/hdg_shown': 201, 'my/ap/servos': 3, 'my/ap/lateral_mode': 4 };

// ====================================================================== UDP

function udpLinkTo(xplane: FakeXPlane, extra: ConstructorParameters<typeof XPlaneUdpLink>[0] = {}): XPlaneUdpLink {
  return new XPlaneUdpLink({ host: '127.0.0.1', port: xplane.port, rateHz: 50, staleAfterMs: 150, askEveryMs: 60, resubscribeMs: 200, repeatWriteMs: 25, ...extra });
}

async function udpLive(extra: ConstructorParameters<typeof XPlaneUdpLink>[0] = {}): Promise<{ xplane: FakeXPlane; link: XPlaneUdpLink; seen: ReturnType<typeof collect>; end(): Promise<void> }> {
  const xplane = new FakeXPlane();
  await xplane.start();
  const link = udpLinkTo(xplane, extra);
  const seen = collect(link);
  await link.connect();
  try {
    await until(() => link.status.state === 'live' && seen.slow.at(-1)?.autopilot.headingBugMag === 77.5, 'the link to be live, with the bug read');
  } catch (error) {
    await link.disconnect();
    await xplane.stop();
    throw error;
  }
  return {
    xplane,
    link,
    seen,
    end: async () => {
      await link.disconnect();
      await xplane.stop();
    },
  };
}

test('over UDP the heading bug is set by writing one dataref, twice, and the bug is read back from X-Plane', async () => {
  const lines: string[] = [];
  const { xplane, link, seen, end } = await udpLive({ log: (line) => lines.push(line) });
  try {
    assert.ok(isHeadingBugTarget(link) && isProfiledLink(link));
    assert.deepEqual(link.capabilities, { ownshipRateHz: 50, headingBug: 'fractional', headingBugShown: true, traffic: true, rain: true });
    assert.equal(xplane.writes.length, 0, 'nothing is written until the link is told to');

    link.setHeadingBug(123.4);
    await until(() => xplane.writes.length === 2, 'the write and its repeat');
    assert.deepEqual(xplane.writes, [
      { name: BUG, value: Math.fround(123.4), bytes: 509 },
      { name: BUG, value: Math.fround(123.4), bytes: 509 },
    ]);
    await until(() => Math.abs((seen.slow.at(-1)?.autopilot.headingBugMag ?? 0) - 123.4) < 1e-4, 'the bug to be read back where it was put');
    assert.equal(link.status.state, 'live');
    assert.equal(link.bugFault, null);
    assert.equal(lines.filter((line) => line.includes('the heading bug is set by writing')).length, 1);
    assert.match(lines.find((line) => line.includes('the heading bug is set by writing')) ?? '', new RegExp(`^X-PLANE UDP: the heading bug is set by writing ${BUG}; the first value written is 123\\.40$`));

    // A heading is a heading: across north, and never anything that is no number.
    link.setHeadingBug(-30);
    link.setHeadingBug(Number.NaN);
    link.setHeadingBug(Number.POSITIVE_INFINITY);
    link.setHeadingBug(720.5);
    await until(() => xplane.writes.length === 5, 'the next writes');
    await pause(60);
    // The repeat of a write is given up when the next write is made before it: the newer value is what counts.
    assert.deepEqual(xplane.writes.slice(2).map((write) => write.value), [330, 0.5, 0.5]);

    // In all of this nothing but the four kinds of request went to X-Plane (one of them for its radar data), and no write named another dataref.
    assert.deepEqual([...new Set(xplane.requests.map((request) => request.tag))].sort(), ['DREF', 'RADR', 'RPOS', 'RREF']);
    assert.ok(xplane.requests.filter((request) => request.tag === 'DREF').every((request) => request.name === BUG));
    assert.equal(lines.filter((line) => line.includes('the heading bug is set by writing')).length, 1, 'said once for a connection');
  } finally {
    await end();
  }
});

test('over UDP a write that is lost on the way is made good by its repeat', async () => {
  const { xplane, link, seen, end } = await udpLive();
  try {
    xplane.loseWrites = 1;
    link.setHeadingBug(250);
    await until(() => xplane.writes.length === 1, 'the repeat to arrive');
    assert.equal(xplane.requests.filter((request) => request.tag === 'DREF').length, 2, 'two were sent, one arrived');
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 250, 'the bug to be read back');
  } finally {
    await end();
  }
});

test('over UDP nothing is written to a simulator that is not there, and nothing is kept for when it is back', async () => {
  const xplane = new FakeXPlane();
  await xplane.start();
  const link = udpLinkTo(xplane);
  const seen = collect(link);
  const drefs = (): number => xplane.requests.filter((request) => request.tag === 'DREF').length;
  try {
    link.setHeadingBug(100);
    assert.equal(drefs(), 0, 'a link that is not connected');
    await link.connect();
    await until(() => link.status.state === 'live', 'the link to be live');

    // X-Plane quits: the link is stale, and a command is dropped.
    xplane.quit();
    await until(() => link.status.state === 'stale', 'the link to notice');
    link.setHeadingBug(100);
    await pause(60);
    assert.equal(drefs(), 0);
    // It comes back: nothing that was asked meanwhile is sent after all.
    xplane.restart();
    await until(() => link.status.state === 'live' && seen.slow.at(-1)?.autopilot.headingBugMag === 77.5, 'the link to be live again');
    await pause(60);
    assert.equal(drefs(), 0);
    assert.equal(xplane.datarefs[BUG], 77.5);

    // A write whose repeat is still to come when the link is switched off: the repeat never leaves.
    link.setHeadingBug(100);
    await until(() => drefs() === 1, 'the first of the two');
    await link.disconnect();
    await pause(80);
    assert.equal(drefs(), 1);
    link.setHeadingBug(100);
    await pause(40);
    assert.equal(drefs(), 1, 'and a link that is switched off writes nothing');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('over UDP an aircraft profile\'s datarefs are read and written in place of X-Plane\'s own, without the link being lost', async () => {
  const lines: string[] = [];
  const { xplane, link, seen, end } = await udpLive({ log: (line) => lines.push(line) });
  try {
    Object.assign(xplane.datarefs, OWN_DATAREFS);
    const bugIndex = Object.keys(XPLANE_VALUES).indexOf('headingBug') + 1;
    assert.ok(xplane.subscribed.some((subscription) => subscription.name === BUG && subscription.index === bugIndex));

    link.useProfile(OWN_PANEL);
    assert.deepEqual(link.capabilities, { ownshipRateHz: 50, headingBug: 'whole-degrees', headingBugShown: true, traffic: true, rain: true });
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 201, 'the bug to be read where the aircraft shows it');
    assert.deepEqual(seen.slow.at(-1)?.autopilot, { engaged: true, headingMode: true, headingBugMag: 201, bankLimitDeg: 25 });
    assert.deepEqual(seen.order(), ['connecting', 'live'], 'the simulator was not lost for it');
    assert.ok(lines.includes('X-PLANE UDP: using the aircraft profile "Own panel"'), lines.join('\n'));

    // X-Plane's own three are no longer asked for; the profile's are, under numbers of their own.
    const names = xplane.subscribed.map((subscription) => subscription.name);
    for (const stock of [BUG, 'sim/cockpit2/autopilot/heading_status', 'sim/cockpit2/autopilot/servos_on']) assert.equal(names.includes(stock), false, stock);
    const own = xplane.subscribed.filter((subscription) => subscription.name.startsWith('my/ap/'));
    assert.deepEqual(own.map((subscription) => subscription.name).sort(), ['my/ap/hdg_shown', 'my/ap/lateral_mode', 'my/ap/servos']);
    assert.ok(own.every((subscription) => subscription.index > 100), 'numbers that the profile before did not have');
    // An answer that was still on its way for the profile before, under its number, is not taken for the bug of this one.
    xplane.sendRaw(rrefPacket([[bugIndex, 999]]));
    await pause(40);
    assert.equal(seen.slow.at(-1)?.autopilot.headingBugMag, 201);

    // What the mode's numbers mean is the profile's to say: 4 and 5 are the heading bug steering, 3 is not.
    xplane.datarefs['my/ap/lateral_mode'] = 3;
    await until(() => seen.slow.at(-1)?.autopilot.headingMode === false, 'the mode to be read');
    xplane.datarefs['my/ap/lateral_mode'] = 5;
    await until(() => seen.slow.at(-1)?.autopilot.headingMode === true, 'the mode to be read again');
    xplane.datarefs['my/ap/servos'] = 0;
    await until(() => seen.slow.at(-1)?.autopilot.engaged === false, 'the servos to be read');

    // The heading goes to the dataref the profile writes to, and X-Plane's own bug is left alone.
    link.setHeadingBug(77);
    await until(() => xplane.writes.length === 2, 'the write');
    assert.deepEqual(xplane.writes.map((write) => write.name), ['my/ap/hdg_dial', 'my/ap/hdg_dial']);
    assert.equal(xplane.datarefs[BUG], 77.5);

    // A profile for the other simulator is not for this link: X-Plane's own again.
    link.useProfile(STOCK_MSFS);
    assert.equal(link.capabilities.headingBug, 'fractional');
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 77.5, 'X-Plane\'s own bug to be read again');
    assert.deepEqual(seen.slow.at(-1)?.autopilot, { engaged: true, headingMode: true, headingBugMag: 77.5, bankLimitDeg: 25 });
    assert.equal(xplane.subscribed.some((subscription) => subscription.name.startsWith('my/ap/')), false, 'and the profile\'s datarefs are no longer asked for');
    // The same profile again changes nothing: no new numbers, nothing forgotten.
    const before = xplane.subscribed.map((subscription) => subscription.index).sort();
    link.useProfile({ ...STOCK_XPLANE });
    await pause(40);
    assert.deepEqual(xplane.subscribed.map((subscription) => subscription.index).sort(), before);
  } finally {
    await end();
  }
});

test('over UDP: no repeat to a simulator that is lost, nothing asked for a profile that changes no name, the new names asked for at once, and a late answer for the profile before not taken for this one\'s', async () => {
  const lines: string[] = [];
  // Asked again only every five seconds while live, so that what is asked for here is asked for because of the profile. A link that
  // has lost X-Plane asks for everything again: it is given long enough that a busy computer does not make it do so.
  const { xplane, link, seen, end } = await udpLive({ log: (line) => lines.push(line), repeatWriteMs: 1000, staleAfterMs: 500, resubscribeMs: 5000 });
  try {
    Object.assign(xplane.datarefs, OWN_DATAREFS);
    // Of the user's own aircraft. What the link asks for of the others, once a second, has nothing to do with the profile.
    const own = new Set<string>(Object.values(XPLANE_VALUES).map(({ name }) => name));
    const asked = (): string[] => xplane.requests.filter(({ tag, name = '' }) => tag === 'RREF' && (own.has(name) || name.startsWith('my/'))).map(({ name, hz }) => `${name} ${hz}`);
    const bugIndex = Object.keys(XPLANE_VALUES).indexOf('headingBug') + 1;

    link.setHeadingBug(90);
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 90, 'a first write, by X-Plane\'s own dataref, to be read back');
    assert.equal(lines.filter((line) => line.includes(`the heading bug is set by writing ${BUG}`)).length, 1);

    // A profile that names the same datarefs (its turns are its own): X-Plane is asked for nothing, and told to stop nothing.
    let before = -1;
    while (before !== asked().length) {
      before = asked().length;
      await pause(40);
    }
    link.useProfile({ ...STOCK_XPLANE, id: 'file:turns.json', name: 'Turns only', file: 'turns.json', turns: { bankLimitDeg: 20, turnRateLimit: 3, rollRateDegPerSec: 5, bankPerDegree: 1.5 } });
    await pause(60);
    assert.deepEqual(asked().slice(before), []);
    assert.equal(seen.slow.at(-1)?.autopilot.headingBugMag, 90, 'and what was read is still read');

    // A profile with names of its own: the unit is told at once that what it had of the bug is gone, the old names
    // are stopped and the new ones asked for without waiting for the next round.
    const said = seen.slow.length;
    link.useProfile(OWN_PANEL);
    assert.equal(seen.slow.length, said + 1, 'at once');
    assert.deepEqual(seen.slow.at(-1)?.autopilot, { engaged: null, headingMode: null, headingBugMag: null, bankLimitDeg: 25 });
    await pause(60);
    const since = asked().slice(before);
    assert.ok(since.includes(`${BUG} 0`), `X-Plane's own bug is stopped: ${since.join(', ')}`);
    assert.ok(since.some((request) => request.startsWith('my/ap/hdg_shown ') && !request.endsWith(' 0')), since.join(', '));
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 201, 'the bug to be read where the aircraft shows it');

    // An answer for X-Plane's own bug, under the number it had, arrives late: it is not this aircraft's bug.
    xplane.sendRaw(rrefPacket([[bugIndex, 300]]));
    await pause(60);
    assert.ok(seen.slow.every((state) => state.autopilot.headingBugMag !== 300), 'not taken for the profile\'s');
    assert.equal(seen.slow.at(-1)?.autopilot.headingBugMag, 201);
    // The first write under each profile is written to the log, once.
    link.setHeadingBug(100);
    link.setHeadingBug(101);
    await until(() => xplane.writes.some((write) => write.value === 101), 'the writes');
    assert.equal(lines.filter((line) => line.includes('the heading bug is set by writing my/ap/hdg_dial')).length, 1, lines.join('\n'));

    // X-Plane goes quiet right after a command. The repeat of that command is due after the link has given X-Plane up:
    // it is not sent to a simulator that is not there.
    const writes = xplane.writes.length;
    link.setHeadingBug(150);
    await until(() => xplane.writes.length === writes + 1, 'the command');
    xplane.quit();
    await until(() => link.status.state === 'stale', 'the link to lose X-Plane');
    await pause(700);
    assert.equal(xplane.writes.length, writes + 1, 'no repeat');
  } finally {
    await end();
  }
});

test('over UDP an aircraft that does not show its bug: nothing is read back, and the link says so', async () => {
  const { xplane, link, seen, end } = await udpLive();
  try {
    link.useProfile({ ...OWN_PANEL, bug: { ...OWN_PANEL.bug, read: null, engaged: null, headingMode: null } });
    assert.deepEqual(link.capabilities, { ownshipRateHz: 50, headingBug: 'whole-degrees', headingBugShown: false, traffic: true, rain: true });
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === null, 'the bug to be gone from what the link delivers');
    assert.deepEqual(seen.slow.at(-1)?.autopilot, { engaged: null, headingMode: null, headingBugMag: null, bankLimitDeg: 25 });
    await until(() => !xplane.subscribed.some((subscription) => subscription.name === BUG), 'X-Plane\'s own bug not to be asked for any more');
    await pause(80);
    assert.equal(link.bugFault, null, 'nothing is missing: the profile asks for nothing');
  } finally {
    await end();
  }
});

test('over UDP a dataref of the profile that X-Plane does not answer for is named, after it has had its time', async () => {
  const { xplane, link, end } = await udpLive({ silentDatarefMs: 120 });
  try {
    assert.equal(link.bugFault, null);
    await pause(150);
    assert.equal(link.bugFault, null, 'X-Plane\'s own are all answered');
    xplane.datarefs['my/ap/servos'] = 1;
    link.useProfile(OWN_PANEL);
    assert.equal(link.bugFault, null, 'not at once: an answer takes a moment');
    await until(() => link.bugFault !== null, 'the missing dataref to be noticed');
    assert.equal(link.bugFault, 'X-Plane does not answer for my/ap/hdg_shown', 'the first of those that are missing');
    xplane.datarefs['my/ap/hdg_shown'] = 10;
    await until(() => link.bugFault === 'X-Plane does not answer for my/ap/lateral_mode', 'the next one');
    xplane.datarefs['my/ap/lateral_mode'] = 4;
    await until(() => link.bugFault === null, 'all of them to be answered');
    // A simulator that is gone is not a missing dataref.
    xplane.quit();
    await until(() => link.status.state === 'stale', 'the link to notice');
    assert.equal(link.bugFault, null);
  } finally {
    await end();
  }
});

// ================================================================== Web API

function webLinkTo(xplane: FakeXPlaneWeb, extra: ConstructorParameters<typeof XPlaneWebLink>[0] = {}): XPlaneWebLink {
  return new XPlaneWebLink({ port: xplane.port, retryMs: 60, staleAfterMs: 200, requestTimeoutMs: 500, ...extra });
}

async function webLive(extra: ConstructorParameters<typeof XPlaneWebLink>[0] = {}): Promise<{ xplane: FakeXPlaneWeb; link: XPlaneWebLink; seen: ReturnType<typeof collect>; end(): Promise<void> }> {
  const xplane = new FakeXPlaneWeb();
  await xplane.start();
  const link = webLinkTo(xplane, extra);
  const seen = collect(link);
  await link.connect();
  try {
    await until(() => link.status.state === 'live' && seen.slow.length >= 1, 'the link to be live');
  } catch (error) {
    await link.disconnect();
    await xplane.stop();
    throw error;
  }
  return {
    xplane,
    link,
    seen,
    end: async () => {
      await link.disconnect();
      await xplane.stop();
    },
  };
}

interface SetMessage {
  req_id: number;
  type: string;
  params: { datarefs: Array<{ id: number; value?: number }> };
}

test('through the Web API the heading bug is set with one message that names the dataref by its id, and X-Plane\'s answer is heard', async () => {
  const lines: string[] = [];
  const { xplane, link, seen, end } = await webLive({ log: (line) => lines.push(line) });
  try {
    assert.ok(isHeadingBugTarget(link) && isProfiledLink(link));
    assert.deepEqual(link.capabilities, { ownshipRateHz: 10, headingBug: 'fractional', headingBugShown: true, traffic: true, rain: true });
    assert.equal(xplane.messages.length, 1, 'the subscription, and nothing else until the link is told to set the bug');

    link.setHeadingBug(123.456);
    await until(() => xplane.writes.length === 1, 'the write');
    assert.deepEqual(xplane.writes, [{ name: BUG, value: 123.46, request: 2 }], 'hundredths of a degree, under a request number of its own');
    const message = xplane.messages[1] as SetMessage;
    assert.deepEqual(Object.keys(message).sort(), ['params', 'req_id', 'type']);
    assert.equal(message.type, 'dataref_set_values');
    assert.equal(message.params.datarefs.length, 1);
    assert.deepEqual(Object.keys(message.params.datarefs[0] ?? {}).sort(), ['id', 'value'], 'an id and a value: no index, the bug is one number');
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 123.46, 'the bug to be read back where it was put');
    assert.equal(link.bugFault, null);
    assert.equal(link.status.state, 'live');
    assert.deepEqual(lines.filter((line) => line.includes('the heading bug is set by writing')), [`X-PLANE WEB API: the heading bug is set by writing ${BUG}; the first value written is 123.46`]);

    // Across north, never 360, and never anything that is no number. Each write has the next number.
    link.setHeadingBug(-30);
    link.setHeadingBug(359.999);
    link.setHeadingBug(Number.NaN);
    await until(() => xplane.writes.length === 3, 'the next writes');
    assert.deepEqual(xplane.writes.slice(1), [{ name: BUG, value: 330, request: 3 }, { name: BUG, value: 0, request: 4 }]);
    // Writes go over the connection that is open: the only requests besides are the look-ups.
    assert.ok(xplane.requests.every((request) => request.startsWith('GET ') || request.startsWith('UPGRADE ')), xplane.requests.join(', '));
    assert.equal(xplane.messages.length, 4);
  } finally {
    await end();
  }
});

test('through the Web API a write that X-Plane refuses is kept for the steering panel, and written to the log once', async () => {
  const lines: string[] = [];
  const { xplane, link, end } = await webLive({ log: (line) => lines.push(line) });
  try {
    xplane.readOnly.add(BUG);
    link.setHeadingBug(100);
    await until(() => link.bugFault !== null, 'the refusal to be heard');
    assert.equal(link.bugFault, 'X-Plane refused the heading bug: Dataref is read-only');
    assert.equal(link.capabilities.headingBug, 'fractional', 'the link goes on trying: the refusal may be for a moment');
    assert.equal(link.status.state, 'live', 'a refused write is not a lost simulator');
    link.setHeadingBug(101);
    link.setHeadingBug(102);
    await pause(80);
    assert.equal(xplane.writes.length, 0);
    assert.deepEqual(lines.filter((line) => line.includes('refused')), [`X-PLANE WEB API: X-Plane refused the heading bug: Dataref is read-only (writing ${BUG})`]);
    // Taken again: the fault is gone.
    xplane.readOnly.clear();
    link.setHeadingBug(103);
    await until(() => link.bugFault === null, 'the write to be taken');
    assert.equal(xplane.datarefs[BUG], 103);
  } finally {
    await end();
  }
});

test('through the Web API nothing is written to a simulator that is not there', async () => {
  const xplane = new FakeXPlaneWeb();
  await xplane.start();
  const link = webLinkTo(xplane);
  const seen = collect(link);
  try {
    link.setHeadingBug(100);
    await link.connect();
    link.setHeadingBug(100);
    await until(() => link.status.state === 'live' && seen.slow.length >= 1, 'the link to be live');
    assert.equal(xplane.messages.length, 1, 'what was asked before the link was live was dropped, not kept');
    await link.disconnect();
    link.setHeadingBug(100);
    await pause(50);
    assert.deepEqual(xplane.writes, []);
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('through the Web API another profile is taken up on the open connection: its datarefs are looked up and subscribed to, and nothing is dropped', async () => {
  const lines: string[] = [];
  const { xplane, link, seen, end } = await webLive({ log: (line) => lines.push(line) });
  try {
    // The aircraft with its own panel is loaded: its datarefs are there from now on.
    for (const [name, value] of Object.entries(OWN_DATAREFS)) xplane.define(name, value);
    const upgrades = (): number => xplane.requests.filter((request) => request.startsWith('UPGRADE ')).length;
    assert.equal(upgrades(), 1);

    const said = seen.slow.length;
    link.useProfile(OWN_PANEL);
    // Until its datarefs have been looked up the link writes to none: what it has is still the profile before, and
    // nothing of that is to be written to, or shown, under the new profile's name.
    assert.equal(link.capabilities.headingBug, 'none');
    link.setHeadingBug(55);
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 201, 'the bug to be read where the aircraft shows it');
    assert.equal(link.capabilities.headingBug, 'whole-degrees');
    assert.equal(xplane.writes.length, 0, 'the command given in between went nowhere');
    assert.ok(seen.slow.slice(said).every((state) => state.autopilot.headingBugMag !== 77.5), 'X-Plane\'s own bug was not shown as this aircraft\'s meanwhile');
    assert.deepEqual(seen.slow.at(-1)?.autopilot, { engaged: true, headingMode: true, headingBugMag: 201, bankLimitDeg: 25 });
    assert.deepEqual(seen.order(), ['connecting', 'live'], 'the simulator was not lost for it');
    assert.equal(upgrades(), 1, 'and the connection is the one that was open');
    assert.equal(xplane.connected, 1);
    assert.equal(link.bugFault, null);

    // One more subscription, for the three datarefs it reads; the one it writes to needs none.
    assert.equal(xplane.messages.length, 2);
    const second = xplane.messages[1] as SetMessage;
    assert.equal(second.type, 'dataref_subscribe_values');
    assert.equal(second.params.datarefs.length, 3);
    assert.ok(second.req_id > 1);

    link.setHeadingBug(88.4);
    await until(() => xplane.writes.length === 1, 'the write');
    assert.equal(xplane.writes[0]?.name, 'my/ap/hdg_dial', 'the heading goes where the profile says');
    assert.equal(xplane.datarefs[BUG], 77.5, 'and X-Plane\'s own bug is left alone');

    xplane.datarefs['my/ap/lateral_mode'] = 3;
    await until(() => seen.slow.at(-1)?.autopilot.headingMode === false, 'the mode to be read');

    // Back to X-Plane's own: nothing new to subscribe to, and the bug is its own again.
    link.useProfile(STOCK_XPLANE);
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 77.5, 'X-Plane\'s own bug to be read again');
    assert.deepEqual(seen.slow.at(-1)?.autopilot, { engaged: true, headingMode: true, headingBugMag: 77.5, bankLimitDeg: 25 });
    await pause(50);
    assert.equal(xplane.messages.length, 3, 'only the write was sent since');
    // What the profile before read still arrives, and is no longer listened to.
    xplane.datarefs['my/ap/hdg_shown'] = 300;
    await pause(60);
    assert.equal(seen.slow.at(-1)?.autopilot.headingBugMag, 77.5);
    assert.deepEqual(seen.order(), ['connecting', 'live']);
  } finally {
    await end();
  }
});

test('through the Web API a profile that names what X-Plane does not have: the link says which, and cannot set the bug by it', async () => {
  const lines: string[] = [];
  const { xplane, link, seen, end } = await webLive({ log: (line) => lines.push(line) });
  try {
    // Nothing of the aircraft's own is loaded: none of the four datarefs exists.
    link.useProfile(OWN_PANEL);
    await until(() => link.bugFault !== null, 'the missing datarefs to be noticed');
    assert.equal(link.bugFault, 'X-Plane has no dataref named my/ap/hdg_dial');
    assert.equal(link.capabilities.headingBug, 'none', 'with nothing to write to, the bug cannot be set');
    assert.deepEqual(seen.slow.at(-1)?.autopilot, { engaged: null, headingMode: null, headingBugMag: null, bankLimitDeg: 25 });
    assert.ok(lines.includes('X-PLANE WEB API: the aircraft profile "Own panel" names what X-Plane does not have: my/ap/hdg_dial, my/ap/hdg_shown, my/ap/lateral_mode, my/ap/servos'), lines.join('\n'));
    link.setHeadingBug(100);
    await pause(50);
    assert.equal(xplane.writes.length, 0);
    assert.equal(link.status.state, 'live', 'the aircraft is still delivered');

    // Only what it reads is missing: the bug can be set, and the link says what it cannot read.
    xplane.define('my/ap/hdg_dial', 200);
    link.useProfile({ ...OWN_PANEL, name: 'Own panel, second try' });
    await until(() => link.bugFault === 'X-Plane has no dataref named my/ap/hdg_shown', 'the next missing dataref');
    assert.equal(link.capabilities.headingBug, 'whole-degrees');
    link.setHeadingBug(100);
    await until(() => xplane.writes.length === 1, 'the write');
    assert.equal(xplane.writes[0]?.name, 'my/ap/hdg_dial');
  } finally {
    await end();
  }
});

test('Found by review: through the Web API, while a profile\'s datarefs are still being looked up nothing is written or shown under its name; and a dataref that X-Plane gets later is found', async () => {
  const lines: string[] = [];
  const { xplane, link, seen, end } = await webLive({ log: (line) => lines.push(line), lookAgainMs: 150 });
  try {
    // X-Plane is slow to answer the look-up: for a third of a second the link has the profile before and no more.
    for (const [name, value] of Object.entries(OWN_DATAREFS)) xplane.define(name, value);
    xplane.restDelayMs = 300;
    const said = seen.slow.length;
    link.useProfile(OWN_PANEL);
    await pause(100);
    assert.equal(link.capabilities.headingBug, 'none');
    assert.equal(link.bugFault, null, 'nothing is wrong: it is being looked up');
    link.setHeadingBug(123);
    // What X-Plane sends meanwhile is still read by the profile before: it is not passed on as this aircraft's.
    xplane.datarefs[BUG] = 80;
    await pause(100);
    assert.equal(xplane.writes.length, 0, 'not to the dataref of the profile before, under this one\'s name');
    assert.ok(seen.slow.length > said, 'the link went on reporting');
    assert.ok(seen.slow.slice(said).every((state) => state.autopilot.headingBugMag === null), JSON.stringify(seen.slow.slice(said).map((state) => state.autopilot.headingBugMag)));
    await until(() => link.capabilities.headingBug === 'whole-degrees', 'the profile to be taken up');
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 201, 'the bug to be read where the aircraft shows it');
    link.setHeadingBug(123);
    await until(() => xplane.writes.length === 1, 'the write');
    assert.equal(xplane.writes[0]?.name, 'my/ap/hdg_dial');
    xplane.restDelayMs = 0;

    // An aircraft whose plugin makes its datarefs a moment after the aircraft is there: missing at first, and found
    // without another connection or another pick.
    const LATE = { ...OWN_PANEL, name: 'Late panel', bug: { ...OWN_PANEL.bug, set: 'late/ap/hdg_dial', read: 'late/ap/hdg_dial' } };
    link.useProfile(LATE);
    await until(() => link.bugFault === 'X-Plane has no dataref named late/ap/hdg_dial', 'the missing dataref to be noticed');
    assert.equal(link.capabilities.headingBug, 'none');
    xplane.define('late/ap/hdg_dial', 45);
    await until(() => link.bugFault === null, 'the dataref to be found when it is looked for again');
    assert.equal(link.capabilities.headingBug, 'whole-degrees');
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 45, 'and read');
    link.setHeadingBug(50);
    await until(() => xplane.writes.at(-1)?.name === 'late/ap/hdg_dial', 'and written to');
    assert.deepEqual(seen.order(), ['connecting', 'live'], 'on the one connection');
    // Once everything is found the link stops looking. (A request that was on its way then may still arrive, on a computer that has much to do.)
    await pause(200);
    const asked = xplane.requests.length;
    await pause(400);
    assert.equal(xplane.requests.length, asked);

    // Two profiles one right after the other: the first has a name to look up, the second has none. The answer to
    // the first one's look-up comes when the second profile is in use, and changes nothing.
    const named = (name: string): XPlaneProfile => ({ ...OWN_PANEL, id: `file:${name}.json`, name, file: `${name}.json`, bug: { ...OWN_PANEL.bug, set: `${name}/ap/hdg`, read: `${name}/ap/hdg` } });
    xplane.define('third/ap/hdg', 12);
    xplane.restDelayMs = 200;
    link.useProfile(named('third'));
    link.useProfile(STOCK_XPLANE);
    await pause(450);
    assert.equal(link.capabilities.headingBug, 'fractional', 'X-Plane\'s own bug, and not stuck between the two');
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === xplane.datarefs[BUG], 'X-Plane\'s own bug to be read');
    link.setHeadingBug(33);
    await until(() => xplane.writes.at(-1)?.name === BUG, 'and written to');
    assert.equal(lines.filter((line) => line === 'X-PLANE WEB API: using the aircraft profile "third"').length, 1, lines.join('\n'));

    // A fault is the profile's that has it. While the next profile is being looked up, nothing is said to be wrong.
    xplane.restDelayMs = 0;
    link.useProfile(named('gone'));
    await until(() => link.bugFault === 'X-Plane has no dataref named gone/ap/hdg', 'the missing dataref to be noticed');
    xplane.define('fourth/ap/hdg', 7);
    xplane.restDelayMs = 300;
    link.useProfile(named('fourth'));
    await pause(100);
    assert.equal(link.bugFault, null);
    await until(() => link.capabilities.headingBug === 'whole-degrees', 'the fourth profile to be taken up');
    assert.equal(link.bugFault, null);

    // X-Plane does not answer the look-up in time: that is not the same as not having the dataref, and the link says
    // so, and looks again.
    xplane.define('fifth/ap/hdg', 9);
    xplane.restDelayMs = 800;
    link.useProfile(named('fifth'));
    await until(() => link.bugFault !== null, 'the look-up to be given up');
    assert.equal(link.bugFault, 'X-Plane has not said whether it has a dataref named fifth/ap/hdg');
    xplane.restDelayMs = 0;
    await until(() => link.bugFault === null && link.capabilities.headingBug === 'whole-degrees', 'the dataref to be found when it is looked for again');
    assert.deepEqual(seen.order(), ['connecting', 'live'], 'all of it on the one connection');
  } finally {
    await end();
  }
});

test('through the Web API: a profile with one dataref of its own is read, the first write is written to the log once, what has not changed is not said ten times a second, and a subscription that X-Plane refuses is said', async () => {
  const lines: string[] = [];
  const { xplane, link, seen, end } = await webLive({ log: (line) => lines.push(line) });
  try {
    // The example that comes with the project names one dataref, and writes and reads the bug by it.
    xplane.define('sim/cockpit/autopilot/heading_mag', 123);
    const ONE: XPlaneProfile = { ...STOCK_XPLANE, id: 'file:one.json', name: 'One of its own', file: 'one.json', bug: { ...STOCK_XPLANE.bug, set: 'sim/cockpit/autopilot/heading_mag', read: 'sim/cockpit/autopilot/heading_mag' } };
    link.useProfile(ONE);
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 123, 'the one dataref to be subscribed to and read');
    assert.equal(link.bugFault, null);

    link.setHeadingBug(10);
    link.setHeadingBug(20);
    await until(() => xplane.writes.length === 2, 'the writes');
    assert.equal(lines.filter((line) => line.includes('the heading bug is set by writing sim/cockpit/autopilot/heading_mag')).length, 1, lines.join('\n'));
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 20, 'the bug to be read back');

    // Nothing changes for half a second: the unit hears of the bug and the autopilot once more at the most, not five times.
    const said = seen.slow.length;
    await pause(500);
    assert.ok(seen.slow.length - said <= 1, `${seen.slow.length - said} slow states in half a second in which nothing changed`);

    // X-Plane will not send a dataref that the next profile reads.
    xplane.define('my/ap/secret', 5);
    xplane.refuseSubscription = 'not for you';
    link.useProfile({ ...ONE, id: 'file:two.json', name: 'Refused', file: 'two.json', bug: { ...ONE.bug, read: 'my/ap/secret' } });
    await until(() => link.bugFault !== null, 'the refusal to be heard');
    assert.equal(link.bugFault, 'X-Plane will not send what the profile reads: not for you');
    assert.ok(lines.includes('X-PLANE WEB API: X-Plane will not send what the profile reads: not for you'), lines.join('\n'));
    // Another profile: the fault was that one's.
    xplane.refuseSubscription = null;
    link.useProfile(STOCK_XPLANE);
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 77.5, 'X-Plane\'s own bug again');
    assert.equal(link.bugFault, null);
    // The first write under this profile is written to the log as well.
    link.setHeadingBug(30);
    await until(() => xplane.writes.at(-1)?.name === BUG, 'the write');
    assert.equal(lines.filter((line) => line.includes(`the heading bug is set by writing ${BUG}`)).length, 1, lines.join('\n'));
    // And a bug that the pilot turns is passed on at once, not with the next second.
    await pause(150);
    xplane.datarefs[BUG] = 222;
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 222, 'the turned bug to be passed on', 300);
  } finally {
    await end();
  }
});

test('through the Web API a profile that was given before the link connected is used from the first look-up, and on every connection after', async () => {
  const xplane = new FakeXPlaneWeb();
  Object.assign(xplane.datarefs, OWN_DATAREFS);
  await xplane.start();
  const link = webLinkTo(xplane);
  const seen = collect(link);
  try {
    link.useProfile(OWN_PANEL);
    await link.connect();
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 201, 'the bug to be read where the aircraft shows it');
    assert.equal(xplane.messages.length, 1, 'one subscription holds everything');
    link.setHeadingBug(90);
    await until(() => xplane.writes.length === 1, 'the write');
    assert.equal(xplane.writes[0]?.name, 'my/ap/hdg_dial');

    // X-Plane closes the connection and takes it again: the profile is still the one in use.
    xplane.dropClients();
    await until(() => link.status.state !== 'live', 'the link to notice');
    link.setHeadingBug(91);
    await until(() => link.status.state === 'live' && seen.slow.at(-1)?.autopilot.headingBugMag === 201, 'the link to be live again');
    await pause(40);
    assert.equal(xplane.writes.length, 1, 'what was asked while X-Plane was away was dropped');
    link.setHeadingBug(92);
    await until(() => xplane.writes.length === 2, 'the next write');
    assert.deepEqual(xplane.writes[1], { name: 'my/ap/hdg_dial', value: 92, request: 2 }, 'the numbers of the requests begin anew with the connection');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('through the Web API an aircraft that does not show its bug is said not to', async () => {
  const { link, seen, end } = await webLive();
  try {
    link.useProfile({ ...STOCK_XPLANE, id: 'file:blind.json', name: 'Blind', bug: { ...STOCK_XPLANE.bug, read: null } });
    assert.deepEqual(link.capabilities, { ownshipRateHz: 10, headingBug: 'fractional', headingBugShown: false, traffic: true, rain: true });
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === null, 'the bug to be gone from what the link delivers');
    assert.deepEqual(seen.slow.at(-1)?.autopilot, { engaged: true, headingMode: true, headingBugMag: null, bankLimitDeg: 25 }, 'the autopilot is still read');
    assert.equal(link.bugFault, null);
  } finally {
    await end();
  }
});
