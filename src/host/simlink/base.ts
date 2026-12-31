/**
 * What every simulator link has in common: its listeners, its status, and the
 * watch on a simulator that has stopped talking.
 *
 * Two rules live here so that no link can get them wrong:
 *
 *   - A link that has been live and is looking for its simulator again reports
 *     `stale`, never `connecting`. To the unit, "never found" and "lost" are
 *     different things: the second raises LINK FAIL and lights the MSG lamp.
 *   - A sample is only ever sent by a link that says it is live. Sending one
 *     makes a link live that was looking for its simulator. A link that is
 *     disconnected sends nothing, and a sample does not bring it back: only
 *     connect() does. (A listener may disconnect the link in the middle of
 *     what the link is doing, and the link's next line may be to send.)
 *   - What a link writes to the log is one line of plain text. Words in it
 *     can come from the simulator or from a recording.
 *   - A listener may switch the link off in the middle of what the link is
 *     delivering, and on again in the same breath. Whatever the link goes on
 *     to deliver in that breath belongs to the connection that is over: it is
 *     dropped, and does not make the new connection live.
 *
 * A listener that throws is logged and does not disturb the link or the other
 * listeners.
 */

import type { LinkCapabilities, LinkKind, LinkState, LinkStatus, OtherAircraft, OwnshipSample, RainPoint, SimLink, SlowState, Unsubscribe } from '../../core/sim/types.ts';
import { NOT_CONNECTED } from '../../core/sim/types.ts';

export interface LinkOptions {
  log?(message: string): void;
}

/** What is known about the other end. Leave a value out to keep what was known; null means not known any more. */
export interface LinkPeer {
  simulator?: string | null;
  address?: string | null;
  /** See LinkStatus. It holds for this one report. */
  near?: boolean;
}

export abstract class LinkBase implements SimLink {
  abstract readonly kind: LinkKind;
  abstract readonly label: string;
  abstract readonly capabilities: LinkCapabilities;
  abstract connect(): Promise<void>;
  abstract disconnect(): Promise<void>;

  private current: LinkStatus = NOT_CONNECTED;
  /** True once the link has been live since it was last connected. */
  private hasBeenLive = false;
  private readonly statusListeners = new Set<(status: LinkStatus) => void>();
  private readonly ownshipListeners = new Set<(sample: OwnshipSample) => void>();
  private readonly slowListeners = new Set<(state: SlowState) => void>();
  private readonly trafficListeners = new Set<(others: readonly OtherAircraft[]) => void>();
  private readonly rainListeners = new Set<(points: readonly RainPoint[]) => void>();
  private readonly logLine: (message: string) => void;

  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private lastHeard = 0;
  private silent = false;
  /** How many listeners the link is inside of at this moment. */
  private calling = 0;
  /** A listener has switched the link off while the link was delivering to it: the rest of that delivery is not sent. */
  private cutShort = false;

  constructor(options: LinkOptions = {}) {
    this.logLine = options.log ?? (() => {});
  }

  get status(): LinkStatus {
    return this.current;
  }

  onStatus(listener: (status: LinkStatus) => void): Unsubscribe {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  onOwnship(listener: (sample: OwnshipSample) => void): Unsubscribe {
    this.ownshipListeners.add(listener);
    return () => this.ownshipListeners.delete(listener);
  }

  onSlow(listener: (state: SlowState) => void): Unsubscribe {
    this.slowListeners.add(listener);
    return () => this.slowListeners.delete(listener);
  }

  onTraffic(listener: (others: readonly OtherAircraft[]) => void): Unsubscribe {
    this.trafficListeners.add(listener);
    return () => this.trafficListeners.delete(listener);
  }

  onRain(listener: (points: readonly RainPoint[]) => void): Unsubscribe {
    this.rainListeners.add(listener);
    return () => this.rainListeners.delete(listener);
  }

  // ------------------------------------------------------- for the subclass

  protected log(message: string): void {
    try {
      // One line, of characters that only say something: no line ends, no escape sequences, no end to it.
      const text = `${this.label}: ${message}`.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ');
      this.logLine(text.length > 1000 ? `${text.slice(0, 1000)} (and ${text.length - 1000} more characters)` : text);
    } catch {
      // Logging must not become a fault of its own.
    }
  }

  /** Report the link's state. Listeners hear of it only if something changed. */
  protected report(state: LinkState, detail: string = '', peer: LinkPeer = {}): void {
    let next = state;
    if (state === 'live') this.hasBeenLive = true;
    else if (state === 'disconnected') this.hasBeenLive = false;
    else if (state === 'connecting' && this.hasBeenLive) next = 'stale';

    const status: LinkStatus = {
      state: next,
      detail,
      simulator: peer.simulator === undefined ? this.current.simulator : peer.simulator,
      address: peer.address === undefined ? this.current.address : peer.address,
      ...(peer.near === true ? { near: true } : {}),
    };
    const before = this.current;
    if (before.state === status.state && before.detail === status.detail && before.simulator === status.simulator && before.address === status.address) return;
    if (status.state === 'disconnected' && this.calling > 0 && !this.cutShort) {
      // Switched off from inside a listener. The link picks up where it was when the listener returns, with
      // something of the old connection still in its hands; that lasts no longer than the turn it is in.
      this.cutShort = true;
      queueMicrotask(() => {
        this.cutShort = false;
      });
    }
    this.current = status;
    if (before.state !== status.state) this.log(`${status.state}${detail ? ` (${detail})` : ''}`);
    for (const listener of [...this.statusListeners]) this.call(() => listener(status));
  }

  protected emitOwnship(sample: OwnshipSample): void {
    if (this.current.state === 'disconnected' || this.cutShort) return;
    if (this.current.state !== 'live') this.report('live');
    // A listener may have disconnected the link on hearing that it is live.
    if (this.current.state !== 'live') return;
    for (const listener of [...this.ownshipListeners]) {
      this.call(() => listener(sample));
      // Or on being handed the sample: then the listeners after it are not handed it.
      if (this.current.state !== 'live') return;
    }
  }

  protected emitSlow(state: SlowState): void {
    for (const listener of [...this.slowListeners]) {
      if (this.current.state === 'disconnected' || this.cutShort) return;
      this.call(() => listener(state));
    }
  }

  /** The other aircraft. They go out only while the link is live: a report does not make it so, for it says nothing of the user's own. */
  protected emitTraffic(others: readonly OtherAircraft[]): void {
    this.passOn(this.trafficListeners, others);
  }

  /** Places with what falls there; the same holds for them. */
  protected emitRain(points: readonly RainPoint[]): void {
    this.passOn(this.rainListeners, points);
  }

  private passOn<T>(listeners: ReadonlySet<(value: T) => void>, value: T): void {
    for (const listener of [...listeners]) {
      if (this.current.state !== 'live' || this.cutShort) return;
      this.call(() => listener(value));
    }
  }

  /**
   * Watch for silence: once nothing has been heard for `afterMs`, `onSilence`
   * is called, once, until something is heard again. Call heard() whenever the
   * simulator sends anything that shows it is alive.
   */
  protected watchForSilence(afterMs: number, onSilence: () => void): void {
    this.stopWatching();
    this.lastHeard = performance.now();
    this.silent = false;
    this.watchTimer = setInterval(
      () => {
        if (this.silent || performance.now() - this.lastHeard < afterMs) return;
        this.silent = true;
        this.call(onSilence);
      },
      Math.max(10, Math.min(500, afterMs / 4)),
    );
    this.watchTimer.unref?.();
  }

  protected heard(): void {
    this.lastHeard = performance.now();
    this.silent = false;
  }

  /** Milliseconds since the simulator was last heard from. */
  protected get silenceMs(): number {
    return performance.now() - this.lastHeard;
  }

  protected stopWatching(): void {
    if (this.watchTimer !== null) clearInterval(this.watchTimer);
    this.watchTimer = null;
  }

  private call(action: () => void): void {
    this.calling += 1;
    try {
      action();
    } catch (error) {
      this.log(`a listener failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    } finally {
      this.calling -= 1;
    }
  }
}
