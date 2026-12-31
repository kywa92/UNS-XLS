/**
 * The built-in flight model: a point-mass aircraft with a heading-hold
 * autopilot.
 *
 * It stands in for a simulator where there is none: in tests, in the
 * demonstration flight, and as the aircraft the guidance
 * is developed against. So what it models is what matters to something that
 * steers by the heading bug:
 *
 *   - the autopilot turns towards the bug the short way round;
 *   - it banks in proportion to the heading error, up to a bank limit and to
 *     the bank that gives its turn-rate limit, whichever is less;
 *   - bank changes no faster than a roll rate, and lags its command;
 *   - the turn follows from bank and true airspeed (a coordinated turn);
 *   - wind carries the aircraft, so track and heading differ;
 *   - the bug can be made to move in whole degrees, as most MSFS aircraft do;
 *   - the autopilot can be made to settle beside its bug, as one does whose
 *     direction gyro has drifted;
 *   - it can be given another law than the ordinary one, because real
 *     autopilots differ in how they turn a heading error into bank;
 *   - the air can be made rough, so that the bank wanders.
 *
 * It has no engine, no climb performance and no ground handling. Altitude and
 * true airspeed are whatever they are set to, and so are the rate it climbs at
 * and the speed it rolls at on the ground: the simulator round it (src/core/world)
 * sets them as an engine and a pilot would.
 *
 * Pure and repeatable: the same calls give the same flight. Whoever owns the
 * model moves time on with step().
 */

import { advance, turnAngle, wrap360 } from '../geo/course.ts';
import type { Position } from '../geo/position.ts';
import type { HeadingBugTarget, OwnshipSample, SlowState } from './types.ts';

const RAD = Math.PI / 180;
/** A coordinated turn: degrees per second = TURN_CONSTANT x tan(bank) / true airspeed in knots. */
const TURN_CONSTANT = (9.80665 / 0.514444) / RAD;
/** Longest stretch integrated in one piece. step() cuts longer times up, so a slow caller gets the same flight. */
const MAX_SUBSTEP_S = 0.05;

/**
 * The bank an autopilot asks for, in degrees to the right, for what is left to turn (degrees, to the
 * right if positive) and how the aircraft flies now; `seconds` have gone by since it was last asked.
 * The bank limit, the roll rate and the lag of the model apply to what it asks for.
 */
export type AutopilotLaw = (leftDeg: number, now: { bankDeg: number; turnRateDegPerSec: number; tasKt: number }, seconds: number) => number;

export interface FlightModelOptions {
  position?: Position;
  altitudeFt?: number;
  /** Elevation of the ground under the aircraft, feet. */
  groundFt?: number;
  headingTrue?: number;
  tasKt?: number;
  /** Where the wind blows from, degrees true, and its speed. */
  windFromTrue?: number;
  windKt?: number;
  /** Magnetic variation, east positive. */
  variationEast?: number;
  /** Start in heading mode (default), or with the wings held level. */
  headingMode?: boolean;
  /** Where the heading bug starts, degrees magnetic. Default: the starting heading. */
  headingBugMag?: number;
  /** Greatest bank in heading mode, degrees. */
  bankLimitDeg?: number;
  /** Greatest turn rate in heading mode, degrees a second. 3 is a standard-rate turn; 0 means no such limit. */
  turnRateLimit?: number;
  /** How fast bank can change, degrees a second. */
  rollRateDegPerSec?: number;
  /** Lag of the bank behind its command, seconds. */
  rollLagSeconds?: number;
  /** Degrees of bank asked for per degree of heading error. */
  bankPerDegree?: number;
  /** The bug moves in steps of this many degrees: 1 for whole degrees, 0 to keep fractions. */
  bugStepDeg?: number;
  /** The autopilot holds the aircraft this many degrees to the right of its bug: a direction gyro that has drifted. */
  bugOffsetDeg?: number;
  /** Another law for the bank than so many degrees for each degree of heading error. */
  law?: AutopilotLaw;
  /** Rough air: the spread of the roll that the air adds, in degrees a second. The same air every time. 0: calm. */
  roughAirDegPerSec?: number;
  /** UTC when the flight starts, milliseconds since the Unix epoch. */
  startTime?: number;
  onGround?: boolean;
}

/** 25 December 2026, 18:42 UTC: the moment the tests' units are switched on. */
const DEFAULT_START_TIME = Date.UTC(2026, 11, 25, 18, 42, 0);

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

export class FlightModel implements HeadingBugTarget {
  position: Position;
  altitudeFt: number;
  groundFt: number;
  tasKt: number;
  windFromTrue: number;
  windKt: number;
  variationEast: number;
  headingMode: boolean;
  onGround: boolean;
  paused = false;
  /** How fast it climbs, in feet a minute; negative when it descends. In the air only. */
  verticalSpeedFpm = 0;
  /** How fast it rolls straight ahead on the ground, in knots. */
  rollKt = 0;

  private readonly bankLimitDeg: number;
  private readonly turnRateLimit: number;
  private readonly rollRate: number;
  private readonly rollLag: number;
  private readonly bankPerDegree: number;
  private readonly bugStep: number;
  private readonly bugOffset: number;
  private readonly law: AutopilotLaw;
  private readonly roughAir: number;

  /** The roll that the air adds now, in degrees a second, and where the sequence of its numbers stands. */
  private gust = 0;
  private seed = 4711;
  private heading: number;
  private bank = 0;
  private bugMag: number;
  private elapsedMs = 0;
  private readonly startTime: number;

  constructor(options: FlightModelOptions = {}) {
    this.position = { ...(options.position ?? { lat: 33.675, lon: -117.868 }) };
    this.altitudeFt = options.altitudeFt ?? 5000;
    this.groundFt = options.groundFt ?? 0;
    this.heading = wrap360(options.headingTrue ?? 90);
    this.tasKt = options.tasKt ?? 150;
    this.windFromTrue = wrap360(options.windFromTrue ?? 0);
    this.windKt = options.windKt ?? 0;
    this.variationEast = options.variationEast ?? 0;
    this.headingMode = options.headingMode ?? true;
    this.bankLimitDeg = options.bankLimitDeg ?? 25;
    this.turnRateLimit = options.turnRateLimit ?? 3;
    this.rollRate = options.rollRateDegPerSec ?? 5;
    this.rollLag = options.rollLagSeconds ?? 0.7;
    this.bankPerDegree = options.bankPerDegree ?? 1.5;
    this.bugStep = options.bugStepDeg ?? 0;
    this.bugOffset = options.bugOffsetDeg ?? 0;
    this.law = options.law ?? ((leftDeg) => leftDeg * this.bankPerDegree);
    this.roughAir = options.roughAirDegPerSec ?? 0;
    this.startTime = options.startTime ?? DEFAULT_START_TIME;
    this.onGround = options.onGround ?? false;
    this.bugMag = 0;
    this.setHeadingBug(options.headingBugMag ?? this.heading - this.variationEast);
  }

  /** Set the heading bug, degrees magnetic. It lands on the nearest step if the bug moves in steps. */
  setHeadingBug(magneticDegrees: number): void {
    if (!Number.isFinite(magneticDegrees)) return;
    const stepped = this.bugStep > 0 ? Math.round(magneticDegrees / this.bugStep) * this.bugStep : magneticDegrees;
    this.bugMag = wrap360(stepped);
  }

  get headingBugMag(): number {
    return this.bugMag;
  }

  get headingTrue(): number {
    return this.heading;
  }

  get bankDeg(): number {
    return this.bank;
  }

  /** Seconds of simulated time since the flight started. */
  get elapsedSeconds(): number {
    return this.elapsedMs / 1000;
  }

  /** The bank the autopilot will not exceed at the present speed. */
  get bankAvailableDeg(): number {
    if (this.turnRateLimit <= 0) return this.bankLimitDeg;
    const forTurnRate = Math.atan((this.turnRateLimit * this.tasKt) / TURN_CONSTANT) / RAD;
    return Math.min(this.bankLimitDeg, forTurnRate);
  }

  /** Point the aircraft another way, with its wings level: it has been put somewhere. The bug stays where it is. */
  turnTo(headingTrue: number): void {
    this.heading = wrap360(headingTrue);
    this.bank = 0;
  }

  /** Move time on. Nothing moves in a pause, and an aircraft on the ground that does not roll stands still. */
  step(seconds: number): void {
    if (!(seconds > 0) || this.paused) return;
    let left = seconds;
    while (left > 1e-9) {
      const dt = Math.min(left, MAX_SUBSTEP_S);
      this.advanceBy(dt);
      left -= dt;
    }
    this.elapsedMs += seconds * 1000;
  }

  private advanceBy(dt: number): void {
    if (this.onGround) {
      this.bank = 0;
      if (this.rollKt > 0) this.position = advance(this.position, this.heading, (this.rollKt * dt) / 3600);
      return;
    }
    this.altitudeFt += (this.verticalSpeedFpm * dt) / 60;
    // The autopilot: bank towards the bug, or level the wings when heading mode is off.
    const limit = this.bankAvailableDeg;
    const error = turnAngle(this.heading, this.bugMag + this.variationEast + this.bugOffset);
    const now = { bankDeg: this.bank, turnRateDegPerSec: this.turnRate(), tasKt: this.tasKt };
    const wanted = this.headingMode ? clamp(this.law(error, now, dt), -limit, limit) : 0;
    // Bank lags its command and cannot change faster than the roll rate.
    const lagged = this.rollLag > 0 ? (wanted - this.bank) * (1 - Math.exp(-dt / this.rollLag)) : wanted - this.bank;
    this.bank += clamp(lagged, -this.rollRate * dt, this.rollRate * dt);
    if (this.roughAir > 0) {
      // Each gust lasts about a second.
      this.gust += -this.gust * dt + this.random() * this.roughAir * Math.sqrt(2 * dt);
      this.bank += this.gust * dt;
    }

    this.heading = wrap360(this.heading + this.turnRate() * dt);

    const { trackTrue, groundSpeedKt } = this.overTheGround();
    this.position = advance(this.position, trackTrue, (groundSpeedKt * dt) / 3600);
  }

  /** The rate the aircraft turns at with the bank it has, in degrees a second. */
  private turnRate(): number {
    return this.tasKt > 1 ? (TURN_CONSTANT * Math.tan(this.bank * RAD)) / this.tasKt : 0;
  }

  /** A number spread about nothing, as chance would have it (a spread of 1), from a sequence that is the same every time. */
  private random(): number {
    let sum = 0;
    for (let i = 0; i < 12; i++) {
      // Multiplied as whole numbers of 32 bits. The full product is more than a number holds exactly: with it rounded, the
      // sequence began again after ten thousand numbers and leaned to the left, and the aircraft settled beside its bug in
      // air that should only be rough.
      this.seed = (Math.imul(this.seed, 1_103_515_245) + 12_345) & 0x7fff_ffff;
      sum += this.seed / 2_147_483_648;
    }
    return sum - 6;
  }

  /** Track and ground speed: the aircraft's own velocity plus the wind's. */
  private overTheGround(): { trackTrue: number; groundSpeedKt: number } {
    if (this.onGround) return { trackTrue: this.heading, groundSpeedKt: this.rollKt };
    const east = this.tasKt * Math.sin(this.heading * RAD) - this.windKt * Math.sin(this.windFromTrue * RAD);
    const north = this.tasKt * Math.cos(this.heading * RAD) - this.windKt * Math.cos(this.windFromTrue * RAD);
    const groundSpeedKt = Math.hypot(east, north);
    if (groundSpeedKt < 0.5) return { trackTrue: this.heading, groundSpeedKt };
    return { trackTrue: wrap360(Math.atan2(east, north) / RAD), groundSpeedKt };
  }

  sample(): OwnshipSample {
    const { trackTrue, groundSpeedKt } = this.overTheGround();
    const tas = this.onGround ? this.rollKt : this.tasKt;
    // Rough standard-atmosphere figures; good enough for a demonstration.
    const density = Math.max(0.05, 1 - 6.8756e-6 * this.altitudeFt) ** 4.2559;
    const speedOfSoundKt = 661.47 * Math.sqrt(Math.max(0.75, 1 - 6.8756e-6 * Math.min(this.altitudeFt, 36_089)));
    return {
      simTime: this.startTime + Math.round(this.elapsedMs),
      lat: this.position.lat,
      lon: this.position.lon,
      altitudeFt: this.onGround ? this.groundFt : this.altitudeFt,
      heightFt: this.onGround ? 0 : this.altitudeFt - this.groundFt,
      headingTrue: this.heading,
      headingMag: wrap360(this.heading - this.variationEast),
      trackTrue,
      groundSpeedKt,
      tasKt: tas,
      iasKt: tas * Math.sqrt(density),
      mach: tas / speedOfSoundKt,
      verticalSpeedFpm: this.onGround ? 0 : this.verticalSpeedFpm,
      bankDeg: this.bank,
      // The way the aircraft goes up, and a little more for the wing: near enough for a display.
      pitchDeg: this.onGround || this.verticalSpeedFpm === 0 ? 0 : Math.atan2(this.verticalSpeedFpm / 101.27, Math.max(1, this.tasKt)) / RAD,
      windFromTrue: this.windFromTrue,
      windKt: this.windKt,
      onGround: this.onGround,
      paused: this.paused,
    };
  }

  slow(): SlowState {
    return {
      autopilot: { engaged: !this.onGround, headingMode: this.headingMode, headingBugMag: this.bugMag, bankLimitDeg: this.bankLimitDeg },
      radios: { comMhz: [121.5, 132.55], navMhz: [116.9, 114.5], adfKhz: 610, transponderCode: 1200 },
      aircraft: { title: 'UNS-XLS built-in aircraft', type: 'DEMO' },
    };
  }
}
