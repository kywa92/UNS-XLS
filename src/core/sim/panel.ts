/**
 * Choosing the simulator connection, and what the connection page shows.
 *
 * A choice says which link to use and, where needed, where the simulator is.
 * It is kept in the settings file, and it can arrive from a display (the
 * connection page), so it is checked here before anything acts on it: a host
 * name must look like one, and a recording is named by its file name inside
 * the recordings folder, never by a path.
 *
 * Pure types and checks; the host does the rest (src/host/simlink/manager.ts).
 */

import type { ProfilePanelState, ProfileTurns } from './profile.ts';
import type { LinkInfo, LinkStatus, OwnshipSample, SlowState } from './types.ts';

/**
 *   off         no link
 *   auto        look for X-Plane, MSFS and Prepar3D on this computer and for X-Plane on the network; use the first found
 *   xplane-web  X-Plane on this computer, through its Web API
 *   xplane-udp  X-Plane over UDP: at `host`, or wherever it announces itself when no host is given
 *   msfs        MSFS through SimConnect: on this computer, or at `host` and `port`
 *   fsuipc      Prepar3D or MSFS through FSUIPC: on this computer, or by the bridge at `host` (and `port`, if it is not the usual one)
 *   internal    the built-in simulator (src/core/world)
 *   replay      the recording named `recording`
 */
export const SIM_LINK_CHOICES = ['off', 'auto', 'xplane-web', 'xplane-udp', 'msfs', 'fsuipc', 'internal', 'replay'] as const;
export type SimLinkChoice = (typeof SIM_LINK_CHOICES)[number];

export interface SimChoice {
  link: SimLinkChoice;
  /** The simulator computer's name or IPv4 address, where the link takes one. */
  host: string | null;
  /** The port there, where it is not the usual one. */
  port: number | null;
  /** File name of a recording in the recordings folder, for `replay`. */
  recording: string | null;
}

export const NO_SIM_CHOICE: SimChoice = Object.freeze({ link: 'off', host: null, port: null, recording: null });

/** A host name or an IPv4 address: letters, digits, dots and hyphens, as DNS allows. No scheme, no port, no path. */
const HOST_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
/** A file name, not a path: no slashes, and it cannot start with a dot. */
const RECORDING_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,120}$/;

export function isHostName(value: unknown): value is string {
  return typeof value === 'string' && HOST_PATTERN.test(value) && !value.includes('..');
}

export function isRecordingName(value: unknown): value is string {
  return typeof value === 'string' && RECORDING_PATTERN.test(value) && !value.includes('..');
}

/** Check a choice that came from outside (the settings file, a display). Null for anything that is not one. */
export function checkSimChoice(value: unknown): SimChoice | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const link = source['link'];
  if (typeof link !== 'string' || !(SIM_LINK_CHOICES as readonly string[]).includes(link)) return null;

  const rawHost = source['host'];
  const host = typeof rawHost === 'string' ? rawHost.trim() : rawHost;
  if (host !== null && host !== undefined && host !== '' && !isHostName(host)) return null;

  const port = source['port'];
  if (port !== null && port !== undefined && !(typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65_535)) return null;

  const recording = source['recording'];
  if (recording !== null && recording !== undefined && recording !== '' && !isRecordingName(recording)) return null;

  return {
    link: link as SimLinkChoice,
    host: typeof host === 'string' && host !== '' ? host : null,
    port: typeof port === 'number' ? port : null,
    recording: typeof recording === 'string' && recording !== '' ? recording : null,
  };
}

/** A simulator that was found without being asked for by address. */
export interface FoundSimulator {
  /** The choice that would connect to it. */
  link: 'xplane-udp';
  /** What it calls itself: `X-Plane 12 on SIM-PC`. Text from the network; show it as text only. */
  name: string;
  host: string;
  port: number;
}

/**
 * The last test of the heading bug (src/core/guidance/probe.ts): the unit moved the bug a few degrees
 * and looked whether the simulator showed it there. `idle`: none was made of this aircraft.
 * `running`: the unit waits to see the bug. `taken`: the simulator showed it where the unit put it.
 * `not-taken`: it did not. `not-shown`: the simulator does not say where the bug is.
 */
export interface BugTestState {
  state: 'idle' | 'running' | 'taken' | 'not-taken' | 'not-shown';
  /** Where the bug was, where the unit put it, and where the simulator showed it when the test ended: degrees magnetic. */
  fromMag: number | null;
  toMag: number | null;
  shownMag: number | null;
  /** How long the simulator took to show the bug where the unit put it, in milliseconds. */
  tookMs: number | null;
}

/**
 * What the steering panel shows of the steering: whether the unit moves the aircraft's heading bug,
 * what it asks for, and what it reckons with.
 */
export interface SteeringPanelState {
  /** False while the unit is switched off, or in its self test: it then steers nothing, and tries no heading bug. */
  unitOn: boolean;
  /** How finely the connection sets the heading bug. `none`: it cannot, and the unit cannot steer through it. */
  bug: 'none' | 'whole-degrees' | 'fractional';
  /** False for an aircraft whose heading bug the simulator does not show: the unit cannot see the pilot's hand on it. */
  bugShown: boolean;
  /** `off`: the unit does not move the bug. `armed`: asked to, and waiting for a heading to give. `active`: it moves the bug. */
  state: 'off' | 'armed' | 'active';
  /** Why the unit works out no heading, or null while it does. */
  fault: 'no-nav' | 'no-leg' | 'not-flying' | 'no-airspeed' | 'cross-track' | null;
  /**
   * Why the unit let go of the bug without being told to. `bug-moved`: the pilot moved it.
   * `bug-not-taken`: the simulator never showed the bug where the unit put it.
   */
  disengaged: 'bug-moved' | 'bug-not-taken' | null;
  /** `join`: turning towards the waypoint of a leg flown direct. `track`: along the leg. `heading`: a heading that was typed on the unit. */
  mode: 'join' | 'track' | 'heading' | null;
  /** The heading the unit wants, and the track it wants over the ground, degrees magnetic. */
  headingMag: number | null;
  trackMag: number | null;
  /** False where the wind is too strong for the aircraft to hold the track. */
  held: boolean;
  /** Where the unit last put the bug, degrees magnetic. Null while it moves none. */
  bugMag: number | null;
  /** Nautical miles to the right of the leg (to its left if negative). */
  crossTrackNm: number | null;
  /** Where the pilot has the aircraft fly beside the leg: so many nautical miles to its right (to its left if negative). 0: on it. */
  besideNm: number;
  /** The wind the unit reckons with, and the aircraft's speed through the air. */
  windFromTrue: number | null;
  windKt: number | null;
  tasKt: number | null;
  /**
   * The bank the unit reckons the aircraft's autopilot to turn with at this speed, and where that comes from: the
   * usual figures, the aircraft's profile, or what the aircraft has shown in a turn.
   */
  turnBankDeg: number | null;
  turnsFrom: 'usual' | 'profile' | 'aircraft';
  /** All four figures that the turns are reckoned with. `turnBankDeg` over `bankPerDegree`: how many degrees before the bug it begins to roll out. */
  turns: ProfileTurns;
  /** How far to the right of its bug the aircraft has been seen to settle, in degrees. */
  trimDeg: number;
  /** The last test of the heading bug. */
  test: BugTestState;
}

/**
 * What the simulator tells of the world round the aircraft, which is what the map display's traffic and
 * weather are made of. Each is null where the simulator, or the connection to it, does not tell of it at all.
 */
export interface AroundState {
  /** How many other aircraft the simulator has (null: it has not said yet), how many of them are near enough and in the air for the map display, and how far the nearest of those is. */
  traffic: { known: number | null; near: number; nearestNm: number | null } | null;
  /** How old the radar picture is, in seconds (null: there is none yet), and how much of it says something, from 0 to 1. */
  rain: { ageS: number | null; seen: number | null } | null;
}

/** Everything the connection page shows. The unit sends it to displays that ask. */
export interface SimPanelState {
  choice: SimChoice;
  /** The link in use and its state, as the unit has them. */
  link: LinkInfo | null;
  status: LinkStatus;
  /** The aircraft as last delivered; null unless the link is live. */
  ownship: OwnshipSample | null;
  slow: SlowState | null;
  /** Samples a second over the last few seconds, and the longest wait between two, in milliseconds. */
  rate: { samplesPerSecond: number; longestGapMs: number } | null;
  /** The other aircraft and the weather. Null for the built-in simulator, whose own page has them, and without a connection. */
  around: AroundState | null;
  found: FoundSimulator[];
  /** Recordings in the recordings folder, newest first. */
  recordings: string[];
  /** The recording being made, if one is. */
  recording: { name: string; bytes: number } | null;
  /** Whether flights can be recorded and replayed here at all (there is a folder for them). */
  canRecord: boolean;
  /** Whether this display may change the connection. Only displays on the unit's own computer may. */
  canChoose: boolean;
  /** The steering. Any display may have the unit steer or stop, as any display may press its keys. */
  steering: SteeringPanelState;
  /** The aircraft profile in use, and those there are to choose from. */
  profiles: ProfilePanelState;
  /** Why the link cannot set or read the heading bug as the profile says, in a few plain words; null while nothing is known against it. */
  bugFault: string | null;
}

/** What the unit needs from whoever manages the links, to serve the connection page and the steering panel. */
export interface SimPanel {
  state(canChoose: boolean): SimPanelState;
  choose(choice: SimChoice): void;
  record(on: boolean): void;
  /** Use this aircraft profile, picked by hand; null: let the aircraft decide again. */
  useProfile(id: string | null): void;
  /** Read the profile files again. */
  readProfiles(): void;
  onChange(listener: () => void): () => void;
}
