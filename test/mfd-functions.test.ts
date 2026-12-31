/**
 * The map display: the map with the topography on, the PLAN view, lightning and
 * traffic over the map, and the functions WX, TRFC and TERR (src/core/mfd/display).
 *
 * The screen is read back from its pixels. Where a thing has to be is worked out here from
 * the ring rule (the outer ring is the range) and the directions.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { LightningStrike, RadarPicture, Sensors, TrafficData, TrafficTarget } from '../src/core/bus/sensors.ts';
import { advance } from '../src/core/geo/course.ts';
import type { Position } from '../src/core/geo/position.ts';
import { AvionicsBus } from '../src/core/mfd/bus/bus.ts';
import type { GpsLineMessage, LineReview } from '../src/core/mfd/bus/gps-line.ts';
import type { Frame } from '../src/core/mfd/glass/frame.ts';
import { BOLD, SMALL } from '../src/core/mfd/display/font.ts';
import { COLOUR } from '../src/core/mfd/display/panel.ts';
import { hazardAt } from '../src/core/mfd/display/terrain-page.ts';
import { tintAt } from '../src/core/mfd/display/topography.ts';
import { MapDisplay } from '../src/core/mfd/display/unit.ts';
import { MemoryNavData } from '../src/core/mfd/navdb/navdata.ts';
import { MemoryStore } from '../src/core/mfd/unit/contract.ts';
import type { MapLine } from '../src/core/terrain/lines.ts';
import type { TerrainSource } from '../src/core/terrain/terrain.ts';
import { NO_TERRAIN, SEA } from '../src/core/terrain/terrain.ts';
import { airport, readText } from './mfd/support/display.ts';

const HERE: Position = { lat: 34.2, lon: -116.4 };
/** A data card with nothing on it: the unit is well, and nothing lies on the map but what a test puts there. */
const CARD = new MemoryNavData({ info: { source: 'TEST', cycle: '2613', coverage: 'US', effective: null, expires: null } });
/** The variation is 12 degrees east: 90 true is 78 magnetic. */
const FLYING: GpsLineMessage = { position: HERE, groundSpeedKt: 240, trackTrue: 90, trackMag: 78, variationEast: 12, mode: 'leg', active: null, route: null };

interface Fitted {
  terrain?: TerrainSource | null;
  borders?: MapLine[];
  sensors?: Sensors;
  store?: MemoryStore;
  altitudeFt?: number;
  headingTrue?: number;
  nav?: MemoryNavData;
}

/** A map display past its start-up pages, with whatever it is wired to. */
class Bench {
  readonly unit = new MapDisplay({ quickStart: true });
  readonly bus = new AvionicsBus();
  readonly store: MemoryStore;
  /** Clear of anything on the ground, unless a test says otherwise. */
  altitudeFt: number;
  headingTrue: number;
  now = 1_800_000_000_000;

  constructor(fitted: Fitted = {}) {
    this.store = fitted.store ?? new MemoryStore();
    this.altitudeFt = fitted.altitudeFt ?? 10_000;
    this.headingTrue = fitted.headingTrue ?? 90;
    const bench = this;
    this.unit.connect({
      aircraft: {
        get inputs() {
          const { altitudeFt, headingTrue } = bench;
          const ownship = { simTime: bench.now, lat: HERE.lat, lon: HERE.lon, altitudeFt, heightFt: null, headingTrue, headingMag: headingTrue - 12, trackTrue: headingTrue, groundSpeedKt: 240, tasKt: 240, iasKt: 210, mach: null, verticalSpeedFpm: 0, bankDeg: 0, pitchDeg: 0, windFromTrue: null, windKt: null, onGround: false, paused: false };
          return { ownship, slow: null, avionicsPower: null, obsCourseMag: null, gpsOnIndicator: null, baroInHg: null };
        },
        drive() {}, requestObsCourse() {}, onSwitch: () => () => {},
      },
      store: this.store, bus: this.bus, terrain: fitted.terrain ?? null, borders: fitted.borders ?? [], ...(fitted.sensors ? { sensors: fitted.sensors } : {}), nav: fitted.nav ?? CARD,
    });
    this.advance(0);
    this.send();
  }

  advance(ms: number): void {
    this.now += ms;
    this.unit.tick({ now: this.now });
  }

  send(message: GpsLineMessage = FLYING): void {
    this.bus.gps.send(message);
    this.advance(0);
  }

  press(...controls: string[]): this {
    for (const control of controls) {
      this.unit.control({ control, action: 'down' });
      this.unit.control({ control, action: 'up' });
      this.advance(0);
    }
    return this;
  }

  hold(control: string, ms: number): void {
    this.unit.control({ control, action: 'down' });
    for (let held = 100; held <= ms; held += 100) {
      this.advance(100);
      this.unit.control({ control, action: 'hold' });
    }
  }

  get frame(): Frame {
    return this.unit.frame();
  }

  at(x: number, y: number): number {
    return this.frame.pixels[Math.round(y) * 320 + Math.round(x)] as number;
  }

  /** How many pixels of a colour a box has. */
  count(colour: number, left = 0, top = 0, right = 319, bottom = 233): number {
    let found = 0;
    for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) if (this.frame.pixels[y * 320 + x] === colour) found += 1;
    return found;
  }

  text(y: number, left: number, right: number, ink: number, font = BOLD): string {
    return readText(this.frame, y, left, right, ink, font);
  }

  get lit(): string[] {
    return Object.entries(this.unit.lamps()).filter(([, lit]) => lit).map(([name]) => name);
  }
}

/** A place on a page whose aircraft is at (x, y), with `up` at the top and the range at so many pixels. */
function screenOf(bearing: number, miles: number, { x, y, up, ring, range }: { x: number; y: number; up: number; ring: number; range: number }): [number, number] {
  const turn = ((bearing - up) * Math.PI) / 180;
  return [x + (miles / range) * ring * Math.sin(turn), y - (miles / range) * ring * Math.cos(turn)];
}
const TRACK_UP = { x: 160, y: 156, up: 90, ring: 136 };
const NORTH_UP = { x: 160, y: 117, up: 0, ring: 104 };

/** Flat ground of one height, or water, the world over. */
const flat = (feet: number, wet = false): TerrainSource => ({ tile: () => ({ size: 1, feet: Int16Array.of(feet), water: Uint8Array.of(wet ? 1 : 0) }) });

// --------------------------------------------------------------- topography

test('the land has seven tints, water is blue, and where nothing is known it has the lowest', () => {
  const { black, blue, green, olive, darkOlive, lightGrey, brown, yellow, dustyRed } = COLOUR;
  // Lower limits for a card of the Americas, and the two colours each band is made of.
  const bands: Array<[feet: number, colours: [number, number]]> = [
    [0, [lightGrey, green]], [999, [lightGrey, green]], [1000, [green, olive]], [2000, [green, green]], [3000, [lightGrey, olive]], [4999, [lightGrey, olive]],
    [5000, [brown, yellow]], [9000, [olive, darkOlive]], [13_000, [black, dustyRed]], [29_000, [black, dustyRed]], [-250, [lightGrey, green]],
  ];
  for (const [feet, colours] of bands) assert.deepEqual([tintAt(feet * 2, 10, 10), tintAt(feet * 2, 11, 10)], colours, `${feet} ft`);
  assert.equal(tintAt(SEA, 3, 3), blue);
  assert.equal(tintAt(6200 * 2 + 1, 3, 3), blue, 'a lake in the mountains');
  assert.deepEqual([tintAt(NO_TERRAIN, 10, 10), tintAt(NO_TERRAIN, 11, 10)], [lightGrey, green]);
});

test('the map begins with the topography on, MAP steps between the two pages, and the choice is kept', () => {
  const store = new MemoryStore();
  const bench = new Bench({ terrain: flat(5500), store });
  const tinted = (): boolean => bench.count(COLOUR.brown, 30, 60, 90, 90) > 500;
  assert.equal(tinted(), true);
  bench.press('MAP');
  assert.equal(tinted(), false);
  assert.equal(new Bench({ terrain: flat(5500), store }).count(COLOUR.brown), 0, 'the next time it is as it was left');
  bench.press('MAP');
  assert.equal(tinted(), true);
  // Held, the key says which page is shown, and letting it go does not step.
  bench.hold('MAP', 2100);
  assert.deepEqual([bench.text(93, 98, 220, COLOUR.blue), bench.text(114, 98, 220, COLOUR.yellow), bench.text(132, 98, 220, COLOUR.blue)], ['MAP FUNCTIONS', 'TOPO ON MAP', 'TOPO OFF MAP']);
  bench.unit.control({ control: 'MAP', action: 'up' });
  assert.equal(tinted(), true);
});

test('the land lies where it is: hills to the east are ahead on an eastbound track, the sea to the west behind', () => {
  // East of the aircraft's meridian it is high, west of it there is water. A cell for each thousandth of a degree would be too fine: a tile has 100.
  const source: TerrainSource = {
    tile(_level, _south, west) {
      const size = 100;
      const feet = new Int16Array(size * size);
      const water = new Uint8Array(size * size);
      for (let i = 0; i < feet.length; i++) {
        const lon = west + ((i % size) + 0.5) / size;
        if (lon > HERE.lon) feet[i] = 14_000;
        else water[i] = 1;
      }
      return { size, feet, water };
    },
  };
  const bench = new Bench({ terrain: source });
  bench.press('KEY3', 'KEY3'); // 20 miles
  assert.ok(bench.count(COLOUR.dustyRed, 100, 40, 200, 120) > 2000 && bench.count(COLOUR.blue, 100, 40, 200, 120) === 0, 'ahead');
  assert.ok(bench.count(COLOUR.blue, 100, 175, 200, 200) > 1500 && bench.count(COLOUR.dustyRed, 100, 175, 200, 200) === 0, 'behind');
});

test('borders are dashed black lines on the tinted land, and not on the page without it', () => {
  const line = [{ lat: 34.5, lon: -118 }, { lat: 34.5, lon: -115 }];
  const borders: MapLine[] = [{ kind: 'state', rank: 4, south: 34.5, west: -118, north: 34.5, east: -115, fine: line, coarse: line }];
  const bench = new Bench({ terrain: flat(2500), borders });
  // Eighteen miles to the north, which on an eastbound track is to the left: a line from top to bottom.
  const [x] = screenOf(0, 18, { ...TRACK_UP, range: 80 });
  const column = Array.from({ length: 80 }, (_each, i) => [-1, 0, 1].some((dx) => bench.at(x + dx, 50 + i) === COLOUR.black));
  const dark = column.filter(Boolean).length;
  assert.ok(dark > 35 && dark < 60, `${dark} of 80 pixels: four on and three off`);
  /** The screen beside the column of the functions, which has an icon more where there is terrain. */
  const map = ({ frame }: Bench): string => Array.from({ length: 200 }, (_row, y) => frame.pixels.slice(y * 320 + 24, y * 320 + 320).join('')).join(' ');
  assert.ok(map(new Bench({ borders })) === map(new Bench()), 'a unit without terrain draws no borders: it has the page of the database only');
  bench.press('MAP');
  assert.ok(map(bench) === map(new Bench()), 'and neither has the other page of one with terrain');
});

test('without terrain MAP does nothing and TERR is not installed', () => {
  const bench = new Bench();
  const before = bench.frame.pixels.slice();
  bench.press('MAP', 'TERR');
  assert.equal(bench.unit.page, 'map');
  assert.deepEqual(bench.frame.pixels, before);
});

// -------------------------------------------------------------------- PLAN

const A = { ident: 'AAAAA', position: advance(HERE, 0, 120) };
const B = { ident: 'BBBBB', position: advance(HERE, 0, 160) };
/** Far enough to the east that the name beside B, which takes forty pixels, does not lie over it. */
const C = { ident: 'CCCCC', position: advance(advance(HERE, 0, 160), 90, 50) };
const review = (centre: number | null, more: Partial<LineReview> = {}): LineReview => ({ active: true, waypoints: [A, B, C], centre, ...more });
const planned = (about: LineReview | null, more: Partial<GpsLineMessage> = {}): GpsLineMessage => ({ ...FLYING, route: { waypoints: [A, B, C], active: null }, review: about, ...more });

test('VIEW switches between the map and the plan, says so to whoever steps it, and its label is lit', () => {
  const bench = new Bench();
  assert.deepEqual([bench.unit.mapMode, bench.lit.includes('VIEW')], ['map', true]);
  bench.press('KEY4');
  assert.equal(bench.unit.mapMode, 'plan');
  bench.press('KEY4');
  assert.equal(bench.unit.mapMode, 'map');
  // Switched off and on again it is a map.
  bench.press('KEY4', 'POWER', 'POWER');
  assert.equal(bench.unit.mapMode, 'map');
});

test('the plan has north up round the waypoint that was stepped to, wherever the aircraft is', () => {
  const bench = new Bench();
  bench.send(planned(review(1)));
  bench.press('KEY4');
  assert.equal(bench.text(4, 95, 226, COLOUR.black), 'PLAN: BBBBB');
  // At 80 miles A is 40 to the south and C 50 to the east: a square with a white edge at each place, and a white line between them.
  const square = (x: number, y: number): boolean => bench.at(x - 4, y - 4) === COLOUR.white && bench.at(x + 4, y + 4) === COLOUR.white && bench.at(x, y) === COLOUR.black;
  assert.ok(square(160, 117), 'the centre');
  const [ax, ay] = screenOf(180, 40, { ...NORTH_UP, range: 80 });
  const [cx, cy] = screenOf(90, 50, { ...NORTH_UP, range: 80 });
  assert.ok(square(Math.round(ax), Math.round(ay)), 'A below');
  assert.ok(square(Math.round(cx), Math.round(cy)), 'C to the right');
  assert.equal(bench.at(206, 117), COLOUR.white, 'and the leg to it, where it comes out from under the name');
  // The aircraft is 160 miles south, off the screen. The rings are round the waypoint; the box with its name lies over the top of the outer one.
  assert.deepEqual([bench.at(160 - 104, 117), bench.at(160 - 52, 117), bench.at(160, 117 - 52)], [COLOUR.white, COLOUR.lightGrey, COLOUR.lightGrey]);
  // A step: the message says another waypoint, and the view is round that.
  bench.send(planned(review(0)));
  assert.equal(bench.text(4, 95, 226, COLOUR.black), 'PLAN: AAAAA');
  assert.ok(square(160, 117) && square(160, Math.round(117 - (40 / 80) * 104)), 'B is above now');
});

test('the range keys work on the plan, and the aircraft is where it is when it comes into view', () => {
  const bench = new Bench();
  bench.send(planned(review(1), { trackTrue: 90 }));
  bench.press('KEY4', 'KEY2', 'KEY2'); // 320 miles
  assert.equal(bench.text(206, 4, 72, COLOUR.black), 'RNG: 320');
  // 160 miles to the south is half the ring down. The aeroplane is thirteen pixels across and points to the east.
  const [x, y] = screenOf(180, 160, { ...NORTH_UP, range: 320 });
  assert.equal(bench.at(x, y), COLOUR.white);
  assert.ok(bench.count(COLOUR.white, Math.round(x) - 6, Math.round(y) - 7, Math.round(x) + 7, Math.round(y) + 7) > 25);
});

test('the plan can be looked at without a position, and with no plan the view stays round the aircraft', () => {
  const bench = new Bench();
  bench.send(planned(review(1), { position: null, trackTrue: null, trackMag: null, groundSpeedKt: null }));
  bench.press('KEY4');
  assert.equal(bench.text(4, 95, 226, COLOUR.black), 'PLAN: BBBBB');
  assert.equal(bench.at(206, 117), COLOUR.white, 'the leg from B to C');
  assert.equal(bench.count(COLOUR.white, 64, 107, 100, 126), 0, 'and no box across the middle that says there is no position');
  bench.send({ ...FLYING, review: review(null, { waypoints: [] }) });
  assert.equal(bench.text(4, 95, 226, COLOUR.black), 'PLAN: ---');
  assert.equal(bench.at(160, 117), COLOUR.white, 'the aircraft is in the middle');
});

test('a plan that is not the active one is drawn in cyan dashes, and a discontinuity has no line', () => {
  const bench = new Bench();
  bench.send({ ...FLYING, route: null, review: review(1, { active: false }) });
  bench.press('KEY4', 'KEY3'); // 40 miles: C is 130 pixels to the right, and between the rings there is nothing but the leg
  const between = (): number[] => Array.from({ length: 44 }, (_each, i) => bench.at(216 + i, 117));
  assert.ok(between().includes(COLOUR.cyan) && between().includes(COLOUR.black), 'dashes');
  assert.equal(between().includes(COLOUR.white), false);
  bench.send({ ...FLYING, route: null, review: review(1, { active: false, waypoints: [A, { ...B, endsHere: true }, C] }) });
  assert.deepEqual([...new Set(between())], [COLOUR.black], 'nothing leads on from B');
  bench.send(planned(review(1, { waypoints: [A, { ...B, endsHere: true }, C] }), { route: { waypoints: [A, { ...B, endsHere: true }, C], active: null } }));
  assert.deepEqual([...new Set(between())], [COLOUR.black], 'nor in the active plan');
  assert.equal(bench.at(160, 140), COLOUR.white, 'and from A to B there is a leg');
});

test('the magenta leg begins where the sender says that it does', () => {
  const bench = new Bench();
  const start = advance(HERE, 270, 7);
  const to = { ident: 'TOTOT', position: advance(HERE, 90, 50) };
  bench.send({ ...FLYING, active: { ident: to.ident, position: to.position, distanceNm: 50, bearingMag: 78, desiredTrackMag: 78, crossTrackNm: 0, from: start }, route: { waypoints: [A, to], active: 1 } });
  bench.press('KEY3', 'KEY3'); // 20 miles
  // Seven miles behind the aircraft is 48 pixels below it.
  const [, startY] = screenOf(270, 7, { ...TRACK_UP, range: 20 });
  // It is three pixels wide. The white line of the track runs down its middle from the aircraft on.
  assert.deepEqual([bench.at(159, 40), bench.at(161, 40)], [COLOUR.magenta, COLOUR.magenta]);
  assert.equal(bench.at(160, startY - 4), COLOUR.magenta);
  assert.equal(bench.at(160, startY + 6), COLOUR.black, 'and not from A, which lies far to the north');
});

test('an arc is drawn as an arc, magenta where it is flown and white where it is not, and a holding pattern as a ring', () => {
  const bench = new Bench();
  // Track up is east. Ten miles round a place that lies ahead: from abeam on the left, to the right, to beyond it on the right.
  const centre = advance(HERE, 90, 12);
  const [start, end] = [advance(centre, 0, 10), advance(centre, 180, 10)];
  const way = [{ to: end, arc: { center: centre, turn: 'R' as const } }];
  const plan = [{ ident: 'START', position: start, way }, { ident: 'ENDDD', position: end }];
  const at = (bearing: number, miles: number): [number, number] => {
    // From the centre of the arc to the aircraft's own coordinates: so far ahead and so far to the right.
    const [ahead, right] = [12 + miles * Math.cos(((bearing - 90) * Math.PI) / 180), miles * Math.sin(((bearing - 90) * Math.PI) / 180)];
    return [Math.round(160 + (right / 40) * 136), Math.round(156 - (ahead / 40) * 136)];
  };
  bench.send({ ...FLYING, active: { ident: 'ENDDD', position: end, distanceNm: 16, bearingMag: 100, desiredTrackMag: 90, crossTrackNm: 0, from: start, way }, route: { waypoints: plan, active: 1 } });
  while (bench.unit.rangeNm > 40) bench.press('KEY3');
  while (bench.unit.rangeNm < 40) bench.press('KEY2');
  const near = ([x, y]: [number, number], colour: number): boolean => bench.count(colour, x - 2, y - 2, x + 2, y + 2) > 0;
  // The middle of the arc lies to the east of its centre: twenty-two miles ahead. The names and the line of the track are elsewhere.
  for (const bearing of [40, 65, 115, 140]) assert.ok(near(at(bearing, 10), COLOUR.magenta), `on the arc in the direction ${bearing}`);
  for (const [bearing, miles] of [[40, 6], [140, 6], [65, 5]] as const) assert.ok(!near(at(bearing, miles), COLOUR.magenta), `not inside it at ${bearing}`);
  // Between the two waypoints there is no straight line.
  assert.ok(!near(at(0, 5), COLOUR.magenta) && !near(at(180, 5), COLOUR.magenta));

  // The same arc further on in the plan, and a pattern at the waypoint being flown to.
  const hold = [{ to: advance(start, 0, 4), arc: { center: advance(start, 0, 2), turn: 'L' as const } }, { to: advance(advance(start, 0, 4), 270, 8) }, { to: advance(start, 270, 8), arc: { center: advance(advance(start, 0, 2), 270, 8), turn: 'L' as const } }, { to: start }];
  const from = advance(start, 270, 30);
  const active = { ident: 'START', position: start, distanceNm: 13, bearingMag: 40, desiredTrackMag: 78, crossTrackNm: 0, from };
  bench.send({ ...FLYING, active, route: { waypoints: [{ ident: 'START', position: start, way, hold }, { ident: 'ENDDD', position: end }], active: 0 } });
  for (const bearing of [40, 65, 115, 140]) assert.ok(near(at(bearing, 10), COLOUR.white) && !near(at(bearing, 10), COLOUR.magenta), `white at ${bearing}`);
  // The far side of the pattern lies four miles further to the left than its inbound leg, which the leg being flown covers.
  const side = (ahead: number, left: number): [number, number] => [Math.round(160 - (left / 40) * 136), Math.round(156 - (ahead / 40) * 136)];
  assert.ok(near(side(8, 14), COLOUR.white), 'its outbound leg, white');
  assert.ok(near(side(8, 10), COLOUR.magenta), 'its inbound leg under the active one');
  // In the pattern it is the ring that is magenta.
  bench.send({ ...FLYING, active: { ...active, from: start, way: hold }, route: { waypoints: [{ ident: 'START', position: start, way, hold }, { ident: 'ENDDD', position: end }], active: 0 } });
  assert.ok(near(side(8, 14), COLOUR.magenta) && near(side(8, 10), COLOUR.magenta), 'both sides of it');
  // The wind makes the pattern that is flown another than the one that was drawn: a mile wider here. Only the one that is flown is there.
  const wider = [{ to: advance(start, 0, 6), arc: { center: advance(start, 0, 3), turn: 'L' as const } }, { to: advance(advance(start, 0, 6), 270, 8) }, { to: advance(start, 270, 8), arc: { center: advance(advance(start, 0, 3), 270, 8), turn: 'L' as const } }, { to: start }];
  bench.send({ ...FLYING, active: { ...active, from: start, way: wider }, route: { waypoints: [{ ident: 'START', position: start, way, hold }, { ident: 'ENDDD', position: end }], active: 0 } });
  assert.ok(near(side(8, 16), COLOUR.magenta), 'its outbound leg, two miles further out');
  assert.ok(!near(side(8, 14), COLOUR.white) && !near(side(8, 14), COLOUR.magenta), 'and nothing where it was drawn before');
  // A procedure turn can begin and end at the same waypoint. It begins with the straight way out, and the pattern that comes after it is still to be seen.
  const turn = [{ to: advance(start, 270, 12) }, { to: advance(advance(start, 270, 12), 180, 3) }, { to: start }];
  bench.send({ ...FLYING, active: { ...active, from: start, way: turn }, route: { waypoints: [{ ident: 'START', position: start, way, hold }, { ident: 'ENDDD', position: end }], active: 0 } });
  assert.ok(near(side(8, 14), COLOUR.white), 'the pattern is white while the turn is flown');
  // A plan that is not the active one has them in dashes of its own colour: the arc, and the pattern by itself.
  const other = (waypoints: Array<{ ident: string; position: Position; way?: typeof way; hold?: typeof hold }>): number => {
    bench.send({ ...FLYING, route: null, review: { active: false, waypoints, centre: null } });
    return bench.count(COLOUR.cyan);
  };
  bench.press('KEY4');
  const [bare, withArc, withRing] = [other([{ ident: 'START', position: start }]), other([{ ident: 'START', position: start, way }, { ident: 'ENDDD', position: end }]), other([{ ident: 'START', position: start, hold }])];
  assert.ok(withArc > bare + 60, `${withArc} cyan with an arc, ${bare} with a name alone`);
  assert.ok(withRing > bare + 60, `${withRing} cyan with a pattern, ${bare} with a name alone`);
});

// ------------------------------------------------------------------ sensors

const target = (more: Partial<TrafficTarget>): TrafficTarget => ({ id: 1, distanceNm: 5, bearingRelative: 0, relativeAltitudeFt: 0, trend: 'level', threat: 'other', ...more });

/** Sensors that a test fills by hand. */
function sensors(): Sensors & { data: TrafficData; strikes: LightningStrike[]; radar: RadarPicture | null; now: number; switched: string[] } {
  const made = {
    data: { mode: 'ta-ra', headingTrue: 90, targets: [] } as TrafficData, strikes: [] as LightningStrike[], radar: null as RadarPicture | null, now: 10_000_000, switched: [] as string[],
    traffic: { read: () => made.data, select: (mode: string) => made.switched.push(mode) },
    weather: { read: () => ({ now: made.now, radar: made.radar, strikes: made.strikes }) },
  };
  return made as unknown as ReturnType<typeof sensors>;
}

test('traffic lies over the map where it is, up to forty miles, and OVLY takes it off', () => {
  const wires = sensors();
  // The nose points to 80 true on a track of 90: ten degrees to the left on the screen.
  wires.data = { mode: 'ta-ra', headingTrue: 80, targets: [target({ distanceNm: 20, bearingRelative: 40, threat: 'ra', relativeAltitudeFt: 300 })] };
  const bench = new Bench({ sensors: wires });
  bench.press('KEY3'); // 40 miles
  const [x, y] = screenOf(120, 20, { ...TRACK_UP, range: 40 });
  assert.deepEqual([bench.at(x, y), bench.at(x - 5, y + 5), bench.at(x + 7, y)], [COLOUR.red, COLOUR.red, COLOUR.black], 'a square eleven pixels across');
  bench.press('KEY2');
  assert.equal(bench.count(COLOUR.red), 0, 'at 80 miles the set-up page leaves traffic out');
  bench.press('KEY3', 'KEY5', 'KEY3', 'KEY5');
  assert.equal(bench.count(COLOUR.red), 0, 'taken off with OVLY, TRFC, SAVE & EXIT');
  assert.equal(bench.store.get('map.overlays'), 'plan storm');
  bench.press('KEY5', 'KEY3', 'MAP');
  assert.equal(bench.count(COLOUR.red), 0, 'a choice that is not saved is not kept');
});

test('lightning lies over the map as red bolts, large ones close up, and not in the plan', () => {
  const wires = sensors();
  const bench = new Bench({ sensors: wires });
  const where = advance(HERE, 90, 30);
  wires.strikes = [{ ...where, at: wires.now - 1000 }];
  bench.advance(1100);
  const [x, y] = screenOf(90, 30, { ...TRACK_UP, range: 80 });
  const near = (reach: number): number => bench.count(COLOUR.red, Math.round(x) - reach, Math.round(y) - reach, Math.round(x) + reach, Math.round(y) + reach);
  assert.ok(near(7) > 10 && bench.count(COLOUR.red) === near(7), 'one bolt, five pixels wide and eleven high');
  bench.press('KEY4');
  assert.equal(bench.count(COLOUR.red, 30, 20, 260, 200), 0);
});

// -------------------------------------------------------------------- TRFC

test('the traffic page: the symbols at their places from the nose, their tags and arrows, and the words round them', () => {
  const wires = sensors();
  wires.data = {
    mode: 'ta-ra', headingTrue: 200,
    targets: [
      target({ id: 1, distanceNm: 6, bearingRelative: 90, relativeAltitudeFt: 1200, threat: 'other' }),
      target({ id: 2, distanceNm: 5, bearingRelative: 270, relativeAltitudeFt: -400, threat: 'proximate', trend: 'down' }),
      target({ id: 3, distanceNm: 3, bearingRelative: 0, relativeAltitudeFt: 200, threat: 'ta', trend: 'up' }),
      target({ id: 4, distanceNm: 4, bearingRelative: 180, relativeAltitudeFt: -100, threat: 'ra' }),
    ],
  };
  const bench = new Bench({ sensors: wires });
  bench.press('TRFC');
  const place = (bearing: number, miles: number): [number, number] => screenOf(bearing, miles, { x: 160, y: 156, up: 0, ring: 136, range: 10 }).map(Math.round) as [number, number];
  const { white, yellow, red, cyan, black } = COLOUR;
  const [ox, oy] = place(90, 6);
  assert.deepEqual([bench.at(ox - 6, oy), bench.at(ox, oy), bench.at(ox, oy - 6)], [white, black, white], 'other: an open diamond');
  assert.equal(bench.text(oy - 16, ox - 14, ox + 14, white, SMALL), '+12');
  const [px, py] = place(270, 5);
  assert.deepEqual([bench.at(px, py), bench.at(px + 6, py), bench.at(px + 5, py + 5)], [white, white, black], 'proximate: a solid one');
  assert.equal(bench.text(py + 8, px - 14, px + 14, white, SMALL), '-04');
  assert.equal(bench.at(px + 11, py + 4), white, 'going down: the arrow\'s point is at the bottom');
  assert.deepEqual([bench.at(px + 9, py + 2), bench.at(px + 9, py - 2)], [white, black]);
  const [tx, ty] = place(0, 3);
  assert.deepEqual([bench.at(tx, ty), bench.at(tx + 5, ty), bench.at(tx + 5, ty + 5)], [yellow, yellow, black], 'TA: a yellow disc');
  const [rx, ry] = place(180, 4);
  assert.deepEqual([bench.at(rx, ry), bench.at(rx + 5, ry + 5)], [red, red], 'RA: a red square');
  assert.deepEqual([bench.text(11, 3, 62, cyan), bench.text(207, 2, 60, cyan), bench.text(221, 3, 80, cyan)], ['NORMAL', 'TA/RA', 'RNG: 10nm']);
  assert.deepEqual(bench.lit, ['TRFC', 'MODE', 'RNG_UP', 'RNG_DOWN', 'VIEW']);
  assert.equal(bench.at(160, 156), cyan, 'one\'s own aircraft');
  // The inner ring is two miles at every range.
  assert.equal(bench.at(160 + Math.round((2 / 10) * 136), 156), cyan);
  bench.press('KEY3');
  assert.equal(bench.at(160 + Math.round((2 / 5) * 136), 156), cyan);
  assert.equal(bench.text(221, 3, 80, cyan), 'RNG: 5nm');
});

test('a threat beyond the range is drawn at the edge, and one that is none is not', () => {
  const wires = sensors();
  wires.data = { mode: 'ta-ra', headingTrue: 0, targets: [target({ distanceNm: 14, bearingRelative: 45, threat: 'ta' }), target({ id: 2, distanceNm: 14, bearingRelative: 315, threat: 'proximate' })] };
  const bench = new Bench({ sensors: wires });
  bench.press('TRFC');
  const [x, y] = screenOf(45, 10, { x: 160, y: 156, up: 0, ring: 136, range: 10 });
  assert.equal(bench.at(x, y), COLOUR.yellow);
  assert.equal(bench.count(COLOUR.white, 20, 20, 120, 120), 0);
});

test('VIEW steps the volume, and a threat is shown whatever it is; MODE gives altitudes in place of differences', () => {
  const wires = sensors();
  wires.data = {
    mode: 'ta-ra', headingTrue: 0,
    targets: [target({ id: 1, distanceNm: 6, bearingRelative: 90, relativeAltitudeFt: 5000 }), target({ id: 2, distanceNm: 6, bearingRelative: 270, relativeAltitudeFt: -5000 }), target({ id: 3, distanceNm: 6, bearingRelative: 0, relativeAltitudeFt: 5000, threat: 'ta' })],
  };
  const bench = new Bench({ sensors: wires, altitudeFt: 12_300 });
  bench.press('TRFC');
  const seen = (): string => `${bench.text(11, 3, 110, COLOUR.cyan)}: ${bench.at(160 + 0.6 * 136 - 6, 156) === COLOUR.white ? 'above ' : ''}${bench.at(160 - 0.6 * 136 + 6, 156) === COLOUR.white ? 'below ' : ''}${bench.at(160, 156 - 0.6 * 136) === COLOUR.yellow ? 'threat' : ''}`;
  const steps = [seen()];
  for (let i = 0; i < 4; i++) steps.push(bench.press('KEY4') && seen());
  assert.deepEqual(steps, ['NORMAL: threat', 'ABOVE: above threat', 'BELOW: below threat', 'UNRESTRICTED: above below threat', 'NORMAL: threat']);
  bench.press('KEY1');
  assert.equal(bench.text(37, 3, 60, COLOUR.cyan), 'FL:123');
  assert.equal(bench.text(Math.round(156 - 0.6 * 136) - 15, 140, 180, COLOUR.yellow, SMALL), '173', 'five thousand feet above 12,300');
});

test('a threat without a bearing is written out, and the outer knob sets what the computer does', () => {
  const wires = sensors();
  wires.data = { mode: 'ta-ra', headingTrue: 0, targets: [target({ distanceNm: 4.5, bearingRelative: null, threat: 'ra', relativeAltitudeFt: 1200 }), target({ id: 2, distanceNm: 9, bearingRelative: null, threat: 'other' })] };
  const bench = new Bench({ sensors: wires });
  bench.press('TRFC');
  assert.equal(bench.text(5, 214, 275, COLOUR.red), 'RA 4.5NM');
  assert.equal(bench.text(6, 276, 300, COLOUR.red, SMALL), '+12');
  assert.equal(bench.count(COLOUR.white, 214, 0, 319, 30), 0, 'the other one is no threat, and is left out');
  bench.unit.control({ control: 'OUTER', action: 'turn', steps: -1 });
  bench.unit.control({ control: 'OUTER', action: 'turn', steps: -1 });
  bench.unit.control({ control: 'OUTER', action: 'turn', steps: -1 });
  bench.unit.control({ control: 'OUTER', action: 'turn', steps: 2 });
  assert.deepEqual(wires.switched, ['on', 'standby', 'test', 'test', 'standby'], 'told where it stands to begin with; then TST, SBY, ON from the top, one at a time, with an end at each side');
});

// ---------------------------------------------------------------------- WX

test('WX steps between the Stormscope and the datalink page, and other keys lead away', () => {
  const bench = new Bench({ sensors: sensors(), terrain: flat(100) });
  bench.press('WX');
  assert.deepEqual([bench.unit.page, bench.text(4, 4, 100, COLOUR.yellow)], ['wx', 'STRIKE MODE']);
  bench.press('WX');
  assert.equal(bench.text(5, 44, 90, COLOUR.blue), 'MODE:');
  bench.press('WX');
  assert.equal(bench.text(4, 4, 100, COLOUR.yellow), 'STRIKE MODE');
  bench.press('TERR');
  assert.equal(bench.unit.page, 'terrain');
  bench.press('AUX');
  assert.equal(bench.unit.page, 'aux');
  bench.press('TRFC');
  assert.equal(bench.unit.page, 'traffic');
  bench.press('MAP');
  assert.equal(bench.unit.page, 'map');
});

test('the Stormscope: a cross for each strike in its direction from the nose, a plus in cell mode, and the joystick clears', () => {
  const wires = sensors();
  const strike = (bearing: number, miles: number, ago = 1000): LightningStrike => ({ ...advance(HERE, bearing, miles), at: wires.now - ago });
  // Two within five miles of each other 60 miles ahead, one alone 60 miles to the right.
  wires.strikes = [strike(90, 60), strike(90, 64.5), strike(180, 60)];
  const bench = new Bench({ sensors: wires });
  bench.press('WX');
  const view = { x: 160, y: 117, up: 90, ring: 105, range: 100 };
  const [ax, ay] = screenOf(90, 60, view).map(Math.round) as [number, number];
  const [rx, ry] = screenOf(180, 60, view).map(Math.round) as [number, number];
  assert.deepEqual([bench.at(rx, ry), bench.at(rx + 2, ry + 2), bench.at(rx + 2, ry - 2), bench.at(rx + 2, ry)], [COLOUR.white, COLOUR.white, COLOUR.white, COLOUR.black], 'an x five pixels across');
  assert.equal(bench.at(ax, ay), COLOUR.white);
  assert.equal(bench.text(220, 190, 300, COLOUR.yellow), 'STRIKE RATE: 1', 'three in three minutes');
  // The ring of 25 miles is whole and has its number at the bottom.
  assert.equal(bench.at(160 - Math.round((25 / 100) * 105), 117), COLOUR.green);
  bench.press('KEY1');
  assert.equal(bench.text(4, 4, 100, COLOUR.yellow), 'CELL MODE');
  assert.deepEqual([bench.at(ax, ay), bench.at(ax + 2, ay), bench.at(ax, ay + 2), bench.at(ax + 2, ay + 2)], [COLOUR.white, COLOUR.white, COLOUR.white, COLOUR.black], 'a plus where there are two');
  assert.equal(bench.at(rx, ry), COLOUR.black, 'and nothing for the one that is alone');
  bench.press('JOY_UP');
  assert.equal(bench.at(ax, ay), COLOUR.black, 'cleared');
  wires.now += 5000;
  wires.strikes = [...wires.strikes, strike(90, 60, 100)];
  bench.press('KEY1');
  bench.advance(1100);
  assert.equal(bench.at(ax, ay), COLOUR.white, 'what comes after is shown');
  assert.deepEqual(bench.lit, ['WX', 'MODE', 'RNG_UP', 'RNG_DOWN', 'VIEW']);
});

test('the view ahead has the aircraft at the bottom and leaves out what is beside and behind', () => {
  const wires = sensors();
  wires.strikes = [90, 130, 160, 270].map((bearing) => ({ ...advance(HERE, bearing, 40), at: wires.now - 1000 }));
  const bench = new Bench({ sensors: wires });
  bench.press('WX', 'KEY4');
  const view = { x: 160, y: 218, up: 90, ring: 209, range: 100 };
  const drawn = [90, 130, 160, 270].map((bearing) => {
    const [x, y] = screenOf(bearing, 40, view);
    return x > 0 && x < 320 && y > 0 && y < 215 && bench.at(x, y) === COLOUR.white;
  });
  assert.deepEqual(drawn, [true, true, false, false], 'sixty degrees to either side of the nose');
});

test('a strike nearer than 25 miles turns the bolt in the column red', () => {
  const wires = sensors();
  const bench = new Bench({ sensors: wires });
  const bolt = (colour: number): number => bench.count(colour, 3, 121, 18, 184);
  assert.equal(bolt(COLOUR.red), 0);
  wires.strikes = [{ ...advance(HERE, 10, 26), at: wires.now }];
  bench.advance(1100);
  assert.equal(bolt(COLOUR.red), 0);
  wires.strikes = [{ ...advance(HERE, 10, 24), at: wires.now }];
  bench.advance(1100);
  assert.ok(bolt(COLOUR.red) > 10);
});

/** A picture whose rain is of one level in the cells for which `at` says so. */
function picture(at: (lat: number, lon: number) => number, issuedAt: number): RadarPicture {
  const [rows, columns, cellDegrees, south, west] = [100, 100, 0.04, HERE.lat - 2, HERE.lon - 2];
  const levels = new Uint8Array(rows * columns);
  for (let i = 0; i < levels.length; i++) levels[i] = at(south + (Math.floor(i / columns) + 0.5) * cellDegrees, west + ((i % columns) + 0.5) * cellDegrees);
  return { issuedAt, south, west, cellDegrees, rows, columns, levels };
}

test('the radar picture: four colours, north up round the aircraft, its age, and hatching where no radar sees', () => {
  const wires = sensors();
  // Rain of each level in one quarter of the sky, and none within ten miles or so of the aircraft.
  wires.radar = picture((lat, lon) => (Math.hypot(lat - HERE.lat, lon - HERE.lon) < 0.2 ? 0 : lat > HERE.lat ? (lon > HERE.lon ? 1 : 2) : lon > HERE.lon ? 3 : 4), wires.now - 7 * 60_000 - 5000);
  const bench = new Bench({ sensors: wires });
  bench.press('WX', 'WX');
  const at = (bearing: number, miles: number): number => bench.at(...screenOf(bearing, miles, { ...NORTH_UP, range: 80 }));
  assert.deepEqual([at(35, 45), at(325, 45), at(145, 45), at(215, 45), at(80, 5)], [COLOUR.green, COLOUR.yellow, COLOUR.red, COLOUR.magenta, COLOUR.black]);
  assert.equal(bench.text(215, 268, 316, COLOUR.black, SMALL), '7 mins');
  assert.equal(bench.text(221, 40, 72, COLOUR.blue), '80');
  // At 320 miles the picture's edge is in view: two degrees to the north, and beyond it the hatching.
  bench.press('KEY2', 'KEY2');
  assert.ok(bench.count(COLOUR.darkGrey, 100, 30, 220, 60) > 300);
  assert.deepEqual(bench.lit, ['WX', 'RNG_UP', 'RNG_DOWN', 'OVLY'], 'the picture has no modes and one view, and lightning can be laid over it');
});

test('a weather receiver without a picture has no age to give', () => {
  const bench = new Bench({ sensors: sensors() });
  bench.press('WX', 'WX');
  assert.equal(bench.text(215, 268, 316, COLOUR.black, SMALL), '--');
  assert.equal(bench.count(COLOUR.darkGrey, 100, 30, 220, 200), 0);
});

test('where nothing hears lightning there is no Stormscope: WX is the datalink page alone, and nothing offers a storm', () => {
  const wires = sensors();
  const hears = (strikes: LightningStrike[] | null): void => void ((wires as { strikes: LightningStrike[] | null }).strikes = strikes);
  /** The page of WX that is shown, and whether OVLY offers anything on it: there is no flight plan, so that can only be the storm. */
  const shown = (bench: Bench): [string, boolean] => [bench.text(4, 4, 100, COLOUR.yellow) === 'STRIKE MODE' ? 'stormscope' : bench.text(5, 44, 90, COLOUR.blue) === 'MODE:' ? 'nexrad' : 'neither', bench.lit.includes('OVLY')];
  /** The frames of the column at the left edge, which has one for everything that is installed. */
  const icons = (bench: Bench): number => [185, 169, 153, 137, 121].filter((top) => Array.from({ length: 17 }, (_, x) => bench.at(2 + x, top)).every((colour) => colour === COLOUR.white)).length;
  hears(null);
  const bench = new Bench({ sensors: wires });
  assert.deepEqual(shown(bench.press('WX')), ['nexrad', false]);
  assert.deepEqual(shown(bench.press('WX')), ['nexrad', false], 'WX has nothing to step to');
  const without = icons(bench);
  hears([]);
  bench.advance(1100);
  assert.deepEqual([shown(bench), icons(bench)], [['nexrad', true], without + 1], 'with a Stormscope there is one thing more in the column, and to lay over the rain');
  assert.deepEqual(shown(bench.press('WX')), ['stormscope', false]);
  // It is taken out while its page is shown: the page that is left comes up.
  hears(null);
  bench.advance(1100);
  assert.deepEqual(shown(bench), ['nexrad', false]);
});

test('the traffic computer of another simulator is told where the switch stands', () => {
  const first = sensors();
  const wires = { traffic: first.traffic, weather: null } as { traffic: Sensors['traffic']; weather: Sensors['weather'] };
  const bench = new Bench({ sensors: wires });
  bench.press('TRFC');
  bench.unit.control({ control: 'OUTER', action: 'turn', steps: -1 });
  assert.deepEqual(first.switched, ['on', 'standby']);
  const second = sensors();
  wires.traffic = second.traffic;
  bench.advance(50);
  bench.advance(50);
  assert.deepEqual([second.switched, first.switched.length], [['standby'], 2], 'once, and not with every step');
  wires.traffic = null;
  bench.advance(50);
  wires.traffic = second.traffic;
  bench.advance(50);
  assert.deepEqual(second.switched, ['standby', 'standby'], 'and again when it comes back');
});

test('a simulator that goes takes its sensors along, and the page that showed them', () => {
  const wires = { ...sensors() } as { traffic: Sensors['traffic']; weather: Sensors['weather'] };
  const bench = new Bench({ sensors: wires });
  bench.press('TRFC');
  assert.equal(bench.unit.page, 'traffic');
  wires.traffic = null;
  bench.advance(50);
  assert.equal(bench.unit.page, 'map');
  bench.press('TRFC');
  assert.equal(bench.unit.page, 'map', 'a function that is not installed cannot be chosen');
  bench.press('WX');
  assert.equal(bench.unit.page, 'wx');
});

// -------------------------------------------------------------------- TERR

test('the bands of the ground proximity system, in their patterns', () => {
  /** What a stretch of ground looks like: the colour, and how much of it is lit. */
  const look = (above: number): string => {
    const counts = new Map<number, number>();
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) counts.set(hazardAt(above, x, y), (counts.get(hazardAt(above, x, y)) ?? 0) + 1);
    const lit = [...counts].filter(([colour]) => colour !== COLOUR.black);
    return lit.length === 0 ? 'black' : lit.map(([colour, count]) => `${{ [COLOUR.red]: 'red', [COLOUR.yellow]: 'yellow', [COLOUR.green]: 'green' }[colour]} 1/${256 / count}`).join(' ');
  };
  assert.deepEqual(
    [2001, 2000, 1000, 999, 0, -500, -501, -1000, -1001, -2000, -2001].map(look),
    ['red 1/2', 'yellow 1/2', 'yellow 1/2', 'yellow 1/4', 'yellow 1/4', 'yellow 1/4', 'green 1/2', 'green 1/2', 'green 1/16', 'green 1/16', 'black'],
  );
});

test('the terrain page: the ground against one\'s own altitude, the altitude, the peaks and the ring\'s miles', () => {
  const bench = new Bench({ terrain: flat(8200), altitudeFt: 8640, headingTrue: 114 });
  bench.press('TERR');
  assert.deepEqual(bench.lit, ['TERR', 'RNG_UP', 'RNG_DOWN', 'VIEW']);
  const inside = (colour: number): number => bench.count(colour, 180, 60, 260, 130);
  assert.ok(inside(COLOUR.yellow) > 1200 && inside(COLOUR.green) === 0, 'four hundred feet below: thin yellow');
  bench.altitudeFt = 5000;
  bench.advance(1100);
  assert.ok(inside(COLOUR.red) > 2500 && inside(COLOUR.yellow) === 0, 'climb');
  bench.altitudeFt = 10_300;
  bench.advance(1100);
  assert.ok(inside(COLOUR.red) + inside(COLOUR.yellow) + inside(COLOUR.green) === 0, 'and far enough above it there is nothing to show');
  assert.equal(bench.text(3, 110, 170, COLOUR.cyan), 'Mag 102', 'the heading, magnetic');
  // The hundreds stand small beside the large thousands; the peaks are 8,200 feet both, red over green.
  assert.equal(bench.text(1, 28, 47, COLOUR.cyan, SMALL), '300');
  assert.equal(bench.text(4, 299, 318, COLOUR.red, SMALL), '200');
  assert.equal(bench.text(25, 299, 318, COLOUR.green, SMALL), '200');
  assert.equal(bench.text(220, 154, 165, COLOUR.white, SMALL), '10', 'ten miles, half of the twenty, set into the inner ring');
  assert.equal(bench.text(220, 3, 90, COLOUR.cyan), 'RNG: 20nm');
  assert.equal(bench.count(COLOUR.white, 1, 218, 68, 231), 0, 'on black: the outer ring does not run through it');
});

test('the sea is black, a lake is as high as it lies, and ground near the height of the airport below is left out', () => {
  const lit = (bench: Bench): number => bench.press('TERR') && bench.count(COLOUR.yellow, 180, 60, 260, 130) + bench.count(COLOUR.green, 180, 60, 260, 130) + bench.count(COLOUR.red, 180, 60, 260, 130);
  assert.equal(lit(new Bench({ terrain: flat(0, true), altitudeFt: 300 })), 0);
  assert.ok(lit(new Bench({ terrain: flat(6200, true), altitudeFt: 6000 })) > 1000);
  const field = airport('KAAA', advance(HERE, 20, 4), 'FIELD');
  const nav = new MemoryNavData({ airports: [{ ...field, place: { ...field.place, elevation: 1200 } }] });
  assert.equal(lit(new Bench({ terrain: flat(1500), altitudeFt: 1700, nav })), 0, 'three hundred feet above the field');
  assert.ok(lit(new Bench({ terrain: flat(1700), altitudeFt: 1700, nav })) > 1000, 'five hundred');
});

test('the view ahead shows a sector of sixty degrees to either side', () => {
  const bench = new Bench({ terrain: flat(9000), altitudeFt: 5000 });
  bench.press('TERR', 'KEY4');
  assert.ok(bench.count(COLOUR.red, 130, 40, 190, 120) > 2000, 'ahead');
  assert.equal(bench.count(COLOUR.red, 0, 190, 110, 233) + bench.count(COLOUR.red, 210, 190, 268, 233), 0, 'beside the aircraft and behind it');
});
