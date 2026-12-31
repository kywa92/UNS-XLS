/**
 * Which aircraft is a threat: the thresholds of TCAS II, version 7.1.
 *
 * They are those of the FAA's "Introduction to TCAS II, Version 7.1" (2011),
 * Table 2, and the rules beside it: an advisory comes when the time to the closest point
 * (the range tau) and the time to the same height (the vertical tau) are both below what
 * the sensitivity level allows; two aircraft that hardly close on each other are caught by
 * a distance (DMOD) and a height (ZTHR) instead. Traffic within 6 miles and 1,200 feet that
 * is no threat is proximate.
 *
 * Left out of what a real one does, because nothing here is to be avoided by it: the
 * choice of the way out, the forecast of how far apart the two will pass, and talking with
 * the other aircraft's equipment.
 *
 * Pure: no Node, no browser.
 */

import type { Threat } from '../bus/sensors.ts';

export interface Thresholds {
  /** The sensitivity level: 2 near the ground, 7 at the top. */
  level: number;
  ta: Limits;
  /** Null below 1,000 feet above the ground: no resolution advisory is given there. */
  ra: Limits | null;
}

export interface Limits {
  tauSeconds: number;
  dmodNm: number;
  zthrFeet: number;
}

const limits = (tauSeconds: number, dmodNm: number, zthrFeet: number): Limits => ({ tauSeconds, dmodNm, zthrFeet });

/** The thresholds at a height: the first two by the height above the ground, the others by that above the sea. */
export function thresholdsAt(altitudeFt: number, heightFt: number | null): Thresholds {
  const height = heightFt ?? altitudeFt;
  if (height < 1000) return { level: 2, ta: limits(20, 0.3, 850), ra: null };
  if (height < 2350) return { level: 3, ta: limits(25, 0.33, 850), ra: limits(15, 0.2, 600) };
  if (altitudeFt < 5000) return { level: 4, ta: limits(30, 0.48, 850), ra: limits(20, 0.35, 600) };
  if (altitudeFt < 10_000) return { level: 5, ta: limits(40, 0.75, 850), ra: limits(25, 0.55, 600) };
  if (altitudeFt < 20_000) return { level: 6, ta: limits(45, 1, 850), ra: limits(30, 0.8, 600) };
  if (altitudeFt < 42_000) return { level: 7, ta: limits(48, 1.3, 850), ra: limits(35, 1.1, 700) };
  return { level: 7, ta: limits(48, 1.3, 1200), ra: limits(35, 1.1, 800) };
}

/** How an aircraft lies to one's own, and how that changes. */
export interface Encounter {
  distanceNm: number;
  /** How fast it comes nearer, in knots; negative when it goes away. */
  closingKt: number;
  /** Null for one that does not say how high it is. */
  relativeAltitudeFt: number | null;
  /** How fast the difference in height grows, in feet a minute: positive when it climbs away above, or one's own sinks. */
  relativeClimbFpm: number;
}

function within({ distanceNm, closingKt, relativeAltitudeFt, relativeClimbFpm }: Encounter, { tauSeconds, dmodNm, zthrFeet }: Limits): boolean {
  if (distanceNm > dmodNm) {
    if (closingKt <= 0) return false;
    // The range tau as it is reckoned near by: at DMOD itself it is nought.
    const tau = ((distanceNm - (dmodNm * dmodNm) / distanceNm) / closingKt) * 3600;
    if (tau > tauSeconds) return false;
  }
  if (relativeAltitudeFt === null || Math.abs(relativeAltitudeFt) <= zthrFeet) return true;
  const converging = -Math.sign(relativeAltitudeFt) * relativeClimbFpm;
  return converging > 0 && (Math.abs(relativeAltitudeFt) / converging) * 60 <= tauSeconds;
}

export const PROXIMATE_NM = 6;
export const PROXIMATE_FEET = 1200;

/** What an aircraft is to one's own. One that does not say how high it is gets no more than a traffic advisory. */
export function threatOf(encounter: Encounter, thresholds: Thresholds, resolutions: boolean): Threat {
  if (resolutions && thresholds.ra !== null && encounter.relativeAltitudeFt !== null && within(encounter, thresholds.ra)) return 'ra';
  if (within(encounter, thresholds.ta)) return 'ta';
  const { distanceNm, relativeAltitudeFt } = encounter;
  return distanceNm <= PROXIMATE_NM && relativeAltitudeFt !== null && Math.abs(relativeAltitudeFt) <= PROXIMATE_FEET ? 'proximate' : 'other';
}
