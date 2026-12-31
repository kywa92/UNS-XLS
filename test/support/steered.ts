/**
 * A unit that steers the built-in flight model: the closed loop, for tests.
 *
 * The unit is fed the model's samples as a link would feed it, and what it
 * asks of the heading bug goes back to the model. In between can stand what
 * stands between the unit and a real simulator: a bug that moves in whole
 * degrees, commands that arrive late, samples that do not come evenly, and a
 * simulator that says something else of the wind than what moves the aircraft.
 */

import type { Cdu } from '../../src/core/cdu/cdu.ts';
import type { FlightModel } from '../../src/core/sim/flight-model.ts';
import type { LinkStatus, OwnshipSample, SlowState } from '../../src/core/sim/types.ts';
import type { TestUnit } from './unit.ts';

export interface LoopOptions {
  /** How finely the aircraft's heading bug is set. Give the model the same step. */
  bug?: 'fractional' | 'whole-degrees';
  /** Seconds of flight between two samples. */
  stepSeconds?: number;
  /** A command reaches the aircraft this many milliseconds after the unit gave it. */
  latencyMs?: number;
  /** The time between two samples varies by up to this share of it, either way. */
  jitter?: number;
  /**
   * The bug is read back once a second and no sooner, as from MSFS, for the first time this many milliseconds after the
   * start. Left out: once a second, and at once when it has moved, as the built-in link and X-Plane's give it.
   */
  readBackFromMs?: number;
  /** What the link makes of a sample before the unit sees it: a simulator that reports no wind, say. */
  tamper?(sample: OwnshipSample): OwnshipSample;
  /** And of the slow state: a simulator that does not say whether its autopilot is in heading mode. */
  tamperSlow?(state: SlowState): SlowState;
}

const LIVE: LinkStatus = { state: 'live', detail: '', simulator: 'built-in model', address: null };

export class SteeredFlight {
  readonly cdu: Cdu;
  readonly model: FlightModel;
  /** Every heading the unit has asked for, in order, with the second of flight it asked in. */
  readonly commands: Array<{ at: number; bug: number }> = [];
  /** Told of each of them in the moment that the unit gives it. */
  onCommand: ((bug: number) => void) | null = null;

  private readonly unit: TestUnit;
  private readonly options: LoopOptions;
  private readonly pending: Array<{ due: number; bug: number }> = [];
  private clockMs = 0;
  private slowAt: number;
  private slowBug = Number.NaN;
  private seed = 12345;

  constructor(unit: TestUnit, model: FlightModel, options: LoopOptions = {}) {
    this.unit = unit;
    this.cdu = unit.cdu;
    this.model = model;
    this.options = options;
    this.slowAt = options.readBackFromMs === undefined ? Number.NEGATIVE_INFINITY : options.readBackFromMs - 1000;
    this.cdu.simAttach({ kind: 'internal', label: 'DEMO FLIGHT', headingBug: options.bug ?? 'fractional' });
    this.cdu.simStatus(LIVE);
    this.cdu.onHeadingBug((bug) => {
      this.commands.push({ at: model.elapsedSeconds, bug });
      this.onCommand?.(bug);
      if ((options.latencyMs ?? 0) > 0) this.pending.push({ due: this.clockMs + (options.latencyMs ?? 0), bug });
      else model.setHeadingBug(bug);
    });
    this.sample();
  }

  /** Milliseconds since the flight began, on the clock of the unit's host: it goes on in a pause. */
  get elapsedMs(): number {
    return this.clockMs;
  }

  /** A number from 0 up to 1, the same sequence in every run. */
  private random(): number {
    this.seed = (this.seed * 1103515245 + 12345) % 2147483648;
    return this.seed / 2147483648;
  }

  private sample(): void {
    const sample = this.model.sample();
    this.cdu.simOwnship(this.options.tamper ? this.options.tamper(sample) : sample);
    // The slow state once a second, and at once when the bug has moved: as the built-in link sends it.
    const moved = this.options.readBackFromMs === undefined && this.model.headingBugMag !== this.slowBug;
    // Tenths of a second do not add up exactly.
    if (this.clockMs - this.slowAt >= 1000 - 1e-6 || moved) {
      this.slowAt = this.clockMs;
      this.slowBug = this.model.headingBugMag;
      this.cdu.simSlow(this.options.tamperSlow ? this.options.tamperSlow(this.model.slow()) : this.model.slow());
    }
  }

  /** Fly on for a number of seconds. `each` is called after every sample, with the seconds flown so far in this call. */
  fly(seconds: number, each?: (elapsed: number) => void): void {
    const step = this.options.stepSeconds ?? 0.1;
    for (let elapsed = 0; elapsed < seconds - 1e-9; ) {
      const dt = step * (1 + (this.options.jitter ?? 0) * (2 * this.random() - 1));
      this.model.step(dt);
      this.clockMs += dt * 1000;
      this.unit.advance(dt * 1000);
      while (this.pending.length > 0 && (this.pending[0]?.due ?? 0) <= this.clockMs) this.model.setHeadingBug(this.pending.shift()?.bug ?? 0);
      this.sample();
      elapsed += dt;
      each?.(elapsed);
    }
  }

  /** Time goes by and nothing arrives from the aircraft: a link that has fallen silent without saying so. */
  silence(seconds: number): void {
    for (let gone = 0; gone < seconds - 1e-9; gone += 0.1) {
      this.clockMs += 100;
      this.unit.advance(100);
    }
  }

  /** Fly until something is so, a second at a time at the least, for at most so many seconds. True if it came to be. */
  flyUntil(done: () => boolean, atMostSeconds: number): boolean {
    for (let flown = 0; flown < atMostSeconds; flown += 1) {
      if (done()) return true;
      this.fly(1);
    }
    return done();
  }
}
