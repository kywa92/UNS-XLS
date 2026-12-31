/**
 * The TRFC function: the traffic computer's picture of the aircraft round one's own, and
 * the same symbols laid over the map.
 *
 * The altitude volumes, the ranges and the absolute mode are the common ones of TCAS displays: 2,700 feet, and 9,900 the way the
 * volume looks; 5 to 40 miles; and an altitude in place of the difference in the tags.
 *
 * Pure: no Node, no browser.
 */

import type { TrafficData, TrafficSensor, TrafficTarget } from '../../bus/sensors.ts';
import { wrap360 } from '../../geo/course.ts';
import type { Glyph } from '../glass/font.ts';
import { drawGlyph, drawText, glyphFromRows, textWidth } from '../glass/font.ts';
import type { FrameBuffer } from '../glass/frame.ts';
import { drawLine } from '../glass/shapes.ts';
import { Projection } from '../mapcore/projection.ts';
import { BOLD, SMALL } from './font.ts';
import { drawAeroplane } from './icons.ts';
import { drawKnobChoices } from './knob.ts';
import { drawPlanAlone } from './map.ts';
import { drawLegend, Overlays } from './overlays.ts';
import { COLOUR } from './panel.ts';
import { planOf } from './plan.ts';
import type { ButtonEvent, FunctionPage, PowerLabels, Shared } from './shared.ts';

const RANGES = [5, 10, 20, 40] as const;
const FIRST_RANGE = 10;
const AIRCRAFT = [160, 156] as const;
const RING = 136;
/** The inner ring is always this far out. */
const INNER_NM = 2;
/** What the words `RNG: 40nm` take in the lower left corner. */
const RANGE_WIDTH = textWidth(BOLD, 'RNG: 40nm') + 4;

/** How far below and above one's own height an aircraft is shown, by what the page is set to. A threat is shown always. */
const VOLUMES = [
  { name: 'NORMAL', below: -2700, above: 2700 },
  { name: 'ABOVE', below: -2700, above: 9900 },
  { name: 'BELOW', below: -9900, above: 2700 },
  { name: 'UNRESTRICTED', below: -9900, above: 9900 },
] as const;
type Volume = (typeof VOLUMES)[number];

const SWITCH = ['TST', 'SBY', 'ON'] as const;
/** What each place of the switch tells the traffic computer. */
const TELLS = { TST: 'test', SBY: 'standby', ON: 'on' } as const;

// ------------------------------------------------------------------- symbols

/** A diamond thirteen pixels across, a disc and a square of eleven, each with its middle at the point. */
function shape(size: number, inside: (dx: number, dy: number) => boolean): Glyph {
  const half = size >> 1;
  const rows = Array.from({ length: size }, (_row, y) => Array.from({ length: size }, (_column, x) => (inside(x - half, y - half) ? '#' : '.')).join(''));
  return glyphFromRows(rows, -half, -half, 0);
}
const DIAMOND_SOLID = shape(13, (dx, dy) => Math.abs(dx) + Math.abs(dy) <= 6);
const DIAMOND_OPEN = shape(13, (dx, dy) => Math.abs(dx) + Math.abs(dy) === 6);
const DISC = shape(11, (dx, dy) => dx * dx + dy * dy <= 30);
const SQUARE = shape(11, () => true);
const UP = glyphFromRows(['..#..', '.###.', '#.#.#', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'], 0, 0, 0);
const DOWN = glyphFromRows(['..#..', '..#..', '..#..', '..#..', '..#..', '..#..', '#.#.#', '.###.', '..#..'], 0, 0, 0);

const LOOKS = {
  other: { glyph: DIAMOND_OPEN, colour: COLOUR.white, half: 6 },
  proximate: { glyph: DIAMOND_SOLID, colour: COLOUR.white, half: 6 },
  ta: { glyph: DISC, colour: COLOUR.yellow, half: 5 },
  ra: { glyph: SQUARE, colour: COLOUR.red, half: 5 },
} as const;
const ORDER = { other: 0, proximate: 1, ta: 2, ra: 3 } as const;

/** Hundreds of feet with a sign, or the altitude itself in three digits. */
function tagOf(target: TrafficTarget, absoluteFrom: number | null): string {
  if (target.relativeAltitudeFt === null) return '';
  if (absoluteFrom !== null) return String(Math.max(0, Math.round((absoluteFrom + target.relativeAltitudeFt) / 100))).padStart(3, '0');
  const hundreds = Math.round(target.relativeAltitudeFt / 100);
  if (hundreds === 0) return '00';
  return `${hundreds > 0 ? '+' : '-'}${String(Math.min(99, Math.abs(hundreds))).padStart(2, '0')}`;
}

export interface TrafficView {
  /** One's own aircraft on the screen, how large a mile is, and how far the nose is from the top of the screen, clockwise in degrees. */
  origin: readonly [number, number];
  pixelsPerNm: number;
  nose: number;
  volume: Volume;
  /** One's own altitude, for tags that give altitudes. Null: they give the difference. */
  absoluteFrom: number | null;
  /** A threat farther out than this many pixels is drawn at that distance. Null: it is drawn where it is. */
  edge: number | null;
  /** The symbols lie on tinted land, where white by itself is lost: they get a black edge. */
  onLand?: boolean;
}

const AROUND = [[-1, 0], [1, 0], [0, -1], [0, 1]] as const;

/** The other aircraft, the threats last so that they lie on top. */
export function drawTraffic(frame: FrameBuffer, { targets }: TrafficData, view: TrafficView): void {
  const { origin, pixelsPerNm, nose, volume, absoluteFrom, edge, onLand = false } = view;
  for (const target of [...targets].sort((a, b) => ORDER[a.threat] - ORDER[b.threat])) {
    if (target.bearingRelative === null) continue;
    const threat = target.threat === 'ta' || target.threat === 'ra';
    const height = target.relativeAltitudeFt;
    if (!threat && height !== null && (height < volume.below || height > volume.above)) continue;
    let far = target.distanceNm * pixelsPerNm;
    if (edge !== null && far > edge) {
      if (!threat) continue;
      far = edge;
    }
    const turn = ((target.bearingRelative + nose) * Math.PI) / 180;
    const [x, y] = [Math.round(origin[0] + far * Math.sin(turn)), Math.round(origin[1] - far * Math.cos(turn))];
    const { glyph, colour, half } = LOOKS[target.threat];
    const tag = tagOf(target, absoluteFrom);
    const draw = (dx: number, dy: number, ink: number): void => {
      drawGlyph(frame, glyph, x + dx, y + dy, ink);
      // Above the symbol for one that is higher, below it for one that is lower.
      if (tag !== '') drawText(frame, SMALL, tag, x + dx + 1 - (textWidth(SMALL, tag) >> 1), (height !== null && height < 0 ? y + half + 2 : y - half - 10) + dy, ink);
      if (target.trend !== 'level') drawGlyph(frame, target.trend === 'up' ? UP : DOWN, x + dx + half + 3, y + dy - 4, ink);
    };
    if (onLand) for (const [dx, dy] of AROUND) draw(dx, dy, COLOUR.black);
    draw(0, 0, colour);
  }
}

/** The volume of the map's overlay: the one a TCAS starts with. */
export const NORMAL_VOLUME: Volume = VOLUMES[0];

// ---------------------------------------------------------------------- page

const MODE_WORDS: Readonly<Record<TrafficData['mode'], string>> = { off: 'TCAS OFF', standby: 'TCAS SBY', test: 'TCAS TST', 'ta-only': 'TA ONLY', 'ta-ra': 'TA/RA', failed: 'TCAS FAIL' };

export class TrafficPage implements FunctionPage {
  private readonly shared: Shared;
  private readonly overlays: Overlays;
  private range = RANGES.indexOf(FIRST_RANGE);
  private volume = 0;
  private absolute = false;
  /** Which of the switch's places the outer knob has. */
  private place: number = SWITCH.indexOf('ON');
  /** The traffic computer that was told of it. */
  private told: TrafficSensor | null = null;

  constructor(shared: Shared) {
    this.shared = shared;
    this.overlays = new Overlays(shared, 'traffic', ['plan'], ['plan']);
  }

  /** The unit has been switched on. */
  reset(): void {
    this.range = RANGES.indexOf(FIRST_RANGE);
    this.volume = 0;
    this.absolute = false;
    this.leave();
  }

  leave(): void {
    this.overlays.end(false);
  }

  get rangeNm(): number {
    return RANGES[this.range] as number;
  }

  /** Another simulator brings another traffic computer: it is told where the switch stands. */
  wire(): void {
    const { traffic } = this.shared.sensors;
    if (traffic === this.told) return;
    this.told = traffic;
    this.set();
  }

  private set(): void {
    this.shared.sensors.traffic?.select(TELLS[SWITCH[this.place] as (typeof SWITCH)[number]]);
  }

  button({ control, action }: ButtonEvent): void {
    if (action !== 'down') return;
    if (this.overlays.choosing) {
      this.overlays.press(control);
      return;
    }
    if (control === 'KEY1') this.absolute = !this.absolute;
    else if (control === 'KEY2') this.range = Math.min(RANGES.length - 1, this.range + 1);
    else if (control === 'KEY3') this.range = Math.max(0, this.range - 1);
    else if (control === 'KEY4') this.volume = (this.volume + 1) % VOLUMES.length;
    else if (control === 'KEY5') this.overlays.begin();
    this.shared.stale = true;
  }

  turn(control: string, steps: number): void {
    if (control !== 'OUTER') return;
    this.place = Math.min(SWITCH.length - 1, Math.max(0, this.place + Math.sign(steps)));
    this.set();
    this.shared.stale = true;
  }

  lamps(): PowerLabels {
    const free = !this.overlays.choosing;
    return { MODE: free, RNG_UP: free, RNG_DOWN: free, VIEW: free, OVLY: free && this.overlays.offers };
  }

  draw(frame: FrameBuffer): void {
    const { shared, overlays } = this;
    const data = shared.sensors.traffic?.read() ?? null;
    const aircraft = shared.aircraft();
    const scale = RING / this.rangeNm;
    frame.clear(COLOUR.black);
    if (overlays.shows('plan') && aircraft !== null) {
      const view = { centre: aircraft.position, origin: AIRCRAFT, up: aircraft.headingTrue, pixelsPerNm: scale };
      drawPlanAlone(frame, new Projection(view), planOf(shared.message), this.rangeNm);
    }
    this.drawRings(frame, scale);
    // The ring runs through the corner where the range is written: its mark there gives way.
    frame.fillRect(1, 219, RANGE_WIDTH, 14, COLOUR.black);
    drawAeroplane(frame, AIRCRAFT[0], AIRCRAFT[1], 0, COLOUR.cyan);
    const volume = VOLUMES[this.volume] as Volume;
    if (data !== null) drawTraffic(frame, data, { origin: AIRCRAFT, pixelsPerNm: scale, nose: 0, volume, absoluteFrom: this.absolute ? (aircraft?.altitudeFt ?? null) : null, edge: RING });

    drawText(frame, BOLD, volume.name, 3, 11, COLOUR.cyan);
    if (this.absolute && aircraft !== null) drawText(frame, BOLD, `FL:${String(Math.max(0, Math.round(aircraft.altitudeFt / 100))).padStart(3, '0')}`, 3, 37, COLOUR.cyan);
    this.drawWithoutBearing(frame, data);
    drawText(frame, BOLD, data === null ? MODE_WORDS.failed : MODE_WORDS[data.mode], 2, 207, COLOUR.cyan);
    drawText(frame, BOLD, `RNG: ${this.rangeNm}nm`, 3, 221, COLOUR.cyan);
    drawLegend(frame, shared, { plan: overlays.shows('plan'), traffic: true });
    if (overlays.choosing) overlays.drawLabels(frame);
    else drawKnobChoices(frame, SWITCH, this.place);
  }

  /** The outer ring at the range, marked at every ten degrees, and the inner one at two miles. */
  private drawRings(frame: FrameBuffer, scale: number): void {
    const [x, y] = AIRCRAFT;
    const at = (degrees: number, radius: number): [number, number] => {
      const turn = (degrees * Math.PI) / 180;
      return [Math.round(x + radius * Math.sin(turn)), Math.round(y - radius * Math.cos(turn))];
    };
    for (let degrees = 0; degrees < 360; degrees += 10) {
      if (degrees % 30 !== 0) {
        const [dx, dy] = at(degrees, RING);
        frame.fillRect(dx, dy, 2, 2, COLOUR.cyan);
        continue;
      }
      const long = degrees % 90 === 0 && degrees !== 180 ? 7 : 4;
      drawLine(frame, ...at(degrees, RING - long), ...at(degrees, RING), COLOUR.cyan);
    }
    for (let degrees = 0; degrees < 360; degrees += 30) {
      const [dx, dy] = at(degrees, INNER_NM * scale);
      frame.fillRect(dx, dy, 2, 2, COLOUR.cyan);
    }
  }

  /** A threat of which no direction is known is written out: `TA 2.0NM +03`. */
  private drawWithoutBearing(frame: FrameBuffer, data: TrafficData | null): void {
    const lines = (data?.targets ?? []).filter(({ bearingRelative, threat }) => bearingRelative === null && (threat === 'ta' || threat === 'ra')).slice(0, 2);
    lines.forEach((target, index) => {
      const { colour } = LOOKS[target.threat];
      const y = 5 + 12 * index;
      const end = drawText(frame, BOLD, `${target.threat.toUpperCase()} ${target.distanceNm.toFixed(1)}NM `, 216, y, colour);
      const after = drawText(frame, SMALL, tagOf(target, null), end, y + 1, colour);
      if (target.trend !== 'level') drawGlyph(frame, target.trend === 'up' ? UP : DOWN, after + 1, y, colour);
    });
  }
}

/** Which way the nose is from the top of a map that is turned, clockwise. */
export const noseOn = (headingTrue: number, up: number): number => wrap360(headingTrue - up);
