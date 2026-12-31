/**
 * The map data page: what the unit says over the GPS data line, which is all
 * that a map gauge is ever told of it.
 *
 * It is there for whoever wires a map gauge to the unit, and to hold what the
 * unit says against the simulator's own map. So it uses nothing but the line:
 * the drawing is made from the same numbers that stand below it, and what the
 * line does not carry, it cannot show.
 *
 * Range and orientation belong to this page. The unit is not told of them.
 */

import type { GpsData } from '../core/bus/gps-data.ts';
import { LINE_QUIET_MS } from '../core/bus/gps-data.ts';
import type { ViewPoint } from '../core/bus/plan-view.ts';
import { planView, rangeToFit, VIEW_RANGES_NM } from '../core/bus/plan-view.ts';
import { wrap360 } from '../core/geo/course.ts';
import type { Position } from '../core/geo/position.ts';
import { formatLatitude, formatLongitude } from '../core/geo/position.ts';
import { UnitLink, unitSocketUrl } from './link.ts';

function element<T extends Element>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`the page has no element "${id}"`);
  return found as unknown as T;
}

const unitLost = element<HTMLElement>('unit-lost');
const toConnection = element<HTMLAnchorElement>('to-connection');
const lineDot = element<HTMLElement>('line-dot');
const lineText = element<HTMLElement>('line-text');
const lineDetail = element<HTMLElement>('line-detail');
const view = element<SVGSVGElement>('view');
const nearer = element<HTMLButtonElement>('nearer');
const farther = element<HTMLButtonElement>('farther');
const fit = element<HTMLButtonElement>('fit');
const up = element<HTMLButtonElement>('up');
const values = element<HTMLTableElement>('values').tBodies[0] as HTMLTableSectionElement;

/** The edge of the largest ring, in the drawing's own units. */
const EDGE = 100;

/** The unit has said something of the line since the link to it was last made. Until then nothing is known of it. */
let told = false;
let data: GpsData | null = null;
let heardAt = Number.NEGATIVE_INFINITY;
/** Where the aircraft was last: the drawing stays there when the position is lost. */
let middle: Position | null = null;
let fitting = true;
let range: number = 40;
let trackUp = false;

const dash = '\u2013';
const three = (degrees: number): string => (Math.round(degrees) % 360).toString().padStart(3, '0');

/** A true direction as a pilot reads it: magnetic, or true and said to be, where the unit knows no variation. */
function direction(degreesTrue: number | null): string {
  if (degreesTrue === null) return dash;
  const variation = data?.variationEast ?? null;
  return variation === null ? `${three(degreesTrue)}\u00b0 true` : `${three(wrap360(degreesTrue - variation))}\u00b0 magnetic`;
}

/** On a narrow screen a line breaks between the latitude and the longitude, not inside one of them. */
const inOnePiece = (text: string): string => text.replaceAll(' ', '\u00a0');

function row(label: string, value: string): HTMLTableRowElement {
  const line = document.createElement('tr');
  const head = document.createElement('th');
  head.scope = 'row';
  head.textContent = label;
  const cell = document.createElement('td');
  cell.textContent = value;
  line.append(head, cell);
  return line;
}

function showValues(now: GpsData | null): void {
  if (now === null) {
    values.replaceChildren(row('Line', told ? 'nothing is being sent' : dash));
    return;
  }
  const { position, leg, route } = now;
  const rows = [
    row('Position', position === null ? dash : [formatLatitude(position.lat), formatLongitude(position.lon)].map(inOnePiece).join(' ')),
    row('Track', direction(now.trackTrue)),
    row('Ground speed', now.groundSpeedKt === null ? dash : `${now.groundSpeedKt.toFixed(0)} kt`),
    row('Variation', now.variationEast === null ? dash : `${Math.abs(now.variationEast).toFixed(1)}\u00b0 ${now.variationEast < 0 ? 'west' : 'east'}`),
  ];
  if (leg === null) {
    rows.push(row('Leg', 'none'));
  } else {
    const across = leg.crossTrackNm;
    rows.push(
      row('Leg', `${leg.from === null ? 'direct' : leg.from} to ${leg.to}${leg.joining ? ', turning towards it' : ''}`),
      row('Desired track', direction(leg.desiredTrackTrue)),
      row('Off the leg', across === null ? dash : Math.abs(across) < 0.005 ? 'on it' : `${Math.abs(across).toFixed(2)} NM to the ${across < 0 ? 'left' : 'right'}`),
      row(`To ${leg.to}`, leg.distanceNm === null ? dash : `${leg.distanceNm.toFixed(1)} NM, bearing ${direction(leg.bearingTrue)}`),
    );
  }
  const gaps = route.filter(({ then }) => then === 'gap').length;
  const missed = route.some(({ then }) => then === 'missed');
  rows.push(
    row('Flight plan', route.length === 0 ? 'none' : `${route.length} ${route.length === 1 ? 'waypoint' : 'waypoints'}${gaps > 0 ? `, ${gaps} ${gaps === 1 ? 'gap' : 'gaps'}` : ''}${missed ? ', with a missed approach' : ''}`),
  );
  values.replaceChildren(...rows);
}

// ------------------------------------------------------------------ drawing

function shape(name: string, attributes: Record<string, string | number>, text?: string): SVGElement {
  const made = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attributes)) made.setAttribute(key, String(value));
  if (text !== undefined) made.textContent = text;
  return made;
}

function draw(now: GpsData | null): void {
  const position = now?.position ?? null;
  // Without an aircraft yet, the plan is seen from where it begins.
  if (position !== null) middle = position;
  const from = middle ?? now?.route[0]?.position ?? null;
  if (now !== null && from !== null && fitting) range = rangeToFit(now, from);
  const upTrue = trackUp ? (now?.trackTrue ?? 0) : 0;
  const scale = EDGE / range;
  const at = ([x, y]: ViewPoint): string => `${(x * scale).toFixed(2)} ${(y * scale).toFixed(2)}`;
  const drawn: SVGElement[] = [];
  for (const part of [1, 0.5]) {
    drawn.push(shape('circle', { class: 'ring', r: EDGE * part }));
    // Behind the aircraft, where the leg ahead does not run through it.
    drawn.push(shape('text', { class: 'ring-text', x: -EDGE * part * 0.64, y: EDGE * part * 0.77 + 5, 'text-anchor': 'end' }, `${Number((range * part).toFixed(2))} NM`));
  }
  drawn.push(shape('path', { class: 'north', d: 'M-96 -92L-96 -106M-99 -102L-96 -106L-93 -102', transform: `rotate(${(-upTrue).toFixed(1)} -96 -99)` }));
  if (now !== null && from !== null) {
    const { lines, waypoints } = planView(now, from, upTrue);
    for (const { kind, points } of lines) drawn.push(shape('path', { class: `line ${kind}`, d: `M${points.map(at).join('L')}` }));
    for (const { ident, at: [x, y], active } of waypoints) {
      const [px, py] = [x * scale, y * scale];
      if (Math.abs(px) > 112 || Math.abs(py) > 112) continue;
      drawn.push(shape('rect', { class: `fix${active ? ' active' : ''}`, x: (px - 1.8).toFixed(2), y: (py - 1.8).toFixed(2), width: 3.6, height: 3.6 }));
      drawn.push(shape('text', { x: (px + 3.6).toFixed(2), y: (py + 1.8).toFixed(2) }, ident));
    }
  }
  if (position !== null) drawn.push(shape('path', { class: 'aircraft', d: 'M0 -6L4.4 5.4L0 3L-4.4 5.4Z', transform: `rotate(${wrap360((now?.trackTrue ?? 0) - upTrue).toFixed(1)})` }));
  else drawn.push(shape('text', { class: 'none', y: 24, 'text-anchor': 'middle' }, 'no position'));
  view.replaceChildren(...drawn);
}

function render(): void {
  const quiet = data === null;
  lineDot.className = `dot ${quiet ? '' : data?.position === null ? 'searching' : 'live'}`;
  lineText.textContent = !told ? 'Waiting for the unit' : quiet ? 'Nothing is being sent' : data?.position === null ? 'Sending, without a position' : 'Sending once a second';
  lineDetail.textContent = quiet
    ? told ? 'The unit is switched off, or in its self test.' : ''
    : data?.position === null
      ? 'Nothing is heard of the aircraft. A map gauge says then that it has no position.'
      : '';
  lineDetail.hidden = lineDetail.textContent === '';
  fit.setAttribute('aria-pressed', String(fitting));
  up.setAttribute('aria-pressed', String(trackUp));
  draw(data);
  showValues(data);
  const at = VIEW_RANGES_NM.indexOf(range as (typeof VIEW_RANGES_NM)[number]);
  nearer.disabled = at <= 0;
  farther.disabled = at >= VIEW_RANGES_NM.length - 1;
}

// ------------------------------------------------------------------- wiring

/** A step to a smaller range or a larger one. From then on the range is the reader's, until they ask for it to fit again. */
function step(by: 1 | -1): void {
  const at = VIEW_RANGES_NM.findIndex((value) => value >= range);
  range = VIEW_RANGES_NM[Math.min(VIEW_RANGES_NM.length - 1, Math.max(0, at + by))] ?? range;
  fitting = false;
  render();
}

nearer.addEventListener('click', () => step(-1));
farther.addEventListener('click', () => step(1));
fit.addEventListener('click', () => {
  fitting = !fitting;
  render();
});
up.addEventListener('click', () => {
  trackUp = !trackUp;
  render();
});

const link = new UnitLink(unitSocketUrl(window.location));
link.onStatus((status) => {
  unitLost.hidden = status === 'live' || status === 'connecting';
  if (status === 'refused') unitLost.textContent = 'The unit refused this page. Reload it.';
  if (status === 'live') return;
  told = false;
  data = null;
  render();
});
link.watchLine((message) => {
  told = true;
  data = message;
  heardAt = performance.now();
  render();
});
link.connect();

// A page opened with a pairing token hands it on to the connection page.
toConnection.href = `./connect.html${window.location.search}`;

// As a gauge would: what has not been said for a while is not so any more.
window.setInterval(() => {
  if (data === null || performance.now() - heardAt < LINE_QUIET_MS) return;
  data = null;
  render();
}, 500);
render();
