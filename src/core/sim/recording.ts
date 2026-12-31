/**
 * Recorded flights: the file format, reading it back, and stepping through it.
 *
 * A recording is everything a simulator link delivered, with the time each
 * item arrived, so that a flight can be played back into the unit exactly as
 * it happened: for regression tests, for bug reports, and to develop against
 * a simulator that is not running.
 *
 * The file is text, one JSON value per line:
 *
 *   line 1   the header: what the file is, which link it came from, and the
 *            order of the values in an ownship line
 *   then     {"t":1250,"o":[...]}   an ownship sample, values in the header's order
 *            {"t":1300,"s":{...}}   a slow state
 *            {"t":0,"l":{...}}      a link status
 *            {"t":1300,"a":[...]}   the other aircraft: for each its number, latitude, longitude,
 *                                   altitude, whether it stands on the ground, and the simulator's word for it
 *            {"t":1300,"g":{...}}   and "b", "w" and "p": what the unit did with the flight
 *
 * The last are the unit's own doing, not the simulator's, and unit-lines.ts
 * has them. They are there for whoever
 * studies a flight afterwards: what the unit wanted, what it asked for, and
 * how far off which leg the aircraft was. A replay does not play them: it plays
 * what a simulator delivered, and the unit that watches it works out its own
 * steering.
 *
 * `t` is milliseconds since recording started, on a clock that does not jump.
 * Ownship lines are arrays because there are 20 of them a second; three hours
 * of flight come to about 30 MB, and with twenty other aircraft about to 10 or 15 MB more.
 *
 * A recording is read as untrusted input: it may have been edited, cut short
 * or come from somewhere else entirely. Every value is checked, a line that
 * does not hold up is skipped and counted, and a file that is not a recording
 * at all is refused with a plain reason. So is one in which so many lines do
 * not hold up that it is no use as a recording: nobody should wait while ten
 * million lines of something else are read.
 *
 * It is read a line at a time (RecordingLines), so that the host can play a
 * flight of many hours from its file without ever holding it whole.
 *
 * This file is pure. Reading and writing files, and playing a recording in
 * real time, are in src/host/simlink.
 */

import type { FlightModel } from './flight-model.ts';
import type { LinkKind, LinkStatus, OtherAircraft, OwnshipSample, SlowState } from './types.ts';
import { checkLinkStatus, checkOtherAircraft, checkOwnshipSample, checkSlowState, isLinkKind } from './types.ts';

export const RECORDING_FORMAT = 'uns-xls-flight';
export const RECORDING_VERSION = 1;
/** A recording longer than this many events is cut off when it is read whole into memory (about 12 hours of flight). */
export const MAX_RECORDED_EVENTS = 1_000_000;
/** No line of a recording is nearly this long. One that is longer is not read. */
export const MAX_LINE_LENGTH = 16_384;
/** With more lines than this that do not hold up, the file is refused: it is damaged beyond use, or is not a recording. */
export const MAX_DAMAGED_LINES = 1000;
/** No more other aircraft than this are written into one line, those in the air first, and no more are read from one. It keeps the line well inside its greatest length. */
export const MOST_OTHERS_RECORDED = 250;
/** Empty lines mean nothing and cost little, but a file of nothing else is not a recording. */
export const MAX_EMPTY_LINES = 10_000;

/** The values of an ownship line, in order. New values are added at the end; old files then simply lack them. */
const OWNSHIP_FIELDS = [
  'simTime', 'lat', 'lon', 'altitudeFt', 'heightFt', 'headingTrue', 'headingMag', 'trackTrue', 'groundSpeedKt',
  'tasKt', 'iasKt', 'mach', 'verticalSpeedFpm', 'bankDeg', 'pitchDeg', 'windFromTrue', 'windKt', 'onGround', 'paused',
] as const satisfies readonly (keyof OwnshipSample)[];

/** Decimal places kept for each value: more would only record the simulator's rounding noise. */
const OWNSHIP_DECIMALS: Readonly<Partial<Record<keyof OwnshipSample, number>>> = {
  simTime: 0, lat: 7, lon: 7, altitudeFt: 1, heightFt: 1, headingTrue: 3, headingMag: 3, trackTrue: 3, groundSpeedKt: 2,
  tasKt: 2, iasKt: 2, mach: 4, verticalSpeedFpm: 0, bankDeg: 3, pitchDeg: 3, windFromTrue: 2, windKt: 2,
};

export interface RecordingHeader {
  format: typeof RECORDING_FORMAT;
  version: number;
  /** The kind of link the flight was recorded from. */
  kind: LinkKind;
  /** That link's name. */
  label: string;
  /** When recording started, by the host's clock, as ISO 8601. */
  started: string;
  /** The version of UNS-XLS that wrote the file. */
  app: string;
  /** The order of the values in each ownship line. */
  ownship: readonly string[];
}

export type RecordedEvent =
  | { t: number; type: 'status'; status: LinkStatus }
  | { t: number; type: 'ownship'; sample: OwnshipSample }
  | { t: number; type: 'slow'; state: SlowState }
  | { t: number; type: 'traffic'; others: OtherAircraft[] };

export interface Recording {
  header: RecordingHeader;
  events: RecordedEvent[];
  /** Lines that were left out because they did not hold up. */
  skipped: number;
  /** Time of the last event, in milliseconds. */
  durationMs: number;
}

export class RecordingError extends Error {}

// ------------------------------------------------------------------ writing

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function stamp(t: number): number {
  return Math.max(0, Math.round(t));
}

export function headerLine(info: { kind: LinkKind; label: string; started: string; app: string }): string {
  const header: RecordingHeader = {
    format: RECORDING_FORMAT,
    version: RECORDING_VERSION,
    kind: info.kind,
    label: info.label,
    started: info.started,
    app: info.app,
    ownship: OWNSHIP_FIELDS,
  };
  return JSON.stringify(header);
}

export function ownshipLine(t: number, sample: OwnshipSample): string {
  const values = OWNSHIP_FIELDS.map((field) => {
    const value = sample[field];
    const decimals = OWNSHIP_DECIMALS[field];
    return typeof value === 'number' && decimals !== undefined ? round(value, decimals) : value;
  });
  return `{"t":${stamp(t)},"o":${JSON.stringify(values)}}`;
}

export function slowLine(t: number, state: SlowState): string {
  return `{"t":${stamp(t)},"s":${JSON.stringify(state)}}`;
}

export function statusLine(t: number, status: LinkStatus): string {
  return `{"t":${stamp(t)},"l":${JSON.stringify(status)}}`;
}

export function trafficLine(t: number, others: readonly OtherAircraft[]): string {
  const first = others.length <= MOST_OTHERS_RECORDED ? others : [...others.filter(({ onGround }) => !onGround), ...others.filter(({ onGround }) => onGround)].slice(0, MOST_OTHERS_RECORDED);
  const values = first.map(({ id, lat, lon, altitudeFt, onGround, threat }) => [id, round(lat, 5), round(lon, 5), altitudeFt === null ? null : Math.round(altitudeFt), onGround ? 1 : 0, threat]);
  return `{"t":${stamp(t)},"a":${JSON.stringify(values)}}`;
}

// ------------------------------------------------------------------ reading

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseHeader(line: string): RecordingHeader {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new RecordingError('this file is not a UNS-XLS flight recording');
  }
  if (!isRecord(value) || value['format'] !== RECORDING_FORMAT) throw new RecordingError('this file is not a UNS-XLS flight recording');
  const version = value['version'];
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) throw new RecordingError('the recording has no version number');
  if (version > RECORDING_VERSION) {
    throw new RecordingError(`the recording is in format version ${version}; this UNS-XLS reads up to version ${RECORDING_VERSION}`);
  }
  const fields = value['ownship'];
  if (!Array.isArray(fields) || fields.length > 100 || !fields.every((field) => typeof field === 'string')) {
    throw new RecordingError('the recording does not say which values its samples hold');
  }
  return {
    format: RECORDING_FORMAT,
    version,
    kind: isLinkKind(value['kind']) ? value['kind'] : 'replay',
    label: typeof value['label'] === 'string' ? value['label'].slice(0, 40) : '',
    started: typeof value['started'] === 'string' ? value['started'].slice(0, 40) : '',
    app: typeof value['app'] === 'string' ? value['app'].slice(0, 20) : '',
    ownship: fields as string[],
  };
}

/** One of the other aircraft of a line, its values by their names. */
function otherNamed(values: unknown): Record<string, unknown> | null {
  if (!Array.isArray(values)) return null;
  const [id, lat, lon, altitudeFt, onGround, threat] = values as unknown[];
  return { id, lat, lon, altitudeFt, onGround: onGround === 1, threat };
}

/** What a line turned out to be: an event, a line of a kind this version does not know, or one that does not hold up. */
type ParsedLine = RecordedEvent | 'unknown' | null;

function parseEvent(line: string, fields: readonly string[]): ParsedLine {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const t = value['t'];
  if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) return null;

  const values = value['o'];
  if (Array.isArray(values)) {
    const named: Record<string, unknown> = {};
    fields.forEach((field, index) => {
      named[field] = values[index];
    });
    const sample = checkOwnshipSample(named);
    return sample === null ? null : { t, type: 'ownship', sample };
  }
  if (value['s'] !== undefined) {
    const state = checkSlowState(value['s']);
    return state === null ? null : { t, type: 'slow', state };
  }
  if (value['l'] !== undefined) {
    const status = checkLinkStatus(value['l']);
    return status === null ? null : { t, type: 'status', status };
  }
  if (value['a'] !== undefined) {
    const others = Array.isArray(value['a']) ? checkOtherAircraft((value['a'] as unknown[]).slice(0, MOST_OTHERS_RECORDED).map(otherNamed)) : null;
    return others === null ? null : { t, type: 'traffic', others };
  }
  if (value['o'] !== undefined) return null; // an ownship line whose values are not a list
  // A well-formed line that holds something else: a later version's addition. It is passed over, not held against the file.
  return Object.keys(value).length > 1 ? 'unknown' : null;
}

const NOT_A_RECORDING = 'this file is not a UNS-XLS flight recording';

/**
 * Reads a recording a line at a time: the header first, then the events.
 * Both readers are made of this: the one below that takes a whole text, and
 * the host's, which reads a long flight from its file a stretch at a time.
 */
export class RecordingLines {
  private head: RecordingHeader | null = null;
  private last = 0;
  private damaged = 0;
  private empty = 0;
  private passedOver = 0;

  /** The header, once its line has been taken. */
  get header(): RecordingHeader | null {
    return this.head;
  }

  /** Lines so far that were left out because they did not hold up. */
  get skipped(): number {
    return this.damaged;
  }

  /** Well-formed lines so far of a kind this version does not know. */
  get unknown(): number {
    return this.passedOver;
  }

  /** Time of the last event so far, in milliseconds. */
  get durationMs(): number {
    return this.last;
  }

  /**
   * Take the next line of the file. Returns the event it holds, or null for
   * the header's own line, an empty line, and a line that is left out. Throws
   * RecordingError when the file is not a recording, or when so much of it
   * does not hold up that it is no use as one.
   */
  take(line: string): RecordedEvent | null {
    if (line.length > MAX_LINE_LENGTH) {
      this.tooLong();
      return null;
    }
    const text = line.trim();
    if (text === '') {
      // Empty lines before the header or between events are let pass, up to a point.
      if (++this.empty > MAX_EMPTY_LINES) throw new RecordingError(this.head === null ? 'the file is empty' : NOT_A_RECORDING);
      return null;
    }
    if (this.head === null) {
      // Some editors put a byte-order mark at the start of a file they save.
      this.head = parseHeader(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
      return null;
    }
    const event = parseEvent(text, this.head.ownship);
    if (event === 'unknown') {
      this.passedOver += 1;
      return null;
    }
    if (event === null) {
      this.leftOut();
      return null;
    }
    // Time never runs backwards in a replay, whatever the file says.
    if (event.t < this.last) event.t = this.last;
    this.last = event.t;
    return event;
  }

  /** A line too long to be a line of a recording was met, and was not read. */
  tooLong(): void {
    if (this.head === null) throw new RecordingError(NOT_A_RECORDING);
    this.leftOut();
  }

  /** The file is at its end. Returns the header; throws if there never was one. */
  end(): RecordingHeader {
    if (this.head === null) throw new RecordingError('the file is empty');
    return this.head;
  }

  private leftOut(): void {
    this.damaged += 1;
    if (this.damaged > MAX_DAMAGED_LINES) {
      throw new RecordingError(`more than ${MAX_DAMAGED_LINES} lines of this file cannot be read as a flight recording`);
    }
  }
}

/**
 * Read a recording from the text of its file, whole, into memory. Throws
 * RecordingError if it is not one. Events beyond `maxEvents`
 * (MAX_RECORDED_EVENTS unless given) are left out and counted as skipped.
 * The host does not use this for files: it reads them a stretch at a time.
 */
export function parseRecording(text: string, options: { maxEvents?: number } = {}): Recording {
  const maxEvents = options.maxEvents ?? MAX_RECORDED_EVENTS;
  const lines = new RecordingLines();
  const events: RecordedEvent[] = [];
  let beyond = 0;
  // The text is walked, not split: a split makes an array entry of every line, which for a
  // file of nothing but line ends is more than the program can hold.
  for (let start = 0; start < text.length; ) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    if (lines.header !== null && events.length >= maxEvents) {
      if (text.slice(start, end).trim() !== '') beyond += 1;
    } else if (end - start > MAX_LINE_LENGTH) {
      lines.tooLong();
    } else {
      const event = lines.take(text.slice(start, end));
      if (event !== null) events.push(event);
    }
    start = end + 1;
  }
  const header = lines.end();
  return { header, events, skipped: lines.skipped + beyond, durationMs: lines.durationMs };
}

// ------------------------------------------------------------------ replay

/** Steps through a recording: give it the time since the replay began, get the events that have come due. */
export class ReplayCursor {
  private readonly events: readonly RecordedEvent[];
  private next = 0;

  constructor(recording: Pick<Recording, 'events'>) {
    this.events = recording.events;
  }

  /** The events due up to and including `elapsedMs`, in order. Each event is handed out once. */
  take(elapsedMs: number): RecordedEvent[] {
    const start = this.next;
    while (this.next < this.events.length && (this.events[this.next]?.t ?? Infinity) <= elapsedMs) this.next++;
    return this.events.slice(start, this.next);
  }

  get finished(): boolean {
    return this.next >= this.events.length;
  }

  rewind(): void {
    this.next = 0;
  }
}

// ------------------------------------------------------- recording a model

export interface ModelRecordingOptions {
  seconds: number;
  /** Ownship samples a second (default 20). The slow state is recorded once a second. */
  rateHz?: number;
  /** Called before each step with the time flown so far, to move the bug or change the wind. */
  onStep?(model: FlightModel, elapsedSeconds: number): void;
}

/**
 * Fly the built-in model and keep what a link would have delivered, in the
 * same form a recording read from a file has. Tests use
 * this to make the flight they need.
 */
export function recordModel(model: FlightModel, options: ModelRecordingOptions): Recording {
  const rateHz = options.rateHz ?? 20;
  const dt = 1 / rateHz;
  const steps = Math.max(0, Math.round(options.seconds * rateHz));
  const started = new Date(model.sample().simTime ?? 0).toISOString();
  const events: RecordedEvent[] = [
    { t: 0, type: 'status', status: { state: 'live', detail: '', simulator: 'built-in model', address: null } },
    { t: 0, type: 'slow', state: model.slow() },
    { t: 0, type: 'ownship', sample: model.sample() },
  ];
  for (let step = 1; step <= steps; step++) {
    options.onStep?.(model, (step - 1) * dt);
    model.step(dt);
    const t = Math.round(step * dt * 1000);
    if (step % rateHz === 0) events.push({ t, type: 'slow', state: model.slow() });
    events.push({ t, type: 'ownship', sample: model.sample() });
  }
  return {
    header: {
      format: RECORDING_FORMAT, version: RECORDING_VERSION, kind: 'internal', label: 'FLIGHT MODEL',
      started, app: '', ownship: OWNSHIP_FIELDS,
    },
    events,
    skipped: 0,
    durationMs: Math.round(steps * dt * 1000),
  };
}

/** The text of a recording's file. */
export function recordingText(recording: Recording): string {
  const lines = [JSON.stringify(recording.header)];
  for (const event of recording.events) {
    if (event.type === 'ownship') lines.push(ownshipLine(event.t, event.sample));
    else if (event.type === 'slow') lines.push(slowLine(event.t, event.state));
    else if (event.type === 'traffic') lines.push(trafficLine(event.t, event.others));
    else lines.push(statusLine(event.t, event.status));
  }
  return `${lines.join('\n')}\n`;
}
