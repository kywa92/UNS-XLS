/**
 * Shared system state that pages read and write: the unit's clock, its
 * position, what the simulator link delivers, the flight plans, the leg being
 * flown, what steers along it and whether the unit moves the heading bug, the
 * waypoint stores, and the message lists that drive the MSG lamp.
 */

import { SAME_SPOT_NM } from '../fpl/legs.ts';
import type { PlanId, PlanProcedures, PlanWaypoint } from '../fpl/plans.ts';
import { FlightPlans, PILOT_WAYPOINT_CAPACITY, STORED_PLAN_COUNT } from '../fpl/plans.ts';
import type { PortablePlan } from '../fpl/portable.ts';
import { planFromPortable } from '../fpl/transfer.ts';
import type { HoldingPattern } from '../fpl/shapes.ts';
import { wrap360 } from '../geo/course.ts';
import type { Path } from '../geo/path.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';
import type { ApproachPhase, Scale } from '../guidance/approach.ts';
import { approachPhase, ARMED_WITHIN_NM, interceptLimitDeg, scaleOf } from '../guidance/approach.ts';
import type { Disengaged } from '../guidance/coupling.ts';
import { Coupling } from '../guidance/coupling.ts';
import { mostHoldingTasKt } from '../guidance/holding.ts';
import { TurnLearner } from '../guidance/learned.ts';
import type { InFlight } from '../guidance/maneuver.ts';
import { BugProbe } from '../guidance/probe.ts';
import { turnShape } from '../guidance/procedure-turn.ts';
import { Steering } from '../guidance/steering.ts';
import type { LegChangeMode, LegOutcome, NoAutoChange, Underway } from '../guidance/tracker.ts';
import { LegTracker } from '../guidance/tracker.ts';
import { DEFAULT_TURN_PROFILE, settleSeconds, turnBankDeg } from '../guidance/turn.ts';
import type { HeadingVector, Meeting } from '../guidance/vector.ts';
import { meetingOf, outlook } from '../guidance/vector.ts';
import { CALM, windFrom } from '../guidance/wind.ts';
import type { NavSource, WaypointRecord } from '../navdb/types.ts';
import { EMPTY_NAV_SOURCE } from '../navdb/types.ts';
import { Loading } from '../planning/loading.ts';
import type { Surroundings } from '../planning/trip.ts';
import { TripPlan } from '../planning/trip.ts';
import { SimFeed } from '../sim/feed.ts';
import { FlightTimes } from '../sim/flight-times.ts';
import type { SteeringPanelState } from '../sim/panel.ts';
import type { ProfileTurns } from '../sim/profile.ts';
import type { LinkCapabilities, LinkInfo, LinkState, LinkStatus, OwnshipSample, SlowState } from '../sim/types.ts';
import { checkOwnshipSample, checkSlowState, toMagnetic, variationEast } from '../sim/types.ts';
import type { RecordedLeg } from '../sim/unit-lines.ts';
import { PlanStepper } from './plan-step.ts';
import type { Color, LampState } from './screen.ts';

export type MessageKind = 'action' | 'advisory';

export interface SystemMessage {
  id: string;
  text: string;
  /** A second line below the first: what the pilot can do about it. */
  more?: string;
  /** Action-required messages keep the MSG lamp lit until they are resolved. */
  kind: MessageKind;
  /** Whether a new message of this type makes the MSG lamp flash. */
  lamp: boolean;
  /** Yellow for things that need attention, green for status. */
  color: Color;
  /** Not yet seen on the SYSTEM MESSAGES page. */
  isNew: boolean;
  /** Said once: gone when SYSTEM MESSAGES has shown it. */
  once?: boolean;
}

/**
 * The state of a position sensor, as SENSOR MESSAGES lists it. UNS-XLS has one
 * sensor, the simulator link.
 */
export interface SensorMessage {
  /** Name of the sensor: `SIM`. */
  sensor: string;
  /** `NAV RDY`, `NO NAV` or `LINK FAIL`. */
  text: string;
  color: Color;
  /** Whether this state makes the MSG lamp flash when it appears. Of the three, only LINK FAIL does. */
  lamp: boolean;
  /** Not yet seen on the message pages. */
  isNew: boolean;
}

/**
 * How a direct-to went. `no-position`: the unit does not know where it is, so there is nowhere to go direct
 * from. `full`: the active plan has no room for a waypoint that it does not have. `approach-canceled`: the
 * direct-to was made, and the active plan no longer holds its approach because of it.
 */
export type DirectOutcome = LegOutcome | 'no-position' | 'approach-canceled';

/**
 * Why the heading bug is not tried, when the pilot asks for the test. `no-bug`: the connection cannot set it.
 * `not-live`: nothing is heard of the aircraft. `paused`: the simulator is paused, and may not take a command.
 * `steering`: the unit steers, or waits to; it is stopped first. `unit-off`: the unit is not switched on.
 */
export type ProbeRefusal = 'no-bug' | 'not-live' | 'paused' | 'steering' | 'unit-off';

/**
 * What is wrong with a heading that is to meet a leg. `beyond`: it meets the leg's course behind its waypoint. `no-course`: it does not
 * meet it. `no-arc`: it does not meet the arc between its two ends.
 */
export type InterceptFault = 'beyond' | 'no-course' | 'no-arc';

/** Why the aircraft is not made to fly beside its leg. `approach`: an approach is armed. `maneuver`: it flies a pattern or a turn. */
export type BesideRefusal = 'no-leg' | 'approach' | 'maneuver';

/** What taking in a flight plan of another program gave: which plan it is now, and what there is to say about it. */
export type PlanImport = { ok: true; plan: PlanId; notes: string[] } | { ok: false; reason: string };

export const APP_NAME = 'UNS-XLS';
export const APP_VERSION = '0.1.0';

export { PILOT_WAYPOINT_CAPACITY };

/** The id of the line on SYSTEM MESSAGES that says what the navigation database is. */
const DATABASE_MESSAGE = 'NDB';
/** The two lines about the leg being flown: no leg change will come by itself, and one is thirty seconds away. */
const NO_AUTO_MESSAGE = 'NO_AUTO_LEG_CHG';
const ALERT_MESSAGE = 'WPT_ALERT';
/** The two lines about the steering: the unit works out no heading, and the unit has let go of the heading bug by itself. */
const STRG_INVALID_MESSAGE = 'STRG_INVALID';
const STRG_DISENGAGED_MESSAGE = 'STRG_DISENGAGED';
/** How far the approach has come, and that the aircraft flies too fast for the airspace of a holding pattern or of a procedure turn. */
const APPROACH_MESSAGE = 'APRCH';
const APPROACH_WORDS: Readonly<Record<ApproachPhase, string>> = { armed: 'APRCH ARMED', next: 'APRCH NEXT', active: 'APRCH ACTIVE' };
const HOLDING_SPEED_MESSAGE = 'HIGH_HOLDING_SPD';
const TURN_SPEED_MESSAGE = 'HIGH_PROC_TURN_SPD';
/** The line about a heading that does not lead to the leg it is to meet, in the words of SYSTEM MESSAGES. */
const INTERCEPT_MESSAGE = 'INTERCEPT';
const INTERCEPT_WORDS: Readonly<Record<InterceptFault, string>> = { beyond: 'INTERCEPT PAST FIX', 'no-course': 'NO COURSE INTERCEPT', 'no-arc': 'NO ARC INTERCEPT' };
/** What is said of a heading changes when it has been otherwise for this long: a gust is no news. */
const INTERCEPT_NEWS_MS = 3000;
/** The speed for a procedure turn is looked at from this long before it on, in seconds. */
const TURN_SPEED_SECONDS = 180;
/** Either of the two messages about speed goes when the aircraft is this many knots below what brought it. */
const SPEED_SLACK_KT = 3;
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/** The simulator's time is taken for the unit's only if it is a date a flight could be made on. */
const EARLIEST_CLOCK = Date.UTC(1900, 0, 1);
const LATEST_CLOCK = Date.UTC(2200, 0, 1);

export interface SystemOptions {
  /**
   * The host's clock in milliseconds: what everything is timed by (a held key, how fresh a sample is,
   * the steps of the heading bug, the second the pilot's hand is given). It must never go back.
   */
  now: () => number;
  /**
   * The time of day in milliseconds since the Unix epoch, for the unit's own clock. Left out: `now`,
   * which then has to count from the Unix epoch. The host gives the two apart, because the computer's
   * time of day can be set back and nothing that is timed may notice.
   */
  wallNow?: () => number;
  /** The navigation database. Defaults to an empty one. */
  nav?: NavSource;
  /** The stored flight plans kept from the last time the unit ran, by number. Defaults to none. */
  storedPlans?: ReadonlyMap<number, readonly PlanWaypoint[]>;
  /** What those plans remember of a departure, an arrival and an approach, by number. */
  storedProcedures?: ReadonlyMap<number, PlanProcedures>;
}

export class SystemState {
  /** The navigation database identifiers are looked up in. */
  nav: NavSource;

  /** The stored flight plans and the active one. */
  readonly plans: FlightPlans;
  /** What the simulator link delivers, and the state of the link. */
  readonly sim: SimFeed;
  /** Takeoff and landing times, worked out from the simulator's on-ground flag. */
  readonly flight = new FlightTimes();
  /** Fuel and weights, as the pilot gave them on FUEL STATUS and AIRCRAFT WEIGHT. */
  readonly loading: Loading;
  /** The leg that TRIP PLAN and FUEL PLAN reckon with. */
  readonly trip = new TripPlan();
  /** The leg being flown: which it is, and when the next one takes its place. */
  readonly tracker: LegTracker;
  /** The flight plan a map gauge shows in its PLAN view, and the waypoint the pilot has stepped to. */
  readonly stepper: PlanStepper;
  /** What steers along the leg: the heading to hold, or why there is none. */
  readonly steering: Steering;
  /** Whether the unit moves the aircraft's heading bug. Never unless the pilot has said so. */
  readonly coupling = new Coupling();

  /** Identifier entered or confirmed on the INITIALIZATION page. */
  initIdent: string | null = null;
  /**
   * The unit's position: the aircraft's present position while the simulator
   * link is live, otherwise the last one known (from the simulator or from
   * initialization), or null if there has never been one.
   */
  position: Position | null = null;
  /** True once the INITIALIZATION page has been completed. It cannot be recalled after that. */
  initialized = false;
  /**
   * True while the unit is switched on and past its self test: the CDU says. A unit that is not
   * steers nothing and tries no heading bug, and the steering panel says why.
   */
  powered = false;

  private readonly hostNow: () => number;
  private readonly wallNow: () => number;
  /** Unit time minus host time. Set by DATE and GMT entries; simulator time drives it while a simulator is linked. */
  private clockOffsetMs = 0;
  private messages: SystemMessage[] = [];
  private sensor: SensorMessage | null = null;
  /** The link state the messages were last worked out for. */
  private messagesFor: LinkState | null = null;
  /** Why the unit last said that no leg change will come by itself, or null if it does not say so. */
  private noAutoFor: NoAutoChange | null = null;
  /** Why the unit last said that it has let go of the heading bug, or null if it has not said so. */
  private disengagedFor: Disengaged | null = null;
  /** How far the approach of the active plan has come. */
  private phase: ApproachPhase | null = null;
  /** What the unit says of the heading that is to meet the leg. Before the first look at one that was just typed: nothing yet. */
  private interceptSaid: InterceptFault | null | undefined = null;
  /** The way that it was said of. */
  private interceptOf: Path | null = null;
  /** What it would say now, if that is something else, and since when. */
  private interceptNews: { fault: InterceptFault | null; since: number } | null = null;
  /** Where the airport of that approach is, once it has been looked up in the navigation data in use. */
  private approachPlace: { nav: NavSource; airport: string; position: Position | null } | null = null;
  /** The airport of the last approach that was armed or further on, until the aircraft is farther from it than that. */
  private terminalAround: Position | null = null;
  /** What the aircraft shows of how its autopilot turns. */
  private readonly learner = new TurnLearner();
  /** Where the figures that the turns are reckoned with come from: the usual ones, the aircraft's profile, or the aircraft's own turns. */
  private turnsFrom: SteeringPanelState['turnsFrom'] = 'usual';
  /** The test of the heading bug that the pilot can ask for on the steering panel. */
  private readonly probe = new BugProbe();
  /** The turn figures of the aircraft's profile, if it gives any. */
  private profileTurns: ProfileTurns | null = null;
  /** Whoever sets the heading bug in the simulator: the host gives this, for a link that can. */
  private bugOut: ((magneticDegrees: number) => void) | null = null;
  private readonly pilotWaypoints = new Map<string, Position>();

  constructor(options: SystemOptions) {
    this.hostNow = options.now;
    this.wallNow = options.wallNow ?? options.now;
    this.nav = options.nav ?? EMPTY_NAV_SOURCE;
    this.plans = new FlightPlans(options.storedPlans, options.storedProcedures);
    this.sim = new SimFeed(options.now);
    this.loading = new Loading(options.now);
    this.tracker = new LegTracker(this.plans);
    this.stepper = new PlanStepper(this.plans, () => this.tracker.leg?.toIndex ?? 0);
    this.steering = new Steering(this.tracker);
    // After the tracker, which has then brought its leg into line with the plan.
    this.plans.onActiveChange(() => {
      this.refreshLeg();
      this.refreshApproach();
    });
  }

  /**
   * Reset to the state the unit has right after power-up. The clock and the
   * stored flight plans survive; the active flight plan does
   * not, and of the pilot's own waypoints only those that a stored plan uses.
   * Fuel and weights survive and are to be verified again; the fuel flow, the
   * manual ground speed and the leg of the planning pages do not survive, and
   * neither does the leg being flown: leg changes are automatic again.
   * The unit does not move the heading bug until the pilot says so again.
   * The simulator link is not the unit's to switch off: what it delivers is
   * picked up again at once.
   */
  powerUp(): void {
    this.plans.powerUp();
    this.tracker.powerUp();
    this.phase = null;
    this.terminalAround = null;
    this.interceptSaid = null;
    this.interceptNews = null;
    this.noAutoFor = null;
    this.coupling.powerUp();
    this.steering.reset();
    this.loading.powerUp();
    this.trip.powerUp();
    this.pilotWaypoints.clear();
    for (const [ident, position] of this.plans.pilotWaypoints()) this.pilotWaypoints.set(ident, position);
    this.initIdent = null;
    this.position = null;
    this.initialized = false;
    this.messages = [];
    this.sensor = null;
    this.messagesFor = null;
    this.flight.reset();
    this.postMessage({ id: 'ENTRY_REQUIRED', text: 'ENTRY REQUIRED', kind: 'action', lamp: true, color: 'yellow' });
    const last = this.sim.ownship;
    if (last) this.position = { lat: last.lat, lon: last.lon };
    this.refreshSim();
    this.refreshDatabase();
    this.refreshSteering();
  }

  // ---------------------------------------------------------------- database

  /** Another navigation database takes the place of the one in use: an import has finished, or the user chose a file. */
  setNav(nav: NavSource): void {
    this.nav = nav;
    this.refreshDatabase();
  }

  /**
   * Bring the database line of SYSTEM MESSAGES into line with the database and
   * the date. It reads as `NDB- WW EXP 31MAY`: what
   * the data covers (`WW` is the whole world) and the day it runs out. It turns
   * yellow and flashes the MSG lamp when the date is outside the data's 28 days.
   * Returns true if something changed.
   */
  refreshDatabase(): boolean {
    const line = this.databaseLine();
    const shown = this.messages.find((m) => m.id === DATABASE_MESSAGE);
    if (line === null) {
      if (!shown) return false;
      this.clearMessage(DATABASE_MESSAGE);
      return true;
    }
    if (shown && shown.text === line.text && shown.color === line.color) return false;
    this.clearMessage(DATABASE_MESSAGE);
    this.postMessage({ id: DATABASE_MESSAGE, text: line.text, kind: 'advisory', lamp: line.color === 'yellow', color: line.color });
    return true;
  }

  private databaseLine(): { text: string; color: Color } | null {
    const info = this.nav.info;
    if (info === null) return null;
    const covers = /^[A-Z]{2}$/.test(info.coverage) ? info.coverage : 'WW';
    const day = (isoDate: string | null): number | null => {
      const time = isoDate === null ? Number.NaN : Date.parse(`${isoDate}T00:00:00Z`);
      return Number.isFinite(time) ? time : null;
    };
    const expires = day(info.expires);
    if (expires === null) {
      // Data that does not say when it runs out is named by its cycle.
      return { text: `NDB- ${covers} CYC ${info.cycle.replace(/[^0-9A-Z]/g, '').slice(0, 4)}`, color: 'green' };
    }
    const date = new Date(expires);
    const text = `NDB- ${covers} EXP ${String(date.getUTCDate()).padStart(2, '0')}${MONTHS[date.getUTCMonth()] ?? ''}`;
    const today = this.unitNow();
    const begins = day(info.effective);
    const inForce = today < expires && (begins === null || today >= begins);
    return { text, color: inForce ? 'green' : 'yellow' };
  }

  // -------------------------------------------------------------- simulator

  /**
   * The unit is attached to a simulator link, or to none. Another link is
   * another aircraft as far as the unit can tell, so the flight times of the
   * one before do not carry over.
   */
  simAttach(info: LinkInfo | null): void {
    this.sim.attach(info);
    this.flight.reset();
    this.tracker.detached();
    // Another aircraft: it is not steered until the pilot says so, and how it turns is not known.
    const bug = info?.headingBug;
    this.coupling.attach(bug === 'whole-degrees' || bug === 'fractional' ? bug : null, info?.headingBugShown !== false);
    this.probe.reset();
    this.steering.reset();
    this.learner.reset();
    this.profileTurns = null;
    this.tracker.useProfile(DEFAULT_TURN_PROFILE);
    this.turnsFrom = 'usual';
    this.refreshSim();
    this.refreshLeg();
    this.refreshApproach();
    this.refreshSteering();
  }

  /**
   * The host says what the link can do with the heading bug now: the link has found out, or the
   * aircraft has another profile. A change is another way to the bug: the unit does not steer until
   * the pilot says so again, and what the simulator showed of the bug before is forgotten.
   */
  simBug(headingBug: LinkCapabilities['headingBug'], shown: boolean): void {
    const resolution = headingBug === 'none' ? null : headingBug;
    if (resolution === this.coupling.bug && shown === this.coupling.watched) return;
    this.coupling.attach(resolution, shown);
    this.probe.reset();
    this.refreshSteering();
  }

  /**
   * The aircraft's profile has been chosen, or another one has: how its autopilot turns, where the
   * profile says. Another profile is to the unit another aircraft: it is not steered until the pilot
   * says so, and what the aircraft before showed of its turns and of its bug is forgotten. Null: no
   * profile applies (no simulator that has any).
   */
  simAircraft(profile: { turns: ProfileTurns | null } | null): void {
    this.profileTurns = profile?.turns ?? null;
    this.anotherAircraft();
    this.refreshSteering();
  }

  simStatus(status: LinkStatus, info?: LinkInfo): void {
    const before = this.sim.link;
    // An aircraft had been heard of through the link as it was: one sample of it is enough.
    const hadAircraft = this.sim.lastOwnship !== null;
    this.sim.acceptStatus(status, info);
    // A link that looks for any simulator has gone over to another one than it had: through another connection, and
    // for all the unit knows to another simulator on the network. That is another aircraft. It is not steered until
    // the pilot says so, and what the one before showed of its turns and of its bug does not hold. (The first
    // simulator such a link finds is not another: there was none before it.)
    const now = this.sim.link;
    if (hadAircraft && before !== null && now !== null && (before.kind !== now.kind || before.label !== now.label)) {
      this.anotherAircraft();
      // The heading was given to the aircraft before.
      this.tracker.leaveHeading();
      this.refreshLeg();
      this.refreshSteering();
    }
    this.refreshSim();
  }

  /** Another aircraft than before, on the link that is attached: nothing of the last one is kept but its profile's turn figures. */
  private anotherAircraft(): void {
    this.coupling.attach(this.coupling.bug, this.coupling.watched);
    this.probe.reset();
    this.learner.reset();
    const turns = this.profileTurns;
    this.tracker.useProfile(turns === null ? DEFAULT_TURN_PROFILE : { ...turns });
    this.turnsFrom = turns === null ? 'usual' : 'profile';
  }

  /**
   * A sample of the aircraft's state has arrived: position, clock and flight
   * times follow it. Returns false if the sample was refused.
   *
   * A link reads these numbers off a network or out of a file, so each is
   * held to what is possible before anything is made of it, whichever link it
   * came from. A latitude of 200, a speed of ten to the thirty-eighth or a
   * time that is no date would otherwise end up on the screen, or in the
   * unit's clock for good.
   */
  simOwnship(given: OwnshipSample): boolean {
    // A time that is no date a flight could be made on is not taken for the time. The rest of the
    // sample may still be good: the unit then keeps its own clock and follows the aircraft.
    const time = given.simTime;
    const timeIsPlausible = typeof time === 'number' && time >= EARLIEST_CLOCK && time <= LATEST_CLOCK;
    const sample = checkOwnshipSample(timeIsPlausible ? given : { ...given, simTime: null });
    if (sample === null) return false;
    this.sim.acceptOwnship(sample);
    this.refreshSim();
    if (this.sim.ownship !== sample) return true; // the link is not live: the sample is kept but not used
    this.position = { lat: sample.lat, lon: sample.lon };
    if (sample.simTime !== null) this.clockOffsetMs = sample.simTime - this.wallNow();
    if (sample.onGround !== null) {
      const before = this.flight.takeoffAt;
      this.flight.update(sample.onGround, this.unitNow(), this.hostNow());
      // A leg that was made before the takeoff comes from its FROM waypoint from the takeoff on.
      if (this.flight.takeoffAt !== null && this.flight.takeoffAt !== before) this.tracker.departed(this.flight.takeoffAt);
    }
    // The wind first: where the turn to the next leg begins is reckoned with it.
    const hostNow = this.hostNow();
    this.steering.observe(sample, hostNow);
    if (this.steering.takeJump()) {
      // The aircraft was put somewhere else: what the bug was doing, the turn it was in and the pattern it flew do not carry over.
      this.coupling.jumped();
      this.learner.reset();
      this.tracker.jumped(this.position, this.unitNow(), this.underway());
    }
    this.tracker.update(
      {
        position: this.position, groundSpeedKt: sample.groundSpeedKt, onGround: sample.onGround, trackTrue: sample.trackTrue, air: this.steering.air, bankDeg: sample.bankDeg,
        headingMag: sample.headingMag, headingTrue: sample.headingTrue, steered: this.coupling.state === 'active',
      },
      this.unitNow(),
    );
    this.refreshLeg();
    this.refreshApproach();
    this.refreshSpeeds(sample);
    this.steer(sample, hostNow);
    return true;
  }

  /** The slow state has arrived. Returns false if it was refused, for the same reason a sample is. */
  simSlow(given: SlowState): boolean {
    const state = checkSlowState(given);
    if (state === null) return false;
    this.sim.acceptSlow(state);
    // Where the simulator has the heading bug: the pilot's hand on it is seen here, and so is whether the aircraft took a test.
    if (this.sim.link !== null) {
      const hostNow = this.hostNow();
      this.coupling.readBack(state.autopilot.headingBugMag, hostNow);
      const back = this.probe.readBack(state.autopilot.headingBugMag, hostNow);
      if (back !== null) this.bugOut?.(back);
    }
    return true;
  }

  // ------------------------------------------------------------ the steering

  /**
   * The heading for the leg as it is now, and, if the pilot has the unit steer, the heading bug moved
   * to it. What the aircraft shows of its turns while the unit steers it goes into the reckoning of
   * the turns to come.
   */
  private steer(sample: OwnshipSample, hostNow: number): void {
    this.steering.useInterceptLimit(interceptLimitDeg(this.phase, this.tracker.maneuver !== null));
    this.steering.steer(sample);
    const autopilot = this.sim.slow?.autopilot ?? null;
    // No command to an aircraft that the simulator has not spoken of since the link came (back): it may be another
    // one than before, with another way to its bug. The unit waits, a second at the most with a link that is well.
    const follow = settleSeconds(this.steering.air?.tasKt ?? sample.tasKt ?? sample.groundSpeedKt, this.tracker.turnProfile);
    const bug = this.coupling.update(this.sim.heardSinceLive ? this.steering.command : null, sample, autopilot, hostNow, follow);
    if (bug !== null) this.bugOut?.(bug);

    // How the autopilot turns, from every turn it flies in heading mode. The bug is where the unit put it, or, while the
    // unit moves none, where the simulator shows it: the pilot's turns say the same of the autopilot as the unit's.
    // An aircraft with a panel of its own often does not say what its autopilot does. While the unit steers it, the turn
    // itself is asked: one that was not flown to the unit's bug is like no turn on paper, and teaches nothing.
    const says = autopilot?.engaged === true && autopilot.headingMode === true;
    const silent = autopilot !== null && autopilot.engaged !== false && autopilot.headingMode !== false && this.coupling.bugMag !== null;
    const flown = (says || silent) && !sample.paused && this.sim.heardSinceLive;
    const bugMag = flown ? (this.coupling.bugMag ?? autopilot?.headingBugMag ?? null) : null;
    const learned = this.learner.observe(sample, bugMag, this.coupling.trimDeg, hostNow / 1000, this.tracker.turnProfile);
    if (learned !== null) this.tracker.useProfile(learned);
    // An aircraft that turns just as was reckoned has shown that as well. One that turns as its profile says goes on going by its profile.
    if (learned !== null || (this.learner.showed && this.turnsFrom === 'usual')) this.turnsFrom = 'aircraft';
    this.refreshSteering();
  }

  /** The host says who sets the heading bug in the simulator, or that nobody can. */
  onHeadingBug(listener: ((magneticDegrees: number) => void) | null): void {
    this.bugOut = listener;
  }

  /**
   * The pilot has the unit steer, or has it stop. False where the simulator connection cannot set
   * the heading bug: the unit then cannot steer through it.
   */
  setSteering(on: boolean): boolean {
    if (on && !this.coupling.engage()) return false;
    if (!on) this.coupling.disengage();
    // A test of the bug that is under way is over: the bug is the steering's now. It goes back where the pilot had
    // it first, so that a unit which only waits to steer leaves the bug as it found it.
    if (on) this.endProbe();
    this.refreshSteering();
    return true;
  }

  /**
   * The pilot has the unit try the heading bug: it is moved a few degrees, and put back when the
   * simulator has shown it there, or has not for three seconds (src/core/guidance/probe.ts). What
   * came of it is on the steering panel. Returns why the test was not made, or null.
   */
  probeBug(): ProbeRefusal | null {
    const resolution = this.coupling.bug;
    if (resolution === null) return 'no-bug';
    const ownship = this.sim.ownship;
    if (ownship === null) return 'not-live';
    if (ownship.paused) return 'paused';
    if (this.coupling.state !== 'off') return 'steering';
    // Asked again while a test runs, or before the simulator has shown the bug back from the last one: the one test goes on.
    if (this.probe.busy(this.hostNow())) return null;
    const heading = this.probe.start(this.coupling.watched ? (this.sim.slow?.autopilot.headingBugMag ?? null) : null, resolution, this.hostNow());
    if (heading !== null) this.bugOut?.(heading);
    return null;
  }

  /**
   * A test of the heading bug that is under way is given up, and the bug put back by the way it was
   * moved. For whoever is about to change that way or to take the bug: the steering, another aircraft
   * profile, the end of the connection. It has to be called while the way is still there. No verdict
   * comes of a test that was given up. Returns true if one was under way.
   */
  endProbe(): boolean {
    const back = this.probe.cancel(this.hostNow());
    if (back === null) return false;
    this.bugOut?.(back);
    return true;
  }

  /** Time goes by for a test of the heading bug. Returns true if something changed. */
  tickProbe(): boolean {
    if (!this.probe.running) return false;
    if (this.sim.state !== 'live') {
      this.probe.cancel(this.hostNow());
      return true;
    }
    const back = this.probe.tick(this.hostNow());
    if (back === null) return false;
    this.bugOut?.(back);
    return true;
  }

  /**
   * Bring the two messages about the steering into line with it. `STRG INVALID` stands for as long as
   * the unit works out no heading, coupled or not, and never lights the lamp.
   * `STRG DISENGAGED` is this unit's own: it has let go of the heading bug without being told to. It
   * flashes the lamp, and is gone once the page has shown it or the pilot has the unit steer again.
   */
  refreshSteering(): void {
    const invalid = this.steering.fault !== null;
    const shown = this.messages.some((m) => m.id === STRG_INVALID_MESSAGE);
    if (invalid && !shown) this.postMessage({ id: STRG_INVALID_MESSAGE, text: 'STRG INVALID', kind: 'advisory', lamp: false, color: 'yellow' });
    if (!invalid && shown) this.clearMessage(STRG_INVALID_MESSAGE);

    const why = this.coupling.disengaged;
    if (why === this.disengagedFor) return;
    this.disengagedFor = why;
    this.clearMessage(STRG_DISENGAGED_MESSAGE);
    if (why !== null) this.postMessage({ id: STRG_DISENGAGED_MESSAGE, text: 'STRG DISENGAGED', kind: 'advisory', lamp: true, color: 'yellow', once: true });
  }

  /** What the page beside the display shows of the steering. */
  steeringPanel(): SteeringPanelState {
    const command = this.steering.command;
    const ownship = this.sim.ownship;
    const air = this.steering.air;
    const wind = air === null ? null : windFrom(air.wind);
    const profile = this.tracker.turnProfile;
    const state = this.tracker.leg !== null && this.position !== null ? this.tracker.state(this.position) : null;
    return {
      unitOn: this.powered,
      bug: this.coupling.bug ?? 'none',
      bugShown: this.coupling.watched,
      state: this.coupling.state,
      fault: this.steering.fault,
      disengaged: this.coupling.disengaged,
      mode: command?.mode ?? null,
      headingMag: command?.headingMag ?? null,
      trackMag: command === null || ownship === null ? null : toMagnetic(command.trackTrue, ownship),
      held: command?.held ?? true,
      bugMag: this.coupling.bugMag,
      crossTrackNm: command === null ? null : (state?.crossTrackNm ?? null),
      besideNm: this.tracker.vector === null ? (this.tracker.leg?.besideNm ?? 0) : 0,
      windFromTrue: wind?.fromTrue ?? null,
      windKt: wind?.kt ?? null,
      tasKt: air?.tasKt ?? null,
      turnBankDeg: air === null ? null : turnBankDeg(air.tasKt, profile),
      turnsFrom: this.turnsFrom,
      turns: { ...profile },
      trimDeg: this.coupling.trimDeg,
      test: this.probe.report,
    };
  }

  /** The leg being flown, for a recording of the flight. Null while there is none. */
  flownLeg(): RecordedLeg | null {
    const { leg, maneuver, vector } = this.tracker;
    if (leg === null) return null;
    // A course to a waypoint need not begin at the waypoint before it. It is recorded from where it does.
    const onCourse = maneuver === null && leg.path.kind === 'track' && (leg.typed !== null || distanceNm(leg.path.start, leg.start) > SAME_SPOT_NM);
    return {
      from: leg.from?.ident ?? null,
      to: leg.to.ident,
      start: { ...(onCourse ? leg.path.start : leg.start) },
      end: { ...leg.to.position },
      joining: leg.joining,
      change: this.tracker.legChange,
      alert: this.tracker.alert,
      next: this.tracker.next()?.ident ?? null,
      way: vector !== null ? 'heading' : (maneuver?.kind ?? (leg.besideNm !== 0 ? 'beside' : onCourse ? 'course' : leg.path.kind)),
    };
  }

  /**
   * The aircraft's ground speed in knots, as the planning pages take it by themselves. Null
   * without a live simulator, and for an aircraft that stands still: nothing can be reckoned
   * from a speed of nothing.
   */
  groundSpeed(): number | null {
    const knots = this.sim.ownship?.groundSpeedKt ?? null;
    return knots !== null && Math.round(knots) >= 1 ? knots : null;
  }

  /** What the reckoning of TRIP PLAN and FUEL PLAN needs to know of the unit around it. */
  surroundings(): Surroundings {
    const ownship = this.sim.ownship;
    return {
      plans: this.plans,
      position: this.position,
      variationEast: ownship === null ? null : variationEast(ownship),
      activeTo: this.tracker.leg?.toIndex ?? null,
    };
  }

  // ---------------------------------------------------------- the leg flown

  /** The pilot makes the leg from one waypoint to another. `full`: the active plan has no room for a TO waypoint it does not have. */
  flyLeg(from: PlanWaypoint, to: PlanWaypoint): LegOutcome {
    const outcome = this.tracker.fly(from, to);
    this.refreshLeg();
    return outcome;
  }

  /**
   * The pilot goes direct to a waypoint from where the unit is. The waypoint is looked for in the active
   * plan, and put at the front of the plan, with a discontinuity behind it, if the plan does not have it.
   */
  directTo(to: PlanWaypoint): DirectOutcome {
    return this.goDirect((position, now) => this.tracker.direct(to, position, now, this.underway()));
  }

  /** How the aircraft moves at this moment, for the turn that a leg flown direct begins with. Null with no live simulator. */
  private underway(): Underway | null {
    const ownship = this.sim.ownship;
    return ownship === null ? null : { trackTrue: ownship.trackTrue, groundSpeedKt: ownship.groundSpeedKt, air: this.steering.air };
  }

  /** The course on which the aircraft will come to the TO waypoint of the leg being flown, degrees true. Null without a leg. */
  arrivalCourse(): number | null {
    return this.tracker.arrivalCourse(this.position, this.underway());
  }

  /** The course on which the aircraft would come to a place if the pilot went direct to it now, degrees true. Null without a position. */
  directCourse(to: Position): number | null {
    return this.position === null ? null : this.tracker.directCourse(to, this.position, this.underway());
  }

  /** The pilot goes direct to the waypoint that the active plan has at `index`: the one chosen on the DIRECT page. */
  directToPlan(index: number): DirectOutcome {
    return this.goDirect((position, now) => {
      this.tracker.directAt(index, position, now, this.underway());
      return 'done';
    });
  }

  /**
   * The pilot goes direct to a waypoint that is put into the active plan for it, in front of the waypoint
   * at `index`, or at the end for the plan's length: the waypoint typed on the DIRECT page.
   */
  directToNew(to: PlanWaypoint, index: number): DirectOutcome {
    return this.goDirect((position, now) => this.tracker.directNew(to, index, position, now, this.underway()));
  }

  /**
   * A direct-to, whichever way the pilot asked for it. An aircraft that is sent straight to the missed
   * approach point does not fly the approach, so the plan then no longer holds one: its waypoints stay,
   * as plain waypoints. A waypoint put in among those of the approach ends
   * it as well, as on ACTIVE FPL.
   */
  private goDirect(make: (position: Position, now: number) => LegOutcome): DirectOutcome {
    if (this.position === null) return 'no-position';
    const plans = this.plans;
    const hadApproach = plans.procedures('active').approach !== undefined;
    const outcome = make(this.position, this.unitNow());
    const leg = this.tracker.leg;
    if (outcome === 'done' && leg !== null && plans.waypoints('active')[leg.toIndex]?.role === 'MAP') plans.cancelProcedure('active', 'approach');
    this.refreshLeg();
    if (outcome === 'done' && hadApproach && plans.procedures('active').approach === undefined) return 'approach-canceled';
    return outcome;
  }

  /** The pilot chooses whether the unit goes on to the next leg by itself. */
  setLegChange(mode: LegChangeMode): void {
    this.tracker.setLegChange(mode);
    this.refreshLeg();
  }

  // ------------------------------------------------------------ a heading, a course, a line beside the leg

  /** The pilot has typed a heading, or changes what is to become of it. It is flown in the place of the leg. */
  flyHeading(vector: HeadingVector): void {
    const line = this.position === null ? null : this.tracker.lineAt(this.position);
    const met = vector.mode === 'select' || line === null ? null : this.meeting(line, vector.headingMag, vector.turn);
    this.tracker.flyHeading(vector, met?.where ?? null);
    this.interceptSaid = undefined;
    this.vectored();
  }

  /** The pilot takes the heading back: the leg is flown again. */
  leaveHeading(): void {
    this.tracker.leaveHeading();
    this.vectored();
  }

  /** Where the active plan has a waypoint. One that it does not have is put at its front, with a discontinuity behind it. -1: there is no room for it. */
  bringIn(to: PlanWaypoint): number {
    return this.tracker.bringIn(to);
  }

  /** The pilot chooses the leg by which the active plan comes to its waypoint at `index`. False where none leads there. */
  flyInto(index: number): boolean {
    const made = this.tracker.flyInto(index);
    this.vectored();
    return made;
  }

  /** The pilot has typed the course, degrees true, on which the aircraft is to come to the active plan's waypoint at `index`; `variation`: what it was typed by. */
  flyCourse(index: number, courseTrue: number, variation: number | null): void {
    this.tracker.flyCourse(index, courseTrue, variation, this.position);
    this.vectored();
  }

  private vectored(): void {
    this.refreshLeg();
    this.refreshApproach();
  }

  /**
   * The pilot has the aircraft fly beside its leg, so many nautical miles to the right (to the left if negative), or on it again
   * (0). Returns why not, or null. There is no flying beside a leg that leads to a waypoint of an approach, nor beside any once the
   * approach is armed.
   */
  flyBeside(nm: number): BesideRefusal | null {
    const { leg, maneuver } = this.tracker;
    if (leg === null) return 'no-leg';
    if (nm !== 0 && (this.phase !== null || leg.to.procedure === 'approach')) return 'approach';
    if (nm !== 0 && maneuver !== null) return 'maneuver';
    this.tracker.flyBeside(nm);
    return null;
  }

  /**
   * Where the aircraft meets a way if it turns to a heading now, degrees magnetic, and holds it. Null where it does not;
   * undefined where nobody knows: nothing is heard of the aircraft. One on the ground will take off on that heading, as far as this goes.
   */
  meeting(path: Path, headingMag: number, turn: HeadingVector['turn']): Meeting | null | undefined {
    const { ownship } = this.sim;
    if (ownship === null || this.position === null) return undefined;
    const headingTrue = wrap360(headingMag + variationEast(ownship));
    if (!this.tracker.flying) return meetingOf(path, this.position, headingTrue);
    const now: InFlight = { position: this.position, trackTrue: ownship.trackTrue, air: this.steering.air ?? { tasKt: ownship.groundSpeedKt, wind: CALM }, bankDeg: ownship.bankDeg };
    return outlook(path, now, headingTrue, turn, this.tracker.turnProfile);
  }

  /** What is wrong with a heading that is to meet a way. Null: nothing, or nobody knows. */
  interceptFault(path: Path, headingMag: number, turn: HeadingVector['turn']): InterceptFault | null {
    const met = this.meeting(path, headingMag, turn);
    if (met === undefined) return null;
    if (met === null) return path.kind === 'arc' ? 'no-arc' : 'no-course';
    return met.where === 'beyond' ? 'beyond' : null;
  }

  /**
   * Bring the message about the heading that is to meet the leg into line with where it leads: `NO COURSE INTERCEPT`, `NO ARC
   * INTERCEPT` or `INTERCEPT PAST FIX`. Each lights the lamp. At once for one that was just typed, and for another leg than before;
   * and after that no sooner than it has been so for three seconds. With no leg any more there is nothing to meet. With nothing heard
   * of the aircraft there is nothing to say.
   */
  private refreshIntercept(): void {
    const { vector, leg } = this.tracker;
    const line = this.position === null ? null : this.tracker.lineAt(this.position);
    const watched = vector?.mode === 'intercept' && this.sim.ownship !== null && this.position !== null;
    const way = watched ? (leg?.path ?? null) : null;
    if (watched && way !== this.interceptOf) this.interceptSaid = undefined;
    this.interceptOf = way;
    const fault = !watched ? null : line === null ? 'no-course' : this.interceptFault(line, vector.headingMag, vector.turn);
    if (fault === this.interceptSaid) {
      this.interceptNews = null;
      return;
    }
    if (watched && this.interceptSaid !== undefined) {
      if (this.interceptNews?.fault !== fault) this.interceptNews = { fault, since: this.hostNow() };
      if (this.hostNow() - this.interceptNews.since < INTERCEPT_NEWS_MS) return;
    }
    this.interceptNews = null;
    this.interceptSaid = fault;
    this.clearMessage(INTERCEPT_MESSAGE);
    if (fault !== null) this.postMessage({ id: INTERCEPT_MESSAGE, text: INTERCEPT_WORDS[fault], kind: 'advisory', lamp: true, color: 'yellow' });
  }

  /** The pilot erases the active plan. The leg being flown stays: its TO waypoint is kept, with a fence behind it. */
  eraseActivePlan(): void {
    this.tracker.erasePlan();
    this.refreshLeg();
  }

  /**
   * Bring the messages about the leg into line with it. `NO AUTO LEG CHG` stands for as long
   * as the TO waypoint will not give way to the next one by itself: the pilot chose MAN or flies a
   * heading, the plan ends there, or a fence follows. It flashes the MSG lamp only for a
   * discontinuity, which is the one that the pilot may not expect. `WPT ALERT` stands during the
   * waypoint alert, and never lights the lamp. What there is to say of a heading that is to meet
   * the leg goes with the leg as well.
   */
  refreshLeg(): void {
    this.refreshIntercept();
    const why = this.tracker.noAutoChange();
    if (why !== this.noAutoFor) {
      const lamp = why === 'discontinuity';
      if (why === null || lamp) this.clearMessage(NO_AUTO_MESSAGE);
      if (why !== null) this.postMessage({ id: NO_AUTO_MESSAGE, text: 'NO AUTO LEG CHG', kind: 'advisory', lamp, color: 'yellow' });
      this.noAutoFor = why;
    }
    const shown = this.messages.some((m) => m.id === ALERT_MESSAGE);
    if (this.tracker.alert === shown) return;
    if (shown) this.clearMessage(ALERT_MESSAGE);
    else this.postMessage({ id: ALERT_MESSAGE, text: 'WPT ALERT', kind: 'advisory', lamp: false, color: 'green' });
  }

  // ------------------------------------------------------------ the approach

  /** How far the approach of the active plan has come. Null with none, and where the aircraft is too far away for it. */
  get approach(): ApproachPhase | null {
    return this.phase;
  }

  /**
   * The scale that the crosstrack is read by. Within the distance at which an approach is armed it stays the terminal one when
   * the plan has lost its approach: canceled, or not flown any more.
   */
  get scale(): Scale {
    return this.phase === null && this.terminalAround !== null ? 'TRMNL' : scaleOf(this.phase);
  }

  /**
   * Where the airport of the plan's approach is: as the navigation data has it, or else about where the approach ends.
   * Asked with every sample of the aircraft, and looked up once.
   */
  private approachAirport(airport: string): Position | null {
    const end = this.plans.waypoints('active').find((waypoint) => waypoint.role === 'MAP')?.position ?? null;
    if (this.approachPlace?.nav !== this.nav || this.approachPlace.airport !== airport) {
      this.approachPlace = { nav: this.nav, airport, position: this.nav.find(airport, end).find((found) => found.kind === 'airport')?.position ?? null };
    }
    return this.approachPlace.position ?? end;
  }

  /**
   * How far the approach has come, and its line on SYSTEM MESSAGES: `APRCH ARMED`, `APRCH NEXT` or `APRCH ACTIVE`, each
   * with the way to cancel it below. None of them lights the lamp. With nothing heard of the
   * aircraft there is none: nobody knows how near it is.
   */
  refreshApproach(): void {
    const record = this.plans.procedures('active').approach;
    const airport = record === undefined ? null : this.approachAirport(record.airport);
    const position = this.sim.ownship === null ? null : this.position;
    const phase = airport === null || position === null ? null : approachPhase(this.plans.waypoints('active'), this.tracker, airport, position);
    if (phase !== null) this.terminalAround = airport;
    else if (position !== null && this.terminalAround !== null && distanceNm(position, this.terminalAround) > ARMED_WITHIN_NM) this.terminalAround = null;
    // On an approach the aircraft flies on the legs themselves.
    if (phase !== null && this.tracker.leg !== null && this.tracker.leg.besideNm !== 0) this.tracker.flyBeside(0);
    if (phase === this.phase) return;
    this.phase = phase;
    this.clearMessage(APPROACH_MESSAGE);
    if (phase !== null) this.postMessage({ id: APPROACH_MESSAGE, text: APPROACH_WORDS[phase], more: 'ENTER TO CANCEL?', kind: 'advisory', lamp: false, color: 'green' });
  }

  /**
   * The pilot cancels the approach on SYSTEM MESSAGES. Its waypoints stay in the plan as plain ones, and what was flown
   * between them, an arc or a turn, is flown no longer. False while the message does not stand.
   */
  cancelApproach(): boolean {
    if (this.phase === null) return false;
    const done = this.plans.cancelProcedure('active', 'approach');
    this.refreshApproach();
    return done;
  }

  /**
   * Bring the two messages about speed into line with the aircraft. `HIGH HOLDING SPD` stands while it holds, or is about to,
   * faster than the airspace of a holding pattern allows for. `HIGH PROC TURN SPD` stands from three minutes before a
   * procedure turn to its end, while the turn cannot be flown within its limit at that speed. One that stands goes when the
   * aircraft has slowed down to a little below the limit, so that it does not come and go with every gust.
   */
  private refreshSpeeds(sample: OwnshipSample): void {
    const { tracker } = this;
    const { leg, holding, turning } = tracker;
    const air = this.steering.air;
    const about = (id: string, text: string, stands: boolean): void => {
      if (!stands) this.clearMessage(id);
      else this.postMessage({ id, text, kind: 'advisory', lamp: true, color: 'yellow' });
    };
    const slack = (id: string): number => (this.messages.some((message) => message.id === id) ? SPEED_SLACK_KT : 0);
    const holds = holding !== null || (leg?.to.hold !== undefined && tracker.alert);
    about(HOLDING_SPEED_MESSAGE, 'HIGH HOLDING SPD', holds && air !== null && sample.altitudeFt !== null && air.tasKt > mostHoldingTasKt(sample.altitudeFt) + 0.5 - slack(HOLDING_SPEED_MESSAGE));

    let tooFast = turning?.tooFast === true && !turning.intercepted;
    const ahead = leg?.to.procedureTurn;
    const onward = leg === null ? undefined : this.plans.waypoints('active')[leg.toIndex + 1];
    if (turning === null && ahead !== undefined && leg !== null && onward !== undefined && air !== null && tracker.flying && tracker.vector === null && this.position !== null) {
      const seconds = (distanceNm(this.position, leg.to.position) / Math.max(1, sample.groundSpeedKt)) * 3600;
      tooFast = seconds <= TURN_SPEED_SECONDS && turnShape(leg.to.position, ahead, onward.position, { ...air, tasKt: air.tasKt + slack(TURN_SPEED_MESSAGE) }, tracker.turnProfile).tooFast;
    }
    about(TURN_SPEED_MESSAGE, 'HIGH PROC TURN SPD', tooFast);
  }

  // ------------------------------------------------------------ holding patterns

  /**
   * The pilot programs a holding pattern at a waypoint of a plan, changes it, or takes it away (null). One that the
   * aircraft is flying is changed under it: another length or another exit from the next time round, another course or
   * side by a new entry, and with none left the aircraft turns to the waypoint.
   */
  setHold(plan: PlanId, index: number, hold: HoldingPattern | null): boolean {
    if (hold === null && plan === 'active' && this.tracker.leg?.toIndex === index) {
      this.tracker.cancelHold();
      this.refreshLeg();
      return true;
    }
    return this.plans.setHold(plan, index, hold);
  }

  /** True while the simulator sets the unit's date and time. They cannot be typed in then. */
  clockFromSimulator(): boolean {
    return (this.sim.ownship?.simTime ?? null) !== null;
  }

  /**
   * Bring the messages into line with the link's state. Called whenever the
   * link reports, and on every tick, because a link can also go stale by
   * simply falling silent. Returns true if something changed.
   */
  refreshSim(): boolean {
    const state = this.sim.state;
    if (state === this.messagesFor) return false;
    this.messagesFor = state;
    // With nothing heard of the aircraft there is no telling how near the waypoint it is, and no heading to steer.
    if (state !== 'live') {
      this.tracker.silent();
      this.refreshLeg();
      this.refreshApproach();
      // How fast it flies is not known either.
      this.clearMessage(HOLDING_SPEED_MESSAGE);
      this.clearMessage(TURN_SPEED_MESSAGE);
      this.steering.silent();
      this.coupling.standBy();
    }

    // SYSTEM MESSAGES: NO NAV for as long as the unit has no live position source. What follows from it stands below it.
    if (state === 'live') this.clearMessage('NO_NAV');
    else this.postMessage({ id: 'NO_NAV', text: 'NO NAV', kind: 'advisory', lamp: false, color: 'yellow' });
    this.refreshSteering();

    // SENSOR MESSAGES: the one sensor's state.
    const next: Omit<SensorMessage, 'isNew' | 'sensor'> =
      state === 'live'
        ? { text: 'NAV RDY', color: 'green', lamp: false }
        : state === 'stale'
          ? { text: 'LINK FAIL', color: 'yellow', lamp: true }
          : { text: 'NO NAV', color: 'yellow', lamp: false };
    if (this.sensor?.text !== next.text) this.sensor = { sensor: 'SIM', ...next, isNew: true };
    return true;
  }

  /** The sensor lines of the SENSOR MESSAGES page. */
  listSensorMessages(): readonly SensorMessage[] {
    return this.sensor ? [this.sensor] : [];
  }

  // ------------------------------------------------------------------ clock

  /** The unit's time in milliseconds since the Unix epoch. */
  unitNow(): number {
    return this.wallNow() + this.clockOffsetMs;
  }

  /** Set the date, keeping the time of day. Returns false for a date that does not exist, or while the simulator sets the clock. */
  setDate(day: number, month: number, year: number): boolean {
    if (this.clockFromSimulator()) return false;
    const now = new Date(this.unitNow());
    const target = Date.UTC(year, month - 1, day, now.getUTCHours(), now.getUTCMinutes(), now.getUTCSeconds(), now.getUTCMilliseconds());
    const check = new Date(target);
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return false;
    this.clockOffsetMs = target - this.wallNow();
    return true;
  }

  /** Set the time of day (GMT), keeping the date. Seconds start from zero. Refused while the simulator sets the clock. */
  setTime(hours: number, minutes: number): boolean {
    if (this.clockFromSimulator()) return false;
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return false;
    const now = new Date(this.unitNow());
    const target = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hours, minutes, 0, 0);
    this.clockOffsetMs = target - this.wallNow();
    return true;
  }

  // -------------------------------------------------------------- waypoints

  /** Look an identifier up: database records first (nearest first), otherwise a stored pilot waypoint. */
  findWaypoint(ident: string): WaypointRecord[] {
    const found = this.nav.find(ident, this.position);
    if (found.length > 0) return found;
    const own = this.pilotWaypoints.get(ident);
    return own ? [{ ident, kind: 'pilot', position: own }] : [];
  }

  pilotWaypoint(ident: string): Position | null {
    return this.pilotWaypoints.get(ident) ?? null;
  }

  /** How many more pilot waypoints can be stored. */
  pilotWaypointsAvailable(): number {
    return PILOT_WAYPOINT_CAPACITY - this.pilotWaypoints.size;
  }

  /**
   * Create or change a pilot waypoint. Returns false when the store is full.
   * A waypoint that is moved is moved in every flight plan that has it.
   */
  storePilotWaypoint(ident: string, position: Position): boolean {
    if (!this.pilotWaypoints.has(ident) && this.pilotWaypoints.size >= PILOT_WAYPOINT_CAPACITY) {
      this.postMessage({ id: 'WPT_MEM_FULL', text: 'WPT MEM FULL', kind: 'advisory', lamp: true, color: 'yellow' });
      return false;
    }
    this.pilotWaypoints.set(ident, { ...position });
    // The leg being flown is told first: it then finds its waypoint in the plan where it has been moved to.
    this.tracker.pilotWaypointMoved(ident, position);
    this.plans.movePilotWaypoint(ident, position);
    return true;
  }

  // ------------------------------------------------- plans of other programs

  /**
   * A flight plan that another program made comes in: as the stored plan of the lowest free
   * number, or as the active plan, in the place of what that holds. It is made of the unit's
   * own navigation data first (fpl/transfer.ts), and it is taken whole or not at all: a
   * refusal leaves every plan and every waypoint of the pilot's as it was.
   */
  importPlan(portable: PortablePlan, target: 'stored' | 'active'): PlanImport {
    const free = this.plans.nextFree();
    if (target === 'stored' && free === null) {
      return { ok: false, reason: `All ${STORED_PLAN_COUNT} stored flight plans are in use. Erase one on the unit first, or read the file into the active flight plan.` };
    }
    const made = planFromPortable(
      portable,
      { nav: this.nav, position: this.position, pilotWaypoint: (ident) => this.pilotWaypoints.get(ident) ?? null, pilotRoom: this.pilotWaypointsAvailable() },
      target,
    );
    if (!made.ok) return made;
    const id: PlanId = target === 'stored' && free !== null ? free : 'active';
    if (!this.plans.replace(id, made.plan.waypoints, made.plan.procedures)) return { ok: false, reason: 'The unit could not take the plan.' };
    for (const [ident, position] of made.plan.pilotWaypoints) this.pilotWaypoints.set(ident, { lat: position.lat, lon: position.lon });
    return { ok: true, plan: id, notes: made.plan.notes };
  }

  // --------------------------------------------------------------- messages

  listMessages(): readonly SystemMessage[] {
    return this.messages;
  }

  postMessage(message: Omit<SystemMessage, 'isNew'>): void {
    if (this.messages.some((m) => m.id === message.id)) return;
    this.messages.push({ ...message, isNew: true });
  }

  clearMessage(id: string): void {
    this.messages = this.messages.filter((m) => m.id !== id);
  }

  /** Called when SYSTEM MESSAGES is left: everything it listed has now been seen, and what is said only once is gone. */
  acknowledgeMessages(): void {
    this.messages = this.messages.filter((m) => !m.once);
    for (const m of this.messages) m.isNew = false;
  }

  /**
   * Called when SENSOR MESSAGES is left. The two pages are acknowledged apart,
   * because the first is left on the way to the second: a sensor message would
   * otherwise count as seen before its page had been shown.
   */
  acknowledgeSensorMessages(): void {
    if (this.sensor) this.sensor.isNew = false;
  }

  /**
   * MSG lamp logic: it flashes for a new message, stays on
   * steadily while an action-required message is outstanding, otherwise is off.
   */
  lampState(): LampState {
    if (this.messages.some((m) => m.isNew && m.lamp)) return 'flash';
    if (this.sensor?.isNew && this.sensor.lamp) return 'flash';
    if (this.messages.some((m) => m.kind === 'action')) return 'on';
    return 'off';
  }
}
