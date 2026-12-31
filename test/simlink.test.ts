/**
 * The links that need no simulator: the built-in flight, the recorder and the
 * replay (src/host/simlink), and the unit host fed from a link.
 *
 * These run on real timers with short intervals, so every wait has a limit.
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { FlightModel } from '../src/core/sim/flight-model.ts';
import type { SteeringPanelState } from '../src/core/sim/panel.ts';
import { headerLine, MAX_LINE_LENGTH, ownshipLine, parseRecording, recordingText, RecordingLines, recordModel } from '../src/core/sim/recording.ts';
import type { LinkStatus, OtherAircraft, OwnshipSample, RainPoint, SimLink, SlowState } from '../src/core/sim/types.ts';
import type { RecordedLeg, RecordedProfile } from '../src/core/sim/unit-lines.ts';
import { bugLine, legLine, profileLine, readUnitLine, steeringLine } from '../src/core/sim/unit-lines.ts';
import { AutoLink } from '../src/host/simlink/auto.ts';
import { InternalLink } from '../src/host/simlink/internal.ts';
import { FlightRecorder } from '../src/host/simlink/recorder.ts';
import { ReplayLink } from '../src/host/simlink/replay.ts';
import { UnitHost } from '../src/host/unit-host.ts';
import { demoFlight } from './support/flight.ts';
import { HandLink } from './support/hand-link.ts';
import { demoSample, demoSlow } from './support/sim.ts';

const fixture = path.join(import.meta.dirname, 'fixtures', 'flight-demo.jsonl');

/** Wait until something is true, or fail after a limit. */
async function until(condition: () => boolean, what: string, limitMs: number = 10_000): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Everything a link delivers, as it arrives. */
function collect(link: SimLink): { statuses: LinkStatus[]; samples: OwnshipSample[]; slow: SlowState[]; states(): string[] } {
  const seen = { statuses: [] as LinkStatus[], samples: [] as OwnshipSample[], slow: [] as SlowState[], states: () => seen.statuses.map((status) => status.state) };
  link.onStatus((status) => seen.statuses.push(status));
  link.onOwnship((sample) => seen.samples.push(sample));
  link.onSlow((state) => seen.slow.push(state));
  return seen;
}

// ------------------------------------------------------------ the base class

test('a link that has been live and is searching again reports stale, not connecting', async () => {
  const link = new HandLink();
  const seen = collect(link);
  await link.connect();
  link.say('connecting', 'still looking');
  link.sample(demoSample()); // the first sample makes the link live
  link.say('connecting', 'the simulator went quiet');
  link.say('connecting', 'asking again');
  link.sample(demoSample());
  await link.disconnect();
  await link.connect();
  assert.deepEqual(seen.states(), ['connecting', 'connecting', 'live', 'stale', 'stale', 'live', 'disconnected', 'connecting']);
  assert.equal(seen.statuses[3]?.detail, 'the simulator went quiet');
  assert.equal(seen.samples.length, 2);
});

test('a status is reported only when something in it changed, and what is known of the other end is kept', () => {
  const link = new HandLink();
  const seen = collect(link);
  link.say('connecting', 'looking', { address: '192.168.1.20:49000' });
  link.say('connecting', 'looking');
  link.say('connecting', 'looking', { address: '192.168.1.20:49000' });
  assert.equal(seen.statuses.length, 1);
  link.say('live', '', { simulator: 'X-Plane 12.4.5' });
  assert.deepEqual(link.status, { state: 'live', detail: '', simulator: 'X-Plane 12.4.5', address: '192.168.1.20:49000' });
  link.say('stale', 'no data', { simulator: null });
  assert.equal(link.status.simulator, null);
  assert.equal(link.status.address, '192.168.1.20:49000');
});

test('a listener that throws is logged and harms neither the link nor the other listeners', async () => {
  const lines: string[] = [];
  const link = new HandLink({ log: (line) => lines.push(line) });
  await link.connect();
  let delivered = 0;
  link.onOwnship(() => {
    throw new Error('this listener is broken');
  });
  link.onOwnship(() => delivered++);
  const stop = link.onOwnship(() => delivered++);
  link.sample(demoSample());
  assert.equal(delivered, 2);
  assert.ok(lines.some((line) => line.includes('HAND LINK') && line.includes('this listener is broken')));
  stop();
  link.sample(demoSample());
  assert.equal(delivered, 3, 'an unsubscribed listener hears nothing more');
});

test('silence is noticed once, and again only after the simulator has been heard from', async () => {
  const link = new HandLink();
  let silences = 0;
  link.watch(60, () => silences++);
  await until(() => silences === 1, 'the first silence');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(silences, 1, 'not reported over and over');
  link.alive();
  await until(() => silences === 2, 'the second silence');
  await link.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(silences, 2, 'a link that has been stopped no longer watches');
});

// ------------------------------------------------------- the built-in flight

test('the built-in flight sends samples at its rate and a slow state every second or on change', async () => {
  const model = new FlightModel({ headingTrue: 90, tasKt: 150, startTime: Date.UTC(2026, 11, 25, 12, 0, 0) });
  const link = new InternalLink({ model, rateHz: 50 });
  const seen = collect(link);
  assert.equal(link.status.state, 'disconnected');
  await link.connect();
  assert.equal(link.status.state, 'live');
  assert.equal(link.status.simulator, 'built-in simulator');
  assert.equal(seen.samples.length, 1, 'the first sample goes out at once');
  assert.equal(seen.slow.length, 1);

  await until(() => seen.samples.length >= 20, 'twenty samples');
  link.setHeadingBug(123);
  await until(() => seen.slow.length >= 2, 'the slow state after the bug moved');
  assert.equal(seen.slow.at(-1)?.autopilot.headingBugMag, 123);

  const moved = seen.samples.at(-1);
  assert.ok(moved && moved.lon > -117.868, 'the aircraft has moved east');
  assert.ok((moved.simTime ?? 0) > Date.UTC(2026, 11, 25, 12, 0, 0), 'and its clock has moved on');

  await link.disconnect();
  const count = seen.samples.length;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(seen.samples.length, count, 'nothing more after disconnect');
  assert.deepEqual(seen.states(), ['live', 'disconnected']);

  // It can be connected again and carries on where it was.
  await link.connect();
  assert.equal(link.status.state, 'live');
  await link.disconnect();
});

test('the built-in simulator flies straight on until something moves its heading bug', async () => {
  const model = new FlightModel({ headingTrue: 90, tasKt: 150 });
  // Sixty times real time: six minutes go by in six seconds.
  const link = new InternalLink({ model, rateHz: 100, speed: 60 });
  await link.connect();
  // Whatever comes of it, the link is stopped: its timer left running would keep this file from ending.
  try {
    await until(() => model.elapsedSeconds > 120, 'two minutes to go by', 5000);
    assert.equal(model.headingBugMag, 90);
    assert.ok(Math.abs(model.headingTrue - 90) < 0.01, `heading ${model.headingTrue}`);
    link.setHeadingBug(200);
    await until(() => Math.abs(model.headingTrue - 200) < 1, 'the turn to the bug', 5000);
  } finally {
    await link.disconnect();
  }
});

// ------------------------------------------------------------------ replay

test('a recording is played back in order and at the speed it was made', async () => {
  // 30 seconds of flight, sixty times as fast: half a second.
  const link = new ReplayLink({ recording: demoFlight(), speed: 60, tickMs: 5 });
  const seen = collect(link);
  const started = performance.now();
  await link.connect();
  await until(() => link.status.state === 'disconnected', 'the end of the recording');
  const took = performance.now() - started;
  assert.ok(took > 400 && took < 1500, `30 s at sixty times the speed took ${took} ms`);

  assert.equal(seen.samples.length, 301);
  assert.equal(seen.slow.length, 31);
  assert.deepEqual(seen.states(), ['connecting', 'live', 'disconnected']);
  assert.equal(seen.statuses.at(-1)?.detail, 'the recording has ended');
  assert.equal(seen.statuses[1]?.simulator, 'built-in model', 'what was recorded says where it came from');
  const times = seen.samples.map((sample) => sample.simTime ?? 0);
  assert.deepEqual(times, [...times].sort((a, b) => a - b), 'in the order it was flown');
  assert.equal(seen.samples[0]?.headingMag, 78);
});

test('a recording file is read from disk; one that is not a recording says so', async () => {
  const link = new ReplayLink({ file: fixture, speed: 100, tickMs: 5 });
  const seen = collect(link);
  await link.connect();
  assert.equal(link.status.address, 'flight-demo.jsonl');
  await until(() => seen.samples.length === 301, 'the whole fixture');
  await link.disconnect();

  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-replay-'));
  try {
    const notOne = path.join(folder, 'notes.txt');
    await writeFile(notOne, 'remember to buy milk\n');
    const bad = new ReplayLink({ file: notOne });
    await bad.connect();
    assert.deepEqual(bad.status, { state: 'disconnected', detail: 'this file is not a UNS-XLS flight recording', simulator: null, address: 'notes.txt' });

    const missing = new ReplayLink({ file: path.join(folder, 'gone.jsonl') });
    await missing.connect();
    assert.equal(missing.status.state, 'disconnected');
    assert.match(missing.status.detail, /could not be read/);

    const empty = path.join(folder, 'empty.jsonl');
    await writeFile(empty, `${recordingText({ ...demoFlight(), events: [] })}`);
    const none = new ReplayLink({ file: empty });
    await none.connect();
    assert.equal(none.status.detail, 'the recording holds no flight');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('a long recording is played from its file a stretch at a time, never read whole', async () => {
  // Found by review: a twelve-hour flight (118 MB) took 1.7 GB of memory and stopped the host for over half a second.
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-long-'));
  const file = path.join(folder, 'long.jsonl');
  const flight = recordModel(new FlightModel({ windKt: 18, windFromTrue: 300, variationEast: 12 }), { seconds: 1000 });
  await writeFile(file, recordingText(flight));
  const samples = flight.events.filter((event) => event.type === 'ownship').length;
  assert.equal(samples, 20_001);
  try {
    // At the speed it was flown: the first sample is there at once, and only the next few seconds have been read.
    const slow = new ReplayLink({ file, tickMs: 5 });
    const first = collect(slow);
    await slow.connect();
    assert.equal(slow.status.state, 'live');
    assert.ok(first.samples.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(slow.held > 100 && slow.held < 3000, `${slow.held} of ${flight.events.length} events are held`);
    await slow.disconnect();
    assert.equal(slow.held, 0, 'and none once it is stopped');

    // Two thousand times as fast, the whole flight comes out, complete and in order.
    const fast = new ReplayLink({ file, speed: 2000, tickMs: 2 });
    const seen = collect(fast);
    let most = 0;
    const watch = setInterval(() => {
      most = Math.max(most, fast.held);
    }, 1);
    await fast.connect();
    await until(() => fast.status.state === 'disconnected', 'the end of the long recording', 20_000);
    clearInterval(watch);
    assert.equal(fast.status.detail, 'the recording has ended');
    assert.equal(seen.samples.length, samples);
    assert.equal(seen.slow.length, 1001);
    const times = seen.samples.map((sample) => sample.simTime ?? 0);
    assert.ok(times.every((time, index) => index === 0 || time > (times[index - 1] ?? 0)), 'every sample, in the order it was flown');
    assert.ok(most < 21_000, `at most ${most} events were held at once`);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('a file that is not what it seems is refused or played for what it holds, and never holds the host up', async () => {
  // Found by review: a recording file is whatever the user picked. One of 146 MB of line ends crashed the host.
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-odd-'));
  const header = headerLine({ kind: 'xplane', label: 'X-PLANE UDP', started: '', app: '' });
  const sample = demoSample();
  const lines: string[] = [];
  const play = async (name: string, text: string): Promise<{ link: ReplayLink; seen: ReturnType<typeof collect>; took: number }> => {
    const file = path.join(folder, name);
    await writeFile(file, text);
    const link = new ReplayLink({ file, speed: 100, tickMs: 2, log: (line) => lines.push(line) });
    const seen = collect(link);
    const started = performance.now();
    await link.connect();
    return { link, seen, took: performance.now() - started };
  };
  try {
    // The host must stay awake throughout: a timer that is due every 5 ms is never kept waiting long.
    let last = performance.now();
    let longestWait = 0;
    const pulse = setInterval(() => {
      longestWait = Math.max(longestWait, performance.now() - last);
      last = performance.now();
    }, 5);

    const blank = await play('blank.jsonl', `${header}\n${'\n'.repeat(8 * 1024 * 1024)}`);
    assert.deepEqual(blank.link.status, { state: 'disconnected', detail: 'this file is not a UNS-XLS flight recording', simulator: null, address: 'blank.jsonl' });
    assert.ok(blank.took < 500, `8 MB of line ends were refused in ${Math.round(blank.took)} ms`);

    const rubbish = await play('rubbish.jsonl', `${header}\n${ownshipLine(0, sample)}\n${'x\n'.repeat(4 * 1024 * 1024)}`);
    assert.equal(rubbish.link.status.state, 'disconnected');
    assert.equal(rubbish.link.status.detail, 'more than 1000 lines of this file cannot be read as a flight recording');
    assert.ok(rubbish.took < 500, `8 MB of rubbish was refused in ${Math.round(rubbish.took)} ms`);

    const oneLine = await play('one-line.jsonl', `${header}\n${'y'.repeat(6 * 1024 * 1024)}`);
    assert.equal(oneLine.link.status.detail, 'the recording holds no flight', 'a line of 6 MB is passed over, not held');

    // Damage in the middle of a real flight: what is around it is played, and the log says what was left out.
    const worn = await play('worn.jsonl', `${header}\n${ownshipLine(0, sample)}\n${'z'.repeat(MAX_LINE_LENGTH * 20)}\n{"t":40,"o":[1,2\n${ownshipLine(100, sample)}`);
    assert.equal(worn.link.status.state, 'live');
    await until(() => worn.link.status.state === 'disconnected', 'the end of the worn recording');
    assert.equal(worn.link.status.detail, 'the recording has ended');
    assert.equal(worn.seen.samples.length, 2, 'the last line has no line end and is still played');
    assert.ok(lines.includes('REPLAY: 2 damaged lines in worn.jsonl were left out'));

    clearInterval(pulse);
    assert.ok(longestWait < 250, `the host was held up for ${Math.round(longestWait)} ms at most`);

    // What cannot be opened is said in words that give nothing of this computer away: the connection page of
    // a tablet on the network shows them too.
    await mkdir(path.join(folder, 'a-folder.jsonl'));
    for (const [name, reason] of [['gone.jsonl', 'the file is not there'], ['a-folder.jsonl', 'that is a folder, not a file']] as const) {
      const link = new ReplayLink({ file: path.join(folder, name), log: (line) => lines.push(line) });
      await link.connect();
      assert.deepEqual(link.status, { state: 'disconnected', detail: `the recording could not be read: ${reason}`, simulator: null, address: name });
    }
    assert.ok(lines.some((line) => line.includes('gone.jsonl could not be read') && line.includes(folder)), 'the log, which stays on this computer, has the whole of it');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('a looping replay starts again; a stopped one sends nothing more', async () => {
  const flight = demoFlight();
  const short = { ...flight, events: flight.events.filter((event) => event.t <= 500), durationMs: 500 };
  const link = new ReplayLink({ recording: short, speed: 50, loop: true, tickMs: 5 });
  const seen = collect(link);
  await link.connect();
  // Six samples a pass. Each pass ends with a second's pause (20 ms at this speed).
  await until(() => seen.samples.length >= 13, 'the third pass');
  assert.equal(link.status.state, 'live');
  await link.disconnect();
  const count = seen.samples.length;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(seen.samples.length, count);
});

test('a link that is disconnected sends nothing, and a sample does not bring it back to life', async () => {
  // Found by review: a listener that disconnected the link when it first reported live (the automatic
  // link does, to a straggler) was overruled: the sample that followed made the link live again, for good.
  const link = new HandLink();
  const seen = collect(link);
  await link.connect();
  const stop = link.onStatus((status) => {
    if (status.state === 'live') void link.disconnect();
  });
  link.say('live');
  link.sample(demoSample()); // what a link does next, once it has said it is live
  link.slow(demoSlow());
  assert.equal(link.status.state, 'disconnected');
  assert.deepEqual(seen.states(), ['connecting', 'live', 'disconnected']);
  assert.equal(seen.samples.length, 0);
  assert.equal(seen.slow.length, 0);

  // The same when it is the sample itself that makes the link live: the listener's word is final.
  await link.connect();
  link.sample(demoSample());
  assert.equal(link.status.state, 'disconnected');
  assert.equal(seen.samples.length, 0);

  // Connected again and left alone, it works as before.
  stop();
  await link.connect();
  link.sample(demoSample());
  assert.equal(link.status.state, 'live');
  assert.equal(seen.samples.length, 1);
  await link.disconnect();
  link.sample(demoSample());
  link.slow(demoSlow());
  assert.equal(link.status.state, 'disconnected', 'a sample does not bring a disconnected link back');
  assert.equal(seen.samples.length, 1);
});

test('what a link writes to the log cannot draw on the terminal or pass for another line of the log', async () => {
  // Found by review: a status's words can come from a recording, or from the simulator, and went into
  // the log as they were, line ends and escape characters included.
  const lines: string[] = [];
  const link = new HandLink({ log: (line) => lines.push(line) });
  await link.connect();
  link.say('live');
  link.say('connecting', 'x\n2026-12-25T03:00:00.000Z ERROR settings file damaged: delete it and restart\r\n\u001b[2J\u001b[31mred from here\u0007\u2028\u009b');
  link.say('live');
  link.say('connecting', 'y'.repeat(5000));
  await link.disconnect();
  assert.equal(lines.filter((line) => line.includes('stale')).length, 2, 'both losses are in the log');
  assert.ok(lines.some((line) => line.includes('ERROR settings file damaged')), 'the words are kept, on the line they belong to');
  for (const line of lines) {
    assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/, JSON.stringify(line));
    assert.ok(line.length <= 1200, `a line of ${line.length} characters`);
  }
});

test('a replay that is over at once leaves no timer running', async () => {
  const timers = (): number => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
  const before = timers();
  const flight = demoFlight();
  const moment = { ...flight, events: flight.events.filter((event) => event.t === 0), durationMs: 0 };
  const link = new ReplayLink({ recording: moment, tickMs: 5 });
  const seen = collect(link);
  await link.connect();
  assert.equal(link.status.state, 'disconnected', 'everything was due at once, so it has ended already');
  assert.equal(seen.samples.length, 1);
  assert.equal(timers(), before, 'a timer left running would keep the program from ever exiting');
});

test('a recording that holds a lost connection replays the lost connection', async () => {
  const flight = demoFlight();
  const events = [
    ...flight.events.filter((event) => event.t <= 300),
    { t: 400, type: 'status' as const, status: { state: 'stale' as const, detail: 'no data for 3 s', simulator: 'X-Plane 12.4.5', address: '192.168.1.20:49000' } },
    ...flight.events.filter((event) => event.t >= 600 && event.t <= 700 && event.type === 'ownship'),
  ];
  const link = new ReplayLink({ recording: { ...flight, events, durationMs: 700 }, speed: 20, tickMs: 2 });
  const seen = collect(link);
  await link.connect();
  await until(() => link.status.state === 'disconnected', 'the end');
  assert.deepEqual(seen.states(), ['connecting', 'live', 'stale', 'live', 'disconnected']);
  assert.equal(seen.statuses[2]?.address, 'recording', 'the address shown is the recording, not the one that was recorded');
});

// ---------------------------------------------------------------- recorder

test('a flight is recorded to a file that reads back as the same flight', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-record-'));
  const file = path.join(folder, 'deep', 'er', 'flight.jsonl');
  try {
    const link = new HandLink();
    const recorder = new FlightRecorder(file, { app: '9.9.9' });
    link.say('connecting', 'looking');
    assert.equal(recorder.start(link), true);
    assert.equal(recorder.recording, true);
    link.slow(demoSlow());
    for (let i = 0; i < 50; i++) link.sample(demoSample({ lat: 33 + i / 1000 }));
    link.say('stale', 'no data for 3 s');
    await recorder.stop();
    assert.equal(recorder.recording, false);
    link.sample(demoSample()); // after the stop: not recorded

    const text = await readFile(file, 'utf8');
    assert.equal(recorder.bytes, Buffer.byteLength(text));
    const read = parseRecording(text);
    assert.equal(read.skipped, 0);
    assert.equal(read.header.kind, 'xplane');
    assert.equal(read.header.label, 'HAND LINK');
    assert.equal(read.header.app, '9.9.9');
    assert.match(read.header.started, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(read.events.map((event) => event.type).filter((type) => type !== 'ownship'), ['status', 'slow', 'status', 'status']);
    const samples = read.events.flatMap((event) => (event.type === 'ownship' ? [event.sample] : []));
    assert.equal(samples.length, 50);
    assert.equal(samples[49]?.lat, 33.049);
    assert.equal(read.events.at(-1)?.type, 'status');

    // And it plays.
    const replay = new ReplayLink({ file, speed: 1000, tickMs: 2 });
    const seen = collect(replay);
    await replay.connect();
    await until(() => replay.status.state === 'disconnected', 'the replay of the recording');
    assert.equal(seen.samples.length, 50);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('the other aircraft are recorded and played back, and a recording without any does not say that it has them', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-record-'));
  try {
    const link = new HandLink();
    const file = path.join(folder, 'traffic.jsonl');
    const recorder = new FlightRecorder(file, { app: '9.9.9' });
    link.say('live');
    recorder.start(link);
    link.sample(demoSample());
    const others: OtherAircraft[] = [{ id: 40, lat: 34, lon: -117, altitudeFt: 9000, onGround: false, threat: null }];
    link.traffic(others);
    link.rain([{ lat: 34, lon: -117, ratio: 1 }]);
    link.traffic([]);
    link.sample(demoSample());
    await recorder.stop();
    link.traffic(others); // after the stop: not recorded
    assert.equal((await readFile(file, 'utf8')).split('\n').filter((line) => line.includes('"a":')).length, 2);

    const replay = new ReplayLink({ file, speed: 1000, tickMs: 2 });
    const heard: OtherAircraft[][] = [];
    replay.onTraffic((played) => heard.push([...played]));
    assert.equal(replay.capabilities.traffic, undefined);
    await replay.connect();
    await until(() => replay.status.state === 'disconnected', 'the end of the recording');
    assert.deepEqual([heard, replay.capabilities.traffic, replay.capabilities.rain], [[others, []], true, undefined]);

    const plain = new ReplayLink({ recording: demoFlight(), speed: 1000, tickMs: 2 });
    await plain.connect();
    await until(() => plain.status.state === 'disconnected', 'the end of the other one');
    assert.equal(plain.capabilities.traffic, undefined);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('Found by review: a recording full of other aircraft is read no farther ahead than one full of samples', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-crowd-'));
  try {
    // Two thousand reports of two hundred and fifty aircraft, all of them at one moment: made by hand, to fill the memory.
    const file = path.join(folder, 'crowd.jsonl');
    const crowd = `"a":[${Array.from({ length: 250 }, (_, id) => `[${id},1,1]`).join(',')}]`;
    const [header = ''] = recordingText({ ...demoFlight(), events: [] }).split('\n');
    await writeFile(file, [header, '{"t":0,"l":{"state":"live","detail":"","simulator":null,"address":null}}', ...Array.from({ length: 2000 }, (_, index) => `{"t":${1 + (index % 2)},${crowd}}`)].join('\n'));
    const slow = new ReplayLink({ file, speed: 0.0001, tickMs: 5 });
    await slow.connect();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(slow.held > 10_000 && slow.held < 40_000, `${slow.held} of half a million are held`);
    await slow.disconnect();
    assert.equal(slow.held, 0);
    // And all of it is played.
    const fast = new ReplayLink({ file, speed: 1000, tickMs: 1 });
    let [reports, most] = [0, 0];
    fast.onTraffic((others) => {
      reports += others.length === 250 ? 1 : 0;
      most = Math.max(most, fast.held);
    });
    await fast.connect();
    await until(() => fast.status.state === 'disconnected', 'the end of the crowd', 10_000);
    assert.equal(reports, 2000);
    assert.ok(most < 40_000, `at most ${most} were held at once`);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('a link tells of others and of rain only while it is live, and a listener that ends it is the last to hear', async () => {
  const link = new HandLink();
  const heard: string[] = [];
  const said = (what: string) => (list: readonly (OtherAircraft | RainPoint)[]): void => void heard.push(`${what} ${list.length}`);
  link.onTraffic(said('others'));
  const forget = link.onRain(said('rain'));
  link.traffic([]);
  await link.connect();
  link.traffic([]);
  assert.deepEqual([heard, link.status.state], [[], 'connecting'], 'a report of others does not make a link live: it says nothing of the user\'s own aircraft');
  link.say('live');
  link.traffic([]);
  link.rain([{ lat: 1, lon: 1, ratio: 1 }]);
  forget();
  link.rain([]);
  assert.deepEqual(heard, ['others 0', 'rain 1']);
  link.onTraffic(() => void link.disconnect());
  link.onTraffic(said('after the end'));
  link.traffic([]);
  assert.deepEqual(heard, ['others 0', 'rain 1', 'others 0']);
});

test('the automatic connection passes on what the link in use tells of others and of rain, and of no other', async () => {
  const xplane = new HandLink({ label: 'X-PLANE UDP' });
  xplane.capabilities = { ownshipRateHz: 20, headingBug: 'none', traffic: true, rain: true };
  const msfs = new HandLink({ label: 'MSFS SIMCONNECT', kind: 'msfs' });
  msfs.capabilities = { ownshipRateHz: 20, headingBug: 'none', traffic: true };
  const auto = new AutoLink({ candidates: [xplane, msfs] });
  const heard: string[] = [];
  auto.onTraffic((others) => heard.push(`others ${others.length}`));
  auto.onRain((points) => heard.push(`rain ${points.length}`));
  await auto.connect();
  assert.deepEqual([auto.capabilities.traffic, auto.capabilities.rain], [undefined, undefined], 'nothing is promised before a simulator is found');
  msfs.sample(demoSample());
  assert.deepEqual([auto.capabilities.traffic, auto.capabilities.rain], [true, undefined]);
  xplane.say('live');
  xplane.traffic([{ id: 1, lat: 0, lon: 0, altitudeFt: 0, onGround: false, threat: null }]);
  msfs.traffic([]);
  assert.deepEqual(heard, ['others 0']);
  await auto.disconnect();
});

test('a recording begun before a simulator is found says which one it came from: the header waits for that', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-record-'));
  try {
    const xplane = new HandLink({ label: 'X-PLANE UDP' });
    const msfs = new HandLink({ label: 'MSFS SIMCONNECT', kind: 'msfs' });
    const auto = new AutoLink({ candidates: [xplane, msfs] });
    await auto.connect();
    // The automatic connection calls itself X-Plane's until it has found something: that must not get into the file.
    assert.deepEqual([auto.kind, auto.label], ['xplane', 'AUTO']);
    const file = path.join(folder, 'found.jsonl');
    const recorder = new FlightRecorder(file, { app: '9.9.9' });
    assert.equal(recorder.start(auto, { leg: () => LEG }), true);
    assert.deepEqual([recorder.recording, recorder.bytes], [true, 0]);
    msfs.say('live', '', { simulator: 'MSFS 2024' });
    msfs.slow(demoSlow());
    for (let i = 0; i < 5; i++) msfs.sample(demoSample());
    await recorder.stop();
    const read = parseRecording(await readFile(file, 'utf8'));
    assert.deepEqual([read.header.kind, read.header.label, read.header.app, read.skipped], ['msfs', 'MSFS SIMCONNECT', '9.9.9', 0]);
    // What came before is there, behind the header and in its order.
    assert.deepEqual(read.events.map((event) => (event.type === 'status' ? event.status.state : event.type)), ['connecting', 'live', 'slow', 'ownship', 'ownship', 'ownship', 'ownship', 'ownship']);
    const lines = (await readFile(file, 'utf8')).trimEnd().split('\n');
    assert.ok(lines[2]?.includes('"w":'), 'the leg of before the simulator was found');
    assert.equal(recorder.bytes, Buffer.byteLength(await readFile(file, 'utf8')));

    // Stopped with nothing found: a file that can be read, with what there was.
    const other = new AutoLink({ candidates: [new HandLink()] });
    await other.connect();
    const empty = path.join(folder, 'nothing.jsonl');
    const second = new FlightRecorder(empty);
    second.start(other);
    await second.stop();
    assert.deepEqual(parseRecording(await readFile(empty, 'utf8')).events.map(({ type }) => type), ['status']);
    // A link that says this and that and never finds anything does not have the recorder hold on to it without end.
    const shy = new HandLink();
    await shy.connect();
    const third = new FlightRecorder(path.join(folder, 'shy.jsonl'));
    third.start(shy);
    for (let i = 0; i < 998; i++) shy.slow(demoSlow());
    assert.equal(third.bytes, 0);
    shy.slow(demoSlow());
    assert.ok(third.bytes > 100_000, `${third.bytes}`);
    await third.stop();
    await Promise.all([auto.disconnect(), other.disconnect()]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

/** What a unit that steers says of itself. */
const STEERING: SteeringPanelState = {
  unitOn: true, bug: 'fractional', bugShown: true, state: 'active', fault: null, disengaged: null, mode: 'track', headingMag: 71.123456, trackMag: 74.9, held: true,
  bugMag: 71.1, crossTrackNm: 0.0123456, besideNm: 0, windFromTrue: 300.04, windKt: 18.26, tasKt: 150, turnBankDeg: 21.96, turnsFrom: 'usual', trimDeg: 0.004,
  turns: { bankLimitDeg: 25, turnRateLimit: 3, rollRateDegPerSec: 5, bankPerDegree: 1.5 },
  test: { state: 'idle', fromMag: null, toMag: null, shownMag: null, tookMs: null },
};
const LEG: RecordedLeg = {
  from: 'KSNA', to: 'TRM', start: { lat: 33.675_666_67, lon: -117.868_222_22 }, end: { lat: 33.628, lon: -116.16 },
  joining: false, change: 'AUTO', alert: false, next: 'KDAL', way: 'track',
};
const PROFILE: RecordedProfile = { id: 'stock-msfs', name: 'MSFS heading bug', simulator: 'msfs', by: 'stock', how: 'event HEADING_BUG_SET, in whole degrees', readBack: true, fault: null };

test('what the unit does with a flight is recorded beside it, and a replay plays the flight as if it were not there', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-record-'));
  const file = path.join(folder, 'steered.jsonl');
  try {
    const link = new HandLink();
    const recorder = new FlightRecorder(file);
    let hear: (headingMag: number) => void = () => {};
    let asked = 0;
    let stopped = 0;
    let leg: RecordedLeg | null = null;
    let profile: RecordedProfile | null = PROFILE;
    let mute = false;
    link.say('live', '');
    assert.equal(
      recorder.start(link, {
        onBug: (listener) => {
          hear = listener;
          return () => void (stopped += 1);
        },
        steering: () => {
          asked += 1;
          // A fault in saying what the unit steers by costs that line and nothing else.
          if (asked === 2) throw new Error('not just now');
          return STEERING;
        },
        leg: () => {
          if (mute) throw new Error('not just now');
          return leg;
        },
        profile: () => profile,
      }),
      true,
    );
    link.sample(demoSample());
    link.slow(demoSlow());
    hear(71.123456);
    hear(359.996);
    leg = LEG;
    link.sample(demoSample());
    // The same leg, said again with every sample, is written once. The waypoint alert is news.
    leg = { ...LEG };
    link.sample(demoSample());
    leg = { ...LEG, alert: true };
    link.slow(demoSlow());
    // A unit that cannot say for a moment which leg it flies has not changed its leg.
    mute = true;
    link.slow(demoSlow());
    mute = false;
    link.sample(demoSample());
    profile = { ...PROFILE, id: 'file:a320.json', name: 'My A320', by: 'aircraft', fault: 'MSFS does not know the event X' };
    leg = null;
    link.sample(demoSample({ lat: 34 }));
    await recorder.stop();
    assert.equal(stopped, 1, 'the recorder no longer listens for the bug');
    hear(100);

    const lines = (await readFile(file, 'utf8')).trim().split('\n').slice(1).map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(lines.map((line) => Object.keys(line).filter((key) => key !== 't').join('')).join(' '), 'l w p o s g b b w o o s w s g o w p o');
    assert.equal(lines[1]?.['w'], null, 'no leg when the recording begins');
    assert.deepEqual(lines[2]?.['p'], PROFILE, 'and the profile that is in use then');
    // What the unit steered by: rounded to what means something.
    assert.deepEqual(lines[5]?.['g'], {
      on: true, bug: 'fractional', state: 'active', fault: null, disengaged: null, mode: 'track', headingMag: 71.12, trackMag: 74.9, bugMag: 71.1, crossTrackNm: 0.0123,
      windFromTrue: 300, windKt: 18.3, tasKt: 150, turnBankDeg: 22, turnsFrom: 'usual', trimDeg: 0, turns: [25, 3, 5, 1.5],
    });
    assert.deepEqual([lines[6]?.['b'], lines[7]?.['b']], [71.12, 360]);
    assert.deepEqual(lines[8]?.['w'], { ...LEG, start: [33.6756667, -117.8682222], end: [33.628, -116.16] });

    // Read back, it is the flight: the unit's own lines are passed over, and are not held against the file.
    const text = await readFile(file, 'utf8');
    const read = parseRecording(text);
    assert.equal(read.skipped, 0);
    assert.deepEqual(read.events.map((event) => event.type), ['status', 'ownship', 'slow', 'ownship', 'ownship', 'slow', 'slow', 'ownship', 'ownship']);
    const reader = new RecordingLines();
    for (const line of text.split('\n')) reader.take(line);
    assert.equal(reader.unknown, 10);
    assert.equal(reader.skipped, 0);
    // However many of them a long flight holds.
    const long = new RecordingLines();
    long.take(text.split('\n')[0] ?? '');
    for (let i = 0; i < 20_000; i++) assert.equal(long.take(i % 2 === 0 ? steeringLine(i * 1000, STEERING) : bugLine(i * 1000, i % 360)), null);
    assert.deepEqual([long.unknown, long.skipped], [20_000, 0]);

    const replay = new ReplayLink({ file, speed: 1000, tickMs: 2 });
    const seen = collect(replay);
    await replay.connect();
    await until(() => replay.status.state === 'disconnected', 'the replay of the recording');
    assert.equal(seen.samples.length, 5);
    assert.equal(seen.slow.length, 3);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('the unit\'s lines of a recording are read back as they were written', () => {
  assert.equal(bugLine(1234.6, 71.126), '{"t":1235,"b":71.13}');
  assert.deepEqual(readUnitLine(bugLine(1234.6, 71.126)), { t: 1235, type: 'bug', headingMag: 71.13 });
  assert.deepEqual(readUnitLine(bugLine(5, 359.996)), { t: 5, type: 'bug', headingMag: 0 }, 'a whole circle is north');
  assert.deepEqual(readUnitLine(legLine(7, null)), { t: 7, type: 'leg', leg: null });
  assert.deepEqual(readUnitLine(legLine(7, { ...LEG, from: null, joining: true, change: 'MAN', alert: true, next: null })), {
    t: 7, type: 'leg', leg: { from: null, to: 'TRM', start: { lat: 33.6756667, lon: -117.8682222 }, end: { lat: 33.628, lon: -116.16 }, joining: true, change: 'MAN', alert: true, next: null, way: 'track' },
  });
  assert.deepEqual(readUnitLine(profileLine(9, null)), { t: 9, type: 'profile', profile: null });
  assert.deepEqual(readUnitLine(profileLine(9, { ...PROFILE, fault: 'MSFS does not know the event X' })), { t: 9, type: 'profile', profile: { ...PROFILE, fault: 'MSFS does not know the event X' } });

  // What the unit steered by, with the last test of the bug once there was one.
  const steered = readUnitLine(steeringLine(11, { ...STEERING, test: { state: 'taken', fromMag: 78.004, toMag: 83, shownMag: 83, tookMs: 40 } }));
  assert.deepEqual(steered, {
    t: 11, type: 'steering', steering: {
      on: true, bug: 'fractional', state: 'active', fault: null, disengaged: null, mode: 'track', headingMag: 71.12, trackMag: 74.9, bugMag: 71.1, crossTrackNm: 0.0123, besideNm: 0,
      windFromTrue: 300, windKt: 18.3, tasKt: 150, turnBankDeg: 22, turnsFrom: 'usual', trimDeg: 0,
      turns: { bankLimitDeg: 25, turnRateLimit: 3, rollRateDegPerSec: 5, bankPerDegree: 1.5 },
      test: { state: 'taken', fromMag: 78, toMag: 83, shownMag: 83, tookMs: 40 },
    },
  });
  // A heading that was typed, and a line beside the leg.
  const vectored = readUnitLine(steeringLine(12, { ...STEERING, mode: 'heading', besideNm: -12.5 }));
  assert.ok(vectored?.type === 'steering' && vectored.steering.mode === 'heading' && vectored.steering.besideNm === -12.5);
  assert.equal(steeringLine(12, STEERING).includes('beside'), false, 'on the leg nothing is said of it');
  for (const way of ['heading', 'beside'] as const) assert.deepEqual(readUnitLine(legLine(7, { ...LEG, way })), { t: 7, type: 'leg', leg: { ...LEG, start: { lat: 33.6756667, lon: -117.8682222 }, way } });
  const steering = (line: string): Record<string, unknown> => ((readUnitLine(line) as { steering?: object } | null)?.steering ?? assert.fail(line)) as Record<string, unknown>;
  assert.equal(steering(steeringLine(5, STEERING))['test'], null, 'none was made');
  assert.equal(steering(steeringLine(5, { ...STEERING, headingMag: null, crossTrackNm: Number.NaN }))['crossTrackNm'], null, 'what is no number is not written as one');
  // An early recording does not say whether the unit was on, how the bug was set, or all four figures of a turn.
  const older = steering('{"t":1,"g":{"state":"off","fault":"no-leg","disengaged":"bug-moved","mode":null,"headingMag":null,"trackMag":null,"bugMag":null,"crossTrackNm":null,"windFromTrue":null,"windKt":null,"tasKt":null,"turnBankDeg":null,"turnsFrom":"aircraft","trimDeg":0}}');
  assert.deepEqual([older['on'], older['bug'], older['turns'], older['test'], older['disengaged'], older['fault'], older['turnsFrom']], [null, null, null, null, 'bug-moved', 'no-leg', 'aircraft']);
});

test('the unit\'s lines are read as if a stranger had written them', () => {
  const none = [
    '', 'not json', '[]', '7', 'null', '{}', '{"t":5}', '{"b":90}', '{"t":-1,"b":90}', '{"t":"5","b":90}', '{"t":5,"b":"90"}', '{"t":5,"b":361}', '{"t":5,"b":null}',
    '{"t":5,"g":{}}', '{"t":5,"g":null}', '{"t":5,"g":{"state":"flying"}}', '{"t":5,"g":[]}',
    '{"t":5,"w":{}}', '{"t":5,"w":7}', '{"t":5,"w":{"to":"TRM","start":[91,0],"end":[0,0]}}', '{"t":5,"w":{"to":"TRM","start":[0,0],"end":[0,181]}}', '{"t":5,"w":{"to":7,"start":[0,0],"end":[0,1]}}', '{"t":5,"w":{"to":"TRM","start":[0],"end":[0,1]}}',
    '{"t":5,"p":{}}', '{"t":5,"p":"stock"}', '{"t":5,"p":{"id":"x"}}',
    '{"t":5,"o":[1,2,3]}', '{"t":5,"s":{}}', '{"t":5,"z":1}',
  ];
  for (const line of none) assert.equal(readUnitLine(line), null, line);
  // One value that cannot be right is left out, and the rest stands.
  const odd = readUnitLine('{"t":5,"g":{"state":"active","fault":"tired","disengaged":7,"mode":"sideways","headingMag":400,"trackMag":-1,"bugMag":12,"crossTrackNm":1e9,"windKt":"9","tasKt":1e400,"turnBankDeg":91,"turnsFrom":"hearsay","trimDeg":null,"turns":[25,3,5],"test":{"state":"passed"},"on":"yes","bug":"round"}}');
  assert.deepEqual(odd, {
    t: 5, type: 'steering', steering: {
      on: null, bug: null, state: 'active', fault: null, disengaged: null, mode: null, headingMag: null, trackMag: null, bugMag: 12, crossTrackNm: null, besideNm: 0, windFromTrue: null, windKt: null,
      tasKt: null, turnBankDeg: null, turnsFrom: 'usual', trimDeg: null, turns: null, test: null,
    },
  });
  // Text ends up in a terminal: nothing in it that a terminal would act on, and not at any length.
  const leg = readUnitLine(`{"t":5,"w":{"from":"A\\u001b[31mB","to":"${'T'.repeat(500)}","start":[1,2],"end":[3,4],"change":"SOMETIMES","next":"\\u2028"}}`);
  assert.deepEqual(leg, { t: 5, type: 'leg', leg: { from: 'A?[31mB', to: 'T'.repeat(20), start: { lat: 1, lon: 2 }, end: { lat: 3, lon: 4 }, joining: false, change: 'AUTO', alert: false, next: '?', way: 'track' } });
  const profile = readUnitLine(`{"t":5,"p":{"id":"a\\u0007b","name":"${'n'.repeat(500)}","simulator":"fsx","by":"chance","how":7,"fault":"${'f'.repeat(500)}"}}`);
  assert.deepEqual(profile, { t: 5, type: 'profile', profile: { id: 'a?b', name: 'n'.repeat(100), simulator: null, by: 'stock', how: '', readBack: true, fault: 'f'.repeat(300) } });
});

test('a recording stops at its size limit, and a file that cannot be written does not stop the link', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-record-'));
  try {
    const lines: string[] = [];
    const link = new HandLink();
    await link.connect();
    const recorder = new FlightRecorder(path.join(folder, 'small.jsonl'), { maxBytes: 3000, log: (line) => lines.push(line) });
    recorder.start(link);
    let delivered = 0;
    link.onOwnship(() => delivered++);
    for (let i = 0; i < 200; i++) link.sample(demoSample());
    await recorder.stop();
    assert.equal(delivered, 200, 'the link went on delivering');
    assert.ok(recorder.bytes >= 3000 && recorder.bytes < 3400, `stopped at ${recorder.bytes} bytes`);
    assert.ok(lines.some((line) => line.includes('recording stopped')));
    assert.equal(parseRecording(await readFile(path.join(folder, 'small.jsonl'), 'utf8')).skipped, 0, 'what was written is whole lines');

    // A folder where a file should be: the recording cannot start, and says so.
    await writeFile(path.join(folder, 'blocked'), 'a file, not a folder');
    const blocked = new FlightRecorder(path.join(folder, 'blocked', 'flight.jsonl'), { log: (line) => lines.push(line) });
    assert.equal(blocked.start(link), false);
    assert.equal(blocked.recording, false);
    assert.ok(lines.some((line) => line.includes('could not be recorded')));
    link.sample(demoSample());
    assert.equal(delivered, 201);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

// --------------------------------------------------- the unit host and a link

test('the unit host feeds the unit from a link, and lets go of it cleanly', async () => {
  const lines: string[] = [];
  const host = new UnitHost({ selfTestMs: 0, log: (line) => lines.push(line) });
  host.step();
  const link = new HandLink();
  await link.connect();
  host.setSimLink(link);
  assert.deepEqual(host.cdu.system.sim.link, { kind: 'xplane', label: 'HAND LINK' });
  assert.equal(host.cdu.system.sim.state, 'connecting');

  link.slow(demoSlow());
  link.sample(demoSample());
  assert.equal(host.cdu.system.sim.state, 'live');
  assert.deepEqual(host.cdu.system.position, { lat: demoSample().lat, lon: demoSample().lon });

  // A link that learns its name later: the unit shows the new one.
  link.label = 'X-PLANE UDP';
  link.say('live', '', { simulator: 'X-Plane 12.4.5' });
  assert.equal(host.cdu.system.sim.link?.label, 'X-PLANE UDP');

  // Another link takes over: the first one's samples no longer reach the unit.
  const other = new HandLink();
  host.setSimLink(other);
  assert.equal(host.cdu.system.sim.state, 'disconnected');
  link.sample(demoSample({ lat: 10 }));
  assert.equal(host.cdu.system.sim.lastOwnship, null);

  host.setSimLink(null);
  assert.equal(host.cdu.system.sim.link, null);
  assert.equal(host.sim, null);
  other.sample(demoSample());
  assert.equal(host.cdu.system.sim.state, 'disconnected');
  host.stop();
});

test('the replayed fixture, through the unit host, ends on the page a user would see', async () => {
  const host = new UnitHost({ selfTestMs: 0 });
  host.step();
  const link = new ReplayLink({ file: fixture, speed: 100, tickMs: 5 });
  host.setSimLink(link);
  await link.connect();
  await until(() => link.status.state === 'disconnected', 'the end of the fixture');
  // The recording has ended: the unit holds the last position as the last one known, and says NO NAV.
  assert.equal(host.cdu.system.sim.state, 'disconnected');
  const last = demoFlight().events.flatMap((event) => (event.type === 'ownship' ? [event.sample] : [])).at(-1);
  assert.ok(last);
  assert.ok(Math.abs((host.cdu.system.position?.lat ?? 0) - last.lat) < 1e-6);
  assert.deepEqual(host.cdu.system.listSensorMessages().map((message) => message.text), ['NO NAV']);
  host.stop();
});

test('Found by review: a listener that switches a link off and on again in mid-delivery gets nothing more of the old connection', async () => {
  // One step on from the test above: the listener connects the link again at once. What the link was in
  // the middle of delivering belongs to the connection that is over. It must not make the new connection
  // "live" before that has found anything, and it must not be handed on as the new connection's.
  const link = new HandLink();
  const seen = collect(link);
  await link.connect();
  let cycle = true;
  link.onStatus((status) => {
    if (status.state === 'live' && cycle) {
      cycle = false;
      void link.disconnect();
      void link.connect();
    }
  });
  // What a link does when a sample arrives: it says that it is live, delivers the sample, then the rest.
  link.say('live');
  link.sample(demoSample());
  link.slow(demoSlow());
  assert.deepEqual(seen.states(), ['connecting', 'live', 'disconnected', 'connecting'], 'no second "live" for a connection that has found nothing');
  assert.equal(seen.samples.length, 0);
  assert.equal(seen.slow.length, 0);

  // The new connection, in its own time, works as any other.
  await new Promise((resolve) => setTimeout(resolve, 1));
  link.sample(demoSample({ lat: 47 }));
  link.slow(demoSlow());
  assert.equal(link.status.state, 'live');
  assert.equal(seen.samples.length, 1);
  assert.equal(seen.slow.length, 1);

  // The same when it is a listener for samples that does it: what the link goes on to deliver in the same
  // breath is the old connection's too.
  let cycleOnSample = true;
  link.onOwnship(() => {
    if (cycleOnSample) {
      cycleOnSample = false;
      void link.disconnect();
      void link.connect();
    }
  });
  link.sample(demoSample({ lat: 48 }));
  link.slow(demoSlow());
  assert.equal(link.status.state, 'connecting');
  assert.equal(seen.slow.length, 1, 'the radios that came with that sample are not delivered into the new connection');
  await link.disconnect();
});
