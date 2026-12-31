/**
 * Fuel and weights: what the pilot tells the unit of the fuel on board, the
 * reserve, the fuel flow and the aircraft's weights. FUEL STATUS (PLAN 1/8)
 * and AIRCRAFT WEIGHT (PLAN 6/8) show and take them, and FUEL PLAN (PLAN 3/8)
 * reckons with them.
 *
 * The rules:
 *
 *   - After power-up every quantity flashes until the pilot has looked at it:
 *     ENTER on a value verifies it as it stands, a typed value replaces it.
 *     Nothing is worked out from a quantity that has not been verified: the
 *     hours of fuel, the range, the gross weight, and on FUEL PLAN the fuel
 *     left at the end of the plan. (The fuel a leg takes is another matter:
 *     FUEL PLAN reckons it from the flow that stands on that page.)
 *   - The fuel on board and the reserve, the basic operating weight and the
 *     payload are kept through a power-off. The fuel flow is not.
 *   - A fuel flow that was typed is a manual one, and what goes with it grows
 *     stale: fifteen minutes after the last entry the fuel on board, the
 *     reserve and the flow flash again, each until it is verified once more.
 *   - The fuel on board is one quantity, on whichever of the two pages it is
 *     entered or verified.
 *
 * There is no automatic fuel flow yet. The simulator's fuel flow is still to
 * come, and with it the fuel used, a fuel on board that counts down
 * by itself, and the way back from a manual flow to the automatic one.
 *
 * Weights are kept in pounds, whichever unit they are shown and typed in, so
 * that changing the unit and changing it back loses nothing.
 */

export type WeightUnit = 'LB' | 'KG';

/** One pound in kilograms, exactly. */
export const KG_PER_LB = 0.45359237;

/** A manual fuel flow and the quantities that go with it are to be verified again after this long. */
export const VERIFY_AFTER_MS = 15 * 60_000;

/** The largest weight the pages take: six digits. */
export const WEIGHT_MAX = 999_999;

/** What the pilot enters: fuel on board, reserve and flow per hour, basic operating weight and payload. */
export const LOADING_FIELDS = ['remaining', 'reserve', 'flow', 'basicWeight', 'payload'] as const;
export type LoadingField = (typeof LOADING_FIELDS)[number];

/** The three that FUEL STATUS asks for, and that grow stale together. */
export const FUEL_FIELDS: readonly LoadingField[] = ['remaining', 'reserve', 'flow'];
/** The three that make up the aircraft's weight. */
export const WEIGHT_FIELDS: readonly LoadingField[] = ['basicWeight', 'payload', 'remaining'];

function each<T>(value: T): Record<LoadingField, T> {
  return { remaining: value, reserve: value, flow: value, basicWeight: value, payload: value };
}

export class Loading {
  private readonly now: () => number;
  private weightUnit: WeightUnit = 'LB';
  private pounds = each(0);
  private verified = each(false);
  private manualFlow = false;
  /** When one of the three fuel quantities was last entered or verified, on the host's clock. */
  private lastInputAt: number | null = null;

  /** `now` is the host's clock in milliseconds: what is measured here is time gone by, not the time of day. */
  constructor(now: () => number) {
    this.now = now;
  }

  /** The unit is switched on: what was kept has to be verified again, and the fuel flow is gone. */
  powerUp(): void {
    this.verified = each(false);
    this.pounds.flow = 0;
    this.manualFlow = false;
    this.lastInputAt = null;
  }

  // ------------------------------------------------------------------ the unit

  get unit(): WeightUnit {
    return this.weightUnit;
  }

  /** Show and take every weight in this unit from now on. Nothing is entered by it, and nothing verified. */
  setUnit(unit: WeightUnit): void {
    this.weightUnit = unit;
  }

  /** A weight in pounds as a number in the unit in use. */
  fromPounds(pounds: number): number {
    return this.weightUnit === 'KG' ? pounds * KG_PER_LB : pounds;
  }

  /** A number in the unit in use as a weight in pounds. */
  toPounds(value: number): number {
    return this.weightUnit === 'KG' ? value / KG_PER_LB : value;
  }

  // ------------------------------------------------------------- the quantities

  /** The quantity as the pages show it: a whole number in the unit in use. */
  value(field: LoadingField): number {
    return Math.round(this.fromPounds(this.pounds[field]));
  }

  /**
   * True once the pilot has entered or verified the quantity since power-up and,
   * for the three fuel quantities with a manual flow, within the last fifteen minutes.
   */
  isVerified(field: LoadingField): boolean {
    this.settle();
    return this.verified[field];
  }

  /** The pilot typed a value, in the unit in use. False, with nothing changed, if it is no weight the unit takes. */
  enter(field: LoadingField, value: number): boolean {
    if (!Number.isInteger(value) || value < 0 || value > WEIGHT_MAX) return false;
    this.settle();
    this.pounds[field] = this.toPounds(value);
    // A flow that was typed is a manual one, and there is no other yet.
    if (field === 'flow') this.manualFlow = true;
    this.touch(field);
    return true;
  }

  /** The pilot pressed ENTER on the value as it stands. */
  verify(field: LoadingField): void {
    this.settle();
    this.touch(field);
  }

  private touch(field: LoadingField): void {
    this.verified[field] = true;
    if (FUEL_FIELDS.includes(field)) this.lastInputAt = this.now();
  }

  /**
   * A manual flow that nobody has looked at for fifteen minutes: the three fuel quantities are to be
   * verified again. Each stays so until the pilot verifies it, which also starts the fifteen minutes anew.
   */
  private settle(): void {
    if (!this.manualFlow || this.lastInputAt === null) return;
    if (this.now() - this.lastInputAt <= VERIFY_AFTER_MS) return;
    for (const field of FUEL_FIELDS) this.verified[field] = false;
  }

  // ------------------------------------------------------------------ the flow

  /** True for a fuel flow that the pilot typed. */
  get flowIsManual(): boolean {
    return this.manualFlow;
  }

  /** Milliseconds since one of the three fuel quantities was last entered or verified. Null if none has been. */
  sinceLastInput(): number | null {
    return this.lastInputAt === null ? null : Math.max(0, this.now() - this.lastInputAt);
  }

  // ------------------------------------------------------------ what follows

  /**
   * Hours of flight until the reserve is reached, at the flow entered. Null until the fuel
   * on board, the reserve and the flow have all been verified, and for a flow of nothing.
   * With less on board than the reserve there is no time left.
   */
  enduranceHours(): number | null {
    if (!FUEL_FIELDS.every((field) => this.isVerified(field))) return null;
    if (this.pounds.flow <= 0) return null;
    return Math.max(0, this.pounds.remaining - this.pounds.reserve) / this.pounds.flow;
  }

  /**
   * The aircraft's weight as the pages show it: basic operating weight, payload and fuel
   * on board, each as shown, added up. Null until all three have been verified.
   */
  grossWeight(): number | null {
    if (!WEIGHT_FIELDS.every((field) => this.isVerified(field))) return null;
    return WEIGHT_FIELDS.reduce((sum, field) => sum + this.value(field), 0);
  }
}
