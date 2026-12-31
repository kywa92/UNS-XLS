/**
 * The wind, and what it does to an aircraft that is steered by its heading.
 *
 * The unit asks the aircraft's autopilot for a heading, and what it wants is a
 * track over the ground. The two differ by what the wind does: an aircraft in a
 * crosswind points to one side of where it goes. So every heading the unit asks
 * for is worked out from the wind (`headingForTrack`), and so is the place where
 * a turn has to begin: the wind carries the aircraft along for as long as the
 * turn lasts (turn.ts).
 *
 * Which wind. The simulator says what the wind is where the aircraft flies, and
 * the unit begins with that. It also sees the wind for itself: an aircraft that
 * flies straight moves over the ground by its own speed through the air and by
 * the wind, so the wind is what is left when the first is taken from the
 * whole. In steady flight the unit brings the simulator's wind into line with
 * what it sees, slowly, and keeps the difference through a turn, where it sees
 * nothing clearly. The result:
 *
 *   - the wind is right from the first moment, and follows at once when the
 *     simulator's wind changes with height;
 *   - on a straight leg the heading that the unit asks for gives exactly the
 *     track it wants, also where the simulator's wind is not quite the wind that
 *     moves the aircraft, or where a link has its direction wrong;
 *   - a simulator that reports no wind is reckoned for from the aircraft's
 *     motion alone, and one that reports no true airspeed from its wind. With
 *     neither, what is left is the drift that the aircraft shows, which is the
 *     crosswind and nothing of the wind along the track.
 *
 * Pure and repeatable. Nothing here knows of legs or of the heading bug.
 */

import { turnAngle, wrap360 } from '../geo/course.ts';

const RAD = Math.PI / 180;

/** A speed with its direction, in knots: how fast towards the north and how fast towards the east. */
export interface Velocity {
  north: number;
  east: number;
}

export const CALM: Velocity = Object.freeze({ north: 0, east: 0 });

/** A speed in a direction, degrees true. */
export function velocity(towardsTrue: number, knots: number): Velocity {
  return { north: knots * Math.cos(towardsTrue * RAD), east: knots * Math.sin(towardsTrue * RAD) };
}

/** The way the air moves, from where the wind blows from and how hard it blows. */
export function windVelocity(fromTrue: number, knots: number): Velocity {
  return velocity(fromTrue + 180, knots);
}

export function speedOf(v: Velocity): number {
  return Math.hypot(v.north, v.east);
}

/** Where a velocity leads, degrees true. North for no speed at all. */
export function directionOf(v: Velocity): number {
  return wrap360(Math.atan2(v.east, v.north) / RAD);
}

function plus(a: Velocity, b: Velocity): Velocity {
  return { north: a.north + b.north, east: a.east + b.east };
}

function minus(a: Velocity, b: Velocity): Velocity {
  return { north: a.north - b.north, east: a.east - b.east };
}

/** The air the aircraft flies in: its true airspeed, and the way the air itself moves over the ground. */
export interface Air {
  tasKt: number;
  wind: Velocity;
}

/** Where a wind blows from, degrees true, and how hard: as a weather report gives it. */
export function windFrom(wind: Velocity): { fromTrue: number; kt: number } {
  const kt = speedOf(wind);
  return { fromTrue: kt < 1e-9 ? 0 : wrap360(directionOf(wind) + 180), kt };
}

export interface Crabbed {
  /** The heading that gives the track, degrees true. */
  headingTrue: number;
  /** The speed over the ground along the track, in knots. Nothing or less where the wind is stronger than the aircraft is fast. */
  groundSpeedKt: number;
  /** False where the aircraft cannot hold the track in this wind. The heading is then the nearest it can do. */
  held: boolean;
}

/**
 * The heading that takes an aircraft along a track in moving air (the wind triangle): it points into
 * the wind by as much as makes its own speed across the track equal the wind's. The wind along the
 * track is added to what is left of its speed.
 */
export function headingForTrack(trackTrue: number, air: Air): Crabbed {
  const track = trackTrue * RAD;
  // The wind along the track, and across it: positive where it carries the aircraft to the right.
  const along = air.wind.north * Math.cos(track) + air.wind.east * Math.sin(track);
  const across = -air.wind.north * Math.sin(track) + air.wind.east * Math.cos(track);
  const sine = air.tasKt > 0 ? -across / air.tasKt : 0;
  const crab = Math.asin(Math.min(1, Math.max(-1, sine)));
  const groundSpeedKt = air.tasKt * Math.cos(crab) + along;
  return { headingTrue: wrap360(trackTrue + crab / RAD), groundSpeedKt, held: air.tasKt > 0 && Math.abs(sine) <= 1 && groundSpeedKt > 0 };
}

/** What the unit is told of the aircraft's motion with each sample. */
export interface Motion {
  trackTrue: number;
  groundSpeedKt: number;
  headingTrue: number;
  /** True airspeed, where the simulator gives it. */
  tasKt: number | null;
  /** The wind as the simulator reports it, where it does. */
  windFromTrue: number | null;
  windKt: number | null;
  bankDeg: number | null;
}

/** Below this the aircraft is not reckoned to fly through the air at all: no wind can be told from it, and no heading worked out. */
export const MIN_AIRSPEED_KT = 30;
/** The aircraft flies straight enough to show the wind while it banks no more than this. */
const STEADY_BANK_DEG = 5;
/** Where the simulator does not give the bank: while the heading changes no faster than this, in degrees a second. */
const STEADY_TURN_RATE = 0.5;
/** What the unit sees for itself takes this long to bring the simulator's wind most of the way into line, in seconds. */
export const WIND_SETTLE_SECONDS = 8;

export class WindEstimate {
  /** What the aircraft's own motion adds to the wind that the simulator reports. */
  private correction: Velocity = CALM;
  /** True while the simulator reported a wind with the last sample. */
  private reported = false;
  private present: Air | null = null;
  private lastHeading: number | null = null;

  /** Forget everything: another aircraft, or one that has been put somewhere else. */
  reset(): void {
    this.correction = CALM;
    this.reported = false;
    this.present = null;
    this.lastHeading = null;
  }

  /** The air as the unit has it now. Null while the aircraft does not move through it fast enough to tell. */
  get air(): Air | null {
    return this.present;
  }

  /**
   * A sample of the aircraft's motion, and the seconds since the one before. `flying` is false on the
   * ground, where the wheels and not the wind decide how the aircraft moves: the wind is then taken as
   * it is reported, and nothing is learned.
   */
  update(motion: Motion, seconds: number, flying: boolean): void {
    const ground = velocity(motion.trackTrue, motion.groundSpeedKt);
    const reported = motion.windFromTrue !== null && motion.windKt !== null ? windVelocity(motion.windFromTrue, motion.windKt) : null;
    // The wind does not leap when the simulator begins to report one, or ceases to.
    if ((reported !== null) !== this.reported && this.present !== null) this.correction = minus(this.present.wind, reported ?? CALM);
    this.reported = reported !== null;
    const base = reported ?? CALM;
    const before = plus(base, this.correction);

    // The speed through the air: the simulator's, or else what the motion over the ground leaves when the wind is taken from it.
    const given = motion.tasKt !== null && motion.tasKt >= MIN_AIRSPEED_KT ? motion.tasKt : null;
    const reckoned = speedOf(minus(ground, before));
    const tasKt = given ?? (reckoned >= MIN_AIRSPEED_KT ? reckoned : null);

    // Without a bank from the simulator, and without a heading before this one, there is no telling whether the aircraft turns.
    const turning = this.lastHeading === null || seconds <= 0 ? null : Math.abs(turnAngle(this.lastHeading, motion.headingTrue)) / seconds;
    this.lastHeading = motion.headingTrue;
    const steady = motion.bankDeg !== null ? Math.abs(motion.bankDeg) <= STEADY_BANK_DEG : turning !== null && turning <= STEADY_TURN_RATE;

    if (!flying) {
      // On the ground only the simulator's own airspeed counts: what the wheels do is no motion through the air.
      this.present = given === null ? null : { tasKt: given, wind: before };
      return;
    }
    if (tasKt === null) {
      this.present = null;
      return;
    }
    if (steady && seconds > 0) {
      // What the aircraft shows: its motion over the ground less its motion through the air.
      const seen = minus(ground, velocity(motion.headingTrue, tasKt));
      const wanted = minus(seen, base);
      const share = 1 - Math.exp(-seconds / WIND_SETTLE_SECONDS);
      this.correction = { north: this.correction.north + (wanted.north - this.correction.north) * share, east: this.correction.east + (wanted.east - this.correction.east) * share };
    }
    this.present = { tasKt, wind: plus(base, this.correction) };
  }
}
