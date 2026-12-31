/**
 * The unit contract.
 *
 * A unit is a box with a screen, some controls and some wires. It is given
 * time, control presses and what its wires carry; it gives back a picture and
 * what it puts on its wires. It knows nothing of windows, simulators or files.
 * Everything else is a host: something that owns the clock, shows the picture
 * and connects the wires.
 *
 * Every gauge of the project meets this contract, however it is built inside.
 *
 * Pure: no Node, no browser, no time.
 */

import type { AircraftPort } from '../aircraft/port.ts';
import type { Sensors } from '../../bus/sensors.ts';
import type { MapLine } from '../../terrain/lines.ts';
import type { TerrainSource } from '../../terrain/terrain.ts';
import type { AvionicsBus } from '../bus/bus.ts';
import type { Frame, Palette } from '../glass/frame.ts';
import type { NavData } from '../navdb/navdata.ts';

/** The gauges of the stack. */
export const GAUGE_IDS = ['mapdisplay'] as const;
export type GaugeId = (typeof GAUGE_IDS)[number];

export function isGaugeId(value: unknown): value is GaugeId {
  return typeof value === 'string' && (GAUGE_IDS as readonly string[]).includes(value);
}

/**
 * A control on a unit's bezel.
 *   button   pressed and let go; a host reports both, and that it is still held
 *   knob     turned in steps, clockwise or the other way
 */
export interface ControlDef {
  /** The control's name in messages and in a skin's geometry file. Letters, digits and underscores. */
  id: string;
  kind: 'button' | 'knob';
  /** What a person calls it: `ENT`, `left outer knob`. */
  label: string;
}

export interface PanelDef {
  gauge: GaugeId;
  /** The unit's name for a person: `MAP DISPLAY`. */
  name: string;
  display: { width: number; height: number; palette: Palette };
  controls: readonly ControlDef[];
  /** The lamps on the unit's own bezel, by name. */
  lamps: readonly string[];
}

/**
 * Something done to a control.
 *   down, up   a button goes down and comes up
 *   hold       the button is still down: a host says so at intervals, and a unit acts on a
 *              long press only on such a confirmation
 *   turn       a knob is turned by `steps` detents, clockwise when positive
 */
export type ControlEvent =
  | { control: string; action: 'down' | 'up' | 'hold' }
  | { control: string; action: 'turn'; steps: number };

/** Which of a unit's bezel lamps are lit, by name. */
export type LampState = Readonly<Record<string, boolean>>;

/**
 * A unit's own memory: what it keeps while it has no power (user waypoints, flight
 * plans, settings). Text by key. A host keeps it somewhere that lasts; a unit never
 * knows where.
 */
export interface UnitStore {
  /** Everything kept, to start from. */
  entries(): Iterable<readonly [string, string]>;
  set(key: string, value: string): void;
  delete(key: string): void;
}

/** A store that keeps nothing beyond its own life: for tests, and for a unit run once. */
export class MemoryStore implements UnitStore {
  private readonly data = new Map<string, string>();

  constructor(entries: Iterable<readonly [string, string]> = []) {
    for (const [key, value] of entries) this.data.set(key, value);
  }

  entries(): Iterable<readonly [string, string]> {
    return [...this.data];
  }

  set(key: string, value: string): void {
    this.data.set(key, value);
  }

  delete(key: string): void {
    this.data.delete(key);
  }

  get(key: string): string | undefined {
    return this.data.get(key);
  }

  get size(): number {
    return this.data.size;
  }
}

export interface UnitWires {
  /** The aircraft: what it gives the unit, and what the unit drives in it. */
  aircraft: AircraftPort;
  /** The unit's memory. */
  store: UnitStore;
  /**
   * The navigation database, as it is when the unit is wired up: a unit reads its database
   * as a real one reads its cartridge, and is given another only by being taken out and put
   * back. Without one the unit has no database: it finds nothing, and nothing is near.
   */
  nav?: NavData;
  /**
   * The wires between the units (packages/bus). A GPS sends its data line there, and the
   * map display listens to it. Without a bus a GPS sends to nobody, and a map display hears nothing.
   */
  bus?: AvionicsBus;
  /** The traffic computer and the weather receiver, each null while there is none. Read them when they are needed: they come and go with the simulator. */
  sensors?: Sensors;
  /** The ground and the borders of countries and states, for the map with the topography on and for the terrain page. */
  terrain?: TerrainSource | null;
  borders?: readonly MapLine[];
  /** Where the unit's remarks for the log go. */
  log?(message: string): void;
}

/** The host's clock, as a unit is told it: the time that has come, in milliseconds since the Unix epoch. */
export interface Clock {
  now: number;
}

export interface Unit {
  readonly id: GaugeId;
  readonly panel: PanelDef;
  /** Wire the unit up. Once, before the first tick. */
  connect(wires: UnitWires): void;
  /** Something was done to a control. */
  control(event: ControlEvent): void;
  /** Time has passed: it is now `clock.now`. The unit does whatever came due on the way, in order. */
  tick(clock: Clock): void;
  /** The screen as it is now. */
  frame(): Frame;
  /** The bezel lamps as they are now. */
  lamps(): LampState;
  /** Take the unit out for good: it lets go of everything it holds. */
  dispose(): void;
}
