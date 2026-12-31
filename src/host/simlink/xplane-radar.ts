/**
 * Where it rains in X-Plane 12: the weather radar data that X-Plane sends over UDP when it is
 * asked for it.
 *
 * What is documented (developer.x-plane.com, "Weather radar data"): the request is `RADR`, a
 * zero, and the number of places wanted for each frame as text with a zero behind it; X-Plane
 * then "walks around the area" and sends, to where the request came from, `RADR`, one byte of
 * its own, and for each place six 4-byte numbers: longitude, latitude, the base and the top of
 * the clouds in metres, how much of the sky is cloud, and how much falls. A request for none
 * ends it. The layout is the same in two programs that read it (XPPython3's examples and the
 * Rust client xpudpc), one of which says that both ratios go from 0 to 1.
 *
 * What is not: which places X-Plane takes and how far out it goes, how long it is round, and
 * whether a request made again begins the walk anew. So it is made again only when nothing
 * has come for a while, never just to be safe. One reader of the article says that X-Plane sends this
 * to one program at a time.
 *
 * It comes over UDP only. The link through the Web API therefore opens a port of its own for it
 * (RadarPort), on the computer that both run on. Nothing here has met a real X-Plane
 * yet. For that first meeting what came is written to the log once.
 */

import type { Socket } from 'node:dgram';
import { createSocket } from 'node:dgram';

import type { RainPoint } from '../../core/sim/types.ts';
import { MAX_DATAGRAM_BYTES, XPLANE_UDP_PORT } from './xplane-packets.ts';

/** So many places are asked for in each frame. With 24 bytes each they fit into one Ethernet frame. */
export const POINTS_PER_FRAME = 50;
const HEAD_BYTES = 5;
const POINT_BYTES = 24;

/** Ask for this many places in each frame; 0 ends it. */
export function radrRequest(pointsPerFrame: number): Buffer {
  return Buffer.from(`RADR\0${Math.max(0, Math.min(1000, Math.round(pointsPerFrame)))}\0`, 'latin1');
}

/** Read a packet of radar data. Null if this is not one. Places that cannot be are left out. */
export function parseRadr(packet: Buffer): RainPoint[] | null {
  if (packet.length < HEAD_BYTES + POINT_BYTES || packet.length > MAX_DATAGRAM_BYTES || packet.toString('latin1', 0, 4) !== 'RADR') return null;
  // X-Plane 11 sent 13 bytes for a place: that is another packet, and is not read as if it were this one.
  if ((packet.length - HEAD_BYTES) % POINT_BYTES !== 0) return null;
  const points: RainPoint[] = [];
  for (let at = HEAD_BYTES; at < packet.length; at += POINT_BYTES) {
    const lon = packet.readFloatLE(at);
    const lat = packet.readFloatLE(at + 4);
    const ratio = packet.readFloatLE(at + 20);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(ratio) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    if (lat === 0 && lon === 0) continue;
    points.push({ lat, lon, ratio: Math.max(0, Math.min(1, ratio)) });
  }
  return points;
}

export interface XPlaneRadarOptions {
  send(packet: Buffer): void;
  log(line: string): void;
  /** With nothing heard for this long the request is made again. */
  askAgainMs?: number;
  /** What came is written to the log this long after the first of it. */
  describeAfterMs?: number;
}

/** Asks X-Plane for its radar data and reads it, over whatever carries the packets. */
export class XPlaneRadar {
  private readonly options: XPlaneRadarOptions;
  private readonly askAgainMs: number;
  private readonly describeAfterMs: number;
  private askedAt = Number.NEGATIVE_INFINITY;
  private heardAt = Number.NEGATIVE_INFINITY;
  /** X-Plane was asked for it, and has not been told to stop. */
  private asking = false;
  private notes: Notes | null = null;
  private described = false;

  constructor(options: XPlaneRadarOptions) {
    this.options = options;
    this.askAgainMs = options.askAgainMs ?? 10_000;
    this.describeAfterMs = options.describeAfterMs ?? 60_000;
  }

  /** Time has passed, and X-Plane is there. */
  step(now: number): void {
    if (this.notes !== null && !this.described && now - this.notes.since >= this.describeAfterMs) {
      this.described = true;
      this.options.log(this.notes.text());
      this.notes = null;
    }
    if (now - Math.max(this.askedAt, this.heardAt) < this.askAgainMs) return;
    this.askedAt = now;
    this.asking = true;
    this.options.send(radrRequest(POINTS_PER_FRAME));
  }

  /** A packet has come. Null if it is not radar data. */
  take(packet: Buffer, now: number): RainPoint[] | null {
    const points = parseRadr(packet);
    if (points === null) return null;
    this.heardAt = now;
    if (!this.described) (this.notes ??= new Notes(now)).add(points);
    return points;
  }

  /** X-Plane is out of sight: it has quit, or is busy and goes on when it is done. It is asked again when it is back. */
  lost(): void {
    this.askedAt = Number.NEGATIVE_INFINITY;
    this.heardAt = Number.NEGATIVE_INFINITY;
  }

  /** The link is let go of. True if X-Plane may be sending, and has to be told to stop (a request for none). */
  stop(): boolean {
    const { asking } = this;
    this.asking = false;
    this.lost();
    this.notes = null;
    this.described = false;
    return asking;
  }
}

/** What X-Plane sent of the rain in the first minute, for whoever reads the log after a first session. */
class Notes {
  readonly since: number;
  private packets = 0;
  private points = 0;
  private south = 90;
  private north = -90;
  private west = 180;
  private east = -180;
  private readonly first: string[] = [];
  /** How many places had nothing, and how many each tenth of the ratio. */
  private readonly tenths = new Array<number>(11).fill(0);

  constructor(since: number) {
    this.since = since;
  }

  add(points: readonly RainPoint[]): void {
    this.packets += 1;
    this.points += points.length;
    for (const { lat, lon, ratio } of points) {
      this.south = Math.min(this.south, lat);
      this.north = Math.max(this.north, lat);
      this.west = Math.min(this.west, lon);
      this.east = Math.max(this.east, lon);
      const band = ratio === 0 ? 0 : 1 + Math.min(9, Math.floor(ratio * 10));
      this.tenths[band] = (this.tenths[band] as number) + 1;
      if (this.first.length < 4) this.first.push(`${lat.toFixed(4)} ${lon.toFixed(4)} ${ratio.toFixed(3)}`);
    }
  }

  text(): string {
    const { south, north, west, east, packets, points } = this;
    return `the rain as it came in the first minute: ${packets} packets, ${points} places, from ${south.toFixed(2)} to ${north.toFixed(2)} north and from ${west.toFixed(2)} to ${east.toFixed(2)} east; the first (latitude, longitude, ratio): ${this.first.join(', ')}; places without rain and then in each tenth of the ratio: ${this.tenths.join(' ')}`;
  }
}

// ----------------------------------------------------- a port of its own for it

export interface RadarPortOptions {
  /** Where X-Plane is. */
  host: string;
  port?: number;
  log(line: string): void;
  onRain(points: RainPoint[]): void;
  stepMs?: number;
  askAgainMs?: number;
  describeAfterMs?: number;
  /** Tests give their own socket. */
  openSocket?: () => Socket;
}

const THIS_COMPUTER: readonly string[] = ['127.0.0.1', 'localhost'];

/** X-Plane's radar data for a link that does not itself speak UDP. */
export class RadarPort {
  private readonly options: RadarPortOptions;
  private socket: Socket | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private radar: XPlaneRadar | null = null;

  constructor(options: RadarPortOptions) {
    this.options = options;
  }

  get open(): boolean {
    return this.socket !== null;
  }

  start(): void {
    if (this.socket !== null) return;
    const { host, port = XPLANE_UDP_PORT, log, onRain, stepMs = 1000, askAgainMs, describeAfterMs } = this.options;
    const socket = (this.options.openSocket ?? (() => createSocket('udp4')))();
    this.socket = socket;
    const radar = new XPlaneRadar({
      send: (packet) => sendTo(socket, packet),
      log,
      ...(askAgainMs === undefined ? {} : { askAgainMs }),
      ...(describeAfterMs === undefined ? {} : { describeAfterMs }),
    });
    this.radar = radar;
    // Nobody may be listening at the other end: X-Plane takes no network data, or listens on another port. That is no fault of the link.
    socket.on('error', () => {});
    socket.on('message', (packet) => {
      if (this.socket !== socket) return;
      const points = radar.take(packet, performance.now());
      if (points !== null && points.length > 0) onRain(points);
    });
    const begin = (): void => {
      if (this.socket !== socket) return;
      // Connected: what comes from anywhere else is not taken.
      socket.connect(port, host, () => {
        if (this.socket !== socket) return;
        radar.step(performance.now());
        this.timer = setInterval(() => radar.step(performance.now()), stepMs);
        this.timer.unref?.();
      });
    };
    // On one computer the port is opened to that computer alone, so that no firewall has to ask about it.
    if (THIS_COMPUTER.includes(host)) socket.bind({ port: 0, address: '127.0.0.1' }, begin);
    else socket.bind(0, begin);
  }

  stop(): void {
    const socket = this.socket;
    const radar = this.radar;
    if (socket === null) return;
    this.socket = null;
    this.radar = null;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (radar?.stop() === true) sendTo(socket, radrRequest(0));
    // The request to stop is given a moment to leave.
    setTimeout(() => {
      try {
        socket.close();
      } catch {
        // It never opened.
      }
    }, 50).unref?.();
  }
}

/** Send a packet to whoever the socket is connected to. */
function sendTo(socket: Socket, packet: Buffer): void {
  try {
    socket.send(packet, () => {});
  } catch {
    // Not connected yet, or closing. What it asks for is asked for again.
  }
}
