/**
 * The steering panel: the switch that lets the unit move the aircraft's
 * heading bug, what the unit steers by, and how the bug of this aircraft is
 * reached. It is a display like any
 * other, so it works in a window of the desktop application and in a browser
 * alike, on this computer or on a tablet beside the pilot.
 *
 * It only asks. The unit decides: it moves the bug only when the pilot has
 * said so, and lets go when the pilot's hand is on the bug.
 *
 * Everything shown comes from outside this page (the unit, and through it the
 * simulator, the network and the user's profile files), so it is put on the
 * page as text, never as markup.
 */

import type { BugTestState, SimPanelState, SteeringPanelState } from '../core/sim/panel.ts';
import { UnitLink, unitSocketUrl } from './link.ts';

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`the page has no element "${id}"`);
  return found as T;
}

const unitLost = element('unit-lost');
const steerDot = element('steer-dot');
const steerText = element('steer-text');
const steerDetail = element('steer-detail');
const steerBlind = element('steer-blind');
const steerButton = element<HTMLButtonElement>('steer');
const toConnection = element<HTMLAnchorElement>('to-connection');
const valuesSection = element('values-section');
const steerValues = element<HTMLTableElement>('steer-values').tBodies[0] as HTMLTableSectionElement;
const bugSection = element('bug-section');
const profileLine = element('profile-line');
const bugFault = element('bug-fault');
const profileField = element('profile-field');
const profileSelect = element<HTMLSelectElement>('profile');
const testResult = element('test-result');
const testButton = element<HTMLButtonElement>('test');
const testWhy = element('test-why');
const problemsBox = element('problems-box');
const problemsList = element('problems');
const folderLine = element('folder-line');
const readProfilesButton = element<HTMLButtonElement>('read-profiles');

/** The value of the choice that lets the aircraft decide. No profile has an empty id. */
const BY_THE_AIRCRAFT = '';

let latest: SimPanelState | null = null;
/** The profile choices and the problems as they were last drawn: drawn again only when they have changed. */
let choicesShown = '';
let problemsShown = '';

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
const degrees = (value: number | null | undefined): string => (value === null || value === undefined ? dash : `${value.toFixed(1).padStart(5, '0')}\u00b0`);

/** Why the unit has no heading to give, in a few plain words. */
const WAITING_FOR: Readonly<Record<NonNullable<SteeringPanelState['fault']>, string>> = {
  'no-nav': 'nothing is heard of the aircraft.',
  'no-leg': 'there is no leg to fly. Make one on NAVIGATION 1.',
  'not-flying': 'the aircraft is on the ground. The unit steers once it flies.',
  'no-airspeed': 'the aircraft has no airspeed to reckon the wind with.',
  'cross-track': 'the aircraft is more than 125 miles from the leg.',
};

/** Why the unit let go of the bug by itself. */
const LET_GO: Readonly<Record<NonNullable<SteeringPanelState['disengaged']>, string>> = {
  'bug-moved': 'The heading bug was moved by hand, so the unit let go of it.',
  'bug-not-taken': 'The simulator did not show the heading bug where the unit put it, so the unit let go. This aircraft may need another profile: try the heading bug below.',
};

function showState(state: SimPanelState): void {
  const steering = state.steering;
  const can = steering.bug !== 'none';
  const connected = state.link !== null;
  // The same three dots as the connection's: green while the unit steers, yellow while it waits, grey while it is off.
  steerDot.className = `dot ${steering.state === 'active' ? 'live' : steering.state === 'armed' ? 'searching' : 'off'}`;
  const autopilot = state.slow?.autopilot ?? null;
  let detail = '';
  if (!connected) {
    steerText.textContent = 'No simulator connection';
    detail = 'The unit steers an aircraft by its heading bug. Choose a simulator connection first.';
  } else if (!steering.unitOn) {
    steerText.textContent = 'The unit is not switched on';
    detail = can ? 'A unit that is off does not move the heading bug. Switch it on, and wait for its self test to end.' : '';
  } else if (!can) {
    // What the unit would steer is shown all the same: the pilot can set the bug to it by hand.
    steerText.textContent = 'The unit cannot steer through this connection';
    const why = state.bugFault ?? 'It cannot set the heading bug here';
    detail =
      steering.headingMag !== null
        ? `${why}. The heading it would steer is below: you can set the bug to it by hand.`
        : `${why}. It has no heading to steer either: ${steering.fault === null ? 'not yet.' : WAITING_FOR[steering.fault]}`;
  } else if (steering.state === 'active') {
    steerText.textContent = 'The unit is moving the heading bug';
    if (autopilot !== null && (autopilot.engaged === false || autopilot.headingMode === false)) {
      detail = 'The aircraft\u2019s autopilot is not in heading mode, so the aircraft does not follow the bug. The unit does not switch it on.';
    } else if (!steering.held) {
      detail = 'The wind is too strong for the aircraft to hold the track.';
    } else if (steering.mode === 'join') {
      detail = 'Turning towards the waypoint.';
    } else if (steering.mode === 'heading') {
      detail = 'Flying the heading that was typed on the unit, and not the flight plan.';
    }
  } else if (steering.state === 'armed') {
    steerText.textContent = 'Waiting to steer';
    detail = steering.fault === null ? '' : `The unit will move the heading bug as soon as it can: ${WAITING_FOR[steering.fault]}`;
  } else {
    steerText.textContent = 'Off: the unit does not move the heading bug';
    detail = steering.disengaged === null ? '' : LET_GO[steering.disengaged];
  }
  steerDetail.textContent = detail;
  steerDetail.hidden = detail === '';
  steerBlind.hidden = !(can && !steering.bugShown);

  steerButton.hidden = !can || !steering.unitOn;
  steerButton.textContent = steering.state === 'off' ? 'Let the unit steer' : 'Stop steering';
  steerButton.classList.toggle('stop', steering.state !== 'off');
}

function showValues(state: SimPanelState): void {
  const steering = state.steering;
  const can = steering.bug !== 'none';
  const autopilot = state.slow?.autopilot ?? null;
  const rows: HTMLTableRowElement[] = [];
  if (steering.headingMag !== null) {
    const track = steering.mode === 'heading' ? 'as typed; it gives a track of' : 'for a track of';
    rows.push(row('Heading wanted', `${degrees(steering.headingMag)} magnetic   ${track} ${degrees(steering.trackMag)}`));
    if (steering.bugMag !== null) rows.push(row('Heading bug put on', `${degrees(steering.bugMag)} magnetic`));
  }
  if (autopilot !== null && autopilot.headingBugMag !== null) rows.push(row('Bug in the aircraft', `${degrees(autopilot.headingBugMag)} magnetic`));
  if (autopilot !== null) {
    const flying = autopilot.engaged === null ? 'not known' : autopilot.engaged ? 'on' : 'off';
    const mode = autopilot.headingMode === null ? '' : autopilot.headingMode ? ', in heading mode' : ', not in heading mode';
    rows.push(row('Autopilot', `${flying}${autopilot.engaged === false ? '' : mode}`));
  }
  if (steering.headingMag !== null && steering.crossTrackNm !== null) {
    const off = Math.abs(steering.crossTrackNm);
    const wanted = steering.besideNm === 0 ? '' : `   wanted: ${Math.abs(steering.besideNm).toFixed(1)} NM to the ${steering.besideNm < 0 ? 'left' : 'right'}`;
    rows.push(row('Off the leg', `${off < 0.005 ? 'on it' : `${off.toFixed(2)} NM to the ${steering.crossTrackNm < 0 ? 'left' : 'right'}`}${wanted}`));
  }
  if (steering.windKt !== null && steering.windFromTrue !== null) {
    rows.push(row('Wind reckoned with', steering.windKt < 0.5 ? 'calm' : `from ${degrees(steering.windFromTrue)} true at ${steering.windKt.toFixed(0)} kt`));
  }
  if (can && steering.turnBankDeg !== null) {
    const from = steering.turnsFrom === 'aircraft' ? ', as the aircraft showed' : steering.turnsFrom === 'profile' ? ', as the aircraft\u2019s profile says' : ', until the aircraft shows its own';
    // The bank comes off in proportion to what is left to turn, from as many degrees before the bug as it takes to need all of it.
    const { bankPerDegree } = steering.turns;
    const rollOut = bankPerDegree > 0 ? `, taken off from ${(steering.turnBankDeg / bankPerDegree).toFixed(0)}\u00b0 before the bug` : '';
    rows.push(row('Turns reckoned with', `${steering.turnBankDeg.toFixed(0)}\u00b0 of bank at this speed${rollOut}${from}`));
  }
  // Less than half a degree is no more than the bug's own steps and the aircraft's settling.
  if (can && Math.abs(steering.trimDeg) >= 0.5) {
    rows.push(row('Aircraft settles', `${Math.abs(steering.trimDeg).toFixed(1)}\u00b0 to the ${steering.trimDeg < 0 ? 'left' : 'right'} of its bug; allowed for`));
  }
  steerValues.replaceChildren(...rows);
  valuesSection.hidden = rows.length === 0;
}

/** What came of the last test of the heading bug, in a sentence or two. */
function testWords(test: BugTestState): string {
  const to = degrees(test.toMag);
  switch (test.state) {
    case 'idle':
      return 'Not tried yet in this aircraft. The test moves the heading bug five degrees and puts it back.';
    case 'running':
      // The bug stays there for a second at the least: the pilot is to see it move, which the unit cannot.
      return `Trying: the bug was put on ${to}, and goes back in a moment. Watch it in the cockpit.`;
    case 'taken': {
      // Less than a twentieth of a second is at once, as far as anyone at the panel can tell.
      const took = (test.tookMs ?? 0) < 50 ? 'at once' : `after ${((test.tookMs ?? 0) / 1000).toFixed(1)} s`;
      // What the unit knows is what the simulator says. An aircraft with a panel of its own can keep a bug that the
      // simulator's does not move, and only the pilot's eyes can tell.
      return `The aircraft takes the heading bug. It was put on ${to}, shown there ${took}, and put back on ${degrees(test.fromMag)}. If the bug in the cockpit stood still all the while, this aircraft keeps a bug of its own and needs another profile.`;
    }
    case 'not-taken':
      return `The aircraft did not take the heading bug. It was put on ${to}, and the simulator still shows ${degrees(test.shownMag)}. It needs another profile: pick one here, or write one for this aircraft.`;
    case 'not-shown':
      return 'The simulator does not say where the heading bug of this aircraft is, so there is nothing to see a test by.';
  }
}

/** Why the heading bug cannot be tried now, or nothing if it can. */
function whyNoTest(state: SimPanelState): string {
  if (state.steering.bug === 'none') return 'The heading bug cannot be set here.';
  if (!state.steering.unitOn) return 'The unit is not switched on.';
  if (state.ownship === null) return 'Nothing is heard of the aircraft.';
  if (state.ownship.paused) return 'The simulator is paused.';
  if (state.steering.state !== 'off') return 'Stop the steering first.';
  return '';
}

function showBug(state: SimPanelState): void {
  const profiles = state.profiles;
  const inUse = profiles.inUse;
  // The built-in flight and a recording have no profiles; a bug that can be set can be tried all the same.
  bugSection.hidden = state.link === null || (inUse === null && state.steering.bug === 'none');
  if (bugSection.hidden) return;

  profileLine.hidden = inUse === null;
  profileField.hidden = inUse === null;
  if (inUse !== null) {
    const why = inUse.by === 'hand' ? 'Picked by hand' : inUse.by === 'aircraft' ? 'Chosen for this aircraft' : 'The usual way for this simulator';
    profileLine.textContent = `${inUse.name}: ${inUse.how}. ${why}.`;
  }
  bugFault.textContent = state.bugFault === null ? '' : `${state.bugFault}.`;
  bugFault.hidden = state.bugFault === null;

  // Drawn again only when it has changed: this runs several times a second, and a list that is replaced while it is open closes.
  const choicesNow = JSON.stringify(profiles.choices);
  if (choicesNow !== choicesShown) {
    choicesShown = choicesNow;
    const automatic = document.createElement('option');
    automatic.value = BY_THE_AIRCRAFT;
    automatic.textContent = 'The aircraft decides';
    profileSelect.replaceChildren(
      automatic,
      ...profiles.choices.map((choice) => {
        const option = document.createElement('option');
        option.value = choice.id;
        option.textContent = choice.file === null ? choice.name : `${choice.name} (${choice.file})`;
        return option;
      }),
    );
  }
  // The list follows the unit, except while it is open or has the keyboard: someone is choosing.
  if (document.activeElement !== profileSelect) profileSelect.value = profiles.byHand ?? BY_THE_AIRCRAFT;

  testResult.textContent = testWords(state.steering.test);
  const refusal = whyNoTest(state);
  testButton.disabled = refusal !== '' || state.steering.test.state === 'running';
  testWhy.textContent = refusal;

  const problemsNow = JSON.stringify(profiles.problems);
  if (problemsNow !== problemsShown) {
    problemsShown = problemsNow;
    problemsList.replaceChildren(
      ...profiles.problems.map((problem) => {
        const item = document.createElement('li');
        const name = document.createElement('strong');
        name.textContent = problem.file;
        item.append(name, document.createTextNode(`: ${problem.reason}`));
        return item;
      }),
    );
  }
  problemsBox.hidden = profiles.problems.length === 0;
  folderLine.hidden = !profiles.hasFolder || inUse === null;
}

function render(state: SimPanelState): void {
  latest = state;
  showState(state);
  showValues(state);
  showBug(state);
}

// ------------------------------------------------------------------- wiring

const link = new UnitLink(unitSocketUrl(window.location));
link.onStatus((status) => {
  unitLost.hidden = status === 'live' || status === 'connecting';
  if (status === 'refused') unitLost.textContent = 'The unit refused this page. Reload it.';
});
link.watchSim(render);
link.connect();

// A page opened with a pairing token hands it on to the connection page.
toConnection.href = `./connect.html${window.location.search}`;

steerButton.addEventListener('click', () => link.steerSim(latest?.steering.state === 'off'));
testButton.addEventListener('click', () => link.testBug());
readProfilesButton.addEventListener('click', () => link.readProfiles());
profileSelect.addEventListener('change', () => {
  link.useProfile(profileSelect.value === BY_THE_AIRCRAFT ? null : profileSelect.value);
  profileSelect.blur();
});
