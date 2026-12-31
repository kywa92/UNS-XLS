/**
 * X-Plane 12 over its UDP interface (port 49000): the link for a simulator on
 * another computer, and the one that needs nothing installed or switched on
 * beyond X-Plane accepting network data.
 *
 * How it works:
 *
 *   - It asks for the position stream (RPOS) 20 times a second and for some
 *     25 datarefs (RREF) once or twice a second. X-Plane sends the answers to
 *     the port the requests came from.
 *   - UDP gives no acknowledgement, and X-Plane forgets every request when it
 *     restarts. So the requests are sent again every two seconds until data
 *     flows, and every five seconds while it does. Asking twice does no harm.
 *   - Three seconds without a position packet means the simulator is gone
 *     (quit, crashed, unplugged). The link says so and keeps asking; when
 *     X-Plane is back, so is the link.
 *   - With no address given it waits for X-Plane's beacon and uses the
 *     address that came from. An announcement is only a claim, and anyone on
 *     the network can make one. So the X-Plane being asked keeps its turn for
 *     a few seconds, and for as long as it answers; others that announce
 *     themselves meanwhile wait and are tried in the order they came; and the
 *     requests go out at their own pace whatever is announced, never once
 *     for each announcement. (This keeps a stray announcer or two from
 *     standing in the way. It is no defence against a sender that makes up
 *     X-Planes without end; the answer to that is to give the address.)
 *   - While data flows it also asks for the other aircraft (xplane-traffic.ts)
 *     and for where it rains (xplane-radar.ts). Those requests are many, so
 *     they go out a few at a time, and only after the ones above: what the
 *     unit needs of its own aircraft does not wait for them.
 *
 * What it writes: one dataref, the heading bug, and only when the unit tells
 * it to (the pilot has the unit steer, or tries the bug from the steering
 * panel). Which dataref that is, and which datarefs the bug and the autopilot
 * are read back from, is the aircraft profile's to say; X-Plane's own are the
 * default. A write gets no answer over UDP, and a packet can be lost, so every
 * write is sent a second time a moment later, and whether it was taken shows
 * where the bug is read back. Nothing else is ever written: no command, no
 * other dataref.
 *
 * Whoever can send to this port can send anything. Packets are taken only
 * from the simulator's address, checked for length before they are read, and
 * a value that is not a number is dropped.
 *
 * Nothing here has met a real X-Plane yet. For that
 * first meeting the link writes to the log, once for each time it is
 * connected and a few seconds after data starts to flow, what X-Plane sent as
 * it came: the first position, which datarefs were answered, and their values.
 */

import type { RemoteInfo, Socket } from 'node:dgram';
import { createSocket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { isIPv4 } from 'node:net';

import { wrap360 } from '../../core/geo/course.ts';
import type { AircraftProfile, XPlaneProfile } from '../../core/sim/profile.ts';
import { sameProfile, STOCK_XPLANE } from '../../core/sim/profile.ts';
import type { HeadingBugTarget, LinkCapabilities, ProfiledLink, Unsubscribe } from '../../core/sim/types.ts';
import type { LinkOptions } from './base.ts';
import { LinkBase } from './base.ts';
import type { BeaconSource, FoundXPlane } from './xplane-beacon.ts';
import type { RposReply } from './xplane-packets.ts';
import { drefRequest, MAX_DATAGRAM_BYTES, parseRpos, parseRref, rposRequest, rrefRequest, XPLANE_UDP_PORT, xplaneName } from './xplane-packets.ts';
import { radrRequest, XPlaneRadar } from './xplane-radar.ts';
import { describeTable, TargetPoll } from './xplane-traffic.ts';
import type { XPlaneKey } from './xplane-values.ts';
import { isProfileKey, kinematicsFromRpos, PROFILE_KEYS, profileDatarefs, XPLANE_VALUES, XPlaneValues } from './xplane-values.ts';

export interface XPlaneUdpOptions extends LinkOptions {
  /** The simulator's address or name. Without one, the link waits for X-Plane to announce itself. */
  host?: string | null;
  /** The port X-Plane listens on (default 49000). Ignored when the address comes from a beacon, which names the port. */
  port?: number | null;
  /** Where announcements come from. Needed when no host is given. */
  beacons?: BeaconSource;
  /** Position packets a second. */
  rateHz?: number;
  /** Silence for this long means the simulator is gone. */
  staleAfterMs?: number;
  /** While no data flows, the requests are sent again this often. */
  askEveryMs?: number;
  /** While data flows, they are sent again this often, in case X-Plane lost one or restarted quickly. */
  resubscribeMs?: number;
  /** Data has to have flowed for this long before what came is written to the log: slow datarefs need a moment. */
  describeAfterMs?: number;
  /** An X-Plane found by its announcement is asked for at least this long before another that announces itself is tried. */
  holdTargetMs?: number;
  /** A write of the heading bug is sent once more after this long, in case the first was lost. */
  repeatWriteMs?: number;
  /** How long a simulator that sends positions is given to say which aircraft it is, before it is called found without. */
  typeWaitMs?: number;
  /** A dataref of the aircraft's profile that has not been answered this long after it was asked for is said to be unknown to X-Plane. */
  silentDatarefMs?: number;
  /** How often requests for the other aircraft may go out, a few at a time, and how often each of them is told of. */
  surroundingsStepMs?: number;
  trafficEveryMs?: number;
  /** Requests for the other aircraft, and for where it rains, are made again after this long. */
  trafficAgainMs?: number;
  radarAgainMs?: number;
  /** Tests give their own socket, and their own way of turning a name into an address. */
  openSocket?: () => Socket;
  resolve?: (host: string) => Promise<string>;
}

/** No more X-Planes than this wait for their turn: an announcement costs its sender nothing. */
const MAX_WAITING = 16;

const KEYS = Object.keys(XPLANE_VALUES) as (keyof typeof XPLANE_VALUES)[];
/**
 * On disconnect X-Plane is told to stop, in up to a few hundred packets. It reads them once a frame, and what arrives in
 * between has to fit into its end of the socket: so they go so many at a time, so long apart, those about the user's own
 * aircraft first. No group is waited for longer than this before the next goes, or the socket is closed.
 */
const STOPS_AT_ONCE = 40;
const STOPS_APART_MS = 40;
const STOP_REQUESTS_WAIT_MS = 250;
/**
 * The datarefs that a profile names are asked for under numbers of their own for each profile: this
 * much further on with every change of profile. An answer that is still on its way for the profile
 * before is then not taken for an answer about the new one.
 */
const INDEXES_PER_PROFILE = 100;

export class XPlaneUdpLink extends LinkBase implements HeadingBugTarget, ProfiledLink {
  readonly kind = 'xplane';
  readonly label = 'X-PLANE UDP';

  private readonly host: string | null;
  private readonly port: number;
  private readonly beacons: BeaconSource | null;
  private readonly rateHz: number;
  private readonly staleAfterMs: number;
  private readonly askEveryMs: number;
  private readonly resubscribeMs: number;
  private readonly describeAfterMs: number;
  private readonly holdTargetMs: number;
  private readonly repeatWriteMs: number;
  private readonly typeWaitMs: number;
  /** Since when positions have come from a simulator that is not yet called found. */
  private positionsSince: number | null = null;
  private readonly silentDatarefMs: number;
  private readonly surroundingsStepMs: number;
  private readonly openSocket: () => Socket;
  private readonly resolve: (host: string) => Promise<string>;

  private socket: Socket | null = null;
  private target: { address: string; port: number } | null = null;
  private askTimer: ReturnType<typeof setInterval> | null = null;
  private stopBeacons: Unsubscribe | null = null;
  private readonly values = new XPlaneValues();
  private lastAskedAt = Number.NEGATIVE_INFINITY;
  private lastSlow = '';
  private lastSlowAt = Number.NEGATIVE_INFINITY;
  private strangers = 0;
  /** Counts connects, so that what a superseded connect was waiting for is dropped. */
  private generation = 0;
  /** When data started to flow, and whether what came has been written to the log since the link was connected. */
  private liveSince = 0;
  private described = false;
  /** When the X-Plane being asked was taken from an announcement, and when it last answered. */
  private targetSince = 0;
  private targetHeardAt = Number.NEGATIVE_INFINITY;
  /** X-Planes that have announced themselves while another had its turn, in the order they came. */
  private readonly waiting = new Map<string, FoundXPlane>();
  /** How the heading bug of the aircraft is set and read. */
  private profile: XPlaneProfile = STOCK_XPLANE;
  /** How many times the datarefs that a profile names have changed, and when they last did. */
  private profileCount = 0;
  private profileSince = 0;
  /** The second sending of the last write, if it is still to come. */
  private repeatTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whether the first write since the link was connected, or since the profile changed, has been written to the log. */
  private writeLogged = false;
  /** The other aircraft and the rain: what is asked for of them, on the socket and at the X-Plane in use. */
  private readonly targets: TargetPoll;
  private readonly radar: XPlaneRadar;
  private surroundingsTimer: ReturnType<typeof setInterval> | null = null;
  /** Places of other aircraft have come, and go on when everything that came with them is read. */
  private passing: ReturnType<typeof setImmediate> | null = null;

  constructor(options: XPlaneUdpOptions = {}) {
    super(options);
    this.host = options.host?.trim() || null;
    this.port = options.port ?? XPLANE_UDP_PORT;
    this.beacons = options.beacons ?? null;
    this.rateHz = options.rateHz ?? 20;
    this.staleAfterMs = options.staleAfterMs ?? 3000;
    this.askEveryMs = options.askEveryMs ?? 2000;
    this.resubscribeMs = options.resubscribeMs ?? 5000;
    this.describeAfterMs = options.describeAfterMs ?? 5000;
    this.holdTargetMs = options.holdTargetMs ?? Math.max(this.staleAfterMs, this.askEveryMs * 2);
    this.repeatWriteMs = options.repeatWriteMs ?? 40;
    this.typeWaitMs = options.typeWaitMs ?? 2500;
    this.silentDatarefMs = options.silentDatarefMs ?? 3000;
    this.surroundingsStepMs = options.surroundingsStepMs ?? 100;
    this.targets = new TargetPoll({
      ask: (timesPerSecond, index, name) => this.sendNow(rrefRequest(timesPerSecond, index, name)),
      ...(options.trafficEveryMs === undefined ? {} : { everyMs: options.trafficEveryMs }),
      ...(options.trafficAgainMs === undefined ? {} : { againMs: options.trafficAgainMs }),
    });
    this.radar = new XPlaneRadar({
      send: (packet) => this.sendNow(packet),
      log: (line) => this.log(line),
      ...(options.radarAgainMs === undefined ? {} : { askAgainMs: options.radarAgainMs }),
    });
    this.openSocket = options.openSocket ?? (() => createSocket('udp4'));
    this.resolve = options.resolve ?? (async (host) => (await lookup(host, { family: 4 })).address);
  }

  get capabilities(): LinkCapabilities {
    return { ownshipRateHz: this.rateHz, headingBug: this.profile.bug.steps, headingBugShown: this.profile.bug.read !== null, traffic: true, rain: true };
  }

  // ------------------------------------------ the other aircraft, and the rain

  /** Send a packet to the X-Plane in use, if there is one. */
  private sendNow(packet: Buffer): void {
    if (this.socket !== null && this.target !== null) void this.send(this.socket, packet, this.target);
  }

  /** Ask for what is round the aircraft, a few requests at a time. */
  private lookAround(): void {
    if (this.status.state !== 'live') return;
    const now = performance.now();
    this.radar.step(now);
    const nobody = this.targets.step(now);
    if (nobody !== null) this.emitTraffic(nobody);
  }

  /** Pass on the aircraft whose places have come: at once, but those that came together in one report. */
  private passOnArrivals(): void {
    this.passing ??= setImmediate(() => {
      this.passing = null;
      const others = this.targets.arrived(performance.now());
      if (others !== null) this.emitTraffic(others);
    });
  }

  // ----------------------------------------------------------- the heading bug

  /**
   * Set the heading bug: one dataref, written to the X-Plane that is answering. To no other: a
   * command is dropped while the simulator is not there, and is never kept for when it is back.
   */
  setHeadingBug(magneticDegrees: number): void {
    const socket = this.socket;
    const target = this.target;
    if (socket === null || target === null || this.status.state !== 'live' || !Number.isFinite(magneticDegrees)) return;
    const name = this.profile.bug.set;
    const value = wrap360(magneticDegrees);
    const packet = drefRequest(name, value);
    void this.send(socket, packet, target);
    // UDP can lose a packet and says nothing when it does. The same value once more, a moment later, changes
    // nothing if the first arrived (a dataref set twice to one value is set once) and makes a lost command rare.
    this.cancelRepeat();
    this.repeatTimer = setTimeout(() => {
      this.repeatTimer = null;
      if (this.socket === socket && this.target === target && this.status.state === 'live') void this.send(socket, packet, target);
    }, this.repeatWriteMs);
    this.repeatTimer.unref?.();
    if (!this.writeLogged) {
      // For the first session with a real simulator: what was written, as it was written.
      this.writeLogged = true;
      this.log(`the heading bug is set by writing ${name}; the first value written is ${value.toFixed(2)}`);
    }
  }

  /** Use the datarefs that this aircraft's profile names. A profile for another simulator is not for this link. */
  useProfile(profile: AircraftProfile): void {
    const next = profile.simulator === 'xplane' ? profile : STOCK_XPLANE;
    if (sameProfile(next, this.profile)) return;
    const before = profileDatarefs(this.profile.bug);
    const after = profileDatarefs(next.bug);
    const socket = this.socket;
    const target = this.target;
    const renamed = PROFILE_KEYS.some((key) => before[key] !== after[key]);
    if (renamed && socket !== null && target !== null) {
      // X-Plane is told to stop sending what the profile before asked for.
      KEYS.forEach((key, position) => {
        if (!isProfileKey(key)) return;
        const name = before[key];
        if (name !== null) void this.send(socket, rrefRequest(0, this.indexOf(key, position), name), target);
      });
    }
    this.profile = next;
    this.cancelRepeat();
    this.writeLogged = false;
    this.profileSince = performance.now();
    this.log(`using the aircraft profile "${next.name}"`);
    if (!renamed) return;
    this.profileCount += 1;
    this.values.forget(PROFILE_KEYS);
    this.lastAskedAt = Number.NEGATIVE_INFINITY;
    this.ask();
    // What the unit holds of the bug and the autopilot was read from the datarefs before: it is told at once that this is gone.
    if (this.status.state === 'live') this.sendSlow(performance.now(), true);
  }

  /** A dataref that the profile names and X-Plane has not answered for: X-Plane does not know it, or the aircraft that has it is not loaded. */
  get bugFault(): string | null {
    if (this.status.state !== 'live' || performance.now() - Math.max(this.liveSince, this.profileSince) < this.silentDatarefMs) return null;
    const names = profileDatarefs(this.profile.bug);
    for (const key of PROFILE_KEYS) {
      const name = names[key];
      if (name !== null && this.values.get(key) === null) return `X-Plane does not answer for ${name}`;
    }
    return null;
  }

  private cancelRepeat(): void {
    if (this.repeatTimer !== null) clearTimeout(this.repeatTimer);
    this.repeatTimer = null;
  }

  /** The dataref a value is read from: X-Plane's own, or for the bug and the autopilot the one the profile names. Null: not read. */
  private nameOf(key: (typeof KEYS)[number]): string | null {
    return isProfileKey(key) ? profileDatarefs(this.profile.bug)[key] : XPLANE_VALUES[key].name;
  }

  /** The number a value is asked for under, which comes back with each answer. */
  private indexOf(key: (typeof KEYS)[number], position: number): number {
    return position + 1 + (isProfileKey(key) ? this.profileCount * INDEXES_PER_PROFILE : 0);
  }

  // ---------------------------------------------------------------- connecting

  async connect(): Promise<void> {
    if (this.socket !== null) return;
    if (this.host === null && this.beacons === null) {
      this.report('disconnected', 'no address for X-Plane was given', { simulator: null, address: null });
      return;
    }
    const generation = ++this.generation;
    this.values.clear();
    this.target = null;
    this.lastAskedAt = Number.NEGATIVE_INFINITY;
    this.described = false;
    this.writeLogged = false;
    this.waiting.clear();

    const socket = this.openSocket();
    this.socket = socket;
    // A port that cannot be had is an answer too: without it, this would wait for ever.
    const failure = await new Promise<Error | null>((resolve) => {
      const failed = (error: Error): void => resolve(error);
      socket.once('error', failed);
      socket.bind(0, () => {
        socket.off('error', failed);
        resolve(null);
      });
    });
    if (generation !== this.generation) return; // disconnected meanwhile, which closed this socket
    if (failure !== null) {
      this.log(`socket: ${failure.message}`);
      this.socket = null;
      closeQuietly(socket);
      this.report('disconnected', 'this computer would not open a network port', { simulator: null, address: null });
      return;
    }
    socket.on('error', (error) => this.log(`socket: ${error.message}`));
    // What arrives on a socket that is no longer the link's own is not taken: not after a disconnect, not ever.
    socket.on('message', (message, sender) => {
      if (this.socket === socket) this.receive(message, sender);
    });

    // The timers are set before anything is reported: a listener may switch the link off on hearing it, and has to find them to stop.
    this.askTimer = setInterval(() => this.ask(), Math.max(20, Math.min(this.askEveryMs, this.resubscribeMs) / 2));
    this.surroundingsTimer = setInterval(() => this.lookAround(), this.surroundingsStepMs);
    this.watchForSilence(this.staleAfterMs, () => this.lost());
    if (this.host !== null) {
      this.report('connecting', `looking for X-Plane at ${this.host}`, { simulator: null, address: `${this.host}:${this.port}` });
      if (generation === this.generation) void this.resolveHost(generation);
    } else if (this.beacons !== null) {
      this.report('connecting', 'waiting for X-Plane to announce itself', { simulator: null, address: null });
      if (generation !== this.generation) return;
      const stop = this.beacons.onBeacon((found) => this.adopt(found));
      // An X-Plane that is known already is announced at once, and that is reported as well.
      if (generation === this.generation) this.stopBeacons = stop;
      else stop();
    }
  }

  async disconnect(): Promise<void> {
    this.generation += 1;
    if (this.askTimer !== null) clearInterval(this.askTimer);
    this.askTimer = null;
    if (this.surroundingsTimer !== null) clearInterval(this.surroundingsTimer);
    this.surroundingsTimer = null;
    this.stopWatching();
    this.stopBeacons?.();
    this.stopBeacons = null;
    if (this.passing !== null) clearImmediate(this.passing);
    this.passing = null;
    this.waiting.clear();
    this.cancelRepeat();
    // What X-Plane is to stop: first what was asked for of the user's own aircraft, then the rest.
    const stops = [rposRequest(0)];
    KEYS.forEach((key, position) => {
      const name = this.nameOf(key);
      if (name !== null) stops.push(rrefRequest(0, this.indexOf(key, position), name));
    });
    if (this.radar.stop()) stops.push(radrRequest(0));
    for (const { index, name } of this.targets.stop()) stops.push(rrefRequest(0, index, name));
    // The link is disconnected from this moment. What follows is tidying up on a socket and a target
    // that are no longer the link's: connect() may be called again before it is done, and must find
    // nothing of this in its way.
    const socket = this.socket;
    const target = this.target;
    this.socket = null;
    this.target = null;
    this.report('disconnected', '', { simulator: null, address: null });
    if (socket === null) return;
    // Tell X-Plane to stop sending, as far as a datagram can. A socket closed at once would
    // throw the requests away unsent, so they are given a moment to leave; then the socket goes.
    for (let first = 0; target !== null && first < stops.length; first += STOPS_AT_ONCE) {
      if (first > 0) await new Promise((resolve) => setTimeout(resolve, STOPS_APART_MS));
      const sent = stops.slice(first, first + STOPS_AT_ONCE).map((packet) => this.send(socket, packet, target));
      await Promise.race([Promise.all(sent), new Promise((resolve) => setTimeout(resolve, STOP_REQUESTS_WAIT_MS))]);
    }
    await new Promise<void>((resolve) => {
      try {
        socket.close(() => resolve());
      } catch {
        resolve(); // it never opened
      }
    });
  }

  /** Turn the host name into an address. Tried again for as long as it fails: the network may not be up yet. */
  private async resolveHost(generation: number): Promise<void> {
    const host = this.host;
    if (host === null) return;
    while (generation === this.generation && this.target === null) {
      try {
        const address = isIPv4(host) ? host : await this.resolve(host);
        if (generation !== this.generation) return;
        this.target = { address, port: this.port };
        this.report('connecting', `asking X-Plane at ${address}`, { address: `${address}:${this.port}` });
        this.ask();
        return;
      } catch {
        if (generation !== this.generation) return;
        this.report('connecting', `cannot find ${host} on the network`);
        await new Promise((resolve) => setTimeout(resolve, this.askEveryMs));
      }
    }
  }

  /**
   * An X-Plane has announced itself. It becomes the one to talk to if none is,
   * or if the one that is has had its turn without answering. Otherwise it waits.
   */
  private adopt(announced: FoundXPlane): void {
    if (this.socket === null) return;
    if (this.status.state === 'live') return;
    let found = announced;
    if (this.target !== null) {
      if (this.target.address === found.address && this.target.port === found.port) return;
      const key = `${found.address}:${found.port}`;
      if (!this.waiting.has(key) && this.waiting.size < MAX_WAITING) this.waiting.set(key, found);
      // The one being asked keeps its turn: long enough to answer, and for as long as it does.
      if (performance.now() - Math.max(this.targetSince, this.targetHeardAt) < this.holdTargetMs) return;
      // Its turn is over. Next is whoever has waited longest, which need not be the one that spoke just now.
      const next = this.waiting.entries().next().value;
      if (next === undefined) return;
      this.waiting.delete(next[0]);
      found = next[1];
    }
    this.target = { address: found.address, port: found.port };
    this.targetSince = performance.now();
    this.targetHeardAt = Number.NEGATIVE_INFINITY;
    this.values.clear();
    const where = `${found.address}:${found.port}`;
    this.report('connecting', `asking X-Plane at ${found.address}`, { simulator: xplaneName(found.version), address: where });
    // The requests go out at their own pace, whoever is announced and however often.
    this.ask();
  }

  /** Send the requests, if it is time to. */
  private ask(): void {
    const socket = this.socket;
    const target = this.target;
    if (socket === null || target === null) return;
    const now = performance.now();
    const every = this.status.state === 'live' ? this.resubscribeMs : this.askEveryMs;
    if (now - this.lastAskedAt < every) return;
    this.lastAskedAt = now;
    void this.send(socket, rposRequest(this.rateHz), target);
    KEYS.forEach((key, position) => {
      const name = this.nameOf(key);
      if (name !== null) void this.send(socket, rrefRequest(XPLANE_VALUES[key].hz, this.indexOf(key, position), name), target);
    });
  }

  /** Send a packet. Resolves when it has left, or could not: a send that fails (no route, say) shows as silence. */
  private send(socket: Socket, packet: Buffer, target: { address: string; port: number }): Promise<void> {
    return new Promise((resolve) => {
      try {
        socket.send(packet, target.port, target.address, () => resolve());
      } catch {
        resolve(); // the socket is closing
      }
    });
  }

  private receive(message: Buffer, sender: RemoteInfo): void {
    const target = this.target;
    if (target === null || sender.address !== target.address) {
      // Not from the simulator. Noted once, not every time: anyone can send here.
      if (this.strangers++ === 0) this.log(`ignoring packets from ${sender.address}, which is not the simulator`);
      return;
    }
    if (message.length > MAX_DATAGRAM_BYTES) return;
    const now = performance.now();

    const position = parseRpos(message);
    if (position !== null) {
      this.heard();
      this.targetHeardAt = now;
      // The true heading of each position packet is what the magnetic heading is compared with.
      this.values.set('trueHeading', position.headingTrue, now);
      const sample = this.values.ownship(kinematicsFromRpos(position), now, new Date());
      if (sample === null) return; // the magnetic heading is not known yet; it comes with the first datarefs
      const wasLive = this.status.state === 'live';
      if (!wasLive) {
        // Which aircraft this is comes with the datarefs, a character at a time and up to a second after they were asked
        // for. The simulator is not called found before that: another aircraft may have been loaded while it was away,
        // and the unit is not to steer it as the one before.
        this.positionsSince ??= now;
        if (!this.values.typeAnswered && now - this.positionsSince < this.typeWaitMs) return;
        this.positionsSince = null;
      }
      this.emitOwnship(sample);
      if (!wasLive) {
        this.liveSince = now;
        this.waiting.clear(); // this one answers: nobody else is wanted
        this.sendSlow(now, true);
      } else if (!this.described && now - this.liveSince >= this.describeAfterMs) {
        this.describe(position);
      }
      return;
    }

    const rain = this.radar.take(message, now);
    if (rain !== null) {
      if (rain.length > 0) this.emitRain(rain);
      return;
    }

    const pairs = parseRref(message);
    if (pairs === null) return;
    this.targetHeardAt = now;
    for (const { index, value } of pairs) {
      if (index < 1 || this.targets.take(index, value, now)) continue;
      const key = KEYS[(index - 1) % INDEXES_PER_PROFILE];
      // An answer under the number of a profile that is no longer in use is about a dataref that is no longer read.
      if (key !== undefined && this.indexOf(key, (index - 1) % INDEXES_PER_PROFILE) === index) this.values.set(key satisfies XPlaneKey, value, now);
    }
    if (this.targets.anyArrived) this.passOnArrivals();
    const version = this.values.get('version');
    if (version !== null && this.status.simulator === null) this.report(this.status.state, this.status.detail, { simulator: xplaneName(version) });
    if (this.status.state === 'live') this.sendSlow(now, false);
  }

  /** The slow state goes out once a second, and at once when something in it changed. */
  private sendSlow(now: number, always: boolean): void {
    const slow = this.values.slow(this.profile.bug);
    const text = JSON.stringify(slow);
    if (!always && text === this.lastSlow && now - this.lastSlowAt < 1000) return;
    this.lastSlow = text;
    this.lastSlowAt = now;
    this.emitSlow(slow);
  }

  /** What X-Plane sent, as it came: once, for whoever reads the log after a first session with a real simulator. */
  private describe(position: RposReply): void {
    this.described = true;
    const asked = KEYS.filter((key) => this.nameOf(key) !== null);
    const silent = asked.filter((key) => this.values.get(key) === null).map((key) => this.nameOf(key));
    this.log(`a position packet as it came: ${JSON.stringify(position)}`);
    this.log(`datarefs answered: ${asked.length - silent.length} of ${asked.length}${silent.length > 0 ? `; no answer for ${silent.join(', ')}` : ''}`);
    this.log(`dataref values as they came: ${this.values.describe()}`);
    this.log(`other aircraft: ${describeTable(this.targets.table)}; ${this.targets.requests} requests for them are running`);
  }

  /** Nothing for too long: the simulator is gone. Keep asking, and start from nothing when it answers. */
  private lost(): void {
    const seconds = Math.round(this.silenceMs / 1000);
    this.values.clear();
    this.targets.lost();
    this.radar.lost();
    this.positionsSince = null;
    this.lastAskedAt = Number.NEGATIVE_INFINITY;
    if (this.target === null) return; // still waiting for the first sign of X-Plane; nothing was lost
    this.report('connecting', this.status.state === 'live' ? `no data from X-Plane for ${seconds} s` : `no answer from X-Plane at ${this.target.address}`);
    this.ask();
    void this.lookAgain(this.generation);
  }

  /**
   * The simulator was given by name and has gone quiet. Its address may have
   * changed (a home network hands them out anew), so the name is looked up
   * again; if the answer is another address, that one is asked from now on.
   */
  private async lookAgain(generation: number): Promise<void> {
    const host = this.host;
    if (host === null || isIPv4(host)) return;
    try {
      const address = await this.resolve(host);
      if (generation !== this.generation || this.target === null || this.status.state === 'live' || address === this.target.address) return;
      this.target = { address, port: this.port };
      this.values.clear();
      this.report('connecting', `asking X-Plane at ${address}`, { address: `${address}:${this.port}` });
      this.ask();
    } catch {
      // The name gives no address just now. The old one is asked on.
    }
  }
}

function closeQuietly(socket: Socket): void {
  try {
    socket.close();
  } catch {
    // It never opened.
  }
}
