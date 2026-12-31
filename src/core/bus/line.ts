/**
 * A wire from one gauge to others, one way.
 *
 * Gauges are wired to each other as in an aircraft: what one of them has to say
 * goes over a line, and that is all another one ever learns of it. A line has
 * one sender. It carries a message at a time, and it can be quiet: the sender
 * is switched off, and a gauge at the other end that shows what it hears has to
 * be able to tell that from a sender that has nothing new.
 *
 * Several gauges can listen, as several can be connected to one output. What
 * goes wrong in one of them is not the sender's concern, nor the others'.
 *
 * Pure: no Node, no browser, no time. Whoever owns the sender decides when it
 * sends.
 */

/** Told of every message, and once with null when the line goes quiet. */
export type LineReceiver<T> = (message: T | null) => void;

export class Line<T> {
  private message: T | null = null;
  private readonly receivers = new Set<LineReceiver<T>>();
  private readonly onFault: (error: unknown) => void;

  /** `onFault` hears of whatever a receiver throws. */
  constructor(onFault: (error: unknown) => void = () => {}) {
    this.onFault = onFault;
  }

  /** The message that was sent last. Null while the line is quiet. */
  get last(): T | null {
    return this.message;
  }

  send(message: T): void {
    this.message = message;
    this.tell(message);
  }

  /** The sender has stopped sending. Receivers are told once. */
  quiet(): void {
    if (this.message === null) return;
    this.message = null;
    this.tell(null);
  }

  /** Listen. What was said before is `last`: a receiver is told only of what comes. Returns how to stop. */
  onMessage(receiver: LineReceiver<T>): () => void {
    this.receivers.add(receiver);
    return () => {
      this.receivers.delete(receiver);
    };
  }

  private tell(message: T | null): void {
    // A receiver may stop listening, or another start, while it is being told.
    for (const receiver of [...this.receivers]) {
      try {
        receiver(message);
      } catch (error) {
        this.onFault(error);
      }
    }
  }
}
