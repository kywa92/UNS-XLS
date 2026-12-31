/**
 * The pictures of the map display in user-manual.html, drawn by the display itself.
 * Used by tools/manual-screens.mjs, which says how a figure is written.
 *
 * One scene serves most of them: the small sample database, a flight plan from RZS by KLAX,
 * KSNA and TRM to KDAL, and the built-in simulator's aircraft over the mountains between KSNA
 * and TRM, with storms and other aircraft that chance has put there from a number that is always
 * the same. The other scene is an approach at KPRC by its DME arc, flown by the unit in clear weather
 * (the made-up one of test/fixtures/approach.ts). So a picture comes out the same every time, wherever
 * the terrain packs are (tools/terrain.mjs). Without them there is no land to draw, and the pictures can
 * neither be made nor compared.
 *
 * What is done before the picture is taken is a list of words:
 *
 *   KEY4, WX, OUTER ...   a control of the map display: a button is pressed, a knob turned by one
 *   unit:R4               a key of the unit
 *   intruder:ahead        the simulator sends an aircraft that will meet this one
 *   run:40                so many seconds go by
 *   noleg                 as the first word: the plan is there, and no leg of it is being flown yet
 *   approach              as the first word: the approach. The unit steers from the first moment on
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';

import { planWaypoint } from '../src/core/fpl/plans.ts';
import { planProcedure, procedureWaypoints } from '../src/core/fpl/procedures.ts';
import { advance, bearingTrue } from '../src/core/geo/course.ts';
import { MemoryNavData } from '../src/core/mfd/navdb/navdata.ts';
import { FlightModel } from '../src/core/sim/flight-model.ts';
import { InternalLink } from '../src/host/simlink/internal.ts';
import { openMapStore } from '../src/host/terrain/store.ts';
import { UnitHost } from '../src/host/unit-host.ts';
import { approachNav, DRK, KPRC } from '../test/fixtures/approach.ts';
import { fixtureNav } from '../test/fixtures/nav.ts';
import { airport, place } from '../test/mfd/support/display.ts';
import { choice } from '../test/support/approach.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packs = path.join(root, 'data', 'map');
const START = Date.UTC(2026, 11, 29, 20, 15, 30);
const ROUTE = ['RZS', 'KLAX', 'KSNA', 'TRM', 'KDAL'];
const STEP_S = 0.05;

/** Whether this computer has what the pictures are drawn from. */
export const canDrawMaps = existsSync(path.join(packs, 'terrain-us.sqlite')) && existsSync(path.join(packs, 'terrain-world.sqlite')) && existsSync(path.join(packs, 'lines.json'));

let map = null;

/** The plan from RZS to KDAL, and an aircraft on its way from KSNA to TRM. */
function routeScene(withLeg) {
  const nav = fixtureNav();
  const record = (ident) => {
    const found = nav.find(ident, { lat: 33.9, lon: -118 })[0];
    if (found === undefined) throw new Error(`the sample database has no ${ident}`);
    return found;
  };
  const route = ROUTE.map(record);
  const [from, to] = [record('KSNA'), record('TRM')];
  const course = bearingTrue(from.position, to.position);
  const card = new MemoryNavData({
    airports: nav.nearestAirports(from.position, { most: 20, withinNm: 200, runwayFt: 0 }).map((each) => ({ ...airport(each.ident, each.position, each.name ?? ''), towered: each.ident !== 'KRAL' })),
    places: ['TRM', 'RZS'].map(record).map((each) => place('vor', each.ident, each.position, { navaidClass: 'VTHW' })),
    info: { source: 'SAMPLE', cycle: '2613', coverage: 'US', effective: null, expires: null },
  });

  const link = new InternalLink({
    model: new FlightModel({ position: advance(from.position, course, 30), altitudeFt: 8000, headingTrue: course, tasKt: 240, windFromTrue: 270, windKt: 20, variationEast: 12, startTime: START }),
    world: { seed: 12, weather: 'scattered', traffic: 'normal' },
  });
  return {
    nav, card, link,
    begin: ({ system }) => {
      system.plans.replace('active', route.map(planWaypoint));
      if (withLeg) system.flyLeg(from, to);
    },
  };
}

/** The approach by VOR to runway 12 at KPRC, and an aircraft on its way to where the arc begins. */
function approachScene() {
  const nav = approachNav();
  const option = choice(nav, 'KPRC', 'VOR', 'D259J');
  const { record, waypoints } = planProcedure(nav, 'KPRC', option, procedureWaypoints(nav, 'KPRC', option));
  const start = advance(waypoints[0].position, 215, 7);
  const course = bearingTrue(start, waypoints[0].position);
  const link = new InternalLink({
    model: new FlightModel({ position: start, altitudeFt: 9000, headingTrue: course, tasKt: 150, windFromTrue: 250, windKt: 12, variationEast: 14, startTime: START }),
    world: { seed: 12, weather: 'clear', traffic: 'none' },
  });
  return {
    nav, link,
    card: new MemoryNavData({
      airports: [airport('KPRC', KPRC.position, 'PRESCOTT')],
      places: [place('vor', 'DRK', DRK.position, { navaidClass: 'VTHW' })],
      info: { source: 'SAMPLE', cycle: '2613', coverage: 'US', effective: null, expires: null },
    }),
    begin: (cdu) => {
      cdu.system.plans.setProcedure('active', 'approach', record, waypoints);
      cdu.system.directToPlan(0);
      cdu.setSteering(true);
    },
  };
}

/** The display's screen after these words, as a PNG. */
export function mapPicture(words) {
  map ??= openMapStore(packs, (message) => console.error(message));
  const [first, ...rest] = words;
  const { nav, card, link, begin } = first === 'approach' ? approachScene() : routeScene(first !== 'noleg');
  if (first === 'approach' || first === 'noleg') words = rest;

  let now = START;
  const host = new UnitHost({ now: () => now, wallNow: () => now, selfTestMs: 0, nav, terrain: map.terrain, map: { card, borders: map.borders, quickStart: true } });
  // Run by this scene's own clock and not by the link's, so that every picture is of the same moment.
  link.report('live', '', { simulator: 'built-in simulator', address: null });
  host.setSimLink(link);
  const run = (seconds) => {
    for (let i = 0; i < Math.round(seconds / STEP_S); i++) {
      now += STEP_S * 1000;
      link.world.step(STEP_S);
      link.send();
      host.step();
    }
  };
  run(1);
  host.cdu.system.initialized = true;
  begin(host.cdu);
  run(2);
  const { map: gauge } = host;
  for (const word of words) {
    const [kind, value] = word.includes(':') ? word.split(':') : ['', word];
    if (kind === 'unit') host.cdu.press(value);
    else if (kind === 'intruder') link.world.command({ do: 'intruder', from: value });
    else if (kind === 'run') run(Number(value));
    else if (!gauge.panel.controls.some(({ id }) => id === value)) throw new Error(`"${word}" is no control of the map display`);
    else if (gauge.panel.controls.find(({ id }) => id === value).kind === 'knob') gauge.control({ control: value, action: 'turn', steps: 1 });
    else for (const action of ['down', 'up']) gauge.control({ control: value, action });
    host.step();
  }
  run(1.2);
  const picture = png(gauge.frame());
  host.stop();
  return picture;
}

// --------------------------------------------------------------------- PNG

const TABLE = Array.from({ length: 256 }, (_each, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  let crc = 0xffffffff;
  for (const byte of body) crc = TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
  length.writeUInt32BE(data.length);
  sum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, body, sum]);
}

/** A frame of at most sixteen colours as a PNG of four bits to a pixel. */
function png({ width, height, pixels, palette }) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([4, 3, 0, 0, 0], 8);
  const stride = Math.ceil(width / 2) + 1;
  const rows = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rows[y * stride + 1 + (x >> 1)] |= pixels[y * width + x] << (x & 1 ? 0 : 4);
  const colours = Buffer.from(palette.flatMap((colour) => [1, 3, 5].map((at) => Number.parseInt(colour.slice(at, at + 2), 16))));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('PLTE', colours), chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/** The pixels of a PNG made by png(): two programs may pack the same picture differently, so pictures are compared by what they show. */
function shown(file) {
  const data = [];
  for (let at = 8; at + 8 <= file.length; ) {
    const length = file.readUInt32BE(at);
    if (file.toString('latin1', at + 4, at + 8) === 'IDAT') data.push(file.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  return inflateSync(Buffer.concat(data));
}

export function samePicture(one, other) {
  try {
    return shown(one).equals(shown(other));
  } catch {
    return false;
  }
}
