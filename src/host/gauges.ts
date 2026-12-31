/**
 * The gauges that run beside the unit: today the map display map display above it.
 *
 * A gauge is a box with a screen, some controls and some wires
 * (src/core/mfd/unit/contract.ts). This rack gives each of them the time, passes on what
 * displays do to its buttons and knobs, and keeps its picture and its lamps ready to
 * be sent. It knows nothing of connections: UnitHost has those, and asks here what a
 * display has not been sent yet.
 *
 * The rules for a button that is held are the unit's own (display-protocol.ts): a button
 * counts as held only while a display goes on saying so, and one that is no longer
 * confirmed is let go.
 */

import type { FrameMessage } from '../core/display-protocol.ts';
import { KEY_HOLD_TIMEOUT_MS } from '../core/display-protocol.ts';
import type { ControlEvent, GaugeId, PanelDef, Unit } from '../core/mfd/unit/contract.ts';
import { frameMessage } from './mfd/frame-codec.ts';

interface Fitted {
  unit: Unit;
  /** The picture as it was last sent, and the pixels it was made from. */
  seq: number;
  text: string;
  pixels: Buffer;
  brightness: number;
  lampsSeq: number;
  lampsText: string;
  /** Which buttons are down, by whom, and when each last said so. */
  held: Map<string, Map<object, number>>;
}

/** What a display has been sent of a gauge. */
export interface Sent {
  seq: number;
  lampsSeq: number;
  at: number;
}

export const NOTHING_SENT: Sent = Object.freeze({ seq: 0, lampsSeq: 0, at: Number.NEGATIVE_INFINITY });

export class GaugeRack {
  private readonly fitted = new Map<GaugeId, Fitted>();

  /** Put a gauge in its place, or another one in the place of the one that is there. */
  fit(unit: Unit): void {
    const before = this.fitted.get(unit.id);
    // The numbers go on: a display that has the last picture of the one before is sent the first of this one.
    this.fitted.set(unit.id, { unit, seq: before?.seq ?? 0, text: '', pixels: Buffer.alloc(0), brightness: -1, lampsSeq: before?.lampsSeq ?? 0, lampsText: '', held: new Map() });
  }

  get panels(): PanelDef[] {
    return [...this.fitted.values()].map(({ unit }) => unit.panel);
  }

  has(gauge: GaugeId): boolean {
    return this.fitted.has(gauge);
  }

  /** Give every gauge the time. `watched` are those whose picture somebody looks at: the others are not drawn. */
  step(t: number, watched: ReadonlySet<GaugeId>): void {
    for (const [id, gauge] of this.fitted) {
      this.release(gauge, t);
      gauge.unit.tick({ now: t });
      if (watched.has(id)) this.picture(id, gauge);
    }
  }

  private picture(id: GaugeId, gauge: Fitted): void {
    const frame = gauge.unit.frame();
    if (frame.brightness !== gauge.brightness || !gauge.pixels.equals(frame.pixels)) {
      gauge.seq += 1;
      gauge.brightness = frame.brightness;
      gauge.pixels = Buffer.from(frame.pixels);
      const message: FrameMessage = frameMessage(id, gauge.seq, frame);
      gauge.text = JSON.stringify(message);
    }
    const lamps = JSON.stringify({ type: 'lamps', gauge: id, lamps: gauge.unit.lamps() });
    if (lamps !== gauge.lampsText) {
      gauge.lampsSeq += 1;
      gauge.lampsText = lamps;
    }
  }

  /** What a display that shows this gauge has not been sent, or not for `keepAliveMs`; and what it then has. */
  due(id: GaugeId, sent: Sent, t: number, keepAliveMs: number): { texts: string[]; sent: Sent } | null {
    const gauge = this.fitted.get(id);
    if (gauge === undefined || gauge.seq === 0) return null;
    const texts: string[] = [];
    if (sent.seq !== gauge.seq || t - sent.at >= keepAliveMs) texts.push(gauge.text);
    if (sent.lampsSeq !== gauge.lampsSeq) texts.push(gauge.lampsText);
    return texts.length === 0 ? null : { texts, sent: { seq: gauge.seq, lampsSeq: gauge.lampsSeq, at: t } };
  }

  /** Something was done to a control by a display. */
  control(holder: object, id: GaugeId, event: ControlEvent, t: number): void {
    const gauge = this.fitted.get(id);
    if (gauge === undefined || !gauge.unit.panel.controls.some(({ id: name }) => name === event.control)) return;
    if (event.action === 'turn') {
      gauge.unit.control(event);
      return;
    }
    const holders = gauge.held.get(event.control) ?? new Map<object, number>();
    if (event.action === 'up') {
      if (!holders.delete(holder)) return;
      // Another display holds it down still: it stays down.
      if (holders.size > 0) return;
      gauge.held.delete(event.control);
      gauge.unit.control(event);
      return;
    }
    const held = holders.has(holder);
    // Only a press begins a hold: a confirmation for a button that is not down says nothing.
    if (event.action === 'hold' && !held) return;
    const first = holders.size === 0;
    holders.set(holder, t);
    gauge.held.set(event.control, holders);
    if (event.action === 'down' && !first) return;
    gauge.unit.control(event);
  }

  /** A display holds nothing any more: it said so, or it is gone. */
  releaseAll(holder: object): void {
    for (const gauge of this.fitted.values()) {
      for (const [control, holders] of [...gauge.held]) if (holders.has(holder)) this.letGo(gauge, control, holders, holder);
    }
  }

  private release(gauge: Fitted, t: number): void {
    for (const [control, holders] of [...gauge.held]) {
      for (const [holder, at] of [...holders]) if (t - at > KEY_HOLD_TIMEOUT_MS) this.letGo(gauge, control, holders, holder);
    }
  }

  private letGo(gauge: Fitted, control: string, holders: Map<object, number>, holder: object): void {
    holders.delete(holder);
    if (holders.size > 0) return;
    gauge.held.delete(control);
    gauge.unit.control({ control, action: 'up' });
  }

  dispose(): void {
    for (const { unit } of this.fitted.values()) unit.dispose();
    this.fitted.clear();
  }
}
