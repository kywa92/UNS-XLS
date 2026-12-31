/**
 * The map of the map display with everything that lies on it, from the ground up:
 * airspace, airways, range rings, symbols, names, the flight plan, the track line
 * and the aircraft. It is the page with the topography off, which has nothing
 * on it but what is in the navigation database. The other page comes with the
 * terrain and the cartography.
 *
 * What was drawn is given back, so that the pointer can say what it is on.
 *
 * Pure: no Node, no browser, no time.
 */

import type { MapLine } from '../../terrain/lines.ts';
import type { TerrainSource } from '../../terrain/terrain.ts';
import { isPattern, wayLines } from '../../bus/way.ts';
import type { LinePiece, LinePosition, LineReview, LineRoute, LineWaypoint } from '../bus/gps-line.ts';
import { advance } from '../../geo/course.ts';
import type { Position } from '../../geo/position.ts';
import { distanceNm } from '../../geo/position.ts';
import { drawGlyph, drawText, textWidth } from '../glass/font.ts';
import type { FrameBuffer } from '../glass/frame.ts';
import type { Point } from '../glass/shapes.ts';
import { drawCircle, drawLine, drawPolygon, drawPolyline, fillPolygon } from '../glass/shapes.ts';
import { LabelRoom } from '../mapcore/declutter.ts';
import type { Window } from '../mapcore/lines.ts';
import { clipSegment, greatCircle, isInside, projectLine } from '../mapcore/lines.ts';
import type { MapView, ScreenPoint } from '../mapcore/projection.ts';
import { Projection } from '../mapcore/projection.ts';
import type { NavPlace } from '../navdb/navdata.ts';
import type { AirportOnMap, AirspaceOnMap, MapFeatures } from './features.ts';
import { SMALL, THIN, TINY } from './font.ts';
import type { Box } from './furniture.ts';
import { drawTinyLabel, tinyLabelBox } from './furniture.ts';
import { drawAeroplane, drawAirport, drawWaypoint, INTERSECTION, NDB, VOR, VOR_DME } from './icons.ts';
import { COLOUR, SCREEN_HEIGHT, SCREEN_WIDTH } from './panel.ts';
import type { ItemId, MapSettings } from './settings.ts';
import { itemDef, nameShown, symbolShown } from './settings.ts';
import { drawTopography } from './topography.ts';

/** Where the map is drawn: the whole screen. */
export const MAP_WINDOW: Window = { left: 0, top: 0, right: SCREEN_WIDTH - 1, bottom: SCREEN_HEIGHT - 1 };

/** The aircraft's place on the screen and the radius of the outer ring, by which way is up. The inner ring is half of it. */
export const LAYOUT = {
  track: { aircraft: [160, 156], ring: 136 },
  north: { aircraft: [160, 117], ring: 104 },
} as const satisfies Record<MapSettings['orientation'], { aircraft: Point; ring: number }>;

/** The view of a map round a place: at the outer ring lies the range. */
export function mapView(settings: MapSettings, centre: Position, upTrue: number, rangeNm: number): MapView {
  const { aircraft, ring } = LAYOUT[settings.orientation];
  return { centre, origin: aircraft, up: settings.orientation === 'north' ? 0 : upTrue, pixelsPerNm: ring / rangeNm };
}

/** The active flight plan as it is drawn. */
export interface RouteOnMap {
  route: LineRoute | null;
  /** The waypoint flown to, and where the line to it begins. Null: the plan is drawn with no leg of it active. */
  active: { ident: string; position: LinePosition; from: LinePosition; way?: readonly LinePiece[] } | null;
}

export interface MapScene {
  view: MapView;
  rangeNm: number;
  settings: MapSettings;
  features: MapFeatures;
  /** Null without a position: nothing is drawn then but the rings and the aircraft. */
  aircraft: { position: Position; trackTrue: number | null } | null;
  /** The plan, or null: none is received, or it is not chosen to be shown. */
  plan: RouteOnMap | null;
  /** The airspace whose boundary is drawn heavier. */
  chosen: number | null;

  // What follows was added in UNS-XLS.

  /** The land under the map: the page with the topography on. Null or left out: a black screen. */
  land?: { terrain: TerrainSource; borders: readonly MapLine[] } | null;
  /** The map is drawn round a place and not round the aircraft, which stands wherever it is, or nowhere: the PLAN view. */
  aboutPlace?: boolean;
  /** Another flight plan than the active one, drawn as such. */
  other?: LineReview | null;
  /** What is laid over the map, under the aircraft: lightning, traffic. */
  over?(projection: Projection): void;
}

/** Something on the map the pointer can be put on. */
export type OnMap =
  | { kind: 'airport'; at: ScreenPoint; airport: AirportOnMap }
  | { kind: 'navaid'; at: ScreenPoint; place: NavPlace }
  | { kind: 'fix'; at: ScreenPoint; place: NavPlace }
  | { kind: 'waypoint'; at: ScreenPoint; ident: string; position: Position };

export interface Drawn {
  projection: Projection;
  points: OnMap[];
  airspaces: Array<{ airspace: AirspaceOnMap; pieces: ScreenPoint[][] }>;
}

/** Symbols whose middle is this far outside the screen can still reach into it. */
const MARGIN = 6;
const SYMBOLS: Window = { left: -MARGIN, top: -MARGIN, right: SCREEN_WIDTH - 1 + MARGIN, bottom: SCREEN_HEIGHT - 1 + MARGIN };

/** Runways take the place of an airport's symbol when the aircraft is this near and the range no larger. */
const RUNWAYS_WITHIN_NM = 5;
const RUNWAYS_RANGE_NM = 10;
/** The range at which a runway's ends have their numbers. */
const RUNWAY_ENDS_RANGE_NM = 1;
const FEET_PER_NM = 6076.11549;

const round = ([x, y]: ScreenPoint): Point => [Math.round(x), Math.round(y)];
const boxOf = (x: number, y: number, width: number, height: number): Window => ({ left: x, top: y, right: x + width - 1, bottom: y + height - 1 });
const windowOf = ([left, right, top, bottom]: Box): Window => ({ left, right, top, bottom });

export function drawMap(frame: FrameBuffer, scene: MapScene): Drawn {
  const { view, rangeNm, settings, features, aircraft, plan } = scene;
  const projection = new Projection(view);
  const drawn: Drawn = { projection, points: [], airspaces: [] };
  const fix = aircraft === null ? null : projection.toScreen(aircraft.position);
  const [x, y] = round(fix ?? view.origin);
  const { ring } = LAYOUT[settings.orientation];
  frame.clear(COLOUR.black);
  const aboutPlace = scene.aboutPlace === true;
  const land = scene.land ?? null;
  // Round a place there is a map without an aircraft too.
  const mapped = aircraft !== null || aboutPlace;
  /** The colour of a kind of thing on this page. */
  const tone = (item: ItemId, otherwise: number): number => (land === null ? itemDef(item).off : itemDef(item).on) ?? otherwise;
  if (land !== null && mapped) drawTopography(frame, projection, land.terrain, land.borders, rangeNm, SYMBOLS);

  const labels: Array<() => void> = [];
  const room = new LabelRoom(MAP_WINDOW, settings.declutter);
  if (mapped) {
    const reach = projection.reachNm(SCREEN_WIDTH, SCREEN_HEIGHT);
    const shown = (item: ItemId): boolean => symbolShown(settings.limits[item], rangeNm);
    const named = (item: ItemId): boolean => nameShown(settings.limits[item], rangeNm);

    // ------------------------------------------------------------ lines
    // An airspace drawn in several parts has its word once.
    const words = new Map<string, { label: string; line: Position[] }>();
    for (const airspace of features.airspaces(view.centre, reach, shown)) {
      const pieces = projectLine(projection, airspace.trace, true, SYMBOLS);
      if (pieces.length === 0) continue;
      drawn.airspaces.push({ airspace, pieces });
      const style = { width: airspace.shape.id === scene.chosen ? 4 : 2, ...(airspace.item === 'tower' ? { dash: [3, 3] as const } : {}) };
      for (const piece of pieces) drawPolyline(frame, piece as Point[], tone(airspace.item, COLOUR.blue), style);
      if (airspace.label === '' || !named(airspace.item)) continue;
      const { shape } = airspace;
      const key = `${airspace.label} ${(shape.kind === 'controlled' ? shape.designation : shape.name) || shape.id}`;
      const whole = words.get(key);
      if (whole === undefined) words.set(key, { label: airspace.label, line: [...airspace.trace] });
      else whole.line.push(...airspace.trace);
    }
    for (const { label, line } of words.values()) labels.push(() => labelLine(frame, room, projection, line, label));
    if (shown('airways')) {
      const names = new Map<string, Position[]>();
      for (const { airway, from, to } of features.airways(view.centre, reach)) {
        const line = greatCircle(from.position as Position, to.position as Position, 60);
        for (const piece of projectLine(projection, line, false, SYMBOLS)) drawPolyline(frame, piece as Point[], COLOUR.cyan, { width: 2, dash: [4, 4] });
        // The name stands in the middle of a stretch.
        names.set(airway, [...(names.get(airway) ?? []), line.length === 2 ? advanceHalf(line[0] as Position, line[1] as Position) : (line[line.length >> 1] as Position)]);
      }
      if (named('airways')) for (const [airway, middles] of names) labels.push(() => labelLine(frame, room, projection, middles, airway));
    }
  }

  // -------------------------------------------------------------- rings
  if (settings.rangeRings) {
    const inner = ring / 2;
    const [cx, cy] = aboutPlace ? round(view.origin) : [x, y];
    drawCircle(frame, cx, cy, inner, COLOUR.lightGrey);
    drawCircle(frame, cx, cy, ring, COLOUR.white);
    // A tick of five pixels across each ring, above the aircraft and on either side of it.
    for (const [radius, colour] of [[inner, COLOUR.lightGrey], [ring, COLOUR.white]] as const) {
      frame.vLine(cx, cy - radius - 2, 5, colour);
      frame.hLine(cx - radius - 2, cy, 5, colour);
      frame.hLine(cx + radius - 2, cy, 5, colour);
    }
  }

  if (mapped) {
    const reach = projection.reachNm(SCREEN_WIDTH, SCREEN_HEIGHT);
    const names: Array<() => void> = [];

    // ---------------------------------------------------------- symbols
    const places = (item: ItemId, kind: 'navaid' | 'fix', list: () => readonly NavPlace[], symbol: (place: NavPlace) => typeof VOR): void => {
      if (!symbolShown(settings.limits[item], rangeNm)) return;
      const name = nameShown(settings.limits[item], rangeNm);
      for (const place of list()) {
        const at = projection.toScreen(place.position);
        if (!isInside(SYMBOLS, at)) continue;
        const [px, py] = round(at);
        if (land !== null) drawHalo(frame, symbol(place), px, py);
        drawGlyph(frame, symbol(place), px, py, tone(item, COLOUR.white));
        drawn.points.push({ kind, at, place });
        if (name) names.push(() => labelPlace(frame, room, place.ident, px, py, land !== null));
      }
    };
    places('ints', 'fix', () => features.intersections(view.centre, reach), () => INTERSECTION);
    const later = names.splice(0);
    places('ndbs', 'navaid', () => features.ndbs(view.centre, reach), () => NDB);
    later.unshift(...names.splice(0));
    places('vors', 'navaid', () => features.vors(view.centre, reach), (place) => (/^V[DTM]/.test(place.navaidClass) ? VOR_DME : VOR));
    later.unshift(...names.splice(0));

    if (symbolShown(settings.limits.airports, rangeNm)) {
      const name = nameShown(settings.limits.airports, rangeNm);
      const airports = features.airports(view.centre, reach);
      const onScreen: Array<{ airport: AirportOnMap; at: ScreenPoint }> = [];
      const from = aboutPlace || aircraft === null ? view.centre : aircraft.position;
      for (const airport of airports) {
        const at = projection.toScreen(airport.place.position);
        const near = rangeNm <= RUNWAYS_RANGE_NM && airport.runways.length > 0 && distanceNm(from, airport.place.position) <= RUNWAYS_WITHIN_NM;
        if (!near && !isInside(SYMBOLS, at)) continue;
        onScreen.push({ airport, at });
        if (near) drawRunways(frame, room, projection, airport, rangeNm, view.up, land !== null);
      }
      // The less important first, so that where two symbols meet the more important one is whole.
      for (const { airport, at } of [...onScreen].reverse()) {
        const [px, py] = round(at);
        const near = rangeNm <= RUNWAYS_RANGE_NM && airport.runways.length > 0 && distanceNm(from, airport.place.position) <= RUNWAYS_WITHIN_NM;
        if (!near) drawAirport(frame, px, py, airport.symbol, airport.runwayTrue === null ? null : airport.runwayTrue - view.up, land !== null);
        drawn.points.push({ kind: 'airport', at, airport });
      }
      if (name) {
        for (const { airport, at } of onScreen) {
          const [px, py] = round(at);
          names.push(() => labelPlace(frame, room, airportLabel(airport, settings, features), px, py, land !== null));
        }
      }
    }

    // ------------------------------------------------------ flight plan
    const planLabels: Array<() => void> = [];
    if (scene.other != null) drawOther(frame, room, projection, scene.other.waypoints, rangeNm, drawn, planLabels);
    if (plan !== null) drawPlan(frame, room, projection, plan, rangeNm, drawn, planLabels);
    scene.over?.(projection);

    // The names, the most important first: the flight plan's, the airports', the navaids', the airspace's.
    for (const draw of [...planLabels, ...names, ...later, ...labels]) draw();
  }

  // ----------------------------------------------------------- aircraft
  const track = aircraft?.trackTrue ?? null;
  const turn = track === null ? 0 : track - view.up;
  if (aboutPlace && fix === null) return drawn;
  if (settings.extendedTrack && !aboutPlace && track !== null && fix !== null) {
    const far = [x + 600 * Math.sin((turn * Math.PI) / 180), y - 600 * Math.cos((turn * Math.PI) / 180)] as const;
    const part = clipSegment([x, y], far, MAP_WINDOW);
    if (part !== null) drawLine(frame, ...round(part[0]), ...round(part[1]), COLOUR.white, { dash: [3, 1] });
  }
  if (land !== null && isInside(SYMBOLS, [x, y])) {
    // On the tinted land the white aeroplane has a black edge.
    for (const [dx, dy] of AROUND) drawAeroplane(frame, x + dx, y + dy, settings.orientation === 'north' || track !== null ? turn : 0, COLOUR.black);
  }
  if (isInside(SYMBOLS, [x, y])) drawAeroplane(frame, x, y, settings.orientation === 'north' || track !== null ? turn : 0, COLOUR.white);
  return drawn;
}

const advanceHalf = (from: Position, to: Position): Position => greatCircle(from, to, distanceNm(from, to) / 2 + 1e-6)[1] as Position;

/** What an airport is called on the map: as page 1 of the set-up has it. Without a name it is its identifier. */
export function airportLabel({ place }: AirportOnMap, settings: MapSettings, features: MapFeatures): string {
  const text = settings.airportName === 'name' ? place.name : settings.airportName === 'city' ? features.cityOf(place.ident) : '';
  return text === '' ? place.ident : text.toUpperCase();
}

/** The eight pixels round one. */
const AROUND = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]] as const;

/** On the tinted land every symbol has a white edge, one pixel wide. */
function drawHalo(frame: FrameBuffer, symbol: typeof VOR, x: number, y: number): void {
  for (const [dx, dy] of AROUND) drawGlyph(frame, symbol, x + dx, y + dy, COLOUR.white);
}

/** A name to the right of its symbol, white; on the tinted land on a black strip. */
function labelPlace(frame: FrameBuffer, room: LabelRoom, text: string, x: number, y: number, strip: boolean): void {
  const width = textWidth(THIN, text) - 1;
  const place = room.take([boxOf(x + 8, y - 4, width, 8)]);
  if (place === null) return;
  if (strip) frame.fillRect(place.left - 1, place.top - 1, width + 2, 10, COLOUR.black);
  drawText(frame, THIN, text, place.left, place.top, COLOUR.white);
}

/** Where along a boundary its name may stand: at one of so many places spread round it. */
const LABEL_PLACES = 16;

/** A name on a line, at the first of some fixed places of it that is on the screen and free: fixed on the earth, so that it goes with the map. */
function labelLine(frame: FrameBuffer, room: LabelRoom, projection: Projection, line: readonly Position[], text: string): void {
  const well = { left: 12, top: 20, right: SCREEN_WIDTH - 13, bottom: 198 };
  const step = Math.max(1, Math.floor(line.length / LABEL_PLACES));
  const candidates: Window[] = [];
  // Every other place first, and those between them after, so that two names on one line begin apart.
  for (const start of [0, step]) {
    for (let i = start; i < line.length; i += step * 2) {
      const at = projection.toScreen(line[i] as Position);
      if (isInside(well, at)) candidates.push(windowOf(tinyLabelBox(text, at[0], at[1])));
    }
  }
  const place = room.take(candidates);
  if (place !== null) drawTinyLabel(frame, text, [place.left, place.right, place.top, place.bottom]);
}

/** The runways of an airport as lines: the first of the list thick, the others thin; soft ones green between white edges. */
function drawRunways(frame: FrameBuffer, room: LabelRoom, projection: Projection, airport: AirportOnMap, rangeNm: number, up: number, onLand: boolean): void {
  /** Hard runways are white on black and black on the tinted land, and so are the edges of the soft ones. */
  const ink = onLand ? COLOUR.black : COLOUR.white;
  airport.runways.forEach((runway, index) => {
    const half = runway.lengthFeet / 2 / FEET_PER_NM;
    const ends = [advance(runway.center, runway.directionTrue + 180, half), advance(runway.center, runway.directionTrue, half)].map((end) => projection.toScreen(end)) as [ScreenPoint, ScreenPoint];
    const part = clipSegment(ends[0], ends[1], SYMBOLS);
    if (part !== null) {
      const [from, to] = [round(part[0]), round(part[1])];
      const width = index === 0 ? 3 : 1;
      const soft = runway.surface !== null && !['asphalt', 'concrete', 'bituminous', 'brick'].includes(runway.surface);
      if (soft) drawLine(frame, ...from, ...to, ink, { width: width + 2 });
      drawLine(frame, ...from, ...to, soft ? COLOUR.green : ink, { width });
    }
    if (rangeNm > RUNWAY_ENDS_RANGE_NM) return;
    ends.forEach((end, which) => {
      // The number stands off the end, in the direction the runway points there.
      const turn = ((runway.directionTrue - up + (which === 0 ? 180 : 0)) * Math.PI) / 180;
      const box = windowOf(tinyLabelBox(runway.designations[which] as string, end[0] + 9 * Math.sin(turn), end[1] - 9 * Math.cos(turn)));
      const place = room.take([box]);
      if (place === null) return;
      if (onLand) frame.fillRect(place.left, place.top, place.right - place.left + 1, place.bottom - place.top + 1, COLOUR.black);
      drawText(frame, TINY, runway.designations[which] as string, place.left + 2, place.top + 2, COLOUR.white);
    });
  });
}

const isOnePlace = (a: LinePosition, b: LinePosition): boolean => a.lat === b.lat && a.lon === b.lon;

/** A leg of a flight plan as places to draw a line through: a great circle, or the way that the line says it goes. */
function legPlaces(from: LinePosition, to: LinePosition, way: readonly LinePiece[] | undefined, stepNm: number): Position[] {
  if (way === undefined) return greatCircle(from, to, stepNm);
  return wayLines(from, way).flatMap((line) => (line.length === 2 ? greatCircle(line[0] as Position, line[1] as Position, stepNm) : line));
}

function drawPlan(frame: FrameBuffer, room: LabelRoom, projection: Projection, plan: RouteOnMap, rangeNm: number, drawn: Drawn, labels: Array<() => void>): void {
  const waypoints = plan.route?.waypoints ?? [];
  // A leg is a great circle, and is drawn in stretches short enough to show it.
  const step = Math.max(5, Math.min(60, rangeNm));
  const leg = (from: LinePosition, to: LinePosition, colour: number, way?: readonly LinePiece[]): void => {
    for (const piece of projectLine(projection, legPlaces(from, to, way, step), false, SYMBOLS)) drawPolyline(frame, piece as Point[], colour, { width: 3 });
  };
  const { active } = plan;
  // A holding pattern lies under the legs that lead to it. The one that is being flown is the active leg, and is drawn as that.
  waypoints.forEach(({ position, hold }, index) => {
    const flown = active !== null && isPattern(active.way) && plan.route?.active === index && isOnePlace(active.from, position);
    if (hold !== undefined && !flown) leg(position, position, COLOUR.white, hold);
  });
  waypoints.forEach((waypoint, index) => {
    const next = waypoints[index + 1];
    // The active leg is drawn by itself, over the others.
    const isActive = active !== null && plan.route?.active === index + 1 && isOnePlace(active.from, waypoint.position);
    if (next !== undefined && !isActive && waypoint.endsHere !== true) leg(waypoint.position, next.position, COLOUR.white, waypoint.way);
  });
  if (active !== null) leg(active.from, active.position, COLOUR.magenta, active.way);

  const mark = (ident: string, position: LinePosition, isActive: boolean): void => {
    const at = projection.toScreen(position);
    if (!isInside(SYMBOLS, at)) return;
    const [x, y] = round(at);
    drawWaypoint(frame, x, y);
    drawn.points.push({ kind: 'waypoint', at, ident, position });
    const width = textWidth(SMALL, ident) + 3;
    const draw = (): void => {
      const place = room.take([boxOf(x + 7, y - 6, width, 12)]);
      if (place === null) return;
      frame.fillRect(place.left, place.top, width, 12, isActive ? COLOUR.magenta : COLOUR.black);
      drawText(frame, SMALL, ident, place.left + 2, place.top + 2, COLOUR.white);
    };
    if (isActive) labels.unshift(draw);
    else labels.push(draw);
  };
  const seen = new Set<string>();
  waypoints.forEach(({ ident, position }, index) => {
    if (active !== null && (plan.route?.active === index || (ident === active.ident && distanceNm(position, active.position) < 0.1))) return;
    // A place that is in the plan twice in a row is one square and one name.
    const key = `${ident} ${position.lat.toFixed(4)} ${position.lon.toFixed(4)}`;
    if (seen.has(key)) return;
    seen.add(key);
    mark(ident, position, false);
  });
  if (active !== null) mark(active.ident, active.position, true);
}

/** A flight plan that is not the active one: its legs in long cyan dashes, as a Boeing's display has an inactive route, and its names on black. */
function drawOther(frame: FrameBuffer, room: LabelRoom, projection: Projection, waypoints: readonly LineWaypoint[], rangeNm: number, drawn: Drawn, labels: Array<() => void>): void {
  const step = Math.max(5, Math.min(60, rangeNm));
  const line = (places: Position[]): void => {
    for (const piece of projectLine(projection, places, false, SYMBOLS)) drawPolyline(frame, piece as Point[], COLOUR.cyan, { width: 2, dash: [9, 5] });
  };
  waypoints.forEach((waypoint, index) => {
    const next = waypoints[index + 1];
    if (waypoint.hold !== undefined) line(legPlaces(waypoint.position, waypoint.position, waypoint.hold, step));
    if (next !== undefined && waypoint.endsHere !== true) line(legPlaces(waypoint.position, next.position, waypoint.way, step));
  });
  for (const { ident, position } of waypoints) {
    const at = projection.toScreen(position);
    if (!isInside(SYMBOLS, at)) continue;
    const [x, y] = round(at);
    drawWaypoint(frame, x, y);
    drawn.points.push({ kind: 'waypoint', at, ident, position });
    const width = textWidth(SMALL, ident) + 3;
    labels.push(() => {
      const place = room.take([boxOf(x + 7, y - 6, width, 12)]);
      if (place === null) return;
      frame.fillRect(place.left, place.top, width, 12, COLOUR.black);
      drawText(frame, SMALL, ident, place.left + 2, place.top + 2, COLOUR.cyan);
    });
  }
}

/** The flight plan by itself, laid over a page that is no map. */
export function drawPlanAlone(frame: FrameBuffer, projection: Projection, plan: RouteOnMap | null, rangeNm: number): void {
  if (plan === null) return;
  const labels: Array<() => void> = [];
  drawPlan(frame, new LabelRoom(MAP_WINDOW, true), projection, plan, rangeNm, { projection, points: [], airspaces: [] }, labels);
  for (const draw of labels) draw();
}

/** The triangle that points north, with an upright N in it. On the tinted land it is black round a white field. */
export function drawNorthPointer(frame: FrameBuffer, turnDegrees: number, onLand: boolean = false): void {
  const turn = (turnDegrees * Math.PI) / 180;
  const at = (along: number, across: number): Point => [
    Math.round(18 + along * Math.sin(turn) + across * Math.cos(turn)),
    Math.round(33 - along * Math.cos(turn) + across * Math.sin(turn)),
  ];
  const corners = [at(14, 0), at(-10, 11), at(-10, -11)] as const;
  if (onLand) fillPolygon(frame, corners, COLOUR.white);
  drawPolygon(frame, corners, onLand ? COLOUR.black : COLOUR.white, { width: 2 });
  // The letter stands in the middle of the triangle, which is a little nearer to the base than the point it turns about.
  const [x, y] = at(-3, 0);
  drawText(frame, THIN, 'N', x - 2, y - 3, onLand ? COLOUR.black : COLOUR.white);
}
