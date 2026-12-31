/**
 * The TERR function: the ground round the aircraft, coloured by how high it stands to it,
 * in the manner of a ground proximity warning system. The bands:
 *
 *   more than 2,000 ft above the aircraft     red, dense
 *   1,000 to 2,000 ft above                   yellow, dense
 *   500 ft below to 1,000 ft above            yellow, thin
 *   500 to 1,000 ft below                     green, dense
 *   1,000 to 2,000 ft below                   green, thin
 *   lower than that, and the sea              black
 *
 * Ground that is no more than 400 ft higher than the nearest airport is left
 * black, so that the field one lands on is not a warning. It warns of nothing: no caution or
 * warning is worked out here.
 *
 * Pure: no Node, no browser.
 */

import type { Position } from '../../geo/position.ts';
import { distanceNm } from '../../geo/position.ts';
import { groundFeet, isWater, NO_TERRAIN } from '../../terrain/terrain.ts';
import { drawText, textWidth } from '../glass/font.ts';
import type { FrameBuffer } from '../glass/frame.ts';
import { drawArc, drawCircle, drawLine } from '../glass/shapes.ts';
import { Projection } from '../mapcore/projection.ts';
import { drawBigNumber } from './big-digits.ts';
import { BOLD, SMALL, TINY } from './font.ts';
import { drawAeroplane } from './icons.ts';
import { course } from './map-page.ts';
import { drawPlanAlone } from './map.ts';
import { drawLegend, Overlays } from './overlays.ts';
import { COLOUR } from './panel.ts';
import { planOf } from './plan.ts';
import type { ButtonEvent, FunctionPage, PowerLabels, Shared } from './shared.ts';
import { walkGround } from './topography.ts';
import { drawTraffic, noseOn, NORMAL_VOLUME } from './traffic-page.ts';
import { drawLightning } from './weather-page.ts';

const RANGES = [5, 10, 20, 40, 80, 160, 320] as const;
const FIRST_RANGE = 20;
const VIEWS = { full: { origin: [160, 156], ring: 136 }, ahead: { origin: [160, 205], ring: 180 } } as const;
/** Ground this little above the nearest airport is not shown, within this distance of it. */
const FIELD_FEET = 400;
const FIELD_NM = 15;

/** What ground so many feet above the aircraft (below it if negative) looks like at a pixel: a colour, or black. */
export function hazardAt(above: number, x: number, y: number): number {
  if (above > 2000) return ((x + y) & 1) === 0 ? COLOUR.red : COLOUR.black;
  if (above >= 1000) return ((x + y) & 1) === 0 ? COLOUR.yellow : COLOUR.black;
  if (above >= -500) return (x & 1) === 0 && (y & 1) === 0 ? COLOUR.yellow : COLOUR.black;
  if (above >= -1000) return ((x + y) & 1) === 0 ? COLOUR.green : COLOUR.black;
  if (above >= -2000) return (x & 3) === 0 && (y & 3) === 0 ? COLOUR.green : COLOUR.black;
  return COLOUR.black;
}

export class TerrainPage implements FunctionPage {
  private readonly shared: Shared;
  private readonly overlays: Overlays;
  private range = RANGES.indexOf(FIRST_RANGE);
  private view: keyof typeof VIEWS = 'full';
  /** The nearest airport's height, and where the aircraft was when it was looked up. */
  private field: { from: Position; at: Position | null; feet: number } | null = null;

  constructor(shared: Shared) {
    this.shared = shared;
    this.overlays = new Overlays(shared, 'terrain', ['plan', 'storm', 'traffic'], ['plan']);
  }

  reset(): void {
    this.range = RANGES.indexOf(FIRST_RANGE);
    this.view = 'full';
    this.leave();
  }

  leave(): void {
    this.overlays.end(false);
  }

  get rangeNm(): number {
    return RANGES[this.range] as number;
  }

  button({ control, action }: ButtonEvent): void {
    if (action !== 'down') return;
    if (this.overlays.choosing) {
      this.overlays.press(control);
      return;
    }
    if (control === 'KEY2') this.range = Math.min(RANGES.length - 1, this.range + 1);
    else if (control === 'KEY3') this.range = Math.max(0, this.range - 1);
    else if (control === 'KEY4') this.view = this.view === 'full' ? 'ahead' : 'full';
    else if (control === 'KEY5') this.overlays.begin();
    this.shared.stale = true;
  }

  turn(): void {}

  lamps(): PowerLabels {
    const free = !this.overlays.choosing;
    return { MODE: false, RNG_UP: free, RNG_DOWN: free, VIEW: free, OVLY: free && this.overlays.offers };
  }

  /** Below this height the ground is not shown near the airport, or minus infinity. */
  private fieldFloor(from: Position): number {
    if (this.field === null || distanceNm(this.field.from, from) > 1) {
      const near = this.shared.nav.nearby('airport', from, FIELD_NM).find(({ place, airport }) => place.elevation !== null && airport?.use !== 'private');
      this.field = { from: { ...from }, at: near?.place.position ?? null, feet: near?.place.elevation ?? 0 };
    }
    return this.field.at === null ? Number.NEGATIVE_INFINITY : this.field.feet + FIELD_FEET;
  }

  draw(frame: FrameBuffer): void {
    const { shared, overlays, rangeNm } = this;
    const { terrain } = shared;
    const aircraft = shared.aircraft();
    const { origin, ring } = VIEWS[this.view];
    const [x, y] = origin;
    frame.clear(COLOUR.black);
    let [highest, lowest] = [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];
    if (terrain !== null && aircraft !== null) {
      const projection = new Projection({ centre: aircraft.position, origin, up: aircraft.headingTrue, pixelsPerNm: ring / rangeNm });
      const floor = this.fieldFloor(aircraft.position);
      const ahead = this.view === 'ahead';
      walkGround(frame, projection, terrain, (ground, px, py) => {
        // The view ahead is what lies within sixty degrees of the nose.
        if (ahead && Math.abs(px - x) > (y - py) * 1.732) return COLOUR.black;
        if (ground === NO_TERRAIN) return COLOUR.black;
        const feet = groundFeet(ground);
        if (feet > highest) highest = feet;
        if (feet < lowest) lowest = feet;
        // The sea is black. A lake up in the hills is as high as they are.
        if ((isWater(ground) && feet <= 0) || feet <= floor) return COLOUR.black;
        return hazardAt(feet - aircraft.altitudeFt, px, py);
      });
      if (overlays.shows('plan')) drawPlanAlone(frame, projection, planOf(shared.message), rangeNm);
      if (overlays.shows('storm')) drawLightning(frame, shared.strikes(), projection, rangeNm, COLOUR.white);
      const traffic = shared.sensors.traffic;
      if (overlays.shows('traffic') && traffic !== null) {
        const data = traffic.read();
        drawTraffic(frame, data, { origin, pixelsPerNm: ring / rangeNm, nose: noseOn(data.headingTrue, aircraft.headingTrue), volume: NORMAL_VOLUME, absoluteFrom: null, edge: null });
      }
    }
    this.drawRings(frame);
    drawAeroplane(frame, x, y, 0, COLOUR.white);
    if (aircraft !== null) {
      this.drawAltitude(frame, aircraft.altitudeFt);
      const heading = `Mag ${course(aircraft.headingMag)}`;
      const width = textWidth(BOLD, heading) + 6 + textWidth(BOLD, 'Hdg');
      const end = drawText(frame, BOLD, heading, 160 - (width >> 1), 3, COLOUR.cyan);
      frame.outlineRect(end, 3, 3, 3, COLOUR.cyan);
      drawText(frame, BOLD, 'Hdg', end + 6, 3, COLOUR.cyan);
    }
    if (highest > Number.NEGATIVE_INFINITY) this.drawPeaks(frame, highest, lowest);
    if (terrain === null || aircraft === null) drawText(frame, BOLD, 'TERR N/A', 36, 198, COLOUR.cyan);
    // On black, for the ring and the ground run through this corner.
    const range = `RNG: ${rangeNm}nm`;
    frame.fillRect(1, 218, textWidth(BOLD, range) + 4, 14, COLOUR.black);
    drawText(frame, BOLD, range, 3, 220, COLOUR.cyan);
    drawLegend(frame, shared, { plan: overlays.shows('plan'), storm: overlays.shows('storm'), traffic: overlays.shows('traffic'), terrain: true });
    if (overlays.choosing) overlays.drawLabels(frame);
  }

  private drawRings(frame: FrameBuffer): void {
    const { origin, ring } = VIEWS[this.view];
    const [x, y] = origin;
    const half = String(this.rangeNm / 2);
    if (this.view === 'full') {
      drawCircle(frame, x, y, ring, COLOUR.white);
      drawCircle(frame, x, y, ring / 2, COLOUR.white);
      const width = textWidth(SMALL, half);
      frame.fillRect(x - (width >> 1) - 1, y + ring / 2 - 4, width + 1, 9, COLOUR.black);
      drawText(frame, SMALL, half, x - (width >> 1), y + ring / 2 - 4, COLOUR.white);
    } else {
      for (const radius of [ring, ring / 2]) drawArc(frame, x, y, radius, 300, 60, COLOUR.white);
      for (const side of [-1, 1]) drawLine(frame, x, y, x + side * ring * 0.866, y - ring / 2, COLOUR.white);
      drawText(frame, SMALL, half, x - (ring / 2) * 0.866 - textWidth(SMALL, half) - 1, y - ring / 4 - 2, COLOUR.white);
    }
    // The mark at the top of the outer ring: straight ahead.
    const top = y - ring;
    if (top > 6) [7, 5, 3].forEach((width, row) => frame.hLine(x - (width >> 1), top - 4 + row, width, COLOUR.white));
    else [7, 5, 3].forEach((width, row) => frame.hLine(x - (width >> 1), 15 + row, width, COLOUR.white));
  }

  /** The aircraft's altitude: thousands large, hundreds small and raised, and what it is counted from. */
  private drawAltitude(frame: FrameBuffer, feet: number): void {
    frame.fillRect(0, 0, 48, 28, COLOUR.black);
    drawElevation(frame, feet, 46, 1, COLOUR.cyan);
    drawText(frame, SMALL, 'MSL', 24, 18, COLOUR.cyan);
  }

  /** The highest and the lowest ground in the picture. */
  private drawPeaks(frame: FrameBuffer, highest: number, lowest: number): void {
    frame.fillRect(271, 0, 49, 44, COLOUR.black);
    drawElevation(frame, Math.ceil(highest / 100) * 100, 317, 4, COLOUR.red);
    drawElevation(frame, Math.floor(lowest / 100) * 100, 317, 25, COLOUR.green);
  }
}

/** An altitude ending at a column: `13` large and `600` small. */
function drawElevation(frame: FrameBuffer, feet: number, right: number, y: number, colour: number): void {
  const hundreds = Math.round(Math.abs(feet) / 100);
  const small = `${hundreds % 10}00`;
  const left = right - textWidth(SMALL, small) + 2;
  drawText(frame, SMALL, small, left, y, colour);
  const thousands = Math.floor(hundreds / 10);
  const text = thousands === 0 ? '' : String(thousands);
  const start = drawBigNumber(frame, text, left - 2, y, colour);
  if (feet < 0) drawText(frame, TINY, '-', start - 5, y + 5, colour);
}
