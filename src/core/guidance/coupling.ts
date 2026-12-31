/**
 * Coupling: whether the unit moves the aircraft's heading bug, and how it
 * moves it.
 *
 * Three states:
 *
 *   off     the unit never moves the bug. It is off when the unit is switched
 *           on or off, and with every new simulator connection.
 *   armed   the pilot has asked the unit to steer, and it has no heading to
 *           give yet: no leg, an aircraft on the ground, a link that is lost.
 *   active  the unit moves the bug.
 *
 * The unit moves the bug and nothing else. It does not switch the autopilot
 * on or into heading mode: with the autopilot off, the bug is a cue for
 * flying by hand.
 *
 * How the bug is moved:
 *
 *   - Only when it has to move, at most five times a second, and no faster
 *     than a hand would turn it.
 *   - In tenths of a degree, or in whole degrees where the aircraft's bug
 *     takes no finer. It is then left alone until the heading wanted is
 *     clearly nearer the next step, so that it does not flicker.
 *   - An autopilot turns the short way round to its bug. For a turn that is
 *     all but a half circle the unit picks a side once, and walks the bug
 *     round, 120 degrees ahead of the aircraft, until the rest of the turn
 *     is plain: a bug put straight behind the aircraft would have the
 *     autopilot change its mind about the side as the aircraft drifts.
 *     A turn whose side is part of what is flown, in a holding pattern or a
 *     procedure turn, is walked round by that side, however far round it goes.
 *   - An aircraft whose autopilot settles beside its bug (a direction gyro
 *     that has drifted, say) is seen to do so, and the bug is put that much
 *     to the other side.
 *
 * The pilot's hand comes first. The simulator says where the bug is. When it
 * is somewhere the unit did not put it, the unit gives no more commands, and
 * when it has stayed there for a second the pilot has taken it: the unit lets
 * go, and says so.
 *
 * An aircraft that does not take what the unit sets looks much the same: the
 * bug is not where the unit put it. The difference is that it never was. So
 * the unit notes whether the simulator has shown the bug where the unit put
 * it at least once since it began: if not, it is the aircraft that does not
 * listen, and the unit says that instead (the aircraft needs a profile of its
 * own). An aircraft that does not say where its bug is at all is steered
 * without this watch, and the pilot is told so beside the display.
 *
 * Pure. Whoever owns this passes on what `update` returns to the simulator.
 */

import { turnAngle, wrap360 } from '../geo/course.ts';
import type { SteeringCommand } from './steering.ts';

/** What the coupling is told of the aircraft with each sample. */
export interface BugSight {
  headingMag: number;
  bankDeg: number | null;
  paused: boolean;
}

/** What it is told of the aircraft's own autopilot: whether it is flying the aircraft, and in heading mode. Null where the simulator does not say. */
export interface AutopilotSight {
  engaged: boolean | null;
  headingMode: boolean | null;
}

export type CouplingState = 'off' | 'armed' | 'active';
/** How finely the aircraft's heading bug can be set through the link. */
export type BugResolution = 'whole-degrees' | 'fractional';
/**
 * Why the unit let go of the bug without being told to. `bug-moved`: the pilot moved it.
 * `bug-not-taken`: the simulator never showed the bug where the unit put it.
 */
export type Disengaged = 'bug-moved' | 'bug-not-taken';

/** No two commands are closer together than this. */
export const COMMAND_INTERVAL_MS = 200;
/** The bug is turned no faster than this, in degrees a second. */
export const SLEW_DEG_PER_SECOND = 90;
/** While the bug is walked round it stands this far ahead of the aircraft, and the walk ends when no more than this is left to turn. */
export const WALK_AHEAD_DEG = 120;
/** A turn of more than this, the short way round, is walked. */
export const WALK_FROM_DEG = 150;
/** An aircraft that has turned past the heading of a turn with a set side by less than this has made the turn, and does not go round again. */
const PAST_DEG = 45;
/** The bug is where the unit did not put it for this long: the pilot has taken it. */
export const BUG_TAKEN_MS = 1000;
/** After the unit begins to move the bug, the simulator is given this long to show it. */
export const BUG_GRACE_MS = 1500;
/** What the simulator shows is held against what the unit asked for in this long. */
const RECENT_MS = 3000;
/**
 * A command can be this long on its way: for so long after the newest one, the simulator may still
 * show the bug where an older command put it, or between the two. After that the bug is where the
 * unit last put it, or it is not the unit's: a pilot who turns the bug back to where it was a minute
 * ago, or to somewhere on the way, has taken it all the same.
 */
export const BUG_TRANSIT_MS = 3000;

/** The step of each kind of bug, in degrees. */
const STEP_DEG: Readonly<Record<BugResolution, number>> = { 'whole-degrees': 1, fractional: 0.1 };

/**
 * How near to what was asked the simulator has to show the bug, in degrees: for every bug, whatever its
 * steps. A bug in tenths had three tenths until it was flown with an aircraft that keeps its bug in whole
 * degrees although its simulator takes tenths: the bug then never stood quite where the unit put it, and
 * the unit let go within half a minute, most often saying that the pilot had moved it.
 * Three quarters of a degree is what a whole degree can be rounded by, with room to spare, and less than
 * the one degree that a click of a heading knob turns the bug: a click from where the unit put the bug is
 * seen. (From where an aircraft rounded it to, a click towards the unit's figure is not, and two are.)
 */
export const BUG_TOLERANCE_DEG = 0.75;

/** A heading on the nearest step that a bug of this kind can stand on. */
export function onBugStep(headingMag: number, resolution: BugResolution): number {
  const step = STEP_DEG[resolution];
  return wrap360(Math.round(headingMag / step) * step);
}

/** True if a bug that is shown at `shownMag` stands where it was put, at `setMag`. */
export function bugStandsOn(shownMag: number, setMag: number): boolean {
  return Math.abs(turnAngle(setMag, shownMag)) <= BUG_TOLERANCE_DEG;
}
/** The bug is left where it is while the heading wanted is within this share of a step of it. */
const HOLD_SHARE = 0.6;

/** How far beside its bug the aircraft settles is learned while the heading wanted has changed by no more than this, for this long, with no more bank than this. */
const TRIM_CALM_DEG = 1;
export const TRIM_CALM_MS = 8000;
const TRIM_BANK_DEG = 3;
/** With more bank than this the aircraft is turning to its bug, and not settling on it. */
const TURNING_BANK_DEG = 8;
/**
 * It is learned over this many seconds, and never taken to be more than the second figure. Slowly on
 * purpose: the bug moves as it is learned, the aircraft follows its bug with a lag, and what is learned
 * faster than about four times that lag swings past the mark.
 */
export const TRIM_SECONDS = 60;
export const TRIM_LIMIT_DEG = 15;
/**
 * A heading that the pilot has typed is to be read on the bug as it was typed. What is known of the aircraft's settling is never
 * nothing, so this much of it is let be there, in degrees: with an ordinary aircraft the bug stands on the number.
 */
export const TYPED_WITHIN_DEG = 0.5;
/** A heading wanted that leaps by more than this from one sample to the next, in degrees, is another order: the side of a walked turn is picked anew. */
export const NEW_ORDER_DEG = 30;

interface Sent {
  value: number;
  at: number;
}

export class Coupling {
  private wanted = false;
  private now: CouplingState = 'off';
  private why: Disengaged | null = null;
  private resolution: BugResolution | null = null;
  /** Whether the simulator says where the bug of this aircraft is. */
  private shown = true;
  /**
   * The aircraft has been seen to follow: since the unit began to move the bug this time, the simulator
   * has shown it on a command of the unit's that was somewhere else than the bug had been shown before.
   * A bug that merely stands where a command happens to be says nothing: it may never have moved.
   */
  private confirmed = false;
  /** A place where the simulator has shown the bug this time: where it was when the unit began, or the first command it was shown on. */
  private anchor: number | null = null;
  /** Where the simulator showed the bug when the unit gave its newest command. */
  private shownAtCommand: number | null = null;

  /** The headings the unit asked for lately, the newest last. */
  private sent: Sent[] = [];
  /** When the unit began to move the bug this time. */
  private since = 0;
  /** The side a walked turn goes round by: to the right (1), to the left (-1), or none in progress. */
  private side: -1 | 0 | 1 = 0;
  /** The heading that the last sample wanted. */
  private aimed: number | null = null;
  /** Where the simulator last had the bug, and when it said so. */
  private seen: Sent | null = null;
  /** The simulator has reported, and said nothing of the bug: true since it last did. A coupling that is told nothing at all is not held to this. */
  private silent = false;
  /** Since when the bug has been where the unit did not put it. */
  private strangeSince: number | null = null;
  /** The aircraft settles this many degrees to the right of its bug. */
  private trim = 0;
  /** Where the heading would be of an aircraft that comes to its bug as slowly as this one, and settles on it. */
  private plain: number | null = null;
  /** The heading wanted that the steering has stayed near, and since when. */
  private calm: Sent | null = null;
  /** When the unit last looked, while it moves the bug. */
  private lookedAt: number | null = null;

  // ------------------------------------------------------------------ reading

  get state(): CouplingState {
    return this.now;
  }

  /** How finely this link sets the bug. Null for a link that cannot set it: the unit cannot steer through it. */
  get bug(): BugResolution | null {
    return this.resolution;
  }

  /** Why the unit let go of the bug by itself, until the pilot has it steer again or stops it. */
  get disengaged(): Disengaged | null {
    return this.why;
  }

  /** The heading the unit last asked for, degrees magnetic. Null while it moves no bug. */
  get bugMag(): number | null {
    return this.now === 'active' ? (this.sent.at(-1)?.value ?? null) : null;
  }

  /** How far to the right of its bug the aircraft has been seen to settle, in degrees. */
  get trimDeg(): number {
    return this.trim;
  }

  // ----------------------------------------------------------------- the pilot

  /** The pilot asks the unit to steer. False where the link cannot set the bug. */
  engage(): boolean {
    if (this.resolution === null) return false;
    this.wanted = true;
    this.why = null;
    if (this.now === 'off') this.now = 'armed';
    return true;
  }

  /** The pilot has the unit stop. */
  disengage(): void {
    this.wanted = false;
    this.why = null;
    this.enter('off');
  }

  // ------------------------------------------------------------------ the unit

  /**
   * Another link, another way to the heading bug, or none: another aircraft as far as the unit can
   * tell. It is not steered until the pilot says so. `shown`: whether the simulator says where the
   * bug of this aircraft is.
   */
  attach(resolution: BugResolution | null, shown: boolean): void {
    this.disengage();
    this.resolution = resolution;
    this.shown = shown;
    this.seen = null;
    this.silent = false;
    this.trim = 0;
  }

  /** False for an aircraft whose bug the simulator does not show: the unit cannot see the pilot's hand on it. */
  get watched(): boolean {
    return this.shown;
  }

  /** Where the simulator last showed the bug, degrees magnetic. Null where it does not say. */
  get shownMag(): number | null {
    return this.seen?.value ?? null;
  }

  /** The unit is switched on: it does not steer until the pilot says so. The aircraft is the same, and what was learned of it holds. */
  powerUp(): void {
    this.disengage();
  }

  /** The aircraft was put somewhere else: what the bug was doing does not carry over. */
  jumped(): void {
    this.restart();
  }

  private restart(): void {
    this.sent = [];
    this.side = 0;
    this.aimed = null;
    this.strangeSince = null;
    this.confirmed = false;
    this.anchor = null;
    this.shownAtCommand = null;
    this.plain = null;
    this.calm = null;
    this.lookedAt = null;
  }

  private enter(state: CouplingState): void {
    if (state === this.now) return;
    this.now = state;
    this.restart();
  }

  /**
   * With every sample of the aircraft: the heading the steering wants (null while it has none), the
   * aircraft's heading and bank, what the simulator says of its autopilot, and the host's clock in
   * milliseconds. `followSeconds`: how slowly the aircraft comes to its bug (settleSeconds of turn.ts).
   * Returns the heading to set the bug to, degrees magnetic, if it is to be moved now.
   */
  update(command: SteeringCommand | null, sample: BugSight, autopilot: AutopilotSight | null, now: number, followSeconds: number = 0): number | null {
    const resolution = this.resolution;
    if (command === null || !this.wanted || resolution === null) {
      this.standBy();
      return null;
    }
    this.enter('active');
    // The time since the unit last looked: a second at the most, however long nothing was heard.
    const seconds = this.lookedAt === null ? 0 : Math.min(1, Math.max(0, (now - this.lookedAt) / 1000));
    this.lookedAt = now;
    const lost = this.taken(now);
    if (lost !== null) {
      this.wanted = false;
      this.why = lost;
      this.enter('off');
      return null;
    }
    // In a pause the aircraft goes nowhere, and neither does the bug. And while the bug is somewhere the unit
    // did not put it, the unit keeps its hands off: a command now would undo what the pilot may be doing.
    if (sample.paused || this.strangeSince !== null) return null;
    if (this.calm === null || Math.abs(turnAngle(this.calm.value, command.headingMag)) > TRIM_CALM_DEG) this.calm = { value: command.headingMag, at: now };
    this.learnTrim(sample, autopilot, now, seconds, followSeconds);
    const target = wrap360(command.headingMag - this.offset(command));
    const goal = this.walk(sample.headingMag, target, command.turn === 'R' ? 1 : command.turn === 'L' ? -1 : 0, command.leftDeg ?? null);
    this.aimed = target;
    return this.send(goal, resolution, now);
  }

  /** There is no heading to give: the unit waits for one if the pilot has asked it to steer. */
  standBy(): void {
    this.enter(this.wanted && this.resolution !== null ? 'armed' : 'off');
  }

  /** The simulator says where the heading bug is, at this time on the host's clock. Null where it does not say. */
  readBack(bugMag: number | null, now: number): void {
    this.seen = bugMag === null ? null : { value: bugMag, at: now };
    this.silent = bugMag === null;
    // A simulator that had not said where the bug was when the unit began: the first place it shows the bug at is
    // where the bug was, as far as anyone can tell.
    if (bugMag !== null && this.sent.length > 0) {
      this.anchor ??= bugMag;
      this.shownAtCommand ??= bugMag;
    }
  }

  // ------------------------------------------------------------------- the bug

  /**
   * Where to put the bug for a heading: on it, or, for a turn of all but a half circle, ahead of the
   * aircraft on the side the turn was begun by. `set`: the side that the turn has to go by, 0 for either; `counted`: how far
   * round it still goes by that side, where somebody has counted.
   */
  private walk(headingMag: number, target: number, set: -1 | 0 | 1, counted: number | null): number {
    if (set !== 0) {
      const left = counted ?? wrap360(set * (target - headingMag));
      this.side = left > WALK_AHEAD_DEG && (counted !== null || left < 360 - PAST_DEG) ? set : 0;
      return this.side === 0 ? target : wrap360(headingMag + set * WALK_AHEAD_DEG);
    }
    // While the heading wanted moves a little to and fro behind the aircraft, the side stays. Another leg or another heading is
    // turned to by the shorter way, whatever turn the aircraft is in. (Found by review: it went on round by up to 239 degrees.)
    if (this.aimed !== null && Math.abs(turnAngle(this.aimed, target)) > NEW_ORDER_DEG) this.side = 0;
    const short = turnAngle(headingMag, target);
    if (this.side !== 0 && Math.abs(short) <= WALK_AHEAD_DEG) this.side = 0;
    if (this.side === 0 && Math.abs(short) > WALK_FROM_DEG) this.side = short < 0 ? -1 : 1;
    return this.side === 0 ? target : wrap360(headingMag + this.side * WALK_AHEAD_DEG);
  }

  /** Move the bug towards a heading, if it is time to and there is something to move. */
  private send(goal: number, resolution: BugResolution, now: number): number | null {
    const step = STEP_DEG[resolution];
    const last = this.sent.at(-1);
    let wanted = goal;
    if (last !== undefined) {
      if (now - last.at < COMMAND_INTERVAL_MS) return null;
      const reach = (SLEW_DEG_PER_SECOND * Math.min(1000, now - last.at)) / 1000;
      const turn = turnAngle(last.value, goal);
      if (Math.abs(turn) <= step * HOLD_SHARE) return null;
      wanted = last.value + Math.min(reach, Math.max(-reach, turn));
    }
    const value = wrap360(Math.round(wanted / step) * step);
    if (last === undefined) {
      this.since = now;
      this.anchor = this.seen?.value ?? null;
    }
    this.shownAtCommand = this.seen?.value ?? null;
    this.sent.push({ value, at: now });
    // What was asked for lately is kept, to hold against what the simulator shows: the last two always, and of the older ones
    // the last from before that time as well. That is where the bug rested, and where it still stands until the first command
    // after the rest has arrived.
    while (this.sent.length > 2 && now - (this.sent[1]?.at ?? now) > RECENT_MS) this.sent.shift();
    return value;
  }

  /**
   * True if the simulator shows the bug where the unit put it: on the newest command, or, while that
   * one can still be on its way, on an older one or between two that followed each other.
   */
  private ours(value: number, seenAt: number): boolean {
    const last = this.sent.at(-1);
    if (last === undefined || bugStandsOn(value, last.value)) return true;
    if (seenAt - last.at > BUG_TRANSIT_MS) return false;
    return this.sent.some((command, index) => {
      if (bugStandsOn(value, command.value)) return true;
      const next = this.sent[index + 1];
      if (next === undefined) return false;
      // Between this command and the next, the short way round.
      const whole = turnAngle(command.value, next.value);
      const part = turnAngle(command.value, value);
      return Math.sign(part) === Math.sign(whole) && Math.abs(part) <= Math.abs(whole);
    });
  }

  /**
   * Why the bug is no longer the unit's, once it is not: the simulator has shown it, since the unit
   * last moved it, somewhere the unit did not put it, and a second has gone by. Null while the bug is
   * the unit's. Right after the unit begins to move the bug nothing is made of where it is: it is
   * still where the pilot had left it.
   *
   * The pilot's hand, if the simulator had shown the bug where the unit put it before; an aircraft
   * that does not take the unit's commands, if it never has. A simulator that is to say where the
   * bug is and says nothing counts as showing it somewhere else.
   */
  private taken(now: number): Disengaged | null {
    const seen = this.seen;
    const last = this.sent.at(-1);
    const resolution = this.resolution;
    const ours = (): null => {
      this.strangeSince = null;
      return null;
    };
    if (last === undefined || resolution === null) return ours();
    if (seen === null) {
      // Nothing is said of the bug. For an aircraft that never says, that is as it should be; and so it is
      // while nothing has been heard of the autopilot at all.
      if (!this.shown || !this.silent || now - this.since < BUG_GRACE_MS) return ours();
      this.strangeSince ??= now;
      // Whatever was shown before, it is not a hand on the bug that makes a simulator stop showing it.
      return now - this.strangeSince < BUG_TAKEN_MS ? null : 'bug-not-taken';
    }
    if (seen.at < last.at || seen.at - this.since < BUG_GRACE_MS) return ours();
    if (this.ours(seen.value, seen.at)) {
      if (bugStandsOn(seen.value, last.value)) {
        // On the newest command. If the bug was shown somewhere else before, it has moved there: the aircraft follows.
        if (this.anchor !== null && !bugStandsOn(last.value, this.anchor)) this.confirmed = true;
      }
      return ours();
    }
    this.strangeSince ??= seen.at;
    if (now - this.strangeSince < BUG_TAKEN_MS) return null;
    // An aircraft that has followed the unit before has not stopped doing so: someone moved the bug. One
    // that never has, and whose bug stands where it stood when the unit gave its last command, did not
    // take that command. And a bug that has moved to where the unit never asked for it was moved.
    if (this.confirmed) return 'bug-moved';
    return this.shownAtCommand !== null && bugStandsOn(seen.value, this.shownAtCommand) ? 'bug-not-taken' : 'bug-moved';
  }

  /** How far to the left of the heading wanted the bug has to stand, for this aircraft to settle on that heading. */
  private offset({ mode }: SteeringCommand): number {
    return mode === 'heading' ? Math.sign(this.trim) * Math.max(0, Math.abs(this.trim) - TYPED_WITHIN_DEG) : this.trim;
  }

  /**
   * How far beside its bug the aircraft settles. Seen only while the aircraft's own autopilot flies it
   * in heading mode, with the wings level, and the heading wanted has been all but the same for a
   * while: the heading is then where the autopilot holds it for that bug.
   *
   * All but the same is not the same. While the aircraft slides onto its leg the bug creeps, and a gentle
   * autopilot trails it by a degree or two, which is no offset. So the aircraft is held against one that
   * comes to its bug as slowly and settles on it: what is left between the two is how far this one
   * settles beside it.
   */
  private learnTrim(sample: BugSight, autopilot: AutopilotSight | null, now: number, seconds: number, followSeconds: number): void {
    const last = this.sent.at(-1);
    const flown = autopilot !== null && autopilot.engaged === true && autopilot.headingMode === true;
    const bank = sample.bankDeg === null ? null : Math.abs(sample.bankDeg);
    if (!flown || bank === null || last === undefined) {
      this.plain = null;
      return;
    }
    // In a turn the two go together, and part from where the aircraft begins to settle: it is taken to be as far beside then as is known.
    if (this.plain === null || bank > TURNING_BANK_DEG) this.plain = wrap360(sample.headingMag - this.trim);
    else this.plain = wrap360(this.plain + turnAngle(this.plain, last.value) * (followSeconds > 0 ? 1 - Math.exp(-seconds / followSeconds) : 1));
    if (bank > TRIM_BANK_DEG || this.calm === null || now - this.calm.at < TRIM_CALM_MS) return;
    const beside = turnAngle(this.plain, sample.headingMag);
    // An aircraft this far from its bug is not holding it, whatever the autopilot says.
    if (Math.abs(beside) > TRIM_LIMIT_DEG) return;
    this.trim += (beside - this.trim) * (1 - Math.exp(-seconds / TRIM_SECONDS));
  }
}
