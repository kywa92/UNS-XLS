/**
 * The one place that decides which simulator link the unit is fed from.
 *
 * It turns a choice (src/core/sim/panel.ts) into a running link, hands that
 * link to the unit, and takes the old one down first. It also owns what goes
 * with the links: listening for X-Plane's announcements, recording a flight,
 * the list of recordings, and the figures the connection page shows (how many
 * samples a second arrive, and the longest wait between two).
 *
 * And it chooses the aircraft profile (src/core/sim/profile.ts): the one the
 * user picked by hand, or the one that names the aircraft the simulator says
 * is loaded, or the simulator's stock one. The link is told how to set and
 * read the heading bug by it, and the unit how the aircraft turns. A profile
 * picked by hand holds for the aircraft and the connection it was picked for.
 *
 * Nothing here opens a window or reads a setting. The desktop application and
 * the no-install runner each give it a choice and a folder, and are told when
 * the choice changes so that they can remember it.
 */

import type { Stats } from 'node:fs';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import type { FoundSimulator, SimChoice, SimPanel, SimPanelState } from '../../core/sim/panel.ts';
import { checkSimChoice, isRecordingName, NO_SIM_CHOICE } from '../../core/sim/panel.ts';
import type { AircraftProfile, AircraftSeen, ProfileChosenBy, ProfilePanelState, ProfileSimulator } from '../../core/sim/profile.ts';
import { BUILT_IN_PROFILES, describeBug, sameProfile, selectProfile } from '../../core/sim/profile.ts';
import type { AircraftIdentity, SimLink, Unsubscribe } from '../../core/sim/types.ts';
import { isProfiledLink, NOT_CONNECTED } from '../../core/sim/types.ts';
import type { RecordedProfile } from '../../core/sim/unit-lines.ts';
import type { ProfileProblem } from '../profiles.ts';
import { readProfileFolder } from '../profiles.ts';
import type { UnitHost } from '../unit-host.ts';
import { AutoLink } from './auto.ts';
import type { FsuipcLinkOptions } from './fsuipc.ts';
import { FsuipcLink } from './fsuipc.ts';
import type { OpenBridge } from './fsuipc-bridge.ts';
import { InternalLink } from './internal.ts';
import { MsfsLink } from './msfs.ts';
import type { UnitSources } from './recorder.ts';
import { FlightRecorder } from './recorder.ts';
import { ReplayLink } from './replay.ts';
import { XPlaneBeaconListener } from './xplane-beacon.ts';
import { xplaneName } from './xplane-packets.ts';
import { XPlaneUdpLink } from './xplane-udp.ts';
import { XPlaneWebLink } from './xplane-web.ts';

export interface SimManagerOptions {
  /** The unit to feed. */
  unit: UnitHost;
  /** Where recordings are kept. Without a folder, flights cannot be recorded or chosen for replay. */
  recordingsFolder?: string | null;
  /** Where the user's aircraft profile files are read from. Without a folder, only the built-in profiles are there. */
  profilesFolder?: string | null;
  /** The profile files are read again no more often than this, whoever asks. Default: once a second. */
  profilesReadEveryMs?: number;
  /** The source file of the bridge to FSUIPC (bridge/fsuipc-bridge.cs), which the link starts on the simulator PC. */
  bridgeFile?: string | null;
  /** How that bridge is reached. Tests give a stand-in. */
  openBridge?: OpenBridge;
  /** The program's version, for the header of recordings. */
  appVersion?: string;
  log?(message: string): void;
  /** Told whenever the choice changes, so that it can be remembered. */
  onChoice?(choice: SimChoice): void;
  /** The system this runs on (`process.platform`). MSFS and FSUIPC are looked for by themselves only on Windows. */
  platform?: string;
  /** Tests give their own way of making a link for a choice. Returning undefined falls back to the real one. */
  makeLink?(choice: SimChoice): SimLink | null | undefined;
  /** Tests give their own beacon listener. */
  beacons?: XPlaneBeaconListener;
  /** A link is given this long to start or to stop before the manager goes on without waiting for it. */
  linkTimeoutMs?: number;
}

/** Samples are counted over this stretch for the rate shown on the connection page. */
const RATE_WINDOW_MS = 5000;
/** The profile files are read again no more often than this. */
export const PROFILES_READ_EVERY_MS = 1000;
/** A command that puts the heading bug back before a link is let go is given this long to leave. */
const PUT_BACK_MS = 200;
/** And never more arrival times than this are kept, however fast samples come. */
const MAX_ARRIVALS = 1000;
const RECORDING_EXTENSION = '.jsonl';
const MAX_RECORDINGS_LISTED = 50;
/** The folder is read at most this often, however often the page asks. */
const RECORDINGS_LIST_MAX_AGE_MS = 2000;

export class SimLinkManager implements SimPanel {
  private readonly unit: UnitHost;
  private readonly recordingsFolder: string | null;
  private readonly profilesFolder: string | null;
  private readonly profilesReadEveryMs: number;
  private readonly bridge: Pick<FsuipcLinkOptions, 'source' | 'bridge'>;
  private readonly appVersion: string;
  private readonly log: (message: string) => void;
  private readonly onChoice: (choice: SimChoice) => void;
  private readonly platform: string;
  private readonly makeLink: (choice: SimChoice) => SimLink | null | undefined;
  private readonly beacons: XPlaneBeaconListener;
  private readonly linkTimeoutMs: number;
  private readonly listeners = new Set<() => void>();

  private current: SimChoice = NO_SIM_CHOICE;
  private link: SimLink | null = null;
  private subscriptions: Unsubscribe[] = [];
  /** A file outside the recordings folder to replay, chosen by the user in a file dialog. */
  private replayPath: string | null = null;
  private recorder: FlightRecorder | null = null;
  private arrivals: number[] = [];
  private listedAt = Number.NEGATIVE_INFINITY;
  private listed: string[] = [];
  /** Changes of link happen one after another, never two at once. */
  private switching: Promise<void> = Promise.resolve();
  private closed = false;
  /** The profiles read from the user's files, and what was wrong with the files that could not be used. */
  private fileProfiles: AircraftProfile[] = [];
  private profileProblems: ProfileProblem[] = [];
  /** The profile the user picked by hand, by its id. Null: the aircraft decides. */
  private byHand: string | null = null;
  /** When the profile files were last read, and the reading that waits its turn if one was asked for too soon after. */
  private profilesReadAt = Number.NEGATIVE_INFINITY;
  private profilesReadTimer: ReturnType<typeof setTimeout> | null = null;
  /** The profile in use for the link, and why it is the one. Null for a link that profiles do not apply to. */
  private profileInUse: { profile: AircraftProfile; by: ProfileChosenBy } | null = null;
  /** What the link last said of the aircraft that is loaded. */
  private aircraft: AircraftSeen = { title: null, type: null };

  constructor(options: SimManagerOptions) {
    this.unit = options.unit;
    this.recordingsFolder = options.recordingsFolder ?? null;
    this.profilesFolder = options.profilesFolder ?? null;
    this.profilesReadEveryMs = options.profilesReadEveryMs ?? PROFILES_READ_EVERY_MS;
    this.bridge = { source: options.bridgeFile ?? null, ...(options.openBridge ? { bridge: options.openBridge } : {}) };
    this.appVersion = options.appVersion ?? '';
    this.log = options.log ?? (() => {});
    this.onChoice = options.onChoice ?? (() => {});
    this.platform = options.platform ?? process.platform;
    this.makeLink = options.makeLink ?? (() => undefined);
    this.beacons = options.beacons ?? new XPlaneBeaconListener({ log: this.log });
    this.linkTimeoutMs = options.linkTimeoutMs ?? 5000;
    // The page is told when the list of X-Planes found changes, not every time one of them says it is still there.
    let listed = '';
    this.beacons.onBeacon(() => {
      const now = this.found().map((found) => `${found.host}:${found.port} ${found.name}`).sort().join('\n');
      if (now === listed) return;
      listed = now;
      this.changed();
    });
    this.loadProfiles();
  }

  get choice(): SimChoice {
    return this.current;
  }

  /** The link in use, if any. */
  get active(): SimLink | null {
    return this.link;
  }

  onChange(listener: () => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Use another connection. What does not hold up as a choice is taken as
   * "off". Resolves once the old link has been stopped and the new one started.
   */
  choose(choice: SimChoice): Promise<void> {
    const wanted = checkSimChoice(choice) ?? NO_SIM_CHOICE;
    return this.queue(() => this.switchTo(wanted, null));
  }

  /** Replay a recording from anywhere on this computer (the desktop application's file dialog). */
  replayFile(file: string): Promise<void> {
    const name = path.basename(file);
    const picked = path.resolve(file);
    // The path goes with the request through the queue: another request made meanwhile must not find it lying about.
    return this.queue(() => this.switchTo({ link: 'replay', host: null, port: null, recording: isRecordingName(name) ? name : null }, picked));
  }

  /** Start or stop recording what the link delivers. */
  record(on: boolean): void {
    void this.queue(async () => {
      if (on) this.startRecording();
      else await this.stopRecording();
      this.changed();
    });
  }

  /** Use this aircraft profile, picked by hand; null: let the aircraft decide again. An id that names no profile is taken as null. */
  useProfile(id: string | null): void {
    void this.queue(async () => {
      this.byHand = id !== null && this.book().some((profile) => profile.id === id) ? id : null;
      this.applyProfile();
      this.changed();
    });
  }

  /**
   * Read the profile files again: the user has written one, or changed one. Asked for by a click, so once
   * a second is often enough: whoever asks a thousand times in that second gets one reading more, when
   * it is over. (Any display may ask, and each reading is two hundred files read where nothing else moves.)
   */
  readProfiles(): void {
    const wait = this.profilesReadAt + this.profilesReadEveryMs - performance.now();
    if (wait > 0) {
      if (this.profilesReadTimer !== null || this.closed) return;
      this.profilesReadTimer = setTimeout(() => {
        this.profilesReadTimer = null;
        this.readProfiles();
      }, wait);
      this.profilesReadTimer.unref?.();
      return;
    }
    this.profilesReadAt = performance.now();
    void this.queue(async () => {
      this.loadProfiles();
      this.applyProfile();
      this.changed();
    });
  }

  /** Stop everything. The manager is not used again afterwards. */
  close(): Promise<void> {
    if (this.profilesReadTimer !== null) clearTimeout(this.profilesReadTimer);
    this.profilesReadTimer = null;
    return this.queue(async () => {
      this.closed = true;
      await this.stopRecording();
      await this.dropLink();
      await this.beacons.stop();
    });
  }

  state(canChoose: boolean): SimPanelState {
    const sim = this.unit.cdu.system.sim;
    const now = performance.now();
    this.arrivals = this.arrivals.filter((at) => now - at <= RATE_WINDOW_MS);
    let longestGapMs = 0;
    for (let i = 1; i < this.arrivals.length; i++) longestGapMs = Math.max(longestGapMs, (this.arrivals[i] ?? 0) - (this.arrivals[i - 1] ?? 0));
    const span = this.arrivals.length > 1 ? (this.arrivals.at(-1) ?? 0) - (this.arrivals[0] ?? 0) : 0;
    return {
      choice: this.current,
      link: sim.link,
      status: this.link?.status ?? NOT_CONNECTED,
      ownship: sim.ownship,
      slow: sim.slow,
      rate: span > 0 ? { samplesPerSecond: Math.round(((this.arrivals.length - 1) / span) * 10_000) / 10, longestGapMs: Math.round(longestGapMs) } : null,
      around: this.unit.around(),
      found: this.found(),
      recordings: this.recordings(),
      recording: this.recorder?.recording ? { name: path.basename(this.recorder.file), bytes: this.recorder.bytes } : null,
      canRecord: this.recordingsFolder !== null,
      canChoose,
      steering: this.unit.cdu.system.steeringPanel(),
      profiles: this.profilesState(),
      bugFault: this.link !== null && isProfiledLink(this.link) ? this.link.bugFault : null,
    };
  }

  // --------------------------------------------------------------- profiles

  /** Every profile there is: those that are part of the program, then the user's own in the order of their files' names. */
  private book(): AircraftProfile[] {
    return [...BUILT_IN_PROFILES, ...this.fileProfiles];
  }

  private loadProfiles(): void {
    if (this.profilesFolder === null) return;
    const read = readProfileFolder(this.profilesFolder);
    this.fileProfiles = read.profiles;
    this.profileProblems = read.problems;
    if (read.profiles.length > 0 || read.problems.length > 0) {
      this.log(`aircraft profiles: ${read.profiles.length} read from ${this.profilesFolder}${read.problems.length > 0 ? `; ${read.problems.length} could not be used` : ''}`);
    }
    for (const problem of read.problems) this.log(`aircraft profile ${problem.file}: ${problem.reason}`);
  }

  /** The simulator whose profiles apply to the link in use, if any do. */
  private simulator(): ProfileSimulator | null {
    const link = this.link;
    if (link === null || !isProfiledLink(link)) return null;
    return link.kind === 'xplane' || link.kind === 'msfs' || link.kind === 'fsuipc' ? link.kind : null;
  }

  /** The simulator says which aircraft is loaded. Another aircraft ends a choice that was made by hand for the one before. */
  private sawAircraft(seen: AircraftIdentity): void {
    // A moment in which the simulator says nothing of the aircraft is not another aircraft.
    if (seen.title === null && seen.type === null) return;
    const before = this.aircraft;
    if (seen.title === before.title && seen.type === before.type) return;
    // The first word of the aircraft is not another aircraft; one that follows another is.
    const another = before.title !== null || before.type !== null;
    if (another) this.byHand = null;
    this.aircraft = { title: seen.title, type: seen.type };
    this.applyProfile(another);
  }

  /**
   * Bring the profile in use into line with the link, the aircraft and the user's choice, and tell
   * the link and the unit if it is another one. To the unit another profile is another aircraft: it
   * does not steer until the pilot says so again.
   */
  private applyProfile(anotherAircraft: boolean = false): void {
    const link = this.link;
    const simulator = this.simulator();
    const before = this.profileInUse;
    if (link === null || simulator === null || !isProfiledLink(link)) {
      this.profileInUse = null;
      if (before !== null) this.unit.cdu.simAircraft(null);
      return;
    }
    const chosen = selectProfile(this.book(), simulator, this.aircraft, this.byHand);
    // A choice by hand that names no profile for this simulator (its file is gone, say) is no choice.
    if (chosen.by !== 'hand') this.byHand = null;
    const same = before !== null && sameProfile(before.profile, chosen.profile);
    if (same && before.by === chosen.by && !anotherAircraft) return;
    this.profileInUse = chosen;
    if (same) {
      // The same way to the bug. Another aircraft that goes by it is another aircraft to the unit all the same: it is
      // not steered until the pilot says so, and what the last one showed of its turns does not hold for it.
      if (anotherAircraft) this.unit.cdu.simAircraft({ turns: chosen.profile.turns });
      this.changed();
      return;
    }
    // A test of the bug that is under way moved the bug by the profile before: it is put back by that one.
    if (before !== null) this.unit.cdu.endBugTest();
    link.useProfile(chosen.profile);
    // What the link can do with the bug may be another thing now (whole degrees, or no bug shown): the unit hears it
    // at once. Told only with the link's next report, it would steer for a moment in the steps of the profile before,
    // and stop the moment it heard.
    this.unit.simLinkChanged();
    const why = chosen.by === 'hand' ? 'picked by hand' : chosen.by === 'aircraft' ? `for the aircraft ${JSON.stringify(this.aircraft.title ?? this.aircraft.type ?? '')}` : 'the simulator\u2019s usual one';
    this.log(`aircraft profile: ${chosen.profile.name} (${why}); the heading bug is set by ${describeBug(chosen.profile)}`);
    this.unit.cdu.simAircraft({ turns: chosen.profile.turns });
    this.changed();
  }

  /** The profile in use, in the words of the steering panel and of a recording. */
  private inUse(): ProfilePanelState['inUse'] {
    if (this.profileInUse === null) return null;
    const { profile, by } = this.profileInUse;
    return { id: profile.id, name: profile.name, by, how: describeBug(profile), readBack: profile.bug.read !== null };
  }

  private profilesState(): ProfilePanelState {
    const simulator = this.simulator();
    return {
      inUse: this.inUse(),
      byHand: this.byHand,
      choices: simulator === null ? [] : this.book().filter((profile) => profile.simulator === simulator).map(({ id, name, file }) => ({ id, name, file })),
      problems: this.profileProblems,
      hasFolder: this.profilesFolder !== null,
    };
  }

  // ------------------------------------------------------------------ links

  private queue(action: () => Promise<void>): Promise<void> {
    const next = this.switching.then(async () => {
      if (this.closed) return;
      try {
        await action();
      } catch (error) {
        this.log(`the simulator connection could not be changed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      }
    });
    this.switching = next;
    return next;
  }

  private async switchTo(choice: SimChoice, replayPath: string | null): Promise<void> {
    await this.stopRecording();
    await this.dropLink();
    this.current = choice;
    this.replayPath = replayPath;
    this.arrivals = [];
    // Another connection is, as far as anyone can tell, another aircraft: nothing picked for the one before holds.
    this.byHand = null;
    this.aircraft = { title: null, type: null };
    try {
      this.onChoice(choice);
    } catch (error) {
      this.log(`the choice of connection could not be saved: ${error instanceof Error ? error.message : String(error)}`);
    }

    // X-Plane's announcements are listened for only while something wants them.
    if (choice.link === 'auto' || (choice.link === 'xplane-udp' && choice.host === null)) await this.beacons.start();
    else await this.beacons.stop();

    const link = this.create(choice);
    this.link = link;
    if (link !== null) {
      this.log(`simulator connection: ${link.label}${choice.host ? ` at ${choice.host}` : ''}`);
      this.unit.setSimLink(link);
      this.applyProfile();
      this.subscriptions = [
        link.onOwnship(() => this.arrived(performance.now())),
        // A link that looks for any simulator learns only when it finds one which simulator's profiles apply.
        link.onStatus(() => {
          this.applyProfile();
          this.changed();
        }),
        link.onSlow((state) => this.sawAircraft(state.aircraft)),
      ];
      await this.withinTime(link.connect(), `${link.label} did not finish starting`);
    } else {
      this.log('simulator connection: off');
    }
    this.changed();
  }

  private async dropLink(): Promise<void> {
    for (const unsubscribe of this.subscriptions) unsubscribe();
    this.subscriptions = [];
    const link = this.link;
    this.link = null;
    this.profileInUse = null;
    // A test of the bug that is under way: the bug is put back while there is still a link to put it back through,
    // and the link is given a moment to send it on before it is closed.
    if (this.unit.cdu.endBugTest()) await new Promise((resolve) => setTimeout(resolve, PUT_BACK_MS));
    this.unit.setSimLink(null);
    if (link !== null) await this.withinTime(link.disconnect(), `${link.label} did not finish stopping`);
  }

  /**
   * Wait for a link to start or to stop, but not for ever: whatever a link
   * does, the next choice and the program's exit wait their turn behind it.
   */
  private async withinTime(action: Promise<void>, late: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const limit = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), this.linkTimeoutMs);
    });
    try {
      if ((await Promise.race([action.then(() => 'done' as const), limit])) === 'late') {
        this.log(`${late} within ${Math.round(this.linkTimeoutMs / 1000)} s; going on without it`);
        action.catch(() => {}); // whatever it comes to later, nobody is waiting for it
      }
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /** A sample has arrived. The times of the last few seconds are kept for the page's figures, and no more. */
  private arrived(now: number): void {
    const arrivals = this.arrivals;
    arrivals.push(now);
    if (arrivals.length > MAX_ARRIVALS || now - (arrivals[0] ?? now) > RATE_WINDOW_MS * 2) {
      this.arrivals = arrivals.filter((at) => now - at <= RATE_WINDOW_MS).slice(-MAX_ARRIVALS / 2);
    }
  }

  private create(choice: SimChoice): SimLink | null {
    const given = this.makeLink(choice);
    if (given !== undefined) return given;
    const log = this.log;
    switch (choice.link) {
      case 'off':
        return null;
      case 'auto': {
        const candidates: SimLink[] = [new XPlaneWebLink({ log }), new XPlaneUdpLink({ beacons: this.beacons, log })];
        // MSFS on this computer is reached through a named pipe, and FSUIPC by calls of Windows. An FSUIPC that is connected to
        // MSFS is left to the link to MSFS, if that one can work at all: which of the two is used does not depend on which was
        // the quicker one today.
        if (this.platform === 'win32') {
          const msfs = new MsfsLink({ log, platform: this.platform });
          candidates.push(msfs, new FsuipcLink({ ...this.bridge, leaveMsfs: () => msfs.canWork, log, platform: this.platform }));
        }
        return new AutoLink({ candidates, log });
      }
      case 'xplane-web':
        return new XPlaneWebLink({ host: choice.host, port: choice.port, log });
      case 'xplane-udp':
        return new XPlaneUdpLink({ host: choice.host, port: choice.port, beacons: this.beacons, log });
      case 'msfs':
        return new MsfsLink({ host: choice.host, port: choice.port, log, platform: this.platform });
      case 'fsuipc':
        return new FsuipcLink({ ...this.bridge, host: choice.host, port: choice.port, log, platform: this.platform });
      case 'internal':
        return new InternalLink({ log, world: { seed: Date.now() & 0xffff, weather: 'scattered', traffic: 'normal' } });
      case 'replay': {
        const file = this.replayPath ?? (this.recordingsFolder !== null && choice.recording !== null ? path.join(this.recordingsFolder, choice.recording) : null);
        return file === null ? new ReplayLink({ log }) : new ReplayLink({ file, log });
      }
    }
  }

  private found(): FoundSimulator[] {
    return this.beacons.found.slice(0, 8).map((found) => ({
      link: 'xplane-udp',
      name: `${xplaneName(found.version)}${found.computer ? ` on ${found.computer}` : ''}`.slice(0, 80),
      host: found.address,
      port: found.port,
    }));
  }

  // -------------------------------------------------------------- recordings

  /** The aircraft profile in use, as a recording has it. */
  private recordedProfile(): RecordedProfile | null {
    const inUse = this.inUse();
    if (inUse === null || this.profileInUse === null) return null;
    return { ...inUse, simulator: this.profileInUse.profile.simulator, fault: this.link !== null && isProfiledLink(this.link) ? this.link.bugFault : null };
  }

  private startRecording(): void {
    if (this.recorder?.recording || this.link === null || this.recordingsFolder === null) return;
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const recorder = new FlightRecorder(path.join(this.recordingsFolder, `flight-${stamp}${RECORDING_EXTENSION}`), { app: this.appVersion, log: this.log });
    // With what the link delivers goes what the unit makes of it: the bug as it is set, what it steers by, along which leg, and by which profile.
    const unit = this.unit;
    const sources: UnitSources = {
      onBug: (listener) => unit.onHeadingBugSet(listener),
      steering: () => unit.cdu.system.steeringPanel(),
      leg: () => unit.cdu.system.flownLeg(),
      profile: () => this.recordedProfile(),
    };
    if (!recorder.start(this.link, sources)) return;
    this.recorder = recorder;
    this.log(`recording the flight to ${recorder.file}`);
  }

  private async stopRecording(): Promise<void> {
    const recorder = this.recorder;
    this.recorder = null;
    if (!recorder) return;
    await recorder.stop();
    this.listedAt = Number.NEGATIVE_INFINITY;
    this.log(`recording ended: ${recorder.file} (${Math.round(recorder.bytes / 1024)} KB)`);
  }

  /** The recordings in the folder, newest first. Read from the disk at most every two seconds. */
  private recordings(): string[] {
    const folder = this.recordingsFolder;
    if (folder === null) return [];
    const now = performance.now();
    if (now - this.listedAt < RECORDINGS_LIST_MAX_AGE_MS) return this.listed;
    this.listedAt = now;
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      this.listed = []; // no folder yet: nothing has been recorded
      return this.listed;
    }
    const files: Array<{ name: string; changed: number }> = [];
    for (const name of names) {
      if (!name.endsWith(RECORDING_EXTENSION) || !isRecordingName(name)) continue;
      let about: Stats;
      try {
        about = statSync(path.join(folder, name));
      } catch {
        continue; // gone since it was listed, or a link that points nowhere: the others are still there
      }
      if (about.isFile()) files.push({ name, changed: about.mtimeMs });
    }
    this.listed = files.sort((a, b) => b.changed - a.changed).slice(0, MAX_RECORDINGS_LISTED).map((entry) => entry.name);
    return this.listed;
  }

  private changed(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (error) {
        this.log(`a listener of the simulator connection failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
