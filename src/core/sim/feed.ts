/**
 * What the unit holds of its simulator link: the link's state and the latest
 * samples, with one rule on top.
 *
 * The rule: the unit never shows old data as if it were current. A sample
 * counts only while the link says it is live AND the sample is fresh. A link
 * that goes on calling itself live without sending anything is treated as
 * stale here, whatever it says, in the same way that a display stops trusting
 * a unit it has not heard from.
 */

import type { LinkInfo, LinkState, LinkStatus, OwnshipSample, SlowState } from './types.ts';
import { NOT_CONNECTED } from './types.ts';

/** An ownship sample older than this is no longer shown. Links send 10 to 20 a second. */
export const OWNSHIP_MAX_AGE_MS = 3000;

export class SimFeed {
  private readonly now: () => number;
  private info: LinkInfo | null = null;
  private reported: LinkStatus = NOT_CONNECTED;
  private sample: OwnshipSample | null = null;
  private sampleAt = Number.NEGATIVE_INFINITY;
  private slowState: SlowState | null = null;
  /** A slow state has arrived since the link was last not live. */
  private heard = false;

  /** `now` is the host's clock in milliseconds. */
  constructor(now: () => number) {
    this.now = now;
  }

  /** The link the unit is attached to, or null when there is none. */
  get link(): LinkInfo | null {
    return this.info;
  }

  /** Attach to a link, or to none. Whatever the previous link delivered is forgotten. */
  attach(info: LinkInfo | null): void {
    this.info = info === null ? null : { kind: info.kind, label: info.label };
    this.reported = NOT_CONNECTED;
    this.sample = null;
    this.sampleAt = Number.NEGATIVE_INFINITY;
    this.slowState = null;
    this.heard = false;
  }

  /**
   * The link reports its state. `info` is given when the link has also found
   * out what it is (a link that searches for any simulator learns its kind and
   * name when it finds one).
   */
  acceptStatus(status: LinkStatus, info?: LinkInfo): void {
    if (this.info === null) return; // nothing is attached; a late report from a link that has gone
    if (info) this.info = { kind: info.kind, label: info.label };
    this.reported = { ...status };
    if (status.state === 'disconnected' || status.state === 'connecting') this.slowState = null;
    if (status.state !== 'live') this.heard = false;
  }

  acceptOwnship(sample: OwnshipSample): void {
    if (this.info === null) return;
    // Samples again after a silence: what was heard of the aircraft before it is from before it.
    if (this.sample !== null && this.now() - this.sampleAt > OWNSHIP_MAX_AGE_MS) this.heard = false;
    this.sample = sample;
    this.sampleAt = this.now();
  }

  acceptSlow(state: SlowState): void {
    if (this.info === null) return;
    this.slowState = state;
    if (this.reported.state === 'live') this.heard = true;
  }

  /**
   * True once the link, live, has said which aircraft this is and where its heading bug and autopilot
   * stand (a slow state), and has not been lost since. While the link was away another aircraft may
   * have been loaded: until the simulator has said so again, the unit moves nothing in it.
   */
  get heardSinceLive(): boolean {
    return this.state === 'live' && this.heard;
  }

  /** The link's state as the unit judges it: live only while samples really are arriving. */
  get state(): LinkState {
    if (this.info === null) return 'disconnected';
    if (this.reported.state !== 'live') return this.reported.state;
    // Live, by its own account. It has to be backed by a sample that is still fresh.
    if (this.sample === null) return 'connecting';
    return this.now() - this.sampleAt > OWNSHIP_MAX_AGE_MS ? 'stale' : 'live';
  }

  /** What the link last said about itself. */
  get status(): LinkStatus {
    return this.reported;
  }

  /** The current ownship sample, or null unless the link is live. */
  get ownship(): OwnshipSample | null {
    return this.state === 'live' ? this.sample : null;
  }

  /** The current slow state, or null unless the link is live. */
  get slow(): SlowState | null {
    return this.state === 'live' ? this.slowState : null;
  }

  /** The last sample received, however old. For "where the aircraft was when the link was lost". */
  get lastOwnship(): OwnshipSample | null {
    return this.sample;
  }
}
