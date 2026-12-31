/**
 * What a simulator says of the world round the aircraft, and what the map gauge's wires
 * carry of it: the other aircraft followed from one report to the next, the traffic
 * computer that judges them, and the rain put together into a radar picture
 * (src/core/sensors).
 *
 * Near the equator a degree is sixty miles both ways, so places and speeds are worked out
 * here by hand. TCAS's own thresholds are tested in world.test.ts.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { RadarPicture } from '../src/core/bus/sensors.ts';
import { NOT_SEEN, rainAt } from '../src/core/bus/sensors.ts';
import { turnAngle } from '../src/core/geo/course.ts';
import { FlightClock } from '../src/core/sensors/flight-clock.ts';
import { FILLING_EVERY_MS, LEAST_RATIO, PICTURE_EVERY_MS, RadarMosaic, rainLevel } from '../src/core/sensors/radar-mosaic.ts';
import { NO_REPORT_MS, Surroundings } from '../src/core/sensors/surroundings.ts';
import { Tracks } from '../src/core/sensors/tracks.ts';
import type { OtherInFlight, OwnAircraft } from '../src/core/sensors/traffic-computer.ts';
import { TrafficComputer } from '../src/core/sensors/traffic-computer.ts';
import type { OtherAircraft, OwnshipSample } from '../src/core/sim/types.ts';
import { checkOtherAircraft } from '../src/core/sim/types.ts';
import { demoSample } from './support/sim.ts';

/** On a sphere a mile along the equator, or along a meridian, is a sixtieth of a degree, within a fifth of a percent. */
const MILE = 1 / 60;
const near = (actual: number, expected: number, within: number, what: string): void => assert.ok(Math.abs(actual - expected) <= within, `${what}: ${actual}, not ${expected}`);

const plane = (more: Partial<OtherAircraft> = {}): OtherAircraft => ({ id: 7, lat: 0, lon: 0, altitudeFt: 8000, onGround: false, threat: null, ...more });

// ---------------------------------------------------------- the time that is flown

/** So many steps of a twentieth of a second in the room, and of so much in the simulator's world. */
function run(clock: FlightClock, from: { world: number; room: number }, steps: number, world: number, paused = false): number {
  let passed = 0;
  for (let step = 0; step < steps; step++) {
    from.room += 50;
    from.world += world;
    passed += clock.read(from.world, from.room, paused);
  }
  return passed;
}

test('the flown time is the simulated world\'s: it stands in a pause, runs fast with it, and between two readings runs on', () => {
  const clock = new FlightClock();
  assert.deepEqual([clock.running, clock.at(5000)], [false, 0]);
  const now = { world: 7_000_000, room: 5000 };
  assert.equal(clock.read(now.world, now.room, false), 0, 'the first reading says when it begins');
  assert.equal(clock.running, true);
  assert.equal(run(clock, now, 20, 50), 1000);
  assert.deepEqual([clock.at(now.room), clock.at(now.room + 40), clock.at(now.room + 5000), clock.at(now.room - 40)], [1000, 1040, 1250, 1000], 'and not for long without another');
  assert.equal(run(clock, now, 20, 400), 8000, 'eight times as fast');
  assert.equal(run(clock, now, 20, 0, true), 0);
  assert.equal(clock.at(now.room + 40), 9000, 'in a pause it does not run on');
  assert.equal(run(clock, now, 20, 50), 1000);
  clock.clear();
  assert.deepEqual([clock.running, clock.at(now.room), clock.read(1, now.room, false)], [false, 0, 0]);
});

test('a clock that is put right by a moment is waited for: what was counted too much is not counted again', () => {
  for (const back of [250, 900, 1500]) {
    const clock = new FlightClock();
    const now = { world: 0, room: 0 };
    clock.read(0, 0, false);
    run(clock, now, 60, 50);
    now.world -= back;
    assert.equal(run(clock, now, 1, 0), 0);
    assert.equal(run(clock, now, back / 50, 50), 0, `it makes up for ${back} ms`);
    assert.equal(run(clock, now, 14, 50), 700);
    assert.equal(clock.at(now.room), now.world);
    // Twice in a row, and both are made up for.
    now.world -= 100;
    run(clock, now, 1, 0);
    now.world -= 100;
    run(clock, now, 1, 0);
    assert.equal(run(clock, now, 5, 50), 50);
  }
});

test('a simulator that is slower than it says is put back every second, and what it has really flown counts', () => {
  // It says that it runs at once, or four times, the time in the room, and gets no farther than the second figure.
  for (const [says, does] of [[1, 0.7], [1, 0.4], [1, 0.1], [4, 2.5], [4, 0.5]] as const) {
    const clock = new FlightClock();
    const now = { world: 1_000_000, room: 0 };
    clock.read(now.world, 0, false);
    let passed = 0;
    for (let second = 0; second < 30; second++) {
      passed += run(clock, now, 19, 50 * says);
      now.world = 1_000_000 + (second + 1) * 1000 * does - 50 * says;
      passed += run(clock, now, 1, 50 * says);
    }
    // The link runs the time on for up to a second before it is put right.
    near(passed, 30_000 * does, 1000 * says, `${says} times by its word and ${does} in truth`);
  }
});

test('a clock that is set flies nobody anywhere, forward or back, and one that is held holds nobody', () => {
  const clock = new FlightClock();
  const now = { world: 50_000_000, room: 0 };
  clock.read(now.world, 0, false);
  for (const hours of [6, -6, 24, -0.01]) {
    now.world += hours * 3_600_000;
    assert.equal(run(clock, now, 1, 50), 50, `${hours} hours: as long as it took to notice`);
    assert.equal(run(clock, now, 20, 50), 1000);
  }
  now.world += 6 * 3_600_000;
  assert.equal(run(clock, now, 1, 0, true), 0, 'nor in a pause');
  // After a gap in the room more can have passed: this is not a clock that was set.
  now.room += 5000;
  assert.equal(run(clock, now, 1, 40_000), 40_000);
  // Held at noon: a link runs the time on from what it last read, and is thrown back by the next reading. After some seconds it is known for what it is.
  const second = (): number => {
    const passed = run(clock, now, 19, 50);
    now.world -= 950;
    return passed + run(clock, now, 1, 0);
  };
  for (let waited = 0; waited < 6; waited++) second();
  for (let more = 0; more < 10; more++) assert.equal(second(), 1000, 'the clock in the room takes its place');
  assert.equal(run(clock, now, 100, 0, true), 0, 'and a pause is a pause');
  // It is let go: as soon as that is noticed it counts again.
  run(clock, now, 80, 200);
  assert.equal(run(clock, now, 20, 200), 4000);
  // Held once more, and another simulator takes the place of this one: nothing of it is left.
  for (let waited = 0; waited < 6; waited++) second();
  assert.equal(second(), 1000);
  clock.clear();
  clock.read(now.world, now.room, false);
  assert.equal(run(clock, now, 20, 200), 4000);
});

test('how much is too much for a clock that runs, and how far back is more than putting it right', () => {
  // In fifty milliseconds at 512 times the speed, and two seconds more: 27,600.
  for (const [by, passed] of [[27_600, 27_600], [27_601, 50], [-5000, 0], [-5001, 50]] as const) {
    const clock = new FlightClock();
    clock.read(1_000_000, 7000, false);
    assert.equal(clock.read(1_000_000 + by, 7050, false), passed, `${by} ms`);
  }
});

test('a simulator without a clock goes by the one in the room, but not in a pause', () => {
  const clock = new FlightClock();
  assert.deepEqual([clock.read(null, 1000, false), clock.read(null, 1500, false), clock.read(null, 9000, true), clock.read(null, 9100, false)], [0, 500, 0, 100]);
  assert.deepEqual([clock.read(5_000_000, 9200, false), clock.read(5_000_100, 9300, false)], [100, 100], 'and when one comes, from there');
  assert.deepEqual([clock.read(null, 9400, false), clock.read(1_000_000, 9500, false), clock.read(1_000_100, 9600, false)], [100, 100, 100], 'also when it went away and comes back with another time');
});

// ------------------------------------------------------------------- tracks

const at = (ms: number): { flown: number; room: number } => ({ flown: ms, room: ms });
/** An aircraft that is reported once a second at places that a function of the time gives. */
function follow(tracks: Tracks, from: number, to: number, place: (second: number) => Partial<OtherAircraft>): void {
  for (let second = from; second <= to; second++) tracks.hear([plane(place(second))], at(second * 1000));
}

test('how an aircraft moves is known when two readings agree, and it goes on so between two reports', () => {
  const tracks = new Tracks();
  // A tenth of a mile east and 25 feet up in a second: 360 knots, 1,500 feet a minute.
  const place = (second: number): Partial<OtherAircraft> => ({ lon: second * 0.1 * MILE, altitudeFt: 8000 + second * 25 });
  follow(tracks, 0, 1, place);
  const [once] = tracks.at(at(1500));
  assert.deepEqual([once?.motionKnown, once?.groundSpeedKt, once?.verticalSpeedFpm, once?.altitudeFt], [false, 0, 0, 8025], 'after two reports there is one reading, and nothing yet to hold it against');
  near((once?.position.lon ?? 0) / MILE, 0.1, 1e-9, 'it is where it was last said to be');
  follow(tracks, 2, 2, place);
  const [now] = tracks.at(at(2000));
  assert.equal(now?.motionKnown, true);
  near(now?.groundSpeedKt ?? 0, 360, 1, 'its speed');
  near(now?.trackTrue ?? 0, 90, 0.01, 'its track');
  near(now?.verticalSpeedFpm ?? 0, 1500, 0.01, 'its climb');
  const [later] = tracks.at(at(2500));
  near((later?.position.lon ?? 0) / MILE, 0.25, 0.0005, 'half a second later it is as much farther on');
  near(later?.altitudeFt ?? 0, 8062.5, 0.01, 'and higher');
});

test('a new speed is taken in part: a report that comes late does not make an aircraft leap', () => {
  const tracks = new Tracks();
  follow(tracks, 0, 5, (second) => ({ lon: second * 0.1 * MILE, altitudeFt: 8000 + second * 25 }));
  // The next place is where it is after a second, and the word of it takes a tenth longer.
  tracks.hear([plane({ lon: 0.6 * MILE, altitudeFt: 8150 })], at(6100));
  const [late] = tracks.at(at(6100));
  const measured = 360 / 1.1;
  near(late?.groundSpeedKt ?? 0, 360 + 0.6 * (measured - 360), 1.5, 'the speed after a late report');
  near(late?.verticalSpeedFpm ?? 0, 1500 + 0.6 * (1500 / 1.1 - 1500), 1, 'and the climb');
  for (let second = 7; second <= 12; second++) tracks.hear([plane({ lon: second * 0.1 * MILE })], at(second * 1000 + 100));
  near(tracks.at(at(12_100))[0]?.groundSpeedKt ?? 0, 360, 1.5, 'and it comes back');
});

test('a place that is said twice is no halt, and one that is left out no leap; a real change is believed the second time', () => {
  for (const [what, places] of [['said twice', [0, 1, 2, 3, 3, 4, 5]], ['left out', [0, 1, 2, 3, 5, 6, 7]]] as const) {
    const tracks = new Tracks();
    places.forEach((place, second) => {
      tracks.hear([plane({ lon: place * 0.125 * MILE })], at(second * 1000));
      if (second < 2) return;
      const [now] = tracks.at(at(second * 1000));
      near(now?.groundSpeedKt ?? 0, 450, 1.5, `${what}: the speed after ${second} seconds`);
      near((now?.position.lon ?? 0) / MILE, place * 0.125, 1e-6, `${what}: it is where it is said to be`);
    });
  }
  // It really stops, as nothing that flies can: the second reading of it bears out the first.
  const tracks = new Tracks();
  follow(tracks, 0, 5, (second) => ({ lon: Math.min(second, 3) * 0.125 * MILE }));
  near(tracks.at(at(5000))[0]?.groundSpeedKt ?? 99, 0, 1, 'the speed of one that stands');
  // And one reading that is wrong does not wait for ever to be borne out: others came in between.
  follow(tracks, 6, 6, () => ({ lon: 0.5 * MILE }));
  follow(tracks, 7, 9, () => ({ lon: 0.5 * MILE }));
  follow(tracks, 10, 10, () => ({ lon: 0.625 * MILE }));
  near(tracks.at(at(10_000))[0]?.groundSpeedKt ?? 99, 0, 1, 'the speed after a second leap');
});

test('a change of speed is believed at once when an aircraft can have made it: sixty knots in a second', () => {
  for (const [seconds, change, believed] of [[1, 57, true], [1, 63, false], [2, 117, true], [2, 123, false], [0.5, 57, true], [0.5, 63, false]] as const) {
    const tracks = new Tracks();
    follow(tracks, 0, 3, (second) => ({ lat: ((second * 300) / 3600) * MILE }));
    tracks.hear([plane({ lat: ((3 * 300 + seconds * (300 + change)) / 3600) * MILE })], at(3000 + seconds * 1000));
    near(tracks.at(at(3000 + seconds * 1000))[0]?.groundSpeedKt ?? 0, 300 + (believed ? 0.6 * change : 0), 1, `${change} knots faster after ${seconds} s`);
  }
});

test('a track is what it is in every direction, and turns with the aircraft', () => {
  for (let direction = 0; direction < 360; direction += 45) {
    const tracks = new Tracks();
    const [north, east] = [Math.cos((direction * Math.PI) / 180), Math.sin((direction * Math.PI) / 180)];
    follow(tracks, 0, 3, (second) => ({ lat: second * 0.1 * MILE * north, lon: second * 0.1 * MILE * east }));
    const [now] = tracks.at(at(3000));
    assert.ok(Math.abs(turnAngle(now?.trackTrue ?? -1, direction)) < 0.1, `${direction}: ${now?.trackTrue}`);
    near(now?.groundSpeedKt ?? 0, 360, 1, `the speed towards ${direction}`);
  }
  // A twentieth of a mile a second to the north; then the next goes ten degrees to the right of it, and it climbs no more. Six tenths of that are taken, across and along alike.
  const tracks = new Tracks();
  follow(tracks, 0, 3, (second) => ({ lat: second * 0.05 * MILE, altitudeFt: 8000 + second * 50 }));
  const [across, along] = [Math.sin((10 * Math.PI) / 180), Math.cos((10 * Math.PI) / 180)];
  tracks.hear([plane({ lat: (0.15 + 0.05 * along) * MILE, lon: 0.05 * across * MILE, altitudeFt: 8150 })], at(4000));
  const [turning] = tracks.at(at(4000));
  near((turning?.groundSpeedKt ?? 0) * Math.sin(((turning?.trackTrue ?? 0) * Math.PI) / 180), 0.6 * 180 * across, 0.5, 'its speed to the east');
  near((turning?.groundSpeedKt ?? 0) * Math.cos(((turning?.trackTrue ?? 0) * Math.PI) / 180), 180 * (0.4 + 0.6 * along), 0.5, 'its speed to the north');
  near(turning?.verticalSpeedFpm ?? 0, 0.4 * 3000, 1, 'its climb, which has ended');
});

test('an airliner in a turn is followed round, and so is one that turns while time runs sixteen times as fast', () => {
  for (const rate of [1, 4, 16]) {
    const tracks = new Tracks();
    // Three degrees a second at 450 knots: a circle with a radius of 2.39 miles.
    const radius = 0.125 / ((3 * Math.PI) / 180);
    let worst = 0;
    for (let report = 0; report <= 60; report++) {
      const angle = (report * rate * 3 * Math.PI) / 180;
      tracks.hear([plane({ lat: radius * Math.sin(angle) * MILE, lon: radius * (1 - Math.cos(angle)) * MILE })], { flown: report * rate * 1000, room: report * 1000 });
      const [now] = tracks.at({ flown: report * rate * 1000, room: report * 1000 });
      if (report >= 3) worst = Math.max(worst, Math.abs(turnAngle(now?.trackTrue ?? 0, (report * rate * 3) % 360)));
    }
    // It lags by half a report, and by what is not taken of each reading.
    assert.ok(worst < 3 * rate * 1.3, `${worst.toFixed(1)} degrees behind at ${rate} times the speed`);
  }
});

test('one that no longer says how high it is has no climb', () => {
  const tracks = new Tracks();
  follow(tracks, 0, 2, (second) => ({ altitudeFt: 8000 + second * 50 }));
  near(tracks.at(at(2000))[0]?.verticalSpeedFpm ?? 0, 3000, 1, 'its climb while it said so');
  follow(tracks, 3, 12, () => ({ altitudeFt: null }));
  const [now] = tracks.at(at(12_000));
  assert.equal(now?.altitudeFt, null);
  near(now?.verticalSpeedFpm ?? 99, 0, 1, 'its climb');
  tracks.hear([plane({ altitudeFt: 20_000 })], at(13_000));
  near(tracks.at(at(13_000))[0]?.verticalSpeedFpm ?? 99, 0, 1, 'and a height that comes back is no climb from nothing');
});

test('two reports at one moment say nothing of a speed, and in a pause nobody moves', () => {
  const tracks = new Tracks();
  follow(tracks, 0, 2, (second) => ({ lon: second * 0.1 * MILE }));
  // The simulator is paused: the same report again and again, and the time in the room goes on.
  for (let room = 3000; room < 60_000; room += 1000) tracks.hear([plane({ lon: 0.2 * MILE })], { flown: 2000, room });
  const [paused] = tracks.at({ flown: 2000, room: 60_000 });
  near((paused?.position.lon ?? 0) / MILE, 0.2, 1e-9, 'it is where it was');
  near(paused?.groundSpeedKt ?? 0, 360, 1, 'and is not taken to stand');
  // At eight times the speed of time a report a second is one in eight seconds.
  tracks.hear([plane({ lon: 1.0 * MILE })], { flown: 10_000, room: 61_000 });
  tracks.hear([plane({ lon: 1.8 * MILE })], { flown: 18_000, room: 62_000 });
  assert.equal(tracks.at({ flown: 25_000, room: 62_900 }).length, 1, 'it is not forgotten before the next report');
  near(tracks.at({ flown: 18_000, room: 62_000 })[0]?.groundSpeedKt ?? 0, 360, 1, 'and its speed is that of the simulated world');
});

test('every place that is reported is taken, also while the flown time stands; and reports in quick succession are measured together', () => {
  const tracks = new Tracks();
  for (let report = 0; report < 100; report++) tracks.hear([plane({ lon: report * 0.1 * MILE })], { flown: 0, room: report * 1000 });
  const [now] = tracks.at({ flown: 0, room: 99_000 });
  near((now?.position.lon ?? 0) / MILE, 9.9, 1e-6, 'it is where the last report has it');
  assert.equal(now?.motionKnown, false);
  // Five reports a second: two of them are too close together for a speed, and every other one gives it.
  const often = new Tracks();
  for (let report = 0; report <= 10; report++) often.hear([plane({ lon: report * 0.02 * MILE })], at(report * 200));
  const [quick] = often.at(at(2000));
  assert.equal(quick?.motionKnown, true);
  near(quick?.groundSpeedKt ?? 0, 360, 1, 'its speed');
  near((quick?.position.lon ?? 0) / MILE, 0.2, 1e-6, 'its place');
});

test('one that is no longer in the reports is followed for a few seconds and then forgotten', () => {
  const tracks = new Tracks();
  for (let second = 0; second <= 2; second++) tracks.hear([plane({ lon: second * 0.1 * MILE }), plane({ id: 8, lat: 1 })], at(second * 1000));
  for (const ms of [3000, 4000, 5000]) tracks.hear([plane({ id: 8, lat: 1 })], at(ms));
  const still = tracks.at(at(5000)).find(({ id }) => id === 7);
  near((still?.position.lon ?? 0) / MILE, 0.5, 0.001, 'it has gone on as it went');
  assert.equal(tracks.at(at(5500)).length, 2);
  assert.deepEqual(tracks.at(at(5501)).map(({ id }) => id), [8]);
  assert.equal(tracks.count, 1);
});

test('one that leaps was put somewhere else, or is another one: it begins anew', () => {
  const tracks = new Tracks();
  follow(tracks, 0, 2, (second) => ({ lon: second * 0.1 * MILE }));
  tracks.hear([plane({ lat: 1 })], at(3000));
  const [moved] = tracks.at(at(3000));
  assert.deepEqual([moved?.position.lat, moved?.groundSpeedKt, moved?.motionKnown], [1, 0, false]);
  tracks.hear([plane({ lat: 1.001 })], at(4000));
  tracks.hear([plane({ lat: 1.002 })], at(5000));
  assert.equal(tracks.at(at(5000))[0]?.motionKnown, true);
  // More than a minute of flight between two reports says nothing of how it flies now.
  tracks.hear([plane({ lat: 1.062 })], { flown: 65_100, room: 6000 });
  assert.equal(tracks.at({ flown: 65_100, room: 6000 })[0]?.motionKnown, false);
  // 2,500 knots are 0.69 miles in a second.
  for (const [miles, known] of [[0.68, true], [0.7, false]] as const) {
    const fast = new Tracks();
    follow(fast, 0, 2, (second) => ({ lon: second * 0.1 * MILE }));
    fast.hear([plane({ lon: (0.2 + miles) * MILE })], at(3000));
    assert.equal(fast.at(at(3000))[0]?.motionKnown, known, `${miles} miles in a second`);
  }
});

test('one on the ground is not among those that fly, and has its speed when it takes off', () => {
  const tracks = new Tracks();
  follow(tracks, 0, 1, (second) => ({ onGround: true, lon: second * 0.03 * MILE }));
  assert.deepEqual([tracks.at(at(1000)), tracks.count], [[], 1]);
  tracks.hear([plane({ lon: 0.06 * MILE })], at(2000));
  near(tracks.at(at(2000))[0]?.groundSpeedKt ?? 0, 108, 1, 'a hundredth of a mile and a bit each second');
});

// --------------------------------------------------------- the traffic computer

const own = (more: Partial<OwnAircraft> = {}): OwnAircraft => ({ position: { lat: 0, lon: 0 }, altitudeFt: 9000, heightFt: 8000, headingTrue: 0, trackTrue: 0, groundSpeedKt: 180, verticalSpeedFpm: 0, onGround: false, ...more });
const other = (more: Partial<OtherInFlight> = {}): OtherInFlight => ({ id: 1, position: { lat: 5 * MILE, lon: 0 }, altitudeFt: 9200, trackTrue: 0, groundSpeedKt: 180, verticalSpeedFpm: 0, ...more });

test('what a display is told of an aircraft: how far, from the nose, how much higher, whether it climbs', () => {
  const computer = new TrafficComputer();
  computer.step(0, own({ headingTrue: 350 }), [other({ position: { lat: 0, lon: 6 * MILE }, altitudeFt: 10_300, verticalSpeedFpm: 501 }), other({ id: 2, altitudeFt: null, verticalSpeedFpm: -3000 }), other({ id: 3, altitudeFt: 8000, verticalSpeedFpm: -501 })]);
  const { mode, headingTrue, targets } = computer.read();
  assert.deepEqual([mode, headingTrue], ['ta-ra', 350]);
  assert.deepEqual(targets.map(({ id, relativeAltitudeFt, trend }) => [id, relativeAltitudeFt, trend]), [[1, 1300, 'up'], [2, null, 'level'], [3, -1000, 'down']], 'one that does not say how high it is has no arrow either');
  near(targets[0]?.distanceNm ?? 0, 6, 0.02, 'the distance');
  assert.ok(Math.abs(turnAngle(targets[0]?.bearingRelative ?? 0, 100)) < 0.01, 'due east is a hundred degrees from a nose that points to 350');
});

test('low over the ground, an aircraft that stands on it is not shown', () => {
  const computer = new TrafficComputer();
  // The field is 4,000 feet up; one's own aircraft is 1,000 above it. The others stand on it, are in the pattern, and stand in a valley beside it.
  const about = [other({ altitudeFt: 4005 }), other({ id: 2, altitudeFt: 4900 }), other({ id: 3, altitudeFt: 3500 }), other({ id: 4, altitudeFt: 4379 }), other({ id: 5, altitudeFt: 4380 }), other({ id: 6, altitudeFt: null })];
  computer.step(0, own({ altitudeFt: 5000, heightFt: 1000 }), about);
  assert.deepEqual(computer.read().targets.map(({ id }) => id), [2, 5, 6]);
  computer.step(0, own({ altitudeFt: 5699, heightFt: 1699 }), about);
  assert.deepEqual(computer.read().targets.map(({ id }) => id), [2, 5, 6]);
  computer.step(0, own({ altitudeFt: 5700, heightFt: 1700 }), about);
  assert.equal(computer.read().targets.length, 6, 'from 1,700 feet up it no longer looks for them');
  computer.step(0, own({ altitudeFt: 5000, heightFt: null }), about);
  assert.equal(computer.read().targets.length, 6, 'nor without a height above the ground');
  // On final, with one that waits at the runway: it is near enough for an advisory, and is none.
  computer.step(0, own({ altitudeFt: 4300, heightFt: 300 }), [other({ altitudeFt: 4000, position: { lat: 0.2 * MILE, lon: 0 } })]);
  assert.deepEqual([computer.read().targets, computer.alert, computer.threatTo(1)], [[], null, 'other']);
});

test('where the simulator\'s own TCAS is at work its word is taken, both ways and at once', () => {
  const computer = new TrafficComputer();
  // On a collision course, 200 feet apart: a resolution advisory by the rules.
  const meets = other({ position: { lat: 1.5 * MILE, lon: 0 }, trackTrue: 180 });
  computer.step(0, own(), [meets]);
  assert.deepEqual([computer.read().targets[0]?.threat, computer.alert], ['ra', 'ra']);
  computer.step(0.1, own(), [{ ...meets, told: 'proximate' }]);
  assert.deepEqual([computer.read().targets[0]?.threat, computer.alert], ['proximate', null], 'not held: the simulator has its own way of holding it');
  computer.step(0.1, own(), [other({ told: 'ta' })]);
  assert.deepEqual([computer.read().targets[0]?.threat, computer.alert], ['ta', 'ta']);
  computer.step(0.1, own(), [other({ told: null })]);
  assert.equal(computer.read().targets[0]?.threat, 'proximate', 'and where it says nothing the rules are taken again');
});

test('an advisory stands for six seconds after its cause is gone', () => {
  const computer = new TrafficComputer();
  const meets = other({ position: { lat: 1.5 * MILE, lon: 0 }, trackTrue: 180 });
  computer.step(1, own(), [meets]);
  const away = { ...meets, trackTrue: 0, groundSpeedKt: 600 };
  const said: string[] = [];
  for (let second = 1; second <= 7; second++) {
    computer.step(1, own(), [away]);
    said.push(computer.read().targets[0]?.threat ?? '');
  }
  assert.deepEqual(said, ['ra', 'ra', 'ra', 'ra', 'ra', 'proximate', 'proximate']);
  assert.equal(computer.threatTo(1), 'proximate');
  assert.equal(computer.threatTo(99), 'other', 'of one that is not there');
});

test('a traffic advisory is held as long, and one\'s own climb counts as the other\'s descent does', () => {
  const computer = new TrafficComputer();
  // Level, 700 feet above and head on: too far up for a resolution advisory, near enough for a traffic advisory.
  const above = other({ position: { lat: 2 * MILE, lon: 0 }, altitudeFt: 9700, trackTrue: 180 });
  computer.step(1, own(), [above]);
  const said: string[] = [computer.read().targets[0]?.threat ?? ''];
  for (let second = 1; second <= 7; second++) {
    computer.step(1, own(), [{ ...above, trackTrue: 0, groundSpeedKt: 600 }]);
    said.push(computer.read().targets[0]?.threat ?? '');
  }
  assert.deepEqual(said, ['ta', 'ta', 'ta', 'ta', 'ta', 'ta', 'proximate', 'proximate']);
  // 2,000 feet above, level. One's own aircraft climbs at 3,100 feet a minute: they are as high as each other in 39 seconds.
  const high = other({ position: { lat: 2 * MILE, lon: 0 }, altitudeFt: 11_000, trackTrue: 180 });
  for (const [climb, threat] of [[3100, 'ta'], [0, 'other'], [-3100, 'other']] as const) {
    const fresh = new TrafficComputer();
    fresh.step(1, own({ verticalSpeedFpm: climb }), [high]);
    assert.equal(fresh.read().targets[0]?.threat, threat, `climbing at ${climb}`);
  }
});

test('one whose motion is not known yet is a threat by where it is, and not as if it stood still in one\'s way', () => {
  const computer = new TrafficComputer();
  // Seven miles a minute, and another one two miles ahead at the same height: if it stood still it would be hit in a quarter of a minute.
  const fast = own({ groundSpeedKt: 420, altitudeFt: 35_000, heightFt: 34_000 });
  const ahead = other({ position: { lat: 2 * MILE, lon: 0 }, altitudeFt: 35_000, groundSpeedKt: 0 });
  computer.step(1, fast, [ahead, { ...ahead, id: 2, motionKnown: false }, { ...ahead, id: 3, motionKnown: false, position: { lat: 1.2 * MILE, lon: 0 } }, { ...ahead, id: 4, motionKnown: false, position: { lat: 1 * MILE, lon: 0 } }]);
  assert.deepEqual(computer.read().targets.map(({ threat }) => threat), ['ra', 'proximate', 'ta', 'ra'], 'at 1.3 and 1.1 miles it is one, however it flies');
  // Nor is one's own climb held against it: 2,000 feet above, and 4,000 feet a minute.
  computer.clear();
  computer.step(1, { ...fast, verticalSpeedFpm: 4000 }, [{ ...ahead, altitudeFt: 37_000, position: { lat: 1 * MILE, lon: 0 } }, { ...ahead, id: 2, motionKnown: false, altitudeFt: 37_000, position: { lat: 1 * MILE, lon: 0 } }]);
  assert.deepEqual(computer.read().targets.map(({ threat }) => threat), ['ra', 'other']);
});

test('how many are near enough and in the air does not depend on what the display is switched to', () => {
  const computer = new TrafficComputer();
  assert.deepEqual(computer.near, { count: 0, nearestNm: null });
  const about = [other(), other({ id: 2, position: { lat: 0, lon: 3 * MILE } }), other({ id: 3, position: { lat: 41 * MILE, lon: 0 } }), other({ id: 4, altitudeFt: 20_000 })];
  for (const mode of ['on', 'standby', 'test', 'off'] as const) {
    computer.select(mode);
    for (const onGround of [false, true]) {
      computer.step(0, own({ onGround }), about);
      assert.equal(computer.near.count, 2, `${mode}, on the ground: ${onGround}`);
      near(computer.near.nearestNm ?? 0, 3, 0.01, 'the nearest');
    }
  }
  computer.clear();
  assert.deepEqual(computer.near, { count: 0, nearestNm: null });
});

test('a computer that hears nothing says that it has failed; its own test and standby need nothing', () => {
  const computer = new TrafficComputer();
  computer.step(0, own(), [other()]);
  computer.failed = true;
  assert.deepEqual(computer.read(), { mode: 'failed', headingTrue: 0, targets: [] });
  computer.select('test');
  assert.equal(computer.read().mode, 'test');
  // One of each: red to the right and yellow to the left at two miles, the other two ahead, a thousand feet below and above.
  assert.deepEqual(computer.read().targets.map(({ threat, distanceNm, bearingRelative, relativeAltitudeFt, trend }) => [threat, distanceNm, bearingRelative, relativeAltitudeFt, trend]), [
    ['ra', 2, 90, 200, 'level'], ['ta', 2, 270, -200, 'up'], ['proximate', 3.6, 33, -1000, 'down'], ['other', 3.6, 327, 1000, 'level'],
  ]);
  assert.equal(new Set(computer.read().targets.map(({ id }) => id)).size, 4);
  computer.select('standby');
  assert.deepEqual(computer.read(), { mode: 'standby', headingTrue: 0, targets: [] });
  computer.select('on');
  computer.failed = false;
  assert.equal(computer.read().targets.length, 1);
  computer.clear();
  assert.deepEqual(computer.read(), { mode: 'standby', headingTrue: 0, targets: [] });
});

test('from the nose is from the nose on every heading, and out of hearing is out of the picture', () => {
  const computer = new TrafficComputer();
  for (let heading = 0; heading < 360; heading += 45) {
    computer.step(0, own({ headingTrue: heading }), [other({ position: { lat: -3 * MILE, lon: 0 } })]);
    assert.ok(Math.abs(turnAngle((computer.read().targets[0]?.bearingRelative ?? 0) + heading, 180)) < 1e-6, `heading ${heading}`);
  }
  computer.step(0, own(), [other({ position: { lat: 39.9 * MILE, lon: 0 } }), other({ id: 2, position: { lat: 40.3 * MILE, lon: 0 } }), other({ id: 3, altitudeFt: 18_900 }), other({ id: 4, altitudeFt: 18_901 }), other({ id: 5, altitudeFt: -901 })]);
  assert.deepEqual(computer.read().targets.map(({ id }) => id), [1, 3]);
});

// -------------------------------------------------------------- the radar picture

/** What falls on every minute of arc of a stretch of country. */
function country(south: number, north: number, west: number, east: number, at: (lat: number, lon: number) => number, stepMinutes = 1): Array<{ lat: number; lon: number; ratio: number }> {
  const points: Array<{ lat: number; lon: number; ratio: number }> = [];
  for (let lat = south * 60; lat <= north * 60; lat += stepMinutes) for (let lon = west * 60; lon <= east * 60; lon += stepMinutes) points.push({ lat: Math.fround(lat / 60), lon: Math.fround(lon / 60), ratio: at(lat / 60, lon / 60) });
  return points;
}
/** One that knows where the aircraft is: before that it takes nothing. */
function mosaicAt(lat: number, lon: number): RadarMosaic {
  const mosaic = new RadarMosaic();
  mosaic.step(0, 0, { lat, lon });
  return mosaic;
}
const pictureOf = (mosaic: RadarMosaic): RadarPicture => {
  const { radar } = mosaic.read();
  assert.ok(radar !== null);
  return radar;
};

test('four levels of rain, from a tenth of the most on', () => {
  assert.deepEqual([0, 0.05, 0.0999, 0.1, 0.59, 0.6, 0.74, 0.75, 0.87, 0.88, 1].map(rainLevel), [0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4]);
  assert.equal(LEAST_RATIO.length, 4);
});

test('the picture has what was said of each place, and says of the rest that no radar sees there', () => {
  const mosaic = new RadarMosaic();
  mosaic.step(1_000_000, 0, { lat: 34.5, lon: -117.5 });
  assert.deepEqual(mosaic.read(), { now: 1_000_000, radar: null, strikes: null }, 'nothing was said yet, and nothing hears lightning');
  // Heavy rain in a square of a quarter of a degree, light rain round it to the east, over two degrees by two.
  const falls = (lat: number, lon: number): number => (lat >= 34.25 && lat <= 34.5 && lon >= -117.5 && lon <= -117.25 ? 0.8 : lon > -117.25 ? 0.2 : 0);
  mosaic.hear(country(33.5, 35.5, -118.5, -116.5, falls), 0);
  mosaic.step(1_009_000, FILLING_EVERY_MS - 1, { lat: 34.5, lon: -117.5 });
  assert.equal(mosaic.read().radar, null, 'the first picture waits until some of it has come');
  mosaic.step(1_010_000, FILLING_EVERY_MS, { lat: 34.5, lon: -117.5 });
  const picture = pictureOf(mosaic);
  assert.equal(picture.issuedAt, 1_010_000);
  assert.deepEqual([rainAt(picture, 34.4, -117.4), rainAt(picture, 34.4, -117.0), rainAt(picture, 34.4, -118), rainAt(picture, 34.7, -117.4)], [3, 1, 0, 0]);
  assert.equal(rainAt(picture, 36.5, -117.5), null, 'north of what was said');
  assert.equal(rainAt(picture, 34.4, -140), null, 'outside the picture');
  assert.ok((mosaic.seen ?? 0) > 0.02 && (mosaic.seen ?? 1) < 0.03, `four square degrees of 192: ${mosaic.seen}`);
});

test('there is a new picture every minute, and it has the new rain and not the old', () => {
  const mosaic = mosaicAt(0.5, 0.5);
  const here = { lat: 0.5, lon: 0.5 };
  mosaic.hear(country(0, 1, 0, 1, () => 0.9), 0);
  mosaic.step(0, FILLING_EVERY_MS, here);
  assert.equal(rainAt(pictureOf(mosaic), 0.5, 0.5), 4);
  mosaic.hear(country(0, 1, 0, 1, () => 0.2), 40_000);
  mosaic.step(50_000, FILLING_EVERY_MS + PICTURE_EVERY_MS - 1, here);
  assert.equal(rainAt(pictureOf(mosaic), 0.5, 0.5), 4, 'the old one stands, and ages');
  assert.deepEqual([mosaic.read().now, pictureOf(mosaic).issuedAt], [50_000, 0]);
  mosaic.step(60_000, FILLING_EVERY_MS + PICTURE_EVERY_MS, here);
  assert.equal(rainAt(pictureOf(mosaic), 0.5, 0.5), 1);
  // Within one sweep the greater of two words about a cell counts: a small storm is not lost between two dry places.
  mosaic.hear([{ lat: 0.5, lon: 0.5, ratio: 0.8 }, { lat: 0.501, lon: 0.501, ratio: 0 }], 75_000);
  mosaic.step(130_000, FILLING_EVERY_MS + 2 * PICTURE_EVERY_MS, here);
  assert.equal(rainAt(pictureOf(mosaic), 0.5, 0.5), 3);
  // It is believed for a quarter of an hour without another word, and no longer: in the first cell of a square and in its last as well.
  mosaic.hear([{ lat: 0.01, lon: 0.01, ratio: 0.8 }, { lat: 0.99, lon: 0.99, ratio: 0.8 }], 75_000);
  mosaic.step(1_000_000, 75_000 + 15 * 60_000, here);
  assert.deepEqual([0.01, 0.5, 0.99].map((degree) => rainAt(pictureOf(mosaic), degree, degree)), [3, 3, 3]);
  mosaic.step(1_500_000, 75_000 + 16 * 60_000, here);
  assert.deepEqual([0.01, 0.5, 0.99].map((degree) => rainAt(pictureOf(mosaic), degree, degree)), [null, null, null]);
});

test('Found by review: rain that has stopped goes from the picture, however often the same place is spoken of', () => {
  for (const sweep of [1, 5, 10, 19, 20, 21, 30]) {
    const mosaic = mosaicAt(0.5, 0.5);
    const cleared: number[] = [];
    for (let second = 0; second <= 200; second++) {
      // It pours at the first word of the place, and never again. Beside it there is one that it goes on raining at.
      if (second % sweep === 0) mosaic.hear([{ lat: 0.5, lon: 0.5, ratio: second === 0 ? 0.95 : 0 }, { lat: 0.8, lon: 0.8, ratio: 0.65 }], second * 1000);
      mosaic.step(second * 1000, second * 1000, { lat: 0.5, lon: 0.5 });
      const { radar } = mosaic.read();
      if (radar === null) continue;
      if (rainAt(radar, 0.5, 0.5) === 0) cleared.push(second);
      assert.equal(rainAt(radar, 0.8, 0.8), 2);
    }
    assert.ok((cleared[0] ?? Infinity) <= 130, `a sweep of ${sweep} s: gone after ${cleared[0]} s`);
    assert.equal(cleared.length, 201 - (cleared[0] ?? 0), 'and it does not come back');
  }
});

test('nothing is taken before the aircraft has a place, and nothing of country that no picture will show soon', () => {
  const early = new RadarMosaic();
  early.hear(country(0, 1, 0, 1, () => 0.9), 0);
  early.step(0, FILLING_EVERY_MS, { lat: 0.5, lon: 0.5 });
  assert.deepEqual([early.held, early.read().radar], [0, null]);
  // One place in every square degree of the earth, as somebody might send who means ill: half a gigabyte, if all of it were kept.
  const points: Array<{ lat: number; lon: number; ratio: number }> = [];
  for (let lat = -89.5; lat < 90; lat++) for (let lon = -179.5; lon < 180; lon++) points.push({ lat, lon, ratio: 0.9 });
  for (const [lat, lon] of [[0.5, 0.5], [34.5, -117.5], [-20.5, 179.5], [10.5, -179.5]] as const) {
    const mosaic = mosaicAt(lat, lon);
    mosaic.hear(points, 0);
    assert.equal(mosaic.held, 14 * 18, `round ${lat} ${lon}: the picture's twelve by sixteen, and one more on every side`);
    mosaic.step(0, FILLING_EVERY_MS, { lat, lon });
    assert.deepEqual([mosaic.held, rainAt(pictureOf(mosaic), lat, lon)], [14 * 18, 4]);
  }
  // What lies a degree beyond the edge is there when the aircraft has flown on by one; two degrees beyond it was not taken.
  const mosaic = mosaicAt(0.5, 0.5);
  mosaic.hear([{ lat: 6.5, lon: 0.5, ratio: 0.9 }, { lat: 7.5, lon: 0.5, ratio: 0.9 }, { lat: 0.5, lon: 8.5, ratio: 0.9 }, { lat: 0.5, lon: 9.5, ratio: 0.9 }, { lat: -6.5, lon: -8.5, ratio: 0.9 }, { lat: -7.5, lon: -9.5, ratio: 0.9 }], 0);
  assert.equal(mosaic.held, 3);
  mosaic.step(0, FILLING_EVERY_MS, { lat: 1.5, lon: 1.5 });
  assert.deepEqual([rainAt(pictureOf(mosaic), 6.5, 0.5), rainAt(pictureOf(mosaic), 0.5, 8.5), mosaic.held], [4, 4, 2], 'and what is two degrees behind is let go of');
});

test('while it still fills there is a new picture every ten seconds; a few new cells at its edge are not worth one', () => {
  const mosaic = mosaicAt(0.5, 0.5);
  const here = { lat: 0.5, lon: 0.5 };
  const made: number[] = [];
  // X-Plane goes from the south to the north, a tenth of a degree a second, for a minute and a half; then over the same again.
  for (let second = 0; second <= 200; second++) {
    const south = -5 + (second % 90) / 10;
    mosaic.hear(country(south, south + 1 / 12, 0, 1, () => 0.65), second * 1000);
    mosaic.step(second * 1000, second * 1000, here);
    const at = mosaic.read().radar?.issuedAt;
    if (at !== undefined && made.at(-1) !== at) made.push(at);
  }
  assert.deepEqual(made.map((at) => at / 1000), [10, 20, 30, 40, 50, 60, 70, 80, 90, 150]);
  assert.ok((mosaic.seen ?? 0) > 0.04);
});

test('places farther apart than the cells leave no holes, up to five minutes of arc', () => {
  for (const [apart, whole] of [[2, true], [4, true], [5, true], [12, false]] as const) {
    const mosaic = mosaicAt(0.5, 0.5);
    mosaic.hear(country(0, 1, 0, 1, () => 0.65, apart), 0);
    mosaic.step(0, FILLING_EVERY_MS, { lat: 0.5, lon: 0.5 });
    const picture = pictureOf(mosaic);
    const row = Math.round((0.2 - picture.south) / picture.cellDegrees);
    const line = Array.from({ length: 24 }, (_, index) => picture.levels[row * picture.columns + Math.round((0.1 - picture.west) / picture.cellDegrees) + index]);
    assert.equal(line.every((level) => level === 2), whole, `${apart} minutes: ${line.join(' ')}`);
  }
});

test('a picture that is wholly known has every cell in its place, to its edges and corners', () => {
  const mosaic = mosaicAt(0.4, 20.6);
  // Far more than the picture takes in: from ten degrees south to ten north, and from the tenth of longitude to the thirtieth. Each degree has its own level.
  const falls = (lat: number, lon: number): number => [0, 0.2, 0.65, 0.8, 0.9][(((Math.floor(lat) + 100) * 3 + Math.floor(lon)) % 5) as 0 | 1 | 2 | 3 | 4] as number;
  const points: Array<{ lat: number; lon: number; ratio: number }> = [];
  for (let row = -300; row < 300; row++) for (let column = 300; column < 900; column++) points.push({ lat: (row + 0.5) / 30, lon: (column + 0.5) / 30, ratio: falls((row + 0.5) / 30, (column + 0.5) / 30) });
  mosaic.hear(points, 0);
  mosaic.step(0, FILLING_EVERY_MS, { lat: 0.4, lon: 20.6 });
  const picture = pictureOf(mosaic);
  assert.deepEqual([picture.south, picture.west, picture.rows, picture.columns, picture.levels.length, mosaic.seen], [-6, 12, 360, 480, 172_800, 1]);
  let wrong = 0;
  for (let row = 0; row < 360; row++) for (let column = 0; column < 480; column++) if (picture.levels[row * 480 + column] !== rainLevel(falls(-6 + (row + 0.5) / 30, 12 + (column + 0.5) / 30))) wrong += 1;
  assert.equal(wrong, 0);
});

test('a hole takes the level of the nearest cell that is known, of two as near the greater, and no farther than two cells', () => {
  const mosaic = mosaicAt(0.5, 0.5);
  const at = (row: number, column: number, ratio: number): { lat: number; lon: number; ratio: number } => ({ lat: (row + 0.5) / 30, lon: (column + 0.5) / 30, ratio });
  // Light rain in one cell, heavy rain three to the east of it; in another place one moderate cell alone; and one in the first cell of the picture and in its last.
  mosaic.hear([at(15, 10, 0.2), at(15, 13, 0.8), at(5, 25, 0.65), at(-180, -240, 0.9), at(179, 239, 0.9)], 0);
  mosaic.step(0, FILLING_EVERY_MS, { lat: 0.5, lon: 0.5 });
  const picture = pictureOf(mosaic);
  const level = (row: number, column: number): number | null => rainAt(picture, (row + 0.5) / 30, (column + 0.5) / 30);
  assert.deepEqual([7, 8, 9, 10, 11, 12, 13, 14, 15, 16].map((column) => level(15, column)), [null, 1, 1, 1, 1, 3, 3, 3, 3, null]);
  assert.deepEqual([12, 13, 14, 15, 16, 17, 18].map((row) => level(row, 10)), [null, 1, 1, 1, 1, 1, null], 'north and south as well');
  assert.deepEqual([12, 13, 14, 15, 16, 17, 18].map((row) => level(row, 13)), [null, 3, 3, 3, 3, 3, null]);
  assert.equal(level(14, 11), 1, 'one cell away the light rain, two away the heavy: the nearer counts');
  assert.equal(level(17, 11), 3, 'both are two rows away: the greater counts');
  assert.deepEqual([level(3, 23), level(7, 27), level(2, 25), level(8, 25), level(5, 22), level(5, 28)], [2, 2, null, null, null, null]);
  assert.deepEqual([level(-180, -240), level(-178, -238), level(-177, -240), level(179, 239), level(177, 237), level(176, 239)], [4, 4, null, 4, 4, null]);
  assert.equal(picture.levels.reduce((sum, each) => sum + (each === NOT_SEEN ? 0 : 1), 0), 5 * 8 + 5 * 5 + 3 * 3 + 3 * 3);
});

test('the country behind is let go of, the picture goes with the aircraft, and the clock can be set back', () => {
  const mosaic = mosaicAt(0.5, 0.5);
  mosaic.hear(country(0, 1, 0, 1, () => 0.9), 0);
  mosaic.step(5_000_000, FILLING_EVERY_MS, { lat: 0.5, lon: 0.5 });
  mosaic.step(5_009_000, 19_000, { lat: 0.5, lon: 20 });
  mosaic.hear([{ lat: 0.5, lon: 20.5, ratio: 0.65 }], 20_000);
  mosaic.step(5_060_000, FILLING_EVERY_MS + PICTURE_EVERY_MS, { lat: 0.5, lon: 20 });
  const picture = pictureOf(mosaic);
  assert.deepEqual([rainAt(picture, 0.5, 20.5), rainAt(picture, 0.5, 0.5)], [2, null]);
  assert.deepEqual([picture.south, picture.west, picture.rows, picture.columns], [-6, 12, 360, 480]);
  // An evening is chosen in the simulator in place of the morning: a picture from the time to come would never age.
  mosaic.step(1_000_000, FILLING_EVERY_MS + PICTURE_EVERY_MS + 100, { lat: 0.5, lon: 20 });
  assert.equal(pictureOf(mosaic).issuedAt, 1_000_000);
  mosaic.clear();
  assert.deepEqual([mosaic.read().radar, mosaic.seen], [null, null]);
});

test('across the date line, and at the ends of the earth', () => {
  const mosaic = mosaicAt(0.5, 179.5);
  mosaic.hear([...country(0, 1, 179, 180, () => 0.9), ...country(0, 1, -180, -179, () => 0.65)], 0);
  mosaic.step(0, FILLING_EVERY_MS, { lat: 0.5, lon: 179.5 });
  const picture = pictureOf(mosaic);
  assert.deepEqual([rainAt(picture, 0.5, 179.5), rainAt(picture, 0.5, -179.5), rainAt(picture, 0.5, -170)], [4, 2, null]);
  const polar = mosaicAt(89.9, 10);
  polar.hear([{ lat: 90, lon: 180, ratio: 1 }, { lat: -90, lon: -180, ratio: 1 }], 0);
  polar.hear([{ lat: 89.5, lon: 10.5, ratio: 1 }], 0);
  polar.step(0, FILLING_EVERY_MS, { lat: 89.9, lon: 10 });
  assert.deepEqual([pictureOf(polar).south, pictureOf(polar).levels.length, rainAt(pictureOf(polar), 89.5, 10.5)], [78, 360 * 480, 4]);
  const south = mosaicAt(-89.9, 10);
  south.hear([{ lat: -89.99, lon: 10.5, ratio: 1 }], 0);
  south.step(0, FILLING_EVERY_MS, { lat: -89.9, lon: 10 });
  assert.deepEqual([pictureOf(south).south, rainAt(pictureOf(south), -89.99, 10.5)], [-90, 4]);
  const corner = mosaicAt(85, 179);
  corner.hear([{ lat: 90, lon: 180, ratio: 1 }], 0);
  corner.step(0, FILLING_EVERY_MS, { lat: 85, lon: 179 });
  assert.equal(rainAt(pictureOf(corner), 89.999, 179.999), 4, 'the pole and the date line belong to the last cell before them');
  assert.equal(NOT_SEEN, 255);
});

// ------------------------------------------------------------------- all of it

const flying = (more: Partial<OwnshipSample> = {}): OwnshipSample => demoSample({ lat: 0, lon: 0, altitudeFt: 8000, heightFt: 7000, headingTrue: 0, trackTrue: 0, groundSpeedKt: 180, onGround: false, simTime: 0, ...more });

test('a simulator that is there and says nothing of others: the computer waits ten seconds, then says that it has failed', () => {
  const around = new Surroundings();
  assert.equal(around.traffic.read().mode, 'failed', 'no simulator');
  around.setLive(true, 1000);
  around.ownship(flying(), 1000);
  assert.deepEqual([around.traffic.read().mode, around.othersKnown], ['ta-ra', null]);
  around.ownship(flying({ simTime: NO_REPORT_MS }), 1000 + NO_REPORT_MS);
  assert.equal(around.traffic.read().mode, 'ta-ra');
  around.ownship(flying({ simTime: NO_REPORT_MS + 1 }), 1001 + NO_REPORT_MS);
  assert.equal(around.traffic.read().mode, 'failed');
  // It speaks after all: an empty sky is a sky.
  around.others([], 20_000);
  around.ownship(flying({ simTime: 20_000 }), 20_000);
  assert.deepEqual([around.traffic.read().mode, around.traffic.read().targets.length, around.othersKnown], ['ta-ra', 0, 0]);
});

test('from a report to the display: an aircraft that comes head on is a threat when it is near enough, whatever the simulator says of its speed', () => {
  const around = new Surroundings();
  around.setLive(true, 0);
  const said: string[] = [];
  // Both at 180 knots, a twentieth of a mile a second each, from six miles apart: they meet after a minute.
  for (let ms = 0; ms < 60_000; ms += 100) {
    around.ownship(flying({ lat: (ms / 1000) * 0.05 * MILE, simTime: ms }), ms);
    if (ms % 1000 === 0) around.others([plane({ lat: (6 - (ms / 1000) * 0.05) * MILE, altitudeFt: 8100 })], ms);
    const threat = around.traffic.read().targets[0]?.threat;
    if (threat !== undefined && said.at(-1) !== threat) said.push(threat);
  }
  assert.deepEqual(said, ['proximate', 'ta', 'ra']);
});

test('an advisory runs out by the simulated clock: not in a pause, and in less time when that clock runs fast', () => {
  for (const [rate, stands] of [[1, 6], [4, 1.5]] as const) {
    const around = new Surroundings();
    around.setLive(true, 0);
    let [world, room] = [0, 0];
    const go = (seconds: number, sample: Partial<OwnshipSample>, threat: OtherAircraft['threat']): void => {
      for (let step = 0; step < Math.round(seconds * 20); step++) {
        room += 50;
        if (sample.paused !== true) world += 50 * rate;
        around.ownship(flying({ ...sample, simTime: world }), room);
        if (step % 20 === 0) around.others([plane({ lat: 3 * MILE, altitudeFt: 8100, threat })], room);
      }
    };
    const threat = (): string | undefined => around.traffic.read().targets[0]?.threat;
    // It stands still in the air ahead, as a balloon does, and one's own aircraft goes for it at 450 knots: 24 seconds away.
    go(2, { groundSpeedKt: 450 }, null);
    assert.equal(threat(), 'proximate', 'heard twice, and nobody knows yet that it stands still');
    go(1, { groundSpeedKt: 450 }, null);
    assert.equal(threat(), 'ra', `at ${rate} times the speed`);
    // It stops as well: nothing closes any more, and it is only near.
    go(30, { groundSpeedKt: 0, paused: true }, null);
    assert.equal(threat(), 'ra', 'after half a minute of pause it stands');
    go(stands - 0.4, { groundSpeedKt: 0 }, null);
    assert.equal(threat(), 'ra', `${stands} seconds at ${rate} times the speed are not over`);
    go(0.8, { groundSpeedKt: 0 }, null);
    assert.equal(threat(), 'proximate');
  }
});

test('in a pause everything stands, a lost simulator leaves nothing, and another one begins anew', () => {
  const around = new Surroundings();
  around.setLive(true, 0);
  around.ownship(flying(), 0);
  around.others([plane({ lat: 5 * MILE })], 0);
  around.ownship(flying({ simTime: 1000 }), 1000);
  around.others([plane({ lat: 5.05 * MILE })], 1000);
  for (let room = 2000; room <= 100_000; room += 1000) {
    around.ownship(flying({ simTime: 1000, paused: true }), room);
    around.others([plane({ lat: 5.05 * MILE })], room);
  }
  near(around.traffic.read().targets[0]?.distanceNm ?? 0, 5.05, 0.02, 'after a minute and a half of pause');
  around.rain([{ lat: 0.1, lon: 0.1, ratio: 1 }], 100_000);
  around.ownship(flying({ simTime: 1000, paused: true }), 100_000 + FILLING_EVERY_MS);
  assert.ok(around.weather.read().radar !== null, 'the radar\'s picture is made in a pause as well');
  around.setLive(false, 120_000);
  assert.deepEqual([around.traffic.read(), around.weather.read().radar, around.othersKnown], [{ mode: 'failed', headingTrue: 0, targets: [] }, null, null]);
  around.others([plane()], 120_100);
  around.rain([{ lat: 0.1, lon: 0.1, ratio: 1 }], 120_100);
  around.ownship(flying(), 120_100);
  assert.deepEqual([around.traffic.read().mode, around.othersKnown], ['failed', null], 'a word that comes late is not taken');
  around.setLive(true, 130_000);
  around.others([plane()], 130_000);
  assert.equal(around.othersKnown, null, 'before anything is known of the user\'s own aircraft nobody can be placed');
});

test('a simulator that gives no time goes by the clock in the room', () => {
  const around = new Surroundings();
  around.setLive(true, 0);
  for (let ms = 0; ms <= 3000; ms += 1000) {
    around.ownship(flying({ simTime: null }), ms);
    around.others([plane({ lat: (5 + ms / 10_000) * MILE })], ms);
  }
  around.ownship(flying({ simTime: null }), 3500);
  near(around.traffic.read().targets[0]?.distanceNm ?? 0, 5.35, 0.02, 'half a second after the last report');
});

test('other aircraft from outside the program: what cannot be is left out, one by one', () => {
  assert.equal(checkOtherAircraft('no list'), null);
  assert.deepEqual(
    checkOtherAircraft([plane(), { ...plane(), id: 1.5 }, { ...plane(), lat: 91 }, { ...plane(), lon: Number.NaN }, null, 7, { id: 9, lat: 1, lon: 2, altitudeFt: 1e9, onGround: 'yes', threat: 'friend' }]),
    [plane(), { id: 9, lat: 1, lon: 2, altitudeFt: null, onGround: false, threat: null }],
  );
  assert.equal(checkOtherAircraft(Array.from({ length: 5000 }, (_, id) => plane({ id })))?.length, 1000);
});
