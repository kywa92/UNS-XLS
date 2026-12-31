/**
 * The MAP function: the moving map, its ranges and auto zoom, the pointer with
 * what it is on, the choice of overlays, and the pop-ups of the keys that are held.
 *
 * Decided here, in one place each: where the pointer
 * starts and how fast it goes, how near to a thing it must be, how long the unit
 * takes to look a boundary up, which part of the screen auto zoom keeps the
 * waypoint in, that PBRG is magnetic as TRK is.
 *
 * Also here: the page with the topography on, lightning and traffic laid over the
 * map, and the PLAN view. VIEW switches between the map and the plan: north up, round the waypoint that the flight management system has
 * stepped to, with no weather and no traffic, as on a Boeing's display in PLN.
 *
 * Pure: no Node, no browser; time is what the host says it is.
 */

import { bearingTrue } from '../../geo/course.ts';
import type { Position } from '../../geo/position.ts';
import { distanceNm } from '../../geo/position.ts';
import { drawText, textWidth } from '../glass/font.ts';
import type { FrameBuffer } from '../glass/frame.ts';
import { drawLine } from '../glass/shapes.ts';
import type { Window } from '../mapcore/lines.ts';
import { distanceToLine, isInside } from '../mapcore/lines.ts';
import type { MapView } from '../mapcore/projection.ts';
import { Projection } from '../mapcore/projection.ts';
import type { NavAirspace, NavLimit } from '../navdb/navdata.ts';
import { BOLD, TINY, UNIT_KT, UNIT_NM } from './font.ts';
import { drawBox, drawCentred, drawDataBox, drawJoystickLabel, drawKnobLabel, drawMessageBox, drawPanel, drawPopUp, drawSoftLabel } from './furniture.ts';
import { drawPointer } from './icons.ts';
import type { Info } from './info.ts';
import { drawInfo, latitudeLongitude } from './info.ts';
import type { Drawn, MapScene, OnMap } from './map.ts';
import { drawMap, drawNorthPointer, mapView } from './map.ts';
import { COLOUR, FIRST_MAP_RANGE, MAP_RANGES, SCREEN_WIDTH } from './panel.ts';
import { drawLegend, Overlays } from './overlays.ts';
import { planOf, reviewOf } from './plan.ts';
import { facility } from './position-reference.ts';
import type { MapSettings } from './settings.ts';
import { symbolShown } from './settings.ts';
import type { ButtonEvent, PowerLabels, Shared } from './shared.ts';
import { HELD_MS } from './shared.ts';
import { drawTraffic, noseOn, NORMAL_VOLUME } from './traffic-page.ts';
import { drawLightning } from './weather-page.ts';

/** Without a movement of the joystick for this long the map moves again. */
export const POINTER_REST_MS = 30_000;
/** The pointer has rested this long on a boundary before the unit has looked it up. */
export const LOOK_UP_MS = 500;
/** How near the tip of the pointer has to be to a symbol, and to a line, in pixels. */
const NEAR_SYMBOL = 6;
const NEAR_LINE = 4;
/** The pointer's step when the joystick is moved, and how large it grows while it is held. */
const FIRST_STEP = 2;
const LARGEST_STEP = 12;
/** Where the pointer can go: the map above the boxes. */
const POINTER_AREA: Window = { left: 0, top: 0, right: SCREEN_WIDTH - 1, bottom: 201 };
/** Auto zoom keeps the waypoint in here: clear of the boxes, the legend and the labels. It takes a smaller range only when the waypoint is well inside. */
const IN_VIEW: Window = { left: 22, top: 20, right: 296, bottom: 196 };
const WELL_IN_VIEW = 10;

const NO_VALUE = '---';
const TOPO_KEY = 'map.topography';

/** Three digits, north as 360. */
export function course(degrees: number): string {
  const whole = ((Math.round(degrees) % 360) + 360) % 360;
  return String(whole === 0 ? 360 : whole).padStart(3, '0');
}

const distanceText = (nm: number): string => (nm < 999.95 ? nm.toFixed(1) : String(Math.round(nm)));

/** The boxes along the bottom of the map and of the airport page. */
export function drawPositionRow(frame: FrameBuffer, shared: Shared, position: string | null): void {
  const { message } = shared;
  const fix = message !== null && message.position !== null;
  const track = fix ? message.trackMag : null;
  const speed = fix ? message.groundSpeedKt : null;
  drawDataBox(frame, { box: [2, 63, 219, 232], label: 'TRK:', value: track === null ? NO_VALUE : course(track) });
  drawDataBox(frame, { box: [65, 130, 219, 232], label: 'GS:', value: speed === null ? NO_VALUE : String(Math.round(speed)), valueRight: 115, unit: { glyph: UNIT_KT, x: 118 } });
  drawDataBox(frame, { box: [132, 315, 219, 232], label: 'POS: ', value: position ?? NO_VALUE });
}

interface Pointing {
  x: number;
  y: number;
  /** The map as it stood when the joystick was first moved, and has been pushed since. */
  centre: Position;
  up: number;
  movedAt: number;
  /** How many times the joystick has been held on since it went down. */
  held: number;
  before: { range: number; auto: boolean };
  info: Info | null;
}

/** What the pointer is on. */
type Designated = { kind: 'point'; what: OnMap } | { kind: 'airspace'; shape: NavAirspace } | null;

type PopUp = 'map' | 'overlays' | 'auto zoom';

const JOYSTICK: Readonly<Record<string, readonly [number, number]>> = { JOY_UP: [0, -1], JOY_DOWN: [0, 1], JOY_LEFT: [-1, 0], JOY_RIGHT: [1, 0] };

/** How high an airspace begins, for the choice between two that share a line. One whose limit is not known comes last. */
function floorOf(limit: NavLimit | null): number {
  return limit === null ? Infinity : limit.kind === 'altitude' ? limit.feet : limit.kind === 'ground' ? 0 : Infinity;
}

export class MapPage {
  private readonly shared: Shared;
  private readonly openAirport: (ident: string | null) => void;
  private range = MAP_RANGES.indexOf(FIRST_MAP_RANGE);
  private auto = false;
  private pointing: Pointing | null = null;
  private readonly joystickDown = new Set<string>();
  private readonly overlays: Overlays;
  /** The land is under the map. The MAP key steps between the two pages. */
  private topography: boolean;
  /** The view of the flight plan in place of the map: VIEW switches it. */
  private planView = false;
  /** The MAP key went down on this page, and letting it go steps to the other one. */
  private mapPressed = false;
  private popUp: PopUp | null = null;
  private designated: Designated = null;
  private lookedUp = false;

  /** `openAirport` shows an airport's page: that of the identifier, or the first of the database. */
  constructor(shared: Shared, openAirport: (ident: string | null) => void) {
    this.shared = shared;
    this.openAirport = openAirport;
    this.overlays = new Overlays(shared, 'map', ['plan', 'storm', 'traffic'], ['plan', 'storm', 'traffic']);
    this.topography = new Map(shared.store.entries()).get(TOPO_KEY) !== '0';
  }

  get rangeNm(): number {
    return MAP_RANGES[this.range] as number;
  }

  get autoZoom(): boolean {
    return this.auto;
  }

  get isPointing(): boolean {
    return this.pointing !== null;
  }

  /** The PLAN view is on. */
  get showsPlan(): boolean {
    return this.planView;
  }

  /** The topography is on, and there is one. */
  get onLand(): boolean {
    return this.topography && this.shared.terrain !== null;
  }

  /** The unit has been switched on. */
  reset(): void {
    this.range = MAP_RANGES.indexOf(FIRST_MAP_RANGE);
    this.auto = false;
    this.planView = false;
    this.leave();
  }

  /** Another function is shown: whatever was begun here is over. */
  leave(): void {
    this.resetStick();
    this.overlays.end(false);
    this.popUp = null;
    this.mapPressed = false;
    this.joystickDown.clear();
  }

  // ------------------------------------------------------------------ controls

  button(event: ButtonEvent): void {
    const { control, action, heldMs } = event;
    const joystick = JOYSTICK[control];
    if (joystick !== undefined) {
      if (action === 'up') this.joystickDown.delete(control);
      else this.moveJoystick(control, joystick, action === 'down');
      return;
    }
    if (action === 'up') {
      if (this.popUp !== null) this.touch();
      else if (control === 'MAP' && this.mapPressed && this.shared.terrain !== null) {
        this.topography = !this.topography;
        this.shared.store.set(TOPO_KEY, this.topography ? '1' : '0');
        this.touch();
      }
      if (control === 'MAP') this.mapPressed = false;
      this.popUp = null;
      return;
    }
    if (action === 'hold') {
      if (heldMs >= HELD_MS && this.popUp === null) this.hold(control);
      return;
    }
    if (this.overlays.choosing) {
      if (control === 'MAP') this.overlays.end(false);
      else this.overlays.press(control);
      if (!this.overlays.isChosen('plan')) this.auto = false;
      return;
    }
    if (control === 'MAP') this.mapPressed = true;
    if (control === 'KEY2') this.stepRange(1);
    else if (control === 'KEY3') this.stepRange(-1);
    else if (this.pointing !== null) {
      if (this.pointing.info !== null) return;
      if (control === 'KEY1') this.resetStick();
      else if (control === 'KEY4') this.moreInfo();
    } else if (control === 'KEY4') {
      this.planView = !this.planView;
      if (!this.planView) this.zoom();
      this.touch();
    } else if (control === 'KEY5') this.overlays.begin();
  }

  turn(control: string): void {
    // Either knob, while the map moves, opens the page on which an airport is looked up.
    if ((control === 'OUTER' || control === 'INNER') && this.pointing === null && !this.overlays.choosing) this.openAirport(null);
  }

  private hold(control: string): void {
    if (control === 'MAP') this.popUp = 'map';
    else if (control === 'KEY5' && this.overlays.choosing) this.popUp = 'overlays';
    else if ((control === 'KEY2' || control === 'KEY3') && !this.overlays.choosing && this.pointing === null && !this.planView) {
      this.popUp = 'auto zoom';
      this.auto = this.canZoom;
      this.zoom();
    } else return;
    this.touch();
  }

  private touch(): void {
    this.shared.stale = true;
  }

  // ------------------------------------------------------------------- range

  private stepRange(step: 1 | -1): void {
    const next = this.range + step;
    if (this.auto) this.auto = false;
    else if (next >= MAP_RANGES.length) {
      // Once more at the largest range is one of the two ways into auto zoom.
      if (this.pointing === null && this.canZoom && !this.planView) {
        this.auto = true;
        this.zoom();
        this.touch();
      }
      return;
    }
    if (next < 0 || next >= MAP_RANGES.length) {
      this.touch();
      return;
    }
    const held = this.pointing === null ? null : { ...this.pointing, place: new Projection(this.view()).toPlace([this.pointing.x, this.pointing.y]) };
    this.range = next;
    if (this.pointing !== null && held !== null) {
      // The place under the pointer stays under it.
      const [x, y] = this.view().origin;
      this.pointing.centre = new Projection({ ...this.view(), centre: held.place }).toPlace([2 * x - held.x, 2 * y - held.y]);
      // Seen from the new centre the way there is not quite the way back; once more takes out what is left.
      const now = new Projection(this.view());
      const [px, py] = now.toScreen(held.place);
      this.pointing.centre = now.toPlace([x + px - held.x, y + py - held.y]);
    }
    this.lookedUp = false;
    this.touch();
  }

  /** Auto zoom needs a waypoint to keep in view, and the plan on the map. */
  private get canZoom(): boolean {
    return this.overlays.isChosen('plan') && (planOf(this.shared.message)?.active ?? null) !== null;
  }

  /** Take the smallest range that has the active waypoint on the screen. */
  private zoom(): void {
    const plan = planOf(this.shared.message);
    const position = this.shared.message?.position ?? null;
    if (!this.auto || this.planView || position === null || plan === null || plan.active === null) return;
    for (const [index, range] of MAP_RANGES.entries()) {
      const at = new Projection(mapView(this.shared.settings, position, this.shared.upTrue, range)).toScreen(plan.active.position);
      const inset = index < this.range ? WELL_IN_VIEW : 0;
      const window = { left: IN_VIEW.left + inset, top: IN_VIEW.top + inset, right: IN_VIEW.right - inset, bottom: IN_VIEW.bottom - inset };
      if (!isInside(window, at) && index < MAP_RANGES.length - 1) continue;
      this.range = index;
      return;
    }
  }

  // ----------------------------------------------------------------- pointer

  private moveJoystick(control: string, [dx, dy]: readonly [number, number], first: boolean): void {
    const position = this.shared.message?.position ?? null;
    if (this.overlays.choosing || (position === null && this.pointing === null)) return;
    if (first) this.joystickDown.add(control);
    else if (!this.joystickDown.has(control)) return;
    let pointing = this.pointing;
    if (pointing === null) {
      const view = this.view();
      pointing = { x: view.origin[0], y: view.origin[1], centre: view.centre, up: view.up, movedAt: 0, held: 0, before: { range: this.range, auto: this.auto }, info: null };
      this.pointing = pointing;
      this.auto = false;
    }
    pointing.movedAt = this.shared.now;
    this.lookedUp = false;
    this.touch();
    if (pointing.info !== null) {
      // The joystick's label reads CLEAR now: the box goes, and the pointer stays where it is until the joystick is moved again.
      pointing.info = null;
      this.joystickDown.clear();
      return;
    }
    pointing.held = first ? 0 : pointing.held + 1;
    const step = Math.min(LARGEST_STEP, FIRST_STEP + pointing.held);
    const { left, top, right, bottom } = POINTER_AREA;
    const x = pointing.x + dx * step;
    const y = pointing.y + dy * step;
    pointing.x = Math.min(right, Math.max(left, x));
    pointing.y = Math.min(bottom, Math.max(top, y));
    // What the pointer could not go, the map goes under it.
    const [over, down] = [x - pointing.x, y - pointing.y];
    if (over !== 0 || down !== 0) {
      const view = this.view();
      pointing.centre = new Projection(view).toPlace([view.origin[0] + over, view.origin[1] + down]);
    }
  }

  private resetStick(): void {
    if (this.pointing === null) return;
    this.range = this.pointing.before.range;
    this.auto = this.pointing.before.auto;
    this.pointing = null;
    this.designated = null;
    this.zoom();
    this.touch();
  }

  private moreInfo(): void {
    const { designated, pointing } = this;
    if (designated === null || pointing === null) return;
    if (designated.kind === 'airspace') pointing.info = { kind: 'airspace', shape: designated.shape };
    else {
      const { what } = designated;
      if (what.kind === 'airport') {
        this.openAirport(what.airport.place.ident);
        return;
      }
      if (what.kind === 'navaid') pointing.info = { kind: 'navaid', place: what.place };
      else pointing.info = what.kind === 'fix' ? { kind: 'place', ident: what.place.ident, position: what.place.position } : { kind: 'place', ident: what.ident, position: what.position };
    }
    this.touch();
  }

  /** What the tip of the pointer is on: the nearest symbol, or when it has rested, the boundary that begins lowest. */
  private designate({ points, airspaces }: Drawn, pointing: Pointing): Designated {
    let nearest: OnMap | null = null;
    let least = NEAR_SYMBOL;
    for (const what of points) {
      const distance = Math.hypot(what.at[0] - pointing.x, what.at[1] - pointing.y);
      // Of two in one place the later one is on top. An airport and a waypoint of the plan at one place: the airport says more.
      if (distance > least || (distance === least && nearest?.kind === 'airport')) continue;
      if (nearest?.kind === 'airport' && what.kind === 'waypoint' && Math.hypot(what.at[0] - nearest.at[0], what.at[1] - nearest.at[1]) < 2) continue;
      nearest = what;
      least = distance;
    }
    if (nearest !== null) return { kind: 'point', what: nearest };
    if (!this.lookedUp) return null;
    let lowest: NavAirspace | null = null;
    for (const { airspace, pieces } of airspaces) {
      if (!pieces.some((piece) => distanceToLine([pointing.x, pointing.y], piece) <= NEAR_LINE)) continue;
      if (lowest === null || floorOf(airspace.shape.lower) < floorOf(lowest.lower)) lowest = airspace.shape;
    }
    return lowest === null ? null : { kind: 'airspace', shape: lowest };
  }

  // -------------------------------------------------------------------- time

  tick(): void {
    const { pointing, shared } = this;
    if (pointing === null || pointing.info !== null) return;
    if (this.joystickDown.size > 0) return;
    const rested = shared.now - pointing.movedAt;
    if (rested >= POINTER_REST_MS) this.resetStick();
    else if (!this.lookedUp && rested >= LOOK_UP_MS) {
      this.lookedUp = true;
      this.touch();
    }
  }

  /** A message has come over the line, or the line has gone quiet. */
  heard(): void {
    // Losing the flight plan is one of the ways out of auto zoom.
    if (this.auto && !this.canZoom) this.auto = false;
    if (this.overlays.choosing && !this.overlays.offers) this.overlays.end(false);
    this.zoom();
  }

  // ----------------------------------------------------------------- picture

  /** The settings as this view has them: a plan has north up, whatever the map has. */
  private get settings(): MapSettings {
    const { settings } = this.shared;
    return this.planView ? { ...settings, orientation: 'north' } : settings;
  }

  private view(): MapView {
    const { message, upTrue } = this.shared;
    const { settings } = this;
    const about = this.planView ? reviewOf(message).centre?.position : undefined;
    const centre = this.pointing?.centre ?? about ?? message?.position ?? { lat: 0, lon: 0 };
    const view = mapView(settings, centre, upTrue, this.rangeNm);
    return this.pointing === null ? view : { ...view, up: this.pointing.up };
  }

  /** The map and all that lies on it. */
  draw(frame: FrameBuffer): void {
    const { pointing } = this;
    const { message } = this.shared;
    const position = message?.position ?? null;
    const scene = this.scene(frame);
    const drawn = drawMap(frame, { ...scene, chosen: this.designated?.kind === 'airspace' ? this.designated.shape.id : null });
    if (pointing === null) this.designated = null;
    else {
      const before = this.designated;
      this.designated = this.designate(drawn, pointing);
      // A boundary that has just been found is drawn heavier, and one that is left as before: the map is drawn once more for it.
      const id = (what: Designated): number | null => (what?.kind === 'airspace' ? what.shape.id : null);
      if (id(before) !== id(this.designated)) drawMap(frame, { ...scene, chosen: id(this.designated) });
      if (position !== null) drawLine(frame, ...drawn.projection.toScreen(position), pointing.x, pointing.y, COLOUR.white);
    }
    this.drawFurniture(frame, pointing, drawn.projection, position);
    // The pointer and its words go over the labels: it can be put on what stands behind one.
    if (pointing !== null) {
      this.drawPointer(frame, pointing);
      if (pointing.info !== null) drawInfo(frame, pointing.info);
    }
    if (message === null) drawMessageBox(frame, 'NO EXTERNAL POSITION DATA', 107);
    else if (position === null && !(this.planView && reviewOf(message).centre !== null)) drawMessageBox(frame, 'INVALID EXTERNAL POSITION DATA', 107);
    this.drawPopUp(frame);
  }

  /** The map by itself, as it is seen beside the airport page. */
  drawBeneath(frame: FrameBuffer): void {
    drawMap(frame, { ...this.scene(frame), chosen: null });
  }

  /** What is on the map, less the airspace that the pointer has found. */
  private scene(frame: FrameBuffer): Omit<MapScene, 'chosen'> {
    const { shared, planView, overlays, settings } = this;
    const { message, features, terrain, borders } = shared;
    const position = message?.position ?? null;
    const view = this.view();
    const { other, centre } = planView ? reviewOf(message) : { other: null, centre: null };
    const review = message?.review ?? null;
    // Without a position no leg is flown, and the plan can still be looked at.
    const plan = planOf(message) ?? (planView && review !== null && review.active ? { route: { waypoints: review.waypoints, active: null }, active: null } : null);
    return {
      view, rangeNm: this.rangeNm, settings, features,
      plan: overlays.isChosen('plan') || planView ? plan : null,
      aircraft: position === null ? null : { position, trackTrue: message?.trackTrue ?? null },
      land: this.onLand && terrain !== null ? { terrain, borders } : null,
      aboutPlace: centre !== null,
      other,
      ...(planView ? {} : { over: (projection: Projection) => this.drawOver(frame, projection, position) }),
    };
  }

  /** Lightning and other aircraft, as far as the set-up lets them be drawn at this range. */
  private drawOver(frame: FrameBuffer, projection: Projection, position: Position | null): void {
    const { shared, overlays, rangeNm } = this;
    const { limits } = shared.settings;
    if (overlays.shows('storm') && symbolShown(limits.lightning, rangeNm)) drawLightning(frame, shared.strikes(), projection, rangeNm, COLOUR.red);
    const { traffic } = shared.sensors;
    if (overlays.shows('traffic') && traffic !== null && position !== null && symbolShown(limits.traffic, rangeNm)) {
      const data = traffic.read();
      drawTraffic(frame, data, { origin: projection.toScreen(position), pixelsPerNm: projection.view.pixelsPerNm, nose: noseOn(data.headingTrue, projection.view.up), volume: NORMAL_VOLUME, absoluteFrom: null, edge: null, onLand: this.onLand });
    }
  }

  private drawPointer(frame: FrameBuffer, pointing: Pointing): void {
    const tag = this.tag();
    if (tag !== '') {
      const width = textWidth(BOLD, tag) + 2;
      // To the right of the tip. Where there is no room for it, over the pointer, and at the top of the screen under it.
      const fits = pointing.x + 7 + width < SCREEN_WIDTH;
      const left = fits ? pointing.x + 7 : Math.max(2, SCREEN_WIDTH - 2 - width);
      const top = fits ? pointing.y - 6 : pointing.y < 36 ? pointing.y + 14 : pointing.y - 16;
      frame.fillRect(left, top, width, 12, COLOUR.white);
      drawText(frame, BOLD, tag, left + 1, top + 1, COLOUR.black);
    }
    drawPointer(frame, pointing.x, pointing.y);
  }

  /** The words beside the pointer: `KEMP EMPORIA MUN`, `EMP VORTAC`. */
  private tag(): string {
    const { designated } = this;
    if (designated === null) return '';
    if (designated.kind === 'airspace') return designated.shape.name.toUpperCase();
    const { what } = designated;
    switch (what.kind) {
      case 'airport': return `${what.airport.place.ident} ${what.airport.place.name}`.trim().toUpperCase();
      case 'navaid': return `${what.place.ident} ${facility(what.place)}`;
      case 'fix': return what.place.ident;
      case 'waypoint': return what.ident;
    }
  }

  private drawFurniture(frame: FrameBuffer, pointing: Pointing | null, projection: Projection, position: Position | null): void {
    const { shared, overlays, settings } = this;
    const { message } = shared;
    // The pointer shows magnetic north, by the track in the box beside it; with north up it stands upright.
    drawNorthPointer(frame, settings.orientation === 'north' ? 0 : -shared.upMag, this.onLand);
    const distance = position === null ? null : (message?.active?.distanceNm ?? null);
    drawDataBox(frame, { box: [2, 82, 2, 15], label: 'DIS:', value: distance === null ? NO_VALUE : distanceText(distance), valueRight: 67, unit: { glyph: UNIT_NM, x: 70 } });
    drawDataBox(frame, { box: [2, this.auto ? 112 : 86, 204, 217], label: 'RNG:', value: String(this.rangeNm), valueRight: 71, unit: { glyph: UNIT_NM, x: 74 } });
    if (this.auto) drawText(frame, TINY, 'AUTO', 92, 208, COLOUR.black);
    drawPositionRow(frame, shared, pointing === null ? shared.readout : latitudeLongitude(projection.toPlace([pointing.x, pointing.y])));

    if (this.planView) drawDataBox(frame, { box: [92, 228, 2, 15], label: 'PLAN: ', value: reviewOf(message).centre?.ident ?? NO_VALUE });

    // The column of the functions there are: a data source that is not installed has no icon.
    drawLegend(frame, shared, { plan: overlays.shows('plan') || this.planView, storm: overlays.shows('storm') && !this.planView, traffic: overlays.shows('traffic') && !this.planView, terrain: this.onLand });

    if (pointing !== null && position !== null) {
      const place = projection.toPlace([pointing.x, pointing.y]);
      const far = distanceNm(position, place);
      const bearing = far < 0.05 ? null : bearingTrue(position, place) - (message?.variationEast ?? 0);
      drawDataBox(frame, { box: [88, 177, 204, 217], label: 'PDIS:', value: distanceText(far), valueRight: 162, unit: { glyph: UNIT_NM, x: 165 } });
      drawDataBox(frame, { box: [179, 252, 204, 217], label: 'PBRG:', value: bearing === null ? NO_VALUE : course(bearing) });
    }
    if (overlays.choosing) overlays.drawLabels(frame, this.popUp !== 'overlays');
    else if (pointing?.info != null) {
      drawJoystickLabel(frame, 'CLEAR');
    } else {
      drawJoystickLabel(frame, null);
      if (pointing === null) drawKnobLabel(frame, 'DATA');
      else {
        drawSoftLabel(frame, 1, 'RESET STICK');
        drawSoftLabel(frame, 4, 'MORE INFO');
      }
    }
  }

  private drawPopUp(frame: FrameBuffer): void {
    switch (this.popUp) {
      case null:
        return;
      case 'map':
        // Two pages are listed. Without terrain there is the one.
        if (this.shared.terrain === null) drawPopUp(frame, [94, 224, 86, 130], 'MAP FUNCTIONS', [{ text: 'TOPO OFF MAP', chosen: true }]);
        else drawPopUp(frame, [94, 224, 86, 147], 'MAP FUNCTIONS', [{ text: 'TOPO ON MAP', chosen: this.topography }, { text: 'TOPO OFF MAP', chosen: !this.topography }]);
        return;
      case 'overlays':
        this.overlays.drawStatus(frame);
        return;
      case 'auto zoom': {
        drawPanel(frame, [74, 244, 95, 138]);
        drawCentred(frame, BOLD, 'MAP AUTO ZOOM', 74, 244, 100, COLOUR.blue);
        frame.hLine(74, 115, 171, COLOUR.blue);
        frame.fillRect(77, 121, 165, 14, COLOUR.black);
        drawCentred(frame, BOLD, `AUTO ZOOM ${this.auto ? 'ENABLED' : 'DISABLED'}`, 77, 241, 123, COLOUR.yellow);
        if (this.auto) {
          drawBox(frame, [72, 247, 179, 198], COLOUR.white, COLOUR.black);
          drawCentred(frame, BOLD, `AUTO ZOOMING TO ${this.rangeNm}nm`, 72, 247, 184, COLOUR.black);
        }
      }
    }
  }

  // ------------------------------------------------------------------- lamps

  /** The power labels that are lit: those whose key does what is printed beside it. */
  lamps(): PowerLabels {
    const range = !this.overlays.choosing;
    const moving = range && this.pointing === null;
    return { MODE: false, RNG_UP: range, RNG_DOWN: range, VIEW: moving, OVLY: moving && this.overlays.offers };
  }
}
