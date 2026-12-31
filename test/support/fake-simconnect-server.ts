/**
 * A stand-in for the simulator's end of a SimConnect connection: a TCP server
 * on this computer that speaks enough of SimConnect's wire protocol for the
 * real `node-simconnect` package to open a connection, register data
 * definitions, ask for data and subscribe to a system event. It answers with
 * data blocks built from a table of values, and can also close, go quiet,
 * refuse a variable, or send bytes that are not SimConnect at all. It takes
 * the calls that set the heading bug as well (an event given a number and
 * sent, a variable written), and moves its heading bug for those that MSFS
 * moves it for.
 *
 * It is there so that the MSFS link can be run through the real package on a
 * computer that has no simulator (test/msfs-package.test.ts). The stand-in for
 * the package itself (fake-simconnect.ts) cannot show what the real package
 * does with a connection; this can.
 *
 * Where the layouts come from: the package's own source, version 4.2.1 (what
 * it writes when the link calls it, and what it expects to read). So a test
 * that passes here shows that the link and the package agree with each other.
 * It cannot show that MSFS agrees with either of them.
 *
 *   From the client, 16 bytes and then the contents:
 *     0  size of the whole packet      4  protocol
 *     8  0xF0000000 + the call         12 the number of this packet (the "send id")
 *   To the client, 12 bytes and then the contents:
 *     0  size of the whole packet      4  protocol       8  what it is
 *
 * Numbers are little-endian. Text has a fixed length, in Latin-1, filled up with zeros.
 */

import type { AddressInfo, Server, Socket } from 'node:net';
import { createServer } from 'node:net';

import type { FakeOther, FakeWrite } from './fake-simconnect.ts';
import { DEMO_SIMVARS, headingBugFromEvent, objectsOf } from './fake-simconnect.ts';

// What the client sends: the calls of SimConnect this stand-in understands.
export const CALL_OPEN = 0x01;
export const CALL_MAP_CLIENT_EVENT = 0x04;
export const CALL_TRANSMIT_CLIENT_EVENT = 0x05;
export const CALL_ADD_TO_DATA_DEFINITION = 0x0c;
export const CALL_REQUEST_DATA_ON_SIM_OBJECT = 0x0e;
export const CALL_REQUEST_DATA_ON_SIM_OBJECT_TYPE = 0x0f;
export const CALL_SET_DATA_ON_SIM_OBJECT = 0x10;
export const CALL_SUBSCRIBE_TO_SYSTEM_EVENT = 0x17;
export const CALL_TRANSMIT_CLIENT_EVENT_EX = 0x44;

// What the simulator sends.
export const RECV_EXCEPTION = 1;
export const RECV_OPEN = 2;
export const RECV_QUIT = 3;
export const RECV_EVENT = 4;
export const RECV_SIMOBJECT_DATA = 8;
export const RECV_SIMOBJECT_DATA_BYTYPE = 9;

const FLOAT64 = 4;
const STRING32 = 6;
const STRING256 = 9;
const NEVER = 0;
const VISUAL_FRAME = 2;
const SECOND = 4;
const NAME_UNRECOGNIZED = 7;
/** The group a system event arrives in. */
const UNKNOWN_GROUP = 0xffff_ffff;

export interface WireDatum {
  name: string;
  units: string;
  type: number;
  epsilon: number;
  datumId: number;
}

export interface WireRequest {
  requestId: number;
  definitionId: number;
  objectId: number;
  period: number;
  flags: number;
  origin: number;
  interval: number;
  limit: number;
}

function text(from: Buffer, at: number, length: number): string {
  const slice = from.subarray(at, at + length);
  const end = slice.indexOf(0);
  return slice.toString('latin1', 0, end < 0 ? slice.length : end);
}

function fixedText(value: string, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  bytes.write(value.slice(0, length - 1), 'latin1');
  return bytes;
}

function numbers(...values: number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32LE(value >>> 0, index * 4));
  return bytes;
}

/** One connection, as the simulator sees it. */
export class WireClient {
  /** The call of every packet the client has sent, in order. */
  readonly calls: number[] = [];
  /** The number the client gave each packet. They count up from zero. */
  readonly sendIds: number[] = [];
  /** Packets that are not one of the calls above. The link must never send one. */
  readonly otherCalls: number[] = [];
  /** Every call that changed something in the simulator, in order. Empty unless the unit set the heading bug. */
  readonly writes: FakeWrite[] = [];
  /** The events the client has given a number, by that number. */
  readonly events = new Map<number, string>();
  /** What was wrong with what the client sent, if anything was. */
  readonly faults: string[] = [];
  opened: { name: string; protocol: number; alias: string; major: number; minor: number; buildMajor: number; buildMinor: number } | null = null;
  readonly definitions = new Map<number, WireDatum[]>();
  /** The requests for data that are running. One that was stopped (asked for with period NEVER) is no longer here. */
  requests: WireRequest[] = [];
  readonly systemEvents: Array<{ id: number; name: string }> = [];
  /** The requests for the objects near, oldest first. */
  readonly nearRequests: Array<{ requestId: number; definitionId: number; radius: number; type: number }> = [];
  /** True once the connection is gone, whichever side ended it. */
  closed = false;

  private readonly owner: FakeSimConnectServer;
  private readonly socket: Socket;
  private pending: Buffer = Buffer.alloc(0);
  private protocol = 0;

  constructor(owner: FakeSimConnectServer, socket: Socket) {
    this.owner = owner;
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => this.take(chunk));
    socket.on('close', () => {
      this.closed = true;
    });
    socket.on('error', () => {
      // The other end went away; 'close' follows.
    });
  }

  private take(chunk: Buffer): void {
    this.pending = Buffer.concat([this.pending, chunk]);
    while (this.pending.length >= 4) {
      const size = this.pending.readInt32LE(0);
      if (size < 16 || size > 65_536) {
        this.faults.push(`a packet that says it is ${size} bytes long`);
        this.socket.destroy();
        return;
      }
      if (this.pending.length < size) return;
      const packet = this.pending.subarray(0, size);
      this.pending = this.pending.subarray(size);
      this.packet(packet);
    }
  }

  private packet(packet: Buffer): void {
    const protocol = packet.readInt32LE(4);
    const marked = packet.readUInt32LE(8);
    const sendId = packet.readInt32LE(12);
    const body = packet.subarray(16);
    if (marked >>> 28 !== 0xf) this.faults.push(`a call marked ${marked.toString(16)}`);
    const call = marked & 0x0fff_ffff;
    this.calls.push(call);
    this.sendIds.push(sendId);

    switch (call) {
      case CALL_OPEN: {
        if (body.length !== 280) this.faults.push(`an opening packet of ${body.length} bytes`);
        this.protocol = protocol;
        this.opened = {
          name: text(body, 0, 256),
          protocol,
          alias: text(body, 261, 3),
          major: body.readUInt32LE(264),
          minor: body.readUInt32LE(268),
          buildMajor: body.readUInt32LE(272),
          buildMinor: body.readUInt32LE(276),
        };
        if (this.owner.answering) {
          const version = this.owner.version;
          this.send(RECV_OPEN, Buffer.concat([fixedText(this.owner.applicationName, 256), numbers(version[0], version[1], version[2], 0, 12, 2, 282_174, 999, 0, 0)]));
        }
        break;
      }
      case CALL_ADD_TO_DATA_DEFINITION: {
        if (body.length !== 528) this.faults.push(`a data definition packet of ${body.length} bytes`);
        const definitionId = body.readUInt32LE(0);
        const datum: WireDatum = { name: text(body, 4, 256), units: text(body, 260, 256), type: body.readUInt32LE(516), epsilon: body.readFloatLE(520), datumId: body.readUInt32LE(524) };
        if (this.owner.unknown.has(datum.name)) {
          // The simulator answers with an exception that carries the number of the packet, and leaves the variable out.
          this.send(RECV_EXCEPTION, numbers(NAME_UNRECOGNIZED, sendId, 2));
        } else {
          this.definitions.set(definitionId, [...(this.definitions.get(definitionId) ?? []), datum]);
        }
        break;
      }
      case CALL_REQUEST_DATA_ON_SIM_OBJECT: {
        if (body.length !== 32) this.faults.push(`a data request packet of ${body.length} bytes`);
        const at = (index: number): number => body.readUInt32LE(index * 4);
        // A request under a number that is in use takes the place of the one before; with the period NEVER it only ends it.
        this.requests = this.requests.filter((request) => request.requestId !== at(0));
        if (at(3) !== NEVER) this.requests.push({ requestId: at(0), definitionId: at(1), objectId: at(2), period: at(3), flags: at(4), origin: at(5), interval: at(6), limit: at(7) });
        break;
      }
      case CALL_REQUEST_DATA_ON_SIM_OBJECT_TYPE: {
        if (body.length !== 16) this.faults.push(`a request for the objects near of ${body.length} bytes`);
        const request = { requestId: body.readUInt32LE(0), definitionId: body.readUInt32LE(4), radius: body.readUInt32LE(8), type: body.readUInt32LE(12) };
        this.nearRequests.push(request);
        this.answerNear(request);
        break;
      }
      case CALL_MAP_CLIENT_EVENT: {
        if (body.length !== 260) this.faults.push(`a packet to give an event a number of ${body.length} bytes`);
        const name = text(body, 4, 256);
        if (this.owner.unknownEvents.has(name)) this.send(RECV_EXCEPTION, numbers(NAME_UNRECOGNIZED, sendId, 2));
        else this.events.set(body.readUInt32LE(0), name);
        break;
      }
      case CALL_TRANSMIT_CLIENT_EVENT: {
        if (body.length !== 20) this.faults.push(`an event packet of ${body.length} bytes`);
        const at = (index: number): number => body.readUInt32LE(index * 4);
        const event = this.events.get(at(1)) ?? `(no event has the number ${at(1)})`;
        this.writes.push({ call: 'transmitClientEvent', event, object: at(0), value: at(2), group: at(3), flags: at(4) });
        this.owner.event(event, at(2), 0);
        break;
      }
      case CALL_TRANSMIT_CLIENT_EVENT_EX: {
        if (body.length !== 36) this.faults.push(`an event packet with more values of ${body.length} bytes`);
        const at = (index: number): number => body.readUInt32LE(index * 4);
        const event = this.events.get(at(1)) ?? `(no event has the number ${at(1)})`;
        this.writes.push({ call: 'transmitClientEventEx', event, object: at(0), value: at(4), index: at(5), group: at(2), flags: at(3) });
        this.owner.event(event, at(4), at(5));
        break;
      }
      case CALL_SET_DATA_ON_SIM_OBJECT: {
        // The definition, the object, how it is laid out, how many, how long each is, and then the values.
        const at = (index: number): number => body.readUInt32LE(index * 4);
        const datums = this.definitions.get(at(0)) ?? [];
        const datum = datums[0];
        if (body.length !== 28 || at(2) !== 0 || at(3) !== 1 || at(4) !== 8 || datums.length !== 1 || datum === undefined) {
          this.faults.push(`a packet that writes a value, of ${body.length} bytes, for a definition of ${datums.length} variables`);
          break;
        }
        const value = body.readDoubleLE(20);
        this.writes.push({ call: 'setDataOnSimObject', variable: datum.name, units: datum.units, object: at(1), value });
        this.owner.written(datum.name, value);
        break;
      }
      case CALL_SUBSCRIBE_TO_SYSTEM_EVENT: {
        if (body.length !== 260) this.faults.push(`a system event packet of ${body.length} bytes`);
        this.systemEvents.push({ id: body.readUInt32LE(0), name: text(body, 4, 256) });
        break;
      }
      default:
        this.otherCalls.push(call);
    }
  }

  /** Send one packet of the simulator's. */
  send(what: number, body: Buffer = Buffer.alloc(0)): void {
    if (this.closed) return;
    const head = Buffer.alloc(12);
    head.writeInt32LE(12 + body.length, 0);
    head.writeInt32LE(this.protocol, 4);
    head.writeInt32LE(what, 8);
    this.socket.write(Buffer.concat([head, body]));
  }

  /** Send bytes exactly as given: for what a simulator would never send. */
  raw(bytes: Buffer): void {
    if (!this.closed) this.socket.write(bytes);
  }

  /** The data of every request with this period, as one buffer of whole packets. */
  dataFor(period: number): Buffer {
    const packets: Buffer[] = [];
    for (const request of this.requests) {
      if (request.period !== period) continue;
      const datums = this.definitions.get(request.definitionId) ?? [];
      const parts: Buffer[] = [numbers(request.requestId, 1, request.definitionId, 0, 1, 1, datums.length)];
      for (const datum of datums) {
        const value = this.owner.values[datum.name];
        if (datum.type === FLOAT64) {
          const part = Buffer.alloc(8);
          part.writeDoubleLE(typeof value === 'number' ? value : 0);
          parts.push(part);
        } else {
          parts.push(fixedText(typeof value === 'string' ? value : '', datum.type === STRING32 ? 32 : datum.type === STRING256 ? 256 : 8));
        }
      }
      const body = Buffer.concat(parts);
      const head = Buffer.alloc(12);
      head.writeInt32LE(12 + body.length, 0);
      head.writeInt32LE(this.protocol, 4);
      head.writeInt32LE(RECV_SIMOBJECT_DATA, 8);
      packets.push(head, body);
    }
    return Buffer.concat(packets);
  }

  deliver(period: number): void {
    const data = this.dataFor(period);
    if (data.length > 0) this.raw(data);
  }

  /** One packet for each object of the kind that was asked for: which it is, and which of how many. */
  private answerNear({ requestId, definitionId, type }: { requestId: number; definitionId: number; type: number }): void {
    const datums = this.definitions.get(definitionId) ?? [];
    const objects = objectsOf(type, this.owner.others, this.owner.values);
    objects.forEach(({ id, values }, index) => {
      const data = Buffer.alloc(datums.length * 8);
      datums.forEach(({ name }, at) => data.writeDoubleLE(Number(values[name] ?? 0), at * 8));
      this.send(RECV_SIMOBJECT_DATA_BYTYPE, Buffer.concat([numbers(requestId, id, definitionId, 0, index + 1, objects.length, datums.length), data]));
    });
  }

  /** A system event the client subscribed to, with its value. */
  event(name: string, data: number): void {
    for (const event of this.systemEvents) if (event.name === name) this.send(RECV_EVENT, numbers(UNKNOWN_GROUP, event.id, data));
  }

  /** An exception about one of the client's packets, as the simulator sends when it refuses something. */
  exception(exception: number, sendId: number, index: number = 0): void {
    this.send(RECV_EXCEPTION, numbers(exception, sendId, index));
  }

  /** End the connection from the simulator's side, without a word. */
  drop(): void {
    this.socket.destroy();
  }

  /** Close the connection as a program that is shutting down does: what was sent still goes out, then the end. */
  end(): void {
    this.socket.end();
  }
}

export class FakeSimConnectServer {
  values: Record<string, number | string> = { ...DEMO_SIMVARS };
  /** The other aircraft there are. */
  others: FakeOther[] = [];
  /** Variables this simulator does not know. */
  unknown = new Set<string>();
  /** Events this simulator does not know. */
  unknownEvents = new Set<string>();
  /** When false, the aircraft's own panel overrules the simulator's heading bug: events and writes arrive and change nothing. */
  takesHeadingBug = true;
  /** Every event that arrived for the user's aircraft, as its name and its two values. */
  readonly eventsReceived: Array<{ event: string; value: number; index: number }> = [];
  /** Called when the heading bug has been set, by an event or by a write. */
  onHeadingBug: ((degrees: number) => void) | null = null;
  /** When false, a client's opening is never answered: something is listening, but it is not SimConnect. */
  answering = true;
  /** What the simulator calls itself, and its version. MSFS 2024 is `SunRise`. */
  applicationName = 'SunRise';
  version: [number, number, number] = [1, 9, 37];
  /** Called with every connection as it arrives, before anything is read from it. */
  onClient: ((client: WireClient) => void) | null = null;
  readonly clients: WireClient[] = [];

  private server: Server | null = null;
  private sockets = new Set<Socket>();
  private listeningOn = 0;

  /**
   * Start listening on this computer. Give a port to take that one; otherwise
   * the system picks. Give a name instead to listen on a pipe (on Windows) or
   * a socket file (elsewhere), as MSFS does for programs on its own computer.
   */
  async listen(where: number | string = 0): Promise<void> {
    const server = createServer((socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      const client = new WireClient(this, socket);
      this.clients.push(client);
      this.onClient?.(client);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      if (typeof where === 'string') server.listen(where, () => resolve());
      else server.listen(where, '127.0.0.1', () => resolve());
    });
    this.server = server;
    this.listeningOn = typeof where === 'string' ? 0 : (server.address() as AddressInfo).port;
  }

  get port(): number {
    return this.listeningOn;
  }

  /** The connection in use: the last one that arrived. */
  get client(): WireClient {
    const client = this.clients.at(-1);
    if (!client) throw new Error('nothing has connected');
    return client;
  }

  /** Connections that are still open. */
  get open(): WireClient[] {
    return this.clients.filter((client) => !client.closed);
  }

  /** A rendered frame: the per-frame data goes out. */
  frame(): void {
    for (const client of this.clients) client.deliver(VISUAL_FRAME);
  }

  /** A second passes: the once-a-second data goes out. */
  second(): void {
    for (const client of this.clients) client.deliver(SECOND);
  }

  /** An event has arrived. The ones that set the heading bug do, as MSFS has them; an aircraft's own events are for the test to act on. */
  event(name: string, value: number, index: number): void {
    this.eventsReceived.push({ event: name, value, index });
    const degrees = headingBugFromEvent(name, value);
    if (!this.takesHeadingBug || degrees === null) return;
    this.values['AUTOPILOT HEADING LOCK DIR'] = degrees;
    this.onHeadingBug?.(degrees);
  }

  /** A variable has been written. */
  written(name: string, value: number): void {
    if (name === 'AUTOPILOT HEADING LOCK DIR' && !this.takesHeadingBug) return;
    this.values[name] = value;
    if (name === 'AUTOPILOT HEADING LOCK DIR') this.onHeadingBug?.(value);
  }

  /** The simulator is paused or runs on again. */
  pause(on: boolean): void {
    for (const client of this.clients) client.event('Pause', on ? 1 : 0);
  }

  /** The simulator says goodbye, as MSFS does when it is closed. */
  quit(): void {
    for (const client of this.clients) client.send(RECV_QUIT);
  }

  /** Stop listening and end every connection: the simulator is gone. */
  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const socket of this.sockets) socket.destroy();
    if (server !== null) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
