/**
 * Holding patterns: how one is entered, flown and left.
 *
 * A pattern hangs on its waypoint by the inbound leg. Crossing the waypoint,
 * the aircraft turns round to the holding side, flies out, turns round by the
 * same side again and comes in on the inbound course:
 *
 *             outbound end          turn ends
 *                  o<-----------------.
 *                 /                    \        right turns, inbound to the right
 *                 \                    /
 *                  '----------------->X         X the waypoint
 *              the inbound leg begins
 *
 * What is given is the inbound leg: its course, and its length as a time or a
 * distance. Everything else follows from how fast the aircraft flies and turns
 * and from the wind. The unit works it out backwards from where the inbound leg
 * has to begin: a turn inbound that ends there, carried by the wind of the
 * moment, begins at the outbound end; and from the waypoint the aircraft turns
 * until it goes straight at that place. In a crosswind the outbound leg is then
 * not beside the inbound one but aslant, which is what a pilot flies by adding
 * to the wind correction. It is worked out anew each time round.
 *
 * The entry is chosen by the course on which the aircraft comes to the
 * waypoint against the inbound course (right turns; the other way round for left):
 *
 *   direct     from 70 degrees to the left of it to 110 to the right: turn round to
 *              the holding side at once
 *   teardrop   the 70 degrees after that: out at 30 degrees from the outbound course,
 *              into the holding side, for the length of the leg; then round
 *   parallel   the 110 that are left: out along the inbound course the other way for the
 *              length of the leg, or a little longer where the wind asks for it (`parallelOutNm`);
 *              then round by the other side, through more than a half circle
 *
 * After any of them the aircraft comes in on the inbound course. It leaves the
 * pattern at the waypoint, on the inbound leg, when the exit is `AUTO`; with
 * `MANUAL` it goes round until the pilot has it do something else.
 *
 * Pure.
 */

import { advance, bearingTrue, turnAngle, wrap360 } from '../geo/course.ts';
import type { Path, TurnSide } from '../geo/path.ts';
import { otherSide, pathState, sideSign, trackPath, trackTo } from '../geo/path.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';
import type { HoldingPattern } from '../fpl/shapes.ts';
import type { Flown, InFlight, Maneuver } from './maneuver.ts';
import { isMostlyRound, isOnCourse, STRAIGHT_BANK_DEG, STRAIGHT_DEG } from './maneuver.ts';
import type { TurnProfile } from './turn.ts';
import { DEFAULT_TURN_PROFILE, lookAheadNm, placeBy, responseSeconds, turnCovers, turnRadiusNm } from './turn.ts';
import type { Air } from './wind.ts';
import { CALM, headingForTrack } from './wind.ts';

export type HoldEntry = 'direct' | 'teardrop' | 'parallel';

/** The sectors of the entries, in degrees from the inbound course, for right turns. */
const DIRECT_FROM = -70;
const DIRECT_TO = 110;
/** The way out of a teardrop entry lies this far from the outbound course, into the holding side. */
const TEARDROP_DEG = 30;

/** How a pattern is entered by an aircraft that comes to its waypoint on a course, degrees true. */
export function entryOf(arrivingTrue: number, hold: Pick<HoldingPattern, 'inboundTrue' | 'turn'>): HoldEntry {
  const from = sideSign(hold.turn) * turnAngle(hold.inboundTrue, arrivingTrue);
  // The course straight against the inbound one is where the two outer sectors meet: it is the teardrop's.
  if (from >= DIRECT_FROM && from <= DIRECT_TO) return 'direct';
  return from > DIRECT_TO || from === -180 ? 'teardrop' : 'parallel';
}

/** An inbound leg is never taken to be shorter than this, however strong the wind against it, in nautical miles. */
const SHORTEST_LEG_NM = 0.5;

/** The length of the inbound leg in nautical miles: as given, or what the aircraft covers over the ground in the time given. */
export function holdLegNm(hold: HoldingPattern, air: Air): number {
  if (hold.distanceNm !== null) return hold.distanceNm;
  const inbound = headingForTrack(hold.inboundTrue, air);
  const speed = inbound.held ? inbound.groundSpeedKt : air.tasKt / 2;
  return Math.max(SHORTEST_LEG_NM, (speed * (hold.minutes ?? 1)) / 60);
}

/** The same in minutes. Null where the aircraft does not come in against the wind. */
export function holdLegMinutes(hold: HoldingPattern, air: Air): number | null {
  if (hold.minutes !== null) return hold.minutes;
  const inbound = headingForTrack(hold.inboundTrue, air);
  return inbound.held && hold.distanceNm !== null ? (hold.distanceNm / inbound.groundSpeedKt) * 60 : null;
}

/** Where a pattern lies for an aircraft in the air of the moment. */
export interface Racetrack {
  /** The length of the inbound leg. */
  legNm: number;
  /** Where the turn away from the waypoint ends, and the outbound leg begins. */
  outboundStart: Position;
  /** Where the turn inbound begins. */
  outboundEnd: Position;
  /** Where the inbound leg begins. */
  inboundStart: Position;
  /** How long each turn takes, in seconds. */
  turnSeconds: number;
}

/** The racetrack that brings the aircraft onto the inbound course so far before the waypoint, in the wind it flies in. */
export function racetrackOf(fix: Position, hold: HoldingPattern, air: Air, profile: TurnProfile = DEFAULT_TURN_PROFILE): Racetrack {
  const side = sideSign(hold.turn);
  const legNm = holdLegNm(hold, air);
  const inboundStart = advance(fix, wrap360(hold.inboundTrue + 180), legNm);
  const inbound = headingForTrack(hold.inboundTrue, air);
  // The aircraft goes on for a moment before its turn has begun.
  const passed = advance(fix, hold.inboundTrue, (Math.max(0, inbound.groundSpeedKt) * responseSeconds(air.tasKt, profile)) / 2 / 3600);
  let outboundTrue = wrap360(hold.inboundTrue + 180);
  let track: Racetrack = { legNm, outboundStart: passed, outboundEnd: inboundStart, inboundStart, turnSeconds: 0 };
  // The way the outbound leg leads follows from its two ends, and they from it. Twice round is near enough.
  for (let tried = 0; tried < 3; tried++) {
    const outbound = headingForTrack(outboundTrue, air);
    const away = turnCovers(inbound.headingTrue, outbound.headingTrue, side, air, profile);
    const back = turnCovers(outbound.headingTrue, inbound.headingTrue, side, air, profile);
    if (away === null || back === null) return track;
    track = {
      ...track,
      outboundStart: placeBy(passed, away),
      outboundEnd: placeBy(inboundStart, { north: -back.north, east: -back.east }),
      turnSeconds: back.seconds,
    };
    if (distanceNm(track.outboundStart, track.outboundEnd) < 0.2) return track;
    const next = bearingTrue(track.outboundStart, track.outboundEnd);
    // With the wind against the aircraft outbound it can be carried past the outbound end before it has turned round.
    if (Math.abs(turnAngle(hold.inboundTrue + 180, next)) > 90) return track;
    outboundTrue = next;
  }
  return track;
}

/** After a parallel entry the aircraft comes back onto the inbound course at this angle, in degrees, and has settled on it after so many times the distance it aims ahead. */
const BACK_AT_DEG = 45;
const SETTLES_IN = 1.5;

/**
 * How far out a parallel entry is flown. The length of the leg; but the turn back brings the
 * aircraft out on the holding side, and it has to be on the inbound course again when it comes to the waypoint. In
 * still air that is so for a leg of a minute, or nearly. A wind that carries it further to that side takes longer.
 */
export function parallelOutNm(hold: HoldingPattern, legNm: number, air: Air, profile: TurnProfile = DEFAULT_TURN_PROFILE): number {
  const back = otherSide(hold.turn);
  const outbound = headingForTrack(hold.inboundTrue + 180, air);
  const inward = headingForTrack(hold.inboundTrue + sideSign(back) * BACK_AT_DEG, air);
  const round = turnCovers(outbound.headingTrue, inward.headingTrue, sideSign(back), air, profile);
  if (round === null || !outbound.held || !inward.held) return legNm;
  const course = (hold.inboundTrue * Math.PI) / 180;
  const nearer = round.north * Math.cos(course) + round.east * Math.sin(course);
  const beside = sideSign(hold.turn) * (-round.north * Math.sin(course) + round.east * Math.cos(course));
  // Back at 45 degrees it comes as much nearer to the waypoint as it was to the side, and settles on the course after that.
  return Math.max(legNm, nearer + Math.max(0, beside) + SETTLES_IN * lookAheadNm(inward.groundSpeedKt, air.tasKt, profile));
}

/** The way out of a teardrop entry is never made longer than the leg by more than this, in nautical miles. */
const MOST_LONGER_NM = 40;

/**
 * How far out a teardrop entry is flown: the length of the leg, or as much farther as it takes to be on the inbound course
 * again at the waypoint. The way out leads into the holding side, and the turn back carries the aircraft over to the other.
 * From a short way out it ends beyond the inbound course, and from a long one short of it. Either way the aircraft then comes
 * onto the course at 45 degrees, and needs room for that and to settle.
 */
export function teardropOutNm(hold: HoldingPattern, legNm: number, air: Air, profile: TurnProfile = DEFAULT_TURN_PROFILE): number {
  const side = sideSign(hold.turn);
  const outbound = headingForTrack(hold.inboundTrue + 180 - side * TEARDROP_DEG, air);
  if (!outbound.held) return legNm;
  const course = (hold.inboundTrue * Math.PI) / 180;
  /** What the turn back onto a track covers: along the inbound course, and into the holding side; and how far the aircraft aims ahead on that track. */
  const turnBack = (trackTrue: number): { along: number; aside: number; settleNm: number } | null => {
    const inward = headingForTrack(trackTrue, air);
    const round = inward.held ? turnCovers(outbound.headingTrue, inward.headingTrue, side, air, profile) : null;
    if (round === null) return null;
    return {
      along: round.north * Math.cos(course) + round.east * Math.sin(course),
      aside: side * (-round.north * Math.sin(course) + round.east * Math.cos(course)),
      settleNm: SETTLES_IN * lookAheadNm(inward.groundSpeedKt, air.tasKt, profile),
    };
  };
  const beyond = turnBack(hold.inboundTrue + side * BACK_AT_DEG);
  const short = turnBack(hold.inboundTrue - side * BACK_AT_DEG);
  if (beyond === null || short === null) return legNm;
  const [back, aside] = [Math.cos((TEARDROP_DEG * Math.PI) / 180), Math.sin((TEARDROP_DEG * Math.PI) / 180)];
  /** From so far out the aircraft is on the course in time. */
  const enough = (outNm: number): boolean => {
    const [over, under] = [-(outNm * aside + beyond.aside), outNm * aside + short.aside];
    // Between the two the turn itself ends on the course.
    const need = over > 0 ? beyond.along + over + beyond.settleNm : Math.max(0, under) + short.along + short.settleNm;
    return outNm * back >= need;
  };
  for (let outNm = legNm; outNm < legNm + MOST_LONGER_NM; outNm += 0.1) if (enough(outNm)) return outNm;
  return legNm;
}

/** The speed that a pattern is drawn for where the aircraft's own is not known, in knots. */
const DRAWN_TAS_KT = 180;

/**
 * A pattern as it is drawn on a map: in still air at the speed of the aircraft, or an ordinary one. The inbound
 * leg, the turn away from the waypoint, the outbound leg and the turn inbound.
 */
export function drawnHold(fix: Position, hold: HoldingPattern, tasKt: number | null, profile: TurnProfile = DEFAULT_TURN_PROFILE): Path[] {
  const speed = tasKt !== null && tasKt > 0 ? tasKt : DRAWN_TAS_KT;
  const legNm = holdLegNm(hold, { tasKt: speed, wind: CALM });
  const radiusNm = turnRadiusNm(speed, profile);
  const across = wrap360(hold.inboundTrue + 90 * sideSign(hold.turn));
  const inboundStart = advance(fix, wrap360(hold.inboundTrue + 180), legNm);
  const outboundStart = advance(fix, across, 2 * radiusNm);
  const outboundEnd = advance(inboundStart, across, 2 * radiusNm);
  return [
    trackPath(inboundStart, fix),
    { kind: 'arc', start: fix, end: outboundStart, center: advance(fix, across, radiusNm), radiusNm, turn: hold.turn },
    trackPath(outboundStart, outboundEnd),
    { kind: 'arc', start: outboundEnd, end: inboundStart, center: advance(inboundStart, across, radiusNm), radiusNm, turn: hold.turn },
  ];
}

/**
 * The highest true airspeed at which a pattern keeps to the airspace that is kept free for it, in knots: the
 * highest indicated speeds for holding in the United States (Aeronautical Information Manual 5-3-8: 200 knots up
 * to 6,000 feet, 230 up to 14,000, 265 above), at the aircraft's height in a standard atmosphere.
 */
export function mostHoldingTasKt(altitudeFt: number): number {
  const indicated = altitudeFt <= 6000 ? 200 : altitudeFt <= 14000 ? 230 : 265;
  // The density of the air against that at sea level, up to the tropopause and above it.
  const density = altitudeFt <= 36_089 ? Math.max(0.05, 1 - 6.8756e-6 * altitudeFt) ** 4.2559 : 0.2971 * Math.exp((36_089 - altitudeFt) / 20_806);
  return indicated / Math.sqrt(density);
}

/** Where the aircraft is in its pattern: on the way out of an entry, turning away and flying out, or turning and coming in. */
export type HoldPhase = 'entry' | 'outbound' | 'inbound';

export class HoldFlight implements Maneuver {
  readonly kind = 'hold';
  readonly entry: HoldEntry;
  private readonly fix: Position;
  private pattern: HoldingPattern;
  private at: HoldPhase;
  private track: Racetrack;
  private way: Flown;
  /** How many times the aircraft has crossed the waypoint since the pattern was begun, not counting the time it began. */
  private crossed = 0;
  /** This time in, the aircraft has come onto the inbound course. */
  private met = false;

  /** The aircraft crosses the waypoint of a pattern on a course, degrees true, and begins to fly it. */
  constructor(fix: Position, hold: HoldingPattern, arrivingTrue: number, now: InFlight, profile: TurnProfile = DEFAULT_TURN_PROFILE) {
    this.fix = fix;
    this.pattern = hold;
    this.entry = entryOf(arrivingTrue, hold);
    this.track = racetrackOf(fix, hold, now.air, profile);
    if (this.entry === 'direct') {
      this.at = 'outbound';
      this.way = this.outward();
      return;
    }
    this.at = 'entry';
    const outboundTrue = hold.inboundTrue + 180;
    const parallel = this.entry === 'parallel';
    const wayOut = parallel ? outboundTrue : outboundTrue - sideSign(hold.turn) * TEARDROP_DEG;
    const outNm = (parallel ? parallelOutNm : teardropOutNm)(hold, this.track.legNm, now.air, profile);
    this.way = { path: trackPath(fix, advance(fix, wrap360(wayOut), outNm)), joining: false, turn: null };
  }

  /** The pattern as it is flown now. */
  get hold(): HoldingPattern {
    return this.pattern;
  }

  /** Where its waypoint is. */
  get place(): Position {
    return this.fix;
  }

  get flown(): Flown {
    return this.way;
  }

  get phase(): HoldPhase {
    return this.at;
  }

  /** True once the entry is over: from the waypoint on for a direct one, from the second time over it for the others. */
  get established(): boolean {
    return this.entry === 'direct' || this.crossed > 0;
  }

  get last(): boolean {
    return this.at === 'inbound' && this.pattern.exit === 'AUTO';
  }

  get intercepted(): boolean {
    return this.at === 'inbound' && this.met;
  }

  /** The pattern as it is flown this time round: the inbound leg, the turn away from the waypoint, the outbound leg and the turn inbound. In a wind the two turns are only about half circles. */
  ways(): Path[] {
    const { inboundStart, outboundStart, outboundEnd } = this.track;
    const round = (start: Position, end: Position): Path => {
      const across = distanceNm(start, end);
      return { kind: 'arc', start, end, center: advance(start, bearingTrue(start, end), across / 2), radiusNm: across / 2, turn: this.pattern.turn };
    };
    return [trackPath(inboundStart, this.fix), round(this.fix, outboundStart), trackPath(outboundStart, outboundEnd), round(outboundEnd, inboundStart)];
  }

  /** The pilot has changed what does not change the lines that are flown: the length of the leg, from the next time round on, or the exit. */
  change(hold: HoldingPattern): void {
    this.pattern = hold;
  }

  /** From the waypoint round to the holding side, until the aircraft goes straight at the place where the turn inbound begins. */
  private outward(): Flown {
    return { path: trackPath(this.fix, this.track.outboundEnd), joining: true, turn: this.pattern.turn };
  }

  /** Round by a side onto the inbound course. */
  private inward(turn: TurnSide): void {
    this.at = 'inbound';
    this.met = false;
    this.way = { path: trackTo(this.fix, this.pattern.inboundTrue, Math.max(1, this.track.legNm)), joining: false, turn };
  }

  /** The aircraft crosses the waypoint and goes round once more. */
  private again(now: InFlight, profile: TurnProfile): void {
    this.crossed++;
    this.track = racetrackOf(this.fix, this.pattern, now.air, profile);
    this.at = 'outbound';
    this.way = this.outward();
  }

  fly(now: InFlight, profile: TurnProfile): void {
    const { inboundTrue, turn } = this.pattern;
    const state = pathState(this.way.path, now.position);
    /** What the aircraft covers before a turn it is told of has begun and ended, against one that would do so at once. */
    const response = (Math.max(0, headingForTrack(now.trackTrue, now.air).groundSpeedKt) * responseSeconds(now.air.tasKt, profile)) / 3600;

    if (this.at === 'entry') {
      if (state.alongToGoNm <= response) this.inward(this.entry === 'teardrop' ? turn : otherSide(turn));
      return;
    }
    if (this.at === 'outbound') {
      // How far the outbound end still is, along the outbound course: the aircraft may be beside the line, or never have come onto it.
      const away = distanceNm(now.position, this.track.outboundEnd);
      const toGo = away * Math.cos(((bearingTrue(now.position, this.track.outboundEnd) - inboundTrue - 180) * Math.PI) / 180);
      const goingOut = Math.abs(turnAngle(now.trackTrue, inboundTrue + 180)) < 90;
      if (goingOut && toGo <= response) {
        this.inward(turn);
        return;
      }
      const level = now.bankDeg === null || Math.abs(now.bankDeg) <= STRAIGHT_BANK_DEG;
      if (this.way.joining && goingOut && level && state.bearingTrue !== null && Math.abs(turnAngle(now.trackTrue, state.bearingTrue)) <= STRAIGHT_DEG) {
        this.way = { path: trackPath(now.position, this.track.outboundEnd), joining: false, turn: null };
      }
      return;
    }
    // Inbound. Most of the turn done, the rest of it is plain, and the inbound course is flown like any leg.
    if (this.way.turn !== null) {
      if (isMostlyRound(this.way.turn, now.trackTrue, inboundTrue)) this.way = { ...this.way, turn: null };
      return;
    }
    this.met ||= isOnCourse(state.crossTrackNm, now.trackTrue, inboundTrue);
    // At the waypoint, unless this is the last time in: what then happens is the leg's to say.
    if (state.alongToGoNm <= 0 && this.pattern.exit !== 'AUTO') this.again(now, profile);
  }

  /**
   * Seconds from a place, where the aircraft goes in a direction, until it has turned onto the inbound course by a side and is
   * at the waypoint: the turn with what the wind does to it, and from where it ends the way in. Coming out of the turn beside
   * the course costs a little more.
   */
  private secondsHome(position: Position, trackTrue: number, side: 1 | -1, air: Air, profile: TurnProfile): number {
    const { inboundTrue } = this.pattern;
    const inbound = headingForTrack(inboundTrue, air);
    const turned = turnCovers(headingForTrack(trackTrue, air).headingTrue, inbound.headingTrue, side, air, profile);
    // A little past the course reads as all the way round to it: the turn is made.
    const round = turned === null || wrap360(side * turnAngle(trackTrue, inboundTrue)) > 270 ? { north: 0, east: 0, seconds: 0 } : turned;
    const home = pathState(trackTo(this.fix, inboundTrue, Math.max(1, this.track.legNm)), placeBy(position, round));
    const nm = Math.max(0, home.alongToGoNm) + Math.abs(home.crossTrackNm ?? 0) * (Math.SQRT2 - 1);
    // An autopilot takes a moment to begin, and longer over the last of a turn than over the rest.
    const late = round.seconds > 10 ? responseSeconds(air.tasKt, profile) / 2 : 0;
    return round.seconds + late + (nm / Math.max(1, inbound.groundSpeedKt)) * 3600;
  }

  secondsToGo(now: InFlight, profile: TurnProfile): number {
    const { air } = now;
    const { inboundTrue, turn } = this.pattern;
    const { path } = this.way;
    const seconds = (nm: number, trackTrue: number): number => (Math.max(0, nm) / Math.max(1, headingForTrack(trackTrue, air).groundSpeedKt)) * 3600;
    if (this.at === 'inbound') {
      const side = this.way.turn !== null ? sideSign(this.way.turn) : turnAngle(now.trackTrue, inboundTrue) < 0 ? -1 : 1;
      return this.secondsHome(now.position, now.trackTrue, side, air, profile);
    }
    if (this.at === 'entry' || !this.way.joining) {
      const outTrue = bearingTrue(path.start, path.end);
      const round = this.at === 'entry' && this.entry === 'parallel' ? otherSide(turn) : turn;
      return seconds(pathState(path, now.position).alongToGoNm, outTrue) + this.secondsHome(path.end, outTrue, sideSign(round), air, profile);
    }
    // Turning away from the waypoint: round to the outbound leg, along it, and home.
    const outTrue = bearingTrue(this.track.outboundStart, this.track.outboundEnd);
    const side = sideSign(turn);
    const turned = turnCovers(headingForTrack(now.trackTrue, air).headingTrue, headingForTrack(outTrue, air).headingTrue, side, air, profile);
    const round = turned === null || wrap360(side * turnAngle(now.trackTrue, outTrue)) > 270 ? { north: 0, east: 0, seconds: 0 } : turned;
    const late = round.seconds > 10 ? responseSeconds(air.tasKt, profile) / 2 : 0;
    return round.seconds + late + seconds(distanceNm(placeBy(now.position, round), this.track.outboundEnd), outTrue) + this.secondsHome(this.track.outboundEnd, outTrue, side, air, profile);
  }
}
