/**
 * The simulator link contract.
 *
 * Every way of getting the aircraft's state into the unit implements SimLink
 * and delivers the same samples: X-Plane over UDP, X-Plane's Web API, MSFS
 * through SimConnect, Prepar3D or MSFS through FSUIPC, the built-in flight
 * model, a recorded flight. Nothing above this file knows which of them is at
 * the other end.
 *
 * A SimLink itself has no method that changes anything in a simulator. The one
 * thing the unit can change there is the heading bug, and a link that can set
 * it has the separate HeadingBugTarget interface for that: the
 * built-in flight model, and the links to the
 * simulators. Nothing else is ever written.
 *
 * Units are the ones the unit shows: degrees, feet, knots, feet per minute,
 * megahertz. Each link converts what its simulator gives (X-Plane works in
 * metres and metres per second).
 *
 * This file holds types and a few pure helpers. Anything that opens a socket
 * or a file is in src/host/simlink.
 */

import { turnAngle } from '../geo/course.ts';
import type { AircraftProfile } from './profile.ts';

export type LinkKind = 'xplane' | 'msfs' | 'fsuipc' | 'internal' | 'replay';

/**
 *   disconnected  not trying: switched off, stopped, or unable to try
 *   connecting    looking for the simulator; nothing has arrived yet
 *   live          samples are arriving
 *   stale         samples were arriving and have stopped; the link keeps trying
 */
export type LinkState = 'disconnected' | 'connecting' | 'live' | 'stale';

export interface LinkStatus {
  state: LinkState;
  /** A few plain words on why, for the log and the connection page: `no data for 3 s`. Empty when there is nothing to add. */
  detail: string;
  /** What is at the other end, when known: `X-Plane 12.4.5`. Text from the network; clean it before showing it. */
  simulator: string | null;
  /** Where it is, when that means something: `192.168.1.20:49000`, or the name of a recording. */
  address: string | null;
  /**
   * True on a link that has no flight yet and whose `detail` is worth telling all the same, even to somebody who has it look for
   * whatever simulator there is: one is there, and this is what it waits for, or what keeps it from being used.
   */
  near?: boolean;
}

export const NOT_CONNECTED: LinkStatus = Object.freeze({ state: 'disconnected', detail: '', simulator: null, address: null });

/**
 * The aircraft's state at one moment. Links send these 10 to 20 times a second.
 * A link sends its first sample only when it knows every value that is not
 * marked as possibly null.
 */
export interface OwnshipSample {
  /**
   * UTC in the simulated world, in milliseconds since the Unix epoch, or null
   * while the link does not know it. It stands still in a pause and runs fast
   * under time acceleration. X-Plane gives no year; its links take the year
   * from the host computer's clock.
   */
  simTime: number | null;
  /** Degrees, north positive. */
  lat: number;
  /** Degrees, east positive. */
  lon: number;
  /** Feet above mean sea level (true altitude, not what the altimeter shows). */
  altitudeFt: number;
  /** Feet above the ground under the aircraft. */
  heightFt: number | null;
  /** Degrees true, from 0 up to but not including 360. */
  headingTrue: number;
  /** Degrees magnetic, by the simulator's own magnetic variation. */
  headingMag: number;
  /** Direction of travel over the ground, degrees true. The heading, while the aircraft is not moving. */
  trackTrue: number;
  groundSpeedKt: number;
  /** True airspeed. */
  tasKt: number | null;
  /** Indicated airspeed. */
  iasKt: number | null;
  mach: number | null;
  verticalSpeedFpm: number | null;
  /** Bank in degrees, right wing down positive. */
  bankDeg: number | null;
  /** Pitch in degrees, nose up positive. */
  pitchDeg: number | null;
  /** The wind at the aircraft: where it blows from, degrees true. */
  windFromTrue: number | null;
  windKt: number | null;
  onGround: boolean | null;
  paused: boolean;
}

export interface AutopilotState {
  /** The autopilot is flying the aircraft (servos engaged). */
  engaged: boolean | null;
  /** Heading select is the active lateral mode. */
  headingMode: boolean | null;
  /** The heading bug in degrees magnetic, with whatever fractions the simulator keeps. */
  headingBugMag: number | null;
  /**
   * The most bank that the simulator's own autopilot uses, in degrees, as the simulator gives it. An aircraft with an
   * autopilot of its own may turn otherwise. So the unit does not steer by it: it is recorded, and what the
   * aircraft did in its turns is held against it.
   */
  bankLimitDeg: number | null;
}

export interface RadioState {
  /** Active frequencies of COM 1 and COM 2 in megahertz. */
  comMhz: readonly [number | null, number | null];
  /** Active frequencies of NAV 1 and NAV 2 in megahertz. */
  navMhz: readonly [number | null, number | null];
  /** Frequency of ADF 1 in kilohertz. */
  adfKhz: number | null;
  /** The transponder code as it reads on the panel: 1200, 7700. Each digit is 0 to 7. */
  transponderCode: number | null;
}

export interface AircraftIdentity {
  /** The aircraft's name as the simulator shows it. Text from outside; clean it before showing it. */
  title: string | null;
  /** ICAO type designator, such as C172 or B738, where the aircraft's author gave one. */
  type: string | null;
}

/**
 * Things that change slowly or in steps. A link sends this about once a
 * second, and at once when one of the values changes.
 */
export interface SlowState {
  autopilot: AutopilotState;
  radios: RadioState;
  aircraft: AircraftIdentity;
}

export const EMPTY_SLOW_STATE: SlowState = Object.freeze({
  autopilot: Object.freeze({ engaged: null, headingMode: null, headingBugMag: null, bankLimitDeg: null }),
  radios: Object.freeze({ comMhz: Object.freeze([null, null] as const), navMhz: Object.freeze([null, null] as const), adfKhz: null, transponderCode: null }),
  aircraft: Object.freeze({ title: null, type: null }),
});

/**
 * Another aircraft in the simulated world: where it is. How it moves is not asked for, because the
 * simulators do not all say it: the unit works it out from one report to the next, as a real traffic
 * computer does (src/core/sensors/tracks.ts).
 */
export interface OtherAircraft {
  /** The same for one aircraft for as long as the simulator has it. */
  id: number;
  /** Degrees, north and east positive. */
  lat: number;
  lon: number;
  /** Feet above mean sea level. Null for one that does not say how high it is. */
  altitudeFt: number | null;
  /** The simulator says that it stands on the ground. False also where it does not say. */
  onGround: boolean;
  /**
   * What the simulator's own TCAS makes of it, while that is at work in the user's aircraft: no threat,
   * near, a traffic advisory or a resolution advisory. Null: the simulator does not judge it.
   */
  threat: 'other' | 'proximate' | 'ta' | 'ra' | null;
}

/** A place, and how much falls there: from 0, nothing, to 1, the most the simulator knows. */
export interface RainPoint {
  lat: number;
  lon: number;
  ratio: number;
}

export interface LinkCapabilities {
  /** Ownship samples a second the link aims for. */
  ownshipRateHz: number;
  /**
   * Whether the heading bug can be set through this link, and how finely: as
   * the aircraft's profile says. 'none' for a link that cannot set it, and
   * for one that has found that it cannot set it in this aircraft.
   */
  headingBug: 'none' | 'whole-degrees' | 'fractional';
  /**
   * False for an aircraft that does not say where its heading bug is: the
   * unit then cannot see the pilot's hand on it. Left out: it does say.
   */
  headingBugShown?: boolean;
  /** The link tells of the other aircraft in the simulated world. Left out: it does not, and there is no traffic to show. */
  traffic?: boolean;
  /** The link tells where it rains. Left out: it does not. */
  rain?: boolean;
}

export type Unsubscribe = () => void;

export interface SimLink {
  readonly kind: LinkKind;
  /** A name the unit's screen can show, 17 characters at most: `X-PLANE UDP`. It may change as the link finds out what it is talking to. */
  readonly label: string;
  readonly capabilities: LinkCapabilities;
  /** The state right now. */
  readonly status: LinkStatus;
  /**
   * Start looking for the simulator, and keep the connection up from then on:
   * a link that loses its simulator finds it again by itself. Resolves once
   * the link is running, which is before it is live; onStatus reports the rest.
   */
  connect(): Promise<void>;
  /** Stop, and let go of every socket, file and timer. The link may be connected again afterwards. */
  disconnect(): Promise<void>;
  onStatus(listener: (status: LinkStatus) => void): Unsubscribe;
  onOwnship(listener: (sample: OwnshipSample) => void): Unsubscribe;
  onSlow(listener: (state: SlowState) => void): Unsubscribe;
  /**
   * Where the other aircraft are at this moment, each of them about once a second. A report has all of them or only some,
   * and says nothing of those that are not in it. An empty one, about once a second: there are none. Only from a link
   * that says it tells of them.
   */
  onTraffic(listener: (others: readonly OtherAircraft[]) => void): Unsubscribe;
  /** Places and what falls there, a few at a time, as they come. Only from a link that says it tells of them. */
  onRain(listener: (points: readonly RainPoint[]) => void): Unsubscribe;
}

/**
 * Something whose heading bug can be set: the built-in flight model, and the
 * links to the simulators. A link takes a command only while it is live; at
 * any other time the command is dropped, never kept for later.
 */
export interface HeadingBugTarget {
  setHeadingBug(magneticDegrees: number): void;
}

/**
 * A link that sets and reads the heading bug in the way an aircraft profile
 * says (profile.ts). A profile for another simulator than the link's own is
 * not for it: the link then uses its simulator's stock profile.
 */
export interface ProfiledLink {
  useProfile(profile: AircraftProfile): void;
  /**
   * Why the link cannot set or read the heading bug as the profile says, in a
   * few plain words: the simulator does not know a name, or refused a value.
   * Null while nothing is known against it.
   */
  readonly bugFault: string | null;
}

/** What the unit is told about the link it is attached to. */
export interface LinkInfo {
  kind: LinkKind;
  label: string;
  /** Whether the heading bug can be set through the link, and how finely. Left out for a link that cannot. */
  headingBug?: LinkCapabilities['headingBug'];
  /** False where the simulator does not say where the heading bug is. Left out: it does. */
  headingBugShown?: boolean;
}

/** True for a link whose heading bug can be set. */
export function isHeadingBugTarget(link: object): link is HeadingBugTarget {
  return typeof (link as { setHeadingBug?: unknown }).setHeadingBug === 'function';
}

/** True for a link that takes an aircraft profile. */
export function isProfiledLink(link: object): link is ProfiledLink {
  return typeof (link as { useProfile?: unknown }).useProfile === 'function';
}

/**
 * Magnetic variation as the simulator has it, east positive: true heading
 * minus magnetic heading. The unit never uses a magnetic model of its own for
 * this, because the heading bug is magnetic in the simulator's model.
 */
export function variationEast(sample: Pick<OwnshipSample, 'headingTrue' | 'headingMag'>): number {
  return turnAngle(sample.headingMag, sample.headingTrue);
}

/** Drift: how far the track lies to the right (positive) or left of the heading. */
export function driftAngle(sample: Pick<OwnshipSample, 'headingTrue' | 'trackTrue'>): number {
  return turnAngle(sample.headingTrue, sample.trackTrue);
}

/** A true direction as a magnetic one, by the sample's own variation, from 0 up to 360. */
export function toMagnetic(trueDegrees: number, sample: Pick<OwnshipSample, 'headingTrue' | 'headingMag'>): number {
  const magnetic = (trueDegrees - variationEast(sample)) % 360;
  return magnetic < 0 ? magnetic + 360 : magnetic;
}

// ------------------------------------------------------------- validation

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value: unknown, low: number, high: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= low && value <= high ? value : undefined;
}

/**
 * A value the unit can do without: the number if it is one in range, null for
 * anything else. One such value that cannot be right is left out; it is not
 * held against the rest of the sample.
 */
function optional(value: unknown, low: number, high: number): number | null {
  return finite(value, low, high) ?? null;
}

function optionalFlag(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/** Text, cut to a length; null for anything that is not text. */
function optionalText(value: unknown, maxLength: number): string | null {
  return typeof value === 'string' ? value.slice(0, maxLength) : null;
}

const LINK_STATES: readonly string[] = ['disconnected', 'connecting', 'live', 'stale'];
const LINK_KINDS: readonly string[] = ['xplane', 'msfs', 'fsuipc', 'internal', 'replay'];

export function isLinkKind(value: unknown): value is LinkKind {
  return typeof value === 'string' && LINK_KINDS.includes(value);
}

/**
 * Check a sample that came from outside the program: from a recording, or
 * from a simulator by way of a link. Returns a clean copy.
 *
 * What a sample cannot do without (where the aircraft is, its headings, its
 * track and ground speed) has to be right, or there is no sample: null. Any
 * other value that is of the wrong kind or cannot be right is left out of
 * the copy (it becomes null, "not known"), and the rest stands: an airspeed
 * the simulator got wrong must not cost the unit its position.
 *
 * The ranges are wide on purpose (a simulator will fly a spacecraft if asked
 * to, and an aircraft can be pushed backwards): they keep out what cannot
 * be, not what is unusual.
 */
export function checkOwnshipSample(value: unknown): OwnshipSample | null {
  if (!isRecord(value)) return null;
  const simTime = optional(value['simTime'], -8.64e15, 8.64e15);
  const lat = finite(value['lat'], -90, 90);
  const lon = finite(value['lon'], -180, 180);
  const altitudeFt = finite(value['altitudeFt'], -5000, 100_000_000);
  const heightFt = optional(value['heightFt'], -5000, 100_000_000);
  const headingTrue = finite(value['headingTrue'], 0, 360);
  const headingMag = finite(value['headingMag'], 0, 360);
  const trackTrue = finite(value['trackTrue'], 0, 360);
  const groundSpeedKt = finite(value['groundSpeedKt'], 0, 20_000);
  const tasKt = optional(value['tasKt'], -1000, 20_000);
  const iasKt = optional(value['iasKt'], -1000, 20_000);
  const mach = optional(value['mach'], 0, 50);
  const verticalSpeedFpm = optional(value['verticalSpeedFpm'], -1_000_000, 1_000_000);
  const bankDeg = optional(value['bankDeg'], -180, 180);
  const pitchDeg = optional(value['pitchDeg'], -90, 90);
  const windFromTrue = optional(value['windFromTrue'], 0, 360);
  const windKt = optional(value['windKt'], 0, 1000);
  const onGround = optionalFlag(value['onGround']);
  const paused = value['paused'];
  if (
    lat === undefined || lon === undefined || altitudeFt === undefined || headingTrue === undefined || headingMag === undefined ||
    trackTrue === undefined || groundSpeedKt === undefined || typeof paused !== 'boolean'
  ) {
    return null;
  }
  return {
    simTime, lat, lon, altitudeFt, heightFt, headingTrue: headingTrue % 360, headingMag: headingMag % 360, trackTrue: trackTrue % 360,
    groundSpeedKt, tasKt, iasKt, mach, verticalSpeedFpm, bankDeg, pitchDeg,
    windFromTrue: windFromTrue === null ? null : windFromTrue % 360, windKt, onGround, paused,
  };
}

/** No simulator gives nearly so many other aircraft at once. More of them are left out. */
export const MOST_OTHER_AIRCRAFT = 1000;
const THREATS: readonly unknown[] = ['other', 'proximate', 'ta', 'ra'];

/** The same check for the other aircraft: null if it is no list of them; otherwise those of it that hold up. */
export function checkOtherAircraft(value: unknown): OtherAircraft[] | null {
  if (!Array.isArray(value)) return null;
  const others: OtherAircraft[] = [];
  for (const each of value.slice(0, MOST_OTHER_AIRCRAFT) as unknown[]) {
    if (!isRecord(each)) continue;
    const id = finite(each['id'], 0, Number.MAX_SAFE_INTEGER);
    const lat = finite(each['lat'], -90, 90);
    const lon = finite(each['lon'], -180, 180);
    if (id === undefined || !Number.isInteger(id) || lat === undefined || lon === undefined) continue;
    others.push({
      id, lat, lon,
      altitudeFt: optional(each['altitudeFt'], -5000, 1_000_000),
      onGround: each['onGround'] === true,
      threat: THREATS.includes(each['threat']) ? (each['threat'] as OtherAircraft['threat']) : null,
    });
  }
  return others;
}

/** The most bank that an autopilot uses, as a simulator gives it, to a tenth of a degree. Null where that can be no limit to turn with: none, or beyond the vertical. */
export function bankLimit(degrees: number | null): number | null {
  return degrees !== null && degrees >= 1 && degrees <= 90 ? Math.round(degrees * 10) / 10 : null;
}

function frequencyPair(value: unknown, low: number, high: number): [number | null, number | null] | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  return [optional(value[0], low, high), optional(value[1], low, high)];
}

/**
 * The same check for the slow state: null if it is not one at all, otherwise
 * a clean copy in which each value that cannot be right is left out.
 */
export function checkSlowState(value: unknown): SlowState | null {
  if (!isRecord(value)) return null;
  const autopilot = value['autopilot'];
  const radios = value['radios'];
  const aircraft = value['aircraft'];
  if (!isRecord(autopilot) || !isRecord(radios) || !isRecord(aircraft)) return null;

  const engaged = optionalFlag(autopilot['engaged']);
  const headingMode = optionalFlag(autopilot['headingMode']);
  const headingBugMag = optional(autopilot['headingBugMag'], 0, 360);
  const bankLimitDeg = bankLimit(optional(autopilot['bankLimitDeg'], 0, 90));
  const comMhz = frequencyPair(radios['comMhz'], 100, 200);
  const navMhz = frequencyPair(radios['navMhz'], 100, 200);
  const adfKhz = optional(radios['adfKhz'], 0, 5000);
  const transponderCode = optional(radios['transponderCode'], 0, 7777);
  const title = optionalText(aircraft['title'], 300);
  const type = optionalText(aircraft['type'], 40);
  if (comMhz === null || navMhz === null) return null;
  return {
    autopilot: { engaged, headingMode, headingBugMag: headingBugMag === null ? null : headingBugMag % 360, bankLimitDeg },
    radios: { comMhz, navMhz, adfKhz, transponderCode },
    aircraft: { title, type },
  };
}

/** The same check for a link status. */
export function checkLinkStatus(value: unknown): LinkStatus | null {
  if (!isRecord(value)) return null;
  const state = value['state'];
  const detail = value['detail'];
  const simulator = optionalText(value['simulator'], 200);
  const address = optionalText(value['address'], 300);
  if (typeof state !== 'string' || !LINK_STATES.includes(state) || typeof detail !== 'string' || detail.length > 300) return null;
  return { state: state as LinkState, detail, simulator, address };
}
