/**
 * Stepping through a flight plan while the map gauge shows it: what a Boeing's
 * flight management computer does on its LEGS page when the navigation display is
 * switched from MAP to PLN.
 *
 * In PLAN the display no longer shows the way ahead of the aircraft. It shows the
 * flight plan with north up, round one waypoint, and the unit decides which: `<CTR>` stands
 * beside it on the flight plan page, and STEP moves it down the list:
 *
 *   - The label is on the page that is shown. When a page comes up that does not have it
 *     (PLAN is switched on, the page is turned, another plan is opened, the aircraft has
 *     passed the waypoint), it goes to the first waypoint of that page.
 *   - STEP moves it to the next waypoint, across a discontinuity too, because that has no
 *     place on a map. The page follows it. After the last waypoint comes the first one shown.
 *   - With another page in front the display stays where it is.
 *
 * It works on any flight plan the page can show: the active one, and a stored one that is
 * still being made.
 */

import type { MapMode, PlanReview } from '../bus/gps-data.ts';
import type { FlightPlans, PlanId, PlanWaypoint } from '../fpl/plans.ts';

/** The waypoints a page of a flight plan shows: the first and the last of them by their places in the plan. Null: it shows none. */
export interface ShownWaypoints {
  first: number;
  last: number;
}

export class PlanStepper {
  private readonly plans: FlightPlans;
  private readonly aheadFrom: () => number;
  private showing: MapMode = 'map';
  private plan: PlanId = 'active';
  /** The waypoint in the middle, and where in the plan it was last. A plan that is changed moves it. */
  private centre: { waypoint: PlanWaypoint; index: number } | null = null;

  /** `aheadFrom` says which waypoint of the active plan is flown to: those before it are behind the aircraft, and no page shows them. */
  constructor(plans: FlightPlans, aheadFrom: () => number) {
    this.plans = plans;
    this.aheadFrom = aheadFrom;
  }

  /** What the map gauge shows. */
  get mode(): MapMode {
    return this.showing;
  }

  setMode(mode: MapMode): void {
    if (mode === this.showing) return;
    this.showing = mode;
    // Each time PLAN is switched on it begins anew: at the plan the page shows, or at the active one.
    this.plan = 'active';
    this.centre = null;
  }

  /** Which waypoint of a plan is in the middle, or null: the map shows no plan, or another one. */
  centreOf(plan: PlanId): number | null {
    return this.showing === 'plan' && plan === this.plan ? this.index() : null;
  }

  /** A page of a plan is shown. Called as it is drawn: the label goes with it. */
  pageShows(plan: PlanId, shown: ShownWaypoints | null): void {
    if (this.showing !== 'plan') return;
    if (plan !== this.plan) {
      this.plan = plan;
      this.centre = null;
    }
    const at = this.index();
    if (shown === null || (at !== null && at >= shown.first && at <= shown.last)) return;
    this.put(shown.first);
  }

  /** STEP: the next waypoint of the plan, and after the last the first one there is to show. Its place in the plan, or null: it has none. */
  step(plan: PlanId): number | null {
    if (this.showing !== 'plan') return null;
    if (plan !== this.plan) {
      this.plan = plan;
      this.centre = null;
    }
    const count = this.plans.waypoints(plan).length;
    if (count === 0) return null;
    const at = this.index();
    const next = at === null || at + 1 >= count ? this.start() : at + 1;
    this.put(next);
    return next;
  }

  /** What goes over the data line: the plan and its middle, while a map shows it. */
  review(route: (plan: PlanId) => PlanReview['route']): PlanReview | null {
    if (this.showing !== 'plan') return null;
    return { active: this.plan === 'active', route: route(this.plan), centre: this.index() };
  }

  /** Changes whenever what a map should show does: so that a STEP is seen at once and not with the next message. */
  get key(): string {
    if (this.showing !== 'plan') return 'map';
    const at = this.index();
    const waypoints = this.plans.waypoints(this.plan);
    // A hold that is programmed, turned round or taken away is seen at once too.
    const holds = waypoints.map(({ hold }) => (hold === undefined ? '' : `${hold.turn}${hold.inboundTrue.toFixed(0)}${hold.minutes ?? hold.distanceNm}`)).join('');
    return `${this.plan} ${at} ${at === null ? '' : waypoints[at]?.ident} ${waypoints.length} ${holds}`;
  }

  private put(index: number): void {
    const waypoint = this.plans.waypoints(this.plan)[index];
    this.centre = waypoint === undefined ? null : { waypoint, index };
  }

  /** The first waypoint of the plan that is not behind the aircraft. */
  private start(): number {
    return this.plan === 'active' ? Math.min(this.aheadFrom(), this.plans.waypoints('active').length - 1) : 0;
  }

  /** Where the waypoint in the middle is in the plan now. */
  private index(): number | null {
    const waypoints = this.plans.waypoints(this.plan);
    if (waypoints.length === 0) return null;
    const start = this.start();
    if (this.centre === null) return start;
    const { waypoint, index } = this.centre;
    const same = (other: PlanWaypoint | undefined): boolean =>
      other !== undefined && (other === waypoint || (other.ident === waypoint.ident && other.position.lat === waypoint.position.lat && other.position.lon === waypoint.position.lon));
    // The plan may have been changed: the same waypoint, nearest to where it was. One that is gone leaves its place to what stands there now.
    let found = -1;
    for (let i = 0; i < waypoints.length; i++) if (same(waypoints[i]) && (found < 0 || Math.abs(i - index) < Math.abs(found - index))) found = i;
    return Math.max(start, found >= 0 ? found : Math.min(index, waypoints.length - 1));
  }
}
