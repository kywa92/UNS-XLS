/**
 * Other aircraft around the simulated one. Which of them is a threat the traffic computer
 * says (src/core/sensors/traffic-computer.ts), the same one that watches the traffic of a
 * real simulator.
 *
 * They fly straight, most of them level and some climbing or descending, and one that
 * has gone too far away gives way to another that comes in. An intruder can be sent on
 * purpose: it is put where it will meet the aircraft in a minute or so if nobody turns,
 * a few hundred feet above or below it, so that each symbol of the display can be seen.
 *
 * Pure and repeatable, as the flight model is.
 */

import type { Threat, TrafficData, TrafficSensor } from '../bus/sensors.ts';
import { advance, bearingTrue, wrap360 } from '../geo/course.ts';
import { distanceNm } from '../geo/position.ts';
import type { OtherInFlight, OwnAircraft } from '../sensors/traffic-computer.ts';
import { TrafficComputer } from '../sensors/traffic-computer.ts';
import { Chance } from './chance.ts';

export const TRAFFIC_DENSITIES = ['none', 'light', 'normal', 'heavy'] as const;
export type TrafficDensity = (typeof TRAFFIC_DENSITIES)[number];
const HOW_MANY: Readonly<Record<TrafficDensity, number>> = { none: 0, light: 6, normal: 14, heavy: 32 };

/** From where an intruder comes. `climbing`: from the side and from below, up through the aircraft's own height. */
export const INTRUDERS = ['ahead', 'left', 'right', 'behind', 'climbing'] as const;
export type Intruder = (typeof INTRUDERS)[number];

interface OtherAircraft extends OtherInFlight {
  altitudeFt: number;
  /** Where its climb or descent ends. */
  levelAtFt: number;
}

/** Beyond this one is forgotten, and another comes in. */
const GONE_NM = 44;
/** The seconds in which an intruder meets the aircraft. */
const MEETS_IN_S = 75;
/** An intruder is not sent below this height above the ground: the traffic computer would take it to stand there. */
const LOWEST_INTRUDER_FT = 600;

export class Traffic implements TrafficSensor {
  density: TrafficDensity;
  private readonly chance: Chance;
  private readonly computer = new TrafficComputer();
  private others: OtherAircraft[] = [];
  private own: OwnAircraft | null = null;
  private nextId = 1;

  constructor(seed: number = 1, density: TrafficDensity = 'none') {
    this.chance = new Chance(seed);
    this.density = density;
  }

  /** Begin again round a place: the aircraft has been put somewhere else. The display is empty at once, also in a pause. */
  clear(): void {
    this.others = [];
    if (this.own !== null) this.computer.step(0, this.own, []);
  }

  /** How many aircraft are about, and the greatest threat among them. */
  get count(): number {
    return this.others.length;
  }

  get alert(): 'ta' | 'ra' | null {
    return this.computer.alert;
  }

  select(mode: 'off' | 'standby' | 'test' | 'on'): void {
    this.computer.select(mode);
  }

  /** Time has passed, and the aircraft is now here. */
  step(seconds: number, own: OwnAircraft): void {
    this.own = own;
    const wanted = HOW_MANY[this.density];
    for (const other of this.others) this.move(other, seconds);
    this.others = this.others.filter((other) => distanceNm(own.position, other.position) < GONE_NM);
    // The first ones are all about at once; later ones come in from outside.
    const filling = this.others.length === 0;
    while (this.others.length < wanted) this.others.push(this.make(own, !filling));
    if (this.others.length > wanted + INTRUDERS.length) this.others.length = wanted + INTRUDERS.length;
    this.computer.step(seconds, own, this.others);
  }

  private move(other: OtherAircraft, seconds: number): void {
    other.position = advance(other.position, other.trackTrue, (other.groundSpeedKt * seconds) / 3600);
    if (other.verticalSpeedFpm === 0) return;
    const next = other.altitudeFt + (other.verticalSpeedFpm * seconds) / 60;
    if ((other.levelAtFt - next) * other.verticalSpeedFpm <= 0) {
      other.altitudeFt = other.levelAtFt;
      other.verticalSpeedFpm = 0;
    } else other.altitudeFt = next;
  }

  private make(own: OwnAircraft, fromOutside: boolean): OtherAircraft {
    const { chance } = this;
    const from = chance.between(0, 360);
    const position = advance(own.position, from, fromOutside ? chance.between(36, 42) : chance.between(7, 38));
    // Not lower than a pattern above the ground, and as high as the display can show and a bit more.
    const altitudeFt = Math.max(own.altitudeFt - (own.heightFt ?? own.altitudeFt) + 1500, own.altitudeFt + chance.spread() * 3500);
    const climbing = chance.next();
    const verticalSpeedFpm = climbing < 0.18 ? chance.between(700, 2200) : climbing > 0.82 ? -chance.between(700, 1800) : 0;
    const rounded = Math.round(altitudeFt / 100) * 100;
    return this.add({
      position,
      altitudeFt: rounded,
      // One that comes in from outside comes across, not away.
      trackTrue: fromOutside ? wrap360(from + 180 + chance.between(-70, 70)) : chance.between(0, 360),
      groundSpeedKt: altitudeFt > 10_000 ? chance.between(260, 470) : chance.between(110, 240),
      verticalSpeedFpm,
      levelAtFt: Math.max(1000, rounded + Math.sign(verticalSpeedFpm) * chance.between(2000, 7000)),
    });
  }

  private add(state: Omit<OtherAircraft, 'id'>): OtherAircraft {
    return { ...state, id: this.nextId++ };
  }

  /** Send an aircraft that will meet this one. False while it stands or hardly moves: there is nothing to meet. */
  send(kind: Intruder): boolean {
    const { own } = this;
    if (own === null || own.onGround || own.groundSpeedKt < 40) return false;
    const side = kind === 'left' ? 90 : kind === 'right' || kind === 'climbing' ? -90 : kind === 'ahead' ? 180 : 0;
    const trackTrue = wrap360(own.trackTrue + side);
    const groundSpeedKt = kind === 'behind' ? own.groundSpeedKt + 130 : Math.max(180, Math.min(420, own.groundSpeedKt));
    const meets = advance(own.position, own.trackTrue, (own.groundSpeedKt * MEETS_IN_S) / 3600);
    const position = advance(meets, trackTrue + 180, (groundSpeedKt * MEETS_IN_S) / 3600);
    const there = own.altitudeFt + (own.verticalSpeedFpm * MEETS_IN_S) / 60;
    const climb = kind === 'climbing' ? 1500 : 0;
    const lowDown = own.heightFt !== null && own.heightFt - 300 < LOWEST_INTRUDER_FT;
    const above = this.chance.next() < 0.5 || lowDown ? 300 : -300;
    const altitudeFt = kind === 'climbing' ? there - (climb * MEETS_IN_S) / 60 : there + above;
    // In front of the others, so that one of too many is never it.
    this.others.unshift(this.add({ position, altitudeFt, trackTrue, groundSpeedKt, verticalSpeedFpm: climb, levelAtFt: there + 4000 }));
    this.computer.step(0, own, this.others);
    return true;
  }

  /** The one nearest to the aircraft. */
  nearest(): { distanceNm: number; bearingTrue: number; relativeAltitudeFt: number; threat: Threat } | null {
    const { own } = this;
    if (own === null) return null;
    let found: { distanceNm: number; other: OtherAircraft } | null = null;
    for (const other of this.others) {
      const distance = distanceNm(own.position, other.position);
      if (found === null || distance < found.distanceNm) found = { distanceNm: distance, other };
    }
    return found === null ? null : { distanceNm: found.distanceNm, bearingTrue: bearingTrue(own.position, found.other.position), relativeAltitudeFt: found.other.altitudeFt - own.altitudeFt, threat: this.computer.threatTo(found.other.id) };
  }

  read(): TrafficData {
    return this.computer.read();
  }
}
