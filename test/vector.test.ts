/**
 * A heading that the pilot has typed (src/core/guidance/vector.ts, and what the tracker and the steering make of it): where a line
 * over the ground meets a leg, by figures from paper; and flights in a closed loop, from either side of a leg, at every angle to
 * it, at three speeds, with wind from every side.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Cdu } from '../src/core/cdu/cdu.ts';
import { planWaypoint } from '../src/core/fpl/plans.ts';
import { advance, bearingTrue, crossingAhead, turnAngle, wrap360 } from '../src/core/geo/course.ts';
import type { ArcPath, Path, TurnSide } from '../src/core/geo/path.ts';
import { pathState, trackPath, trackTo } from '../src/core/geo/path.ts';
import type { Position } from '../src/core/geo/position.ts';
import { distanceNm, EARTH_RADIUS_NM } from '../src/core/geo/position.ts';
import type { InFlight } from '../src/core/guidance/maneuver.ts';
import { DEFAULT_TURN_PROFILE } from '../src/core/guidance/turn.ts';
import { isMet, meetingOf, outlook, trackOf } from '../src/core/guidance/vector.ts';
import { CALM, headingForTrack, windVelocity } from '../src/core/guidance/wind.ts';
import { FlightModel } from '../src/core/sim/flight-model.ts';
import { approachNav, DECLINATION, DRK, radial, VARIATION } from './fixtures/approach.ts';
import { onApproach } from './support/approach.ts';
import { fix } from './support/corner.ts';
import { hold } from './support/hold.ts';
import { SteeredFlight } from './support/steered.ts';
import { poweredUnit } from './support/unit.ts';

/** The heading that is flown, for the type checker anew each time. */
const vectorOf = (cdu: Cdu): number | null => cdu.system.tracker.vector?.headingMag ?? null;
const near = (actual: number, expected: number, within: number, what: string): void => assert.ok(Math.abs(actual - expected) <= within, `${what}: ${actual} is not within ${within} of ${expected}`);
const DEGREE_NM = (EARTH_RADIUS_NM * Math.PI) / 180;

// ---------------------------------------------------------------- on paper

test('two lines cross where they do on a globe, ahead of whoever flies one of them', () => {
  // Along the equator to the meridian of one degree east: a degree of the earth's circumference.
  const meridian = [{ lat: -5, lon: 1 }, { lat: 5, lon: 1 }] as const;
  near(crossingAhead({ lat: 0, lon: 0 }, 90, ...meridian) ?? 0, DEGREE_NM, 1e-6, 'east');
  // The other way it is all the rest of the way round to the far side of the same meridian: half a circle less that degree.
  near(crossingAhead({ lat: 0, lon: 0 }, 270, ...meridian) ?? 0, 179 * DEGREE_NM, 1e-6, 'west');
  // From a mile beside a line, at thirty degrees to it: two miles.
  const from = advance({ lat: 40, lon: -100 }, 90, 1);
  near(crossingAhead(from, 330, { lat: 40, lon: -100 }, advance({ lat: 40, lon: -100 }, 0, 50)) ?? 0, 2, 0.001, 'thirty degrees');
  assert.equal(crossingAhead(from, 0, { lat: 1, lon: 1 }, { lat: 1, lon: 1 }), null, 'no line');
  assert.equal(crossingAhead({ lat: 0, lon: 0 }, 90, { lat: 0, lon: 10 }, { lat: 0, lon: 20 }), null, 'the same line');
});

test('a heading meets a course before its waypoint, behind it, or never', () => {
  const end = { lat: 40, lon: -100 };
  const course = trackTo(end, 0, 40);
  // Five miles to the right of the course and twenty before the waypoint.
  const from = advance(advance(end, 180, 20), 90, 5);
  for (const [track, where, nm] of [[330, 'before', 10], [270, 'before', 5], [225, 'before', 7.07], [350, 'beyond', 28.79], [347, 'beyond', 22.23], [345, 'before', 19.3], [0, null, 0], [10, null, 0], [90, null, 0], [180, null, 0]] as const) {
    const met = meetingOf(course, from, track);
    assert.equal(met?.where ?? null, where, `on ${track}`);
    if (met === null) continue;
    // By the plane triangle. On the globe the two lines run together by a little more.
    near(met.nm, nm, 0.02 + nm / 100, `on ${track}`);
    near(pathState(course, met.place).crossTrackNm ?? 9, 0, 0.001, `the place, on ${track}`);
    near(turnAngle(met.courseTrue, 0), 0, 0.1, `the course there, on ${track}`);
  }
  // The course is a line: it is met as well where it has not begun.
  assert.equal(meetingOf(course, advance(advance(end, 180, 60), 90, 5), 270)?.where, 'before');
  // One that would take half of the continent is none.
  assert.equal(meetingOf(course, from, 359.7), null);
  assert.equal(meetingOf(trackPath(end, end), from, 270), null, 'no course');
});

test('an arc is met between its two ends, from outside and from inside, and nowhere else on its circle', () => {
  const center = { lat: 40, lon: -100 };
  const arc: ArcPath = { kind: 'arc', center, radiusNm: 10, turn: 'R', start: advance(center, 200, 10), end: advance(center, 320, 10) };
  for (const [bearing, nm, track, there, course, how] of [
    [260, 20, 80, 260, 350, 'straight at the middle from outside'],
    [260, 4, 260, 260, 350, 'from inside'],
    [80, 20, 260, 260, 350, 'across the circle, from its other side'],
    [230, 20, 50, 230, 320, 'near its beginning'],
    [180, 20, 0, null, 0, 'where the circle is no arc'],
    [340, 20, 160, null, 0, 'behind its end'],
    [260, 20, 45, null, 0, 'past the circle on the one side'],
    [260, 20, 115, null, 0, 'and on the other'],
    [260, 20, 260, null, 0, 'away from it'],
  ] as const) {
    const met = meetingOf(arc, advance(center, bearing, nm), track);
    assert.equal(met === null, there === null, how);
    if (met === null || there === null) continue;
    near(distanceNm(met.place, center), 10, 0.001, how);
    // The lines of longitude run together: twenty miles to the east north is almost a degree off.
    near(turnAngle(bearingTrue(center, met.place), there), 0, 1, how);
    near(turnAngle(met.courseTrue, course), 0, 1, `${how}: the direction of the arc there`);
    assert.equal(met.where, 'before');
  }
  // Most of a circle can be met twice by the same heading: the first time counts.
  const wide: ArcPath = { ...arc, end: advance(center, 100, 10) };
  near(meetingOf(wide, advance(center, 260, 20), 80)?.nm ?? 0, 10, 0.05, 'on this side of the circle, and not on the other');
});

test('a heading gives a track by the wind triangle', () => {
  const air = { tasKt: 200, wind: windVelocity(270, 40) };
  near(trackOf(0, air), (Math.atan2(40, 200) * 180) / Math.PI, 1e-9, 'north, with the wind from the west');
  assert.deepEqual([trackOf(123, { tasKt: 0, wind: CALM }), Math.round(trackOf(90, air))], [123, 90]);
});

// ------------------------------------------------------------- the closed loop

const A = fix('AAA', { lat: 40, lon: -100 });
const B = fix('BBB', advance(A.position, 0, 90));
const C = fix('CCC', advance(B.position, 40, 60));
const D = fix('DDD', advance(C.position, 90, 60));

interface Start {
  tasKt?: number;
  windFromTrue?: number;
  windKt?: number;
  /** How far along the leg from A to B, and how far to the right of it, in nautical miles. */
  alongNm?: number;
  offNm?: number;
  headingTrue?: number;
  variationEast?: number;
}

/** A unit on the leg from A to B, which leads north, that steers an aircraft somewhere beside it. */
function start({ tasKt = 220, windFromTrue = 0, windKt = 0, alongNm = 15, offNm = 6, headingTrue = 0, variationEast = 0 }: Start = {}): { cdu: Cdu; model: FlightModel; flight: SteeredFlight; beside(): number; at(): Position } {
  const unit = poweredUnit();
  const { cdu } = unit;
  cdu.system.plans.replace('active', [A, B, C, D].map(planWaypoint));
  const model = new FlightModel({ position: advance(advance(A.position, 0, alongNm), 90, offNm), tasKt, windFromTrue, windKt, altitudeFt: 9000, headingTrue, variationEast });
  const flight = new SteeredFlight(unit, model);
  cdu.system.flyLeg(planWaypoint(A), planWaypoint(B));
  cdu.setSteering(true);
  const at = (): Position => cdu.system.position as Position;
  return { cdu, model, flight, at, beside: () => cdu.system.tracker.state(at())?.crossTrackNm ?? Number.NaN };
}

const WINDS = [[0, 0], [90, 40], [270, 40], [180, 40], [0, 40]] as const;

test('an intercept comes onto the leg from either side, at every angle, speed and wind, and hardly crosses it', () => {
  let flights = 0;
  for (const tasKt of [120, 250, 450]) {
    for (const [windFromTrue, windKt] of WINDS) {
      for (const side of [-1, 1]) {
        for (const angle of [30, 60, 90, 125, 150]) {
          const { cdu, flight, beside, model } = start({ tasKt, windFromTrue, windKt, alongNm: 30, offNm: side * (tasKt < 200 ? 3 : 7) });
          const { tracker } = cdu.system;
          const heading = wrap360(-side * angle);
          const what = `${tasKt} kt, wind ${windFromTrue}/${windKt}, ${side < 0 ? 'left' : 'right'}, ${angle} degrees`;
          cdu.system.flyHeading({ headingMag: heading, turn: null, mode: 'intercept' });
          // A heading that the wind carries away from the leg is one of the cases that the messages are for.
          if (cdu.system.listMessages().some(({ text }) => text === 'NO COURSE INTERCEPT')) continue;
          flights += 1;
          assert.ok(flight.flyUntil(() => tracker.vector === null, 1500), `${what}: never met`);
          assert.ok(beside() * side > 0, `${what}: the turn begins before the leg`);
          let across = 0;
          flight.fly(240, () => (across = Math.max(across, -beside() * side)));
          near(across, 0, 0.3, `${what}: across the leg`);
          near(beside(), 0, 0.05, `${what}: four minutes later`);
          near(turnAngle(model.sample().trackTrue, 0), 0, 1.5, `${what}: along it`);
          assert.deepEqual([tracker.leg?.from?.ident, tracker.leg?.to.ident], ['AAA', 'BBB']);
        }
      }
    }
  }
  assert.ok(flights >= 135, `${flights} flights`);
});

test('where a heading meets the leg is known when it is typed: the turn to it and the wind are in it', () => {
  for (const [windFromTrue, windKt] of WINDS) {
    for (const [headingTrue, heading, turn] of [[0, 300, null], [90, 300, null], [180, 290, null], [90, 270, 'R'], [90, 270, 'L'], [350, 330, 'R']] as Array<[number, number, TurnSide | null]>) {
      const { cdu, flight, beside, at } = start({ windFromTrue, windKt, headingTrue, offNm: 9, alongNm: 5 });
      // The wind is learned in the first minute, and the aircraft flies straight meanwhile.
      cdu.system.flyHeading({ headingMag: headingTrue, turn: null, mode: 'select' });
      flight.fly(20);
      const leg = cdu.system.tracker.leg;
      assert.ok(leg);
      const what = `wind ${windFromTrue}/${windKt}, from ${headingTrue} to ${turn ?? ''}${heading}`;
      const met = cdu.system.meeting(leg.path, heading, turn);
      cdu.system.flyHeading({ headingMag: heading, turn, mode: 'select' });
      let place: Position | null = null;
      let before = beside();
      let [last, flown] = [at(), 0];
      flight.fly(900, () => {
        if (place === null) flown += distanceNm(last, at());
        last = at();
        if (place === null && before * beside() <= 0) place = at();
        before = beside();
      });
      assert.ok(met !== null && met !== undefined && place !== null, `${what}: it meets the leg`);
      near(distanceNm(met.place, place), 0, 0.45, what);
      near(met.nm, flown, 0.75, `${what}: and the way there`);
      assert.equal(cdu.system.tracker.vector?.mode, 'select', 'and flies on over it');
    }
  }
});

test('a heading is flown as it was typed, whatever the wind makes of it, and by the side that was given', () => {
  for (const variationEast of [0, 12, -14]) {
    const { cdu, model, flight } = start({ windFromTrue: 300, windKt: 45, variationEast, headingTrue: 40 });
    cdu.system.flyHeading({ headingMag: 40, turn: null, mode: 'select' });
    flight.fly(90);
    near(turnAngle(model.sample().headingMag, 40), 0, 0.2, 'the heading');
    assert.ok(Math.abs(turnAngle(model.sample().trackTrue, 40 + variationEast)) > 5, 'and not the track');
    assert.equal(cdu.system.steering.command?.mode, 'heading');
    // Two hundred degrees to the right is a hundred and sixty to the left.
    for (const [turn, headingMag] of [['R', 240], ['L', 40], ['L', 200], ['R', 160], ['L', 170], ['R', 173], ['R', 170], ['L', 174]] as Array<[TurnSide, number]>) {
      const sign = turn === 'R' ? 1 : -1;
      // Three or four degrees the other way is no order to go all the way round.
      const short = turnAngle(model.sample().headingMag, headingMag);
      const round = Math.abs(short) < 5 ? sign * short : wrap360(sign * short);
      cdu.system.flyHeading({ headingMag, turn, mode: 'select' });
      let turned = 0;
      let last = model.sample().headingMag;
      flight.fly(240, () => {
        turned += turnAngle(last, model.sample().headingMag);
        last = model.sample().headingMag;
      });
      near(turned, sign * round, 1, `${turn}${headingMag}`);
      near(turnAngle(cdu.system.coupling.bugMag ?? Number.NaN, headingMag), 0, 1e-9, 'and the bug stands on the number');
      assert.equal(cdu.system.tracker.vector?.turn, null, 'once most of the turn is done the side has done its part');
    }
  }
});

test('the leg waits while a heading is flown: it neither ends nor gives way, and when the heading is taken back the unit goes on with the right one', () => {
  const { cdu, flight, beside, at } = start({ offNm: 0.5, alongNm: 60 });
  const { system } = cdu;
  const messages = (): string[] => system.listMessages().map(({ text }) => text).filter((text) => text !== 'ENTRY REQUIRED');
  flight.fly(30);
  assert.deepEqual(messages(), []);
  // Beside the leg and past its waypoint, and past where the next leg would have begun.
  system.flyHeading({ headingMag: 20, turn: null, mode: 'select' });
  assert.deepEqual(messages(), ['NO AUTO LEG CHG']);
  assert.deepEqual([system.tracker.next(), system.tracker.noAutoChange()], [null, 'heading']);
  flight.fly(900, () => {
    assert.equal(system.tracker.leg?.to.ident, 'BBB');
    assert.equal(system.tracker.alert, false);
  });
  assert.ok(distanceNm(at(), B.position) > 20 && (system.tracker.state(at())?.alongToGoNm ?? 0) < -10);
  system.leaveHeading();
  flight.fly(1);
  assert.deepEqual([system.tracker.leg?.from?.ident, system.tracker.leg?.to.ident, messages()], ['BBB', 'CCC', []]);
  flight.fly(420);
  near(beside(), 0, 0.05, 'on the leg to CCC');

  // With the leg change on MAN it goes back to the leg that it left.
  system.setLegChange('MAN');
  system.flyHeading({ headingMag: 90, turn: null, mode: 'select' });
  flight.fly(120);
  system.leaveHeading();
  flight.fly(300);
  assert.equal(system.tracker.leg?.to.ident, 'CCC');
  near(beside(), 0, 0.05, 'and along it');
});

test('a direct-to ends a heading at once; a leg made on NAVIGATION does not', () => {
  const { cdu, flight } = start();
  const { system } = cdu;
  system.flyHeading({ headingMag: 90, turn: null, mode: 'select' });
  flight.fly(30);
  system.flyLeg(planWaypoint(B), planWaypoint(C));
  assert.deepEqual([system.tracker.vector?.headingMag, system.tracker.leg?.to.ident], [90, 'CCC']);
  system.directTo(planWaypoint(D));
  assert.deepEqual([system.tracker.vector, system.tracker.leg?.to.ident], [null, 'DDD']);
  flight.fly(1);
  assert.notEqual(system.steering.command?.mode, 'heading');
});

test('what a heading ends, and what ends a heading: a pattern; another link, a power-off', () => {
  const { cdu, flight } = start({ offNm: 0, alongNm: 82 });
  const { system } = cdu;
  system.setHold('active', 1, hold(0));
  assert.ok(flight.flyUntil(() => system.tracker.holding !== null, 400));
  system.flyHeading({ headingMag: 90, turn: null, mode: 'select' });
  assert.equal(system.tracker.maneuver, null);
  flight.fly(60);
  assert.deepEqual([system.tracker.vector?.headingMag, system.tracker.maneuver, system.tracker.leg?.to.ident], [90, null, 'BBB']);
  cdu.simAttach({ kind: 'xplane', label: 'ANOTHER' });
  assert.equal(system.tracker.vector, null);
  system.flyHeading({ headingMag: 90, turn: null, mode: 'intercept' });
  system.powerUp();
  assert.deepEqual([system.tracker.vector, system.listMessages().some(({ id }) => id === 'INTERCEPT')], [null, false]);
});

test('an intercept is flown by the variation where the aircraft is, east or west', () => {
  for (const variationEast of [25, -25]) {
    for (const side of [-1, 1]) {
      const { cdu, model, flight, beside } = start({ variationEast, offNm: side * 5 });
      const { system } = cdu;
      // Forty-five degrees to the leg, as a true heading; the number that is typed is another one.
      const headingMag = wrap360(-side * 45 - variationEast);
      system.flyHeading({ headingMag, turn: null, mode: 'intercept' });
      assert.deepEqual(system.listMessages().filter(({ id }) => id === 'INTERCEPT'), []);
      flight.fly(50);
      near(turnAngle(model.headingTrue, -side * 45), 0, 0.3, `${variationEast}, ${side}`);
      near(turnAngle(system.steeringPanel().trackMag ?? Number.NaN, headingMag), 0, 0.3, 'with no wind, the track that it gives');
      assert.ok(flight.flyUntil(() => system.tracker.vector === null, 600));
      assert.ok(beside() * side > 0.2, 'in good time');
      flight.fly(200);
      near(beside(), 0, 0.03, `${variationEast}, ${side}`);
      // And one at less to the leg than the variation is: its number, taken for a true heading, leads the other way on one side of the leg.
      system.flyHeading({ headingMag: wrap360(-side * 20 - variationEast), turn: null, mode: 'intercept' });
      model.position = advance(model.position, 90 * side, 4);
      flight.fly(4);
      assert.deepEqual(system.listMessages().filter(({ id }) => id === 'INTERCEPT').map(({ text }) => text), []);
      assert.ok(flight.flyUntil(() => system.tracker.vector === null, 600), 'twenty degrees to the leg, where the variation is twenty-five');
      assert.ok(beside() * side > 0.05, `${variationEast}, ${side}: before the leg, and not once the aircraft is across it: ${beside()}`);
    }
  }
});

test('what the steering panel has of a typed heading: the number, the track that the wind makes of it, and that it can be flown', () => {
  const { cdu, flight } = start({ windFromTrue: 270, windKt: 60, tasKt: 150, variationEast: 10 });
  const { system } = cdu;
  system.flyHeading({ headingMag: 350, turn: null, mode: 'select' });
  flight.fly(60);
  const panel = system.steeringPanel();
  assert.deepEqual([panel.mode, panel.headingMag, panel.held, panel.fault], ['heading', 350, true, null]);
  // The heading points straight at the wind's side, as true directions go: it is carried off by all of it.
  near(turnAngle(350, panel.trackMag ?? Number.NaN), (Math.atan2(60, 150) * 180) / Math.PI, 0.5, 'carried to the right');
  // A simulator that says nothing of the airspeed: the heading is flown all the same, and nobody knows the track.
  const unit = poweredUnit();
  unit.cdu.system.plans.replace('active', [A, B].map(planWaypoint));
  const model = new FlightModel({ position: advance(A.position, 0, 10), tasKt: 200, altitudeFt: 9000, headingTrue: 0, variationEast: 10 });
  const blind = new SteeredFlight(unit, model, { tamper: (sample) => ({ ...sample, tasKt: null, windFromTrue: null, windKt: null }) });
  unit.cdu.setSteering(true);
  unit.cdu.system.flyHeading({ headingMag: 60, turn: null, mode: 'select' });
  blind.fly(60);
  near(turnAngle(model.headingTrue, 70), 0, 0.3, 'flown');
  assert.deepEqual([unit.cdu.system.steering.command?.headingTrue, unit.cdu.system.steering.command?.trackTrue].map((degrees) => Math.round(degrees ?? -1)), [70, 70]);
});

test('farther than 125 miles from the leg no heading is flown any more, to either side, and the unit says that it does not steer', () => {
  const west = start({ tasKt: 450, offNm: -118, headingTrue: 270 });
  west.cdu.system.flyHeading({ headingMag: 270, turn: null, mode: 'select' });
  assert.ok(west.flight.flyUntil(() => west.cdu.system.tracker.vector === null, 120));
  assert.equal(west.cdu.system.steering.fault, 'cross-track');

  const { cdu, model, flight } = start({ tasKt: 450, offNm: 118, headingTrue: 90 });
  const { system } = cdu;
  system.flyHeading({ headingMag: 90, turn: null, mode: 'select' });
  flight.fly(30);
  assert.equal(system.steering.command?.mode, 'heading');
  assert.equal(system.listMessages().some(({ text }) => text === 'STRG INVALID'), false);
  assert.ok(flight.flyUntil(() => system.tracker.vector === null, 120));
  assert.deepEqual([system.steering.command, system.steering.fault, system.coupling.state], [null, 'cross-track', 'armed']);
  assert.ok(system.listMessages().some(({ text }) => text === 'STRG INVALID'));
  assert.equal(system.listMessages().some(({ text }) => text === 'NO AUTO LEG CHG'), false);
  // A heading typed out there is not flown either.
  void model;
  system.flyHeading({ headingMag: 270, turn: null, mode: 'select' });
  flight.fly(1);
  assert.equal(system.tracker.vector, null);
});

test('without a leg a heading is flown all the same; on the ground it waits for the takeoff, and it ends with the landing', () => {
  const unit = poweredUnit();
  const { cdu } = unit;
  const { system } = cdu;
  const model = new FlightModel({ position: A.position, tasKt: 160, altitudeFt: 700, headingTrue: 90 });
  model.onGround = true;
  const flight = new SteeredFlight(unit, model);
  cdu.setSteering(true);
  system.flyHeading({ headingMag: 130, turn: null, mode: 'select' });
  flight.fly(5);
  assert.deepEqual([system.steering.fault, system.coupling.state, system.tracker.vector?.headingMag], ['not-flying', 'armed', 130]);
  model.onGround = false;
  flight.fly(60);
  near(turnAngle(model.sample().headingMag, 130), 0, 0.2, 'the heading, with no plan at all');
  // Down, still fast: a touch of the runway is no landing.
  model.onGround = true;
  model.rollKt = 90;
  flight.fly(3);
  assert.equal(system.tracker.vector?.headingMag, 130);
  model.rollKt = 20;
  flight.fly(3);
  assert.equal(system.tracker.vector, null);
  // The first heading of the next flight is another one. It waits for its takeoff.
  system.flyHeading({ headingMag: 200, turn: null, mode: 'select' });
  flight.fly(20);
  assert.equal(vectorOf(cdu), 200);
});

test('what is said of an intercept: at once for a heading that was just typed, and after that not for every gust', () => {
  const { cdu, model, flight } = start({ offNm: 6 });
  const { system } = cdu;
  const said = (): string[] => system.listMessages().filter(({ id }) => id === 'INTERCEPT').map(({ text, lamp }) => `${text}${lamp ? ' *' : ''}`);
  system.flyHeading({ headingMag: 330, turn: null, mode: 'intercept' });
  assert.deepEqual(said(), []);
  system.flyHeading({ headingMag: 20, turn: null, mode: 'intercept' });
  assert.deepEqual(said(), ['NO COURSE INTERCEPT *']);
  // From here the leg's waypoint is seventy-five miles on: five degrees are too few.
  system.flyHeading({ headingMag: 356, turn: null, mode: 'intercept' });
  assert.deepEqual(said(), ['INTERCEPT PAST FIX *']);
  system.flyHeading({ headingMag: 356, turn: null, mode: 'select' });
  assert.deepEqual(said(), [], 'a heading that is to meet nothing');
  // A wind from the left that carries the aircraft off its heading of 340 to the wrong side of the leg's direction, for two seconds, and then for good.
  system.flyHeading({ headingMag: 340, turn: null, mode: 'intercept' });
  flight.fly(30);
  assert.deepEqual(said(), []);
  model.windFromTrue = 270;
  model.windKt = 110;
  flight.fly(2);
  assert.deepEqual(said(), []);
  model.windKt = 0;
  flight.fly(10);
  assert.deepEqual(said(), []);
  // Two seconds once more: what was seen before does not count.
  model.windKt = 110;
  flight.fly(2);
  assert.deepEqual(said(), []);
  flight.fly(13);
  assert.deepEqual(said(), ['NO COURSE INTERCEPT *']);
  // Once the pilot has read it the lamp does not flash again, however long it goes on.
  assert.equal(cdu.getScreen().msgLamp, 'flash');
  cdu.press('MSG');
  cdu.press('NAV');
  assert.notEqual(cdu.getScreen().msgLamp, 'flash');
  flight.fly(20);
  assert.deepEqual(said(), ['NO COURSE INTERCEPT *']);
  assert.notEqual(cdu.getScreen().msgLamp, 'flash');
  // Once the heading is taken back there is nothing to say of it.
  system.leaveHeading();
  assert.deepEqual(said(), []);
});

test('an arc of an approach is joined from outside and from inside, whichever way it goes, and the aircraft then goes round it', () => {
  const nav = approachNav();
  const flights = { met: 0, missed: 0 };
  for (const [transition, course] of [['D259J', 1], ['D349J', -1]] as const) {
    for (const [windFromTrue, windKt] of [[0, 0], [60, 30], [250, 30]] as const) {
      // The arcs lie ten miles from the VOR and end on its radial 305. The aircraft comes to them from farther out and from the middle.
      for (const [from, nm, towards] of [[-24, 19, 0], [-30, 18, 14], [-28, 3, 180], [-24, 4, 165]] as const) {
        const at = 305 + course * from;
        // Towards the VOR is nought, away from it a half circle.
        const heading = wrap360(at + 180 + course * towards);
        const { cdu, model, flight } = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition, from: 0, tasKt: 170, windFromTrue, windKt, model: { headingTrue: wrap360(heading + VARIATION) } });
        const { system } = cdu;
        model.position = radial(at, nm);
        cdu.system.flyHeading({ headingMag: heading, turn: null, mode: 'select' });
        flight.fly(20);
        assert.equal(system.flyInto(1), true);
        system.flyHeading({ headingMag: heading, turn: null, mode: 'intercept' });
        const what = `${transition}, wind ${windFromTrue}/${windKt}, from radial ${at} at ${nm} NM on ${Math.round(heading)}`;
        const beside = (): number => distanceNm(system.position as Position, DRK.position) - 10;
        assert.equal(system.tracker.leg?.path.kind, 'arc', what);
        const said = system.listMessages().filter(({ id }) => id === 'INTERCEPT').map(({ text }) => text);
        const met = flight.flyUntil(() => system.tracker.vector === null, 600);
        if (said.length > 0) {
          // The wind takes it past the arc, and the unit has said so.
          assert.deepEqual([said, met], [['NO ARC INTERCEPT'], false], what);
          flights.missed += 1;
          continue;
        }
        assert.ok(met, `${what}: never met`);
        const side = Math.sign(beside());
        let across = 0;
        let last = Number.NaN;
        flight.fly(400, () => {
          if (system.tracker.leg?.path.kind !== 'arc') return;
          across = Math.max(across, -side * beside());
          last = beside();
        });
        flights.met += 1;
        near(across, 0, 0.3, `${what}: across it`);
        near(last, 0, 0.12, `${what}: at its end`);
        assert.ok((system.tracker.leg?.toIndex ?? 0) >= 2 && system.tracker.legChange === 'AUTO', `${what}: and on along the approach`);
      }
    }
  }
  assert.ok(flights.met >= 20 && flights.met + flights.missed === 24, JSON.stringify(flights));
});

test('Found by random flights: an arc is met where the heading leads to it, also from across its circle and from before its beginning', () => {
  const nav = approachNav();
  for (const [transition, side] of [['D259J', 1], ['D349J', -1]] as const) {
    for (const [windFromTrue, windKt] of [[0, 0], [20, 25], [250, 40]] as const) {
      // By the radials of the VOR, counted from 305, on which both arcs end: over the VOR from its other side; and from before the
      // beginning of the arc, across the edge of its circle. How much is left of the way to the arc when the turn onto it begins; and
      // after how many seconds the aircraft is on the arc.
      for (const [at, nm, towards, most, seconds] of [[-203, 18, -23, 2, 45], [-95, 16, 50, 1, 25]] as const) {
        const trackTrue = wrap360(305 + side * towards + DECLINATION);
        const { headingTrue } = headingForTrack(trackTrue, { tasKt: 170, wind: windVelocity(windFromTrue, windKt) });
        const { cdu, model, flight } = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition, from: 0, tasKt: 170, windFromTrue, windKt, model: { headingTrue } });
        const { system } = cdu;
        model.position = radial(305 + side * at, nm);
        flight.fly(1);
        assert.equal(system.flyInto(1), true);
        const path = system.tracker.leg?.path as Path;
        system.flyHeading({ headingMag: model.sample().headingMag, turn: null, mode: 'intercept' });
        const what = `${transition}, wind ${windFromTrue}/${windKt}, from ${at} at ${nm} NM`;
        const meeting = meetingOf(path, system.position as Position, trackTrue);
        assert.ok(meeting !== null && meeting.nm > nm, what);
        assert.deepEqual(system.listMessages().filter(({ id }) => id === 'INTERCEPT'), [], what);
        assert.ok(flight.flyUntil(() => system.tracker.vector === null, 900), what);
        const left = distanceNm(system.position as Position, meeting.place);
        assert.ok(left < most, `${what}: turned ${left.toFixed(1)} NM before the arc, of ${meeting.nm.toFixed(1)}`);
        flight.fly(seconds);
        assert.equal(system.tracker.leg?.path.kind, 'arc', what);
        near(distanceNm(system.position as Position, DRK.position), 10, 0.1, `${what}: on the arc`);
      }
    }
  }
});

test('the turn onto an arc is begun near where the heading meets it, and nowhere else on its circle', () => {
  const center = { lat: 40, lon: -100 };
  const arc = (radiusNm: number, turn: TurnSide, from: number, to: number): ArcPath => ({ kind: 'arc', center, radiusNm, turn, start: advance(center, from, radiusNm), end: advance(center, to, radiusNm) });
  for (const [path, tasKt, from, track, most, how] of [
    [arc(10, 'R', 200, 320), 220, advance(center, 80, 20), 260, 2.5, 'over the middle'],
    [arc(10, 'L', 320, 200), 220, advance(center, 80, 20), 260, 2.5, 'and with the arc the other way round'],
    [arc(10, 'R', 200, 320), 220, advance(advance(center, 80, 20), 170, 4), 260, 2.5, 'beside the middle'],
    [arc(20, 'R', 242, 108), 90, advance(center, 153, 28), 5, 1.5, 'a slow aircraft and a wide circle'],
    [arc(20, 'R', 242, 108), 90, advance(center, 153, 24), 17, 3, 'along the edge of the circle, almost against the arc'],
    [arc(7, 'R', 258, 101), 250, advance(center, 167, 16), 347, 4, 'from behind the end of the arc'],
    [arc(10, 'R', 259, 305), 170, advance(center, 210, 16), 355, 1, 'from before its beginning, across the edge of the circle'],
  ] as const) {
    const meeting = meetingOf(path, from, track);
    assert.ok(meeting !== null && meeting.nm > path.radiusNm, how);
    let nm = 0;
    while (nm < meeting.nm && !isMet(path, { position: advance(from, track, nm), trackTrue: track, air: { tasKt, wind: CALM }, bankDeg: 0 }, track, null, DEFAULT_TURN_PROFILE, null)) nm += 0.05;
    const before = meeting.nm - nm;
    assert.ok(before > 0.1 && before < most, `${how}: ${before.toFixed(2)} NM before the arc, of ${meeting.nm.toFixed(1)}`);
  }
});

test('a heading that leads past the end of an arc is flown, though the turn to it points at the arc for a moment', () => {
  const center = { lat: 40, lon: -100 };
  const arc: ArcPath = { kind: 'arc', center, radiusNm: 10, turn: 'R', start: advance(center, 259, 10), end: advance(center, 305, 10) };
  // A mile inside the circle, just past the end of the arc, and pointing back at it.
  const now: InFlight = { position: advance(center, 308, 8.9), trackTrue: 270, air: { tasKt: 170, wind: CALM }, bankDeg: 0 };
  const ask = (heading: number): unknown[] => [outlook(arc, now, heading, null, DEFAULT_TURN_PROFILE)?.where ?? null, isMet(arc, now, heading, null, DEFAULT_TURN_PROFILE, null)];
  assert.deepEqual(ask(270), ['before', true]);
  assert.deepEqual(ask(330), [null, false]);
});

test('an outlook looks through the turn: a leg that is crossed on the way round is met there', () => {
  const course = trackPath(A.position, B.position);
  const at = (offNm: number, trackTrue: number): InFlight => ({ position: advance(advance(A.position, 0, 40), 90, offNm), trackTrue, air: { tasKt: 220, wind: CALM }, bankDeg: 0 });
  // Half a mile to the right of the leg and along it: on a heading of 300 the aircraft is across it before it is on its heading.
  const met = outlook(course, at(0.5, 0), 300, null, DEFAULT_TURN_PROFILE);
  assert.ok(met !== null && met.where === 'before');
  near(pathState(course, met.place).crossTrackNm ?? 9, 0, 0.35, 'met in the turn');
  // From the left, turning right all the way round to 270: over the leg once to the right, which is not how the heading goes over it,
  // and met on the way back.
  const back = outlook(course, at(-0.3, 0), 270, 'R', DEFAULT_TURN_PROFILE);
  assert.ok(back !== null && back.nm > 6, `${String(back?.nm)}`);
  // A heading that is flown already has no turn in it.
  near(outlook(course, at(5, 330), 330, null, DEFAULT_TURN_PROFILE)?.nm ?? 0, 10, 0.05, 'straight on');
});

test('an aircraft that is on its way along a leg has met it: on a course behind its waypoint too, on an arc only between the two ends', () => {
  const now = (position: Position, trackTrue: number): InFlight => ({ position, trackTrue, air: { tasKt: 220, wind: CALM }, bankDeg: 0 });
  const met = (path: ArcPath | ReturnType<typeof trackPath>, position: Position, alongTrue: number): unknown => {
    const flying = now(position, alongTrue);
    const there = outlook(path, flying, alongTrue, null, DEFAULT_TURN_PROFILE);
    return [there?.where ?? null, there?.nm ?? null, isMet(path, flying, alongTrue, null, DEFAULT_TURN_PROFILE, null)];
  };
  const course = trackPath(A.position, B.position);
  assert.deepEqual(met(course, advance(A.position, 0, 40), 0), ['before', 0, true]);
  assert.deepEqual(met(course, advance(B.position, 0, 5), 0), ['beyond', 0, true], 'the course goes on behind its waypoint');
  const center = { lat: 40, lon: -100 };
  const arc: ArcPath = { kind: 'arc', center, radiusNm: 10, turn: 'R', start: advance(center, 200, 10), end: advance(center, 320, 10) };
  assert.deepEqual(met(arc, advance(center, 260, 10), 350), ['before', 0, true]);
  assert.deepEqual(met(arc, advance(center, 340, 10), 70), [null, null, false], 'on the same circle, behind the end of the arc');
  assert.deepEqual(met(arc, advance(center, 180, 10), 270), [null, null, false], 'and before its beginning');
  // A leg of no length has no direction to be turned onto.
  assert.deepEqual(met(trackPath(B.position, B.position), advance(B.position, 180, 5), 0), [null, null, false]);
});
