/**
 * The built-in simulator: an aircraft in a world with ground, weather and other
 * aircraft.
 *
 * It is what the unit and the map gauge are tried with where there is no simulator.
 * The link that runs it (src/host/simlink/internal.ts) gives the unit what any
 * simulator gives, and the gauge hears its weather and its traffic over the same wires
 * as it would a real receiver's and a real traffic computer's.
 *
 * Pure and repeatable: whoever owns it moves time on with step().
 */

import type { Sensors } from '../bus/sensors.ts';
import { bearingTrue, windComponents, wrap360 } from '../geo/course.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';
import type { NavSource, WaypointRecord } from '../navdb/types.ts';
import { EMPTY_NAV_SOURCE } from '../navdb/types.ts';
import type { FlightModel } from '../sim/flight-model.ts';
import type { TerrainSource } from '../terrain/terrain.ts';
import { groundFeet, isWater, NO_TERRAIN, TerrainReader } from '../terrain/terrain.ts';
import type { Rate, WorldCommand, WorldState } from './control.ts';
import { SimFlight } from './flight.ts';
import type { TrafficDensity } from './traffic.ts';
import { Traffic } from './traffic.ts';
import type { WeatherKind } from './weather.ts';
import { Weather } from './weather.ts';

export interface WorldOptions {
  /** The number that chance begins from: the same number, the same sky. */
  seed?: number;
  weather?: WeatherKind;
  traffic?: TrafficDensity;
}

/** What the world is built on, which can change while it runs: another database is opened, a flight plan is made. */
export interface WorldGround {
  nav: NavSource;
  terrain: TerrainSource | null;
  /** The places of the active flight plan in order. */
  plan(): ReadonlyArray<{ ident: string; position: Position }>;
}

/** The airports near are looked up again after so many seconds. */
const LOOK_EVERY_S = 2;
/** The height of an airport counts this far round it. */
const FIELD_NM = 3;
const POINTS = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'] as const;

export class World {
  readonly flight: SimFlight;
  readonly weather: Weather;
  readonly traffic: Traffic;
  private ground: WorldGround = { nav: EMPTY_NAV_SOURCE, terrain: null, plan: () => [] };
  private terrain: TerrainReader | null = null;
  private speed: Rate = 1;
  private refused: string | null = null;
  /** The nearest airport, and when it was last looked for. */
  private field: WaypointRecord | null = null;
  private lookedAgo = Number.POSITIVE_INFINITY;

  constructor(model: FlightModel, options: WorldOptions = {}) {
    this.flight = new SimFlight(model);
    this.weather = new Weather(options.seed ?? 1, options.weather ?? 'clear');
    this.traffic = new Traffic((options.seed ?? 1) + 1, options.traffic ?? 'none');
  }

  get model(): FlightModel {
    return this.flight.model;
  }

  /** How many times as fast as the clock this world goes. */
  get rate(): Rate {
    return this.speed;
  }

  get sensors(): Sensors {
    return { traffic: this.traffic, weather: this.weather };
  }

  setGround(ground: Partial<WorldGround>): void {
    this.ground = { ...this.ground, ...ground };
    this.terrain = this.ground.terrain === null ? null : new TerrainReader(this.ground.terrain, 0);
    this.lookedAgo = Number.POSITIVE_INFINITY;
  }

  /** Move time on, by the clock of whoever runs it: the world goes on `rate` times as far. */
  step(clockSeconds: number): void {
    const { model } = this;
    if (model.paused || !(clockSeconds > 0)) return;
    const seconds = clockSeconds * this.speed;
    this.lookedAgo += clockSeconds;
    if (this.lookedAgo >= LOOK_EVERY_S) this.lookAround();
    this.flight.step(seconds, this.fieldFeet());
    this.moveSky(seconds);
  }

  /** The storms and the other aircraft go on, round the aircraft as it is now. */
  private moveSky(seconds: number): void {
    const { model } = this;
    const sample = model.sample();
    this.weather.step(seconds, sample.simTime ?? 0, model.position, sample.trackTrue, { fromTrue: model.windFromTrue, knots: model.windKt });
    this.traffic.step(seconds, {
      position: model.position,
      altitudeFt: sample.altitudeFt,
      heightFt: sample.heightFt,
      headingTrue: sample.headingTrue,
      trackTrue: sample.trackTrue,
      groundSpeedKt: sample.groundSpeedKt,
      verticalSpeedFpm: sample.verticalSpeedFpm ?? 0,
      onGround: sample.onGround === true,
    });
  }

  /** Find the nearest airport, what the compass is off by there, and how high the ground is. */
  private lookAround(): void {
    const { model } = this;
    this.lookedAgo = 0;
    this.field = this.ground.nav.nearestAirports(model.position, { most: 1, withinNm: 100, runwayFt: 0 })[0] ?? null;
    if (this.field?.variation !== undefined) model.variationEast = this.field.variation;
    if (model.onGround) return;
    model.groundFt = this.fieldFeet() ?? this.terrainHere()?.feet ?? 0;
  }

  /** The height of the airport the aircraft is over, or null. */
  private fieldFeet(): number | null {
    const { field, model } = this;
    return field !== null && distanceNm(field.position, model.position) <= FIELD_NM ? this.heightOf(field) : null;
  }

  /** How high an airport or a runway lies: as its record says, else as the ground there is known, else at sea level. */
  private heightOf({ elevation, position }: WaypointRecord): number {
    return elevation ?? this.terrainAt(position)?.feet ?? 0;
  }

  private terrainAt({ lat, lon }: Position): { feet: number; water: boolean } | null {
    const ground = this.terrain?.at(lat, lon) ?? NO_TERRAIN;
    return ground === NO_TERRAIN ? null : { feet: groundFeet(ground), water: isWater(ground) };
  }

  private terrainHere(): { feet: number; water: boolean } | null {
    return this.terrainAt(this.model.position);
  }

  /** Carry out what the page asked for. Whether it could be is in the state it is shown next. */
  command(command: WorldCommand): void {
    this.refused = this.carryOut(command);
  }

  private carryOut(command: WorldCommand): string | null {
    const { flight, model } = this;
    switch (command.do) {
      case 'pause':
        model.paused = command.on;
        return null;
      case 'rate':
        this.speed = command.rate;
        return null;
      case 'place':
        return this.place(command.at, command.on);
      case 'takeoff':
        return flight.takeOff() ? null : model.onGround ? 'The aircraft is taking off already.' : 'The aircraft is in the air. Put it on a runway first.';
      case 'aircraft':
        flight.setKind(command.kind);
        return null;
      case 'altitude':
        flight.setAltitude(command.feet);
        return null;
      case 'speed':
        flight.setSpeed(command.knots);
        return null;
      case 'heading':
        model.setHeadingBug(command.magnetic);
        return null;
      case 'heading-mode':
        flight.setHeadingMode(command.on);
        return null;
      case 'wind':
        model.windFromTrue = wrap360(command.fromTrue);
        model.windKt = command.knots;
        return null;
      case 'weather':
        this.weather.choose(command.kind);
        return null;
      case 'traffic':
        this.traffic.density = command.density;
        this.traffic.clear();
        return null;
      case 'intruder':
        return this.traffic.send(command.from) ? null : 'The aircraft has to be in the air and moving for another one to meet it.';
    }
  }

  private place(text: string, on: 'runway' | 'air'): string | null {
    const { flight, model } = this;
    const plan = this.ground.plan();
    const begins = plan[0];
    if (text === '' && begins === undefined) return 'The unit has no active flight plan to begin at. Type an identifier.';
    const [ident, runway] = text === '' ? [(begins as { ident: string }).ident] : text.split(' ');
    const near = text === '' ? (begins as { position: Position }).position : model.position;
    const found = this.ground.nav.find(ident as string, near)[0];
    if (found === undefined && text !== '') return this.ground.nav.info === null ? 'No navigation database is loaded, so no identifier can be looked up.' : `There is no ${ident} in the navigation database.`;
    const airport = found?.kind === 'airport' ? found : found?.airport !== undefined ? (this.ground.nav.find(found.airport, found.position).find((each) => each.kind === 'airport') ?? null) : null;
    let position = found?.position ?? (begins as { position: Position }).position;

    if (on === 'runway') {
      const thresholds = (airport?.continuation ?? []).filter((each) => each.kind === 'runway');
      // A runway that was named, or that the plan begins at; otherwise the longest, from the end that is into the wind.
      const wanted = runway ?? (found?.kind === 'runway' ? found.ident : undefined);
      const threshold = wanted === undefined ? this.bestRunway(thresholds) : thresholds.find((each) => each.ident === wanted || each.ident === `RW${wanted}` || each.ident === `RW0${wanted}`);
      if (threshold === undefined) return airport === null ? `${ident} is no airport. Put the aircraft in the air there, or type an airport.` : `${airport.ident} has no runway ${wanted ?? 'in the database'}.`;
      const direction = this.runwayDirection(threshold, thresholds);
      model.position = { ...threshold.position };
      if (airport?.variation !== undefined) model.variationEast = airport.variation;
      flight.park(direction, airport?.elevation ?? this.heightOf(threshold));
    } else {
      if (runway !== undefined && airport !== null) position = (airport.continuation ?? []).find((each) => each.ident === runway || each.ident === `RW${runway}`)?.position ?? position;
      // Towards the next waypoint, where the plan begins here.
      const at = plan.findIndex((each) => distanceNm(each.position, position) < 1);
      const next = at < 0 ? undefined : plan.slice(at + 1).find((each) => distanceNm(each.position, position) > 1);
      model.position = { ...position };
      model.onGround = false;
      this.lookAround();
      // Told to fly lower than this it would be on the ground at once, or in it.
      const lowest = model.groundFt + 1000;
      flight.fly(next === undefined ? model.headingTrue : bearingTrue(position, next.position), flight.altitudeFt >= lowest ? flight.altitudeFt : Math.ceil((lowest + 1000) / 500) * 500);
    }
    // A sky made round the place the aircraft was at is not the sky here.
    this.weather.clear();
    this.traffic.clear();
    this.lookAround();
    this.moveSky(0);
    return null;
  }

  /** The other end of a runway, where the data has it. */
  private otherEnd(threshold: WaypointRecord, all: readonly WaypointRecord[]): WaypointRecord | null {
    const named = /^RW(\d{2})([LCR]?)$/.exec(threshold.ident);
    if (named === null) return null;
    const other = `RW${String(((Number(named[1]) + 17) % 36) + 1).padStart(2, '0')}${{ L: 'R', R: 'L', C: 'C' }[named[2] as string] ?? ''}`;
    const end = all.find((each) => each.ident === other);
    return end !== undefined && distanceNm(end.position, threshold.position) > 0.05 ? end : null;
  }

  /** Which way a runway leads: to its other end, where the data has that, and otherwise as its number says. */
  private runwayDirection(threshold: WaypointRecord, all: readonly WaypointRecord[]): number {
    const end = this.otherEnd(threshold, all);
    if (end !== null) return bearingTrue(threshold.position, end.position);
    const number = Number(/^RW(\d{2})/.exec(threshold.ident)?.[1]);
    return Number.isNaN(number) ? this.model.headingTrue : wrap360(number * 10 + this.model.variationEast);
  }

  /** The longest runway, taken from the end that is into the wind. */
  private bestRunway(all: readonly WaypointRecord[]): WaypointRecord | undefined {
    const { windFromTrue, windKt } = this.model;
    const worth = (threshold: WaypointRecord): number => {
      const end = this.otherEnd(threshold, all);
      // A knot of headwind counts for less than the tenth of a mile two runways usually differ by.
      return (end === null ? 0 : distanceNm(end.position, threshold.position)) + windComponents(windFromTrue, windKt, this.runwayDirection(threshold, all)).head * 0.0005;
    };
    return [...all].sort((a, b) => worth(b) - worth(a))[0];
  }

  state(): WorldState {
    const { model, flight, field } = this;
    const sample = model.sample();
    const magnetic = (degreesTrue: number): number => wrap360(degreesTrue - model.variationEast);
    const { radar, now } = this.weather.read();
    const storm = this.weather.nearest(model.position);
    const other = this.traffic.nearest();
    const away = field === null ? 0 : distanceNm(field.position, model.position);
    const direction = field === null ? '' : (POINTS[Math.round(bearingTrue(field.position, model.position) / 45) % 8] as string);
    return {
      paused: model.paused,
      rate: this.speed,
      time: sample.simTime ?? 0,
      aircraft: {
        kind: flight.kind,
        phase: flight.phase,
        lat: sample.lat,
        lon: sample.lon,
        near: field === null ? '' : away < 1 ? `at ${field.ident}` : `${Math.round(away)} NM ${direction} of ${field.ident}`,
        altitudeFt: sample.altitudeFt,
        heightFt: sample.heightFt ?? 0,
        headingMag: sample.headingMag,
        trackMag: magnetic(sample.trackTrue),
        groundSpeedKt: sample.groundSpeedKt,
        tasKt: sample.tasKt ?? 0,
        verticalSpeedFpm: sample.verticalSpeedFpm ?? 0,
      },
      told: { altitudeFt: flight.altitudeFt, tasKt: flight.tasKt, bugMag: model.headingBugMag, headingMode: flight.inHeadingMode },
      wind: { fromTrue: model.windFromTrue, knots: model.windKt },
      weather: {
        kind: this.weather.scenario,
        storms: this.weather.stormCount,
        nearest: storm === null ? null : { distanceNm: storm.distanceNm, bearingMag: magnetic(storm.bearingTrue) },
        pictureAgeS: radar === null ? null : Math.max(0, (now - radar.issuedAt) / 1000),
      },
      traffic: {
        density: this.traffic.density,
        count: this.traffic.count,
        nearest: other === null ? null : { distanceNm: other.distanceNm, bearingMag: magnetic(other.bearingTrue), relativeAltitudeFt: other.relativeAltitudeFt },
        alert: this.traffic.alert,
      },
      terrain: this.terrainHere(),
      refused: this.refused,
    };
  }
}
