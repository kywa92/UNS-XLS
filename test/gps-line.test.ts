/**
 * The GPS data line: what the unit tells a map gauge, once a second.
 *
 * What is on it is reckoned here on paper: along the equator a minute of longitude is a nautical mile, and so is a minute of latitude.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { GpsData } from '../src/core/bus/gps-data.ts';
import { LINE_INTERVAL_MS } from '../src/core/bus/gps-data.ts';
import { Line } from '../src/core/bus/line.ts';
import { planView } from '../src/core/bus/plan-view.ts';
import type { WayPiece } from '../src/core/bus/way.ts';
import { isPattern, wayLines } from '../src/core/bus/way.ts';
import type { Cdu } from '../src/core/cdu/cdu.ts';
import { Cdu as Unit } from '../src/core/cdu/cdu.ts';
import { parseDisplayMessage, parseUnitMessage, PROTOCOL_VERSION } from '../src/core/display-protocol.ts';
import type { PlanWaypoint } from '../src/core/fpl/plans.ts';
import { ACTIVE_PLAN_CAPACITY, planWaypoint } from '../src/core/fpl/plans.ts';
import { bearingTrue } from '../src/core/geo/course.ts';
import type { Position } from '../src/core/geo/position.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import { startDisplayServer } from '../src/host/display-server.ts';
import { toMapDisplay } from '../src/core/mfd/from-unit.ts';
import type { DisplayChannel } from '../src/host/unit-host.ts';
import { STEP_MS, UnitHost } from '../src/host/unit-host.ts';
import { UnitLink } from '../src/renderer/link.ts';
import { approachNav, DECLINATION, DRK, MA12RC, VARIATION } from './fixtures/approach.ts';
import { onApproach } from './support/approach.ts';
import { fix } from './support/corner.ts';
import { comingToHold, hold, HOLD_AT } from './support/hold.ts';
import { DEMO_LINK, DEMO_LIVE, demoSample, loseLink } from './support/sim.ts';
import { POWER_ON_TIME, poweredUnit, press, screenText } from './support/unit.ts';
import { zigzag } from './support/zigzag.ts';

const MILE = 1 / 60;
/** So many miles east of the place where the equator meets the meridian of Greenwich, and so many miles north. */
const place = (east: number, north: number = 0): { lat: number; lon: number } => ({ lat: north * MILE, lon: east * MILE });
const way = (ident: string, east: number, north: number = 0, more: Partial<PlanWaypoint> = {}): PlanWaypoint => ({ ...planWaypoint(fix(ident, place(east, north))), ...more });

/** A unit whose link is live with an aircraft at a place, heading east at 240 knots, with 10 degrees of easterly variation. */
function flying(plan: PlanWaypoint[], at: { lat: number; lon: number }): Cdu {
  const { cdu } = poweredUnit();
  cdu.simAttach(DEMO_LINK);
  cdu.simStatus(DEMO_LIVE);
  move(cdu, at);
  cdu.system.plans.replace('active', plan);
  return cdu;
}

function move(cdu: Cdu, at: { lat: number; lon: number }, trackTrue: number = 90): void {
  cdu.simOwnship(demoSample({ ...at, headingTrue: trackTrue, headingMag: trackTrue - 10, trackTrue, groundSpeedKt: 240, tasKt: 240, windKt: 0, windFromTrue: 0, bankDeg: 0, onGround: false }));
}

function sent(cdu: Cdu): GpsData {
  return cdu.gpsData() ?? assert.fail('the unit sends nothing');
}

function near(actual: number | null | undefined, expected: number, tolerance: number, what: string): void {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= tolerance, `${what}: ${actual} is not within ${tolerance} of ${expected}`);
}

// ------------------------------------------------------------------ the wire

test('a line carries one message at a time to everybody who listens, and says once that it has gone quiet', () => {
  const line = new Line<string>();
  assert.equal(line.last, null);
  const [first, second]: Array<Array<string | null>> = [[], []];
  const stop = line.onMessage((message) => first?.push(message));
  line.quiet();
  line.send('one');
  line.onMessage((message) => second?.push(message));
  assert.equal(line.last, 'one', 'whoever comes later can ask what was said last');
  line.send('two');
  line.send('two');
  line.quiet();
  line.quiet();
  assert.equal(line.last, null);
  stop();
  line.send('three');
  assert.deepEqual([first, second], [['one', 'two', 'two', null], ['two', 'two', null, 'three']]);
});

test('a listener that fails, or stops listening while it is told, takes nothing from the others', () => {
  const faults: unknown[] = [];
  const line = new Line<number>((error) => faults.push(error));
  const heard: string[] = [];
  const stop = line.onMessage((message) => {
    heard.push(`a${message}`);
    stop();
  });
  line.onMessage(() => {
    throw new Error('no');
  });
  line.onMessage((message) => heard.push(`c${message}`));
  line.send(1);
  line.send(2);
  assert.deepEqual(heard, ['a1', 'c1', 'c2']);
  assert.deepEqual(faults.map(String), ['Error: no', 'Error: no']);
  const careless = new Line<number>();
  careless.onMessage(() => {
    throw new Error('no');
  });
  careless.send(1);
  assert.equal(careless.last, 1, 'without anybody to tell of it, a fault is still not the sender\'s');
});

// --------------------------------------------------------------- what is on it

test('a leg along the equator: every figure of the line, reckoned on paper', () => {
  const cdu = flying([way('AAA', 0), way('BBB', 120), way('CCC', 120, -60)], place(60, -6));
  assert.equal(sent(cdu).leg, null, 'no leg until the pilot makes one');
  assert.deepEqual(sent(cdu).route.map(({ ident, then }) => [ident, then]), [['AAA', 'leg'], ['BBB', 'leg'], ['CCC', 'end']]);
  const [a, b] = cdu.system.plans.waypoints('active');
  assert.ok(a !== undefined && b !== undefined);
  cdu.system.flyLeg(a, b);
  const { leg, position, ...rest } = sent(cdu);
  assert.deepEqual(position, { lat: -0.1, lon: 1 });
  assert.deepEqual([rest.trackTrue, rest.groundSpeedKt, rest.variationEast], [90, 240, 10]);
  assert.deepEqual(rest.route[1], { ident: 'BBB', kind: 'fix', position: { lat: 0, lon: 2 }, then: 'leg' });
  assert.deepEqual([leg?.from, leg?.start, leg?.to, leg?.toIndex, leg?.joining, leg?.desiredTrackTrue], ['AAA', { lat: 0, lon: 0 }, 'BBB', 1, false, 90]);
  // Sixty miles to go and six to the right of the leg: the root of 3,636, and six in sixty to the left of east.
  near(leg?.crossTrackNm, 6, 0.01, 'off the leg');
  near(leg?.distanceNm, 60.299, 0.05, 'to the waypoint');
  near(leg?.bearingTrue, 90 - 5.711, 0.02, 'its direction');
  // To the left of it, the other sign.
  move(cdu, place(60, 6));
  near(sent(cdu).leg?.crossTrackNm, -6, 0.01, 'to the left');
});

test('a unit that is off, or in its self test, sends nothing; one without an aircraft sends the plan', () => {
  let now = POWER_ON_TIME;
  const cdu = new Unit({ selfTestMs: 1000, now: () => now });
  assert.equal(cdu.gpsData(), null, 'in its self test');
  now += 1000;
  cdu.tick();
  assert.deepEqual(cdu.gpsData(), { position: null, trackTrue: null, groundSpeedKt: null, variationEast: null, leg: null, route: [], review: null });
  cdu.system.plans.replace('active', [way('AAA', 0), way('BBB', 120)]);
  assert.equal(cdu.gpsData()?.route.length, 2);
  cdu.keyDown('ON');
  now += 3100;
  cdu.keyHeld('ON');
  cdu.tick();
  now += 2000;
  cdu.tick();
  assert.equal(cdu.system.powered, false);
  assert.equal(cdu.gpsData(), null, 'switched off');
});

test('when the simulator is lost nothing is measured from where the aircraft was; the leg and the plan are still sent', () => {
  const cdu = flying([way('AAA', 0), way('BBB', 120)], place(60, -6));
  const [a, b] = cdu.system.plans.waypoints('active');
  assert.ok(a !== undefined && b !== undefined);
  cdu.system.flyLeg(a, b);
  const before = sent(cdu);
  loseLink(cdu);
  const after = sent(cdu);
  assert.deepEqual([after.position, after.trackTrue, after.groundSpeedKt, after.variationEast], [null, null, null, null]);
  assert.deepEqual(after.leg, { ...before.leg, desiredTrackTrue: null, crossTrackNm: null, bearingTrue: null, distanceNm: null });
  assert.deepEqual(after.route, before.route);
  assert.ok(cdu.system.position !== null, 'though the unit itself keeps the place, in yellow');
});

test('a leg flown direct has no waypoint it comes from, and says while the aircraft is still turning towards it', () => {
  const cdu = flying([way('AAA', 0), way('BBB', 120), way('CCC', 120, -60)], place(60));
  // Due south of the aircraft, which flies east.
  cdu.system.directTo(planWaypoint(fix('DDD', place(60, -40))));
  const { leg, route } = sent(cdu);
  assert.deepEqual([leg?.from, leg?.to, leg?.toIndex, leg?.joining], [null, 'DDD', 0, true]);
  // The turn to the right ends to the east and to the south of where the aircraft is now, and not a long way off.
  assert.ok((leg?.start.lon ?? 0) > 1 && (leg?.start.lat ?? 0) < 0 && distanceNm(leg?.start ?? place(0), place(60)) < 6, JSON.stringify(leg?.start));
  assert.deepEqual(route.map(({ ident, then }) => [ident, then]), [['DDD', 'gap'], ['AAA', 'leg'], ['BBB', 'leg'], ['CCC', 'end']], 'nothing leads on from it until the pilot says what');
  // Heading straight for it, the aircraft is on the leg.
  move(cdu, place(61, -5), 181.63);
  assert.equal(sent(cdu).leg?.joining, false);
});

test('a course that the pilot has typed begins far out, and goes on beyond its waypoint when the aircraft is there', () => {
  const cdu = flying([way('AAA', 0), way('BBB', 120)], place(-40, 10));
  // Due east through AAA, ten miles to the south of the aircraft.
  cdu.system.flyCourse(0, 90, 0);
  const before = sent(cdu).leg;
  assert.deepEqual([before?.from, before?.to, before?.joining, before?.way], [null, 'AAA', false, undefined]);
  near(distanceNm(before?.start ?? place(0), place(0)), 2 * Math.hypot(40, 10), 0.2, 'twice as far out as the aircraft');
  near(before?.start.lat, 0, 1e-6, 'due west');
  near(before?.desiredTrackTrue, 90, 0.01, 'the course');
  near(before?.crossTrackNm, -10, 0.02, 'to the left of it');
  assert.equal(toMapDisplay(sent(cdu)).mode, 'direct');

  cdu.system.setLegChange('MAN');
  move(cdu, place(50, 0));
  const { leg } = sent(cdu);
  assert.deepEqual(leg?.way?.map(({ to, arc }) => [Math.round(to.lon / MILE), arc]), [[0, undefined], [75, undefined]], 'over the waypoint, and half as far again as the aircraft is');
  assert.equal(isPattern(leg?.way), false);
  near(leg?.distanceNm, 50, 0.05, 'and the distance is still that to the waypoint');
  // A heading that is flown changes nothing of it: the leg waits where it is.
  cdu.system.flyHeading({ headingMag: 200, turn: null, mode: 'select' });
  move(cdu, place(50, -1));
  assert.deepEqual([sent(cdu).leg?.to, sent(cdu).leg?.start], ['AAA', leg?.start]);
});

test('what lies behind each waypoint: a leg, a gap, the missed approach, or nothing', () => {
  // The marks belong to an approach and to what the pilot did, and a plan that is put in whole has none: they are handed in by the side here.
  const then = (plan: PlanWaypoint[]): string[] => {
    const cdu = flying(plan, place(0));
    cdu.system.plans.waypoints = () => plan;
    return sent(cdu).route.map((waypoint) => waypoint.then);
  };
  assert.deepEqual(then([way('AAA', 0)]), ['end']);
  assert.deepEqual(then([way('AAA', 0), way('BBB', 10, 0, { fence: true }), way('CCC', 20), way('MAP', 30, 0, { role: 'MAP' }), way('DDD', 40, 0, { missed: true }), way('HLD', 50, 0, { missed: true, role: 'HP' })]), ['leg', 'gap', 'leg', 'missed', 'leg', 'end']);
  assert.deepEqual(then([way('AAA', 0, 0, { fence: true }), way('BBB', 10, 0, { missed: true })]), ['gap', 'end'], 'both at one waypoint: the discontinuity is what the pilot has to close');
});

test('of a waypoint that the plan passes twice, the one that is meant', () => {
  const cdu = flying([way('AAA', 0), way('BBB', 60), way('AAA', 0), way('CCC', 0, 60)], place(30));
  const waypoints = cdu.system.plans.waypoints('active');
  cdu.system.directToPlan(2);
  assert.deepEqual([sent(cdu).leg?.to, sent(cdu).leg?.toIndex], ['AAA', 2]);
  assert.equal(waypoints.length, 4);
});

test('directions stay below 360 and nought has no sign, however they are rounded', () => {
  const cdu = flying([way('AAA', 0), way('BBB', 0, 60)], place(0, 10));
  const [a, b] = cdu.system.plans.waypoints('active');
  assert.ok(a !== undefined && b !== undefined);
  cdu.system.flyLeg(a, b);
  for (const track of [359.999, 0.001, 359.99]) {
    move(cdu, place(0.0000001, 10), track);
    const now = sent(cdu);
    assert.equal(now.trackTrue, track === 359.99 ? 359.99 : 0, `${track}`);
    assert.ok(!Object.is(now.leg?.crossTrackNm, -0) && now.leg?.crossTrackNm === 0);
    assert.ok((now.leg?.bearingTrue ?? 999) < 360 && (now.leg?.desiredTrackTrue ?? 999) < 360);
  }
});

test('figures have as many decimals as they are good for, and nought from either side is nought', () => {
  const cdu = flying([way('AAA', 0), way('BBB', 120.123456789)], place(60));
  const [a, b] = cdu.system.plans.waypoints('active');
  assert.ok(a !== undefined && b !== undefined);
  cdu.system.flyLeg(a, b);
  cdu.simOwnship(demoSample({ lat: -0.0123456789, lon: 1.0123456789, headingTrue: 91.23456, headingMag: 81.11111, trackTrue: 90.98765, groundSpeedKt: 240.16789, onGround: false }));
  const now = sent(cdu);
  assert.deepEqual([now.position, now.trackTrue, now.groundSpeedKt, now.variationEast], [{ lat: -0.012346, lon: 1.012346 }, 90.99, 240.2, 10.12]);
  assert.deepEqual([now.leg?.crossTrackNm, now.leg?.desiredTrackTrue, now.route[1]?.position.lon], [0.741, 90, 2.002058]);
  assert.match(String(now.leg?.distanceNm), /^59\.\d{3}$/);
  assert.match(String(now.leg?.bearingTrue), /^89\.\d\d?$/);
  // A hair to the left of the leg is on it, and not a negative nought to the right.
  move(cdu, place(60, 0.0000001));
  assert.ok(Object.is(sent(cdu).leg?.crossTrackNm, 0));
});

test('a message of the fullest plan there is stays small', () => {
  const plan = Array.from({ length: ACTIVE_PLAN_CAPACITY }, (_, i) => way(`W${1000 + i}`, 7.123456 * i, i % 2 === 0 ? -3.3333333 : 4.7777777));
  const cdu = flying(plan, place(33.3333333, 1.1111111));
  cdu.system.directToPlan(20);
  assert.equal(sent(cdu).route.length, ACTIVE_PLAN_CAPACITY);
  const bytes = JSON.stringify(sent(cdu)).length;
  assert.ok(bytes < 12_000, `${bytes} characters`);
});

test('what is no straight leg is on the line as it goes: the arc of an approach, its procedure turn, and the pattern of its missed approach', () => {
  const nav = approachNav();
  const by = (transition: string): Cdu => onApproach({ nav, airport: 'KPRC', name: 'VOR', transition, from: 250, tasKt: 150 }).cdu;
  /** How far the end of each piece is from a place, and where on the compass from it. */
  const from = (centre: Position, pieces: readonly WayPiece[] | undefined): Array<[number, number]> => (pieces ?? []).map(({ to }) => [distanceNm(centre, to), bearingTrue(centre, to)]);

  const arc = sent(by('D259J')).route;
  assert.deepEqual(arc.map(({ ident, then }) => `${ident} ${then}`), ['D259J leg', 'DILLY leg', 'DRK leg', 'MA11RC missed', 'MA12RC end']);
  // One piece, from where the arc begins to where it ends, round the VOR to the right.
  assert.equal(arc[0]?.way?.length, 1);
  assert.equal(arc[0]?.way?.[0]?.arc?.turn, 'R');
  assert.ok(distanceNm(arc[0]?.way?.[0]?.arc?.center ?? place(0), DRK.position) < 0.001);
  near(from(DRK.position, arc[0]?.way)[0]?.[0], 10, 0.01, 'its end, ten miles from the VOR');
  assert.deepEqual(arc.slice(1).map(({ way: pieces }) => pieces), [undefined, undefined, undefined, undefined], 'the rest is straight');
  // The pattern at the end of the missed approach: 125 inbound, to the left, one minute. It ends where it begins, and lies to the left of the course.
  const ring = arc[4]?.hold;
  assert.deepEqual(ring?.map((piece) => piece.arc?.turn ?? 'straight'), ['L', 'straight', 'L', 'straight']);
  assert.ok(distanceNm(ring?.at(-1)?.to ?? place(0), MA12RC.position) < 0.001);
  const [across] = from(MA12RC.position, ring);
  // (No VOR is named for it: its course is magnetic by the airport's variation.)
  near(across?.[1], 125 + VARIATION - 90, 0.1, 'straight out to the left at first');
  near(distanceNm(ring?.[1]?.to ?? place(0), ring?.[0]?.to ?? place(0)), 150 / 60, 0.3, 'and a minute long');

  // The procedure turn: out on 305, aside on 350 with a half circle at its end, and back on 125 to where it began.
  const turn = sent(by('DRK')).route;
  assert.deepEqual(turn.map(({ ident, then }) => `${ident} ${then}`), ['DRK leg', 'DRK leg', 'MA11RC missed', 'MA12RC end']);
  const pieces = turn[0]?.way ?? [];
  assert.deepEqual(pieces.map((piece) => piece.arc?.turn ?? 'straight'), ['straight', 'straight', 'L', 'straight', 'straight']);
  const corners = from(DRK.position, pieces);
  near(corners[0]?.[1], 305 + DECLINATION, 0.2, 'out on the reciprocal of the final approach course');
  near(corners[4]?.[0], 0, 0.001, 'and back at the VOR');
  for (const [miles] of corners) assert.ok(miles < 10, `${miles.toFixed(1)} NM: within the ten miles that it is limited to`);
  near(bearingTrue(pieces[0]?.to ?? place(0), pieces[1]?.to ?? place(0)), 350 + DECLINATION - 360, 0.2, 'aside at 45 degrees');

  // On the arc, in the turn and in the pattern the leg being flown is what the aircraft does.
  const { cdu, flight } = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'D259J', from: 250, tasKt: 150 });
  assert.equal(sent(cdu).leg?.way, undefined, 'direct to its beginning is straight');
  assert.ok(flight.flyUntil(() => cdu.system.tracker.leg?.path.kind === 'arc', 600));
  flight.fly(60);
  const onArc = sent(cdu);
  assert.deepEqual([onArc.leg?.from, onArc.leg?.to, onArc.leg?.way?.[0]?.arc?.turn, onArc.leg?.way?.length], ['D259J', 'DILLY', 'R', 1]);
  // The direction of what is flown is that of the arc abeam the aircraft: at a right angle to the way to the VOR.
  assert.ok(onArc.position !== null && onArc.leg !== null);
  near(onArc.leg.desiredTrackTrue, (bearingTrue(DRK.position, onArc.position) + 90) % 360, 0.5, 'the desired track');
  near(onArc.leg.crossTrackNm, 10 - distanceNm(DRK.position, onArc.position), 0.01, 'beside it: to the right is nearer to the middle');

  const turning = onApproach({ nav, airport: 'KPRC', name: 'VOR', transition: 'DRK', from: 200, tasKt: 150 });
  assert.ok(turning.flight.flyUntil(() => turning.cdu.system.tracker.turning !== null, 600));
  assert.ok((sent(turning.cdu).leg?.way?.length ?? 0) >= 4);
});

test('a holding pattern being flown is a leg that begins and ends at its waypoint', () => {
  const { cdu, flight } = comingToHold({ tasKt: 150, pattern: hold(90), from: 270, awayNm: 6, model: { variationEast: 7 } });
  const coming = sent(cdu);
  assert.deepEqual([coming.leg?.to, coming.leg?.way, coming.route[0]?.hold?.length, coming.route[0]?.then], ['HHH', undefined, 4, 'leg']);
  assert.ok(flight.flyUntil(() => cdu.system.tracker.holding?.established === true, 900) && flight.flyUntil(() => cdu.system.tracker.holding?.phase === 'inbound', 900));
  flight.fly(80); // round the turn, which takes a minute
  const { leg } = sent(cdu);
  assert.ok(leg !== null && leg.way !== undefined);
  assert.ok(distanceNm(leg.start, HOLD_AT.position) < 0.001 && distanceNm(leg.way.at(-1)?.to ?? place(0), HOLD_AT.position) < 0.001);
  assert.deepEqual(leg.way.map((piece) => piece.arc?.turn ?? 'straight'), ['R', 'straight', 'R', 'straight']);
  assert.deepEqual([leg.from, leg.to, leg.toIndex], [null, 'HHH', 0]);
  near(leg.desiredTrackTrue, 90, 0.1, 'the inbound course');
  near(leg.crossTrackNm, 0, 0.05, 'on the inbound course');
});

test('the fullest plan there is with a pattern at every waypoint is still a message of a modest size', () => {
  const plan = Array.from({ length: ACTIVE_PLAN_CAPACITY }, (_, i) => way(`W${1000 + i}`, 7.123456 * i, i % 2 === 0 ? -3.3333333 : 4.7777777, { hold: hold((i * 37.7) % 360, i % 3 === 0 ? 'L' : 'R') }));
  const cdu = flying(plan, place(33.3333333, 1.1111111));
  cdu.system.directToPlan(20);
  const bytes = JSON.stringify(sent(cdu)).length;
  assert.ok(bytes < 60_000, `${bytes} characters`);
});

test('through a whole flight the line says what the unit\'s own pages say', () => {
  const flight = zigzag({ tasKt: 250, turns: 2, legNm: 16, windFromTrue: 200, windKt: 40, offNm: 1 });
  const { cdu } = flight;
  let looked = 0;
  const legs = new Set<string>();
  for (let s = 0; flight.second(); s++) {
    if (s % 5 !== 0) continue;
    const { leg, position, variationEast: variation } = sent(cdu);
    assert.ok(leg !== null && position !== null && variation !== null);
    assert.deepEqual(position, { lat: Number(flight.model.position.lat.toFixed(6)), lon: Number(flight.model.position.lon.toFixed(6)) });
    press(cdu, 'NAV');
    for (let n = 0; n < 5 && !screenText(cdu)[0]?.includes('1/4'); n++) press(cdu, 'NXT');
    const page = screenText(cdu);
    const [to, dis, dtk] = [/^TO (\w+)/.exec(page[2] ?? '')?.[1], Number(/DIS .* ([\d.]+) *$/.exec(page[4] ?? '')?.[1]), Number(/DTK .* (\d+) *$/.exec(page[6] ?? '')?.[1])];
    assert.equal(leg.to, to);
    near(leg.distanceNm, dis, 0.1, `DIS after ${s} seconds`);
    near((((leg.desiredTrackTrue ?? 0) - variation - dtk + 540) % 360) - 180, 0, 0.51, `DTK after ${s} seconds`);
    legs.add(`${leg.from}-${leg.to}`);
    looked += 1;
  }
  assert.ok(looked > 80 && legs.size === 3, `${looked} looks at ${[...legs].join(', ')}`);
});

// ------------------------------------------------------------------ the host

class Page implements DisplayChannel {
  isOpen = true;
  bufferedAmount = 0;
  readonly got: Array<GpsData | null> = [];
  private listener: (text: string) => void = () => {};
  private closed: () => void = () => {};

  send(text: string): void {
    const message = JSON.parse(text) as { type: string; data: GpsData | null };
    if (message.type === 'line') this.got.push(message.data);
  }

  close(): void {
    this.isOpen = false;
    this.closed();
  }

  onMessage(listener: (text: string) => void): void {
    this.listener = listener;
  }

  onClose(listener: () => void): void {
    this.closed = listener;
  }

  say(message: unknown): void {
    this.listener(JSON.stringify(message));
  }
}

/** A host with a clock of the test's own, stepped as its timer steps it. */
function hosted(log: string[] = []): { host: UnitHost; run(ms: number, stepMs?: number): void; page(watching?: boolean): Page } {
  let now = POWER_ON_TIME;
  const host = new UnitHost({ selfTestMs: 1000, now: () => now, log: (message) => log.push(message) });
  return {
    host,
    run: (ms, stepMs = STEP_MS) => {
      for (const until = now + ms; now < until; ) {
        now = Math.min(until, now + stepMs);
        host.step();
      }
    },
    page: (watching = true) => {
      const page = new Page();
      host.attach(page);
      page.say({ type: 'hello', protocol: PROTOCOL_VERSION });
      if (watching) page.say({ type: 'line', action: 'watch' });
      return page;
    },
  };
}

test('the unit speaks once a second from when it is on, on the beat, and a late step does not put it off it', () => {
  const { host, run } = hosted();
  const at: number[] = [];
  let clock = 0;
  host.gpsLine.onMessage((data) => at.push(data === null ? -1 : clock));
  const go = (ms: number, step: number): void => {
    for (let gone = 0; gone < ms; gone += step) {
      clock += step;
      run(step, step);
    }
  };
  go(1000, 50);
  assert.deepEqual(at, [1000], 'with the end of the self test');
  go(5000, 50);
  assert.deepEqual(at, [1000, 2000, 3000, 4000, 5000, 6000]);
  // Steps of 70 ms never fall on a second: each message is a little late, and none makes the next one later.
  at.length = 0;
  go(70_000, 70);
  assert.ok(at.length === 70 || at.length === 69, `${at.length} messages in seventy seconds`);
  for (const [i, t] of at.entries()) assert.ok(t - 6000 - LINE_INTERVAL_MS * (i + 1) >= 0 && t - 6000 - LINE_INTERVAL_MS * (i + 1) < 70, `message ${i} came at ${t}`);
  // A host that stood still for ten seconds says it once when it goes on, and not ten times.
  at.length = 0;
  clock += 10_000;
  run(10_000, 10_000);
  go(1000, 50);
  assert.equal(at.length, 2);
  // Nor twice after two and a half.
  at.length = 0;
  clock += 2500;
  run(2500, 2500);
  go(900, 50);
  assert.equal(at.length, 1);
});

test('a unit that is switched off goes quiet at once, says so once, and speaks again when its self test is over', () => {
  const { host, run, page } = hosted();
  run(3000);
  const watcher = page();
  run(1500);
  assert.ok(watcher.got.length >= 2 && watcher.got.every((data) => data !== null));
  watcher.got.length = 0;
  host.cdu.keyDown('ON');
  for (let ms = 0; ms < 3300; ms += 100) {
    run(100);
    host.cdu.keyHeld('ON');
  }
  host.cdu.keyUp('ON');
  run(3000);
  assert.equal(host.cdu.system.powered, false);
  assert.equal(watcher.got.at(-1), null);
  assert.equal(watcher.got.filter((data) => data === null).length, 1);
  assert.equal(host.gpsLine.last, null);
  watcher.got.length = 0;
  host.cdu.press('ON');
  run(950);
  assert.deepEqual(watcher.got, [], 'in its self test');
  run(100);
  assert.equal(watcher.got.length, 1);
});

test('only a display that asked is sent the line: at once what was said last, then each message, until it has had enough', () => {
  const { host, run, page } = hosted();
  const early = page();
  assert.deepEqual(early.got, [null], 'the unit is not on yet');
  run(1500);
  const [watcher, other] = [page(), page(false)];
  assert.deepEqual(watcher.got, [host.gpsLine.last]);
  run(3000);
  assert.deepEqual([watcher.got.length, other.got.length], [4, 0]);
  watcher.say({ type: 'line', action: 'unwatch' });
  run(2000);
  assert.equal(watcher.got.length, 4);
  // One that has not said hello is told nothing, whatever it asks.
  const stranger = new Page();
  host.attach(stranger);
  stranger.say({ type: 'line', action: 'watch' });
  run(2000);
  assert.deepEqual(stranger.got, []);
  // One that has stopped reading misses what is said meanwhile, and one that has gone is no trouble.
  early.bufferedAmount = 10_000_000;
  const before = early.got.length;
  run(2000);
  assert.equal(early.got.length, before);
  early.bufferedAmount = 0;
  run(1000);
  assert.equal(early.got.length, before + 1);
  early.isOpen = false;
  run(1000);
  assert.equal(early.got.length, before + 1);
});

test('a gauge that fails on what it hears stops neither the unit nor a display', () => {
  const log: string[] = [];
  const { host, run, page } = hosted(log);
  host.gpsLine.onMessage(() => {
    throw new Error('the gauge is broken');
  });
  const watcher = page();
  run(4000);
  assert.ok(watcher.got.filter((data) => data !== null).length >= 3);
  assert.ok(log.some((line) => line.includes('a listener on the GPS data line failed') && line.includes('the gauge is broken')), log.join('\n'));
});

test('the messages of the display link, read strictly on the unit\'s side and loosely on the display\'s', () => {
  const ask = (value: unknown): unknown => parseDisplayMessage(JSON.stringify(value));
  assert.deepEqual(ask({ type: 'line', action: 'watch', more: 1 }), { type: 'line', action: 'watch' });
  assert.deepEqual(ask({ type: 'line', action: 'unwatch' }), { type: 'line', action: 'unwatch' });
  for (const wrong of [{ type: 'line' }, { type: 'line', action: 'send' }, { type: 'line', action: 1 }]) assert.equal(ask(wrong), null);
  const data = { position: null, trackTrue: null, groundSpeedKt: null, variationEast: null, leg: null, route: [], review: null };
  assert.deepEqual(parseUnitMessage(JSON.stringify({ type: 'line', data })), { type: 'line', data });
  assert.deepEqual(parseUnitMessage('{"type":"line","data":null}'), { type: 'line', data: null });
  for (const wrong of [{ type: 'line' }, { type: 'line', data: 'none' }, { type: 'line', data: { route: 'none' } }]) assert.equal(parseUnitMessage(JSON.stringify(wrong)), null);
});

test('a page that watches the line over a real socket asks again when its link comes back', async () => {
  const begin = async (port: number): Promise<{ port: number; stop(): Promise<void> }> => {
    const unit = new UnitHost({ selfTestMs: 0 });
    unit.start();
    const server = await startDisplayServer({ root: import.meta.dirname, port, onDisplay: (connection) => unit.attach(connection) });
    return {
      port: server.port,
      stop: async () => {
        unit.stop();
        await server.close();
      },
    };
  };
  const until = async (done: () => boolean): Promise<void> => {
    for (const end = Date.now() + 5000; !done(); ) {
      assert.ok(Date.now() < end, 'it took too long');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  let host = await begin(0);
  const link = new UnitLink(`ws://127.0.0.1:${host.port}/ws`, { firstRetryMs: 20, maxRetryMs: 50 });
  const got: Array<GpsData | null> = [];
  try {
    link.watchLine((data) => got.push(data));
    link.connect();
    await until(() => got.some((data) => data !== null));
    await host.stop();
    got.length = 0;
    host = await begin(host.port);
    await until(() => got.some((data) => data !== null));
  } finally {
    link.close();
    await host.stop();
  }
});

test('a course that does not begin at the waypoint before it: from that waypoint over to the course at 45 degrees, and the leg being flown begins on it', () => {
  // Twenty miles east along the equator, from a waypoint three miles to the south or to the north of it.
  for (const north of [-3, 3]) {
    const cdu = flying([way('START', -40)], place(5));
    const { plans } = cdu.system;
    assert.equal(plans.setProcedure('active', 'approach', { airport: 'KAAA', ident: 'R09', name: 'RNAV', transition: 'AAA', runway: null }, [way('AAA', 0, north), way('BBB', 20, 0, { courseTrue: 90, role: 'FAF' }), way('CCC', 25, 0, { role: 'MAP' })]), 'done');
    const from = sent(cdu).route.find(({ ident }) => ident === 'AAA');
    assert.equal(from?.way?.length, 2);
    const [over, along] = from?.way ?? [];
    assert.ok(over !== undefined && along !== undefined && over.arc === undefined && along.arc === undefined);
    near(distanceNm(over.to, place(3)), 0, 0.02, `it meets the course three miles on, from ${north} north`);
    near(distanceNm(along.to, place(20)), 0, 0.001, 'and leads to the waypoint');
    // The leg being flown is the course itself, from abeam the waypoint before: not the line between the two waypoints.
    cdu.system.flyLeg(way('AAA', 0, north), way('BBB', 20));
    move(cdu, place(5, 1));
    const { leg } = sent(cdu);
    assert.ok(leg !== null);
    near(distanceNm(leg.start, place(0)), 0, 0.02, 'it begins where the course is abeam that waypoint');
    assert.equal(leg.way, undefined);
    near(leg.crossTrackNm, -1, 0.01, 'a mile to the north is a mile to the left');
    near(leg.desiredTrackTrue, 90, 0.05, 'along the equator');
    // What the recording of a flight has of it is the same line.
    const { start, end } = cdu.system.flownLeg() ?? assert.fail();
    near(distanceNm(start, place(0)), 0, 0.02, 'in the recording too');
    near(distanceNm(end, place(20)), 0, 0.001, 'in the recording too');
  }
});

test('Found by review: which of the two begins and ends at a waypoint, a procedure turn or a pattern, can be told by how it begins', () => {
  const { cdu, flight } = onApproach({ nav: approachNav(), airport: 'KPRC', name: 'VOR', transition: 'DRK', from: 195, tasKt: 150 });
  cdu.system.setHold('active', 1, hold(125 + DECLINATION));
  const { tracker } = cdu.system;
  assert.ok(flight.flyUntil(() => tracker.turning !== null, 600));
  flight.fly(20);
  const turn = sent(cdu);
  assert.deepEqual([isPattern(turn.leg?.way), isPattern(turn.route[1]?.hold), isPattern(undefined)], [false, true, false]);
  assert.ok(distanceNm(turn.leg?.start ?? place(0), turn.route[1]?.position ?? place(0)) < 0.001, 'both begin at the waypoint');
  assert.ok(flight.flyUntil(() => tracker.holding !== null, 1500));
  assert.equal(isPattern(sent(cdu).leg?.way), true);
  // On both maps the pattern that is not flown yet stays where it is while the turn is flown, and is there once when it is flown.
  const rings = (data: GpsData): number => planView(data, DRK.position, 0).lines.filter(({ kind }) => kind === 'hold').length;
  assert.deepEqual([rings(turn), rings(sent(cdu))], [2, 1], 'with the one of the missed approach');
});

test('an arc whose ends are not equally far from its middle is drawn between the two', () => {
  const centre = place(0);
  const [line] = wayLines(place(10), [{ to: place(0, 10.4), arc: { center: centre, turn: 'L' } }]);
  const middle = line?.[Math.floor((line?.length ?? 0) / 2)];
  near(distanceNm(middle ?? centre, centre), 10.2, 0.02, 'half way round');
  assert.deepEqual([line?.[0], line?.at(-1)], [place(10), place(0, 10.4)], 'and the ends are where they are');
});
