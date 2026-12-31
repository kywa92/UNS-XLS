/**
 * X-Plane 12 through its Web API (port 8086): the link for a simulator on the
 * same computer. X-Plane's web server listens on the local machine only, so
 * this cannot reach another computer; the UDP link does that.
 *
 * How it works:
 *
 *   1. GET /api/capabilities says which API versions this X-Plane speaks.
 *   2. GET /api/v3/datarefs?filter[name]=... turns dataref names into ids. The
 *      ids hold for one run of X-Plane only, so they are looked up again after
 *      every reconnect. Until a flight is loaded there are no datarefs at all;
 *      the link then simply tries again.
 *   3. A WebSocket at /api/v3 takes one `dataref_subscribe_values` message.
 *      X-Plane then sends the values ten times a second: all of them once,
 *      after that only those that changed.
 *
 * Because only changes are sent, a paused simulator may send nothing. So when
 * nothing has come for a second, the link looks into the silence with a small
 * request. If X-Plane answers, nothing has changed there: the last values are
 * still the present ones and are delivered again, every second, so that the
 * unit never takes them for old. Only when X-Plane has neither sent nor
 * answered for three seconds is it called lost.
 *
 * The other aircraft (xplane-traffic.ts) are a subscription of their own on the
 * same connection, asked for once the first one stands: an X-Plane that will
 * not give them is as good a source of everything else. Where it rains X-Plane
 * says over UDP only, so while the link is live it has a port of its own for
 * that (xplane-radar.ts).
 *
 * Whatever belongs to a connection that has been given up (a request still on
 * its way, a late answer) is dropped when it arrives: every attempt has a
 * number, and giving one up moves the number on. And no new connection is
 * opened while several earlier ones have still not closed, so that a server
 * which never lets go cannot be given connections without end.
 *
 * What it writes: one dataref, the heading bug, with `dataref_set_values`,
 * and only when the unit tells it to (the pilot has the unit steer, or tries
 * the bug from the steering panel). Which dataref that is, and which datarefs
 * the bug and the autopilot are read back from, is the aircraft profile's to
 * say; X-Plane's own are the default. X-Plane answers every write, and a
 * refusal (a dataref that cannot be written, say) is kept for the steering
 * panel to show. Nothing else is written, and no command is ever sent.
 *
 * Another profile is taken up on the connection that is open: its datarefs are
 * looked up and subscribed to, and nothing is dropped meanwhile. So a change
 * of profile does not look like a simulator that was lost.
 *
 * Nothing here has met a real X-Plane yet. For that
 * first meeting the link writes to the log, once for each time it is
 * connected and a few seconds after data starts to flow, which API version
 * it used, which datarefs X-Plane did not have, and the values as they came.
 */

import { wrap360 } from '../../core/geo/course.ts';
import type { AircraftProfile, XPlaneProfile } from '../../core/sim/profile.ts';
import { sameProfile, STOCK_XPLANE } from '../../core/sim/profile.ts';
import type { HeadingBugTarget, LinkCapabilities, ProfiledLink } from '../../core/sim/types.ts';
import type { LinkOptions } from './base.ts';
import { LinkBase } from './base.ts';
import { xplaneName } from './xplane-packets.ts';
import { RadarPort } from './xplane-radar.ts';
import type { TargetField, TargetTable } from './xplane-traffic.ts';
import { COUNT_DATAREF, describeTable, othersOf, OWN_TRANSPONDER_DATAREF, TARGET_DATAREFS } from './xplane-traffic.ts';
import type { XPlaneKey } from './xplane-values.ts';
import { BANK_KEYS, isProfileKey, PROFILE_KEYS, profileDatarefs, XPLANE_KINEMATIC_VALUES, XPLANE_VALUES, XPlaneValues } from './xplane-values.ts';

export const XPLANE_WEB_PORT = 8086;

export interface XPlaneWebOptions extends LinkOptions {
  /** Where X-Plane's web server is. It only ever listens on its own computer, so this is 127.0.0.1 unless something relays it. */
  host?: string | null;
  port?: number | null;
  /** Wait this long between attempts while X-Plane is not there. */
  retryMs?: number;
  /** Silence for this long is looked into. */
  staleAfterMs?: number;
  /** No request may take longer than this. */
  requestTimeoutMs?: number;
  /** Data has to have flowed for this long before what came is written to the log. */
  describeAfterMs?: number;
  /** A dataref of the aircraft's profile that X-Plane did not have is asked for again after this long. */
  lookAgainMs?: number;
  /** A connection given up before X-Plane answered it is counted as still open for this long. */
  unansweredCountsForMs?: number;
  /** How often the other aircraft are passed on. */
  trafficEveryMs?: number;
  /** The port X-Plane takes requests for its radar data on (UDP, default 49000). Null: they are not asked for. */
  radarPort?: number | null;
}

/** No new connection is opened while this many earlier ones have still not closed. */
const MAX_UNFINISHED = 4;

/** The whole aircraft type as one dataref of bytes; over UDP it has to be asked for a character at a time. */
const TYPE_DATAREF = 'sim/aircraft/view/acf_ICAO';
/** The six bank limits of X-Plane's own autopilot as one array; over UDP they are asked for one by one. */
const BANKS_DATAREF = 'sim/cockpit2/autopilot/bank_angles_values';
/** What the aircraft's author calls it, as bytes. An aircraft profile can be chosen by words in it. */
const TITLE_DATAREF = 'sim/aircraft/view/acf_descrip';
/** The number of the request that subscribes to everything but what a profile names. */
const SUBSCRIBE_REQUEST = 1;
/** No more writes than this wait for X-Plane's answer; an older one is no longer waited for. */
const MAX_WRITES_WAITING = 64;
/** Changes every frame, also in a pause, which keeps the updates coming. Used for nothing else. */
const HEARTBEAT_DATAREF = 'sim/time/total_running_time_sec';
/** What is asked for of the other aircraft, on a subscription of its own. Without the first three there is nothing to show. */
const TRAFFIC_NEEDED = [TARGET_DATAREFS.lat, TARGET_DATAREFS.lon, TARGET_DATAREFS.ele] as const;
const TRAFFIC_DATAREFS: readonly string[] = [...Object.values(TARGET_DATAREFS), COUNT_DATAREF, OWN_TRANSPONDER_DATAREF];
/** What is asked for beside the plain numbers of xplane-values.ts. */
const APART_DATAREFS = [TYPE_DATAREF, TITLE_DATAREF, BANKS_DATAREF, HEARTBEAT_DATAREF] as const;
/** Without these there is no sample to make; if they cannot be found, no flight is loaded yet. */
const NEEDED: readonly XPlaneKey[] = ['lat', 'lon', 'elevationM', 'trueHeading', 'magHeading', 'groundSpeedMps'];

const ALL_VALUES: Readonly<Record<string, { name: string }>> = { ...XPLANE_VALUES, ...XPLANE_KINEMATIC_VALUES };
/**
 * Name to key, for every value that is a plain number and is read under the name X-Plane has for it.
 * The four type characters and the six bank limits are handled apart, and so are the heading bug and the
 * autopilot, which are read under the names of the aircraft's profile.
 */
const KEY_BY_NAME = new Map<string, XPlaneKey>(
  Object.entries(ALL_VALUES)
    .filter(([key, spec]) => !spec.name.includes('[') && !isProfileKey(key as XPlaneKey))
    .map(([key, spec]) => [spec.name, key as XPlaneKey]),
);

/** Every dataref a profile has the link ask for or write to. */
function profileNames(profile: XPlaneProfile): string[] {
  const names = [profile.bug.set, ...Object.values(profileDatarefs(profile.bug))];
  return [...new Set(names.filter((name): name is string => name !== null))];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class XPlaneWebLink extends LinkBase implements HeadingBugTarget, ProfiledLink {
  readonly kind = 'xplane';
  readonly label = 'X-PLANE WEB API';

  private readonly host: string;
  private readonly port: number;
  private readonly retryMs: number;
  private readonly staleAfterMs: number;
  private readonly requestTimeoutMs: number;
  private readonly describeAfterMs: number;
  private readonly lookAgainMs: number;
  private readonly unansweredCountsForMs: number;
  private readonly trafficEveryMs: number;
  /**
   * After this long without an update the link asks X-Plane whether it is still there, and if it is,
   * delivers the unchanged state again. Well inside the time after which the unit calls a sample old.
   */
  readonly quietAfterMs: number;

  private running = false;
  /** Counts attempts. Giving one up moves it on, so that whatever still belongs to it is dropped when it arrives late. */
  private generation = 0;
  private socket: WebSocket | null = null;
  /** Connections that were given up and have not closed yet: X-Plane has still to answer the closing handshake. */
  private readonly unfinished = new Set<WebSocket>();
  /** Every request of the present attempt hangs on this, and is cut off with it. */
  private abort: AbortController | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private openTimer: ReturnType<typeof setTimeout> | null = null;
  private quietTimer: ReturnType<typeof setInterval> | null = null;
  /** When X-Plane last sent an update; when it last sent one or answered a request; when the silence was last looked into. */
  private updateAt = 0;
  private aliveAt = 0;
  private lookedAt = 0;
  private readonly values = new XPlaneValues();
  /** The values each dataref of the connection feeds, by the dataref's id in this run of X-Plane. */
  private keysById = new Map<string, XPlaneKey[]>();
  /** The ids found for this connection, by name, and the API version they were found with. */
  private ids = new Map<string, string>();
  private apiInUse = '';
  /** The ids X-Plane has been asked to send the values of. */
  private readonly subscribed = new Set<string>();
  /**
   * The number each dataref last had, by id. X-Plane sends a value again only when it has changed, so
   * a profile that begins to read a dataref the connection already has takes its value from here.
   */
  private readonly lastById = new Map<string, number>();
  private typeId: string | null = null;
  private banksId: string | null = null;
  private titleId: string | null = null;
  private aircraftType: string | null = null;
  private aircraftTitle: string | null = null;
  /** How the heading bug of the aircraft is set and read, and the profile whose datarefs the connection is reading. */
  private profile: XPlaneProfile = STOCK_XPLANE;
  private wired: XPlaneProfile | null = null;
  /** Counts the times a profile was taken up, so that a slower look-up for an earlier one is dropped. */
  private profileTurn = 0;
  /** The last look for the profile's datarefs went unanswered: what is missing may be there all the same. */
  private profileUnanswered = false;
  /** The dataref the heading is written to, as its id; null if X-Plane does not have it. */
  private setId: string | null = null;
  /** The datarefs of the profile that X-Plane does not have, and what X-Plane last said against a write. */
  private profileNotFound: string[] = [];
  private writeFault: string | null = null;
  /** The numbers of requests: the last one given out, the writes not answered yet, and the subscriptions for a profile. */
  private lastRequest = SUBSCRIBE_REQUEST;
  private readonly writesWaiting = new Set<number>();
  private readonly profileRequests = new Set<number>();
  private writeLogged = false;
  private simulator: string | null = null;
  private lastSlow = '';
  private lastSlowAt = Number.NEGATIVE_INFINITY;
  private probing = false;
  /** For the log: the datarefs X-Plane did not have, when data started to flow, and whether all that was written down. */
  private notFound: string[] = [];
  private liveSince = 0;
  private described = false;
  /** The other aircraft: which dataref each id of theirs is, what each last was, the number of the request, when places last came, and when they were last passed on. */
  private trafficById = new Map<string, string>();
  private readonly trafficValues = new Map<string, number | readonly unknown[]>();
  private trafficRequest: number | null = null;
  private trafficPlacesAt = Number.NEGATIVE_INFINITY;
  private trafficSentAt = Number.NEGATIVE_INFINITY;
  /** Where X-Plane's radar data arrives. Null: it is not asked for. */
  private readonly radar: RadarPort | null;

  constructor(options: XPlaneWebOptions = {}) {
    super(options);
    this.host = options.host?.trim() || '127.0.0.1';
    this.port = options.port ?? XPLANE_WEB_PORT;
    this.retryMs = options.retryMs ?? 2000;
    this.staleAfterMs = options.staleAfterMs ?? 3000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 2000;
    this.describeAfterMs = options.describeAfterMs ?? 5000;
    this.lookAgainMs = options.lookAgainMs ?? 5000;
    this.unansweredCountsForMs = options.unansweredCountsForMs ?? 30_000;
    this.trafficEveryMs = options.trafficEveryMs ?? 1000;
    this.quietAfterMs = Math.max(10, Math.min(1000, this.staleAfterMs / 3));
    this.radar =
      options.radarPort === null
        ? null
        : new RadarPort({
            host: this.host,
            log: (line) => this.log(line),
            onRain: (points) => this.emitRain(points),
            ...(options.radarPort === undefined ? {} : { port: options.radarPort }),
          });
  }

  private get origin(): string {
    return `${this.host}:${this.port}`;
  }

  /**
   * The heading bug can be set in fractions or whole degrees, as the profile says. Not at all once the
   * link has looked and X-Plane has no dataref of the name that the profile writes to.
   */
  get capabilities(): LinkCapabilities {
    // Not while another profile's datarefs are still being looked up either: until they are found, what the link
    // writes to and reads from is the profile before, and nothing is to be written or shown under the new one's name.
    const cannot = this.wired !== null && (this.taking || this.setId === null);
    return { ownshipRateHz: 10, headingBug: cannot ? 'none' : this.profile.bug.steps, headingBugShown: this.profile.bug.read !== null, traffic: true, rain: this.radar !== null };
  }

  /** True while a profile has been given on an open connection and its datarefs are not yet the ones in use. */
  private get taking(): boolean {
    return this.wired !== null && !sameProfile(this.wired, this.profile);
  }

  // ----------------------------------------------------------- the heading bug

  /**
   * Set the heading bug: one dataref, written over the connection that is open. A command is dropped
   * while X-Plane is not there, and is never kept for when it is back.
   */
  setHeadingBug(magneticDegrees: number): void {
    const socket = this.socket;
    const id = this.setId;
    if (socket === null || socket.readyState !== WebSocket.OPEN || id === null || this.taking || this.status.state !== 'live' || !Number.isFinite(magneticDegrees)) return;
    // Hundredths of a degree are finer than any heading bug; more digits would only make the message longer.
    const value = Math.round(wrap360(magneticDegrees) * 100) / 100;
    const request = this.nextRequest();
    this.writesWaiting.add(request);
    if (this.writesWaiting.size > MAX_WRITES_WAITING) this.writesWaiting.delete(this.writesWaiting.values().next().value ?? request);
    socket.send(JSON.stringify({ req_id: request, type: 'dataref_set_values', params: { datarefs: [{ id: Number(id), value: value === 360 ? 0 : value }] } }));
    if (!this.writeLogged) {
      // For the first session with a real simulator: what was written, as it was written.
      this.writeLogged = true;
      this.log(`the heading bug is set by writing ${this.profile.bug.set}; the first value written is ${value.toFixed(2)}`);
    }
  }

  /** Use the datarefs that this aircraft's profile names. A profile for another simulator is not for this link. */
  useProfile(profile: AircraftProfile): void {
    const next = profile.simulator === 'xplane' ? profile : STOCK_XPLANE;
    if (sameProfile(next, this.profile)) return;
    this.profile = next;
    this.writeFault = null;
    this.writeLogged = false;
    this.log(`using the aircraft profile "${next.name}"`);
    // On a connection that is open the datarefs are looked up and taken up at once. Otherwise the next connection has them.
    const socket = this.socket;
    if (socket !== null && socket.readyState === WebSocket.OPEN && this.wired !== null) void this.takeUpProfile(this.generation, socket);
  }

  /** Why the heading bug cannot be set or read as the profile says: X-Plane lacks a dataref, or refused a value. */
  get bugFault(): string | null {
    if (this.wired === null || !sameProfile(this.wired, this.profile)) return null;
    const missing = this.profileNotFound[0];
    if (missing !== undefined) return this.profileUnanswered ? `X-Plane has not said whether it has a dataref named ${missing}` : `X-Plane has no dataref named ${missing}`;
    return this.writeFault;
  }

  /** A number for a request that no other request of this connection has. */
  private nextRequest(): number {
    this.lastRequest = this.lastRequest >= 2_000_000_000 ? SUBSCRIBE_REQUEST + 1 : this.lastRequest + 1;
    return this.lastRequest;
  }

  async connect(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.described = false;
    this.report('connecting', `looking for X-Plane at ${this.origin}`, { simulator: null, address: this.origin });
    void this.attempt(++this.generation);
  }

  async disconnect(): Promise<void> {
    this.running = false;
    this.generation += 1;
    this.dropConnection();
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.report('disconnected', '', { simulator: null, address: null });
  }

  // -------------------------------------------------------------- connecting

  private async attempt(generation: number): Promise<void> {
    const current = (): boolean => this.running && generation === this.generation;
    if (this.unfinished.size >= MAX_UNFINISHED) {
      // Each of them is a connection open on both computers. Not one more until some have gone.
      this.retry(generation, 'X-Plane is not closing earlier connections; waiting for it');
      return;
    }
    this.abort = new AbortController();
    try {
      const version = await this.apiVersion();
      if (!current()) return;
      // The profile as it is now: if another is given while the look-up is under way, it is taken up once the connection is open.
      const profile = this.profile;
      const ids = await this.lookUp(version, current, profile);
      if (!current()) return;
      if (ids === null) {
        this.retry(generation, 'X-Plane is running, but no flight is loaded yet');
        return;
      }
      this.open(version, ids, generation, profile);
    } catch (error) {
      if (!current()) return;
      const reason = error instanceof Error ? error.message : String(error);
      this.retry(generation, /refused|ECONNREFUSED|fetch failed|timed out|aborted/i.test(reason) ? `X-Plane is not answering at ${this.origin}` : reason);
    }
  }

  /** Give the present attempt up, say why, and make another after a while. */
  private retry(generation: number, detail: string): void {
    if (!this.running || generation !== this.generation) return;
    // The attempt's number moves on at once: nothing that still belongs to it may act when it arrives.
    const next = ++this.generation;
    this.dropConnection();
    this.report('connecting', detail);
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.running && next === this.generation) void this.attempt(next);
    }, this.retryMs);
  }

  private async getJson(path: string): Promise<{ status: number; body: unknown }> {
    const timeLimit = AbortSignal.timeout(this.requestTimeoutMs);
    const response = await fetch(`http://${this.origin}${path}`, {
      headers: { Accept: 'application/json' },
      signal: this.abort === null ? timeLimit : AbortSignal.any([timeLimit, this.abort.signal]),
      redirect: 'error',
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      // Not JSON: the status alone has to do.
    }
    return { status: response.status, body };
  }

  /** Which API version to use: the newest of those X-Plane lists that this link knows. */
  private async apiVersion(): Promise<string> {
    const { status, body } = await this.getJson('/api/capabilities');
    // X-Plane before 12.1.4 has the API but not this page.
    if (status === 404) return 'v1';
    if (status === 403) throw new Error('X-Plane refuses: incoming traffic is disabled in its Network settings');
    if (status !== 200 || !isRecord(body)) throw new Error(`X-Plane answered ${status} at ${this.origin}`);
    const xplane = body['x-plane'];
    if (isRecord(xplane) && typeof xplane['version'] === 'string') this.simulator = `X-Plane ${xplane['version'].slice(0, 20)}`;
    const api = body['api'];
    const versions = isRecord(api) && Array.isArray(api['versions']) ? api['versions'].filter((v): v is string => typeof v === 'string') : [];
    for (const wanted of ['v3', 'v2', 'v1']) if (versions.includes(wanted)) return wanted;
    return 'v2';
  }

  /** The request that turns names into ids. */
  private lookUpPath(version: string, wanted: readonly string[]): string {
    return `/api/${version}/datarefs?${wanted.map((name) => `filter%5Bname%5D=${encodeURIComponent(name)}`).join('&')}&fields=id,name,value_type`;
  }

  /** Note the ids in an answer to a look-up. */
  private takeIds(body: unknown, ids: Map<string, string>): void {
    const list = isRecord(body) && Array.isArray(body['data']) ? body['data'] : [];
    for (const entry of list) {
      if (isRecord(entry) && typeof entry['name'] === 'string' && (typeof entry['id'] === 'number' || typeof entry['id'] === 'string')) {
        ids.set(entry['name'], String(entry['id']));
      }
    }
  }

  /** Turn names into this session's ids. Null if X-Plane does not have the datarefs a sample needs (no flight loaded). */
  private async lookUp(version: string, current: () => boolean, profile: XPlaneProfile): Promise<Map<string, string> | null> {
    const names = [...new Set([...KEY_BY_NAME.keys(), ...profileNames(profile), ...APART_DATAREFS])];
    const ids = new Map<string, string>();
    // All at once first. If X-Plane will not have that (one unknown name spoils it), one name at a time.
    const all = await this.getJson(this.lookUpPath(version, names));
    if (all.status === 200) this.takeIds(all.body, ids);
    // One at a time as well when a dataref of the profile is missing: it is then known for certain that X-Plane does not have it.
    if (NEEDED.some((key) => !ids.has(ALL_VALUES[key]?.name ?? '')) || profileNames(profile).some((name) => !ids.has(name))) {
      for (const name of names) {
        if (ids.has(name)) continue;
        if (!current()) return null; // given up meanwhile: ask nothing more
        const one = await this.getJson(this.lookUpPath(version, [name]));
        if (one.status === 200) this.takeIds(one.body, ids);
      }
    }
    return NEEDED.every((key) => ids.has(ALL_VALUES[key]?.name ?? '')) ? ids : null;
  }

  /**
   * Read the heading bug and the autopilot from the datarefs of a profile, and write the heading
   * where it says. Returns the ids that the connection has not been asked to send yet.
   */
  private wire(profile: XPlaneProfile): string[] {
    for (const [id, keys] of [...this.keysById]) {
      const kept = keys.filter((key) => !isProfileKey(key));
      if (kept.length === 0) this.keysById.delete(id);
      else this.keysById.set(id, kept);
    }
    this.values.forget(PROFILE_KEYS);
    const wanted = profileDatarefs(profile.bug);
    const fresh: string[] = [];
    for (const key of PROFILE_KEYS) {
      const name = wanted[key];
      const id = name === null ? undefined : this.ids.get(name);
      if (id === undefined) continue;
      this.keysById.set(id, [...(this.keysById.get(id) ?? []), key]);
      if (!this.subscribed.has(id) && !fresh.includes(id)) fresh.push(id);
      // A dataref that is being sent already will not be sent again until it changes: what it last was still holds.
      const last = this.lastById.get(id);
      if (last !== undefined) this.values.set(key, last, performance.now());
    }
    this.setId = this.ids.get(profile.bug.set) ?? null;
    this.profileNotFound = profileNames(profile).filter((name) => !this.ids.has(name));
    this.writeFault = null;
    this.wired = profile;
    if (this.profileNotFound.length > 0) this.log(`the aircraft profile "${profile.name}" names what X-Plane does not have: ${this.profileNotFound.join(', ')}`);
    return fresh;
  }

  /**
   * Another profile, on a connection that is open: its datarefs are looked up, and X-Plane is asked to
   * send those it has not been sending. What the profile before read stays subscribed and is no longer
   * listened to: nothing is taken down, so nothing can be lost by it.
   */
  private async takeUpProfile(generation: number, socket: WebSocket): Promise<void> {
    const turn = ++this.profileTurn;
    const profile = this.profile;
    const current = (): boolean => this.mine(generation, socket) && turn === this.profileTurn;
    let unanswered = false;
    try {
      for (const name of profileNames(profile)) {
        if (this.ids.has(name)) continue;
        const one = await this.getJson(this.lookUpPath(this.apiInUse, [name]));
        if (!current()) return;
        if (one.status === 200) this.takeIds(one.body, this.ids);
      }
    } catch {
      // X-Plane did not answer. What was not found is asked for again a little later.
      if (!current()) return;
      unanswered = true;
    }
    const fresh = this.wire(profile);
    this.profileUnanswered = unanswered;
    this.lookAgainLater(generation, socket);
    if (fresh.length > 0 && socket.readyState === WebSocket.OPEN) {
      const request = this.nextRequest();
      this.profileRequests.add(request);
      socket.send(JSON.stringify({ req_id: request, type: 'dataref_subscribe_values', params: { datarefs: fresh.map((id) => ({ id: Number(id) })) } }));
      for (const id of fresh) this.subscribed.add(id);
    }
    // What the unit holds of the bug and the autopilot was read from the datarefs before: it is told at once that this is gone.
    if (this.status.state === 'live') this.deliver(performance.now(), true);
  }

  /**
   * A dataref of the profile that X-Plane did not have is asked for again after a while, for as long
   * as the connection and the profile last: an aircraft's own datarefs are made by its plugin, which
   * may get to it a moment after the aircraft is there, and X-Plane may have been too busy to answer.
   */
  private lookAgainLater(generation: number, socket: WebSocket): void {
    if (this.profileNotFound.length === 0) return;
    const turn = this.profileTurn;
    const timer = setTimeout(() => {
      if (this.mine(generation, socket) && turn === this.profileTurn && this.profileNotFound.length > 0 && socket.readyState === WebSocket.OPEN) void this.takeUpProfile(generation, socket);
    }, this.lookAgainMs);
    timer.unref?.();
  }

  // ---------------------------------------------------------- the other aircraft

  /** Look up the datarefs of the other aircraft and ask X-Plane to send them. What it does not have is done without. */
  private async takeUpTraffic(generation: number, socket: WebSocket): Promise<void> {
    const ids = new Map<string, string>();
    try {
      const all = await this.getJson(this.lookUpPath(this.apiInUse, TRAFFIC_DATAREFS));
      if (all.status === 200) this.takeIds(all.body, ids);
      // One name that an older X-Plane does not know may have spoilt the request.
      if (all.status !== 200) {
        for (const name of TRAFFIC_DATAREFS) {
          if (!this.mine(generation, socket)) return;
          const one = await this.getJson(this.lookUpPath(this.apiInUse, [name]));
          if (one.status === 200) this.takeIds(one.body, ids);
        }
      }
    } catch {
      // X-Plane was too busy to answer. The rest of the connection is not held up by it: this is asked again.
      if (!this.mine(generation, socket)) return;
      const timer = setTimeout(() => {
        if (this.mine(generation, socket)) void this.takeUpTraffic(generation, socket);
      }, this.lookAgainMs);
      timer.unref?.();
      return;
    }
    if (!this.mine(generation, socket) || socket.readyState !== WebSocket.OPEN) return;
    const missing = TRAFFIC_NEEDED.filter((name) => !ids.has(name));
    if (missing.length > 0) {
      this.log(`X-Plane does not say where other aircraft are: it has no ${missing.join(', ')}`);
      return;
    }
    this.trafficById = new Map([...ids].map(([name, id]) => [id, name]));
    this.trafficRequest = this.nextRequest();
    socket.send(JSON.stringify({ req_id: this.trafficRequest, type: 'dataref_subscribe_values', params: { datarefs: [...ids.values()].map((id) => ({ id: Number(id) })) } }));
  }

  /** X-Plane's table of other aircraft, as it was last sent. */
  private get trafficTable(): TargetTable {
    const plain = (name: string): number | null => {
      const value = this.trafficValues.get(name);
      return typeof value === 'number' ? value : null;
    };
    return {
      count: plain(COUNT_DATAREF),
      ownTransponder: plain(OWN_TRANSPONDER_DATAREF),
      value: (field: TargetField, slot: number) => {
        const values = this.trafficValues.get(TARGET_DATAREFS[field]);
        const value = typeof values === 'object' ? values[slot] : undefined;
        return typeof value === 'number' && Number.isFinite(value) ? value : null;
      },
    };
  }

  /**
   * Pass the other aircraft on, about once a second, and with an update that has places in it: they are then where they are at
   * this moment. While nobody moves, or in a pause, none comes; after twice that time they are said to be where they were.
   */
  private sendTraffic(now: number): void {
    const after = this.trafficPlacesAt === now ? this.trafficEveryMs : 2 * this.trafficEveryMs;
    if (now - this.trafficSentAt < after || TRAFFIC_NEEDED.some((name) => !this.trafficValues.has(name))) return;
    this.trafficSentAt = now;
    this.emitTraffic(othersOf(this.trafficTable));
  }

  private open(version: string, ids: Map<string, string>, generation: number, profile: XPlaneProfile): void {
    this.keysById = new Map();
    for (const [name, id] of ids) {
      const key = KEY_BY_NAME.get(name);
      if (key) this.keysById.set(id, [key]);
    }
    this.ids = ids;
    this.typeId = ids.get(TYPE_DATAREF) ?? null;
    this.banksId = ids.get(BANKS_DATAREF) ?? null;
    this.titleId = ids.get(TITLE_DATAREF) ?? null;
    this.values.clear();
    this.aircraftType = null;
    this.aircraftTitle = null;
    this.apiInUse = version;
    this.subscribed.clear();
    this.lastById.clear();
    this.writesWaiting.clear();
    this.profileRequests.clear();
    this.trafficById = new Map();
    this.trafficValues.clear();
    this.trafficRequest = null;
    this.trafficPlacesAt = Number.NEGATIVE_INFINITY;
    this.trafficSentAt = Number.NEGATIVE_INFINITY;
    this.lastRequest = SUBSCRIBE_REQUEST;
    this.writeLogged = false;
    this.wire(profile);
    this.notFound = [...KEY_BY_NAME.keys(), ...profileNames(profile), ...APART_DATAREFS].filter((name, index, all) => !ids.has(name) && all.indexOf(name) === index);

    let socket: WebSocket;
    try {
      socket = new WebSocket(`ws://${this.origin}/api/${version}`);
    } catch (error) {
      this.retry(generation, `the connection to X-Plane could not be opened (${error instanceof Error ? error.message : String(error)})`);
      return;
    }
    this.socket = socket;
    const mine = (): boolean => this.mine(generation, socket);

    // A server that takes the connection and then says nothing is not waited for without end.
    this.openTimer = setTimeout(() => {
      this.openTimer = null;
      if (mine() && socket.readyState !== WebSocket.OPEN) this.retry(generation, `X-Plane is not answering at ${this.origin}`);
    }, this.requestTimeoutMs * 2);

    socket.addEventListener('open', () => {
      if (!mine()) return;
      if (this.openTimer !== null) clearTimeout(this.openTimer);
      this.openTimer = null;
      // Which values the link wants to be told about. Each id once, whatever number of names led to it.
      const wanted = [...new Set(ids.values())];
      socket.send(JSON.stringify({ req_id: SUBSCRIBE_REQUEST, type: 'dataref_subscribe_values', params: { datarefs: wanted.map((id) => ({ id: Number(id) })) } }));
      for (const id of wanted) this.subscribed.add(id);
      void this.takeUpTraffic(generation, socket);
      // A profile that was given while the ids were being looked up is taken up now.
      if (!sameProfile(profile, this.profile)) void this.takeUpProfile(generation, socket);
      else this.lookAgainLater(generation, socket);
      const now = performance.now();
      this.updateAt = now;
      this.aliveAt = now;
      this.lookedAt = now;
      this.quietTimer = setInterval(() => this.watch(generation, socket), Math.max(5, this.quietAfterMs / 4));
    });
    socket.addEventListener('message', (event) => {
      if (!mine() || typeof event.data !== 'string' || event.data.length > 1_000_000) return;
      this.receive(event.data, generation);
    });
    const gone = (): void => {
      if (!mine()) return;
      this.retry(generation, this.status.state === 'live' ? 'X-Plane closed the connection' : `X-Plane is not answering at ${this.origin}`);
    };
    socket.addEventListener('close', gone);
    socket.addEventListener('error', gone);
  }

  /** Whether this connection of this attempt is still the one in use. */
  private mine(generation: number, socket: WebSocket): boolean {
    return this.running && generation === this.generation && this.socket === socket;
  }

  private dropConnection(): void {
    // Requests still on their way are cut off; their answers would be about a connection that is gone.
    this.abort?.abort();
    this.abort = null;
    if (this.openTimer !== null) clearTimeout(this.openTimer);
    this.openTimer = null;
    if (this.quietTimer !== null) clearInterval(this.quietTimer);
    this.quietTimer = null;
    this.radar?.stop();
    const socket = this.socket;
    this.socket = null;
    // What was found and asked for belonged to that connection.
    this.wired = null;
    this.setId = null;
    this.profileTurn += 1;
    if (socket === null || socket.readyState === WebSocket.CLOSED) return;
    this.unfinished.add(socket);
    if (socket.readyState === WebSocket.CONNECTING) {
      // Given up before X-Plane answered. This program is told "closed" at once, but the connection
      // stays until X-Plane lets go of its end, and nothing says when that is. So it counts for a while.
      const timer = setTimeout(() => this.unfinished.delete(socket), this.unansweredCountsForMs);
      timer.unref?.();
    } else {
      // Closing is a handshake: the connection is gone only when X-Plane has answered. Until then it counts.
      socket.addEventListener('close', () => this.unfinished.delete(socket));
    }
    try {
      socket.close();
    } catch {
      this.unfinished.delete(socket); // it was not open after all
    }
  }

  // ---------------------------------------------------------------- receiving

  private receive(text: string, generation: number): void {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    if (message['type'] === 'result') {
      const request = message['req_id'];
      const refused = message['success'] === false;
      const words = (key: string): string | null => (typeof message[key] === 'string' ? message[key].slice(0, 80) : null);
      const why = words('error_message') ?? words('error_code') ?? 'no reason given';
      if (typeof request === 'number' && this.writesWaiting.delete(request)) {
        // The answer to a write of the heading bug. A refusal is kept for the steering panel, and written down when it is new.
        const fault = refused ? `X-Plane refused the heading bug: ${why}` : null;
        if (fault !== null && fault !== this.writeFault) this.log(`${fault} (writing ${this.profile.bug.set})`);
        this.writeFault = fault;
      } else if (typeof request === 'number' && this.profileRequests.delete(request)) {
        // The datarefs of a profile, asked for on an open connection. Without them the bug is not read back; the rest goes on.
        if (refused) {
          this.writeFault = `X-Plane will not send what the profile reads: ${why}`;
          this.log(this.writeFault);
        }
      } else if (request === this.trafficRequest) {
        if (refused) this.log(`X-Plane will not send the other aircraft: ${why}`);
      } else if (refused) {
        this.retry(generation, `X-Plane refused the subscription: ${why}`);
      }
      return;
    }
    if (message['type'] !== 'dataref_update_values' || !isRecord(message['data'])) return;

    const now = performance.now();
    this.updateAt = now;
    this.aliveAt = now;
    for (const [id, value] of Object.entries(message['data'])) {
      const keys = this.keysById.get(id);
      const ofOthers = this.trafficById.get(id);
      if (ofOthers !== undefined && (typeof value === 'number' || Array.isArray(value))) {
        this.trafficValues.set(ofOthers, value);
        if ((TRAFFIC_NEEDED as readonly string[]).includes(ofOthers)) this.trafficPlacesAt = now;
      }
      if (typeof value === 'number') this.lastById.set(id, value);
      if (keys !== undefined && typeof value === 'number') for (const key of keys) this.values.set(key, value, now);
      else if (id === this.banksId && Array.isArray(value)) {
        BANK_KEYS.forEach((key, i) => {
          if (typeof value[i] === 'number') this.values.set(key, value[i], now);
        });
      }
      else if (id === this.typeId && typeof value === 'string') this.aircraftType = decodeType(value);
      else if (id === this.titleId && typeof value === 'string') this.aircraftTitle = decodeTitle(value);
    }
    this.deliver(now);
  }

  /** Pass on the aircraft as it is now. `always`: the slow state too, whether or not it has changed. */
  private deliver(now: number, always: boolean = false): void {
    const kinematics = this.values.kinematics();
    if (kinematics === null) return;
    const sample = this.values.ownship(kinematics, now, new Date());
    if (sample === null) return;
    const wasLive = this.status.state === 'live';
    if (!wasLive) {
      this.liveSince = now;
      this.report('live', '', { simulator: this.simulator ?? xplaneName(this.values.get('version') ?? 0) });
      // A listener may have switched the link off on hearing it.
      if (this.running) this.radar?.start();
    } else if (!this.described && now - this.liveSince >= this.describeAfterMs) {
      this.describe();
    }

    // What X-Plane says of the heading bug and the aircraft goes out before the sample that came with it: the unit
    // steers by the sample, and is to know where the bug stands (the pilot may just have turned it) before it does.
    const slow = this.values.slow((this.wired ?? this.profile).bug);
    // While another profile's datarefs are being looked up, what is read is still the profile before: not shown as this one's.
    if (this.taking) slow.autopilot = { ...slow.autopilot, engaged: null, headingMode: null, headingBugMag: null };
    slow.aircraft.type = this.aircraftType ?? slow.aircraft.type;
    slow.aircraft.title = this.aircraftTitle;
    const text = JSON.stringify(slow);
    if (always || !wasLive || text !== this.lastSlow || now - this.lastSlowAt >= 1000) {
      this.lastSlow = text;
      this.lastSlowAt = now;
      this.emitSlow(slow);
    }
    this.emitOwnship(sample);
    this.sendTraffic(now);
  }

  /** What X-Plane gave, as it came: once, for whoever reads the log after a first session with a real simulator. */
  private describe(): void {
    this.described = true;
    this.log(`Web API ${this.apiInUse}, ${this.subscribed.size} datarefs subscribed${this.notFound.length > 0 ? `; X-Plane has none named ${this.notFound.join(', ')}` : ''}`);
    this.log(`dataref values as they came: ${this.values.describe()}${this.aircraftType === null ? '' : ` type=${this.aircraftType}`}${this.aircraftTitle === null ? '' : ` title=${JSON.stringify(this.aircraftTitle)}`}`);
    this.log(`other aircraft: ${this.trafficById.size === 0 ? 'X-Plane has not said that it will send them' : describeTable(this.trafficTable)}`);
  }

  // ------------------------------------------------------------------ silence

  /** Called a few times a second while a connection is open: is it time to look into a silence? */
  private watch(generation: number, socket: WebSocket): void {
    if (!this.mine(generation, socket)) return;
    const now = performance.now();
    if (now - Math.max(this.updateAt, this.lookedAt) < this.quietAfterMs) return;
    this.lookedAt = now;
    void this.checkSilence(generation, socket);
  }

  /**
   * No update for a while on a connection that is still open. If X-Plane still
   * answers a request, nothing has changed there (a pause): what was last sent
   * is still true, and is delivered again so that it stays current. If it has
   * neither sent nor answered for too long, the simulator is gone.
   *
   * The answer may arrive after the connection it asked about has been given
   * up. It then means nothing and is dropped: a link is never brought back to
   * life by an answer to a question about a connection that no longer exists.
   */
  private async checkSilence(generation: number, socket: WebSocket): Promise<void> {
    if (this.probing) return;
    this.probing = true;
    try {
      const { status } = await this.getJson('/api/capabilities');
      if (!this.mine(generation, socket)) return;
      if (status !== 200 && status !== 404) throw new Error(`X-Plane answered ${status}`);
      const now = performance.now();
      this.aliveAt = now;
      this.deliver(now);
    } catch {
      if (!this.mine(generation, socket)) return;
      const quietFor = performance.now() - this.aliveAt;
      if (quietFor >= this.staleAfterMs) this.retry(generation, `no data from X-Plane for ${Math.round(quietFor / 1000)} s`);
    } finally {
      this.probing = false;
    }
  }
}

/**
 * The aircraft's name from the bytes X-Plane sends as base64: what can be shown, up to the first
 * zero. Text from the simulator: it is cut short, and it is put on a page as text only.
 */
function decodeTitle(base64: string): string | null {
  if (base64.length > 600) return null;
  const bytes = Buffer.from(base64, 'base64');
  const end = bytes.indexOf(0);
  const title = bytes
    .toString('latin1', 0, end < 0 ? bytes.length : end)
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .trim()
    .slice(0, 120);
  return title === '' ? null : title;
}

/** The aircraft type from the bytes X-Plane sends as base64: letters and digits up to the first zero. */
function decodeType(base64: string): string | null {
  if (base64.length > 200) return null;
  let type = '';
  for (const byte of Buffer.from(base64, 'base64').subarray(0, 8)) {
    const char = String.fromCharCode(byte);
    if (!/^[A-Za-z0-9]$/.test(char)) break;
    type += char.toUpperCase();
  }
  return type === '' ? null : type;
}
