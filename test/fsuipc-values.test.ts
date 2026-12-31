/**
 * What the link makes of FSUIPC's table (src/host/simlink/fsuipc-values.ts and fsuipc-track.ts), against a table that is
 * filled by FSUIPC's own documents (test/support/fake-fsuipc.ts) and against numbers taken from those documents.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { advance, turnAngle, wrap360 } from '../src/core/geo/course.ts';
import type { OwnshipSample } from '../src/core/sim/types.ts';
import { GroundTrack } from '../src/host/simlink/fsuipc-track.ts';
import type { OffsetRange } from '../src/host/simlink/fsuipc-values.ts';
import {
  bugDegrees, bugParts, bytesOf, comMegahertz, FAST, fsuipcVersion, kilohertz, megahertz, OffsetTable, readAbout, readFast, readSlow, readTraffic, simulatorOf, SLOW, TRAFFIC,
} from '../src/host/simlink/fsuipc-values.ts';
import { canRead } from '../src/host/simlink/fsuipc-bridge.ts';
import { FsuipcTable } from './support/fake-fsuipc.ts';
import { demoModel } from './support/sim.ts';

const fetched = (table: FsuipcTable, ranges: readonly OffsetRange[]): OffsetTable =>
  new OffsetTable(ranges, new Uint8Array(Buffer.concat(ranges.map(({ offset, size }) => table.bytes.subarray(offset, offset + size)))));
const near = (actual: number | null | undefined, expected: number, within: number, what: string): void => {
  assert.ok(actual !== null && actual !== undefined && Math.abs(actual - expected) <= within, `${what}: ${String(actual)} is not within ${within} of ${expected}`);
};
const base = (): OwnshipSample => demoModel().sample();

test('the aircraft, in every quarter of the earth and in every attitude', () => {
  const table = new FsuipcTable();
  for (const [lat, lon] of [[33.94, -117.205], [-33.9461, 151.1772], [64.13, -21.94], [-54.84, -68.29], [0.5, 179.99], [89.5, -179.99]] as const) {
    for (const [headingTrue, variation, trackTrue] of [[0, 12, 3], [359.9, -14.5, 351], [181, 0, 170], [92.25, 179, 100]] as const) {
      const sample: OwnshipSample = {
        ...base(), lat, lon, headingTrue, headingMag: wrap360(headingTrue - variation), trackTrue, altitudeFt: lat < 0 ? -45.5 : 41_000.25, heightFt: 1234.5, bankDeg: lat < 0 ? -31.5 : 24.75, pitchDeg: lat < 0 ? 7.5 : -3.25,
        verticalSpeedFpm: lat < 0 ? 2300 : -1800, groundSpeedKt: 487.3, tasKt: 455.5, iasKt: 251.25, mach: 0.782, windFromTrue: wrap360(headingTrue + 40), windKt: 63.7, onGround: lat < 0,
      };
      table.aircraft(sample);
      const { aircraft, movement } = readFast(fetched(table, FAST));
      assert.ok(aircraft !== null);
      const what = `at ${lat} ${lon} heading ${headingTrue}`;
      near(aircraft.lat, lat, 1e-9, what);
      near(aircraft.lon, lon, 1e-9, what);
      near(aircraft.altitudeFt, sample.altitudeFt, 0.001, what);
      near(aircraft.heightFt, 1234.5, 0.02, what);
      near(turnAngle(aircraft.headingTrue, headingTrue), 0, 1e-6, what);
      near(turnAngle(aircraft.headingMag, sample.headingMag), 0, 0.003, what);
      for (const [key, within] of [['groundSpeedKt', 0.001], ['tasKt', 0.01], ['iasKt', 0.01], ['mach', 0.0001], ['verticalSpeedFpm', 0.5], ['bankDeg', 1e-6], ['pitchDeg', 1e-6], ['windKt', 0.001]] as const) near(aircraft[key], Number(sample[key]), within, `${what}, ${key}`);
      near(turnAngle(aircraft.windFromTrue ?? 0, sample.windFromTrue ?? 0), 0, 0.001, what);
      assert.deepEqual([aircraft.onGround, aircraft.paused], [lat < 0, false]);
      near(turnAngle(movement.gpsTrackTrue ?? 0, trackTrue), 0, 0.003, what);
      near(turnAngle((Math.atan2(movement.velocity.east, movement.velocity.north) * 180) / Math.PI, trackTrue), 0, 1e-6, what);
    }
  }
});

test('the numbers of FSUIPC\'s documents: 100 degrees on the bug read 18204, one circle of heading is all of 32 bits, west is negative', () => {
  const table = new FsuipcTable();
  table.aircraft(base());
  table.bytes.writeUInt16LE(18_204, 0x07cc);
  table.bytes.writeUInt32LE(0xc000_0000, 0x0580);
  table.bytes.writeInt16LE(-2549, 0x02a0); // 14 degrees west
  const { aircraft, autopilot } = readFast(fetched(table, FAST));
  assert.equal(autopilot.headingBugMag, 100);
  assert.equal(aircraft?.headingTrue, 270);
  near(aircraft?.headingMag, 284, 0.01, 'magnetic is true less the variation');
});

test('every heading is set so that it is that heading, whether FSUIPC rounds or leaves off what is over, and is read back as set', () => {
  for (let degrees = 0; degrees < 360; degrees++) {
    for (const asked of [degrees, degrees + 0.49, degrees - 0.49, degrees + 360, degrees - 360]) {
      const parts = bugParts(asked);
      assert.ok(Number.isInteger(parts) && parts >= 0 && parts < 65_536);
      assert.deepEqual([Math.floor((parts * 360) / 65_536), Math.round((parts * 360) / 65_536) % 360], [degrees, degrees], `${asked}`);
    }
    // The simulator's whole degree in FSUIPC's parts, cut off or rounded.
    assert.deepEqual([bugDegrees(Math.floor((degrees * 65_536) / 360)), bugDegrees(Math.round((degrees * 65_536) / 360))], [degrees, degrees]);
  }
  // A bug that keeps fractions is read with them.
  near(bugDegrees(Math.round((123.5 * 65_536) / 360)), 123.5, 0.006, 'half a degree');
  assert.deepEqual([bugDegrees(65_530), bugDegrees(65_535), bugDegrees(0)], [359.97, 0, 0]);
});

test('no aircraft: at the simulator\'s menu, or with numbers that are none', () => {
  const table = new FsuipcTable();
  assert.equal(readFast(fetched(table, FAST)).aircraft, null, 'nought north, nought east');
  table.aircraft(base());
  assert.notEqual(readFast(fetched(table, FAST)).aircraft, null);
  table.bytes.writeBigInt64LE(BigInt(2) ** BigInt(62), 0x0560);
  assert.equal(readFast(fetched(table, FAST)).aircraft, null, 'beyond the pole');
  table.aircraft({ ...base(), altitudeFt: 5_000_000 });
  assert.equal(readFast(fetched(table, FAST)).aircraft, null, 'above everything');
  // Off the coast of Africa, but not at nought; on the equator, and on the meridian of Greenwich: aircraft like any other.
  for (const [lat, lon] of [[0.02, 0], [0, 0.02], [0, 36.9], [0, -78.5], [51.48, 0]] as const) {
    table.aircraft({ ...base(), lat, lon });
    assert.notEqual(readFast(fetched(table, FAST)).aircraft, null, `${lat} ${lon}`);
  }
});

test('the pause: a flag, of which FSUIPC 7 has several', () => {
  const table = new FsuipcTable();
  for (const [flags, paused] of [[0, false], [1, true], [4, true], [8, true], [16, true], [12, true]] as const) {
    table.aircraft(base());
    table.bytes.writeUInt16LE(flags, 0x0264);
    assert.equal(readFast(fetched(table, FAST)).aircraft?.paused, paused, `flags ${flags}`);
  }
  table.aircraft(base());
  table.bytes.writeUInt8(1, 0x3365);
  assert.equal(readFast(fetched(table, FAST)).aircraft?.paused, false, 'a menu is open, and the aircraft flies on');
});

test('the wind: the finer of two forms, unless it is not there', () => {
  const table = new FsuipcTable();
  const wind = (): Array<number | null | undefined> => {
    const { aircraft } = readFast(fetched(table, FAST));
    return [aircraft?.windFromTrue, aircraft?.windKt];
  };
  table.aircraft({ ...base(), windFromTrue: 217.4, windKt: 18.6 });
  near(wind()[0], 217.4, 1e-6, 'from');
  near(wind()[1], 18.6, 1e-6, 'knots');
  table.bytes.fill(0, 0x3488, 0x3498);
  near(wind()[0], 217.4, 0.006, 'from, by the older form');
  assert.equal(wind()[1], 19);
  table.aircraft({ ...base(), windFromTrue: 0, windKt: 0 });
  assert.deepEqual(wind(), [0, 0]);
  table.aircraft({ ...base(), windFromTrue: 90, windKt: 20 });
  table.bytes.writeDoubleLE(Number.NaN, 0x3490);
  assert.equal(wind()[1], 20, 'a number that is none does not get through');
  // The finer form says something else than the older one: then it is not what it is taken for.
  for (const [from, kt] of [[270, 20], [94, 20], [90, 23], [-90, 20]] as const) {
    table.aircraft({ ...base(), windFromTrue: 90, windKt: 20 });
    table.bytes.writeDoubleLE((kt * 1852) / 3600, 0x3488);
    table.bytes.writeDoubleLE(from, 0x3490);
    assert.deepEqual(wind(), [90, 20], `${from} at ${kt}`);
  }
});

test('the date and time in UTC, and how fast it runs', () => {
  const table = new FsuipcTable();
  const time = (): ReturnType<typeof readFast>['time'] => readFast(fetched(table, FAST)).time;
  table.time(Date.UTC(2026, 11, 31, 23, 59, 58), 4);
  assert.deepEqual(time(), { utc: Date.UTC(2026, 11, 31, 23, 59, 58), rate: 4 });
  table.time(Date.UTC(2028, 1, 29, 0, 0, 0), 0.25);
  assert.deepEqual(time(), { utc: Date.UTC(2028, 1, 29), rate: 0.25 });
  for (const [offset, value] of [[0x023b, 24], [0x023c, 60], [0x023a, 60], [0x0242, 0], [0x0242, 13], [0x023d, 0], [0x023d, 32]] as const) {
    table.time(Date.UTC(2026, 5, 15, 12, 0, 0));
    table.bytes.writeUInt8(value, offset);
    assert.equal(time(), null, `${value} at ${offset.toString(16)}`);
  }
  table.time(Date.UTC(2026, 5, 15, 12, 0, 0), 0);
  assert.equal(time()?.rate, 1, 'a rate of nought is not known');
});

test('FSUIPC\'s version and the simulator, for every one there is', () => {
  assert.deepEqual([0x5151_0000, 0x5160_0000, 0x6202_0000, 0x7212_0000, 0x7510_0000, 0x7506_0004, 0x4963_0001].map(fsuipcVersion), ['5.151', '5.160', '6.2.2', '7.2.12', '7.5.10', '7.5.6d', '4.963a']);
  assert.deepEqual([0, 0xabcd_0000, 0x0000_0005].map(fsuipcVersion), [null, null, null]);
  assert.deepEqual(
    [[12, 40], [12, 45], [12, 50], [12, 54], [12, 0], [10, 34], [13, 110], [14, 121], [13, 121], [8, 4], [8, 107], [9, 0], [99, 3]].map(([kind = 0, release = 0]) => simulatorOf(kind, release).name),
    ['Prepar3D v4.0', 'Prepar3D v4.5', 'Prepar3D v5.0', 'Prepar3D v5.4', 'Prepar3D', 'Prepar3D v3.4', 'MSFS 2020', 'MSFS 2024', 'MSFS 2024', 'FSX', 'FSX Steam Edition', 'ESP', 'simulator 99'],
  );
  const table = new FsuipcTable();
  const about = (): ReturnType<typeof readAbout> => readAbout(fetched(table, FAST));
  table.about(0x7510_0000, 14, 121);
  assert.deepEqual(about(), { version: '7.5.10', simulator: 'msfs', name: 'MSFS 2024' });
  // FSUIPC 7 without its simulator: not yet there, and gone again. The rest of the table is as it was.
  table.about(0x7510_0000, 0, 0);
  assert.equal(about(), null);
  table.about(0x7212_0000, 13, 0);
  assert.equal(about(), null);
  // Prepar3D that does not say its release is there all the same.
  table.about(0x5122_0000, 12, 0);
  assert.equal(about()?.simulator, 'prepar3d');
  table.bytes.writeUInt16LE(0, 0x330a);
  assert.equal(about(), null, 'without the pattern nothing of it holds');
});

test('the radios: digits for figures, and what those leave off', () => {
  assert.deepEqual([0x2345, 0x1802, 0x1807, 0x1800, 0x3697, 0x0800, 0x1345].map(megahertz), [123.45, 118.025, 118.075, 118, 136.975, 108, 113.45]);
  assert.deepEqual([0, 0x0799, 0x3700, 0x1a00, 0xffff].map(megahertz), [null, null, null, null, null]);
  assert.deepEqual([[0x0234, 0x0105], [0x0350, 0x0000], [0x0000, 0x0100], [0x0000, 0x0000], [0x0234, 0x0a00], [0x0fff, 0]].map(([main = 0, extended = 0]) => kilohertz(main, extended)), [1234.5, 350, 1000, null, null, null]);
  // The place in hertz has the digits of an 8.33 kHz channel. It is taken only if it is the same frequency.
  assert.deepEqual([comMegahertz(0x2280, 122_805_000), comMegahertz(0x2280, 122_800_000), comMegahertz(0x2280, 0), comMegahertz(0x2280, 121_500_000), comMegahertz(0, 122_805_000)], [122.805, 122.8, 122.8, 122.8, null]);

  const table = new FsuipcTable();
  table.radios({ com1: 0x2345, com2: 0x2150, nav1: 0x1030, nav2: 0x1795, adf: 0x0396, adfExtended: 0x0005, transponder: 0x0421 });
  table.text(0x3500, 24, 'C172');
  const slow = readSlow(fetched(table, SLOW), { engaged: true, headingMode: false, headingBugMag: 12 });
  assert.deepEqual(slow, {
    autopilot: { engaged: true, headingMode: false, headingBugMag: 12, bankLimitDeg: null },
    radios: { comMhz: [123.45, 121.5], navMhz: [110.3, 117.95], adfKhz: 396.5, transponderCode: 421 },
    aircraft: { title: null, type: 'C172' },
  });
  // The most bank of the simulator's autopilot, where it is one.
  for (const [value, limit] of [[25, 25], [10, 10], [0, null], [-5, null], [91, null]] as const) {
    table.bytes.writeInt32LE(value, 0x2e04);
    assert.equal(readSlow(fetched(table, SLOW), slow.autopilot).autopilot.bankLimitDeg, limit, String(value));
  }
  // A name in the letters of Windows, and one without an end.
  table.bytes.fill(0x41, 0x3d00, 0x3e00);
  assert.equal(readSlow(fetched(table, SLOW), slow.autopilot).aircraft.title?.length, 200);
  table.text(0x3d00, 256, 'D\u00e9monstrateur');
  assert.equal(readSlow(fetched(table, SLOW), slow.autopilot).aircraft.title, 'D\u00e9monstrateur');
});

test('the other aircraft: both tables, their empty places, and a table of another make', () => {
  const table = new FsuipcTable();
  assert.deepEqual(readTraffic(fetched(table, TRAFFIC)), [], 'a table that has never been filled');
  const some = [
    { id: 0xffff_ff01, lat: 33.5, lon: -117.25, altitudeFt: 12_000, onGround: false },
    { id: 0xffff_ff02, lat: -10.25, lon: 100.5, altitudeFt: 300, onGround: false },
    { id: 9, lat: 33.675, lon: -117.868, altitudeFt: 56, onGround: true },
  ];
  table.others(some);
  const read = readTraffic(fetched(table, TRAFFIC));
  assert.deepEqual(read.map(({ id, altitudeFt, onGround, threat }) => ({ id, altitudeFt, onGround, threat })).sort((a, b) => a.id - b.id), some.map(({ id, altitudeFt, onGround }) => ({ id, altitudeFt, onGround, threat: null })).sort((a, b) => a.id - b.id));
  near(read.find(({ id }) => id === 9)?.lat, 33.675, 1e-5, 'as near as four bytes hold it');
  // A place that is empty again still has what was in it, but for its number.
  table.bytes.writeUInt32LE(0, 0xf080);
  assert.equal(readTraffic(fetched(table, TRAFFIC)).length, 2);
  table.bytes.writeFloatLE(Number.NaN, 0xf080 + 40 + 4);
  assert.equal(readTraffic(fetched(table, TRAFFIC)).length, 1);
  table.bytes.writeUInt16LE(48, 0xe000);
  assert.equal(readTraffic(fetched(table, TRAFFIC)).length, 0, 'entries of another length are not guessed at');
  // As many as there is room for.
  table.others(Array.from({ length: 96 }, (_, index) => ({ id: index + 1, lat: 40 + index / 100, lon: -100, altitudeFt: 5000, onGround: false })));
  assert.equal(readTraffic(fetched(table, TRAFFIC)).length, 96);
});

test('what is asked for in one go fits into one question, and only what was asked for can be read', () => {
  for (const ranges of [FAST, SLOW, TRAFFIC]) assert.ok(canRead(ranges), `${bytesOf(ranges)} bytes in ${ranges.length} stretches`);
  const table = fetched(new FsuipcTable(), SLOW);
  assert.throws(() => table.u16(0x0560), /offset 560 was not fetched/);
  assert.throws(() => table.u32(0x3118), /not fetched/, 'half of it was');
  assert.throws(() => new OffsetTable(SLOW, new Uint8Array(3)), /3 bytes/);
  assert.equal(new OffsetTable([{ offset: 0x3304, size: 2 }, { offset: 0x0264, size: 1 }], new Uint8Array([1, 0xab, 3])).dump(), '3304=01AB 0264=03');
});

// ---------------------------------------------------------------- the track

/** An aircraft that flies a track for some seconds, and what is made of what FSUIPC says of it. The first word of FSUIPC's comes after a second. */
function flown(trackTrue: number, seconds: number, how: { north?: number; east?: number; exchanged?: boolean; gps?: number | null; speed?: number; sample?: GroundTrack; from?: number; kt?: number } = {}): { track: GroundTrack; last: number; all: number[] } {
  const track = how.sample ?? new GroundTrack();
  const kt = how.kt ?? 150;
  const all: number[] = [];
  const start = { lat: 45, lon: -100 };
  for (let ms = 0; ms <= seconds * 1000; ms += 50) {
    const size = (how.speed ?? kt) * 1.687_81;
    const rad = (trackTrue * Math.PI) / 180;
    const [north, east] = [size * Math.cos(rad) * (how.north ?? 1), size * Math.sin(rad) * (how.east ?? 1)];
    all.push(track.read({
      position: advance(start, trackTrue, (kt * ms) / 3_600_000), headingTrue: wrap360(trackTrue + 8), groundSpeedKt: kt,
      velocity: how.exchanged === true ? { north: east, east: north } : { north, east }, gpsTrackTrue: how.gps === undefined ? trackTrue : how.gps,
    }, (how.from ?? 0) + ms));
  }
  return { track, last: all.at(-1) ?? Number.NaN, all };
}

test('the track over the ground is that of the velocity, in every direction, from the first moment', () => {
  for (const direction of [0, 45, 90, 135, 180, 225, 270, 315, 359]) {
    const { track, all } = flown(direction, 3);
    for (const each of all) near(turnAngle(each, direction), 0, 0.01, `${direction}`);
    assert.deepEqual([track.source, track.turnedRound], ['velocity', []]);
  }
});

test('a simulator that counts an axis the other way is found out within two seconds of flight, and stays found out', () => {
  for (const [north, east, words] of [[-1, 1, ['north-south']], [1, -1, ['east-west']], [-1, -1, ['north-south', 'east-west']]] as const) {
    for (const direction of [40, 130, 220, 310]) {
      const { track, all } = flown(direction, 4, { north, east });
      assert.deepEqual(track.turnedRound, words, `${direction}`);
      for (const each of all.slice(40)) near(turnAngle(each, direction), 0, 0.01, `${direction}`);
      // Then along one axis alone, where nothing is to be judged of the other: it is remembered.
      const along = flown(east < 0 ? 90 : 180, 2, { north, east, sample: track, from: 10_000 });
      near(turnAngle(along.last, east < 0 ? 90 : 180), 0, 0.01, 'and straight along the axis');
    }
  }
});

test('straight along one axis the other one is not judged: a breath of side wind says nothing of its sign', () => {
  const { track } = flown(3, 5, { east: 1 });
  assert.deepEqual(track.turnedRound, []);
  // Five degrees off the axis is not enough to say of the sign that it is wrong. But the two together do not go with the position.
  for (const [off, gps, source] of [[5, 5, 'gps'], [14, 14, 'gps'], [5, null, 'movement'], [14, null, 'movement']] as const) {
    const { track: other, last } = flown(off, 5, { east: -1, gps });
    assert.deepEqual([other.turnedRound, other.source], [[], source], `${off} degrees off, GPS ${gps}`);
    near(turnAngle(last, off), 0, 0.1, `${off} degrees off, GPS ${gps}`);
    const { track: turned, last: after } = flown(60, 3, { east: -1, sample: other, from: 10_000 });
    near(turnAngle(after, 60), 0, 0.01, 'when the aircraft has turned');
    assert.deepEqual([turned.turnedRound, turned.source], [['east-west'], 'velocity']);
  }
});

test('axes that are exchanged: neither sign is wrong, and the velocity is not used', () => {
  // On these courses no axis goes the wrong way: only the two together give it away.
  for (const [direction, gps, source] of [[20, 20, 'gps'], [70, 70, 'gps'], [200, null, 'movement'], [250, null, 'movement']] as const) {
    const { track, all } = flown(direction, 4, { exchanged: true, gps });
    assert.deepEqual([track.source, track.turnedRound], [source, []], `${direction}`);
    for (const each of all.slice(40)) near(turnAngle(each, direction), 0, 0.1, `${direction}`);
  }
});

test('a turn as tight as an aircraft makes it is no reason to doubt the velocity', () => {
  const track = new GroundTrack();
  let position = { lat: 45, lon: -100 };
  let direction = 10;
  // Six degrees a second, twice as fast as the usual turn, all the way round and more.
  for (let ms = 0; ms < 80_000; ms += 50) {
    position = advance(position, direction, (120 * 50) / 3_600_000);
    direction = wrap360(direction + 0.3);
    const size = 120 * 1.687_81;
    const rad = (direction * Math.PI) / 180;
    const read = track.read({ position, headingTrue: direction, groundSpeedKt: 120, velocity: { north: size * Math.cos(rad), east: size * Math.sin(rad) }, gpsTrackTrue: null }, ms);
    assert.equal(track.source, 'velocity', `after ${ms} ms`);
    near(turnAngle(read, direction), 0, 0.01, `after ${ms} ms`);
  }
  assert.deepEqual(track.turnedRound, []);
});

test('without a velocity that agrees with the ground speed: the GPS, if it goes with the position; and else the position alone', () => {
  const { track, last } = flown(70, 3, { speed: 0 });
  assert.equal(track.source, 'gps');
  near(turnAngle(last, 70), 0, 0.01, 'by the GPS');
  const wrong = flown(70, 4, { speed: 0, gps: 250 });
  assert.equal(wrong.track.source, 'movement', 'a GPS that says the opposite');
  near(turnAngle(wrong.last, 70), 0, 0.1, 'by the position');
  const none = flown(200, 4, { speed: 60, gps: null });
  assert.equal(none.track.source, 'movement');
  near(turnAngle(none.last, 200), 0, 0.1, 'by the position');
  near(turnAngle(none.all[0] ?? 0, 208), 0, 0.01, 'in the first second there is only the heading');
  // Velocities that are no numbers.
  const odd = new GroundTrack();
  assert.equal(odd.read({ position: { lat: 1, lon: 1 }, headingTrue: 33, groundSpeedKt: 100, velocity: { north: Number.NaN, east: Number.POSITIVE_INFINITY }, gpsTrackTrue: null }, 0), 33);
});

test('an aircraft that stands is given its heading; one that is put elsewhere, or not heard of for a while, is not turned round for it', () => {
  const standing = flown(120, 2, { kt: 0.4 });
  assert.equal(standing.track.source, 'heading');
  near(turnAngle(standing.last, 128), 0, 1e-9, 'its heading');
  const { track } = flown(45, 3);
  // Two hundred miles back in one leap, and on.
  for (let ms = 0; ms < 500; ms += 50) track.read({ position: advance({ lat: 42, lon: -102 }, 45, ms / 24_000), headingTrue: 45, groundSpeedKt: 150, velocity: { north: 179, east: 179 }, gpsTrackTrue: 45 }, 3050 + ms);
  assert.deepEqual(track.turnedRound, []);
  const later = flown(45, 2, { sample: track, from: 60_000 });
  assert.deepEqual([later.track.turnedRound, later.track.source], [[], 'velocity']);
  // After a minute without a word the way from the last place says nothing of the direction now.
  const gone = new GroundTrack();
  const at = (position: { lat: number; lon: number }, now: number): number => gone.read({ position, headingTrue: 77, groundSpeedKt: 150, velocity: { north: 0, east: 0 }, gpsTrackTrue: null }, now);
  const from = { lat: 45, lon: -100 };
  at(from, 0);
  assert.equal(at(advance(from, 180, 2.5), 60_000), 77, 'the heading, for want of anything better');
  near(turnAngle(at(advance(advance(from, 180, 2.5), 90, 0.05), 61_100), 90), 0, 0.1, 'and a second later the way it goes');
});
