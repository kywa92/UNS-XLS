/**
 * Recorded flights: writing them, reading them back, stepping through them,
 * and refusing what is not one (src/core/sim/recording.ts). A recording is
 * read as untrusted input, so most of this is about damaged files.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { OWNSHIP_MAX_AGE_MS, SimFeed } from '../src/core/sim/feed.ts';
import { FlightModel } from '../src/core/sim/flight-model.ts';
import {
  headerLine, MAX_DAMAGED_LINES, MAX_EMPTY_LINES, MAX_LINE_LENGTH, MAX_RECORDED_EVENTS, MOST_OTHERS_RECORDED, ownshipLine, parseRecording, RecordingError, RecordingLines,
  recordingText, recordModel, ReplayCursor, slowLine, statusLine, trafficLine,
} from '../src/core/sim/recording.ts';
import type { OtherAircraft } from '../src/core/sim/types.ts';
import { checkLinkStatus, checkOwnshipSample, checkSlowState, NOT_CONNECTED } from '../src/core/sim/types.ts';
import { demoFlight } from './support/flight.ts';
import { DEMO_LINK, DEMO_LIVE, demoSample, demoSlow } from './support/sim.ts';

const fixture = path.join(import.meta.dirname, 'fixtures', 'flight-demo.jsonl');
const HEADER = headerLine({ kind: 'xplane', label: 'X-PLANE UDP', started: '2026-12-25T20:15:30.000Z', app: '0.1.0' });

function refusal(text: string): string {
  try {
    parseRecording(text);
  } catch (error) {
    assert.ok(error instanceof RecordingError, 'a file that is not a recording is refused with a RecordingError');
    return error.message;
  }
  return assert.fail('the file was accepted');
}

test('a flight written out and read back is the same flight', () => {
  const flight = demoFlight();
  const read = parseRecording(recordingText(flight));
  assert.equal(read.skipped, 0);
  assert.equal(read.events.length, flight.events.length);
  assert.equal(read.durationMs, 30_000);
  assert.deepEqual(read.header, flight.header);
  // 301 samples (ten a second for 30 seconds, and the one at the start), a slow state a second, one status.
  const count = (type: string): number => read.events.filter((event) => event.type === type).length;
  assert.deepEqual([count('ownship'), count('slow'), count('status')], [301, 31, 1]);

  read.events.forEach((event, index) => {
    const original = flight.events[index];
    assert.ok(original);
    assert.equal(event.t, original.t);
    assert.equal(event.type, original.type);
    if (event.type === 'ownship' && original.type === 'ownship') {
      // Values are rounded on the way out: positions to a centimetre, angles to a thousandth of a degree.
      assert.ok(Math.abs(event.sample.lat - original.sample.lat) < 1e-7);
      assert.ok(Math.abs(event.sample.lon - original.sample.lon) < 1e-7);
      assert.ok(Math.abs(event.sample.headingTrue - original.sample.headingTrue) < 0.001);
      assert.ok(Math.abs(event.sample.groundSpeedKt - original.sample.groundSpeedKt) < 0.01);
      assert.equal(event.sample.simTime, original.sample.simTime);
      assert.equal(event.sample.onGround, original.sample.onGround);
    } else if (event.type === 'slow' && original.type === 'slow') {
      assert.deepEqual(event.state, original.state);
    } else if (event.type === 'status' && original.type === 'status') {
      assert.deepEqual(event.status, original.status);
    }
  });
});

test('the fixture in the repository is what the format writes today', () => {
  // If this fails, the format has changed. Either that was a mistake, or the version number
  // is to be raised and the fixture written again (see test/support/flight.ts). A value more in the
  // slow state needs no new number: whoever reads the file without knowing it passes over it.
  assert.equal(readFileSync(fixture, 'utf8'), recordingText(demoFlight()));
});

test('a recording from before the bank limit was written down is read as it was', () => {
  const today = parseRecording(readFileSync(fixture, 'utf8'));
  const text = readFileSync(fixture, 'utf8').replaceAll(',"bankLimitDeg":25', '');
  assert.ok(!text.includes('bankLimitDeg'));
  const before = parseRecording(text);
  assert.equal(before.skipped, 0);
  assert.equal(before.events.length, today.events.length);
  assert.deepEqual(before.events, today.events.map((event) => (event.type === 'slow' ? { ...event, state: { ...event.state, autopilot: { ...event.state.autopilot, bankLimitDeg: null } } } : event)));
});

test('the recorded flight shows the turn it was flown with', () => {
  const samples = parseRecording(readFileSync(fixture, 'utf8')).events.flatMap((event) => (event.type === 'ownship' ? [event.sample] : []));
  const first = samples[0];
  const last = samples.at(-1);
  assert.ok(first && last);
  assert.equal(first.headingMag, 78);
  assert.ok(last.headingMag > 116 && last.headingMag < 118, `after 25 seconds of a 40 degree turn the heading is ${last.headingMag}`);
  assert.equal((last.simTime ?? 0) - (first.simTime ?? 0), 30_000, 'the simulated clock ran with the recording');
});

test('an ownship line is short enough for long flights: three hours come to about 30 MB', () => {
  const lines = recordingText(demoFlight()).split('\n').filter((line) => line.includes('"o":'));
  const average = lines.reduce((sum, line) => sum + line.length + 1, 0) / lines.length;
  assert.ok(average < 160, `an ownship line averages ${average} bytes`);
});

test('what is not a recording is refused, with the reason in plain words', () => {
  assert.match(refusal(''), /empty/);
  assert.match(refusal('\n\n  \n'), /empty/);
  assert.match(refusal('hello'), /not a UNS-XLS flight recording/);
  assert.match(refusal('{"format":"something-else","version":1}'), /not a UNS-XLS flight recording/);
  assert.match(refusal('[1,2,3]'), /not a UNS-XLS flight recording/);
  assert.match(refusal('{"format":"uns-xls-flight"}'), /no version number/);
  assert.match(refusal('{"format":"uns-xls-flight","version":2,"ownship":[]}'), /format version 2; this UNS-XLS reads up to version 1/);
  assert.match(refusal('{"format":"uns-xls-flight","version":1}'), /which values/);
  assert.match(refusal('{"format":"uns-xls-flight","version":1,"ownship":"lat"}'), /which values/);
});

test('damaged lines are skipped and counted; the rest of the flight is kept', () => {
  const sample = demoSample();
  const text = [
    HEADER,
    statusLine(0, DEMO_LIVE),
    ownshipLine(0, sample),
    'this line was cut off by a full disk {"t":50,"o":[1,2',
    '{"t":100}', // no content
    '{"t":"150","o":[]}', // the time is not a number
    '{"t":-5,"s":{}}', // before the start
    ownshipLine(200, { ...sample, lat: 91 } as typeof sample), // not a latitude
    ownshipLine(250, { ...sample, headingTrue: Number.NaN } as typeof sample),
    '{"t":300,"o":"north"}',
    '{"t":350,"s":{"autopilot":{},"radios":{}}}', // half a slow state
    '{"t":400,"l":{"state":"flying"}}', // no such state
    slowLine(450, demoSlow()),
    ownshipLine(500, sample),
    '',
  ].join('\n');
  const read = parseRecording(text);
  assert.equal(read.skipped, 9);
  assert.deepEqual(read.events.map((event) => [event.t, event.type]), [[0, 'status'], [0, 'ownship'], [450, 'slow'], [500, 'ownship']]);
  assert.equal(read.durationMs, 500);
});

test('a file that is mostly something else is refused early, not read to its end', () => {
  // Found by review: ten million lines of rubbish after a good header kept the host busy for eleven
  // seconds, and a file of nothing but line ends was more than the program could hold.
  const sample = demoSample();
  assert.match(refusal(`${HEADER}\n${'x\n'.repeat(MAX_DAMAGED_LINES + 1)}`), /more than 1000 lines of this file cannot be read as a flight recording/);
  assert.match(refusal(`${HEADER}\n${'\n'.repeat(MAX_EMPTY_LINES + 1)}`), /not a UNS-XLS flight recording/);
  assert.match(refusal('\n'.repeat(MAX_EMPTY_LINES + 1)), /empty/);

  // Up to the limit a damaged file is still played for what it holds.
  const worn = parseRecording(`${HEADER}\n${ownshipLine(0, sample)}\n${'x\n'.repeat(MAX_DAMAGED_LINES)}${ownshipLine(50, sample)}\n`);
  assert.equal(worn.skipped, MAX_DAMAGED_LINES);
  assert.equal(worn.events.length, 2);
  const airy = parseRecording(`${HEADER}\n${'\n'.repeat(MAX_EMPTY_LINES - 1)}${ownshipLine(0, sample)}\n`);
  assert.equal(airy.skipped, 0, 'empty lines are nothing, not damage');
  assert.equal(airy.events.length, 1);

  // And the refusal comes at the limit, however much follows: 64 MB of line ends, 20 MB of rubbish.
  const started = performance.now();
  assert.match(refusal(`${HEADER}\n${'\n'.repeat(64 * 1024 * 1024)}`), /not a UNS-XLS flight recording/);
  assert.match(refusal(`${HEADER}\n${'x\n'.repeat(10 * 1024 * 1024)}`), /more than 1000 lines/);
  const took = performance.now() - started;
  assert.ok(took < 1500, `the two refusals took ${Math.round(took)} ms`);
});

test('a line too long to be a line of a recording is left out unread', () => {
  const sample = demoSample();
  const long = 'x'.repeat(MAX_LINE_LENGTH + 1);
  const read = parseRecording(`${HEADER}\n${ownshipLine(0, sample)}\n${long}\n${ownshipLine(50, sample)}`);
  assert.equal(read.events.length, 2);
  assert.equal(read.skipped, 1);
  assert.match(refusal(`${long}\n${HEADER}\n`), /not a UNS-XLS flight recording/, 'before the header there is nothing to leave it out of');
});

test('the other aircraft are written on lines of their own and read back; of very many those in the air come first', () => {
  const flight = demoFlight();
  const others: OtherAircraft[] = [
    { id: 10_485_761, lat: 34.123456, lon: -117.654321, altitudeFt: 9876.5, onGround: false, threat: 'ta' },
    { id: 40, lat: -34, lon: 151, altitudeFt: null, onGround: true, threat: null },
  ];
  const line = trafficLine(1300.4, others);
  assert.equal(line, '{"t":1300,"a":[[10485761,34.12346,-117.65432,9877,0,"ta"],[40,-34,151,null,1,null]]}');
  const events = [...flight.events.filter(({ t }) => t <= 1300), { t: 1300, type: 'traffic' as const, others }, { t: 1300, type: 'traffic' as const, others: [] }];
  const read = parseRecording(recordingText({ ...flight, events }));
  assert.equal(read.skipped, 0);
  assert.deepEqual(read.events.slice(-2), [
    { t: 1300, type: 'traffic', others: [{ id: 10_485_761, lat: 34.12346, lon: -117.65432, altitudeFt: 9877, onGround: false, threat: 'ta' }, { id: 40, lat: -34, lon: 151, altitudeFt: null, onGround: true, threat: null }] },
    { t: 1300, type: 'traffic', others: [] },
  ]);
  // Four hundred at a great airport, every other one parked: all that fly are there, and the line is not too long to be read.
  const many = Array.from({ length: 400 }, (_, id): OtherAircraft => ({ id: 16_000_000 + id, lat: 33.123456, lon: -117.123456, altitudeFt: 12_345, onGround: id % 2 === 0, threat: 'proximate' }));
  const long = trafficLine(99_999_999, many);
  assert.ok(long.length < 16_384, `${long.length} characters`);
  const [last] = parseRecording(`${recordingText({ ...flight, events: [] })}${long}\n`).events;
  assert.ok(last?.type === 'traffic');
  assert.deepEqual([last.others.length, last.others.filter(({ onGround }) => !onGround).length], [MOST_OTHERS_RECORDED, 200]);
  // A line made by hand may hold more than this program writes: no more than that are read.
  const crowd = `{"t":1,"a":[${Array.from({ length: 1000 }, (_, id) => `[${id},1,1]`).join(',')}]}`;
  assert.ok(crowd.length < MAX_LINE_LENGTH);
  const [crowded] = parseRecording(`${recordingText({ ...flight, events: [] })}${crowd}\n`).events;
  assert.equal(crowded?.type === 'traffic' && crowded.others.length, MOST_OTHERS_RECORDED);
  // What does not hold up is left out: a line that is no list, and an aircraft in it that is none.
  const odd = parseRecording(`${recordingText({ ...flight, events: [] })}{"t":1,"a":"no"}\n{"t":2,"a":[7,[1,99,0,0,0,null],[2,1,1,0,0,"friend"]]}\n`);
  assert.deepEqual([odd.skipped, odd.events], [1, [{ t: 2, type: 'traffic', others: [{ id: 2, lat: 1, lon: 1, altitudeFt: 0, onGround: false, threat: null }] }]]);
});

test('a line of a kind this version does not know is passed over and not held against the file', () => {
  // A later version may record more (traffic, say). Its files must still play here.
  const sample = demoSample();
  const later = '{"t":25,"x":{"traffic":[]}}\n'.repeat(MAX_DAMAGED_LINES * 3);
  const read = parseRecording(`${HEADER}\n${ownshipLine(0, sample)}\n${later}${ownshipLine(50, sample)}\n`);
  assert.equal(read.events.length, 2);
  assert.equal(read.skipped, 0);

  const lines = new RecordingLines();
  const label = (): string | undefined => lines.header?.label;
  assert.equal(label(), undefined, 'no header yet');
  assert.equal(lines.take(HEADER), null);
  assert.equal(label(), 'X-PLANE UDP');
  assert.equal(lines.take('{"t":25,"x":1}'), null);
  assert.equal(lines.take('{"t":25}'), null, 'a time and nothing else is damage');
  assert.deepEqual([lines.unknown, lines.skipped], [1, 1]);
  assert.equal(lines.take(ownshipLine(40, sample))?.type, 'ownship');
  assert.equal(lines.durationMs, 40);
  assert.throws(() => new RecordingLines().end(), /empty/);
});

test('a byte-order mark, Windows line ends and a last line without a line end are all read', () => {
  const sample = demoSample();
  const read = parseRecording(`\ufeff${[HEADER, statusLine(0, DEMO_LIVE), ownshipLine(0, sample), ownshipLine(50, sample)].join('\r\n')}`);
  assert.equal(read.skipped, 0);
  assert.deepEqual(read.events.map((event) => [event.t, event.type]), [[0, 'status'], [0, 'ownship'], [50, 'ownship']]);
});

test('time never runs backwards in a recording that says it does', () => {
  const sample = demoSample();
  const read = parseRecording([HEADER, ownshipLine(1000, sample), ownshipLine(400, sample), ownshipLine(1200, sample)].join('\n'));
  assert.deepEqual(read.events.map((event) => event.t), [1000, 1000, 1200]);
});

test('a header that names values this version does not know, or lacks some, is still read', () => {
  // A later version added `flapsDeg` at the end; an earlier one had no wind.
  const later = '{"format":"uns-xls-flight","version":1,"kind":"msfs","label":"MSFS","started":"","app":"9.9","ownship":["lat","lon","altitudeFt","headingTrue","headingMag","trackTrue","groundSpeedKt","paused","flapsDeg"]}';
  const read = parseRecording(`${later}\n{"t":10,"o":[10,20,3000,90,85,92,120,false,15]}\n`);
  assert.equal(read.skipped, 0);
  const event = read.events[0];
  assert.ok(event && event.type === 'ownship');
  assert.equal(event.sample.lat, 10);
  assert.equal(event.sample.groundSpeedKt, 120);
  assert.equal(event.sample.windKt, null, 'a value the file does not hold is unknown, not zero');
  assert.equal(event.sample.simTime, null);
  assert.equal(read.header.kind, 'msfs');

  // But a sample without a value the contract requires is no sample.
  const short = later.replace('"groundSpeedKt",', '');
  assert.equal(parseRecording(`${short}\n{"t":10,"o":[10,20,3000,90,85,92,false,15]}\n`).skipped, 1);
});

test('a recording far too long is cut off, not loaded whole', () => {
  // The real limit is a million events, about twelve hours of flight. Lines beyond the limit are counted as skipped.
  assert.equal(MAX_RECORDED_EVENTS, 1_000_000);
  const line = ownshipLine(0, demoSample());
  const read = parseRecording(`${HEADER}\n${`${line}\n`.repeat(250)}`, { maxEvents: 200 });
  assert.equal(read.events.length, 200);
  assert.equal(read.skipped, 50);
});

test('the replay cursor hands out each event once, when its time has come', () => {
  const cursor = new ReplayCursor(demoFlight());
  assert.equal(cursor.finished, false);
  // At time zero: the status, the first slow state and the first sample.
  assert.deepEqual(cursor.take(0).map((event) => event.type), ['status', 'slow', 'ownship']);
  assert.deepEqual(cursor.take(0), [], 'nothing twice');
  assert.deepEqual(cursor.take(99), []);
  assert.deepEqual(cursor.take(100).map((event) => event.t), [100]);
  // A replay that was held up gets everything it missed, in order.
  const late = cursor.take(1000);
  assert.deepEqual(late.map((event) => event.t), [200, 300, 400, 500, 600, 700, 800, 900, 1000, 1000]);
  assert.equal(late.at(-2)?.type, 'slow');
  cursor.take(1e9);
  assert.equal(cursor.finished, true);
  assert.deepEqual(cursor.take(2e9), []);
  cursor.rewind();
  assert.equal(cursor.take(0).length, 3);
});

test('a model can be recorded with a script that changes things as it flies', () => {
  const model = new FlightModel({ headingTrue: 0, tasKt: 120 });
  const flight = recordModel(model, {
    seconds: 4,
    rateHz: 20,
    onStep: (m, elapsed) => {
      if (elapsed >= 2) m.paused = true;
    },
  });
  assert.equal(flight.events.filter((event) => event.type === 'ownship').length, 81);
  const samples = flight.events.flatMap((event) => (event.type === 'ownship' ? [event.sample] : []));
  assert.equal(samples[39]?.paused, false);
  assert.equal(samples.at(-1)?.paused, true);
  assert.deepEqual(samples.at(-1)?.lat, samples[41]?.lat, 'nothing moved once it was paused');
});

// ------------------------------------------------- checks on outside values

test('a sample from outside is taken only if what it cannot do without is right; any other value that is not is left out', () => {
  const good = demoSample();
  assert.deepEqual(checkOwnshipSample(good), good);
  assert.deepEqual(checkOwnshipSample({ ...good, heightFt: null, windKt: null, windFromTrue: null, onGround: null, simTime: null })?.windKt, null);
  // Where the aircraft is, its headings, its track and ground speed, and whether the simulator is paused: without these, no sample.
  for (const bad of [
    null, 7, 'sample', [],
    { ...good, lat: '33' }, { ...good, lat: 90.01 }, { ...good, lon: -180.5 }, { ...good, lat: undefined }, { ...good, altitudeFt: Infinity },
    { ...good, headingTrue: -1 }, { ...good, headingMag: 361 }, { ...good, trackTrue: Number.NaN }, { ...good, groundSpeedKt: -3 }, { ...good, groundSpeedKt: Infinity },
    { ...good, paused: 'no' }, { ...good, paused: undefined },
  ]) {
    assert.equal(checkOwnshipSample(bad), null, JSON.stringify(bad));
  }
  // Everything else is left out when it cannot be right (it becomes "not known"), and the sample stands.
  for (const [key, value] of [
    ['onGround', 1], ['bankDeg', 200], ['pitchDeg', -91], ['tasKt', 'fast'], ['tasKt', 1e9], ['iasKt', Number.NaN], ['mach', -1], ['mach', 51],
    ['verticalSpeedFpm', 1e12], ['windKt', -1], ['windFromTrue', 361], ['heightFt', Infinity], ['simTime', 1e300], ['simTime', 'noon'],
  ] as const) {
    const checked = checkOwnshipSample({ ...good, [key]: value });
    assert.deepEqual(checked, { ...good, [key]: null }, `${key} = ${String(value)}`);
  }
  assert.equal(checkOwnshipSample({ ...good, tasKt: -12, iasKt: -12 })?.tasKt, -12, 'an aircraft can be pushed backwards');
  assert.equal(checkOwnshipSample({ ...good, altitudeFt: 1_300_000 })?.altitudeFt, 1_300_000, 'and a simulator will fly a spacecraft');
  assert.equal(checkOwnshipSample({ ...good, headingTrue: 360 })?.headingTrue, 0, '360 is brought back to 0');
});

test('the same for the slow state and the link status', () => {
  const good = demoSlow();
  assert.deepEqual(checkSlowState(good), good);
  // Not a slow state at all:
  assert.equal(checkSlowState({ ...good, radios: { ...good.radios, comMhz: [121.5] } }), null);
  assert.equal(checkSlowState({ autopilot: good.autopilot }), null);
  assert.equal(checkSlowState('radios'), null);
  // One value that cannot be right is left out; the others stand.
  assert.deepEqual(checkSlowState({ ...good, radios: { ...good.radios, transponderCode: 99_999 } }), { ...good, radios: { ...good.radios, transponderCode: null } });
  assert.deepEqual(checkSlowState({ ...good, radios: { ...good.radios, comMhz: [121.5, 9000] } })?.radios.comMhz, [121.5, null]);
  assert.deepEqual(checkSlowState({ ...good, autopilot: { ...good.autopilot, engaged: 'yes', headingBugMag: 400 } })?.autopilot, { ...good.autopilot, engaged: null, headingBugMag: null });
  // The bank limit of the simulator's autopilot: older recordings do not have it, and no bank at all is no limit.
  const { bankLimitDeg, ...before } = good.autopilot;
  assert.equal(bankLimitDeg, 25);
  assert.deepEqual(checkSlowState({ ...good, autopilot: before }), { ...good, autopilot: { ...before, bankLimitDeg: null } });
  for (const [given, kept] of [[25, 25], [22.94, 22.9], [1, 1], [90, 90], [0, null], [0.9, null], [91, null], ['steep', null]] as const) assert.equal(checkSlowState({ ...good, autopilot: { ...good.autopilot, bankLimitDeg: given } })?.autopilot.bankLimitDeg, kept, `${given}`);
  assert.equal(checkSlowState({ ...good, aircraft: { title: 'x'.repeat(301), type: 7 } })?.aircraft.title?.length, 300, 'text without end is cut');
  assert.equal(checkSlowState({ ...good, aircraft: { title: 'x'.repeat(301), type: 7 } })?.aircraft.type, null);

  assert.deepEqual(checkLinkStatus(DEMO_LIVE), DEMO_LIVE);
  assert.equal(checkLinkStatus({ ...DEMO_LIVE, state: 'excellent' }), null);
  assert.equal(checkLinkStatus({ ...DEMO_LIVE, detail: 7 }), null);
  assert.equal(checkLinkStatus({ ...DEMO_LIVE, detail: 'd'.repeat(301) }), null);
  assert.equal(checkLinkStatus({ ...DEMO_LIVE, address: 'a'.repeat(301) })?.address?.length, 300);
  assert.equal(checkLinkStatus({ ...DEMO_LIVE, simulator: 12 })?.simulator, null);
});

// ---------------------------------------------------------------- the feed

test('the feed knows whether the simulator has spoken of the aircraft since the link was last away', () => {
  let now = 1000;
  const feed = new SimFeed(() => now);
  assert.equal(feed.heardSinceLive, false);
  feed.attach(DEMO_LINK);
  feed.acceptStatus(DEMO_LIVE);
  feed.acceptOwnship(demoSample());
  assert.equal(feed.state, 'live');
  assert.equal(feed.heardSinceLive, false, 'samples alone do not say which aircraft this is');
  feed.acceptSlow(demoSlow());
  assert.equal(feed.heardSinceLive, true);

  // The link says that it has lost the simulator, and finds it again: what it said of the aircraft before is from before.
  feed.acceptStatus({ ...DEMO_LIVE, state: 'stale' });
  assert.equal(feed.heardSinceLive, false);
  feed.acceptStatus(DEMO_LIVE);
  feed.acceptOwnship(demoSample());
  assert.equal(feed.state, 'live');
  assert.equal(feed.heardSinceLive, false);
  feed.acceptSlow(demoSlow());
  assert.equal(feed.heardSinceLive, true);

  // A link that calls itself live and sends nothing for too long was away all the same.
  now += OWNSHIP_MAX_AGE_MS + 1;
  assert.equal(feed.heardSinceLive, false, 'not while nothing arrives');
  feed.acceptOwnship(demoSample());
  assert.equal(feed.state, 'live');
  assert.equal(feed.heardSinceLive, false, 'nor when samples come again, until the simulator has said so again');
  feed.acceptSlow(demoSlow());
  assert.equal(feed.heardSinceLive, true);
  // A gap that is no silence changes nothing.
  now += OWNSHIP_MAX_AGE_MS;
  feed.acceptOwnship(demoSample());
  assert.equal(feed.heardSinceLive, true);

  // A slow state from a link that is not live says nothing of now; and another link starts from nothing.
  feed.acceptStatus({ ...DEMO_LIVE, state: 'connecting' });
  feed.acceptSlow(demoSlow());
  feed.acceptStatus(DEMO_LIVE);
  feed.acceptOwnship(demoSample());
  assert.equal(feed.heardSinceLive, false);
  feed.acceptSlow(demoSlow());
  assert.equal(feed.heardSinceLive, true);
  feed.attach(DEMO_LINK);
  assert.equal(feed.heardSinceLive, false);
});

test('the feed believes a link only while it is attached, live, and sending', () => {
  let now = 1000;
  const feed = new SimFeed(() => now);
  assert.equal(feed.state, 'disconnected');
  assert.deepEqual(feed.status, NOT_CONNECTED);

  // Nothing attached: whatever arrives is from a link that has gone, and is dropped.
  feed.acceptStatus(DEMO_LIVE);
  feed.acceptOwnship(demoSample());
  assert.equal(feed.state, 'disconnected');
  assert.equal(feed.lastOwnship, null);

  feed.attach(DEMO_LINK);
  assert.equal(feed.state, 'disconnected', 'attached, but the link has not said anything');
  feed.acceptStatus({ ...DEMO_LIVE, state: 'connecting' });
  assert.equal(feed.state, 'connecting');
  feed.acceptStatus(DEMO_LIVE);
  assert.equal(feed.state, 'connecting', 'live by its own account, but no sample has come');
  assert.equal(feed.ownship, null);

  feed.acceptSlow(demoSlow());
  feed.acceptOwnship(demoSample());
  assert.equal(feed.state, 'live');
  assert.notEqual(feed.ownship, null);
  assert.notEqual(feed.slow, null);

  now += 3000;
  assert.equal(feed.state, 'live', 'three seconds old is still accepted');
  now += 1;
  assert.equal(feed.state, 'stale');
  assert.equal(feed.ownship, null);
  assert.equal(feed.slow, null, 'old radio frequencies are not current either');
  assert.notEqual(feed.lastOwnship, null, 'the last sample is still there for whoever asks for the last one');

  feed.acceptOwnship(demoSample());
  assert.equal(feed.state, 'live');

  // A link that reconnects starts its slow state afresh.
  feed.acceptStatus({ ...DEMO_LIVE, state: 'connecting' });
  feed.acceptStatus(DEMO_LIVE);
  feed.acceptOwnship(demoSample());
  assert.equal(feed.slow, null);

  // Another link: nothing of the old one is kept.
  feed.attach({ kind: 'msfs', label: 'MSFS' });
  assert.equal(feed.state, 'disconnected');
  assert.equal(feed.lastOwnship, null);
  assert.deepEqual(feed.link, { kind: 'msfs', label: 'MSFS' });
});

test('a link that finds out what it is can say so with its status', () => {
  const feed = new SimFeed(() => 0);
  feed.attach({ kind: 'xplane', label: 'AUTO' });
  feed.acceptStatus({ ...DEMO_LIVE, state: 'connecting' });
  feed.acceptOwnship(demoSample());
  feed.acceptStatus(DEMO_LIVE, { kind: 'msfs', label: 'MSFS SIMCONNECT' });
  assert.deepEqual(feed.link, { kind: 'msfs', label: 'MSFS SIMCONNECT' });
  assert.equal(feed.state, 'live', 'and what it had delivered is kept');
});
