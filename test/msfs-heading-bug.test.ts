/**
 * The heading bug in MSFS: how the link sets it (an event with the heading as
 * its value, or a variable written), reads it back, and takes up an aircraft
 * profile, against the stand-in for the node-simconnect package
 * (test/support/fake-simconnect.ts). What really goes over the connection is
 * test/msfs-package.test.ts, and what the link's own connection lets through
 * is test/msfs-guard.test.ts.
 *
 * None of this has met a real MSFS.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AircraftProfile, MsfsProfile } from '../src/core/sim/profile.ts';
import { BUILT_IN_PROFILES, STOCK_MSFS, STOCK_XPLANE } from '../src/core/sim/profile.ts';
import type { LinkStatus, OwnshipSample, SimLink, SlowState } from '../src/core/sim/types.ts';
import { isHeadingBugTarget, isProfiledLink } from '../src/core/sim/types.ts';
import { MsfsLink, writesOf } from '../src/host/simlink/msfs.ts';
import type { FakeWrite } from './support/fake-simconnect.ts';
import { FakeSimConnect } from './support/fake-simconnect.ts';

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

function linkTo(msfs: FakeSimConnect, extra: ConstructorParameters<typeof MsfsLink>[0] = {}): MsfsLink {
  return new MsfsLink({ host: '192.168.1.30', port: 5111, load: async () => msfs.api, wire: msfs.wire, rateHz: 100, slowEveryMs: 0, staleAfterMs: 400, retryMs: 40, openTimeoutMs: 120, ...extra });
}

/** A link that is live on an aircraft, with the autopilot and the bug read once. */
async function live(
  extra: ConstructorParameters<typeof MsfsLink>[0] = {},
  profile: AircraftProfile | null = null,
  requests: number = 4,
): Promise<{ msfs: FakeSimConnect; link: MsfsLink; seen: ReturnType<typeof collect>; lines: string[] }> {
  const msfs = new FakeSimConnect();
  const lines: string[] = [];
  const link = linkTo(msfs, { log: (line) => lines.push(line), ...extra });
  if (profile !== null) link.useProfile(profile);
  const seen = collect(link);
  await link.connect();
  // Set up: the requests, and last of all the event or the variable that the heading is sent by.
  await until(() => msfs.handles.length === 1 && msfs.handle.requests.length === requests && msfs.handle.events.size + msfs.handle.definitions.size > 3, 'the connection to be set up');
  msfs.second();
  msfs.frame();
  assert.equal(link.status.state, 'live');
  return { msfs, link, seen, lines };
}

/** The writes the link has made on its connection, as they were made. */
function writes(msfs: FakeSimConnect): FakeWrite[] {
  return [...msfs.handle.writes];
}

const builtIn = (id: string): AircraftProfile => BUILT_IN_PROFILES.find((profile) => profile.id === id) ?? assert.fail(id);

// ------------------------------------------------------------ the stock way

test('the heading bug is set by an event with the heading as its value: whole degrees, for the user\'s aircraft, ahead of other programs', async () => {
  const { msfs, link, seen, lines } = await live();
  try {
    assert.ok(isHeadingBugTarget(link) && isProfiledLink(link));
    assert.deepEqual(link.capabilities, { ownshipRateHz: 100, headingBug: 'whole-degrees', headingBugShown: true, traffic: true });
    assert.equal(seen.slow.at(-1)?.autopilot.headingBugMag, 77);
    assert.equal(writes(msfs).length, 0, 'nothing is changed until the link is told to set the bug');

    link.setHeadingBug(123.4);
    assert.deepEqual(writes(msfs), [{ call: 'transmitClientEvent', event: 'HEADING_BUG_SET', object: 0, value: 123, group: 1, flags: 16 }]);
    assert.deepEqual(msfs.eventsReceived, [{ event: 'HEADING_BUG_SET', value: 123, index: 0 }]);
    // MSFS moves its bug, and says so with the next once-a-second data.
    msfs.second();
    assert.equal(seen.slow.at(-1)?.autopilot.headingBugMag, 123);
    assert.equal(link.bugFault, null);

    // A heading is a heading: across north, never 360, and never anything that is no number.
    link.setHeadingBug(359.6);
    link.setHeadingBug(-30);
    link.setHeadingBug(Number.NaN);
    link.setHeadingBug(Number.NEGATIVE_INFINITY);
    assert.deepEqual(writes(msfs).slice(1).map((write) => write.value), [0, 330]);
    assert.deepEqual(lines.filter((line) => line.includes('the heading bug is set by')), ['MSFS SIMCONNECT: the heading bug is set by the event HEADING_BUG_SET; the first value sent is 123']);
    // Only the calls that set up the connection, and the one that sends the event.
    assert.deepEqual([...new Set(msfs.handle.calls)].sort(), ['addToDataDefinition', 'mapClientEventToSimEvent', 'requestDataOnSimObject', 'subscribeToSystemEvent', 'transmitClientEvent']);
  } finally {
    await link.disconnect();
  }
});

test('nothing is sent to a simulator that is not there, or has no aircraft, and nothing is kept for later', async () => {
  const msfs = new FakeSimConnect();
  const link = linkTo(msfs);
  const seen = collect(link);
  try {
    link.setHeadingBug(100);
    await link.connect();
    await until(() => msfs.handles.length === 1 && msfs.handle.requests.length === 4, 'the connection to be set up');
    // Connected, and at the simulator's menus: no aircraft, no bug to set.
    link.setHeadingBug(100);
    assert.equal(link.status.state, 'connecting');
    assert.equal(writes(msfs).length, 0);
    msfs.second();
    msfs.frame();
    assert.equal(link.status.state, 'live');
    await pause(30);
    assert.equal(writes(msfs).length, 0, 'what was asked before there was an aircraft is not sent after all');

    // MSFS closes: the command is dropped, and the next connection begins with nothing.
    const first = msfs.handle;
    first.emit('quit');
    link.setHeadingBug(100);
    assert.equal(first.writes.length, 0);
    await until(() => msfs.handles.length === 2 && msfs.handle.requests.length === 4, 'the link to connect again');
    msfs.second();
    msfs.frame();
    assert.equal(link.status.state, 'live');
    assert.equal(writes(msfs).length, 0);
    link.setHeadingBug(101);
    assert.equal(writes(msfs).length, 1);

    await link.disconnect();
    link.setHeadingBug(102);
    assert.equal(msfs.handle.writes.length, 1, 'and a link that is switched off sends nothing');
    assert.ok(seen.samples.length >= 2);
  } finally {
    await link.disconnect();
  }
});

// ------------------------------------------------------------ other ways

test('the other ways to MSFS\'s heading bug: with a slot number, in fine steps, and by writing the variable', async () => {
  const { msfs, link, seen } = await live();
  try {
    const wire = msfs.wires[0];
    assert.ok(wire);
    assert.deepEqual(wire.allowed, [{ events: ['HEADING_BUG_SET'], variables: [] }, { events: ['HEADING_BUG_SET'], variables: [] }], 'named when the wire was asked for, and again when the connection was set up');

    // With a slot number: the event carries two values.
    link.useProfile(builtIn('msfs-slot-1'));
    assert.equal(link.capabilities.headingBug, 'whole-degrees');
    link.setHeadingBug(123.4);
    assert.deepEqual(writes(msfs).at(-1), { call: 'transmitClientEventEx', event: 'HEADING_BUG_SET', object: 0, value: 123, index: 1, group: 1, flags: 16 });
    assert.deepEqual(msfs.eventsReceived.at(-1), { event: 'HEADING_BUG_SET', value: 123, index: 1 });

    // In fine steps: 16384ths of a circle, which is 0.022 of a degree.
    link.useProfile(builtIn('msfs-fine'));
    assert.equal(link.capabilities.headingBug, 'fractional');
    assert.deepEqual(wire.allowed.at(-1), { events: ['AP_HEADING_BUG_SET_EX1'], variables: [] });
    link.setHeadingBug(123.4);
    assert.deepEqual(writes(msfs).at(-1), { call: 'transmitClientEvent', event: 'AP_HEADING_BUG_SET_EX1', object: 0, value: 5616, group: 1, flags: 16 });
    msfs.second();
    assert.ok(Math.abs((seen.slow.at(-1)?.autopilot.headingBugMag ?? 0) - 123.4) < 0.012, `read back as ${seen.slow.at(-1)?.autopilot.headingBugMag}`);
    link.setHeadingBug(359.99);
    assert.equal(writes(msfs).at(-1)?.value, 0, 'a whole circle is north, not 16384');

    // By writing the variable: one number of eight bytes, in degrees, for the user's aircraft.
    link.useProfile(builtIn('msfs-direct'));
    assert.equal(link.capabilities.headingBug, 'fractional');
    assert.deepEqual(wire.allowed.at(-1), { events: [], variables: ['AUTOPILOT HEADING LOCK DIR'] });
    link.setHeadingBug(271.456);
    assert.deepEqual(writes(msfs).at(-1), { call: 'setDataOnSimObject', variable: 'AUTOPILOT HEADING LOCK DIR', units: 'degrees', object: 0, value: 271.46 });
    msfs.second();
    assert.equal(seen.slow.at(-1)?.autopilot.headingBugMag, 271.46);
    link.setHeadingBug(359.999);
    assert.equal(writes(msfs).at(-1)?.value, 0);

    // Each profile was set up beside what was there: the link was live throughout, on the one connection.
    assert.deepEqual(seen.order(), ['connecting', 'live']);
    assert.equal(msfs.handles.length, 1);
    // Each has its own numbers, and what the profile before read is no longer asked for.
    assert.deepEqual([...msfs.handle.events], [[10, 'HEADING_BUG_SET'], [11, 'HEADING_BUG_SET'], [12, 'AP_HEADING_BUG_SET_EX1']]);
    assert.deepEqual(msfs.handle.requests.map((request) => request.requestId), [1, 2, 3, 13]);
    assert.deepEqual((msfs.handle.definitions.get(1_000_003) ?? []).map((datum) => `${datum.name} [${datum.units}]`), ['AUTOPILOT HEADING LOCK DIR [degrees]']);
    assert.equal(link.bugFault, null);

    // A profile for the other simulator is not for this link: MSFS's own way again.
    link.useProfile(STOCK_XPLANE);
    assert.equal(link.capabilities.headingBug, 'whole-degrees');
    link.setHeadingBug(10);
    assert.deepEqual(writes(msfs).at(-1), { call: 'transmitClientEvent', event: 'HEADING_BUG_SET', object: 0, value: 10, group: 1, flags: 16 });
    // And the same profile again changes nothing.
    const calls = msfs.handle.calls.length;
    link.useProfile({ ...STOCK_MSFS });
    assert.equal(msfs.handle.calls.length, calls);
  } finally {
    await link.disconnect();
  }
});

test('an aircraft with a panel of its own: its event, its variables, and what its mode\'s numbers mean', async () => {
  const airbus: MsfsProfile = {
    ...STOCK_MSFS,
    id: 'file:airbus.json',
    name: 'Airbus',
    file: 'airbus.json',
    bug: {
      set: { event: 'A32NX.FCU_HDG_SET', unit: 'degrees', index: null },
      read: { variable: 'L:A32NX_FCU_AFS_DISPLAY_HDG_TRK_VALUE', units: 'number' },
      steps: 'whole-degrees',
      engaged: { variable: 'L:MY_AP_ACTIVE', units: 'bool' },
      headingMode: { variable: 'L:MY_LATERAL_MODE', units: 'number', on: [10, 11] },
    },
  };
  assert.deepEqual(writesOf(airbus), { events: ['A32NX.FCU_HDG_SET'], variables: [] });
  // Given before the link connects: the wire is asked for with it, and the first set-up is this profile's.
  const { msfs, link, seen, lines } = await live({}, airbus);
  try {
    assert.deepEqual(msfs.wireOptions[0]?.writes, { events: ['A32NX.FCU_HDG_SET'], variables: [] });
    assert.deepEqual((msfs.handle.definitions.get(10) ?? []).map((datum) => `${datum.name} [${datum.units}]`), [
      'L:MY_AP_ACTIVE [bool]', 'L:MY_LATERAL_MODE [number]', 'L:A32NX_FCU_AFS_DISPLAY_HDG_TRK_VALUE [number]',
    ]);
    assert.deepEqual([...msfs.handle.events], [[10, 'A32NX.FCU_HDG_SET']]);
    // MSFS's own autopilot variables are not read for this aircraft: its panel is not theirs. The one that is, the bank
    // limit, is written into recordings and nothing else is made of it.
    assert.deepEqual([...msfs.handle.definitions.values()].flat().map((datum) => datum.name).filter((name) => name.startsWith('AUTOPILOT ')), ['AUTOPILOT MAX BANK']);
    assert.ok(lines.includes('MSFS SIMCONNECT: using the aircraft profile "Airbus"'));

    msfs.values['L:MY_AP_ACTIVE'] = 1;
    msfs.values['L:MY_LATERAL_MODE'] = 10;
    msfs.values['L:A32NX_FCU_AFS_DISPLAY_HDG_TRK_VALUE'] = 45;
    msfs.second();
    assert.deepEqual(seen.slow.at(-1)?.autopilot, { engaged: true, headingMode: true, headingBugMag: 45, bankLimitDeg: 25 });
    msfs.values['L:MY_LATERAL_MODE'] = 20;
    msfs.second();
    assert.equal(seen.slow.at(-1)?.autopilot.headingMode, false, '20 is another mode: the heading bug does not steer');
    msfs.values['L:MY_LATERAL_MODE'] = 11;
    msfs.second();
    assert.equal(seen.slow.at(-1)?.autopilot.headingMode, true);

    // The aircraft's own event is sent; MSFS's own bug does not move for it. The aircraft moves its own.
    link.setHeadingBug(200.4);
    assert.deepEqual(writes(msfs), [{ call: 'transmitClientEvent', event: 'A32NX.FCU_HDG_SET', object: 0, value: 200, group: 1, flags: 16 }]);
    assert.equal(msfs.values['AUTOPILOT HEADING LOCK DIR'], 77);
    msfs.values['L:A32NX_FCU_AFS_DISPLAY_HDG_TRK_VALUE'] = msfs.eventsReceived.at(-1)?.value ?? 0;
    msfs.second();
    assert.equal(seen.slow.at(-1)?.autopilot.headingBugMag, 200);
  } finally {
    await link.disconnect();
  }
});

test('an aircraft that does not say where its bug is, or what its autopilot does: nothing of it is read', async () => {
  const blind: MsfsProfile = { ...STOCK_MSFS, id: 'file:blind.json', name: 'Blind', file: 'blind.json', bug: { ...STOCK_MSFS.bug, read: null, engaged: null, headingMode: null } };
  const { msfs, link, seen } = await live({}, blind, 3);
  try {
    assert.deepEqual(link.capabilities, { ownshipRateHz: 100, headingBug: 'whole-degrees', headingBugShown: false, traffic: true });
    // With nothing to read, there is no fourth request: three, and the event.
    assert.deepEqual(msfs.handle.requests.map((request) => request.requestId), [1, 2, 3]);
    assert.deepEqual(seen.slow.at(-1)?.autopilot, { engaged: null, headingMode: null, headingBugMag: null, bankLimitDeg: 25 });
    link.setHeadingBug(50);
    assert.equal(writes(msfs).length, 1, 'the bug can be set all the same');
    assert.equal(link.bugFault, null);
  } finally {
    await link.disconnect();
  }
});

// ------------------------------------------------------- what MSFS refuses

test('an event that MSFS does not know: the bug cannot be set by it, and the link says which', async () => {
  const msfs = new FakeSimConnect();
  msfs.unknownEvents.add('NO_SUCH_EVENT');
  const lines: string[] = [];
  const link = linkTo(msfs, { log: (line) => lines.push(line) });
  const seen = collect(link);
  const odd: MsfsProfile = { ...STOCK_MSFS, id: 'file:odd.json', name: 'Odd', file: 'odd.json', bug: { ...STOCK_MSFS.bug, set: { event: 'NO_SUCH_EVENT', unit: 'degrees', index: null } } };
  try {
    link.useProfile(odd);
    assert.equal(link.capabilities.headingBug, 'whole-degrees', 'until MSFS has said otherwise');
    await link.connect();
    await until(() => msfs.handles.length === 1 && msfs.handle.requests.length === 4, 'the connection to be set up');
    await until(() => link.bugFault !== null, 'the refusal to be heard');
    assert.equal(link.bugFault, 'MSFS does not know the event NO_SUCH_EVENT');
    assert.equal(link.capabilities.headingBug, 'none');
    assert.ok(lines.includes('MSFS SIMCONNECT: MSFS does not know the event "NO_SUCH_EVENT" (NAME_UNRECOGNIZED); the heading bug cannot be set by it'), lines.join('\n'));
    msfs.second();
    msfs.frame();
    assert.equal(link.status.state, 'live', 'the aircraft is delivered all the same');
    assert.equal(seen.slow.at(-1)?.autopilot.headingBugMag, 77, 'and its bug is read');
    link.setHeadingBug(100);
    assert.equal(writes(msfs).length, 0);

    // Another profile, one that MSFS knows: the bug can be set again.
    link.useProfile(STOCK_MSFS);
    assert.equal(link.bugFault, null);
    assert.equal(link.capabilities.headingBug, 'whole-degrees');
    link.setHeadingBug(100);
    assert.equal(writes(msfs).length, 1);

    // Back to the profile with the event that MSFS does not know. What was set up for it is not used again as it was:
    // MSFS is asked anew, says so anew, and the link says so again.
    link.useProfile(odd);
    assert.equal(link.bugFault, null, 'until MSFS has said so again');
    await until(() => link.bugFault !== null, 'the refusal to be heard again');
    assert.equal(link.bugFault, 'MSFS does not know the event NO_SUCH_EVENT');
    link.setHeadingBug(101);
    assert.equal(writes(msfs).length, 1);
    // The connection is closed, and another profile is given meanwhile: the fault was the other profile's.
    await link.disconnect();
    link.useProfile(STOCK_MSFS);
    assert.equal(link.bugFault, null);
    assert.equal(link.capabilities.headingBug, 'whole-degrees');
  } finally {
    await link.disconnect();
  }
});

test('MSFS says once a second which aircraft this is: the link sends no slow state of its own making before that, and none with every frame after', async () => {
  // The unit moves nothing in an aircraft that the simulator has not spoken of, and the slow state is where it speaks.
  const msfs = new FakeSimConnect();
  const link = linkTo(msfs);
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => msfs.handles.length === 1 && msfs.handle.requests.length === 4, 'the connection to be set up');
    msfs.frame();
    assert.equal(link.status.state, 'live');
    assert.equal(seen.samples.length, 1);
    assert.equal(seen.slow.length, 0, 'MSFS has not said which aircraft it is: nothing is made up in its place');
    msfs.second();
    assert.ok(seen.slow.length >= 1, 'its own word of the aircraft is passed on when it comes');
    assert.notEqual(seen.slow.at(-1)?.aircraft.title, null);
    const said = seen.slow.length;
    for (let i = 0; i < 12; i++) {
      msfs.frame();
      await pause(15);
    }
    assert.ok(seen.samples.length > 6, `${seen.samples.length} samples`);
    assert.equal(seen.slow.length, said, 'and a frame is not a second: nothing more is said for it');
  } finally {
    await link.disconnect();
  }
});

test('another profile on an open connection: the unit is told at once that what it had of the bug is gone, a profile that comes round again costs MSFS nothing new, and a fault belongs to the profile that had it', async () => {
  const { msfs, link, seen, lines } = await live();
  // A profile that reads one variable and no more, as the example for the A32NX does.
  const one: MsfsProfile = {
    ...STOCK_MSFS, id: 'file:one.json', name: 'One variable', file: 'one.json',
    bug: { set: { event: 'HEADING_BUG_SET', unit: 'degrees', index: null }, read: { variable: 'L:MY_BUG', units: 'degrees' }, steps: 'whole-degrees', engaged: null, headingMode: null },
  };
  try {
    assert.equal(seen.slow.at(-1)?.autopilot.headingBugMag, 77);
    msfs.values['L:MY_BUG'] = 210;
    const said = seen.slow.length;
    link.useProfile(one);
    assert.equal(seen.slow.length, said + 1, 'at once, not with the next second');
    assert.deepEqual(seen.slow.at(-1)?.autopilot, { engaged: null, headingMode: null, headingBugMag: null, bankLimitDeg: 25 }, 'the stock bug is not shown as this aircraft\'s');
    msfs.second();
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 210, 'the one variable to be read');
    assert.equal(link.bugFault, null);

    // The first command under each profile is written to the log, and no other.
    link.setHeadingBug(100);
    link.setHeadingBug(101);
    assert.equal(lines.filter((line) => line.includes('the heading bug is set by the event HEADING_BUG_SET')).length, 1, lines.join('\n'));
    link.useProfile(builtIn('msfs-direct'));
    link.setHeadingBug(102);
    link.setHeadingBug(103);
    assert.equal(lines.filter((line) => line.includes('the heading bug is set by writing AUTOPILOT HEADING LOCK DIR; the first value written is 102')).length, 1, lines.join('\n'));

    // Round and round between profiles that the connection has set up before: MSFS is asked for their values again, and
    // for no new definition, event or variable.
    const definitions = msfs.handle.definitions.size;
    const events = msfs.handle.events.size;
    for (let i = 0; i < 50; i++) {
      link.useProfile(i % 3 === 0 ? one : i % 3 === 1 ? STOCK_MSFS : builtIn('msfs-direct'));
      link.setHeadingBug(i);
    }
    assert.equal(msfs.handle.definitions.size, definitions);
    assert.equal(msfs.handle.events.size, events);
    assert.equal(writes(msfs).length, 4 + 50, 'and every command went out, by the way of the profile it was given under');
    link.useProfile(STOCK_MSFS);
    msfs.second();
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag !== null, 'the stock bug to be read again');
    assert.equal(link.status.state, 'live');

    assert.equal(link.bugFault, null, 'and nothing was found wrong through all of it');
  } finally {
    await link.disconnect();
  }
});

test('a variable of the profile that MSFS does not know: left out, named, and the rest is read', async () => {
  const msfs = new FakeSimConnect();
  msfs.unknown.add('L:NO_SUCH_BUG');
  const link = linkTo(msfs);
  const seen = collect(link);
  const odd: MsfsProfile = { ...STOCK_MSFS, id: 'file:odd.json', name: 'Odd', file: 'odd.json', bug: { ...STOCK_MSFS.bug, read: { variable: 'L:NO_SUCH_BUG', units: 'degrees' } } };
  try {
    link.useProfile(odd);
    await link.connect();
    await until(() => msfs.handles.length === 1 && msfs.handle.requests.length === 4, 'the connection to be set up');
    await until(() => link.bugFault !== null, 'the refusal to be heard');
    assert.equal(link.bugFault, 'MSFS does not know "L:NO_SUCH_BUG"');
    assert.equal(link.capabilities.headingBug, 'whole-degrees', 'the bug can still be set: it is only not read back');
    msfs.second();
    msfs.frame();
    assert.deepEqual(seen.slow.at(-1)?.autopilot, { engaged: true, headingMode: true, headingBugMag: null, bankLimitDeg: 25 }, 'the two that MSFS knows are read, each as itself');

    // A variable to write to that MSFS does not know: the bug cannot be set.
    const unwritable: MsfsProfile = { ...STOCK_MSFS, id: 'file:w.json', name: 'Unwritable', file: 'w.json', bug: { ...STOCK_MSFS.bug, set: { variable: 'L:NO_SUCH_BUG', units: 'degrees' }, steps: 'fractional' } };
    link.useProfile(unwritable);
    await until(() => link.capabilities.headingBug === 'none', 'the refusal to be heard');
    assert.equal(link.bugFault, 'MSFS does not know "L:NO_SUCH_BUG"');
    link.setHeadingBug(100);
    assert.equal(writes(msfs).length, 0);
    assert.equal(link.status.state, 'live');
  } finally {
    await link.disconnect();
  }
});

test('a connection that fails as the bug is set: the link says so in the log and looks for the simulator again', async () => {
  const { msfs, link, lines } = await live();
  try {
    const handle = msfs.handle;
    handle.transmitClientEvent = () => {
      throw new Error('the socket is closed');
    };
    link.setHeadingBug(100);
    assert.ok(lines.includes('MSFS SIMCONNECT: the heading bug could not be set: the socket is closed'), lines.join('\n'));
    assert.equal(link.status.state, 'stale');
    assert.equal(link.status.detail, 'the connection to MSFS failed');
    assert.equal(handle.closed, true);
    await until(() => msfs.handles.length === 2 && msfs.handle.requests.length === 4, 'the link to connect again');
    msfs.second();
    msfs.frame();
    assert.equal(link.status.state, 'live');
    link.setHeadingBug(100);
    assert.equal(writes(msfs).length, 1, 'and the bug is set on the new connection');
  } finally {
    await link.disconnect();
  }
});
