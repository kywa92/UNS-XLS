/**
 * What the link reads from FSUIPC, and how its values become the contract's
 * samples. FSUIPC keeps the state of the simulator in a table of 65,536 bytes;
 * a value is known by its place in the table ("offset"), its size and its
 * form. This file has the places this link reads, and nothing about how they
 * are fetched (fsuipc-bridge.ts) or when (fsuipc.ts).
 *
 * Only places that are the same in FSUIPC 5, 6 and 7 are read, or the code says
 * here what it does where they are not.
 *
 * FSUIPC gives nought for what it does not know, and not "unknown". So a value
 * that is nought where that cannot be is taken as not known, and where there
 * are two places for one value the second is there for when the first is empty.
 */

import { turnAngle, wrap360 } from '../../core/geo/course.ts';
import type { AutopilotState, OtherAircraft, OwnshipSample, SlowState } from '../../core/sim/types.ts';
import { bankLimit } from '../../core/sim/types.ts';
import type { Movement } from './fsuipc-track.ts';
import { aircraftType, transponderCode } from './msfs-values.ts';

// ------------------------------------------------------------------ the table

/** A stretch of FSUIPC's table. */
export interface OffsetRange {
  offset: number;
  size: number;
}

/** The end of the table. */
export const TABLE_SIZE = 0x1_0000;

const range = (offset: number, size: number): OffsetRange => Object.freeze({ offset, size });

/** How many bytes a list of stretches has. */
export function bytesOf(ranges: readonly OffsetRange[]): number {
  return ranges.reduce((all, { size }) => all + size, 0);
}

const ANSI = new TextDecoder('windows-1252');
const HALF_WORD = 65_536;
const WORD = 4_294_967_296;

/** The parts of the table that were fetched: values are asked for by their place in the whole table, as the documents name them. */
export class OffsetTable {
  private readonly ranges: readonly OffsetRange[];
  private readonly bytes: Uint8Array;
  private readonly view: DataView;

  /** `bytes` are those of the ranges, one behind the other. */
  constructor(ranges: readonly OffsetRange[], bytes: Uint8Array) {
    if (bytes.length !== bytesOf(ranges)) throw new RangeError(`${bytes.length} bytes for ${bytesOf(ranges)}`);
    this.ranges = ranges;
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private at(offset: number, size: number): number {
    let begins = 0;
    for (const { offset: from, size: length } of this.ranges) {
      if (offset >= from && offset + size <= from + length) return begins + offset - from;
      begins += length;
    }
    throw new RangeError(`offset ${offset.toString(16)} was not fetched`);
  }

  u8(offset: number): number {
    return this.view.getUint8(this.at(offset, 1));
  }

  u16(offset: number): number {
    return this.view.getUint16(this.at(offset, 2), true);
  }

  i16(offset: number): number {
    return this.view.getInt16(this.at(offset, 2), true);
  }

  u32(offset: number): number {
    return this.view.getUint32(this.at(offset, 4), true);
  }

  i32(offset: number): number {
    return this.view.getInt32(this.at(offset, 4), true);
  }

  f32(offset: number): number {
    return this.view.getFloat32(this.at(offset, 4), true);
  }

  f64(offset: number): number {
    return this.view.getFloat64(this.at(offset, 8), true);
  }

  i64(offset: number): bigint {
    return this.view.getBigInt64(this.at(offset, 8), true);
  }

  /** The bytes as they came, in hexadecimal, each stretch with its place in front: for the log. All of them, or the stretches that begin at the places given. */
  dump(only: readonly number[] | null = null): string {
    let begins = 0;
    const parts: string[] = [];
    for (const { offset, size } of this.ranges) {
      if (only === null || only.includes(offset)) parts.push(`${offset.toString(16).toUpperCase().padStart(4, '0')}=${Buffer.from(this.bytes.subarray(begins, begins + size)).toString('hex').toUpperCase()}`);
      begins += size;
    }
    return parts.join(' ');
  }

  /** Text in a field of this size: up to its first zero, without the spaces around it. */
  text(offset: number, size: number): string {
    const begins = this.at(offset, size);
    const field = this.bytes.subarray(begins, begins + size);
    const end = field.indexOf(0);
    return ANSI.decode(end < 0 ? field : field.subarray(0, end)).trim();
  }
}

// --------------------------------------------------------------- what is read

/** FSUIPC itself, and the simulator that it is in. */
export const ABOUT: readonly OffsetRange[] = Object.freeze([
  range(0x3304, 8), // FSUIPC's version, the kind of simulator, and the pattern that says that the two are right
  range(0x3124, 1), // the release of that simulator
]);

/** Fetched many times a second: where the aircraft is and how it moves, the heading bug, the clock. */
export const FAST: readonly OffsetRange[] = Object.freeze([
  ...ABOUT,
  range(0x3364, 2), // the simulator is loading; it is in a menu or a dialog
  range(0x026d, 1), // in FSUIPC 7 the state of MSFS's camera. For the log only: what its numbers mean in MSFS 2024 nobody says for certain
  range(0x0264, 2), // paused
  range(0x0560, 36), // latitude, longitude, altitude, pitch, bank, true heading
  range(0x0020, 4), // the ground under the aircraft
  range(0x02a0, 44), // magnetic variation, ground speed, true and indicated airspeed, vertical speed
  range(0x11c6, 2), // Mach number
  range(0x3190, 16), // velocity over the ground along the earth's axes: north-south, east-west
  range(0x6040, 8), // the simulator's own GPS: the magnetic track
  range(0x0366, 2), // on the ground
  range(0x0e90, 4), // the wind, in whole knots
  range(0x3488, 16), // the wind, finer
  range(0x0238, 12), // date and time
  range(0x0c1a, 2), // how fast the simulated time runs
  range(0x07bc, 18), // the autopilot: its master switch, heading mode and heading bug
]);

/** Fetched once a second. */
export const SLOW: readonly OffsetRange[] = Object.freeze([
  range(0x034c, 12), // ADF 1, COM 1, NAV 1, NAV 2, transponder
  range(0x3118, 2), // COM 2
  range(0x05c4, 8), // COM 1 and COM 2 in hertz, since FSUIPC 5.14
  range(0x2e04, 4), // the most bank of the simulator's own autopilot
  range(0x3500, 24), // the aircraft's type, as air traffic control has it
  range(0x3d00, 256), // the aircraft's name
]);

/** The two tables of other aircraft: those on the ground, and those in the air. In front of each, how long an entry is and how many there may be. */
const ON_GROUND = 0xe000;
const IN_AIR = 0xf000;
const ENTRIES = 0x80;
const ENTRY_SIZE = 40;
const MOST_ENTRIES = 96;
export const TRAFFIC: readonly OffsetRange[] = Object.freeze([
  range(ON_GROUND, 4),
  range(ON_GROUND + ENTRIES, MOST_ENTRIES * ENTRY_SIZE),
  range(IN_AIR, 4),
  range(IN_AIR + ENTRIES, MOST_ENTRIES * ENTRY_SIZE),
]);

// ------------------------------------------------------------ the heading bug

/** Where the heading bug is, and where it is set. */
export const HEADING_BUG_OFFSET = 0x07cc;
/** Where one of the simulator's controls is sent: its number, and a value with it, four bytes each, written together. */
export const CONTROL_OFFSET = 0x3110;
/** The number of the simulator's control that sets the heading bug (`HEADING_BUG_SET`). */
export const HEADING_BUG_SET = 66_042;

/**
 * A heading as FSUIPC's table has it: 65,536 parts to a circle. The simulator takes whole degrees, and
 * how FSUIPC makes them of the parts (to the nearest, or by leaving off what is over) its documents do not
 * say. So the heading is rounded here, and then to the next part above it: a hair more than the
 * whole degree is that degree either way, and a hair less might be the one below.
 */
export function bugParts(headingMag: number): number {
  const whole = Math.round(wrap360(headingMag)) % 360;
  return Math.ceil((whole * HALF_WORD) / 360) % HALF_WORD;
}

/** And back. The hair that was added is taken off again: a bug that is a whole degree is read as one. */
export function bugDegrees(parts: number): number {
  const degrees = (parts * 360) / HALF_WORD;
  const whole = Math.round(degrees);
  return wrap360(Math.abs(degrees - whole) < 0.006 ? whole : Math.round(degrees * 100) / 100);
}

// ------------------------------------------------------- FSUIPC and simulator

/** The simulators that FSUIPC knows by number and that matter here. */
export type FsuipcSimulator = 'fsx' | 'esp' | 'prepar3d' | 'msfs' | 'other';

export interface AboutFsuipc {
  /** FSUIPC's own version: `6.1.1`. Null if it gives none that can be one. */
  version: string | null;
  simulator: FsuipcSimulator;
  /** The simulator with its version, as far as FSUIPC says: `Prepar3D v4.5`, `MSFS`. */
  name: string;
}

const VALID_PATTERN = 0xfade;

/**
 * What FSUIPC says of itself and of the simulator. Null: this is not FSUIPC, or it has no simulator. FSUIPC 7 is a program of
 * its own, and stays when MSFS closes, with the last values in its table: it then takes back the simulator's release, and since
 * version 7.5 its kind as well.
 */
export function readAbout(table: OffsetTable): AboutFsuipc | null {
  if (table.u16(0x330a) !== VALID_PATTERN) return null;
  const [kind, release] = [table.u16(0x3308), table.u8(0x3124)];
  if (kind === 0 || ((kind === MSFS_2020 || kind === MSFS_2024) && release === 0)) return null;
  return { version: fsuipcVersion(table.u32(0x3304)), ...simulatorOf(kind, release) };
}

/**
 * FSUIPC's version: four decimal digits in the upper half, and a letter in the lower half, 1 for a. Up to
 * version 5 the digits are written with one point, `5151` for 5.151; since version 6 with two, `7212` for 7.2.12.
 */
export function fsuipcVersion(word: number): string | null {
  const digits = (word >>> 16).toString(16).padStart(4, '0');
  if (!/^\d{4}$/.test(digits) || digits === '0000') return null;
  const letter = word & 0xffff;
  const [major, rest] = [digits.slice(0, 1), digits.slice(1)];
  return `${major}.${Number(major) >= 6 ? `${rest.slice(0, 1)}.${Number(rest.slice(1))}` : rest}${letter >= 1 && letter <= 26 ? String.fromCharCode(96 + letter) : ''}`;
}

const MSFS_2020 = 13;
const MSFS_2024 = 14;
/** MSFS 2024 is release 120 and up. FSUIPC's user can have it call itself MSFS 2020 for the sake of older programs, and the release then tells. */
const FIRST_RELEASE_OF_2024 = 120;

/** The simulator, by FSUIPC's number for its kind and for its release. A number that is not known here is no reason not to work with it. */
export function simulatorOf(kind: number, release: number): { simulator: FsuipcSimulator; name: string } {
  switch (kind) {
    case 8:
      return { simulator: 'fsx', name: release > 100 ? 'FSX Steam Edition' : 'FSX' };
    case 9:
      return { simulator: 'esp', name: 'ESP' };
    case 10: // as a 32-bit program, up to version 3
    case 12: // as a 64-bit program, from version 4
      // Two decimal digits: 45 for version 4.5.
      return { simulator: 'prepar3d', name: release >= 10 && release <= 99 ? `Prepar3D v${Math.floor(release / 10)}.${release % 10}` : 'Prepar3D' };
    case MSFS_2020:
    case MSFS_2024:
      return { simulator: 'msfs', name: kind === MSFS_2024 || release >= FIRST_RELEASE_OF_2024 ? 'MSFS 2024' : 'MSFS 2020' };
    default:
      return { simulator: 'other', name: `simulator ${kind}` };
  }
}

// ------------------------------------------------------------ where it is

const FEET_PER_METRE = 3.280_839_895;
const KNOTS_PER_MPS = 1.943_844_492;
const FPM_PER_MPS = 196.850_393_7;
/** The finer wind is believed if it agrees this well with the one in whole knots. */
const WIND_WITHIN_KT = 2;
/** With no flight loaded the place is nought degrees north, nought east. Closer to that than this is no flight. */
const NO_FLIGHT_WITHIN_DEG = 0.01;

/** The altitude, as metres in the upper four bytes and what is over in the lower four. */
const metres = (value: bigint): number => Number(value) / WORD;

/** The aircraft as FSUIPC has it. Its true track FSUIPC does not have: `movement` is what fsuipc-track.ts finds it from. */
export type AircraftReading = Omit<OwnshipSample, 'simTime' | 'trackTrue'>;

export interface FastReading {
  /** Null: there is none, or none that can be. */
  aircraft: AircraftReading | null;
  movement: Pick<Movement, 'velocity' | 'gpsTrackTrue'>;
  /** The simulator is loading. In FSX and Prepar3D that is said mostly of the first flight. */
  loading: boolean;
  time: SimulatedTime | null;
  autopilot: Omit<AutopilotState, 'bankLimitDeg'>;
}

/** The date and time in the simulated world, to the second, and how fast it runs. */
export interface SimulatedTime {
  /** UTC, in milliseconds since the Unix epoch. */
  utc: number;
  rate: number;
}

export function readFast(table: OffsetTable): FastReading {
  // Negative to the west: true less magnetic, as the unit counts it too.
  const variation = (table.i16(0x02a0) * 360) / HALF_WORD;
  const gpsTrack = table.f64(0x6040);
  return {
    aircraft: readAircraft(table, variation),
    movement: {
      velocity: { north: table.f64(0x3190), east: table.f64(0x3198) },
      // Magnetic, in radians. Exactly nought is taken for a GPS that says nothing.
      gpsTrackTrue: Number.isFinite(gpsTrack) && gpsTrack !== 0 && Math.abs(gpsTrack) <= 2 * Math.PI + 0.01 ? wrap360((gpsTrack * 180) / Math.PI + variation) : null,
    },
    loading: table.u8(0x3364) !== 0,
    time: readTime(table),
    autopilot: {
      engaged: table.u32(0x07bc) !== 0,
      headingMode: table.u32(0x07c8) !== 0,
      headingBugMag: bugDegrees(table.u16(HEADING_BUG_OFFSET)),
    },
  };
}

function readAircraft(table: OffsetTable, variation: number): AircraftReading | null {
  const lat = (Number(table.i64(0x0560)) * 90) / (10_001_750 * WORD);
  const lon = (Number(table.i64(0x0568)) * 360) / (WORD * WORD);
  if (!(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) return null;
  if (Math.abs(lat) < NO_FLIGHT_WITHIN_DEG && Math.abs(lon) < NO_FLIGHT_WITHIN_DEG) return null;
  const altitudeM = metres(table.i64(0x0570));
  if (altitudeM < -2000 || altitudeM > 300_000) return null;

  const headingTrue = wrap360((table.u32(0x0580) * 360) / WORD);
  const wind = readWind(table);
  return {
    lat,
    lon,
    altitudeFt: altitudeM * FEET_PER_METRE,
    heightFt: (altitudeM - table.i32(0x0020) / 256) * FEET_PER_METRE,
    headingTrue,
    // Not the compass that FSUIPC has as well: that one swings in a turn, as a real one does.
    headingMag: wrap360(headingTrue - variation),
    groundSpeedKt: Math.max(0, (table.i32(0x02b4) / HALF_WORD) * KNOTS_PER_MPS),
    tasKt: Math.max(0, table.i32(0x02b8) / 128),
    iasKt: Math.max(0, table.i32(0x02bc) / 128),
    mach: table.u16(0x11c6) / 20_480,
    verticalSpeedFpm: (table.i32(0x02c8) / 256) * FPM_PER_MPS,
    // FSUIPC, like the simulator, counts a bank to the right and a nose that is up as negative: the reverse of the contract.
    bankDeg: (-table.i32(0x057c) * 360) / WORD,
    pitchDeg: (-table.i32(0x0578) * 360) / WORD,
    windFromTrue: wind.fromTrue,
    windKt: wind.kt,
    onGround: table.u16(0x0366) !== 0,
    // In Prepar3D 0 or 1. In FSUIPC 7 a bit for each kind of pause there is, the active one among them. The flag for menus and dialogs
    // (0x3365) is not asked: a menu does not stop the simulator, and a dialog not always. What does stop it is seen by the link.
    paused: table.u16(0x0264) !== 0,
  };
}

/** The wind: the finer of the two forms, if it agrees with the one in whole knots. Both are true directions, from which it blows. */
function readWind(table: OffsetTable): { fromTrue: number; kt: number } {
  const kt = table.u16(0x0e90);
  const fromTrue = wrap360((table.u16(0x0e92) * 360) / HALF_WORD);
  const finerKt = table.f64(0x3488) * KNOTS_PER_MPS;
  const finerFrom = table.f64(0x3490);
  const agrees = Number.isFinite(finerKt) && Number.isFinite(finerFrom) && Math.abs(finerKt - kt) <= WIND_WITHIN_KT && Math.abs(finerFrom) <= 360 && (kt < 1 || Math.abs(turnAngle(finerFrom, fromTrue)) <= 2);
  return agrees && finerKt >= 0 ? { fromTrue: wrap360(finerFrom), kt: finerKt } : { fromTrue, kt };
}

/** The date and time in UTC. Null for numbers that are no date. */
function readTime(table: OffsetTable): SimulatedTime | null {
  const [hour, minute, second] = [table.u8(0x023b), table.u8(0x023c), table.u8(0x023a)];
  const [year, month, day] = [table.u16(0x0240), table.u8(0x0242), table.u8(0x023d)];
  if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const rate = table.u16(0x0c1a) / 256;
  return { utc: Date.UTC(year, month - 1, day, hour, minute, second), rate: rate > 0 && rate <= 256 ? rate : 1 };
}

// ------------------------------------------------------------ once a second

/** Four decimal digits, four bits to a digit. Null for what is not that. */
function bcd(value: number): number | null {
  const digits = value.toString(16);
  return /^\d{1,4}$/.test(digits) ? Number(digits) : null;
}

/**
 * A COM or NAV frequency in megahertz: `0x2345` is 123.45. The leading 1 is left out, and so is a third
 * digit behind the point: 118.025 and 118.075 are written 1802 and 1807, and get theirs back here.
 */
export function megahertz(value: number): number | null {
  const digits = bcd(value);
  if (digits === null || digits < 800 || digits > 3699) return null;
  const last = digits % 10;
  return (100_000 + digits * 10 + (last === 2 || last === 7 ? 5 : 0)) / 1000;
}

/** The ADF's frequency in kilohertz: `0x0234` and `0x0105` are 1234.5. */
export function kilohertz(main: number, extended: number): number | null {
  const hundreds = bcd(main);
  const [thousands, tenths] = [extended >>> 8, extended & 0xff];
  if (hundreds === null || hundreds > 999 || thousands > 9 || tenths > 9) return null;
  const khz = thousands * 1000 + hundreds + tenths / 10;
  return khz > 0 ? khz : null;
}

/**
 * A COM frequency: the one in hertz, which has all of an 8.33 kHz channel's digits, if it is the frequency that the older place has
 * as well. Before FSUIPC 5.14 something else stood there.
 */
export function comMegahertz(older: number, hertz: number): number | null {
  const mhz = megahertz(older);
  const finer = Math.round(hertz / 1000) / 1000;
  return mhz !== null && Math.abs(finer - mhz) < 0.0101 ? finer : mhz;
}

/** What is told once a second. */
export function readSlow(table: OffsetTable, autopilot: Omit<AutopilotState, 'bankLimitDeg'>): SlowState {
  const title = table.text(0x3d00, 256);
  return {
    autopilot: { ...autopilot, bankLimitDeg: bankLimit(table.i32(0x2e04)) },
    radios: {
      comMhz: [comMegahertz(table.u16(0x034e), table.u32(0x05c4)), comMegahertz(table.u16(0x3118), table.u32(0x05c8))],
      navMhz: [megahertz(table.u16(0x0350)), megahertz(table.u16(0x0352))],
      adfKhz: kilohertz(table.u16(0x034c), table.u16(0x0356)),
      transponderCode: transponderCode(table.u16(0x0354)),
    },
    aircraft: { title: title === '' ? null : title.slice(0, 200), type: aircraftType(table.text(0x3500, 24)) },
  };
}

// --------------------------------------------------------- the other aircraft

/** The other aircraft in both tables. FSUIPC puts in those within 40 miles in the air and a few on the ground, unless its user has set it otherwise. */
export function readTraffic(table: OffsetTable): OtherAircraft[] {
  const others = new Map<number, OtherAircraft>();
  for (const [area, onGround] of [[ON_GROUND, true], [IN_AIR, false]] as const) {
    // Another length of an entry than the one this reads: another version of the table, of which nothing is known.
    if (table.u16(area) !== ENTRY_SIZE) continue;
    const count = Math.min(MOST_ENTRIES, table.u16(area + 2));
    for (let entry = 0; entry < count; entry++) {
      const at = area + ENTRIES + entry * ENTRY_SIZE;
      const id = table.u32(at);
      if (id === 0) continue;
      const [lat, lon, altitudeFt] = [table.f32(at + 4), table.f32(at + 8), table.f32(at + 12)];
      if (!(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180) || (lat === 0 && lon === 0)) continue;
      others.set(id, { id, lat, lon, altitudeFt: Number.isFinite(altitudeFt) ? altitudeFt : null, onGround, threat: null });
    }
  }
  return [...others.values()];
}
