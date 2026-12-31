/**
 * The flight plan from above, as the map data page draws it (src/core/bus/plan-view.ts): where a place comes to lie on
 * the drawing, which lines there are and what each of them is.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AfterWaypoint, GpsData, GpsLeg } from '../src/core/bus/gps-data.ts';
import type { ViewPoint } from '../src/core/bus/plan-view.ts';
import { planView, rangeToFit, VIEW_RANGES_NM, viewPoint } from '../src/core/bus/plan-view.ts';
import type { Position } from '../src/core/geo/position.ts';
import { distanceNm } from '../src/core/geo/position.ts';

const MILE = 1 / 60;
const place = (east: number, north: number = 0): Position => ({ lat: north * MILE, lon: east * MILE });

function data(route: Array<[ident: string, position: Position, then: AfterWaypoint]>, leg: Partial<GpsLeg> | null = null, position: Position | null = place(0)): GpsData {
  return {
    position, trackTrue: 90, groundSpeedKt: 240, variationEast: 10,
    route: route.map(([ident, at, then]) => ({ ident, kind: 'fix', position: at, then })),
    review: null,
    leg: leg === null ? null : { from: null, start: place(0), to: '', toIndex: 0, joining: false, desiredTrackTrue: null, crossTrackNm: null, bearingTrue: null, distanceNm: null, ...leg },
  };
}

function nearPoint(actual: ViewPoint | undefined, expected: ViewPoint, tolerance: number, what: string): void {
  assert.ok(actual !== undefined && Math.hypot(actual[0] - expected[0], actual[1] - expected[1]) <= tolerance, `${what}: ${actual?.map((n) => n.toFixed(3)).join(', ')} is not ${expected.join(', ')}`);
}

test('a place lies in its true direction and at its true distance from the middle, with any direction at the top', () => {
  const middle = place(0);
  assert.deepEqual(viewPoint(middle, 0, middle), [0, 0]);
  nearPoint(viewPoint(middle, 0, place(0, 30)), [0, -30], 0.03, 'north is up');
  nearPoint(viewPoint(middle, 0, place(30)), [30, 0], 0.03, 'east is to the right');
  nearPoint(viewPoint(middle, 90, place(30)), [0, -30], 0.03, 'with east at the top');
  nearPoint(viewPoint(middle, 90, place(0, 30)), [-30, 0], 0.03, 'north is then to the left');
  nearPoint(viewPoint(middle, 45, place(0, 30)), [-21.213, -21.213], 0.03, 'half way');
  // Across the date line, and beside the pole, where the meridians have nothing to do with left and right.
  nearPoint(viewPoint({ lat: 0, lon: 179.9 }, 0, { lat: 0, lon: -179.9 }), [12, 0], 0.03, 'over the date line');
  nearPoint(viewPoint({ lat: 89.5, lon: 0 }, 0, { lat: 89.5, lon: 180 }), [0, -60], 0.05, 'over the pole');
  for (const [lat, lon] of [[51, 0], [-33, 151], [35, -100], [-0.5, 179]] as const) {
    const far = viewPoint({ lat: 40, lon: -75 }, 123, { lat, lon });
    assert.ok(Math.abs(Math.hypot(...far) - distanceNm({ lat: 40, lon: -75 }, { lat, lon })) < 1e-6);
  }
});

test('the lines: each leg once, the one being flown as that and on top, none across a gap, and the missed approach as one', () => {
  const route: Parameters<typeof data>[0] = [['A', place(0), 'leg'], ['B', place(10), 'gap'], ['C', place(20), 'leg'], ['D', place(30), 'missed'], ['E', place(40), 'leg'], ['F', place(50), 'gap'], ['G', place(60), 'leg'], ['H', place(70), 'end']];
  const drawn = (leg: Partial<GpsLeg> | null, position?: Position | null): string[] =>
    planView(data(route, leg, position), place(0), 0).lines.map(({ kind, points }) => `${kind} ${Math.round(points[0]?.[0] ?? NaN)}-${Math.round(points.at(-1)?.[0] ?? NaN)}`);
  assert.deepEqual(drawn(null), ['leg 0-10', 'leg 20-30', 'missed 30-40', 'missed 40-50', 'leg 60-70']);
  assert.deepEqual(drawn({ from: 'C', start: place(20), to: 'D', toIndex: 3 }), ['leg 0-10', 'missed 30-40', 'missed 40-50', 'leg 60-70', 'active 20-30']);
  // Direct to D from somewhere else: the leg that the plan has to it is still one of the plan's.
  assert.deepEqual(drawn({ start: place(5), to: 'D', toIndex: 3 }), ['leg 0-10', 'leg 20-30', 'missed 30-40', 'missed 40-50', 'leg 60-70', 'active 5-30']);
  // Still turning towards it: a line from the aircraft to where the turn is reckoned to end.
  assert.deepEqual(drawn({ start: place(5), to: 'D', toIndex: 3, joining: true }, place(3)).slice(-2), ['turn 3-5', 'active 5-30']);
  assert.deepEqual(drawn({ start: place(5), to: 'D', toIndex: 3, joining: true }, null).slice(-1), ['active 5-30'], 'without an aircraft there is no turn to draw');
  assert.ok(!drawn({ start: place(5), to: 'D', toIndex: 3, joining: true }, null).some((line) => line.startsWith('turn')));
  // A leg to a waypoint that the route does not have is no leg to draw.
  assert.deepEqual(drawn({ start: place(5), to: 'X', toIndex: 99 }), drawn(null));
  assert.deepEqual(planView(data([]), place(0), 0), { lines: [], waypoints: [] });
});

test('the waypoints, each where it is, and which of them is being flown to', () => {
  const { waypoints } = planView(data([['A', place(0), 'leg'], ['B', place(30), 'leg'], ['A', place(0, -30), 'end']], { to: 'A', toIndex: 2 }), place(0), 90);
  assert.deepEqual(waypoints.map(({ ident, active }) => [ident, active]), [['A', false], ['B', false], ['A', true]]);
  nearPoint(waypoints[1]?.at, [0, -30], 0.03, 'B');
  nearPoint(waypoints[2]?.at, [30, 0], 0.03, 'the second A');
});

/** The middle of the great circle between two places: half way between them through the earth, and out to its surface. */
function halfway(a: Position, b: Position): Position {
  const rad = Math.PI / 180;
  const vector = ({ lat, lon }: Position): [number, number, number] => [Math.cos(lat * rad) * Math.cos(lon * rad), Math.cos(lat * rad) * Math.sin(lon * rad), Math.sin(lat * rad)];
  const [u, v] = [vector(a), vector(b)];
  const [x, y, z] = [u[0] + v[0], u[1] + v[1], u[2] + v[2]];
  return { lat: Math.atan2(z, Math.hypot(x, y)) / rad, lon: Math.atan2(y, x) / rad };
}

test('a long leg is drawn as the great circle that it is', () => {
  // From New York to London, which is well north of the straight line on an ordinary map.
  const [from, to] = [{ lat: 40.64, lon: -73.78 }, { lat: 51.47, lon: -0.46 }];
  const middle = { lat: 46, lon: -40 };
  const [line] = planView(data([['KJFK', from, 'leg'], ['EGLL', to, 'end']]), middle, 0).lines;
  assert.ok(line !== undefined && line.points.length === 49, `${line?.points.length} points`);
  const half = halfway(from, to);
  assert.ok(half.lat > 52, `${half.lat} north`);
  nearPoint(line.points[24], viewPoint(middle, 0, half), 1e-6, 'the middle');
  nearPoint(line.points[0], viewPoint(middle, 0, from), 1e-9, 'its beginning');
  nearPoint(line.points.at(-1), viewPoint(middle, 0, to), 1e-9, 'its end');
  // A short one is one piece, and one of no length is no trouble.
  assert.equal(planView(data([['A', place(0), 'leg'], ['B', place(59.9), 'end']]), place(0), 0).lines[0]?.points.length, 2);
  assert.equal(planView(data([['A', place(0), 'leg'], ['B', place(61), 'end']]), place(0), 0).lines[0]?.points.length, 3);
  assert.deepEqual(planView(data([['A', place(0), 'leg'], ['B', place(0), 'end']]), place(0), 0).lines[0]?.points, [[0, 0], [0, 0]]);
});

test('the range that shows the waypoint being flown to', () => {
  const to = (miles: number): number => rangeToFit(data([['A', place(-300), 'leg'], ['B', place(miles), 'end']], { to: 'B', toIndex: 1 }), place(0));
  assert.deepEqual([to(0), to(0.99), to(2), to(7), to(39.9), to(41), to(400), to(1999)], [1, 1, 2.5, 10, 40, 80, 500, 2000]);
  assert.equal(to(5000), 2000, 'the largest there is');
  assert.equal(rangeToFit(data([['A', place(300), 'leg'], ['B', place(70), 'end']]), place(0)), 80, 'without a leg, the nearest waypoint');
  assert.equal(rangeToFit(data([]), place(0)), 10, 'without a plan, something to begin with');
  assert.deepEqual([...VIEW_RANGES_NM], [1, 2.5, 5, 10, 20, 40, 80, 160, 320, 500, 1000, 2000], 'the map display\'s');
});

test('a leg that goes another way than straight is drawn as the line says, and a holding pattern as a ring at its waypoint', () => {
  // Ten miles south of the middle to ten miles east of it, round the middle: a quarter of a circle, to the left as seen on the way.
  const quarter = { to: place(10), arc: { center: place(0), turn: 'L' as const } };
  const route = data([['A', place(0, -10), 'leg'], ['B', place(10), 'leg'], ['C', place(10, 10), 'end']], { from: 'B', start: place(10), to: 'C', toIndex: 2 });
  const [a, b, c] = route.route;
  assert.ok(a !== undefined && b !== undefined && c !== undefined);
  a.way = [quarter];
  // A pattern at C, with legs to the west: out along one side, round, and back.
  c.hold = [{ to: place(10, 12), arc: { center: place(10, 11), turn: 'L' } }, { to: place(6, 12) }, { to: place(6, 10), arc: { center: place(6, 11), turn: 'L' } }, { to: place(10, 10) }];
  const drawn = planView(route, place(0), 0).lines;
  assert.deepEqual(drawn.map(({ kind }) => kind), ['leg', 'hold', 'active']);
  const [arc, ring] = drawn;
  assert.ok(arc !== undefined && ring !== undefined && arc.points.length > 10, `${arc?.points.length} points round a quarter of a circle`);
  nearPoint(arc.points[0], [0, 10], 0.05, 'its beginning');
  nearPoint(arc.points.at(-1), [10, 0], 0.05, 'its end');
  for (const [x, y] of arc.points) assert.ok(Math.abs(Math.hypot(x, y) - 10) < 0.05 && x > -0.01 && y > -0.01, `${x.toFixed(2)}, ${y.toFixed(2)} lies on the circle, in the quarter to the south-east`);
  nearPoint(ring.points[0], [10, -10], 0.05, 'the pattern begins at its waypoint');
  nearPoint(ring.points.at(-1), [10, -10], 0.05, 'and ends there');
  assert.ok(Math.min(...ring.points.map(([x]) => x)) < 5.1 && Math.min(...ring.points.map(([, y]) => y)) < -11.9 && Math.max(...ring.points.map(([x]) => x)) > 10.9, 'out to the west, and round at both ends');
  assert.ok(ring.points.every(([x, y], index) => index === 0 || x !== ring.points[index - 1]?.[0] || y !== ring.points[index - 1]?.[1]), 'no place is there twice in a row');

  // The arc being flown is the active line, once; and the pattern that the aircraft is in too.
  const along = planView({ ...route, leg: { ...(route.leg as GpsLeg), from: 'A', start: place(0, -10), to: 'B', toIndex: 1, way: [quarter] } }, place(0), 0).lines;
  assert.deepEqual(along.map(({ kind, points }) => `${kind} ${points.length > 10}`), ['leg false', 'hold true', 'active true']);
  const inside = planView({ ...route, leg: { ...(route.leg as GpsLeg), from: 'B', start: place(10, 10), to: 'C', toIndex: 2, way: c.hold } }, place(0), 0).lines;
  assert.deepEqual(inside.map(({ kind }) => kind), ['leg', 'leg', 'active'], 'it is not drawn a second time as a pattern that is not flown');
  // On the way to it the pattern is one of the plan's.
  assert.equal(drawn.filter(({ kind }) => kind === 'hold').length, 1);
});
