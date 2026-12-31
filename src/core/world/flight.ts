/**
 * The simulated aircraft with somebody at its controls: it stands on a runway, takes
 * off, climbs to the altitude it is given, flies at the speed it is given, and lands when
 * it comes down to an airport. Where it goes is the heading bug's business, which is
 * the unit's when the unit steers (src/core/sim/flight-model.ts).
 *
 * Three kinds of aircraft differ in how fast they fly and climb. They turn alike.
 *
 * Pure and repeatable, as the flight model is.
 */

import { wrap360 } from '../geo/course.ts';
import type { FlightModel } from '../sim/flight-model.ts';

export const AIRCRAFT_KINDS = ['piston', 'turboprop', 'jet'] as const;
export type AircraftKind = (typeof AIRCRAFT_KINDS)[number];

interface Performance {
  /** The speed it is given at first, and the most it can be given, in knots of true airspeed. */
  cruiseKt: number;
  mostKt: number;
  /** The speed it lifts off at. */
  liftOffKt: number;
  climbFpm: number;
  descentFpm: number;
  /** The highest it goes. */
  ceilingFt: number;
}

export const PERFORMANCE: Readonly<Record<AircraftKind, Performance>> = {
  piston: { cruiseKt: 150, mostKt: 220, liftOffKt: 65, climbFpm: 900, descentFpm: 700, ceilingFt: 18_000 },
  turboprop: { cruiseKt: 260, mostKt: 330, liftOffKt: 95, climbFpm: 1900, descentFpm: 1600, ceilingFt: 31_000 },
  jet: { cruiseKt: 430, mostKt: 520, liftOffKt: 125, climbFpm: 2800, descentFpm: 2200, ceilingFt: 45_000 },
};

/** How it gains and loses speed, in knots a second: on the runway, and in the air. */
const ROLL_KT_PER_S = 4;
const BRAKE_KT_PER_S = 5;
const AIR_KT_PER_S = 2;
/** The rate of climb changes by so many feet a minute each second. */
const CLIMB_CHANGE = 500;
/** From this height above the runway on it follows its heading bug. */
const TURNS_FROM_FT = 400;
export const LOWEST_FT = -1000;

export type FlightPhase = 'parked' | 'takeoff' | 'flying' | 'rollout';

export class SimFlight {
  readonly model: FlightModel;
  private flown: AircraftKind = 'piston';
  private current: FlightPhase;
  /** What it is told to fly at. */
  altitudeFt: number;
  tasKt: number;
  /** The pilot's own choice of heading mode, which waits until the aircraft is high enough. */
  private headingMode = true;

  constructor(model: FlightModel) {
    this.model = model;
    this.current = model.onGround ? 'parked' : 'flying';
    this.altitudeFt = model.altitudeFt;
    this.tasKt = model.tasKt;
    this.headingMode = model.headingMode;
  }

  get phase(): FlightPhase {
    return this.current;
  }

  get kind(): AircraftKind {
    return this.flown;
  }

  /** Another aircraft: it keeps where it is, and is given that kind's own speed. */
  setKind(kind: AircraftKind): void {
    this.flown = kind;
    this.tasKt = PERFORMANCE[kind].cruiseKt;
    this.setAltitude(this.altitudeFt);
  }

  setAltitude(feet: number): void {
    this.altitudeFt = Math.min(PERFORMANCE[this.flown].ceilingFt, Math.max(LOWEST_FT, Math.round(feet)));
  }

  /** No slower than it can fly, and no faster than it can go. */
  setSpeed(knots: number): void {
    const { liftOffKt, mostKt } = PERFORMANCE[this.flown];
    this.tasKt = Math.min(mostKt, Math.max(liftOffKt + 10, Math.round(knots)));
  }

  setHeadingMode(on: boolean): void {
    this.headingMode = on;
    if (this.current === 'flying') this.model.headingMode = on;
  }

  get inHeadingMode(): boolean {
    return this.headingMode;
  }

  /** Put it on a runway, standing, its heading bug along it. */
  park(headingTrue: number, groundFt: number): void {
    const { model } = this;
    model.onGround = true;
    model.groundFt = groundFt;
    model.altitudeFt = groundFt;
    model.rollKt = 0;
    model.verticalSpeedFpm = 0;
    model.turnTo(headingTrue);
    model.setHeadingBug(wrap360(headingTrue - model.variationEast));
    this.current = 'parked';
  }

  /** Put it in the air, level and at its speed, its heading bug straight ahead. */
  fly(headingTrue: number, altitudeFt: number): void {
    const { model } = this;
    this.setAltitude(altitudeFt);
    model.onGround = false;
    model.rollKt = 0;
    model.altitudeFt = this.altitudeFt;
    model.verticalSpeedFpm = 0;
    model.tasKt = this.tasKt;
    model.turnTo(headingTrue);
    model.setHeadingBug(wrap360(headingTrue - model.variationEast));
    model.headingMode = this.headingMode;
    this.current = 'flying';
  }

  /** Begin the take-off. False for one that is not standing on the ground. */
  takeOff(): boolean {
    if (!this.model.onGround || this.current === 'takeoff') return false;
    this.current = 'takeoff';
    // Told to stay down, it would take off and land again.
    if (this.altitudeFt < this.model.groundFt + 1000) this.setAltitude(Math.ceil((this.model.groundFt + 3000) / 1000) * 1000);
    return true;
  }

  /** Time has passed. `field` is the height of the airport it is over, or null: it is over none, and does not land. */
  step(seconds: number, field: number | null): void {
    const { model } = this;
    if (model.paused || !(seconds > 0)) return;
    const { liftOffKt, climbFpm, descentFpm } = PERFORMANCE[this.flown];
    if (model.onGround) {
      if (this.current === 'takeoff') {
        model.rollKt = Math.min(liftOffKt, model.rollKt + ROLL_KT_PER_S * seconds);
        if (model.rollKt >= liftOffKt) this.liftOff();
      } else {
        model.rollKt = Math.max(0, model.rollKt - BRAKE_KT_PER_S * seconds);
        if (model.rollKt === 0) this.current = 'parked';
      }
      model.step(seconds);
      return;
    }
    model.tasKt = towards(model.tasKt, this.tasKt, AIR_KT_PER_S * seconds);
    // The rate that takes it to its altitude, less and less of it as it comes near.
    const left = this.altitudeFt - model.altitudeFt;
    const wanted = Math.max(-descentFpm, Math.min(climbFpm, left * 4));
    model.verticalSpeedFpm = Math.abs(left) < 2 && Math.abs(model.verticalSpeedFpm) < 60 ? 0 : towards(model.verticalSpeedFpm, wanted, CLIMB_CHANGE * seconds);
    if (model.verticalSpeedFpm === 0) model.altitudeFt = this.altitudeFt;
    if (this.current === 'takeoff' && model.altitudeFt > model.groundFt + TURNS_FROM_FT) {
      this.current = 'flying';
      model.headingMode = this.headingMode;
    }
    model.step(seconds);
    if (this.current === 'flying' && field !== null && model.altitudeFt <= field + 5) this.touchDown(field);
  }

  private liftOff(): void {
    const { model } = this;
    model.onGround = false;
    model.tasKt = model.rollKt;
    model.rollKt = 0;
    model.altitudeFt = model.groundFt;
    // Straight ahead until it is clear of the ground.
    model.headingMode = false;
  }

  private touchDown(field: number): void {
    const { model } = this;
    model.onGround = true;
    model.groundFt = field;
    model.altitudeFt = field;
    model.verticalSpeedFpm = 0;
    model.rollKt = Math.min(model.tasKt, PERFORMANCE[this.flown].liftOffKt + 10);
    this.current = 'rollout';
  }
}

function towards(value: number, target: number, step: number): number {
  return value < target ? Math.min(target, value + step) : Math.max(target, value - step);
}
