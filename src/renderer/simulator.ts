/**
 * The page of the built-in simulator: where the aircraft is, what it is told to
 * fly, and the wind, the storms and the other aircraft round it. It is a display like any other, in a window of the desktop
 * application or in a browser.
 *
 * It only asks. What the simulator makes of it comes back in the state, a few times a
 * second, and that is what the page shows. A field that is being typed in is left alone.
 */

import type { SimPanelState } from '../core/sim/panel.ts';
import type { WorldState } from '../core/world/control.ts';
import { RATES } from '../core/world/control.ts';
import { AIRCRAFT_KINDS, PERFORMANCE } from '../core/world/flight.ts';
import { INTRUDERS, TRAFFIC_DENSITIES } from '../core/world/traffic.ts';
import { WEATHERS } from '../core/world/weather.ts';
import { UnitLink, unitSocketUrl } from './link.ts';

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`the page has no element "${id}"`);
  return found as T;
}

const link = new UnitLink(unitSocketUrl(location));
const values = element<HTMLTableElement>('values').tBodies[0] as HTMLTableSectionElement;
const steer = element<HTMLInputElement>('steer');
const placeForm = element<HTMLFormElement>('place-form');
const place = element<HTMLInputElement>('place');

let state: WorldState | null = null;
let panel: SimPanelState | null = null;

// ------------------------------------------------------------------ pieces

/** A switch of several keys: radio buttons, of which the one that is so in the simulator is down. */
function choice<T extends string | number>(id: string, options: ReadonlyArray<readonly [T, string]>, choose: (value: T) => void): (value: T) => void {
  const inputs = new Map<T, HTMLInputElement>();
  for (const [value, text] of options) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = id;
    input.value = String(value);
    input.addEventListener('change', () => choose(value));
    label.append(input, text);
    element(id).append(label);
    inputs.set(value, input);
  }
  return (value) => {
    const input = inputs.get(value);
    if (input !== undefined) input.checked = true;
  };
}

/** A field for a number: it says what the simulator has, unless a hand is in it. */
function figure(id: string, set: (value: number) => void): (value: number) => void {
  const input = element<HTMLInputElement>(id);
  input.addEventListener('change', () => {
    if (input.value !== '' && input.checkValidity()) set(input.valueAsNumber);
  });
  return (value) => {
    if (document.activeElement !== input) input.value = String(Math.round(value));
  };
}

const names = <T extends string>(list: readonly T[], words: Readonly<Record<T, string>>): Array<readonly [T, string]> => list.map((each) => [each, words[each]] as const);
const three = (degrees: number): string => `${String(Math.round(degrees) % 360 || 360).padStart(3, '0')}\u00b0`;
/** How high another aircraft is, seen from this one. */
const height = (feet: number): string => (Math.abs(feet) < 50 ? 'at your height' : `${(Math.round(Math.abs(feet) / 100) * 100).toLocaleString('en-US')} ft ${feet > 0 ? 'above' : 'below'} you`);
const signed = (value: number): string => `${value > 0 ? '+' : value < 0 ? '\u2212' : ''}${Math.abs(Math.round(value)).toLocaleString('en-US')}`;

const showRate = choice('rate', RATES.map((rate) => [rate, `${rate}\u00d7`] as const), (rate) => link.askWorld({ do: 'rate', rate }));
const showKind = choice('kind', names(AIRCRAFT_KINDS, { piston: 'Piston', turboprop: 'Turboprop', jet: 'Jet' }), (kind) => link.askWorld({ do: 'aircraft', kind }));
const showWeather = choice('weather', names(WEATHERS, { clear: 'None', scattered: 'Scattered', line: 'A line ahead', rain: 'Wide rain' }), (kind) => link.askWorld({ do: 'weather', kind }));
const showTraffic = choice('traffic', names(TRAFFIC_DENSITIES, { none: 'None', light: 'Few', normal: 'Some', heavy: 'Many' }), (density) => link.askWorld({ do: 'traffic', density }));
const showAltitude = figure('altitude', (feet) => link.askWorld({ do: 'altitude', feet }));
const showSpeed = figure('speed', (knots) => link.askWorld({ do: 'speed', knots }));
const showBug = figure('bug', (magnetic) => link.askWorld({ do: 'heading', magnetic }));
const wind = (): void => {
  const [from, speed] = [element<HTMLInputElement>('wind-direction'), element<HTMLInputElement>('wind-speed')];
  if (from.value !== '' && speed.value !== '' && from.checkValidity() && speed.checkValidity()) link.askWorld({ do: 'wind', fromTrue: from.valueAsNumber, knots: speed.valueAsNumber });
};
const showWindFrom = figure('wind-direction', wind);
const showWindSpeed = figure('wind-speed', wind);

for (const [from, text] of names(INTRUDERS, { ahead: 'Ahead', left: 'The left', right: 'The right', behind: 'Behind', climbing: 'Below, climbing' })) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'quiet';
  button.textContent = text;
  button.addEventListener('click', () => link.askWorld({ do: 'intruder', from }));
  element('intruder').append(button);
}

element('pause').addEventListener('click', () => {
  if (state !== null) link.askWorld({ do: 'pause', on: !state.paused });
});
element('takeoff').addEventListener('click', () => link.askWorld({ do: 'takeoff' }));
element<HTMLInputElement>('heading-mode').addEventListener('change', (event) => link.askWorld({ do: 'heading-mode', on: (event.target as HTMLInputElement).checked }));
steer.addEventListener('change', () => link.steerSim(steer.checked));
element('start').addEventListener('click', () => link.chooseSim({ link: 'internal', host: null, port: null, recording: null }));
placeForm.addEventListener('submit', (event) => {
  event.preventDefault();
  // ENTER in the field is the first of the two buttons.
  const on = (event.submitter as HTMLButtonElement | null)?.value === 'air' ? 'air' : 'runway';
  link.askWorld({ do: 'place', at: place.value, on });
});

// ------------------------------------------------------------------- state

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

const PHASES: Readonly<Record<WorldState['aircraft']['phase'], string>> = { parked: 'Standing', takeoff: 'Taking off', flying: 'Flying', rollout: 'Landed' };

function show(): void {
  element('on').hidden = state === null;
  element('off-section').hidden = state !== null || link.status !== 'live';
  element('unit-lost').hidden = link.status === 'live' || link.status === 'connecting';
  if (state === null) {
    const other = panel?.link?.label;
    element('off-text').textContent = other === undefined ? 'The unit is connected to no simulator.' : `The unit is fed from ${other}.`;
    element('start').hidden = panel !== null && !panel.canChoose;
    return;
  }
  const { aircraft, told, weather, traffic, terrain } = state;
  element('dot').className = `dot ${state.paused ? 'searching' : 'live'}`;
  element('now-text').textContent = `${state.paused ? 'Paused' : PHASES[aircraft.phase]}${aircraft.near === '' ? '' : `, ${aircraft.near}`}`;
  values.replaceChildren(
    row('Altitude', `${Math.round(aircraft.altitudeFt).toLocaleString('en-US')} ft${Math.abs(aircraft.verticalSpeedFpm) < 50 ? '' : `, ${signed(aircraft.verticalSpeedFpm)} ft/min`}`),
    row('Heading', `${three(aircraft.headingMag)} magnetic, track ${three(aircraft.trackMag)}`),
    row('Speed', `${Math.round(aircraft.tasKt)} kt through the air, ${Math.round(aircraft.groundSpeedKt)} kt over the ground`),
    row('Time', `${new Date(state.time).toISOString().slice(11, 19)} UTC`),
  );
  element('pause').textContent = state.paused ? 'Go on' : 'Pause';
  showRate(state.rate);

  const alert = element('alert');
  alert.hidden = traffic.alert === null;
  alert.classList.toggle('ra', traffic.alert === 'ra');
  alert.textContent = traffic.alert === 'ra' ? 'Resolution advisory: another aircraft is about to come too close.' : 'Traffic advisory: another aircraft is coming near.';

  element('refused').hidden = state.refused === null;
  element('refused').textContent = state.refused ?? '';
  element<HTMLButtonElement>('takeoff').disabled = aircraft.phase === 'flying' || aircraft.phase === 'takeoff';

  showKind(aircraft.kind);
  showAltitude(told.altitudeFt);
  showSpeed(told.tasKt);
  element<HTMLInputElement>('speed').max = String(PERFORMANCE[aircraft.kind].mostKt);
  showBug(told.bugMag === 0 ? 360 : told.bugMag);
  element<HTMLInputElement>('heading-mode').checked = told.headingMode;

  showWeather(weather.kind);
  showWindFrom(state.wind.fromTrue);
  showWindSpeed(state.wind.knots);
  const minutes = weather.pictureAgeS === null ? null : Math.floor(weather.pictureAgeS / 60);
  element('weather-text').textContent =
    weather.nearest === null ? 'A clear sky.' : `The nearest storm is ${Math.round(weather.nearest.distanceNm)} NM away, bearing ${three(weather.nearest.bearingMag)}.${minutes === null ? '' : ` The radar picture is ${minutes} min old; there is a new one every 5 minutes.`}`;

  showTraffic(traffic.density);
  element('traffic-text').textContent = traffic.nearest === null ? 'Nobody else is about.' : `${traffic.count} about. The nearest is ${traffic.nearest.distanceNm.toFixed(1)} NM away, bearing ${three(traffic.nearest.bearingMag)}, ${height(traffic.nearest.relativeAltitudeFt)}.`;
  element('terrain-text').textContent = terrain === null ? 'No terrain is loaded for this place.' : terrain.water ? 'Below the aircraft is water.' : `The highest ground here is at ${terrain.feet.toLocaleString('en-US')} ft.${aircraft.phase === 'flying' && terrain.feet > aircraft.altitudeFt ? ' The aircraft is lower than that. This simulator lets it fly through a mountain.' : ''}`;
}

/** The unit's steering, which it says with the state of the connection. */
function showSteering(): void {
  const steering = panel?.steering;
  if (steering === undefined) return;
  steer.checked = steering.state !== 'off';
  steer.disabled = !steering.unitOn && steering.state === 'off';
  element('steer-text').textContent = !steering.unitOn
    ? 'The unit is switched off, or in its self test.'
    : steering.state === 'active'
      ? `It steers ${steering.headingMag === null ? '' : `${three(steering.headingMag)} `}to stay on the leg.`
      : steering.state === 'armed'
        ? 'It waits for a leg to fly, or for the aircraft to be in the air.'
        : steering.disengaged === null
          ? ''
          : 'It let go of the heading bug.';
}

link.onStatus(() => {
  if (link.status !== 'live') state = null;
  show();
});
link.watchWorld((next) => {
  state = next;
  show();
});
link.watchSim((next) => {
  panel = next;
  showSteering();
  if (state === null) show();
});
link.connect();

// The token that lets another device in goes along to the other pages.
for (const id of ['to-connection', 'to-steering']) {
  const anchor = element<HTMLAnchorElement>(id);
  anchor.search = location.search;
}
