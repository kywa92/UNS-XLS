/**
 * The test of the heading bug: does this aircraft take what the unit sets?
 *
 * The pilot asks for it from the steering panel, with the unit not steering.
 * The unit moves the bug five degrees to the right of where the simulator
 * shows it, waits for the simulator to show it there, and puts it back. An
 * aircraft that takes the bug shows it within a second or two. One that does
 * not needs a profile of its own, and the pilot knows it before the first
 * flight, not in the first turn.
 *
 * The bug stays away for a second at the least, however soon the simulator
 * shows it there. The unit sees only what the simulator says. An aircraft
 * with an autopilot panel of its own can keep a bug that the simulator's
 * does not move, and only the pilot's eyes on the cockpit can tell: so the
 * bug is away long enough to be seen.
 *
 * It can be done on the ground: nothing has to fly, and no leg is needed.
 * In the air, with the autopilot in heading mode, the aircraft begins to
 * follow the bug for the second or two that it is away.
 *
 * Pure. Whoever owns this passes the headings it returns on to the simulator.
 */

import { wrap360 } from '../geo/course.ts';
import type { BugResolution } from './coupling.ts';
import { bugStandsOn, onBugStep } from './coupling.ts';

/** The bug is moved this far to the right for the test. */
export const PROBE_TURN_DEG = 5;
/** The simulator is given this long to show the bug where the unit put it. */
export const PROBE_WAIT_MS = 3000;
/** The bug stays where the test put it for at least this long, so that the pilot sees it move in the cockpit. */
export const PROBE_SHOW_MS = 1000;

/**
 *   idle       no test has been made of this aircraft
 *   running    the unit has moved the bug, and waits to see it there or for the pilot to have seen it
 *   taken      the simulator showed the bug where the unit put it
 *   not-taken  it did not, within the time allowed
 *   not-shown  the simulator does not say where the bug is: there is nothing to test with
 */
export type ProbeState = 'idle' | 'running' | 'taken' | 'not-taken' | 'not-shown';

export interface ProbeReport {
  state: ProbeState;
  /** Where the bug was before the test, and where the unit put it, degrees magnetic. */
  fromMag: number | null;
  toMag: number | null;
  /** Where the simulator showed the bug when the test ended. */
  shownMag: number | null;
  /** How long the simulator took to show the bug where the unit put it, in milliseconds. */
  tookMs: number | null;
}

const NOTHING: ProbeReport = Object.freeze({ state: 'idle', fromMag: null, toMag: null, shownMag: null, tookMs: null });

export class BugProbe {
  private now: ProbeReport = NOTHING;
  private startedAt = 0;
  /** Where the last test put the bug back, and when. Until the simulator has shown it there, what it shows of the bug is that test's doing. */
  private settling: { mag: number; at: number } | null = null;

  get report(): ProbeReport {
    return this.now;
  }

  get running(): boolean {
    return this.now.state === 'running';
  }

  /**
   * True while a test is under way, and after it until the simulator has shown the bug back where it
   * was (three seconds at the most). A test begun in that moment would take the last test's five
   * degrees for where the pilot had the bug, and leave it there.
   */
  busy(now: number): boolean {
    return this.now.state === 'running' || (this.settling !== null && now - this.settling.at < PROBE_WAIT_MS);
  }

  /** Forget the last test: another aircraft, or another way to its bug. */
  reset(): void {
    this.now = NOTHING;
    this.settling = null;
  }

  /**
   * Begin a test. `shownMag` is where the simulator shows the bug now, or null if it does not say.
   * Returns the heading to set the bug to, or null if there is nothing to test with.
   */
  start(shownMag: number | null, resolution: BugResolution, now: number): number | null {
    if (shownMag === null) {
      this.now = { ...NOTHING, state: 'not-shown' };
      return null;
    }
    const fromMag = wrap360(shownMag);
    const toMag = onBugStep(fromMag + PROBE_TURN_DEG, resolution);
    this.startedAt = now;
    this.now = { state: 'running', fromMag, toMag, shownMag: fromMag, tookMs: null };
    return toMag;
  }

  /**
   * The simulator says where the bug is. Returns the heading to put the bug back on, once it has been
   * seen where the unit put it and has been there long enough for the pilot to see; null otherwise.
   */
  readBack(shownMag: number | null, now: number): number | null {
    if (shownMag !== null && this.settling !== null && bugStandsOn(shownMag, this.settling.mag)) this.settling = null;
    const test = this.now;
    if (test.state !== 'running' || test.toMag === null) return null;
    if (shownMag === null) return null;
    // Once the simulator has shown the bug there, it has: what it shows while the bug waits to go back changes nothing.
    if (test.tookMs === null) {
      if (!bugStandsOn(shownMag, test.toMag)) {
        this.now = { ...test, shownMag };
        return null;
      }
      this.now = { ...test, shownMag, tookMs: Math.max(0, Math.round(now - this.startedAt)) };
    }
    return this.tick(now);
  }

  /**
   * Time goes by. Returns the heading to put the bug back on: a second after the test began if the
   * simulator has shown the bug where the unit put it, and when the simulator has had its time if it
   * has not. In the second case the command may arrive after all, late, and the bug is not left
   * where the pilot did not put it.
   */
  tick(now: number): number | null {
    const test = this.now;
    if (test.state !== 'running') return null;
    const since = now - this.startedAt;
    if (test.tookMs !== null) {
      if (since < PROBE_SHOW_MS) return null;
      this.now = { ...test, state: 'taken' };
    } else {
      if (since < PROBE_WAIT_MS) return null;
      this.now = { ...test, state: 'not-taken' };
    }
    if (test.fromMag !== null) this.settling = { mag: test.fromMag, at: now };
    return test.fromMag;
  }

  /**
   * The test is given up where it stands: the unit begins to steer, or the simulator is gone. Returns
   * the heading the bug was on before the test, for whoever can still put it back; null if no test was
   * under way. No verdict comes of a test that was given up.
   */
  cancel(now: number): number | null {
    if (this.now.state !== 'running') return null;
    const from = this.now.fromMag;
    this.now = NOTHING;
    if (from !== null) this.settling = { mag: from, at: now };
    return from;
  }
}
