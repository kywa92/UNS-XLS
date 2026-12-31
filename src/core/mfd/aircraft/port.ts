/**
 * The aircraft as a unit sees it: what its wires bring, and what it puts on
 * them.
 *
 * A simulator link (types.ts) only reads. A unit also drives things in the
 * cockpit: the deviation bar of an indicator, its flag, the steering of an
 * autopilot, a few lamps. This file is that second half, and the place where
 * the two halves meet: a `Cockpit` holds what the aircraft gives at this
 * moment and what the unit in the tray drives at this moment, and nothing
 * else. Whoever feeds it (the host, from a link and from the bench panel) and
 * whoever reads the outputs (the built-in aircraft's autopilot, the bench
 * panel's indicator, later a link that writes to a simulator) knows only this
 * file.
 *
 * The rule of the inputs is the rule of the samples: a value the connection
 * does not deliver is null, never zero. What a unit makes of a missing value
 * is the unit's business.
 *
 * Pure: no Node, no browser, no time.
 */

import type { OwnshipSample, SlowState, Unsubscribe } from '../../sim/types.ts';

/** What the aircraft gives a unit. */
export interface AircraftInputs {
  /** The aircraft's state, or null when no live aircraft is attached. */
  ownship: OwnshipSample | null;
  /** Radios, autopilot and the aircraft's name, or null. */
  slow: SlowState | null;
  /** Whether the avionics bus that feeds the unit has power. Null when the connection cannot tell. */
  avionicsPower: boolean | null;
  /** The course set with the OBS knob of the indicator the GPS drives, degrees magnetic. */
  obsCourseMag: number | null;
  /** Whether that indicator shows the GPS (true) or a NAV receiver. */
  gpsOnIndicator: boolean | null;
  /** The altimeter setting, inches of mercury. */
  baroInHg: number | null;
}

export const NO_INPUTS: AircraftInputs = Object.freeze({
  ownship: null,
  slow: null,
  avionicsPower: null,
  obsCourseMag: null,
  gpsOnIndicator: null,
  baroInHg: null,
});

/** The lamps a GPS lights outside its own panel. */
export interface GpsLamps {
  message: boolean;
  waypoint: boolean;
  approachArmed: boolean;
  approachActive: boolean;
}

/**
 * What a GPS drives in the cockpit. Angles are in degrees, distances in
 * nautical miles. Left and right are the pilot's.
 */
export interface GpsOutputs {
  /** The unit is navigating to a waypoint: the indicator's flag is out of view. */
  navValid: boolean;
  /**
   * The deviation bar's signal: how far the aircraft is from the desired track, positive
   * when the aircraft is to the right of it (the bar is then left of centre: fly left).
   * It is the smoothed signal a needle is driven by.
   */
  deviationNm: number | null;
  /** The deviation that puts the bar at full scale. */
  cdiScaleNm: number | null;
  /** The same distance as a number for a display: not smoothed, renewed once a second, the same sign. */
  crossTrackNm: number | null;
  desiredTrackMag: number | null;
  /** Desired track less the aircraft's track: positive when the aircraft must turn right. */
  trackErrorDeg: number | null;
  /** Bearing to the active waypoint, magnetic. */
  bearingMag: number | null;
  distanceNm: number | null;
  /** Which side of the waypoint the aircraft is on, or null with the flag in view. */
  toFrom: 'to' | 'from' | null;
  /** The bank the unit asks an autopilot for, positive to the right. Null when it gives no command. */
  rollCommandDeg: number | null;
  /** The identifier of the active waypoint, or null. */
  activeWaypoint: string | null;
  lamps: GpsLamps;
}

/** What is on the wires when no unit drives them: a tray that is empty, a unit that is off. */
export const NO_OUTPUTS: GpsOutputs = Object.freeze({
  navValid: false,
  deviationNm: null,
  cdiScaleNm: null,
  crossTrackNm: null,
  desiredTrackMag: null,
  trackErrorDeg: null,
  bearingMag: null,
  distanceNm: null,
  toFrom: null,
  rollCommandDeg: null,
  activeWaypoint: null,
  lamps: Object.freeze({ message: false, waypoint: false, approachArmed: false, approachActive: false }),
});

/**
 * The switches of a cockpit that are wired to a GPS and are not on the GPS itself.
 *   gps-approach   the GPS APR switch beside its ARM and ACTV lamps: each press arms the approach mode, or disarms it
 */
export const COCKPIT_SWITCHES = ['gps-approach'] as const;
export type CockpitSwitch = (typeof COCKPIT_SWITCHES)[number];

export function isCockpitSwitch(value: unknown): value is CockpitSwitch {
  return typeof value === 'string' && (COCKPIT_SWITCHES as readonly string[]).includes(value);
}

/** A unit's side of the wires. */
export interface AircraftPort {
  /** What the aircraft gives, as of now. Read it when it is needed; do not keep it. */
  readonly inputs: Readonly<AircraftInputs>;
  /** Drive some of the outputs. What is not named stays as it is. */
  drive(changes: Partial<GpsOutputs>): void;
  /** Ask the aircraft to set the OBS course of the indicator the GPS drives, degrees magnetic. */
  requestObsCourse(magneticDegrees: number): void;
  /** Be told when one of the cockpit's switches is pressed. A unit that has no such switch wired need not listen. */
  onSwitch(listener: (pressed: CockpitSwitch) => void): Unsubscribe;
}

/**
 * An aircraft whose cockpit the host can reach besides its samples: what the cockpit gives
 * the units (the bus, the indicator's course), and a place to put what the GPS drives.
 * Today that is the built-in aircraft. A link to a simulator gets this as it learns to read
 * those values and to write; until then the units see such a
 * cockpit's values as not delivered.
 */
export interface CockpitAircraft {
  cockpitInputs(): Partial<AircraftInputs>;
  /** What the GPS in the tray drives, as of now. */
  drive(outputs: Readonly<GpsOutputs>): void;
  /** The GPS asks for an OBS course on the indicator it drives. */
  setObsCourse(magneticDegrees: number): void;
}

export function isCockpitAircraft(value: unknown): value is CockpitAircraft {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate['cockpitInputs'] === 'function' && typeof candidate['drive'] === 'function' && typeof candidate['setObsCourse'] === 'function';
}

/**
 * The wires, held by the host. One side sets the inputs; the unit in the tray drives the
 * outputs; anyone may watch the outputs.
 */
export class Cockpit implements AircraftPort {
  private current: AircraftInputs = { ...NO_INPUTS };
  private driven: GpsOutputs = { ...NO_OUTPUTS, lamps: { ...NO_OUTPUTS.lamps } };
  private readonly listeners = new Set<(outputs: Readonly<GpsOutputs>) => void>();
  private readonly switchListeners = new Set<(pressed: CockpitSwitch) => void>();
  /** Called when a unit asks for an OBS course. A cockpit whose indicator the unit cannot turn leaves this alone. */
  onObsCourseRequest: (magneticDegrees: number) => void = () => {};

  get inputs(): Readonly<AircraftInputs> {
    return this.current;
  }

  /** What the unit in the tray drives at this moment. */
  get outputs(): Readonly<GpsOutputs> {
    return this.driven;
  }

  /** The aircraft's side: change some of the inputs. */
  feed(changes: Partial<AircraftInputs>): void {
    this.current = { ...this.current, ...changes };
  }

  drive(changes: Partial<GpsOutputs>): void {
    let changed = false;
    const next: GpsOutputs = { ...this.driven };
    for (const key of Object.keys(changes) as Array<keyof GpsOutputs>) {
      const value = changes[key];
      if (value === undefined) continue;
      if (key === 'lamps') {
        const lamps = value as GpsLamps;
        const now = this.driven.lamps;
        if (lamps.message !== now.message || lamps.waypoint !== now.waypoint || lamps.approachArmed !== now.approachArmed || lamps.approachActive !== now.approachActive) {
          next.lamps = { ...lamps };
          changed = true;
        }
      } else if (this.driven[key] !== value) {
        (next as unknown as Record<string, unknown>)[key] = value;
        changed = true;
      }
    }
    if (!changed) return;
    this.driven = next;
    for (const listener of [...this.listeners]) listener(next);
  }

  requestObsCourse(magneticDegrees: number): void {
    if (Number.isFinite(magneticDegrees)) this.onObsCourseRequest(magneticDegrees);
  }

  /** Nothing drives the wires any more: the unit was pulled or switched off. */
  release(): void {
    this.drive({ ...NO_OUTPUTS, lamps: { ...NO_OUTPUTS.lamps } });
  }

  /** Be told whenever an output changes. */
  onOutputs(listener: (outputs: Readonly<GpsOutputs>) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onSwitch(listener: (pressed: CockpitSwitch) => void): Unsubscribe {
    this.switchListeners.add(listener);
    return () => this.switchListeners.delete(listener);
  }

  /** The aircraft's side: one of the cockpit's switches is pressed. With no unit on the wires nothing hears it. */
  press(pressed: CockpitSwitch): void {
    for (const listener of [...this.switchListeners]) listener(pressed);
  }
}
