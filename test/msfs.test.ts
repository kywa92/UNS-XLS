/**
 * The MSFS link against a stand-in for the node-simconnect package and for
 * the link's own connection to the simulator (test/support/fake-simconnect.ts).
 * No network is touched here.
 *
 * What is pinned down: which variables are asked for and in what units, that
 * the data is read back in the order it was asked for, the contract's units
 * and signs, that nothing is ever written, that the package is never given
 * the simulator's address, and how the link behaves when MSFS or the package
 * is not there, has no flight loaded, refuses a variable, closes, goes quiet,
 * or turns out not to be MSFS.
 *
 * The same link through the real package is test/msfs-package.test.ts. A real
 * MSFS has not been met.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { LinkStatus, OwnshipSample, SimLink, SlowState } from '../src/core/sim/types.ts';
import { MsfsLink } from '../src/host/simlink/msfs.ts';
import { aircraftType, transponderCode } from '../src/host/simlink/msfs-values.ts';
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

/** A link to MSFS on another computer, with short timings. */
function linkTo(msfs: FakeSimConnect, extra: ConstructorParameters<typeof MsfsLink>[0] = {}): MsfsLink {
  // The once-a-second data is taken as often as it comes: these tests send it several times in a moment.
  return new MsfsLink({ host: '192.168.1.30', port: 5111, load: async () => msfs.api, wire: msfs.wire, rateHz: 100, slowEveryMs: 0, staleAfterMs: 150, retryMs: 40, openTimeoutMs: 120, ...extra });
}

/** Wait for the connection to be opened and set up. */
async function opened(msfs: FakeSimConnect, count: number = 1): Promise<void> {
  await until(() => msfs.handles.length >= count && msfs.handle.requests.length === 4, 'the connection to be set up');
}

function near(actual: number | null | undefined, expected: number, tolerance: number, what: string): void {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= tolerance, `${what}: ${actual} should be within ${tolerance} of ${expected}`);
}

// ------------------------------------------------------ when it cannot start

test('without the package the link says so and does not keep trying', async () => {
  const missing = Object.assign(new Error("Cannot find package 'node-simconnect'"), { code: 'ERR_MODULE_NOT_FOUND' });
  let attempts = 0;
  const link = new MsfsLink({
    host: '192.168.1.30',
    port: 5111,
    retryMs: 20,
    load: async () => {
      attempts += 1;
      throw missing;
    },
  });
  await link.connect();
  await until(() => link.status.state === 'disconnected', 'the link to give up');
  assert.deepEqual(link.status, { state: 'disconnected', detail: 'node-simconnect is not installed', simulator: null, address: '192.168.1.30:5111' });
  await pause(100);
  assert.equal(attempts, 1, 'waiting does not install a package');
  await link.disconnect();
});

test('the real package, as this project stands', async (t) => {
  let installed = true;
  try {
    import.meta.resolve('node-simconnect');
  } catch {
    installed = false;
  }
  if (installed) return t.skip('node-simconnect is installed here, so the test for its absence does not apply; test/msfs-package.test.ts runs the link through it');
  const link = new MsfsLink({ host: '192.168.1.30', port: 5111 });
  await link.connect();
  await until(() => link.status.state === 'disconnected', 'the link to find that the package is missing');
  assert.equal(link.status.detail, 'node-simconnect is not installed');
});

test('MSFS on this computer needs Windows; on another computer it needs an address and a port', async () => {
  const msfs = new FakeSimConnect();
  const onMac = new MsfsLink({ load: async () => msfs.api, platform: 'darwin' });
  await onMac.connect();
  assert.deepEqual(onMac.status, { state: 'disconnected', detail: 'MSFS runs on Windows: give the address and port of the simulator PC', simulator: null, address: null });

  const noPort = new MsfsLink({ load: async () => msfs.api, host: '192.168.1.30', platform: 'darwin' });
  await noPort.connect();
  assert.deepEqual(noPort.status, { state: 'disconnected', detail: 'MSFS on another computer needs the port from its SimConnect.xml', simulator: null, address: '192.168.1.30' });
  assert.equal(msfs.opens.length, 0, 'nothing was tried');
  assert.equal(msfs.wireTargets.length, 0, 'and no connection was made');

  // On Windows with no address the link looks for the simulator on this computer (msfs-wire.ts: its pipe, or the
  // port in the registry). The package is not left to look for it: it would read SimConnect.cfg files on the way.
  const local = new MsfsLink({ load: async () => msfs.api, wire: msfs.wire, platform: 'win32', rateHz: 100 });
  await local.connect();
  await opened(msfs);
  assert.deepEqual(msfs.wireTargets, [null], 'null is "on this computer"');
  assert.deepEqual(msfs.opens[0]?.options, { host: '127.0.0.1', port: msfs.wires[0]?.port }, 'the package is told where to connect, every time');
  assert.equal(local.status.detail, 'connected to MSFS; waiting for the aircraft');
  await local.disconnect();
});

test('the link makes its own connection to the simulator, and the package is never given the simulator\'s address', async () => {
  const msfs = new FakeSimConnect();
  const lines: string[] = [];
  const link = linkTo(msfs, { log: (line) => lines.push(line) });
  try {
    await link.connect();
    await opened(msfs);
    assert.deepEqual(msfs.wireTargets, [{ host: '192.168.1.30', port: 5111 }], 'the link connects to the simulator');
    const wire = msfs.wires[0];
    assert.ok(wire);
    assert.deepEqual(msfs.opens, [{ name: 'UNS-XLS', protocol: 5, options: { host: '127.0.0.1', port: wire.port } }], 'the package connects to this computer');
    assert.equal(link.status.address, '192.168.1.30:5111', 'what the user sees is where the simulator is');
    assert.ok(lines.includes('MSFS SIMCONNECT: the simulator was reached through 192.168.1.30:5111'), lines.join('\n'));
    assert.equal(wire.closed, false);
    await link.disconnect();
    assert.equal(wire.closed, true, 'and it is closed with the link');
  } finally {
    await link.disconnect();
  }
});

// ---------------------------------------------------------------- the data

test('the link asks for its variables by name and unit, and changes nothing in the simulator unless it is told to set the heading bug', async () => {
  const msfs = new FakeSimConnect();
  const link = linkTo(msfs);
  try {
    await link.connect();
    await opened(msfs);
    assert.equal(msfs.opens.length, 1);
    assert.equal(msfs.opens[0]?.name, 'UNS-XLS', 'the name MSFS shows for this program');
    assert.equal(msfs.opens[0]?.protocol, 5, 'the protocol of MSFS 2020, which MSFS 2024 takes as well');
    const handle = msfs.handle;

    const asked = (id: number): string[] => (handle.definitions.get(id) ?? []).map((datum) => `${datum.name} [${datum.units ?? 'string'}]`);
    assert.deepEqual(asked(1), [
      'PLANE LATITUDE [degrees]', 'PLANE LONGITUDE [degrees]', 'PLANE ALTITUDE [feet]', 'PLANE ALT ABOVE GROUND [feet]',
      'PLANE HEADING DEGREES TRUE [degrees]', 'PLANE HEADING DEGREES MAGNETIC [degrees]',
      'VELOCITY WORLD X [feet per second]', 'VELOCITY WORLD Z [feet per second]', 'GROUND VELOCITY [knots]',
      'AIRSPEED TRUE [knots]', 'AIRSPEED INDICATED [knots]', 'AIRSPEED MACH [mach]', 'VERTICAL SPEED [feet per minute]',
      'PLANE BANK DEGREES [degrees]', 'PLANE PITCH DEGREES [degrees]', 'AMBIENT WIND DIRECTION [degrees]', 'AMBIENT WIND VELOCITY [knots]',
      'SIM ON GROUND [bool]',
    ]);
    assert.deepEqual(asked(2), [
      'COM ACTIVE FREQUENCY:1 [MHz]', 'COM ACTIVE FREQUENCY:2 [MHz]', 'NAV ACTIVE FREQUENCY:1 [MHz]', 'NAV ACTIVE FREQUENCY:2 [MHz]',
      'ADF ACTIVE FREQUENCY:1 [KHz]', 'TRANSPONDER CODE:1 [Bco16]', 'AUTOPILOT MAX BANK [degrees]', 'TITLE [string]', 'ATC MODEL [string]',
    ]);
    assert.deepEqual(asked(3), ['ZULU TIME [seconds]', 'ZULU DAY OF MONTH [number]', 'ZULU MONTH OF YEAR [number]', 'ZULU YEAR [number]', 'SIMULATION RATE [number]']);
    // The heading bug and the autopilot, by the names MSFS itself has for them: a definition of its own, which an aircraft's profile can fill otherwise.
    assert.deepEqual(asked(10), ['AUTOPILOT MASTER [bool]', 'AUTOPILOT HEADING LOCK [bool]', 'AUTOPILOT HEADING LOCK DIR [degrees]']);
    // The strings are asked for at their own lengths, not as numbers.
    assert.deepEqual((handle.definitions.get(2) ?? []).slice(-2).map((datum) => datum.type), [9, 6]);

    // For the user's aircraft: the first definition every frame, the others every second.
    assert.deepEqual(handle.requests, [
      { requestId: 1, definitionId: 1, objectId: 0, period: 2 },
      { requestId: 2, definitionId: 2, objectId: 0, period: 4 },
      { requestId: 3, definitionId: 3, objectId: 0, period: 4 },
      { requestId: 10, definitionId: 10, objectId: 0, period: 4 },
    ]);
    assert.deepEqual(handle.systemEvents, [{ id: 1, name: 'Pause' }]);
    // The event that sets the heading bug has a number, so that it can be sent. Giving it one changes nothing.
    assert.deepEqual([...handle.events], [[10, 'HEADING_BUG_SET']]);
    assert.deepEqual(msfs.wires[0]?.allowed.at(-1), { events: ['HEADING_BUG_SET'], variables: [] }, 'and the link\u2019s own connection is told that this event, and nothing else, may be sent');

    // Fly for a bit, then look at everything that was called.
    for (let i = 0; i < 5; i++) {
      msfs.second();
      msfs.frame();
      await pause(15);
    }
    await link.disconnect();
    assert.deepEqual([...new Set(handle.calls)].sort(), ['addToDataDefinition', 'close', 'mapClientEventToSimEvent', 'requestDataOnSimObject', 'subscribeToSystemEvent']);
    assert.deepEqual(handle.writes, [], 'a link that is not told to set the heading bug changes nothing in the simulator');
    assert.deepEqual(msfs.eventsReceived, []);
  } finally {
    await link.disconnect();
  }
});

test('the aircraft is delivered in the contract\'s units and signs', async () => {
  const msfs = new FakeSimConnect();
  const link = linkTo(msfs);
  const seen = collect(link);
  try {
    await link.connect();
    await opened(msfs);
    msfs.second();
    msfs.frame();
    assert.equal(seen.samples.length, 1);
    assert.deepEqual(link.status, { state: 'live', detail: '', simulator: 'MSFS 2024 1.9.37', address: '192.168.1.30:5111' });

    const sample = seen.samples[0];
    assert.ok(sample);
    assert.equal(sample.lat, 33 + 56.5 / 60);
    assert.equal(sample.lon, -(117 + 12.3 / 60));
    assert.equal(sample.altitudeFt, 8500);
    assert.equal(sample.heightFt, 7500);
    assert.equal(sample.headingTrue, 90);
    assert.equal(sample.headingMag, 78);
    near(sample.trackTrue, 97.59, 0.01, 'track, from the velocity over the ground: east 150, south 20');
    near(sample.groundSpeedKt, 151.327, 1e-9, 'ground speed');
    assert.equal(sample.tasKt, 150);
    assert.equal(sample.iasKt, 132);
    assert.equal(sample.mach, 0.234);
    assert.equal(sample.verticalSpeedFpm, 500);
    assert.equal(sample.bankDeg, -1.5, 'MSFS counts left bank as positive; the contract counts right');
    assert.equal(sample.pitchDeg, 2.5, 'and nose down as positive; the contract counts nose up');
    assert.equal(sample.windFromTrue, 0);
    assert.equal(sample.windKt, 20);
    assert.equal(sample.onGround, false);
    assert.equal(sample.paused, false);
    // MSFS gives the whole date, year included, once a second. The link runs it on from there, by what has gone by on this computer.
    const past = (sample.simTime ?? 0) - Date.UTC(2027, 1, 14, 20, 15, 30);
    assert.ok(past >= 0 && past < 1000, `${past} ms past the time that MSFS gave`);

    assert.deepEqual(seen.slow, [{
      autopilot: { engaged: true, headingMode: true, headingBugMag: 77, bankLimitDeg: 25 },
      radios: { comMhz: [121.5, 132.555], navMhz: [116.9, 114.5], adfKhz: 610, transponderCode: 1200 },
      aircraft: { title: 'Cessna Skyhawk G1000 Asobo', type: 'C172' },
    }], 'the slow state goes out with the first sample');
    msfs.values['AUTOPILOT HEADING LOCK DIR'] = 123;
    msfs.second();
    assert.equal(seen.slow.at(-1)?.autopilot.headingBugMag, 123);
  } finally {
    await link.disconnect();
  }
});

test('once for each connection the link writes to the log what MSFS sent, as it came', async () => {
  // Nothing here has met a real MSFS. After the first session with one, these lines are what is read:
  // above all the signs of bank and pitch and the transponder code, which the link has to interpret.
  const msfs = new FakeSimConnect();
  msfs.values['TITLE'] = 'Cessna\n\u001b[31mSkyhawk';
  const lines: string[] = [];
  const link = linkTo(msfs, { log: (line) => lines.push(line) });
  const about = (what: string): string[] => lines.filter((line) => line.includes(what));
  try {
    await link.connect();
    await opened(msfs);
    msfs.second();
    assert.equal(about('as they came').length, 0, 'nothing before there is an aircraft');
    msfs.frame();
    msfs.second();
    msfs.frame();
    msfs.second();

    assert.equal(about('as they came').length, 4, 'one line for each of the four requests');
    const frame = about('values read every frame')[0] ?? '';
    assert.match(frame, /^MSFS SIMCONNECT: values read every frame, as they came: lat=33\.9416667 lon=-117\.205 altitude=8500 /);
    assert.match(frame, / bank=1\.5 pitch=-2\.5 /, 'as MSFS sent them, before the signs are turned');
    const second = about('values read every second')[0] ?? '';
    assert.match(second, / transponder=4608 /, 'the number MSFS sent for code 1200');
    assert.match(about('for the heading bug and the autopilot')[0] ?? '', /as they came: apMaster=1 headingLock=1 headingBug=77$/);
    assert.match(second, / title="Cessna\\n\\u001b\[31mSkyhawk" /, 'text from the simulator is quoted, so that it cannot draw on the terminal');
    assert.match(second, / model="TT:ATCCOM\.AC_MODEL C172\.0\.text"$/);
    assert.match(about('for the date and time')[0] ?? '', / zuluSeconds=72930 zuluDay=14 zuluMonth=2 zuluYear=2027 rate=1$/);

    // Lost and found again: nothing is said twice.
    msfs.handle.emit('quit');
    await until(() => msfs.handles.length === 2 && msfs.handle.requests.length === 4, 'the link to connect again');
    msfs.second();
    msfs.frame();
    msfs.second();
    assert.equal(link.status.state, 'live');
    assert.equal(about('as they came').length, 4);
  } finally {
    await link.disconnect();
  }
});

test('every frame arrives, but only as many samples as the unit needs go out', async () => {
  const msfs = new FakeSimConnect();
  const link = linkTo(msfs, { rateHz: 20 });
  const seen = collect(link);
  try {
    await link.connect();
    await opened(msfs);
    msfs.second();
    // A simulator at 250 frames a second for 400 ms.
    const started = performance.now();
    let frames = 0;
    while (performance.now() - started < 400) {
      // As many as are due by now: a computer whose timers are coarse, or that is busy, sends several in a row.
      for (; frames < (performance.now() - started) / 4; frames++) msfs.frame();
      await pause(4);
    }
    assert.ok(frames > 80, `${frames} frames were sent`);
    assert.ok(seen.samples.length >= 6 && seen.samples.length <= 10, `${seen.samples.length} samples from ${frames} frames in 0.4 s at 20 a second`);
  } finally {
    await link.disconnect();
  }
});

test('a variable MSFS does not know is left out, and the rest stays lined up', async () => {
  const msfs = new FakeSimConnect();
  msfs.unknown = new Set(['PLANE ALT ABOVE GROUND', 'AIRSPEED MACH', 'COM ACTIVE FREQUENCY:2', 'ZULU YEAR']);
  const lines: string[] = [];
  const link = linkTo(msfs, { log: (line) => lines.push(line) });
  const seen = collect(link);
  try {
    await link.connect();
    await opened(msfs);
    await pause(10); // the exceptions arrive before any data
    msfs.second();
    msfs.frame();
    const sample = seen.samples[0];
    assert.ok(sample);
    assert.equal(sample.heightFt, null);
    assert.equal(sample.mach, null);
    // What comes after the missing ones in the data is still read as itself.
    assert.equal(sample.headingTrue, 90);
    assert.equal(sample.headingMag, 78);
    assert.equal(sample.verticalSpeedFpm, 500);
    assert.equal(sample.windKt, 20);
    assert.equal(sample.onGround, false);
    assert.equal(sample.simTime, null, 'no year, no date: the unit keeps its own clock');
    assert.deepEqual(seen.slow[0]?.radios, { comMhz: [121.5, null], navMhz: [116.9, 114.5], adfKhz: 610, transponderCode: 1200 });
    assert.equal(seen.slow[0]?.aircraft.title, 'Cessna Skyhawk G1000 Asobo');
    for (const name of msfs.unknown) assert.ok(lines.some((line) => line.includes(`"${name}"`)), `the log names ${name}`);
  } finally {
    await link.disconnect();
  }
});

test('the bank limit of the simulator\'s own autopilot: to a tenth of a degree, and nothing where it can be none', async () => {
  const msfs = new FakeSimConnect();
  const link = linkTo(msfs, { slowEveryMs: 0 });
  const seen = collect(link);
  try {
    await link.connect();
    await opened(msfs);
    msfs.second();
    msfs.frame();
    assert.equal(seen.slow.at(-1)?.autopilot.bankLimitDeg, 25);
    for (const [given, understood] of [[15, 15], [22.9183, 22.9], [0, null], [-25, null], [1e9, null]] as const) {
      msfs.values['AUTOPILOT MAX BANK'] = given;
      msfs.second();
      assert.equal(seen.slow.at(-1)?.autopilot.bankLimitDeg, understood, `${given}`);
      assert.equal(seen.slow.at(-1)?.autopilot.headingBugMag, 77, 'the rest of what is said of the autopilot stands');
    }
  } finally {
    await link.disconnect();
  }
  // A simulator that does not know the variable: the link goes on without it, and what comes after it is still read as itself.
  const older = new FakeSimConnect();
  older.unknown = new Set(['AUTOPILOT MAX BANK']);
  const second = linkTo(older);
  const heard = collect(second);
  try {
    await second.connect();
    await opened(older);
    await pause(10);
    older.second();
    older.frame();
    assert.equal(heard.slow[0]?.autopilot.bankLimitDeg, null);
    assert.deepEqual(heard.slow[0]?.aircraft, { title: 'Cessna Skyhawk G1000 Asobo', type: 'C172' });
  } finally {
    await second.disconnect();
  }
});

test('at the simulator\'s menus there is no aircraft: the link waits for a flight', async () => {
  const msfs = new FakeSimConnect();
  msfs.values['PLANE LATITUDE'] = 0.0001;
  msfs.values['PLANE LONGITUDE'] = -0.0003;
  const link = linkTo(msfs);
  const seen = collect(link);
  try {
    await link.connect();
    await opened(msfs);
    msfs.frame();
    assert.equal(seen.samples.length, 0);
    assert.equal(link.status.state, 'connecting');
    assert.equal(link.status.detail, 'MSFS is running, but no flight is loaded yet');
    assert.equal(link.status.simulator, 'MSFS 2024 1.9.37');
    // The menus go on for a while: this is not silence, and not a reason to reconnect.
    for (let i = 0; i < 30; i++) {
      msfs.frame();
      await pause(10);
    }
    assert.equal(msfs.handles.length, 1);

    msfs.values['PLANE LATITUDE'] = 47.45;
    msfs.values['PLANE LONGITUDE'] = -122.31;
    await pause(15);
    msfs.frame();
    assert.equal(link.status.state, 'live');
    assert.equal(seen.samples.at(-1)?.lat, 47.45);
  } finally {
    await link.disconnect();
  }
});

test('a pause stops the simulated clock; time acceleration runs it fast', async () => {
  const msfs = new FakeSimConnect();
  const link = linkTo(msfs);
  const seen = collect(link);
  try {
    await link.connect();
    await opened(msfs);
    msfs.second();
    msfs.handle.emit('event', { clientEventId: 1, data: 1 });
    msfs.frame();
    await pause(60);
    msfs.frame();
    const [first, second] = seen.samples.slice(-2);
    assert.ok(first && second);
    assert.equal(second.paused, true);
    assert.equal(second.simTime, first.simTime, 'paused: the clock stands still between the once-a-second readings');

    msfs.handle.emit('event', { clientEventId: 1, data: 0 });
    msfs.handle.emit('event', { clientEventId: 99, data: 1 }); // some other event: not the pause
    msfs.values['SIMULATION RATE'] = 16;
    msfs.second();
    msfs.frame();
    await pause(100);
    msfs.frame();
    const [third, fourth] = seen.samples.slice(-2);
    assert.ok(third && fourth);
    assert.equal(fourth.paused, false);
    const ran = (fourth.simTime ?? 0) - (third.simTime ?? 0);
    assert.ok(ran > 1000 && ran < 3000, `a tenth of a second at 16 times the speed is about 1.6 s of flight; got ${ran} ms`);
  } finally {
    await link.disconnect();
  }
});

test('Found by review: a pause that begins or ends does not throw the clock back or on', async () => {
  const msfs = new FakeSimConnect();
  const link = linkTo(msfs);
  const seen = collect(link);
  const clock = (): number => {
    msfs.frame();
    return seen.samples.at(-1)?.simTime ?? 0;
  };
  try {
    await link.connect();
    await opened(msfs);
    // MSFS gives the time once a second. A good part of one goes by, and the simulator is paused before it is given again.
    msfs.second();
    const given = clock();
    await pause(120);
    const before = clock();
    assert.ok(before - given >= 100, 'the clock runs on between two readings');
    msfs.handle.emit('event', { clientEventId: 1, data: 1 });
    await pause(20);
    const paused = clock();
    assert.ok(paused >= before && paused - before < 100, `it stands where it was: ${paused - before} ms from there`);
    await pause(150);
    assert.equal(clock(), paused);
    msfs.handle.emit('event', { clientEventId: 1, data: 0 });
    await pause(50);
    const after = clock() - paused;
    assert.ok(after >= 40 && after < 140, `and goes on from there: ${after} ms`);
    // The next reading counts, whatever had run on.
    await pause(20);
    msfs.second();
    const read = clock() - given;
    assert.ok(Math.abs(read) < 20, `${read} ms from what MSFS gives`);
  } finally {
    await link.disconnect();
  }
});

// ------------------------------------------------- losing MSFS and finding it

test('MSFS is not running yet: the link says so, keeps trying, and connects when it starts', async () => {
  const msfs = new FakeSimConnect();
  msfs.running = false;
  const link = linkTo(msfs);
  const seen = collect(link);
  try {
    await link.connect();
    await until(() => msfs.opens.length >= 3, 'repeated attempts');
    assert.equal(link.status.state, 'connecting');
    assert.equal(link.status.detail, 'MSFS is not answering at 192.168.1.30:5111');
    msfs.running = true;
    await opened(msfs);
    msfs.frame();
    assert.equal(link.status.state, 'live');
    assert.deepEqual(seen.order(), ['connecting', 'live']);
  } finally {
    await link.disconnect();
  }
});

test('MSFS closes, the connection drops, or the data stops: lost each time, and found again', async () => {
  for (const [how, detail] of [
    ['quit', /^MSFS has closed$/],
    ['close', /^the connection to MSFS was closed$/],
    ['error', /^the connection to MSFS failed$/],
    ['silence', /^no data from MSFS for \d+ s$/],
  ] as const) {
    const msfs = new FakeSimConnect();
    const link = linkTo(msfs);
    const seen = collect(link);
    try {
      await link.connect();
      await opened(msfs);
      msfs.frame();
      assert.equal(link.status.state, 'live', how);
      const first = msfs.handle;

      msfs.running = false;
      if (how === 'quit') first.emit('quit');
      else if (how === 'close') first.emit('close');
      else if (how === 'error') first.emit('error', new Error('read ECONNRESET'));
      await until(() => link.status.state === 'stale', `the loss to be noticed (${how})`);
      assert.match(link.status.detail, detail);
      assert.equal(first.closed, true, 'the old connection is let go of');
      assert.equal(msfs.wires[0]?.closed, true, 'and so is the link\'s own connection to the simulator');

      // Frames still arriving on the old connection are not the simulator's present state.
      const before = seen.samples.length;
      first.closed = false;
      first.deliver(2);
      assert.equal(seen.samples.length, before);

      msfs.running = true;
      await opened(msfs, 2);
      msfs.frame();
      assert.equal(link.status.state, 'live');
      assert.deepEqual(seen.order(), ['connecting', 'live', 'stale', 'live'], how);
    } finally {
      await link.disconnect();
    }
  }
});

test('the simulator cannot be reached: the package is not called, and the link keeps trying', async () => {
  for (const [where, detail, target] of [
    ['another computer', 'MSFS is not answering at 192.168.1.30:5111', { host: '192.168.1.30', port: 5111 }],
    ['this computer', 'MSFS is not running on this computer', null],
  ] as const) {
    const msfs = new FakeSimConnect();
    msfs.reachable = false;
    const link = where === 'this computer' ? new MsfsLink({ load: async () => msfs.api, wire: msfs.wire, platform: 'win32', rateHz: 100, retryMs: 40 }) : linkTo(msfs);
    const seen = collect(link);
    try {
      await link.connect();
      await until(() => msfs.wireTargets.length >= 3, `repeated attempts (${where})`);
      assert.deepEqual(msfs.wireTargets[0], target);
      assert.equal(link.status.state, 'connecting');
      assert.equal(link.status.detail, detail);
      assert.equal(msfs.opens.length, 0, 'with nothing to connect it to, the package is left alone');
      msfs.reachable = true;
      await opened(msfs);
      msfs.frame();
      assert.equal(link.status.state, 'live');
      assert.deepEqual(seen.order(), ['connecting', 'live'], where);
    } finally {
      await link.disconnect();
    }
  }
});

test('why the simulator cannot be reached is said in words that fit, and an unusual reason goes to the log once', async () => {
  const cases: Array<[string, boolean, string, boolean]> = [
    // the system's word, on this computer?, what the link says, written to the log?
    ['ECONNREFUSED', false, 'MSFS is not answering at 192.168.1.30:5111', false],
    ['ETIMEDOUT', false, 'MSFS is not answering at 192.168.1.30:5111', false],
    ['ENOTFOUND', false, 'cannot find 192.168.1.30 on the network', false],
    ['EHOSTUNREACH', false, 'MSFS is not answering at 192.168.1.30:5111', true],
    ['ENOENT', true, 'MSFS is not running on this computer', false],
    ['ECONNREFUSED', true, 'MSFS is not running on this computer', false],
    ['EBUSY', true, 'MSFS is not answering on this computer', true],
  ];
  for (const [code, local, detail, logged] of cases) {
    const msfs = new FakeSimConnect();
    msfs.reachable = false;
    msfs.unreachableCode = code;
    const lines: string[] = [];
    const log = (line: string): void => void lines.push(line);
    const link = local ? new MsfsLink({ load: async () => msfs.api, wire: msfs.wire, platform: 'win32', retryMs: 30, log }) : linkTo(msfs, { retryMs: 30, log });
    try {
      await link.connect();
      await until(() => msfs.wireTargets.length >= 3, `repeated attempts (${code})`);
      assert.equal(link.status.detail, detail, code);
      assert.equal(lines.filter((line) => line.includes('could not be reached')).length, logged ? 1 : 0, `${code}: ${lines.join(' | ')}`);
      if (logged) assert.ok(lines.includes(`MSFS SIMCONNECT: the simulator could not be reached: connect ${code}`));
    } finally {
      await link.disconnect();
    }
  }
});

test('what answers is not MSFS: the link says so, writes why to the log, and looks again', async () => {
  const msfs = new FakeSimConnect();
  const lines: string[] = [];
  const link = linkTo(msfs, { log: (line) => lines.push(line) });
  const seen = collect(link);
  try {
    await link.connect();
    await opened(msfs);
    msfs.frame();
    assert.equal(link.status.state, 'live');
    const first = msfs.handle;

    // What the real wire reports when a packet arrives that SimConnect would never send.
    msfs.wires[0]?.end({ kind: 'not-simconnect', what: 'a packet that gives its length as 0 bytes' });
    assert.equal(link.status.state, 'stale');
    assert.equal(link.status.detail, 'what answers at 192.168.1.30:5111 is not MSFS');
    assert.equal(first.closed, true, 'the package\'s connection is let go of');
    assert.ok(lines.includes('MSFS SIMCONNECT: what answered at 192.168.1.30:5111 sent a packet that gives its length as 0 bytes; that is not SimConnect, and the connection was ended'), lines.join('\n'));
    // The package notices that its connection is gone a moment later. That is the same loss, not a second one.
    first.emit('close');
    first.emit('error', new Error('read ECONNRESET'));
    assert.equal(link.status.detail, 'what answers at 192.168.1.30:5111 is not MSFS');

    await opened(msfs, 2);
    assert.equal(msfs.wires.length, 2, 'one new attempt');
    msfs.frame();
    assert.equal(link.status.state, 'live');
    assert.deepEqual(seen.order(), ['connecting', 'live', 'stale', 'live']);

    // The other ways a wire ends by itself.
    msfs.wires[1]?.end({ kind: 'closed', goodbye: false });
    assert.equal(link.status.detail, 'the connection to MSFS was closed');
    await opened(msfs, 3);
    msfs.wires[2]?.end({ kind: 'failed', message: 'read ECONNRESET' });
    assert.equal(link.status.detail, 'the connection to MSFS failed');
    assert.ok(lines.includes('MSFS SIMCONNECT: SimConnect: read ECONNRESET'));
    await opened(msfs, 4);
    msfs.wires[3]?.end({ kind: 'refused', what: 'call 0x5, which this link does not make' });
    assert.equal(link.status.detail, 'the connection to MSFS failed');
    assert.ok(lines.includes('MSFS SIMCONNECT: stopped on its way to the simulator: call 0x5, which this link does not make'));
  } finally {
    await link.disconnect();
  }
});

test('the wire ends while the package is still opening: that attempt is over, whatever comes of it', async () => {
  const msfs = new FakeSimConnect();
  msfs.hanging = true;
  const link = linkTo(msfs, { openTimeoutMs: 2000, retryMs: 400 });
  try {
    await link.connect();
    await until(() => msfs.opens.length === 1, 'the package to be asked to open');
    msfs.wires[0]?.end({ kind: 'closed', goodbye: false });
    assert.equal(link.status.detail, 'the connection to MSFS was closed');
    // The opening comes good after all, before the next attempt has begun.
    const finish = msfs.hung[0];
    assert.ok(finish);
    const late = finish();
    await pause(20);
    assert.equal(late.closed, true, 'a connection on a wire that has ended is closed again');
    assert.equal(late.requests.length, 0, 'and never set up');
    assert.equal(link.status.detail, 'the connection to MSFS was closed', 'nothing else is said about it');
    assert.equal(msfs.wires.length, 1, 'and the next attempt comes when it is due, not before');
  } finally {
    await link.disconnect();
  }
});

test('a fault in the link itself is not thrown back into the package', async () => {
  const msfs = new FakeSimConnect();
  const lines: string[] = [];
  const link = linkTo(msfs, { log: (line) => lines.push(line) });
  try {
    await link.connect();
    await opened(msfs);
    msfs.frame();
    assert.equal(link.status.state, 'live');
    // The package calls the link from inside its own network code, where a throw would stop the whole program.
    assert.doesNotThrow(() => msfs.handle.emit('simObjectData', null));
    assert.equal(link.status.state, 'stale');
    assert.equal(link.status.detail, 'the connection to MSFS failed');
    assert.ok(lines.some((line) => line.startsWith('MSFS SIMCONNECT: a fault in the link itself: ')), lines.join('\n'));
    await opened(msfs, 2);
  } finally {
    await link.disconnect();
  }
});

test('an attempt that hangs is given up, and a connection that opens too late is closed again', async () => {
  const msfs = new FakeSimConnect();
  msfs.hanging = true;
  const link = linkTo(msfs);
  try {
    await link.connect();
    await until(() => msfs.opens.length >= 2, 'a second attempt after the first one hung');
    assert.equal(link.status.detail, 'MSFS is not answering at 192.168.1.30:5111');
    // The first attempt comes good at last, long after it was given up.
    const finishFirst = msfs.hung[0];
    assert.ok(finishFirst);
    const late = finishFirst();
    await pause(20);
    assert.equal(late.closed, true, 'nobody is listening to it any more, so it is closed');
    assert.notEqual(link.status.state, 'live', 'and it is not taken for the connection being waited for');

    // An attempt still being waited for that comes good is the connection.
    msfs.hanging = false;
    const finishCurrent = msfs.hung.at(-1);
    assert.ok(finishCurrent);
    const current = finishCurrent();
    await until(() => current.requests.length === 4, 'the connection to be set up');
    assert.equal(current.closed, false);
    current.deliver(2);
    assert.equal(link.status.state, 'live');
  } finally {
    await link.disconnect();
  }
});

test('after disconnect the connection is closed and nothing more is delivered', async () => {
  const msfs = new FakeSimConnect();
  const link = linkTo(msfs);
  const seen = collect(link);
  await link.connect();
  await opened(msfs);
  msfs.frame();
  const handle = msfs.handle;
  await link.disconnect();
  assert.equal(handle.closed, true);
  assert.equal(msfs.wires[0]?.closed, true);
  assert.deepEqual(link.status, { state: 'disconnected', detail: '', simulator: null, address: null });
  handle.closed = false;
  handle.deliver(2);
  handle.emit('quit');
  await pause(120);
  assert.equal(seen.samples.length, 1);
  assert.equal(msfs.opens.length, 1, 'no retry after a disconnect');
  assert.equal(link.status.state, 'disconnected');
});

test('data cut short, or with values that are not numbers, is dropped without harm', async () => {
  const msfs = new FakeSimConnect();
  const lines: string[] = [];
  const link = linkTo(msfs, { log: (line) => lines.push(line) });
  const seen = collect(link);
  try {
    await link.connect();
    await opened(msfs);
    const handle = msfs.handle;
    const short = { readFloat64: (): number => { throw new RangeError('out of range'); }, readString32: () => '', readString256: () => '' };
    handle.emit('simObjectData', { requestID: 1, defineID: 1, data: short });
    handle.emit('simObjectData', { requestID: 9, defineID: 77, data: short }); // a definition never made
    assert.equal(seen.samples.length, 0);

    msfs.values['PLANE HEADING DEGREES TRUE'] = Number.NaN;
    msfs.frame();
    assert.equal(seen.samples.length, 0, 'no heading, no sample');
    msfs.values['PLANE HEADING DEGREES TRUE'] = 361.5;
    msfs.values['AIRSPEED TRUE'] = Number.POSITIVE_INFINITY;
    await pause(15);
    msfs.frame();
    assert.equal(seen.samples.at(-1)?.headingTrue, 1.5, 'a heading past 360 is brought round');
    assert.equal(seen.samples.at(-1)?.tasKt, null);
    assert.ok(!lines.some((line) => line.includes('failed')), lines.join('\n'));
  } finally {
    await link.disconnect();
  }
});

// ------------------------------------------------------------ small helpers

test('a transponder code is four octal digits, four bits to a digit, and nothing else', () => {
  assert.equal(transponderCode(0x1200), 1200);
  assert.equal(transponderCode(0x7700), 7700);
  assert.equal(transponderCode(0x7777), 7777);
  assert.equal(transponderCode(0x0021), 21, 'code 0021: leading zeros are digits too');
  assert.equal(transponderCode(0), 0);
  assert.equal(transponderCode(0x1280), null, '8 is not a transponder digit');
  assert.equal(transponderCode(0x12a0), null);
  assert.equal(transponderCode(0x17777), null, 'five digits');
  assert.equal(transponderCode(-1), null);
  assert.equal(transponderCode(null), null);
  // Every code there is comes back as itself.
  for (let code = 0; code <= 0o7777; code++) {
    const panel = Number(code.toString(8));
    assert.equal(transponderCode(Number.parseInt(String(panel), 16)), panel);
  }
});

test('the aircraft type is taken out of what MSFS gives for the ATC model', () => {
  assert.equal(aircraftType('C172'), 'C172');
  assert.equal(aircraftType('TT:ATCCOM.AC_MODEL C172.0.text'), 'C172');
  assert.equal(aircraftType('TT:ATCCOM.AC_MODEL_B738.0.text'), 'B738');
  assert.equal(aircraftType('  tbm9 '), 'TBM9');
  assert.equal(aircraftType('$$:Some aircraft with a long name'), null);
  assert.equal(aircraftType(''), null);
  assert.equal(aircraftType(42), null);
});

// ---------------------------------------------- found by the second review
//
// An independent review of the link's own connection to the simulator (2026-12-25) could not get anything
// past that connection. What it found was behind it, in this link, and in what these tests did not try.

/** Timers of this process that something is still waiting for. */
function pendingTimers(): number {
  return process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
}

test('Found by review: a simulator that repeats one refusal is heard once, and the log does not grow', async () => {
  // 1.5 million log lines in four seconds, and with the application's logger a gigabyte of memory in seven.
  const msfs = new FakeSimConnect();
  // The fourth variable asked for (request number 3) is one this simulator does not know. It says so once,
  // as MSFS does, and leaves it out of the data.
  msfs.unknown = new Set(['PLANE ALT ABOVE GROUND']);
  const lines: string[] = [];
  const link = linkTo(msfs, { log: (line) => lines.push(line) });
  const seen = collect(link);
  try {
    await link.connect();
    await opened(msfs);
    await until(() => lines.some((line) => line.includes('does not know')), 'the refusal to be heard');
    // Then it goes on saying so; and then it refuses requests that nobody made.
    for (let i = 0; i < 5000; i++) msfs.handle.emit('exception', { exception: 7, sendId: 3, index: 2, exceptionName: 'NAME_UNRECOGNIZED' });
    for (let i = 0; i < 5000; i++) msfs.handle.emit('exception', { exception: 3, sendId: 900 + (i % 7), index: 1, exceptionName: 'UNRECOGNIZED_ID' });
    assert.deepEqual(lines.filter((line) => line.includes('does not know')), ['MSFS SIMCONNECT: MSFS does not know "PLANE ALT ABOVE GROUND" (NAME_UNRECOGNIZED); going on without it']);
    assert.equal(lines.filter((line) => line.includes('MSFS reported')).length, 5, 'and of everything else it refuses, the first five');
    // The variable was dropped once, not once for each refusal: the rest is still lined up.
    msfs.frame();
    assert.equal(seen.samples[0]?.heightFt, null);
    assert.equal(seen.samples[0]?.headingTrue, 90);
    assert.equal(seen.samples[0]?.windKt, 20);
  } finally {
    await link.disconnect();
  }
});

test('Found by review: the once-a-second data is taken a few times a second at most, however fast it comes', async () => {
  // 290,000 states a second reached every listener, and a recording in progress grew by 50 MB a second.
  const msfs = new FakeSimConnect();
  // No frames come while the flood does and in the pause after it: on a slow computer longer than the 150 ms that these tests allow a link.
  const link = linkTo(msfs, { slowEveryMs: 100, staleAfterMs: 5000 });
  const seen = collect(link);
  try {
    await link.connect();
    await opened(msfs);
    msfs.second();
    msfs.frame();
    assert.equal(seen.slow.length, 1, 'the radios go out with the first sample');
    for (let i = 0; i < 2000; i++) msfs.second();
    assert.equal(seen.slow.length, 1, 'a flood is not passed on');
    // What MSFS really does: one a second. The next one that is due is taken, with what it holds.
    await pause(130);
    msfs.values['AUTOPILOT HEADING LOCK DIR'] = 200;
    msfs.second();
    assert.equal(seen.slow.length, 2);
    assert.equal(seen.slow[1]?.autopilot.headingBugMag, 200);
    // The date and time are thinned in the same way, and still read.
    assert.ok(seen.samples.length >= 1);
  } finally {
    await link.disconnect();
  }
});

test('Found by review: an aircraft that is there and gone many times a second does not make the link come and go as fast', async () => {
  // LINK FAIL twelve times a second, each with two lines in the log.
  const msfs = new FakeSimConnect();
  const link = linkTo(msfs, { noFlightHoldMs: 300, staleAfterMs: 2000 });
  const seen = collect(link);
  try {
    await link.connect();
    await opened(msfs);
    msfs.frame();
    assert.equal(link.status.state, 'live');
    const there = { lat: msfs.values['PLANE LATITUDE'], lon: msfs.values['PLANE LONGITUDE'] };
    const started = performance.now();
    while (performance.now() - started < 450) {
      msfs.values['PLANE LATITUDE'] = 0;
      msfs.values['PLANE LONGITUDE'] = 0;
      await pause(12);
      msfs.frame();
      msfs.values['PLANE LATITUDE'] = there.lat ?? 0;
      msfs.values['PLANE LONGITUDE'] = there.lon ?? 0;
      await pause(12);
      msfs.frame();
    }
    const lost = seen.order().filter((state) => state === 'stale').length;
    assert.ok(lost >= 1 && lost <= 2, `lost ${lost} times in under half a second (it was about six)`);
    // The aircraft stays: once the wait is over the link is live again.
    await until(() => {
      msfs.frame();
      return link.status.state === 'live';
    }, 'the link to be live again');
  } finally {
    await link.disconnect();
  }
});

test('Found by review: switching the link off while the simulator is still being reached ends that attempt there and then', async () => {
  const msfs = new FakeSimConnect();
  msfs.holdWires = true;
  const link = linkTo(msfs);
  await link.connect();
  await until(() => msfs.wireTargets.length === 1, 'the simulator to be looked for');
  assert.ok(msfs.wireOptions[0]?.signal, 'the link gives the wire a way to be told that the attempt is over');
  await link.disconnect();
  await pause(5);
  assert.equal(msfs.wiresGivenUp, 1, 'the attempt was ended, not left to run its time');
  assert.equal(msfs.wires.length, 0);
  assert.equal(msfs.opens.length, 0);

  // Five times off and on against an address that swallows connections: none is left waiting.
  for (let i = 0; i < 5; i++) {
    await link.connect();
    await until(() => msfs.wireTargets.length === i + 2, 'the simulator to be looked for again');
    await link.disconnect();
  }
  await pause(5);
  assert.equal(msfs.wiresGivenUp, 6, 'every attempt that was begun has been ended');
});

test('Found by review: a connection that is made after the link was switched off is closed again, and the package is never called', async () => {
  const msfs = new FakeSimConnect();
  msfs.holdWires = true;
  msfs.wiresIgnoreGivingUp = true;
  const link = linkTo(msfs);
  await link.connect();
  await until(() => msfs.wireTargets.length === 1, 'the simulator to be looked for');
  await link.disconnect();
  // The connection comes through after all.
  msfs.releaseWires();
  await pause(20);
  assert.equal(msfs.wires.length, 1);
  assert.equal(msfs.wires[0]?.closed, true, 'nobody wants it any more');
  assert.equal(msfs.opens.length, 0, 'nothing is sent to a simulator by a link that is off');
  assert.equal(link.status.state, 'disconnected');
});

test('Found by review: a link that is switched off leaves no timer of its own behind', async () => {
  // Waiting for an answer that never comes: the wait is over when the link is.
  {
    const msfs = new FakeSimConnect();
    msfs.hanging = true;
    const link = linkTo(msfs, { openTimeoutMs: 60_000, retryMs: 60_000 });
    const before = pendingTimers();
    await link.connect();
    await until(() => msfs.opens.length === 1, 'the package to be asked to open');
    await link.disconnect();
    await pause(10);
    assert.equal(pendingTimers(), before, 'the wait for the opening');
  }
  // Waiting to try again: that wait is over too.
  {
    const msfs = new FakeSimConnect();
    msfs.reachable = false;
    const link = linkTo(msfs, { retryMs: 60_000 });
    const before = pendingTimers();
    await link.connect();
    await until(() => link.status.detail.startsWith('MSFS is not answering'), 'the first attempt to fail');
    assert.equal(pendingTimers(), before + 1, 'the wait before the next attempt is running');
    await link.disconnect();
    assert.equal(pendingTimers(), before, 'and is ended with the link');
  }
  // Switched off by somebody who has just been told that the link will try again.
  {
    const msfs = new FakeSimConnect();
    msfs.reachable = false;
    const link = linkTo(msfs, { retryMs: 60_000 });
    const before = pendingTimers();
    link.onStatus((status) => {
      if (status.detail.startsWith('MSFS is not answering')) void link.disconnect();
    });
    await link.connect();
    await until(() => link.status.state === 'disconnected', 'the listener to switch the link off');
    await pause(10);
    assert.equal(pendingTimers(), before, 'the wait before the next attempt');
  }
  // Switched off by somebody who has just been told that MSFS was found: nothing goes on watching for silence.
  {
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    const running = new Set<unknown>();
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const timer = realSet(...args);
      running.add(timer);
      return timer;
    }) as typeof setInterval;
    globalThis.clearInterval = ((timer: Parameters<typeof clearInterval>[0]) => {
      running.delete(timer);
      realClear(timer);
    }) as typeof clearInterval;
    try {
      const msfs = new FakeSimConnect();
      const link = linkTo(msfs);
      link.onStatus((status) => {
        if (status.detail === 'connected to MSFS; waiting for the aircraft') void link.disconnect();
      });
      await link.connect();
      await until(() => link.status.state === 'disconnected', 'the listener to switch the link off');
      await pause(10);
      assert.equal(running.size, 0, 'the watch for silence');
    } finally {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
    }
  }
});

test('Found by review: goodbye and the end of the connection are one event, whichever is noticed first', async () => {
  // With both in the same moment the link said "the connection to MSFS was closed" nine times of fifteen.
  const msfs = new FakeSimConnect();
  const link = linkTo(msfs);
  try {
    await link.connect();
    await opened(msfs);
    msfs.frame();
    // The wire notices the end before the package has passed the goodbye on.
    msfs.wires[0]?.end({ kind: 'closed', goodbye: true });
    assert.equal(link.status.detail, 'MSFS has closed');
    msfs.handle.emit('quit');
    assert.equal(link.status.detail, 'MSFS has closed');
  } finally {
    await link.disconnect();
  }
});

test('Found by review: a listener that switches the link off and on again when it goes live is not told that it is live again', async () => {
  const msfs = new FakeSimConnect();
  const link = linkTo(msfs);
  const seen = collect(link);
  let cycled = false;
  link.onStatus((status) => {
    if (status.state === 'live' && !cycled) {
      cycled = true;
      void link.disconnect();
      void link.connect();
    }
  });
  try {
    await link.connect();
    await opened(msfs);
    msfs.second();
    msfs.frame();
    // The frame that made the link live belongs to the connection that was switched off.
    assert.equal(link.status.state, 'connecting', 'the new connection has not found the simulator yet');
    assert.deepEqual(seen.order(), ['connecting', 'live', 'disconnected', 'connecting']);
    assert.equal(seen.samples.length, 0, 'the sample of the old connection is not delivered into the new one');
    assert.equal(seen.slow.length, 0, 'nor are its radios');
    // The new connection finds the simulator in its own time, and is then live in its own right.
    await opened(msfs, 2);
    assert.equal(link.status.state, 'connecting', 'connecting, not lost: this connection has never been live');
    msfs.frame();
    assert.deepEqual(seen.order(), ['connecting', 'live', 'disconnected', 'connecting', 'live']);
    assert.equal(seen.samples.length, 1);
  } finally {
    await link.disconnect();
  }
});

test('Found by review: once a listener has switched the link off, the listeners after it are not handed the sample', async () => {
  const msfs = new FakeSimConnect();
  const link = linkTo(msfs);
  const second: OwnshipSample[] = [];
  link.onOwnship(() => void link.disconnect());
  link.onOwnship((sample) => second.push(sample));
  await link.connect();
  await opened(msfs);
  msfs.frame();
  assert.equal(link.status.state, 'disconnected');
  assert.equal(second.length, 0, 'a link that is off delivers nothing');
});

test('Prepar3D behind the pipe of MSFS\u2019s name is told from it, and left to the link through FSUIPC', async () => {
  const msfs = new FakeSimConnect();
  msfs.applicationName = 'Lockheed Martin\u00ae Prepar3D\u00ae v4';
  const link = linkTo(msfs);
  try {
    await link.connect();
    await until(() => link.status.detail === 'this is Prepar3D and not MSFS: it is reached through FSUIPC', 'Prepar3D to be known');
    assert.equal(link.status.state, 'connecting');
    assert.equal(msfs.handles[0]?.closed, true, 'and it is let go');
    assert.equal(msfs.handles[0]?.requests.length, 0, 'before anything was asked of it');
    // MSFS in its place: it is found.
    msfs.applicationName = 'SunRise';
    await until(() => msfs.handles.length > 1 && link.status.simulator === 'MSFS 2024 1.9.37', 'MSFS');
  } finally {
    await link.disconnect();
  }
});

test('Found by review: what a simulator calls itself is shown as it is, whatever the word', async () => {
  for (const [name, shown] of [
    ['constructor', 'constructor 1.9.37'],
    ['__proto__', '__proto__ 1.9.37'],
    ['toString', 'toString 1.9.37'],
    ['KittyHawk', 'MSFS 2020 1.9.37'],
    ['SunRise', 'MSFS 2024 1.9.37'],
    ['', 'MSFS 1.9.37'],
  ] as const) {
    const msfs = new FakeSimConnect();
    msfs.applicationName = name;
    const link = linkTo(msfs);
    try {
      await link.connect();
      await opened(msfs);
      assert.equal(link.status.simulator, shown);
    } finally {
      await link.disconnect();
    }
  }
});

test('Found by review: the same ending of the connection, time after time, is written to the log once', async () => {
  // Something that is not MSFS at the address gave one line every three seconds for as long as the link was on.
  const msfs = new FakeSimConnect();
  const lines: string[] = [];
  const link = linkTo(msfs, { log: (line) => lines.push(line) });
  try {
    await link.connect();
    for (let round = 1; round <= 4; round++) {
      await opened(msfs, round);
      msfs.wires[round - 1]?.end({ kind: 'not-simconnect', what: 'a packet that gives its length as 0 bytes' });
    }
    assert.equal(lines.filter((line) => line.includes('that is not SimConnect')).length, 1);
    // Another reason is news again.
    await opened(msfs, 5);
    msfs.wires[4]?.end({ kind: 'not-simconnect', what: 'a packet of kind 2 that is only 32 bytes long' });
    assert.equal(lines.filter((line) => line.includes('that is not SimConnect')).length, 2);
  } finally {
    await link.disconnect();
  }
});

test('Found by review: the time allowed for reaching the simulator is its own, and is given to the wire', async () => {
  const msfs = new FakeSimConnect();
  const usual = new MsfsLink({ host: '192.168.1.30', port: 5111, load: async () => msfs.api, wire: msfs.wire });
  const chosen = linkTo(msfs, { connectTimeoutMs: 1234 });
  try {
    await usual.connect();
    await chosen.connect();
    await opened(msfs, 2);
    assert.equal(msfs.wireOptions[0]?.connectTimeoutMs, 10_000);
    assert.equal(msfs.wireOptions[1]?.connectTimeoutMs, 1234);
  } finally {
    await usual.disconnect();
    await chosen.disconnect();
  }
});
