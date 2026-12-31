/**
 * A simulator link whose every move the test makes: it reports what it is told
 * to report and delivers what it is told to deliver. It is a real LinkBase, so
 * the rules every link gets from there apply to it too.
 */

import type { LinkCapabilities, LinkKind, OtherAircraft, OwnshipSample, RainPoint, SlowState } from '../../src/core/sim/types.ts';
import { LinkBase } from '../../src/host/simlink/base.ts';
import type { LinkOptions } from '../../src/host/simlink/base.ts';

export class HandLink extends LinkBase {
  kind: LinkKind = 'xplane';
  label = 'HAND LINK';
  capabilities: LinkCapabilities = { ownshipRateHz: 20, headingBug: 'none' };
  /** How often it was connected and disconnected. */
  connects = 0;
  disconnects = 0;

  constructor(options: LinkOptions & { label?: string; kind?: LinkKind } = {}) {
    super(options);
    if (options.label) this.label = options.label;
    if (options.kind) this.kind = options.kind;
  }

  async connect(): Promise<void> {
    this.connects += 1;
    this.report('connecting', 'looking');
  }

  async disconnect(): Promise<void> {
    this.disconnects += 1;
    this.stopWatching();
    this.report('disconnected');
  }

  say(...args: Parameters<LinkBase['report']>): void {
    this.report(...args);
  }

  sample(sample: OwnshipSample): void {
    this.emitOwnship(sample);
  }

  slow(state: SlowState): void {
    this.emitSlow(state);
  }

  traffic(others: readonly OtherAircraft[]): void {
    this.emitTraffic(others);
  }

  rain(points: readonly RainPoint[]): void {
    this.emitRain(points);
  }

  watch(afterMs: number, onSilence: () => void): void {
    this.watchForSilence(afterMs, onSilence);
  }

  alive(): void {
    this.heard();
  }
}
