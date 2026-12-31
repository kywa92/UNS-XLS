/**
 * The leg that TRIP PLAN (PLAN 2/8) and FUEL PLAN (PLAN 3/8) reckon with.
 *
 * The two pages share everything above their fifth line, and the ground speed:
 * which flight plan, the leg, where the plan begins and ends. A change on one
 * shows on the other. Nothing here touches navigation: the pages only reckon.
 *
 * A leg is one of two kinds:
 *
 *   - `DIRECT`: from where the aircraft is to a waypoint. Its distance follows
 *     the aircraft. Its desired track is the one it had when the leg was set.
 *   - `FR` and `TO`: from one waypoint to another, on a plan or not.
 *
 * With the active plan chosen (`A`), the leg is DIRECT to the waypoint the
 * aircraft is flying to, and it is set anew each time one of the two pages
 * is shown after another page. A stored plan starts at its first waypoint,
 * and ENTER then steps through it leg by leg.
 *
 * What a plan adds to a leg is the distance that follows it: from the leg's
 * TO waypoint along the plan as far as legs lead, which is to the last
 * waypoint in front of the next fence. A TO waypoint that is on no plan has
 * none, and the plan's number and its two ends are then shown as dashes.
 *
 * "The waypoint the aircraft is flying to" is the TO waypoint of the leg
 * being flown, which the unit tells these pages (`Surroundings.activeTo`).
 * Before the pilot has made a leg it is the second waypoint of the active
 * plan, which is where its first leg leads (`currentTo`).
 */

import { indexOnPlan, planLegs, runAround, SAME_SPOT_NM } from '../fpl/legs.ts';
import type { FlightPlans, PlanWaypoint } from '../fpl/plans.ts';
import { planStart, planWaypoint } from '../fpl/plans.ts';
import { bearingTrue, wrap360 } from '../geo/course.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';

export { indexOnPlan };

/** Which plan the leg belongs to: the active one, a stored one by its number, or none. */
export type TripSelector = 'A' | number | null;

/** What the reckoning needs to know of the unit around it. */
export interface Surroundings {
  plans: FlightPlans;
  /** Where the unit is, or null if it has no position. */
  position: Position | null;
  /** Magnetic variation where the aircraft is, in degrees, east positive. Null without a live simulator. */
  variationEast: number | null;
  /** Where in the active plan the TO waypoint of the leg being flown is. Null while there is no such leg. */
  activeTo: number | null;
}

/** A desired track in degrees: magnetic, unless it is marked as true. */
export interface DesiredTrack {
  degrees: number;
  isTrue: boolean;
}

export interface TripFigures {
  /** The first waypoint of the chosen plan, and the last one before its missed-approach fence. Null with no plan. */
  origin: string | null;
  destination: string | null;
  /** Nautical miles of the leg. Null while the leg has not been entered, or cannot be measured. */
  legNm: number | null;
  /** Null as the distance is, and for a leg of no length. */
  track: DesiredTrack | null;
  /** Nautical miles from the start of the leg to the end of the plan. For a leg on no plan, the leg itself. */
  planNm: number | null;
}

export type ChoiceOutcome = 'done' | 'no-such-plan' | 'no-active-plan';

/** North of 70 north and south of 60 south the unit gives true tracks. */
const TRUE_NORTH_OF = 70;
const TRUE_SOUTH_OF = -60;

/**
 * The waypoint of the active plan that the aircraft is flying to, by its place in the plan: the TO
 * waypoint of the leg being flown (`activeTo`). While the pilot has made no leg it is where the
 * plan's first leg leads: the second waypoint of the plan proper, or its only one. Null for an
 * empty plan.
 */
export function currentTo(waypoints: readonly PlanWaypoint[], activeTo: number | null = null): number | null {
  if (activeTo !== null) return activeTo;
  if (waypoints.length === 0) return null;
  const start = planStart(waypoints);
  return runAround(waypoints, start).last > start ? start + 1 : start;
}

/**
 * The last waypoint that legs lead to from the one at `from`: the one in front of the next fence,
 * be that the start of a missed approach or a discontinuity. -1 for an empty plan.
 */
export function lastBeforeFence(waypoints: readonly PlanWaypoint[], from: number): number {
  return runAround(waypoints, from).last;
}

/**
 * The desired track from a place to another: the great circle's course where it starts,
 * magnetic by the variation there. True where no variation is known, and in the far north
 * and south. Null where the two are one place.
 */
export function desiredTrack(start: Position, variationEast: number | null, end: Position): DesiredTrack | null {
  if (distanceNm(start, end) < SAME_SPOT_NM) return null;
  const course = bearingTrue(start, end);
  if (variationEast === null || start.lat > TRUE_NORTH_OF || start.lat < TRUE_SOUTH_OF) return { degrees: course, isTrue: true };
  return { degrees: wrap360(course - variationEast), isTrue: false };
}

export class TripPlan {
  /** Knots, typed by the pilot on either page. Null for the aircraft's own ground speed. */
  manualGroundSpeed: number | null = null;
  /** Fuel an hour in pounds, typed on FUEL PLAN for reckoning only. Null for the flow of FUEL STATUS. */
  manualFlowPounds: number | null = null;

  private chosen: TripSelector = null;
  /** Null for DIRECT. */
  private fromWaypoint: PlanWaypoint | null = null;
  private toWaypoint: PlanWaypoint | null = null;
  /** Where the TO waypoint is in the chosen plan. */
  private toIndex: number | null = null;
  private entered = false;
  /** The track of a DIRECT leg, kept as it was when the leg was set. `undefined` until it could be worked out. */
  private directTrack: DesiredTrack | null | undefined = undefined;
  /** Neither page has been on show since another page was. */
  private away = true;

  /** The unit is switched on: nothing of the last time is left. */
  powerUp(): void {
    this.manualGroundSpeed = null;
    this.manualFlowPounds = null;
    this.forget();
    this.away = true;
  }

  /** No plan and no leg: the pages as nobody has touched them. */
  private forget(): void {
    this.chosen = null;
    this.fromWaypoint = null;
    this.toWaypoint = null;
    this.toIndex = null;
    this.entered = false;
    this.directTrack = undefined;
  }

  get selector(): TripSelector {
    return this.chosen;
  }

  /** The waypoint the leg starts at. Null for a DIRECT leg. */
  get from(): PlanWaypoint | null {
    return this.fromWaypoint;
  }

  get to(): PlanWaypoint | null {
    return this.toWaypoint;
  }

  /** True once the leg has been entered: the pages then show its figures, and dashes before. */
  get shown(): boolean {
    return this.entered;
  }

  private waypoints(around: Surroundings): readonly PlanWaypoint[] {
    return this.chosen === null ? [] : around.plans.waypoints(this.chosen === 'A' ? 'active' : this.chosen);
  }

  // ------------------------------------------------------------- coming and going

  /** The two pages have been left for another page. */
  leave(): void {
    this.away = true;
  }

  /**
   * One of the two pages is on show. Coming from another page with the active plan chosen, or with
   * nothing chosen yet, the leg is set to DIRECT to the waypoint the aircraft is flying to, and its
   * figures are shown at once. That is the active plan as it is now: it may have been changed, erased
   * or made anew from another plan since the pages were last on show. With no active plan there is
   * nothing to show, and the next one is taken when it comes. A stored plan and a leg of the pilot's
   * own stay as they were left.
   */
  arrive(around: Surroundings): void {
    if (!this.away) return;
    this.away = false;
    const untouched = this.chosen === null && this.fromWaypoint === null && this.toWaypoint === null;
    if (this.chosen !== 'A' && !untouched) return;
    if (this.chooseActive(around)) this.entered = true;
    else this.forget();
  }

  /**
   * Bring the leg into line with plans that have changed since it was set: a plan that is gone,
   * or that no longer has the TO waypoint, is no longer the leg's plan.
   */
  reconcile(around: Surroundings): void {
    if (this.chosen === null) return;
    const waypoints = this.waypoints(around);
    if (waypoints.length === 0) {
      this.chosen = null;
      this.toIndex = null;
      return;
    }
    if (this.toWaypoint === null) return;
    const kept = this.toIndex === null ? undefined : waypoints[this.toIndex];
    if (kept !== undefined && indexOnPlan([kept], this.toWaypoint) === 0) return;
    const again = indexOnPlan(waypoints, this.toWaypoint);
    if (again >= 0) {
      this.toIndex = again;
      return;
    }
    this.chosen = null;
    this.toIndex = null;
  }

  // ---------------------------------------------------------------------- the plan

  /**
   * Choose the plan the leg is of. The active plan gives a DIRECT leg to the waypoint the aircraft
   * is flying to. A stored plan gives its first waypoint as FR and no TO yet. Either way the figures
   * wait until the leg is entered. Refused, with nothing changed, for a plan that has no waypoint.
   */
  choose(selector: 'A' | number, around: Surroundings): ChoiceOutcome {
    this.reconcile(around);
    if (selector === 'A') return this.chooseActive(around) ? 'done' : 'no-active-plan';
    // A number that is no plan's has no waypoints either.
    const first = around.plans.waypoints(selector)[0];
    if (first === undefined) return 'no-such-plan';
    this.chosen = selector;
    this.fromWaypoint = planWaypoint(first);
    this.toWaypoint = null;
    this.toIndex = null;
    this.entered = false;
    return 'done';
  }

  private chooseActive(around: Surroundings): boolean {
    const waypoints = around.plans.waypoints('active');
    const index = currentTo(waypoints, around.activeTo);
    const to = index === null ? undefined : waypoints[index];
    if (index === null || to === undefined) return false;
    this.chosen = 'A';
    this.fromWaypoint = null;
    this.toWaypoint = planWaypoint(to);
    this.toIndex = index;
    this.entered = false;
    this.directTrack = undefined;
    return true;
  }

  // ----------------------------------------------------------------------- the leg

  /**
   * The pilot gave the waypoint the leg starts at, or DIRECT with null. A waypoint of the chosen
   * plan brings the one that follows it as TO. The figures wait until the leg is entered.
   */
  setFrom(waypoint: PlanWaypoint | null, around: Surroundings): void {
    this.fromWaypoint = waypoint === null ? null : planWaypoint(waypoint);
    this.entered = false;
    this.directTrack = undefined;
    if (waypoint !== null) this.followFrom(around);
  }

  /** The FR waypoint was verified as it stands: a leg that has no TO yet gets the plan's next waypoint. */
  verifyFrom(around: Surroundings): void {
    if (this.toWaypoint === null) this.followFrom(around);
  }

  /** Take the waypoint that follows FR on the chosen plan as TO, where there is one before the fence. */
  private followFrom(around: Surroundings): void {
    if (this.fromWaypoint === null) return;
    const waypoints = this.waypoints(around);
    const at = indexOnPlan(waypoints, this.fromWaypoint);
    const next = at < 0 ? undefined : waypoints[at + 1];
    if (next === undefined || at + 1 > lastBeforeFence(waypoints, at)) return;
    this.toWaypoint = planWaypoint(next);
    this.toIndex = at + 1;
  }

  /**
   * The pilot gave the waypoint the leg leads to, and with that the leg is entered. A waypoint
   * that is not on the chosen plan makes it a leg of no plan.
   */
  setTo(waypoint: PlanWaypoint, around: Surroundings): void {
    this.toWaypoint = planWaypoint(waypoint);
    const waypoints = this.waypoints(around);
    // Behind FR first, where FR is on the plan: a plan can pass one place more than once.
    const behind = this.fromWaypoint === null ? -1 : indexOnPlan(waypoints, this.fromWaypoint);
    let index = behind < 0 ? -1 : indexOnPlan(waypoints, this.toWaypoint, behind + 1);
    if (index < 0) index = indexOnPlan(waypoints, this.toWaypoint);
    if (index < 0) {
      this.chosen = null;
      this.toIndex = null;
    } else {
      this.toIndex = index;
    }
    this.entered = true;
    this.directTrack = undefined;
  }

  /** ENTER on the leg as it stands: its figures are shown. False if there is no TO waypoint to reckon to. */
  enter(): boolean {
    if (this.toWaypoint === null) return false;
    this.entered = true;
    return true;
  }

  /**
   * Step to the next leg of the chosen plan: the TO waypoint becomes FR, and the waypoint after it TO.
   * False, with nothing changed, at the end of the plan, at its missed-approach fence, and on no plan.
   */
  nextLeg(around: Surroundings): boolean {
    this.reconcile(around);
    if (this.toIndex === null || this.toWaypoint === null) return false;
    const waypoints = this.waypoints(around);
    const next = waypoints[this.toIndex + 1];
    if (next === undefined || this.toIndex + 1 > lastBeforeFence(waypoints, this.toIndex)) return false;
    this.fromWaypoint = this.toWaypoint;
    this.toWaypoint = planWaypoint(next);
    this.toIndex += 1;
    this.entered = true;
    this.directTrack = undefined;
    return true;
  }

  // ------------------------------------------------------------------- the figures

  /** Where the leg starts: the FR waypoint, or for a DIRECT leg the unit's position. */
  private start(around: Surroundings): Position | null {
    return this.fromWaypoint?.position ?? around.position;
  }

  figures(around: Surroundings): TripFigures {
    this.reconcile(around);
    const waypoints = this.waypoints(around);
    // The plan's two ends are those of the run that the leg is in: what lies beyond a fence is another matter.
    const run = runAround(waypoints, this.toIndex ?? planStart(waypoints));
    const end = run.last;
    const origin = waypoints[run.first]?.ident ?? null;
    const destination = waypoints[end]?.ident ?? null;
    const start = this.start(around);
    const to = this.toWaypoint;
    if (!this.entered || to === null || start === null) return { origin, destination, legNm: null, track: null, planNm: null };

    const legNm = distanceNm(start, to.position);
    let track: DesiredTrack | null;
    if (this.fromWaypoint !== null) {
      track = desiredTrack(this.fromWaypoint.position, this.fromWaypoint.variation ?? null, to.position);
    } else {
      // A DIRECT leg keeps the track it was set with, while its distance follows the aircraft.
      if (this.directTrack === undefined) this.directTrack = desiredTrack(start, around.variationEast, to.position);
      track = this.directTrack;
    }

    let planNm = legNm;
    if (this.toIndex !== null) {
      const legs = planLegs(waypoints);
      for (let index = this.toIndex + 1; index <= end; index++) planNm += legs[index]?.distanceNm ?? 0;
    }
    return { origin, destination, legNm, track, planNm };
  }
}
