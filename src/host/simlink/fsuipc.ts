/**
 * Prepar3D v4 and v5, FSX, and MSFS through FSUIPC.
 *
 * FSUIPC is an add-on of the simulator, by Pete and John Dowson, that many
 * programs talk to: version 5 or 6 in Prepar3D v4 and v5, version 7 beside
 * MSFS. It has one and the same table of values in all of them, and this link
 * reads that table. How FSUIPC is reached is fsuipc-bridge.ts, what stands
 * where in the table is fsuipc-values.ts, and the direction of travel is
 * fsuipc-track.ts. It makes no difference whether FSUIPC is
 * registered.
 *
 * How it works:
 *
 *   - One question at a time. Where the aircraft is, the heading bug and the
 *     clock are asked for in one go, twenty times a second; the radios and the
 *     aircraft's name once a second; the other aircraft once a second. In
 *     Prepar3D every question is answered by the simulator itself between two
 *     frames, so the next is asked only when the last has been answered.
 *   - While there is no flight, it asks once a second whether there is one.
 *   - FSUIPC gives the time in whole seconds. In between, this link counts on
 *     by itself, and never past the next second.
 *   - A simulator that closes does not say goodbye. FSUIPC 5 and 6 are part of
 *     Prepar3D and go with it. FSUIPC 7 is a program of its own and can stay; it
 *     then says that it has no simulator (`readAbout`).
 *   - A simulator can stand still without saying so: some dialogs stop it. An
 *     aircraft that has a speed, and has not moved by a hair for a second, is in
 *     a pause, whatever the flag for it says.
 *
 * What it writes: the heading bug, and only when the unit tells it to. The
 * aircraft's profile says how: at the bug's place in the table, or by a
 * control. No autopilot is switched on and no mode is selected: the connection
 * lets nothing else through, at either end.
 *
 * Nothing here has met a real FSUIPC yet.
 * It has been flown against a stand-in for FSUIPC that uses Windows' own calls
 * under Wine (tools/fsuipc-standin). For the first meeting with the real one
 * the link writes to the log what FSUIPC says it is, and the table as it came.
 */

import { wrap360 } from '../../core/geo/course.ts';
import { distanceNm } from '../../core/geo/position.ts';
import type { AircraftProfile, FsuipcProfile } from '../../core/sim/profile.ts';
import { sameProfile, STOCK_FSUIPC } from '../../core/sim/profile.ts';
import type { AutopilotState, HeadingBugTarget, LinkCapabilities, OtherAircraft, ProfiledLink, SlowState } from '../../core/sim/types.ts';
import type { LinkOptions } from './base.ts';
import { LinkBase } from './base.ts';
import type { Bridge, BridgeEnd, BridgeFault, OpenBridge } from './fsuipc-bridge.ts';
import { BRIDGE_PORT, NOT_THE_BRIDGE, openBridge, START_FAILED } from './fsuipc-bridge.ts';
import { GroundTrack } from './fsuipc-track.ts';
import type { AboutFsuipc, AircraftReading, FastReading, SimulatedTime } from './fsuipc-values.ts';
import { bugParts, CONTROL_OFFSET, FAST, HEADING_BUG_OFFSET, OffsetTable, readAbout, readFast, readSlow, readTraffic, SLOW, TRAFFIC } from './fsuipc-values.ts';
import type { ReachOptions } from './reach.ts';
import { WireUnreachable } from './reach.ts';

export interface FsuipcLinkOptions extends LinkOptions, Pick<ReachOptions, 'connect' | 'lookup'> {
  /** The simulator PC's address, where the bridge was started by hand. Left out: this is the simulator PC, and the link starts the bridge. */
  host?: string | null;
  /** The bridge's port there, if it is not the usual one. */
  port?: number | null;
  /** The bridge's source file, for a bridge that the link starts. */
  source?: string | null;
  /** The system this program runs on (`process.platform`). Tests set it. */
  platform?: string;
  /** How the bridge is reached. Tests give a stand-in. */
  bridge?: OpenBridge;
  /** Whether an FSUIPC that is connected to MSFS is left alone: MSFS has a link of its own, and that one is looking for it at the same time. */
  leaveMsfs?: () => boolean;
  /** Ownship samples a second, at most. */
  rateHz?: number;
  slowEveryMs?: number;
  othersEveryMs?: number;
  /** How often to ask while there is no flight. */
  lookEveryMs?: number;
  staleAfterMs?: number;
  /** FSUIPC that has answered with nothing but noughts for this long is not only slow to begin. */
  nothingAfterMs?: number;
  retryMs?: number;
  /** A bridge that could not be started on this computer is not tried again before this long. */
  startAgainMs?: number;
  connectTimeoutMs?: number;
  startTimeoutMs?: number;
  answerTimeoutMs?: number;
}

/** An aircraft this near to the user's own, across and up, is the user's own under another number. */
const OWN_WITHIN_NM = 0.02;
const OWN_WITHIN_FT = 60;

/** An aircraft that is faster than this, and stays where it is for this long, is in a pause. */
const MOVES_FROM_KT = 5;
const STANDS_STILL_MS = 1000;

const MOST_LOGGED = 60;

/**
 * Why there is no aircraft, in words for the connection page. `asker` is the program that asks FSUIPC: this one, which has
 * the bridge inside it as Windows sees it, or a bridge that somebody has started. It is the one whose rights have to be the simulator's.
 */
function inWords(fault: BridgeFault, asker: string): string {
  switch (fault) {
    case 'no-fsuipc':
      return 'FSUIPC is not running on the simulator\u2019s computer';
    case 'no-fsuipc-inside':
      return 'a simulator is running, but FSUIPC does not answer in it';
    case 'refused':
      return `the simulator runs as administrator and ${asker} does not: start both in the same way`;
    case 'timeout':
      return 'the simulator is busy and does not answer';
    case 'failed':
      return `FSUIPC does not take the question: start the simulator and ${asker} both as administrator, or neither of them`;
    case 'not-allowed':
      return 'the bridge does not set this';
    case 'bad-request':
      return 'the bridge did not understand the question';
  }
}

/** So much of why Windows did not start the bridge goes on the connection page. All of it is in the log. */
const MOST_SAID = 160;

/**
 * The simulator's clock between one of its seconds and the next. FSUIPC gives whole seconds; the unit times
 * legs and turns by this clock, and wants to know where in the second it is.
 */
class SecondsClock {
  private from: { utc: number; at: number } | null = null;
  private last: number | null = null;

  read(time: SimulatedTime | null, paused: boolean, now: number): number | null {
    if (time === null) {
      this.from = null;
      this.last = null;
      return null;
    }
    if (this.from === null || time.utc !== this.from.utc) this.from = { utc: time.utc, at: now };
    else if (paused) return this.last ?? time.utc;
    // Never past the end of the second that the simulator is in: its next word takes over from there.
    this.last = Math.round(time.utc + Math.min(999, Math.max(0, now - this.from.at) * time.rate));
    return this.last;
  }
}

export class FsuipcLink extends LinkBase implements HeadingBugTarget, ProfiledLink {
  readonly kind = 'fsuipc';
  readonly label = 'FSUIPC';

  private readonly host: string | null;
  private readonly port: number;
  private readonly source: string | null;
  private readonly platform: string;
  private readonly openBridge: OpenBridge;
  private readonly reaching: Pick<ReachOptions, 'connect' | 'lookup'>;
  private readonly leaveMsfs: () => boolean;
  private readonly rateHz: number;
  private readonly slowEveryMs: number;
  private readonly othersEveryMs: number;
  private readonly lookEveryMs: number;
  private readonly staleAfterMs: number;
  private readonly nothingAfterMs: number;
  private readonly retryMs: number;
  private readonly startAgainMs: number;
  private readonly connectTimeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly answerTimeoutMs: number | undefined;

  private running = false;
  private generation = 0;
  private givingUp: AbortController | null = null;
  private bridge: Bridge | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  private profile: FsuipcProfile = STOCK_FSUIPC;
  /** Why the heading bug cannot be set in this aircraft as its profile says. */
  private bugRefused: string | null = null;
  private writeLogged = false;

  private clock = new SecondsClock();
  private track = new GroundTrack();
  /** Where the aircraft was last seen to be somewhere else than before, and when. */
  private still: { where: string; since: number } | null = null;
  /** Since when FSUIPC has answered with noughts alone. */
  private nothingSince: number | null = null;
  private reading: FastReading | null = null;
  private slowTable: OffsetTable | null = null;
  private slowAt = Number.NEGATIVE_INFINITY;
  private slowSent = '';
  private othersAt = Number.NEGATIVE_INFINITY;
  /** What has been written to the log on this connection, so that it is written once. */
  private logged = new Set<string>();

  constructor(options: FsuipcLinkOptions = {}) {
    super(options);
    this.host = options.host?.trim() || null;
    this.port = options.port ?? BRIDGE_PORT;
    this.source = options.source ?? null;
    this.platform = options.platform ?? process.platform;
    this.openBridge = options.bridge ?? openBridge;
    this.reaching = { ...(options.connect ? { connect: options.connect } : {}), ...(options.lookup ? { lookup: options.lookup } : {}) };
    this.leaveMsfs = options.leaveMsfs ?? (() => false);
    this.rateHz = options.rateHz ?? 20;
    this.slowEveryMs = options.slowEveryMs ?? 1000;
    this.othersEveryMs = options.othersEveryMs ?? 1000;
    this.lookEveryMs = options.lookEveryMs ?? 1000;
    this.staleAfterMs = options.staleAfterMs ?? 3000;
    this.nothingAfterMs = options.nothingAfterMs ?? 4000;
    this.retryMs = options.retryMs ?? 3000;
    this.startAgainMs = options.startAgainMs ?? 30_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.startTimeoutMs = options.startTimeoutMs ?? 30_000;
    this.answerTimeoutMs = options.answerTimeoutMs;
  }

  get capabilities(): LinkCapabilities {
    return { ownshipRateHz: this.rateHz, headingBug: this.bugRefused !== null ? 'none' : this.profile.bug.steps, headingBugShown: this.profile.bug.read !== null, traffic: true };
  }

  // ----------------------------------------------------------- the heading bug

  /** Set the heading bug, as the aircraft's profile says. A command is dropped while there is no flight, and is never kept for later. */
  setHeadingBug(magneticDegrees: number): void {
    const bridge = this.bridge;
    if (bridge === null || this.bugRefused !== null || this.status.state !== 'live' || !Number.isFinite(magneticDegrees)) return;
    const generation = this.generation;
    const degrees = wrap360(Math.round(magneticDegrees)) % 360;
    const { set } = this.profile.bug;
    let written: Promise<{ fault: BridgeFault } | { bytes: Uint8Array }>;
    let what: string;
    if (set === 'table') {
      const parts = bugParts(degrees);
      const bytes = new Uint8Array(2);
      new DataView(bytes.buffer).setUint16(0, parts, true);
      written = bridge.write(HEADING_BUG_OFFSET, bytes);
      what = `at offset 07CC; the first value written is ${parts}, for ${degrees} degrees`;
    } else {
      const bytes = new Uint8Array(8);
      const view = new DataView(bytes.buffer);
      view.setInt32(0, set.control, true);
      view.setInt32(4, degrees, true);
      written = bridge.write(CONTROL_OFFSET, bytes);
      what = `by control ${set.control}; the first value sent is ${degrees}`;
    }
    if (!this.writeLogged) {
      // For the first session with a real simulator: what was sent, as it was sent.
      this.writeLogged = true;
      this.log(`the heading bug is set ${what}`);
    }
    void written.then((answer) => {
      if (generation !== this.generation || !('fault' in answer)) return;
      if (answer.fault === 'not-allowed') this.bugRefused = 'the bridge does not set the heading bug in this way';
      this.once(`bug ${answer.fault}`, `the heading bug was not set: ${inWords(answer.fault, this.asker)}`);
    });
  }

  /** A profile for a simulator with a link of its own is not for this one. */
  useProfile(profile: AircraftProfile): void {
    const next = profile.simulator === 'fsuipc' ? profile : STOCK_FSUIPC;
    if (sameProfile(next, this.profile)) return;
    this.profile = next;
    this.bugRefused = null;
    this.writeLogged = false;
    this.log(`using the aircraft profile "${next.name}"`);
    // What the unit holds of the bug and the autopilot is by the profile before.
    if (this.status.state === 'live') this.sendSlow(true);
  }

  get bugFault(): string | null {
    return this.bugRefused;
  }

  // -------------------------------------------------------------- connecting

  private get where(): string {
    return this.host === null ? 'on this computer' : `at ${this.host}${this.port === BRIDGE_PORT ? '' : `:${this.port}`}`;
  }

  /** The program whose rights have to be those of the simulator. */
  private get asker(): string {
    return this.host === null ? 'UNS-XLS' : 'the bridge';
  }

  async connect(): Promise<void> {
    if (this.running) return;
    if (this.host === null && this.platform !== 'win32') {
      this.report('disconnected', 'FSUIPC runs on Windows: start the bridge on the simulator PC, and give the address of that PC', { simulator: null, address: null });
      return;
    }
    this.running = true;
    this.logged = new Set();
    // What it learns of the simulator's axes holds for as long as the link is on: a simulator that was busy for a moment is the same afterwards.
    this.track = new GroundTrack();
    const generation = ++this.generation;
    this.report('connecting', this.host === null ? 'starting the bridge to FSUIPC' : `looking for the bridge ${this.where}`, { simulator: null, address: this.host === null ? null : `${this.host}:${this.port}` });
    // A listener may have switched the link off again, or off and on, on hearing that.
    if (this.running && generation === this.generation) void this.attempt(generation);
  }

  async disconnect(): Promise<void> {
    this.running = false;
    this.generation += 1;
    this.drop();
    this.report('disconnected', '', { simulator: null, address: null });
  }

  private async attempt(generation: number): Promise<void> {
    const current = (): boolean => this.running && generation === this.generation;
    const givingUp = new AbortController();
    this.givingUp = givingUp;
    let bridge: Bridge;
    try {
      bridge = await this.openBridge(this.host === null ? null : { host: this.host, port: this.port }, {
        ...this.reaching,
        source: this.source,
        connectTimeoutMs: this.connectTimeoutMs,
        startTimeoutMs: this.startTimeoutMs,
        ...(this.answerTimeoutMs === undefined ? {} : { answerTimeoutMs: this.answerTimeoutMs }),
        signal: givingUp.signal,
        log: (line) => this.log(line),
        onEnd: (why) => this.bridgeEnded(generation, why),
      });
    } catch (error) {
      if (current()) this.unreachable(generation, error);
      return;
    }
    if (!current()) {
      bridge.close();
      return;
    }
    this.bridge = bridge;
    this.once('route', `FSUIPC is asked through ${bridge.route}`);
    this.clock = new SecondsClock();
    this.still = null;
    this.nothingSince = null;
    this.reading = null;
    this.slowTable = null;
    this.slowSent = '';
    this.slowAt = Number.NEGATIVE_INFINITY;
    this.othersAt = Number.NEGATIVE_INFINITY;
    // The watch first, the news second: a listener may switch the link off on hearing it, and the watch goes with it.
    this.watchForSilence(this.staleAfterMs, () => {
      if (current() && this.status.state === 'live') this.lost(`no answer from the simulator for ${Math.round(this.silenceMs / 1000)} s`);
    });
    this.report('connecting', 'connected to the bridge; looking for FSUIPC');
    if (current()) void this.ask(generation);
  }

  /** The bridge was not reached, or could not be started. */
  private unreachable(generation: number, error: unknown): void {
    const { code, message } = error instanceof WireUnreachable ? error : { code: null, message: error instanceof Error ? error.message : String(error) };
    if (code === START_FAILED) {
      const said = `the bridge to FSUIPC could not be started: ${message}`;
      this.once(`start ${message}`, said);
      this.retry(generation, said.length > MOST_SAID ? `${said.slice(0, MOST_SAID - 1)}\u2026` : said, this.startAgainMs, true);
      return;
    }
    const everyday = code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'EHOSTDOWN' || code === 'ENETUNREACH';
    const noSuchName = code === 'ENOTFOUND' || code === 'EAI_AGAIN';
    if (!everyday && !noSuchName) this.once(`reach ${message}`, code === NOT_THE_BRIDGE ? `what answers ${this.where} sent ${message}, and is not the bridge to FSUIPC` : `the bridge to FSUIPC could not be reached: ${message}`);
    this.retry(generation, noSuchName ? `cannot find ${this.host ?? ''} on the network` : code === NOT_THE_BRIDGE ? `what answers ${this.where} is not the bridge to FSUIPC` : `the bridge to FSUIPC is not answering ${this.where}`);
  }

  /** The connection to the bridge has ended, and not from this side. */
  private bridgeEnded(generation: number, why: BridgeEnd): void {
    if (!this.running || generation !== this.generation) return;
    if (why.kind === 'not-the-bridge') this.once(`end ${why.what}`, `the bridge sent ${why.what}, and the connection was ended`);
    if (why.kind === 'failed') this.once(`end ${why.message}`, `the connection to the bridge failed: ${why.message}`);
    this.retry(generation, why.kind === 'closed' ? 'the bridge to FSUIPC was closed' : 'the connection to the bridge failed');
  }

  /** Give up the attempt with this number, and try again after a wait. `near`: see LinkStatus. */
  private retry(generation: number, detail: string, afterMs: number = this.retryMs, near: boolean = false): void {
    if (!this.running || generation !== this.generation) return;
    const next = ++this.generation;
    this.drop();
    this.report('connecting', detail, { near });
    if (!this.running || next !== this.generation) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.running && next === this.generation) void this.attempt(next);
    }, afterMs);
  }

  private drop(): void {
    this.stopWatching();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.reading = null;
    this.slowTable = null;
    const givingUp = this.givingUp;
    this.givingUp = null;
    givingUp?.abort();
    const bridge = this.bridge;
    this.bridge = null;
    bridge?.close();
  }

  /** The bridge is there and the aircraft is not. `near`: see LinkStatus. */
  private lost(detail: string, near: boolean = false): void {
    this.still = null;
    this.reading = null;
    this.slowTable = null;
    this.slowSent = '';
    this.report('connecting', detail, { near });
  }

  /** Say something in the log once for as long as the link is on. What is said of a bridge that Windows does not start can be another thing each time: there is an end to it. */
  private once(key: string, line: string): void {
    if (this.logged.has(key) || this.logged.size >= MOST_LOGGED) return;
    this.logged.add(key);
    this.log(line);
  }

  // ---------------------------------------------------------------- the round

  /** Ask for the aircraft, and after that for whatever else is due; then wait until it is time again. */
  private async ask(generation: number): Promise<void> {
    const bridge = this.bridge;
    const current = (): boolean => this.running && generation === this.generation && this.bridge === bridge;
    if (bridge === null || !current()) return;
    const began = performance.now();
    try {
      const fast = await bridge.read(FAST);
      if (!current()) return;
      if ('fault' in fast) this.unanswered(fast.fault);
      else this.receive(new OffsetTable(FAST, fast.bytes), generation);
      if (!current()) return;

      if (this.status.state === 'live' && performance.now() - this.slowAt >= this.slowEveryMs) {
        this.slowAt = performance.now();
        const slow = await bridge.read(SLOW);
        if (!current()) return;
        if ('bytes' in slow) {
          this.slowTable = new OffsetTable(SLOW, slow.bytes);
          this.sendSlow(true);
          if (!current()) return;
        }
      }
      if (this.status.state === 'live' && performance.now() - this.othersAt >= this.othersEveryMs) {
        this.othersAt = performance.now();
        const traffic = await bridge.read(TRAFFIC);
        if (!current()) return;
        if ('bytes' in traffic) this.passOnOthers(new OffsetTable(TRAFFIC, traffic.bytes));
        if (!current()) return;
      }
    } catch (error) {
      // A fault in here must not stop the program: it is logged, and the link begins anew.
      if (!current()) return;
      this.once('fault', `a fault in the link itself: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      this.retry(generation, 'the connection to FSUIPC failed');
      return;
    }
    const every = this.status.state === 'live' ? 1000 / this.rateHz : this.lookEveryMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.ask(generation);
    }, Math.max(0, every - (performance.now() - began)));
  }

  /** FSUIPC did not answer. One that is only busy has until the link's patience is over; the others are gone. */
  private unanswered(fault: BridgeFault): void {
    if (fault === 'timeout' && this.status.state === 'live') return;
    this.nothingSince = null;
    // That there is no FSUIPC is nothing to tell somebody who looks for any simulator. The rest is: there is one.
    this.waiting(inWords(fault, this.asker), fault !== 'no-fsuipc');
  }

  private receive(table: OffsetTable, generation: number): void {
    const now = performance.now();
    const about = readAbout(table);
    if (about === null) {
      this.waiting(this.whyNothing(table, now), true);
      return;
    }
    this.nothingSince = null;
    if (about.simulator === 'msfs' && this.leaveMsfs()) {
      this.waiting('FSUIPC is connected to MSFS, which has a connection of its own here');
      return;
    }
    const reading = readFast(table);
    this.heard();
    const { aircraft } = reading;
    if (aircraft === null) {
      this.waiting(reading.loading ? `${about.name} is loading` : `${about.name} is running, but no flight is loaded yet`, true);
      return;
    }
    const trackTrue = this.track.read({ position: aircraft, headingTrue: aircraft.headingTrue, groundSpeedKt: aircraft.groundSpeedKt, ...reading.movement }, now);
    const paused = aircraft.paused || this.standsStill(aircraft, now);
    const wasLive = this.status.state === 'live';
    const before = this.reading;
    this.reading = reading;
    if (!wasLive) {
      this.describe(table, about, reading);
      this.report('live', '', { simulator: about.version === null ? about.name : `${about.name}, FSUIPC ${about.version}` });
      if (!this.running || generation !== this.generation) return;
    }
    this.describeTrack();
    this.emitOwnship({ ...aircraft, trackTrue, paused, simTime: this.clock.read(reading.time, paused, now) });
    if (!this.running || generation !== this.generation) return;
    // The bug and the autopilot come with every answer: the unit hears at once when one of them has changed.
    if (wasLive && before !== null && !sameAutopilot(before.autopilot, reading.autopilot)) this.sendSlow();
  }

  private waiting(detail: string, near: boolean = false): void {
    if (this.status.state === 'live' || this.status.detail !== detail) this.lost(detail, near);
  }

  /** FSUIPC answers, and says of no simulator that it is there. */
  private whyNothing(table: OffsetTable, now: number): string {
    if (table.u16(0x330a) !== 0) return 'FSUIPC is running, and waits for the simulator';
    // Not even its own version. WideClient begins like that. What stays like that is an FSUIPC that may not write its answer:
    // Windows lets no program write into the memory of one that was started as administrator, unless it was itself.
    this.nothingSince ??= now;
    return now - this.nothingSince < this.nothingAfterMs ? 'FSUIPC is there, and has given no values yet' : `FSUIPC gives no values: start the simulator and ${this.asker} both as administrator, or neither of them`;
  }

  /** True for an aircraft that has a speed and does not move. */
  private standsStill({ lat, lon, altitudeFt, headingTrue, groundSpeedKt }: AircraftReading, now: number): boolean {
    const where = `${lat} ${lon} ${altitudeFt} ${headingTrue}`;
    if (this.still === null || this.still.where !== where) this.still = { where, since: now };
    return groundSpeedKt > MOVES_FROM_KT && now - this.still.since >= STANDS_STILL_MS;
  }

  // ------------------------------------------------------------- once a second

  /** Pass on the radios, the aircraft's name and the autopilot: once a second, and at once when the bug or the autopilot has changed. */
  private sendSlow(always: boolean = false): void {
    const table = this.slowTable;
    const reading = this.reading;
    if (table === null || reading === null) return;
    const { read, engaged, headingMode } = this.profile.bug;
    const slow: SlowState = readSlow(table, {
      engaged: engaged === null ? null : reading.autopilot.engaged,
      headingMode: headingMode === null ? null : reading.autopilot.headingMode,
      headingBugMag: read === null ? null : reading.autopilot.headingBugMag,
    });
    const text = JSON.stringify(slow);
    if (!always && text === this.slowSent) return;
    this.slowSent = text;
    this.emitSlow(slow);
  }

  private passOnOthers(table: OffsetTable): void {
    const own = this.reading?.aircraft ?? null;
    const isOwn = (other: OtherAircraft): boolean => own !== null && distanceNm(own, other) < OWN_WITHIN_NM && Math.abs((other.altitudeFt ?? own.altitudeFt) - own.altitudeFt) < OWN_WITHIN_FT;
    this.emitTraffic(readTraffic(table).filter((other) => !isOwn(other)));
  }

  /** What FSUIPC is and what it gave, as it came, for whoever reads the log after a first session. */
  private describe(table: OffsetTable, about: AboutFsuipc, { aircraft }: FastReading): void {
    if (this.logged.has('table') || aircraft === null) return;
    this.once('table', `${about.name}, FSUIPC ${about.version ?? 'of an unknown version'}. The table as it came: ${table.dump()}`);
    this.log(`read as: ${Object.entries(aircraft).map(([key, value]) => `${key}=${typeof value === 'number' ? Number(value.toFixed(5)) : String(value)}`).join(' ')}`);
  }

  /** Where the track is taken from, whenever that is somewhere else than before; and an axis that this simulator counts the other way. */
  private describeTrack(): void {
    const { source, turnedRound } = this.track;
    if (source !== 'heading') this.once(`track ${source}`, `the track over the ground is taken from ${source === 'velocity' ? 'the velocity along the earth\u2019s axes' : source === 'gps' ? 'the simulator\u2019s GPS' : 'the way that the position goes'}`);
    if (turnedRound.length > 0) this.once(`axis ${turnedRound.join()}`, `this simulator counts the velocity ${turnedRound.join(' and ')} the other way, by the way that the position goes; it is turned round`);
  }
}

function sameAutopilot(a: Omit<AutopilotState, 'bankLimitDeg'>, b: Omit<AutopilotState, 'bankLimitDeg'>): boolean {
  return a.engaged === b.engaged && a.headingMode === b.headingMode && a.headingBugMag === b.headingBugMag;
}
