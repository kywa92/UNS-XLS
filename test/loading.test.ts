/**
 * Fuel and weights without the pages: what the pilot gives the unit, what has
 * to be verified and when, and what follows from it.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { LoadingField } from '../src/core/planning/loading.ts';
import { KG_PER_LB, Loading, LOADING_FIELDS, VERIFY_AFTER_MS, WEIGHT_MAX } from '../src/core/planning/loading.ts';

const MINUTE = 60_000;

/** A loading with a clock that the test moves by hand. */
function loadingAt(start: number = 1_000_000): { loading: Loading; advance(ms: number): void } {
  let now = start;
  return { loading: new Loading(() => now), advance: (ms) => void (now += ms) };
}

function values(loading: Loading): number[] {
  return LOADING_FIELDS.map((field) => loading.value(field));
}

function verified(loading: Loading): LoadingField[] {
  return LOADING_FIELDS.filter((field) => loading.isVerified(field));
}

test('a unit that has never been told anything: nothing on board, nothing verified, pounds', () => {
  const { loading } = loadingAt();
  assert.equal(loading.unit, 'LB');
  assert.deepEqual(values(loading), [0, 0, 0, 0, 0]);
  assert.deepEqual(verified(loading), []);
  assert.equal(loading.flowIsManual, false);
  assert.equal(loading.sinceLastInput(), null);
  assert.equal(loading.enduranceHours(), null);
  assert.equal(loading.grossWeight(), null);
});

test('a typed value is taken and is verified; ENTER on a value verifies it as it stands', () => {
  const { loading } = loadingAt();
  assert.equal(loading.enter('remaining', 5000), true);
  assert.equal(loading.value('remaining'), 5000);
  assert.deepEqual(verified(loading), ['remaining']);
  loading.verify('reserve');
  assert.deepEqual(verified(loading), ['remaining', 'reserve']);
  assert.equal(loading.value('reserve'), 0, 'verified as it stood');

  // What is no weight the unit takes changes nothing.
  for (const wrong of [-1, 0.5, WEIGHT_MAX + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(loading.enter('payload', wrong), false, String(wrong));
  }
  assert.equal(loading.value('payload'), 0);
  assert.equal(loading.isVerified('payload'), false);
  assert.equal(loading.enter('payload', WEIGHT_MAX), true);
  assert.equal(loading.enter('basicWeight', 0), true, 'nothing is a weight too');
  assert.deepEqual(verified(loading), ['remaining', 'reserve', 'basicWeight', 'payload']);
});

test('hours of fuel are reckoned to the reserve, and only from what has been verified', () => {
  const { loading } = loadingAt();
  loading.enter('remaining', 5000);
  loading.enter('reserve', 1000);
  assert.equal(loading.enduranceHours(), null, 'no flow yet');
  loading.verify('flow');
  assert.equal(loading.enduranceHours(), null, 'a flow of nothing, verified, is still no flow');
  loading.enter('flow', 1200);
  assert.equal(loading.enduranceHours(), 4000 / 1200);

  // 2990 on board, 1000 in reserve, 1200 an hour is 1 hour 39.
  loading.enter('remaining', 2990);
  const hours = loading.enduranceHours() ?? 0;
  assert.equal(Math.floor(hours * 60), 99);
  // With a reserve of nothing it is to empty tanks, and with less on board than the reserve there is no time left.
  loading.enter('reserve', 0);
  assert.equal(loading.enduranceHours(), 2990 / 1200);
  loading.enter('reserve', 3000);
  assert.equal(loading.enduranceHours(), 0);

  // One of the three not verified: nothing is reckoned.
  const fresh = loadingAt().loading;
  fresh.enter('remaining', 5000);
  fresh.enter('flow', 1200);
  assert.equal(fresh.enduranceHours(), null, 'the reserve has not been looked at');
});

test('the weight of the aircraft is what the three weights show, added up, once all three are verified', () => {
  const { loading } = loadingAt();
  loading.enter('basicWeight', 7400);
  loading.enter('payload', 400);
  assert.equal(loading.grossWeight(), null, 'the fuel has not been looked at');
  loading.enter('remaining', 1600);
  assert.equal(loading.grossWeight(), 9400);
  // The reserve and the flow have nothing to do with it.
  assert.deepEqual(verified(loading), ['remaining', 'basicWeight', 'payload']);
});

test('kilograms: every weight is shown and taken in them, and changing back loses nothing', () => {
  const { loading } = loadingAt();
  loading.enter('remaining', 5000);
  loading.enter('reserve', 1000);
  loading.enter('flow', 1200);
  loading.enter('basicWeight', 7400);
  loading.enter('payload', 401);
  const pounds = values(loading);
  const hours = loading.enduranceHours();

  loading.setUnit('KG');
  assert.equal(loading.unit, 'KG');
  // 5000 lb is 2267.96 kg, 1000 is 453.59, 1200 is 544.31, 7400 is 3356.58, 401 is 181.89.
  assert.deepEqual(values(loading), [2268, 454, 544, 3357, 182]);
  assert.equal(loading.enduranceHours(), hours, 'the same fuel lasts as long in either unit');
  assert.equal(loading.grossWeight(), 3357 + 182 + 2268, 'what is shown adds up');
  assert.deepEqual(verified(loading), [...LOADING_FIELDS], 'a change of unit is no new entry and takes no verification away');

  loading.setUnit('LB');
  assert.deepEqual(values(loading), pounds, 'not one pound is lost on the way there and back');

  // A value typed in kilograms is kilograms.
  loading.setUnit('KG');
  assert.equal(loading.enter('remaining', 1000), true);
  assert.equal(loading.value('remaining'), 1000);
  loading.setUnit('LB');
  assert.equal(loading.value('remaining'), 2205, '1000 kg is 2204.6 lb');
  assert.equal(loading.fromPounds(loading.toPounds(123)), 123);
  assert.ok(Math.abs(KG_PER_LB - 0.45359237) < 1e-12);
});

test('a manual flow grows stale: after fifteen minutes the three fuel quantities are to be verified again', () => {
  const { loading, advance } = loadingAt();
  loading.enter('remaining', 5000);
  loading.enter('reserve', 1000);
  loading.enter('basicWeight', 7400);
  loading.enter('payload', 400);
  advance(40 * MINUTE);
  assert.deepEqual(verified(loading), ['remaining', 'reserve', 'basicWeight', 'payload'], 'with no manual flow nothing grows stale');
  assert.equal(loading.sinceLastInput(), 40 * MINUTE);

  loading.enter('flow', 1200);
  assert.equal(loading.flowIsManual, true);
  assert.equal(loading.sinceLastInput(), 0, 'the time is counted from the last entry');
  advance(VERIFY_AFTER_MS);
  assert.deepEqual(verified(loading), [...LOADING_FIELDS], 'fifteen minutes to the second is not yet past fifteen minutes');
  assert.equal(loading.enduranceHours(), 4000 / 1200);
  advance(1);
  assert.deepEqual(verified(loading), ['basicWeight', 'payload'], 'the weights that are not fuel stay verified');
  assert.equal(loading.enduranceHours(), null);
  assert.equal(loading.grossWeight(), null, 'the fuel on board is part of the weight');
  assert.equal(loading.sinceLastInput(), VERIFY_AFTER_MS + 1, 'and the time goes on counting');

  // Each is verified by itself, and the fifteen minutes start again with it.
  advance(2 * MINUTE);
  loading.verify('remaining');
  assert.deepEqual(verified(loading), ['remaining', 'basicWeight', 'payload']);
  assert.equal(loading.sinceLastInput(), 0);
  assert.equal(loading.grossWeight(), 7400 + 400 + 5000);
  loading.verify('reserve');
  assert.equal(loading.enduranceHours(), null, 'the flow is still to be looked at');
  loading.enter('flow', 1100);
  assert.deepEqual(verified(loading), [...LOADING_FIELDS]);
  assert.equal(loading.enduranceHours(), 4000 / 1100);

  // Left alone again, with one of them verified in between: all three are stale together sixteen minutes after that one.
  advance(10 * MINUTE);
  loading.verify('reserve');
  advance(10 * MINUTE);
  assert.deepEqual(verified(loading), [...LOADING_FIELDS], 'ten minutes after the last look');
  advance(6 * MINUTE);
  assert.deepEqual(verified(loading), ['basicWeight', 'payload']);
});

test('the fifteen minutes are counted from the fuel alone: a weight looked at in between does not start them again', () => {
  const { loading, advance } = loadingAt();
  loading.enter('remaining', 5000);
  loading.enter('reserve', 1000);
  loading.enter('flow', 1200);
  advance(10 * MINUTE);
  loading.enter('basicWeight', 7400);
  loading.verify('payload');
  assert.equal(loading.sinceLastInput(), 10 * MINUTE, 'the weights are no fuel input');
  advance(6 * MINUTE);
  assert.deepEqual(verified(loading), ['basicWeight', 'payload'], 'sixteen minutes after the fuel was last looked at');
});

test('through a power-off the fuel, the reserve and the weights are kept and are to be verified again; the flow is gone', () => {
  const { loading, advance } = loadingAt();
  loading.setUnit('KG');
  loading.enter('remaining', 2268);
  loading.enter('reserve', 454);
  loading.enter('flow', 544);
  loading.enter('basicWeight', 3357);
  loading.enter('payload', 181);
  advance(3 * MINUTE);

  loading.powerUp();
  assert.equal(loading.unit, 'KG');
  assert.deepEqual(values(loading), [2268, 454, 0, 3357, 181]);
  assert.deepEqual(verified(loading), []);
  assert.equal(loading.flowIsManual, false);
  assert.equal(loading.sinceLastInput(), null);
  assert.equal(loading.enduranceHours(), null);
  assert.equal(loading.grossWeight(), null);
  // Nothing grows stale by itself after that, however long the unit is left alone.
  for (const field of LOADING_FIELDS) loading.verify(field);
  advance(60 * MINUTE);
  assert.deepEqual(verified(loading), [...LOADING_FIELDS]);
});
