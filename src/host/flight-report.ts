/**
 * What a recorded flight shows: the measuring side of the tuning in a
 * simulator.
 *
 * The bench flight gives a recording.
 * This reads it and answers what is asked of it:
 *
 *   - were the three acceptance numbers of the steering met: how far off a
 *     straight leg the aircraft was, how far it swung out beyond a new leg,
 *     and whether a hand on the heading bug ended the steering;
 *   - did the aircraft take the heading bug, how soon did the simulator show
 *     it, in what steps, and why did the unit let go of it;
 *   - how does the aircraft's autopilot turn: the figures the unit reckons
 *     with, worked out from every turn as the unit works them out in flight
 *     (src/core/guidance/turn-fit.ts);
 *   - is the simulator's wind the wind that moves the aircraft.
 *
 * Everything is measured again from what the simulator said of the aircraft,
 * where that can be done. What the unit thought at the time is used only for
 * what nothing else says: which leg it flew, and whether it was steering.
 *
 * The file is read as untrusted input, a line at a time. This module does no
 * reading of files itself and prints nothing: tools/flight-report.mjs does,
 * with the words of flight-report-text.ts.
 */

import { turnAngle } from '../core/geo/course.ts';
import { distanceNm } from '../core/geo/position.ts';
import { bugStandsOn } from '../core/guidance/coupling.ts';
import { legState } from '../core/guidance/tracker.ts';
import type { TurnProfile } from '../core/guidance/turn.ts';
import { DEFAULT_TURN_PROFILE, FLY_BY_LIMIT_DEG, leadDistanceNm, turnBankDeg } from '../core/guidance/turn.ts';
import type { TurnFit } from '../core/guidance/turn-fit.ts';
import { fitTurn, isTelling, profileOfBank, profileOfTurn, TurnWatch } from '../core/guidance/turn-fit.ts';
import { windVelocity } from '../core/guidance/wind.ts';
import type { AircraftProfile, ProfileSimulator, ProfileTurns } from '../core/sim/profile.ts';
import { BUILT_IN_PROFILES, PROFILE_FORMAT, PROFILE_VERSION, stockProfile } from '../core/sim/profile.ts';
import type { RecordedEvent, RecordingHeader } from '../core/sim/recording.ts';
import { MAX_LINE_LENGTH, RecordingError, RecordingLines } from '../core/sim/recording.ts';
import type { AircraftIdentity, OwnshipSample } from '../core/sim/types.ts';
import type { CurvedWay, RecordedLeg, RecordedProfile, UnitEvent } from '../core/sim/unit-lines.ts';
import { isStraight, readUnitLine } from '../core/sim/unit-lines.ts';

/** The acceptance numbers of plan section 10.8, in nautical miles. */
export const STRAIGHT_LIMIT_NM = 0.1;
export const BEYOND_LIMIT_NM = 0.2;
/**
 * The second is asked of an aircraft at about 250 knots, in a turn worth the name. A much faster one is shown and not
 * judged. A slower or a smaller one can miss the limit, but does not show that it is met.
 */
export const JUDGED_UP_TO_KT = 290;
export const JUDGED_FROM_KT = 200;
export const JUDGED_FROM_DEG = 40;

const RAD = Math.PI / 180;

/** The aircraft is on a leg once it is within a tenth of a mile of it, flies along it within the first figure, and has no more bank than the second. */
const ALONG_DEG = 5;
const ON_LEG_BANK_DEG = 5;
/**
 * It may only be passing by then, on a swing out of the turn. The swing has turned round, or there was none, once the
 * aircraft drifts across the leg by no more than this in a minute, in nautical miles. For so many seconds after that it may
 * still be on its way back: a swing is the turn's, and held against the second limit. What comes later is held against the
 * first. So nothing is held against both, and nothing against neither.
 */
const STEADY_DRIFT_NM = 0.1;
const SWING_SECONDS = 60;
/** On its leg an aircraft still comes nearer for a while. After this long what is left counts as its distance from the leg. */
const SETTLED_SECONDS = 30;
/** An aircraft that flies along the leg, and has come nearer to it by no more than the second figure in so many seconds, comes no nearer: it stands beside it. */
const BESIDE_SECONDS = 60;
const BESIDE_NM = 0.02;
/** What is shorter than this between two interruptions is no leg flown, in seconds. */
const LEAST_STRETCH_SECONDS = 5;
/** A straight leg shows that the first number is met once the aircraft was on it for this long, and once this much of it counts, in seconds. One flown for less can still miss it. */
const LEAST_STRAIGHT_SECONDS = 60;
const LEAST_COUNTED_SECONDS = 30;
/** A change of course of less than this is no turn to judge, in degrees. */
const LEAST_CORNER_DEG = 20;
/** A command that has not been shown within this long was not shown, in milliseconds. */
const SHOWN_WITHIN_MS = 3000;
/**
 * The speed of the simulator's time: outside of this the flight is not at the usual speed. It is looked at over the last so
 * many seconds, so that a simulator which stands still for a moment while it loads something does not count, and over no
 * fewer than the last figure.
 */
const USUAL_SPEED: readonly [number, number] = [0.85, 1.15];
const SPEED_SECONDS = 20;
const LEAST_SPEED_SECONDS = 10;
/** Two places nearer to each other than this, in nautical miles, are one, and a leg between them is none. */
const NO_LENGTH_NM = 0.01;

/** `not-flown`: the recording has nothing that says so. */
export type Verdict = 'met' | 'missed' | 'not-flown';

/**
 * Why a leg or a turn is shown and not held against its limit: nothing better could be expected of it, or it was not the
 * unit's. The unit did not steer into it. The pilot made the leg change, and so chose the place. The simulator's time ran
 * faster or slower than usual. The new leg is a course that does not begin at the waypoint, and the aircraft has to fly
 * over to it. It was faster than the limit is meant for. The turn was one that begins at the waypoint, or a leg had no room
 * for it at that speed. The aircraft was not on the leg before the turn. Something ended it before the aircraft was on the
 * new leg.
 */
export type NotJudged = 'not-steered' | 'by-hand' | 'other-time' | 'beside' | 'fast' | 'turns-back' | 'short-leg' | 'off-leg' | 'cut-short';

export interface Acceptance {
  straight: { verdict: Verdict; worstNm: number | null; legs: number; minutes: number };
  corners: { verdict: Verdict; worstNm: number | null; turns: number; slowestKt: number | null; fastestKt: number | null; largestDeg: number | null };
  hand: { verdict: Verdict; times: number; longestSeconds: number | null };
}

export interface BugTestSeen {
  /** Milliseconds from the start of the recording. */
  t: number;
  verdict: 'taken' | 'not-taken' | 'not-shown';
  tookMs: number | null;
  /** The profile it was tried by. */
  profile: string | null;
}

export interface LetGo {
  t: number;
  why: 'bug-moved' | 'bug-not-taken';
  /** How long the bug had been shown somewhere else when the unit let go, in seconds. Null if it was not shown at all. */
  afterSeconds: number | null;
}

export interface BugReport {
  tests: BugTestSeen[];
  letGo: LetGo[];
  commands: number;
  /** How soon the simulator showed a command, in milliseconds: the middle one, and the longest of nine in ten. Counted are the commands that stood alone. Null without any. */
  shownAfterMs: { median: number; most: number; count: number } | null;
  /** Commands that were never shown, though no other command followed for three seconds. */
  neverShown: number;
  /** What the aircraft keeps of a heading in tenths. Null while the recording does not say. */
  keeps: 'tenths' | 'whole-degrees' | null;
}

export interface TurnSeen {
  t: number;
  /** Who turned the bug. */
  by: 'unit' | 'pilot';
  fit: TurnFit;
  /** False for a turn in air too rough, or flown by something else than the autopilot. */
  telling: boolean;
  /** The bank limit that the simulator gave for its own autopilot at the time. */
  saidBankDeg: number | null;
  /** The speed of the simulator's time in the turn, by how the aircraft moved. Null for a turn too short to say. */
  simSpeed: number | null;
}

export interface LegFlown {
  t: number;
  /** The waypoint it came from. Null for a leg flown direct, and for a course to the waypoint that the pilot had typed: `typed` says which. */
  from: string | null;
  to: string;
  typed: boolean;
  /** How far to the right of the leg the aircraft was when the unit began to steer along it, and how long it took to be on it. */
  beganNm: number;
  onLegAfterSeconds: number | null;
  /**
   * From then on: how long, for how much of that the distances count, the farthest and the usual distance from the leg, and
   * how the bug was moved. The distances count from where the aircraft no longer came nearer to the leg, and had come back
   * from its swing out of the turn: neither is how it holds a leg. Null for a stretch that ended before that. An aircraft
   * that was never on the leg, and flew along beside it without coming any nearer, is counted from where it did that:
   * `onLegAfterSeconds` is null then, and these are not.
   */
  straightSeconds: number;
  countedSeconds: number;
  worstNm: number | null;
  usualNm: number | null;
  commandsPerMinute: number | null;
  reversalsPerMinute: number | null;
  notJudged: NotJudged | null;
}

export interface CornerFlown {
  t: number;
  at: string;
  /** The change of course in degrees, to the right if positive. */
  turnDeg: number;
  groundSpeedKt: number;
  tasKt: number | null;
  /** How far before the waypoint the leg changed, and how long before that the unit gave its alert. */
  leadNm: number;
  alertSeconds: number | null;
  /** Null for a turn that is held against the limit. (One of 'cut-short' may have been on the leg already, and still have been going out beyond it.) */
  notJudged: NotJudged | null;
  /** How far the aircraft swung out beyond the new leg. Null too where that leg is a course that begins beside the waypoint. */
  beyondNm: number | null;
  onLegAfterSeconds: number | null;
  /** The bank that the unit reckoned the turn with, and the most that the aircraft used in it. A turn comes out wide where the first is the greater. */
  reckonedBankDeg: number | null;
  usedBankDeg: number | null;
  /** From how far before the bug the bank comes off, in degrees: as was reckoned, and as the aircraft did it. */
  reckonedLevelDeg: number | null;
  usedLevelDeg: number | null;
  /** By how much too late the turn began, by how the aircraft turned in it, in nautical miles. Null where that is not known. */
  lateNm: number | null;
}

export interface WindReport {
  /** Seconds of level flight that were looked at. */
  seconds: number;
  /** The wind the simulator reported, on average, in knots. */
  windKt: number;
  /** By how much it fails to explain the aircraft's motion over the ground, in knots. A wind from the wrong side is off by twice its strength. */
  offKt: number;
}

export interface AircraftReport {
  title: string | null;
  type: string | null;
  /** The simulator it was flown in: what its profiles are for, or what the recording's header says. Null for the built-in aircraft. */
  simulator: ProfileSimulator | null;
  t: number;
  minutes: number;
  /** The aircraft profiles that were in use, each once, in the order they were last taken up: the last one is the one in use at the end. */
  profiles: RecordedProfile[];
  acceptance: Acceptance;
  bug: BugReport;
  turns: TurnSeen[];
  /** False for an aircraft that never said whether its autopilot flew it in heading mode. The turns are then those that the unit steered. */
  modeSaid: boolean;
  /** The autopilot's figures from all of its turns, or null with none that says anything. */
  autopilot: { profile: TurnProfile; turns: number; tasKt: number } | null;
  /** Whether the figures of the aircraft profile that it flew with are its own. Null where it had none with figures, or made no turn that says anything. */
  profileFits: boolean | null;
  /** The simulator's own figure for the bank limit against what the aircraft did. Null where it gave none, or where no turn came to a limit of bank. */
  saidLimit: { saidDeg: number; usedDeg: number; turns: number; right: boolean } | null;
  legs: LegFlown[];
  corners: CornerFlown[];
  /** How many arcs, holding patterns and procedure turns were flown. The three numbers are for straight legs and the turns between them, and none of these is measured. */
  curved: Record<CurvedWay, number>;
  wind: WindReport | null;
}

export interface FlightReport {
  label: string;
  kind: RecordingHeader['kind'];
  started: string;
  app: string;
  simulator: string | null;
  minutes: number;
  /** Lines of the file that did not hold up. */
  damagedLines: number;
  samplesPerSecond: number | null;
  longestGapMs: number | null;
  timesLost: number;
  pausedSeconds: number;
  /** False for a recording made before the leg was written into it (UNS-XLS of 27 December 2026 and earlier): legs and turns between them are missing then. */
  hasLegs: boolean;
  aircraft: AircraftReport[];
}

/** The other aircraft of a recording say nothing of how this one was flown: they are passed over. */
type FlightEvent = Exclude<RecordedEvent, { type: 'traffic' }> | UnitEvent;

// ------------------------------------------------------------------- reading

/** More than this is no flight: two and a half days with everything that a recording holds, and all of it is held at once. */
const MOST_EVENTS = 5_000_000;
/** What the unit did is written within moments of what the simulator said. A line of the unit's farther ahead than this, or behind, is damaged. */
const WITH_THE_SIMULATOR_MS = 60_000;

/** Reads a recording for a report: every line of the file in turn, and then what it shows. */
export class FlightReportReader {
  private readonly lines = new RecordingLines();
  private readonly events: FlightEvent[] = [];
  private readonly most: number;
  /** When the simulator was last heard, and how many of the unit's lines do not go with that. */
  private heardAt = 0;
  private damaged = 0;

  constructor(most: number = MOST_EVENTS) {
    this.most = most;
  }

  /** The next line of the file. Throws RecordingError if the file is no recording, or has no end. */
  take(line: string): void {
    const heard = this.lines.take(line);
    // A line that is too long for the format has been counted as damaged already, whatever it says.
    const event = heard ?? (this.lines.header === null || line.length > MAX_LINE_LENGTH ? null : readUnitLine(line));
    if (event === null || event.type === 'traffic') return;
    if (this.events.length >= this.most) throw new RecordingError('this recording is too long for a report');
    if (heard !== null) {
      this.heardAt = heard.t;
    } else if (event.t < this.heardAt || event.t > this.heardAt + WITH_THE_SIMULATOR_MS) {
      this.damaged += 1;
      return;
    }
    this.events.push(event);
  }

  report(): FlightReport {
    return reportOf(this.lines.end(), this.events, this.lines.skipped + this.damaged);
  }
}

// ------------------------------------------------------------- small helpers

function median(values: readonly number[]): number {
  return share(values, 0.5);
}

/** The value that this share of the values does not exceed. */
function share(values: readonly number[], part: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(part * sorted.length) - 1))] ?? 0;
}

/** The largest of any number of values, or null of none. (There can be more of them than a function takes at once.) */
function largest(values: readonly number[]): number | null {
  return values.reduce<number | null>((most, value) => (most === null || value > most ? value : most), null);
}

function isWhole(degrees: number): boolean {
  return Math.abs(degrees - Math.round(degrees)) < 0.02;
}

// ------------------------------------------------------------ the aircraft's

/** A moment of flight, with what was known then: the leg, whether the unit steered, and what the autopilot did. */
interface Moment {
  t: number;
  /** Seconds of flight since the recording began: pauses do not count. */
  at: number;
  /** How far the aircraft has gone since then by where it was, and by its ground speed, in nautical miles. */
  wentNm: number;
  dueNm: number;
  sample: OwnshipSample;
  leg: RecordedLeg | null;
  steered: boolean;
  /** Whether the aircraft's own autopilot flew it in heading mode. Null where the aircraft does not say. */
  headingMode: boolean | null;
  bugMag: number | null;
  saidBankDeg: number | null;
  offsetDeg: number;
  /** The figures that the unit reckoned the aircraft's turns with. */
  reckoned: TurnProfile | null;
  /** Something came between this moment and the one before: the link was lost, or the aircraft was put elsewhere. */
  broken: boolean;
  /** The simulator's time ran at the usual speed, by how the aircraft moved in the seconds before. */
  usual: boolean;
}

/** One aircraft's part of the flight. */
interface Part {
  aircraft: AircraftIdentity;
  events: FlightEvent[];
  moments: Moment[];
}

/** An aircraft that is farther from where it was than this, in nautical miles, and than four times what its speed explains, was put there. */
const JUMP_NM = 0.5;
const JUMP_FACTOR = 4;

/** The flight in parts, one for each aircraft that was flown. */
function partsOf(events: readonly FlightEvent[]): Part[] {
  const parts: Part[] = [];
  let part: Part = { aircraft: { title: null, type: null }, events: [], moments: [] };
  parts.push(part);
  let leg: RecordedLeg | null = null;
  let steered = false;
  let headingMode: boolean | null = null;
  let shownMag: number | null = null;
  let saidBankDeg: number | null = null;
  let askedMag: number | null = null;
  let offsetDeg = 0;
  let reckoned: TurnProfile | null = null;
  let broken = true;
  let at = 0;
  let wentNm = 0;
  let dueNm = 0;
  let before: Moment | null = null;
  let lastT: number | null = null;
  let profile: FlightEvent | null = null;
  /** The first moment, in the part, of the seconds that the speed of time is looked at over; and the first of which it is not known yet. */
  let window = 0;
  let unknown = 0;
  for (const event of events) {
    if (event.type === 'slow') {
      const { title, type } = event.state.aircraft;
      const known = part.aircraft.title !== null || part.aircraft.type !== null;
      const said = title !== null || type !== null;
      if (said && known && (title !== part.aircraft.title || type !== part.aircraft.type)) {
        part = { aircraft: { title, type }, events: [], moments: [] };
        // The profile stays in use for the next aircraft until another is chosen, and nothing says so again.
        if (profile !== null) part.events.push(profile);
        parts.push(part);
        broken = true;
      } else if (said) {
        part.aircraft = { title, type };
      }
      const { autopilot } = event.state;
      headingMode = autopilot.engaged === false || autopilot.headingMode === false ? false : autopilot.engaged === null || autopilot.headingMode === null ? null : true;
      shownMag = autopilot.headingBugMag;
      saidBankDeg = autopilot.bankLimitDeg;
    } else if (event.type === 'steering') {
      steered = event.steering.state === 'active';
      if (!steered) askedMag = null;
      offsetDeg = event.steering.trimDeg ?? 0;
      reckoned = event.steering.turns;
    } else if (event.type === 'bug') {
      askedMag = event.headingMag;
    } else if (event.type === 'leg') {
      // An arc, a pattern or a procedure turn is no straight leg to be held against: its two places say nothing of the way between them.
      leg = event.leg === null || !isStraight(event.leg.way) || distanceNm(event.leg.start, event.leg.end) < NO_LENGTH_NM ? null : event.leg;
    } else if (event.type === 'profile') {
      profile = event;
    } else if (event.type === 'status') {
      if (event.status.state !== 'live') broken = true;
    } else {
      const { sample } = event;
      const seconds = lastT === null ? 0 : (event.t - lastT) / 1000;
      lastT = event.t;
      if (sample.paused) continue;
      if (before !== null && !broken) {
        const went = distanceNm({ lat: before.sample.lat, lon: before.sample.lon }, { lat: sample.lat, lon: sample.lon });
        const due = (((sample.groundSpeedKt + before.sample.groundSpeedKt) / 2) * seconds) / 3600;
        if (went > JUMP_NM + due * JUMP_FACTOR) {
          broken = true;
        } else {
          wentNm += went;
          dueNm += due;
        }
      }
      at += seconds;
      before = { t: event.t, at, wentNm, dueNm, sample, leg, steered, headingMode, bugMag: (steered ? askedMag : null) ?? shownMag, saidBankDeg, offsetDeg, reckoned, broken, usual: true };
      const { moments } = part;
      if (broken) window = unknown = moments.length;
      moments.push(before);
      broken = false;
      while (at - (moments[window]?.at ?? at) > SPEED_SECONDS) window += 1;
      const start = moments[window] ?? before;
      if (at - start.at < LEAST_SPEED_SECONDS) continue;
      // The first seconds after a break are as the first look finds them.
      before.usual = atUsualSpeed(simSpeed(start, before));
      for (; unknown < moments.length - 1; unknown++) {
        const early = moments[unknown];
        if (early !== undefined) early.usual = before.usual;
      }
      unknown = moments.length;
      continue;
    }
    part.events.push(event);
  }
  return parts.filter(({ moments }) => moments.length > 0);
}

/**
 * The speed of the simulator's time between two moments: how far the aircraft went, by how far it would have gone at the
 * ground speed it showed. The simulator's clock is not asked: with the time of day stopped it stands still while the
 * aircraft flies. Null where the aircraft has hardly moved.
 */
function simSpeed(first: Moment, last: Moment): number | null {
  const due = last.dueNm - first.dueNm;
  return due < 0.1 ? null : (last.wentNm - first.wentNm) / due;
}

function atUsualSpeed(speed: number | null): boolean {
  return speed === null || (speed >= USUAL_SPEED[0] && speed <= USUAL_SPEED[1]);
}

// ----------------------------------------------------------------- the turns

function turnsOf(moments: readonly Moment[]): TurnSeen[] {
  const watch = new TurnWatch();
  const turns: TurnSeen[] = [];
  let began: Moment | null = null;
  for (const moment of moments) {
    const { sample, bugMag } = moment;
    // As the unit does it in flight: of an aircraft that does not say what its autopilot does, the turns while the unit steered it.
    const autopilot = moment.headingMode ?? moment.steered;
    if (moment.broken || !autopilot || bugMag === null || sample.bankDeg === null || sample.tasKt === null || sample.tasKt < 30) {
      watch.reset();
      began = null;
      continue;
    }
    const whole = watch.take({ at: moment.at, headingMag: sample.headingMag, bankDeg: sample.bankDeg, tasKt: sample.tasKt, bugMag }, moment.offsetDeg);
    if (whole === null) {
      if (!watch.turning) began = null;
      else began ??= moment;
      continue;
    }
    const start = began ?? moment;
    began = null;
    const fit = fitTurn(whole, { bankDeg: turnBankDeg(whole[0]?.tasKt ?? 0), rollRateDegPerSec: DEFAULT_TURN_PROFILE.rollRateDegPerSec, bankPerDegree: DEFAULT_TURN_PROFILE.bankPerDegree, offsetDeg: moment.offsetDeg });
    if (fit === null) continue;
    const speed = simSpeed(start, moment);
    turns.push({ t: start.t, by: start.steered ? 'unit' : 'pilot', fit, telling: isTelling(fit) && atUsualSpeed(speed), saidBankDeg: moment.saidBankDeg, simSpeed: speed });
  }
  return turns;
}

/** Figures are alike if a right-angle turn at the speed they were seen at begins within this far of the same place by both, in nautical miles. */
export const ALIKE_NM = 0.1;

/** How far before a waypoint a right-angle turn has to begin with these figures, in still air. */
export function rightAngleLeadNm(tasKt: number, profile: TurnProfile): number {
  return leadDistanceNm(tasKt, 90, 1000, profile);
}

function alike({ profile, tasKt }: { profile: TurnProfile; tasKt: number }, other: TurnProfile): boolean {
  return Math.abs(rightAngleLeadNm(tasKt, profile) - rightAngleLeadNm(tasKt, other)) <= ALIKE_NM;
}

/** The two are the same if they are this near to each other, in degrees. */
const SAME_BANK_DEG = 1.5;

/**
 * Was the simulator's own figure for the bank limit the one the aircraft turned with? If it is in every aircraft that is
 * tried, the unit can know the limit before the first turn. A turn that was held back by the rate of turn, as at low
 * speed, came to no limit of bank and says nothing of it.
 */
function saidLimitOf(turns: readonly TurnSeen[]): AircraftReport['saidLimit'] {
  const seen = turns.flatMap(({ fit, telling, saidBankDeg }) => {
    if (!telling || !fit.limitSeen || saidBankDeg === null) return [];
    const byRate = turnBankDeg(fit.tasKt, { ...DEFAULT_TURN_PROFILE, bankLimitDeg: 90 });
    return fit.bankDeg < saidBankDeg - SAME_BANK_DEG && Math.abs(fit.bankDeg - byRate) <= SAME_BANK_DEG ? [] : [{ saidBankDeg, usedDeg: fit.bankDeg }];
  });
  const last = seen.at(-1);
  if (last === undefined) return null;
  return { saidDeg: last.saidBankDeg, usedDeg: median(seen.map(({ usedDeg }) => usedDeg)), turns: seen.length, right: seen.every(({ saidBankDeg, usedDeg }) => Math.abs(saidBankDeg - usedDeg) <= SAME_BANK_DEG) };
}

/** The autopilot's figures from all of its turns: each limit from the turns that reached it, the rest from the middle one of the turns that show it. */
function autopilotOf(turns: readonly TurnSeen[]): AircraftReport['autopilot'] {
  const telling = turns.filter((turn) => turn.telling).map(({ fit }) => fit);
  const last = telling.at(-1);
  if (last === undefined) return null;
  let profile = DEFAULT_TURN_PROFILE;
  for (const fit of telling) if (fit.limitSeen) profile = profileOfBank(profile, fit.bankDeg, fit.tasKt);
  const gains = telling.filter((fit) => fit.gainSeen).map((fit) => fit.bankPerDegree);
  const typical: TurnFit = {
    ...last,
    limitSeen: false,
    steepestDeg: 0,
    rollRateDegPerSec: median(telling.map((fit) => fit.rollRateDegPerSec)),
    bankPerDegree: gains.length > 0 ? median(gains) : DEFAULT_TURN_PROFILE.bankPerDegree,
  };
  return { profile: profileOfTurn(profile, typical), turns: telling.length, tasKt: median(telling.map((fit) => fit.tasKt)) };
}

// ------------------------------------------------------------------ the legs

function sameLeg(a: RecordedLeg | null, b: RecordedLeg | null): boolean {
  if (a === null || b === null) return a === b;
  return a.to === b.to && a.start.lat === b.start.lat && a.start.lon === b.start.lon && a.end.lat === b.end.lat && a.end.lon === b.end.lon && a.joining === b.joining;
}

/** Moments one after the other on one leg, with nothing in between: a stretch of the flight. */
interface Stretch {
  leg: RecordedLeg;
  moments: Moment[];
  /** The leg before it, if the flight came straight from it. */
  before: Stretch | null;
  /** The flight went on along the leg, and only the simulator's time went on at another speed. */
  cutByTime: boolean;
}

/** True while the unit has the aircraft follow the leg: it steers, and the autopilot does as the bug says as far as anyone knows. */
function follows(moment: Moment): boolean {
  return moment.steered && moment.headingMode !== false && moment.leg !== null && !moment.leg.joining;
}

function stretchesOf(moments: readonly Moment[]): Stretch[] {
  const stretches: Stretch[] = [];
  let now: Stretch | null = null;
  let last: Moment | null = null;
  for (const moment of moments) {
    const { leg } = moment;
    if (leg === null) {
      now = null;
      last = null;
      continue;
    }
    const same: boolean = now !== null && last !== null && !moment.broken && sameLeg(now.leg, leg) && follows(moment) === follows(last);
    if (!same || moment.usual !== last?.usual) {
      const straightOn: boolean = now !== null && !moment.broken && leg.from !== null && leg.from === now.leg.to && !sameLeg(now.leg, leg);
      if (same && now !== null) now.cutByTime = true;
      now = { leg, moments: [], before: straightOn ? now : null, cutByTime: false };
      stretches.push(now);
    }
    now?.moments.push(moment);
    last = moment;
  }
  return stretches;
}

/** Where a moment is against its leg: nautical miles to the right, and how far its track is from the leg's direction. */
function against(leg: RecordedLeg, { sample }: Moment): { offNm: number; trackDeg: number } {
  const state = legState(leg.start, leg.end, { lat: sample.lat, lon: sample.lon });
  return { offNm: state.crossTrackNm ?? 0, trackDeg: state.courseTrue === null ? 0 : turnAngle(state.courseTrue, sample.trackTrue) };
}

/** The change of course with which the flight came onto a leg from the one before it, in degrees, to the right if positive. Null where there was no turn to look at. */
function turnOnto({ before, leg }: Stretch): number | null {
  if (before === null) return null;
  const arriving = legState(before.leg.start, before.leg.end, before.leg.end).courseTrue;
  const leaving = legState(leg.start, leg.end, leg.start).courseTrue;
  if (arriving === null || leaving === null) return null;
  const turnDeg = turnAngle(arriving, leaving);
  return Math.abs(turnDeg) < LEAST_CORNER_DEG ? null : turnDeg;
}

/** The place in a stretch where the aircraft was on the leg: near it, along it, and with its wings about level. */
function onLegAt({ leg, moments }: Stretch): number {
  return moments.findIndex((moment) => {
    const { offNm, trackDeg } = against(leg, moment);
    return Math.abs(offNm) <= STRAIGHT_LIMIT_NM && Math.abs(trackDeg) <= ALONG_DEG && Math.abs(moment.sample.bankDeg ?? 0) <= ON_LEG_BANK_DEG;
  });
}

/** When a swing out of the turn onto the leg is over at the latest, on the clock of the flight, for an aircraft that was on the leg from there on. Null if it had not turned round by the end of the stretch. */
function swingEnds({ leg, moments }: Stretch, from: number): number | null {
  for (let i = from; i < moments.length; i++) {
    const moment = moments[i];
    if (moment !== undefined && Math.abs((moment.sample.groundSpeedKt / 60) * Math.sin(against(leg, moment).trackDeg * RAD)) <= STEADY_DRIFT_NM) return moment.at + SWING_SECONDS;
  }
  return null;
}

/** The place in a stretch from where the aircraft flew along the leg and came no nearer to it. */
function besideLegAt({ leg, moments }: Stretch): number {
  let then = 0;
  for (let i = 0; i < moments.length; i++) {
    const next = moments[i];
    for (;;) {
      const now = moments[then];
      if (now === undefined || next === undefined || next.at - now.at < BESIDE_SECONDS) break;
      const [a, b] = [against(leg, now), against(leg, next)];
      if (Math.abs(a.trackDeg) <= ALONG_DEG && Math.abs(b.trackDeg) <= ALONG_DEG && Math.abs(b.offNm) >= Math.abs(a.offNm) - BESIDE_NM) return then;
      then += 1;
    }
  }
  return -1;
}

/**
 * Of an aircraft that was on its leg from there on, the moments in which it holds it: the swing out of the turn is over, and
 * it is no longer coming nearer (a second lies between the two that are compared), or half a minute has gone by. None for a
 * stretch that ended before that. An aircraft that came onto its leg without a turn, as when the unit is told to steer, may
 * swing as far as one out of a turn may; how far that one went is held against the turn.
 */
function settled(stretch: Stretch, from: number): readonly Moment[] {
  const { leg, moments } = stretch;
  const off = (moment: Moment): number => Math.abs(against(leg, moment).offNm);
  const until = swingEnds(stretch, from) ?? Number.POSITIVE_INFINITY;
  const widestNm = turnOnto(stretch) === null ? BEYOND_LIMIT_NM : Number.POSITIVE_INFINITY;
  let start = from;
  for (let i = from; (moments[i]?.at ?? Number.POSITIVE_INFINITY) <= until; i++) {
    const moment = moments[i];
    if (moment === undefined) break;
    if (off(moment) > widestNm) return moments.slice(from);
    if (off(moment) > STRAIGHT_LIMIT_NM) start = i + 1;
  }
  const began = moments[start]?.at ?? 0;
  let then = start;
  for (let i = start; i < moments.length; i++) {
    const [now, next] = [moments[then], moments[i]];
    if (now === undefined || next === undefined || next.at - now.at < 1) continue;
    if (now.at - began >= SETTLED_SECONDS || off(next) >= off(now)) return moments.slice(then);
    then += 1;
    i = then;
  }
  return [];
}

function legsOf(stretches: readonly Stretch[], events: readonly FlightEvent[]): LegFlown[] {
  const commands = events.filter((event) => event.type === 'bug');
  /** The first command after a moment. The legs come in the order they were flown, so it is only ever looked for further on. */
  let nextCommand = 0;
  const legs: LegFlown[] = [];
  for (const stretch of stretches) {
    const [first] = stretch.moments;
    const last = stretch.moments.at(-1);
    if (first === undefined || last === undefined || !follows(first) || last.at - first.at < LEAST_STRETCH_SECONDS) continue;
    const on = onLegAt(stretch);
    // Never on the leg is not the same as not flown: it may have stood beside it all the while.
    const index = on < 0 ? besideLegAt(stretch) : on;
    const reached = index < 0 ? undefined : stretch.moments[index];
    const held = index < 0 ? [] : on < 0 ? stretch.moments.slice(index) : settled(stretch, index);
    const straight = held.map((moment) => Math.abs(against(stretch.leg, moment).offNm));
    const seconds = reached === undefined ? 0 : last.at - reached.at;
    const given: number[] = [];
    if (reached !== undefined) {
      while ((commands[nextCommand]?.t ?? Number.POSITIVE_INFINITY) <= reached.t) nextCommand += 1;
      for (; (commands[nextCommand]?.t ?? Number.POSITIVE_INFINITY) <= last.t; nextCommand++) given.push(commands[nextCommand]?.headingMag ?? 0);
    }
    let reversals = 0;
    let way = 0;
    given.forEach((headingMag, i) => {
      const step = i === 0 ? 0 : turnAngle(given[i - 1] ?? headingMag, headingMag);
      if (Math.abs(step) < 0.05) return;
      if (way !== 0 && Math.sign(step) !== way) reversals += 1;
      way = Math.sign(step);
    });
    legs.push({
      t: first.t,
      from: stretch.leg.from,
      to: stretch.leg.to,
      typed: stretch.leg.from === null && stretch.leg.way === 'course',
      beganNm: against(stretch.leg, first).offNm,
      onLegAfterSeconds: on < 0 || reached === undefined ? null : reached.at - first.at,
      straightSeconds: seconds,
      countedSeconds: last.at - (held[0]?.at ?? last.at),
      worstNm: largest(straight),
      usualNm: straight.length === 0 ? null : median(straight),
      commandsPerMinute: seconds < 30 ? null : (given.length / seconds) * 60,
      reversalsPerMinute: seconds < 30 ? null : (reversals / seconds) * 60,
      notJudged: first.usual ? null : 'other-time',
    });
  }
  return legs;
}

/** The turn that the aircraft flew at a leg change: the one that began within these seconds of it, before or after. */
const SAME_TURN_SECONDS: readonly [number, number] = [-10, 20];

function cornersOf(stretches: readonly Stretch[], turns: readonly TurnSeen[]): CornerFlown[] {
  const corners: CornerFlown[] = [];
  for (const stretch of stretches) {
    const { before, leg } = stretch;
    const [first] = stretch.moments;
    const arrived = before?.moments.at(-1);
    const turnDeg = turnOnto(stretch);
    if (before === null || first === undefined || arrived === undefined || turnDeg === null) continue;
    const alert = before.moments.find((moment) => moment.leg?.alert === true);
    const steered = follows(arrived) && follows(first);
    const flown = turns.find(({ t, telling }) => telling && (t - first.t) / 1000 >= SAME_TURN_SECONDS[0] && (t - first.t) / 1000 <= SAME_TURN_SECONDS[1]);
    const { reckoned } = arrived;
    const { tasKt } = first.sample;
    const own = reckoned === null || flown === undefined ? null : profileOfTurn(reckoned, flown.fit);
    const corner: CornerFlown = {
      t: first.t,
      at: before.leg.to,
      turnDeg,
      groundSpeedKt: first.sample.groundSpeedKt,
      tasKt,
      leadNm: distanceNm({ lat: first.sample.lat, lon: first.sample.lon }, before.leg.end),
      alertSeconds: alert === undefined ? null : first.at - alert.at,
      notJudged: 'not-steered',
      beyondNm: null,
      onLegAfterSeconds: null,
      reckonedBankDeg: reckoned === null || tasKt === null ? null : turnBankDeg(tasKt, reckoned),
      usedBankDeg: flown === undefined ? null : flown.fit.limitSeen ? flown.fit.bankDeg : flown.fit.steepestDeg,
      reckonedLevelDeg: reckoned === null || tasKt === null || reckoned.bankPerDegree <= 0 ? null : turnBankDeg(tasKt, reckoned) / reckoned.bankPerDegree,
      usedLevelDeg: own === null || tasKt === null || own.bankPerDegree <= 0 ? null : turnBankDeg(tasKt, own) / own.bankPerDegree,
      lateNm: reckoned === null || own === null || tasKt === null ? null : leadDistanceNm(tasKt, Math.abs(turnDeg), 1000, own) - leadDistanceNm(tasKt, Math.abs(turnDeg), 1000, reckoned),
    };
    if (steered) {
      const index = onLegAt(stretch);
      const reached = index < 0 ? undefined : stretch.moments[index];
      // A right turn begins to the right of the new leg and swings out to its left.
      const side = turnDeg < 0 ? -1 : 1;
      const swung = index < 0 ? null : swingEnds(stretch, index);
      const until = swung ?? Number.POSITIVE_INFINITY;
      let beyondNm = 0;
      for (const moment of stretch.moments) if (moment.at <= until) beyondNm = Math.max(beyondNm, -against(leg, moment).offNm * side);
      // From beside a course the aircraft first flies over to it: how far that is says nothing of the turn.
      const beside = leg.way === 'course';
      corner.beyondNm = beside ? null : beyondNm;
      corner.onLegAfterSeconds = reached === undefined ? null : reached.at - first.at;
      // The turn takes no more than half of the shorter leg, so a leg change there is one that came late for want of room.
      const roomNm = Math.min(distanceNm(before.leg.start, before.leg.end), distanceNm(leg.start, leg.end)) / 2;
      // A leg change of the unit's own is announced: by the alert half a minute before it, and by the waypoint after it.
      const { leg: old } = arrived;
      corner.notJudged =
        old === null || !old.alert || old.change !== 'AUTO' || old.next !== leg.to ? 'by-hand' :
        !first.usual || (swung === null && stretch.cutByTime) ? 'other-time' :
        beside ? 'beside' :
        corner.groundSpeedKt > JUDGED_UP_TO_KT ? 'fast' :
        Math.abs(turnDeg) > FLY_BY_LIMIT_DEG ? 'turns-back' :
        corner.leadNm > roomNm * 0.97 ? 'short-leg' :
        Math.abs(against(before.leg, arrived).offNm) > STRAIGHT_LIMIT_NM ? 'off-leg' :
        // One that has gone too far already has missed, whether or not it came back to the leg. Of another it has to be known how far it went.
        swung === null && beyondNm <= BEYOND_LIMIT_NM ? 'cut-short' : null;
    }
    corners.push(corner);
  }
  return corners;
}

// ------------------------------------------------------------------- the bug

/** A heading that the unit has the bug on: what it asked for and when, and whether the simulator has shown it there. */
interface Asked {
  t: number;
  headingMag: number;
  /**
   * True if its being shown says how long a command takes: the bug was shown somewhere else, and no other command was
   * on its way. Of two that follow each other closely, the simulator shows the first when the second has just been given.
   */
  timed: boolean;
  shown: boolean;
}

function bugOf(events: readonly FlightEvent[], endT: number): BugReport {
  const tests: BugTestSeen[] = [];
  const letGo: LetGo[] = [];
  const delays: number[] = [];
  /** Headings in tenths that were asked for, and what the simulator showed once the bug had come to rest. */
  const atRest: number[] = [];
  let commands = 0;
  let neverShown = 0;
  let profile: string | null = null;
  let asked: Asked | null = null;
  let lastAskedAt = Number.NEGATIVE_INFINITY;
  let shownMag: number | null = null;
  /** Since when the simulator has shown the bug where the unit did not put it. */
  let strangeSince: number | null = null;
  let steering = false;
  let lastTest = '';
  /** Undefined before the unit has said anything: a reason that stands from before the recording is none of its. */
  let lastWhy: string | null | undefined;
  /** The heading that was asked for last gives way to another, or to nothing: what became of it? */
  const conclude = (t: number): void => {
    if (asked === null) return;
    if (asked.timed && !asked.shown && t - asked.t > SHOWN_WITHIN_MS) neverShown += 1;
    if (asked.shown && shownMag !== null && t - asked.t > 1000 && !isWhole(asked.headingMag) && bugStandsOn(shownMag, asked.headingMag)) atRest.push(shownMag);
    asked = null;
  };
  for (const event of events) {
    if (event.type === 'status' && event.status.state !== 'live') {
      // What was on its way is lost with the simulator, and says nothing of the aircraft.
      asked = null;
      strangeSince = null;
    }
    if (event.type === 'profile') profile = event.profile?.name ?? null;
    if (event.type === 'bug') {
      commands += 1;
      conclude(event.t);
      const there = shownMag !== null && bugStandsOn(shownMag, event.headingMag);
      asked = { t: event.t, headingMag: event.headingMag, timed: shownMag !== null && !there && event.t - lastAskedAt > SHOWN_WITHIN_MS, shown: there };
      lastAskedAt = event.t;
      strangeSince = null;
    }
    if (event.type === 'slow') {
      shownMag = event.state.autopilot.headingBugMag;
      const now: Asked | null = asked;
      if (now === null || shownMag === null) continue;
      if (bugStandsOn(shownMag, now.headingMag)) {
        if (now.timed && !now.shown) delays.push(event.t - now.t);
        now.shown = true;
        strangeSince = null;
      } else if (steering) {
        strangeSince ??= event.t;
      }
    }
    if (event.type === 'steering') {
      const { test, disengaged, state } = event.steering;
      steering = state === 'active';
      const verdict = test === null || test.state === 'idle' || test.state === 'running' ? null : test.state;
      // The same verdict is said again with every line, for as long as it is the last: also for a moment after another profile has been taken up.
      const key = verdict === null ? '' : JSON.stringify(test);
      if (verdict !== null && key !== lastTest) tests.push({ t: event.t, verdict, tookMs: test?.tookMs ?? null, profile });
      lastTest = key;
      if (disengaged !== null && lastWhy !== undefined && disengaged !== lastWhy) letGo.push({ t: event.t, why: disengaged, afterSeconds: strangeSince === null ? null : (event.t - strangeSince) / 1000 });
      lastWhy = disengaged;
    }
  }
  conclude(endT);
  const whole = atRest.filter(isWhole).length;
  return {
    tests,
    letGo,
    commands,
    shownAfterMs: delays.length === 0 ? null : { median: median(delays), most: share(delays, 0.9), count: delays.length },
    neverShown,
    keeps: atRest.length < 5 ? null : whole >= atRest.length * 0.9 ? 'whole-degrees' : whole <= atRest.length * 0.3 ? 'tenths' : null,
  };
}

// ------------------------------------------------------------------ the wind

function windOf(moments: readonly Moment[]): WindReport | null {
  let since: number | null = null;
  let before: Moment | null = null;
  let seconds = 0;
  let winds = 0;
  let north = 0;
  let east = 0;
  for (const moment of moments) {
    const { sample } = moment;
    const level = !moment.broken && sample.onGround !== true && sample.bankDeg !== null && Math.abs(sample.bankDeg) < 3 && sample.tasKt !== null && sample.tasKt > 40 && sample.windKt !== null && sample.windFromTrue !== null;
    if (!level) {
      since = null;
      before = null;
      continue;
    }
    since ??= moment.at;
    // The first seconds after a turn are left out: the aircraft still slides.
    if (before !== null && moment.at - since > 10) {
      const dt = moment.at - before.at;
      const wind = windVelocity(sample.windFromTrue ?? 0, sample.windKt ?? 0);
      seconds += dt;
      winds += (sample.windKt ?? 0) * dt;
      north += (sample.groundSpeedKt * Math.cos(sample.trackTrue * RAD) - (sample.tasKt ?? 0) * Math.cos(sample.headingTrue * RAD) - wind.north) * dt;
      east += (sample.groundSpeedKt * Math.sin(sample.trackTrue * RAD) - (sample.tasKt ?? 0) * Math.sin(sample.headingTrue * RAD) - wind.east) * dt;
    }
    before = moment;
  }
  return seconds < 30 ? null : { seconds, windKt: winds / seconds, offKt: Math.hypot(north, east) / seconds };
}

// ------------------------------------------------------------------ in all

function acceptanceOf(legs: readonly LegFlown[], corners: readonly CornerFlown[], bug: BugReport): Acceptance {
  const straight = legs.filter(({ straightSeconds, countedSeconds, worstNm, notJudged }) => worstNm !== null && notJudged === null && ((straightSeconds >= LEAST_STRAIGHT_SECONDS && countedSeconds >= LEAST_COUNTED_SECONDS) || worstNm > STRAIGHT_LIMIT_NM));
  const worstStraight = largest(straight.map((leg) => leg.worstNm ?? 0));
  const turned = corners.filter((corner) => corner.notJudged === null);
  const worstBeyond = largest(turned.map((corner) => corner.beyondNm ?? 0));
  const asAsked = turned.some((corner) => corner.groundSpeedKt >= JUDGED_FROM_KT && Math.abs(corner.turnDeg) >= JUDGED_FROM_DEG);
  const speeds = turned.map((corner) => corner.groundSpeedKt);
  const hands = bug.letGo.filter(({ why }) => why === 'bug-moved');
  const times = hands.flatMap(({ afterSeconds }) => (afterSeconds === null ? [] : [afterSeconds]));
  const verdict = (worst: number | null, limit: number): Verdict => (worst === null ? 'not-flown' : worst <= limit ? 'met' : 'missed');
  return {
    straight: { verdict: verdict(worstStraight, STRAIGHT_LIMIT_NM), worstNm: worstStraight, legs: straight.length, minutes: straight.reduce((sum, leg) => sum + leg.countedSeconds, 0) / 60 },
    corners: {
      verdict: verdict(worstBeyond, BEYOND_LIMIT_NM) === 'met' && !asAsked ? 'not-flown' : verdict(worstBeyond, BEYOND_LIMIT_NM), worstNm: worstBeyond, turns: turned.length,
      slowestKt: speeds.length === 0 ? null : -(largest(speeds.map((knots) => -knots)) ?? 0), fastestKt: largest(speeds), largestDeg: largest(turned.map((corner) => Math.abs(corner.turnDeg))),
    },
    hand: { verdict: hands.length > 0 ? 'met' : 'not-flown', times: hands.length, longestSeconds: largest(times) },
  };
}

/** The arcs, the holding patterns and the procedure turns of a part of the flight, and the stretches on a heading or beside a leg, each counted once however often its line was written. */
function curvedOf(events: readonly FlightEvent[]): AircraftReport['curved'] {
  const curved: AircraftReport['curved'] = { arc: 0, hold: 0, 'procedure-turn': 0, heading: 0, beside: 0 };
  let last = '';
  for (const event of events) {
    if (event.type !== 'leg') continue;
    const { leg } = event;
    const now = leg === null || isStraight(leg.way) ? '' : `${leg.way} ${leg.from ?? ''} ${leg.to}`;
    if (leg !== null && !isStraight(leg.way) && now !== last) curved[leg.way] += 1;
    last = now;
  }
  return curved;
}

function aircraftOf({ aircraft, events, moments }: Part, kind: RecordingHeader['kind']): AircraftReport {
  const [first] = moments;
  const last = moments.at(-1);
  const stretches = stretchesOf(moments);
  const legs = legsOf(stretches, events);
  const turns = turnsOf(moments);
  const corners = cornersOf(stretches, turns);
  const bug = bugOf(events, last?.t ?? 0);
  const autopilot = autopilotOf(turns);
  // The figures that the unit had from the aircraft's profile, before it saw the aircraft turn.
  let ownTurns: TurnProfile | null = null;
  for (const event of events) if (event.type === 'steering' && event.steering.turnsFrom === 'profile') ownTurns ??= event.steering.turns;
  const profiles: RecordedProfile[] = [];
  for (const event of events) {
    if (event.type !== 'profile') continue;
    // What was in use before the aircraft was there is no profile of its: the automatic connection goes by one of X-Plane's until it has found MSFS.
    if (event.t <= (first?.t ?? 0)) profiles.length = 0;
    const { profile } = event;
    if (profile === null) continue;
    const seen = profiles.findIndex(({ id }) => id === profile.id);
    // The same one again: what is known against it by the end counts, and the last in the list is the last that was in use.
    if (seen >= 0) profiles.splice(seen, 1);
    profiles.push(profile);
  }
  return {
    title: aircraft.title,
    type: aircraft.type,
    simulator: profiles.at(-1)?.simulator ?? (kind === 'xplane' || kind === 'msfs' || kind === 'fsuipc' ? kind : null),
    t: first?.t ?? 0,
    minutes: ((last?.t ?? 0) - (first?.t ?? 0)) / 60_000,
    profiles,
    acceptance: acceptanceOf(legs, corners, bug),
    bug,
    turns,
    modeSaid: moments.some(({ headingMode }) => headingMode !== null),
    autopilot,
    profileFits: autopilot === null || ownTurns === null ? null : alike(autopilot, ownTurns),
    saidLimit: saidLimitOf(turns),
    legs,
    corners,
    curved: curvedOf(events),
    wind: windOf(moments),
  };
}

function reportOf(header: RecordingHeader, events: readonly FlightEvent[], damagedLines: number): FlightReport {
  let live = false;
  let timesLost = 0;
  let simulator: string | null = null;
  let samples = 0;
  let sampledMs = 0;
  let longestGapMs = 0;
  let pausedMs = 0;
  let before: { t: number; paused: boolean } | null = null;
  let hasLegs = false;
  for (const event of events) {
    if (event.type === 'leg') hasLegs = true;
    if (event.type === 'status') {
      // Switched off is not lost.
      if (live && event.status.state !== 'live' && event.status.state !== 'disconnected') timesLost += 1;
      live = event.status.state === 'live';
      simulator = event.status.simulator ?? simulator;
      if (!live) before = null;
    }
    if (event.type !== 'ownship') continue;
    if (before !== null) {
      const gap = event.t - before.t;
      samples += 1;
      sampledMs += gap;
      longestGapMs = Math.max(longestGapMs, gap);
      if (before.paused) pausedMs += gap;
    }
    before = { t: event.t, paused: event.sample.paused };
  }
  const last = events.at(-1);
  return {
    label: header.label,
    kind: header.kind,
    started: header.started,
    app: header.app,
    simulator,
    minutes: (last?.t ?? 0) / 60_000,
    damagedLines,
    samplesPerSecond: sampledMs > 0 ? (samples / sampledMs) * 1000 : null,
    longestGapMs: samples > 0 ? longestGapMs : null,
    timesLost,
    pausedSeconds: pausedMs / 1000,
    hasLegs,
    aircraft: partsOf(events).map((part) => aircraftOf(part, header.kind)),
  };
}

// ----------------------------------------------------------- what to write

/** Of a name from a simulator, what a profile file may have: nothing that cannot be shown, and not at any length. */
function nameFor(text: string | null, most: number): string | null {
  const clean = text?.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, most).trim() ?? '';
  return clean.length < 2 ? null : clean;
}

/** How a built-in profile sets and reads the bug, in the words of a profile file. */
function bugForFile(profile: AircraftProfile): Record<string, unknown> {
  // Through FSUIPC a file says only what is not the usual way.
  if (profile.simulator === 'fsuipc') return { ...(profile.bug.set === 'table' ? {} : { set: profile.bug.set }), ...(profile.bug.read === null ? { read: null } : {}), steps: profile.bug.steps };
  const { set, read, steps } = profile.bug;
  return { set: typeof set === 'object' && 'index' in set && set.index === null ? { event: set.event, unit: set.unit } : set, read, steps };
}

/** How the aircraft turns, as a profile file says it. Null where what the unit went by from the start is near enough, or nothing was seen of it. */
export function turnsForFile({ autopilot, profileFits }: AircraftReport): ProfileTurns | null {
  if (autopilot === null || (profileFits ?? alike(autopilot, DEFAULT_TURN_PROFILE))) return null;
  const round = (value: number, decimals: number): number => Number(value.toFixed(decimals));
  const { bankLimitDeg, turnRateLimit, rollRateDegPerSec, bankPerDegree } = autopilot.profile;
  return { bankLimitDeg: round(bankLimitDeg, 1), turnRateLimit: round(turnRateLimit, 1), rollRateDegPerSec: round(rollRateDegPerSec, 1), bankPerDegree: round(bankPerDegree, 2) };
}

/**
 * The aircraft profile that the flight calls for, as the text of a file holds it, or null where the aircraft does
 * well without one. It is called for where the usual way to the heading bug was tried and not taken, and another of
 * the built-in ways was; and where the autopilot turns so much otherwise than the unit takes an unknown one to turn,
 * or than its profile says, that a turn begins at another place. The unit learns that by itself in the first turn of
 * each flight: with the profile it knows it before.
 *
 * Not for an aircraft that has a file of the user's: a second file could be chosen in its place, and what the first
 * says of the heading bug would be lost. What is to go into that file is said by `turnsForFile`.
 */
export function suggestedProfile(report: FlightReport, aircraft: AircraftReport): Record<string, unknown> | null {
  const { simulator } = aircraft;
  const inUse = aircraft.profiles.at(-1);
  if (simulator === null || inUse?.id.startsWith('file:') === true) return null;
  const stock = stockProfile(simulator);
  const { tests } = aircraft.bug;
  const failed = tests.some(({ verdict, profile }) => verdict === 'not-taken' && profile === stock.name) && !tests.some(({ verdict, profile }) => verdict === 'taken' && profile === stock.name);
  const built = BUILT_IN_PROFILES.filter((profile) => profile.simulator === simulator);
  const other =
    (failed ? built.find((profile) => tests.some(({ verdict, profile: name }) => verdict === 'taken' && name === profile.name)) : undefined) ??
    // Or the one that it was flown with, if somebody picked it.
    built.find((profile) => profile.id === inUse?.id && profile.id !== stock.id && inUse.by === 'hand');
  const turns = turnsForFile(aircraft);
  if (turns === null && other === undefined) return null;
  const title = nameFor(aircraft.title, 80);
  const type = aircraft.type !== null && /^[A-Za-z0-9]{2,8}$/.test(aircraft.type) ? aircraft.type.toUpperCase() : null;
  return {
    format: PROFILE_FORMAT,
    version: PROFILE_VERSION,
    name: `${nameFor(aircraft.title ?? aircraft.type, 40) ?? 'Aircraft'}, as it flew`,
    simulator,
    // Over UDP X-Plane gives the type and no name. An aircraft of which neither is known is picked by hand.
    ...(title === null && type === null ? {} : { aircraft: { ...(title === null ? {} : { title: [title] }), ...(type === null ? {} : { type: [type] }) } }),
    ...(other === undefined ? {} : { headingBug: bugForFile(other) }),
    ...(turns === null ? {} : { turns }),
    notes: `Measured from the flight recorded on ${nameFor(report.started, 10) ?? 'an unknown day'}.`,
  };
}
