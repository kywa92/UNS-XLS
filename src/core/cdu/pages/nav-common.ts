/**
 * What the NAVIGATION pages, the DIRECT pages, HEADING VECTOR and HOLDING PATTERN
 * share: how a direction is shown, by which variation a course is typed, in which
 * colour a value stands that is measured from the unit's position, and what the
 * scratchpad says of a direct-to.
 */

import type { PlanWaypoint } from '../../fpl/plans.ts';
import { wrap360 } from '../../geo/course.ts';
import { toMagnetic, variationEast } from '../../sim/types.ts';
import { bearing3 } from '../format.ts';
import type { PageContext } from '../page.ts';
import type { Color } from '../screen.ts';
import { dashes } from '../screen.ts';
import type { DirectOutcome } from '../system.ts';

/** A direction as the pages show it: magnetic, or true where the unit knows no variation. */
export interface Shown {
  degrees: number;
  isTrue: boolean;
}

/** `069`, or `T069` for a true direction. */
export function directionText(direction: Shown | null): string {
  if (direction === null) return dashes(3);
  return `${direction.isTrue ? 'T' : ''}${bearing3(direction.degrees)}`;
}

/**
 * A true direction as these pages show it. They show every direction by one variation: the
 * simulator's own, where the aircraft is, or where it last was if the link has been lost. With no
 * simulator it is the variation that the navigation data gives for a place the direction belongs
 * to (the waypoint a leg comes from, the airport a bearing leads to), and with neither the
 * direction is true.
 */
export function shownDirection(ctx: PageContext, trueDegrees: number | null, place: { variation?: number } | null): Shown | null {
  if (trueDegrees === null) return null;
  const sample = ctx.system.sim.ownship ?? ctx.system.sim.lastOwnship;
  if (sample !== null) return { degrees: toMagnetic(trueDegrees, sample), isTrue: false };
  if (place?.variation !== undefined) return { degrees: wrap360(trueDegrees - place.variation), isTrue: false };
  return { degrees: trueDegrees, isTrue: true };
}

/**
 * The variation by which a course at a waypoint is typed and shown. It is the waypoint's own, as the navigation data has it:
 * a course on a chart is given by that, and the waypoint can be a continent away from the aircraft. Not all navigation data
 * says it of every waypoint. The simulator's variation then stands in, where the aircraft is, and with neither the course is true.
 */
export function variationAt(ctx: PageContext, waypoint: Pick<PlanWaypoint, 'variation'>): number | null {
  if (waypoint.variation !== undefined) return waypoint.variation;
  const sample = ctx.system.sim.ownship ?? ctx.system.sim.lastOwnship;
  return sample === null ? null : variationEast(sample);
}

/**
 * Whether a course typed as so many degrees is the number that stands there already. The leg then has that course, whatever variation
 * the number was made with: what was typed says that it is right, and moves nothing.
 */
export function isShownCourse(shown: Shown | null, degrees: number): boolean {
  return shown !== null && !shown.isTrue && bearing3(shown.degrees) === bearing3(degrees);
}

/** What is measured from the unit's position is green while that is the aircraft's, and yellow when it is only where the aircraft was. */
export function positionColor(ctx: PageContext): Color {
  return ctx.system.sim.ownship !== null || ctx.system.sim.lastOwnship === null ? 'green' : 'yellow';
}

/**
 * Say in the scratchpad what there is to say of a leg that the pilot asked for: why it was not made,
 * or that it ended the approach. True if it was made.
 */
export function legMade(outcome: DirectOutcome, ctx: PageContext): boolean {
  if (outcome === 'full') ctx.nav.notice('ACTIVE FPL FULL');
  else if (outcome === 'no-position') ctx.nav.notice('NO POSITION');
  else if (outcome === 'approach-canceled') ctx.nav.notice('APPROACH CANCELED');
  return outcome === 'done' || outcome === 'approach-canceled';
}
