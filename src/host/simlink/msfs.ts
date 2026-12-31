/**
 * Microsoft Flight Simulator 2024 (and 2020) through SimConnect, using the
 * `node-simconnect` package, which speaks SimConnect's own wire protocol and
 * so needs none of Microsoft's files and runs on any system.
 *
 * The package is an optional extra. It is loaded when this link is first
 * connected; if it is not installed the link says so and everything else in
 * the program works as before. (It is LGPL: it is used as it comes, never
 * modified, and can be swapped for another build of itself.)
 *
 * How it works:
 *
 *   - The package is never given the network, and never looks for the
 *     simulator itself. msfs-wire.ts makes the connection: on the simulator's
 *     own computer through MSFS's pipe, or the port MSFS has written to the
 *     registry (Windows only); on another computer at the address and port
 *     the user put into SimConnect.xml there. It checks everything that
 *     crosses, lets through only the calls this link makes, and gives the
 *     package a connection to this computer instead. The reasons are at the
 *     top of that file: left to itself, the package stops the whole program
 *     when what answers is not SimConnect.
 *   - Four data definitions are registered and requested for the user's
 *     aircraft: one read every frame and thinned out here to 20 a second, one
 *     every second for radios and identity, one every second for the date
 *     and time, and one every second for the heading bug and the autopilot.
 *     The last one holds the variables that the aircraft's profile names
 *     (MSFS's own by default), and is made anew, under another number, when
 *     another profile applies.
 *   - Once a second MSFS is asked for every aircraft and helicopter within 80 km:
 *     where it is, how high, whether it stands on the ground. One packet comes
 *     for each, the user's own among them, which says so of itself. Other
 *     people in a multiplayer flight are not given in a way that can be used
 *     (Asobo says so), and some of them carry the user's own position: one
 *     that is where the user is is left out. MSFS gives no rain but what
 *     falls on the user's own aircraft, so this link tells of none.
 *   - MSFS answers a variable it does not know with an exception and leaves
 *     that variable out of the data it sends. Each request made is remembered,
 *     so that the exception says exactly which variable to stop expecting;
 *     the rest of the data stays lined up. The date and time are kept in a
 *     definition of their own for the same reason.
 *   - MSFS closing, the connection dropping, or three seconds without data
 *     means the simulator is gone: the link says so and tries again.
 *
 * What it writes: the heading bug, and only when the unit tells it to (the
 * pilot has the unit steer, or tries the bug from the steering panel). How is
 * the aircraft profile's to say: an event with the heading as its value
 * (`HEADING_BUG_SET` by default), or a variable written directly. The
 * description of the package's interface below has the three calls this
 * takes and no other that changes anything in the simulator, and msfs-wire.ts
 * lets a write through only if it is one of them, for an event or a variable
 * that the profile in use names, with a value that can be a heading. So the
 * link switches no autopilot on and selects no mode: it cannot.
 *
 * Nothing here has met a real MSFS yet. The real package
 * has been met (version 4.2.1, test/msfs-package.test.ts), with a stand-in for
 * the simulator's end of the connection. For the first meeting with MSFS the
 * link writes to the log, once for each time it is connected, how the
 * simulator was reached and the values of each of its three requests as MSFS
 * sent them, before anything is made of them.
 */

import { wrap360 } from '../../core/geo/course.ts';
import { distanceNm } from '../../core/geo/position.ts';
import type { AircraftProfile, MsfsProfile, MsfsVariable } from '../../core/sim/profile.ts';
import { sameProfile, STOCK_MSFS } from '../../core/sim/profile.ts';
import type { HeadingBugTarget, LinkCapabilities, OtherAircraft, OwnshipSample, ProfiledLink, SlowState } from '../../core/sim/types.ts';
import { bankLimit, MOST_OTHER_AIRCRAFT } from '../../core/sim/types.ts';
import type { LinkOptions } from './base.ts';
import { LinkBase } from './base.ts';
import { aircraftType, transponderCode } from './msfs-values.ts';
import type { OpenWire, Wire, WireEnd, WireWrites } from './msfs-wire.ts';
import { openWire, WireUnreachable } from './msfs-wire.ts';

// ------------------------------------------ what is used of node-simconnect

/** The part of node-simconnect's reply buffer this link reads from. */
export interface SimConnectBuffer {
  readFloat64(): number;
  readString32(): string;
  readString256(): string;
}

/** The part of node-simconnect's buffer for values that are sent: this link sends one number at a time. */
export interface SimConnectRawBuffer {
  writeFloat64(value: number): void;
}

/**
 * The part of a node-simconnect connection this link uses. The last four calls change something in
 * the simulator, and the link makes them for one thing: the heading bug.
 */
export interface SimConnectHandle {
  on(event: 'simObjectData', listener: (data: { requestID: number; defineID: number; data: SimConnectBuffer }) => void): unknown;
  on(event: 'simObjectDataByType', listener: (data: NearObject) => void): unknown;
  on(event: 'event', listener: (event: { clientEventId: number; data: number }) => void): unknown;
  on(event: 'exception', listener: (exception: { exception: number; sendId: number; index: number; exceptionName?: string }) => void): unknown;
  on(event: 'quit' | 'close', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  /** Returns the number of the request, which an exception about it will carry. */
  addToDataDefinition(definitionId: number, name: string, units: string | null, type?: number, epsilon?: number, datumId?: number): number;
  requestDataOnSimObject(requestId: number, definitionId: number, objectId: number, period: number, flags?: number, origin?: number, interval?: number, limit?: number): number;
  /** Ask once for the data of every object of a kind within a distance of the user's aircraft. */
  requestDataOnSimObjectType(requestId: number, definitionId: number, radiusMeters: number, type: number): number;
  subscribeToSystemEvent(eventId: number, name: string): number;
  /** Give an event of the simulator, or of an aircraft, a number of the link's own to send it by. */
  mapClientEventToSimEvent(clientEventId: number, eventName: string): number;
  /** Send an event with one value. */
  transmitClientEvent(objectId: number, clientEventId: number, data: number, notificationGroupId: number, flags: number): number;
  /** Send an event with more than one value. */
  transmitClientEventEx(objectId: number, clientEventId: number, notificationGroupId: number, flags: number, data0?: number, data1?: number): number;
  /**
   * Write the values of a data definition. The link gives `{ buffer, arrayCount: 1, tagged: false }`, with one
   * number in a buffer made by the package's own `RawBuffer`; the package also takes other forms, which is why
   * the kind of the last value is left open here.
   */
  setDataOnSimObject(definitionId: number, objectId: number, data: object): number;
  close(): void;
}

/** The data of one of the objects near: which it is, and which of how many. */
export interface NearObject {
  requestID: number;
  objectID: number;
  defineID: number;
  /** Counted from 1. */
  entryNumber: number;
  outOf: number;
  data: SimConnectBuffer;
}

/** The part of the node-simconnect package this link uses. */
export interface SimConnectApi {
  open(
    appName: string,
    protocol: number,
    options?: { host: string; port: number },
  ): Promise<{
    recvOpen: { applicationName: string; applicationVersionMajor: number; applicationVersionMinor: number; applicationBuildMajor: number };
    handle: SimConnectHandle;
  }>;
  Protocol: { KittyHawk: number };
  SimConnectDataType: { FLOAT64: number; STRING32: number; STRING256: number };
  SimConnectPeriod: { NEVER: number; SECOND: number; VISUAL_FRAME: number };
  SimConnectConstants: { OBJECT_ID_USER: number };
  SimObjectType: { AIRCRAFT: number; HELICOPTER: number };
  RawBuffer: new (size: number) => SimConnectRawBuffer;
}

export const SIMCONNECT_PACKAGE = 'node-simconnect';

/** Load the package, if it is installed. */
async function loadPackage(): Promise<SimConnectApi> {
  // The name is in a variable so that the program builds and runs without the package.
  const name: string = SIMCONNECT_PACKAGE;
  const loaded = (await import(name)) as Record<string, unknown>;
  // A CommonJS package can arrive with its exports on `default`.
  const api = (typeof loaded['open'] === 'function' ? loaded : loaded['default']) as SimConnectApi | undefined;
  if (!api || typeof api.open !== 'function') throw new Error(`${SIMCONNECT_PACKAGE} is installed but is not the package this link expects`);
  return api;
}

// ------------------------------------------------------------ the variables

type DatumType = 'number' | 'string32' | 'string256';

interface Datum {
  key: string;
  /** The simulation variable. */
  name: string;
  /** The unit asked for; MSFS converts. Null for strings. */
  units: string | null;
  type: DatumType;
}

const number = (key: string, name: string, units: string): Datum => ({ key, name, units, type: 'number' });

/**
 * Read every frame. The names are in the MSFS 2024 SDK's variable lists
 * (checked 2026-12-25). Units are asked for by name: several of these are in
 * radians or feet a second unless told otherwise.
 */
const FAST: readonly Datum[] = [
  number('lat', 'PLANE LATITUDE', 'degrees'),
  number('lon', 'PLANE LONGITUDE', 'degrees'),
  number('altitude', 'PLANE ALTITUDE', 'feet'),
  number('height', 'PLANE ALT ABOVE GROUND', 'feet'),
  number('headingTrue', 'PLANE HEADING DEGREES TRUE', 'degrees'),
  number('headingMag', 'PLANE HEADING DEGREES MAGNETIC', 'degrees'),
  // Velocity over the ground, east and north. The track is worked out from these, not taken from
  // the GPS variables, which an aircraft's own avionics may have taken over.
  number('east', 'VELOCITY WORLD X', 'feet per second'),
  number('north', 'VELOCITY WORLD Z', 'feet per second'),
  number('groundSpeed', 'GROUND VELOCITY', 'knots'),
  number('tas', 'AIRSPEED TRUE', 'knots'),
  number('ias', 'AIRSPEED INDICATED', 'knots'),
  number('mach', 'AIRSPEED MACH', 'mach'),
  number('verticalSpeed', 'VERTICAL SPEED', 'feet per minute'),
  number('bank', 'PLANE BANK DEGREES', 'degrees'),
  number('pitch', 'PLANE PITCH DEGREES', 'degrees'),
  number('windFrom', 'AMBIENT WIND DIRECTION', 'degrees'),
  number('wind', 'AMBIENT WIND VELOCITY', 'knots'),
  number('onGround', 'SIM ON GROUND', 'bool'),
];

/** Read once a second. */
const SLOW: readonly Datum[] = [
  number('com1', 'COM ACTIVE FREQUENCY:1', 'MHz'),
  number('com2', 'COM ACTIVE FREQUENCY:2', 'MHz'),
  number('nav1', 'NAV ACTIVE FREQUENCY:1', 'MHz'),
  number('nav2', 'NAV ACTIVE FREQUENCY:2', 'MHz'),
  number('adf1', 'ADF ACTIVE FREQUENCY:1', 'KHz'),
  // In its own unit, four octal digits packed four bits to a digit, which is decoded below.
  number('transponder', 'TRANSPONDER CODE:1', 'Bco16'),
  // The limit of the simulator's own autopilot (radians unless told otherwise). Many aircraft bring an autopilot of their own.
  number('maxBank', 'AUTOPILOT MAX BANK', 'degrees'),
  { key: 'title', name: 'TITLE', units: null, type: 'string256' },
  { key: 'model', name: 'ATC MODEL', units: null, type: 'string32' },
];

/** Date and time, once a second. Environment variables, which SimConnect reads like any other. */
const TIME: readonly Datum[] = [
  number('zuluSeconds', 'ZULU TIME', 'seconds'),
  number('zuluDay', 'ZULU DAY OF MONTH', 'number'),
  number('zuluMonth', 'ZULU MONTH OF YEAR', 'number'),
  number('zuluYear', 'ZULU YEAR', 'number'),
  number('rate', 'SIMULATION RATE', 'number'),
];

/** Asked of every other aircraft near. */
const OTHERS: readonly Datum[] = [
  number('lat', 'PLANE LATITUDE', 'degrees'),
  number('lon', 'PLANE LONGITUDE', 'degrees'),
  number('altitude', 'PLANE ALTITUDE', 'feet'),
  number('onGround', 'SIM ON GROUND', 'bool'),
  number('isUser', 'IS USER SIM', 'bool'),
];

const DEFINITIONS = [
  { id: 1, datums: FAST, everyFrame: true },
  { id: 2, datums: SLOW, everyFrame: false },
  { id: 3, datums: TIME, everyFrame: false },
] as const;
const FAST_ID = 1;
const SLOW_ID = 2;
const TIME_ID = 3;
/** The definition of what is asked of the others, and the numbers of the two requests: helicopters first, so that the last aeroplane is the last of all. */
const OTHERS_ID = 4;
const HELICOPTERS_REQUEST = 4;
const AEROPLANES_REQUEST = 5;
const PAUSE_EVENT = 1;
/** How far away other aircraft are asked for: a little farther than a traffic computer hears. */
const OTHERS_WITHIN_M = 80_000;
/** An aircraft this near to the user's own, across and up, is the user's own under another number. */
const OWN_WITHIN_NM = 0.02;
const OWN_WITHIN_FT = 60;

/**
 * What an aircraft profile names is set up under numbers of its own, the next ones for each profile
 * that is taken up on a connection: the definition its variables are read from, the event the heading
 * is sent by, and the definition a heading is written through. Whatever still arrives under the
 * numbers of the profile before is then plainly not about the one in use.
 */
const FIRST_PROFILE_DEFINITION = 10;
const FIRST_BUG_EVENT = 10;
const FIRST_WRITE_DEFINITION = 1_000_000;

/** An event sent with these goes to the aircraft's own handling of it, ahead of every other program that listens. */
const GROUP_PRIORITY_HIGHEST = 1;
const EVENT_FLAG_GROUPID_IS_PRIORITY = 0x10;
/** `AP_HEADING_BUG_SET_EX1` takes the heading in this many parts of a circle. */
const EX1_PARTS = 16_384;

/** The variables an aircraft profile has the link read once a second: whether the autopilot flies, whether the bug steers, where the bug is. */
function profileDatums(profile: MsfsProfile): Datum[] {
  const datums: Datum[] = [];
  const add = (key: string, variable: MsfsVariable | null): void => {
    if (variable !== null) datums.push(number(key, variable.variable, variable.units));
  };
  add('apMaster', profile.bug.engaged);
  add('headingLock', profile.bug.headingMode);
  add('headingBug', profile.bug.read);
  return datums;
}

/** What a profile has the link send that changes something in the simulator: one event, or one variable. */
export function writesOf(profile: MsfsProfile): WireWrites {
  const set = profile.bug.set;
  return 'event' in set ? { events: [set.event], variables: [] } : { events: [], variables: [set.variable] };
}

/** What of a profile is set up on a connection. */
interface Wired {
  profile: MsfsProfile;
  /** The definition its variables are read from; null if it names none. */
  definition: number | null;
  /** The number its event is sent by, or the definition its variable is written through. One of the two. */
  event: number | null;
  write: number | null;
}

/** A slow state that has not changed goes out again once this long has gone by: a little under the second in which MSFS sends its parts. */
const SLOW_AGAIN_MS = 900;

/** In the menus MSFS reports the aircraft at latitude and longitude zero. Closer to that point than this is "no flight". */
const NO_FLIGHT_WITHIN_DEG = 0.01;

export interface MsfsLinkOptions extends LinkOptions {
  /** The simulator PC's address. Leave out when MSFS runs on this computer. */
  host?: string | null;
  /** The port given in SimConnect.xml on the simulator PC. */
  port?: number | null;
  /** How the package is found. Tests give a stand-in. */
  load?: () => Promise<SimConnectApi>;
  /** How the connection to the simulator is made (msfs-wire.ts). Tests that use a stand-in for the package give a stand-in for this too. */
  wire?: OpenWire;
  /** The system this program runs on (`process.platform`). Tests set it. */
  platform?: string;
  /** Ownship samples a second, at most. */
  rateHz?: number;
  /** The once-a-second data is taken at most this often, however fast a sender sends it. */
  slowEveryMs?: number;
  /** The other aircraft are asked for this often. */
  othersEveryMs?: number;
  /** After the aircraft has gone (the simulator back at its menus), the link is not live again for this long. */
  noFlightHoldMs?: number;
  staleAfterMs?: number;
  retryMs?: number;
  /** Reaching the simulator's computer is given up after this long. */
  connectTimeoutMs?: number;
  /**
   * Once the simulator's computer is reached, the answer to the opening is
   * waited for this long. The package gives up by itself after 5 seconds, so a
   * longer time here changes nothing; a shorter one is kept.
   */
  openTimeoutMs?: number;
}

export class MsfsLink extends LinkBase implements HeadingBugTarget, ProfiledLink {
  readonly kind = 'msfs';
  readonly label = 'MSFS SIMCONNECT';

  private readonly host: string | null;
  private readonly port: number | null;
  private readonly load: () => Promise<SimConnectApi>;
  private readonly openWire: OpenWire;
  private readonly platform: string;
  private readonly rateHz: number;
  private readonly slowEveryMs: number;
  private readonly othersEveryMs: number;
  private readonly noFlightHoldMs: number;
  private readonly staleAfterMs: number;
  private readonly retryMs: number;
  private readonly connectTimeoutMs: number;
  private readonly openTimeoutMs: number;

  private running = false;
  private withoutPackage = false;
  private generation = 0;
  /** Ends whatever the attempt under way is still waiting for: the connection being made, the answer to the opening. */
  private givingUp: AbortController | null = null;
  private handle: SimConnectHandle | null = null;
  /** The package, once loaded: what the open connection was made with. */
  private api: SimConnectApi | null = null;
  /** The link's own connection to the simulator, which the package's connection runs through. */
  private wire: Wire | null = null;
  /** How the heading bug of the aircraft is set and read, and what of that is set up on the open connection. */
  private profile: MsfsProfile = STOCK_MSFS;
  private wired: Wired | null = null;
  /**
   * What this connection has set up for each profile it has used, by what the profile says of the
   * bug. A profile that comes round again keeps its numbers, so that going back and forth between
   * profiles asks nothing new of MSFS however often it is done: the connection's own check follows a
   * few hundred definitions and no more (msfs-wire.ts), and each new set-up costs one or two.
   */
  private setUps = new Map<string, { definition: number | null; event: number | null; write: number | null; names: string[] }>();
  /** How many profiles have been set up on the open connection. */
  private profilesWired = 0;
  /** What the profile's variables last read. */
  private profileValues: Record<string, number | string> | null = null;
  /** Which event each request to map one was about, so that an exception can be traced to it. */
  private mapped = new Map<number, string>();
  /** Why the heading bug cannot be set in this aircraft as the profile says: MSFS does not know the event or the variable. */
  private bugRefused: string | null = null;
  /** The variables of the profile that MSFS does not know. */
  private profileUnknown: string[] = [];
  private writeLogged = false;
  /** The slow state as it last went out, and when: it goes out once a second, and at once when it has changed. */
  private slowSent = '';
  private slowSentAt = Number.NEGATIVE_INFINITY;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** For each definition, the variables MSFS has accepted, in the order they arrive. */
  private layout = new Map<number, Datum[]>();
  /** Which variable each request was about, so that an exception can be traced to it. */
  private requested = new Map<number, { definition: number; datum: Datum }>();
  private slowValues: Record<string, number | string> | null = null;
  /** What MSFS last said of the date and time, and when; and how long its clock had run on, in milliseconds, when a pause last began or ended. */
  private timeValues: { at: number; ranOnMs: number; values: Record<string, number | string> } | null = null;
  private paused = false;
  private lastSampleAt = Number.NEGATIVE_INFINITY;
  /** When the once-a-second data of each definition was last taken. */
  private lastSlowAt = new Map<number, number>();
  /** Until when frames with an aircraft in them do not make the link live: it has just lost one. */
  private noFlightUntil = Number.NEGATIVE_INFINITY;
  private exceptionsLogged = 0;
  /** The definitions whose values have been written to the log since the link was connected. */
  private described = new Set<number>();
  /** How the simulator was last reached, as written to the log. */
  private routeLogged: string | null = null;
  /** The last unusual reason for not reaching the simulator, as written to the log. */
  private unreachableLogged: string | null = null;
  /** The last line written about a connection that ended by itself. */
  private endLogged: string | null = null;
  /** The other aircraft: when they are asked for next, those that have come for the last question, whether that is still open, and the numbers of the last requests. */
  private othersTimer: ReturnType<typeof setInterval> | null = null;
  private others = new Map<number, OtherAircraft>();
  private othersOpen = false;
  private othersRequests: number[] = [];
  private othersRefused = false;
  private ownship: OwnshipSample | null = null;

  constructor(options: MsfsLinkOptions = {}) {
    super(options);
    this.host = options.host?.trim() || null;
    this.port = options.port ?? null;
    this.load = options.load ?? loadPackage;
    this.openWire = options.wire ?? openWire;
    this.platform = options.platform ?? process.platform;
    this.rateHz = options.rateHz ?? 20;
    this.slowEveryMs = options.slowEveryMs ?? 200;
    this.othersEveryMs = options.othersEveryMs ?? 1000;
    this.noFlightHoldMs = options.noFlightHoldMs ?? 1000;
    this.staleAfterMs = options.staleAfterMs ?? 3000;
    this.retryMs = options.retryMs ?? 3000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.openTimeoutMs = options.openTimeoutMs ?? 6000;
  }

  /**
   * The heading bug can be set in fractions or whole degrees, as the profile says. Not at all once
   * MSFS has said that it does not know the event or the variable that the profile writes to.
   */
  get capabilities(): LinkCapabilities {
    return { ownshipRateHz: this.rateHz, headingBug: this.bugRefused !== null ? 'none' : this.profile.bug.steps, headingBugShown: this.profile.bug.read !== null, traffic: true };
  }

  // ----------------------------------------------------------- the heading bug

  /**
   * Set the heading bug, as the aircraft's profile says: an event with the heading as its value, or a
   * variable written directly. A command is dropped while MSFS is not there, and is never kept for
   * when it is back.
   */
  setHeadingBug(magneticDegrees: number): void {
    const handle = this.handle;
    const api = this.api;
    const wired = this.wired;
    if (handle === null || api === null || wired === null || this.bugRefused !== null || this.status.state !== 'live' || !Number.isFinite(magneticDegrees)) return;
    const generation = this.generation;
    const heading = wrap360(magneticDegrees);
    const set = wired.profile.bug.set;
    const user = api.SimConnectConstants.OBJECT_ID_USER;
    let written: string;
    try {
      if ('event' in set && wired.event !== null) {
        const value = set.unit === 'ex1' ? Math.round((heading * EX1_PARTS) / 360) % EX1_PARTS : Math.round(heading) % 360;
        if (set.index === null) handle.transmitClientEvent(user, wired.event, value, GROUP_PRIORITY_HIGHEST, EVENT_FLAG_GROUPID_IS_PRIORITY);
        else handle.transmitClientEventEx(user, wired.event, GROUP_PRIORITY_HIGHEST, EVENT_FLAG_GROUPID_IS_PRIORITY, value, set.index);
        written = `the event ${set.event}${set.index === null ? '' : ` with slot ${set.index}`}; the first value sent is ${value}`;
      } else if ('variable' in set && wired.write !== null) {
        // Hundredths of a degree are finer than any heading bug.
        const value = (Math.round(heading * 100) / 100) % 360;
        const buffer = new api.RawBuffer(8);
        buffer.writeFloat64(value);
        handle.setDataOnSimObject(wired.write, user, { buffer, arrayCount: 1, tagged: false });
        written = `writing ${set.variable}; the first value written is ${value}`;
      } else {
        return;
      }
    } catch (error) {
      // The package throws when its connection has gone. The link looks for the simulator again.
      this.log(`the heading bug could not be set: ${error instanceof Error ? error.message : String(error)}`);
      this.retry(generation, 'the connection to MSFS failed');
      return;
    }
    if (!this.writeLogged) {
      // For the first session with a real simulator: what was sent, as it was sent.
      this.writeLogged = true;
      this.log(`the heading bug is set by ${written}`);
    }
  }

  /** Use the event and the variables that this aircraft's profile names. A profile for another simulator is not for this link. */
  useProfile(profile: AircraftProfile): void {
    const next = profile.simulator === 'msfs' ? profile : STOCK_MSFS;
    if (sameProfile(next, this.profile)) return;
    this.profile = next;
    this.bugRefused = null;
    this.profileUnknown = [];
    this.writeLogged = false;
    this.log(`using the aircraft profile "${next.name}"`);
    // On a connection that is open it is set up at once, beside what is there. Otherwise the next connection has it.
    const handle = this.handle;
    const api = this.api;
    if (handle === null || api === null || this.wired === null) return;
    const generation = this.generation;
    try {
      this.setUp(api, handle);
      // What the unit holds of the bug and the autopilot was read from the variables before: it is told at once that this is gone.
      if (this.status.state === 'live') this.sendSlow(true);
    } catch (error) {
      this.log(`the aircraft profile could not be set up: ${error instanceof Error ? error.message : String(error)}`);
      this.retry(generation, 'the connection to MSFS failed');
    }
  }

  /** Why the heading bug cannot be set or read as the profile says: MSFS does not know a name. */
  get bugFault(): string | null {
    if (this.bugRefused !== null) return this.bugRefused;
    const unknown = this.profileUnknown[0];
    return unknown === undefined ? null : `MSFS does not know "${unknown}"`;
  }

  /**
   * Set up on the open connection what the profile names: the variables to read once a second, and
   * the event or the variable that the heading is sent by. What the profile before had asked for is
   * no longer sent, and what it wrote through is no longer let through (msfs-wire.ts).
   */
  private setUp(api: SimConnectApi, handle: SimConnectHandle): void {
    const user = api.SimConnectConstants.OBJECT_ID_USER;
    const before = this.wired;
    if (before !== null && before.definition !== null) handle.requestDataOnSimObject(before.definition, before.definition, user, api.SimConnectPeriod.NEVER);
    const profile = this.profile;
    this.profileValues = null;
    this.bugRefused = null;
    this.profileUnknown = [];
    this.wire?.allow(writesOf(profile));

    // A profile that this connection has set up before, and that MSFS knew every name of: the same numbers again.
    const key = JSON.stringify(profile.bug);
    const known = this.setUps.get(key);
    if (known !== undefined) {
      if (known.definition !== null) handle.requestDataOnSimObject(known.definition, known.definition, user, api.SimConnectPeriod.SECOND);
      this.wired = { profile, definition: known.definition, event: known.event, write: known.write };
      return;
    }
    const turn = this.profilesWired++;

    const datums = profileDatums(profile);
    let definition: number | null = null;
    if (datums.length > 0) {
      definition = FIRST_PROFILE_DEFINITION + turn;
      this.layout.set(definition, datums);
      for (const datum of datums) {
        const request = handle.addToDataDefinition(definition, datum.name, datum.units, api.SimConnectDataType.FLOAT64);
        this.requested.set(request, { definition, datum });
      }
      handle.requestDataOnSimObject(definition, definition, user, api.SimConnectPeriod.SECOND);
    }

    const set = profile.bug.set;
    let event: number | null = null;
    let write: number | null = null;
    if ('event' in set) {
      event = FIRST_BUG_EVENT + turn;
      this.mapped.set(handle.mapClientEventToSimEvent(event, set.event), set.event);
    } else {
      write = FIRST_WRITE_DEFINITION + turn;
      const datum = number('write', set.variable, set.units);
      this.layout.set(write, [datum]);
      this.requested.set(handle.addToDataDefinition(write, datum.name, datum.units, api.SimConnectDataType.FLOAT64), { definition: write, datum });
    }
    this.wired = { profile, definition, event, write };
    this.setUps.set(key, { definition, event, write, names: [...datums.map((datum) => datum.name), 'event' in set ? set.event : set.variable] });
  }

  /** MSFS does not know this name: a set-up that has it is not used again as it is. The next time, MSFS is asked anew, and says so anew. */
  private forgetSetUps(name: string): void {
    for (const [key, setUp] of this.setUps) if (setUp.names.includes(name)) this.setUps.delete(key);
  }

  private get where(): string {
    return this.host === null ? 'on this computer' : `at ${this.host}:${this.port ?? ''}`;
  }

  /** False once it has turned out that the package is not here: this link then finds no MSFS, however long it looks. */
  get canWork(): boolean {
    return !this.withoutPackage;
  }

  async connect(): Promise<void> {
    if (this.running) return;
    const address = this.host === null ? null : `${this.host}:${this.port ?? ''}`;
    if (this.host !== null && this.port === null) {
      this.report('disconnected', 'MSFS on another computer needs the port from its SimConnect.xml', { simulator: null, address: this.host });
      return;
    }
    if (this.host === null && this.platform !== 'win32') {
      this.report('disconnected', 'MSFS runs on Windows: give the address and port of the simulator PC', { simulator: null, address: null });
      return;
    }
    this.running = true;
    this.described = new Set();
    this.routeLogged = null;
    this.unreachableLogged = null;
    this.endLogged = null;
    const generation = ++this.generation;
    this.report('connecting', `looking for MSFS ${this.where}`, { simulator: null, address });
    // A listener may have switched the link off again, or off and on, on hearing that.
    if (this.running && generation === this.generation) void this.attempt(generation);
  }

  async disconnect(): Promise<void> {
    this.running = false;
    this.generation += 1;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.drop();
    this.report('disconnected', '', { simulator: null, address: null });
  }

  // -------------------------------------------------------------- connecting

  private async attempt(generation: number): Promise<void> {
    const current = (): boolean => this.running && generation === this.generation;

    let api: SimConnectApi;
    try {
      api = await this.load();
    } catch (error) {
      if (!current()) return;
      // Not installed is not something that waiting will cure.
      this.running = false;
      this.withoutPackage = true;
      const code = (error as { code?: string }).code;
      const missing = code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND';
      this.report('disconnected', missing ? `${SIMCONNECT_PACKAGE} is not installed` : `${SIMCONNECT_PACKAGE} could not be loaded`);
      if (!missing) this.log(`loading ${SIMCONNECT_PACKAGE} failed: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.withoutPackage = false;
    if (!current()) return;

    // Whatever this attempt waits for from here on ends the moment the attempt is given up (drop()).
    const givingUp = new AbortController();
    this.givingUp = givingUp;

    // The link's own connection to the simulator comes first. The package is then given a connection to
    // this computer, which runs through it: it never reads from the network itself (msfs-wire.ts).
    let wire: Wire;
    try {
      wire = await this.openWire(this.host !== null && this.port !== null ? { host: this.host, port: this.port } : null, {
        connectTimeoutMs: this.connectTimeoutMs,
        platform: this.platform,
        writes: writesOf(this.profile),
        signal: givingUp.signal,
        log: (line) => this.log(line),
        onEnd: (why) => this.wireEnded(generation, why),
      });
    } catch (error) {
      if (current()) this.retry(generation, this.whyUnreachable(error));
      return;
    }
    if (!current()) {
      wire.close();
      return;
    }
    this.wire = wire;
    if (this.routeLogged !== wire.route) {
      this.routeLogged = wire.route;
      this.log(`the simulator was reached through ${wire.route}`);
    }

    // If this attempt is given up and the connection opens after all, it is closed again.
    let givenUp = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const opening = api.open('UNS-XLS', api.Protocol.KittyHawk, { host: wire.host, port: wire.port });
      opening.then(({ handle }) => {
        // Opened too late: the time was up, or the attempt was given up from outside. (The second is asked
        // of the signal, which knows at once; `givenUp` is only set when this function gets its next turn.)
        if (givenUp || givingUp.signal.aborted) closeQuietly(handle);
      }, () => {});
      const opened = await Promise.race([
        opening,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('no answer')), this.openTimeoutMs);
          // Given up from outside (the link switched off, the wire ended): the wait is over at once.
          givingUp.signal.addEventListener('abort', () => reject(new Error('given up')), { once: true });
        }),
      ]);
      if (!current()) {
        closeQuietly(opened.handle);
        return;
      }
      // Prepar3D opens a pipe of MSFS's name too, for programs that were made for its forerunners. This link's variables and events are
      // MSFS's, and not all of them are Prepar3D's: it is left to the link through FSUIPC.
      if (/prepar3d/i.test(opened.recvOpen.applicationName)) {
        closeQuietly(opened.handle);
        this.retry(generation, IS_PREPAR3D);
        return;
      }
      this.handle = opened.handle;
      this.api = api;
      this.start(api, opened.handle, simulatorName(opened.recvOpen), generation);
    } catch {
      givenUp = true;
      // If the wire ended first, it has already said why and this attempt is over.
      if (!current()) return;
      // Something took the connection and did not answer as MSFS does within the time allowed.
      this.retry(generation, this.host === null ? 'MSFS is not answering on this computer' : `MSFS is not answering ${this.where}`);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /** What to say when the simulator could not be reached at all. An unusual reason is also written to the log, once. */
  private whyUnreachable(error: unknown): string {
    const code = error instanceof WireUnreachable ? error.code : null;
    // Nothing listening, nothing there, no answer: the everyday reasons, which the words on the page cover.
    const everyday = code === 'ECONNREFUSED' || code === 'ENOENT' || code === 'ETIMEDOUT';
    const noSuchName = code === 'ENOTFOUND' || code === 'EAI_AGAIN';
    if (!everyday && !noSuchName) {
      const reason = error instanceof Error ? error.message : String(error);
      if (reason !== this.unreachableLogged) {
        this.unreachableLogged = reason;
        this.log(`the simulator could not be reached: ${reason}`);
      }
    }
    if (this.host === null) return code === 'ENOENT' || code === 'ECONNREFUSED' ? 'MSFS is not running on this computer' : 'MSFS is not answering on this computer';
    return noSuchName ? `cannot find ${this.host} on the network` : `MSFS is not answering ${this.where}`;
  }

  /** The link's own connection to the simulator has ended, and not because the link ended it. */
  private wireEnded(generation: number, why: WireEnd): void {
    if (!this.running || generation !== this.generation) return;
    const line =
      why.kind === 'not-simconnect'
        ? `what answered ${this.where} sent ${why.what}; that is not SimConnect, and the connection was ended`
        : why.kind === 'refused'
          ? `stopped on its way to the simulator: ${why.what}`
          : why.kind === 'failed'
            ? `SimConnect: ${why.message}`
            : null;
    // Something at the address that is not MSFS ends every attempt in the same way: said once, not every few seconds.
    if (line !== null && line !== this.endLogged) {
      this.endLogged = line;
      this.log(line);
    }
    // MSFS says goodbye and closes its end in the same moment. Whichever of the two is noticed first, it has closed.
    const closed = why.kind === 'closed' ? (why.goodbye ? 'MSFS has closed' : 'the connection to MSFS was closed') : null;
    this.retry(generation, closed ?? (why.kind === 'not-simconnect' ? `what answers ${this.where} is not MSFS` : 'the connection to MSFS failed'));
  }

  /**
   * Give up the attempt with this number and try again after a wait. Whatever
   * is still under way for it is no longer current from this moment, so two
   * things that both notice the loss do not each start a new attempt.
   */
  private retry(generation: number, detail: string): void {
    if (!this.running || generation !== this.generation) return;
    const next = ++this.generation;
    this.drop();
    this.report('connecting', detail);
    // A listener may have switched the link off, or off and on again, on hearing that.
    if (!this.running || next !== this.generation) return;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.running && next === this.generation) void this.attempt(next);
    }, this.retryMs);
  }

  private drop(): void {
    this.stopWatching();
    if (this.othersTimer !== null) clearInterval(this.othersTimer);
    this.othersTimer = null;
    this.others = new Map();
    this.othersOpen = false;
    this.ownship = null;
    const givingUp = this.givingUp;
    this.givingUp = null;
    givingUp?.abort();
    const handle = this.handle;
    this.handle = null;
    this.api = null;
    // What was set up for the profile belonged to that connection.
    this.wired = null;
    this.profileValues = null;
    if (handle !== null) closeQuietly(handle);
    const wire = this.wire;
    this.wire = null;
    wire?.close();
  }

  /** Register what is wanted and listen for it. */
  private start(api: SimConnectApi, handle: SimConnectHandle, simulator: string, generation: number): void {
    const mine = (): boolean => this.handle === handle && this.running && generation === this.generation;
    this.layout = new Map();
    this.requested = new Map();
    this.mapped = new Map();
    this.wired = null;
    this.setUps = new Map();
    this.profilesWired = 0;
    this.writeLogged = false;
    this.slowValues = null;
    this.timeValues = null;
    this.paused = false;
    this.exceptionsLogged = 0;
    this.lastSampleAt = Number.NEGATIVE_INFINITY;
    this.lastSlowAt = new Map();
    this.noFlightUntil = Number.NEGATIVE_INFINITY;
    this.othersRequests = [];
    this.othersRefused = false;

    // The package calls these from inside its own network code. A fault in here must not be thrown back
    // into it, where nothing could catch it: it is logged, and the link looks for the simulator again.
    const safely = (action: () => void): void => {
      if (!mine()) return;
      try {
        action();
      } catch (error) {
        this.log(`a fault in the link itself: ${error instanceof Error ? error.message : String(error)}`);
        this.retry(generation, 'the connection to MSFS failed');
      }
    };
    handle.on('simObjectData', (received) => safely(() => this.receive(received.defineID, received.data, simulator)));
    handle.on('simObjectDataByType', (received) => safely(() => this.receiveOther(received)));
    handle.on('event', (event) =>
      safely(() => {
        if (event.clientEventId === PAUSE_EVENT) this.setPaused(event.data !== 0);
      }),
    );
    handle.on('exception', (exception) => safely(() => this.exception(exception)));
    const gone = (why: string) => (): void => safely(() => this.retry(generation, why));
    handle.on('quit', gone('MSFS has closed'));
    handle.on('close', gone('the connection to MSFS was closed'));
    handle.on('error', (error) =>
      safely(() => {
        this.log(`SimConnect: ${error.message}`);
        this.retry(generation, 'the connection to MSFS failed');
      }),
    );

    const types: Record<DatumType, number> = {
      number: api.SimConnectDataType.FLOAT64,
      string32: api.SimConnectDataType.STRING32,
      string256: api.SimConnectDataType.STRING256,
    };
    for (const definition of DEFINITIONS) {
      this.layout.set(definition.id, [...definition.datums]);
      for (const datum of definition.datums) {
        const request = handle.addToDataDefinition(definition.id, datum.name, datum.units, types[datum.type]);
        this.requested.set(request, { definition: definition.id, datum });
      }
      const period = definition.everyFrame ? api.SimConnectPeriod.VISUAL_FRAME : api.SimConnectPeriod.SECOND;
      handle.requestDataOnSimObject(definition.id, definition.id, api.SimConnectConstants.OBJECT_ID_USER, period);
    }
    handle.subscribeToSystemEvent(PAUSE_EVENT, 'Pause');
    this.layout.set(OTHERS_ID, [...OTHERS]);
    for (const datum of OTHERS) this.requested.set(handle.addToDataDefinition(OTHERS_ID, datum.name, datum.units, types.number), { definition: OTHERS_ID, datum });
    this.othersTimer = setInterval(() => safely(() => this.askForOthers(api, handle)), this.othersEveryMs);
    // The heading bug and the autopilot, as the aircraft's profile names them.
    this.setUp(api, handle);

    // The watch first, the news second: a listener may switch the link off on hearing it, and the watch goes with it.
    this.watchForSilence(this.staleAfterMs, () => {
      if (mine()) this.retry(generation, `no data from MSFS for ${Math.round(this.silenceMs / 1000)} s`);
    });
    this.report('connecting', 'connected to MSFS; waiting for the aircraft', { simulator });
  }

  /** MSFS refused something. If it was a variable, stop expecting it in the data. */
  private exception(exception: { exception: number; sendId: number; exceptionName?: string }): void {
    const what = exception.exceptionName ?? `exception ${exception.exception}`;
    const event = this.mapped.get(exception.sendId);
    if (event !== undefined) {
      // The event that the heading is sent by. Without it the bug of this aircraft cannot be set as its profile says.
      this.mapped.delete(exception.sendId);
      this.forgetSetUps(event);
      if (this.wired !== null && 'event' in this.wired.profile.bug.set && this.wired.profile.bug.set.event === event) this.bugRefused = `MSFS does not know the event ${event}`;
      this.log(`MSFS does not know the event "${event}" (${what}); the heading bug cannot be set by it`);
      return;
    }
    if (this.othersRequests.includes(exception.sendId)) {
      // Said once, and not asked again on this connection: without the others the unit has everything else.
      if (!this.othersRefused) this.log(`MSFS does not give the other aircraft (${what})`);
      this.othersRefused = true;
      return;
    }
    const about = this.requested.get(exception.sendId);
    if (about) {
      // Heard once. A simulator says this once for each variable; a sender that goes on saying it is
      // from here on talking about a request the link no longer knows, and gets the few lines below.
      this.requested.delete(exception.sendId);
      const accepted = this.layout.get(about.definition);
      if (accepted) this.layout.set(about.definition, accepted.filter((datum) => datum !== about.datum));
      this.log(`MSFS does not know "${about.datum.name}" (${what}); going on without it`);
      this.forgetSetUps(about.datum.name);
      // A variable of the profile: the steering panel says which. One that the heading is written to means that the bug cannot be set.
      if (this.wired !== null && about.definition === this.wired.write) this.bugRefused = `MSFS does not know "${about.datum.name}"`;
      else if (this.wired !== null && about.definition === this.wired.definition) this.profileUnknown.push(about.datum.name);
    } else if (this.exceptionsLogged++ < 5) {
      this.log(`MSFS reported ${what}`);
    }
  }

  // ------------------------------------------------------- the other aircraft

  /** Ask for every aircraft and helicopter near. What came of the last question is all there was. */
  private askForOthers(api: SimConnectApi, handle: SimConnectHandle): void {
    if (this.status.state !== 'live' || this.othersRefused) return;
    if (this.othersOpen) this.passOnOthers();
    this.others = new Map();
    this.othersOpen = true;
    this.othersRequests = [
      handle.requestDataOnSimObjectType(HELICOPTERS_REQUEST, OTHERS_ID, OTHERS_WITHIN_M, api.SimObjectType.HELICOPTER),
      handle.requestDataOnSimObjectType(AEROPLANES_REQUEST, OTHERS_ID, OTHERS_WITHIN_M, api.SimObjectType.AIRCRAFT),
    ];
  }

  private passOnOthers(): void {
    this.othersOpen = false;
    this.emitTraffic([...this.others.values()]);
  }

  /** One of them has come. With the last aeroplane the answer is whole, and it is passed on while it is new. */
  private receiveOther({ requestID, objectID, defineID, entryNumber, outOf, data }: NearObject): void {
    const datums = this.layout.get(OTHERS_ID);
    if (defineID !== OTHERS_ID || datums === undefined || !this.othersOpen) return;
    const values: Record<string, number> = {};
    try {
      // An answer that says there is none has no values behind it.
      if (outOf > 0) for (const datum of datums) values[datum.key] = data.readFloat64();
    } catch {
      return; // shorter than expected: not ours to guess at
    }
    const other = this.other(objectID, values);
    if (other !== null && this.others.size < MOST_OTHER_AIRCRAFT) this.others.set(objectID, other);
    if (requestID === AEROPLANES_REQUEST && entryNumber >= outOf) {
      this.describeOthers(outOf);
      this.passOnOthers();
    }
  }

  /** Null for the user's own aircraft, under whatever number, and for one that says nothing of where it is. */
  private other(id: number, { lat, lon, altitude, onGround, isUser }: Record<string, number>): OtherAircraft | null {
    if (lat === undefined || lon === undefined || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    if (Math.abs(lat) < NO_FLIGHT_WITHIN_DEG && Math.abs(lon) < NO_FLIGHT_WITHIN_DEG) return null;
    if ((isUser ?? 0) >= 0.5) return null;
    const altitudeFt = altitude !== undefined && Number.isFinite(altitude) ? altitude : null;
    const own = this.ownship;
    if (own !== null && distanceNm(own, { lat, lon }) < OWN_WITHIN_NM && Math.abs((altitudeFt ?? own.altitudeFt) - own.altitudeFt) < OWN_WITHIN_FT) return null;
    return { id, lat, lon, altitudeFt, onGround: (onGround ?? 0) >= 0.5, threat: null };
  }

  /** What came of the first question, for the log of a first session. */
  private describeOthers(outOf: number): void {
    if (this.described.has(OTHERS_ID)) return;
    this.described.add(OTHERS_ID);
    const first = [...this.others.values()][0];
    this.log(`other aircraft within ${OTHERS_WITHIN_M / 1000} km: MSFS gave ${outOf} aeroplanes, the user's own among them if it is one; ${this.others.size} are others, helicopters included${first === undefined ? '' : `; one of them: ${JSON.stringify(first)}`}`);
  }

  // ---------------------------------------------------------------- receiving

  private receive(definition: number, buffer: SimConnectBuffer, simulator: string): void {
    const datums = this.layout.get(definition);
    if (!datums) return;
    const now = performance.now();
    // A listener may switch the link off, or off and on again, in the middle of what follows. Then the rest
    // of this packet belongs to a connection that is over, and nothing more is made of it.
    const generation = this.generation;
    const over = (): boolean => !this.running || generation !== this.generation;
    if (definition === FAST_ID) {
      this.heard();
      // Every frame arrives; only as many as the unit needs are read and passed on.
      if (now - this.lastSampleAt < 1000 / this.rateHz - 2) return;
    } else {
      // Asked for once a second. A sender that sends it faster is not read more often than this.
      if (now - (this.lastSlowAt.get(definition) ?? Number.NEGATIVE_INFINITY) < this.slowEveryMs) return;
      this.lastSlowAt.set(definition, now);
    }
    const values: Record<string, number | string> = {};
    try {
      for (const datum of datums) {
        values[datum.key] = datum.type === 'number' ? buffer.readFloat64() : datum.type === 'string32' ? buffer.readString32() : buffer.readString256();
      }
    } catch {
      return; // shorter than expected: not ours to guess at
    }

    if (definition === TIME_ID) {
      this.timeValues = { at: now, ranOnMs: 0, values };
      if (this.status.state === 'live') this.describe(definition, values);
    } else if (definition !== FAST_ID && definition !== SLOW_ID) {
      // The heading bug and the autopilot, by the profile's variables. Only what the profile in use asked for is taken.
      if (definition !== this.wired?.definition) return;
      this.profileValues = values;
      if (this.status.state === 'live') {
        this.describe(definition, values);
        this.sendSlow();
      }
    } else if (definition === SLOW_ID) {
      // MSFS sends this once a second, changed or not, which is the contract's own rhythm.
      this.slowValues = values;
      if (this.status.state === 'live') {
        this.describe(definition, values);
        this.sendSlow();
      }
    } else {
      const sample = this.sample(values, now);
      if (sample === null) {
        // Connected, but the simulator is at its menus: there is no aircraft to speak of.
        if (this.status.detail !== NO_FLIGHT) {
          // An aircraft that was there a moment ago: the link does not go live again at once, so that a
          // sender whose aircraft comes and goes with every frame cannot make the link do the same.
          if (this.status.state === 'live') this.noFlightUntil = now + this.noFlightHoldMs;
          this.report('connecting', NO_FLIGHT, { near: true });
        }
        return;
      }
      if (now < this.noFlightUntil) return;
      this.lastSampleAt = now;
      const wasLive = this.status.state === 'live';
      if (!wasLive) {
        this.report('live', '', { simulator });
        if (over()) return;
      }
      this.describe(definition, values);
      this.ownship = sample;
      this.emitOwnship(sample);
      if (over()) return;
      // What MSFS says once a second, the aircraft's name with it: at once if it has come. If it has not, nothing is
      // made up in its place: the unit moves nothing in an aircraft that the simulator has not named.
      if (!wasLive && this.slowValues !== null) this.sendSlow(true);
    }
  }

  /**
   * What MSFS sent for one of the three requests, as it came: once each, for
   * whoever reads the log after a first session with a real simulator. Text
   * from the simulator is quoted and cut short.
   */
  private describe(definition: number, values: Record<string, number | string>): void {
    if (this.described.has(definition)) return;
    this.described.add(definition);
    const what =
      definition === FAST_ID ? 'every frame' : definition === SLOW_ID ? 'every second' : definition === TIME_ID ? 'for the date and time' : 'for the heading bug and the autopilot';
    const text = Object.entries(values)
      .map(([key, value]) => `${key}=${typeof value === 'number' ? Number(value.toPrecision(9)) : JSON.stringify(value.slice(0, 80))}`)
      .join(' ');
    this.log(`values read ${what}, as they came: ${text}`);
  }

  private sample(values: Record<string, number | string>, now: number): OwnshipSample | null {
    const read = (key: string): number | null => {
      const value = values[key];
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    };
    const lat = read('lat');
    const lon = read('lon');
    const altitude = read('altitude');
    const headingTrue = read('headingTrue');
    const headingMag = read('headingMag');
    if (lat === null || lon === null || altitude === null || headingTrue === null || headingMag === null) return null;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    if (Math.abs(lat) < NO_FLIGHT_WITHIN_DEG && Math.abs(lon) < NO_FLIGHT_WITHIN_DEG) return null;

    const east = read('east');
    const north = read('north');
    const reported = read('groundSpeed');
    const overGround = east !== null && north !== null ? Math.hypot(east, north) / KNOT_IN_FEET_PER_SECOND : null;
    const groundSpeedKt = Math.max(0, reported ?? overGround ?? 0);
    const heading = wrap360(headingTrue);
    const trackTrue = east !== null && north !== null && (overGround ?? 0) >= 1 ? wrap360((Math.atan2(east, north) * 180) / Math.PI) : heading;
    const bank = read('bank');
    const pitch = read('pitch');
    const windFrom = read('windFrom');
    const onGround = read('onGround');
    return {
      simTime: this.simTime(now),
      lat,
      lon,
      altitudeFt: altitude,
      heightFt: read('height'),
      headingTrue: heading,
      headingMag: wrap360(headingMag),
      trackTrue,
      groundSpeedKt,
      tasKt: read('tas'),
      iasKt: read('ias'),
      mach: read('mach'),
      verticalSpeedFpm: read('verticalSpeed'),
      // MSFS (like FSX before it) is taken to count bank to the left and pitch nose-down as positive,
      // the reverse of the contract. The SDK does not say; this is from memory and is on the bench checklist.
      bankDeg: bank === null ? null : -bank,
      pitchDeg: pitch === null ? null : -pitch,
      windFromTrue: windFrom === null ? null : wrap360(windFrom),
      windKt: read('wind'),
      onGround: onGround === null ? null : onGround >= 0.5,
      paused: this.paused,
    };
  }

  /** A pause begins or ends. The clock goes on from this moment, and not from where MSFS last gave it. */
  private setPaused(paused: boolean): void {
    if (paused === this.paused) return;
    const now = performance.now();
    if (this.timeValues !== null) this.timeValues = { ...this.timeValues, at: now, ranOnMs: this.ranOn(this.timeValues, now) };
    this.paused = paused;
  }

  /** How long the simulator's clock has run on since it was last read, in milliseconds. */
  private ranOn({ at, ranOnMs, values }: { at: number; ranOnMs: number; values: Record<string, number | string> }, now: number): number {
    const said = values['rate'];
    const rate = this.paused ? 0 : Math.max(0, Math.min(128, typeof said === 'number' && Number.isFinite(said) ? said : 1));
    return ranOnMs + Math.max(0, now - at) * rate;
  }

  /** UTC in the simulated world, from the date and time last read, run on at the simulator's rate. */
  private simTime(now: number): number | null {
    const time = this.timeValues;
    if (time === null) return null;
    const read = (key: string): number | null => {
      const value = time.values[key];
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    };
    const seconds = read('zuluSeconds');
    const year = read('zuluYear');
    const month = read('zuluMonth');
    const day = read('zuluDay');
    if (seconds === null || year === null || month === null || day === null) return null;
    if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31 || seconds < 0 || seconds > 86_400) return null;
    return Date.UTC(Math.round(year), Math.round(month) - 1, Math.round(day)) + Math.round(seconds * 1000 + this.ranOn(time, now));
  }

  /**
   * Pass on the radios, the aircraft's name, the heading bug and the autopilot. They are read by two
   * requests, each answered once a second, so the state goes out when it has changed, or when the last
   * one went out most of a second ago: once a second, and at once when the bug has moved. `always`:
   * whether or not it has changed (the link has just gone live, or reads other variables now).
   */
  private sendSlow(always: boolean = false): void {
    const values = this.slowValues;
    if (values === null) return;
    const read = (key: string): number | null => {
      const value = values[key];
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    };
    // The heading bug and the autopilot come from the variables of the aircraft's profile; what it does not name is not known.
    const profiled = this.profileValues;
    const flag = (key: string, on: readonly number[] | null = null): boolean | null => {
      const value = profiled?.[key];
      if (typeof value !== 'number' || !Number.isFinite(value)) return null;
      // Not zero; or, where the profile gives the values that mean it, one of those.
      return on === null ? Math.abs(value) >= 0.5 : on.includes(Math.round(value));
    };
    const megahertz = (key: string): number | null => {
      const value = read(key);
      return value !== null && value >= 100 && value <= 200 ? Math.round(value * 1000) / 1000 : null;
    };
    const shown = profiled?.['headingBug'];
    const bug = typeof shown === 'number' && Number.isFinite(shown) ? shown : null;
    const adf = read('adf1');
    const title = typeof values['title'] === 'string' ? values['title'].trim() : '';
    const slow: SlowState = {
      autopilot: { engaged: flag('apMaster'), headingMode: flag('headingLock', (this.wired?.profile ?? this.profile).bug.headingMode?.on ?? null), headingBugMag: bug === null ? null : wrap360(bug), bankLimitDeg: bankLimit(read('maxBank')) },
      radios: {
        comMhz: [megahertz('com1'), megahertz('com2')],
        navMhz: [megahertz('nav1'), megahertz('nav2')],
        adfKhz: adf !== null && adf > 0 && adf <= 5000 ? Math.round(adf * 10) / 10 : null,
        transponderCode: transponderCode(read('transponder')),
      },
      aircraft: { title: title === '' ? null : title.slice(0, 200), type: aircraftType(values['model']) },
    };
    const text = JSON.stringify(slow);
    const now = performance.now();
    if (!always && text === this.slowSent && now - this.slowSentAt < SLOW_AGAIN_MS) return;
    this.slowSent = text;
    this.slowSentAt = now;
    this.emitSlow(slow);
  }
}

function closeQuietly(handle: SimConnectHandle): void {
  try {
    handle.close();
  } catch {
    // Already closed.
  }
}

const NO_FLIGHT = 'MSFS is running, but no flight is loaded yet';
const IS_PREPAR3D = 'this is Prepar3D and not MSFS: it is reached through FSUIPC';
const SIMULATOR_NAMES: ReadonlyMap<string, string> = new Map([
  ['KittyHawk', 'MSFS 2020'],
  ['SunRise', 'MSFS 2024'],
]);
const KNOT_IN_FEET_PER_SECOND = 1.687_809_857;

/** `MSFS 2024 1.9.37` from what the simulator says about itself. */
function simulatorName(open: { applicationName: string; applicationVersionMajor: number; applicationVersionMinor: number; applicationBuildMajor: number }): string {
  // The two simulators give their internal names. Any other word is shown as it is.
  const name = SIMULATOR_NAMES.get(open.applicationName) ?? (open.applicationName.slice(0, 30) || 'MSFS');
  return `${name} ${open.applicationVersionMajor}.${open.applicationVersionMinor}.${open.applicationBuildMajor}`;
}
