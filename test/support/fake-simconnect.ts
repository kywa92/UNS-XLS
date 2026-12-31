/**
 * A stand-in for the `node-simconnect` package, for the MSFS link's tests. It
 * has the calls and events of the real package that the link uses (read from
 * the package's source, version 4.2.1), keeps a record of every call, and
 * answers data requests with real binary blocks laid out the way SimConnect
 * lays them out: the accepted variables of a definition, in order, numbers as
 * 8-byte floats and strings at their fixed lengths. A link that reads the
 * wrong type, or in the wrong order, gets the wrong values.
 *
 * It also has the calls that change something in the simulator. The link makes
 * three of them, for the heading bug and nothing else, and `writes` shows every
 * one it made: an event sent with the heading as its value, or a variable
 * written. Like MSFS, the stand-in moves its heading bug for the events and
 * the variables that do that, and for no others.
 *
 * It has other aircraft too (`others`), and answers a request for the objects near
 * with one packet for each, the user's own aircraft among them, as MSFS is taken to.
 *
 * It comes with a stand-in for the link's own connection to the simulator
 * (src/host/simlink/msfs-wire.ts) as well, so that these tests touch no
 * network: the link asks for a wire, gets one that connects nothing, and tells
 * the package to connect where the wire says.
 *
 * What this cannot show is how the real package behaves on a real connection:
 * that is test/msfs-package.test.ts, which runs the link through the real
 * package. Neither can show that the real MSFS behaves this way.
 */

import type { SimConnectApi, SimConnectBuffer, SimConnectHandle, SimConnectRawBuffer } from '../../src/host/simlink/msfs.ts';
import type { OpenWire, Wire, WireEnd, WireOptions, WireTarget, WireWrites } from '../../src/host/simlink/msfs-wire.ts';
import { WireUnreachable } from '../../src/host/simlink/msfs-wire.ts';

const FLOAT64 = 4;
const STRING32 = 6;
const STRING256 = 9;
const NEVER = 0;
const VISUAL_FRAME = 2;
const SECOND = 4;

/** Stands in for the package's buffer of values to send: the link writes one number into it. */
export class FakeRawBuffer implements SimConnectRawBuffer {
  readonly size: number;
  readonly values: number[] = [];

  constructor(size: number) {
    this.size = size;
  }

  writeFloat64(value: number): void {
    this.values.push(value);
  }
}

/** A call that changes something in the simulator, as the link made it. */
export type FakeWrite =
  | { call: 'transmitClientEvent'; event: string; object: number; value: number; group: number; flags: number }
  | { call: 'transmitClientEventEx'; event: string; object: number; value: number; index: number; group: number; flags: number }
  | { call: 'setDataOnSimObject'; variable: string; units: string | null; object: number; value: number };

/**
 * Where one of MSFS's own events puts the heading bug, in degrees: `HEADING_BUG_SET` takes whole degrees,
 * `AP_HEADING_BUG_SET_EX1` 16384ths of a circle. Null for any other event: MSFS's bug does not move for it.
 */
export function headingBugFromEvent(name: string, value: number): number | null {
  if (name === 'HEADING_BUG_SET') return value % 360;
  if (name === 'AP_HEADING_BUG_SET_EX1') return ((value * 360) / 16_384) % 360;
  return null;
}

/** The aircraft of test/support/sim.ts as MSFS would give it, in the units the link asks for. */
export const DEMO_SIMVARS: Readonly<Record<string, number | string>> = {
  'PLANE LATITUDE': 33 + 56.5 / 60,
  'PLANE LONGITUDE': -(117 + 12.3 / 60),
  'PLANE ALTITUDE': 8500,
  'PLANE ALT ABOVE GROUND': 7500,
  'PLANE HEADING DEGREES TRUE': 90,
  'PLANE HEADING DEGREES MAGNETIC': 78,
  'VELOCITY WORLD X': 150 * 1.687_809_857, // east, feet a second
  'VELOCITY WORLD Z': -20 * 1.687_809_857, // north: the wind carries it south
  'GROUND VELOCITY': 151.327,
  'AIRSPEED TRUE': 150,
  'AIRSPEED INDICATED': 132,
  'AIRSPEED MACH': 0.234,
  'VERTICAL SPEED': 500,
  'PLANE BANK DEGREES': 1.5, // MSFS: positive to the left
  'PLANE PITCH DEGREES': -2.5, // MSFS: positive nose down
  'AMBIENT WIND DIRECTION': 0,
  'AMBIENT WIND VELOCITY': 20,
  'SIM ON GROUND': 0,
  'AUTOPILOT MASTER': 1,
  'AUTOPILOT HEADING LOCK': 1,
  'AUTOPILOT HEADING LOCK DIR': 77,
  'COM ACTIVE FREQUENCY:1': 121.5,
  'COM ACTIVE FREQUENCY:2': 132.555,
  'NAV ACTIVE FREQUENCY:1': 116.9,
  'NAV ACTIVE FREQUENCY:2': 114.5,
  'ADF ACTIVE FREQUENCY:1': 610,
  'TRANSPONDER CODE:1': 0x1200, // code 1200 in MSFS's own unit: a digit in each four bits
  'AUTOPILOT MAX BANK': 25,
  TITLE: 'Cessna Skyhawk G1000 Asobo',
  'ATC MODEL': 'TT:ATCCOM.AC_MODEL C172.0.text',
  'ZULU TIME': 20 * 3600 + 15 * 60 + 30,
  'ZULU DAY OF MONTH': 14,
  'ZULU MONTH OF YEAR': 2,
  'ZULU YEAR': 2027,
  'SIMULATION RATE': 1,
};

interface Definition {
  name: string;
  units: string | null;
  type: number;
}

/** Another aircraft in the simulator, by its variables. */
export interface FakeOther {
  id: number;
  kind: 'aircraft' | 'helicopter';
  values: Readonly<Record<string, number>>;
}

/** Another aircraft at a place, in the units the link asks for. */
export function otherAt(id: number, lat: number, lon: number, altitude: number, more: Partial<Record<string, number>> = {}, kind: FakeOther['kind'] = 'aircraft'): FakeOther {
  return { id, kind, values: { 'PLANE LATITUDE': lat, 'PLANE LONGITUDE': lon, 'PLANE ALTITUDE': altitude, 'SIM ON GROUND': 0, 'IS USER SIM': 0, ...(more as Record<string, number>) } };
}

/** The number that the user's own aircraft has among the objects near. */
export const USER_OBJECT = 1;
export const TYPE_AIRCRAFT = 2;
export const TYPE_HELICOPTER = 3;

/** The objects of a kind as MSFS would list them: the user's own aeroplane is one of the aircraft. */
export function objectsOf(type: number, others: readonly FakeOther[], own: Readonly<Record<string, number | string>>): Array<{ id: number; values: Readonly<Record<string, number | string>> }> {
  const listed = others.filter(({ kind }) => kind === (type === TYPE_HELICOPTER ? 'helicopter' : 'aircraft'));
  return [...(type === TYPE_AIRCRAFT ? [{ id: USER_OBJECT, values: { ...own, 'IS USER SIM': 1 } }] : []), ...listed];
}

class FakeBuffer implements SimConnectBuffer {
  private readonly bytes: Buffer;
  private offset = 0;

  constructor(bytes: Buffer) {
    this.bytes = bytes;
  }

  readFloat64(): number {
    const value = this.bytes.readDoubleLE(this.offset);
    this.offset += 8;
    return value;
  }

  private text(length: number): string {
    if (this.offset + length > this.bytes.length) throw new RangeError('read past the end of the data');
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    const end = slice.indexOf(0);
    return slice.toString('latin1', 0, end < 0 ? length : end);
  }

  readString32(): string {
    return this.text(32);
  }

  readString256(): string {
    return this.text(256);
  }
}

export class FakeHandle implements SimConnectHandle {
  /** Every method called on the connection, in order. */
  readonly calls: string[] = [];
  /** Every call that changed something in the simulator, in order. Empty unless the unit set the heading bug. */
  readonly writes: FakeWrite[] = [];
  readonly definitions = new Map<number, Definition[]>();
  /** The requests for data that are running. One that was stopped (asked for with period NEVER) is no longer here. */
  requests: Array<{ requestId: number; definitionId: number; objectId: number; period: number }> = [];
  readonly systemEvents: Array<{ id: number; name: string }> = [];
  /** The events the link has given a number, by that number. */
  readonly events = new Map<number, string>();
  closed = false;

  private readonly owner: FakeSimConnect;
  private readonly listeners = new Map<string, Array<(...args: never[]) => void>>();
  private sent = 0;

  constructor(owner: FakeSimConnect) {
    this.owner = owner;
  }

  on(event: string, listener: (...args: never[]) => void): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) (listener as (...values: unknown[]) => void)(...args);
  }

  addToDataDefinition(definitionId: number, name: string, units: string | null, type: number = FLOAT64): number {
    this.calls.push('addToDataDefinition');
    const sendId = this.sent++;
    if (this.owner.unknown.has(name)) {
      // MSFS answers with an exception that names the request, and leaves the variable out of the definition.
      queueMicrotask(() => this.emit('exception', { exception: 7, sendId, index: 2, exceptionName: 'NAME_UNRECOGNIZED' }));
      return sendId;
    }
    this.definitions.set(definitionId, [...(this.definitions.get(definitionId) ?? []), { name, units, type }]);
    return sendId;
  }

  requestDataOnSimObject(requestId: number, definitionId: number, objectId: number, period: number): number {
    this.calls.push('requestDataOnSimObject');
    // A request under a number that is in use takes the place of the one before; with the period NEVER it only ends it.
    this.requests = this.requests.filter((request) => request.requestId !== requestId);
    if (period !== NEVER) this.requests.push({ requestId, definitionId, objectId, period });
    return this.sent++;
  }

  /** The requests for the objects near, oldest first. Each is answered once, a moment later. */
  readonly nearRequests: Array<{ requestId: number; definitionId: number; radius: number; type: number }> = [];

  requestDataOnSimObjectType(requestId: number, definitionId: number, radius: number, type: number): number {
    this.calls.push('requestDataOnSimObjectType');
    this.nearRequests.push({ requestId, definitionId, radius, type });
    const sendId = this.sent++;
    if (this.owner.refusesNear) queueMicrotask(() => this.emit('exception', { exception: 3, sendId, index: 0, exceptionName: 'UNRECOGNIZED_ID' }));
    else if (this.owner.answersNear) queueMicrotask(() => this.answerNear(requestId, definitionId, type));
    return sendId;
  }

  /** One packet for each object of the kind: which it is, and which of how many. All of them, or a part: those from one on, up to another. */
  answerNear(requestId: number, definitionId: number, type: number, upTo: number = Number.POSITIVE_INFINITY, from: number = 0): void {
    if (this.closed) return;
    const objects = objectsOf(type, this.owner.others, this.owner.values);
    objects.forEach(({ id, values }, index) => {
      if (index < from || index >= upTo) return;
      const data = Buffer.concat((this.definitions.get(definitionId) ?? []).map(({ name }) => {
        const part = Buffer.alloc(8);
        part.writeDoubleLE(Number(values[name] ?? 0));
        return part;
      }));
      this.emit('simObjectDataByType', { requestID: requestId, objectID: id, defineID: definitionId, entryNumber: index + 1, outOf: objects.length, data: new FakeBuffer(data) });
    });
  }

  subscribeToSystemEvent(id: number, name: string): number {
    this.calls.push('subscribeToSystemEvent');
    this.systemEvents.push({ id, name });
    return this.sent++;
  }

  close(): void {
    this.calls.push('close');
    this.closed = true;
  }

  // The calls that can change something in the simulator. The link makes them for the heading bug only.

  mapClientEventToSimEvent(clientEventId: number, eventName: string): number {
    this.calls.push('mapClientEventToSimEvent');
    const sendId = this.sent++;
    if (this.owner.unknownEvents.has(eventName)) {
      queueMicrotask(() => this.emit('exception', { exception: 7, sendId, index: 2, exceptionName: 'NAME_UNRECOGNIZED' }));
      return sendId;
    }
    this.events.set(clientEventId, eventName);
    return sendId;
  }

  transmitClientEvent(objectId: number, clientEventId: number, data: number, notificationGroupId: number, flags: number): number {
    this.calls.push('transmitClientEvent');
    const event = this.events.get(clientEventId) ?? `(no event has the number ${clientEventId})`;
    this.writes.push({ call: 'transmitClientEvent', event, object: objectId, value: data, group: notificationGroupId, flags });
    this.owner.event(event, data, 0);
    return this.sent++;
  }

  transmitClientEventEx(objectId: number, clientEventId: number, notificationGroupId: number, flags: number, data0: number = 0, data1: number = 0): number {
    this.calls.push('transmitClientEventEx');
    const event = this.events.get(clientEventId) ?? `(no event has the number ${clientEventId})`;
    this.writes.push({ call: 'transmitClientEventEx', event, object: objectId, value: data0, index: data1, group: notificationGroupId, flags });
    this.owner.event(event, data0, data1);
    return this.sent++;
  }

  setDataOnSimObject(definitionId: number, objectId: number, data: object): number {
    this.calls.push('setDataOnSimObject');
    const datums = this.definitions.get(definitionId) ?? [];
    const given = data as { buffer?: unknown; arrayCount?: unknown; tagged?: unknown };
    const buffer = given.buffer instanceof FakeRawBuffer ? given.buffer : null;
    const value = buffer?.values[0] ?? Number.NaN;
    const datum = datums[0];
    // One number, for a definition of one variable: anything else is not how this link writes.
    if (datum === undefined || datums.length !== 1 || buffer === null || buffer.size !== 8 || buffer.values.length !== 1 || given.arrayCount !== 1 || given.tagged !== false) {
      this.writes.push({ call: 'setDataOnSimObject', variable: '(not one number for one variable)', units: null, object: objectId, value });
      return this.sent++;
    }
    this.writes.push({ call: 'setDataOnSimObject', variable: datum.name, units: datum.units, object: objectId, value });
    this.owner.written(datum.name, value);
    return this.sent++;
  }

  // What the real package also has, and this link must leave alone.
  setInputEvent(): number {
    this.calls.push('setInputEvent');
    return this.sent++;
  }

  /** Send the data of every request with this period, built from the simulator's present values. */
  deliver(period: number): void {
    if (this.closed) return;
    for (const request of this.requests) {
      if (request.period !== period) continue;
      const parts: Buffer[] = [];
      for (const datum of this.definitions.get(request.definitionId) ?? []) {
        const value = this.owner.values[datum.name];
        if (datum.type === FLOAT64) {
          const part = Buffer.alloc(8);
          part.writeDoubleLE(typeof value === 'number' ? value : 0);
          parts.push(part);
        } else {
          const part = Buffer.alloc(datum.type === STRING32 ? 32 : 256);
          part.write(typeof value === 'string' ? value : '', 'latin1');
          parts.push(part);
        }
      }
      this.emit('simObjectData', { requestID: request.requestId, defineID: request.definitionId, data: new FakeBuffer(Buffer.concat(parts)) });
    }
  }
}

/** A stand-in for one of the link's own connections to the simulator. Nothing is connected. */
export class FakeWire implements Wire {
  /** Where the package is told to connect: never the simulator's own address. */
  readonly host = '127.0.0.1';
  readonly port: number;
  readonly route: string;
  over: WireEnd | null = null;
  closed = false;
  /** What the link said it may send that changes something in the simulator: when the wire was asked for, and each time after. */
  readonly allowed: WireWrites[] = [];

  private readonly options: WireOptions;

  constructor(target: WireTarget, port: number, options: WireOptions) {
    this.port = port;
    this.route = target === null ? 'the SimConnect pipe' : `${target.host}:${target.port}`;
    this.options = options;
    this.allowed.push(options.writes ?? { events: [], variables: [] });
  }

  allow(writes: WireWrites): void {
    this.allowed.push(writes);
  }

  close(): void {
    this.closed = true;
  }

  /** The wire ends by itself, as the real one does when the simulator closes the connection or sends what is not SimConnect. */
  end(why: WireEnd): void {
    if (this.closed || this.over !== null) return;
    this.over = why;
    this.options.onEnd?.(why);
    this.closed = true;
  }
}

export class FakeSimConnect {
  values: Record<string, number | string> = { ...DEMO_SIMVARS };
  /** The other aircraft there are. */
  others: FakeOther[] = [];
  /** When false, a request for the objects near is not answered by itself: the test does it. */
  answersNear = true;
  /** When true, it is refused. */
  refusesNear = false;
  /** Variables this MSFS does not know. */
  unknown = new Set<string>();
  /** Events this MSFS does not know. */
  unknownEvents = new Set<string>();
  /** When false, the aircraft's own panel overrules the simulator's heading bug: events and writes arrive and change nothing. */
  takesHeadingBug = true;
  /** Every event that arrived for the user's aircraft, as its name and its two values. */
  readonly eventsReceived: Array<{ event: string; value: number; index: number }> = [];
  /** Called when the heading bug has been set, by an event or by a write. */
  onHeadingBug: ((degrees: number) => void) | null = null;

  /** An event has arrived. The ones that set the heading bug do, as MSFS has them; an aircraft's own events are for the test to act on. */
  event(name: string, value: number, index: number): void {
    this.eventsReceived.push({ event: name, value, index });
    const degrees = headingBugFromEvent(name, value);
    if (this.takesHeadingBug && degrees !== null) this.setBug(degrees);
  }

  /** A variable has been written. */
  written(name: string, value: number): void {
    if (name === 'AUTOPILOT HEADING LOCK DIR' && !this.takesHeadingBug) return;
    this.values[name] = value;
    if (name === 'AUTOPILOT HEADING LOCK DIR') this.onHeadingBug?.(value);
  }

  private setBug(degrees: number): void {
    this.values['AUTOPILOT HEADING LOCK DIR'] = degrees;
    this.onHeadingBug?.(degrees);
  }
  /** Whether MSFS is there to connect to. */
  running = true;
  /** When true, a connection attempt never comes to anything, as when a firewall swallows it. */
  hanging = false;
  applicationName = 'SunRise';
  readonly opens: Array<{ name: string; protocol: number; options: { host: string; port: number } | undefined }> = [];
  readonly handles: FakeHandle[] = [];
  /** Connection attempts that were left hanging, oldest first; call one to let it succeed after all. */
  readonly hung: Array<() => FakeHandle> = [];
  /** Whether the simulator's computer can be reached at all, and the system's word for why not. */
  reachable = true;
  unreachableCode = 'ECONNREFUSED';
  /** When true, reaching the simulator takes until releaseWires() is called: a connection that is slow to be made. */
  holdWires = false;
  /** When true, a wire that is being made does not notice that the link has given the attempt up. */
  wiresIgnoreGivingUp = false;
  /** How many times the link gave an attempt up while the simulator was still being reached. */
  wiresGivenUp = 0;
  /** The options the link gave with each request for a wire. */
  readonly wireOptions: WireOptions[] = [];
  private held: Array<() => void> = [];

  /** Let every connection that was being held go through. */
  releaseWires(): void {
    const held = this.held;
    this.held = [];
    for (const release of held) release();
  }
  /** Where the link asked for a connection to the simulator, each time it did. Null is "on this computer". */
  readonly wireTargets: WireTarget[] = [];
  /** The connections it was given. */
  readonly wires: FakeWire[] = [];

  /** Stands in for msfs-wire.ts: give it to the link as its `wire` option. */
  readonly wire: OpenWire = async (target, options = {}) => {
    this.wireTargets.push(target);
    this.wireOptions.push(options);
    if (this.holdWires) {
      // As the real wire does: the wait ends when the connection is made, or at once when the attempt is given up.
      const givenUp = await new Promise<boolean>((resolve) => {
        this.held.push(() => resolve(false));
        if (!this.wiresIgnoreGivingUp) options.signal?.addEventListener('abort', () => resolve(true), { once: true });
      });
      if (givenUp) {
        this.wiresGivenUp += 1;
        throw new WireUnreachable('given up', 'ABORT_ERR');
      }
    }
    if (!this.reachable) throw new WireUnreachable(`connect ${this.unreachableCode}`, this.unreachableCode);
    const wire = new FakeWire(target, 40_001 + this.wires.length, options);
    this.wires.push(wire);
    return wire;
  };

  readonly api: SimConnectApi = {
    open: (name, protocol, options) => {
      this.opens.push({ name, protocol, options });
      const succeed = (): { recvOpen: { applicationName: string; applicationVersionMajor: number; applicationVersionMinor: number; applicationBuildMajor: number }; handle: FakeHandle } => {
        const handle = new FakeHandle(this);
        this.handles.push(handle);
        return { recvOpen: { applicationName: this.applicationName, applicationVersionMajor: 1, applicationVersionMinor: 9, applicationBuildMajor: 37 }, handle };
      };
      if (this.hanging) {
        return new Promise((resolve) => {
          this.hung.push(() => {
            const opened = succeed();
            resolve(opened);
            return opened.handle;
          });
        });
      }
      if (!this.running) return Promise.reject(new Error('connect ECONNREFUSED'));
      return Promise.resolve(succeed());
    },
    Protocol: { KittyHawk: 5 },
    SimConnectDataType: { FLOAT64, STRING32, STRING256 },
    SimConnectPeriod: { NEVER, SECOND, VISUAL_FRAME },
    SimConnectConstants: { OBJECT_ID_USER: 0 },
    SimObjectType: { AIRCRAFT: TYPE_AIRCRAFT, HELICOPTER: TYPE_HELICOPTER },
    RawBuffer: FakeRawBuffer,
  };

  /** The connection in use: the last one opened. */
  get handle(): FakeHandle {
    const handle = this.handles.at(-1);
    if (!handle) throw new Error('no connection has been opened');
    return handle;
  }

  /** A rendered frame: the per-frame data goes out. */
  frame(): void {
    for (const handle of this.handles) handle.deliver(VISUAL_FRAME);
  }

  /** A second passes: the once-a-second data goes out. */
  second(): void {
    for (const handle of this.handles) handle.deliver(SECOND);
  }
}
