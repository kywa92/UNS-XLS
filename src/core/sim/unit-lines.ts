/**
 * What the unit does with a flight, as lines of its recording (recording.ts
 * has the file's format and what the simulator delivered).
 *
 *   {"t":1300,"g":{...}}   what the unit steered by, with each slow state
 *   {"t":1310,"b":71.1}    a heading the unit had the link set the bug to
 *   {"t":1320,"w":{...}}   the leg being flown: at the start of the recording
 *                          and whenever something about it changes. null: none
 *   {"t":1320,"p":{...}}   the aircraft profile in use, in the same way
 *
 * They are what a flight is tuned from:
 * how far off which leg the aircraft was, where the turn to the next began,
 * what the unit asked of the heading bug and by which way, and what it took the
 * aircraft's autopilot for. A replay passes over them: it plays what a
 * simulator delivered, and the unit that watches it works everything else out
 * for itself. src/host/flight-report.ts reads them.
 *
 * They are read as the rest of a recording is, as if a stranger had written
 * them: a value that cannot be right is left out, and text is cut to a length
 * and rid of what a terminal would act on.
 *
 * This file is pure.
 */

import type { Position } from '../geo/position.ts';
import type { BugTestState, SteeringPanelState } from './panel.ts';
import type { ProfileSimulator, ProfileTurns } from './profile.ts';

/** The leg being flown, as a recording has it. */
export interface RecordedLeg {
  /** The waypoint the leg comes from. Null for a leg flown direct from where the aircraft was. */
  from: string | null;
  to: string;
  /** Where the leg begins and ends. */
  start: Position;
  end: Position;
  /** True while the aircraft is still turning towards the waypoint of a leg flown direct. */
  joining: boolean;
  /** Whether the leg gives way to the next by itself. */
  change: 'AUTO' | 'MAN';
  /** True from about thirty seconds before the leg change. */
  alert: boolean;
  /** The waypoint after it, if the plan goes on. */
  next: string | null;
  /**
   * What is flown: a straight track from one place to the other; a course that leads to the waypoint and does not begin at the
   * one before it, but at `start`; an arc; a holding pattern at the waypoint; or the procedure turn on the way to it. Or, while
   * the leg waits, a heading that the pilot has typed; or a line beside the leg, as far from it as the pilot has said.
   */
  way: RecordedWay;
}

export const RECORDED_WAYS = ['track', 'course', 'arc', 'hold', 'procedure-turn', 'heading', 'beside'] as const;
export type RecordedWay = (typeof RECORDED_WAYS)[number];
/** The ways that are no straight line from the leg's beginning to its end. */
export type CurvedWay = Exclude<RecordedWay, 'track' | 'course'>;

/** Whether the aircraft flies along the line from the leg's beginning to its end. */
export function isStraight(way: RecordedWay): way is Exclude<RecordedWay, CurvedWay> {
  return way === 'track' || way === 'course';
}

/** The aircraft profile in use: which, why, and how it sets the heading bug. */
export interface RecordedProfile {
  id: string;
  name: string;
  /** The simulator it is for, and so the one that was flown. Null where a recording does not say. */
  simulator: ProfileSimulator | null;
  by: 'hand' | 'aircraft' | 'stock';
  how: string;
  /** False for an aircraft that does not show its bug. */
  readBack: boolean;
  /** Why the link cannot set or read the bug as the profile says, if it cannot. */
  fault: string | null;
}

/** What the unit steered by at a moment. What an older recording does not have is null. */
export interface RecordedSteering {
  /** False while the unit was switched off, or in its self test. */
  on: boolean | null;
  /** How finely the bug was set. */
  bug: SteeringPanelState['bug'] | null;
  state: SteeringPanelState['state'];
  fault: SteeringPanelState['fault'];
  disengaged: SteeringPanelState['disengaged'];
  mode: SteeringPanelState['mode'];
  headingMag: number | null;
  trackMag: number | null;
  bugMag: number | null;
  crossTrackNm: number | null;
  /** So many nautical miles to the right of the leg the aircraft was to fly. 0: on it. */
  besideNm: number;
  windFromTrue: number | null;
  windKt: number | null;
  tasKt: number | null;
  turnBankDeg: number | null;
  turnsFrom: SteeringPanelState['turnsFrom'];
  trimDeg: number | null;
  /** The four figures that the unit reckoned the aircraft's turns with. */
  turns: ProfileTurns | null;
  /** The last test of the heading bug, once one was made. */
  test: BugTestState | null;
}

export type UnitEvent =
  | { t: number; type: 'bug'; headingMag: number }
  | { t: number; type: 'steering'; steering: RecordedSteering }
  | { t: number; type: 'leg'; leg: RecordedLeg | null }
  | { t: number; type: 'profile'; profile: RecordedProfile | null };

// ------------------------------------------------------------------ writing

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function rounded(value: number | null, decimals: number): number | null {
  return value === null || !Number.isFinite(value) ? null : round(value, decimals);
}

function line(t: number, key: string, value: unknown): string {
  return `{"t":${Math.max(0, Math.round(t))},"${key}":${JSON.stringify(value)}}`;
}

/** A heading the unit had the link set the heading bug to, in degrees magnetic. */
export function bugLine(t: number, headingMag: number): string {
  return line(t, 'b', round(headingMag, 2));
}

/**
 * What the unit steered by at a moment: whether it moved the bug, the heading and the track it
 * wanted, where it last put the bug, how far off the leg the aircraft was, the wind and the turns
 * it reckoned with, and what the last test of the bug came to, once there was one.
 */
export function steeringLine(t: number, steering: SteeringPanelState): string {
  const { turns, test } = steering;
  return line(t, 'g', {
    on: steering.unitOn,
    bug: steering.bug,
    state: steering.state,
    fault: steering.fault,
    disengaged: steering.disengaged,
    mode: steering.mode,
    headingMag: rounded(steering.headingMag, 2),
    trackMag: rounded(steering.trackMag, 2),
    bugMag: rounded(steering.bugMag, 2),
    crossTrackNm: rounded(steering.crossTrackNm, 4),
    ...(steering.besideNm === 0 ? {} : { besideNm: round(steering.besideNm, 1) }),
    windFromTrue: rounded(steering.windFromTrue, 1),
    windKt: rounded(steering.windKt, 1),
    tasKt: rounded(steering.tasKt, 1),
    turnBankDeg: rounded(steering.turnBankDeg, 1),
    turnsFrom: steering.turnsFrom,
    trimDeg: rounded(steering.trimDeg, 2),
    turns: [round(turns.bankLimitDeg, 1), round(turns.turnRateLimit, 2), round(turns.rollRateDegPerSec, 1), round(turns.bankPerDegree, 2)],
    ...(test.state === 'idle' ? {} : { test: { ...test, fromMag: rounded(test.fromMag, 2), toMag: rounded(test.toMag, 2), shownMag: rounded(test.shownMag, 2) } }),
  });
}

/** The leg being flown from this moment on, or that there is none. */
export function legLine(t: number, leg: RecordedLeg | null): string {
  if (leg === null) return line(t, 'w', null);
  const place = ({ lat, lon }: Position): [number, number] => [round(lat, 7), round(lon, 7)];
  return line(t, 'w', { ...leg, start: place(leg.start), end: place(leg.end) });
}

/** The aircraft profile in use from this moment on, or that none applies. */
export function profileLine(t: number, profile: RecordedProfile | null): string {
  return line(t, 'p', profile);
}

// ------------------------------------------------------------------ reading

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function number(value: unknown, low: number, high: number): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= low && value <= high ? value : null;
}

function heading(value: unknown): number | null {
  const degrees = number(value, 0, 360);
  return degrees === null ? null : degrees % 360;
}

/** Text of the file's, for a page or a terminal to show: nothing in it that is not a character, and not at any length. */
function text(value: unknown, most: number): string | null {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, '?').slice(0, most) : null;
}

function oneOf<T extends string>(value: unknown, words: readonly T[]): T | null {
  return words.find((word) => word === value) ?? null;
}

function place(value: unknown): Position | null {
  if (!Array.isArray(value)) return null;
  const lat = number(value[0], -90, 90);
  const lon = number(value[1], -180, 180);
  return lat === null || lon === null ? null : { lat, lon };
}

function readLeg(value: unknown): RecordedLeg | null {
  if (!isRecord(value)) return null;
  const start = place(value['start']);
  const end = place(value['end']);
  const to = text(value['to'], 20);
  if (start === null || end === null || to === null) return null;
  return {
    from: text(value['from'], 20),
    to,
    start,
    end,
    joining: value['joining'] === true,
    change: value['change'] === 'MAN' ? 'MAN' : 'AUTO',
    alert: value['alert'] === true,
    next: text(value['next'], 20),
    // A recording from before there was anything else has straight tracks only, and does not say so.
    way: oneOf(value['way'], RECORDED_WAYS) ?? 'track',
  };
}

function readProfile(value: unknown): RecordedProfile | null {
  if (!isRecord(value)) return null;
  const id = text(value['id'], 100);
  const name = text(value['name'], 100);
  if (id === null || name === null) return null;
  return {
    id,
    name,
    simulator: oneOf(value['simulator'], ['xplane', 'msfs', 'fsuipc']),
    by: oneOf(value['by'], ['hand', 'aircraft', 'stock']) ?? 'stock',
    how: text(value['how'], 200) ?? '',
    readBack: value['readBack'] !== false,
    fault: text(value['fault'], 300),
  };
}

function readTurns(value: unknown): ProfileTurns | null {
  if (!Array.isArray(value)) return null;
  const bankLimitDeg = number(value[0], 0, 90);
  const turnRateLimit = number(value[1], 0, 90);
  const rollRateDegPerSec = number(value[2], 0, 90);
  const bankPerDegree = number(value[3], 0, 90);
  if (bankLimitDeg === null || turnRateLimit === null || rollRateDegPerSec === null || bankPerDegree === null) return null;
  return { bankLimitDeg, turnRateLimit, rollRateDegPerSec, bankPerDegree };
}

function readTest(value: unknown): BugTestState | null {
  if (!isRecord(value)) return null;
  const state = oneOf(value['state'], ['idle', 'running', 'taken', 'not-taken', 'not-shown']);
  if (state === null) return null;
  return { state, fromMag: heading(value['fromMag']), toMag: heading(value['toMag']), shownMag: heading(value['shownMag']), tookMs: number(value['tookMs'], 0, 60_000) };
}

function readSteering(value: unknown): RecordedSteering | null {
  if (!isRecord(value)) return null;
  const state = oneOf(value['state'], ['off', 'armed', 'active']);
  if (state === null) return null;
  return {
    on: typeof value['on'] === 'boolean' ? value['on'] : null,
    bug: oneOf(value['bug'], ['none', 'whole-degrees', 'fractional']),
    state,
    fault: oneOf(value['fault'], ['no-nav', 'no-leg', 'not-flying', 'no-airspeed', 'cross-track']),
    disengaged: oneOf(value['disengaged'], ['bug-moved', 'bug-not-taken']),
    mode: oneOf(value['mode'], ['join', 'track', 'heading']),
    headingMag: heading(value['headingMag']),
    trackMag: heading(value['trackMag']),
    bugMag: heading(value['bugMag']),
    crossTrackNm: number(value['crossTrackNm'], -11_000, 11_000),
    besideNm: number(value['besideNm'], -100, 100) ?? 0,
    windFromTrue: heading(value['windFromTrue']),
    windKt: number(value['windKt'], 0, 1000),
    tasKt: number(value['tasKt'], 0, 20_000),
    turnBankDeg: number(value['turnBankDeg'], 0, 90),
    turnsFrom: oneOf(value['turnsFrom'], ['usual', 'profile', 'aircraft']) ?? 'usual',
    trimDeg: number(value['trimDeg'], -180, 180),
    turns: readTurns(value['turns']),
    test: readTest(value['test']),
  };
}

/**
 * What the unit did, from a line of a recording. Null for a line that holds something else (what the
 * simulator delivered is read by RecordingLines, in recording.ts) or that does not hold up.
 */
export function readUnitLine(source: string): UnitEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const t = value['t'];
  if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) return null;
  if ('b' in value) {
    const headingMag = heading(value['b']);
    return headingMag === null ? null : { t, type: 'bug', headingMag };
  }
  if ('g' in value) {
    const steering = readSteering(value['g']);
    return steering === null ? null : { t, type: 'steering', steering };
  }
  if ('w' in value) {
    const leg = readLeg(value['w']);
    return leg === null && value['w'] !== null ? null : { t, type: 'leg', leg };
  }
  if ('p' in value) {
    const profile = readProfile(value['p']);
    return profile === null && value['p'] !== null ? null : { t, type: 'profile', profile };
  }
  return null;
}
