/**
 * X-Plane's UDP packets, as far as the link needs them: asking for the
 * position stream (RPOS) and for dataref values (RREF), reading the answers
 * and the discovery beacon (BECN), and setting one dataref (DREF).
 *
 * DREF is the one packet here that changes anything in X-Plane, and the link
 * sends it for one thing: the heading bug, while the pilot has the unit steer. There is no CMND (run a command) here, so the
 * program cannot press a button of the aircraft: it switches no autopilot on
 * and selects no mode, because the packet to do it with does not exist.
 *
 * None of this has met a real X-Plane yet.
 *
 * Everything received is checked for length before it is read. A packet that
 * does not fit is not an error; it is simply not for us.
 */

/** X-Plane listens for requests on this UDP port unless the user changed it. */
export const XPLANE_UDP_PORT = 49000;
/** Beacons are sent to this multicast group and port. */
export const BEACON_GROUP = '239.255.1.1';
export const BEACON_PORT = 49707;

/** The longest datagram worth reading. X-Plane's own are well under an Ethernet frame. */
export const MAX_DATAGRAM_BYTES = 2048;

const RREF_REQUEST_BYTES = 413;
const RREF_NAME_BYTES = 400;
const DREF_REQUEST_BYTES = 509;
const DREF_NAME_BYTES = 500;
const RPOS_REPLY_BYTES = 69;

function tagged(buffer: Buffer, tag: string): boolean {
  return buffer.length >= 5 && buffer.toString('latin1', 0, 4) === tag;
}

// ---------------------------------------------------------------- requests

/**
 * Ask for the position stream this many times a second; 0 stops it. The answer
 * goes to the address and port the request came from.
 */
export function rposRequest(timesPerSecond: number): Buffer {
  const rate = String(Math.max(0, Math.min(99, Math.round(timesPerSecond))));
  return Buffer.concat([Buffer.from('RPOS\0', 'latin1'), Buffer.from(`${rate}\0`, 'latin1')]);
}

/**
 * Ask for one dataref this many times a second; 0 stops it. `index` is ours to
 * choose and comes back with each value. One element of an array is asked for
 * as `name[3]`.
 */
export function rrefRequest(timesPerSecond: number, index: number, name: string): Buffer {
  if (Buffer.byteLength(name, 'latin1') >= RREF_NAME_BYTES) throw new Error(`the dataref name is too long: ${name.slice(0, 60)}...`);
  const buffer = Buffer.alloc(RREF_REQUEST_BYTES);
  buffer.write('RREF\0', 0, 'latin1');
  buffer.writeInt32LE(Math.max(0, Math.round(timesPerSecond)), 5);
  buffer.writeInt32LE(index, 9);
  buffer.write(name, 13, 'latin1');
  return buffer;
}

/**
 * Set a dataref to a value. X-Plane takes every value as a 4-byte float,
 * whatever the dataref's own type, and sends no answer: whether the value was
 * taken shows only when the dataref is read back.
 */
export function drefRequest(name: string, value: number): Buffer {
  if (Buffer.byteLength(name, 'latin1') >= DREF_NAME_BYTES) throw new Error(`the dataref name is too long: ${name.slice(0, 60)}...`);
  if (!Number.isFinite(value)) throw new Error('a dataref can only be set to a number');
  const buffer = Buffer.alloc(DREF_REQUEST_BYTES);
  buffer.write('DREF\0', 0, 'latin1');
  buffer.writeFloatLE(value, 5);
  buffer.write(name, 9, 'latin1');
  return buffer;
}

// ----------------------------------------------------------------- answers

export interface RposReply {
  /** Degrees. */
  lat: number;
  lon: number;
  /** Metres above mean sea level. */
  elevationM: number;
  /** Metres above the ground. */
  aglM: number;
  pitchDeg: number;
  /** Degrees true. */
  headingTrue: number;
  rollDeg: number;
  /** Velocity over the ground in metres a second: east, up, south. */
  eastMps: number;
  upMps: number;
  southMps: number;
}

/** Read a position packet, or return null if this is not one or its values are not possible. */
export function parseRpos(buffer: Buffer): RposReply | null {
  if (!tagged(buffer, 'RPOS') || buffer.length < RPOS_REPLY_BYTES) return null;
  const reply: RposReply = {
    lon: buffer.readDoubleLE(5),
    lat: buffer.readDoubleLE(13),
    elevationM: buffer.readDoubleLE(21),
    aglM: buffer.readFloatLE(29),
    pitchDeg: buffer.readFloatLE(33),
    headingTrue: buffer.readFloatLE(37),
    rollDeg: buffer.readFloatLE(41),
    eastMps: buffer.readFloatLE(45),
    upMps: buffer.readFloatLE(49),
    southMps: buffer.readFloatLE(53),
  };
  for (const value of Object.values(reply)) if (!Number.isFinite(value)) return null;
  if (Math.abs(reply.lat) > 90 || Math.abs(reply.lon) > 180) return null;
  return reply;
}

/** Read a dataref packet: pairs of our index and the value. Null if this is not one. */
export function parseRref(buffer: Buffer): Array<{ index: number; value: number }> | null {
  // The fifth byte has been a comma, a zero and an "O" in different versions: only the four letters are matched.
  if (!tagged(buffer, 'RREF')) return null;
  const pairs: Array<{ index: number; value: number }> = [];
  for (let offset = 5; offset + 8 <= buffer.length; offset += 8) {
    const value = buffer.readFloatLE(offset + 4);
    if (Number.isFinite(value)) pairs.push({ index: buffer.readInt32LE(offset), value });
  }
  return pairs;
}

export interface Beacon {
  /** 1 is X-Plane itself, 2 is Plane Maker. */
  application: number;
  /** For example 104014 for 10.40 beta 14. */
  version: number;
  /** 1 master, 2 external visual, 3 instructor station. */
  role: number;
  /** The UDP port this X-Plane listens on. */
  port: number;
  /** The computer's name as it gave it. Text from the network. */
  computer: string;
}

/** Read a discovery beacon, or return null if this is not one this program understands. */
export function parseBeacon(buffer: Buffer): Beacon | null {
  if (buffer.length < 22 || buffer.toString('latin1', 0, 5) !== 'BECN\0') return null;
  if (buffer.readUInt8(5) !== 1) return null; // beacon format, major version
  const minor = buffer.readUInt8(6);
  const port = buffer.readUInt16LE(19);
  if (port === 0) return null;
  // The name runs to its terminating zero. Minor version 2 puts one more port after it.
  let end = buffer.indexOf(0, 21);
  if (end < 0) end = minor >= 2 ? Math.max(21, buffer.length - 2) : buffer.length;
  return {
    application: buffer.readInt32LE(7),
    version: buffer.readInt32LE(11),
    role: buffer.readUInt32LE(15),
    port,
    computer: buffer.toString('latin1', 21, Math.min(end, 21 + 64)),
  };
}

/** `X-Plane 12` from a version number such as 120405 or 104014. */
export function xplaneName(version: number): string {
  const major = Math.floor(version / 10_000);
  return major >= 9 && major <= 99 ? `X-Plane ${major}` : 'X-Plane';
}
