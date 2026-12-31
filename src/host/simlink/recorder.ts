/**
 * Records what a simulator link delivers into a file (the format is in
 * src/core/sim/recording.ts), so that the flight can be played back later.
 *
 * Recording must never get in the way of flying. A disk that is full, slow or
 * gone stops the recording with a line in the log; it does not stop the link
 * or the unit. The file cannot grow without end either.
 */

import type { WriteStream } from 'node:fs';
import { createWriteStream, mkdirSync } from 'node:fs';
import path from 'node:path';

import type { SteeringPanelState } from '../../core/sim/panel.ts';
import { headerLine, ownshipLine, slowLine, statusLine, trafficLine } from '../../core/sim/recording.ts';
import type { SimLink, Unsubscribe } from '../../core/sim/types.ts';
import type { RecordedLeg, RecordedProfile } from '../../core/sim/unit-lines.ts';
import { bugLine, legLine, profileLine, steeringLine } from '../../core/sim/unit-lines.ts';

export interface RecorderOptions {
  /** The version of the program, written into the file's header. */
  app?: string;
  /** Stop when the file reaches this size. Default 500 MB, about two days of flight. */
  maxBytes?: number;
  log?(message: string): void;
  /** Milliseconds that go on evenly, from any beginning. Tests give a clock of their own. */
  now?(): number;
}

/**
 * What the unit does with the flight, to be recorded beside what the link delivers: the headings it
 * has the link set the bug to, what it steers by, the leg it flies and the aircraft profile it goes by
 * (src/core/sim/unit-lines.ts). Left out, the recording holds the link alone.
 */
export interface UnitSources {
  /** Be told of every heading the unit has the link set the bug to. */
  onBug?(listener: (headingMag: number) => void): Unsubscribe;
  /** What the unit steers by now. Asked once with each slow state, about once a second. */
  steering?(): SteeringPanelState;
  /** The leg being flown now, and the aircraft profile in use. Asked with each sample; written when it is another. */
  leg?(): RecordedLeg | null;
  profile?(): RecordedProfile | null;
}

/** With this much waiting to be written, the disk is not keeping up and the recording is given up. */
const MAX_WAITING_BYTES = 8 * 1024 * 1024;
/** No more lines than this wait for a link to find its simulator. */
const MOST_HELD = 1000;

export class FlightRecorder {
  readonly file: string;
  private readonly app: string;
  private readonly maxBytes: number;
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private stream: WriteStream | null = null;
  private unsubscribe: Unsubscribe[] = [];
  private startedAt = 0;
  private written = 0;
  /**
   * What is recorded before the link has found its simulator. The header says what a flight came from, and the
   * automatic connection does not know that until it has found it: so the header waits, and these lines with it.
   */
  private held: string[] | null = null;
  private header: () => string = () => '';
  private isLive: () => boolean = () => true;
  private finished: Promise<void> = Promise.resolve();

  constructor(file: string, options: RecorderOptions = {}) {
    this.file = file;
    this.app = options.app ?? '';
    this.maxBytes = options.maxBytes ?? 500 * 1024 * 1024;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => performance.now());
  }

  get recording(): boolean {
    return this.stream !== null;
  }

  /** Bytes written so far. */
  get bytes(): number {
    return this.written;
  }

  /**
   * Start recording what `link` delivers from now on, and with it what the unit does, if `unit`
   * says how to hear of that. Returns false if the file could not be opened.
   */
  start(link: SimLink, unit: UnitSources = {}): boolean {
    if (this.stream !== null) return true;
    let stream: WriteStream;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      stream = createWriteStream(this.file, { flags: 'w', encoding: 'utf8' });
    } catch (error) {
      this.log(`the flight could not be recorded: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    this.stream = stream;
    this.written = 0;
    this.startedAt = this.now();
    this.finished = new Promise((resolve) => {
      stream.once('close', resolve);
    });
    stream.on('error', (error) => {
      this.log(`recording stopped: ${error.message}`);
      this.close();
    });

    const started = new Date().toISOString();
    this.header = () => headerLine({ kind: link.kind, label: link.label, started, app: this.app });
    this.isLive = () => link.status.state === 'live';
    this.held = [];
    this.write(statusLine(0, link.status));
    const elapsed = (): number => this.now() - this.startedAt;
    // What the unit says of itself. A fault in getting it is not the recording's to suffer: that line is then missing.
    const told = <T>(ask: (() => T) | undefined): T | undefined => {
      try {
        return ask?.();
      } catch {
        return undefined;
      }
    };
    // The leg and the profile are written when they are others than they were: the unit has taken a sample in before the
    // recorder hears of it, so a leg that ends with a sample is written before that sample, which is flown on the next.
    let leg = '';
    let profile = '';
    const lookAtUnit = (): void => {
      const flown = told(unit.leg);
      const legNow = flown === undefined ? leg : JSON.stringify(flown);
      if (legNow !== leg) this.write(legLine(elapsed(), flown ?? null));
      leg = legNow;
      const inUse = told(unit.profile);
      const profileNow = inUse === undefined ? profile : JSON.stringify(inUse);
      if (profileNow !== profile) this.write(profileLine(elapsed(), inUse ?? null));
      profile = profileNow;
    };
    lookAtUnit();
    this.unsubscribe = [
      link.onStatus((status) => this.write(statusLine(elapsed(), status))),
      link.onOwnship((sample) => {
        lookAtUnit();
        this.write(ownshipLine(elapsed(), sample));
      }),
      link.onSlow((state) => {
        this.write(slowLine(elapsed(), state));
        lookAtUnit();
        // What the unit steered by, at the same moment.
        const steering = told(unit.steering);
        if (steering !== undefined) this.write(steeringLine(elapsed(), steering));
      }),
      link.onTraffic((others) => this.write(trafficLine(elapsed(), others))),
    ];
    if (unit.onBug) this.unsubscribe.push(unit.onBug((headingMag) => this.write(bugLine(elapsed(), headingMag))));
    return true;
  }

  /** Stop, and wait until everything recorded has reached the file. */
  stop(): Promise<void> {
    this.release();
    this.close();
    return this.finished;
  }

  private write(line: string): void {
    if (this.held === null) return this.put(line);
    this.held.push(line);
    if (this.isLive() || this.held.length >= MOST_HELD) this.release();
  }

  /** The header, with what is known by now of where the flight comes from, and the lines that waited for it. */
  private release(): void {
    const held = this.held;
    if (held === null) return;
    this.held = null;
    this.put(this.header());
    for (const line of held) this.put(line);
  }

  private put(line: string): void {
    const stream = this.stream;
    if (stream === null) return;
    if (this.written >= this.maxBytes) {
      this.log(`recording stopped: the file has reached ${Math.round(this.maxBytes / (1024 * 1024))} MB`);
      this.close();
      return;
    }
    if (stream.writableLength > MAX_WAITING_BYTES) {
      this.log('recording stopped: the disk is not keeping up');
      this.close();
      return;
    }
    const text = `${line}\n`;
    this.written += Buffer.byteLength(text);
    stream.write(text);
  }

  private close(): void {
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    this.unsubscribe = [];
    this.held = null;
    const stream = this.stream;
    this.stream = null;
    stream?.end();
  }
}
