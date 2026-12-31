/**
 * What the aircraft shows of how its autopilot turns.
 *
 * Where a turn has to begin depends on how wide the aircraft turns and on how
 * gently it rolls out, and both are the autopilot's own business: some bank 25
 * degrees, some 15; some hold their bank until a few degrees are left to turn,
 * others begin to take it off with forty degrees to go. Until the unit knows,
 * it reckons with an ordinary autopilot (turn.ts), and an aircraft that turns
 * more gently than that swings wide of the next leg.
 *
 * So the unit watches the turns that the autopilot flies in heading mode, and
 * works its figures out from the whole of each (turn-fit.ts). It does not
 * matter who turned the bug: the turns that the pilot has the autopilot fly
 * after the takeoff say the same as the unit's own, and an aircraft that has
 * flown one is known before the first corner of the flight plan.
 *
 * A turn is looked at when it is over. A long one is looked at while it is
 * flown as well, because the next may begin before it ends; what is made of
 * it then is made again, from the start, when more of it has been seen.
 *
 * Nothing is learned from a turn in air so rough that it could have been any
 * autopilot's, or from one that the aircraft says its autopilot did not fly in
 * heading mode. An aircraft that says neither is believed as far as its turn
 * goes: while the unit steers it, a turn that comes near to one on paper was
 * flown to the unit's bug.
 */

import type { TurnProfile } from './turn.ts';
import { DEFAULT_TURN_PROFILE, turnBankDeg } from './turn.ts';
import type { TurnMoment } from './turn-fit.ts';
import { fitTurn, isTelling, profileOfTurn, TurnWatch } from './turn-fit.ts';
import { MIN_AIRSPEED_KT } from './wind.ts';

/** A turn that goes on is looked at again this often, in seconds. */
export const LOOK_AGAIN_SECONDS = 15;

/** What the learner is told of the aircraft with each sample. */
export interface TurnSight {
  headingMag: number;
  bankDeg: number | null;
  tasKt: number | null;
}

export class TurnLearner {
  private readonly watch = new TurnWatch();
  private told = false;
  /** What was reckoned with when the turn began: each look at a turn corrects that, and not what an earlier look made of it. */
  private reckoned: TurnProfile | null = null;
  private lookedAt = 0;

  /** True if the last sample ended a turn, or came in one, that said how the autopilot turns: news or not. */
  get showed(): boolean {
    return this.told;
  }

  reset(): void {
    this.watch.reset();
    this.reckoned = null;
  }

  /**
   * A sample of the aircraft at this time, in seconds; where its heading bug is, or null while the aircraft's own
   * autopilot is not taken to fly it in heading mode; and how far to the right of its bug the aircraft is known to
   * settle. Returns the profile as the turn corrects it, or null: nothing new.
   */
  observe(sight: TurnSight, bugMag: number | null, offsetDeg: number, at: number, profile: TurnProfile): TurnProfile | null {
    const { headingMag, bankDeg, tasKt } = sight;
    this.told = false;
    if (bugMag === null || bankDeg === null || tasKt === null || tasKt < MIN_AIRSPEED_KT) {
      this.reset();
      return null;
    }
    const whole = this.watch.take({ at, headingMag, bankDeg, tasKt, bugMag }, offsetDeg);
    if (whole !== null) return this.look(whole, offsetDeg, profile);
    if (!this.watch.turning) {
      this.reckoned = null;
      return null;
    }
    if (this.reckoned === null) {
      this.reckoned = profile;
      this.lookedAt = at;
      return null;
    }
    if (at - this.lookedAt < LOOK_AGAIN_SECONDS - 1e-6) return null;
    this.lookedAt = at;
    return this.look(this.watch.sofar, offsetDeg, profile);
  }

  /** What a turn, or as much of it as has been flown, makes of what was reckoned with when it began. */
  private look(turn: readonly TurnMoment[], offsetDeg: number, profile: TurnProfile): TurnProfile | null {
    const reckoned = this.reckoned ?? profile;
    // A profile can say that an autopilot has its bank on, or is on its heading, at once: then the ordinary one is where the search begins.
    const fit = fitTurn(turn, {
      bankDeg: turnBankDeg(turn[0]?.tasKt ?? 0, reckoned),
      rollRateDegPerSec: reckoned.rollRateDegPerSec || DEFAULT_TURN_PROFILE.rollRateDegPerSec,
      bankPerDegree: reckoned.bankPerDegree || DEFAULT_TURN_PROFILE.bankPerDegree,
      offsetDeg,
    });
    if (fit === null || !isTelling(fit)) return null;
    this.told = true;
    const learned = profileOfTurn(reckoned, fit);
    return learned === profile ? null : learned;
  }
}
