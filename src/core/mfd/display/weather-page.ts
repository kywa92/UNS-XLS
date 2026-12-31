/**
 * The WX function: the Stormscope page with the lightning round the aircraft, and the
 * datalink page with the ground radars' picture of the rain; and the lightning laid over
 * other pages.
 *
 * WX steps from the one page to the other. A weather radar and the datalink's METARs, AIRMETs and texts are not here: nothing is
 * installed that would feed them, and nothing on the screen offers them.
 *
 * Decided here: which ranges the datalink page has; how near to
 * each other two discharges have to be for cell mode to take them for one cell.
 *
 * Pure: no Node, no browser.
 */

import type { LightningStrike, RadarPicture, WeatherData } from '../../bus/sensors.ts';
import { rainAt } from '../../bus/sensors.ts';
import { bearingTrue } from '../../geo/course.ts';
import type { Position } from '../../geo/position.ts';
import { distanceNm } from '../../geo/position.ts';
import { isWater, levelFor, NO_TERRAIN, TerrainReader } from '../../terrain/terrain.ts';
import { drawGlyph, drawText, glyphFromRows, textWidth } from '../glass/font.ts';
import type { FrameBuffer } from '../glass/frame.ts';
import { drawArc, drawCircle, drawLine } from '../glass/shapes.ts';
import { Projection } from '../mapcore/projection.ts';
import { BOLD, SMALL, THIN, TINY, UNIT_NM } from './font.ts';
import { drawBox, drawDataBox, drawJoystickLabel, drawMessageBox } from './furniture.ts';
import { drawAeroplane } from './icons.ts';
import { drawNorthPointer, drawPlanAlone, MAP_WINDOW } from './map.ts';
import { drawLegend, NEAR_LIGHTNING_NM, Overlays } from './overlays.ts';
import { COLOUR, MAP_RANGES, SCREEN_WIDTH } from './panel.ts';
import { planOf } from './plan.ts';
import type { ButtonEvent, FunctionPage, PowerLabels, Shared } from './shared.ts';
import { drawBorders, walkPlaces } from './topography.ts';

// ---------------------------------------------------------- lightning elsewhere

/** The small solid bolt, five pixels wide and eleven high, for ranges of 25 miles and more. */
const SMALL_BOLT = glyphFromRows(['...#.', '..##.', '..#..', '.##..', '.####', '...#.', '..##.', '..#..', '.##..', '.#...', '#....'], -2, -5, 0);
/** The large outlined one for the ranges under it, where the place is only roughly known. */
const LARGE_BOLT = glyphFromRows(['.....#####', '....#...#.', '...#...#..', '..#...####', '.#.......#', '#####...#.', '...#...#..', '..#...#...', '.#..##....', '#.##......', '##........'], -5, -5, 0);

/** Strikes laid over a page: solid and small, or large and outlined where the range is small. */
export function drawLightning(frame: FrameBuffer, strikes: readonly LightningStrike[], projection: Projection, rangeNm: number, colour: number): void {
  for (const strike of strikes) {
    const [x, y] = projection.toScreen(strike);
    if (x < 0 || y < 0 || x >= frame.width || y >= frame.height) continue;
    drawGlyph(frame, rangeNm < NEAR_LIGHTNING_NM ? LARGE_BOLT : SMALL_BOLT, Math.round(x), Math.round(y), colour);
  }
}

// ----------------------------------------------------------------- stormscope

const STORM_RANGES = [25, 50, 100, 200] as const;
/** How large a mark is at each of them: an x seven pixels wide at 50 miles, a plus of five at 100. */
const MARK_REACH = [4, 3, 2, 1] as const;
/** The sensor hears this far. */
const HEARD_NM = 200;
const CELL_NM = 5;

const VIEWS = { full: { origin: [160, 117], ring: 105 }, ahead: { origin: [160, 218], ring: 209 } } as const;

/** Discharges that have another one near: those cell mode shows. One that is alone is left off, unless it is close to the aircraft. */
export function cells(strikes: readonly LightningStrike[], from: Position): LightningStrike[] {
  const near = CELL_NM / 60;
  return strikes.filter((strike, index) => {
    if (distanceNm(from, strike) < NEAR_LIGHTNING_NM) return true;
    return strikes.some((other, at) => at !== index && Math.abs(other.lat - strike.lat) < near && distanceNm(other, strike) < CELL_NM);
  });
}

export class StormscopePage implements FunctionPage {
  private readonly shared: Shared;
  private readonly overlays: Overlays;
  private range = 2;
  private cellMode = false;
  private view: keyof typeof VIEWS = 'full';

  constructor(shared: Shared) {
    this.shared = shared;
    this.overlays = new Overlays(shared, 'stormscope', ['plan'], ['plan']);
  }

  /** The unit has been switched on: the mode is not kept. */
  reset(): void {
    this.range = 2;
    this.cellMode = false;
    this.view = 'full';
    this.leave();
  }

  leave(): void {
    this.overlays.end(false);
  }

  get mode(): 'cell' | 'strike' {
    return this.cellMode ? 'cell' : 'strike';
  }

  button({ control, action }: ButtonEvent): void {
    if (action !== 'down') return;
    if (this.overlays.choosing) {
      this.overlays.press(control);
      return;
    }
    if (control.startsWith('JOY_')) this.shared.clearLightning();
    else if (control === 'KEY1') this.cellMode = !this.cellMode;
    else if (control === 'KEY2') this.range = Math.min(STORM_RANGES.length - 1, this.range + 1);
    else if (control === 'KEY3') this.range = Math.max(0, this.range - 1);
    else if (control === 'KEY4') this.view = this.view === 'full' ? 'ahead' : 'full';
    else if (control === 'KEY5') this.overlays.begin();
    this.shared.stale = true;
  }

  turn(): void {}

  lamps(): PowerLabels {
    const free = !this.overlays.choosing;
    return { MODE: free, RNG_UP: free, RNG_DOWN: free, VIEW: free, OVLY: free && this.overlays.offers };
  }

  draw(frame: FrameBuffer): void {
    const { shared, overlays } = this;
    const aircraft = shared.aircraft();
    const strikes = shared.strikes();
    const { origin, ring } = VIEWS[this.view];
    const [x, y] = origin;
    const rangeNm = STORM_RANGES[this.range] as number;
    const inner = Math.round((ring * NEAR_LIGHTNING_NM) / rangeNm);
    frame.clear(COLOUR.black);

    if (overlays.shows('plan') && aircraft !== null) {
      drawPlanAlone(frame, new Projection({ centre: aircraft.position, origin, up: aircraft.headingTrue, pixelsPerNm: ring / rangeNm }), planOf(shared.message), rangeNm);
    }
    // The outer ring in twelve dashes with a tick on each, and the ring of 25 miles whole, with its number set into it.
    if (inner !== ring) drawCircle(frame, x, y, inner, COLOUR.green);
    for (let degrees = 0; degrees < 360; degrees += 30) {
      const turn = (degrees * Math.PI) / 180;
      drawArc(frame, x, y, ring, degrees - 8, degrees + 8, COLOUR.green);
      drawLine(frame, x + ring * Math.sin(turn), y - ring * Math.cos(turn), x + (ring + 4) * Math.sin(turn), y - (ring + 4) * Math.cos(turn), COLOUR.green);
    }
    if (this.view === 'ahead') {
      const out = (degrees: number, from: number, to: number): void => {
        const turn = (degrees * Math.PI) / 180;
        drawLine(frame, x + from * Math.sin(turn), y - from * Math.cos(turn), x + to * Math.sin(turn), y - to * Math.cos(turn), COLOUR.green);
      };
      for (const side of [-1, 1]) {
        out(60 * side, 0, 260);
        out(30 * side, inner, ring);
      }
    }
    const number = String(NEAR_LIGHTNING_NM);
    const at = this.view === 'full' ? y + inner : y - inner;
    frame.fillRect(x - 9, at - 5, 19, 10, COLOUR.black);
    drawText(frame, BOLD, number, x + 1 - (textWidth(BOLD, number) >> 1), at - 5, COLOUR.green);

    if (aircraft !== null) {
      const reach = MARK_REACH[this.range] as number;
      for (const strike of this.cellMode ? cells(strikes, aircraft.position) : strikes) {
        const away = distanceNm(aircraft.position, strike);
        if (away > Math.min(HEARD_NM, rangeNm * 1.45)) continue;
        const bearing = bearingTrue(aircraft.position, strike) - aircraft.headingTrue;
        if (this.view === 'ahead' && Math.cos((bearing * Math.PI) / 180) < 0.5) continue;
        const turn = (bearing * Math.PI) / 180;
        const [px, py] = [Math.round(x + (away / rangeNm) * ring * Math.sin(turn)), Math.round(y - (away / rangeNm) * ring * Math.cos(turn))];
        if (this.cellMode) {
          frame.hLine(px - reach, py, reach * 2 + 1, COLOUR.white);
          frame.vLine(px, py - reach, reach * 2 + 1, COLOUR.white);
        } else {
          drawLine(frame, px - reach, py - reach, px + reach, py + reach, COLOUR.white);
          drawLine(frame, px - reach, py + reach, px + reach, py - reach, COLOUR.white);
        }
      }
    }
    drawAeroplane(frame, x, y, 0, COLOUR.white);

    drawText(frame, BOLD, this.cellMode ? 'CELL MODE' : 'STRIKE MODE', 4, 4, COLOUR.yellow);
    drawText(frame, BOLD, `RNG: ${rangeNm}nm`, 3, 220, COLOUR.yellow);
    // Discharges a minute, over what is remembered of them.
    const rate = Math.round(strikes.length / 3);
    drawText(frame, BOLD, `STRIKE RATE: ${rate}`, 190, 220, COLOUR.yellow);
    drawLegend(frame, shared, { plan: overlays.shows('plan'), storm: true });
    drawJoystickLabel(frame, 'CLEAR');
    if (overlays.choosing) overlays.drawLabels(frame);
    if (shared.sensors.weather === null || aircraft === null) drawMessageBox(frame, 'NO DATA RECEIVED FROM STORMSCOPE', 107);
  }
}

// -------------------------------------------------------------------- NEXRAD

const RAIN = [COLOUR.black, COLOUR.green, COLOUR.yellow, COLOUR.red, COLOUR.magenta] as const;
const RADAR_RANGES = MAP_RANGES.filter((range) => range >= 20 && range <= 1000);
const RADAR_FIRST = 80;
/** How old a picture may be before it is no good. */
const GOOD_FOR_MIN = 75;

export class NexradPage implements FunctionPage {
  private readonly shared: Shared;
  private readonly overlays: Overlays;
  private range = RADAR_RANGES.indexOf(RADAR_FIRST);

  constructor(shared: Shared) {
    this.shared = shared;
    this.overlays = new Overlays(shared, 'nexrad', ['plan', 'storm'], ['plan']);
  }

  reset(): void {
    this.range = RADAR_RANGES.indexOf(RADAR_FIRST);
    this.leave();
  }

  leave(): void {
    this.overlays.end(false);
  }

  get rangeNm(): number {
    return RADAR_RANGES[this.range] as number;
  }

  button({ control, action }: ButtonEvent): void {
    if (action !== 'down') return;
    if (this.overlays.choosing) {
      this.overlays.press(control);
      return;
    }
    if (control === 'KEY2') this.range = Math.min(RADAR_RANGES.length - 1, this.range + 1);
    else if (control === 'KEY3') this.range = Math.max(0, this.range - 1);
    else if (control === 'KEY5') this.overlays.begin();
    this.shared.stale = true;
  }

  turn(): void {}

  lamps(): PowerLabels {
    const free = !this.overlays.choosing;
    return { MODE: false, RNG_UP: free, RNG_DOWN: free, VIEW: false, OVLY: free && this.overlays.offers };
  }

  draw(frame: FrameBuffer): void {
    const { shared, overlays, rangeNm } = this;
    const weather = shared.sensors.weather?.read() ?? null;
    const position = shared.message?.position ?? null;
    frame.clear(COLOUR.black);
    const [x, y] = [160, 117];
    const ring = 104;
    if (position !== null) {
      const projection = new Projection({ centre: position, origin: [x, y], up: 0, pixelsPerNm: ring / rangeNm });
      this.drawRain(frame, projection, weather?.radar ?? null);
      drawBorders(frame, projection, shared.borders, rangeNm, MAP_WINDOW, COLOUR.white);
      drawCircle(frame, x, y, ring, COLOUR.white);
      drawCircle(frame, x, y, ring / 2, COLOUR.white);
      if (overlays.shows('plan')) drawPlanAlone(frame, projection, planOf(shared.message), rangeNm);
      if (overlays.shows('storm')) drawLightning(frame, shared.strikes(), projection, rangeNm, COLOUR.white);
      const turn = shared.aircraft()?.headingTrue ?? shared.message?.trackTrue ?? 0;
      drawAeroplane(frame, x, y, turn, COLOUR.white);
    }
    drawNorthPointer(frame, 0);
    this.drawTitle(frame);
    drawBox(frame, [0, 84, 219, 232], COLOUR.white, COLOUR.black);
    drawText(frame, BOLD, 'RNG:', 3, 221, COLOUR.blue);
    const text = String(rangeNm);
    drawText(frame, BOLD, text, 71 - textWidth(BOLD, text), 221, COLOUR.blue);
    drawGlyph(frame, UNIT_NM, 73, 222, COLOUR.blue);
    this.drawAge(frame, weather);
    drawLegend(frame, shared, { plan: overlays.shows('plan'), storm: overlays.shows('storm'), datalink: true });
    if (overlays.choosing) overlays.drawLabels(frame);
    if (shared.message === null) drawMessageBox(frame, 'NO EXTERNAL POSITION DATA', 107);
    else if (position === null) drawMessageBox(frame, 'INVALID EXTERNAL POSITION DATA', 107);
  }

  /** Water, and over it and the land the rain; hatched where no radar sees. */
  private drawRain(frame: FrameBuffer, projection: Projection, picture: RadarPicture | null): void {
    const { terrain } = this.shared;
    const reader = terrain === null ? null : new TerrainReader(terrain, levelFor(1 / projection.view.pixelsPerNm));
    walkPlaces(frame, projection, (lat, lon, x, y) => {
      const rain = picture === null ? 0 : rainAt(picture, lat, lon);
      if (rain === null) return (x + y) % 8 === 0 || (x - y + 800) % 8 === 0 ? COLOUR.darkGrey : COLOUR.black;
      if (rain > 0) return RAIN[rain] as number;
      const ground = reader?.at(lat, lon) ?? NO_TERRAIN;
      return ground !== NO_TERRAIN && isWater(ground) ? COLOUR.blue : COLOUR.black;
    });
  }

  private drawTitle(frame: FrameBuffer): void {
    drawBox(frame, [40, 282, 2, 18], COLOUR.white, COLOUR.black);
    const end = drawText(frame, BOLD, 'MODE: ', 44, 5, COLOUR.blue);
    drawText(frame, BOLD, 'NEXRAD Base Reflectivity', end, 5, COLOUR.black);
  }

  /** How old the picture is, and how much of the time it is good for that takes. */
  private drawAge(frame: FrameBuffer, weather: WeatherData | null): void {
    drawBox(frame, [243, SCREEN_WIDTH - 2, 213, 232], COLOUR.white, COLOUR.black);
    const radar = weather?.radar ?? null;
    const minutes = weather === null || radar === null ? null : Math.max(0, Math.floor((weather.now - radar.issuedAt) / 60_000));
    const end = drawText(frame, THIN, 'AGE:', 246, 215, COLOUR.blue);
    drawText(frame, SMALL, minutes === null ? '--' : `${minutes} mins`, end + 4, 215, COLOUR.black);
    drawText(frame, TINY, '0', 246, 226, COLOUR.black);
    drawText(frame, TINY, String(GOOD_FOR_MIN), 308, 226, COLOUR.black);
    if (minutes === null) return;
    const share = Math.min(1, minutes / GOOD_FOR_MIN);
    frame.outlineRect(252, 225, 54, 6, COLOUR.black);
    frame.fillRect(253, 226, Math.max(1, Math.round(share * 52)), 4, share <= 0.5 ? COLOUR.darkGreen : COLOUR.yellow);
  }
}
