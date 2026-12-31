/**
 * What the pages of the map display have in common while it runs: the database, the
 * settings, the time, and what last came over the GPS's data line.
 *
 * Pure: no Node, no browser.
 */

import type { LightningStrike, Sensors } from '../../bus/sensors.ts';
import type { Position } from '../../geo/position.ts';
import type { MapLine } from '../../terrain/lines.ts';
import type { TerrainSource } from '../../terrain/terrain.ts';
import type { GpsLineMessage } from '../bus/gps-line.ts';
import type { FrameBuffer } from '../glass/frame.ts';
import type { NavData } from '../navdb/navdata.ts';
import type { UnitStore } from '../unit/contract.ts';
import type { MapFeatures } from './features.ts';
import type { Source } from './overlays.ts';
import type { MapSettings } from './settings.ts';

export interface Shared {
  readonly nav: NavData;
  readonly features: MapFeatures;
  readonly store: UnitStore;
  settings: MapSettings;
  now: number;
  /** The last message, or null: the line is quiet. */
  message: GpsLineMessage | null;
  /** The position as the POS box gives it, or null. */
  readout: string | null;
  /** Which way the aircraft last moved over the ground: degrees true, which turns the map, and magnetic, which is what the unit shows. */
  upTrue: number;
  upMag: number;
  /** The screen is to be drawn anew. */
  stale: boolean;

  // What follows was added in UNS-XLS, for the functions that are built there.

  readonly sensors: Sensors;
  readonly terrain: TerrainSource | null;
  readonly borders: readonly MapLine[];
  /** The aircraft by its own instruments, or null: nothing is heard of it. */
  aircraft(): { position: Position; altitudeFt: number; headingTrue: number; headingMag: number } | null;
  /** Whether there is anything to lay over a page from this source. */
  available(source: Source): boolean;
  /** The strikes of the last three minutes, less those that were cleared on the Stormscope page. */
  strikes(): readonly LightningStrike[];
  /** Forget the strikes there have been so far: the joystick on the Stormscope page. */
  clearLightning(): void;
  /** One of them was nearer than 25 miles. */
  lightningNear(): boolean;
}

/** Which of the labels beside the power keys are lit: those whose key has its fixed function on the page. */
export interface PowerLabels {
  MODE: boolean;
  RNG_UP: boolean;
  RNG_DOWN: boolean;
  VIEW: boolean;
  OVLY: boolean;
}

/** A page of one of the function keys other than MAP and AUX. */
export interface FunctionPage {
  button(event: ButtonEvent): void;
  turn(control: string, steps: number): void;
  draw(frame: FrameBuffer): void;
  lamps(): PowerLabels;
  /** Another page is shown: whatever was begun here is over. */
  leave(): void;
  /** The unit has been switched on. */
  reset(): void;
}

/** Something was done to a button. */
export interface ButtonEvent {
  control: string;
  action: 'down' | 'up' | 'hold';
  /** For how long it has been down, in milliseconds. */
  heldMs: number;
}

/** A key held this long shows its pop-up, and a range key switches auto zoom on. */
export const HELD_MS = 2000;
