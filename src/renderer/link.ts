/**
 * A display's connection to the unit in the host process.
 *
 * It keeps trying to reconnect, so a display recovers by itself when the host
 * restarts or a tablet wakes up. Key presses made while the link is down are
 * dropped, never queued: a stale key arriving seconds later would be worse
 * than a lost one.
 *
 * A display must never go on showing an old screen as if it were current. The
 * unit sends something at least every two seconds (KEEP_ALIVE_MS), so a link
 * that has been silent for longer than `staleMs` (LINK_STALE_MS) is treated as
 * lost even if the network has not reported it closed: a tablet that walked
 * out of Wi-Fi range, a host that froze.
 */

import type { GpsData } from '../core/bus/gps-data.ts';
import type { KeyId } from '../core/cdu/keys.ts';
import type { ScreenModel } from '../core/cdu/screen.ts';
import type { DisplayMessage, FrameMessage } from '../core/display-protocol.ts';
import { LINK_STALE_MS, parseUnitMessage, PROTOCOL_VERSION } from '../core/display-protocol.ts';
import type { PlansPanelState, PlansRequest, PlansResult } from '../core/fpl/files-panel.ts';
import type { GaugeId, LampState, PanelDef } from '../core/mfd/unit/contract.ts';
import type { SimChoice, SimPanelState } from '../core/sim/panel.ts';
import type { WorldCommand, WorldState } from '../core/world/control.ts';

export type LinkStatus = 'connecting' | 'live' | 'down' | 'refused';

const FIRST_RETRY_MS = 400;
const MAX_RETRY_MS = 5000;

export interface LinkOptions {
  /** How long the unit may stay silent before the link counts as lost. */
  staleMs?: number;
  firstRetryMs?: number;
  maxRetryMs?: number;
  /** The gauges the display shows beside the unit. It is sent the pictures of no other. */
  gauges?: readonly GaugeId[];
}

export class UnitLink {
  private readonly url: string;
  private readonly staleMs: number;
  private readonly firstRetryMs: number;
  private readonly maxRetryMs: number;
  private socket: WebSocket | null = null;
  private retryMs: number;
  private lastHeard = 0;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private currentStatus: LinkStatus = 'connecting';
  private screenListener: (screen: ScreenModel) => void = () => {};
  private statusListener: (status: LinkStatus, detail: string) => void = () => {};
  private simListener: (state: SimPanelState) => void = () => {};
  /** The page wants to be told about the simulator connection; asked for again after every reconnect. */
  private watchingSim = false;
  private plansListener: (state: PlansPanelState) => void = () => {};
  private plansResultListener: (result: PlansResult) => void = () => {};
  /** The page wants to be told which flight plans the unit has; asked for again after every reconnect. */
  private watchingPlans = false;
  private lineListener: (data: GpsData | null) => void = () => {};
  /** The page wants to be sent what goes over the GPS data line; asked for again after every reconnect. */
  private watchingLine = false;
  private worldListener: (state: WorldState | null) => void = () => {};
  /** The page wants to be told about the built-in simulator; asked for again after every reconnect. */
  private watchingWorld = false;
  /** The gauges this display shows beside the unit. */
  private readonly gauges: readonly GaugeId[];
  private gaugesListener: (gauges: PanelDef[]) => void = () => {};
  private frameListener: (frame: FrameMessage) => void = () => {};
  private lampsListener: (gauge: GaugeId, lamps: LampState) => void = () => {};

  constructor(url: string, options: LinkOptions = {}) {
    this.url = url;
    this.gauges = options.gauges ?? [];
    this.staleMs = options.staleMs ?? LINK_STALE_MS;
    this.firstRetryMs = options.firstRetryMs ?? FIRST_RETRY_MS;
    this.maxRetryMs = options.maxRetryMs ?? MAX_RETRY_MS;
    this.retryMs = this.firstRetryMs;
  }

  get status(): LinkStatus {
    return this.currentStatus;
  }

  onScreen(listener: (screen: ScreenModel) => void): void {
    this.screenListener = listener;
  }

  onStatus(listener: (status: LinkStatus, detail: string) => void): void {
    this.statusListener = listener;
  }

  /** Be told which gauges the host runs beside the unit, each time it welcomes this display. */
  onGauges(listener: (gauges: PanelDef[]) => void): void {
    this.gaugesListener = listener;
  }

  onFrame(listener: (frame: FrameMessage) => void): void {
    this.frameListener = listener;
  }

  onLamps(listener: (gauge: GaugeId, lamps: LampState) => void): void {
    this.lampsListener = listener;
  }

  /** A button of a gauge goes down, is still down, comes up. The rules of a key hold for it. */
  button(gauge: GaugeId, control: string, action: 'down' | 'hold' | 'up'): void {
    this.send({ type: 'control', gauge, control, action });
  }

  /** A knob of a gauge is turned by so many detents, clockwise when positive. */
  turn(gauge: GaugeId, control: string, steps: number): void {
    this.send({ type: 'control', gauge, control, action: 'turn', steps });
  }

  /** Be told about the simulator connection, now and as it changes (the connection page). */
  watchSim(listener: (state: SimPanelState) => void): void {
    this.simListener = listener;
    this.watchingSim = true;
    this.send({ type: 'sim', action: 'watch' });
  }

  /** Ask the unit to use another simulator connection. Carried out only for a display on the unit's own computer. */
  chooseSim(choice: SimChoice): void {
    this.send({ type: 'sim', action: 'choose', choice });
  }

  /** Ask the unit to start or stop recording the flight. */
  recordSim(on: boolean): void {
    this.send({ type: 'sim', action: 'record', on });
  }

  /** Ask the unit to steer the aircraft by its heading bug, or to stop. */
  steerSim(on: boolean): void {
    this.send({ type: 'sim', action: 'steer', on });
  }

  /** Ask the unit to try the heading bug: move it a few degrees, see whether the simulator shows it there, and put it back. */
  testBug(): void {
    this.send({ type: 'sim', action: 'test-bug' });
  }

  /** Ask for the aircraft profile with this id to be used; null: the one the aircraft itself calls for. */
  useProfile(id: string | null): void {
    this.send({ type: 'sim', action: 'profile', id });
  }

  /** Ask for the profile files to be read again. */
  readProfiles(): void {
    this.send({ type: 'sim', action: 'read-profiles' });
  }

  /** Be told which flight plans the unit has, now and as that changes, and what the unit answers to what is asked of it (the flight plan files page). */
  watchPlans(listener: (state: PlansPanelState) => void, onResult: (result: PlansResult) => void): void {
    this.plansListener = listener;
    this.plansResultListener = onResult;
    this.watchingPlans = true;
    this.send({ type: 'plans', action: 'watch' });
  }

  /**
   * Ask the unit to read a flight plan file in, or to write one of its plans as a file. Returns false
   * if nothing was sent because there is no link: a request is never kept for later.
   */
  askPlans(request: PlansRequest): boolean {
    return this.send({ type: 'plans', ...request });
  }

  /** Be sent what the unit tells a map gauge, once a second, and null when that line goes quiet (the map data page). */
  watchLine(listener: (data: GpsData | null) => void): void {
    this.lineListener = listener;
    this.watchingLine = true;
    this.send({ type: 'line', action: 'watch' });
  }

  /** Be told about the built-in simulator, now and a few times a second, and null while the unit is fed from something else (the simulator's page). */
  watchWorld(listener: (state: WorldState | null) => void): void {
    this.worldListener = listener;
    this.watchingWorld = true;
    this.send({ type: 'world', action: 'watch' });
  }

  /** Ask the built-in simulator for something. Whether it could be done is in the state that follows. */
  askWorld(command: WorldCommand): void {
    this.send({ type: 'world', action: 'command', command });
  }

  connect(): void {
    if (this.closed) return;
    this.setStatus('connecting', '');
    this.startWatchdog();
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url);
    } catch (error) {
      this.setStatus('down', error instanceof Error ? error.message : String(error));
      this.scheduleRetry();
      return;
    }
    this.socket = socket;
    this.lastHeard = performance.now();

    socket.addEventListener('open', () => {
      if (this.socket !== socket) return;
      this.lastHeard = performance.now();
      this.send({ type: 'hello', protocol: PROTOCOL_VERSION, ...(this.gauges.length > 0 ? { gauges: [...this.gauges] } : {}) });
    });

    socket.addEventListener('message', (event) => {
      if (this.socket !== socket) return; // a link already given up on
      this.lastHeard = performance.now();
      if (typeof event.data !== 'string') return;
      const message = parseUnitMessage(event.data);
      if (message === null) return;
      if (message.type === 'welcome') {
        this.retryMs = this.firstRetryMs;
        this.gaugesListener(message.gauges ?? []);
        this.setStatus('live', `${message.name} ${message.version}`);
        if (this.watchingSim) this.send({ type: 'sim', action: 'watch' });
        if (this.watchingPlans) this.send({ type: 'plans', action: 'watch' });
        if (this.watchingLine) this.send({ type: 'line', action: 'watch' });
        if (this.watchingWorld) this.send({ type: 'world', action: 'watch' });
      } else if (message.type === 'screen') {
        this.screenListener(message.screen);
      } else if (message.type === 'sim') {
        this.simListener(message.state);
      } else if (message.type === 'plans') {
        if ('state' in message) this.plansListener(message.state);
        else this.plansResultListener(message.result);
      } else if (message.type === 'line') {
        this.lineListener(message.data);
      } else if (message.type === 'world') {
        this.worldListener(message.state);
      } else if (message.type === 'frame') {
        this.frameListener(message);
      } else if (message.type === 'lamps') {
        this.lampsListener(message.gauge, message.lamps);
      } else {
        this.setStatus('refused', message.reason);
      }
    });

    socket.addEventListener('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      // A refusal (wrong protocol, bad token) will not fix itself quickly; still retry, slowly.
      if (this.currentStatus !== 'refused') this.setStatus('down', '');
      this.scheduleRetry();
    });
  }

  /** Stop for good: no more reconnecting. For a page that is going away, and for tests. */
  close(): void {
    this.closed = true;
    if (this.watchdog !== null) clearInterval(this.watchdog);
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.watchdog = null;
    this.retryTimer = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  keyDown(key: KeyId): void {
    this.send({ type: 'key', action: 'down', key });
  }

  keyUp(key: KeyId): void {
    this.send({ type: 'key', action: 'up', key });
  }

  /** The key is still down. Sent at intervals for as long as it is, or its long press never takes effect. */
  keyHold(key: KeyId): void {
    this.send({ type: 'key', action: 'hold', key });
  }

  typeChar(char: string): void {
    this.send({ type: 'char', char });
  }

  /** Tell the unit that this display is no longer holding any key. */
  releaseAll(): void {
    this.send({ type: 'release' });
  }

  /** Send a message if the link is up. Returns whether it was sent. */
  private send(message: DisplayMessage): boolean {
    if (this.socket === null || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  private setStatus(status: LinkStatus, detail: string): void {
    this.currentStatus = status;
    this.statusListener(status, detail);
  }

  private scheduleRetry(): void {
    if (this.closed) return;
    const wait = this.currentStatus === 'refused' ? this.maxRetryMs : this.retryMs;
    this.retryMs = Math.min(this.maxRetryMs, this.retryMs * 2);
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, wait);
  }

  /** Give up on a link that has gone silent, without waiting for the network to notice. */
  private startWatchdog(): void {
    if (this.watchdog !== null) return;
    this.watchdog = setInterval(
      () => {
        const socket = this.socket;
        if (socket === null || performance.now() - this.lastHeard <= this.staleMs) return;
        this.socket = null; // its late events are ignored from here on
        try {
          socket.close();
        } catch {
          // Already closing or closed.
        }
        this.setStatus('down', 'no word from the unit');
        this.scheduleRetry();
      },
      Math.max(50, Math.min(1000, this.staleMs / 3)),
    );
  }
}

/** The WebSocket address of the unit that served this page, carrying the pairing token if the page has one. */
export function unitSocketUrl(page: Location): string {
  const scheme = page.protocol === 'https:' ? 'wss:' : 'ws:';
  const token = new URLSearchParams(page.search).get('token');
  const query = token ? `?token=${encodeURIComponent(token)}` : '';
  return `${scheme}//${page.host}/ws${query}`;
}
