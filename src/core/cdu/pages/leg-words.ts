/**
 * What the unit says of the leg being flown where that is more than a straight
 * line from one waypoint to the next: an arc, a procedure turn, a holding
 * pattern, or the last half minute before one of them.
 *
 *        012345678901234567890123          012345678901234567890123
 *    2  |DIRECT             13:48|     2  |PROCEDURE TURN          |
 *    3  |PT DRK             14:02|     3  |TO INTCPT          -----|
 *    4  |NX PT OVERFLY TO     305|     4  |NX RIGHT TO          350|
 *    5  |DIS                  0.2|     5  |DIS  (1.3)          14.7|
 *    6  |ETE              00:00.1|     6  |ETE              00:05.9|
 *    7  |DTK                  301|     7  |OUTBOUND CRS         305|
 *
 *        012345678901234567890123          012345678901234567890123
 *    2  |DMEARC                  |     2  |HOLD RIGHT       MANUAL |
 *    3  |TO DILLY           11:59|     3  |AT MEI            20:41 |
 *    4  |                        |     4  |        HOLDING         |
 *    5  |DIS     (ARC 10.0)   7.0|     5  |DIS                 3.3 |
 *    6  |ETE              00:03.0|     6  |ETE             00:08.3 |
 *    7  |DTK                  355|     7  |INBOUND CRS         101 |
 *
 * The NAVIGATION pages and ACTIVE FPL draw it; here is only what it says. The
 * courses of a procedure turn and of a hold are shown as they were published, or
 * typed: they are the numbers on the chart. So is a course that the pilot has typed
 * for the leg itself: line 2 then says `PSEUDO VORTAC`.
 */

import type { PlanWaypoint } from '../../fpl/plans.ts';
import { publishedCourse } from '../../fpl/shapes.ts';
import { turnAngle, wrap360 } from '../../geo/course.ts';
import { endCourse } from '../../geo/path.ts';
import { distanceNm } from '../../geo/position.ts';
import type { HoldEntry } from '../../guidance/holding.ts';
import { entryOf } from '../../guidance/holding.ts';
import type { LegTracker } from '../../guidance/tracker.ts';
import type { SystemState } from '../system.ts';

const SIDE_WORD = { L: 'LEFT', R: 'RIGHT' } as const;
export const ENTRY_WORDS: Readonly<Record<HoldEntry, string>> = { direct: 'DIRECT ENTRY', teardrop: 'TEARDROP ENTRY', parallel: 'PARALLEL ENTRY' };

/** What a waypoint is marked with on the pages that list a plan: a hold that is programmed there, or what it is to its approach. */
export function tagOf(waypoint: Pick<PlanWaypoint, 'hold' | 'role'> | undefined): string | undefined {
  return waypoint?.hold !== undefined ? 'HP' : waypoint?.role;
}

/** Line 2 in the place of the FROM waypoint, for a leg that is no straight one from it. Null for one that is, and for a leg flown direct. */
export function legBanner(tracker: LegTracker): string | null {
  const { leg, holding, turning } = tracker;
  if (leg === null) return null;
  if (holding !== null) return `HOLD ${SIDE_WORD[holding.hold.turn]}`;
  // Half a minute before a pattern it is what comes next, also out of a procedure turn.
  if (leg.to.hold !== undefined && tracker.alert) return `HOLD ${SIDE_WORD[leg.to.hold.turn]}`;
  if (turning !== null) return 'PROCEDURE TURN';
  if (leg.typed !== null) return 'PSEUDO VORTAC';
  if (leg.path.kind !== 'arc') return null;
  return leg.to.arc?.dme ? 'DMEARC' : 'RF ARC';
}

/** True while line 2 is about a holding pattern: it is being flown, or begins within half a minute. The exit mode then stands beside it. */
export function holdOnShow(tracker: LegTracker): boolean {
  return tracker.holding !== null || (tracker.leg?.to.hold !== undefined && tracker.alert);
}

/** The word in front of the TO waypoint: what awaits the aircraft there, or that it is holding there. */
export function toLabel(tracker: LegTracker): 'TO' | 'AR' | 'PT' | 'HP' | 'AT' {
  const { leg, turning } = tracker;
  // Out in a procedure turn the aircraft is on its way to the inbound course, and not to the waypoint yet.
  if (leg === null || turning?.intercepted === false) return 'TO';
  if (holdOnShow(tracker)) return 'AT';
  if (leg.to.hold !== undefined) return 'HP';
  if (leg.to.procedureTurn !== undefined) return 'PT';
  return tracker.onwardLeg()?.path.kind === 'arc' ? 'AR' : 'TO';
}

/** A course as it is on the chart, or as the pilot typed it. */
export interface PublishedCourse {
  degrees: number;
  isTrue: boolean;
}

function published(courseTrue: number, variation: number | null): PublishedCourse {
  return { degrees: publishedCourse(courseTrue, variation), isTrue: variation === null };
}

/** What lines 3 to 7 say of a turn, a pattern or an arc. What is null is as on any other leg. */
export interface LegWords {
  /** In the place of the TO waypoint: `INTCPT`, while the aircraft has not come back onto the inbound course. */
  place: string | null;
  /** False in a procedure turn, to its end: the figures have dashes in the place of the time at the TO waypoint. */
  timed: boolean;
  /** Line 4: words, and at the right end a course or a time to go. The time is null while nobody knows it: the simulator is silent. */
  news: { text: string; centred?: boolean; course?: PublishedCourse; courseTrue?: number; secondsToGo?: number | null } | null;
  /** In brackets on line 5: miles straight back to the waypoint of the turn, or the distance from the middle of the arc. */
  aside: string | null;
  /** The distance on line 5, where it is not the one straight to the TO waypoint. */
  distanceNm: number | null;
  /** Line 7: what kind of course it is, and which. */
  course: { label: 'OUTBOUND CRS' | 'INBOUND CRS' | 'DTK'; shown: PublishedCourse } | null;
}

const NOTHING: LegWords = { place: null, timed: true, news: null, aside: null, distanceNm: null, course: null };

/** How the pattern at the TO waypoint will be entered, by the course on which the leg comes to it. */
function comingEntry(tracker: LegTracker): HoldEntry | null {
  const { leg } = tracker;
  const arriving = leg === null ? null : endCourse(leg.path);
  return leg === null || leg.to.hold === undefined || arriving === null ? null : entryOf(arriving, leg.to.hold);
}

/** What the unit says of the leg being flown beside what it says of any leg. */
export function legWords(system: SystemState): LegWords {
  const { tracker, position } = system;
  const { leg, holding, turning } = tracker;
  if (leg === null) return NOTHING;
  // A course that was typed is what it is, wherever the aircraft may be.
  const typed = leg.typed === null ? null : endCourse(leg.path);
  const course: LegWords['course'] = leg.typed === null || typed === null ? null : { label: 'DTK', shown: published(typed, leg.typed.variation) };
  if (position === null) return { ...NOTHING, course };

  if (holding !== null) {
    const { hold, entry, established } = holding;
    return {
      ...NOTHING,
      news: hold.exit === 'AUTO' ? { text: 'EXIT HOLD', secondsToGo: system.groundSpeed() === null ? null : tracker.secondsToGo() } : { text: established ? 'HOLDING' : ENTRY_WORDS[entry], centred: true },
      course: { label: 'INBOUND CRS', shown: published(hold.inboundTrue, hold.variation) },
    };
  }
  if (turning !== null && !holdOnShow(tracker)) {
    const { turn, phase, intercepted } = turning;
    const outboundTrue = wrap360(turn.inboundTrue + 180);
    const [out, aside, back] = [published(outboundTrue, turn.variation), published(turn.asideTrue, turn.variation), published(turn.inboundTrue, turn.variation)];
    const from = leg.from?.position ?? leg.to.position;
    if (intercepted) {
      const next = tracker.next();
      return { ...NOTHING, timed: false, news: next === null ? null : { text: `NX ${next.ident}` }, course: { label: 'INBOUND CRS', shown: back } };
    }
    return {
      place: 'INTCPT',
      timed: false,
      news: phase === 'out' ? { text: `NX ${turnAngle(outboundTrue, turn.asideTrue) < 0 ? 'LEFT' : 'RIGHT'} TO`, course: aside } : { text: `NX ${SIDE_WORD[turn.turn]} INTCPT`, course: back },
      aside: distanceNm(position, from).toFixed(1),
      distanceNm: tracker.milesToGo(),
      course: phase === 'out' ? { label: 'OUTBOUND CRS', shown: out } : phase === 'aside' ? { label: 'DTK', shown: aside } : { label: 'INBOUND CRS', shown: back },
    };
  }

  const arc = leg.path.kind === 'arc' ? leg.path : null;
  const aside = arc === null ? null : `ARC ${distanceNm(position, arc.center).toFixed(1)}`;
  const plain: LegWords = { ...NOTHING, aside, course };
  if (!tracker.alert) return plain;
  // The last half minute before the waypoint: what the aircraft will do there, if that is more than turn to the next leg.
  if (leg.to.hold !== undefined) {
    const entry = comingEntry(tracker);
    return { ...plain, news: entry === null ? null : { text: ENTRY_WORDS[entry], centred: true }, course: { label: 'INBOUND CRS', shown: published(leg.to.hold.inboundTrue, leg.to.hold.variation) } };
  }
  const turn = leg.to.procedureTurn;
  if (turn !== undefined && tracker.next() !== null) return { ...plain, news: { text: 'NX PT OVERFLY TO', course: published(wrap360(turn.inboundTrue + 180), turn.variation) } };
  const onward = tracker.next() === null ? null : tracker.onwardLeg();
  if (onward !== null && onward.path.kind === 'arc') {
    return { ...plain, news: { text: onward.to.arc?.dme ? 'NX DMEARC' : 'NX RF ARC', ...(onward.courseTrue === null ? {} : { courseTrue: onward.courseTrue }) } };
  }
  return plain;
}
