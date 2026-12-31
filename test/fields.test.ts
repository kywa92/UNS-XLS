/**
 * The typed-value formats: positions, dates, times, identifiers,
 * and the two-line position entry on its own.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isIdentifier, parseDateEntry, parseTimeEntry, PositionEntry } from '../src/core/cdu/fields.ts';
import type { Position } from '../src/core/geo/position.ts';
import {
  arcMinutesApart,
  distanceNm,
  formatLatitude,
  formatLongitude,
  parseLatitudeEntry,
  parseLongitudeEntry,
} from '../src/core/geo/position.ts';
import { MemoryNavSource } from '../src/core/navdb/types.ts';
import { dm, KSNA, TRM_PORTUGAL, TRM_USA } from './fixtures/nav.ts';

test('positions are shown as degrees, minutes and hundredths, ten characters wide', () => {
  assert.equal(formatLatitude(dm(33, 40.89)), 'N 33 40.89');
  assert.equal(formatLongitude(dm(-117, 51.9)), 'W117 51.90');
  assert.equal(formatLatitude(dm(-33, 56.76)), 'S 33 56.76');
  assert.equal(formatLongitude(dm(18, 36.1)), 'E018 36.10');
  assert.equal(formatLatitude(0), 'N 00 00.00');
  assert.equal(formatLongitude(-0.5), 'W000 30.00');
  assert.equal(formatLongitude(180), 'E180 00.00');
  assert.equal(formatLatitude(-90), 'S 90 00.00');
});

test('minutes that round up to 60 carry into the degrees', () => {
  assert.equal(formatLatitude(33.99999), 'N 34 00.00');
  assert.equal(formatLongitude(-117.999999), 'W118 00.00');
  assert.equal(formatLatitude(dm(33, 59.994)), 'N 33 59.99');
});

test('positions are typed as the hemisphere letter and digits only', () => {
  assert.ok(Math.abs((parseLatitudeEntry('N334089') ?? 0) - dm(33, 40.89)) < 1e-9);
  assert.ok(Math.abs((parseLongitudeEntry('W1175190') ?? 0) - dm(-117, 51.9)) < 1e-9);
  assert.ok(Math.abs((parseLatitudeEntry('S335676') ?? 0) - dm(-33, 56.76)) < 1e-9);
  assert.ok(Math.abs((parseLongitudeEntry('E0183610') ?? 0) - dm(18, 36.1)) < 1e-9);
  assert.equal(parseLatitudeEntry('N900000'), 90);
  assert.equal(parseLongitudeEntry('E1800000'), 180);

  for (const bad of ['', 'N', '334089', 'N33408', 'N3340890', 'N906000', 'N900001', 'N336000', 'E334089', 'N33A089', 'N 33 40.89']) {
    assert.equal(parseLatitudeEntry(bad), null, `latitude "${bad}"`);
  }
  for (const bad of ['', 'W', '1175190', 'W117519', 'W11751900', 'W1810000', 'W1800001', 'W1176000', 'N1175190']) {
    assert.equal(parseLongitudeEntry(bad), null, `longitude "${bad}"`);
  }
});

test('typing a position and reading it back gives the same text', () => {
  for (const [lat, lon] of [['N334089', 'W1175190'], ['S335676', 'E0183610'], ['N000001', 'E0000001'], ['N895999', 'W1795999']]) {
    const parsedLat = parseLatitudeEntry(lat as string);
    const parsedLon = parseLongitudeEntry(lon as string);
    assert.ok(parsedLat !== null && parsedLon !== null);
    const compact = (text: string): string => text.replace(/[ .]/g, '');
    assert.equal(compact(formatLatitude(parsedLat)), lat);
    assert.equal(compact(formatLongitude(parsedLon)), lon);
  }
});

test('differences are measured in arc-minutes the short way round', () => {
  assert.ok(Math.abs(arcMinutesApart(dm(33, 40.89), dm(33, 50.89)) - 10) < 1e-6);
  assert.ok(Math.abs(arcMinutesApart(179.9, -179.9) - 12) < 1e-6);
  assert.equal(arcMinutesApart(10, 10), 0);
});

test('great-circle distance is right to within a mile on a known pair', () => {
  // John Wayne (KSNA) to Thermal VOR is about 86 NM.
  const distance = distanceNm(KSNA.position, TRM_USA.position);
  assert.ok(distance > 84 && distance < 88, String(distance));
  assert.equal(distanceNm(KSNA.position, KSNA.position), 0);
});

test('dates are six digits, day month year', () => {
  assert.deepEqual(parseDateEntry('010395'), { day: 1, month: 3, year: 1995 });
  assert.deepEqual(parseDateEntry('251226'), { day: 25, month: 12, year: 2026 });
  assert.deepEqual(parseDateEntry('010180'), { day: 1, month: 1, year: 1980 });
  assert.deepEqual(parseDateEntry('311279'), { day: 31, month: 12, year: 2079 });
  for (const bad of ['', '10395', '0103955', '000395', '321295', '011395', '01 03 95', 'ABCDEF']) {
    assert.equal(parseDateEntry(bad), null, bad);
  }
});

test('times are four digits, hours then minutes', () => {
  assert.deepEqual(parseTimeEntry('1842'), { hours: 18, minutes: 42 });
  assert.deepEqual(parseTimeEntry('0000'), { hours: 0, minutes: 0 });
  assert.deepEqual(parseTimeEntry('2359'), { hours: 23, minutes: 59 });
  for (const bad of ['', '942', '2400', '1260', '18:42', '18420']) assert.equal(parseTimeEntry(bad), null, bad);
});

test('identifiers are one to six letters and digits', () => {
  for (const good of ['K', 'KSNA', '31J', 'RW19R', 'D259J', 'GLOBAL']) assert.equal(isIdentifier(good), true, good);
  for (const bad of ['', 'TOOLONG', 'KS NA', 'TRM*', '#J501', 'ksna', '+5']) assert.equal(isIdentifier(bad), false, bad);
});

test('position entry: latitude first, then longitude, then it commits', () => {
  let committed: Position | null = null;
  const entry = new PositionEntry({ current: () => null, commit: (p) => (committed = p) });
  assert.deepEqual(entry.lines(), ['----------', '----------']);
  assert.equal(entry.entryLine('N33'), 0);
  assert.deepEqual(entry.accept('N334089'), { ok: true, stay: true });
  assert.deepEqual(entry.lines(), ['N 33 40.89', '----------']);
  assert.equal(entry.entryLine('1'), 1, 'after the latitude, typing continues on the longitude line');
  assert.equal(committed, null);
  assert.deepEqual(entry.accept('W1175190'), { ok: true });
  assert.ok(committed !== null);
  assert.equal(formatLatitude((committed as Position).lat), 'N 33 40.89');
  assert.equal(formatLongitude((committed as Position).lon), 'W117 51.90');
});

test('position entry: nothing to verify until both coordinates exist', () => {
  let committed: Position | null = null;
  const entry = new PositionEntry({ current: () => null, commit: (p) => (committed = p) });
  assert.deepEqual(entry.verify(), { ok: false });
  entry.accept('N334089');
  assert.deepEqual(entry.verify(), { ok: false }, 'a latitude alone is not a position');
  assert.equal(entry.accept('W11751').ok, false);
  assert.equal(committed, null);

  const shown: Position = { lat: 10, lon: 20 };
  const second = new PositionEntry({ current: () => shown, commit: (p) => (committed = p) });
  assert.deepEqual(second.verify(), { ok: true });
  assert.deepEqual(committed, shown);
});

test('position entry: the query applies once per entry and only beyond the limit', () => {
  const shown: Position = { lat: dm(33, 40.89), lon: dm(-117, 51.9) };
  let committed: Position | null = null;
  const entry = new PositionEntry({ current: () => shown, commit: (p) => (committed = p), queryBeyondArcMinutes: 10 });

  assert.equal(entry.accept('N335200').ok, false, 'first time: flashed back');
  assert.equal(entry.accept('N335300').ok, false, 'a different far-off value is queried afresh');
  assert.deepEqual(entry.accept('N335300'), { ok: true, stay: true }, 'the same value again is forced');
  assert.equal(entry.accept('W1190000').ok, false);
  assert.deepEqual(entry.accept('W1190000'), { ok: true });
  assert.equal(formatLatitude((committed as unknown as Position).lat), 'N 33 53.00');
  assert.equal(formatLongitude((committed as unknown as Position).lon), 'W119 00.00');

  const unchecked = new PositionEntry({ current: () => shown, commit: () => {} });
  assert.deepEqual(unchecked.accept('N800000'), { ok: true, stay: true }, 'no limit given: no query');
});

test('position entry: reset forgets a half-finished entry', () => {
  const entry = new PositionEntry({ current: () => null, commit: () => {} });
  entry.accept('N334089');
  entry.reset();
  assert.deepEqual(entry.lines(), ['----------', '----------']);
  assert.equal(entry.accept('W1175190').ok, false, 'the latitude is gone, so a longitude alone is refused');
});

test('the in-memory database finds runways by their own names and sorts by distance', () => {
  const nav = new MemoryNavSource([KSNA, TRM_USA, TRM_PORTUGAL], '2613');
  assert.equal(nav.cycle, '2613');
  assert.deepEqual(nav.find('NOPE', null), []);
  assert.equal(nav.find('RW19R', null)[0]?.airport, 'KSNA');
  assert.deepEqual(nav.find('TRM', null).map((r) => r.region), ['USA', 'PORTU'], 'no position: database order');
  assert.deepEqual(nav.find('TRM', { lat: 38.7, lon: -9.1 }).map((r) => r.region), ['PORTU', 'USA']);
  assert.deepEqual(nav.find('TRM', KSNA.position).map((r) => r.region), ['USA', 'PORTU']);
});
