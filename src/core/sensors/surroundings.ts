/**
 * What there is round the aircraft in X-Plane or MSFS, for the wires of the map gauge: the
 * traffic computer and the weather receiver of an aircraft in a real simulator, as World is
 * of one in the built-in simulator.
 *
 * It is told what the simulator link delivers, in the order in which it comes: the user's
 * own aircraft many times a second, the others about once a second, rain a few places at a
 * time. It keeps nothing of a simulator that is gone.
 *
 * Pure: no Node, no browser. The time in the room is what the host says it is.
 */

import type { OtherAircraft, OwnshipSample, RainPoint } from '../sim/types.ts';
import { FlightClock } from './flight-clock.ts';
import { RadarMosaic } from './radar-mosaic.ts';
import { Tracks } from './tracks.ts';
import type { OwnAircraft } from './traffic-computer.ts';
import { TrafficComputer } from './traffic-computer.ts';

/** A simulator that is there and has said nothing of other aircraft for this long is not going to: the traffic computer has failed. */
export const NO_REPORT_MS = 10_000;

export class Surroundings {
  readonly traffic = new TrafficComputer();
  readonly weather = new RadarMosaic();
  private readonly tracks = new Tracks();
  private readonly clock = new FlightClock();
  private live = false;
  /** When the simulator was found, and when it last said something of other aircraft. */
  private heardAt = 0;
  private reports = 0;

  constructor() {
    this.traffic.failed = true;
  }

  /** The simulator is there, or it is not. */
  setLive(live: boolean, room: number): void {
    if (live === this.live) return;
    this.live = live;
    this.traffic.clear();
    this.tracks.clear();
    this.weather.clear();
    this.clock.clear();
    this.reports = 0;
    this.heardAt = room;
    this.traffic.failed = !live;
  }

  /** The user's own aircraft, as it is now. */
  ownship(sample: OwnshipSample, room: number): void {
    if (!this.live) return;
    const seconds = this.clock.read(sample.simTime, room, sample.paused) / 1000;
    this.traffic.failed = room - this.heardAt > NO_REPORT_MS;
    const own: OwnAircraft = {
      position: { lat: sample.lat, lon: sample.lon },
      altitudeFt: sample.altitudeFt,
      heightFt: sample.heightFt,
      headingTrue: sample.headingTrue,
      trackTrue: sample.trackTrue,
      groundSpeedKt: sample.groundSpeedKt,
      verticalSpeedFpm: sample.verticalSpeedFpm ?? 0,
      onGround: sample.onGround === true,
    };
    this.traffic.step(seconds, own, this.tracks.at({ flown: this.clock.at(room), room }));
    this.weather.step(sample.simTime ?? room, room, own.position);
  }

  /** Where the others are, all of them or some. Before anything is known of the user's own aircraft it says nothing. */
  others(others: readonly OtherAircraft[], room: number): void {
    if (!this.live || !this.clock.running) return;
    this.reports += 1;
    this.heardAt = room;
    this.tracks.hear(others, { flown: this.clock.at(room), room });
  }

  /** What falls at some places. */
  rain(points: readonly RainPoint[], room: number): void {
    if (this.live) this.weather.hear(points, room);
  }

  /** How many aircraft the simulator has beside the user's, in the air or not; null before it has said so. */
  get othersKnown(): number | null {
    return this.reports === 0 ? null : this.tracks.count;
  }
}
