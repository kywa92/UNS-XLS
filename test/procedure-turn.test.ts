/**
 * The procedure turn on paper: how far out, how far to the
 * side, and that all of it stays within its limit. How it is flown is in approach-flight.test.ts.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ProcedureTurn } from '../src/core/fpl/shapes.ts';
import { advance, bearingTrue, turnAngle, wrap360 } from '../src/core/geo/course.ts';
import { arcSweepDeg } from '../src/core/geo/path.ts';
import type { Position } from '../src/core/geo/position.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import { drawnTurn, turnShape } from '../src/core/guidance/procedure-turn.ts';
import { DEFAULT_TURN_PROFILE, turnRadiusNm } from '../src/core/guidance/turn.ts';
import { CALM, windVelocity } from '../src/core/guidance/wind.ts';

const RAD = Math.PI / 180;
const FIX: Position = { lat: 34.7, lon: -112.5 };
/** Out on 305, aside on 350, back round to the left onto 125, all of it within ten miles. */
const TURN: ProcedureTurn = { inboundTrue: 125, asideTrue: 350, turn: 'L', withinNm: 10, variation: 0 };

function near(actual: number, expected: number, tolerance: number, message: string): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: ${actual} is not within ${tolerance} of ${expected}`);
}
/** Where a place is from the fix: along the way out, and to its right. */
function from(place: Position, outTrue: number): { out: number; right: number } {
  const nm = distanceNm(FIX, place);
  const angle = (bearingTrue(FIX, place) - outTrue) * RAD;
  return { out: nm * Math.cos(angle), right: nm * Math.sin(angle) };
}

test('out for two minutes, aside for one or a little more, round through a half circle, and back at 45 degrees onto the course', () => {
  const shape = turnShape(FIX, TURN, FIX, { tasKt: 120, wind: CALM });
  near(shape.outNm, 4, 0.01, 'two minutes at 120 knots');
  assert.ok(shape.asideNm >= 1.8 && shape.asideNm <= 2.5, `${shape.asideNm.toFixed(2)} NM to the side`);
  const [start, round, met] = [from(shape.asideStart, 305), from(shape.roundEnd, 305), from(shape.intercept, 305)];
  near(start.right, 0, 0.01, 'the way out is the course back');
  assert.ok(round.right > 0.4, 'the half circle ends with the course still ahead, on the side that the turn is flown on');
  near(met.right, 0, 0.01, 'the course is met');
  near(round.out - met.out, round.right, 0.03, 'at 45 degrees');
  near(distanceNm(shape.roundStart, shape.roundEnd), 2 * turnRadiusNm(120), 0.01, 'two radii across');
  near(shape.roundSeconds, 60, 0.1, 'a minute at three degrees a second');
  assert.equal(shape.tooFast, false);
});

test('to either side, on any course: the same turn', () => {
  const one = turnShape(FIX, TURN, FIX, { tasKt: 140, wind: CALM });
  for (const [inboundTrue, turn] of [[125, 'R'], [10, 'L'], [300, 'R']] as const) {
    const out = wrap360(inboundTrue + 180);
    // The leg to the side is on the other hand than the turn back.
    const shape = turnShape(FIX, { inboundTrue, asideTrue: wrap360(out + (turn === 'L' ? 45 : -45)), turn, withinNm: 10, variation: 0 }, FIX, { tasKt: 140, wind: CALM });
    near(shape.outNm, one.outNm, 0.01, 'as far out');
    near(shape.asideNm, one.asideNm, 0.01, 'as far to the side');
    const beside = from(shape.asideEnd, out).right;
    near(Math.abs(beside), Math.abs(from(one.asideEnd, 305).right), 0.03, 'as wide');
    assert.equal(Math.sign(beside), turn === 'L' ? 1 : -1, 'on the published side');
  }
});

test('within the limit, whatever the speed and the wind; and an aircraft for which that cannot be is told', () => {
  let nearer = 0;
  for (const tasKt of [90, 120, 150, 180, 210]) {
    for (const wind of [CALM, windVelocity(125, 40), windVelocity(305, 40), windVelocity(215, 40), windVelocity(35, 40)]) {
      const shape = turnShape(FIX, TURN, FIX, { tasKt, wind });
      const what = `${tasKt} kt`;
      assert.equal(shape.tooFast, false, what);
      for (const place of [shape.asideStart, shape.asideEnd, shape.roundStart, shape.roundEnd, shape.intercept]) assert.ok(distanceNm(FIX, place) <= 10, `${what}: ${distanceNm(FIX, place).toFixed(1)} NM out`);
      assert.ok(from(shape.intercept, 305).out > 1.5, `${what}: the course is met ${from(shape.intercept, 305).out.toFixed(1)} NM before the fix`);
      // With the wind behind it on the way out, two minutes are farther than there is room for.
      if (shape.outNm < (tasKt * 2) / 60 - 0.5) nearer++;
    }
  }
  assert.ok(nearer > 3, 'at speed the way out is cut short, or there would be no limit to keep');
  // Five miles is little at 200 knots, and nothing at all for a jet.
  assert.equal(turnShape(FIX, { ...TURN, withinNm: 5 }, FIX, { tasKt: 110, wind: CALM }).tooFast, false);
  assert.equal(turnShape(FIX, { ...TURN, withinNm: 5 }, FIX, { tasKt: 220, wind: CALM }).tooFast, true);
  assert.equal(turnShape(FIX, TURN, FIX, { tasKt: 350, wind: CALM }).tooFast, true);
});

test('back to a waypoint on the way out: far enough out that the course is met well before it', () => {
  // A beacon on the airport, and the final approach fix five miles out from it.
  const back = advance(FIX, 305, 5);
  for (const tasKt of [100, 140, 170]) {
    const shape = turnShape(FIX, TURN, back, { tasKt, wind: CALM });
    assert.ok(from(shape.intercept, 305).out >= 5.99, `${tasKt} kt: met ${from(shape.intercept, 305).out.toFixed(1)} NM out`);
    assert.ok(distanceNm(FIX, shape.roundStart) <= 10);
  }
  // Without that waypoint the turn would be nearer in at a hundred knots.
  assert.ok(turnShape(FIX, TURN, FIX, { tasKt: 60, wind: CALM }).outNm < turnShape(FIX, TURN, back, { tasKt: 60, wind: CALM }).outNm);
});

test('as a map draws it: one line from the waypoint out and back to it, with a half circle in it', () => {
  for (const tasKt of [null, 120, 200]) {
    const ways = drawnTurn(FIX, TURN, FIX, tasKt);
    assert.deepEqual(ways.map(({ kind }) => kind), ['track', 'track', 'arc', 'track', 'track']);
    for (let i = 1; i < ways.length; i++) near(distanceNm(ways[i]?.start ?? FIX, ways[i - 1]?.end ?? FIX), 0, 1e-6, 'each piece begins where the one before it ended');
    near(distanceNm(ways[0]?.start ?? FIX, FIX), 0, 1e-9, 'from the waypoint');
    near(distanceNm(ways.at(-1)?.end ?? FIX, FIX), 0, 1e-9, 'and back to it');
    const round = ways[2];
    assert.ok(round?.kind === 'arc');
    near(arcSweepDeg(round), 180, 0.5, 'half a circle');
    assert.equal(round.turn, 'L');
    // The circle bulges outwards, away from the fix: the turn to the left from 350 goes round by the west.
    near(Math.abs(turnAngle(bearingTrue(round.center, round.start), 80)), 0, 1, 'it begins on the right of its middle');
  }
  assert.ok(drawnTurn(FIX, TURN, FIX, 120, { ...DEFAULT_TURN_PROFILE, bankLimitDeg: 10 }).length === 5);
});
