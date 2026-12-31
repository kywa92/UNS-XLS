/**
 * PLAN 5/8 with a simulator attached: the
 * clock is the simulator's, and takeoff, landing and flight time follow the
 * aircraft leaving and meeting the ground.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Cdu } from '../src/core/cdu/cdu.ts';
import { FlightTimes, GROUND_SETTLE_MS } from '../src/core/sim/flight-times.ts';
import { demoSample, feedDemo, loseLink, SIM_TIME } from './support/sim.ts';
import { cursorSpans, line, poweredUnit, press, screenText, type } from './support/unit.ts';

function openPlan5(cdu: Cdu): void {
  press(cdu, 'PLAN', 'PLAN', 'PLAN', 'PLAN', 'PLAN');
  assert.equal(cdu.snapshot().pageId, 'PLAN_5');
}

test('the unit\'s date and time are the simulator\'s while it is linked', () => {
  const { cdu, advance } = poweredUnit();
  openPlan5(cdu);
  assert.equal(line(cdu, 4), 'GMT               18:42 ', 'the unit\'s own clock');

  feedDemo(cdu, { simTime: Date.UTC(2027, 1, 14, 6, 5, 59) });
  assert.equal(line(cdu, 3), 'DATE          14 FEB 27 ');
  assert.equal(line(cdu, 4), 'GMT               06:05 ');

  // Between samples the clock runs on by itself.
  advance(1000);
  assert.equal(line(cdu, 4), 'GMT               06:06 ');

  // A paused simulator sends the same time again and again: the clock stands still.
  for (let i = 0; i < 5; i++) {
    advance(1000);
    cdu.simOwnship(demoSample({ simTime: Date.UTC(2027, 1, 14, 6, 6, 0), paused: true }));
  }
  assert.equal(line(cdu, 4), 'GMT               06:06 ');

  // Time acceleration: the simulator's clock runs away from the computer's, and the unit goes with it.
  advance(1000);
  cdu.simOwnship(demoSample({ simTime: Date.UTC(2027, 1, 14, 6, 36, 0) }));
  assert.equal(line(cdu, 4), 'GMT               06:36 ');
});

test('a link that does not know the time leaves the unit\'s clock alone', () => {
  const { cdu } = poweredUnit();
  feedDemo(cdu, { simTime: null });
  openPlan5(cdu);
  assert.equal(line(cdu, 4), 'GMT               18:42 ');
  assert.equal(cdu.system.clockFromSimulator(), false);
});

test('a date or time typed while the simulator sets the clock is refused', () => {
  const { cdu } = poweredUnit();
  feedDemo(cdu);
  openPlan5(cdu);

  // Cursor flow: R2 twice for GMT, type, ENTER. The entry stays in the cursor and flashes.
  press(cdu, 'R2', 'R2');
  type(cdu, '0930');
  cdu.press('ENTER');
  assert.equal(cursorSpans(cdu)[0]?.flash, true);
  assert.equal(cdu.snapshot().buffer, '0930');
  assert.equal(new Date(cdu.system.unitNow()).getUTCHours(), 20, 'the clock was not changed');

  // Scratchpad flow: clear the entry, take the cursor away, type a date and drop it in with R2.
  press(cdu, 'BACK', 'BACK', 'BACK', 'BACK', 'R2');
  assert.equal(cdu.snapshot().cursorFieldId, null);
  type(cdu, '010395');
  cdu.press('R2');
  assert.equal(cdu.snapshot().notice, 'TIME IS FROM SIMULATOR', 'the notice says why');
  assert.equal(cdu.snapshot().cursorFieldId, 'DATE');
  assert.equal(new Date(cdu.system.unitNow()).getUTCFullYear(), 2026);

  // Once the link is lost the clock is the unit's own again and can be set.
  loseLink(cdu);
  cdu.press('ENTER');
  assert.equal(line(cdu, 3), 'DATE          01 MAR 95 ');
  assert.equal(cdu.snapshot().cursorFieldId, 'GMT', 'accepted, and the cursor moves on');
  type(cdu, '0930');
  cdu.press('ENTER');
  assert.equal(line(cdu, 4), 'GMT               09:30 ');
});

test('takeoff, landing and flight time', () => {
  const { cdu, advance } = poweredUnit();
  let simTime = Date.UTC(2026, 11, 25, 20, 42, 44);
  /** A second of flight: the computer's clock and the simulator's move on together. */
  const fly = (seconds: number, onGround: boolean): void => {
    for (let i = 0; i < seconds; i++) {
      advance(1000);
      simTime += 1000;
      cdu.simOwnship(demoSample({ simTime, onGround }));
    }
  };
  feedDemo(cdu, { simTime, onGround: true });
  openPlan5(cdu);
  fly(5, true); // taxi
  assert.deepEqual(screenText(cdu), [
    '        PLAN  5/8       ',
    '                        ',
    'DATE          25 DEC 26 ',
    'GMT               20:42 ',
    '                        ',
    'TAKEOFF           --:-- ',
    'LAND              --:-- ',
    '                        ',
    'FLIGHT TIME       --+-- ',
    '                        ',
  ]);

  // Wheels off at 20:42:50 (the first sample in the air). Nothing shows for the first ten seconds.
  fly(1, false);
  fly(9, false);
  assert.equal(line(cdu, 6), 'TAKEOFF           --:-- ');
  // Ten seconds off the ground: takeoff is the time at that moment, 20:43:00.
  fly(1, false);
  assert.equal(cdu.system.flight.takeoffAt, Date.UTC(2026, 11, 25, 20, 43, 0));
  assert.equal(line(cdu, 6), 'TAKEOFF           20:43 ');
  assert.equal(line(cdu, 9), 'FLIGHT TIME       00+00 ');

  // Two hours of cruise with the simulator's time acceleration on: five minutes go by for each real second.
  for (let i = 0; i < 24; i++) {
    advance(1000);
    simTime += 300_000;
    cdu.simOwnship(demoSample({ simTime, onGround: false }));
  }
  assert.equal(line(cdu, 4), 'GMT               22:43 ');
  assert.equal(line(cdu, 9), 'FLIGHT TIME       02+00 ', 'time acceleration speeds the count up');
  fly(115, false); // to 22:44:55
  assert.equal(line(cdu, 9), 'FLIGHT TIME       02+01 ');
  assert.equal(line(cdu, 7), 'LAND              --:-- ');

  // Touchdown at 22:45:01. The landing shows once the aircraft has stayed down for ten seconds,
  // and the time it shows is the touchdown's.
  fly(5, false);
  fly(1, true);
  fly(9, true);
  assert.equal(line(cdu, 7), 'LAND              --:-- ');
  fly(1, true);
  assert.equal(cdu.system.flight.landAt, Date.UTC(2026, 11, 25, 22, 45, 1));
  assert.deepEqual(screenText(cdu).slice(5), [
    'TAKEOFF           20:43 ',
    'LAND              22:45 ',
    '                        ',
    'FLIGHT TIME       02+02 ',
    '                        ',
  ]);

  // Parked: the flight time no longer counts.
  fly(120, true);
  assert.equal(line(cdu, 9), 'FLIGHT TIME       02+02 ');

  // The next takeoff starts a new flight.
  fly(11, false);
  assert.equal(line(cdu, 6), 'TAKEOFF           22:47 ');
  assert.equal(line(cdu, 7), 'LAND              --:-- ');
  assert.equal(line(cdu, 9), 'FLIGHT TIME       00+00 ');
});

test('a bounce or a touch-and-go is neither a landing nor a new takeoff', () => {
  const times = new FlightTimes();
  let now = SIM_TIME;
  const run = (ms: number, onGround: boolean): void => {
    for (let elapsed = 0; elapsed < ms; elapsed += 500) {
      now += 500;
      times.update(onGround, now, now);
    }
  };
  run(20_000, true);
  assert.equal(times.takeoffAt, null);
  run(8000, false); // a hop of eight seconds
  run(3000, true);
  assert.equal(times.takeoffAt, null, 'not ten seconds off the ground yet');
  run(GROUND_SETTLE_MS + 1000, false);
  const takeoff = times.takeoffAt;
  assert.notEqual(takeoff, null);

  run(600_000, false);
  run(6000, true); // touch ...
  run(30_000, false); // ... and go
  assert.equal(times.landAt, null);
  assert.equal(times.takeoffAt, takeoff, 'still the same flight');

  run(12_000, true);
  assert.notEqual(times.landAt, null);
  assert.equal(times.flightTime(), (times.landAt ?? 0) - (takeoff ?? 0), 'the count stopped at the landing');
  run(3_600_000, true);
  assert.equal(times.flightTime(), (times.landAt ?? 0) - (takeoff ?? 0), 'and stays stopped');
});

test('a unit switched on in flight counts from when it first saw the aircraft flying', () => {
  const times = new FlightTimes();
  times.update(false, 1_000_000, 1_000_000);
  times.update(false, 1_009_999, 1_009_999);
  assert.equal(times.takeoffAt, null);
  times.update(false, 1_010_000, 1_010_000);
  assert.equal(times.takeoffAt, 1_010_000);
  // An hour and a half later, the link having been silent in between: the time is made up when it speaks again.
  times.update(false, 1_010_000 + 90 * 60_000, 1_010_000 + 90 * 60_000);
  assert.equal(times.flightTime(), 90 * 60_000);
});

test('a new time of day set in the simulator during a flight adds nothing to the flight time and takes nothing away', () => {
  // Found by review. Pilots do this: dusk for the approach, say. The flight time was the difference of two
  // clock readings, so setting the clock on by six hours made it a flight of six hours more.
  const fly = (times: FlightTimes, from: { unit: number; host: number }, seconds: number, onGround: boolean): void => {
    for (let i = 0; i < seconds; i++) {
      from.unit += 1000;
      from.host += 1000;
      times.update(onGround, from.unit, from.host);
    }
  };
  for (const [what, setBy] of [['on by six hours', 6 * 3_600_000], ['back by three hours', -3 * 3_600_000], ['on by a day', 86_400_000]] as const) {
    const times = new FlightTimes();
    const clock = { unit: Date.UTC(2026, 11, 25, 14, 0, 0), host: 5_000_000 };
    fly(times, clock, 20, true);
    fly(times, clock, 11 + 1800, false); // the first sample off the ground, ten seconds to make it a takeoff, then half an hour
    assert.equal(times.flightTime(), 1800_000);
    const takeoff = times.takeoffAt;
    clock.unit += setBy; // the pilot picks another time of day
    fly(times, clock, 600, false); // ten more minutes of flight
    // (The one second in which the clock was set is not counted: nothing says how much of it was flown.)
    assert.equal(times.flightTime(), 2399_000, `the clock set ${what}: forty minutes flown, whatever the clock says`);
    assert.equal(times.takeoffAt, takeoff, 'the takeoff stays the reading of the clock at the time');
    fly(times, clock, 30, true);
    assert.equal(times.flightTime(), 2400_000, 'and the landing stops the count at the touchdown');
    assert.equal(times.landAt, clock.unit - 29_000, 'the landing is the reading of the clock at the touchdown');
  }

  // Time acceleration is the clock running, not the clock being set: it counts in full, up to hundreds of times the speed.
  const fast = new FlightTimes();
  const clock = { unit: Date.UTC(2026, 11, 25, 14, 0, 0), host: 5_000_000 };
  fly(fast, clock, 16, false); // in the air from the first sample: a takeoff after ten seconds, then five more
  assert.equal(fast.flightTime(), 5000);
  for (let i = 0; i < 20; i++) {
    clock.unit += 128_000; // 128 times the speed, a sample a second
    clock.host += 1000;
    fast.update(false, clock.unit, clock.host);
  }
  assert.equal(fast.flightTime(), 5000 + 20 * 128_000);

  // A pause is the clock standing still.
  for (let i = 0; i < 60; i++) {
    clock.host += 1000;
    fast.update(false, clock.unit, clock.host);
  }
  assert.equal(fast.flightTime(), 5000 + 20 * 128_000);
});

test('a clock that is put right a little at every reading is counted for what it comes to', () => {
  // Found by review, in the first form of this count. A link runs the simulator's time on between the
  // readings it gets once a second. When the simulator runs slower than that (X-Plane does, below some
  // twenty frames a second), each reading puts the clock back a little. Those steps back were dropped
  // and the steps forward kept: an hour flown at half the rate read as nearly two.
  for (const rate of [1, 0.9, 0.5]) {
    const times = new FlightTimes();
    let host = 5_000_000;
    let trueTime = Date.UTC(2026, 11, 25, 14, 0, 0);
    let reading = trueTime;
    let readingAt = host;
    const sample = (onGround: boolean): void => {
      host += 50; // twenty samples a second
      trueTime += 50 * rate;
      if (host - readingAt >= 1000) {
        reading = trueTime; // what the simulator says, once a second
        readingAt = host;
      }
      times.update(onGround, reading + (host - readingAt), host); // run on at the usual speed in between
    };
    for (let i = 0; i < 20 * 30; i++) sample(true);
    for (let i = 0; i < 20 * 3600; i++) sample(false);
    for (let i = 0; i < 20 * 60; i++) sample(true);
    const byTheClock = (times.landAt ?? 0) - (times.takeoffAt ?? 0);
    const counted = times.flightTime() ?? 0;
    assert.ok(Math.abs(counted - byTheClock) < 3000, `at ${rate} of the usual rate: ${Math.round(byTheClock / 1000)} s by the clock, ${Math.round(counted / 1000)} s counted`);
  }
});

test('the flight times of one connection are not carried into the next', () => {
  // Found by review: after a change of connection in flight, the first link's takeoff was "landed" by the
  // second link's parked aircraft, as a flight that neither of them had made.
  const { cdu, advance } = poweredUnit();
  let simTime = SIM_TIME;
  feedDemo(cdu, { simTime, onGround: false });
  for (let i = 0; i < 15; i++) {
    advance(1000);
    simTime += 1000;
    cdu.simOwnship(demoSample({ simTime, onGround: false }));
  }
  assert.notEqual(cdu.system.flight.takeoffAt, null);

  // Another link, whose aircraft is parked somewhere else on another day.
  cdu.simAttach({ kind: 'msfs', label: 'MSFS SIMCONNECT' });
  cdu.simStatus({ state: 'live', detail: '', simulator: 'MSFS 2024', address: null });
  simTime = Date.UTC(2026, 11, 20, 10, 0, 0);
  for (let i = 0; i < 30; i++) {
    advance(1000);
    simTime += 1000;
    cdu.simOwnship(demoSample({ simTime, onGround: true, groundSpeedKt: 0 }));
  }
  openPlan5(cdu);
  assert.deepEqual(screenText(cdu).slice(2), [
    'DATE          20 DEC 26 ',
    'GMT               10:00 ',
    '                        ',
    'TAKEOFF           --:-- ',
    'LAND              --:-- ',
    '                        ',
    'FLIGHT TIME       --+-- ',
    '                        ',
  ]);
});

test('a power cycle of the unit forgets the flight times, as it forgets everything else', () => {
  const { cdu, advance } = poweredUnit();
  let simTime = SIM_TIME;
  feedDemo(cdu, { simTime, onGround: false });
  for (let i = 0; i < 12; i++) {
    advance(1000);
    simTime += 1000;
    cdu.simOwnship(demoSample({ simTime, onGround: false }));
  }
  assert.notEqual(cdu.system.flight.takeoffAt, null);
  cdu.keyDown('ON');
  advance(3000);
  cdu.keyUp('ON');
  advance(2000);
  cdu.press('ON');
  advance(1000);
  assert.equal(cdu.system.flight.takeoffAt, null);
});
