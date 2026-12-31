/**
 * The unit, running in the host process.
 *
 * It owns the one CDU state machine, advances its clock, and keeps every
 * attached display showing the same screen. Because it lives here and not in
 * a window, the unit keeps running when windows are hidden or closed, and any
 * number of displays (the desktop window, a second window, a tablet browser)
 * can attach to it.
 *
 * A display is not trusted to behave, and none of them may stop the unit:
 * a display must say hello within a few seconds, is welcomed once, and gets
 * nothing piled up for it when it stops reading. A fault while handling a
 * display's message is logged and the unit carries on.
 *
 * A display can also vanish with a key down. So a long press takes effect only
 * when its display confirms, after the hold time, that the key is still down,
 * and a key that is no longer confirmed is let go (see display-protocol.ts).
 *
 * The unit is also fed from here: setSimLink() attaches a simulator link, and
 * what the link delivers goes to the unit as it arrives. The host does not
 * start or stop links; whoever made the link does (src/host/simlink).
 *
 * And it is wired to other gauges from here: once a second what the unit has to
 * say of the flight goes over the GPS data line (`gpsLine`), which is all that a
 * map gauge learns of the unit (src/core/bus).
 *
 * Where the link is the one to the built-in simulator, the simulator is given what it
 * needs to know of the unit's data and is served to the displays that ask for it. The map
 * gauge then hears its traffic and its weather. With another link it hears what that one
 * tells of other aircraft and of rain, through a traffic computer and a weather receiver
 * that are kept here (src/core/sensors).
 */

import type { GpsData } from '../core/bus/gps-data.ts';
import { LINE_INTERVAL_MS } from '../core/bus/gps-data.ts';
import { Line } from '../core/bus/line.ts';
import type { CduOptions } from '../core/cdu/cdu.ts';
import { Cdu } from '../core/cdu/cdu.ts';
import type { KeyId } from '../core/cdu/keys.ts';
import { APP_NAME, APP_VERSION } from '../core/cdu/system.ts';
import type { PlansRequest, PlansResult } from '../core/fpl/files-panel.ts';
import { AvionicsBus } from '../core/mfd/bus/bus.ts';
import { toMapDisplay } from '../core/mfd/from-unit.ts';
import { MapDisplay } from '../core/mfd/display/unit.ts';
import type { NavData } from '../core/mfd/navdb/navdata.ts';
import type { GaugeId, UnitStore } from '../core/mfd/unit/contract.ts';
import { MemoryStore } from '../core/mfd/unit/contract.ts';
import type { NavSource } from '../core/navdb/types.ts';
import { Surroundings } from '../core/sensors/surroundings.ts';
import type { AroundState, SimPanel } from '../core/sim/panel.ts';
import type { LinkCapabilities, SimLink, Unsubscribe } from '../core/sim/types.ts';
import { isHeadingBugTarget } from '../core/sim/types.ts';
import type { MapLine } from '../core/terrain/lines.ts';
import type { TerrainSource } from '../core/terrain/terrain.ts';
import type { World } from '../core/world/world.ts';
import type { UnitMessage } from '../core/display-protocol.ts';
import { KEEP_ALIVE_MS, KEY_HOLD_TIMEOUT_MS, parseDisplayMessage, PROTOCOL_VERSION } from '../core/display-protocol.ts';
import type { Sent } from './gauges.ts';
import { GaugeRack, NOTHING_SENT } from './gauges.ts';
import { worldOf } from './simlink/internal.ts';

/** What the unit needs from a display connection. `WsConnection` fits; tests use a fake. */
export interface DisplayChannel {
  readonly isOpen: boolean;
  readonly bufferedAmount: number;
  send(text: string): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (text: string) => void): void;
  onClose(listener: () => void): void;
}

export interface UnitHostOptions extends CduOptions {
  log?(message: string): void;
  /** A display hears from the unit at least this often, even when the screen has not changed. */
  keepAliveMs?: number;
  /** The ground, for the simulator and the map gauge. Left out: none is loaded. */
  terrain?: TerrainSource | null;
  /** The map gauge above the unit. Left out: there is none. */
  map?: MapGaugeOptions;
}

/** What the map display is given beside its wires. */
export interface MapGaugeOptions {
  /** Its memory: how its switch and its settings were left. Left out: it forgets them. */
  store?: UnitStore;
  /** Its data card: a navigation database of its own. Left out: it has none, and says so. */
  card?: NavData;
  borders?: readonly MapLine[];
  /** Begin with the map, without the start-up display and the warning. */
  quickStart?: boolean;
}

/** The map display's own names for its switch in its memory, and for one that is on. */
const MAP_POWER = 'knob.power';
const MAP_ON = '1';

/**
 * A clock that begins at the time of day and from then on only counts what has gone by. Setting the
 * computer's clock back (a correction from the network, a hand on the settings) does not touch it:
 * a held key, the steps of the heading bug and the second that the pilot's hand is given are all
 * timed by it, and a clock that went back two minutes would have the unit give no command for two
 * minutes and see no hand on the bug.
 */
export function steadyClock(): () => number {
  const began = Date.now() - performance.now();
  return () => began + performance.now();
}

/** How often the unit's clock is advanced and displays are refreshed. */
export const STEP_MS = 50;
/** The screen is re-rendered at least this often, so the clock on it stays current. */
const IDLE_RENDER_MS = 500;
/** A display with more than this waiting to be sent is skipped until it catches up. */
const CONGESTED_BYTES = 256 * 1024;
/** A connection that has not said hello by now is not a display. */
export const HELLO_TIMEOUT_MS = 5000;
/** The same fault is not written to the log more often than this. */
const FAULT_LOG_INTERVAL_MS = 5000;
/** A display watching the simulator connection is told about it at most this often. */
const SIM_PANEL_MS = 500;
/** A change in the simulator connection is passed on at the next step, but no display is written to more often than this for it. */
const SIM_CHANGE_MS = 100;
/** A display watching the flight plans is looked at this often for whether there is something new to tell it, when nothing says so sooner. */
const PLANS_PANEL_MS = 500;
/** A display watching the built-in simulator is told about it this often. */
const WORLD_PANEL_MS = 250;

/** What is known about where a display is. */
export interface DisplayOrigin {
  /** True for a display on the unit's own computer. Only such a display may change the simulator connection. */
  local?: boolean;
}

interface Session {
  channel: DisplayChannel;
  /** Set once the display has said hello with a protocol this unit speaks. */
  ready: boolean;
  /** When the connection was made, on the unit's clock. */
  attachedAt: number;
  /** Sequence number of the last screen sent to this display. */
  sentSeq: number;
  /** When anything was last sent to this display, on the unit's clock. */
  sentAt: number;
  /** Keys this display is holding down, and when it last said so. */
  held: Map<KeyId, number>;
  /** On the unit's own computer. */
  local: boolean;
  /** It asked to be told about the simulator connection (the connection page). */
  watchingSim: boolean;
  /** What it was last told, and when it was last looked at whether there is something to tell. */
  simSent: string;
  simSentAt: number;
  /** A change has happened that it has not been told of yet, and when it was last written to about the connection. */
  simDue: boolean;
  simWroteAt: number;
  /** It asked to be told which flight plans the unit has (the flight plan files page), what it was last told, and when that was last looked at. */
  watchingPlans: boolean;
  plansSent: string;
  plansSentAt: number;
  /** It asked to be sent what goes over the GPS data line (the map data page). */
  watchingLine: boolean;
  /** It asked to be told about the built-in simulator (its page), and when it last was. */
  watchingWorld: boolean;
  worldSentAt: number;
  /** The gauges it shows beside the unit, and what it has been sent of each. */
  gauges: Map<GaugeId, Sent>;
}

export class UnitHost {
  readonly cdu: Cdu;
  /** What the unit tells a map gauge, once a second (src/core/bus/gps-data.ts). Quiet while the unit is off. */
  readonly gpsLine = new Line<GpsData>((error) => this.fault('a listener on the GPS data line failed', error));

  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly keepAliveMs: number;
  private readonly sessions = new Set<Session>();
  /** Which displays hold each key, so a key is released only when its last holder lets go. */
  private readonly holders = new Map<KeyId, Set<Session>>();

  private timer: ReturnType<typeof setInterval> | null = null;
  private dirty = true;
  private seq = 0;
  private screenFrame = '';
  private screenJson = '';
  private lastRenderAt = Number.NEGATIVE_INFINITY;
  /** When the unit last sent something over the GPS data line. */
  private lineSentAt = Number.NEGATIVE_INFINITY;
  private lastFaultLogAt = Number.NEGATIVE_INFINITY;
  private faultsNotLogged = 0;
  private simLink: SimLink | null = null;
  /** Looks at what the link in use can do with the heading bug, and tells the unit if that has changed. */
  private lookAtLink: (() => void) | null = null;
  private simSubscriptions: Unsubscribe[] = [];
  private simPanel: SimPanel | null = null;
  private simPanelSubscription: Unsubscribe | null = null;
  /** Something about the simulator connection changed: watching displays are told at the next step, not half a second later. */
  private simPanelChanged = false;
  /** The ground there is to show and to fly over. */
  private readonly terrain: TerrainSource | null;
  /** The built-in simulator, while the unit is fed from it. */
  private world: World | null = null;
  /** What there is round the aircraft in any other simulator. */
  private surroundings: Surroundings | null = null;
  /** The gauges beside the unit, and the map gauge among them. */
  private readonly rack = new GaugeRack();
  private map: MapDisplay | null = null;
  private mapOptions: MapGaugeOptions | null = null;
  /** Takes the map gauge off the unit's data line. */
  private unwireMap: Unsubscribe = () => {};
  /** What of the flight plan the map gauge was last told to show: when that changes, it is told at once. */
  private lineKey = 'map';
  /** Whoever wants to hear of every heading the unit has a link set the bug to (the flight recorder). */
  private readonly bugListeners = new Set<(magneticDegrees: number) => void>();

  constructor(options: UnitHostOptions = {}) {
    // Left to itself the host times everything by a clock that cannot go back, and takes the time of day apart.
    this.now = options.now ?? steadyClock();
    this.log = options.log ?? (() => {});
    this.keepAliveMs = options.keepAliveMs ?? KEEP_ALIVE_MS;
    this.terrain = options.terrain ?? null;
    const wallNow = options.wallNow ?? (options.now === undefined ? (): number => Date.now() : undefined);
    this.cdu = new Cdu({ holdsNeedConfirmation: true, ...options, now: this.now, ...(wallNow === undefined ? {} : { wallNow }) });
    this.cdu.onChange(() => {
      this.dirty = true;
    });
    this.gpsLine.onMessage((data) => {
      if (![...this.sessions].some((session) => session.watchingLine)) return;
      const text = `{"type":"line","data":${JSON.stringify(data)}}`;
      for (const session of this.sessions) if (session.watchingLine) this.sendLine(session, text);
    });
    if (options.map !== undefined) this.fitMap(options.map);
  }

  /** Another data card is put into the map display. It reads its card when it is switched on, so it begins anew. */
  setMapCard(card: NavData): void {
    if (this.mapOptions !== null) this.fitMap({ ...this.mapOptions, card });
  }

  /** Put the map display in its place and wire it: the unit's data line, the aircraft, the ground, and the sensors of whatever simulator there is. */
  private fitMap(options: MapGaugeOptions): void {
    const { store = new MemoryStore(), card, borders = [], quickStart = false } = options;
    this.mapOptions = { ...options, store };
    this.unwireMap();
    this.map?.dispose();
    const host = this;
    const bus = new AvionicsBus();
    const map = new MapDisplay({ quickStart });
    // The first time it is on, as the unit is. After that its switch stays where it was left.
    if (![...store.entries()].some(([key]) => key === MAP_POWER)) store.set(MAP_POWER, MAP_ON);
    map.connect({
      aircraft: {
        get inputs() {
          const { ownship, slow } = host.cdu.system.sim;
          return { ownship, slow, avionicsPower: null, obsCourseMag: null, gpsOnIndicator: null, baroInHg: null };
        },
        drive() {},
        requestObsCourse() {},
        onSwitch: () => () => {},
      },
      store,
      ...(card === undefined ? {} : { nav: card }),
      bus,
      sensors: {
        get traffic() {
          return host.world?.traffic ?? (host.simLink?.capabilities.traffic === true ? (host.surroundings?.traffic ?? null) : null);
        },
        get weather() {
          return host.world?.weather ?? (host.simLink?.capabilities.rain === true ? (host.surroundings?.weather ?? null) : null);
        },
      },
      terrain: this.terrain,
      borders,
      log: this.log,
    });
    this.unwireMap = this.gpsLine.onMessage((data) => {
      if (data === null) bus.gps.silence();
      else bus.gps.send(toMapDisplay(data));
    });
    this.rack.fit(map);
    this.map = map;
  }

  /** Number of displays that have completed the hello exchange. */
  get displayCount(): number {
    let count = 0;
    for (const session of this.sessions) if (session.ready) count++;
    return count;
  }

  /**
   * Feed the unit from a simulator link, or from none. The link in use before
   * is let go of (not stopped: that is its owner's business), and nothing it
   * delivered is kept.
   */
  setSimLink(link: SimLink | null): void {
    for (const unsubscribe of this.simSubscriptions) unsubscribe();
    this.simSubscriptions = [];
    this.simLink = link;
    this.lookAtLink = null;
    this.world = worldOf(link);
    this.world?.setGround({ nav: this.cdu.system.nav, terrain: this.terrain, plan: () => this.cdu.system.plans.waypoints('active') });
    const surroundings = link === null || this.world !== null ? null : new Surroundings();
    this.surroundings = surroundings;
    surroundings?.setLive(link?.status.state === 'live', this.now());
    if (link === null) {
      this.cdu.onHeadingBug(null);
      this.cdu.simAttach(null);
      return;
    }
    // A fault while taking in what a link delivers must not stop the link, or the unit.
    const guarded = <T>(action: (value: T) => void) => (value: T): void => {
      try {
        action(value);
      } catch (error) {
        this.fault('what the simulator link delivered could not be handled', error);
      }
    };
    // The unit can steer only through a link that sets the heading bug, and only while the link says that it can:
    // a link may find out that it cannot in this aircraft, and the aircraft's profile may change how finely it can.
    const target = isHeadingBugTarget(link) ? link : null;
    const bugNow = (): { headingBug: LinkCapabilities['headingBug']; shown: boolean } => {
      const capabilities = link.capabilities;
      return { headingBug: target === null ? 'none' : capabilities.headingBug, shown: capabilities.headingBugShown !== false };
    };
    let told = bugNow();
    this.cdu.simAttach({ kind: link.kind, label: link.label, headingBug: told.headingBug, headingBugShown: told.shown });
    this.cdu.onHeadingBug(
      target === null
        ? null
        : guarded((magneticDegrees: number) => {
            // Asked of the link at the moment of each command, not once when it was attached.
            if (link.capabilities.headingBug === 'none') return;
            target.setHeadingBug(magneticDegrees);
            for (const listener of [...this.bugListeners]) listener(magneticDegrees);
          }),
    );
    /** The unit is told when what the link can do with the heading bug has changed. */
    const lookAgain = (): void => {
      const now = bugNow();
      if (now.headingBug === told.headingBug && now.shown === told.shown) return;
      told = now;
      this.cdu.simBug(now.headingBug, now.shown);
      this.simPanelChanged = true;
    };
    const lookGuarded = guarded<void>(lookAgain);
    this.lookAtLink = (): void => lookGuarded();
    this.cdu.simStatus(link.status);
    // The unit refuses a sample that holds a value which cannot be. Said once for each link, not twenty times a second.
    let refused = 0;
    const refusal = (what: string, value: unknown): void => {
      if (refused++ === 0) this.log(`${link.label}: ${what} was refused, because a value in it cannot be right: ${JSON.stringify(value).slice(0, 600)}`);
    };
    this.simSubscriptions = [
      // A link may find out only later what it is talking to, so its name goes along with every report.
      link.onStatus(guarded((status) => {
        this.cdu.simStatus(status, { kind: link.kind, label: link.label });
        surroundings?.setLive(status.state === 'live', this.now());
        lookAgain();
      })),
      link.onOwnship(guarded((sample) => {
        if (!this.cdu.simOwnship(sample)) refusal('a sample of the aircraft', sample);
        else surroundings?.ownship(sample, this.now());
      })),
      link.onTraffic(guarded((others) => surroundings?.others(others, this.now()))),
      link.onRain(guarded((points) => surroundings?.rain(points, this.now()))),
      link.onSlow(guarded((state) => {
        // First what the link can do with the bug now, then the bug as it shows it: the second is read by the first.
        lookAgain();
        if (!this.cdu.simSlow(state)) refusal('the state of the radios and autopilot', state);
      })),
    ];
  }

  /** Be told of every heading that the unit has a link set the bug to. */
  onHeadingBugSet(listener: (magneticDegrees: number) => void): Unsubscribe {
    this.bugListeners.add(listener);
    return () => this.bugListeners.delete(listener);
  }

  /**
   * The link has been given another aircraft profile, or something else has changed what it can do
   * with the heading bug: the unit is told now, not with the link's next report. Until it is told, it
   * would set the bug in the steps of the profile before.
   */
  simLinkChanged(): void {
    this.lookAtLink?.();
  }

  /** The link the unit is fed from, if any. */
  get sim(): SimLink | null {
    return this.simLink;
  }

  /** What the simulator tells of the world round the aircraft, for the connection page. Null for the built-in one, whose own page has it. */
  around(): AroundState | null {
    const { surroundings, simLink } = this;
    if (surroundings === null || simLink === null) return null;
    const { traffic, rain } = simLink.capabilities;
    const { radar, now } = surroundings.weather.read();
    const { count, nearestNm } = surroundings.traffic.near;
    return {
      traffic: traffic !== true ? null : { known: surroundings.othersKnown, near: count, nearestNm },
      rain: rain !== true ? null : { ageS: radar === null ? null : Math.max(0, (now - radar.issuedAt) / 1000), seen: surroundings.weather.seen },
    };
  }

  /**
   * Another navigation database takes the place of the one in use. The host
   * does not open or close databases; whoever made this one does (src/host/navdb).
   */
  setNav(nav: NavSource): void {
    this.cdu.setNav(nav);
    this.world?.setGround({ nav });
  }

  /**
   * Whoever manages the simulator links, so that the connection page can be
   * served: displays that ask are told the state of the connection, and a
   * display on this computer can choose another one.
   */
  setSimPanel(panel: SimPanel | null): void {
    this.simPanelSubscription?.();
    this.simPanel = panel;
    this.simPanelSubscription = panel === null ? null : panel.onChange(() => {
      this.simPanelChanged = true;
    });
    this.simPanelChanged = true;
  }

  /** Run the unit on a timer. Tests call step() themselves instead. */
  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      // A fault in one step must not stop the unit's clock for good.
      try {
        this.step();
      } catch (error) {
        this.fault('the unit could not complete a step', error);
      }
    }, STEP_MS);
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.setSimLink(null);
    const sessions = [...this.sessions];
    this.sessions.clear();
    this.holders.clear();
    for (const session of sessions) session.channel.close(1001, 'unit shutting down');
  }

  /** Advance the unit's clock, re-render if needed, and bring displays up to date. */
  step(): void {
    const t = this.now();
    this.releaseUnconfirmedKeys(t);
    this.cdu.tick();
    // Whatever changed the unit may have changed a flight plan: displays that watch the plans are looked at in this step.
    const unitChanged = this.dirty;
    if (this.dirty || t - this.lastRenderAt >= IDLE_RENDER_MS) {
      const json = JSON.stringify(this.cdu.getScreen());
      if (json !== this.screenJson) {
        this.screenJson = json;
        this.seq += 1;
        this.screenFrame = `{"type":"screen","seq":${this.seq},"screen":${json}}`;
      }
      this.dirty = false;
      this.lastRenderAt = t;
    }
    this.driveLine(t);
    this.driveGauges(t);
    const simChanged = this.simPanelChanged;
    this.simPanelChanged = false;
    /** What the watching displays are told of the plans, worked out once for all of them and only if one of them is due. */
    let plansText: string | null = null;
    for (const session of [...this.sessions]) {
      if (!session.ready && t - session.attachedAt >= HELLO_TIMEOUT_MS) {
        this.drop(session, 1008, 'no hello');
        continue;
      }
      this.refresh(session, t);
      this.sendGauges(session, t);
      if (simChanged) session.simDue = true;
      // Told at once of a change, but not of each of many: something that changes a hundred times a second
      // (announcements from the network can) is passed on ten times a second.
      const changeIsDue = session.simDue && t - session.simWroteAt >= SIM_CHANGE_MS;
      if (session.watchingSim && (changeIsDue || t - session.simSentAt >= SIM_PANEL_MS)) this.sendSimPanel(session, t);
      if (session.watchingPlans && (unitChanged || t - session.plansSentAt >= PLANS_PANEL_MS)) {
        plansText ??= JSON.stringify(this.cdu.plansPanel());
        this.sendPlansPanel(session, plansText, t);
      }
      if (session.watchingWorld && t - session.worldSentAt >= WORLD_PANEL_MS) this.sendWorld(session, t);
    }
  }

  /** Tell a watching display about the built-in simulator, or that it is not in use. */
  private sendWorld(session: Session, t: number): void {
    if (!session.channel.isOpen || session.channel.bufferedAmount > CONGESTED_BYTES) return;
    session.worldSentAt = t;
    this.send(session, { type: 'world', state: this.world?.state() ?? null });
  }

  /** Give the gauges the time, and hear from the map gauge what it shows. */
  private driveGauges(t: number): void {
    const watched = new Set<GaugeId>();
    for (const session of this.sessions) for (const gauge of session.gauges.keys()) watched.add(gauge);
    try {
      this.rack.step(t, watched);
      if (this.map !== null) this.cdu.setMapMode(this.map.mapMode);
    } catch (error) {
      // A gauge that fails is no reason for the unit to stop.
      this.fault('a gauge beside the unit failed', error);
    }
  }

  /** Send a display what it has not been sent of the gauges it shows. */
  private sendGauges(session: Session, t: number): void {
    if (!session.channel.isOpen) return;
    for (const [gauge, sent] of session.gauges) {
      if (session.channel.bufferedAmount > CONGESTED_BYTES) return;
      const due = this.rack.due(gauge, sent, t, this.keepAliveMs);
      if (due === null) continue;
      for (const text of due.texts) session.channel.send(text);
      session.gauges.set(gauge, due.sent);
    }
  }

  /** Send over the GPS data line what is due: a message once a second, and nothing from a unit that is off. */
  private driveLine(t: number): void {
    if (!this.cdu.system.powered) {
      this.gpsLine.quiet();
      this.lineSentAt = Number.NEGATIVE_INFINITY; // a unit that is switched on again speaks at once
      return;
    }
    // A step through the flight plan is shown at once: the message that says it does not wait for the second to be over.
    const { key } = this.cdu.system.stepper;
    const stepped = key !== this.lineKey;
    this.lineKey = key;
    const due = t - this.lineSentAt >= LINE_INTERVAL_MS;
    if (!due && !stepped) return;
    // On the beat, so that a step that comes a little late does not make every message after it late as well.
    if (due) this.lineSentAt = t - this.lineSentAt < 2 * LINE_INTERVAL_MS ? this.lineSentAt + LINE_INTERVAL_MS : t;
    const data = this.cdu.gpsData();
    if (data !== null) this.gpsLine.send(data);
  }

  /** Pass a message of the GPS data line on to a display. One that has fallen behind misses it: the next one says all of it again. */
  private sendLine(session: Session, text: string): void {
    if (!session.channel.isOpen || session.channel.bufferedAmount > CONGESTED_BYTES) return;
    session.channel.send(text);
  }

  /** Tell a watching display which flight plans the unit has, if that is not what it was told last. */
  private sendPlansPanel(session: Session, text: string, t: number): void {
    // Only a display that has said hello can have asked to watch.
    if (!session.channel.isOpen) return;
    if (session.channel.bufferedAmount > CONGESTED_BYTES) return; // told once it has caught up: plansSent is unchanged
    session.plansSentAt = t;
    if (text === session.plansSent) return;
    session.plansSent = text;
    session.channel.send(`{"type":"plans","state":${text}}`);
  }

  /**
   * Do what the flight plan files page asked for: read a file into the unit, or write one of the
   * unit's plans as a file. Whatever comes of it is the answer; the unit decides, and says why.
   */
  private carryOut(request: PlansRequest): PlansResult {
    if (request.action === 'import') {
      const outcome = this.cdu.importFile(request.text, request.target);
      const plan = outcome.ok ? (outcome.plan === 'active' ? 'the active flight plan' : `flight plan ${outcome.plan}`) : '';
      this.log(
        outcome.ok
          ? `flight plan file "${request.name}" (${outcome.fileKind}) read into ${plan}: ${outcome.origin} to ${outcome.destination || outcome.origin}, ${outcome.waypoints} waypoints`
          : `flight plan file "${request.name}" not read: ${outcome.reason}`,
      );
      return { kind: 'import', id: request.id, ...outcome };
    }
    const outcome = this.cdu.exportFile(request.plan, request.format, request.cruiseFt);
    const plan = request.plan === 'active' ? 'the active flight plan' : `flight plan ${request.plan}`;
    this.log(outcome.ok ? `${plan} written as ${outcome.name} (${request.format})` : `${plan} not written as a file: ${outcome.reason}`);
    return { kind: 'export', id: request.id, ...outcome };
  }

  /** Tell a watching display about the simulator connection, if there is anything new to tell. */
  private sendSimPanel(session: Session, t: number): void {
    const panel = this.simPanel;
    if (panel === null || !session.ready || !session.channel.isOpen) return;
    if (session.channel.bufferedAmount > CONGESTED_BYTES) return;
    session.simSentAt = t;
    session.simDue = false;
    const text = JSON.stringify(panel.state(session.local));
    if (text === session.simSent) return;
    session.simSent = text;
    session.simWroteAt = t;
    session.channel.send(`{"type":"sim","state":${text}}`);
  }

  /** A display has connected. `origin` says whether it is on this computer; if nothing is said, it is taken not to be. */
  attach(channel: DisplayChannel, origin: DisplayOrigin = {}): void {
    const t = this.now();
    const session: Session = {
      channel, ready: false, attachedAt: t, sentSeq: 0, sentAt: t, held: new Map(),
      local: origin.local === true, watchingSim: false, simSent: '', simSentAt: Number.NEGATIVE_INFINITY,
      simDue: false, simWroteAt: Number.NEGATIVE_INFINITY,
      watchingPlans: false, plansSent: '', plansSentAt: Number.NEGATIVE_INFINITY, watchingLine: false,
      watchingWorld: false, worldSentAt: Number.NEGATIVE_INFINITY, gauges: new Map(),
    };
    this.sessions.add(session);
    channel.onMessage((text) => {
      // A fault while handling one message must not take the unit, or the other displays, with it.
      try {
        this.receive(session, text);
      } catch (error) {
        this.fault('a display message could not be handled', error);
      }
    });
    channel.onClose(() => this.detach(session));
  }

  private send(session: Session, message: UnitMessage): void {
    session.channel.send(JSON.stringify(message));
  }

  private refresh(session: Session, t: number): void {
    if (!session.ready || !session.channel.isOpen || this.seq === 0) return;
    // Up to date: say nothing, unless it has been quiet for long enough to need a keep-alive.
    if (session.sentSeq === this.seq && t - session.sentAt < this.keepAliveMs) return;
    if (session.channel.bufferedAmount > CONGESTED_BYTES) return; // it gets the latest screen once it has caught up
    session.channel.send(this.screenFrame);
    session.sentSeq = this.seq;
    session.sentAt = t;
  }

  private receive(session: Session, text: string): void {
    if (!this.sessions.has(session)) return; // refused, dropped or gone: nothing it says counts any more
    const message = parseDisplayMessage(text);
    if (message === null) return; // ignore anything that is not a well-formed display message

    if (message.type === 'hello') {
      if (session.ready) return; // it has been welcomed already; saying hello again changes nothing
      if (message.protocol !== PROTOCOL_VERSION) {
        this.send(session, { type: 'refused', reason: `protocol ${message.protocol} is not supported` });
        this.drop(session, 1002, 'unsupported protocol');
        return;
      }
      session.ready = true;
      session.sentSeq = 0;
      for (const gauge of message.gauges ?? []) if (this.rack.has(gauge)) session.gauges.set(gauge, NOTHING_SENT);
      this.send(session, { type: 'welcome', protocol: PROTOCOL_VERSION, name: APP_NAME, version: APP_VERSION, gauges: this.rack.panels });
      this.log(`display attached (${this.displayCount} connected)`);
      this.step();
      return;
    }
    if (!session.ready) return;

    switch (message.type) {
      case 'key':
        if (message.action === 'down') this.keyDown(session, message.key);
        else if (message.action === 'hold') this.keyHold(session, message.key);
        else this.keyUp(session, message.key);
        break;
      case 'char':
        this.cdu.typeChar(message.char);
        break;
      case 'release':
        this.releaseAll(session);
        break;
      case 'control': {
        const { gauge, type: _type, ...event } = message;
        this.rack.control(session, gauge, event, this.now());
        break;
      }
      case 'sim':
        if (message.action === 'watch') {
          session.watchingSim = true;
          session.simSent = '';
          session.simSentAt = Number.NEGATIVE_INFINITY; // told at once, in the step below
        } else if (message.action === 'unwatch') {
          session.watchingSim = false;
        } else if (message.action === 'steer') {
          // Any display the unit serves may ask: it does no more than the unit's own keys could, were the switch one of them.
          this.cdu.setSteering(message.on);
          this.simPanelChanged = true;
        } else if (message.action === 'test-bug') {
          // The same holds for trying the bug, and for which of the profiles on this computer the bug is set by.
          this.cdu.probeBug();
          this.simPanelChanged = true;
        } else if (message.action === 'profile') {
          this.simPanel?.useProfile(message.id);
        } else if (message.action === 'read-profiles') {
          this.simPanel?.readProfiles();
        } else if (session.local && this.simPanel !== null) {
          // Changing where the unit gets its position from is for someone at this computer, not for any display.
          if (message.action === 'choose') this.simPanel.choose(message.choice);
          else if (message.action === 'record') this.simPanel.record(message.on);
        }
        break;
      case 'plans':
        if (message.action === 'watch') {
          session.watchingPlans = true;
          session.plansSent = '';
          session.plansSentAt = Number.NEGATIVE_INFINITY; // told at once, in the step below
        } else if (message.action === 'unwatch') {
          session.watchingPlans = false;
        } else if (message.action === 'import' || message.action === 'export') {
          // Any display the unit serves may ask: a file does no more to the unit than its keys can.
          this.send(session, { type: 'plans', result: this.carryOut(message) });
        }
        break;
      case 'line':
        // Told at once what was said last, and from then on what is said.
        if (message.action === 'watch') this.sendLine(session, `{"type":"line","data":${JSON.stringify(this.gpsLine.last)}}`);
        session.watchingLine = message.action === 'watch';
        break;
      case 'world':
        if (message.action === 'command') this.world?.command(message.command);
        else session.watchingWorld = message.action === 'watch';
        session.worldSentAt = Number.NEGATIVE_INFINITY; // told at once, in the step below
        break;
    }
    // Show the result straight away instead of waiting for the next timer step.
    this.step();
  }

  /** The display confirms that a key it pressed is still down. Never a press: unknown keys are ignored. */
  private keyHold(session: Session, key: KeyId): void {
    if (!session.held.has(key)) return;
    session.held.set(key, this.now());
    this.cdu.keyHeld(key);
  }

  private keyDown(session: Session, key: KeyId): void {
    if (session.held.has(key)) {
      this.keyHold(session, key); // said twice: the second time only confirms
      return;
    }
    session.held.set(key, this.now());
    let holders = this.holders.get(key);
    if (!holders) {
      holders = new Set();
      this.holders.set(key, holders);
    }
    holders.add(session);
    if (holders.size === 1) this.cdu.keyDown(key);
  }

  private keyUp(session: Session, key: KeyId): void {
    if (!session.held.delete(key)) return;
    const holders = this.holders.get(key);
    if (!holders) return;
    holders.delete(session);
    if (holders.size === 0) {
      this.holders.delete(key);
      this.cdu.keyUp(key);
    }
  }

  private releaseAll(session: Session): void {
    for (const key of [...session.held.keys()]) this.keyUp(session, key);
    this.rack.releaseAll(session);
  }

  /**
   * Let go of keys whose display has stopped confirming them, so that a key
   * left down by a display that vanished does not swallow the next press of it.
   * (What stops such a key from completing a long press is the unit's own rule
   * that a long press takes effect only on a confirmation.)
   */
  private releaseUnconfirmedKeys(t: number): void {
    for (const session of this.sessions) {
      for (const [key, confirmedAt] of [...session.held]) {
        if (t - confirmedAt > KEY_HOLD_TIMEOUT_MS) this.keyUp(session, key);
      }
    }
  }

  /** Stop serving a connection and close it. */
  private drop(session: Session, code: number, reason: string): void {
    this.detach(session);
    session.channel.close(code, reason);
  }

  private detach(session: Session): void {
    if (!this.sessions.delete(session)) return;
    this.releaseAll(session);
    if (session.ready) this.log(`display detached (${this.displayCount} connected)`);
  }

  /** Report a fault without letting a stream of them fill the log. */
  private fault(what: string, error: unknown): void {
    const t = this.now();
    if (t - this.lastFaultLogAt < FAULT_LOG_INTERVAL_MS) {
      this.faultsNotLogged += 1;
      return;
    }
    const more = this.faultsNotLogged > 0 ? ` (and ${this.faultsNotLogged} more faults since the last one logged)` : '';
    this.lastFaultLogAt = t;
    this.faultsNotLogged = 0;
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    try {
      this.log(`${what}${more}: ${detail}`);
    } catch {
      // Logging must not become a fault of its own.
    }
  }
}
