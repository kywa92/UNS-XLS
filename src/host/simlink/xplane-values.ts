/**
 * The X-Plane datarefs the links read, and how their values become the
 * contract's samples. Both X-Plane links (UDP and the Web API) use this, so
 * that a value means the same whichever way it arrived.
 *
 * Every name here was checked against Laminar's published dataref list on
 * 2026-12-25. Whether X-Plane answers for each
 * of them over UDP, and with what, is on the bench checklist.
 *
 * Conversions: X-Plane works in metres, metres a second and kilograms; the
 * contract is in feet, knots and feet a minute.
 */

import { turnAngle, wrap360 } from '../../core/geo/course.ts';
import type { XPlaneBug } from '../../core/sim/profile.ts';
import { STOCK_XPLANE } from '../../core/sim/profile.ts';
import type { OwnshipSample, SlowState } from '../../core/sim/types.ts';
import { bankLimit } from '../../core/sim/types.ts';

const FEET_PER_METRE = 3.280_839_895;
const KNOTS_PER_MPS = 1.943_844_492;
const FPM_PER_MPS = 196.850_393_7;

export interface ValueSpec {
  /** The dataref. One element of an array is `name[3]`. */
  name: string;
  /** How often it is wanted over UDP, times a second (whole numbers; 1 is the least X-Plane offers). */
  hz: number;
}

/**
 * What the UDP link asks for with RREF. The position, attitude, true heading and velocity come in the RPOS stream.
 * The heading bug, the heading mode and the servos are given here by the names X-Plane's own autopilot has for them;
 * an aircraft profile can name others (`profileDatarefs`).
 */
export const XPLANE_VALUES = {
  magHeading: { name: 'sim/flightmodel/position/mag_psi', hz: 2 },
  tasMps: { name: 'sim/flightmodel/position/true_airspeed', hz: 2 },
  iasKt: { name: 'sim/flightmodel/position/indicated_airspeed', hz: 2 },
  mach: { name: 'sim/flightmodel/misc/machno', hz: 1 },
  windFrom: { name: 'sim/weather/aircraft/wind_now_direction_degt', hz: 1 },
  windMps: { name: 'sim/weather/aircraft/wind_now_speed_msc', hz: 1 },
  onGround: { name: 'sim/flightmodel/failures/onground_any', hz: 2 },
  paused: { name: 'sim/time/paused', hz: 2 },
  simSpeed: { name: 'sim/time/sim_speed', hz: 1 },
  zuluSeconds: { name: 'sim/time/zulu_time_sec', hz: 1 },
  /** Since X-Plane 12.4.1. An older X-Plane does not answer, and the date then stays the computer's. */
  zuluDays: { name: 'sim/time/zulu_date_days', hz: 1 },
  headingBug: { name: 'sim/cockpit2/autopilot/heading_dial_deg_mag_pilot', hz: 2 },
  headingStatus: { name: 'sim/cockpit2/autopilot/heading_status', hz: 1 },
  servosOn: { name: 'sim/cockpit2/autopilot/servos_on', hz: 1 },
  /** Which of the six bank limits X-Plane's own autopilot uses, 1 to 6, and what each of them is in degrees (since X-Plane 12). */
  bankMode: { name: 'sim/cockpit2/autopilot/bank_angle_mode', hz: 1 },
  bank1: { name: 'sim/cockpit2/autopilot/bank_angles_values[0]', hz: 1 },
  bank2: { name: 'sim/cockpit2/autopilot/bank_angles_values[1]', hz: 1 },
  bank3: { name: 'sim/cockpit2/autopilot/bank_angles_values[2]', hz: 1 },
  bank4: { name: 'sim/cockpit2/autopilot/bank_angles_values[3]', hz: 1 },
  bank5: { name: 'sim/cockpit2/autopilot/bank_angles_values[4]', hz: 1 },
  bank6: { name: 'sim/cockpit2/autopilot/bank_angles_values[5]', hz: 1 },
  com1Khz: { name: 'sim/cockpit2/radios/actuators/com1_frequency_hz_833', hz: 1 },
  com2Khz: { name: 'sim/cockpit2/radios/actuators/com2_frequency_hz_833', hz: 1 },
  nav1: { name: 'sim/cockpit2/radios/actuators/nav1_frequency_hz', hz: 1 },
  nav2: { name: 'sim/cockpit2/radios/actuators/nav2_frequency_hz', hz: 1 },
  adf1: { name: 'sim/cockpit2/radios/actuators/adf1_frequency_hz', hz: 1 },
  transponder: { name: 'sim/cockpit2/radios/actuators/transponder_code', hz: 1 },
  type0: { name: 'sim/aircraft/view/acf_ICAO[0]', hz: 1 },
  type1: { name: 'sim/aircraft/view/acf_ICAO[1]', hz: 1 },
  type2: { name: 'sim/aircraft/view/acf_ICAO[2]', hz: 1 },
  type3: { name: 'sim/aircraft/view/acf_ICAO[3]', hz: 1 },
  version: { name: 'sim/version/xplane_internal_version', hz: 1 },
} as const satisfies Record<string, ValueSpec>;

/** What the RPOS stream carries, as datarefs: the Web API link asks for these too. */
export const XPLANE_KINEMATIC_VALUES = {
  trueHeading: { name: 'sim/flightmodel/position/true_psi', hz: 10 },
  lat: { name: 'sim/flightmodel/position/latitude', hz: 10 },
  lon: { name: 'sim/flightmodel/position/longitude', hz: 10 },
  elevationM: { name: 'sim/flightmodel/position/elevation', hz: 10 },
  aglM: { name: 'sim/flightmodel/position/y_agl', hz: 10 },
  pitch: { name: 'sim/flightmodel/position/true_theta', hz: 10 },
  roll: { name: 'sim/flightmodel/position/true_phi', hz: 10 },
  groundSpeedMps: { name: 'sim/flightmodel/position/groundspeed', hz: 10 },
  /** Since X-Plane 12.0.5. It leans towards the heading below 2 m/s, which is what the contract wants of a track. */
  trackTrue: { name: 'sim/cockpit2/gauges/indicators/ground_track_true_pilot', hz: 10 },
  verticalFpm: { name: 'sim/flightmodel/position/vh_ind_fpm', hz: 10 },
} as const satisfies Record<string, ValueSpec>;

export type XPlaneKey = keyof typeof XPLANE_VALUES | keyof typeof XPLANE_KINEMATIC_VALUES;

/** The values whose datarefs an aircraft profile names: where the heading bug is, which mode steers, whether the autopilot flies. */
export const PROFILE_KEYS = ['headingBug', 'headingStatus', 'servosOn'] as const satisfies readonly XPlaneKey[];
export type ProfileKey = (typeof PROFILE_KEYS)[number];

/** The dataref to read each of those values from in an aircraft, or null where the aircraft does not say. */
export function profileDatarefs(bug: XPlaneBug): Record<ProfileKey, string | null> {
  return { headingBug: bug.read, headingStatus: bug.headingMode?.dataref ?? null, servosOn: bug.engaged };
}

export function isProfileKey(key: XPlaneKey): key is ProfileKey {
  return (PROFILE_KEYS as readonly string[]).includes(key);
}

/** Where the aircraft is and how it moves: one RPOS packet, or the same values read as datarefs. */
export interface Kinematics {
  lat: number;
  lon: number;
  altitudeFt: number;
  heightFt: number | null;
  headingTrue: number;
  trackTrue: number;
  groundSpeedKt: number;
  verticalSpeedFpm: number | null;
  bankDeg: number | null;
  pitchDeg: number | null;
}

/** Below this ground speed a direction of travel means nothing, and the track is the heading. */
const TRACK_FROM_KT = 1;
/** The four characters of the aircraft's type, each a dataref of its own over UDP. */
const TYPE_KEYS = ['type0', 'type1', 'type2', 'type3'] as const;
/** The six bank limits, in the order of X-Plane's own array. */
export const BANK_KEYS = ['bank1', 'bank2', 'bank3', 'bank4', 'bank5', 'bank6'] as const;
/** The two headings must have arrived this close together to give the variation between them. */
const PAIR_WINDOW_MS = 100;
/** A variation this far from the one held is a new place (the aircraft was moved), not noise. */
const VARIATION_JUMP_DEG = 3;
/** How much of each new reading is taken. Variation changes over many miles; the readings jitter in a turn. */
const VARIATION_GAIN = 0.3;

const DAY_MS = 86_400_000;
const DAY_SECONDS = 86_400;
/**
 * At midnight the time of day starts again: one reading is just short of a day's worth of seconds and
 * the next just over none. Both have to be this near to the ends to be taken for a midnight (and not
 * for a new time of day picked in the simulator). Wide enough for readings a second apart at many
 * times the speed, with one or two lost.
 */
const MIDNIGHT_MARGIN_S = 600;
/**
 * X-Plane's own day of the year has to differ from the day counted here for this long before it is
 * believed. At midnight the day and the time of day arrive a moment apart; a day picked in the
 * simulator stays.
 */
const DAY_SETTLE_MS = 3000;

/** An RPOS packet's velocity as a track and a ground speed. */
export function kinematicsFromRpos(reply: {
  lat: number; lon: number; elevationM: number; aglM: number; pitchDeg: number; headingTrue: number; rollDeg: number;
  eastMps: number; upMps: number; southMps: number;
}): Kinematics {
  const headingTrue = wrap360(reply.headingTrue);
  const groundSpeedKt = Math.hypot(reply.eastMps, reply.southMps) * KNOTS_PER_MPS;
  return {
    lat: reply.lat,
    lon: reply.lon,
    altitudeFt: reply.elevationM * FEET_PER_METRE,
    heightFt: reply.aglM * FEET_PER_METRE,
    headingTrue,
    trackTrue: groundSpeedKt < TRACK_FROM_KT ? headingTrue : wrap360((Math.atan2(reply.eastMps, -reply.southMps) * 180) / Math.PI),
    groundSpeedKt,
    verticalSpeedFpm: reply.upMps * FPM_PER_MPS,
    bankDeg: reply.rollDeg,
    pitchDeg: reply.pitchDeg,
  };
}

/** The latest value of each dataref, and the samples made from them. */
export class XPlaneValues {
  private readonly values = new Map<XPlaneKey, { value: number; at: number }>();
  private variation: number | null = null;
  /** UTC midnight of the day the simulated clock is in, as counted here; null until the first time of day has come. */
  private midnight: number | null = null;
  /** The year the link is counting in: this computer's at the first reading, one more each time the counted days pass a year's end. */
  private year: number | null = null;
  /** Since when X-Plane's own day has differed from the one counted here; null while they agree. */
  private dayDiffersSince: number | null = null;
  /** The time of day, in seconds, and when it was that: as X-Plane last gave it, or as it had run on to when its pace last changed. */
  private clock: { seconds: number; at: number } | null = null;

  /** Note a value and when it arrived, on a clock in milliseconds that does not jump. */
  set(key: XPlaneKey, value: number, at: number): void {
    if (!Number.isFinite(value)) return;
    if (key === 'zuluSeconds') {
      // Seconds since midnight, or it is not a time of day and is not taken for one.
      if (value < 0 || value > DAY_SECONDS) return;
      this.clock = { seconds: value, at };
      const before = this.values.get('zuluSeconds');
      // Midnight: the day counted here moves on with the time of day that starts again, and the year with it at its end.
      if (before && this.midnight !== null && before.value > DAY_SECONDS - MIDNIGHT_MARGIN_S && value < MIDNIGHT_MARGIN_S) {
        this.midnight += DAY_MS;
        this.year = new Date(this.midnight).getUTCFullYear();
      }
    }
    // Another pace, or a pause that begins or ends: the clock goes on from here, and not from where X-Plane last gave it.
    if ((key === 'paused' || key === 'simSpeed') && this.clock !== null && value !== this.get(key)) this.clock = { seconds: this.timeOfDay(this.clock, at), at };
    this.values.set(key, { value, at });
    if (key !== 'trueHeading' && key !== 'magHeading') return;
    // Variation is the difference of the two headings as the simulator has them at one moment.
    // Over UDP the true heading comes 20 times a second with the position and the magnetic one
    // twice a second, so a reading is taken when the magnetic heading arrives, against a true
    // heading no older than a few packets. (Or when both arrive together, as over the Web API.)
    const trueHeading = this.values.get('trueHeading');
    const magHeading = this.values.get('magHeading');
    if (!trueHeading || !magHeading) return;
    const together = trueHeading.at === magHeading.at;
    if (!together && (key !== 'magHeading' || at - trueHeading.at > PAIR_WINDOW_MS || at < trueHeading.at)) return;
    const reading = turnAngle(magHeading.value, trueHeading.value);
    if (this.variation === null || Math.abs(turnAngle(this.variation, reading)) > VARIATION_JUMP_DEG) {
      this.variation = reading;
    } else {
      // In a turn the two headings are a few hundredths of a second apart, which shows as jitter. Smooth it.
      this.variation += turnAngle(this.variation, reading) * VARIATION_GAIN;
    }
  }

  get(key: XPlaneKey): number | null {
    return this.values.get(key)?.value ?? null;
  }

  /**
   * Every value held, as X-Plane sent it and before anything is made of it:
   * `magHeading=78 tasMps=77.1666 ...`. For the log of the first sessions with a
   * real simulator, where what counts is what X-Plane really sends.
   */
  describe(): string {
    return [...this.values].map(([key, { value }]) => `${key}=${Number(value.toPrecision(9))}`).join(' ');
  }

  /** Forget some values: they are read from other datarefs from now on. */
  forget(keys: readonly XPlaneKey[]): void {
    for (const key of keys) this.values.delete(key);
  }

  /** Forget everything: the simulator was lost, or another aircraft was loaded. */
  clear(): void {
    this.values.clear();
    this.variation = null;
    this.midnight = null;
    this.year = null;
    this.dayDiffersSince = null;
    this.clock = null;
  }

  /** Magnetic variation by the simulator's own two headings, east positive; null until both have come. */
  get variationEast(): number | null {
    return this.variation;
  }

  /**
   * UTC in the simulated world. X-Plane gives the time of day and (from 12.4.1)
   * the day of the year, but no year: that is taken from this computer's clock,
   * as is the whole date when X-Plane does not give the day. Between the
   * once-a-second values the time runs on at the simulator's own rate.
   *
   * The date is taken once, when the first time of day arrives, and counted
   * on from there: a day more at each midnight of the simulator's. It is not
   * made anew for every sample, because the pieces do not fit at the seams.
   * The time of day and the day arrive apart, X-Plane's year never ends, and
   * this computer's midnight is not the simulator's. A flight across any of
   * those would see its clock go back a day or a year, or on a day. X-Plane's
   * own day is followed when it has differed from the day counted here for
   * a few seconds, which is what a new date picked in the simulator looks like.
   */
  simTime(now: number, wallClock: Date): number | null {
    if (this.clock === null) return null;
    const seconds = this.timeOfDay(this.clock, now);

    if (this.year === null) this.year = wallClock.getUTCFullYear();
    const theirs = this.xplaneDay(this.year);
    if (this.midnight === null) {
      this.midnight = theirs ?? Date.UTC(wallClock.getUTCFullYear(), wallClock.getUTCMonth(), wallClock.getUTCDate());
    } else if (theirs !== null && theirs !== this.midnight) {
      if (this.dayDiffersSince === null) this.dayDiffersSince = now;
      else if (now - this.dayDiffersSince >= DAY_SETTLE_MS) {
        this.midnight = theirs;
        this.dayDiffersSince = null;
      }
    } else {
      this.dayDiffersSince = null;
    }
    return this.midnight + Math.round(seconds * 1000);
  }

  /** The time of day at this moment, in seconds: what the clock said, run on at X-Plane's present pace. */
  private timeOfDay(clock: { seconds: number; at: number }, now: number): number {
    const paused = this.get('paused') === 1;
    const speed = this.get('simSpeed');
    const rate = paused || speed === 0 ? 0 : Math.max(1, Math.min(1024, speed ?? 1));
    return clock.seconds + (Math.max(0, now - clock.at) / 1000) * rate;
  }

  /**
   * UTC midnight of X-Plane's own day of the year, in the year the link is
   * counting in; null if X-Plane gives no day. A date picked in the simulator
   * is a date in that year, whichever it is: the year changes only when the
   * days counted here pass its end (see set), so that day 0 after day 364 is
   * the first of January of the year that follows, and nothing else moves it.
   */
  private xplaneDay(year: number): number | null {
    const days = this.get('zuluDays');
    if (days === null || days < 0 || days > 366) return null;
    return Date.UTC(year, 0, 1 + Math.round(days));
  }

  /** The kinematics from datarefs, for the link that has no RPOS stream. Null until all the necessary ones have come. */
  kinematics(): Kinematics | null {
    const lat = this.get('lat');
    const lon = this.get('lon');
    const elevation = this.get('elevationM');
    const heading = this.get('trueHeading');
    const speed = this.get('groundSpeedMps');
    if (lat === null || lon === null || elevation === null || heading === null || speed === null) return null;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    const headingTrue = wrap360(heading);
    const groundSpeedKt = Math.max(0, speed) * KNOTS_PER_MPS;
    const track = this.get('trackTrue');
    const agl = this.get('aglM');
    return {
      lat,
      lon,
      altitudeFt: elevation * FEET_PER_METRE,
      heightFt: agl === null ? null : agl * FEET_PER_METRE,
      headingTrue,
      trackTrue: track === null || groundSpeedKt < TRACK_FROM_KT ? headingTrue : wrap360(track),
      groundSpeedKt,
      verticalSpeedFpm: this.get('verticalFpm'),
      bankDeg: this.get('roll'),
      pitchDeg: this.get('pitch'),
    };
  }

  /** A sample, or null while the variation is not yet known (the magnetic heading is not optional). */
  ownship(kinematics: Kinematics, now: number, wallClock: Date): OwnshipSample | null {
    if (this.variation === null) return null;
    const tas = this.get('tasMps');
    const wind = this.get('windMps');
    const windFrom = this.get('windFrom');
    const onGround = this.get('onGround');
    return {
      simTime: this.simTime(now, wallClock),
      lat: kinematics.lat,
      lon: kinematics.lon,
      altitudeFt: kinematics.altitudeFt,
      heightFt: kinematics.heightFt,
      headingTrue: kinematics.headingTrue,
      headingMag: wrap360(kinematics.headingTrue - this.variation),
      trackTrue: kinematics.trackTrue,
      groundSpeedKt: kinematics.groundSpeedKt,
      tasKt: tas === null ? null : Math.max(0, tas) * KNOTS_PER_MPS,
      iasKt: this.get('iasKt'),
      mach: this.get('mach'),
      verticalSpeedFpm: kinematics.verticalSpeedFpm,
      bankDeg: kinematics.bankDeg,
      pitchDeg: kinematics.pitchDeg,
      windFromTrue: windFrom === null ? null : wrap360(windFrom),
      windKt: wind === null ? null : Math.max(0, wind) * KNOTS_PER_MPS,
      onGround: onGround === null ? null : onGround >= 0.5,
      paused: this.get('paused') === 1,
    };
  }

  /** The slow state. `bug` says what the heading mode's values mean in this aircraft; X-Plane's own autopilot by default. */
  slow(bug: XPlaneBug = STOCK_XPLANE.bug): SlowState {
    const megahertz = (value: number | null, perMegahertz: number): number | null => {
      if (value === null) return null;
      const mhz = Math.round(value) / perMegahertz;
      return mhz >= 100 && mhz <= 200 ? mhz : null;
    };
    const shown = this.get('headingBug');
    const status = this.get('headingStatus');
    const servos = this.get('servosOn');
    const adf = this.get('adf1');
    const code = this.get('transponder');
    return {
      autopilot: {
        engaged: servos === null ? null : Math.abs(servos) >= 0.5,
        // For X-Plane's own autopilot 0 is off and 2 is captured; 1 would be armed, which is not yet flying the heading.
        headingMode: status === null || bug.headingMode === null ? null : bug.headingMode.on.includes(Math.round(status)),
        headingBugMag: shown === null ? null : wrap360(shown),
        bankLimitDeg: this.bankLimitDeg(),
      },
      radios: {
        // COM comes in kilohertz, NAV in hundredths of a megahertz.
        comMhz: [megahertz(this.get('com1Khz'), 1000), megahertz(this.get('com2Khz'), 1000)],
        navMhz: [megahertz(this.get('nav1'), 100), megahertz(this.get('nav2'), 100)],
        adfKhz: adf === null || adf < 0 || adf > 5000 ? null : Math.round(adf),
        transponderCode: code === null || code < 0 || code > 7777 ? null : Math.round(code),
      },
      aircraft: { title: null, type: this.aircraftType() },
    };
  }

  /** The limit that is chosen, of the six. Null for a choice of none of them (0 is "automatic", and what that comes to is not said). */
  private bankLimitDeg(): number | null {
    const key = BANK_KEYS[Math.round(this.get('bankMode') ?? 0) - 1];
    return key === undefined ? null : bankLimit(this.get(key));
  }

  /**
   * The ICAO type designator, read a character at a time. Nothing until all four characters have
   * been answered for: "C1" on the way to "C172" is not an aircraft, and whoever takes it for one
   * takes the C172 that follows for another (the type is read anew after every loss of the link).
   */
  private aircraftType(): string | null {
    if (!this.typeAnswered) return null;
    let type = '';
    for (const key of TYPE_KEYS) {
      const code = this.get(key) ?? 0;
      const char = String.fromCharCode(Math.round(code));
      if (!/^[A-Za-z0-9]$/.test(char)) break;
      type += char.toUpperCase();
    }
    return type === '' ? null : type;
  }

  /** True once X-Plane has answered for every character of the aircraft's type: which aircraft it is can be said. */
  get typeAnswered(): boolean {
    return TYPE_KEYS.every((key) => this.get(key) !== null);
  }
}
