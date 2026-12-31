/**
 * The map display multi-function display.
 *
 * As far as it is built: it switches on, shows its start-up display and the
 * warning about its database, each until OK is pressed, and then the map
 * (map-page.ts) with the topography off: what the navigation database has, the
 * GPS's flight plan, the pointer. From the map the knobs lead to the airport page
 * (airport-page.ts), and AUX leads to the set-up pages (setup-pages.ts). A control
 * whose function is not built does nothing, and nothing on the screen or the bezel
 * offers it.
 *
 * Also here: the map with the topography on and the PLAN view (map-page.ts), and
 * the functions WX (weather-page.ts), TRFC (traffic-page.ts) and TERR (terrain-page.ts).
 * They are fed by the wires `sensors` and `terrain`. Where one of those is missing, its
 * key does nothing, as a key whose function is not installed.
 *
 * All it knows of the GPS is what comes over the data line (packages/bus), and
 * of the line only what a receiver can know: the last message and how long ago
 * it came. It imports nothing of any GPS.
 *
 *   the line is quiet             NO EXTERNAL POSITION DATA
 *   messages without a position   INVALID EXTERNAL POSITION DATA: the GPS
 *                                 has no fix
 *
 * Decided here: how long the screen stays dark
 * after switching on, how long a silence counts as one, and what the boxes show
 * without a value.
 *
 * Pure: no Node, no browser; time is what the host says it is.
 */

import { NO_SENSORS } from '../../bus/sensors.ts';
import { distanceNm } from '../../geo/position.ts';
import type { AircraftPort } from '../aircraft/port.ts';
import type { GpsLineMessage, GpsLineReceiver } from '../bus/gps-line.ts';
import type { Frame } from '../glass/frame.ts';
import { FrameBuffer } from '../glass/frame.ts';
import type { NavData } from '../navdb/navdata.ts';
import { EMPTY_NAV_DATA } from '../navdb/navdata.ts';
import type { Clock, ControlEvent, LampState, PanelDef, Unit, UnitStore, UnitWires } from '../unit/contract.ts';
import { AirportPage } from './airport-page.ts';
import { MapFeatures } from './features.ts';
import { MapPage } from './map-page.ts';
import { NEAR_LIGHTNING_NM } from './overlays.ts';
import type { SelfTest } from './pages.ts';
import { drawStartUp, drawWarning } from './pages.ts';
import { MAP_DISPLAY_PANEL, SCREEN_HEIGHT, SCREEN_PALETTE, SCREEN_WIDTH } from './panel.ts';
import { planOf } from './plan.ts';
import { positionReadout, positionReference } from './position-reference.ts';
import { readSettings } from './settings.ts';
import type { AuxPage } from './setup-pages.ts';
import { AuxPages, SETTINGS_KEY } from './setup-pages.ts';
import type { FunctionPage, Shared } from './shared.ts';
import { TerrainPage } from './terrain-page.ts';
import { TrafficPage } from './traffic-page.ts';
import { NexradPage, StormscopePage } from './weather-page.ts';

/** The screen is dark for this long after the unit gets power. Not in any document. */
export const START_UP_MS = 3000;
/** With no message for longer than this the line is quiet: three of a GPS that sends once a second have not come. Not in any document. */
export const LINE_QUIET_MS = 3500;

/** The software version and the region of the card, in short form. */
const SOFTWARE_VERSION = '01/08';
const REGION_SHORT = 'AMR';
const REGION = 'AMERICAS';

const POWER_KEY = 'knob.power';
const BRIGHTNESS_KEY = 'knob.brightness';
const BRIGHTNESS_STEPS = 10;

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

export interface MapDisplayOptions {
  /** Start switched on, past the start-up display and the warning. Default: as the switch was left, and dark the first time. */
  quickStart?: boolean;
}

/** What the unit is doing. `off` is also a unit that is switched on and has no power. */
export type MapDisplayPage = 'off' | 'starting' | 'start-up' | 'warning' | 'map' | 'airport' | 'aux' | 'wx' | 'traffic' | 'terrain';

/** The two pages of WX: the Stormscope's and the datalink's. */
type WeatherPage = 'storm' | 'nexrad';

/** The functions that are pages by themselves, and the key of each. */
const FUNCTIONS = { WX: 'wx', TRFC: 'traffic', TERR: 'terrain' } as const;
/** With nothing new over the line a page that shows more than the line does is drawn anew this often. */
const REFRESH_MS = 1050;

/** `2026-01-22` as the unit writes a date, and as the version line does. */
function expiry(date: string | null): { day: string; short: string } {
  const parts = date === null ? null : /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const month = parts === null ? undefined : MONTHS[Number(parts[2]) - 1];
  if (parts === null || month === undefined) return { day: '--/---/----', short: '--/--' };
  return { day: `${parts[3]}/${month}/${parts[1]}`, short: `${parts[2]}/${(parts[1] ?? '').slice(2)}` };
}

export class MapDisplay implements Unit {
  readonly id = 'mapdisplay';
  readonly panel: PanelDef = MAP_DISPLAY_PANEL;

  private readonly options: MapDisplayOptions;
  private readonly buffer = new FrameBuffer(SCREEN_WIDTH, SCREEN_HEIGHT, SCREEN_PALETTE, 0);
  private aircraft: AircraftPort | null = null;
  private line: GpsLineReceiver | null = null;
  private disposed = false;

  /** What the pages share, and the pages themselves. They are made when the unit is wired up. */
  private wired: { shared: Shared; map: MapPage; airport: AirportPage; aux: AuxPages; storm: FunctionPage; nexrad: FunctionPage; traffic: TrafficPage; terrain: FunctionPage } | null = null;
  /** Which of the pages of WX is or would be shown: WX steps through those that something feeds. */
  private wxPage: WeatherPage = 'storm';
  private drawnAt = 0;

  private switchedOn = false;
  /** From 1 (dimmest) to BRIGHTNESS_STEPS. */
  private brightness = BRIGHTNESS_STEPS;
  private current: MapDisplayPage = 'off';
  private poweredAt = 0;
  private now = 0;
  /** When each button that is down went down. */
  private readonly down = new Map<string, number>();

  /** The last message, its number and when it came, on this unit's own clock. */
  private received: { sequence: number; message: GpsLineMessage; at: number } | null = null;
  /** Messages up to this number came while the unit was off. */
  private ignored = 0;

  constructor(options: MapDisplayOptions = {}) {
    this.options = options;
  }

  /** What the unit is showing. For tests and tools: a host has the frame. */
  get page(): MapDisplayPage {
    return this.current;
  }

  get rangeNm(): number {
    return this.wired?.map.rangeNm ?? 0;
  }

  /** What the display shows of the flight: the map, or the flight plan in its PLAN view. A flight management system that steps through a plan has to know. */
  get mapMode(): 'map' | 'plan' {
    return this.wired !== null && (this.current === 'map' || this.current === 'airport') && this.wired.map.showsPlan ? 'plan' : 'map';
  }

  get autoZoom(): boolean {
    return this.wired?.map.autoZoom ?? false;
  }

  /** Which of the AUX function's pages is or would be shown. */
  get auxPage(): AuxPage {
    return this.wired?.aux.page ?? 'cover';
  }

  /** The airport of the airport page. */
  get airportShown(): string | null {
    return this.current === 'airport' ? (this.wired?.airport.shown ?? null) : null;
  }

  connect(wires: UnitWires): void {
    if (this.aircraft !== null) throw new Error('the map display is wired up already');
    this.aircraft = wires.aircraft;
    this.line = wires.bus?.gps ?? null;
    const nav = wires.nav ?? EMPTY_NAV_DATA;
    const kept = new Map(wires.store.entries());
    const shared: Shared = {
      nav, features: new MapFeatures(nav), store: wires.store, settings: readSettings(kept.get(SETTINGS_KEY)),
      now: 0, message: null, readout: null, upTrue: 0, upMag: 0, stale: true,
      ...this.instruments(wires),
    };
    const airport = new AirportPage(shared, () => {
      // CLEAR goes back to the moving map, also when the pointer had led to the page.
      map.leave();
      this.show('map');
    });
    const map: MapPage = new MapPage(shared, (ident) => {
      airport.open(ident);
      this.show('airport');
    });
    this.wired = {
      shared, map, airport, aux: new AuxPages(shared, () => this.locate()),
      storm: new StormscopePage(shared), nexrad: new NexradPage(shared), traffic: new TrafficPage(shared), terrain: new TerrainPage(shared),
    };
    this.switchedOn = this.options.quickStart === true || kept.get(POWER_KEY) === '1';
    const brightness = Number(kept.get(BRIGHTNESS_KEY));
    if (Number.isInteger(brightness) && brightness >= 1 && brightness <= BRIGHTNESS_STEPS) this.brightness = brightness;
  }

  /** What the pages can ask of the aircraft, its sensors and the ground. */
  private instruments(wires: UnitWires): Pick<Shared, 'sensors' | 'terrain' | 'borders' | 'aircraft' | 'available' | 'strikes' | 'clearLightning' | 'lightningNear'> {
    const sensors = wires.sensors ?? NO_SENSORS;
    let clearedAt = Number.NEGATIVE_INFINITY;
    const aircraft: Shared['aircraft'] = () => {
      const ownship = wires.aircraft.inputs.ownship;
      return ownship === null ? null : { position: { lat: ownship.lat, lon: ownship.lon }, altitudeFt: ownship.altitudeFt, headingTrue: ownship.headingTrue, headingMag: ownship.headingMag };
    };
    const strikes: Shared['strikes'] = () => (sensors.weather?.read().strikes ?? []).filter(({ at }) => at > clearedAt);
    return {
      sensors,
      terrain: wires.terrain ?? null,
      borders: wires.borders ?? [],
      aircraft,
      available: (source) => (source === 'plan' ? planOf(this.wired?.shared.message ?? null) !== null : source === 'storm' ? (sensors.weather?.read().strikes ?? null) !== null : sensors.traffic !== null),
      strikes,
      clearLightning: () => {
        clearedAt = sensors.weather?.read().now ?? clearedAt;
      },
      lightningNear: () => {
        const here = aircraft();
        return here !== null && strikes().some((strike) => distanceNm(here.position, strike) < NEAR_LIGHTNING_NM);
      },
    };
  }

  /** The pages of WX that something feeds: the Stormscope's where lightning is heard, and the datalink's. */
  private get weatherPages(): readonly WeatherPage[] {
    const { wired } = this;
    if (wired === null || wired.shared.sensors.weather === null) return [];
    return wired.shared.available('storm') ? ['storm', 'nexrad'] : ['nexrad'];
  }

  /** Which of them is shown: the one that was, as long as something feeds it. Null: none is fed. */
  private get weatherPage(): WeatherPage | null {
    const pages = this.weatherPages;
    return pages.includes(this.wxPage) ? this.wxPage : (pages[0] ?? null);
  }

  /** The page of a function key, where what it shows is installed. */
  private functionPage(page: MapDisplayPage): FunctionPage | null {
    const { wired } = this;
    if (wired === null) return null;
    if (page === 'wx') return this.weatherPage === null ? null : wired[this.weatherPage];
    if (page === 'traffic') return wired.shared.sensors.traffic === null ? null : wired.traffic;
    if (page === 'terrain') return wired.shared.terrain === null ? null : wired.terrain;
    return null;
  }

  /**
   * One of the function keys was pressed, on any page that has them. The key of the function that is
   * shown steps to the function's next page. Returns false for a key that is left to the page.
   */
  private selectFunction(control: string): boolean {
    const { wired } = this;
    if (wired === null) return false;
    const chosen = control in FUNCTIONS ? FUNCTIONS[control as keyof typeof FUNCTIONS] : control === 'MAP' ? 'map' : control === 'AUX' ? 'aux' : null;
    if (chosen === null) return false;
    if (chosen === this.current) {
      if (chosen !== 'wx') return chosen !== 'map' && chosen !== 'aux';
      this.functionPage('wx')?.leave();
      const pages = this.weatherPages;
      this.wxPage = pages[(pages.indexOf(this.wxPage) + 1) % Math.max(1, pages.length)] ?? this.wxPage;
      this.show('wx');
      return true;
    }
    if (chosen !== 'map' && chosen !== 'aux' && this.functionPage(chosen) === null) return true;
    wired.map.leave();
    this.functionPage(this.current)?.leave();
    if (chosen === 'aux') wired.aux.open();
    this.show(chosen);
    return true;
  }

  // ------------------------------------------------------------------ controls

  control(event: ControlEvent): void {
    const { wired } = this;
    if (this.disposed || wired === null) return;
    const { control } = event;
    if (event.action === 'turn') {
      if (!Number.isFinite(event.steps) || Math.trunc(event.steps) === 0) return;
      const steps = Math.trunc(event.steps);
      if (control === 'BRT') {
        this.brightness = Math.max(1, Math.min(BRIGHTNESS_STEPS, this.brightness + steps));
        wired.shared.store.set(BRIGHTNESS_KEY, String(this.brightness));
      } else if (this.current === 'map') wired.map.turn(control);
      else if (this.current === 'airport') wired.airport.turn(control, steps);
      else this.functionPage(this.current)?.turn(control, steps);
      return;
    }
    const { action } = event;
    if (action === 'down') this.down.set(control, this.now);
    const since = this.down.get(control);
    if (action === 'up') this.down.delete(control);
    // A button that was down when the unit got its power says nothing to it until it is pressed anew.
    if (since === undefined) return;

    if (control === 'POWER') {
      if (action !== 'down') return;
      this.switchedOn = !this.switchedOn;
      wired.shared.store.set(POWER_KEY, this.switchedOn ? '1' : '0');
      return;
    }
    const button = { control, action, heldMs: this.now - since };
    const running = this.current !== 'off' && this.current !== 'starting' && this.current !== 'start-up' && this.current !== 'warning';
    if (running && action === 'down' && this.selectFunction(control)) return;
    switch (this.current) {
      case 'start-up':
        if (action === 'down' && control === 'KEY1') this.show('warning');
        return;
      case 'warning':
        if (action === 'down' && control === 'KEY1') this.show('map');
        return;
      case 'map':
        // What the pointer is on is found as the map is drawn, and MORE INFO asks for it.
        if (action === 'down') this.frame();
        wired.map.button(button);
        return;
      case 'airport':
        wired.airport.button(button);
        return;
      case 'aux':
        wired.aux.button(button);
        return;
      default:
        this.functionPage(this.current)?.button(button);
    }
  }

  private show(page: MapDisplayPage): void {
    this.current = page;
    // The key that led here has done its work: that it is still down means nothing to the page that follows.
    this.down.clear();
    if (this.wired !== null) this.wired.shared.stale = true;
  }

  // ---------------------------------------------------------------------- time

  tick(clock: Clock): void {
    const { wired } = this;
    if (this.disposed || wired === null || this.aircraft === null) return;
    this.now = clock.now;
    wired.shared.now = clock.now;
    // A connection that cannot tell whether the bus has power is taken to have it.
    const powered = this.switchedOn && this.aircraft.inputs.avionicsPower !== false;
    if (!powered) {
      if (this.current !== 'off') this.show('off');
      return;
    }
    if (this.current === 'off') this.start(wired);
    if (this.current === 'starting' && this.now - this.poweredAt >= START_UP_MS) this.show('start-up');
    this.listen(wired);
    wired.traffic.wire();
    // What is shown is what stays, when more or less is fed than was.
    if (this.current === 'wx') this.wxPage = this.weatherPage ?? this.wxPage;
    if (this.current === 'map') wired.map.tick();
    const alone = this.functionPage(this.current) !== null;
    // The simulator, and with it a sensor, has gone: its page goes with it.
    if (!alone && (this.current === 'wx' || this.current === 'traffic' || this.current === 'terrain')) this.show('map');
    // The other aircraft and the strikes move also while the GPS says nothing.
    if ((alone || this.current === 'map') && this.now - this.drawnAt >= REFRESH_MS) wired.shared.stale = true;
  }

  /** The unit gets power. Switching off and on resets everything. */
  private start({ shared, map, storm, nexrad, traffic, terrain }: NonNullable<typeof this.wired>): void {
    this.poweredAt = this.now;
    this.received = null;
    this.ignored = this.line?.last?.sequence ?? 0;
    Object.assign(shared, { message: null, readout: null, upTrue: 0, upMag: 0 });
    map.reset();
    for (const page of [storm, nexrad, traffic, terrain]) page.reset();
    this.wxPage = 'storm';
    this.show(this.options.quickStart === true ? 'map' : 'starting');
  }

  /** Take what has come over the line, and notice when nothing has. */
  private listen({ shared, map }: NonNullable<typeof this.wired>): void {
    const last = this.line?.last ?? null;
    if (last !== null && last.sequence !== (this.received?.sequence ?? this.ignored)) {
      this.received = { ...last, at: this.now };
      const { message } = last;
      shared.message = message;
      if (message.trackMag !== null) shared.upMag = message.trackMag;
      if (message.trackTrue !== null) shared.upTrue = message.trackTrue;
      this.locate();
    } else if (shared.message !== null && this.received !== null && this.now - this.received.at > LINE_QUIET_MS) {
      // Nothing has come over the line for too long.
      shared.message = null;
      shared.readout = null;
    } else return;
    map.heard();
    shared.stale = true;
  }

  /** Name the position by the nearest place the set-up lets it be named by. */
  private locate(): void {
    if (this.wired === null) return;
    const { shared } = this.wired;
    const position = shared.message?.position ?? null;
    const reference = position === null ? null : positionReference(shared.nav, position, shared.settings.reference);
    shared.readout = reference === null ? null : positionReadout(reference);
  }

  // -------------------------------------------------------------------- picture

  frame(): Frame {
    const dark = this.current === 'off' || this.current === 'starting';
    this.buffer.brightness = dark ? 0 : this.brightness / BRIGHTNESS_STEPS;
    if (this.wired !== null && this.wired.shared.stale) {
      this.wired.shared.stale = false;
      this.drawnAt = this.now;
      this.draw(this.wired);
    }
    return this.buffer;
  }

  private draw({ shared, map, airport, aux }: NonNullable<typeof this.wired>): void {
    const expires = expiry(shared.nav.info?.expires ?? null);
    switch (this.current) {
      case 'off':
      case 'starting':
        this.buffer.clear();
        break;
      case 'start-up':
        drawStartUp(this.buffer, `Version ${SOFTWARE_VERSION} ${REGION_SHORT} ${expires.short}`, this.selfTest());
        break;
      case 'warning':
        drawWarning(this.buffer, expires.day, REGION, shared.nav.info?.source ?? '');
        break;
      case 'map':
        map.draw(this.buffer);
        break;
      case 'airport':
        map.drawBeneath(this.buffer);
        airport.draw(this.buffer);
        break;
      case 'aux':
        aux.draw(this.buffer);
        break;
      default:
        this.functionPage(this.current)?.draw(this.buffer);
    }
  }

  private get hasDatabase(): boolean {
    return this.wired !== null && this.wired.shared.nav !== EMPTY_NAV_DATA;
  }

  /**
   * The self test's list. An
   * item has one when what it names is there and well: a weather radar never is.
   */
  private selfTest(): SelfTest {
    const { sensors, terrain } = this.wired?.shared ?? { sensors: NO_SENSORS, terrain: null };
    return [
      ['HARDWARE', true],
      ['MEMORY CONTENTS', true],
      ['DATABASE CONTENTS', this.hasDatabase],
      ['WX RADAR INTERFACE', false],
      ['TRAFFIC INTERFACE', sensors.traffic !== null],
      ['TERRAIN INTERFACE', terrain !== null],
      ['FIS INTERFACE', sensors.weather !== null],
      ['SYSTEM INTERFACE', true],
    ];
  }

  lamps(): LampState {
    // The airport page belongs to the map: its key leads back there.
    const map = this.current === 'map' || this.current === 'airport';
    const keys = this.current === 'map' ? this.wired?.map.lamps() : this.functionPage(this.current)?.lamps();
    return {
      MAP: map,
      WX: this.current === 'wx',
      TRFC: this.current === 'traffic',
      TERR: this.current === 'terrain',
      AUX: this.current === 'aux',
      MODE: keys?.MODE ?? false,
      RNG_UP: keys?.RNG_UP ?? false,
      RNG_DOWN: keys?.RNG_DOWN ?? false,
      VIEW: keys?.VIEW ?? false,
      OVLY: keys?.OVLY ?? false,
      // Guide p. 5: lit when there is something wrong with the unit, a failed self test for one. Without a data card there is.
      FAULT: this.current !== 'off' && this.current !== 'starting' && !this.hasDatabase,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.current = 'off';
    this.buffer.clear();
    this.buffer.brightness = 0;
  }
}
