/**
 * Finding X-Plane on the network: it announces itself about once a second
 * with a beacon to a multicast group. The beacon's sender is the simulator's address, and the beacon
 * says which UDP port it listens on.
 *
 * Listening needs no permission from X-Plane and sends nothing. It can fail
 * where multicast does not get through (guest Wi-Fi, some VPNs, a firewall);
 * that is why an address can also be typed in.
 *
 * An announcement is a claim that anyone on the network can make, any number
 * of times, under any number of names. The list of X-Planes found is
 * therefore short, and when it is full a newcomer takes the place of the one
 * that has been on it longest, so that the list is never closed. That is as
 * far as it goes: a sender that keeps sixteen made-up X-Planes fresh crowds
 * a real one off the list again within moments, and nothing in an
 * announcement tells the two apart. On such a network the simulator's
 * address is typed in, and announcements are not used at all.
 *
 * Networks come and go (a computer started before its Wi-Fi is up, a cable
 * plugged in later), so the group is joined again from time to time on
 * whatever networks are there by then.
 */

import type { Socket } from 'node:dgram';
import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';

import type { Unsubscribe } from '../../core/sim/types.ts';
import { BEACON_GROUP, BEACON_PORT, MAX_DATAGRAM_BYTES, parseBeacon } from './xplane-packets.ts';

export interface FoundXPlane {
  /** IPv4 address the beacon came from. */
  address: string;
  /** The UDP port that X-Plane listens on. */
  port: number;
  /** For example 120405. */
  version: number;
  /** The computer's name, as it gave it. Text from the network. */
  computer: string;
  /** When it was last heard, on the steady clock, in milliseconds. */
  seenAt: number;
}

/** Anything that reports X-Planes as they announce themselves. */
export interface BeaconSource {
  onBeacon(listener: (found: FoundXPlane) => void): Unsubscribe;
}

export interface BeaconListenerOptions {
  /** Port to listen on (default 49707). Tests pass 0 and send to whatever port they get. */
  port?: number;
  group?: string;
  log?(message: string): void;
  /** The IPv4 addresses of the networks this computer is on. Tests give their own. */
  interfaces?: () => string[];
  /** How often the networks are looked at again. */
  rejoinEveryMs?: number;
}

/** An X-Plane that has not been heard for this long is no longer listed. */
const FORGET_AFTER_MS = 10_000;
/** No more X-Planes than this are listed. */
const MAX_LISTED = 16;

function networkAddresses(): string[] {
  const addresses: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) if (entry.family === 'IPv4' && !entry.internal) addresses.push(entry.address);
  }
  return addresses;
}

export class XPlaneBeaconListener implements BeaconSource {
  private readonly wantedPort: number;
  private readonly group: string;
  private readonly log: (message: string) => void;
  private readonly listeners = new Set<(found: FoundXPlane) => void>();
  private readonly seen = new Map<string, FoundXPlane>();
  private socket: Socket | null = null;
  private boundPort = 0;
  /** Announcements that were not taken up, so that each is written to the log once and not once a second. */
  private readonly passedOver = new Set<string>();
  /** X-Planes whose first announcement has been written to the log. */
  private readonly announced = new Set<string>();
  private readonly interfaces: () => string[];
  private readonly rejoinEveryMs: number;
  private rejoinTimer: ReturnType<typeof setInterval> | null = null;
  /** The networks (by this computer's address on each) on which the group has been joined. */
  private readonly memberships = new Set<string>();
  /** True when the group was joined without naming a network, because none could be named. */
  private joinedAnywhere = false;

  constructor(options: BeaconListenerOptions = {}) {
    this.wantedPort = options.port ?? BEACON_PORT;
    this.group = options.group ?? BEACON_GROUP;
    this.log = options.log ?? (() => {});
    this.interfaces = options.interfaces ?? networkAddresses;
    this.rejoinEveryMs = options.rejoinEveryMs ?? 10_000;
  }

  /** This computer's addresses on the networks being listened on. */
  get joined(): string[] {
    return [...this.memberships];
  }

  /** The port actually listened on, once started. */
  get port(): number {
    return this.boundPort;
  }

  get listening(): boolean {
    return this.socket !== null;
  }

  /** The X-Planes heard from lately, the most recent first. */
  get found(): FoundXPlane[] {
    const now = performance.now();
    for (const [key, entry] of this.seen) if (now - entry.seenAt > FORGET_AFTER_MS) this.seen.delete(key);
    return [...this.seen.values()].sort((a, b) => b.seenAt - a.seenAt);
  }

  onBeacon(listener: (found: FoundXPlane) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Start listening. Resolves false if the port could not be had; the program carries on without discovery. */
  start(): Promise<boolean> {
    if (this.socket !== null) return Promise.resolve(true);
    return new Promise((resolve) => {
      // Several programs on one computer may listen for beacons at once, so the port is shared.
      const socket = createSocket({ type: 'udp4', reuseAddr: true });
      const fail = (error: Error): void => {
        this.log(`cannot listen for X-Plane's announcements: ${error.message}`);
        try {
          socket.close();
        } catch {
          // Not open.
        }
        resolve(false);
      };
      socket.once('error', fail);
      socket.on('message', (message, sender) => this.receive(message, sender.address));
      socket.bind(this.wantedPort, () => {
        socket.off('error', fail);
        socket.on('error', (error) => this.log(`beacon socket: ${error.message}`));
        this.boundPort = socket.address().port;
        this.socket = socket;
        this.join(socket, true);
        this.rejoinTimer = setInterval(() => {
          if (this.socket === socket) this.join(socket, false);
        }, this.rejoinEveryMs);
        this.rejoinTimer.unref?.();
        resolve(true);
      });
    });
  }

  stop(): Promise<void> {
    if (this.rejoinTimer !== null) clearInterval(this.rejoinTimer);
    this.rejoinTimer = null;
    const socket = this.socket;
    this.socket = null;
    this.seen.clear();
    this.memberships.clear();
    this.joinedAnywhere = false;
    if (socket === null) return Promise.resolve();
    return new Promise((resolve) => socket.close(() => resolve()));
  }

  /** Note in the log, once, an announcement that was not taken up. */
  private passOver(key: string, message: string): void {
    if (this.passedOver.has(key) || this.passedOver.size >= 16) return;
    this.passedOver.add(key);
    this.log(message);
  }

  /**
   * Join the group on every network the computer is on, so the answer does
   * not depend on which one is "first". Called at the start and again from
   * time to time: networks that have come up since are joined, and those
   * that have gone are forgotten.
   */
  private join(socket: Socket, first: boolean): void {
    const present = new Set(this.interfaces());
    for (const address of [...this.memberships]) {
      if (present.has(address)) continue;
      this.memberships.delete(address);
      try {
        socket.dropMembership(this.group, address);
      } catch {
        // The network went, and the membership with it.
      }
    }
    for (const address of present) {
      if (this.memberships.has(address)) continue;
      if (this.joinedAnywhere) {
        // The group was joined on whichever network the system picked, which may be this one: that has to go first.
        try {
          socket.dropMembership(this.group);
        } catch {
          // It went with its network.
        }
        this.joinedAnywhere = false;
      }
      try {
        socket.addMembership(this.group, address);
        this.memberships.add(address);
      } catch {
        // That network does not do multicast. Others may.
      }
    }
    if (this.memberships.size > 0 || this.joinedAnywhere) return;
    // No network could be named. Let the system pick one, if it has any.
    try {
      socket.addMembership(this.group);
      this.joinedAnywhere = true;
    } catch (error) {
      if (first) this.log(`multicast is not available here (${error instanceof Error ? error.message : String(error)}); X-Plane will not be found by itself until a network is there`);
    }
  }

  private receive(message: Buffer, address: string): void {
    if (message.length > MAX_DATAGRAM_BYTES) return;
    const beacon = parseBeacon(message);
    if (beacon === null) {
      // Something that calls itself a beacon and is not one this program can read. Worth a line, once.
      if (message.length >= 7 && message.toString('latin1', 0, 4) === 'BECN') {
        this.passOver(`${address} unread`, `an announcement from ${address} could not be read (${message.length} bytes, format ${message.readUInt8(5)}.${message.readUInt8(6)})`);
      }
      return;
    }
    // Only X-Plane itself, flying: not Plane Maker, an external visual or an instructor station.
    if (beacon.application !== 1 || beacon.role !== 1) {
      this.passOver(
        `${address} ${beacon.application} ${beacon.role}`,
        `an announcement from ${address} was passed over: application ${beacon.application}, role ${beacon.role}, version ${beacon.version} (X-Plane itself, flying, is application 1 with role 1)`,
      );
      return;
    }
    const key = `${address}:${beacon.port}`;
    const found: FoundXPlane = { address, port: beacon.port, version: beacon.version, computer: beacon.computer, seenAt: performance.now() };
    if (this.seen.has(key)) {
      this.seen.set(key, found);
    } else {
      // A full list makes room: the one that has been on it longest goes.
      if (this.seen.size >= MAX_LISTED) {
        const longest = this.seen.keys().next().value;
        if (longest !== undefined) this.seen.delete(longest);
      }
      this.seen.set(key, found);
      if (this.announced.size < 64 && !this.announced.has(key)) {
        this.announced.add(key);
        this.log(`X-Plane announced itself from ${address}: port ${beacon.port}, version ${beacon.version}, computer ${JSON.stringify(beacon.computer)}`);
      }
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(found);
      } catch (error) {
        this.log(`a beacon listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
