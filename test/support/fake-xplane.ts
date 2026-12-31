/**
 * A stand-in for X-Plane's UDP interface, for the link tests: it listens on a
 * port of this computer, notes what it is asked for, and answers with packets
 * built here by hand.
 *
 * It is a second, independent writing of those layouts: the link's own packet
 * code is not used to build anything here. What neither can show is that the
 * layouts are right. Only a real X-Plane can.
 */

import type { Socket } from 'node:dgram';
import { createSocket } from 'node:dgram';

export interface FakeAircraft {
  lat: number;
  lon: number;
  elevationM: number;
  aglM: number;
  pitch: number;
  headingTrue: number;
  roll: number;
  /** Velocity over the ground, metres a second. */
  east: number;
  up: number;
  south: number;
}

export interface Subscription {
  hz: number;
  index: number;
  name: string;
}

/** A position packet: 69 bytes. */
export function rposPacket(aircraft: FakeAircraft, fifthByte: number = 0x34): Buffer {
  const packet = Buffer.alloc(69);
  packet.write('RPOS', 0, 'latin1');
  packet.writeUInt8(fifthByte, 4);
  packet.writeDoubleLE(aircraft.lon, 5);
  packet.writeDoubleLE(aircraft.lat, 13);
  packet.writeDoubleLE(aircraft.elevationM, 21);
  packet.writeFloatLE(aircraft.aglM, 29);
  packet.writeFloatLE(aircraft.pitch, 33);
  packet.writeFloatLE(aircraft.headingTrue, 37);
  packet.writeFloatLE(aircraft.roll, 41);
  packet.writeFloatLE(aircraft.east, 45);
  packet.writeFloatLE(aircraft.up, 49);
  packet.writeFloatLE(aircraft.south, 53);
  // The three rotation rates that end the packet stay at zero.
  return packet;
}

/** A dataref packet: `RREF`, one more byte, then pairs of index and value. */
export function rrefPacket(pairs: ReadonlyArray<readonly [number, number]>, fifthByte: number = 0x2c): Buffer {
  const packet = Buffer.alloc(5 + pairs.length * 8);
  packet.write('RREF', 0, 'latin1');
  packet.writeUInt8(fifthByte, 4);
  pairs.forEach(([index, value], position) => {
    packet.writeInt32LE(index, 5 + position * 8);
    packet.writeFloatLE(value, 9 + position * 8);
  });
  return packet;
}

/** A discovery beacon. */
export function beaconPacket(options: { port: number; version?: number; role?: number; application?: number; computer?: string; minor?: number }): Buffer {
  const name = Buffer.from(`${options.computer ?? 'SIM-PC'}\0`, 'latin1');
  const minor = options.minor ?? 2;
  const packet = Buffer.alloc(21 + name.length + (minor >= 2 ? 2 : 0));
  packet.write('BECN\0', 0, 'latin1');
  packet.writeUInt8(1, 5);
  packet.writeUInt8(minor, 6);
  packet.writeInt32LE(options.application ?? 1, 7);
  packet.writeInt32LE(options.version ?? 120405, 11);
  packet.writeUInt32LE(options.role ?? 1, 15);
  packet.writeUInt16LE(options.port, 19);
  name.copy(packet, 21);
  if (minor >= 2) packet.writeUInt16LE(48_000, 21 + name.length);
  return packet;
}

/** The aircraft of test/support/sim.ts, as X-Plane would describe it: east at 77.17 m/s with 10.29 m/s of drift to the south. */
export const DEMO_AIRCRAFT: FakeAircraft = {
  lat: 33 + 56.5 / 60,
  lon: -(117 + 12.3 / 60),
  elevationM: 2590.8, // 8,500 ft
  aglM: 2286, // 7,500 ft
  pitch: 2.5,
  headingTrue: 90,
  roll: -1.5,
  east: 150 * 0.514444,
  up: 2.54, // 500 ft/min
  south: 20 * 0.514444,
};

/** What the datarefs read, by name. The magnetic heading is 78: variation 12 east. */
export const DEMO_DATAREFS: Readonly<Record<string, number>> = {
  'sim/flightmodel/position/mag_psi': 78,
  'sim/flightmodel/position/true_airspeed': 150 * 0.514444,
  'sim/flightmodel/position/indicated_airspeed': 132,
  'sim/flightmodel/misc/machno': 0.234,
  'sim/weather/aircraft/wind_now_direction_degt': 0,
  'sim/weather/aircraft/wind_now_speed_msc': 20 * 0.514444,
  'sim/flightmodel/failures/onground_any': 0,
  'sim/time/paused': 0,
  'sim/time/sim_speed': 1,
  'sim/time/zulu_time_sec': 20 * 3600 + 15 * 60 + 30, // 20:15:30
  'sim/time/zulu_date_days': 44, // 14 February
  'sim/cockpit2/autopilot/heading_dial_deg_mag_pilot': 77.5,
  'sim/cockpit2/autopilot/heading_status': 2,
  'sim/cockpit2/autopilot/servos_on': 1,
  'sim/cockpit2/autopilot/bank_angle_mode': 5,
  'sim/cockpit2/autopilot/bank_angles_values[0]': 5,
  'sim/cockpit2/autopilot/bank_angles_values[1]': 10,
  'sim/cockpit2/autopilot/bank_angles_values[2]': 15,
  'sim/cockpit2/autopilot/bank_angles_values[3]': 20,
  'sim/cockpit2/autopilot/bank_angles_values[4]': 25,
  'sim/cockpit2/autopilot/bank_angles_values[5]': 30,
  'sim/cockpit2/radios/actuators/com1_frequency_hz_833': 121_500,
  'sim/cockpit2/radios/actuators/com2_frequency_hz_833': 132_555,
  'sim/cockpit2/radios/actuators/nav1_frequency_hz': 11_690,
  'sim/cockpit2/radios/actuators/nav2_frequency_hz': 11_450,
  'sim/cockpit2/radios/actuators/adf1_frequency_hz': 610,
  'sim/cockpit2/radios/actuators/transponder_code': 1200,
  'sim/aircraft/view/acf_ICAO[0]': 'C'.charCodeAt(0),
  'sim/aircraft/view/acf_ICAO[1]': '1'.charCodeAt(0),
  'sim/aircraft/view/acf_ICAO[2]': '7'.charCodeAt(0),
  'sim/aircraft/view/acf_ICAO[3]': '2'.charCodeAt(0),
  'sim/version/xplane_internal_version': 120405,
};

/** A packet of radar data: `RADR`, one more byte, and for each place its longitude, latitude, cloud base and top in metres, cloud ratio and rain ratio. */
export function radrPacket(places: ReadonlyArray<{ lat: number; lon: number; rain: number }>, fifthByte: number = 0): Buffer {
  const packet = Buffer.alloc(5 + places.length * 24);
  packet.write('RADR', 0, 'latin1');
  packet.writeUInt8(fifthByte, 4);
  places.forEach(({ lat, lon, rain }, index) => {
    [lon, lat, 1000, 9000, rain > 0 ? 1 : 0, rain].forEach((value, at) => packet.writeFloatLE(value, 5 + index * 24 + at * 4));
  });
  return packet;
}

export class FakeXPlane {
  aircraft: FakeAircraft = { ...DEMO_AIRCRAFT };
  /** How much falls at a place, and the country that the radar data goes over, line by line and a minute of arc at a time. Null: none is sent. */
  rain: { at: (lat: number, lon: number) => number; south: number; north: number; west: number; east: number } | null = null;
  /** The radar data that was asked for: so many places a frame. */
  radarPoints = 0;
  private walked = 0;
  datarefs: Record<string, number> = { ...DEMO_DATAREFS };
  /** Every request received, oldest first. */
  readonly requests: Array<{ tag: string; text: string; hz?: number; index?: number; name?: string; value?: number }> = [];
  /** When each of them came. */
  readonly times: number[] = [];
  /** Every dataref write received (DREF), oldest first, as it came: the name up to its first zero, and the 4-byte value. */
  readonly writes: Array<{ name: string; value: number; bytes: number }> = [];
  /** Datarefs that take no write: an aircraft whose own panel overrules X-Plane's, or a dataref that can only be read. */
  readonly ignoresWrites = new Set<string>();
  /** Called with every write that is taken, after the dataref has its new value. */
  onWrite: ((name: string, value: number) => void) | null = null;
  /** Called before each round of sending, so that a test can move its aircraft on. */
  beforeSend: (() => void) | null = null;
  /** Lose this many of the writes that arrive next, as a network can. */
  loseWrites = 0;
  /**
   * By how much the time between two answers for a dataref is longer than it was asked for (1: not at all). Each then comes
   * at a moment of its own, counted from the request on. Null: all of them come with every round of sending, to keep the tests short.
   */
  rhythm: number | null = null;

  private socket: Socket | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private client: { address: string; port: number } | null = null;
  private positionRate = 0;
  private subscriptions = new Map<number, Subscription>();
  /** When each of them is to be answered next, if there is a rhythm. */
  private readonly due = new Map<number, number>();
  private silent = false;
  port = 0;

  /** Listen on a free port of this computer, and send what is asked for every `everyMs`. */
  async start(everyMs: number = 10): Promise<void> {
    const socket = createSocket('udp4');
    this.socket = socket;
    socket.on('message', (message, sender) => this.receive(message, sender.address, sender.port));
    await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
    this.port = socket.address().port;
    this.timer = setInterval(() => this.send(), everyMs);
  }

  async stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket) await new Promise<void>((resolve) => socket.close(() => resolve()));
  }

  /** X-Plane quits: nothing more is sent, and what was asked for is forgotten. */
  quit(): void {
    this.silent = true;
    this.forget();
  }

  /** X-Plane is started again. It knows nothing of earlier requests. */
  restart(): void {
    this.silent = false;
  }

  /** X-Plane is busy, as while it loads scenery: nothing is sent, and nothing is forgotten. With false it goes on where it was. */
  stall(busy: boolean): void {
    this.silent = busy;
  }

  /** Forget every request, as a restart does, but keep running. */
  forget(): void {
    this.positionRate = 0;
    this.subscriptions.clear();
    this.radarPoints = 0;
    this.client = null;
  }

  get subscribed(): Subscription[] {
    return [...this.subscriptions.values()];
  }

  get positionRequested(): number {
    return this.positionRate;
  }

  /** Send one packet to whoever is subscribed, as it is. */
  sendRaw(packet: Buffer): void {
    if (this.socket && this.client) this.socket.send(packet, this.client.port, this.client.address);
  }

  private receive(message: Buffer, address: string, port: number): void {
    this.times.push(performance.now());
    const tag = message.toString('latin1', 0, 4);
    if (tag === 'RPOS') {
      const text = message.toString('latin1', 5).replace(/\0.*$/, '');
      this.requests.push({ tag, text });
      this.positionRate = Number(text);
      this.client = { address, port };
    } else if (tag === 'RREF' && message.length === 413) {
      const hz = message.readInt32LE(5);
      const index = message.readInt32LE(9);
      const name = message.toString('latin1', 13).replace(/\0.*$/, '');
      this.requests.push({ tag, text: name, hz, index, name });
      if (hz > 0) this.subscriptions.set(index, { hz, index, name });
      else this.subscriptions.delete(index);
      this.due.set(index, performance.now() + (1000 / Math.max(1, hz)) * (this.rhythm ?? 1));
      this.client = { address, port };
    } else if (tag === 'RADR' && message.readUInt8(4) === 0) {
      const text = message.toString('latin1', 5).replace(/\0.*$/s, '');
      this.requests.push({ tag, text });
      this.radarPoints = Number(text);
      this.client = { address, port };
    } else if (tag === 'DREF' && message.length === 509 && message.readUInt8(4) === 0) {
      // Set a dataref: `DREF`, a zero, the value as a 4-byte float, then the name in 500 bytes.
      const value = message.readFloatLE(5);
      const name = message.toString('latin1', 9).replace(/\0.*$/s, '');
      this.requests.push({ tag, text: name, name, value });
      if (this.loseWrites > 0) {
        this.loseWrites -= 1;
        return;
      }
      this.writes.push({ name, value, bytes: message.length });
      // X-Plane takes a write for a dataref it has and can write, and says nothing either way.
      if (name in this.datarefs && !this.ignoresWrites.has(name)) {
        this.datarefs[name] = value;
        this.onWrite?.(name, value);
      }
    } else {
      this.requests.push({ tag, text: message.toString('latin1', 0, 40) });
    }
  }

  private send(): void {
    if (this.silent || this.socket === null || this.client === null) return;
    this.beforeSend?.();
    if (this.positionRate > 0) this.socket.send(rposPacket(this.aircraft), this.client.port, this.client.address);
    // Datarefs that X-Plane knows, a few to a packet, as it does. One it does not know is simply not answered.
    const pairs: Array<[number, number]> = [];
    const now = performance.now();
    for (const { hz, index, name } of this.subscriptions.values()) {
      if (this.rhythm !== null) {
        const at = this.due.get(index) ?? now;
        if (now < at) continue;
        this.due.set(index, Math.max(now, at + (1000 / hz) * this.rhythm));
      }
      const value = this.datarefs[name];
      if (value !== undefined) pairs.push([index, value]);
    }
    for (let start = 0; start < pairs.length; start += 8) {
      this.socket.send(rrefPacket(pairs.slice(start, start + 8)), this.client.port, this.client.address);
    }
    if (this.rain !== null && this.radarPoints > 0) this.socket.send(radrPacket(this.walk(this.rain, this.radarPoints)), this.client.port, this.client.address);
  }

  /** The next places of the walk: from the south-west corner eastwards, line after line, and from the beginning again. */
  private walk({ at, south, north, west, east }: NonNullable<FakeXPlane['rain']>, count: number): Array<{ lat: number; lon: number; rain: number }> {
    const columns = Math.round((east - west) * 60) + 1;
    const rows = Math.round((north - south) * 60) + 1;
    return Array.from({ length: count }, () => {
      const place = this.walked++ % (columns * rows);
      const [lat, lon] = [south + Math.floor(place / columns) / 60, west + (place % columns) / 60];
      return { lat, lon, rain: at(lat, lon) };
    });
  }
}
