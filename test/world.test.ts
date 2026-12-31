/**
 * The built-in simulator (src/core/world): who is a threat, the other aircraft, the
 * weather, the flight from the runway and back to it, and what its page can ask for.
 *
 * The TCAS figures are those of the FAA's "Introduction to TCAS II, Version
 * 7.1", Table 2. Distances and times are worked out here, not taken from the code.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { RadarPicture } from '../src/core/bus/sensors.ts';
import { rainAt } from '../src/core/bus/sensors.ts';
import { advance, bearingTrue, turnAngle } from '../src/core/geo/course.ts';
import type { Position } from '../src/core/geo/position.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import type { WaypointRecord } from '../src/core/navdb/types.ts';
import { MemoryNavSource } from '../src/core/navdb/types.ts';
import { FlightModel } from '../src/core/sim/flight-model.ts';
import type { TerrainSource } from '../src/core/terrain/terrain.ts';
import type { WorldCommand } from '../src/core/world/control.ts';
import { checkWorldCommand } from '../src/core/world/control.ts';
import { PERFORMANCE, SimFlight } from '../src/core/world/flight.ts';
import { threatOf, thresholdsAt } from '../src/core/sensors/threat.ts';
import type { OwnAircraft } from '../src/core/sensors/traffic-computer.ts';
import { INTRUDERS, Traffic } from '../src/core/world/traffic.ts';
import { PICTURE_EVERY_MS, Weather } from '../src/core/world/weather.ts';
import { World } from '../src/core/world/world.ts';

// --------------------------------------------------------------------- TCAS

test('the thresholds of each sensitivity level are those of TCAS II', () => {
  // Own altitude, height above the ground: level, tau, DMOD and ZTHR of a traffic and of a resolution advisory.
  const table: Array<[altitude: number, height: number, level: number, ta: number[], ra: number[] | null]> = [
    [900, 900, 2, [20, 0.3, 850], null],
    [1500, 1000, 3, [25, 0.33, 850], [15, 0.2, 600]],
    [4000, 2350, 4, [30, 0.48, 850], [20, 0.35, 600]],
    [5000, 5000, 5, [40, 0.75, 850], [25, 0.55, 600]],
    [10_000, 9000, 6, [45, 1, 850], [30, 0.8, 600]],
    [20_000, 19_000, 7, [48, 1.3, 850], [35, 1.1, 700]],
    [42_000, 41_000, 7, [48, 1.3, 1200], [35, 1.1, 800]],
  ];
  for (const [altitude, height, level, ta, ra] of table) {
    const { level: got, ta: gotTa, ra: gotRa } = thresholdsAt(altitude, height);
    assert.equal(got, level, `${altitude} ft`);
    assert.deepEqual([gotTa.tauSeconds, gotTa.dmodNm, gotTa.zthrFeet], ta, `${altitude} ft, TA`);
    assert.deepEqual(gotRa === null ? null : [gotRa.tauSeconds, gotRa.dmodNm, gotRa.zthrFeet], ra, `${altitude} ft, RA`);
  }
  assert.equal(thresholdsAt(8000, 900).level, 2, 'near the ground the height above it counts, however high the ground is');
  assert.equal(thresholdsAt(3000, null).level, 4, 'without a height above the ground the altitude has to do');
});

test('an advisory comes with the time to the closest point and the time to the same height', () => {
  const level5 = thresholdsAt(8000, 8000);
  const met = (distance: number, closing: number, above: number | null, climb = 0, resolutions = true): string =>
    threatOf({ distanceNm: distance, closingKt: closing, relativeAltitudeFt: above, relativeClimbFpm: climb }, level5, resolutions);
  // At 360 knots a mile takes ten seconds. The range tau of a TA is 40 seconds, less what DMOD of 0.75 miles takes from it: just over four miles.
  assert.equal(met(4.3, 360, 0), 'proximate');
  assert.equal(met(4.1, 360, 0), 'ta');
  // An RA at 25 seconds and 0.55 miles: just over two and a half.
  assert.equal(met(2.7, 360, 0), 'ta');
  assert.equal(met(2.6, 360, 0), 'ra');
  assert.equal(met(2.6, 360, 0, 0, false), 'ta', 'a computer in TA ONLY gives no more than that');
  // Level and 700 feet off: a TA, for 850 feet count, and no RA, for 600 do.
  assert.equal(met(2, 360, 700), 'ta');
  assert.equal(met(2, 360, -900), 'proximate');
  // 2,000 feet above and coming down at 3,000 a minute: forty seconds to the same height.
  assert.equal(met(2.6, 360, 2000, -3100), 'ta');
  assert.equal(met(2.6, 360, 2000, 3100), 'other', 'and going up it never gets there');
  assert.equal(met(2.6, 360, -2000, 3100), 'ta', 'from below it is the climb that brings it');
  // Hardly closing at all, or flying away, but within DMOD.
  assert.equal(met(0.7, 1, 100), 'ta');
  assert.equal(met(0.5, -50, 100), 'ra');
  assert.equal(met(0.8, -50, 100), 'proximate');
  // Six miles and 1,200 feet are proximate, and no farther.
  assert.deepEqual([met(6, 0, 1200), met(6.1, 0, 1200), met(6, 0, 1201)], ['proximate', 'other', 'other']);
  // One that does not say how high it is may be anywhere: a TA at the most, and never called near.
  assert.deepEqual([met(2, 360, null), met(5, 0, null)], ['ta', 'other']);
});

// ------------------------------------------------------------------ traffic

const HERE: Position = { lat: 34, lon: -117 };
const own = (more: Partial<OwnAircraft> = {}): OwnAircraft => ({ position: HERE, altitudeFt: 9000, heightFt: 8000, headingTrue: 90, trackTrue: 90, groundSpeedKt: 240, verticalSpeedFpm: 0, onGround: false, ...more });

test('as many aircraft are about as were asked for, none of them close at first, and the picture gives each from the nose', () => {
  const traffic = new Traffic(7, 'normal');
  const me = own({ headingTrue: 100 });
  traffic.step(0, me);
  assert.equal(traffic.count, 14);
  const { mode, headingTrue, targets } = traffic.read();
  assert.deepEqual([mode, headingTrue], ['ta-ra', 100]);
  assert.ok(targets.length > 0 && targets.every(({ distanceNm: far, relativeAltitudeFt }) => far >= 7 && far <= 40 && Math.abs(relativeAltitudeFt ?? 0) <= 9900));
  assert.equal(new Set(targets.map(({ id }) => id)).size, targets.length);
  traffic.step(0, own({ headingTrue: 100, altitudeFt: 39_000, heightFt: 38_000 }));
  assert.deepEqual(traffic.read().targets, [], 'none of them is heard 9,900 feet and more above or below');
  traffic.step(0, me);
  // The nearest, reckoned apart: its true bearing is a hundred degrees more than the one from the nose.
  const nearest = traffic.nearest();
  const first = [...targets].sort((a, b) => a.distanceNm - b.distanceNm)[0];
  assert.ok(nearest !== null && first !== undefined && Math.abs(turnAngle(nearest.bearingTrue, (first.bearingRelative as number) + 100)) < 1e-6);
  traffic.density = 'none';
  traffic.clear();
  traffic.step(1, me);
  assert.deepEqual([traffic.count, traffic.nearest(), traffic.read().targets.length], [0, null, 0]);
});

test('the traffic goes on for an hour: it keeps its number, and those that leave are followed by others', () => {
  const traffic = new Traffic(3, 'light');
  let me = own();
  traffic.step(0, me);
  const seen = new Set(traffic.read().targets.map(({ id }) => id));
  for (let second = 0; second < 3600; second += 2) {
    me = { ...me, position: advance(me.position, 90, (240 * 2) / 3600) };
    traffic.step(2, me);
    for (const { id } of traffic.read().targets) seen.add(id);
    assert.equal(traffic.count, 6);
  }
  assert.ok(seen.size > 12, `${seen.size} aircraft in an hour`);
});

test('an intruder from each side becomes proximate or nearer, then a traffic advisory, then a resolution advisory, and passes', () => {
  for (const from of INTRUDERS) {
    const traffic = new Traffic(1);
    let me = own({ headingTrue: 80 });
    traffic.step(0, me);
    assert.equal(traffic.send(from), true);
    // It is where its name says, seen from the way the aircraft goes, which is ten degrees to the right of its nose.
    const [begins] = traffic.read().targets;
    const side = turnAngle((begins?.bearingRelative as number) + 80, 90) * -1;
    assert.ok({ ahead: Math.abs(side) < 1, behind: Math.abs(side) > 179, left: side < -30 && side > -60, right: side > 30 && side < 60, climbing: side > 30 && side < 60 }[from], `${from}: ${side.toFixed(0)} degrees from straight ahead`);
    const came: string[] = [];
    let closest = Infinity;
    let warnedAt: number | null = null;
    for (let t = 0; t < 180; t += 0.5) {
      me = { ...me, position: advance(me.position, 90, (240 * 0.5) / 3600) };
      traffic.step(0.5, me);
      const alert = traffic.alert ?? 'none';
      if (came.at(-1) !== alert) came.push(alert);
      if (alert === 'ta') warnedAt ??= traffic.nearest()?.relativeAltitudeFt ?? null;
      closest = Math.min(closest, traffic.nearest()?.distanceNm ?? Infinity);
    }
    assert.deepEqual(came, ['none', 'ta', 'ra', 'none'], from);
    assert.ok(closest < 0.2, `${from}: it came within ${closest.toFixed(2)} NM`);
    // One that climbs towards the aircraft is warned of while it is still lower than the 850 feet that count for one that is level.
    if (from === 'climbing') assert.ok(warnedAt !== null && warnedAt < -900 && warnedAt > -1100, `warned of ${warnedAt} ft below`);
  }
});

test('nothing meets an aircraft that stands, and on the ground the computer waits', () => {
  const traffic = new Traffic(1, 'normal');
  assert.equal(traffic.send('ahead'), false, 'before anything is known of the aircraft');
  traffic.step(0, own({ onGround: true, groundSpeedKt: 0 }));
  assert.equal(traffic.send('ahead'), false);
  assert.deepEqual([traffic.read().mode, traffic.read().targets.length, traffic.alert], ['standby', 0, null]);
  traffic.step(1, own({ heightFt: 800, altitudeFt: 1200 }));
  assert.equal(traffic.read().mode, 'ta-only', 'below a thousand feet there are no resolution advisories');
});

test('the switch on the display: standby, off, and a test with one of each symbol', () => {
  const traffic = new Traffic(1, 'normal');
  traffic.step(0, own());
  traffic.select('standby');
  assert.deepEqual([traffic.read().mode, traffic.read().targets.length], ['standby', 0]);
  traffic.select('test');
  assert.deepEqual(traffic.read().targets.map(({ threat }) => threat).sort(), ['other', 'proximate', 'ra', 'ta']);
  traffic.select('off');
  assert.equal(traffic.read().mode, 'off');
  traffic.select('on');
  assert.ok(traffic.read().targets.length > 0);
});

// ------------------------------------------------------------------ weather

const NOON = Date.UTC(2026, 11, 29, 12, 0, 0);
const WIND = { fromTrue: 270, knots: 40 };

/** Cells of each level in a picture. */
function levels({ levels: cells }: RadarPicture): number[] {
  const count = [0, 0, 0, 0, 0];
  for (const level of cells) count[level] = (count[level] as number) + 1;
  return count;
}

test('a clear sky has a picture with nothing on it, and no lightning', () => {
  const weather = new Weather(1, 'clear');
  assert.deepEqual([weather.read().radar, weather.nearest(HERE)], [null, null]);
  weather.step(1, NOON, HERE, 90, WIND);
  const { radar, strikes, now } = weather.read();
  assert.ok(radar !== null);
  assert.deepEqual([levels(radar).slice(1), strikes.length, now, radar.issuedAt], [[0, 0, 0, 0], 0, NOON, NOON]);
  assert.equal(rainAt(radar, HERE.lat, HERE.lon), 0);
  assert.equal(rainAt(radar, HERE.lat + 8, HERE.lon), null, 'beyond the picture nothing is known');
});

test('each kind of weather: storms with hail in them, a line across the way ahead, wide rain that is light', () => {
  const pictures = Object.fromEntries((['scattered', 'line', 'rain'] as const).map((kind) => {
    const weather = new Weather(11, kind);
    weather.step(1, NOON, HERE, 45, WIND);
    return [kind, { weather, radar: weather.read().radar as RadarPicture }];
  }));
  for (const kind of ['scattered', 'line']) assert.ok((levels((pictures[kind] as { radar: RadarPicture }).radar)[4] as number) > 5, `${kind} has intense echoes`);
  const rain = levels((pictures['rain'] as { radar: RadarPicture }).radar);
  assert.ok((rain[1] as number) > 20 * ((rain[3] as number) + (rain[4] as number)), `wide rain is mostly light: ${rain}`);
  // The line crosses the track ahead somewhere between 40 and 100 miles out.
  const { radar } = pictures['line'] as { radar: RadarPicture };
  const ahead = Array.from({ length: 121 }, (_each, i) => rainAt(radar, advance(HERE, 45, i).lat, advance(HERE, 45, i).lon) ?? 0);
  assert.ok(ahead.slice(0, 35).every((level) => level === 0) && ahead.slice(40, 101).some((level) => level > 0), `along the track: ${ahead.join('')}`);
});

test('there is a new picture every five minutes, and between two the old one ages', () => {
  const weather = new Weather(5, 'scattered');
  weather.step(1, NOON, HERE, 90, WIND);
  const first = weather.read().radar;
  let changed = 0;
  let last = first;
  for (let second = 1; second <= 900; second++) {
    weather.step(1, NOON + second * 1000, HERE, 90, WIND);
    const { radar } = weather.read();
    if (radar !== last) {
      changed += 1;
      assert.equal((radar?.issuedAt ?? 0) - (last?.issuedAt ?? 0), PICTURE_EVERY_MS);
      last = radar;
    }
  }
  assert.equal(changed, 3);
});

test('lightning is where the storms are, no older than three minutes, and moves on with them', () => {
  const weather = new Weather(5, 'scattered');
  for (let second = 0; second <= 1200; second++) weather.step(1, NOON + second * 1000, HERE, 90, WIND);
  const { strikes, now, radar } = weather.read();
  assert.ok(strikes.length > 20, `${strikes.length} strikes`);
  assert.ok(strikes.every(({ at }) => now - at < 180_000 && at <= now));
  // Nearly every strike of the last minutes lies in an echo of the last picture, or a cell beside one: the storms have moved a mile or two since.
  const wet = strikes.filter(({ lat, lon }) => [-2, 0, 2].some((dy) => [-2, 0, 2].some((dx) => (rainAt(radar as RadarPicture, lat + dy * 0.04, lon + dx * 0.04) ?? 0) >= 2)));
  assert.ok(wet.length > strikes.length * 0.9, `${wet.length} of ${strikes.length} strikes in the rain`);
});

test('storms go with the wind higher up: twenty degrees to the right of the wind here, and at 40 knots of it as fast', () => {
  const weather = new Weather(4, 'rain');
  weather.step(1, NOON, HERE, 90, WIND);
  // Looked at from far behind them, where they come from, the nearest goes away as fast as it moves.
  const from = advance(HERE, 290, 250);
  const before = weather.nearest(from);
  for (let second = 1; second <= 900; second++) weather.step(1, NOON + second * 1000, HERE, 90, WIND);
  const gone = (weather.nearest(from)?.distanceNm ?? 0) - (before?.distanceNm ?? 0);
  assert.ok(gone > 9.3 && gone < 10.1, `${gone.toFixed(1)} NM in a quarter of an hour, where ten are to be expected`);
});

test('the same number makes the same sky', () => {
  const sky = (seed: number): string => {
    const weather = new Weather(seed, 'scattered');
    for (let second = 0; second < 400; second++) weather.step(1, NOON + second * 1000, HERE, 90, WIND);
    return JSON.stringify([weather.read().strikes, weather.nearest(HERE)]);
  };
  assert.equal(sky(8), sky(8));
  assert.notEqual(sky(8), sky(9));
});

// ------------------------------------------------------------------- flight

test('from the runway: the roll, the lift-off, straight ahead to 400 feet, then after the bug, and level at the altitude told', () => {
  const model = new FlightModel({ position: HERE, headingTrue: 90, variationEast: 10, tasKt: 150 });
  const flight = new SimFlight(model);
  flight.park(200, 500);
  assert.deepEqual([flight.phase, model.onGround, model.altitudeFt, model.headingTrue, model.headingBugMag], ['parked', true, 500, 200, 190]);
  flight.step(5, 500);
  assert.equal(distanceNm(model.position, HERE), 0, 'it stands');
  flight.setAltitude(3000);
  flight.setSpeed(140);
  assert.equal(flight.takeOff(), true);
  assert.equal(flight.takeOff(), false, 'it is at it already');
  model.setHeadingBug(280);
  let lifted: { seconds: number; miles: number } | null = null;
  let turnedAt: number | null = null;
  let seconds = 0;
  for (; seconds < 600; seconds += 0.05) {
    flight.step(0.05, 500);
    if (lifted === null && !model.onGround) lifted = { seconds, miles: distanceNm(HERE, model.position) };
    if (turnedAt === null && Math.abs(model.headingTrue - 200) > 1) turnedAt = model.altitudeFt;
  }
  // From nought to 65 knots at 4 knots a second: 16 seconds, and with half that speed on the way about 900 feet.
  assert.ok(lifted !== null && Math.abs(lifted.seconds - 16.25) < 0.2 && Math.abs(lifted.miles - (65 / 2 / 3600) * 16.25) < 0.01, JSON.stringify(lifted));
  assert.ok(turnedAt !== null && turnedAt > 900 && turnedAt < 1000, `it began to turn at ${turnedAt} ft: 400 above the runway`);
  assert.deepEqual([flight.phase, model.altitudeFt, model.verticalSpeedFpm, model.tasKt], ['flying', 3000, 0, 140]);
  assert.ok(Math.abs(turnAngle(model.headingTrue, 290)) < 0.5);
});

test('it climbs and descends as its kind does, and stops where it was told without going past', () => {
  for (const kind of ['piston', 'turboprop', 'jet'] as const) {
    const model = new FlightModel({ altitudeFt: 5000 });
    const flight = new SimFlight(model);
    flight.setKind(kind);
    assert.equal(flight.tasKt, PERFORMANCE[kind].cruiseKt);
    flight.setAltitude(9000);
    let [fastest, highest] = [0, 0];
    for (let i = 0; i < 20 * 600; i++) {
      flight.step(0.05, null);
      fastest = Math.max(fastest, model.verticalSpeedFpm);
      highest = Math.max(highest, model.altitudeFt);
    }
    assert.ok(Math.abs(fastest - PERFORMANCE[kind].climbFpm) < 1 && highest <= 9001 && model.altitudeFt === 9000, `${kind}: ${fastest} fpm, ${highest} ft`);
    flight.setAltitude(99_000);
    assert.equal(flight.altitudeFt, PERFORMANCE[kind].ceilingFt);
    flight.setSpeed(5);
    assert.equal(flight.tasKt, PERFORMANCE[kind].liftOffKt + 10, 'no slower than it can fly');
    flight.setSpeed(5000);
    assert.equal(flight.tasKt, PERFORMANCE[kind].mostKt);
  }
});

test('it lands where it comes down to an airport, rolls out and stands; elsewhere it flies on', () => {
  const model = new FlightModel({ altitudeFt: 700, tasKt: 90 });
  const flight = new SimFlight(model);
  flight.setAltitude(-500);
  for (let i = 0; i < 20 * 45; i++) flight.step(0.05, null);
  assert.equal(flight.phase, 'flying');
  assert.ok(model.altitudeFt > 100 && model.altitudeFt < 300, `${model.altitudeFt} ft`);
  let last = 0;
  for (let i = 0; i < 20 * 60 && flight.phase === 'flying'; i++) {
    last = model.altitudeFt;
    flight.step(0.05, 60);
  }
  assert.deepEqual([flight.phase, model.onGround, model.altitudeFt], ['rollout', true, 60]);
  assert.ok(last > 60 && last < 67, `it was at ${last.toFixed(1)} ft a moment before`);
  for (let i = 0; i < 20 * 30; i++) flight.step(0.05, 60);
  assert.deepEqual([flight.phase, model.rollKt], ['parked', 0]);
});

// -------------------------------------------------------------------- world

const runway = (ident: string, position: Position): WaypointRecord => ({ ident, kind: 'runway', position, airport: 'KAAA', elevation: 101 });
/** A field at 100 feet with a long runway from west to east and a short one across it, and a waypoint 30 miles to the north. */
const FIELD: WaypointRecord = {
  ident: 'KAAA', kind: 'airport', position: HERE, elevation: 100, variation: 12, longestRunwayFt: 9000, hardRunway: true,
  continuation: [runway('RW18', advance(HERE, 0, 0.4)), runway('RW36', advance(HERE, 180, 0.4)), runway('RW09L', advance(HERE, 270, 0.75)), runway('RW27R', advance(HERE, 90, 0.75))],
};
const NORTH: WaypointRecord = { ident: 'NORTH', kind: 'fix', position: advance(HERE, 0, 30) };
const HILLS: TerrainSource = { tile: () => ({ size: 1, feet: Int16Array.of(2500), water: Uint8Array.of(0) }) };

function world(plan: WaypointRecord[] = [], terrain: TerrainSource | null = null): World {
  const made = new World(new FlightModel({ position: advance(HERE, 90, 20), windFromTrue: 270, windKt: 15, startTime: NOON }), { seed: 2 });
  made.setGround({ nav: new MemoryNavSource([FIELD, NORTH], '2613', { source: 'TEST', cycle: '2613', coverage: 'US', effective: null, expires: null }), terrain, plan: () => plan });
  return made;
}

test('put at an airport it stands on the longest runway, from the end that is into the wind', () => {
  const simulator = world();
  simulator.command({ do: 'place', at: 'KAAA', on: 'runway' });
  const { aircraft, refused, told } = simulator.state();
  assert.equal(refused, null);
  // The wind blows from the west: from the eastern end, towards it.
  assert.deepEqual([aircraft.phase, aircraft.altitudeFt, aircraft.heightFt, aircraft.near], ['parked', 100, 0, 'at KAAA']);
  assert.ok(distanceNm({ lat: aircraft.lat, lon: aircraft.lon }, advance(HERE, 90, 0.75)) < 1e-6);
  assert.ok(Math.abs(turnAngle(aircraft.headingMag, 270 - 12)) < 0.02 && Math.abs(turnAngle(told.bugMag, 258)) < 0.02, `heading ${aircraft.headingMag}`);
  // A runway by its name, with and without the letters in front.
  for (const name of ['KAAA 18', 'KAAA RW18']) {
    simulator.command({ do: 'place', at: name, on: 'runway' });
    assert.ok(Math.abs(turnAngle(simulator.model.headingTrue, 180)) < 0.02, name);
  }
});

test('put in the air it is well above the ground, and flies towards the plan\'s next waypoint', () => {
  const simulator = world([FIELD, NORTH], HILLS);
  simulator.command({ do: 'altitude', feet: 1000 });
  simulator.command({ do: 'place', at: '', on: 'air' });
  const { aircraft, told, terrain } = simulator.state();
  assert.deepEqual([aircraft.phase, aircraft.near, terrain], ['flying', 'at KAAA', { feet: 2500, water: false }]);
  assert.ok(told.altitudeFt >= 2000 && told.altitudeFt % 500 === 0, 'told to fly at 1,000 feet over a field at 100 it is put a thousand and more above it');
  assert.ok(Math.abs(turnAngle(simulator.model.headingTrue, 0)) < 0.01, 'the next waypoint lies to the north');
  simulator.command({ do: 'place', at: 'NORTH', on: 'air' });
  assert.ok(simulator.state().aircraft.altitudeFt >= 3500, 'away from the field the hills count');
  assert.equal(simulator.state().aircraft.near, '30 NM north of KAAA');
});

test('what cannot be done is refused in a sentence, and nothing moves', () => {
  const simulator = world();
  const before = { ...simulator.model.position };
  const refusals: Array<[WorldCommand, RegExp]> = [
    [{ do: 'place', at: '', on: 'air' }, /no active flight plan/],
    [{ do: 'place', at: 'KZZZ', on: 'air' }, /no KZZZ in the navigation database/],
    [{ do: 'place', at: 'NORTH', on: 'runway' }, /NORTH is no airport/],
    [{ do: 'place', at: 'KAAA 04', on: 'runway' }, /KAAA has no runway 04/],
    [{ do: 'takeoff' }, /in the air/],
  ];
  for (const [command, words] of refusals) {
    simulator.command(command);
    assert.match(simulator.state().refused ?? '', words);
    assert.deepEqual(simulator.model.position, before);
  }
  simulator.command({ do: 'pause', on: true });
  assert.equal(simulator.state().refused, null, 'the next command clears it');
  const none = new World(new FlightModel());
  none.command({ do: 'place', at: 'KSNA', on: 'runway' });
  assert.match(none.state().refused ?? '', /No navigation database/);
  none.command({ do: 'place', at: 'KSNA', on: 'air' });
  assert.match(none.state().refused ?? '', /No navigation database/);
});

test('pause stops everything, and at eight times the speed everything goes eight times as far', () => {
  const simulator = world();
  simulator.command({ do: 'traffic', density: 'light' });
  simulator.command({ do: 'weather', kind: 'scattered' });
  simulator.step(1);
  const frozen = (): string => JSON.stringify([simulator.model.sample(), simulator.traffic.read(), simulator.weather.read().strikes]);
  simulator.command({ do: 'pause', on: true });
  const before = frozen();
  simulator.step(60);
  assert.equal(frozen(), before);
  simulator.command({ do: 'pause', on: false });
  simulator.command({ do: 'rate', rate: 8 });
  const [from, at] = [{ ...simulator.model.position }, simulator.state().time];
  for (let i = 0; i < 200; i++) simulator.step(0.05);
  assert.equal(simulator.state().time - at, 80_000, 'ten seconds of the clock are eighty in the world');
  assert.ok(Math.abs(distanceNm(from, simulator.model.position) - (simulator.state().aircraft.groundSpeedKt * 80) / 3600) < 0.01);
});

test('Found by review: traffic that is taken away in a pause is gone from the display at once', () => {
  const simulator = world();
  simulator.command({ do: 'traffic', density: 'heavy' });
  simulator.step(1);
  simulator.command({ do: 'pause', on: true });
  assert.ok(simulator.traffic.read().targets.length > 10);
  simulator.command({ do: 'traffic', density: 'none' });
  simulator.step(0.05);
  assert.deepEqual([simulator.traffic.read().targets, simulator.state().traffic.count, simulator.state().paused], [[], 0, true]);
});

test('the compass is off by what it is at the nearest airport, and the height counts from the field near it', () => {
  const simulator = world([], HILLS);
  simulator.step(0.05);
  assert.equal(simulator.model.variationEast, 12);
  assert.equal(simulator.state().aircraft.heightFt, 2500, 'twenty miles out at 5,000 feet over hills of 2,500');
  simulator.command({ do: 'place', at: 'KAAA', on: 'air' });
  assert.equal(simulator.state().aircraft.heightFt, 4900, 'over the field at 100 feet');
});

test('an airport whose height the data does not give is as high as the ground there, or at the sea where that is not known', () => {
  const { elevation: _elevation, ...unknown } = FIELD;
  for (const [terrain, height] of [[HILLS, 2500], [null, 0]] as const) {
    const simulator = new World(new FlightModel({ position: HERE, altitudeFt: 5000, startTime: NOON }));
    simulator.setGround({ nav: new MemoryNavSource([{ ...unknown, continuation: (unknown.continuation ?? []).map(({ elevation: _each, ...rest }) => rest) }]), terrain, plan: () => [] });
    simulator.command({ do: 'place', at: 'KAAA', on: 'runway' });
    assert.deepEqual([simulator.state().aircraft.altitudeFt, simulator.state().aircraft.heightFt], [height, 0]);
    // And it can be landed at.
    simulator.command({ do: 'place', at: 'KAAA', on: 'air' });
    simulator.command({ do: 'heading-mode', on: false });
    simulator.command({ do: 'altitude', feet: -1000 });
    for (let i = 0; i < 20 * 60 * 12 && simulator.state().aircraft.phase === 'flying'; i++) {
      simulator.step(0.05);
      // Held over the airport: it is the coming down that is looked at.
      Object.assign(simulator.model.position, HERE);
    }
    assert.deepEqual([simulator.state().aircraft.phase, simulator.state().aircraft.altitudeFt], ['rollout', height]);
  }
});

test('a command from a display is taken only if it is one', () => {
  const good: unknown[] = [
    { do: 'pause', on: true }, { do: 'rate', rate: 8 }, { do: 'place', at: 'KSNA 20R', on: 'runway' }, { do: 'place', at: '', on: 'air' }, { do: 'takeoff' }, { do: 'aircraft', kind: 'jet' },
    { do: 'altitude', feet: 12_000 }, { do: 'speed', knots: 250 }, { do: 'heading', magnetic: 360 }, { do: 'heading-mode', on: false }, { do: 'wind', fromTrue: 270, knots: 40 },
    { do: 'weather', kind: 'line' }, { do: 'traffic', density: 'heavy' }, { do: 'intruder', from: 'climbing' },
  ];
  for (const command of good) assert.deepEqual(checkWorldCommand(command), command);
  assert.deepEqual(checkWorldCommand({ do: 'place', at: '  ksna   20r ', on: 'runway', more: 1 }), { do: 'place', at: 'KSNA 20R', on: 'runway' }, 'as it may be typed');
  const bad: unknown[] = [
    null, 'takeoff', [], {}, { do: 'crash' }, { do: 'pause' }, { do: 'pause', on: 1 }, { do: 'rate', rate: 3 }, { do: 'rate', rate: '8' }, { do: 'place', at: 'KSNA; DROP', on: 'air' }, { do: 'place', at: 'KSNA', on: 'sea' },
    { do: 'place', at: 'TOOLONGIDENT', on: 'air' }, { do: 'place', on: 'air' }, { do: 'aircraft', kind: 'balloon' }, { do: 'altitude', feet: Number.NaN }, { do: 'altitude', feet: 70_000 }, { do: 'speed', knots: -1 },
    { do: 'heading', magnetic: 361 }, { do: 'wind', fromTrue: 90 }, { do: 'wind', fromTrue: 90, knots: 201 }, { do: 'weather', kind: 'hail' }, { do: 'traffic', density: 'some' }, { do: 'intruder', from: 'above' },
  ];
  for (const command of bad) assert.equal(checkWorldCommand(command), null, JSON.stringify(command));
});

test('the bearing from the nose agrees with where the other aircraft is, on every heading', () => {
  for (const heading of [0, 90, 200, 359]) {
    const traffic = new Traffic(9, 'normal');
    traffic.step(0, own({ headingTrue: heading }));
    const nearest = traffic.nearest();
    const target = [...traffic.read().targets].sort((a, b) => a.distanceNm - b.distanceNm)[0];
    const place = advance(HERE, (target?.bearingRelative as number) + heading, target?.distanceNm as number);
    assert.ok(nearest !== null && Math.abs(turnAngle(bearingTrue(HERE, place), nearest.bearingTrue)) < 1e-6, `heading ${heading}`);
  }
});
