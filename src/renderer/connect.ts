/**
 * The simulator connection page: which link the unit is fed from, how that
 * link is doing, and what it delivers. It is a display like any other (it
 * talks to the unit over the display link), so it works in the desktop
 * application's own window and in a browser alike. Of the steering it has one
 * line: the switch is on the steering panel (steer.ts).
 *
 * It only asks. The unit decides: a choice from a display that is not on the
 * unit's own computer is not carried out, and the page then says so.
 *
 * Everything shown comes from outside this page (the unit, and through it the
 * simulator and the network), so it is put on the page as text, never as markup.
 */

import { formatLatitude, formatLongitude } from '../core/geo/position.ts';
import type { AroundState, SimChoice, SimLinkChoice, SimPanelState } from '../core/sim/panel.ts';
import { SIM_LINK_CHOICES } from '../core/sim/panel.ts';
import { variationEast } from '../core/sim/types.ts';
import { fieldsFor, readChoice } from './connect-form.ts';
import { UnitLink, unitSocketUrl } from './link.ts';

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`the page has no element "${id}"`);
  return found as T;
}

const unitLost = element('unit-lost');
const stateDot = element('state-dot');
const stateText = element('state-text');
const stateDetail = element('state-detail');
const remoteNote = element('remote-note');
const form = element<HTMLFormElement>('choice');
const addressFields = element('address-fields');
const recordingFields = element('recording-fields');
const hostInput = element<HTMLInputElement>('host');
const portInput = element<HTMLInputElement>('port');
const recordingSelect = element<HTMLSelectElement>('recording');
const formError = element('form-error');
const connectButton = element<HTMLButtonElement>('connect');
const foundSection = element('found-section');
const foundList = element('found');
const valuesBody = element<HTMLTableElement>('values').tBodies[0] as HTMLTableSectionElement;
const steerSection = element('steer-section');
const steerDot = element('steer-dot');
const steerText = element('steer-text');
const toSteering = element<HTMLAnchorElement>('to-steering');
const toMapData = element<HTMLAnchorElement>('to-map-data');
const toSimulator = element<HTMLAnchorElement>('to-simulator');
const recordSection = element('record-section');
const recordState = element('record-state');
const recordButton = element<HTMLButtonElement>('record');

const radios = [...form.querySelectorAll<HTMLInputElement>('input[name="link"]')];
const STATE_WORDS = { disconnected: 'off', connecting: 'searching', live: 'live', stale: 'lost' } as const;

let latest: SimPanelState | null = null;
/** The choice the form was last filled from, so that the unit's updates do not overwrite what is being typed. */
let formShows = '';
/** The list of found simulators as it was last drawn. */
let foundShows = '';

function selectedLink(): SimLinkChoice {
  const value = radios.find((radio) => radio.checked)?.value ?? 'off';
  return (SIM_LINK_CHOICES as readonly string[]).includes(value) ? (value as SimLinkChoice) : 'off';
}

function showFields(): void {
  const fields = fieldsFor(selectedLink());
  addressFields.hidden = !fields.address;
  recordingFields.hidden = !fields.recording;
  portInput.placeholder = fields.usualPort;
  formError.hidden = true;
}

function fillForm(choice: SimChoice): void {
  for (const radio of radios) radio.checked = radio.value === choice.link;
  hostInput.value = choice.host ?? '';
  portInput.value = choice.port === null ? '' : String(choice.port);
  showFields();
}

function fillRecordings(names: readonly string[], chosen: string | null): void {
  const wanted = recordingSelect.value || chosen || '';
  const shown = [...recordingSelect.options].map((option) => option.value).join('\n');
  if (shown === names.join('\n')) return;
  recordingSelect.replaceChildren(
    ...names.map((name) => {
      const option = document.createElement('option');
      option.value = name;
      option.textContent = name;
      return option;
    }),
  );
  if (names.includes(wanted)) recordingSelect.value = wanted;
}

/** Read the form into a choice, or say what is wrong with it. */
const readForm = (): SimChoice | string => readChoice({ link: selectedLink(), host: hostInput.value, port: portInput.value, recording: recordingSelect.value });

// ---------------------------------------------------------------- the values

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

const dash = '\u2013';
const number = (value: number | null | undefined, decimals: number = 0, unit: string = ''): string =>
  value === null || value === undefined ? dash : `${value.toFixed(decimals)}${unit}`;
const degrees = (value: number | null | undefined): string => (value === null || value === undefined ? dash : `${value.toFixed(1).padStart(5, '0')}\u00b0`);
const yesNo = (value: boolean | null | undefined): string => (value === null || value === undefined ? dash : value ? 'yes' : 'no');

/** The simulator's date and time, or that it gives none. A number that is no date must not stop the page from drawing. */
function simulatorTime(simTime: number | null): string {
  if (simTime === null || !Number.isFinite(simTime) || Math.abs(simTime) > 8.64e15) return 'not given';
  return `${new Date(simTime).toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

/** What the map display's traffic is made of. */
function trafficWords({ traffic }: AroundState): string {
  if (traffic === null) return 'not given by this connection';
  if (traffic.known === null) return 'nothing heard of any yet';
  if (traffic.known === 0) return 'none';
  return traffic.near === 0 ? `${traffic.known}, none of them near enough and in the air` : `${traffic.known}, of which ${traffic.near} near enough and in the air; the nearest at ${number(traffic.nearestNm, 1, ' NM')}`;
}

/** And its weather. */
function rainWords({ rain }: AroundState): string {
  if (rain === null) return 'not given by this simulator';
  if (rain.ageS === null || rain.seen === null) return 'no picture yet';
  return `a picture ${rain.ageS < 60 ? `${rain.ageS.toFixed(0)} s` : `${Math.floor(rain.ageS / 60)} min`} old, ${(rain.seen * 100).toFixed(0)} % of it filled`;
}

function showValues(state: SimPanelState): void {
  const own = state.ownship;
  const slow = state.slow;
  const rows: HTMLTableRowElement[] = [];
  if (own === null) {
    rows.push(row('Aircraft', state.status.state === 'live' ? 'waiting for the first sample' : 'nothing: no live simulator'));
  } else {
    const variation = variationEast(own);
    rows.push(
      row('Position', `${formatLatitude(own.lat)}  ${formatLongitude(own.lon)}`),
      row('Altitude', `${number(own.altitudeFt, 0, ' ft')}   above ground ${number(own.heightFt, 0, ' ft')}`),
      row('Heading', `${degrees(own.headingMag)} magnetic   ${degrees(own.headingTrue)} true`),
      row('Variation', `${Math.abs(variation).toFixed(1)}\u00b0 ${variation < 0 ? 'west' : 'east'}`),
      row('Track', `${degrees(own.trackTrue)} true`),
      row('Ground speed', number(own.groundSpeedKt, 0, ' kt')),
      row('Airspeed', `${number(own.tasKt, 0, ' kt')} true   ${number(own.iasKt, 0, ' kt')} indicated   Mach ${number(own.mach, 3)}`),
      row('Vertical speed', number(own.verticalSpeedFpm, 0, ' ft/min')),
      row('Bank and pitch', `${number(own.bankDeg, 1, '\u00b0')}   ${number(own.pitchDeg, 1, '\u00b0')}`),
      row('Wind', own.windFromTrue === null || own.windKt === null ? dash : `from ${degrees(own.windFromTrue)} true at ${own.windKt.toFixed(0)} kt`),
      row('On the ground', yesNo(own.onGround)),
      row('Paused', yesNo(own.paused)),
      row('Simulator time', simulatorTime(own.simTime)),
    );
  }
  if (slow !== null) {
    const megahertz = (value: number | null): string => (value === null ? dash : value.toFixed(3));
    rows.push(
      row('Autopilot', `engaged ${yesNo(slow.autopilot.engaged)}   heading mode ${yesNo(slow.autopilot.headingMode)}`),
      row('Heading bug', slow.autopilot.headingBugMag === null ? dash : `${slow.autopilot.headingBugMag.toFixed(2)}\u00b0 magnetic`),
      row('COM 1, COM 2', `${megahertz(slow.radios.comMhz[0])}   ${megahertz(slow.radios.comMhz[1])} MHz`),
      row('NAV 1, NAV 2', `${megahertz(slow.radios.navMhz[0])}   ${megahertz(slow.radios.navMhz[1])} MHz`),
      row('ADF, transponder', `${number(slow.radios.adfKhz, 1, ' kHz')}   ${slow.radios.transponderCode === null ? dash : String(slow.radios.transponderCode).padStart(4, '0')}`),
      row('Aircraft type', [slow.aircraft.type, slow.aircraft.title].filter(Boolean).join('   ') || dash),
    );
  }
  if (state.around !== null && own !== null) rows.push(row('Other aircraft', trafficWords(state.around)), row('Rain', rainWords(state.around)));
  if (state.rate !== null) {
    rows.push(row('Samples', `${state.rate.samplesPerSecond.toFixed(1)} a second   longest wait ${state.rate.longestGapMs} ms`));
  }
  valuesBody.replaceChildren(...rows);
}

// -------------------------------------------------------------- the steering

/** One line on the steering: the switch and everything that goes with it are on the steering panel. */
function showSteering(state: SimPanelState): void {
  const steering = state.steering;
  steerSection.hidden = state.link === null;
  if (state.link === null) return;
  // The same three dots as the connection's: green while the unit steers, yellow while it waits, grey while it is off.
  steerDot.className = `dot ${steering.state === 'active' ? 'live' : steering.state === 'armed' ? 'searching' : 'off'}`;
  steerText.textContent =
    steering.bug === 'none'
      ? 'The unit cannot steer through this connection'
      : steering.state === 'active'
        ? 'The unit is moving the heading bug'
        : steering.state === 'armed'
          ? 'Waiting to steer'
          : 'Off: the unit does not move the heading bug';
}

// ------------------------------------------------------------------- render

function render(state: SimPanelState): void {
  latest = state;
  const status = state.status;
  const word = state.link === null ? 'off' : STATE_WORDS[status.state];
  stateDot.className = `dot ${word}`;
  stateText.textContent = state.link === null ? 'No simulator connection' : `${state.link.label}: ${word}`;
  stateDetail.textContent = [status.simulator, status.address, status.detail].filter(Boolean).join('  \u00b7  ');

  // The form follows the unit's choice when that changes, not while someone is filling it in.
  const choiceText = JSON.stringify(state.choice);
  fillRecordings(state.recordings, state.choice.recording);
  if (choiceText !== formShows) {
    formShows = choiceText;
    fillForm(state.choice);
    if (state.choice.recording !== null) recordingSelect.value = state.choice.recording;
  }
  remoteNote.hidden = state.canChoose;
  for (const control of [...radios, hostInput, portInput, recordingSelect, connectButton]) control.disabled = !state.canChoose;

  foundSection.hidden = state.found.length === 0;
  // Drawn again only when it has changed: this runs several times a second, and a button that is
  // replaced between the press and the release of a click never hears of the click.
  const foundNow = JSON.stringify([state.found, state.canChoose]);
  if (foundNow !== foundShows) {
    foundShows = foundNow;
    foundList.replaceChildren(
      ...state.found.map((found) => {
        const item = document.createElement('li');
        const text = document.createElement('span');
        text.textContent = `${found.name}  \u00b7  ${found.host}:${found.port}`;
        const use = document.createElement('button');
        use.type = 'button';
        use.className = 'quiet';
        use.textContent = 'Use';
        use.disabled = !state.canChoose;
        use.addEventListener('click', () => link.chooseSim({ link: found.link, host: found.host, port: found.port, recording: null }));
        item.append(text, use);
        return item;
      }),
    );
  }

  showValues(state);
  showSteering(state);

  recordSection.hidden = !state.canRecord;
  const recording = state.recording;
  recordState.textContent =
    recording !== null
      ? `Recording to ${recording.name} (${(recording.bytes / 1024).toFixed(0)} KB so far).`
      : `Not recording. ${state.recordings.length === 0 ? 'No recordings yet.' : `${state.recordings.length} recording${state.recordings.length === 1 ? '' : 's'} kept.`}`;
  recordButton.textContent = recording !== null ? 'Stop recording' : 'Record this flight';
  recordButton.disabled = !state.canChoose || (recording === null && state.link === null);
}

// ------------------------------------------------------------------- wiring

const link = new UnitLink(unitSocketUrl(window.location));
link.onStatus((status) => {
  unitLost.hidden = status === 'live' || status === 'connecting';
  if (status === 'refused') unitLost.textContent = 'The unit refused this page. Reload it.';
});
link.watchSim(render);
link.connect();

for (const radio of radios) radio.addEventListener('change', showFields);

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const choice = readForm();
  if (typeof choice === 'string') {
    formError.textContent = choice;
    formError.hidden = false;
    return;
  }
  formError.hidden = true;
  formShows = ''; // show what the unit makes of it, even if that is the same choice again
  link.chooseSim(choice);
});

recordButton.addEventListener('click', () => link.recordSim(latest?.recording === null));
// A page opened with a pairing token hands it on to the pages it leads to.
toSteering.href = `./steer.html${window.location.search}`;
toMapData.href = `./mapdata.html${window.location.search}`;
toSimulator.href = `./simulator.html${window.location.search}`;

showFields();
