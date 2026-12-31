/**
 * Other aircraft and rain from X-Plane, by both of its interfaces, against stand-ins for
 * them (test/support/fake-xplane.ts, fake-xplane-web.ts and xplane-targets.ts).
 *
 * What the stand-ins cannot show is what a real X-Plane has in its table and how it goes
 * over the country with its radar data.
 */

import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { test } from 'node:test';

import { Surroundings } from '../src/core/sensors/surroundings.ts';
import type { OtherAircraft, RainPoint } from '../src/core/sim/types.ts';
import type { BeaconSource, FoundXPlane } from '../src/host/simlink/xplane-beacon.ts';
import { parseRadr, radrRequest, RadarPort, XPlaneRadar } from '../src/host/simlink/xplane-radar.ts';
import type { TargetField, TargetTable } from '../src/host/simlink/xplane-traffic.ts';
import { describeTable, othersOf, TargetPoll, usedSlots } from '../src/host/simlink/xplane-traffic.ts';
import { XPlaneUdpLink } from '../src/host/simlink/xplane-udp.ts';
import { XPLANE_VALUES, XPlaneValues } from '../src/host/simlink/xplane-values.ts';
import { XPlaneWebLink } from '../src/host/simlink/xplane-web.ts';
import { FakeXPlane, radrPacket } from './support/fake-xplane.ts';
import { FakeXPlaneWeb } from './support/fake-xplane-web.ts';
import type { FakeTarget } from './support/xplane-targets.ts';
import { targetArrays, targetElements } from './support/xplane-targets.ts';

/** A link that is switched off has let go of everything after this long. */
const STOPPED_WITHIN_MS = 400;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean, what: string, limitMs: number = 10_000): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await pause(5);
  }
}

const near = (actual: number | null | undefined, expected: number, within: number, what: string): void => assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= within, `${what}: ${actual}, not ${expected}`);

const target = (slot: number, more: Partial<FakeTarget> = {}): FakeTarget => ({ slot, number: 0xa00000 + slot, lat: 34 + slot / 100, lon: -117 - slot / 100, metres: 3048, ...more });

/** The table as a link would hold it, from the arrays of the stand-in. */
function tableOf(targets: readonly FakeTarget[], more: { count?: number; ownTransponder?: number } = {}): TargetTable {
  const arrays = targetArrays(targets, more);
  const names: Record<TargetField, string> = {
    id: 'modeS_id', lat: 'position/lat', lon: 'position/lon', ele: 'position/ele', transponder: 'ssr_mode', ground: 'position/weight_on_wheels', threat: 'threat',
  };
  return {
    count: arrays['sim/cockpit2/tcas/indicators/tcas_num_acf'] as number,
    ownTransponder: arrays['sim/cockpit2/radios/actuators/transponder_mode'] as number,
    value: (field, slot) => (arrays[`sim/cockpit2/tcas/targets/${names[field]}`] as number[])[slot] ?? null,
  };
}

// ---------------------------------------------------------------- the table

test('a slot is in use when its aircraft has a number, wherever it is; the user\'s own is none of them', () => {
  const table = tableOf([target(0, { number: 0xffffff }), target(3), target(17), target(63)]);
  assert.deepEqual(usedSlots(table), [3, 17, 63]);
  const others = othersOf(table);
  assert.deepEqual(others.map(({ id }) => id), [0xa00003, 0xa00011, 0xa0003f]);
  near(others[0]?.lat, 34.03, 1e-5, 'its latitude');
  near(others[0]?.lon, -117.03, 1e-5, 'its longitude');
  near(others[0]?.altitudeFt, 10_000, 0.1, '3,048 metres are ten thousand feet');
  assert.deepEqual([others[0]?.onGround, others[0]?.threat], [false, null]);
});

test('where none has a number, the first slots are in use: as many as X-Plane counts, less the user\'s own', () => {
  const numberless = [1, 2, 3].map((slot) => target(slot, { number: 0 }));
  assert.deepEqual(usedSlots(tableOf(numberless)), [1, 2, 3]);
  assert.deepEqual(othersOf(tableOf(numberless)).map(({ id }) => id), [0x1000001, 0x1000002, 0x1000003], 'numbered by their slots, beyond any number an aircraft can have');
  assert.deepEqual(usedSlots(tableOf([], { count: 1 })), []);
  assert.deepEqual(usedSlots(tableOf([], { count: 0 })), []);
  assert.equal(usedSlots(tableOf([], { count: 500 })).length, 63);
  assert.deepEqual(usedSlots({ count: null, value: () => null }), []);
  assert.deepEqual(usedSlots({ count: 3, value: () => null }), [1, 2], 'an X-Plane that says nothing of numbers');
});

test('transponders: one that is off or in standby is not shown, one in mode A has no height, one on the ground is there', () => {
  const others = othersOf(tableOf([target(1, { transponder: 0 }), target(2, { transponder: 1 }), target(3, { transponder: 2 }), target(4, { transponder: 3 }), target(5, { transponder: 5 }), target(6, { transponder: 7 })]));
  assert.deepEqual(others.map(({ id, altitudeFt, onGround }) => [id & 0xff, altitudeFt === null, onGround]), [[3, true, false], [4, false, false], [5, false, true], [6, false, false]]);
  // A plugin that says nothing of transponders leaves them all at 0. They are not all switched off for that.
  assert.equal(othersOf(tableOf([target(1), target(2)])).length, 2);
  assert.deepEqual(othersOf(tableOf([target(1, { onGround: true }), target(2)])).map(({ onGround }) => onGround), [true, false]);
});

test('X-Plane\'s own judgement counts while its TCAS is at work, which the user\'s transponder says', () => {
  const targets = [-1, 0, 1, 2, 3, 4, 9].map((threat, index) => target(index + 1, { threat }));
  for (const ownTransponder of [6, 7]) assert.deepEqual(othersOf(tableOf(targets, { ownTransponder })).map(({ threat }) => threat), [null, 'other', 'proximate', 'ta', 'ra', 'ra', null], `mode ${ownTransponder}`);
  for (const ownTransponder of [0, 1, 3, 5]) assert.ok(othersOf(tableOf(targets, { ownTransponder })).every(({ threat }) => threat === null), `mode ${ownTransponder}`);
});

test('a slot without a place, or with one that cannot be, is left out', () => {
  const others = othersOf(tableOf([target(1, { lat: 0, lon: 0 }), target(2, { lat: 95 }), target(3, { lon: 200 }), target(4), target(5, { lat: 0, lon: 10 })]));
  assert.deepEqual(others.map(({ id }) => id & 0xff), [4, 5]);
  // One of the three that make a place is not known.
  const whole = tableOf([target(1)]);
  for (const missing of ['lat', 'lon', 'ele']) assert.deepEqual(othersOf({ ...whole, value: (field, slot) => (field === missing ? null : whole.value(field, slot)) }), [], `no ${missing}`);
  assert.match(describeTable(tableOf([target(4)])), /^X-Plane counts 2 aircraft; 1 slots in use by their numbers; slot 4: id=10485764 lat=34\.04.* own transponder mode 3$/);
  assert.match(describeTable(tableOf([target(1, { number: 0 })])), /1 slots in use by the count, for none has a number/);
  assert.equal(describeTable({ count: null, ownTransponder: null, value: () => null }), 'X-Plane counts no aircraft; 0 slots in use by the count, for none has a number; own transponder mode not given');
});

// ---------------------------------------------------------- reading it over UDP

/** X-Plane's end of the requests: it answers every one that is running, once a second. */
class Answering {
  readonly running = new Map<number, string>();
  /** The names that each number was ever used for. A request is ended by the name it was made with. */
  readonly names = new Map<number, Set<string>>();
  /** Every request made. */
  readonly made: Array<{ hz: number; name: string }> = [];
  elements: Record<string, number>;
  readonly poll: TargetPoll;
  now = 0;
  private steps = 0;
  /** The most requests that went out in one step. */
  most = 0;

  constructor(elements: Record<string, number>, options: { mostAtOnce?: number; againMs?: number } = {}) {
    this.elements = elements;
    this.poll = new TargetPoll({
      ask: (hz, index, name) => {
        this.made.push({ hz, name });
        assert.ok(hz === 0 || hz === 1, 'once a second is enough');
        this.names.set(index, (this.names.get(index) ?? new Set()).add(name));
        assert.equal(this.names.get(index)?.size, 1, `the number ${index} stands for ${[...(this.names.get(index) ?? [])].join(' and ')}`);
        const slot = /\[(\d+)\]$/.exec(name)?.[1];
        assert.ok(slot === undefined || (Number(slot) >= 1 && Number(slot) <= 63), `there is no ${name} beside the user's own`);
        if (hz > 0) this.running.set(index, name);
        else this.running.delete(index);
      },
      ...options,
    });
  }

  /** So many seconds, in steps of a tenth, with an answer to everything once a second. Returns the reports. */
  run(seconds: number, answer: (name: string) => boolean = () => true): OtherAircraft[][] {
    const reports: OtherAircraft[][] = [];
    for (let step = 0; step < Math.round(seconds * 10); step++) {
      this.now += 100;
      const before = this.made.length;
      const nobody = this.poll.step(this.now);
      this.most = Math.max(this.most, this.made.length - before);
      if (nobody !== null) reports.push(nobody);
      assert.deepEqual(nobody ?? [], [], 'by itself it only ever says that nobody is about');
      if (this.steps++ % 10 !== 5) continue;
      for (const [index, name] of this.running) {
        const value = this.elements[name];
        if (value !== undefined && answer(name)) assert.equal(this.poll.take(index, value, this.now), true);
      }
      const others = this.poll.arrived(this.now);
      if (others !== null) reports.push(others);
      assert.equal(this.poll.arrived(this.now), null, 'and each place is told once');
    }
    return reports;
  }

  asked(part: string): number {
    return [...this.running.values()].filter((name) => name.includes(part)).length;
  }
}

test('over UDP it is asked how many there are, then where they are in the table, then where each is; and no more than that', () => {
  const xplane = new Answering(targetElements([target(1), target(2), target(3)]));
  const reports = xplane.run(6);
  assert.deepEqual(reports.at(-1)?.map(({ id }) => id & 0xff), [1, 2, 3]);
  near(reports.at(-1)?.[2]?.lat, 34.03, 1e-5, 'the third one\'s latitude');
  // How many and the own transponder; the numbers of six slots, two beyond the four that are counted; five values of each of three.
  assert.deepEqual([xplane.running.size, xplane.asked('modeS_id'), xplane.asked('position/lat'), xplane.asked('threat')], [2 + 6 + 15, 6, 3, 0]);
  assert.equal(xplane.poll.requests, 23);
  // Nobody is known of until their slots are; from then on they are told of with every answer.
  assert.deepEqual(reports.map(({ length }) => length), [0, 0, 3, 3, 3, 3]);
});

test('an empty sky is reported as one, for two requests', () => {
  const xplane = new Answering(targetElements([]));
  const reports = xplane.run(5);
  assert.deepEqual(reports.at(-1), []);
  assert.ok(xplane.running.size <= 2 + 3, 'one is counted, the user\'s own; three slots are looked at');
  const none = new Answering(targetElements([], { count: 0 }));
  none.run(5);
  assert.equal(none.running.size, 2);
});

test('an X-Plane that does not answer is never said to have an empty sky', () => {
  const xplane = new Answering({});
  assert.deepEqual(xplane.run(20), []);
  assert.equal(xplane.running.size, 2, 'and is asked for nothing more than how many there are, and the transponder');
});

test('used slots that do not follow one another are found, and the search ends when they are', () => {
  const xplane = new Answering(targetElements([target(2), target(40), target(63)]));
  const reports = xplane.run(14);
  assert.deepEqual(reports.at(-1)?.map(({ id }) => id & 0xff), [2, 40, 63]);
  assert.equal(xplane.asked('modeS_id'), 63, 'up to the last that is in use');
  // One that is not so far off is found without looking at all of them: five slots, and eight more at a time.
  const nearer = new Answering(targetElements([target(2), target(19)]));
  let most = 0;
  for (let second = 0; second < 10; second++) {
    nearer.run(1);
    most = Math.max(most, nearer.asked('modeS_id'));
  }
  assert.deepEqual([most, nearer.asked('modeS_id'), nearer.asked('position/lat')], [21, 19, 2]);
  // They move to the first slots: no more than those are watched.
  for (const name of Object.keys(xplane.elements)) delete xplane.elements[name];
  Object.assign(xplane.elements, targetElements([target(1), target(2), target(3)]));
  assert.deepEqual(xplane.run(8).at(-1)?.map(({ id }) => id & 0xff), [1, 2, 3]);
  assert.equal(xplane.asked('modeS_id'), 6);
});

test('aircraft without numbers are found by their count, once all slots have been looked at', () => {
  const xplane = new Answering(targetElements([1, 2].map((slot) => target(slot, { number: 0 }))));
  const reports = xplane.run(20);
  assert.deepEqual(reports.at(-1)?.map(({ id }) => id), [0x1000001, 0x1000002]);
  assert.deepEqual([xplane.asked('modeS_id'), xplane.asked('position/lat')], [5, 2], 'and then only the first slots are asked for a number, and two for a place');
  const before = xplane.made.length;
  for (let second = 0; second < 12; second++) {
    xplane.run(1);
    assert.equal(xplane.asked('modeS_id'), 5, 'the search does not begin again');
  }
  assert.ok(xplane.made.length - before <= 2 * xplane.running.size, 'what runs is asked for again now and then, and nothing else');
  // After half a minute all slots are looked at again. Until it is known better the two go on being told of, and the search ends as it did.
  let asked = 0;
  for (let second = 0; second < 40; second++) {
    assert.deepEqual(xplane.run(1).at(-1)?.map(({ id }) => id), [0x1000001, 0x1000002]);
    asked = Math.max(asked, xplane.asked('modeS_id'));
  }
  assert.deepEqual([asked, xplane.asked('modeS_id')], [63, 5]);
  // A plugin takes the table over, and gives them numbers.
  Object.assign(xplane.elements, targetElements([target(1), target(2)]));
  assert.deepEqual(xplane.run(4).at(-1)?.map(({ id }) => id & 0xffffff), [0xa00001, 0xa00002]);
});

test('Found by review: numbered aircraft far down the table are found also after a time without numbers', () => {
  // As many as before, and one more than before: the second is noticed at once, the first when it is time to look again.
  for (const [slots, within] of [[[25, 52], 45], [[25, 52, 60], 14]] as const) {
    const xplane = new Answering(targetElements([1, 2].map((slot) => target(slot, { number: 0 }))));
    assert.equal(xplane.run(20).at(-1)?.length, 2);
    for (const name of Object.keys(xplane.elements)) delete xplane.elements[name];
    Object.assign(xplane.elements, targetElements(slots.map((slot) => target(slot))));
    assert.deepEqual(xplane.run(within).at(-1)?.map(({ id }) => id & 0xff), slots, `within ${within} seconds`);
  }
});

test('a full table: the first two dozen are followed, a few requests go out at a time, and what is not wanted any more is ended', () => {
  const full = Array.from({ length: 63 }, (_, index) => target(index + 1));
  const xplane = new Answering(targetElements(full, { ownTransponder: 7 }), { mostAtOnce: 16 });
  const reports = xplane.run(15);
  assert.equal(reports.at(-1)?.length, 24);
  assert.deepEqual([xplane.asked('modeS_id'), xplane.asked('position/lat'), xplane.asked('threat')], [63, 24, 24], 'with X-Plane\'s own TCAS at work its judgement is asked for as well');
  // Two are left. The requests for the others are ended by name, a few at a time as well.
  const running = xplane.running.size;
  xplane.elements = targetElements([target(1), target(2)], { ownTransponder: 3 });
  assert.equal(xplane.run(8).at(-1)?.length, 2);
  assert.deepEqual([xplane.asked('modeS_id'), xplane.asked('position/lat'), xplane.asked('threat')], [5, 2, 0]);
  assert.ok(running > 200 && xplane.running.size < 20, `${running} requests before, ${xplane.running.size} after`);
  assert.equal(xplane.most, 16, 'never more than so many in one step, those that end one among them');
  // When the link is let go of it is said what has to be ended: all of it.
  const endings = xplane.poll.stop();
  assert.deepEqual(new Map(endings.map(({ index, name }) => [index, name])), xplane.running);
  assert.deepEqual([xplane.poll.requests, xplane.poll.stop()], [0, []]);
});

test('a request that was lost is made again, an aircraft whose place is not known is not placed, and an old word is no word', () => {
  const xplane = new Answering(targetElements([target(1), target(2)]));
  const [lat2, mode2] = ['sim/cockpit2/tcas/targets/position/lat[2]', 'sim/cockpit2/tcas/targets/ssr_mode[2]'];
  // The latitude of the second one is not answered for, and neither is its transponder.
  const partly = xplane.run(8, (name) => name !== lat2 && name !== mode2);
  assert.deepEqual(partly.at(-1)?.map(({ id }) => id & 0xff), [1]);
  const times = (name: string): number => xplane.made.filter((each) => each.name === name).length;
  assert.deepEqual([times(lat2), times(mode2)], [2, 1], 'what an aircraft cannot be placed without is asked for again after three seconds, what it can be done without after ten');
  const asked = xplane.made.length;
  assert.equal(xplane.run(4).at(-1)?.length, 2);
  assert.ok(xplane.made.length > asked, 'the requests go out again every ten seconds');
  // X-Plane says nothing any more: nobody is told of, and that is not an empty sky.
  assert.deepEqual(xplane.run(20, () => false), []);
  assert.equal(xplane.poll.table.count, null, 'after five seconds not even how many there are is known');
  assert.deepEqual([xplane.poll.take(7, 1, 0), xplane.poll.take(2_000_000, 1, 0), xplane.poll.take(1_000_001, 1, 0), xplane.poll.take(1_000_199, 1, 0)], [false, false, true, true], 'numbers that are not these, and that are');
});

test('Found by review: after a silence X-Plane may still serve every request, and each is made again or ended', () => {
  const full = Array.from({ length: 30 }, (_, index) => target(index + 1));
  const xplane = new Answering(targetElements(full));
  assert.equal(xplane.run(15).at(-1)?.length, 24);
  const before = xplane.running.size;
  // It loads scenery, and has forgotten nothing. When it is back nobody is about.
  xplane.poll.lost();
  assert.deepEqual([xplane.poll.requests, xplane.poll.table.count, xplane.poll.anyArrived], [before, null, false]);
  xplane.elements = targetElements([]);
  assert.deepEqual(xplane.run(6).at(-1), []);
  assert.deepEqual([xplane.running.size, xplane.poll.requests], [2 + 3, 5], 'what nobody wants any more has been ended');
  assert.equal(xplane.most, 16);
  // It is let go of in the middle of such a silence.
  xplane.elements = targetElements(full);
  xplane.run(15);
  xplane.poll.lost();
  assert.equal(xplane.poll.stop().length, xplane.running.size);
});

test('an aircraft is told of when all three parts of its place have come anew, and another one in its slot with a place of its own', () => {
  const xplane = new Answering(targetElements([target(1)]));
  assert.deepEqual(xplane.run(6).map(({ length }) => length), [0, 0, 1, 1, 1, 1], 'while there is one, it is never said that nobody is about');
  const { poll, running } = xplane;
  const number = (part: string): number => [...running].find(([, name]) => name === `sim/cockpit2/tcas/targets/${part}[1]`)?.[0] ?? -1;
  const [id, lat, lon, ele] = [number('modeS_id'), number('position/lat'), number('position/lon'), number('position/ele')];
  let { now } = xplane;
  const take = (index: number, value: number): OtherAircraft[] | null => {
    now += 200;
    poll.take(index, value, now);
    return poll.arrived(now);
  };
  assert.deepEqual([take(lat, 35), take(lon, -118), take(lat, 35.1)], [null, null, null]);
  assert.deepEqual(take(ele, 1000)?.map((other) => [other.id & 0xffffff, other.lat, other.lon, Math.round(other.altitudeFt ?? 0)]), [[0xa00001, 35.1, -118, 3281]]);
  // Two parts have come; then the slot has another aircraft: all three are waited for again.
  assert.deepEqual([take(lat, 36), take(lon, -119), take(id, 0xbbbbbb), take(ele, 2000), take(lat, 10)], [null, null, null, null, null]);
  assert.deepEqual(take(lon, 20)?.map((other) => [other.id, other.lat, other.lon]), [[0xbbbbbb, 10, 20]]);
  assert.deepEqual([take(id, 0xbbbbbb), take(lat, 11), take(lon, 21), take(ele, 2000)?.length], [null, null, null, 1], 'the same number again changes nothing');
  // An X-Plane that sends more often than it was asked to is listened to twice a second.
  const told: number[] = [];
  for (let step = 0; step < 60; step++) {
    now += 50;
    for (const [index, value] of [[lat, 12], [lon, 22], [ele, 2000]] as const) poll.take(index, value, now);
    if (poll.arrived(now) !== null) told.push(now);
  }
  assert.equal(told.length, 6);
  assert.ok(told.every((each, index) => index === 0 || each - (told[index - 1] ?? 0) === 500), told.join(' '));
});

// ------------------------------------------------- the rhythm of what X-Plane sends

/** Numbers that look like chance and are the same every time. */
function chance(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0;
    return ((state ^ (state >>> 12)) >>> 0) / 2 ** 32;
  };
}

interface Rhythm {
  /** X-Plane sends a value every so many milliseconds, each at a moment of its own. */
  every: number;
  /** The link's own timer. */
  step: number;
  seconds: number;
  seed: number;
  /** The simulator is paused from the one second to the other. */
  paused?: readonly [number, number];
  /** The time of day is set at this second, by so many. */
  set?: readonly [number, number];
  /** It is held where it was from this second on. */
  heldFrom?: number;
  /** One in so many packets is lost. */
  loses?: number;
  /** How many times as fast as the clock in the room X-Plane says that it runs, and how fast it really does: a slow computer does not keep up. */
  pace?: readonly [number, number];
  /** The first aircraft does not fly along: it comes from twenty miles ahead, straight on. */
  headOn?: boolean;
}

/**
 * A flight in an X-Plane that sends each value in a rhythm of its own, through all that stands between its packets and the
 * map display. The user flies north at 450 knots at flight level 350; another aircraft flies the same way four miles ahead,
 * and one that has just gone by, four miles to the east, flies the other way. Nothing closes in, ever, unless the first one is
 * told to. Returns what each was said to be, and when for the first time; how often the first one was seen from the tenth
 * second on, and how far off its place was at the worst.
 */
function fly({ every, step, seconds, seed, paused, set, heldFrom, loses, pace: [says, does] = [1, 1], headOn = false }: Rhythm): { threats: Map<string, number>; worstNm: number; seen: number } {
  const next = chance(seed);
  const values = new XPlaneValues();
  const around = new Surroundings();
  const requests = new Map<number, string>();
  const poll = new TargetPoll({ ask: (hz, index, name) => (hz > 0 ? requests.set(index, name) : requests.delete(index)) });
  const isPaused = (ms: number): boolean => paused !== undefined && ms >= paused[0] * 1000 && ms < paused[1] * 1000;
  let flown = 0;
  const speed = 450 / 3600 / 60; // degrees a second
  const lat = (): number => (flown / 1000) * speed;
  const elements = (): Record<string, number> => {
    const [ahead, across] = [target(1, { lat: headOn ? 10 + 20 / 60 - lat() : 10 + lat() + 4 / 60, lon: 20, metres: 10_668 }), target(2, { lat: 10 - lat() - 1 / 60, lon: 20 + 4 / 60 / Math.cos((10 * Math.PI) / 180), metres: 10_668 })];
    return targetElements([ahead, across]);
  };
  const clock = (ms: number): number => 40_000 + (heldFrom !== undefined && ms >= heldFrom * 1000 ? heldFrom * 1000 * does : flown) / 1000 + (set !== undefined && ms >= set[0] * 1000 ? set[1] : 0);
  const due = new Map<string, number>();
  /** Whether it is time for this one to be sent again. */
  const sends = (name: string, ms: number, period: number): boolean => {
    const at = due.get(name) ?? ms + next() * period;
    due.set(name, ms >= at ? at + period : at);
    return ms >= at && !(loses !== undefined && next() < 1 / loses);
  };
  around.setLive(true, 0);
  const threats = new Map<string, number>();
  let [worstNm, seen] = [0, 0];
  for (let ms = 0; ms < seconds * 1000; ms++) {
    if (!isPaused(ms)) flown += does;
    if (sends('zulu', ms, every)) values.set('zuluSeconds', clock(ms), ms);
    if (sends('paused', ms, every / 2)) values.set('paused', isPaused(ms) ? 1 : 0, ms);
    if (sends('speed', ms, every)) values.set('simSpeed', says, ms);
    if (sends('magnetic', ms, every / 2)) values.set('magHeading', 0, ms);
    if (ms % 50 === 0) {
      values.set('trueHeading', 0, ms);
      const sample = values.ownship({ lat: 10 + lat(), lon: 20, altitudeFt: 35_000, heightFt: 34_000, headingTrue: 0, trackTrue: 0, groundSpeedKt: 450, verticalSpeedFpm: 0, bankDeg: 0, pitchDeg: 0 }, ms, new Date(0));
      if (sample !== null) around.ownship(sample, ms);
      for (const { threat, distanceNm: distance, bearingRelative } of around.traffic.read().targets) {
        if (!threats.has(threat)) threats.set(threat, ms / 1000);
        // The one ahead; and not before there has been time to find out how it flies.
        if (ms < 10_000 || bearingRelative === null || (bearingRelative > 1 && bearingRelative < 359)) continue;
        seen += 1;
        worstNm = Math.max(worstNm, Math.abs(distance - 4));
      }
    }
    if (ms % step === 0) {
      const nobody = poll.step(ms);
      if (nobody !== null) around.others(nobody, ms);
    }
    let table: Record<string, number> | null = null;
    for (const [index, name] of requests) if (sends(name, ms, every)) poll.take(index, (table ??= elements())[name] ?? 0, ms);
    const others = poll.arrived(ms);
    if (others !== null) around.others(others, ms);
  }
  return { threats, worstNm, seen };
}

test('Found by review: an aircraft that flies along in front is no threat, in whatever rhythm X-Plane sends its values', () => {
  for (const every of [800, 933, 983, 1000, 1017, 1033, 1100, 1500]) {
    for (const step of [100, 101]) {
      const { threats, worstNm, seen } = fly({ every, step, seconds: 90, seed: every + step });
      assert.ok(seen > 1000, `every ${every} ms: it is seen ${seen} times`);
      assert.deepEqual([threats.has('ta'), threats.has('ra')], [false, false], `every ${every} ms, a step of ${step}: ${[...threats].join(' ')}`);
      // The three parts of a place come at three moments, so it can be as old as the time from one word of X-Plane to the next. A mile takes eight seconds.
      assert.ok(worstNm < every / 8000 + 0.02, `every ${every} ms: ${worstNm.toFixed(3)} miles off`);
    }
  }
});

test('Found by review: nor when packets are lost, when the simulator is paused at any moment or does not keep up, or when its clock is set or held', () => {
  const cases: Array<[string, Partial<Rhythm>]> = [
    ['one packet in ten is lost', { loses: 10 }], ['the clock is set six hours on', { set: [30, 21_600] }], ['the clock is set an hour back', { set: [30, -3600] }], ['the time of day is held', { heldFrom: 25 }],
    ['a computer that is too slow', { pace: [1, 0.7] }], ['one that is far too slow', { pace: [1, 0.4] }], ['four times as fast', { pace: [4, 4] }], ['four times as fast on a slow computer', { pace: [4, 2.5] }],
  ];
  for (let pause = 0; pause < 20; pause++) cases.push([`a pause at ${20 + pause * 0.05} s`, { paused: [20 + pause * 0.05, 30 + pause * 0.13] }]);
  cases.forEach(([what, rhythm], seed) => {
    const { threats, worstNm, seen } = fly({ every: 1017, step: 101, seconds: 60, seed: seed + 1, ...rhythm });
    assert.ok(seen > 500, `${what}: it is seen ${seen} times`);
    assert.deepEqual([threats.has('ta'), threats.has('ra')], [false, false], `${what}: ${[...threats].join(' ')}`);
    assert.ok(worstNm < 0.5 * (rhythm.pace?.[0] ?? 1), `${what}: ${worstNm.toFixed(2)} miles off`);
  });
});

test('and one that comes head on is warned of when it is time, in whatever rhythm', () => {
  // They close at a quarter of a mile a second from twenty miles. The yellow is due 48 seconds before they meet, reckoned as TCAS does
  // (at 12.14 miles, after 31.4 seconds), and the red 35 seconds before (at 8.89 miles, after 44.4).
  const cases: Array<Partial<Rhythm>> = [{}, { every: 800 }, { every: 933 }, { every: 1033 }, { every: 1500 }, { loses: 10 }, { set: [20, 21_600] }, { heldFrom: 10 }, { every: 1100, step: 100 }];
  cases.forEach((rhythm, seed) => {
    const { threats } = fly({ every: 1000, step: 101, seconds: 60, seed: seed + 1, headOn: true, ...rhythm });
    const [yellow, red] = [threats.get('ta') ?? 0, threats.get('ra') ?? 0];
    // Its place is as old as X-Plane's words are apart, at the most, and it is taken to be that much farther off.
    near(yellow, 31.4, 1.5, `yellow, ${JSON.stringify(rhythm)}`);
    near(red, 44.4, 1.5, `red, ${JSON.stringify(rhythm)}`);
  });
});

// ----------------------------------------------------------------- the rain

test('the request for radar data is the letters, a zero, the number as text and a zero; for none it ends', () => {
  assert.deepEqual([...radrRequest(50)], [0x52, 0x41, 0x44, 0x52, 0, 0x35, 0x30, 0]);
  assert.deepEqual([...radrRequest(0)], [0x52, 0x41, 0x44, 0x52, 0, 0x30, 0]);
});

test('a packet of radar data is read place by place, and what cannot be is left out', () => {
  const places = [{ lat: 34.5, lon: -117.25, rain: 0.5 }, { lat: 35, lon: -117, rain: 0 }];
  assert.deepEqual(parseRadr(radrPacket(places)), [{ lat: 34.5, lon: -117.25, ratio: 0.5 }, { lat: 35, lon: -117, ratio: 0 }]);
  assert.deepEqual(parseRadr(radrPacket(places, 0x2c)), parseRadr(radrPacket(places)), 'whatever the fifth byte is');
  assert.deepEqual(parseRadr(radrPacket([{ lat: 91, lon: 0, rain: 1 }, { lat: 0, lon: 0, rain: 1 }, { lat: 1, lon: 181, rain: 1 }, { lat: 1, lon: 1, rain: Number.NaN }, { lat: 2, lon: 2, rain: 7 }, { lat: 3, lon: 3, rain: -1 }])), [{ lat: 2, lon: 2, ratio: 1 }, { lat: 3, lon: 3, ratio: 0 }]);
  assert.deepEqual(parseRadr(radrPacket([{ lat: Number.NaN, lon: 1, rain: 1 }, { lat: 1, lon: Number.NaN, rain: 1 }, { lat: 0, lon: 5, rain: 1 }, { lat: 5, lon: 0, rain: 1 }])), [{ lat: 0, lon: 5, ratio: 1 }, { lat: 5, lon: 0, ratio: 1 }], 'on the equator and at Greenwich it rains too');
  for (const wrong of [Buffer.from('RADR\0'), Buffer.concat([Buffer.from('RREF,'), Buffer.alloc(24)]), radrPacket(places).subarray(0, 40), Buffer.concat([Buffer.from('RADR\0'), Buffer.alloc(130)]), Buffer.concat([Buffer.from('RADR\0'), Buffer.alloc(24 * 90)])]) {
    assert.equal(parseRadr(wrong), null, `${wrong.length} bytes`);
  }
});

test('the radar data is asked for once, again only when none comes, and what came is noted once for the log', () => {
  const sent: string[] = [];
  const lines: string[] = [];
  const radar = new XPlaneRadar({ send: (packet) => sent.push(packet.toString('latin1')), log: (line) => lines.push(line), askAgainMs: 1000, describeAfterMs: 5000 });
  radar.step(0);
  radar.step(900);
  assert.deepEqual(sent, ['RADR\x0050\0']);
  radar.step(1000);
  assert.equal(sent.length, 2, 'nobody answered');
  for (let now = 1100; now < 13_000; now += 100) {
    radar.take(radrPacket([{ lat: 34, lon: -117, rain: 0 }, { lat: 34, lon: -116.5, rain: 0.35 }]), now);
    radar.step(now);
  }
  assert.equal(sent.length, 2, 'while it comes nothing is asked again');
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? '', /^the rain as it came in the first minute: 51 packets, 102 places, from 34\.00 to 34\.00 north and from -117\.00 to -116\.50 east; .* in each tenth of the ratio: 51 0 0 0 51 0 0 0 0 0 0$/);
  assert.equal(radar.take(Buffer.from('RREF,1234567890'), 13_000), null);
  assert.deepEqual([radar.stop(), radar.stop()], [true, false], 'X-Plane has to be told to stop, once');
  radar.step(13_100);
  assert.equal(sent.length, 3);
  radar.lost();
  radar.step(13_200);
  assert.equal(sent.length, 4, 'after a silence it is asked for again at once');
  radar.lost();
  assert.equal(radar.stop(), true, 'and an X-Plane that was only busy may still be sending');
});

// ---------------------------------------------------------- through the links

/** What a link tells of the others and of the rain. */
function listen(link: XPlaneUdpLink | XPlaneWebLink): { reports: OtherAircraft[][]; rain: RainPoint[] } {
  const reports: OtherAircraft[][] = [];
  const rain: RainPoint[] = [];
  link.onTraffic((others) => reports.push([...others]));
  link.onRain((points) => rain.push(...points));
  return { reports, rain };
}

const QUICK = { rateHz: 50, staleAfterMs: 300, askEveryMs: 60, resubscribeMs: 200, surroundingsStepMs: 10, trafficEveryMs: 40, trafficAgainMs: 200, radarAgainMs: 200 };

test('over UDP: the other aircraft and the rain come beside the user\'s own aircraft, and are ended with the link', async () => {
  const xplane = new FakeXPlane();
  Object.assign(xplane.datarefs, targetElements([target(1), target(2, { metres: 3657.6 })]));
  xplane.rain = { at: (lat) => (lat > 34.5 ? 0.7 : 0), south: 34, north: 35, west: -118, east: -117 };
  await xplane.start();
  const link = new XPlaneUdpLink({ host: '127.0.0.1', port: xplane.port, ...QUICK });
  const heard = listen(link);
  let samples = 0;
  link.onOwnship(() => (samples += 1));
  try {
    assert.deepEqual([link.capabilities.traffic, link.capabilities.rain], [true, true]);
    await link.connect();
    await until(() => (heard.reports.at(-1)?.length ?? 0) === 2, 'both aircraft');
    assert.deepEqual(heard.reports.at(-1)?.map(({ id, altitudeFt }) => [id & 0xff, Math.round(altitudeFt ?? 0)]), [[1, 10_000], [2, 12_000]]);
    await until(() => heard.rain.length >= 3721, 'the whole square degree');
    assert.ok(heard.rain.some(({ ratio }) => ratio > 0.69) && heard.rain.some(({ ratio }) => ratio === 0));
    assert.equal(xplane.radarPoints, 50);
    const own = Object.values(XPLANE_VALUES).map(({ name }) => name);
    assert.ok(own.every((name) => xplane.subscribed.some((each) => each.name === name)), 'the user\'s own aircraft is still asked for');
    assert.ok(samples > 10);
    // One flies away: it is gone from the next report.
    Object.assign(xplane.datarefs, targetElements([target(1)]));
    await until(() => heard.reports.at(-1)?.length === 1, 'one to be left');
  } finally {
    await link.disconnect();
    await until(() => xplane.subscribed.length === 0 && xplane.radarPoints === 0, 'every request to be ended');
    await xplane.stop();
  }
});

test('over UDP: an X-Plane that restarts has forgotten it all, and is asked again', async () => {
  const xplane = new FakeXPlane();
  Object.assign(xplane.datarefs, targetElements([target(1)]));
  xplane.rain = { at: () => 0.5, south: 34, north: 34.5, west: -118, east: -117.5 };
  await xplane.start();
  const link = new XPlaneUdpLink({ host: '127.0.0.1', port: xplane.port, ...QUICK });
  const heard = listen(link);
  try {
    await link.connect();
    await until(() => heard.reports.at(-1)?.length === 1 && heard.rain.length > 0, 'the other aircraft and rain');
    xplane.quit();
    await until(() => link.status.state === 'stale', 'the loss');
    const [reports, rain] = [heard.reports.length, heard.rain.length];
    await pause(80);
    assert.deepEqual([heard.reports.length, heard.rain.length], [reports, rain], 'a link that is not live says nothing of others');
    xplane.restart();
    await until(() => link.status.state === 'live' && heard.reports.length > reports + 2 && heard.reports.at(-1)?.length === 1 && heard.rain.length > rain, 'all of it again', 4000);
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('Found by review: over UDP: an X-Plane that was only busy still has every request, and each is ended when nobody wants it', async () => {
  const xplane = new FakeXPlane();
  const many = Array.from({ length: 30 }, (_, index) => target(index + 1));
  Object.assign(xplane.datarefs, targetElements(many));
  xplane.rain = { at: () => 0.5, south: 34, north: 34.5, west: -118, east: -117.5 };
  await xplane.start();
  const link = new XPlaneUdpLink({ host: '127.0.0.1', port: xplane.port, ...QUICK });
  const heard = listen(link);
  const ofOthers = (): number => xplane.subscribed.filter(({ name }) => name.includes('tcas/targets')).length;
  try {
    await link.connect();
    await until(() => heard.reports.at(-1)?.length === 24, 'two dozen others');
    const before = ofOthers();
    // It loads scenery for longer than the link waits. When it is back nobody is about.
    xplane.stall(true);
    await until(() => link.status.state === 'stale', 'the silence');
    Object.assign(xplane.datarefs, targetElements([]));
    assert.equal(ofOthers(), before, 'while nothing is heard of it, it is not told to end anything');
    xplane.stall(false);
    await until(() => link.status.state === 'live' && heard.reports.at(-1)?.length === 0, 'an empty sky');
    await until(() => ofOthers() <= 3, `the requests for others to be ended: ${ofOthers()} of ${before}`);
    // It is busy again, and in the middle of that the link is switched off.
    Object.assign(xplane.datarefs, targetElements(many));
    await until(() => heard.reports.at(-1)?.length === 24, 'two dozen others again');
    xplane.stall(true);
    await until(() => link.status.state === 'stale', 'the second silence');
    await link.disconnect();
    await until(() => xplane.subscribed.length === 0 && xplane.radarPoints === 0 && xplane.positionRequested === 0, 'every request to be ended');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('Found by review: over UDP: with the link the user\'s own requests are ended first, and the others in groups that X-Plane has time to read', async () => {
  const xplane = new FakeXPlane();
  Object.assign(xplane.datarefs, targetElements(Array.from({ length: 63 }, (_, index) => target(index + 1)), { ownTransponder: 7 }));
  xplane.rain = { at: () => 0.5, south: 34, north: 34.5, west: -118, east: -117.5 };
  await xplane.start();
  const link = new XPlaneUdpLink({ host: '127.0.0.1', port: xplane.port, ...QUICK });
  const heard = listen(link);
  try {
    await link.connect();
    await until(() => heard.reports.at(-1)?.length === 24 && xplane.subscribed.length > 200, 'a full table');
    const running = xplane.subscribed.length;
    const from = xplane.requests.length;
    await link.disconnect();
    await until(() => xplane.subscribed.length === 0, 'every request to be ended');
    const ends = xplane.requests.slice(from).filter(({ tag, text, hz }) => hz === 0 || ((tag === 'RPOS' || tag === 'RADR') && text === '0'));
    const times = xplane.requests.slice(from).flatMap((request, index) => (ends.includes(request) ? [xplane.times[from + index] ?? 0] : []));
    assert.ok(ends.length >= running, `${ends.length} endings for ${running} requests`);
    const first = ends.findIndex(({ name }) => name?.includes('tcas') === true);
    const own = new Set(Object.values(XPLANE_VALUES).map(({ name }) => name));
    assert.equal(ends[0]?.tag, 'RPOS', 'the position before everything else');
    assert.ok(ends.slice(first).every(({ tag, name }) => tag === 'RREF' && (name?.includes('tcas') === true || name?.includes('transponder_mode') === true)), 'and the others after everything that is the user\'s own');
    assert.ok([...own].every((name) => ends.slice(0, first).some((each) => each.name === name)));
    // Sixty kilobytes are a hundred and fifty of these. No thirtieth of a second brings more than two groups.
    let most = 0;
    for (let at = 0; at < times.length; at++) most = Math.max(most, times.filter((time) => time >= (times[at] ?? 0) && time < (times[at] ?? 0) + 33).length);
    assert.ok(most <= 80, `${most} endings within a thirtieth of a second`);
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

test('over UDP: an aircraft is told of at the moment its own place has come, those that come together in one report', async () => {
  const xplane = new FakeXPlane();
  Object.assign(xplane.datarefs, targetElements([target(1), target(2), target(3)]));
  await xplane.start(10);
  const link = new XPlaneUdpLink({ host: '127.0.0.1', port: xplane.port, ...QUICK });
  const heard = listen(link);
  try {
    await link.connect();
    await until(() => heard.reports.at(-1)?.length === 3, 'all three');
    // X-Plane goes on with the longitude of the second one no more: the others are told of as before, and nothing is said of it.
    const longitude = 'sim/cockpit2/tcas/targets/position/lon[2]';
    delete xplane.datarefs[longitude];
    await until(() => heard.reports.at(-1)?.length === 2, 'the report of the other two');
    assert.deepEqual(heard.reports.at(-1)?.map(({ id }) => id & 0xff), [1, 3]);
    xplane.datarefs[longitude] = -117.02;
    await until(() => heard.reports.at(-1)?.length === 3, 'the report of all three');
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
  const last = heard.reports.length;
  await pause(60);
  assert.equal(heard.reports.length, last, 'and nothing more after the link is off');
});

test('over UDP: from an X-Plane that sends each value at a moment of its own, no place is told twice', async () => {
  const xplane = new FakeXPlane();
  // Everything that is asked for once a second comes every hundred milliseconds here, counted from when it was asked for. They fly north all the while.
  xplane.rhythm = 0.1;
  const began = performance.now();
  xplane.beforeSend = () => {
    Object.assign(xplane.datarefs, targetElements([1, 2, 3].map((slot) => target(slot, { lat: 30 + slot + (performance.now() - began) / 1e5 }))));
  };
  await xplane.start(5);
  // A request that is made again begins the wait for its answer anew: they are made again less often than answers come.
  const link = new XPlaneUdpLink({ host: '127.0.0.1', port: xplane.port, ...QUICK, askEveryMs: 300, resubscribeMs: 5000, trafficEveryMs: 100, trafficAgainMs: 5000 });
  const places = new Map<number, number[]>();
  link.onTraffic((others) => {
    for (const { id, lat } of others) places.set(id, [...(places.get(id) ?? []), lat]);
  });
  try {
    await link.connect();
    await until(() => places.size === 3 && [...places.values()].every((each) => each.length >= 8), 'eight reports of each of the three', 8000);
    for (const [id, each] of places) assert.ok(each.every((lat, index) => index === 0 || lat > (each[index - 1] ?? 90)), `${id & 0xff}: ${each.map((lat) => lat.toFixed(5)).join(' ')}`);
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

/** How many timers are running in this program. */
const timers = (): number => process.getActiveResourcesInfo().filter((what) => what === 'Timeout').length;

test('Found by review: over UDP: a link that is switched off by whoever hears that it is starting leaves nothing running', async () => {
  const known: FoundXPlane = { address: '127.0.0.1', port: 9, version: 120_405, computer: 'SIM-PC', seenAt: 0 };
  // The link of the test before is still letting go of what it had.
  await pause(STOPPED_WITHIN_MS);
  const before = timers();
  const nothingLeft = (how: string): Promise<void> => until(() => timers() <= before, `every timer to be gone (${how})`, 1500);
  for (const how of ['an address', 'an announcement', 'an announcement that comes at once'] as const) {
    let listening = 0;
    const beacons: BeaconSource = {
      onBeacon: (listener) => {
        listening += 1;
        if (how === 'an announcement that comes at once') listener(known);
        return () => (listening -= 1);
      },
    };
    const link = new XPlaneUdpLink({ ...(how === 'an address' ? { host: '127.0.0.1', port: 9 } : { beacons }), ...QUICK });
    let heard = 0;
    link.onStatus(({ state, detail }) => {
      if (state !== 'connecting' || (how === 'an announcement that comes at once' && !detail.startsWith('asking'))) return;
      heard += 1;
      void link.disconnect();
    });
    await link.connect();
    await nothingLeft(how);
    assert.deepEqual([heard, link.status.state, listening], [1, 'disconnected', 0], how);
  }
  // Off and on again in the same breath: one link's worth of timers, and they go with it.
  let again = true;
  const other = new XPlaneUdpLink({ host: '127.0.0.1', port: 9, ...QUICK });
  other.onStatus(({ state }) => {
    if (state !== 'connecting' || !again) return;
    again = false;
    void other.disconnect();
    void other.connect();
  });
  await other.connect();
  await pause(50);
  assert.equal(other.status.state, 'connecting');
  await other.disconnect();
  await nothingLeft('off and on again');
});

test('over UDP: what X-Plane has of other aircraft is written to the log once', async () => {
  const xplane = new FakeXPlane();
  Object.assign(xplane.datarefs, targetElements([target(1)]));
  await xplane.start();
  const lines: string[] = [];
  const link = new XPlaneUdpLink({ host: '127.0.0.1', port: xplane.port, ...QUICK, describeAfterMs: 400, log: (line) => lines.push(line) });
  try {
    await link.connect();
    await until(() => lines.some((line) => line.includes('other aircraft: X-Plane counts 2 aircraft; 1 slots in use by their numbers')), 'the line in the log');
    await pause(150);
    assert.equal(lines.filter((line) => line.includes('other aircraft:')).length, 1);
  } finally {
    await link.disconnect();
    await xplane.stop();
  }
});

/** A port of X-Plane's for its radar data beside its Web API, and a link that uses both. */
async function webWithRadar(datarefs: Record<string, number | number[]>, options: Partial<ConstructorParameters<typeof XPlaneWebLink>[0]> = {}): Promise<{ web: FakeXPlaneWeb; udp: FakeXPlane; link: XPlaneWebLink; lines: string[]; end(): Promise<void> }> {
  const web = new FakeXPlaneWeb();
  Object.assign(web.datarefs, datarefs);
  await web.start();
  const udp = new FakeXPlane();
  await udp.start();
  const lines: string[] = [];
  const link = new XPlaneWebLink({ port: web.port, retryMs: 60, staleAfterMs: 300, requestTimeoutMs: 500, lookAgainMs: 80, trafficEveryMs: 40, radarPort: udp.port, log: (line) => lines.push(line), ...options });
  return {
    web, udp, link, lines,
    end: async () => {
      await link.disconnect();
      await web.stop();
      await udp.stop();
    },
  };
}

test('through the Web API: whole arrays on a subscription of their own, and the rain over a port beside it', async () => {
  const { web, udp, link, end } = await webWithRadar(targetArrays([target(1), target(9, { transponder: 3 }), target(12, { transponder: 2 })]));
  udp.rain = { at: () => 0.5, south: 34, north: 34.5, west: -118, east: -117.5 };
  const heard = listen(link);
  try {
    assert.deepEqual([link.capabilities.traffic, link.capabilities.rain], [true, true]);
    await link.connect();
    await until(() => heard.reports.length > 0, 'the others');
    assert.deepEqual(heard.reports.at(-1)?.map(({ id, altitudeFt }) => [id & 0xff, altitudeFt === null]), [[9, false], [12, true]], 'the first one\'s transponder is off');
    await until(() => heard.rain.length > 100, 'the rain');
    const subscriptions = web.messages.filter((message) => (message as { type?: string }).type === 'dataref_subscribe_values');
    assert.equal(subscriptions.length, 2);
    // They come once a second, or here every forty milliseconds, and not with every update.
    const before = heard.reports.length;
    const began = performance.now();
    await pause(200);
    const most = (performance.now() - began) / 40 + 2;
    assert.ok(heard.reports.length - before <= most, `${heard.reports.length - before} reports, at most ${most.toFixed(1)}`);
    await link.disconnect();
    await until(() => udp.radarPoints === 0, 'the radar data to be ended');
  } finally {
    await end();
  }
});

test('Found by review: through the Web API: the others are told of with an update that has their places in it, and no place twice', async () => {
  const { web, link, end } = await webWithRadar(targetArrays([target(1)]), { radarPort: null, trafficEveryMs: 100 });
  const LAT = 'sim/cockpit2/tcas/targets/position/lat';
  // It flies on every hundred and twenty milliseconds, while the user's own aircraft moves with every update.
  let [moved, step] = [performance.now(), 0];
  web.beforeTick = () => {
    web.datarefs['sim/flightmodel/position/elevation'] = 2590 + Math.random();
    if (performance.now() - moved < 120) return;
    moved = performance.now();
    step += 1;
    web.datarefs[LAT] = (targetArrays([target(1, { lat: 30 + step / 100 })])[LAT] ?? []) as number[];
  };
  const heard = listen(link);
  try {
    await link.connect();
    await until(() => heard.reports.length >= 8, 'eight reports');
    const places = heard.reports.slice(1).map((others) => Math.round((others[0]?.lat ?? 0) * 100));
    assert.ok(places.every((place, index) => index === 0 || place > (places[index - 1] ?? 0)), places.join(' '));
  } finally {
    await end();
  }
});

test('through the Web API: nothing changes in a pause, and the others are still said to be where they were', async () => {
  const { web, link, end } = await webWithRadar(targetArrays([target(1)]), { radarPort: null });
  const heard = listen(link);
  try {
    assert.equal(link.capabilities.rain, false, 'a link that does not ask for rain does not say that it has any');
    await link.connect();
    await until(() => heard.reports.length > 0, 'the others');
    web.frozen = true;
    await pause(150);
    const before = heard.reports.length;
    await until(() => heard.reports.length >= before + 2, 'more reports in the silence');
    assert.equal(heard.reports.at(-1)?.length, 1);
  } finally {
    await end();
  }
});

test('through the Web API: an older X-Plane without the threat still gives the others, one without the table gives everything else', async () => {
  const older = targetArrays([target(1)]);
  delete older['sim/cockpit2/tcas/targets/threat'];
  const first = await webWithRadar(older, { radarPort: null });
  first.web.strictLookup = true;
  const heard = listen(first.link);
  try {
    await first.link.connect();
    await until(() => heard.reports.at(-1)?.length === 1, 'the others of an older X-Plane');
  } finally {
    await first.end();
  }
  const second = await webWithRadar({}, { radarPort: null });
  const nothing = listen(second.link);
  try {
    await second.link.connect();
    await until(() => second.lines.some((line) => line.includes('X-Plane does not say where other aircraft are')), 'the line in the log');
    await pause(150);
    assert.deepEqual([second.link.status.state, nothing.reports.length], ['live', 0]);
  } finally {
    await second.end();
  }
});

test('through the Web API: a refusal of the others costs nothing else, and a lost connection is taken up with them', async () => {
  const { web, link, lines, end } = await webWithRadar(targetArrays([target(1)]), { radarPort: null });
  const heard = listen(link);
  try {
    await link.connect();
    await until(() => heard.reports.length > 0, 'the others');
    web.dropClients();
    await until(() => link.status.state === 'stale', 'the loss');
    const before = heard.reports.length;
    await until(() => link.status.state === 'live' && heard.reports.length > before, 'the others again');
    // Now the subscription for them is refused, and only that one.
    web.refuses.add('sim/cockpit2/tcas/targets/position/lat');
    web.dropClients();
    await until(() => link.status.state === 'stale', 'the loss');
    await until(() => lines.some((line) => line.includes('X-Plane will not send the other aircraft: not this one')), 'the refusal');
    await until(() => link.status.state === 'live', 'the user\'s own aircraft');
    const reports = heard.reports.length;
    await pause(120);
    assert.deepEqual([link.status.state, heard.reports.length], ['live', reports]);
  } finally {
    await end();
  }
});

test('a port for the radar data beside a link: where nobody listens nothing happens, and it can be opened again', async () => {
  const free = createSocket('udp4');
  await new Promise<void>((resolve) => free.bind(0, '127.0.0.1', resolve));
  const { port } = free.address();
  await new Promise<void>((resolve) => free.close(() => resolve()));
  const rain: RainPoint[] = [];
  const radar = new RadarPort({ host: '127.0.0.1', port, log: () => {}, onRain: (points) => rain.push(...points), stepMs: 10, askAgainMs: 30 });
  radar.start();
  radar.start();
  await pause(120);
  assert.deepEqual([radar.open, rain.length], [true, 0]);
  radar.stop();
  radar.stop();
  assert.equal(radar.open, false);
  const xplane = new FakeXPlane();
  xplane.rain = { at: () => 1, south: 0, north: 1, west: 0, east: 1 };
  await xplane.start();
  const again = new RadarPort({ host: '127.0.0.1', port: xplane.port, log: () => {}, onRain: (points) => rain.push(...points), stepMs: 10 });
  again.start();
  await until(() => rain.length > 0, 'the rain');
  // Something else from the same port is passed over.
  xplane.sendRaw(Buffer.from('RREF,12345678'));
  xplane.sendRaw(radrPacket([{ lat: 95, lon: 0, rain: 1 }]));
  await pause(30);
  assert.equal(again.open, true);
  again.stop();
  await until(() => xplane.radarPoints === 0, 'the request to be ended');
  const heard = rain.length;
  await pause(60);
  assert.equal(rain.length, heard, 'a port that was closed gives nothing more');
  await xplane.stop();
});
