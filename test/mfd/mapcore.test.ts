/**
 * The map engine (packages/mapcore): places to pixels and back, lines cut to the
 * screen, and which labels have room.
 *
 * What the projection must do is said by its name, azimuthal equidistant: from the
 * centre every place lies in its true direction at its true distance. Direction and
 * distance are worked out here with packages/geo, which has its own tests and shares
 * no arithmetic with the projection.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { advance, bearingTrue, turnAngle } from '../../src/core/geo/course.ts';
import type { Position } from '../../src/core/geo/position.ts';
import { distanceNm } from '../../src/core/geo/position.ts';
import { LabelRoom } from '../../src/core/mfd/mapcore/declutter.ts';
import { clipLine, clipSegment, distanceToLine, greatCircle } from '../../src/core/mfd/mapcore/lines.ts';
import { Projection } from '../../src/core/mfd/mapcore/projection.ts';

const close = (actual: number, expected: number, within: number, what: string): void => assert.ok(Math.abs(actual - expected) <= within, `${what}: ${actual}, not ${expected}`);

test('every place stands in its true direction from the centre, at its true distance, at every range', () => {
  const centres: Position[] = [{ lat: 33.68, lon: -117.87 }, { lat: -45, lon: 179.5 }, { lat: 78, lon: 15 }, { lat: 0, lon: 0 }];
  for (const centre of centres) {
    for (const up of [0, 244, 359]) {
      const projection = new Projection({ centre, origin: [160, 156], up, pixelsPerNm: 136 / 80 });
      for (const [bearing, distance] of [[0, 1], [45, 60], [133, 80], [244, 500], [310, 2000], [90, 5000]] as const) {
        const place = advance(centre, bearing, distance);
        const [x, y] = projection.toScreen(place);
        const what = `${centre.lat} ${centre.lon}, ${bearing} degrees ${distance} miles, ${up} up`;
        close(Math.hypot(x - 160, y - 156), (distanceNm(centre, place) * 136) / 80, 0.01, `${what}: distance`);
        const direction = (Math.atan2(x - 160, 156 - y) * 180) / Math.PI;
        close(turnAngle(direction, bearingTrue(centre, place) - up), 0, 0.01, `${what}: direction`);
        const back = projection.toPlace([x, y]);
        close(distanceNm(back, place), 0, 0.001, `${what}: and back`);
      }
    }
  }
});

test('the centre itself, and how far the corners of the screen are from it', () => {
  const projection = new Projection({ centre: { lat: 40, lon: -100 }, origin: [160, 156], up: 90, pixelsPerNm: 2 });
  assert.deepEqual(projection.toScreen({ lat: 40, lon: -100 }), [160, 156]);
  assert.deepEqual(projection.toPlace([160, 156]), { lat: 40, lon: -100 });
  // The furthest corners are the upper ones: 160 pixels across and 156 up.
  close(projection.reachNm(320, 234), Math.hypot(160, 156) / 2, 1e-9, 'reach');
});

test('a great circle in steps: both its ends, no step too long, and no place off the line', () => {
  const [from, to] = [{ lat: 33.94, lon: -118.4 }, { lat: 51.47, lon: -0.45 }];
  const line = greatCircle(from, to, 60);
  assert.deepEqual([line[0], line.at(-1)], [from, to]);
  const whole = distanceNm(from, to);
  let sum = 0;
  for (let i = 0; i + 1 < line.length; i++) {
    const step = distanceNm(line[i] as Position, line[i + 1] as Position);
    assert.ok(step <= 60 + 1e-6, `step ${i}: ${step}`);
    sum += step;
  }
  // As long as the straight way only if every place lies on it.
  close(sum, whole, 0.001, 'the length');
  assert.deepEqual(greatCircle(from, from, 60), [from, from]);
});

test('a line is cut to the window, and comes back in pieces when it leaves and returns', () => {
  const window = { left: 0, top: 0, right: 100, bottom: 50 };
  assert.deepEqual(clipSegment([-10, 10], [110, 10], window), [[0, 10], [100, 10]]);
  assert.deepEqual(clipSegment([10, 10], [20, 20], window), [[10, 10], [20, 20]]);
  assert.equal(clipSegment([-10, 10], [-5, 40], window), null);
  assert.equal(clipSegment([-10, 60], [110, 60], window), null);
  assert.equal(clipSegment([-20, 31], [30, 81], window), null, 'past the corner');
  // In at the left, two stretches inside, out at the top, and in again further on.
  assert.deepEqual(clipLine([[-10, 10], [10, 10], [20, 20], [20, -20], [60, -20], [60, 30]], false, window), [
    [[0, 10], [10, 10], [20, 20], [20, 0]],
    [[60, 0], [60, 30]],
  ]);
  // A closed line has a last stretch home.
  assert.deepEqual(clipLine([[10, 10], [30, 10], [30, 30]], true, window), [[[10, 10], [30, 10], [30, 30], [10, 10]]]);
  assert.deepEqual(clipLine([[200, 10], [300, 10], [300, 30]], true, window), []);
});

test('how far a point is from a line: from its stretches, and not from where they would go on to', () => {
  const line = [[0, 0], [10, 0], [10, 10]] as const;
  assert.equal(distanceToLine([5, 3], line), 3);
  assert.equal(distanceToLine([13, 5], line), 3);
  assert.equal(distanceToLine([-3, -4], line), 5);
  assert.equal(distanceToLine([10, 14], line), 4);
});

test('a label gives way to one offered before it, takes the next place that is free, and is left out when there is none', () => {
  const window = { left: 0, top: 0, right: 99, bottom: 99 };
  const box = (left: number, top: number) => ({ left, top, right: left + 19, bottom: top + 7 });
  const room = new LabelRoom(window, true);
  assert.deepEqual(room.take([box(10, 10)]), box(10, 10));
  assert.equal(room.take([box(29, 17)]), null, 'one pixel of the two is the same');
  assert.deepEqual(room.take([box(29, 17), box(30, 10)]), box(30, 10), 'side by side is room enough');
  assert.equal(room.take([box(200, 10)]), null, 'off the screen');
  room.reserve(box(60, 60));
  assert.equal(room.take([box(65, 62)]), null);
  // With AUTO DECLUTTER off every label is drawn, one over the other.
  const full = new LabelRoom(window, false);
  assert.deepEqual([full.take([box(10, 10)]), full.take([box(10, 10)])], [box(10, 10), box(10, 10)]);
});
