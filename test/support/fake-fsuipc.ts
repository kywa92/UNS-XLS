/**
 * Stand-ins for FSUIPC, for the tests of its link.
 *
 * `FsuipcTable` is FSUIPC's table of 65,536 bytes, filled from a sample of the
 * built-in flight model by the scalings of FSUIPC's own documents ("FSUIPC4
 * Offsets Status", 4.963, and "FSUIPC for Programmers"). It is written from
 * those documents and not from src/host/simlink/fsuipc-values.ts, so that a
 * value which that file reads from the wrong place, or by the wrong scale, or
 * with the wrong sign, comes out wrong in a test. Like FSUIPC it moves the
 * heading bug when a value is set at its place, or when the simulator's
 * control for it is sent, and for nothing else.
 *
 * `FakeBridge` is the bridge (bridge/fsuipc-bridge.cs) as the link sees it: a
 * TCP server that answers its lines out of such a table. The real bridge, with
 * a stand-in for FSUIPC behind it that uses Windows' own calls, is tested by
 * test/fsuipc-windows.test.ts (npm run check:windows).
 *
 * None of it has been held against a real FSUIPC.
 */

import type { AddressInfo, Server, Socket } from 'node:net';
import { createServer } from 'node:net';

import type { FlightModel } from '../../src/core/sim/flight-model.ts';
import type { OtherAircraft, OwnshipSample } from '../../src/core/sim/types.ts';

const METRES_PER_FOOT = 0.3048;
const MPS_PER_KNOT = 1852 / 3600;
const RAD = Math.PI / 180;

export class FsuipcTable {
  readonly bytes = Buffer.alloc(65_536);
  /** How FSUIPC makes whole degrees of what is set at the heading bug's place: its documents do not say. The worse of the two is the usual one here. */
  rounding: 'down' | 'nearest' = 'down';
  /** Told of every heading that is set from outside, in whole degrees, as the simulator then has it. */
  onHeadingBug: ((degrees: number) => void) | null = null;
  /** Every value that was set, as it came. */
  readonly writes: Array<{ offset: number; bytes: Buffer }> = [];

  constructor() {
    // As FSUIPC 5.151 in Prepar3D v4.5 was seen to write it into its log: 00 00 51 51, 0C 00 DE FA.
    this.about(0x5151_0000, 12, 45);
  }

  /** What FSUIPC says of itself: its version, the simulator's kind, and the simulator's release. */
  about(version: number, kind: number, release: number): void {
    this.bytes.writeUInt32LE(version >>> 0, 0x3304);
    this.bytes.writeUInt16LE(kind, 0x3308);
    this.bytes.writeUInt16LE(0xfade, 0x330a);
    this.bytes.writeUInt8(release, 0x3124);
  }

  text(offset: number, size: number, text: string): void {
    this.bytes.fill(0, offset, offset + size);
    this.bytes.write(text, offset, size - 1, 'latin1');
  }

  /** The aircraft, as FSUIPC has it. */
  aircraft(sample: OwnshipSample): void {
    const b = this.bytes;
    // Latitude: 90 degrees are 10,001,750 metres in the upper half. Longitude: a circle is the whole of 64 bits.
    b.writeBigInt64LE(BigInt(Math.round((sample.lat * 10_001_750 * 65_536 * 65_536) / 90)), 0x0560);
    b.writeBigInt64LE(BigInt(Math.round((sample.lon / 360) * 2 ** 64)), 0x0568);
    b.writeBigInt64LE(BigInt(Math.round(sample.altitudeFt * METRES_PER_FOOT * 2 ** 32)), 0x0570);
    // Pitch up and bank right are negative.
    b.writeInt32LE(Math.round((-(sample.pitchDeg ?? 0) / 360) * 2 ** 32), 0x0578);
    b.writeInt32LE(Math.round((-(sample.bankDeg ?? 0) / 360) * 2 ** 32), 0x057c);
    b.writeUInt32LE(Math.round((sample.headingTrue / 360) * 2 ** 32) % 2 ** 32, 0x0580);
    b.writeInt32LE(Math.round((sample.altitudeFt - (sample.heightFt ?? 0)) * METRES_PER_FOOT * 256), 0x0020);
    // West is negative: true less magnetic.
    const variation = ((sample.headingTrue - sample.headingMag + 540) % 360) - 180;
    b.writeInt16LE(Math.round((variation * 65_536) / 360), 0x02a0);
    b.writeInt32LE(Math.round(sample.groundSpeedKt * MPS_PER_KNOT * 65_536), 0x02b4);
    b.writeInt32LE(Math.round((sample.tasKt ?? 0) * 128), 0x02b8);
    b.writeInt32LE(Math.round((sample.iasKt ?? 0) * 128), 0x02bc);
    b.writeInt32LE(Math.round((((sample.verticalSpeedFpm ?? 0) * METRES_PER_FOOT) / 60) * 256), 0x02c8);
    b.writeUInt16LE(Math.round((sample.mach ?? 0) * 20_480), 0x11c6);
    const feetPerSecond = (sample.groundSpeedKt * MPS_PER_KNOT) / METRES_PER_FOOT;
    b.writeDoubleLE(feetPerSecond * Math.cos(sample.trackTrue * RAD), 0x3190); // Z: north
    b.writeDoubleLE(feetPerSecond * Math.sin(sample.trackTrue * RAD), 0x3198); // X: east
    b.writeDoubleLE((((sample.trackTrue - variation + 360) % 360) * Math.PI) / 180, 0x6040);
    b.writeUInt16LE(sample.onGround ? 1 : 0, 0x0366);
    b.writeUInt16LE(sample.paused ? 1 : 0, 0x0264);
    b.writeUInt16LE(Math.round(sample.windKt ?? 0), 0x0e90);
    b.writeUInt16LE(Math.round(((sample.windFromTrue ?? 0) * 65_536) / 360) % 65_536, 0x0e92);
    b.writeDoubleLE((sample.windKt ?? 0) * MPS_PER_KNOT, 0x3488);
    b.writeDoubleLE(sample.windFromTrue ?? 0, 0x3490);
    if (sample.simTime !== null) this.time(sample.simTime);
    // FSUIPC counts every word that the simulator has for it.
    b.writeUInt16LE((b.readUInt16LE(0x337e) + 1) % 65_536, 0x337e);
  }

  /** The date and time in UTC, and how fast it runs. */
  time(utc: number, rate: number = 1): void {
    const date = new Date(utc);
    this.bytes.writeUInt8(date.getUTCHours(), 0x023b);
    this.bytes.writeUInt8(date.getUTCMinutes(), 0x023c);
    this.bytes.writeUInt8(date.getUTCSeconds(), 0x023a);
    this.bytes.writeUInt8(date.getUTCDate(), 0x023d);
    this.bytes.writeUInt8(date.getUTCMonth() + 1, 0x0242);
    this.bytes.writeUInt16LE(date.getUTCFullYear(), 0x0240);
    this.bytes.writeUInt16LE(Math.round(rate * 256), 0x0c1a);
  }

  /** The autopilot and its heading bug. */
  autopilot(engaged: boolean, headingMode: boolean, bugMag: number): void {
    this.bytes.writeUInt32LE(engaged ? 1 : 0, 0x07bc);
    this.bytes.writeUInt32LE(headingMode ? 1 : 0, 0x07c8);
    // Whole degrees, as the simulator keeps them, by a division that leaves off what is over.
    this.bytes.writeUInt16LE(Math.floor(((Math.round(bugMag) % 360) * 65_536) / 360), 0x07cc);
  }

  radios({ com1 = 0x1800, com2 = 0x1800, nav1 = 0x0800, nav2 = 0x0800, adf = 0, adfExtended = 0, transponder = 0x1200 } = {}): void {
    this.bytes.writeUInt16LE(com1, 0x034e);
    this.bytes.writeUInt16LE(com2, 0x3118);
    this.bytes.writeUInt16LE(nav1, 0x0350);
    this.bytes.writeUInt16LE(nav2, 0x0352);
    this.bytes.writeUInt16LE(adf, 0x034c);
    this.bytes.writeUInt16LE(adfExtended, 0x0356);
    this.bytes.writeUInt16LE(transponder, 0x0354);
  }

  /** The two tables of other aircraft: 96 places of 40 bytes each, behind 128 bytes that say so. */
  others(others: readonly (Pick<OtherAircraft, 'id' | 'lat' | 'lon' | 'altitudeFt' | 'onGround'> & { headingTrue?: number; groundSpeedKt?: number; name?: string })[]): void {
    for (const [area, ground] of [[0xe000, true], [0xf000, false]] as const) {
      this.bytes.fill(0, area, area + 0x80 + 96 * 40);
      this.bytes.writeUInt16LE(40, area);
      this.bytes.writeUInt16LE(96, area + 2);
      others.filter(({ onGround }) => onGround === ground).slice(0, 96).forEach((other, index) => {
        const at = area + 0x80 + index * 40;
        this.bytes.writeUInt32LE(other.id >>> 0, at);
        this.bytes.writeFloatLE(other.lat, at + 4);
        this.bytes.writeFloatLE(other.lon, at + 8);
        this.bytes.writeFloatLE(other.altitudeFt ?? 0, at + 12);
        this.bytes.writeUInt16LE(Math.round(((other.headingTrue ?? 0) * 65_536) / 360) % 65_536, at + 16);
        this.bytes.writeUInt16LE(Math.round(other.groundSpeedKt ?? 0), at + 18);
        this.bytes.write((other.name ?? 'N123AB').slice(0, 14), at + 22, 'latin1');
        this.bytes.writeUInt8(ground ? 0x81 : 0x8c, at + 37);
      });
    }
  }

  /** Everything about an aircraft of the flight model, in the air or on the ground. */
  model(sample: OwnshipSample, model: FlightModel): void {
    this.aircraft(sample);
    this.autopilot(true, model.headingMode, model.headingBugMag);
  }

  /** A value is set from outside. */
  set(offset: number, bytes: Buffer): void {
    this.writes.push({ offset, bytes: Buffer.from(bytes) });
    if (offset === 0x07cc && bytes.length === 2) {
      const degrees = (bytes.readUInt16LE(0) * 360) / 65_536;
      this.bugFrom((this.rounding === 'down' ? Math.floor(degrees) : Math.round(degrees)) % 360);
    } else if (offset === 0x3110 && bytes.length === 8) {
      if (bytes.readInt32LE(0) === 66_042) this.bugFrom(bytes.readInt32LE(4) % 360);
    } else {
      bytes.copy(this.bytes, offset);
    }
  }

  private bugFrom(degrees: number): void {
    this.bytes.writeUInt16LE(Math.floor((degrees * 65_536) / 360), 0x07cc);
    this.onHeadingBug?.(degrees);
  }
}

export class FakeBridge {
  readonly table = new FsuipcTable();
  /** Why FSUIPC gives no answer. Null: it answers. */
  fault: string | null = null;
  /** Every question is kept this long before it is answered. */
  delayMs = 0;
  /** What the bridge says first. */
  greeting: string | null = 'UNS-XLS-FSUIPC 1';
  /** Changes what goes out, for a bridge that is none. */
  spoil: ((answer: string) => string) | null = null;
  /** The questions, without their numbers. */
  readonly questions: string[] = [];
  connections = 0;

  private readonly server: Server;
  private readonly sockets = new Set<Socket>();

  constructor() {
    this.server = createServer((socket) => this.serve(socket));
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  listen(port: number = 0): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '127.0.0.1', () => resolve());
    });
  }

  /** End every connection, and go on listening. */
  hangUp(): void {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
  }

  /** End every connection as Windows does for a program that is stopped: without a goodbye. */
  reset(): void {
    for (const socket of this.sockets) socket.resetAndDestroy();
    this.sockets.clear();
  }

  close(): Promise<void> {
    this.hangUp();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  get open(): number {
    return this.sockets.size;
  }

  private serve(socket: Socket): void {
    this.connections += 1;
    this.sockets.add(socket);
    // What is still to be answered goes with the connection: left alone, it would keep the test's process waiting for it.
    const waiting = new Set<ReturnType<typeof setTimeout>>();
    socket.on('close', () => {
      this.sockets.delete(socket);
      for (const timer of waiting) clearTimeout(timer);
    });
    socket.on('error', () => socket.destroy());
    socket.setNoDelay(true);
    if (this.greeting !== null) socket.write(`${this.greeting}\n`);
    let rest = '';
    socket.setEncoding('latin1');
    socket.on('data', (text: string) => {
      const lines = (rest + text).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        const answer = this.answer(line);
        const send = (): void => {
          if (!socket.destroyed) socket.write(`${this.spoil === null ? answer : this.spoil(answer)}\n`);
        };
        if (this.delayMs > 0) waiting.add(setTimeout(send, this.delayMs));
        else send();
      }
    });
  }

  private answer(line: string): string {
    const [word = '', id = '0', ...items] = line.split(' ');
    this.questions.push([word, ...items].join(' '));
    if (this.fault !== null) return `fail ${id} ${this.fault}`;
    if (word === 'read') {
      const parts = items.map((item) => {
        const [offset = '', size = ''] = item.split(':');
        const at = Number.parseInt(offset, 16);
        return this.table.bytes.subarray(at, at + Number(size));
      });
      return `data ${id} ${Buffer.concat(parts).toString('hex').toUpperCase()}`;
    }
    if (word === 'write') {
      for (const item of items) {
        const [offset = '', value = ''] = item.split(':');
        this.table.set(Number.parseInt(offset, 16), Buffer.from(value, 'hex'));
      }
      return `done ${id}`;
    }
    return `fail ${id} bad-request`;
  }
}
