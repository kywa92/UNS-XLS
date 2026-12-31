/**
 * The ways that a leg is flown along (src/core/geo/path.ts), and where a turn from or onto an arc has to begin
 * (leadOntoNm in src/core/guidance/turn.ts). Held against circles and straight lines worked out on paper: over a
 * few miles the earth is as good as flat.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { wayLines } from '../src/core/bus/way.ts';
import { wayTo } from '../src/core/fpl/shapes.ts';
import { advance, bearingTrue, turnAngle, wrap360 } from '../src/core/geo/course.ts';
import type { ArcPath, TurnSide } from '../src/core/geo/path.ts';
import { arcSweepDeg, beforeEnd, courseAhead, endCourse, pathLengthNm, pathPoints, pathState, startCourse, trackPath, trackTo } from '../src/core/geo/path.ts';
import type { Position } from '../src/core/geo/position.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import { DEFAULT_TURN_PROFILE, leadDistanceInWindNm, leadOntoNm, responseSeconds, turnCovers, turnRadiusNm } from '../src/core/guidance/turn.ts';
import { CALM, windVelocity } from '../src/core/guidance/wind.ts';

const RAD = Math.PI / 180;
const STATION: Position = { lat: 40, lon: -100 };

function near(actual: number | null | undefined, expected: number, tolerance: number, message: string): void {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= tolerance, `${message}: ${actual} is not within ${tolerance} of ${expected}`);
}
function nearCourse(actual: number | null | undefined, expected: number, tolerance: number, message: string): void {
  assert.ok(typeof actual === 'number' && Math.abs(turnAngle(expected, actual)) <= tolerance, `${message}: ${actual} is not within ${tolerance} degrees of ${expected}`);
}

/** The arc round the station from one bearing to another. */
function arc(from: number, to: number, turn: TurnSide, radiusNm: number = 10): ArcPath {
  return { kind: 'arc', start: advance(STATION, from, radiusNm), end: advance(STATION, to, radiusNm), center: STATION, radiusNm, turn };
}
const on = (bearing: number, nm: number): Position => advance(STATION, bearing, nm);

test('a track is the great circle between its ends, and one to a place arrives there on its course', () => {
  const path = trackPath(on(270, 20), on(90, 20));
  near(pathLengthNm(path), 40, 1e-6, 'its length');
  const state = pathState(path, on(0, 3));
  near(state.crossTrackNm, -3, 0.01, 'three miles to its left');
  near(state.alongToGoNm, 20, 0.02, 'half of it still to go');
  nearCourse(state.courseTrue, 90, 0.01, 'east there');
  near(state.distanceNm, Math.hypot(20, 3), 0.02, 'and straight to its end');
  for (const course of [0, 77, 200, 311]) {
    const to = trackTo(STATION, course, 25);
    near(pathLengthNm(to), 25, 1e-6, 'as long as was asked');
    nearCourse(endCourse(to), course, 1e-6, `it arrives on ${course}`);
    near(pathState(to, on(course + 180, 8)).crossTrackNm, 0, 1e-6, 'a place on that course lies on it');
  }
  // A way from a place to itself is none, and nothing is measured against it.
  const none = pathState(trackPath(STATION, STATION), on(45, 2));
  assert.deepEqual([none.courseTrue, none.crossTrackNm, none.alongToGoNm], [null, null, 0]);
  assert.equal(startCourse(trackPath(STATION, STATION)), null);
  assert.equal(beforeEnd(trackPath(STATION, STATION), 1), null);
});

test('an arc: how far round, which way it leads, and which side of it is the right', () => {
  // From due north to due east: a quarter to the right, three quarters to the left.
  near(arcSweepDeg(arc(0, 90, 'R')), 90, 1e-6, 'to the right');
  near(arcSweepDeg(arc(0, 90, 'L')), 270, 1e-6, 'to the left');
  near(pathLengthNm(arc(0, 90, 'R')), 5 * Math.PI, 1e-6, 'a quarter of the way round at ten miles');
  nearCourse(startCourse(arc(0, 90, 'R')), 90, 1e-9, 'it leaves the north to the east');
  nearCourse(endCourse(arc(0, 90, 'R')), 180, 1e-9, 'and comes to the east going south');
  nearCourse(startCourse(arc(0, 90, 'L')), 270, 1e-9, 'the other way it leaves to the west');
  nearCourse(endCourse(arc(0, 90, 'L')), 0, 1e-9, 'and comes to the east going north');
  // Across north, either way.
  near(arcSweepDeg(arc(350, 20, 'R')), 30, 1e-6, 'over north to the right');
  near(arcSweepDeg(arc(20, 350, 'L')), 30, 1e-6, 'and to the left');
  near(arcSweepDeg({ ...arc(30, 30, 'R') }), 0, 1e-6, 'an arc that ends where it begins goes nowhere, not all the way round');

  // The middle is on the right of an aircraft that goes round to the right: nearer to it is to the right.
  for (const [turn, side] of [['R', 1], ['L', -1]] as const) {
    const path = turn === 'R' ? arc(0, 90, turn) : arc(90, 0, turn);
    const inside = pathState(path, on(45, 9.4));
    near(inside.crossTrackNm, side * 0.6, 1e-6, `${turn}: six tenths nearer to the station`);
    near(inside.alongToGoNm, 2.5 * Math.PI, 1e-6, `${turn}: half of it still to go, at the distance of the arc`);
    nearCourse(inside.courseTrue, turn === 'R' ? 135 : 315, 1e-6, `${turn}: at a right angle to the bearing`);
    near(pathState(path, on(45, 11)).crossTrackNm, side * -1, 1e-6, `${turn}: a mile outside`);
    near(inside.distanceNm, Math.sqrt(10 ** 2 + 9.4 ** 2 - 2 * 94 * Math.cos(45 * RAD)), 0.01, `${turn}: straight to its end`);
  }
});

test('before its beginning an arc goes on the way it begins, and behind its end the way it ends', () => {
  const path = arc(0, 90, 'R');
  // Two miles west of where it begins, on the line that touches it there: on the way, with two miles more to go.
  const early = pathState(path, advance(path.start, 270, 2));
  near(early.crossTrackNm, 0, 0.001, 'on the line');
  near(early.alongToGoNm, pathLengthNm(path) + 2, 0.001, 'two miles more');
  nearCourse(early.courseTrue, 90, 1e-9, 'which leads east');
  near(pathState(path, advance(advance(path.start, 270, 2), 180, 0.5)).crossTrackNm, 0.5, 0.01, 'half a mile to the right of it');
  // Three miles south of where it ends.
  const late = pathState(path, advance(path.end, 180, 3));
  near(late.crossTrackNm, 0, 0.001, 'on the line');
  near(late.alongToGoNm, -3, 0.001, 'three miles past the end');
  nearCourse(late.courseTrue, 180, 1e-9, 'which leads south');
  // What is neither lies nearer to one of the two ends, round the circle.
  assert.ok(pathState(path, on(200, 10)).alongToGoNm < 0, 'south-south-west is nearer to its end');
  assert.ok(pathState(path, on(250, 10)).alongToGoNm > pathLengthNm(path) - 1e-9, 'and west-south-west to its beginning');
  // At the station itself no bearing leads anywhere. It is still ten miles from the arc.
  near(Math.abs(pathState(path, STATION).crossTrackNm ?? 0), 10, 0.01, 'the middle');
});

test('the direction of an arc further on, up to where it ends', () => {
  const path = arc(0, 90, 'R');
  const state = pathState(path, on(45, 10));
  nearCourse(courseAhead(path, state, 0), 135, 1e-6, 'here');
  // A tenth of the circumference further on is 36 degrees round.
  nearCourse(courseAhead(path, state, 2 * Math.PI), 171, 1e-6, 'a tenth of the way round');
  nearCourse(courseAhead(path, state, 20), 180, 1e-9, 'never more than it ends in');
  const early = pathState(path, advance(path.start, 270, 2));
  nearCourse(courseAhead(path, early, 1.5), 90, 1e-9, 'before it begins it has not begun to turn');
  nearCourse(courseAhead(path, early, 2 + Math.PI), 108, 0.01, 'and a mile and more behind the beginning it has');
  nearCourse(courseAhead(arc(90, 0, 'L'), pathState(arc(90, 0, 'L'), on(45, 10)), 2 * Math.PI), 315 - 36, 1e-6, 'to the left it becomes less');
  const track = trackPath(on(270, 20), on(90, 20));
  nearCourse(courseAhead(track, pathState(track, STATION), 5), 90, 0.01, 'a track leads on as it does here');
});

test('a place before the end of a way, and the direction there', () => {
  const back = beforeEnd(arc(0, 90, 'R'), 10 * 30 * RAD);
  near(distanceNm(back?.position ?? STATION, on(60, 10)), 0, 1e-6, 'thirty degrees before the end');
  nearCourse(back?.courseTrue, 150, 1e-6, 'going south-south-east');
  nearCourse(beforeEnd(arc(0, 90, 'R'), 100)?.courseTrue, 90, 1e-9, 'never before the beginning');
  const track = trackPath(on(270, 20), STATION);
  near(distanceNm(beforeEnd(track, 5)?.position ?? STATION, on(270, 5)), 0, 0.001, 'five miles before the end of a track');
  nearCourse(beforeEnd(track, 0)?.courseTrue, 90, 0.2, 'at its end');
});

test('a way as places to draw a line through', () => {
  assert.equal(pathPoints(trackPath(on(0, 5), on(90, 5))).length, 2);
  const points = pathPoints(arc(0, 90, 'R'));
  assert.ok(points.length >= 15, `${points.length} places make a quarter of a circle look round`);
  for (const point of points) near(distanceNm(STATION, point), 10, 1e-6, 'every one of them on the arc');
  for (let i = 1; i < points.length; i++) assert.ok(turnAngle(bearingTrue(STATION, points[i - 1] as Position), bearingTrue(STATION, points[i] as Position)) > 0, 'and each further round than the one before');
  // The same way off the data line, where a piece begins where the one before it ended.
  const lines = wayLines(on(0, 10), [{ to: on(90, 10), arc: { center: STATION, turn: 'R' } }, { to: on(90, 14) }]);
  assert.deepEqual(lines.map((line) => line.length), [points.length, 2]);
  near(distanceNm(lines[1]?.[0] as Position, on(90, 10)), 0, 1e-9, 'the second begins where the first ended');
});

// ------------------------------------------------------------- turns onto and off an arc

test('what a turn covers: a circle through the air, and the wind for as long as it lasts', () => {
  const radius = turnRadiusNm(150);
  const right = turnCovers(0, 90, 1, { tasKt: 150, wind: CALM });
  near(right?.north, radius, 1e-9, 'a quarter to the right from north: a radius north');
  near(right?.east, radius, 1e-9, 'and a radius east');
  near(right?.seconds, 30, 1e-6, 'at three degrees a second');
  const longWay = turnCovers(0, 90, -1, { tasKt: 150, wind: CALM });
  near(longWay?.seconds, 90, 1e-6, 'the other way it is three quarters');
  near(longWay?.north, -radius, 1e-9, 'which end a radius south');
  near(longWay?.east, -radius, 1e-9, 'and a radius west');
  const half = turnCovers(0, 180, 1, { tasKt: 150, wind: windVelocity(180, 60) });
  near(half?.north, 1, 1e-6, 'a minute in sixty knots from the south: a mile north');
  near(half?.east, 2 * radius, 1e-9, 'and two radii east');
  assert.equal(turnCovers(0, 90, 1, { tasKt: 150, wind: CALM }, { ...DEFAULT_TURN_PROFILE, bankLimitDeg: 0 }), null, 'an autopilot that does not turn');
});

test('in still air a turn onto an arc and off it begins where the circles touch', () => {
  // On paper: the circle of the aircraft's turn, of radius r, touches the straight line, and the arc, of radius R, from outside or from inside.
  const R = 10;
  for (const tas of [120, 150, 200]) {
    const r = turnRadiusNm(tas);
    const response = (tas * responseSeconds(tas)) / 3600;
    const air = { tasKt: tas, wind: CALM };
    const from = (path: Parameters<typeof leadOntoNm>[0], to: Parameters<typeof leadOntoNm>[1]): number => leadOntoNm(path, to, air, 1000) - response;
    const inbound = trackPath(on(0, 30), on(0, R));
    const outbound = trackPath(STATION, on(0, R));
    near(from(inbound, arc(0, 90, 'R', R)), Math.sqrt((R + r) ** 2 - r ** 2) - R, 0.01, `${tas} kt, towards the station and round to the left onto the arc`);
    near(from(inbound, arc(0, 270, 'L', R)), Math.sqrt((R + r) ** 2 - r ** 2) - R, 0.01, `${tas} kt, towards it and round to the right`);
    near(from(outbound, arc(0, 90, 'R', R)), R - Math.sqrt((R - r) ** 2 - r ** 2), 0.01, `${tas} kt, away from the station and onto the arc`);
    near(from(arc(270, 0, 'R', R), trackPath(on(0, R), STATION)), R * Math.asin(r / (R - r)), 0.01, `${tas} kt, off the arc and in to the station`);
    near(from(arc(270, 0, 'R', R), trackPath(on(0, R), on(0, 30))), R * Math.asin(r / (R + r)), 0.01, `${tas} kt, off the arc and away from it`);
    near(from(arc(90, 0, 'L', R), trackPath(on(0, R), STATION)), R * Math.asin(r / (R - r)), 0.01, `${tas} kt, the same the other way round`);
  }
  // Two straight legs are what they were before there were arcs.
  const air = { tasKt: 250, wind: windVelocity(220, 60) };
  const [one, two] = [trackPath(on(180, 40), STATION), trackPath(STATION, on(80, 40))];
  near(leadOntoNm(one, two, air, 40), leadDistanceInWindNm(endCourse(one) ?? 0, startCourse(two) ?? 0, air, 40), 1e-9, 'two tracks');
  // An arc that the leg before it touches is no turn: the aircraft goes straight on, and only its autopilot has to be told in time.
  const touching = trackPath(advance(on(0, R), 270, 12), on(0, R));
  near(leadOntoNm(touching, arc(0, 90, 'R', R), { tasKt: 150, wind: CALM }, 1000), (150 * responseSeconds(150)) / 3600, 0.02, 'onto an arc that begins the way the leg ends');
  assert.equal(leadOntoNm(one, trackPath(STATION, on(190, 40)), air, 40), 0, 'a turn sharper than 120 degrees begins at the waypoint, as anywhere');
  near(leadOntoNm(inboundTo(on(0, R)), arc(0, 90, 'R', R), { tasKt: 200, wind: CALM }, 1), 0.5, 1e-9, 'never more than half of the room there is');
});

function inboundTo(end: Position): ReturnType<typeof trackPath> {
  return trackPath(advance(end, 0, 20), end);
}

test('in a wind a turn onto an arc and off it ends on it', () => {
  // Flown out a hundredth of a second at a time: straight or round until the turn begins, then at the rate of turn until the track is the next way's.
  for (const [windFrom, windKt] of [[45, 40], [180, 40], [290, 50]] as const) {
    for (const [now, next, what] of [
      [inboundTo(on(0, 10)), arc(0, 90, 'R'), 'onto the arc'],
      [arc(270, 0, 'R'), trackPath(on(0, 10), STATION), 'off it and in'],
      [arc(90, 0, 'L'), trackPath(on(0, 10), on(0, 40)), 'off it and out'],
    ] as const) {
      const wind = windVelocity(windFrom, windKt);
      const air = { tasKt: 170, wind };
      const response = responseSeconds(170);
      const lead = leadOntoNm(now, next, air, 1000);
      const side = turnAngle(endCourse(now) ?? 0, startCourse(next) ?? 0) < 0 ? -1 : 1;
      const begin = beforeEnd(now, lead);
      assert.ok(begin !== null);
      // What the aircraft covers while its autopilot responds is reckoned at the speed it has at the end of the first way.
      const heading = (track: number): number => wrap360(track + Math.asin((wind.north * Math.sin(track * RAD) - wind.east * Math.cos(track * RAD)) / 170) / RAD);
      const speed = (track: number): number => 170 * Math.cos((heading(track) - track) * RAD) + wind.north * Math.cos(track * RAD) + wind.east * Math.sin(track * RAD);
      const start = beforeEnd(now, lead - (speed(endCourse(now) ?? 0) * response) / 3600);
      assert.ok(start !== null);
      let at = start.position;
      let nose = heading(start.courseTrue);
      let track = start.courseTrue;
      for (let i = 0; i < 20_000 && side * turnAngle(track, pathState(next, at).courseTrue ?? 0) > 0; i++) {
        nose = wrap360(nose + side * 3 * 0.01);
        const north = 170 * Math.cos(nose * RAD) + wind.north;
        const east = 170 * Math.sin(nose * RAD) + wind.east;
        track = wrap360(Math.atan2(east, north) / RAD);
        at = advance(at, track, (Math.hypot(north, east) * 0.01) / 3600);
      }
      near(pathState(next, at).crossTrackNm, 0, 0.02, `${what}, wind ${windFrom}/${windKt}`);
    }
  }
});

test('a course that is met less than a mile before its waypoint is no way there', () => {
  // The waypoint before lies three miles beside the course: it takes three miles to come onto it at 45 degrees, and one to be on it.
  const to = { position: { lat: 0, lon: 0 }, courseTrue: 90 };
  const from = (west: number): Position => ({ lat: 3 / 60, lon: -west / 60 });
  const besideNm = (west: number): number => Math.abs(wayTo({ position: from(west) }, to).start.lat * 60);
  near(besideNm(4.1), 0, 0.01, 'four miles before it: the course');
  near(besideNm(3.9), 3, 0.01, 'less than that: straight from the waypoint before');
  near(besideNm(2), 3, 0.01, 'nearer');
});
