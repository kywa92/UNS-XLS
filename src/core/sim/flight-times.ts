/**
 * Takeoff time, landing time and flight time, as PLAN 5/8 shows them.
 *
 * The rules:
 *
 *   TAKEOFF      the time at weight off wheels plus 10 seconds
 *   LAND         the time at weight on wheels, shown only once the aircraft
 *                has been on the ground for 10 seconds
 *   FLIGHT TIME  elapsed since takeoff, in hours and minutes; it stops at landing
 *
 * The 10 seconds keep a bounce or a touch-and-go from counting as a landing
 * followed by a new flight.
 *
 * TAKEOFF and LAND are readings of the unit's clock, which follows the
 * simulator's. The ten seconds and FLIGHT TIME are not differences of such
 * readings: they are counted, in the steps the clock makes from one sample to
 * the next. So a pause stops the count and time acceleration speeds it up,
 * but a clock that is set (the pilot picks another time of day in the
 * simulator, which pilots do in the middle of a flight) adds nothing and
 * takes nothing away. A step is taken for a set clock when the simulator's
 * clock went back by more than a few seconds, or forward further than the
 * fastest time acceleration could have carried it in the time that passed on
 * this computer.
 *
 * A small step back is not a set clock. A link runs the simulator's time on
 * between the readings it gets once a second; when the simulator runs slower
 * than that, each reading puts the clock back a little. Those steps are
 * counted as what they are, time taken off again, so that the count comes to
 * what the clock has really moved.
 */

/** How long the aircraft must stay off, or on, the ground before it counts. */
export const GROUND_SETTLE_MS = 10_000;
/** The fastest a simulator's clock runs: seconds of simulated time for each real second, with room to spare. */
export const MAX_CLOCK_RATE = 512;
/** Two samples that arrive together may still be this far apart on the simulator's clock. */
export const CLOCK_SLACK_MS = 2000;
/** A step back of up to this much is the clock being put right, not being set. */
export const SMALL_STEP_BACK_MS = 5000;

export class FlightTimes {
  /** When the present flight took off (liftoff plus the settling time), or null before the first one. */
  takeoffAt: number | null = null;
  /** When it touched down, or null while it is in the air or has not flown. */
  landAt: number | null = null;

  /** Whether the aircraft is taken to be flying. */
  private airborne = false;
  /** The on-ground state last reported. */
  private reported: boolean | null = null;
  /** Time counted since the on-ground state last changed, and time counted as flown. */
  private sinceChangeMs = 0;
  private flownMs = 0;
  /** The clocks at the last sample: the unit's and this computer's. */
  private last: { unit: number; host: number } | null = null;

  /** Forget everything, as at power-up. */
  reset(): void {
    this.takeoffAt = null;
    this.landAt = null;
    this.airborne = false;
    this.reported = null;
    this.sinceChangeMs = 0;
    this.flownMs = 0;
    this.last = null;
  }

  /**
   * Feed the simulator's on-ground flag, with the unit's time and this
   * computer's, both in milliseconds.
   */
  update(onGround: boolean, now: number, hostNow: number): void {
    let step = 0;
    if (this.last !== null) {
      const unitStep = now - this.last.unit;
      const hostStep = hostNow - this.last.host;
      // What the clock could have done by itself counts, a little step back included. Anything else is a clock that was set.
      if (hostStep >= 0 && unitStep >= -SMALL_STEP_BACK_MS && unitStep <= hostStep * MAX_CLOCK_RATE + CLOCK_SLACK_MS) step = unitStep;
    }
    this.last = { unit: now, host: hostNow };
    if (this.airborne) this.flownMs = Math.max(0, this.flownMs + step);

    if (this.reported !== onGround) {
      this.reported = onGround;
      this.sinceChangeMs = 0;
      return;
    }
    this.sinceChangeMs = Math.max(0, this.sinceChangeMs + step);
    if (this.sinceChangeMs < GROUND_SETTLE_MS) return;
    if (!onGround && !this.airborne) {
      this.airborne = true;
      // The takeoff was when the ten seconds were up, which may be a little before this sample.
      this.flownMs = this.sinceChangeMs - GROUND_SETTLE_MS;
      this.takeoffAt = now - this.flownMs;
      this.landAt = null;
    } else if (onGround && this.airborne) {
      this.airborne = false;
      // The landing was the touchdown: what has been counted since then was not flown.
      this.flownMs = Math.max(0, this.flownMs - this.sinceChangeMs);
      this.landAt = now - this.sinceChangeMs;
    }
  }

  /** Milliseconds flown so far, or in the flight that has ended; null before the first takeoff. */
  flightTime(): number | null {
    return this.takeoffAt === null ? null : this.flownMs;
  }
}
