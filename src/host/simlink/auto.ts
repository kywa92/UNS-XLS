/**
 * The automatic link: tries several links at once and uses the first that
 * finds a simulator.
 *
 * Every candidate keeps looking in its own way (X-Plane's Web API on this
 * computer, X-Plane's beacon on the network; on Windows MSFS's pipe, and
 * FSUIPC for Prepar3D). The first to deliver a sample is the one in use; the
 * others are stopped, so that nothing goes on knocking at a simulator that is
 * not wanted. To the unit this link then looks like the one in use, name and
 * all.
 *
 * When the simulator in use has been gone for a while, the others are started
 * again: the user may have quit one simulator and started another.
 *
 * Until one is found, the page says that the search goes on; and if one of the
 * links has come near a simulator, what that waits for (`near` in its status):
 * a simulator that was started as administrator, say, is found and cannot be used.
 *
 * What the link in use tells of other aircraft and of rain is passed on as
 * its samples are.
 *
 * The heading bug is set through the link in use, and through no other. An
 * aircraft profile is handed to every candidate, and each takes it only if it
 * is one for its own simulator.
 */

import type { AircraftProfile } from '../../core/sim/profile.ts';
import type { HeadingBugTarget, LinkCapabilities, LinkKind, ProfiledLink, SimLink, Unsubscribe } from '../../core/sim/types.ts';
import { isHeadingBugTarget, isProfiledLink } from '../../core/sim/types.ts';
import type { LinkOptions } from './base.ts';
import { LinkBase } from './base.ts';

export interface AutoLinkOptions extends LinkOptions {
  /** The links to try. All are connected at once. */
  candidates: readonly SimLink[];
  /** Once the link in use has been without its simulator for this long, the others are tried again too. */
  searchAgainAfterMs?: number;
}

const SEARCHING = 'looking for a simulator';

export class AutoLink extends LinkBase implements HeadingBugTarget, ProfiledLink {
  private readonly candidates: readonly SimLink[];
  private readonly searchAgainAfterMs: number;
  private subscriptions: Unsubscribe[] = [];
  private chosen: SimLink | null = null;
  /** The candidates that have been started and not stopped since, whatever they have reported so far. */
  private readonly started = new Set<SimLink>();
  private running = false;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: AutoLinkOptions) {
    super(options);
    this.candidates = options.candidates;
    this.searchAgainAfterMs = options.searchAgainAfterMs ?? 15_000;
  }

  /** The kind of the link in use. Before one is found there is no telling; X-Plane is as good an answer as any. */
  get kind(): LinkKind {
    return this.chosen?.kind ?? 'xplane';
  }

  get label(): string {
    return this.chosen?.label ?? 'AUTO';
  }

  get capabilities(): LinkCapabilities {
    return this.chosen?.capabilities ?? { ownshipRateHz: 20, headingBug: 'none' };
  }

  /** The link in use, if one has found its simulator. */
  get inUse(): SimLink | null {
    return this.chosen;
  }

  /** The names of the links being tried. */
  get trying(): string[] {
    return this.candidates.map((candidate) => candidate.label);
  }

  /** The heading bug is set through the link in use. With none in use the command is dropped. */
  setHeadingBug(magneticDegrees: number): void {
    const chosen = this.chosen;
    if (this.running && chosen !== null && isHeadingBugTarget(chosen)) chosen.setHeadingBug(magneticDegrees);
  }

  /** Every candidate is told of the profile; one for another simulator than its own it does not take. */
  useProfile(profile: AircraftProfile): void {
    for (const candidate of this.candidates) if (isProfiledLink(candidate)) candidate.useProfile(profile);
  }

  get bugFault(): string | null {
    const chosen = this.chosen;
    return chosen !== null && isProfiledLink(chosen) ? chosen.bugFault : null;
  }

  async connect(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.chosen = null;
    this.report('connecting', SEARCHING, { simulator: null, address: null });
    for (const candidate of this.candidates) {
      this.subscriptions.push(
        candidate.onStatus((status) => {
          if (!this.running) return;
          if (status.state === 'live') {
            // Whoever finds a simulator is the link, unless the link in use has its simulator: then this
            // is a straggler (a last sample from a link that was being stopped) and is stopped again.
            // If it is the link in use that is live again, the others, which may have been started
            // while it was away, are stopped once more.
            const inUse = this.chosen;
            if (inUse === null || inUse === candidate || inUse.status.state !== 'live') this.use(candidate);
            else void this.stopCandidate(candidate);
          }
          if (this.chosen === null) this.report('connecting', this.searching());
          if (this.chosen !== candidate) return;
          this.report(status.state, status.detail, { simulator: status.simulator, address: status.address });
          if (status.state === 'live') this.stopSearchTimer();
          else this.searchAgainLater();
        }),
        candidate.onOwnship((sample) => {
          if (this.running && this.chosen === candidate) this.emitOwnship(sample);
        }),
        candidate.onSlow((state) => {
          if (this.running && this.chosen === candidate) this.emitSlow(state);
        }),
        candidate.onTraffic((others) => {
          if (this.running && this.chosen === candidate) this.emitTraffic(others);
        }),
        candidate.onRain((points) => {
          if (this.running && this.chosen === candidate) this.emitRain(points);
        }),
      );
    }
    await Promise.all(this.candidates.map((candidate) => this.startCandidate(candidate)));
  }

  async disconnect(): Promise<void> {
    this.running = false;
    this.stopSearchTimer();
    for (const unsubscribe of this.subscriptions) unsubscribe();
    this.subscriptions = [];
    this.chosen = null;
    await Promise.all(this.candidates.map((candidate) => this.stopCandidate(candidate)));
    this.report('disconnected', '', { simulator: null, address: null });
  }

  /** What there is to say while no simulator is in use. */
  private searching(): string {
    const near = this.candidates.find(({ status }) => status.near === true);
    return near === undefined ? SEARCHING : `${SEARCHING}; ${near.label}: ${near.status.detail}`;
  }

  /** This candidate has found a simulator: it is the link now, and the others stop looking. */
  private use(candidate: SimLink): void {
    if (this.chosen !== candidate) this.log(`using ${candidate.label}`);
    this.chosen = candidate;
    this.stopSearchTimer();
    // Every other candidate that was started is stopped, also one that has not reported anything yet
    // (it may still be inside its connect, waiting for a network port).
    for (const other of this.candidates) {
      if (other !== candidate && this.started.has(other)) void this.stopCandidate(other);
    }
  }

  /** The link in use has lost its simulator. Give it a while, then let the others look as well. */
  private searchAgainLater(): void {
    if (this.searchTimer !== null) return;
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      if (!this.running || this.chosen === null || this.chosen.status.state === 'live') return;
      this.log(`${this.chosen.label} has been without its simulator for a while; looking for others as well`);
      for (const other of this.candidates) if (other !== this.chosen) void this.startCandidate(other);
    }, this.searchAgainAfterMs);
    this.searchTimer.unref?.();
  }

  private stopSearchTimer(): void {
    if (this.searchTimer !== null) clearTimeout(this.searchTimer);
    this.searchTimer = null;
  }

  private async startCandidate(candidate: SimLink): Promise<void> {
    this.started.add(candidate);
    try {
      await candidate.connect();
    } catch (error) {
      this.log(`${candidate.label} could not start: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async stopCandidate(candidate: SimLink): Promise<void> {
    this.started.delete(candidate);
    try {
      await candidate.disconnect();
    } catch (error) {
      this.log(`${candidate.label} could not stop: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
