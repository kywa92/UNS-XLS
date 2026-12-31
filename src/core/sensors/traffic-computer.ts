/**
 * The traffic computer: which of the aircraft about are shown, and which of them are a
 * threat.
 *
 * There is one for every simulator. The built-in one, X-Plane and MSFS say where the other
 * aircraft are, each in its own way, and this judges them all alike, by the rules in
 * threat.ts. Only where X-Plane's own TCAS is at work is its word taken in the place of a
 * judgement (`told`), so that the map display and the aircraft's own agree.
 *
 * It belongs to the installation, not to the aircraft: it works in an aircraft that has no
 * TCAS, and the switch on the map display is its only one.
 *
 * Pure: no Node, no browser.
 */

import type { Threat, TrafficData, TrafficMode, TrafficSensor, TrafficTarget } from '../bus/sensors.ts';
import { bearingTrue, turnAngle, wrap360 } from '../geo/course.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';
import { threatOf, thresholdsAt } from './threat.ts';

/** What the computer needs to know of one's own aircraft. */
export interface OwnAircraft {
  position: Position;
  altitudeFt: number;
  heightFt: number | null;
  headingTrue: number;
  trackTrue: number;
  groundSpeedKt: number;
  verticalSpeedFpm: number;
  onGround: boolean;
}

/** Another aircraft: where it is and how it moves. */
export interface OtherInFlight {
  /** The same for one aircraft as long as it is followed. */
  id: number;
  position: Position;
  /** Null for one that does not say how high it is. */
  altitudeFt: number | null;
  trackTrue: number;
  groundSpeedKt: number;
  verticalSpeedFpm: number;
  /** False for one that has only just been heard of: how it moves is not known yet. Left out: it is. */
  motionKnown?: boolean;
  /** What the simulator's own TCAS makes of it, while that is at work. Null or left out: it is judged here. */
  told?: Threat | null;
}

interface Followed {
  other: OtherInFlight;
  distanceNm: number;
  relativeAltitudeFt: number | null;
  /** On the ground by its height, or out of hearing: it is no target. */
  hidden: boolean;
  threat: Threat;
  /** For so many seconds more the threat does not become a lesser one: an advisory does not flicker. */
  heldFor: number;
}

/** The computer hears aircraft this far away, and as far above and below as two digits of hundreds of feet can say. */
export const HEARD_NM = 40;
const HEARD_FEET = 9900;
const ADVISORY_HELD_S = 6;
const TREND_FPM = 500;
/**
 * While one's own aircraft is lower than this above the ground, another one that is less than so high above the same
 * ground is taken to stand on it, and is not shown. Both figures are those of TCAS II, as remembered.
 */
const LOOKS_FOR_GROUND_BELOW_FT = 1700;
const ON_GROUND_BELOW_FT = 380;

const RANK: Readonly<Record<Threat, number>> = { other: 0, proximate: 1, ta: 2, ra: 3 };

export class TrafficComputer implements TrafficSensor {
  /** It hears nothing, or cannot: said on the display. */
  failed = false;
  private own: OwnAircraft | null = null;
  private followed: Followed[] = [];
  private switchedTo: 'off' | 'standby' | 'test' | 'on' = 'on';

  /** Begin again: the aircraft has been put somewhere else, or the simulator is another one. */
  clear(): void {
    this.followed = [];
    this.own = null;
  }

  select(mode: 'off' | 'standby' | 'test' | 'on'): void {
    this.switchedTo = mode;
  }

  /** So many seconds have passed, and this is where everybody is now. */
  step(seconds: number, own: OwnAircraft, others: readonly OtherInFlight[]): void {
    const before = new Map(this.followed.map((each) => [each.other.id, each]));
    this.own = own;
    this.followed = others.map((other) => this.judge(seconds, own, other, before.get(other.id)));
  }

  private judge(seconds: number, own: OwnAircraft, other: OtherInFlight, before: Followed | undefined): Followed {
    const distance = distanceNm(own.position, other.position);
    const relativeAltitudeFt = other.altitudeFt === null ? null : other.altitudeFt - own.altitudeFt;
    const hidden = distance > HEARD_NM || (relativeAltitudeFt !== null && Math.abs(relativeAltitudeFt) > HEARD_FEET) || onGround(own, other);
    const now = { other, distanceNm: distance, relativeAltitudeFt, hidden };
    if (hidden || own.onGround) return { ...now, threat: 'other', heldFor: 0 };
    if (other.told != null) return { ...now, threat: other.told, heldFor: 0 };
    // One whose motion is not known yet is judged by where it is, and not as if it stood still in one's way.
    const known = other.motionKnown !== false;
    const threat = threatOf(
      {
        distanceNm: distance,
        closingKt: known ? closingSpeed(own, other) : 0,
        relativeAltitudeFt,
        relativeClimbFpm: known ? other.verticalSpeedFpm - own.verticalSpeedFpm : 0,
      },
      thresholdsAt(own.altitudeFt, own.heightFt),
      this.switchedTo === 'on',
    );
    const heldFor = Math.max(0, (before?.heldFor ?? 0) - seconds);
    if (before !== undefined && RANK[threat] < RANK[before.threat] && heldFor > 0) return { ...now, threat: before.threat, heldFor };
    return { ...now, threat, heldFor: RANK[threat] >= RANK.ta ? ADVISORY_HELD_S : heldFor };
  }

  private get mode(): TrafficMode {
    if (this.switchedTo !== 'on') return this.switchedTo;
    if (this.failed) return 'failed';
    // On the ground the computer waits, and near it it gives no resolution advisories.
    if (this.own === null || this.own.onGround) return 'standby';
    return thresholdsAt(this.own.altitudeFt, this.own.heightFt).ra === null ? 'ta-only' : 'ta-ra';
  }

  private get watching(): boolean {
    return this.mode === 'ta-ra' || this.mode === 'ta-only';
  }

  /** The greatest threat there is, if it is one that a crew is told of. */
  get alert(): 'ta' | 'ra' | null {
    if (!this.watching) return null;
    const worst = this.followed.reduce((most, { threat }) => Math.max(most, RANK[threat]), 0);
    return worst === RANK.ra ? 'ra' : worst === RANK.ta ? 'ta' : null;
  }

  /** How many there are that a display can show, and how far the nearest of them is: near enough, and in the air. Whatever the display is switched to. */
  get near(): { count: number; nearestNm: number | null } {
    const distances = this.followed.filter(({ hidden }) => !hidden).map(({ distanceNm: distance }) => distance);
    return { count: distances.length, nearestNm: distances.length === 0 ? null : Math.min(...distances) };
  }

  /** What one of the aircraft is by the last judgement. */
  threatTo(id: number): Threat {
    return this.followed.find(({ other }) => other.id === id)?.threat ?? 'other';
  }

  read(): TrafficData {
    const { own, mode } = this;
    const headingTrue = own?.headingTrue ?? 0;
    if (mode === 'test') return { mode, headingTrue, targets: TEST_PATTERN };
    if (own === null || !this.watching) return { mode, headingTrue, targets: [] };
    const targets: TrafficTarget[] = [];
    for (const { other, distanceNm: distance, relativeAltitudeFt, hidden, threat } of this.followed) {
      if (hidden) continue;
      targets.push({
        id: other.id,
        distanceNm: distance,
        bearingRelative: wrap360(bearingTrue(own.position, other.position) - headingTrue),
        relativeAltitudeFt,
        trend: relativeAltitudeFt === null ? 'level' : other.verticalSpeedFpm > TREND_FPM ? 'up' : other.verticalSpeedFpm < -TREND_FPM ? 'down' : 'level',
        threat,
      });
    }
    return { mode, headingTrue, targets };
  }
}

/** One of each, as a traffic computer shows them in its self-test. */
const TEST_PATTERN: readonly TrafficTarget[] = [
  { id: -1, distanceNm: 2, bearingRelative: 90, relativeAltitudeFt: 200, trend: 'level', threat: 'ra' },
  { id: -2, distanceNm: 2, bearingRelative: 270, relativeAltitudeFt: -200, trend: 'up', threat: 'ta' },
  { id: -3, distanceNm: 3.6, bearingRelative: 33, relativeAltitudeFt: -1000, trend: 'down', threat: 'proximate' },
  { id: -4, distanceNm: 3.6, bearingRelative: 327, relativeAltitudeFt: 1000, trend: 'level', threat: 'other' },
];

/** Whether another aircraft stands on the ground that one's own is low over: the ground there is taken to be as high as it is here. */
function onGround(own: OwnAircraft, other: OtherInFlight): boolean {
  if (own.heightFt === null || own.heightFt >= LOOKS_FOR_GROUND_BELOW_FT || other.altitudeFt === null) return false;
  return other.altitudeFt - (own.altitudeFt - own.heightFt) < ON_GROUND_BELOW_FT;
}

/** How fast two aircraft come nearer to each other, in knots. */
function closingSpeed(own: OwnAircraft, other: OtherInFlight): number {
  const away = bearingTrue(own.position, other.position);
  const along = (trackTrue: number, speed: number): number => speed * Math.cos((turnAngle(away, trackTrue) * Math.PI) / 180);
  return along(own.trackTrue, own.groundSpeedKt) - along(other.trackTrue, other.groundSpeedKt);
}
