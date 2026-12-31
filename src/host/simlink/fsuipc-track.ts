/**
 * The direction in which the aircraft goes over the ground, from what FSUIPC
 * has of it.
 *
 * FSUIPC has no true track. It has the velocity along the earth's axes, which
 * its own list marks as never checked by its author, and of which no document
 * says whether north and east are positive; and the magnetic track of the
 * simulator's own GPS. A track with a wrong sign would have the unit steer to
 * the wrong side, so neither is taken on its word. Both are held against the
 * way that the aircraft's position really goes, which needs nobody's word:
 *
 *   - The velocity is used as long as it is as great as the ground speed. If
 *     the aircraft goes south, second after second, while the velocity says
 *     north, then this simulator counts that axis the other way, and from there
 *     on it is turned round. Each axis is judged for itself, and only while the
 *     aircraft goes along it well enough to tell.
 *   - What comes of the two has to go with the position as well. It does not
 *     where the axes are other ones than they should be, or where one is turned
 *     round and the aircraft hardly goes along it.
 *   - Where there is no such velocity, the GPS's track is used as long as it
 *     goes with the position.
 *   - Where that does not either, the way the position went in the last second.
 *   - An aircraft that stands has no track: it is given its heading.
 */

import { bearingTrue, turnAngle, wrap360 } from '../../core/geo/course.ts';
import type { Position } from '../../core/geo/position.ts';
import { distanceNm } from '../../core/geo/position.ts';

/** Where the track was taken from. */
export type TrackSource = 'velocity' | 'gps' | 'movement' | 'heading';

export interface Movement {
  position: Position;
  headingTrue: number;
  groundSpeedKt: number;
  /** Along the earth's axes, in feet a second: north-south and east-west. */
  velocity: { north: number; east: number };
  /** The track of the simulator's GPS, degrees true. Null: it has none. */
  gpsTrackTrue: number | null;
}

const FEET_PER_SECOND_PER_KNOT = 1.687_809_857;
/** Below this ground speed a direction of travel means nothing. */
const TRACK_FROM_KT = 1;
/** The velocity is believed if it is as great as the ground speed: to within so many knots, or this part of it. */
const VELOCITY_WITHIN_KT = 5;
const VELOCITY_WITHIN_PART = 0.05;
/** The way the position goes is taken over this long, and not over less than this distance. */
const LOOK_BACK_MS = 1000;
const LOOK_BACK_NM = 0.004;
/** An axis is judged only while the aircraft goes along it for at least this part of its speed: about 15 degrees off the other axis. */
const ALONG_AXIS = 0.25;
/** So many judgements more against an axis than for it, and it is turned round. */
const JUDGED = 10;
/** The velocity goes with the position if it is within this of it. A turn puts the way of half a second between them. */
const VELOCITY_WITHIN_DEG = 5;
/** And the GPS's track within this: it is newer or older by up to a second. */
const GPS_WITHIN_DEG = 15;

/** Which way an axis is counted: 1 as it should be, -1 the other way. */
class Axis {
  private score = 0;
  sign: 1 | -1 = 1;

  judge(agrees: boolean): void {
    this.score = Math.max(-JUDGED, Math.min(JUDGED, this.score + (agrees ? 1 : -1)));
    if (this.score === JUDGED) this.sign = 1;
    else if (this.score === -JUDGED) this.sign = -1;
  }
}

export class GroundTrack {
  private readonly north = new Axis();
  private readonly east = new Axis();
  /** The two of them together, and the GPS: `sign` is 1 as long as they go with the position. */
  private readonly both = new Axis();
  private readonly gps = new Axis();
  private past: Array<{ at: number; position: Position }> = [];
  private from: TrackSource = 'heading';

  /** Where the last track was taken from. */
  get source(): TrackSource {
    return this.from;
  }

  /** The axes that this simulator counts the other way, in words for the log. Empty where all is as it should be. */
  get turnedRound(): string[] {
    return [...(this.north.sign < 0 ? ['north-south'] : []), ...(this.east.sign < 0 ? ['east-west'] : [])];
  }

  /** The track, degrees true. `now` in milliseconds, from any beginning. */
  read({ position, headingTrue, groundSpeedKt, velocity, gpsTrackTrue }: Movement, now: number): number {
    const moved = this.moved(position, now);
    if (groundSpeedKt < TRACK_FROM_KT) return this.take('heading', headingTrue);

    const speed = Math.hypot(velocity.north, velocity.east) / FEET_PER_SECOND_PER_KNOT;
    const isSpeed = Number.isFinite(speed) && speed > 0 && Math.abs(speed - groundSpeedKt) <= Math.max(VELOCITY_WITHIN_KT, groundSpeedKt * VELOCITY_WITHIN_PART);
    if (isSpeed) {
      const size = speed * FEET_PER_SECOND_PER_KNOT;
      if (moved !== null) {
        const [north, east] = [Math.cos((moved * Math.PI) / 180), Math.sin((moved * Math.PI) / 180)];
        if (Math.abs(north) > ALONG_AXIS && Math.abs(velocity.north / size) > ALONG_AXIS) this.north.judge(north * velocity.north > 0);
        if (Math.abs(east) > ALONG_AXIS && Math.abs(velocity.east / size) > ALONG_AXIS) this.east.judge(east * velocity.east > 0);
      }
      const track = wrap360((Math.atan2(velocity.east * this.east.sign, velocity.north * this.north.sign) * 180) / Math.PI);
      if (moved !== null) this.both.judge(Math.abs(turnAngle(moved, track)) <= VELOCITY_WITHIN_DEG);
      if (this.both.sign > 0) return this.take('velocity', track);
    }

    if (gpsTrackTrue !== null) {
      if (moved !== null) this.gps.judge(Math.abs(turnAngle(moved, gpsTrackTrue)) <= GPS_WITHIN_DEG);
      if (this.gps.sign > 0) return this.take('gps', gpsTrackTrue);
    }
    return moved === null ? this.take('heading', headingTrue) : this.take('movement', moved);
  }

  private take(from: TrackSource, track: number): number {
    this.from = from;
    return wrap360(track);
  }

  /** The way from where the aircraft was a second ago. Null while it is not known, or as good as nothing. */
  private moved(position: Position, now: number): number | null {
    this.past.push({ at: now, position });
    // Kept is what is needed: the last place that is a second old, and what has come since.
    while (this.past.length > 2 && now - (this.past[1]?.at ?? now) >= LOOK_BACK_MS) this.past.shift();
    const before = this.past[0];
    if (before === undefined || now - before.at < LOOK_BACK_MS || now - before.at > 3 * LOOK_BACK_MS) return null;
    return distanceNm(before.position, position) < LOOK_BACK_NM ? null : bearingTrue(before.position, position);
  }
}
