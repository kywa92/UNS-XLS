/**
 * The time by which everything round the aircraft flies.
 *
 * It is the simulated world's own time wherever that can be believed: it stands still in a
 * pause and runs fast under time acceleration. But a simulator's clock is also something
 * that a person sets to the evening and that a plugin holds at noon, and nobody flies any
 * farther for that. And a link runs it on between the readings that it gets once a second:
 * where the simulator does not keep up with what it says, each reading puts it back a little.
 * So what is counted here is only what goes forward, beyond where the clock has been, and
 * only as much as can have passed: this clock never goes back and never leaps.
 *
 * It takes a clock for one that was set by the same measure as the flight time does
 * (sim/flight-times.ts), and differs in what it makes of a step back: the flight time takes
 * it off again, and this one waits until it is made up for.
 *
 * Pure: the time in the room is what the caller says it is.
 */

import { CLOCK_SLACK_MS, MAX_CLOCK_RATE, SMALL_STEP_BACK_MS } from '../sim/flight-times.ts';

/** After a reading the time runs on for no longer than this without another. */
const RUNS_ON_MS = 250;
/** A clock that in so long a time has got no farther than this share of it is held. The slowest that a simulator runs is a sixteenth of the time in the room. */
const WATCHED_MS = 3000;
const HELD_BELOW = 0.05;

export class FlightClock {
  /** The two clocks at the last reading: the simulator's (null if it has none) and the one in the room. */
  private last: { world: number | null; room: number } | null = null;
  private flown = 0;
  /** The farthest that the simulator's clock has got. */
  private farthest = 0;
  private stands = false;
  /** How long the simulator's clock has been watched, how far it has got in that time, and what came of the last watch. */
  private watched = 0;
  private progress = 0;
  private held = false;

  /** Whether there has been a reading. Before that there is no time. */
  get running(): boolean {
    return this.last !== null;
  }

  clear(): void {
    this.last = null;
    this.flown = 0;
    this.stands = false;
    this.held = false;
    this.watched = 0;
    this.progress = 0;
  }

  /**
   * The simulator's clock says this; null if it has none, and then the one in the room has to do.
   * Returns how long everything has flown since the last reading, in milliseconds.
   */
  read(world: number | null, room: number, paused: boolean): number {
    const { last } = this;
    this.last = { world, room };
    this.stands = paused;
    if (last === null || world === null || last.world === null) this.farthest = world ?? 0;
    if (last === null) return 0;
    const inRoom = Math.max(0, room - last.room);
    const passed = world === null || last.world === null ? (paused ? 0 : inRoom) : this.passed(world - last.world, world, inRoom, paused);
    this.flown += passed;
    return passed;
  }

  private passed(ahead: number, world: number, inRoom: number, paused: boolean): number {
    if (ahead < -SMALL_STEP_BACK_MS || ahead > inRoom * MAX_CLOCK_RATE + CLOCK_SLACK_MS) {
      // Set to another time of day. Everything has flown on for as long as it took to notice.
      this.farthest = world;
      return paused ? 0 : inRoom;
    }
    const further = Math.max(0, world - this.farthest);
    this.farthest += further;
    if (paused) return further;
    this.watched += inRoom;
    this.progress += further;
    if (this.watched >= WATCHED_MS) {
      this.held = this.progress < this.watched * HELD_BELOW;
      this.watched = 0;
      this.progress = 0;
    }
    return this.held ? inRoom : further;
  }

  /** The time at a moment in the room, in milliseconds from the first reading on. Between two readings it runs on as the clock in the room does. */
  at(room: number): number {
    if (this.last === null || this.stands) return this.flown;
    return this.flown + Math.max(0, Math.min(RUNS_ON_MS, room - this.last.room));
  }
}
