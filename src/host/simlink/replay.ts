/**
 * The replay link: plays a recorded flight back into the unit as if a
 * simulator were sending it, at the speed it happened (or faster).
 *
 * Whatever state the recorded link reported is reported again, so a recording
 * that holds a lost connection shows the lost connection. The other aircraft are
 * played too, from a recording that has them. Where it rained is in none: that would
 * be many times as much as all the rest.
 *
 * A recording is read from its file a stretch at a time, a few seconds ahead
 * of what is being played. A flight of twelve hours is more than a hundred
 * megabytes; read whole it would take over a gigabyte of memory and stop the
 * unit for the time it takes to read. The file is somebody's input, too: it
 * may be anything, of any size, and must not be able to bring the host down.
 */

import type { ReadStream } from 'node:fs';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';

import type { RecordedEvent, Recording } from '../../core/sim/recording.ts';
import { MAX_LINE_LENGTH, RecordingError, RecordingLines, ReplayCursor } from '../../core/sim/recording.ts';
import type { LinkCapabilities } from '../../core/sim/types.ts';
import type { LinkOptions } from './base.ts';
import { LinkBase } from './base.ts';

export interface ReplayLinkOptions extends LinkOptions {
  /** The recording's file. */
  file?: string;
  /** Or a recording already in memory (tests). */
  recording?: Recording;
  /** Seconds of recording for each second of real time. */
  speed?: number;
  /** Start again from the beginning when the recording ends. */
  loop?: boolean;
  /** How often due events are sent, in milliseconds. */
  tickMs?: number;
}

/** A file larger than this is not a flight recording anyone made with this program (the recorder stops at 500 MB). */
const MAX_FILE_BYTES = 600 * 1024 * 1024;
/** The file is read this far ahead of what is being played, in milliseconds of recording. */
const READ_AHEAD_MS = 10_000;
/** And never are more events than this read and waiting to be played. Each of the other aircraft in one counts as an event more. */
const MAX_WAITING_EVENTS = 20_000;
/** The file is read in pieces of this size. */
const CHUNK_BYTES = 64 * 1024;

/** Where the events of a replay come from: a recording in memory, or a file being read. */
interface EventSource {
  /** The events due up to and including this time, in order. Each is handed out once. */
  take(elapsedMs: number): RecordedEvent[];
  /** True when every event has been handed out. */
  readonly finished: boolean;
  /** Why the source can give no more, if it has failed. */
  readonly failure: Error | null;
  /** Time of the last event read so far, in milliseconds. */
  readonly durationMs: number;
  /** Lines that were left out because they did not hold up. */
  readonly skipped: number;
  close(): void;
}

function fromMemory(recording: Recording): EventSource {
  const cursor = new ReplayCursor(recording);
  return {
    take: (elapsedMs) => cursor.take(elapsedMs),
    get finished() {
      return cursor.finished;
    },
    failure: null,
    durationMs: recording.durationMs,
    skipped: recording.skipped,
    close: () => {},
  };
}

/** How much of the memory for what is waiting an event takes. */
const weightOf = (event: RecordedEvent): number => 1 + (event.type === 'traffic' ? event.others.length : 0);

/** A recording's file, read a stretch at a time as the replay needs it. */
class RecordingFile implements EventSource {
  private readonly lines = new RecordingLines();
  private stream: ReadStream | null = null;
  /** Events read and not yet played: from `next` on. What is before it has been handed out. */
  private waiting: RecordedEvent[] = [];
  private next = 0;
  /** How much of the memory is taken by what waits, and by what has been handed out and not let go of yet. */
  private weight = 0;
  private spent = 0;
  /** The beginning of a line whose end has not been read yet. */
  private carry = '';
  /** True inside a line that is too long to be a line of a recording: it is passed over up to its end. */
  private passing = false;
  private atEnd = false;
  private failed: Error | null = null;
  private played = 0;
  private count = 0;
  /** Called when there is news for whoever waits for the first event. */
  private wake: (() => void) | null = null;
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  /**
   * Open the file and read as far as its first event, or its end. Rejects
   * if the file cannot be read or is not a recording. Resolves true if it
   * holds at least one event.
   */
  async open(): Promise<boolean> {
    const stream = createReadStream(this.file, { encoding: 'utf8', highWaterMark: CHUNK_BYTES });
    this.stream = stream;
    stream.on('data', (chunk) => this.read(String(chunk)));
    stream.on('end', () => this.end());
    stream.on('error', (error) => this.fail(error));
    while (this.count === 0 && !this.atEnd && this.failed === null) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
    this.wake = null;
    if (this.failed !== null) throw this.failed;
    return this.count > 0;
  }

  take(elapsedMs: number): RecordedEvent[] {
    this.played = elapsedMs;
    const start = this.next;
    while (this.next < this.waiting.length && (this.waiting[this.next]?.t ?? Infinity) <= elapsedMs) this.next++;
    const due = this.waiting.slice(start, this.next);
    const taken = due.reduce((sum, event) => sum + weightOf(event), 0);
    this.weight -= taken;
    this.spent += taken;
    // What has been played is let go of now and then, not at every call.
    if (this.spent >= 4096) {
      this.waiting = this.waiting.slice(this.next);
      this.next = 0;
      this.spent = 0;
    }
    if (!this.farEnoughAhead()) this.stream?.resume();
    return due;
  }

  get finished(): boolean {
    return this.atEnd && this.next >= this.waiting.length;
  }

  get failure(): Error | null {
    return this.failed;
  }

  get durationMs(): number {
    return this.lines.durationMs;
  }

  get skipped(): number {
    return this.lines.skipped;
  }

  /** Events read from the file and not yet played, and the other aircraft in them. */
  get held(): number {
    return this.weight;
  }

  close(): void {
    const stream = this.stream;
    this.stream = null;
    stream?.destroy();
    this.waiting = [];
    this.next = 0;
    this.weight = 0;
    this.spent = 0;
    this.carry = '';
    this.atEnd = true;
    this.wake?.();
  }

  private farEnoughAhead(): boolean {
    return this.held >= MAX_WAITING_EVENTS || this.lines.durationMs - this.played > READ_AHEAD_MS;
  }

  /** A piece of the file has arrived: take the whole lines out of it. */
  private read(chunk: string): void {
    if (this.stream === null) return;
    try {
      let start = 0;
      for (;;) {
        const end = chunk.indexOf('\n', start);
        if (end < 0) {
          // No line ends in the rest of this piece. Keep it for the next, unless the line is already too long to be one.
          if (!this.passing) {
            this.carry += chunk.slice(start);
            if (this.carry.length > MAX_LINE_LENGTH) {
              this.carry = '';
              this.passing = true;
              this.lines.tooLong();
            }
          }
          break;
        }
        if (this.passing) {
          this.passing = false; // the line that was too long ends here
        } else {
          this.accept(this.carry === '' ? chunk.slice(start, end) : this.carry + chunk.slice(start, end));
          this.carry = '';
        }
        start = end + 1;
      }
    } catch (error) {
      this.fail(error);
      return;
    }
    if (this.farEnoughAhead()) this.stream?.pause();
    this.wake?.();
  }

  private accept(line: string): void {
    const event = this.lines.take(line);
    if (event === null) return;
    this.waiting.push(event);
    this.weight += weightOf(event);
    this.count += 1;
  }

  private end(): void {
    if (this.stream === null) return;
    try {
      // A last line without a line end is still a line.
      if (!this.passing && this.carry !== '') this.accept(this.carry);
      this.carry = '';
      this.lines.end();
    } catch (error) {
      this.fail(error);
      return;
    }
    this.atEnd = true;
    this.wake?.();
  }

  private fail(error: unknown): void {
    if (this.failed === null) this.failed = error instanceof Error ? error : new Error(String(error));
    const stream = this.stream;
    this.stream = null;
    stream?.destroy();
    this.atEnd = true;
    this.wake?.();
  }
}

/** Why a file could not be read, in words that are safe to show on any display: no paths, no system text. */
function whyNotRead(error: unknown): string {
  if (error instanceof RecordingError) return error.message;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ENOENT') return 'the recording could not be read: the file is not there';
  if (code === 'EACCES' || code === 'EPERM') return 'the recording could not be read: this program may not open the file';
  if (code === 'EISDIR') return 'the recording could not be read: that is a folder, not a file';
  return 'the recording could not be read';
}

export class ReplayLink extends LinkBase {
  readonly kind = 'replay';
  readonly label = 'REPLAY';
  /** The recording has other aircraft in it: known when the first of them come. */
  private hasTraffic = false;

  private readonly file: string | null;
  private readonly given: Recording | null;
  private readonly speed: number;
  private readonly loop: boolean;
  private readonly tickMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private source: EventSource | null = null;
  private startedAt = 0;
  /** True while the file is being opened again for another pass of a looping replay. */
  private reopening = false;
  /** Counts connects, so that a file still being read for an earlier one is not played. */
  private generation = 0;
  private connected = false;

  constructor(options: ReplayLinkOptions) {
    super(options);
    this.file = options.file ?? null;
    this.given = options.recording ?? null;
    this.speed = options.speed ?? 1;
    this.loop = options.loop ?? false;
    this.tickMs = options.tickMs ?? 20;
  }

  get capabilities(): LinkCapabilities {
    return { ownshipRateHz: 20, headingBug: 'none', ...(this.hasTraffic ? { traffic: true } : {}) };
  }

  private get name(): string {
    return this.file === null ? 'recording' : path.basename(this.file);
  }

  /** Events read from the file and waiting to be played, and the other aircraft in them: never the whole of a long recording. */
  get held(): number {
    return this.source instanceof RecordingFile ? this.source.held : 0;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    this.connected = true;
    const generation = ++this.generation;
    this.report('connecting', 'reading the recording', { simulator: null, address: this.name });

    let source: EventSource | null;
    try {
      source = await this.open();
    } catch (error) {
      if (generation !== this.generation) return;
      if (!(error instanceof RecordingError)) this.log(`${this.name} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      this.connected = false;
      this.report('disconnected', whyNotRead(error), { simulator: null, address: this.name });
      return;
    }
    if (generation !== this.generation) {
      source?.close(); // disconnected while the file was being opened
      return;
    }
    if (source === null) {
      this.connected = false;
      this.report('disconnected', 'the recording holds no flight', { simulator: null, address: this.name });
      return;
    }

    this.source = source;
    this.startedAt = performance.now();
    // The timer is set before the first events go out: a recording that is over at once
    // (a single moment, or a very fast replay) ends in that first call and must find the timer to stop.
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.tick();
  }

  async disconnect(): Promise<void> {
    this.generation += 1;
    this.stop();
    this.report('disconnected', '', { simulator: null, address: null });
  }

  /** Where the events come from, ready to play; null if the recording holds none. Throws if it cannot be read. */
  private async open(): Promise<EventSource | null> {
    if (this.given !== null) return this.given.events.length === 0 ? null : fromMemory(this.given);
    if (this.file === null) throw new RecordingError('no recording was chosen');
    const { size } = await stat(this.file);
    if (size > MAX_FILE_BYTES) throw new RecordingError('the file is too large to be a flight recording');
    const file = new RecordingFile(this.file);
    try {
      if (await file.open()) return file;
    } catch (error) {
      file.close();
      throw error;
    }
    file.close();
    return null;
  }

  private stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.source?.close();
    this.source = null;
    this.reopening = false;
    this.connected = false;
  }

  private tick(): void {
    const source = this.source;
    if (source === null || this.reopening) return;
    const elapsed = (performance.now() - this.startedAt) * this.speed;
    for (const event of source.take(elapsed)) {
      if (event.type === 'ownship') this.emitOwnship(event.sample);
      else if (event.type === 'slow') this.emitSlow(event.state);
      else if (event.type === 'traffic') {
        this.hasTraffic = true;
        this.emitTraffic(event.others);
      }
      else this.report(event.status.state, event.status.detail, { simulator: event.status.simulator, address: this.name });
    }

    const failure = source.failure;
    if (failure !== null) {
      // The file went bad part of the way through: say why, and play no more of it.
      if (!(failure instanceof RecordingError)) this.log(`${this.name} could not be read: ${failure.message}`);
      this.stop();
      this.report('disconnected', whyNotRead(failure), { address: this.name });
      return;
    }
    if (!source.finished) return;

    if (this.loop) {
      // Wait out the rest of the recording's last moment, then start again.
      if (elapsed < source.durationMs + 1000) return;
      void this.again(this.generation);
      return;
    }
    if (source.skipped > 0) this.log(`${source.skipped} damaged lines in ${this.name} were left out`);
    this.stop();
    this.report('disconnected', 'the recording has ended', { address: this.name });
  }

  /** Another pass of a looping replay: from the first event again. */
  private async again(generation: number): Promise<void> {
    this.reopening = true;
    let source: EventSource | null = null;
    try {
      source = await this.open();
    } catch (error) {
      if (generation !== this.generation) return;
      this.stop();
      this.report('disconnected', whyNotRead(error), { address: this.name });
      return;
    }
    if (generation !== this.generation || source === null) {
      source?.close();
      if (generation === this.generation) {
        this.stop();
        this.report('disconnected', 'the recording holds no flight', { address: this.name });
      }
      return;
    }
    this.source?.close();
    this.source = source;
    this.startedAt = performance.now();
    this.reopening = false;
  }
}
