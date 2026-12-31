/**
 * The other aircraft of a simulator, followed from one report to the next.
 *
 * A report says where some or all of them are, about once a second, and no more is asked
 * of a simulator: how an aircraft moves is worked out from where it was, as a real traffic
 * computer does it. So it does not matter which simulator says a speed and which does not,
 * or says one that is wrong. Between two reports every aircraft goes on as it went, and one
 * that is missing from the reports is followed for a few seconds more.
 *
 * A single reading of a speed is not believed. A place that comes twice reads as standing
 * still, and one that is left out reads as twice as fast; so does a clock that is put right
 * by half a second. Either would be a collision course for an aircraft that flies along in
 * front of the user's. So how an aircraft moves is known when two readings one after the
 * other agree, and one that disagrees with what is known waits for the next to bear it out.
 *
 * There are two clocks. Movement goes by the time that is flown (flight-clock.ts), which
 * stands still in a pause and runs fast under time acceleration; how long nothing has been
 * heard goes by the time in the room.
 *
 * Pure: no Node, no browser.
 */

import { advance, bearingTrue, wrap360 } from '../geo/course.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';
import type { OtherAircraft } from '../sim/types.ts';
import type { OtherInFlight } from './traffic-computer.ts';

/** A moment on both clocks, in milliseconds. */
export interface Moment {
  flown: number;
  room: number;
}

/** Knots north and east, feet a minute up. */
interface Motion {
  north: number;
  east: number;
  climb: number;
}

/** Where an aircraft was, and when by the flown time. */
interface Fix {
  position: Position;
  altitudeFt: number | null;
  at: number;
}

interface Track {
  /** The last place it was reported at. */
  fix: Fix;
  /** From where its next speed is measured: two reports close together say nothing of one. */
  from: Fix;
  /** When it was last in a report. */
  heardAt: number;
  onGround: boolean;
  told: OtherAircraft['threat'];
  /** How it moves. Null until that is known. */
  motion: Motion | null;
  /** A reading that did not agree with that: the next one shows which is right. */
  doubted: Motion | null;
}

/** An aircraft that is no longer in the reports is followed for this long, by the clock in the room. */
const KEPT_MS = 3500;
/** Two reports closer together than this say nothing of a speed; farther apart than this they say nothing of the speed now. */
const SHORTEST_S = 0.4;
const LONGEST_S = 60;
/** An aircraft that would have had to fly faster than this was put somewhere else, or is another one under the same number. */
const FASTEST_KT = 2500;
/** Two readings agree when an aircraft can have changed the one into the other: so many knots in a second, three times the pull of the earth. */
const CHANGE_KT_PER_S = 60;
/** How much of each new speed is taken: the reports do not come evenly, and the positions of some simulators are coarse. */
const GAIN = 0.6;

const RAD = Math.PI / 180;

export class Tracks {
  private readonly tracks = new Map<number, Track>();

  clear(): void {
    this.tracks.clear();
  }

  /** How many aircraft are followed, those on the ground too. */
  get count(): number {
    return this.tracks.size;
  }

  /** A report has come: where these are, at this moment. Whoever is not in it has not been heard of just now. */
  hear(others: readonly OtherAircraft[], { flown, room }: Moment): void {
    for (const other of others) {
      const fix: Fix = { position: { lat: other.lat, lon: other.lon }, altitudeFt: other.altitudeFt, at: flown };
      const track = this.tracks.get(other.id);
      if (track === undefined || !isTheSame(track.fix, fix)) {
        this.tracks.set(other.id, { fix, from: fix, heardAt: room, onGround: other.onGround, told: other.threat, motion: null, doubted: null });
        continue;
      }
      track.fix = fix;
      track.heardAt = room;
      track.onGround = other.onGround;
      track.told = other.threat;
      measure(track, fix);
    }
  }

  /** Everybody who flies, as they are at this moment. Whoever has not been heard for too long is forgotten. */
  at({ flown, room }: Moment): OtherInFlight[] {
    const flying: OtherInFlight[] = [];
    for (const [id, track] of this.tracks) {
      if (room - track.heardAt > KEPT_MS) {
        this.tracks.delete(id);
        continue;
      }
      if (track.onGround) continue;
      const { fix, motion, told } = track;
      const { north, east, climb } = motion ?? { north: 0, east: 0, climb: 0 };
      const seconds = Math.min(LONGEST_S, Math.max(0, (flown - fix.at) / 1000));
      const groundSpeedKt = Math.hypot(north, east);
      const trackTrue = groundSpeedKt > 0 ? wrap360(Math.atan2(east, north) / RAD) : 0;
      flying.push({
        id,
        position: seconds > 0 && groundSpeedKt > 0 ? advance(fix.position, trackTrue, (groundSpeedKt * seconds) / 3600) : fix.position,
        altitudeFt: fix.altitudeFt === null ? null : fix.altitudeFt + (climb * seconds) / 60,
        trackTrue,
        groundSpeedKt,
        verticalSpeedFpm: climb,
        motionKnown: motion !== null,
        told,
      });
    }
    return flying;
  }
}

/** Whether an aircraft can have flown from the one place to the other. */
function isTheSame(before: Fix, now: Fix): boolean {
  const seconds = (now.at - before.at) / 1000;
  return seconds <= LONGEST_S && distanceNm(before.position, now.position) <= (FASTEST_KT * Math.max(1, seconds)) / 3600;
}

/** Work out how an aircraft moves, now that it is here. */
function measure(track: Track, now: Fix): void {
  const { from } = track;
  const seconds = (now.at - from.at) / 1000;
  if (seconds < SHORTEST_S) return;
  track.from = now;
  const speed = distanceNm(from.position, now.position) / (seconds / 3600);
  const direction = speed > 0 ? bearingTrue(from.position, now.position) * RAD : 0;
  const reading: Motion = {
    north: speed * Math.cos(direction),
    east: speed * Math.sin(direction),
    climb: from.altitudeFt === null || now.altitudeFt === null ? 0 : ((now.altitudeFt - from.altitudeFt) / seconds) * 60,
  };
  const agrees = (motion: Motion | null): motion is Motion =>
    motion !== null && Math.hypot(reading.north - motion.north, reading.east - motion.east) <= CHANGE_KT_PER_S * Math.max(1, seconds);
  const { motion, doubted } = track;
  if (agrees(motion)) {
    motion.north += (reading.north - motion.north) * GAIN;
    motion.east += (reading.east - motion.east) * GAIN;
    motion.climb += (reading.climb - motion.climb) * GAIN;
    track.doubted = null;
  } else if (agrees(doubted)) {
    track.motion = reading;
    track.doubted = null;
  } else track.doubted = reading;
}
