/**
 * The link to the built-in simulator: the world of src/core/world, run in real time.
 * It needs no other program, so it is what the unit, its steering and the map gauge are
 * tried with where there is no simulator.
 */

import { FlightModel } from '../../core/sim/flight-model.ts';
import type { HeadingBugTarget, LinkCapabilities } from '../../core/sim/types.ts';
import type { WorldOptions } from '../../core/world/world.ts';
import { World } from '../../core/world/world.ts';
import type { LinkOptions } from './base.ts';
import { LinkBase } from './base.ts';

export interface InternalLinkOptions extends LinkOptions {
  /** The aircraft to fly. Default: over southern California at 5,000 feet, starting now. */
  model?: FlightModel;
  /** The world it flies in. Default: a clear sky with nobody else in it. */
  world?: WorldOptions;
  /** Ownship samples a second. */
  rateHz?: number;
  /** Seconds of flight for each second of real time, beside the world's own rate (tests fly faster). */
  speed?: number;
}

/** The longest stretch flown in one go. A host that was held up (asleep, say) does not leap ahead. */
const MAX_CATCH_UP_S = 0.5;

export class InternalLink extends LinkBase implements HeadingBugTarget {
  readonly kind = 'internal';
  readonly label = 'SIMULATOR';
  readonly capabilities: LinkCapabilities;
  readonly world: World;

  private readonly rateHz: number;
  private readonly speed: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastStep = 0;
  private lastSlow = '';
  private lastSlowAt = Number.NEGATIVE_INFINITY;

  constructor(options: InternalLinkOptions = {}) {
    super(options);
    this.rateHz = options.rateHz ?? 20;
    this.speed = options.speed ?? 1;
    const model = options.model ?? new FlightModel({ windFromTrue: 300, windKt: 18, variationEast: 12, headingTrue: 90, tasKt: 150, startTime: Date.now() });
    this.world = new World(model, options.world);
    this.capabilities = { ownshipRateHz: this.rateHz, headingBug: 'fractional' };
  }

  get model(): FlightModel {
    return this.world.model;
  }

  setHeadingBug(magneticDegrees: number): void {
    this.model.setHeadingBug(magneticDegrees);
  }

  async connect(): Promise<void> {
    if (this.timer !== null) return;
    this.report('live', '', { simulator: 'built-in simulator', address: null });
    this.lastStep = performance.now();
    this.lastSlowAt = Number.NEGATIVE_INFINITY;
    this.send();
    this.timer = setInterval(() => this.tick(), 1000 / this.rateHz);
  }

  async disconnect(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.report('disconnected', '', { simulator: null, address: null });
  }

  private tick(): void {
    const now = performance.now();
    const seconds = Math.min(MAX_CATCH_UP_S, (now - this.lastStep) / 1000) * this.speed;
    this.lastStep = now;
    this.world.step(seconds);
    this.send();
  }

  private send(): void {
    this.emitOwnship(this.model.sample());
    // The slow state goes out once a second, and at once when it changes (the bug moved).
    const slow = this.model.slow();
    const text = JSON.stringify(slow);
    const now = performance.now();
    if (text !== this.lastSlow || now - this.lastSlowAt >= 1000) {
      this.lastSlow = text;
      this.lastSlowAt = now;
      this.emitSlow(slow);
    }
  }
}

/** The world behind a link, for a link that has one: the built-in simulator. */
export function worldOf(link: object | null): World | null {
  return link instanceof InternalLink ? link.world : null;
}
