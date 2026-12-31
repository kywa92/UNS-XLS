/**
 * Which labels a map has room for: a label that would stand on a more
 * important one is left out.
 *
 * Labels are offered in the order of their importance, and each is told whether
 * it is drawn. A label can offer several places for itself; it gets the first
 * that is free.
 *
 * Pure: no Node, no browser.
 */

import type { Window } from './lines.ts';

export class LabelRoom {
  private readonly taken: Window[] = [];
  private readonly window: Window;
  private readonly declutter: boolean;

  /** `window` is where labels may stand. Without `declutter` every label is drawn that begins inside it. */
  constructor(window: Window, declutter: boolean) {
    this.window = window;
    this.declutter = declutter;
  }

  /** Keep a place free of labels: for what is drawn there anyhow. */
  reserve(place: Window): void {
    this.taken.push(place);
  }

  /** The first of the places that is free, which is then taken, or null. */
  take(places: Iterable<Window>): Window | null {
    const { left, top, right, bottom } = this.window;
    for (const place of places) {
      if (place.right < left || place.left > right || place.bottom < top || place.top > bottom) continue;
      if (this.declutter && this.taken.some((other) => place.left <= other.right && place.right >= other.left && place.top <= other.bottom && place.bottom >= other.top)) continue;
      this.taken.push(place);
      return place;
    }
    return null;
  }
}
