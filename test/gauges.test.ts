/**
 * Gauges beside the unit: the rack that runs them (src/host/gauges.ts), the messages their
 * displays speak in (display-protocol.ts), what the map display is told of the flight
 * (src/core/mfd/from-unit.ts), its data card (src/host/mfd/card.ts), and the unit's host
 * with the map display fitted, from a key on the one to the picture on the other.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { GpsData } from '../src/core/bus/gps-data.ts';
import type { ScreenModel } from '../src/core/cdu/screen.ts';
import type { FrameMessage } from '../src/core/display-protocol.ts';
import { KEEP_ALIVE_MS, KEY_HOLD_TIMEOUT_MS, MAX_TURN_STEPS, parseDisplayMessage, parseUnitMessage, PROTOCOL_VERSION } from '../src/core/display-protocol.ts';
import type { PlanWaypoint } from '../src/core/fpl/plans.ts';
import { planWaypoint } from '../src/core/fpl/plans.ts';
import { toMapDisplay } from '../src/core/mfd/from-unit.ts';
import type { Frame } from '../src/core/mfd/glass/frame.ts';
import { SMALL } from '../src/core/mfd/display/font.ts';
import { COLOUR, MAP_DISPLAY_PANEL } from '../src/core/mfd/display/panel.ts';
import { MemoryNavData } from '../src/core/mfd/navdb/navdata.ts';
import type { ControlEvent, Unit } from '../src/core/mfd/unit/contract.ts';
import { MemoryStore } from '../src/core/mfd/unit/contract.ts';
import { FlightModel } from '../src/core/sim/flight-model.ts';
import type { WorldState } from '../src/core/world/control.ts';
import type { Sent } from '../src/host/gauges.ts';
import { GaugeRack, NOTHING_SENT } from '../src/host/gauges.ts';
import { makeCard, newestCard, openCard } from '../src/host/mfd/card.ts';
import { frameOf } from '../src/host/mfd/frame-codec.ts';
import { InternalLink } from '../src/host/simlink/internal.ts';
import type { DisplayChannel, MapGaugeOptions } from '../src/host/unit-host.ts';
import { UnitHost } from '../src/host/unit-host.ts';
import { fixtureNav, KDAL, KHPN, ROUTE_TO_KHPN } from './fixtures/nav.ts';
import { readText } from './mfd/support/display.ts';
import { FAA_HEADER, KSNA_AIRPORT, KSNA_RUNWAYS, TRM_USA } from './support/arinc.ts';
import { HandLink } from './support/hand-link.ts';
import { demoSample, feedDemo } from './support/sim.ts';

// ----------------------------------------------------------------- the rack

/** A gauge of four pixels that writes down what is done to it. */
class Box implements Unit {
  readonly id = 'mapdisplay';
  readonly panel = { ...MAP_DISPLAY_PANEL, controls: [{ id: 'KEY1', kind: 'button', label: 'soft key 1' }, { id: 'OUTER', kind: 'knob', label: 'outer knob' }] } as const;
  readonly heard: string[] = [];
  readonly pixels = new Uint8Array(4);
  brightness = 1;
  lit = false;
  drawn = 0;
  now = 0;
  disposed = false;

  connect(): void {}
  control(event: ControlEvent): void {
    this.heard.push(`${event.control} ${event.action}${event.action === 'turn' ? ` ${event.steps}` : ''}`);
  }
  tick({ now }: { now: number }): void {
    this.now = now;
  }
  frame(): Frame {
    this.drawn += 1;
    return { width: 2, height: 2, pixels: this.pixels, palette: ['#000000', '#ffffff'], brightness: this.brightness };
  }
  lamps(): Record<string, boolean> {
    return { MAP: this.lit };
  }
  dispose(): void {
    this.disposed = true;
  }
}

const SEEN: ReadonlySet<'mapdisplay'> = new Set(['mapdisplay'] as const);
const kinds = (texts: string[]): string[] => texts.map((text) => (JSON.parse(text) as { type: string }).type);

test('a gauge has the time whether or not it is looked at, and is drawn only while somebody looks', () => {
  const rack = new GaugeRack();
  const box = new Box();
  rack.fit(box);
  rack.step(1000, new Set());
  assert.deepEqual([box.now, box.drawn], [1000, 0]);
  assert.equal(rack.due('mapdisplay', NOTHING_SENT, 1000, 2000), null, 'and there is nothing to send yet');
  rack.step(1050, SEEN);
  assert.deepEqual([box.now, box.drawn], [1050, 1]);
});

test('a display is sent the picture and the lamps once, then only what changes, and the picture again as a sign of life', () => {
  const rack = new GaugeRack();
  const box = new Box();
  rack.fit(box);
  rack.step(0, SEEN);
  let sent: Sent = NOTHING_SENT;
  const due = (t: number): string[] => {
    const next = rack.due('mapdisplay', sent, t, KEEP_ALIVE_MS);
    if (next === null) return [];
    sent = next.sent;
    return next.texts;
  };
  assert.deepEqual(kinds(due(0)), ['frame', 'lamps']);
  rack.step(50, SEEN);
  assert.deepEqual(due(50), [], 'nothing has changed');
  box.pixels[2] = 1;
  rack.step(100, SEEN);
  const [text] = due(100);
  const message = parseUnitMessage(text ?? '') as FrameMessage;
  assert.equal(message.seq, 2);
  assert.deepEqual([...(frameOf(message)?.pixels ?? [])], [0, 0, 1, 0]);
  box.lit = true;
  rack.step(150, SEEN);
  assert.deepEqual(kinds(due(150)), ['lamps']);
  box.brightness = 0.5;
  rack.step(200, SEEN);
  assert.equal((JSON.parse(due(200)[0] ?? '{}') as FrameMessage).brightness, 0.5, 'dimmed is another picture');
  rack.step(2150, SEEN);
  assert.deepEqual(due(2150), []);
  rack.step(2200, SEEN);
  const again = due(2200);
  assert.deepEqual([kinds(again), (JSON.parse(again[0] ?? '{}') as FrameMessage).seq], [['frame'], 3], 'two seconds of silence: the same picture with the same number');
});

test('a button that two displays hold is down once and comes up when the last of them lets go', () => {
  const rack = new GaugeRack();
  const box = new Box();
  rack.fit(box);
  const [one, two] = [{}, {}];
  rack.control(one, 'mapdisplay', { control: 'KEY1', action: 'down' }, 0);
  rack.control(two, 'mapdisplay', { control: 'KEY1', action: 'down' }, 10);
  rack.control(one, 'mapdisplay', { control: 'KEY1', action: 'hold' }, 100);
  rack.control(one, 'mapdisplay', { control: 'KEY1', action: 'up' }, 110);
  rack.control(one, 'mapdisplay', { control: 'KEY1', action: 'up' }, 120);
  assert.deepEqual(box.heard, ['KEY1 down', 'KEY1 hold']);
  rack.control(two, 'mapdisplay', { control: 'KEY1', action: 'up' }, 130);
  assert.deepEqual(box.heard, ['KEY1 down', 'KEY1 hold', 'KEY1 up']);
});

test('a confirmation is never a press, and a button that is no longer confirmed is let go', () => {
  const rack = new GaugeRack();
  const box = new Box();
  rack.fit(box);
  const display = {};
  rack.control(display, 'mapdisplay', { control: 'KEY1', action: 'hold' }, 0);
  assert.deepEqual(box.heard, []);
  rack.control(display, 'mapdisplay', { control: 'KEY1', action: 'down' }, 0);
  rack.control(display, 'mapdisplay', { control: 'KEY1', action: 'hold' }, 1000);
  rack.step(1000 + KEY_HOLD_TIMEOUT_MS, SEEN);
  assert.deepEqual(box.heard, ['KEY1 down', 'KEY1 hold']);
  rack.step(1001 + KEY_HOLD_TIMEOUT_MS, SEEN);
  assert.deepEqual(box.heard, ['KEY1 down', 'KEY1 hold', 'KEY1 up']);
  rack.control(display, 'mapdisplay', { control: 'KEY1', action: 'up' }, 4000);
  assert.equal(box.heard.length, 3, 'it does not come up twice');
});

test('a display that is gone holds nothing; knobs turn; a control the gauge does not have is nobody\'s', () => {
  const rack = new GaugeRack();
  const box = new Box();
  rack.fit(box);
  const display = {};
  rack.control(display, 'mapdisplay', { control: 'KEY1', action: 'down' }, 0);
  rack.control(display, 'mapdisplay', { control: 'OUTER', action: 'turn', steps: -2 }, 0);
  rack.control(display, 'mapdisplay', { control: 'KEY9', action: 'down' }, 0);
  rack.releaseAll({});
  assert.deepEqual(box.heard, ['KEY1 down', 'OUTER turn -2']);
  rack.releaseAll(display);
  assert.deepEqual(box.heard, ['KEY1 down', 'OUTER turn -2', 'KEY1 up']);
  rack.dispose();
  assert.equal(box.disposed, true);
  assert.equal(rack.has('mapdisplay'), false);
});

test('a gauge that takes the place of another goes on with its numbers, so that a display is sent the new picture', () => {
  const rack = new GaugeRack();
  rack.fit(new Box());
  rack.step(0, SEEN);
  const { sent } = rack.due('mapdisplay', NOTHING_SENT, 0, KEEP_ALIVE_MS) as { sent: Sent };
  rack.fit(new Box());
  rack.step(50, SEEN);
  assert.deepEqual(kinds(rack.due('mapdisplay', sent, 50, KEEP_ALIVE_MS)?.texts ?? []), ['frame', 'lamps'], 'the same pixels, and yet another gauge\'s');
});

// -------------------------------------------------------------- the messages

test('what a display may say of gauges and of the simulator, and what it may not', () => {
  const read = (value: unknown): unknown => parseDisplayMessage(JSON.stringify(value));
  assert.deepEqual(read({ type: 'hello', protocol: 2 }), { type: 'hello', protocol: 2 }, 'a display that knows no gauges');
  assert.deepEqual(read({ type: 'hello', protocol: 2, gauges: ['mapdisplay', 'mapdisplay'] }), { type: 'hello', protocol: 2, gauges: ['mapdisplay'] });
  for (const gauges of ['mapdisplay', ['unit-a'], [1], Array(9).fill('mapdisplay')]) assert.equal(read({ type: 'hello', protocol: 2, gauges }), null, JSON.stringify(gauges));
  const control = { type: 'control', gauge: 'mapdisplay', control: 'KEY4' };
  for (const action of ['down', 'hold', 'up']) assert.deepEqual(read({ ...control, action, steps: 3 }), { ...control, action });
  for (const steps of [1, -MAX_TURN_STEPS, MAX_TURN_STEPS]) assert.deepEqual(read({ ...control, action: 'turn', steps }), { ...control, action: 'turn', steps });
  for (const wrong of [{ action: 'turn' }, { action: 'turn', steps: 0 }, { action: 'turn', steps: 1.5 }, { action: 'turn', steps: MAX_TURN_STEPS + 1 }, { action: 'press' }, { action: 'down', gauge: 'unit-b' }, { action: 'down', control: 'KEY 4' }, { action: 'down', control: 4 }]) {
    assert.equal(read({ ...control, ...wrong }), null, JSON.stringify(wrong));
  }
  assert.deepEqual(read({ type: 'world', action: 'watch' }), { type: 'world', action: 'watch' });
  assert.deepEqual(read({ type: 'world', action: 'command', command: { do: 'rate', rate: 4 } }), { type: 'world', action: 'command', command: { do: 'rate', rate: 4 } });
  assert.equal(read({ type: 'world', action: 'command', command: { do: 'rate', rate: 5 } }), null);
  assert.equal(read({ type: 'world', action: 'command' }), null);
});

test('what a display takes from the unit: a picture that holds together, lamps, and the simulator or null', () => {
  const read = (value: unknown): unknown => parseUnitMessage(JSON.stringify(value));
  const frame = { type: 'frame', gauge: 'mapdisplay', seq: 3, width: 320, height: 234, palette: ['#000000', '#ffffff'], brightness: 0.8, bits: 1, data: 'AAAA' };
  assert.deepEqual(read(frame), frame);
  for (const wrong of [{ gauge: 'x' }, { seq: '3' }, { width: 0 }, { height: 2049 }, { width: 3.5 }, { palette: [] }, { palette: ['red'] }, { brightness: 1.1 }, { brightness: null }, { bits: 3 }, { data: null }]) {
    assert.equal(read({ ...frame, ...wrong }), null, JSON.stringify(wrong));
  }
  assert.deepEqual(read({ type: 'lamps', gauge: 'mapdisplay', lamps: { MAP: true, WX: 1 } }), { type: 'lamps', gauge: 'mapdisplay', lamps: { MAP: true, WX: false } });
  assert.equal(read({ type: 'lamps', gauge: 'mapdisplay' }), null);
  assert.deepEqual(read({ type: 'world', state: null }), { type: 'world', state: null });
  assert.equal(read({ type: 'world', state: { told: {} } }), null);
  const welcome = read({ type: 'welcome', protocol: 2, name: 'UNS-XLS', version: '1', gauges: [MAP_DISPLAY_PANEL, { gauge: 'other' }, 3] }) as { gauges: unknown[] };
  assert.deepEqual(welcome.gauges, [JSON.parse(JSON.stringify(MAP_DISPLAY_PANEL))], 'a gauge this display does not know is left out');
  assert.deepEqual((read({ type: 'welcome', protocol: 2, name: 'UNS-XLS', version: '1' }) as { gauges: unknown[] }).gauges, [], 'and a unit that has none says so by saying nothing');
});

// ----------------------------------------------------------- the data line

const DATA: GpsData = {
  position: { lat: 34, lon: -117 }, trackTrue: 90, groundSpeedKt: 240, variationEast: 12,
  route: [
    { ident: 'AAA', position: { lat: 34, lon: -118 }, then: 'leg' },
    { ident: 'BBB', position: { lat: 34, lon: -116 }, then: 'gap' },
    { ident: 'CCC', position: { lat: 35, lon: -116 }, then: 'missed' },
    { ident: 'DDD', position: { lat: 35, lon: -115 }, then: 'end' },
  ],
  leg: { from: 'AAA', to: 'BBB', toIndex: 1, start: { lat: 34, lon: -118 }, distanceNm: 49.7, bearingTrue: 5, desiredTrackTrue: 90, crossTrackNm: -0.2 },
  review: null,
} as unknown as GpsData;

test('the map display hears directions from magnetic north, a track only from an aircraft that moves, and where a plan has no line', () => {
  const heard = toMapDisplay(DATA);
  assert.deepEqual([heard.trackTrue, heard.trackMag, heard.active?.bearingMag, heard.active?.desiredTrackMag, heard.active?.crossTrackNm], [90, 78, 353, 78, -0.2], 'five degrees true with twelve of variation is 353');
  assert.deepEqual(heard.active?.from, { lat: 34, lon: -118 });
  assert.deepEqual([heard.mode, heard.route?.active, heard.review], ['leg', 1, null]);
  assert.deepEqual(heard.route?.waypoints.map(({ endsHere }) => endsHere === true), [false, true, true, false]);
  const standing = toMapDisplay({ ...DATA, groundSpeedKt: 1 });
  assert.deepEqual([standing.trackTrue, standing.trackMag], [null, null]);
  assert.equal(toMapDisplay({ ...DATA, leg: { ...DATA.leg, from: null } as GpsData['leg'] }).mode, 'direct');
  const none = toMapDisplay({ ...DATA, leg: null, route: [], variationEast: null });
  assert.deepEqual([none.active, none.route, none.trackMag], [null, null, 90], 'without a variation magnetic north is true north');
  const review = toMapDisplay({ ...DATA, review: { active: false, route: DATA.route, centre: 2 } }).review;
  assert.deepEqual([review?.active, review?.centre, review?.waypoints.length], [false, 2, 4]);
});

test('the map display hears of curved legs and of holding patterns, and of none where there is none', () => {
  const way = [{ to: { lat: 34, lon: -116 }, arc: { center: { lat: 34, lon: -117 }, turn: 'R' as const } }];
  const hold = [{ to: { lat: 34.1, lon: -116 } }, { to: { lat: 34, lon: -116 } }];
  const [a, b, ...rest] = DATA.route;
  assert.ok(a !== undefined && b !== undefined && DATA.leg !== null);
  const heard = toMapDisplay({ ...DATA, route: [{ ...a, way }, { ...b, hold }, ...rest], leg: { ...DATA.leg, way } });
  assert.deepEqual([heard.active?.way, heard.route?.waypoints[0]?.way, heard.route?.waypoints[1]?.hold], [way, way, hold]);
  const plain = toMapDisplay(DATA);
  assert.ok(plain.active !== null && !('way' in plain.active) && plain.route !== null);
  for (const waypoint of plain.route.waypoints) assert.ok(!('way' in waypoint) && !('hold' in waypoint), waypoint.ident);
});

// ------------------------------------------------------ the host with the map

class Screen implements DisplayChannel {
  isOpen = true;
  bufferedAmount = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  private readonly listeners = { message: (_text: string): void => {}, close: (): void => {} };

  send(text: string): void {
    this.sent.push(JSON.parse(text) as Record<string, unknown>);
  }
  close(): void {
    this.isOpen = false;
    this.listeners.close();
  }
  onMessage(listener: (text: string) => void): void {
    this.listeners.message = listener;
  }
  onClose(listener: () => void): void {
    this.listeners.close = listener;
  }

  say(message: unknown): this {
    this.listeners.message(JSON.stringify(message));
    return this;
  }
  key(...keys: string[]): void {
    for (const key of keys) for (const action of ['down', 'up']) this.say({ type: 'key', action, key });
  }
  button(...controls: string[]): void {
    for (const control of controls) for (const action of ['down', 'up']) this.say({ type: 'control', gauge: 'mapdisplay', control, action });
  }
  all<T>(type: string): T[] {
    return this.sent.filter((message) => message['type'] === type) as T[];
  }
  /** The picture this display shows of the map gauge. */
  get picture(): Frame {
    const last = this.all<FrameMessage>('frame').at(-1);
    assert.ok(last, 'a picture has come');
    return frameOf(last) as Frame;
  }
  /** What stands in the box at the top of the PLAN view. */
  get plan(): string {
    return readText(this.picture, 4, 95, 226, 0);
  }
  /** The title and the lines of the unit's own page. */
  get page(): string[] {
    const screen = this.all<{ screen: ScreenModel }>('screen').at(-1)?.screen;
    return (screen?.rows ?? []).map(({ spans }) => [...spans].sort((a, b) => a.col - b.col).reduce((text, span) => text.padEnd(span.col) + span.text, ''));
  }
}

const TO_KHPN: PlanWaypoint[] = [KDAL, ...ROUTE_TO_KHPN, KHPN].map(planWaypoint);
const EMPTY_CARD = new MemoryNavData({ info: { source: 'TEST', cycle: '2613', coverage: 'US', effective: null, expires: null } });

/** A unit past its INITIALIZATION page, at KDAL, with the map gauge above it. A `card` of null: the gauge has none. */
function fitted({ card = EMPTY_CARD, ...map }: Omit<MapGaugeOptions, 'card'> & { card?: MemoryNavData | null } = {}): { host: UnitHost; advance(ms: number): void; attach(hello?: Record<string, unknown>): Screen; logged: string[] } {
  let t = Date.UTC(2026, 11, 29, 18, 0, 0);
  const logged: string[] = [];
  const host = new UnitHost({ now: () => t, selfTestMs: 0, nav: fixtureNav(), map: { quickStart: true, ...(card === null ? {} : { card }), ...map }, log: (message) => logged.push(message) });
  const advance = (ms: number): void => {
    for (let left = ms; left > 0; left -= 50) {
      t += Math.min(50, left);
      host.step();
    }
  };
  advance(50);
  const pilot = new Screen();
  host.attach(pilot);
  pilot.say({ type: 'hello', protocol: PROTOCOL_VERSION }).key('K', 'D', 'A', 'L', 'ENTER', 'ENTER', 'ENTER');
  pilot.close();
  return {
    host, advance, logged,
    attach(hello = { gauges: ['mapdisplay'] }) {
      const screen = new Screen();
      host.attach(screen);
      return screen.say({ type: 'hello', protocol: PROTOCOL_VERSION, ...hello });
    },
  };
}

test('a display that names the map gauge is told of it and sent its picture; one that does not is sent nothing of it', () => {
  const { attach, advance } = fitted();
  const [with_, without] = [attach(), attach({})];
  advance(500);
  assert.deepEqual((with_.all<{ gauges: Array<{ gauge: string; name: string }> }>('welcome')[0]?.gauges ?? []).map(({ gauge, name }) => [gauge, name]), [['mapdisplay', 'MAP DISPLAY']]);
  assert.deepEqual([with_.picture.width, with_.picture.height], [320, 234]);
  assert.equal(with_.all<{ lamps: Record<string, boolean> }>('lamps')[0]?.lamps['MAP'], true);
  assert.equal(without.all('welcome').length, 1, 'it is told that there is one, and can leave it');
  assert.deepEqual([without.all('frame').length, without.all('lamps').length], [0, 0]);
});

test('a unit without a map gauge says so, and does nothing with what is said to one', () => {
  const host = new UnitHost({ now: () => 0, selfTestMs: 0 });
  const screen = new Screen();
  host.attach(screen);
  screen.say({ type: 'hello', protocol: PROTOCOL_VERSION, gauges: ['mapdisplay'] }).button('KEY4');
  assert.deepEqual([screen.all<{ gauges: unknown[] }>('welcome')[0]?.gauges, screen.all('frame').length], [[], 0]);
});

test('from VIEW on the map to STEP on the unit and back to the map: the picture has moved within the same step', () => {
  const { host, attach, advance } = fitted();
  const screen = attach();
  host.cdu.system.plans.replace('active', TO_KHPN);
  screen.key('FPL');
  assert.match(screen.page[0] ?? '', /ACTIVE FPL/);
  assert.ok(!(screen.page[7] ?? '').includes('STEP'));
  advance(1000);
  screen.button('KEY4');
  assert.match(screen.page[7] ?? '', /STEP$/, 'the unit offers STEP as soon as the map is in PLAN');
  assert.match(screen.page[1] ?? '', /KDAL .*<CTR>$/);
  advance(50);
  assert.equal(screen.plan, 'PLAN: KDAL');
  for (const ident of ['LIT', 'BWG', 'HNN']) {
    // No time goes by between the key and the picture: a step does not wait for the line's next second.
    screen.key('R4');
    assert.equal(screen.plan, `PLAN: ${ident}`);
  }
  screen.button('KEY4');
  assert.ok(!screen.page.join('').includes('<CTR>') && !(screen.page[7] ?? '').includes('STEP'));
});

test('the map goes on with the unit\'s own plan as it is typed in, and is dark to the flight while the unit is off', () => {
  const { host, attach, advance } = fitted();
  const screen = attach();
  screen.button('KEY4');
  screen.key('NAV', 'FPL', 'L1', 'K', 'D', 'A', 'L', 'ENTER', 'ENTER');
  assert.equal(screen.plan, 'PLAN: KDAL');
  screen.key('L', 'I', 'T', 'ENTER', 'ENTER', 'R4');
  assert.equal(screen.plan, 'PLAN: LIT');
  assert.equal(host.cdu.system.plans.waypoints('active').length, 2);
  // The unit off: its line is quiet, and the map says what it says of a quiet line.
  host.cdu.system.powered = false;
  advance(4000);
  assert.match(readText(screen.picture, 112, 30, 290, 0), /NO EXTERNAL POSITION DATA/);
});

test('the simulator\'s page: told at once and then four times a second, commands are carried out, and without the simulator there is null', () => {
  const { host, attach, advance } = fitted();
  const screen = attach({});
  screen.say({ type: 'world', action: 'watch' });
  assert.deepEqual(screen.all<{ state: unknown }>('world').map(({ state }) => state), [null]);
  const link = new InternalLink({ model: new FlightModel({ position: KDAL.position, altitudeFt: 9000 }), world: { seed: 1 } });
  host.setSimLink(link);
  link.world.step(0.05);
  advance(1000);
  const states = screen.all<{ state: WorldState | null }>('world').map(({ state }) => state).filter((state) => state !== null);
  assert.ok(states.length >= 3 && states.length <= 5, `${states.length} in a second`);
  assert.equal(states.at(-1)?.aircraft.near, 'at KDAL');
  screen.say({ type: 'world', action: 'command', command: { do: 'takeoff' } });
  assert.match(screen.all<{ state: WorldState }>('world').at(-1)?.state.refused ?? '', /in the air/, 'and the answer comes with the next word of it, at once');
  screen.say({ type: 'world', action: 'unwatch' });
  const count = screen.all('world').length;
  advance(1000);
  assert.equal(screen.all('world').length, count);
  host.setSimLink(null);
  screen.say({ type: 'world', action: 'watch' });
  assert.equal(screen.all<{ state: unknown }>('world').at(-1)?.state, null);
});

test('the simulator finds its places in whatever database the unit has, also in one that is loaded later', () => {
  const host = new UnitHost({ now: () => 0, selfTestMs: 0 });
  const link = new InternalLink({ model: new FlightModel({ position: { lat: 40, lon: -100 }, altitudeFt: 9000 }) });
  host.setSimLink(link);
  link.world.command({ do: 'place', at: 'KDAL', on: 'air' });
  assert.match(link.world.state().refused ?? '', /No navigation database/);
  host.setNav(fixtureNav());
  link.world.command({ do: 'place', at: 'KDAL', on: 'air' });
  assert.deepEqual([link.world.state().refused, link.world.state().aircraft.near], [null, 'at KDAL']);
  // And it knows the unit's plan still.
  link.world.command({ do: 'place', at: '', on: 'air' });
  assert.match(link.world.state().refused ?? '', /no active flight plan/);
  host.cdu.system.plans.replace('active', TO_KHPN);
  link.world.command({ do: 'place', at: '', on: 'air' });
  assert.equal(link.world.state().refused, null);
});

test('the map gauge gets the simulator\'s traffic and weather when it is attached, and loses them with it', () => {
  const { host, attach, advance } = fitted();
  const screen = attach();
  const lamp = (): Record<string, boolean> => screen.all<{ lamps: Record<string, boolean> }>('lamps').at(-1)?.lamps ?? {};
  screen.button('TRFC');
  assert.equal(lamp()['TRFC'], false, 'no simulator, no traffic computer');
  const link = new InternalLink({ model: new FlightModel({ position: KDAL.position, altitudeFt: 9000 }), world: { seed: 1, traffic: 'normal' } });
  host.setSimLink(link);
  advance(100);
  screen.button('TRFC');
  assert.equal(lamp()['TRFC'], true);
  host.setSimLink(null);
  advance(100);
  assert.deepEqual([lamp()['TRFC'], lamp()['MAP']], [false, true]);
});

test('the map gauge shows the other aircraft and the rain of any simulator that tells of them, and the connection page counts them', () => {
  const { host, attach, advance } = fitted();
  const screen = attach();
  const lamp = (name: string): boolean => (screen.all<{ lamps: Record<string, boolean> }>('lamps').at(-1)?.lamps ?? {})[name] === true;
  const word = (top: number, left: number, right: number, ink: number): string => readText(screen.picture, top, left, right, ink);
  const link = new HandLink();
  link.capabilities = { ownshipRateHz: 20, headingBug: 'none', traffic: true };
  void link.connect();
  host.setSimLink(link);
  advance(50);
  assert.deepEqual(host.around(), { traffic: { known: null, near: 0, nearestNm: null }, rain: null });
  screen.button('TRFC');
  advance(50);
  assert.equal(lamp('TRFC'), true, 'a simulator that is looked for has a traffic computer');
  assert.equal(word(207, 2, 80, COLOUR.cyan), 'TCAS FAIL', 'which hears nothing');
  screen.button('WX');
  assert.equal(lamp('WX'), false, 'this one tells nothing of the weather');
  // The aircraft flies north at 120 knots. Another one is five miles to the east and 1,000 feet above; one stands on the ground.
  const { lat, lon } = KDAL.position;
  const east = 5 / 60 / Math.cos((lat * Math.PI) / 180);
  let sent = 0;
  const fly = (seconds: number): void => {
    for (let step = 0; step < seconds * 10; step++) {
      link.sample(demoSample({ lat, lon, altitudeFt: 9000, heightFt: 8500, headingTrue: 0, headingMag: 352, trackTrue: 0, groundSpeedKt: 120, onGround: false, simTime: 1_000_000 + sent * 100 }));
      if (sent % 10 === 0) {
        link.traffic([{ id: 1, lat, lon: lon + east, altitudeFt: 10_000, onGround: false, threat: null }, { id: 2, lat, lon, altitudeFt: 490, onGround: true, threat: null }]);
        link.rain([{ lat: lat + 0.4, lon, ratio: 0.8 }]);
      }
      sent += 1;
      advance(100);
    }
  };
  fly(2);
  assert.equal(word(207, 2, 80, COLOUR.cyan), 'TA/RA');
  // At the ten miles of the page the ring is 136 pixels out: five miles are 68 to the right. White, solid, for it is proximate.
  assert.equal(screen.picture.pixels[156 * 320 + 160 + 68], COLOUR.white);
  const counted = (): Array<number | null | undefined> => {
    const traffic = host.around()?.traffic;
    return [traffic?.known, traffic?.near, Math.round((traffic?.nearestNm ?? 0) * 10)];
  };
  assert.deepEqual(counted(), [2, 1, 50]);
  // Found by review: the page counts what there is, and not what the display's switch lets through. SBY shows nobody, TST four that are not there.
  for (const [steps, says] of [[-1, 'TCAS SBY'], [-1, 'TCAS TST'], [1, 'TCAS SBY'], [1, 'TA/RA']] as const) {
    screen.say({ type: 'control', gauge: 'mapdisplay', control: 'OUTER', action: 'turn', steps });
    advance(50);
    assert.equal(word(207, 2, 80, COLOUR.cyan), says);
    assert.deepEqual(counted(), [2, 1, 50], says);
  }

  // Now it tells of rain as well: the picture comes after ten seconds, and it is heavy to the north.
  link.capabilities = { ...link.capabilities, rain: true };
  screen.button('WX');
  advance(50);
  assert.equal(lamp('WX'), true);
  assert.equal(host.around()?.rain?.ageS, null);
  fly(12);
  assert.ok((host.around()?.rain?.ageS ?? 99) < 5 && (host.around()?.rain?.seen ?? 0) > 0);
  assert.equal(readText(screen.picture, 215, 268, 316, 0, SMALL), '0 mins');
  // Eighty miles are 104 pixels here, and four tenths of a degree are 24 miles.
  assert.equal(screen.picture.pixels[Math.round(117 - (24 / 80) * 104) * 320 + 160], COLOUR.red);

  link.say('stale', 'no data for 3 s');
  screen.button('TRFC');
  advance(1200);
  assert.equal(word(207, 2, 80, COLOUR.cyan), 'TCAS FAIL', 'with the simulator lost there is nothing to show');
  assert.equal(host.around()?.traffic?.known, null);
  host.setSimLink(null);
  assert.equal(host.around(), null);
  advance(100);
  assert.deepEqual([lamp('TRFC'), lamp('MAP')], [false, true]);
});

test('a display that is lost with a button down lets go of it: the range does not run away', () => {
  const { attach, advance } = fitted();
  const [one, two] = [attach(), attach()];
  const range = (): string => readText(two.picture, 206, 4, 72, 0);
  assert.equal(range(), 'RNG: 80');
  one.say({ type: 'control', gauge: 'mapdisplay', control: 'KEY2', action: 'down' });
  advance(50);
  assert.equal(range(), 'RNG: 160');
  one.close();
  two.button('KEY2');
  assert.equal(range(), 'RNG: 320', 'the same key works on the other display as if nothing had been');
  advance(5000);
  assert.equal(range(), 'RNG: 320');
});

test('another data card: the map display begins anew with it, and its settings stay', () => {
  const store = new MemoryStore();
  const { host, attach, advance } = fitted({ store, card: null });
  const screen = attach();
  feedDemo(host.cdu); // with a position and a plan there is something to lay over the map
  host.cdu.system.plans.replace('active', TO_KHPN);
  advance(1100);
  const fault = (): boolean | undefined => screen.all<{ lamps: Record<string, boolean> }>('lamps').at(-1)?.lamps['FAULT'];
  assert.equal(fault(), true, 'without a card there is something wrong with it');
  screen.button('KEY5', 'KEY1', 'KEY5'); // the flight plan off the map, and saved
  const kept = store.get('map.overlays');
  assert.ok(kept !== undefined && !kept.includes('plan'), kept);
  host.setMapCard(EMPTY_CARD);
  advance(100);
  assert.equal(fault(), false);
  assert.equal(store.get('map.overlays'), kept);

  // The same where nobody keeps its memory in a file: switched off, it stays off.
  const other = fitted({ quickStart: false });
  const seen = other.attach();
  other.advance(4000);
  assert.ok(seen.picture.brightness > 0, 'it is on the first time, as the unit is');
  seen.button('POWER');
  assert.equal(seen.picture.brightness, 0);
  other.host.setMapCard(EMPTY_CARD);
  other.advance(4000);
  assert.equal(seen.picture.brightness, 0);
});

test('a map gauge that fails is written to the log, and the unit goes on', () => {
  // Its memory takes nothing more: every setting that is changed fails.
  const store = new MemoryStore([['knob.power', '1']]);
  store.set = () => {
    throw new Error('the memory is worn out');
  };
  const { host, attach, advance, logged } = fitted({ store });
  feedDemo(host.cdu);
  host.cdu.system.plans.replace('active', TO_KHPN);
  const screen = attach();
  advance(1100);
  screen.button('KEY5', 'KEY1', 'KEY5');
  assert.ok(logged.some((line) => line.includes('the memory is worn out')), logged.join('\n'));
  screen.key('NAV');
  assert.match(screen.page[0] ?? '', /^\s*NAV/, 'the unit does as it is told');
});

// ------------------------------------------------------------- the data card

test('a data card is made from a navigation file, the newest is found, and one that cannot be read is said to be so', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-card-'));
  const logged: string[] = [];
  const log = (message: string): void => {
    logged.push(message);
  };
  try {
    assert.equal(newestCard(path.join(folder, 'none')), null);
    assert.equal(openCard([folder, path.join(folder, 'none')], log), null);
    assert.deepEqual(logged, [], 'no card is nothing to complain of');

    const file = path.join(folder, 'FAACIFP18');
    await writeFile(file, [...FAA_HEADER, TRM_USA, KSNA_AIRPORT, ...KSNA_RUNWAYS].join('\r\n'));
    const { card, withDetails } = await makeCard(file, folder);
    assert.deepEqual([path.basename(card), withDetails], ['faa-cifp-2613.sqlite', false]);
    const open = openCard([path.join(folder, 'none'), folder], log);
    assert.ok(open !== null);
    const near = open.nearby('airport', { lat: 33.7, lon: -117.9 }, 20);
    assert.deepEqual([open.info?.cycle, near.map(({ place }) => place.ident)], ['2613', ['KSNA']]);
    open.close();

    // A newer file that is no card: it is the one that is looked at, and the log says what is wrong with it.
    const broken = path.join(folder, 'zz-broken.sqlite');
    await writeFile(broken, 'not a database');
    await utimes(broken, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    assert.equal(newestCard(folder), broken);
    assert.equal(openCard([folder], log), null);
    assert.match(logged.join('\n'), /data card .*zz-broken\.sqlite could not be read/);

    const text = path.join(folder, 'letter.txt');
    await writeFile(text, 'Dear sir\r\n');
    await assert.rejects(makeCard(text, folder), /no ARINC 424 file/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
