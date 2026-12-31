/**
 * The leg being flown: which one it is, where the aircraft is on it, and when
 * the next one takes its place.
 *
 * A leg leads to a waypoint of the active flight plan, the TO waypoint. It
 * comes from another waypoint, the FROM waypoint, or from where the aircraft
 * was when the pilot asked to go direct. There is none until the pilot makes
 * the first one: nothing is flown by a plan that was only selected.
 *
 *   - The pilot makes a leg from one waypoint to another, or direct to one.
 *     A TO waypoint that the plan does not have is put at the front of the
 *     plan with a discontinuity behind it: nothing leads on from it by itself.
 *     On the DIRECT page the pilot says where in the plan a new waypoint goes,
 *     and legs lead on from it as from any other.
 *   - A leg that the pilot makes across a discontinuity leaves what the plan
 *     has in front of it behind for good: that is taken out of the plan, and
 *     the discontinuity with it.
 *   - In the air, with the leg change mode on AUTO, the next waypoint of the
 *     plan becomes the TO waypoint when the aircraft comes to the place where
 *     the turn to the next leg begins, and the old TO waypoint becomes the
 *     FROM waypoint. No leg change crosses a fence, and none happens on MAN.
 *   - Thirty seconds before that place the waypoint alert begins.
 *
 * The FROM waypoint is the leg's own and need not be in the plan. The TO
 * waypoint always is, and the plan may change under it:
 *
 *   - On the ground nothing is being flown. A change of the plan in front of
 *     the TO waypoint, or to it, ends the leg, and the pilot makes the first
 *     leg again. That is the departure chosen after the first leg was made.
 *   - In the air the leg is what the aircraft is on, and it is kept. The TO
 *     waypoint is found again where the plan now has it. If the plan no longer
 *     has it, it is put at the front with a discontinuity behind it, as a
 *     waypoint that the plan never had.
 *   - An erased active plan keeps the TO waypoint, with a discontinuity
 *     behind it, on the ground too.
 *   - What the aircraft is flying it flies on: an arc to its end, and a holding
 *     pattern that has gone with its procedure as one of the pilot's own.
 *
 * A leg flown direct begins where the turn towards its waypoint ends. When the pilot goes direct,
 * that place is reckoned from the aircraft's turn in the wind of the moment,
 * and the leg is `joining` until the aircraft goes straight at the waypoint.
 * There the leg begins anew, from where the aircraft then is: the turn is
 * over, and the aircraft is on the leg whatever the reckoning said.
 *
 * What lies between two waypoints of a procedure need not be a straight line
 * (fpl/shapes.ts). The leg from the one to the other is then an arc or a given
 * course, as long as it comes from the waypoint that the plan has in front. And
 * three things happen at a waypoint beside a leg change:
 *
 *   - One that is flown over keeps its leg until the aircraft is there. The turn
 *     to the next leg begins behind it.
 *   - Over a waypoint where a procedure turn begins, the next leg begins with
 *     that turn (procedure-turn.ts) and is its way back.
 *   - Over a waypoint with a holding pattern the leg does not change: the
 *     aircraft flies the pattern (holding.ts), and the waypoint stays the TO
 *     waypoint until the aircraft leaves the pattern, or for good if the exit is
 *     the pilot's to give. The leg change mode has no say in it. A pattern that is
 *     to be left by itself is left only where a leg leads on: at the end of the plan,
 *     and in front of a discontinuity, the aircraft goes round until the pilot ends it.
 *
 * Where the plan has a waypoint twice in a row, the aircraft is there once: the
 * leg leads to the last of them at which nothing is flown before the next.
 *
 * Three things more are the pilot's to say:
 *
 *   - A heading. It is flown in the place of the leg, and the leg waits: it neither
 *     ends nor gives way to the next, for nobody but air traffic control knows
 *     where the aircraft goes next. It ends when the pilot takes it back or goes
 *     direct somewhere, or, as an intercept, where it meets the leg. The aircraft
 *     then flies the leg, or whichever comes after it by then.
 *   - The course on which it comes to a waypoint. The leg is then that course, from
 *     as far out as the aircraft is, and comes from no waypoint. Where the
 *     waypoint lies behind the aircraft, as that course goes, the leg change mode
 *     goes to MAN: the unit would leave the course at once otherwise. Of a course
 *     that a heading is to meet, it is the place where they meet that counts. The mode
 *     is given back when the leg ends, unless the pilot has chosen one meanwhile. A
 *     holding pattern at the waypoint is flown if the aircraft comes to it, and not if
 *     it flies away from it.
 *   - So many miles to one side of the leg, to fly beside it. A heading that is to
 *     meet the leg then meets that line. The next leg is flown as it is again, and so is
 *     this one after a holding pattern.
 *
 * Nothing here knows of pages, of the simulator link or of time other than
 * what it is told. What steers along the leg is steering.ts.
 */

import { indexOnPlan, runAround, SAME_SPOT_NM } from '../fpl/legs.ts';
import type { FlightPlans, PlanWaypoint } from '../fpl/plans.ts';
import { planStart, planWaypoint } from '../fpl/plans.ts';
import type { HoldingPattern } from '../fpl/shapes.ts';
import { sameRacetrack, wayLengthNm, wayTo } from '../fpl/shapes.ts';
import { bearingTrue, turnAngle, wrap360 } from '../geo/course.ts';
import type { LegState, Path, TurnSide } from '../geo/path.ts';
import { endCourse, NO_WAY_NM, pathBeside, pathLengthNm, pathState, sideSign, startCourse, trackPath, trackTo } from '../geo/path.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';
import { HoldFlight } from './holding.ts';
import type { Flown, InFlight, Maneuver } from './maneuver.ts';
import { isMostlyRound } from './maneuver.ts';
import { TurnFlight } from './procedure-turn.ts';
import type { TurnProfile } from './turn.ts';
import { DEFAULT_TURN_PROFILE, leadDistanceNm, leadOntoNm, turnRadiusNm, turnTowards } from './turn.ts';
import type { HeadingVector, Meeting } from './vector.ts';
import { isMet, SIDE_UNTIL_DEG, turnTo } from './vector.ts';
import type { Air } from './wind.ts';
import { CALM } from './wind.ts';

export type { LegState } from '../geo/path.ts';

/** Whether the unit goes on to the next leg by itself. */
export type LegChangeMode = 'AUTO' | 'MAN';

/** What the tracker is told of the aircraft with each sample. */
export interface AircraftFix {
  position: Position;
  groundSpeedKt: number;
  /** As the simulator has it. Null where it does not say. */
  onGround: boolean | null;
  /** The way the aircraft goes over the ground, degrees true. Without it no turn onto a direct leg is seen to end. */
  trackTrue?: number;
  /** The air it flies in, where that is known: the turn to the next leg is then reckoned with the wind. */
  air?: Air | null;
  /** Bank in degrees, where the simulator gives it. */
  bankDeg?: number | null;
  /** Where it points, degrees magnetic and degrees true. A heading that the pilot has typed is held against these. */
  headingMag?: number;
  headingTrue?: number;
  /** The unit moves its heading bug: the aircraft turns as it is told. Not given: it does. */
  steered?: boolean;
}

/** How the aircraft moves at the moment the pilot goes direct. */
export interface Underway {
  trackTrue: number;
  groundSpeedKt: number;
  /** The air it flies in. Null where that is not known: the turn is then reckoned in still air. */
  air: Air | null;
}

export interface FlownLeg {
  /** The waypoint the leg comes from. Null for a leg flown direct from where the aircraft was. */
  from: PlanWaypoint | null;
  /** Where the leg begins: the FROM waypoint, or where the aircraft was when it was sent direct. */
  start: Position;
  /** The waypoint the leg leads to, and where it is in the active plan. */
  to: PlanWaypoint;
  toIndex: number;
  /** The unit's time when the aircraft was at the start: over the FROM waypoint, at its departure, or sent direct. Null if it never was there. */
  since: number | null;
  /** True while the aircraft is still turning towards the waypoint of a leg flown direct: the start is then where that turn is reckoned to end. */
  joining: boolean;
  /** The way of it: the great circle from its start as a rule, and in a procedure perhaps an arc or a course that leads to the waypoint. */
  path: Path;
  /** The aircraft still turns onto the leg by this side, as published. Null: by the shorter way round, or the most of the turn is done. */
  turn: TurnSide | null;
  /** The pilot has typed the course on which the leg leads to its waypoint. Null for any other leg. */
  typed: TypedCourse | null;
  /** The aircraft flies beside the leg: so many nautical miles to its right, or to its left if negative. 0: on it. */
  besideNm: number;
}

/** What is kept of a course that was typed. The course itself is the leg's way. */
export interface TypedCourse {
  /** The variation that it was typed by, so that the page shows the number that was typed. Null: it is a true course. */
  variation: number | null;
  /** The aircraft flies to the waypoint on it, or has done so. False while it has only been on the far side, and flies away from it. */
  inbound: boolean;
}

/**
 * Why the TO waypoint will not give way to the next one by itself. `hold`: a holding pattern is flown at it until the pilot ends
 * it. `heading`: a heading is flown that the pilot has typed, and no leg.
 */
export type NoAutoChange = 'discontinuity' | 'manual' | 'missed-approach' | 'end' | 'hold' | 'heading';

/** A leg that is still ahead: its waypoint, its length, and the way it leads from the TO waypoint. The course is null for a leg of no length. */
export interface LegAhead {
  to: PlanWaypoint;
  lengthNm: number;
  courseTrue: number | null;
  path: Path;
}

/** `full`: the leg leads to a waypoint that the active plan does not have, and the plan has no room for it. */
export type LegOutcome = 'done' | 'full';

/** The waypoint alert begins this long before the leg change. */
export const ALERT_SECONDS = 30;
/** Once begun it lasts until the leg has changed or the waypoint is behind, or until the aircraft is this far from it again. */
const ALERT_RELEASE_SECONDS = 45;
/** Where the simulator does not say whether the aircraft is on the ground, it is taken to fly from this speed on. */
export const AIRBORNE_SPEED_KT = 50;
/** The turn onto a leg flown direct is over when the aircraft goes this straight at the waypoint, in degrees, with no more bank than the second figure. */
export const JOINED_DEG = 3;
export const JOINED_BANK_DEG = 10;

/** A pattern is entered from no farther from its waypoint than the aircraft needs to turn round, and this much. */
const HOLD_REACH_NM = 0.5;

/** A course that was typed is a line that begins this many times as far out as the aircraft is, within these bounds, in nautical miles. */
const COURSE_REACH = 2;
const COURSE_REACH_NM = { least: 30, most: 300 } as const;

/** An aircraft that rolls slower than this after it has flown has landed, and no longer flies the heading that it was given, in knots. */
const LANDED_BELOW_KT = 40;

/** An aircraft that comes to a waypoint along its leg goes within so many degrees of the leg's direction. */
const ARRIVES_WITHIN_DEG = 20;

/** With more than this still to turn, in degrees, an aircraft sent direct has not come abeam its waypoint, wherever it is: a half circle, and something for the wind. */
const TURN_AHEAD_DEG = 150;

/** Whether the aircraft flies: what the simulator says, and where it does not say, a ground speed of 50 knots or more. */
export function isAirborne(onGround: boolean | null, groundSpeedKt: number): boolean {
  return onGround === null ? groundSpeedKt >= AIRBORNE_SPEED_KT : !onGround;
}

type Place = Pick<PlanWaypoint, 'ident' | 'kind' | 'position'>;

function place(waypoint: Place): Place {
  return { ident: waypoint.ident, kind: waypoint.kind, position: { lat: waypoint.position.lat, lon: waypoint.position.lon } };
}

/** Where a position is on the straight leg from `start` to `end`. */
export function legState(start: Position, end: Position, position: Position): LegState {
  return pathState(trackPath(start, end), position);
}

export class LegTracker {
  private readonly plans: FlightPlans;
  private profile: TurnProfile;
  private current: FlownLeg | null = null;
  /** What the aircraft is in: the holding pattern at the TO waypoint, or the procedure turn on the way to it. Null on any other leg. */
  private inside: Maneuver | null = null;
  /** The aircraft as it last was, and when. */
  private last: { moving: InFlight; at: number } | null = null;
  private mode: LegChangeMode = 'AUTO';
  /** The leg change mode as the pilot has it. That of now is another one only for a course that was typed, and then `modeForCourse` says that the unit chose it. */
  private modeChosen: LegChangeMode = 'AUTO';
  private modeForCourse = false;
  /** The heading that is flown in the place of the leg, and whether the aircraft has flown since it was typed. */
  private heading: HeadingVector | null = null;
  private headingFlown = false;
  /** How far the aircraft still has to turn to the heading by the side that was given, in degrees, and where it pointed at the last look. Null: not looked at yet. */
  private toTurn: { degrees: number; headingMag: number } | null = null;
  private alerting = false;
  private airborne = false;
  /** The waypoint that the tracker put at the front of the plan, for as long as the plan begins with it. */
  private head: Place | null = null;
  /** True while the tracker changes the plan itself. */
  private busy = false;
  /** The plan up to the TO waypoint, as it was when the leg was last held against it. */
  private upTo: Place[] = [];
  /** The aircraft's speed over the ground with the last sample, in knots. */
  private speed = 0;
  /** The turn onto a leg flown direct: how far round it was reckoned to go, and how far the aircraft has gone since, to the right if positive, in degrees. */
  private turnDeg = 0;
  private turned = 0;
  /** The leg being flown is the way back to a waypoint with a pattern or a procedure turn, which the aircraft had passed. */
  private sentBack = false;

  constructor(plans: FlightPlans, profile: TurnProfile = DEFAULT_TURN_PROFILE) {
    this.plans = plans;
    this.profile = profile;
    plans.onActiveChange(() => this.planChanged());
  }

  /** The unit is switched on: no leg, and leg changes are automatic. */
  powerUp(): void {
    this.current = null;
    this.inside = null;
    this.last = null;
    this.setLegChange('AUTO');
    this.heading = null;
    this.alerting = false;
    this.airborne = false;
    this.head = null;
  }

  // ------------------------------------------------------------------ reading

  /** How the aircraft's autopilot turns, as far as the unit knows. */
  get turnProfile(): TurnProfile {
    return this.profile;
  }

  /** The aircraft turns otherwise than was thought: turns are reckoned by this from now on. */
  useProfile(profile: TurnProfile): void {
    this.profile = profile;
  }

  /** The leg being flown, or null while the pilot has made none. */
  get leg(): FlownLeg | null {
    return this.current;
  }

  /** The holding pattern or the procedure turn that the aircraft is in. Null on any other leg. */
  get maneuver(): Maneuver | null {
    return this.inside;
  }

  /** The holding pattern that is being flown at the TO waypoint. */
  get holding(): HoldFlight | null {
    return this.inside instanceof HoldFlight ? this.inside : null;
  }

  /** The procedure turn that is being flown on the way to the TO waypoint. */
  get turning(): TurnFlight | null {
    return this.inside instanceof TurnFlight ? this.inside : null;
  }

  /** The heading that the pilot has typed, and that is flown in the place of the leg. Null: the leg is flown. */
  get vector(): HeadingVector | null {
    return this.heading;
  }

  /** How far the aircraft still has to turn to that heading by the side that was given for it, in degrees. Null where none was, or the rest of it is the shorter way round. */
  get turnLeftDeg(): number | null {
    return this.heading?.turn ? (this.toTurn?.degrees ?? null) : null;
  }

  /** The way that is being flown at this moment, and how the aircraft comes onto it. Null with no leg. */
  get flown(): Flown | null {
    if (this.inside !== null) return this.inside.flown;
    const leg = this.current;
    return leg === null ? null : { path: leg.path, joining: leg.joining, turn: leg.turn };
  }

  get legChange(): LegChangeMode {
    return this.mode;
  }

  /** True during the waypoint alert. */
  get alert(): boolean {
    return this.alerting;
  }

  /** True while the aircraft is taken to be flying. */
  get flying(): boolean {
    return this.airborne;
  }

  private plan(): readonly PlanWaypoint[] {
    return this.plans.waypoints('active');
  }

  /**
   * The first leg of the plan, as the pilot is offered it while there is no leg: the waypoint the
   * plan proper begins with, and the one that follows it. Null for an empty plan.
   */
  proposal(): { from: PlanWaypoint; to: PlanWaypoint | null } | null {
    if (this.current !== null) return null;
    const plan = this.plan();
    const start = planStart(plan);
    const from = plan[start];
    if (from === undefined) return null;
    return { from, to: (runAround(plan, start).last > start ? plan[start + 1] : undefined) ?? null };
  }

  /** Where a waypoint is in the plan: looked for from `first` on, and then from the start. -1 if the plan does not have it. */
  private find(waypoint: Pick<PlanWaypoint, 'ident' | 'position'>, first: number): number {
    const plan = this.plan();
    for (const from of [first, 0]) {
      const at = indexOnPlan(plan, waypoint, from);
      if (at >= 0) return at;
    }
    return -1;
  }

  /** The place in the plan of the waypoint that a direct-to to this one would lead to. -1 if the plan does not have it. */
  placeOf(waypoint: Pick<PlanWaypoint, 'ident' | 'position'>): number {
    const at = this.find(waypoint, this.current?.toIndex ?? 0);
    return at < 0 ? at : this.leadsTo(at);
  }

  /**
   * The waypoint that follows this one in the plan, if a leg leads there. It is looked for from the
   * waypoint in front of the TO waypoint on first: that is where the leg being flown comes from.
   */
  following(waypoint: Pick<PlanWaypoint, 'ident' | 'position'>): PlanWaypoint | null {
    const plan = this.plan();
    const at = this.find(waypoint, (this.current?.toIndex ?? 0) - 1);
    return runAround(plan, at).last > at ? (plan[at + 1] ?? null) : null;
  }

  /** The plan's waypoint of this name, looked for from the TO waypoint on first. Null if the plan has none. */
  onPlan(ident: string): PlanWaypoint | null {
    const plan = this.plan();
    const first = this.current?.toIndex ?? 0;
    return plan.find((waypoint, index) => index >= first && waypoint.ident === ident) ?? plan.find((waypoint) => waypoint.ident === ident) ?? null;
  }

  /** The waypoint the plan has behind the TO waypoint, if a leg leads there: the next TO waypoint. */
  private onward(): PlanWaypoint | null {
    const leg = this.current;
    if (leg === null) return null;
    const plan = this.plan();
    return runAround(plan, leg.toIndex).last > leg.toIndex ? (plan[leg.toIndex + 1] ?? null) : null;
  }

  /**
   * The waypoint that the next automatic leg change leads to. Null if none will happen at the TO waypoint, as where the
   * aircraft holds until the pilot ends it, or while it flies a heading. A holding pattern that is left by itself is left for the
   * next waypoint whatever the leg change mode is, and so it is before the pattern has begun.
   */
  next(): PlanWaypoint | null {
    if (this.heading?.mode === 'select') return null;
    const exit = this.holdThere()?.exit;
    if (exit === 'MANUAL') return null;
    return this.mode === 'AUTO' || exit === 'AUTO' ? this.onward() : null;
  }

  /** Why no automatic leg change will happen at the TO waypoint, or null if one will (and with no leg). */
  noAutoChange(): NoAutoChange | null {
    const leg = this.current;
    if (leg === null) return null;
    if (this.heading?.mode === 'select') return 'heading';
    const plan = this.plan();
    const to = plan[leg.toIndex];
    const behind = plan[leg.toIndex + 1];
    if (to?.fence) return 'discontinuity';
    // A pattern that is left by itself is left in either mode.
    const exit = this.holdThere()?.exit;
    if (this.mode === 'MAN' && exit !== 'AUTO') return 'manual';
    if (behind === undefined) return 'end';
    if (this.onward() === null) return 'missed-approach';
    return exit === 'MANUAL' ? 'hold' : null;
  }

  /** The pattern at the TO waypoint. None for an aircraft that flies a course away from it: it does not come there. */
  private holdThere(): HoldingPattern | undefined {
    const leg = this.current;
    return leg?.typed?.inbound === false ? undefined : leg?.to.hold;
  }

  /**
   * Where a position is on the leg being flown: how far to the TO waypoint and in which direction, and how far along
   * the way of the moment and to the side of it. In a holding pattern and a procedure turn that is one of several.
   * Null with no leg.
   */
  state(position: Position): LegState | null {
    const leg = this.current;
    const flown = this.flown;
    if (leg === null || flown === null) return null;
    const state = pathState(flown.path, position);
    if (this.inside === null) return state;
    const distance = distanceNm(position, leg.to.position);
    return { ...state, distanceNm: distance, bearingTrue: distance < SAME_SPOT_NM ? null : bearingTrue(position, leg.to.position) };
  }

  /**
   * Seconds until the aircraft is at the TO waypoint, along the way it flies: round an arc, and round the holding pattern
   * to the waypoint once more. In a procedure turn, until it is back on the inbound course, and from there on until it is
   * at the waypoint. Null with no leg, and where nothing has been heard of an aircraft that moves.
   *
   * `from` is where the unit is: the aircraft's place, if it is not given. (The two differ for a moment when the pilot
   * tells the unit another position.) In a pattern and in a turn it is always the aircraft's.
   */
  secondsToGo(from: Position | null = null): number | null {
    const leg = this.current;
    if (leg === null || this.last === null) return null;
    const { moving } = this.last;
    if (this.inside !== null) return this.inside.secondsToGo(moving, this.profile);
    return this.speed > 0 ? (this.straightToGo(leg, from ?? moving.position) / this.speed) * 3600 : null;
  }

  /**
   * Nautical miles to where `secondsToGo` leads, along the way that is flown. In a holding pattern these are the miles that
   * the aircraft covers over the ground until it is at the waypoint again.
   */
  milesToGo(from: Position | null = null): number | null {
    const leg = this.current;
    if (leg === null || this.last === null) return null;
    if (this.inside instanceof TurnFlight) return this.inside.toGoNm(this.last.moving, this.profile);
    const seconds = this.secondsToGo(from);
    return this.inside === null || seconds === null ? this.straightToGo(leg, from ?? this.last.moving.position) : (seconds * this.speed) / 3600;
  }

  /** The same all the way to the TO waypoint, also from within a procedure turn. */
  milesToWaypoint(from: Position | null = null): number | null {
    const nm = this.milesToGo(from);
    return nm !== null && this.inside instanceof TurnFlight ? nm + this.inside.afterwardsNm : nm;
  }

  /** On a leg that is one way: round the arc, or straight to the waypoint. */
  private straightToGo(leg: FlownLeg, position: Position): number {
    return leg.path.kind === 'arc' ? Math.max(0, pathState(leg.path, position).alongToGoNm) : distanceNm(position, leg.to.position);
  }

  /** The hold that awaits the aircraft at the TO waypoint, also out of a procedure turn. Null while it is being flown, and where there is none. */
  private awaited(): HoldingPattern | null {
    return this.holding !== null ? null : (this.holdThere() ?? null);
  }

  /**
   * A pattern as the aircraft flies it. One that is to be left by itself is left for the next waypoint. Where no leg leads
   * to one, the aircraft would go straight on for good, and so it stays in the pattern until the pilot ends it.
   */
  private asFlown(hold: HoldingPattern): HoldingPattern {
    return hold.exit === 'AUTO' && this.onward() === null ? { ...hold, exit: 'MANUAL' } : hold;
  }

  /**
   * The leg that follows the one being flown, if the unit will go on to it by itself: its waypoint,
   * its length and the way it leads from the TO waypoint. The course is null for a leg of no length.
   */
  nextLeg(): LegAhead | null {
    return this.next() === null ? null : this.onwardLeg();
  }

  /** The leg that the plan has behind the TO waypoint, whether or not the unit goes on to it by itself. Null where none leads on. */
  onwardLeg(): LegAhead | null {
    const leg = this.current;
    const to = this.onward();
    if (leg === null || to === null) return null;
    const path = wayTo(leg.to, to);
    return { to, lengthNm: wayLengthNm(leg.to, to), courseTrue: startCourse(path), path };
  }

  /**
   * What lies beyond the TO waypoint on the plan, as far as legs lead: for each waypoint behind it up to
   * the next fence, its place in the plan and the nautical miles to it from the waypoint before. `held`: a holding
   * pattern that the pilot has to end lies in front of it, at the TO waypoint or behind that, and so nobody
   * knows when the aircraft will be there.
   */
  beyond(): Array<{ index: number; legNm: number; held: boolean }> {
    const leg = this.current;
    if (leg === null) return [];
    const plan = this.plan();
    const rows: Array<{ index: number; legNm: number; held: boolean }> = [];
    let before = leg.to;
    let held = false;
    for (const waypoint of plan.slice(leg.toIndex + 1, runAround(plan, leg.toIndex).last + 1)) {
      held ||= before.hold?.exit === 'MANUAL';
      rows.push({ index: leg.toIndex + 1 + rows.length, legNm: wayLengthNm(before, waypoint), held });
      before = waypoint;
    }
    return rows;
  }

  // ----------------------------------------------------------------- the pilot

  setLegChange(mode: LegChangeMode): void {
    this.mode = mode;
    this.modeChosen = mode;
    this.modeForCourse = false;
  }

  /**
   * The unit's own choice for a course that was typed: with the waypoint behind the aircraft, as the course goes, the leg does not
   * give way to the next before the pilot says so.
   */
  private chooseMode(beyond: boolean): void {
    this.mode = beyond ? 'MAN' : this.modeChosen;
    this.modeForCourse = true;
  }

  /**
   * The pilot has typed a heading, or another one, or what is to become of it. It is flown from now on, and whatever pattern or
   * turn the aircraft was in is over. The leg stays as it is, and waits: also one flown direct that the aircraft was still
   * turning onto. It is met where it was reckoned to lie. `meets`: on which side of its waypoint the heading will meet the leg,
   * where that is what it is for.
   */
  flyHeading(vector: HeadingVector, meets: Meeting['where'] | null = null): void {
    this.heading = { ...vector };
    this.toTurn = null;
    this.headingFlown = false;
    this.inside = null;
    this.alerting = false;
    this.sentBack = false;
    if (this.current === null) return;
    this.current = { ...this.current, joining: false, turn: null };
    if (meets !== null && this.current.typed !== null && this.modeForCourse) this.chooseMode(meets === 'beyond');
  }

  /** The leg is flown again. On a course that leads to its waypoint from where the aircraft is now, the unit goes on from there. */
  leaveHeading(): void {
    this.heading = null;
    const leg = this.current;
    if (leg === null || leg.typed === null || !this.modeForCourse || this.last === null) return;
    if (pathState(leg.path, this.last.moving.position).alongToGoNm > 0) this.chooseMode(false);
  }

  /** What the aircraft is to be brought onto: the leg, or the line beside it that the pilot has asked for. `near`: where the aircraft is. Null with no leg. */
  lineAt(near: Position): Path | null {
    const leg = this.current;
    return leg === null ? null : pathBeside(leg.path, leg.besideNm, near);
  }

  /**
   * The leg by which the plan comes to one of its waypoints: where from, by which way, and to which place in the plan. That is
   * another than `at` for a waypoint that the plan has twice in a row: it is the first of the two that says how the aircraft comes
   * there. `turnsBack`: out of a procedure turn, which begins at the same waypoint; the way is its inbound course. Null where none
   * leads there: to the first waypoint, and to the first behind a discontinuity.
   */
  legInto(at: number): { from: PlanWaypoint; at: number; path: Path; turnsBack: boolean } | null {
    const plan = this.plan();
    const to = plan[at];
    if (to === undefined) return null;
    const { first } = runAround(plan, at);
    for (let index = at - 1; index >= first; index--) {
      const [from, there] = [plan[index], plan[index + 1]];
      if (from === undefined || there === undefined) return null;
      const path = this.wayOf(from, from.position, index + 1, there) ?? trackPath(from.position, there.position);
      // Of a waypoint that the plan has twice in a row the first leads nowhere: it is the one before that the aircraft comes from.
      if (pathLengthNm(path) >= NO_WAY_NM) return { from, at: index + 1, path, turnsBack: from.procedureTurn !== undefined };
    }
    return null;
  }

  /**
   * Where the plan has a waypoint that the pilot has named, looked for from `first` on first. One that it does not have is put at its
   * front, with a discontinuity behind it. -1 where the plan has no room for that.
   */
  bringIn(to: PlanWaypoint, first: number = this.current?.toIndex ?? 0): number {
    const at = this.find(to, first);
    return at >= 0 ? at : this.putAhead(to) ? 0 : -1;
  }

  /** The pilot has chosen the leg by which the plan comes to one of its waypoints. False where none leads there. */
  flyInto(at: number): boolean {
    const was = this.current;
    const into = this.legInto(at);
    if (into === null) return false;
    const from = planWaypoint(into.from);
    const since = was !== null && was.from !== null && indexOnPlan([was.from], from) === 0 ? was.since : null;
    this.begin({ from, start: { lat: from.position.lat, lon: from.position.lon }, toIndex: this.leaveBehind(into.at), since, joining: false });
    return true;
  }

  /**
   * The pilot has typed the course, degrees true, on which the aircraft is to come to one of the plan's waypoints. `variation`:
   * what it was typed by. With the aircraft beyond the waypoint already, as that course goes, the leg does not give way to the
   * next before the pilot says so.
   */
  flyCourse(at: number, courseTrue: number, variation: number | null, position: Position | null): void {
    const to = this.plan()[at];
    if (to === undefined) return;
    const away = position === null ? 0 : distanceNm(position, to.position);
    const path = trackTo(to.position, courseTrue, Math.min(COURSE_REACH_NM.most, Math.max(COURSE_REACH_NM.least, COURSE_REACH * away)));
    const beyond = position !== null && pathState(path, position).alongToGoNm <= 0;
    this.begin({ from: null, start: path.start, toIndex: this.leaveBehind(at), since: null, joining: false, path, typed: { variation, inbound: !beyond } });
    this.chooseMode(beyond);
  }

  /** The pilot has the aircraft fly so many nautical miles to the right of the leg, or to its left if negative. 0: on it. */
  flyBeside(nm: number): void {
    if (this.current !== null) this.current = { ...this.current, besideNm: nm };
  }

  /** True if the plan begins with the waypoint that the tracker put there. */
  private ownHead(): boolean {
    const first = this.plan()[0];
    return this.head !== null && first !== undefined && first.fence === true && indexOnPlan([first], this.head) === 0;
  }

  /** Put the TO waypoint at the front of the plan, in the place of one that the tracker put there before. False if the plan is full. */
  private putAhead(to: PlanWaypoint): boolean {
    this.busy = true;
    const done = this.plans.putAhead(to, this.ownHead());
    this.busy = false;
    if (done) this.head = place(to);
    return done;
  }

  /**
   * The pilot has made a leg to the waypoint that the plan has at `at`. If a discontinuity lies in front
   * of it, the leg has been taken across, and what the plan has up to the last such discontinuity is
   * behind the aircraft for good: it is taken out, and the discontinuity with it. Returns where the waypoint then is.
   */
  private leaveBehind(at: number): number {
    const plan = this.plan();
    let behind = 0;
    for (let index = 0; index < at; index++) if (plan[index]?.fence) behind = index + 1;
    if (behind === 0) return at;
    this.busy = true;
    this.plans.splice('active', 0, behind, []);
    this.busy = false;
    return at - behind;
  }

  /**
   * Where a leg to the waypoint at `toIndex` leads to in the end. A waypoint that the plan has twice in a row is one
   * place: a leg from it to itself would be no leg. Not past one at which something is flown, a hold or the
   * beginning of a procedure turn, which is why the plan has it twice.
   */
  leadsTo(toIndex: number): number {
    const plan = this.plan();
    const { last } = runAround(plan, toIndex);
    let at = toIndex;
    for (; at < last; at++) {
      const here = plan[at];
      const next = plan[at + 1];
      if (here === undefined || next === undefined || here.hold !== undefined || here.procedureTurn !== undefined) break;
      if (distanceNm(here.position, next.position) >= SAME_SPOT_NM) break;
    }
    return at;
  }

  /**
   * The way of a leg, where the plan says that it is another than the straight one. The plan says how a waypoint is come to
   * from the one in front of it, and from nowhere else: of a leg from another waypoint, or from where the aircraft was, it
   * says nothing.
   */
  private wayOf(from: PlanWaypoint | null, start: Position, toIndex: number, to: PlanWaypoint): Path | null {
    const before = this.plan()[toIndex - 1];
    if (from === null || before === undefined || indexOnPlan([before], from) !== 0 || runAround(this.plan(), toIndex).first === toIndex) return null;
    // The leg that a procedure turn comes back on, without the turn.
    if (before.procedureTurn !== undefined) return trackTo(to.position, before.procedureTurn.inboundTrue, before.procedureTurn.withinNm);
    return to.arc === undefined && to.courseTrue === undefined ? null : wayTo({ position: start }, to);
  }

  /**
   * The leg as it is from now on, held against the plan as it is now. What was being flown at a waypoint is over. `path`: the
   * way it had, for a leg that is kept while the plan changes. It keeps to that where the plan says nothing else: an approach
   * canceled half way round its arc does not have the aircraft leave the arc. A leg that is not kept is another one: a course that
   * was typed for the last has done its part.
   */
  private begin({ path, turn = null, typed = null, besideNm = 0, ...leg }: Omit<FlownLeg, 'to' | 'path' | 'turn' | 'typed' | 'besideNm'> & Partial<Pick<FlownLeg, 'path' | 'turn' | 'typed' | 'besideNm'>>): void {
    const toIndex = this.leadsTo(leg.toIndex);
    const row = this.plan()[toIndex];
    if (row === undefined) return;
    if (typed === null) this.courseOver();
    const to = planWaypoint(row);
    let way = this.wayOf(leg.from, leg.start, toIndex, to);
    // Of a waypoint that the plan has twice in a row, it is the first that says how the aircraft comes there: a departure
    // ends round an arc where the plan goes on from the same waypoint.
    const first = toIndex === leg.toIndex ? undefined : this.plan()[leg.toIndex];
    if (way === null && first !== undefined) {
      way = this.wayOf(leg.from, leg.start, leg.toIndex, first);
      if (way?.kind === 'arc' && first.arc !== undefined) to.arc = first.arc;
      if (first.overfly) to.overfly = true;
    }
    // What the plan said of the arc goes with the leg that keeps to it.
    const arc = this.current?.to.arc;
    if (way === null && path?.kind === 'arc' && arc !== undefined) to.arc = arc;
    this.current = { ...leg, toIndex, to, path: way ?? path ?? trackPath(leg.start, to.position), turn, typed, besideNm };
    this.inside = null;
    this.alerting = false;
    this.sentBack = false;
    this.upTo = this.plan().slice(0, toIndex + 1).map(place);
  }

  /** The leg goes, or another takes its place: if it was a course that the pilot had typed, the leg change mode is the pilot's again. */
  private courseOver(): void {
    if (this.current?.typed) this.mode = this.modeChosen;
  }

  /** There is no leg any more. */
  private drop(): void {
    this.courseOver();
    this.current = null;
  }

  /**
   * The pilot makes the leg from one waypoint to another. The TO waypoint is taken where the plan has it
   * behind the FROM waypoint, or else anywhere; one that the plan does not have is put at its front, with a
   * discontinuity behind it. The time at the FROM waypoint is kept if the leg being flown comes from it too.
   */
  fly(from: PlanWaypoint, to: PlanWaypoint): LegOutcome {
    const was = this.current;
    const plan = this.plan();
    const fromAt = this.find(from, (was?.toIndex ?? 0) - 1);
    let at = fromAt < 0 ? -1 : indexOnPlan(plan, to, fromAt + 1);
    if (at < 0) at = this.bringIn(to);
    if (at < 0) return 'full';
    const since = was !== null && was.from !== null && indexOnPlan([was.from], from) === 0 ? was.since : null;
    this.begin({ from: planWaypoint(from), start: { lat: from.position.lat, lon: from.position.lon }, toIndex: this.leaveBehind(at), since, joining: false });
    return 'done';
  }

  /**
   * How a leg direct to a place would begin: where, and after how much of a turn. An aircraft that flies and does not go
   * straight at the place has a turn to make first: the leg begins where that turn is reckoned to end. On the ground,
   * with no word of how the aircraft moves, or with the place straight ahead, it begins where the aircraft is, and
   * `turnDeg` is null.
   */
  private directFrom(to: Position, position: Position, underway: Underway | null): { start: Position; turnDeg: number | null } {
    const here = { lat: position.lat, lon: position.lon };
    if (underway === null || !this.airborne || distanceNm(position, to) < SAME_SPOT_NM) return { start: here, turnDeg: null };
    const aside = Math.abs(turnAngle(underway.trackTrue, bearingTrue(position, to)));
    if (aside <= JOINED_DEG) return { start: here, turnDeg: null };
    const air = underway.air ?? { tasKt: underway.groundSpeedKt, wind: CALM };
    // A place that no turn leads to lies inside the turn: the leg is from here, and the aircraft comes round as near as it can.
    const turn = turnTowards(position, underway.trackTrue, to, air, this.profile);
    return { start: turn?.end ?? here, turnDeg: turn?.degrees ?? aside };
  }

  /** The aircraft is so far from the TO waypoint that a pattern is not entered from here. */
  private isFar(state: LegState, tasKt: number): boolean {
    return state.distanceNm > 2 * turnRadiusNm(tasKt, this.profile) + HOLD_REACH_NM;
  }

  /**
   * The course on which the aircraft will come to the TO waypoint, degrees true: along the leg, or straight from where it is
   * if it has left the waypoint far behind and a pattern there would have it sent back.
   */
  arrivalCourse(position: Position | null, underway: Underway | null = null): number | null {
    const leg = this.current;
    if (leg === null) return null;
    if (position !== null && underway !== null && this.airborne && this.inside === null && !leg.joining) {
      const state = pathState(leg.path, position);
      if (state.alongToGoNm <= 0 && this.isFar(state, underway.air?.tasKt ?? underway.groundSpeedKt)) return this.directCourse(leg.to.position, position, underway);
    }
    return endCourse(leg.path);
  }

  /** The course on which the aircraft would come to a place if it were sent direct to it now, degrees true. Null where it is there already. */
  directCourse(to: Position, position: Position, underway: Underway | null = null): number | null {
    return endCourse(trackPath(this.directFrom(to, position, underway).start, to));
  }

  /**
   * The leg direct to the waypoint that the plan has at `toIndex`, from where the aircraft is now. With a turn to make
   * first it is `joining` until the aircraft has made it. A heading that was flown is over.
   */
  private beginDirect(toIndex: number, position: Position, now: number, underway: Underway | null): void {
    const to = this.plan()[toIndex];
    if (to === undefined) return;
    this.heading = null;
    const { start, turnDeg } = this.directFrom(to.position, position, underway);
    this.begin({ from: null, start, toIndex, since: now, joining: turnDeg !== null });
    this.turnDeg = turnDeg ?? 0;
    this.turned = 0;
  }

  /** The pilot goes direct to a waypoint from where the aircraft is now. A waypoint that the plan does not have is put at its front. */
  direct(to: PlanWaypoint, position: Position, now: number, underway: Underway | null = null): LegOutcome {
    const at = this.bringIn(to);
    if (at < 0) return 'full';
    this.beginDirect(this.leaveBehind(at), position, now, underway);
    return 'done';
  }

  /**
   * The pilot goes direct to the waypoint that the plan has at `index`: the one under the cursor of the
   * DIRECT page, which may be behind the aircraft, and one of two of a name. Nothing happens for a place
   * that the plan does not have.
   */
  directAt(index: number, position: Position, now: number, underway: Underway | null = null): void {
    if (this.plan()[index] === undefined) return;
    this.beginDirect(this.leaveBehind(index), position, now, underway);
  }

  /**
   * The pilot goes direct to a waypoint that is put into the plan for it, in front of the waypoint at
   * `index`, or at the end for the plan's length: the waypoint typed on the DIRECT page. It is a waypoint
   * of the plan like any other, and legs lead on from it. `full` if the plan has no room for it, or no
   * such place; nothing has changed then.
   */
  directNew(to: PlanWaypoint, index: number, position: Position, now: number, underway: Underway | null = null): LegOutcome {
    // What the change of the plan makes of the leg being flown does not matter: the leg is made anew at once.
    if (!this.plans.insert('active', index, to)) return 'full';
    this.beginDirect(this.leaveBehind(index), position, now, underway);
    return 'done';
  }

  /**
   * The TO waypoint, for a plan that has lost it: with the pattern that the aircraft is in there. A pattern that came with a
   * procedure is the pilot's from then on, and ends as any of theirs. The aircraft does not leave it because something
   * else was changed.
   */
  private kept(leg: FlownLeg): PlanWaypoint {
    return this.holding !== null && leg.to.hold !== undefined ? { ...leg.to, hold: { ...leg.to.hold, pilot: true } } : leg.to;
  }

  /** The pilot takes the hold at the TO waypoint away. An aircraft that is in it turns to the waypoint, and goes on from there. */
  cancelHold(): void {
    const leg = this.current;
    if (leg === null) return;
    this.busy = true;
    this.plans.setHold('active', leg.toIndex, null);
    this.busy = false;
    const maneuver = this.inside;
    this.begin({ ...leg });
    if (maneuver !== null) this.goOn(maneuver);
  }

  /**
   * The pilot erases the active plan. The leg being flown is not erased: its TO waypoint is all the
   * plan then holds, with a discontinuity behind it.
   */
  erasePlan(): void {
    const leg = this.current;
    const to = leg === null ? null : this.kept(leg);
    this.busy = true;
    this.plans.erase('active');
    if (to !== null) this.plans.putAhead(to);
    this.busy = false;
    if (leg === null) return;
    this.head = place(leg.to);
    const maneuver = this.inside;
    this.begin({ ...leg, toIndex: 0 });
    if (maneuver !== null) this.goOn(maneuver);
  }

  // ------------------------------------------------------------- the aircraft

  /**
   * The aircraft's place and speed, with each sample of a live link, and the unit's time. This is
   * where the waypoint alert begins and ends and where a leg gives way to the next. Returns true
   * if the leg has changed.
   */
  update(fix: AircraftFix, now: number): boolean {
    this.airborne = isAirborne(fix.onGround, fix.groundSpeedKt);
    this.speed = fix.groundSpeedKt;
    let leg = this.heading === null ? this.joined(fix) : this.current;
    const moving: InFlight = {
      position: { lat: fix.position.lat, lon: fix.position.lon },
      trackTrue: fix.trackTrue ?? (leg === null ? 0 : (pathState(leg.path, fix.position).courseTrue ?? 0)),
      air: fix.air ?? { tasKt: fix.groundSpeedKt, wind: CALM },
      bankDeg: fix.bankDeg ?? null,
    };
    const before = this.last?.moving ?? null;
    this.last = { moving, at: now };
    if (this.isOnHeading(moving, fix, before)) return false;
    this.turnedOnto(moving);
    leg = this.current;
    if (leg === null) return false;
    // An aircraft that has landed is in no pattern any more.
    if (!this.airborne) this.inside = null;

    const maneuver = this.inside;
    maneuver?.fly(moving, this.profile);
    // As long as something else of the maneuver comes before the waypoint, or the aircraft is still turning, nothing ends here.
    if (maneuver !== null && (!maneuver.last || maneuver.flown.turn !== null)) {
      this.alerting = false;
      return false;
    }
    const path = maneuver?.flown.path ?? leg.path;
    const state = pathState(path, fix.position);
    if (leg.typed?.inbound === false && state.alongToGoNm > 0) {
      leg = { ...leg, typed: { ...leg.typed, inbound: true } };
      this.current = leg;
    }
    // An aircraft with most of its turn before it is on its way to where the leg begins, on whatever side of the waypoint it is now.
    if (leg.joining && this.hasTurnAhead()) {
      this.alerting = false;
      return false;
    }
    // A hold is flown at the waypoint whatever comes after it.
    const hold = this.awaited();
    const next = hold === null ? this.next() : null;

    // Where the leg ends: at the point abeam the waypoint, or before it by what the turn to the next leg takes. A waypoint
    // that is flown over, or where something else is flown first, is not turned at before the aircraft is there.
    // A turn takes no more than half of the shorter of the two legs, so none is begun early for a leg of no length.
    let lead = 0;
    if (next !== null && !leg.to.overfly && leg.to.procedureTurn === undefined) {
      const onward = wayTo(leg.to, next);
      const room = Math.min(maneuver === null ? pathLengthNm(leg.path) : Number.POSITIVE_INFINITY, pathLengthNm(onward));
      // With the wind where it is known: it carries the aircraft through the turn, and the turn begins earlier or later for it.
      if (fix.air) lead = leadOntoNm(path, onward, fix.air, room, this.profile);
      else lead = leadDistanceNm(fix.groundSpeedKt, turnAngle(endCourse(path) ?? 0, startCourse(onward) ?? endCourse(path) ?? 0), room, this.profile);
    }
    const toGoNm = state.alongToGoNm - lead;

    // A pattern is entered over its waypoint, and a procedure turn begins over it. An aircraft that is far beyond that or beside it
    // goes there first: the pilot has programmed the pattern when the waypoint was behind already, has flown past it by hand, or has
    // taken back a heading that led past it. Once is enough: a waypoint that the aircraft cannot turn to is as near then as it will ever be.
    const begins = hold !== null || (next !== null && leg.to.procedureTurn !== undefined);
    if (begins && this.airborne && toGoNm <= 0 && !this.sentBack && this.isFar(state, moving.air.tasKt)) {
      this.beginDirect(leg.toIndex, moving.position, now, { trackTrue: moving.trackTrue, groundSpeedKt: fix.groundSpeedKt, air: moving.air });
      this.sentBack = true;
      return true;
    }
    if (hold !== null && this.airborne && toGoNm <= 0) {
      // How it goes into the pattern goes by the course on which it comes. After a heading that need not be the leg's.
      const arriving = endCourse(path) ?? moving.trackTrue;
      const onLeg = Math.abs(turnAngle(arriving, moving.trackTrue)) <= ARRIVES_WITHIN_DEG;
      this.inside = new HoldFlight(leg.to.position, this.asFlown(hold), onLeg ? arriving : moving.trackTrue, moving, this.profile);
      this.current = { ...leg, besideNm: 0 };
      this.alerting = false;
      return false;
    }
    if (next !== null && this.airborne && toGoNm <= 0) {
      const turn = leg.to.procedureTurn;
      this.begin({ from: leg.to, start: leg.to.position, toIndex: leg.toIndex + 1, since: now, joining: false, turn: next.turnOnto ?? null });
      const begun = this.current;
      if (turn !== undefined && begun !== null) this.inside = new TurnFlight(leg.to.position, turn, begun.to.position, moving, this.profile);
      this.turnedOnto(moving);
      return true;
    }

    // An aircraft that stands still is for ever away from where the leg ends.
    const seconds = (toGoNm / fix.groundSpeedKt) * 3600;
    if (!this.airborne || toGoNm <= 0) this.alerting = false;
    else if (seconds <= ALERT_SECONDS) this.alerting = true;
    else if (seconds > ALERT_RELEASE_SECONDS) this.alerting = false;
    return false;
  }

  /**
   * True while the aircraft flies a heading that the pilot has typed. One that was to meet the leg ends where the turn onto the
   * leg begins; and any heading ends with the flight that it was given for.
   */
  private isOnHeading(moving: InFlight, { headingMag, headingTrue, steered = true }: AircraftFix, before: InFlight | null): boolean {
    const vector = this.heading;
    if (vector === null) return false;
    if (this.airborne) this.headingFlown = true;
    else if (this.headingFlown && this.speed < LANDED_BELOW_KT) {
      this.leaveHeading();
      return false;
    }
    if (vector.turn !== null && headingMag !== undefined && this.airborne) this.turnTowardsHeading(vector, vector.turn, headingMag, steered);
    const leg = this.current;
    if (vector.mode === 'select' || leg === null || !this.airborne) return true;
    const variation = headingMag === undefined || headingTrue === undefined ? 0 : turnAngle(headingMag, headingTrue);
    const line = pathBeside(leg.path, leg.besideNm, moving.position);
    // On which side of it the aircraft was at the last look. It is asked anew each time: the leg may be another one since.
    const wasBesideNm = before === null ? null : pathState(line, before.position).crossTrackNm;
    if (!isMet(line, moving, wrap360(vector.headingMag + variation), this.heading?.turn ?? null, this.profile, wasBesideNm)) return true;
    this.heading = null;
    if (leg.typed !== null && this.modeForCourse) this.chooseMode(pathState(leg.path, moving.position).alongToGoNm <= 0);
    return false;
  }

  /**
   * The turn to a heading by the side that was given for it. How far round it still goes is counted while the unit turns the aircraft:
   * where it points does not say whether it is past its heading or has a whole circle before it. While nobody but the pilot turns it,
   * on the ground too, the turn is still to be made, from wherever the aircraft points then.
   */
  private turnTowardsHeading(vector: HeadingVector, turn: TurnSide, headingMag: number, counted: boolean): void {
    const before = counted ? this.toTurn : null;
    const degrees = before === null ? turnTo(headingMag, vector.headingMag, turn).degrees : before.degrees - sideSign(turn) * turnAngle(before.headingMag, headingMag);
    this.toTurn = { degrees, headingMag };
    if (degrees <= SIDE_UNTIL_DEG) this.heading = { ...vector, turn: null };
  }

  /**
   * The leg being flown, once the turn onto a leg flown direct has been looked at. That turn is over when
   * the aircraft goes straight at the waypoint with its wings about level: the leg begins there. It is over as well, with the leg as it was reckoned, when the aircraft has come abeam
   * the waypoint without ever going straight at it: a waypoint too near to turn to. When the aircraft is sent
   * direct to a waypoint near and behind it, it is at first on the far side of that waypoint from the leg that
   * its turn ends on. That is not abeam it: it has not been there yet.
   */
  private joined(fix: AircraftFix): FlownLeg | null {
    const leg = this.current;
    if (leg === null || !leg.joining || fix.trackTrue === undefined) return leg;
    if (this.last !== null) this.turned += turnAngle(this.last.moving.trackTrue, fix.trackTrue);
    const state = pathState(leg.path, fix.position);
    const level = fix.bankDeg === undefined || fix.bankDeg === null || Math.abs(fix.bankDeg) <= JOINED_BANK_DEG;
    if (state.bearingTrue !== null && level && Math.abs(turnAngle(fix.trackTrue, state.bearingTrue)) <= JOINED_DEG) {
      const start = { lat: fix.position.lat, lon: fix.position.lon };
      this.current = { ...leg, start, joining: false, path: trackPath(start, leg.to.position) };
    } else if (state.alongToGoNm <= 0 && !this.hasTurnAhead()) {
      this.current = { ...leg, joining: false };
    }
    return this.current;
  }

  /** The turn onto the leg goes by the side that is published until most of it is done, and by the shorter way from there. */
  private turnedOnto({ position, trackTrue }: InFlight): void {
    const leg = this.current;
    if (leg !== null && leg.turn !== null && isMostlyRound(leg.turn, trackTrue, pathState(leg.path, position).courseTrue ?? trackTrue)) this.current = { ...leg, turn: null };
  }

  /**
   * True while an aircraft that was sent direct has the greater part of a circle still to turn, by either side. On paper the
   * waypoint is behind it, as the leg goes, only with more than a half circle to turn: with less, it comes round to the leg.
   */
  private hasTurnAhead(): boolean {
    return this.turnDeg - Math.abs(this.turned) > TURN_AHEAD_DEG;
  }

  /** The aircraft has taken off: a leg that was made on the ground comes from its FROM waypoint from then on. */
  departed(time: number): void {
    const leg = this.current;
    if (leg !== null && leg.from !== null && leg.since === null) this.current = { ...leg, since: time };
  }

  /** The link to the aircraft is another one, or there is none: it is not known to fly until it says so. */
  detached(): void {
    this.airborne = false;
    this.alerting = false;
    this.inside = null;
    this.last = null;
    // A heading was given to the aircraft that was there.
    this.heading = null;
  }

  /**
   * The aircraft has been put somewhere else. The holding pattern or the procedure turn that it was in is not where it is
   * any more: it flies to the waypoint, and a pattern there is entered anew.
   */
  jumped(position: Position, now: number, underway: Underway | null = null): void {
    // How it flew before says nothing of how far it has turned since, nor of the side of the leg that it was on.
    this.last = null;
    this.toTurn = null;
    if (this.current !== null) this.current = { ...this.current, turn: null };
    const leg = this.current;
    if (leg === null || this.inside === null) return;
    if (this.holding !== null) this.beginDirect(leg.toIndex, position, now, underway);
    else this.inside = null;
  }

  /** Nothing is heard of the aircraft: there is no telling how near the waypoint it is. */
  silent(): void {
    this.alerting = false;
  }

  // ------------------------------------------------------------------ the plan

  /** The pilot has given one of their waypoints another position. To be told before the plans are. */
  pilotWaypointMoved(ident: string, position: Position): void {
    const moved = <T extends Place>(waypoint: T): T => (waypoint.ident === ident && waypoint.kind === 'pilot' ? { ...waypoint, position: { lat: position.lat, lon: position.lon } } : waypoint);
    const leg = this.current;
    if (leg !== null) {
      const from = leg.from === null ? null : moved(leg.from);
      const start = from === null ? leg.start : from.position;
      const to = moved(leg.to);
      // A waypoint of the pilot's own is at neither end of an arc: a leg that has one moved under it is straight. A course that was
      // typed leads to the new place as it led to the old one.
      const still = to === leg.to && from === leg.from;
      const path = still ? leg.path : leg.typed === null ? trackPath(start, to.position) : trackTo(to.position, endCourse(leg.path) ?? 0, pathLengthNm(leg.path));
      this.current = { ...leg, from, start: leg.typed === null ? start : path.start, to, path };
    }
    this.upTo = this.upTo.map(moved);
    if (this.head !== null) this.head = moved(this.head);
  }

  /**
   * The active plan has changed. On the ground the leg holds only while the plan is as it was up to the TO
   * waypoint; in the air the TO waypoint is found again, or kept at the front of the plan.
   */
  private planChanged(): void {
    const leg = this.current;
    if (this.busy || leg === null) return;
    const plan = this.plan();
    const row = plan[leg.toIndex];
    const still = row !== undefined && indexOnPlan([row], leg.to) === 0;
    /**
     * A plan can have the waypoint twice, once with a procedure turn that begins there and once as the waypoint that the turn
     * comes back to. An aircraft on its way to the one is not on its way to the other.
     */
    const same = (there: PlanWaypoint): boolean => (there.procedureTurn === undefined) === (leg.to.procedureTurn === undefined);

    if (!this.airborne) {
      const asItWas = still && this.upTo.every((was, index) => {
        const now = plan[index];
        return now !== undefined && indexOnPlan([now], was) === 0;
      });
      // No alert is on to be ended with the leg: there is none on the ground.
      if (asItWas) this.begin(leg);
      else this.drop();
      return;
    }

    let at = still && same(row) ? leg.toIndex : -1;
    if (at < 0) {
      // The nearest place where the plan now has the waypoint, and of two as near the one further on. One that is the same to
      // the approach comes first, wherever it is.
      const places = [...plan.entries()].filter(([, there]) => indexOnPlan([there], leg.to) === 0);
      const alike = places.filter(([, there]) => same(there));
      for (const [index] of alike.length > 0 ? alike : places) if (at < 0 || Math.abs(index - leg.toIndex) <= Math.abs(at - leg.toIndex)) at = index;
    }
    if (at < 0) {
      if (!this.putAhead(this.kept(leg))) {
        this.drop();
        this.alerting = false;
        return;
      }
      at = 0;
    } else if (this.holding !== null && leg.to.hold?.pilot === false && this.plan()[at]?.hold === undefined) {
      // The pattern has gone with its procedure, and the aircraft is in it. (One that the pilot takes away goes by `cancelHold`.)
      this.busy = true;
      this.plans.setHold('active', at, this.kept(leg).hold ?? null);
      this.busy = false;
    }
    const alerting = this.alerting;
    const maneuver = this.inside;
    this.begin({ ...leg, toIndex: at });
    this.alerting = alerting;
    if (maneuver !== null) this.goOn(maneuver);
  }

  /**
   * The plan has changed while the aircraft was in a holding pattern or a procedure turn. It goes on where the plan still has
   * what is being flown. A pattern on another course, by the other side or at another place (the pilot has moved a
   * waypoint of their own) has to be entered anew, and one that has been taken away is left: either way the aircraft
   * turns to the waypoint. A procedure turn that has gone, with its approach, leaves the waypoint that it was to come
   * back to.
   */
  private goOn(maneuver: Maneuver): void {
    const leg = this.current;
    if (leg === null || this.last === null) return;
    if (maneuver instanceof HoldFlight) {
      if (leg.to.hold !== undefined && sameRacetrack(leg.to.hold, maneuver.hold) && distanceNm(leg.to.position, maneuver.place) < SAME_SPOT_NM) {
        maneuver.change(this.asFlown(leg.to.hold));
        this.inside = maneuver;
        return;
      }
    } else if (maneuver instanceof TurnFlight && this.plan()[leg.toIndex - 1]?.procedureTurn !== undefined) {
      this.inside = maneuver;
      return;
    }
    const { moving, at } = this.last;
    this.beginDirect(leg.toIndex, moving.position, at, { trackTrue: moving.trackTrue, groundSpeedKt: this.speed, air: moving.air });
  }
}
