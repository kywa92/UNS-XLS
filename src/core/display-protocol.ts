/**
 * Messages between the unit (in the host process) and its displays.
 *
 * A display is a thin client: it shows the ScreenModel the unit sends and
 * reports key presses. Every display of one unit shows the same screen.
 * Messages are JSON text, one message per WebSocket frame.
 *
 * Beside the unit the host can run other gauges: the map display map display above it.
 * A gauge sends finished pictures (a frame), not a model of text, and has buttons
 * and knobs of its own (a control). A display says in its hello which of them it
 * shows, and is sent only theirs.
 *
 * Things that belong to one display and are therefore NOT in the protocol:
 * whether that display has captured its PC keyboard, which hotspot looks
 * pressed, and the blink phase of flashing items.
 */

import type { GpsData } from './bus/gps-data.ts';
import type { KeyId } from './cdu/keys.ts';
import { isKeyId } from './cdu/keys.ts';
import type { ScreenModel } from './cdu/screen.ts';
import type { Palette } from './mfd/glass/frame.ts';
import { checkPalette } from './mfd/glass/frame.ts';
import type { GaugeId, LampState, PanelDef } from './mfd/unit/contract.ts';
import { isGaugeId } from './mfd/unit/contract.ts';
import type { PlansPanelState, PlansRequest, PlansResult } from './fpl/files-panel.ts';
import { checkPlansRequest } from './fpl/files-panel.ts';
import type { SimChoice, SimPanelState } from './sim/panel.ts';
import { checkSimChoice } from './sim/panel.ts';
import { isProfileId } from './sim/profile.ts';
import type { WorldCommand, WorldState } from './world/control.ts';
import { checkWorldCommand } from './world/control.ts';

/**
 * Raised whenever a display and a unit of different versions would misunderstand
 * each other. Version 2 added the `hold` key message and the rules that go with it.
 *
 * The `sim` messages were added without a
 * new version: a display that does not know them never sends one, and a unit
 * that does not know them ignores them like any other message it cannot read.
 * The `plans` messages were added
 * in the same way, and so were the `steer`, `test-bug`, `profile` and
 * `read-profiles` actions of the `sim` messages, the `line`
 * messages (the map data page), the `world` messages (the simulator's page), and
 * the gauges with `control`, `frame` and `lamps`: a display
 * that names no gauge in its hello is sent nothing of any.
 */
export const PROTOCOL_VERSION = 2;

/**
 * The most bytes a display may send in one message. The unit's server cuts off a display
 * that sends more (src/host/ws.ts), so a display that has something long to send, a flight
 * plan file, looks at this first.
 */
export const MAX_DISPLAY_MESSAGE_BYTES = 64 * 1024;

/**
 * Timing both sides rely on.
 *
 * Unit to display: when nothing has changed, the unit still sends the current
 * screen again every KEEP_ALIVE_MS. A display that has heard nothing for
 * LINK_STALE_MS treats the link as lost and shows that, instead of an old screen.
 *
 * Display to unit: while a key is held, the display says so again (`hold`)
 * every KEY_HOLD_REFRESH_MS. Two rules on the unit use that:
 *
 *   - A long press (ON for three seconds, BACK for 0.8) takes effect only
 *     when a `hold` arrives after the hold time has passed: the display has
 *     to say, at that point, that the key is still down. A display that has
 *     gone silent therefore cannot complete a long press, however long the
 *     key had been down before. A long press takes effect up to
 *     KEY_HOLD_REFRESH_MS late, or later if the confirmations are delayed.
 *   - A key that has not been confirmed for KEY_HOLD_TIMEOUT_MS is released,
 *     so that it does not stay down for good and swallow the next press.
 *
 * The first rule is the safeguard. The second alone would not be one: a key
 * released 1.5 s after its last confirmation is still down when a 3-second
 * hold comes due, if it had been held for more than half of it.
 */
export const KEEP_ALIVE_MS = 2000;
export const LINK_STALE_MS = 6000;
export const KEY_HOLD_REFRESH_MS = 100;
export const KEY_HOLD_TIMEOUT_MS = 1500;

/** A knob message turns at most this many detents. A display sends what the hand did; this keeps out what no hand does. */
export const MAX_TURN_STEPS = 12;

/** A picture of a gauge on its way to a display (PROTOCOL.md, section 2.9). */
export interface FrameMessage {
  type: 'frame';
  gauge: GaugeId;
  /** Goes up by one with every picture that differs from the one before. A keep-alive repeats the number. */
  seq: number;
  width: number;
  height: number;
  palette: Palette;
  /** 0 (dark) to 1. */
  brightness: number;
  /** Bits for each pixel, packed as mfd/glass/pack.ts packs them. */
  bits: 1 | 2 | 4 | 8;
  /** The packed pixels, deflated (raw, without a header) and written as base64. */
  data: string;
}

/** Sent by a display. */
export type DisplayMessage =
  /** The first message. `gauges` are those it shows beside the unit; left out, it shows none. */
  | { type: 'hello'; protocol: number; gauges?: GaugeId[] }
  /** `down` when the key goes down, `hold` at intervals while it stays down, `up` when it is let go. */
  | { type: 'key'; action: 'down' | 'up' | 'hold'; key: KeyId }
  /** A character typed directly (PC keyboard plus and minus). */
  | { type: 'char'; char: string }
  /** Release every key and every button this display is holding (its window lost focus). */
  | { type: 'release' }
  /** A button of a gauge, as with a key: `down`, `hold` at intervals while it is down, and `up`. */
  | { type: 'control'; gauge: GaugeId; control: string; action: 'down' | 'up' | 'hold' }
  /** A knob of a gauge turned by `steps` detents, clockwise when positive. */
  | { type: 'control'; gauge: GaugeId; control: string; action: 'turn'; steps: number }
  /**
   * The connection page. `watch` asks to be told about the simulator connection, now and
   * whenever it changes, and `unwatch` ends that. `choose` asks for another connection and
   * `record` starts or stops recording the flight; these two are carried out only for a
   * display on the unit's own computer, and silently not for any other. `steer` has the unit
   * move the aircraft's heading bug, or stop; `test-bug` has it try the bug (move it a few
   * degrees, see whether the simulator shows it there, and put it back); `profile` has the
   * aircraft profile with this id used (null: the one the aircraft itself calls for); and
   * `read-profiles` has the profile files read again. Any display may ask for these four, as
   * any display may press the unit's keys: they do no more than set the heading bug in one of
   * the ways the files on the unit's own computer allow.
   */
  | { type: 'sim'; action: 'watch' | 'unwatch' | 'test-bug' | 'read-profiles' }
  | { type: 'sim'; action: 'choose'; choice: SimChoice }
  | { type: 'sim'; action: 'record' | 'steer'; on: boolean }
  | { type: 'sim'; action: 'profile'; id: string | null }
  /**
   * The flight plan files page. `watch` asks to be told which flight plans the unit has, now
   * and whenever that changes, and `unwatch` ends that. `import` hands the unit the text of
   * a flight plan file of another program to read in, and `export` asks for one of the unit's
   * plans as such a file (fpl/files-panel.ts). Each of the two is answered once, to the
   * display that asked.
   */
  | { type: 'plans'; action: 'watch' | 'unwatch' }
  | ({ type: 'plans' } & PlansRequest)
  /** The map data page. `watch` asks to be sent what goes over the GPS data line, now and once a second; `unwatch` ends that. */
  | { type: 'line'; action: 'watch' | 'unwatch' }
  /**
   * The simulator's page. `watch` asks to be told about the built-in simulator, now and a few times a second, and
   * `unwatch` ends that. `command` asks it for something (world/control.ts). Any display may: the aircraft it moves
   * is nobody's but this program's.
   */
  | { type: 'world'; action: 'watch' | 'unwatch' }
  | { type: 'world'; action: 'command'; command: WorldCommand };

/** Sent by the unit. */
export type UnitMessage =
  /** The answer to a hello. `gauges` are those the host runs beside the unit. */
  | { type: 'welcome'; protocol: number; name: string; version: string; gauges?: PanelDef[] }
  | FrameMessage
  /** The lamps on a gauge's bezel, when they change and with the first picture. */
  | { type: 'lamps'; gauge: GaugeId; lamps: LampState }
  | { type: 'screen'; seq: number; screen: ScreenModel }
  | { type: 'refused'; reason: string }
  /** The simulator connection, for a display that asked to watch it. At most twice a second. */
  | { type: 'sim'; state: SimPanelState }
  /** The flight plans the unit has, for a display that asked to watch them, and the answer to what a display asked for. */
  | { type: 'plans'; state: PlansPanelState }
  | { type: 'plans'; result: PlansResult }
  /** What the unit tells a map gauge (bus/gps-data.ts), for a display that asked to watch it: each message as it is sent, and null when the line goes quiet. */
  | { type: 'line'; data: GpsData | null }
  /** The built-in simulator, for a display that asked to watch it. Null while the unit is fed from something else, or from nothing. */
  | { type: 'world'; state: WorldState | null };

/** A control's name: letters, digits and underscores, as a panel gives them. */
const CONTROL_NAME = /^[A-Za-z0-9_]{1,32}$/;
/** The largest picture a display takes, a side, and the longest text of packed pixels: far more than any gauge has. */
const MAX_FRAME_SIDE = 2048;
const MAX_FRAME_DATA = 6_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse and validate a message from a display. Returns null for anything malformed. */
export function parseDisplayMessage(text: string): DisplayMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  switch (value['type']) {
    case 'hello': {
      if (typeof value['protocol'] !== 'number') return null;
      const { gauges } = value;
      if (gauges === undefined) return { type: 'hello', protocol: value['protocol'] };
      if (!Array.isArray(gauges) || gauges.length > 8 || !gauges.every(isGaugeId)) return null;
      return { type: 'hello', protocol: value['protocol'], gauges: [...new Set(gauges)] };
    }
    case 'control': {
      const { gauge, control, action, steps } = value;
      if (!isGaugeId(gauge) || typeof control !== 'string' || !CONTROL_NAME.test(control)) return null;
      if (action === 'down' || action === 'up' || action === 'hold') return { type: 'control', gauge, control, action };
      if (action !== 'turn' || typeof steps !== 'number' || !Number.isInteger(steps) || steps === 0 || Math.abs(steps) > MAX_TURN_STEPS) return null;
      return { type: 'control', gauge, control, action, steps };
    }
    case 'key': {
      const { action, key } = value;
      if ((action !== 'down' && action !== 'up' && action !== 'hold') || typeof key !== 'string' || !isKeyId(key)) return null;
      return { type: 'key', action, key };
    }
    case 'char': {
      const char = value['char'];
      return typeof char === 'string' && char.length === 1 ? { type: 'char', char } : null;
    }
    case 'release':
      return { type: 'release' };
    case 'sim': {
      const action = value['action'];
      if (action === 'watch' || action === 'unwatch' || action === 'test-bug' || action === 'read-profiles') return { type: 'sim', action };
      if (action === 'record' || action === 'steer') return typeof value['on'] === 'boolean' ? { type: 'sim', action, on: value['on'] } : null;
      if (action === 'profile') {
        // An id is a short word or the name of a file, never a path: the unit looks it up among the profiles it has.
        const id = value['id'];
        return id === null || isProfileId(id) ? { type: 'sim', action, id } : null;
      }
      if (action === 'choose') {
        // The choice is checked as strictly here as when it is read from the settings file.
        const choice = checkSimChoice(value['choice']);
        return choice === null ? null : { type: 'sim', action, choice };
      }
      return null;
    }
    case 'plans': {
      const action = value['action'];
      if (action === 'watch' || action === 'unwatch') return { type: 'plans', action };
      // What is asked is checked as strictly as anything else that comes from outside the unit.
      const request = checkPlansRequest(value);
      return request === null ? null : { type: 'plans', ...request };
    }
    case 'line': {
      const action = value['action'];
      return action === 'watch' || action === 'unwatch' ? { type: 'line', action } : null;
    }
    case 'world': {
      const action = value['action'];
      if (action === 'watch' || action === 'unwatch') return { type: 'world', action };
      const command = action === 'command' ? checkWorldCommand(value['command']) : null;
      return command === null ? null : { type: 'world', action: 'command', command };
    }
    default:
      return null;
  }
}

function parseFrame(value: Record<string, unknown>): FrameMessage | null {
  const { gauge, seq, width, height, brightness, bits, data } = value;
  const palette = checkPalette(value['palette']);
  if (!isGaugeId(gauge) || typeof seq !== 'number' || palette === null) return null;
  const side = (length: unknown): length is number => typeof length === 'number' && Number.isInteger(length) && length >= 1 && length <= MAX_FRAME_SIDE;
  if (!side(width) || !side(height) || typeof brightness !== 'number' || !(brightness >= 0 && brightness <= 1)) return null;
  if (bits !== 1 && bits !== 2 && bits !== 4 && bits !== 8) return null;
  if (typeof data !== 'string' || data.length > MAX_FRAME_DATA) return null;
  return { type: 'frame', gauge, seq, width, height, palette, brightness, bits, data };
}

/**
 * Parse a message from the unit. The display trusts the unit it loaded its own
 * code from, so this checks only what the display relies on to stay upright.
 */
export function parseUnitMessage(text: string): UnitMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  switch (value['type']) {
    case 'welcome':
      if (typeof value['protocol'] !== 'number') return null;
      return {
        type: 'welcome',
        protocol: value['protocol'],
        name: String(value['name'] ?? ''),
        version: String(value['version'] ?? ''),
        gauges: Array.isArray(value['gauges']) ? (value['gauges'].filter((gauge) => isRecord(gauge) && isGaugeId(gauge['gauge'])) as unknown as PanelDef[]) : [],
      };
    case 'frame':
      return parseFrame(value);
    case 'lamps': {
      const { gauge, lamps } = value;
      if (!isGaugeId(gauge) || !isRecord(lamps)) return null;
      return { type: 'lamps', gauge, lamps: Object.fromEntries(Object.entries(lamps).map(([name, lit]) => [name, lit === true])) };
    }
    case 'screen': {
      const screen = value['screen'];
      if (typeof value['seq'] !== 'number' || !isRecord(screen) || !Array.isArray(screen['rows'])) return null;
      return { type: 'screen', seq: value['seq'], screen: screen as unknown as ScreenModel };
    }
    case 'refused':
      return { type: 'refused', reason: String(value['reason'] ?? '') };
    case 'sim': {
      const state = value['state'];
      return isRecord(state) && isRecord(state['choice']) && isRecord(state['status']) ? { type: 'sim', state: state as unknown as SimPanelState } : null;
    }
    case 'plans': {
      const { state, result } = value;
      if (isRecord(state) && Array.isArray(state['stored'])) return { type: 'plans', state: state as unknown as PlansPanelState };
      if (isRecord(result) && typeof result['id'] === 'number' && typeof result['ok'] === 'boolean') return { type: 'plans', result: result as unknown as PlansResult };
      return null;
    }
    case 'line': {
      const data = value['data'];
      if (data === null) return { type: 'line', data: null };
      return isRecord(data) && Array.isArray(data['route']) ? { type: 'line', data: data as unknown as GpsData } : null;
    }
    case 'world': {
      const state = value['state'];
      if (state === null) return { type: 'world', state: null };
      return isRecord(state) && isRecord(state['aircraft']) && isRecord(state['told']) ? { type: 'world', state: state as unknown as WorldState } : null;
    }
    default:
      return null;
  }
}
