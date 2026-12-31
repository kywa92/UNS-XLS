/**
 * The link to Prepar3D and MSFS through FSUIPC (src/host/simlink/fsuipc.ts), against a stand-in for the bridge and the
 * table behind it (test/support/fake-fsuipc.ts). None of this has met a real FSUIPC.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { FsuipcProfile } from '../src/core/sim/profile.ts';
import { BUILT_IN_PROFILES, STOCK_FSUIPC, STOCK_MSFS } from '../src/core/sim/profile.ts';
import type { LinkStatus, OtherAircraft, OwnshipSample, SimLink, SlowState } from '../src/core/sim/types.ts';
import { isHeadingBugTarget, isProfiledLink } from '../src/core/sim/types.ts';
import { AutoLink } from '../src/host/simlink/auto.ts';
import { FsuipcLink } from '../src/host/simlink/fsuipc.ts';
import { openBridge, START_FAILED } from '../src/host/simlink/fsuipc-bridge.ts';
import { MsfsLink } from '../src/host/simlink/msfs.ts';
import { WireUnreachable } from '../src/host/simlink/reach.ts';
import { FakeBridge } from './support/fake-fsuipc.ts';
import { HandLink } from './support/hand-link.ts';
import { demoModel, demoSample } from './support/sim.ts';

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, what: string, limitMs: number = 5000): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await pause(5);
  }
}

interface Seen {
  statuses: LinkStatus[];
  samples: OwnshipSample[];
  slow: SlowState[];
  others: Array<readonly OtherAircraft[]>;
}

function watch(link: SimLink): Seen {
  const seen: Seen = { statuses: [], samples: [], slow: [], others: [] };
  link.onStatus((status) => seen.statuses.push(status));
  link.onOwnship((sample) => seen.samples.push(sample));
  link.onSlow((state) => seen.slow.push(state));
  link.onTraffic((others) => seen.others.push(others));
  return seen;
}

type Options = NonNullable<ConstructorParameters<typeof FsuipcLink>[0]>;

/** A bridge with a flight in FSUIPC's table that goes on as long as the test does, and a link to it. */
async function withLink(run: (made: { fake: FakeBridge; link: FsuipcLink; seen: Seen; lines: string[]; model: ReturnType<typeof demoModel>; fly(on: boolean): void }) => Promise<void>, options: Options = {}): Promise<void> {
  const fake = new FakeBridge();
  await fake.listen();
  const model = demoModel();
  const put = (): void => {
    model.step(0.02);
    fake.table.model(model.sample(), model);
  };
  fake.table.radios();
  fake.table.text(0x3d00, 256, 'Beech King Air 350');
  put();
  let flying = true;
  const timer = setInterval(() => flying && put(), 20);
  const lines: string[] = [];
  const link = new FsuipcLink({ host: '127.0.0.1', port: fake.port, rateHz: 50, slowEveryMs: 60, othersEveryMs: 60, lookEveryMs: 20, staleAfterMs: 300, nothingAfterMs: 300, retryMs: 40, connectTimeoutMs: 300, log: (line) => lines.push(line), ...options });
  const seen = watch(link);
  try {
    await run({ fake, link, seen, lines, model, fly: (on) => (flying = on) });
  } finally {
    clearInterval(timer);
    await link.disconnect();
    await fake.close();
  }
}

test('on a computer that is not Windows the bridge needs an address', async () => {
  const link = new FsuipcLink({ platform: 'darwin' });
  await link.connect();
  assert.deepEqual([link.status.state, link.status.detail], ['disconnected', 'FSUIPC runs on Windows: start the bridge on the simulator PC, and give the address of that PC']);
  assert.deepEqual([link.kind, link.label, link.label.length <= 17], ['fsuipc', 'FSUIPC', true]);
});

test('Prepar3D with a flight: live, with the aircraft, the radios and the others, and the log has the table for whoever reads it later', async () => {
  await withLink(async ({ fake, link, seen, lines, model }) => {
    fake.table.others([{ id: 5, lat: 34.1, lon: -117.1, altitudeFt: 7000, onGround: false }]);
    await link.connect();
    await until(() => seen.samples.length > 20 && seen.slow.length > 2 && seen.others.length > 2, 'everything to have come');
    assert.deepEqual(seen.statuses.map(({ state, detail }) => `${state}: ${detail}`), [
      `connecting: looking for the bridge at 127.0.0.1:${fake.port}`, 'connecting: connected to the bridge; looking for FSUIPC', 'live: ',
    ]);
    assert.deepEqual([link.status.simulator, link.status.address], ['Prepar3D v4.5, FSUIPC 5.151', `127.0.0.1:${fake.port}`]);
    const last = seen.samples.at(-1);
    assert.ok(last && Math.abs(last.headingMag - 78) < 0.01 && Math.abs(last.trackTrue - model.sample().trackTrue) < 0.01 && last.paused === false);
    assert.ok(Math.abs((last.simTime ?? 0) - (model.sample().simTime ?? 0)) < 1100);
    assert.equal(seen.slow.at(-1)?.aircraft.title, 'Beech King Air 350');
    assert.deepEqual(seen.others.at(-1)?.map(({ id }) => id), [5]);
    assert.deepEqual(link.capabilities, { ownshipRateHz: 50, headingBug: 'whole-degrees', headingBugShown: true, traffic: true });
    const said = lines.join('\n');
    assert.match(said, /FSUIPC is asked through the bridge at 127\.0\.0\.1/);
    assert.match(said, /Prepar3D v4\.5, FSUIPC 5\.151\. The table as it came: 3304=000051510C00DEFA 3124=2D .*0560=[0-9A-F]{72} /);
    assert.match(said, /read as: lat=33\.9\d+ lon=-117\.\d+ .*headingTrue=90 headingMag=77\.99\d+ .*paused=false/);
    assert.match(said, /the track over the ground is taken from the velocity along the earth\u2019s axes/);
    assert.equal(lines.filter((line) => line.includes('The table as it came')).length, 1);
    assert.ok(lines.every((line) => line.length <= 1050));
  });
});

test('one question at a time: a simulator that is slow to answer is asked as often as it answers', async () => {
  await withLink(async ({ fake, link, seen }) => {
    fake.delayMs = 40;
    await link.connect();
    await until(() => seen.samples.length >= 5, 'five samples');
    const asked = fake.questions.length;
    await pause(400);
    const more = fake.questions.length - asked;
    assert.ok(more >= 4 && more <= 11, `${more} questions in 400 ms, each of which takes 40`);
    assert.equal(link.status.state, 'live');
  });
});

test('why there is no aircraft, for each reason, and the way back from each', async () => {
  await withLink(async ({ fake, link, seen }) => {
    const { table } = fake;
    await link.connect();
    await until(() => link.status.state === 'live', 'a flight');
    for (const [fault, detail, near] of [
      ['no-fsuipc', 'FSUIPC is not running on the simulator\u2019s computer', undefined],
      ['no-fsuipc-inside', 'a simulator is running, but FSUIPC does not answer in it', true],
      ['refused', 'the simulator runs as administrator and the bridge does not: start both in the same way', true],
      ['failed', 'FSUIPC does not take the question: start the simulator and the bridge both as administrator, or neither of them', true],
    ] as const) {
      fake.fault = fault;
      await until(() => link.status.detail === detail, fault);
      assert.deepEqual([link.status.state, link.status.near], ['stale', near], 'it was there before; and whether there is a simulator to speak of');
      const count = seen.samples.length;
      await pause(60);
      assert.equal(seen.samples.length, count, 'and nothing is delivered');
      fake.fault = null;
      await until(() => link.status.state === 'live', `the way back from ${fault}`);
    }
    // Busy: nothing for a moment; missed after the link's patience is over.
    fake.fault = 'timeout';
    await pause(120);
    assert.equal(link.status.state, 'live');
    await until(() => link.status.state === 'stale', 'a busy simulator to be missed');
    assert.match(link.status.detail, /^(no answer from the simulator for \d+ s|the simulator is busy and does not answer)$/);
    fake.fault = null;
    await until(() => link.status.state === 'live', 'the way back');

    // FSUIPC 7 without its simulator, and then with one that is at its menu.
    table.about(0x7510_0000, 0, 0);
    await until(() => link.status.detail === 'FSUIPC is running, and waits for the simulator', 'FSUIPC 7 by itself');
    table.about(0x7510_0000, 14, 120);
    await until(() => link.status.state === 'live' && link.status.simulator === 'MSFS 2024, FSUIPC 7.5.10', 'MSFS 2024');
  });
});

test('at the menu there is no flight; while it loads the page says so; and noughts for everything are not taken for a place', async () => {
  await withLink(async ({ fake, link, model, fly }) => {
    fly(false);
    const { table } = fake;
    table.bytes.fill(0, 0x0560, 0x0578);
    await link.connect();
    await until(() => link.status.detail === 'Prepar3D v4.5 is running, but no flight is loaded yet', 'the menu');
    assert.deepEqual([link.status.state, link.status.near], ['connecting', true], 'it was never there before');
    table.bytes.writeUInt8(1, 0x3364);
    await until(() => link.status.detail === 'Prepar3D v4.5 is loading', 'the loading');
    // Whatever the flag says: an aircraft is an aircraft.
    table.aircraft(model.sample());
    await until(() => link.status.state === 'live', 'the flight');
    assert.equal(link.status.near, undefined);
    const [quiet, reason] = ['FSUIPC is there, and has given no values yet', 'FSUIPC gives no values: start the simulator and the bridge both as administrator, or neither of them'];
    table.bytes.fill(0);
    await until(() => link.status.detail === quiet, 'nothing but noughts');
    await until(() => link.status.detail === reason, 'the likely reason');
    // The simulator is started again. It has as long to begin as the first had.
    fake.fault = 'no-fsuipc';
    await until(() => link.status.detail.startsWith('FSUIPC is not running'), 'the simulator to be gone');
    const seen: string[] = [];
    link.onStatus(({ detail }) => seen.push(detail));
    fake.fault = null;
    await until(() => link.status.detail === reason, 'the likely reason again');
    assert.deepEqual(seen, [quiet, reason]);
  });
});

test('on the simulator PC it is UNS-XLS that has to be started as the simulator is', async () => {
  const fake = new FakeBridge();
  await fake.listen();
  const link = new FsuipcLink({ platform: 'win32', source: 'C:\\bridge.cs', lookEveryMs: 10, bridge: (_target, options) => openBridge({ host: '127.0.0.1', port: fake.port }, options) });
  try {
    await link.connect();
    for (const [fault, detail] of [
      ['refused', 'the simulator runs as administrator and UNS-XLS does not: start both in the same way'],
      ['failed', 'FSUIPC does not take the question: start the simulator and UNS-XLS both as administrator, or neither of them'],
    ] as const) {
      fake.fault = fault;
      await until(() => link.status.detail === detail, fault);
    }
  } finally {
    await link.disconnect();
    await fake.close();
  }
});

test('the heading bug is set at its place in whole degrees, or by the control, only while there is a flight, and is read back at once', async () => {
  await withLink(async ({ fake, link, seen, lines, model }) => {
    const { table } = fake;
    table.onHeadingBug = (degrees) => model.setHeadingBug(degrees);
    assert.ok(isHeadingBugTarget(link) && isProfiledLink(link));
    link.setHeadingBug(100);
    await link.connect();
    link.setHeadingBug(101);
    await until(() => link.status.state === 'live' && seen.slow.length > 0, 'a flight');
    assert.equal(table.writes.length, 0, 'what came before that is not kept');
    for (const asked of [123.4, 359.7, -10, Number.NaN]) link.setHeadingBug(asked);
    await until(() => table.writes.length === 3, 'the bug to be set');
    assert.deepEqual(table.writes.map(({ offset, bytes }) => [offset, Math.floor((bytes.readUInt16LE(0) * 360) / 65_536)]), [[0x07cc, 123], [0x07cc, 0], [0x07cc, 350]]);
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 350, 'the bug to be read back');
    const control = BUILT_IN_PROFILES.find(({ id }) => id === 'fsuipc-control') as FsuipcProfile;
    link.useProfile(control);
    table.writes.length = 0;
    link.setHeadingBug(271);
    await until(() => table.writes.length === 1, 'the control to be sent');
    assert.deepEqual([table.writes[0]?.offset, table.writes[0]?.bytes.readInt32LE(0), table.writes[0]?.bytes.readInt32LE(4)], [0x3110, 66_042, 271]);
    // A profile for a simulator with a link of its own is not for this one: the usual way again.
    link.useProfile(STOCK_MSFS);
    link.setHeadingBug(90);
    await until(() => table.writes.length === 2, 'the bug to be set');
    assert.equal(table.writes[1]?.offset, 0x07cc);
    assert.equal(lines.filter((line) => line.includes('the heading bug is set')).length, 3, 'once for each way');
    assert.equal(link.bugFault, null);
  });
});

test('the pilot turns the bug or the mode off: the unit hears with the next answer, and not a second later', async () => {
  await withLink(async ({ link, seen, model }) => {
    await link.connect();
    await until(() => seen.slow.length > 0, 'the first word of the autopilot');
    const count = seen.slow.length;
    model.setHeadingBug(200);
    await until(() => seen.slow.at(-1)?.autopilot.headingBugMag === 200, 'the pilot\u2019s hand', 1000);
    model.headingMode = false;
    await until(() => seen.slow.at(-1)?.autopilot.headingMode === false, 'the mode', 1000);
    assert.equal(seen.slow.length, count + 2, 'and is told of nothing else in between');
  }, { slowEveryMs: 60_000 });
});

test('while the simulator does not answer the bug is not set, and nothing of it is kept for later', async () => {
  await withLink(async ({ fake, link }) => {
    await link.connect();
    await until(() => link.status.state === 'live', 'a flight');
    fake.fault = 'no-fsuipc';
    await until(() => link.status.state === 'stale', 'it to be gone');
    link.setHeadingBug(123);
    fake.fault = null;
    await until(() => link.status.state === 'live', 'it to be back');
    await pause(60);
    assert.deepEqual([fake.table.writes.length, fake.questions.filter((question) => question.startsWith('write')).length], [0, 0]);
    link.setHeadingBug(124);
    await until(() => fake.table.writes.length === 1, 'the next one to be set');
  });
});

test('with nothing said otherwise: twenty samples a second, and a simulator that is silent is missed after three', async () => {
  const fake = new FakeBridge();
  await fake.listen();
  const model = demoModel();
  const timer = setInterval(() => {
    model.step(0.02);
    fake.table.model(model.sample(), model);
  }, 20);
  const link = new FsuipcLink({ host: '127.0.0.1', port: fake.port });
  const seen = watch(link);
  try {
    assert.equal(link.capabilities.ownshipRateHz, 20);
    await link.connect();
    await until(() => seen.samples.length > 0, 'the first sample');
    const [from, count] = [performance.now(), seen.samples.length];
    await pause(1000);
    const rate = ((seen.samples.length - count) * 1000) / (performance.now() - from);
    assert.ok(rate > 8 && rate < 23, `${rate.toFixed(1)} a second`);
    fake.delayMs = 60_000;
    const silent = performance.now();
    await until(() => link.status.state === 'stale', 'the silence', 15_000);
    assert.ok(performance.now() - silent > 2800 && performance.now() - silent < 9000, `after ${Math.round(performance.now() - silent)} ms`);
  } finally {
    clearInterval(timer);
    await link.disconnect();
    await fake.close();
  }
  // To compile the bridge is work for the simulator PC. Where that fails it is not done over and over.
  let tries = 0;
  const local = new FsuipcLink({ platform: 'win32', source: 'x.cs', bridge: () => Promise.reject(new WireUnreachable(`it ended with code ${++tries}`, START_FAILED)) });
  try {
    await local.connect();
    await pause(1500);
    assert.equal(tries, 1);
  } finally {
    await local.disconnect();
  }
});

test('a bridge that does not set the bug in this way: the steering panel says so, and another profile is another try', async () => {
  await withLink(async ({ fake, link, lines }) => {
    await link.connect();
    await until(() => link.status.state === 'live', 'a flight');
    fake.fault = 'not-allowed';
    link.setHeadingBug(10);
    await until(() => link.bugFault !== null, 'the refusal');
    fake.fault = null;
    assert.deepEqual([link.bugFault, link.capabilities.headingBug], ['the bridge does not set the heading bug in this way', 'none']);
    assert.ok(lines.some((line) => line.includes('the heading bug was not set: the bridge does not set this')));
    link.useProfile({ ...STOCK_FSUIPC, id: 'file:x.json', name: 'X' });
    assert.deepEqual([link.bugFault, link.capabilities.headingBug], [null, 'whole-degrees']);
  });
});

test('an aircraft that leaves the simulator\'s own bug and autopilot where they are: nothing is said of them', async () => {
  const blind: FsuipcProfile = { ...STOCK_FSUIPC, id: 'file:own.json', name: 'Own panel', file: 'own.json', bug: { ...STOCK_FSUIPC.bug, set: { control: 66_042 }, read: null, engaged: null, headingMode: null } };
  await withLink(async ({ fake, link, seen }) => {
    link.useProfile(blind);
    await link.connect();
    await until(() => seen.slow.length > 0, 'the slow state');
    assert.deepEqual(seen.slow.at(-1)?.autopilot, { engaged: null, headingMode: null, headingBugMag: null, bankLimitDeg: null });
    assert.equal(link.capabilities.headingBugShown, false);
    link.setHeadingBug(45);
    await until(() => fake.table.writes.length === 1, 'the control');
    assert.deepEqual([fake.table.writes[0]?.bytes.readInt32LE(0), fake.table.writes[0]?.bytes.readInt32LE(4)], [66_042, 45]);
    // Picked up in flight, the unit is told at once.
    const count = seen.slow.length;
    link.useProfile(STOCK_FSUIPC);
    assert.equal(seen.slow.length, count + 1);
    assert.equal(seen.slow.at(-1)?.autopilot.engaged, true);
  });
});

test('the clock goes on evenly between the simulator\'s seconds, never back and never ahead of it, and stands in a pause', async () => {
  await withLink(async ({ fake, link, seen, model, fly }) => {
    fly(false);
    const start = Date.UTC(2026, 11, 31, 12, 0, 0);
    const began = performance.now();
    let paused = false;
    let stood = 0;
    // The simulator's clock runs three times as fast as this one, and its seconds alone are told.
    const tell = (): void => {
      if (paused) stood += 10;
      const sample = { ...demoSample(), lat: 34 + (performance.now() - began) / 1e7, simTime: null, paused };
      fake.table.aircraft(sample);
      fake.table.time(start + Math.floor(((performance.now() - began - stood) * 3) / 1000) * 1000, 3);
    };
    tell();
    const timer = setInterval(tell, 10);
    await link.connect();
    await until(() => seen.samples.length > 60, 'a second or two');
    const times = seen.samples.map(({ simTime }) => simTime ?? 0);
    assert.ok(times.every((time, index) => index === 0 || time >= (times[index - 1] ?? 0)), 'never back');
    assert.ok(new Set(times).size > 40, `${new Set(times).size} times in ${times.length} samples`);
    const real = (performance.now() - began) * 3;
    assert.ok(Math.abs((times.at(-1) ?? 0) - start - real) < 1100, 'as far as the simulator\u2019s own');
    paused = true;
    await until(() => seen.samples.at(-1)?.paused === true, 'the pause');
    const stands = seen.samples.at(-1)?.simTime;
    await pause(150);
    assert.equal(seen.samples.at(-1)?.simTime, stands);
    clearInterval(timer);
    void model;
  });
});

test('a simulator that runs slower than it says: the clock waits at the end of its second for the next', async () => {
  await withLink(async ({ fake, link, seen, fly }) => {
    fly(false);
    const start = Date.UTC(2026, 11, 31, 12, 0, 0);
    // Eight times as fast, it says. Its seconds come only twice a second.
    let second = 0;
    const tell = (): void => {
      fake.table.aircraft({ ...demoSample(), lat: 34 + performance.now() / 1e7, simTime: null });
      fake.table.time(start + second * 1000, 8);
    };
    tell();
    const timer = setInterval(tell, 10);
    const seconds = setInterval(() => (second += 1), 500);
    const ahead: number[] = [];
    link.onOwnship(({ simTime }) => ahead.push((simTime ?? 0) - start - second * 1000));
    try {
      await link.connect();
      await until(() => second >= 4, 'two seconds');
      const times = seen.samples.map(({ simTime }) => simTime ?? 0);
      assert.ok(times.every((time, index) => index === 0 || time >= (times[index - 1] ?? 0)), 'never back');
      assert.ok(ahead.length > 20 && ahead.every((ms) => ms <= 999), `never past the second: ${Math.max(...ahead)}`);
    } finally {
      clearInterval(timer);
      clearInterval(seconds);
    }
  });
});

test('an aircraft that has a speed and does not move is in a pause, whatever the flag says; one that stands on the ground is not', async () => {
  await withLink(async ({ fake, link, seen, model, fly }) => {
    await link.connect();
    await until(() => seen.samples.length > 5, 'a flight');
    assert.equal(seen.samples.some(({ paused }) => paused), false);
    fly(false);
    await until(() => seen.samples.at(-1)?.paused === true, 'the standstill to be seen', 2500);
    fly(true);
    await until(() => seen.samples.at(-1)?.paused === false, 'it to go on');
    fly(false);
    fake.table.aircraft({ ...model.sample(), groundSpeedKt: 0, onGround: true });
    for (const [what, groundSpeedKt] of [['stands', 0], ['creeps, by less than its position is told in', 3]] as const) {
      fake.table.aircraft({ ...model.sample(), groundSpeedKt, onGround: true });
      const from = performance.now();
      await until(() => performance.now() - from > 1500, 'a second and a half', 4000);
      assert.equal(seen.samples.at(-1)?.paused, false, what);
    }
  });
});

test('the user\'s own aircraft among the others is left out, and an empty sky is said to be one', async () => {
  await withLink(async ({ fake, link, seen, model, fly }) => {
    fly(false);
    const own = model.sample();
    fake.table.others([{ id: 1, lat: own.lat, lon: own.lon, altitudeFt: own.altitudeFt + 10, onGround: false }, { id: 2, lat: own.lat, lon: own.lon, altitudeFt: own.altitudeFt + 900, onGround: false }]);
    await link.connect();
    await until(() => seen.others.length > 0, 'the others');
    assert.deepEqual(seen.others.at(-1)?.map(({ id }) => id), [2]);
    fake.table.others([]);
    await until(() => seen.others.at(-1)?.length === 0, 'an empty sky');
  });
});

test('the bridge is not there, comes, goes and comes back; and something else at its address is told from it', async () => {
  await withLink(async ({ fake, link, lines }) => {
    const { port } = fake;
    await fake.close();
    await link.connect();
    await until(() => link.status.detail === `the bridge to FSUIPC is not answering at 127.0.0.1:${port}`, 'nobody there');
    const next = new FakeBridge();
    next.table.model(demoSample(), demoModel());
    await next.listen(port);
    try {
      await until(() => link.status.state === 'live', 'the bridge');
      next.hangUp();
      await until(() => link.status.state === 'stale' && link.status.detail === 'the bridge to FSUIPC was closed', 'its end');
      await until(() => link.status.state === 'live', 'the way back');
      // A program that Windows ends does not say goodbye: the connection is reset.
      next.reset();
      await until(() => link.status.state === 'stale' && link.status.detail === 'the bridge to FSUIPC was closed', 'its sudden end');
      await until(() => link.status.state === 'live', 'the way back again');
      next.greeting = 'SSH-2.0-OpenSSH_9.9';
      next.hangUp();
      await until(() => link.status.detail === `what answers at 127.0.0.1:${port} is not the bridge to FSUIPC`, 'somebody else');
      await pause(200);
      assert.equal(lines.filter((line) => line.includes('SSH-2.0')).length, 1, 'said once, however often it is tried');
    } finally {
      await next.close();
    }
  });
  const link = new FsuipcLink({ host: 'sim-pc', lookup: () => Promise.reject(Object.assign(new Error('x'), { code: 'ENOTFOUND' })), retryMs: 20 });
  try {
    await link.connect();
    await until(() => link.status.detail === 'cannot find sim-pc on the network', 'the name');
  } finally {
    await link.disconnect();
  }
});

test('a network that goes without a word is noticed after three seconds, and the connection made anew when it is back', async () => {
  await withLink(async ({ fake, link }) => {
    await link.connect();
    await until(() => link.status.state === 'live', 'a flight');
    fake.delayMs = 60_000;
    await until(() => link.status.state === 'stale' && /^no answer from the simulator for \d+ s$/.test(link.status.detail), 'the silence');
    await until(() => link.status.detail === 'the connection to the bridge failed', 'the connection to be given up');
    fake.delayMs = 0;
    await until(() => link.status.state === 'live', 'the way back');
    assert.equal(fake.connections, 2);
  }, { answerTimeoutMs: 500 });
});

test('a bridge that Windows does not start is tried again after a while, not at once, and why is in the log', async () => {
  let tries = 0;
  const lines: string[] = [];
  const link = new FsuipcLink({
    platform: 'win32', source: 'C:\\bridge.cs', retryMs: 10, startAgainMs: 150, log: (line) => lines.push(line),
    bridge: async (target, options) => {
      tries += 1;
      assert.deepEqual([target, options?.source], [null, 'C:\\bridge.cs']);
      throw new WireUnreachable(`it ended with code 3: Cannot add type. ${'And so on. '.repeat(20)}`, START_FAILED);
    },
  });
  const seen = watch(link);
  try {
    await link.connect();
    await until(() => link.status.detail.startsWith('the bridge to FSUIPC could not be started: it ended with code 3: Cannot add type. And so on.'), 'the failure');
    assert.deepEqual([link.status.detail.length, link.status.detail.at(-1), link.status.near], [160, '\u2026', true], 'the beginning of it is on the page, and all of it in the log');
    assert.equal(seen.statuses[0]?.detail, 'starting the bridge to FSUIPC');
    await pause(80);
    assert.equal(tries, 1);
    await until(() => tries === 3, 'two more tries');
    assert.equal(lines.filter((line) => line.endsWith(`Cannot add type. ${'And so on. '.repeat(20)}`)).length, 1);
  } finally {
    await link.disconnect();
  }
  await pause(200);
  assert.equal(tries, 3);
});

test('switched off, nothing more is asked or delivered; and a listener may do it in the middle of anything', async () => {
  await withLink(async ({ fake, link, seen }) => {
    await link.connect();
    await until(() => link.status.state === 'live', 'a flight');
    await link.disconnect();
    const samples = seen.samples.length;
    // A question can still have been on its way when the connection was let go.
    await until(() => fake.open === 0, 'the connection to be let go');
    const asked = fake.questions.length;
    await pause(100);
    assert.deepEqual([fake.questions.length, seen.samples.length, link.status.state], [asked, samples, 'disconnected']);
    link.setHeadingBug(5);
    // Off at the first sample, and off and on again as soon as it is live.
    let times = 0;
    const off = link.onOwnship(() => {
      times += 1;
      void link.disconnect();
    });
    await link.connect();
    await until(() => times === 1, 'the first sample');
    await pause(80);
    assert.deepEqual([times, link.status.state], [1, 'disconnected']);
    off();
    let again = 0;
    const unsubscribe = link.onStatus(({ state }) => {
      if (state !== 'live' || again++ > 0) return;
      void link.disconnect();
      void link.connect();
    });
    await link.connect();
    await until(() => again > 1 && link.status.state === 'live', 'it to be live again');
    unsubscribe();
    assert.equal(fake.open, 1, 'with one connection');
  });
});

test('found by itself, Prepar3D is reached through FSUIPC, and MSFS is left to its own link', async () => {
  await withLink(async ({ fake, link: patient, lines }) => {
    void patient;
    const msfs = new HandLink({ kind: 'msfs', label: 'MSFS' });
    const fsuipc = new FsuipcLink({ host: '127.0.0.1', port: fake.port, leaveMsfs: () => true, lookEveryMs: 20, rateHz: 50, log: (line) => lines.push(line) });
    fake.table.about(0x7510_0000, 14, 121);
    const auto = new AutoLink({ candidates: [msfs, fsuipc] });
    try {
      await auto.connect();
      await until(() => fsuipc.status.detail === 'FSUIPC is connected to MSFS, which has a connection of its own here', 'MSFS to be seen');
      await pause(60);
      assert.deepEqual([auto.inUse?.label, auto.status.detail], [undefined, 'looking for a simulator']);
      fake.table.about(0x6101_0000, 12, 53);
      await until(() => auto.inUse === fsuipc, 'Prepar3D to be used');
      assert.deepEqual([auto.kind, auto.label, auto.status.simulator, auto.capabilities.headingBug], ['fsuipc', 'FSUIPC', 'Prepar3D v5.3, FSUIPC 6.1.1', 'whole-degrees']);
    } finally {
      await auto.disconnect();
    }
  });
});

test('without the package that the link to MSFS needs, MSFS is reached through FSUIPC as well', async () => {
  await withLink(async ({ fake, link: patient }) => {
    void patient;
    const msfs = new MsfsLink({ platform: 'win32', load: () => Promise.reject(Object.assign(new Error('not here'), { code: 'ERR_MODULE_NOT_FOUND' })) });
    const fsuipc = new FsuipcLink({ host: '127.0.0.1', port: fake.port, leaveMsfs: () => msfs.canWork, lookEveryMs: 20, rateHz: 50 });
    fake.table.about(0x7510_0000, 14, 121);
    const auto = new AutoLink({ candidates: [msfs, fsuipc] });
    assert.equal(msfs.canWork, true, 'as long as nothing else is known');
    try {
      await auto.connect();
      await until(() => auto.inUse === fsuipc, 'MSFS to be used');
      assert.deepEqual([msfs.canWork, auto.status.simulator], [false, 'MSFS 2024, FSUIPC 7.5.10']);
    } finally {
      await auto.disconnect();
    }
  });
});

test('the search says what a simulator that was found is waiting for, and why one cannot be used', async () => {
  await withLink(async ({ fake, link: patient, fly }) => {
    void patient;
    fly(false);
    fake.table.bytes.fill(0, 0x0560, 0x0578);
    fake.fault = 'no-fsuipc';
    const xplane = new HandLink({ label: 'X-PLANE UDP' });
    const fsuipc = new FsuipcLink({ host: '127.0.0.1', port: fake.port, lookEveryMs: 10 });
    const auto = new AutoLink({ candidates: [xplane, fsuipc] });
    try {
      await auto.connect();
      await until(() => fsuipc.status.detail.startsWith('FSUIPC is not running'), 'no FSUIPC');
      assert.equal(auto.status.detail, 'looking for a simulator', 'a simulator that is not there is nothing to tell');
      fake.fault = 'refused';
      await until(() => auto.status.detail === 'looking for a simulator; FSUIPC: the simulator runs as administrator and the bridge does not: start both in the same way', 'the reason');
      fake.fault = null;
      await until(() => auto.status.detail === 'looking for a simulator; FSUIPC: Prepar3D v4.5 is running, but no flight is loaded yet', 'the menu');
      assert.deepEqual([auto.status.state, auto.inUse?.label], ['connecting', undefined]);
      fake.fault = 'no-fsuipc';
      await until(() => auto.status.detail === 'looking for a simulator', 'it to be gone');
    } finally {
      await auto.disconnect();
    }
  });
});
