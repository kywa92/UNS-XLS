/**
 * The CDU state machine: power, brightness, paging, and the hybrid entry model.
 *
 * Entry model:
 *
 *   Everything typed goes into one entry buffer, always visible in the
 *   scratchpad strip below line 10.
 *
 *   Cursor flow: press a line select key to put the
 *   yellow cursor box on a field, type, press ENTER. The cursor then moves to
 *   the page's next enterable field. A refused entry makes the field flash.
 *   Pressing the same line select key again takes the cursor away.
 *
 *   Scratchpad flow: type first, then press the line select
 *   key beside the field. The buffer is dropped straight into that field.
 *
 * Pages can open sub-pages on top of themselves (waypoint confirmation, for
 * example). A sub-page returns to its opener when it finishes or when the
 * pilot backs out; a selector key abandons it.
 *
 * This class has no DOM, Electron or timer dependencies. The host feeds it key
 * events and calls tick() regularly; it answers with a ScreenModel. Whether a
 * display has captured its PC keyboard is that display's business, not the
 * unit's, so it is not here.
 */

import type { GpsData, MapMode } from '../bus/gps-data.ts';
import type { FileExport, FileImport, ImportTarget, PlanSummary, PlansPanelState } from '../fpl/files-panel.ts';
import { fileExtension, readPlanFile, writePlanFile } from '../fpl/formats/files.ts';
import type { PlanId, PlanProcedures, PlanWaypoint } from '../fpl/plans.ts';
import type { WrittenFormat } from '../fpl/portable.ts';
import { portableFromPlan } from '../fpl/transfer.ts';
import type { NavSource } from '../navdb/types.ts';
import type { ProfileTurns } from '../sim/profile.ts';
import type { LinkCapabilities, LinkInfo, LinkStatus, OwnshipSample, SlowState } from '../sim/types.ts';
import { gpsData } from './gps-output.ts';
import type { KeyId, LskKey, SectionKey } from './keys.ts';
import { isLskKey, isSectionKey, keyChar } from './keys.ts';
import type { Field, Page, PageContext, PageNavigator } from './page.ts';
import { FPL_LIST } from './pages/flight-plan.ts';
import { InitializationPage } from './pages/initialization.ts';
import { buildSections } from './pages/sections.ts';
import type { ScreenModel } from './screen.ts';
import { ScreenBuilder } from './screen.ts';
import type { ProbeRefusal } from './system.ts';
import { APP_NAME, SystemState } from './system.ts';

export interface CduOptions {
  /** The clock that everything is timed by, in milliseconds. It must never go back. Injected so tests can control time. */
  now?: () => number;
  /** The time of day in milliseconds since the Unix epoch, for the unit's own clock. Left out: `now`. */
  wallNow?: () => number;
  /** Length of the power-up self test. */
  selfTestMs?: number;
  /** Start with power applied (default true). */
  startPowered?: boolean;
  /** The navigation database. Defaults to an empty one, in which every identifier is a pilot waypoint. */
  nav?: NavSource;
  /** The stored flight plans kept from the last time the unit ran. Defaults to none. */
  storedPlans?: ReadonlyMap<number, readonly PlanWaypoint[]>;
  /** What those plans remember of a departure, an arrival and an approach. */
  storedProcedures?: ReadonlyMap<number, PlanProcedures>;
  /**
   * When true, a long press (ON to switch off, BACK to clear) takes effect only when
   * keyHeld() confirms, after the hold time has passed, that the key is still down.
   * The host sets it, because its key presses come from displays that can vanish
   * with a key down, and silence must never complete a long press. When false
   * (the default) a key is down from keyDown to keyUp and time alone completes it.
   */
  holdsNeedConfirmation?: boolean;
}

export const BRIGHTNESS_LEVELS = [0.3, 0.5, 0.75, 1] as const;
/** The unit powers up at 75 % brightness. */
const DEFAULT_BRIGHTNESS_INDEX = 2;

/** The entry buffer holds one display line. */
export const BUFFER_MAX = 24;
/** Hold ON this long to switch off. */
export const POWER_OFF_HOLD_MS = 3000;
/**
 * Shown on the scratchpad when ON is pressed while the unit is running. A short press
 * does not switch the unit off, and nothing on the bezel says that a long one does.
 */
export const SHUTDOWN_HINT = 'HOLD BUTTON TO SHUT DOWN';
/** ENTER with something typed and no cursor on the page: a line select key says where it goes. */
const NO_CURSOR = 'SELECT WITH LINE KEY';
/** The same on a page that takes nothing. */
const NO_FIELD = 'ERASE THE TEXT FIRST';
/** How long the hint stays once ON has been let go. */
export const SHUTDOWN_HINT_MS = 3000;
const SHUTDOWN_NOTICE_MS = 1200;
/** UNS-XLS addition: hold BACK to clear the whole entry buffer. */
export const BACK_CLEAR_HOLD_MS = 800;
const REJECT_FLASH_MS = 2000;

/** Characters the entry buffer can hold: the CDU keyboard's set plus an explicit plus sign. */
const TYPEABLE = /^[A-Z0-9#* +-]$/;

type Power = 'off' | 'selftest' | 'on' | 'shutdown';

type Location =
  | { kind: 'init' }
  | { kind: 'section'; key: SectionKey; index: number };

/** A sub-page shown on top of the base page, and the cursor the page beneath it had. */
interface Overlay {
  page: Page;
  cursorBelow: string | null;
}

/** Everything needed to come back to exactly where MSG was pressed. */
interface SavedPlace {
  location: Location;
  overlays: Overlay[];
  cursorFieldId: string | null;
}

interface Hold {
  since: number;
  /** The long-press action for this press has already run. */
  fired: boolean;
}

/** A read-only summary, mainly for tests and debugging. */
export interface CduSnapshot {
  power: Power;
  pageId: string | null;
  buffer: string;
  notice: string | null;
  cursorFieldId: string | null;
  brightness: number;
}

export class Cdu {
  readonly system: SystemState;

  private readonly now: () => number;
  private readonly selfTestMs: number;
  private readonly holdsNeedConfirmation: boolean;
  private readonly listeners = new Set<() => void>();
  private readonly held = new Map<KeyId, Hold>();
  private readonly nav: PageNavigator;

  private sections = buildSections();
  private initPage = new InitializationPage();

  private power: Power = 'off';
  private powerDeadline = 0;
  private brightnessIndex = DEFAULT_BRIGHTNESS_INDEX;
  private buffer = '';
  private notice: string | null = null;
  /** When the shutdown hint is to be taken away again; 0 while ON is still down or no hint is showing. */
  private hintUntil = 0;
  private cursorFieldId: string | null = null;
  private rejectUntil = 0;
  private location: Location = { kind: 'init' };
  private overlays: Overlay[] = [];
  /** Where the MSG key returns to after the last message page. */
  private returnPlace: SavedPlace | null = null;

  constructor(options: CduOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.selfTestMs = options.selfTestMs ?? 3000;
    this.holdsNeedConfirmation = options.holdsNeedConfirmation ?? false;
    this.system = new SystemState({
      now: this.now,
      ...(options.wallNow ? { wallNow: options.wallNow } : {}),
      ...(options.nav ? { nav: options.nav } : {}),
      ...(options.storedPlans ? { storedPlans: options.storedPlans } : {}),
      ...(options.storedProcedures ? { storedProcedures: options.storedProcedures } : {}),
    });
    this.nav = {
      open: (page) => this.openOverlay(page),
      close: () => this.closeOverlay(),
      show: (section, index = 0) => this.goTo({ kind: 'section', key: section, index }),
      setCursor: (fieldId) => {
        this.cursorFieldId = fieldId;
        this.rejectUntil = 0;
      },
      notice: (message) => {
        this.notice = message;
      },
    };
    if (options.startPowered ?? true) this.powerOn();
  }

  // ---------------------------------------------------------------- host API

  /** Subscribe to state changes. Returns an unsubscribe function. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** A key went down. Repeats while the key stays down are ignored. */
  keyDown(key: KeyId): void {
    if (this.held.has(key)) return;
    this.held.set(key, { since: this.now(), fired: false });
    this.handleKey(key);
    this.changed();
  }

  /**
   * The key is confirmed to be still down. Never a press: it does nothing for a key
   * that is not down. With holdsNeedConfirmation, this is the moment a long press
   * that has lasted long enough takes effect.
   */
  keyHeld(key: KeyId): void {
    if (!this.holdsNeedConfirmation || !this.held.has(key)) return;
    if (this.longPress(key, this.now())) this.changed();
  }

  keyUp(key: KeyId): void {
    this.held.delete(key);
    if (key === 'ON' && this.notice === SHUTDOWN_HINT) this.hintUntil = this.now() + SHUTDOWN_HINT_MS;
  }

  /** A complete, short key press. */
  press(key: KeyId): void {
    this.keyDown(key);
    this.keyUp(key);
  }

  /** Put a character straight into the entry buffer (PC keyboard '+' and '-'). */
  typeChar(char: string): void {
    if (this.power !== 'on') return;
    this.notice = null;
    this.appendChar(char.toUpperCase());
    this.changed();
  }

  // ---------------------------------------------------------- simulator link

  /** The unit is attached to a simulator link (the host says which), or to none. */
  simAttach(info: LinkInfo | null): void {
    this.system.simAttach(info);
    this.changed();
  }

  /** The link reports its state, and what it is if that has become known. */
  simStatus(status: LinkStatus, info?: LinkInfo): void {
    this.system.simStatus(status, info);
    this.changed();
  }

  /**
   * The aircraft's state, 10 to 20 times a second while a link is live.
   * Returns false if the sample was refused because a value in it cannot be.
   */
  simOwnship(sample: OwnshipSample): boolean {
    const taken = this.system.simOwnship(sample);
    if (taken) this.changed();
    return taken;
  }

  /** The host says who sets the heading bug in the simulator, or that nobody can. */
  onHeadingBug(listener: ((magneticDegrees: number) => void) | null): void {
    this.system.onHeadingBug(listener);
  }

  /**
   * The pilot has the unit steer the aircraft by its heading bug, or has it stop. False where the
   * connection cannot set the bug, and for a unit that is not switched on: a dark unit steers nothing,
   * whoever asks.
   */
  setSteering(on: boolean): boolean {
    if (on && this.power !== 'on') return false;
    const done = this.system.setSteering(on);
    this.changed();
    return done;
  }

  /** The host says what the link can do with the heading bug now, and whether the simulator shows where the bug is. */
  simBug(headingBug: LinkCapabilities['headingBug'], shown: boolean = true): void {
    this.system.simBug(headingBug, shown);
    this.changed();
  }

  /** The aircraft's profile has been chosen, or another one has. Null: no profile applies. */
  simAircraft(profile: { turns: ProfileTurns | null } | null): void {
    this.system.simAircraft(profile);
    this.changed();
  }

  /** The pilot has the unit try the heading bug. Returns why the test was not made, or null. A unit that is not switched on moves no bug. */
  probeBug(): ProbeRefusal | null {
    if (this.power !== 'on') return 'unit-off';
    const refused = this.system.probeBug();
    this.changed();
    return refused;
  }

  /**
   * The way to the heading bug is about to change or to go (another aircraft profile, the end of the
   * connection): a test of the bug that is under way is given up, and the bug is put back first, by
   * the way it was moved.
   */
  endBugTest(): boolean {
    const ended = this.system.endProbe();
    if (ended) this.changed();
    return ended;
  }

  /** Autopilot, radios and aircraft identity: about once a second, and when one of them changes. Returns false if it was refused. */
  simSlow(state: SlowState): boolean {
    const taken = this.system.simSlow(state);
    if (taken) this.changed();
    return taken;
  }

  /** Another navigation database takes the place of the one in use. Pages that are open keep the records they already show. */
  setNav(nav: NavSource): void {
    this.system.setNav(nav);
    this.changed();
  }

  // ------------------------------------------------------------- the data line

  /** What the unit sends to a map gauge now. Null while it sends nothing: it is switched off, or in its self test. */
  gpsData(): GpsData | null {
    return this.power === 'on' ? gpsData(this.system) : null;
  }

  /** The map gauge says what it shows. In PLAN the flight plan page offers STEP. */
  setMapMode(mode: MapMode): void {
    if (this.system.stepper.mode === mode) return;
    this.system.stepper.setMode(mode);
    this.changed();
  }

  // ------------------------------------------------------- flight plan files

  /** What the flight plan files page shows of the unit: the plans there are, each in a line. */
  plansPanel(): PlansPanelState {
    const plans = this.system.plans;
    const summary = (id: PlanId): PlanSummary => {
      const waypoints = plans.waypoints(id);
      return { origin: waypoints[0]?.ident ?? '', destination: plans.destination(id), waypoints: waypoints.length };
    };
    const numbers = [...plans.storedPlans().keys()].sort((a, b) => a - b);
    return {
      active: plans.waypoints('active').length > 0 ? summary('active') : null,
      stored: numbers.map((number) => ({ number, ...summary(number) })),
      nextFree: plans.nextFree(),
      powered: this.power === 'on',
    };
  }

  /**
   * A flight plan file of another program is read into the unit: `text` is what the file holds.
   * It becomes the stored plan of the lowest free number, or the active plan. A file that cannot
   * be taken whole changes nothing, and the answer says why.
   */
  importFile(text: string, target: ImportTarget): FileImport {
    // A unit that is switched off flies nothing: its active plan is made when it is switched on.
    if (target === 'active' && this.power !== 'on') {
      return { ok: false, reason: 'The unit is switched off and has no active flight plan. Switch it on, or read the file into a stored flight plan.' };
    }
    const read = readPlanFile(text);
    if ('error' in read) return { ok: false, reason: `The file was not read: ${read.error}.` };
    const taken = this.system.importPlan(read.plan, target);
    if (!taken.ok) return taken;
    this.changed();
    const waypoints = this.system.plans.waypoints(taken.plan);
    return {
      ok: true,
      plan: taken.plan,
      origin: waypoints[0]?.ident ?? '',
      destination: this.system.plans.destination(taken.plan),
      waypoints: waypoints.length,
      fileKind: read.kind,
      notes: [...read.notes, ...taken.notes],
    };
  }

  /**
   * A flight plan of the unit as a file for another program. `cruiseFt` is the cruising altitude
   * to write into a file for MSFS, which wants one and which the unit does not keep.
   */
  exportFile(plan: PlanId, format: WrittenFormat, cruiseFt: number | null = null): FileExport {
    const made = portableFromPlan(this.system.plans, plan, this.system.nav, format);
    if (!made.ok) return made;
    made.plan.cruiseFt = cruiseFt;
    // X-Plane wants the cycle of the data a plan was made with. With no data, it gets the year and month, as other programs write it.
    const cycle = this.system.nav.info?.cycle ?? '';
    const date = new Date(this.system.unitNow());
    const yearMonth = `${String(date.getUTCFullYear() % 100).padStart(2, '0')}${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
    const text = writePlanFile(made.plan, format, { cycle: /^\d{4}$/.test(cycle) ? cycle : yearMonth, departureName: made.departureName, destinationName: made.destinationName });
    // A name of letters and digits can be typed on any keypad that asks for it.
    const ends = `${made.plan.waypoints[0]?.ident ?? ''}${made.plan.waypoints.at(-1)?.ident ?? ''}`.replace(/[^A-Z0-9]/g, '');
    return { ok: true, name: `${ends === '' ? 'PLAN' : ends}.${fileExtension(format)}`, text, notes: made.notes };
  }

  /** Advance time-driven behaviour: self test, power-off hold, BACK hold, flash expiry, a link gone silent. */
  tick(): void {
    const t = this.now();
    let changed = false;

    // A link that stops sending without saying so is noticed here.
    if (this.system.refreshSim()) changed = true;
    // And so is the day on which the navigation data runs out.
    if (this.system.refreshDatabase()) changed = true;
    // A test of the heading bug ends when the simulator has had its time.
    if (this.system.tickProbe()) changed = true;

    if (this.power === 'selftest' && t >= this.powerDeadline) {
      this.power = 'on';
      this.system.powered = true;
      this.location = { kind: 'init' };
      this.overlays = [];
      this.placeInitialCursor();
      changed = true;
    } else if (this.power === 'shutdown' && t >= this.powerDeadline) {
      this.power = 'off';
      changed = true;
    }

    // Long presses complete here by time alone, unless they have to be confirmed (see keyHeld).
    if (!this.holdsNeedConfirmation) {
      if (this.longPress('ON', t)) changed = true;
      if (this.longPress('BACK', t)) changed = true;
    }

    if (this.rejectUntil !== 0 && t >= this.rejectUntil) {
      this.rejectUntil = 0;
      changed = true;
    }

    if (this.hintUntil !== 0 && t >= this.hintUntil) {
      this.hintUntil = 0;
      if (this.notice === SHUTDOWN_HINT) {
        this.notice = null;
        changed = true;
      }
    }

    if (changed) this.changed();
  }

  /** Carry out the long-press action of a key that has been down long enough. Returns true if it did. */
  private longPress(key: KeyId, t: number): boolean {
    const hold = this.held.get(key);
    if (!hold || hold.fired) return false;

    if (key === 'ON' && (this.power === 'on' || this.power === 'selftest') && t - hold.since >= POWER_OFF_HOLD_MS) {
      hold.fired = true;
      this.leaveShownPages(null);
      this.dropReturnPlace();
      // A unit that is switched off does not steer: it lets go of the heading bug here, not when it is switched on again.
      // And a test of the bug that is under way ends here, with the bug put back: a dark unit writes nothing.
      this.system.endProbe();
      this.system.setSteering(false);
      this.system.powered = false;
      this.power = 'shutdown';
      this.powerDeadline = t + SHUTDOWN_NOTICE_MS;
      return true;
    }
    if (key === 'BACK' && this.power === 'on' && t - hold.since >= BACK_CLEAR_HOLD_MS) {
      hold.fired = true;
      this.buffer = '';
      this.notice = null;
      this.rejectUntil = 0;
      return true;
    }
    return false;
  }

  snapshot(): CduSnapshot {
    return {
      power: this.power,
      pageId: this.power === 'on' ? this.currentPage().id : null,
      buffer: this.buffer,
      notice: this.notice,
      cursorFieldId: this.cursorFieldId,
      brightness: BRIGHTNESS_LEVELS[this.brightnessIndex] ?? 1,
    };
  }

  /** Everything the display needs for one frame. */
  getScreen(): ScreenModel {
    const b = new ScreenBuilder();

    if (this.power === 'selftest') {
      this.renderSelfTest(b);
    } else if (this.power === 'shutdown') {
      b.center(5, 'SYSTEM TURNING OFF', 'white');
    } else if (this.power === 'on') {
      this.currentPage().render(b, this.context());
    }

    const running = this.power === 'on';
    const lamp = running ? this.system.lampState() : 'off';

    return {
      power: this.power === 'off' ? 'off' : 'on',
      brightness: BRIGHTNESS_LEVELS[this.brightnessIndex] ?? 1,
      rows: b.rows,
      markers: b.markers,
      scratchpad: {
        text: running ? this.buffer : '',
        message: running ? this.notice : null,
      },
      msgLamp: lamp,
      animated: b.animated || lamp === 'flash',
    };
  }

  // ------------------------------------------------------------ key handling

  private handleKey(key: KeyId): void {
    if (key === 'ON') {
      if (this.power === 'off') {
        this.powerOn();
        // Do not let this same press count towards the power-off hold.
        const hold = this.held.get('ON');
        if (hold) hold.fired = true;
      } else if (this.power === 'on') {
        // A press alone does not switch off. Say what does: it stays while the key is down, and a little after.
        this.notice = SHUTDOWN_HINT;
        this.hintUntil = 0;
      }
      return;
    }
    if (this.power === 'off') return;

    if (key === 'BRT') {
      this.brightnessIndex = (this.brightnessIndex + 1) % BRIGHTNESS_LEVELS.length;
      return;
    }
    if (this.power !== 'on') return;

    this.notice = null;

    const char = keyChar(key);
    if (char !== null) {
      this.appendChar(char);
      return;
    }
    if (key === 'PLUSMINUS') {
      this.toggleSign();
      return;
    }
    if (key === 'BACK') {
      this.handleBack();
      return;
    }
    if (key === 'ENTER') {
      this.handleEnter();
      return;
    }
    if (isLskKey(key)) {
      this.handleLsk(key);
      return;
    }
    if (key === 'PRV') {
      this.stepPage(-1);
      return;
    }
    if (key === 'NXT') {
      this.stepPage(1);
      return;
    }
    if (isSectionKey(key)) this.selectSection(key);
  }

  private appendChar(char: string): void {
    if (!TYPEABLE.test(char)) return;
    if (this.buffer.length >= BUFFER_MAX) return;
    this.buffer += char;
    this.rejectUntil = 0;
  }

  /**
   * The +/- key: first press types a minus, pressing again flips the sign just typed.
   * In an airway entry, which begins with `#`, it is the plus between the airway and
   * the waypoint where it is left (`#J501+RZS`), and a second press changes nothing.
   */
  private toggleSign(): void {
    const last = this.buffer.slice(-1);
    if (this.buffer.startsWith('#')) {
      if (last !== '+') this.appendChar('+');
    } else if (last === '-') this.buffer = this.buffer.slice(0, -1) + '+';
    else if (last === '+') this.buffer = this.buffer.slice(0, -1) + '-';
    else this.appendChar('-');
    this.rejectUntil = 0;
  }

  /**
   * BACK: erase the last typed character; with the cursor on a field and
   * nothing typed, do that field's own alternative action (next option,
   * DELETE?, return to automatic; a plain field has none); with no cursor,
   * go back: out of a sub-page, or to the previous page of the section.
   */
  private handleBack(): void {
    if (this.buffer.length > 0) {
      this.buffer = this.buffer.slice(0, -1);
      this.rejectUntil = 0;
      return;
    }
    const field = this.cursorField();
    if (field) {
      field.cycle?.();
      return;
    }
    if (this.currentPage().onBack?.(this.context())) return;
    if (this.overlays.length > 0) {
      this.closeOverlay();
      return;
    }
    if (this.location.kind === 'section' && this.location.index > 0) this.stepPage(-1);
  }

  private handleEnter(): void {
    const field = this.cursorField();
    if (field) {
      this.commit(field, true);
      return;
    }
    // Something typed is meant for a field, and no cursor says which. It is not passed over: ENTER would mean something else.
    if (this.buffer.length > 0) {
      this.notice = this.pageFields().length > 0 ? NO_CURSOR : NO_FIELD;
      return;
    }
    this.currentPage().onEnter?.(this.context());
  }

  private handleLsk(key: LskKey): void {
    // With nothing typed, a page can give a key a meaning of its own.
    if (this.buffer.length === 0 && this.currentPage().onLineKey?.(key, this.context())) {
      this.rejectUntil = 0;
      return;
    }

    const candidates = this.pageFields().filter((f) => f.lsk === key);
    const first = candidates[0];
    if (!first) return;

    if (this.buffer.length > 0) {
      // Scratchpad flow: drop the buffer into this key's field.
      const target = candidates.find((f) => f.id === this.cursorFieldId) ?? first;
      this.commit(target, false);
      return;
    }

    // Cursor flow: put the cursor on the field. Repeated presses step through
    // the key's fields (it can serve one on each of its two lines) and then
    // take the cursor away again.
    const currentIndex = candidates.findIndex((f) => f.id === this.cursorFieldId);
    const next = candidates[currentIndex + 1];
    this.cursorFieldId = next ? next.id : null;
    this.rejectUntil = 0;
  }

  /**
   * Offer the entry buffer to a field, or verify the field when nothing was typed.
   * `viaCursor` is true for ENTER (cursor flow) and false for a line-select drop-in.
   */
  private commit(field: Field, viaCursor: boolean): void {
    const pageBefore = this.currentPage();

    if (this.buffer.length === 0) {
      if (!viaCursor) return;
      const verdict = field.verify?.();
      if (this.currentPage() !== pageBefore) return; // the field opened or closed a page, which now owns the cursor
      if (verdict && !verdict.ok) {
        this.rejectUntil = this.now() + REJECT_FLASH_MS;
        return;
      }
      if (verdict?.stay) return;
      // Verified as shown: move on, unless the field itself already moved the cursor.
      if (this.cursorFieldId === field.id) this.advanceCursor(field);
      return;
    }

    const result = field.accept(this.buffer);
    if (result.ok) {
      this.buffer = '';
      this.rejectUntil = 0;
      if (this.currentPage() !== pageBefore) return;
      if (result.stay) {
        this.cursorFieldId = field.id;
        return;
      }
      if (!viaCursor) {
        // Dropped in from the scratchpad: no cursor is left on the field.
        if (this.cursorFieldId === field.id) this.cursorFieldId = null;
        return;
      }
      if (this.cursorFieldId === field.id) this.advanceCursor(field);
      return;
    }

    // Refused: the field flashes with the offending text still in it, ready to correct.
    this.cursorFieldId = field.id;
    this.rejectUntil = this.now() + REJECT_FLASH_MS;
    // A field that has said by itself why not (NO POSITION, say) is not talked over.
    if (!viaCursor) this.notice = result.message ?? this.notice ?? 'INVALID ENTRY';
  }

  private advanceCursor(from: Field): void {
    const fields = this.pageFields();
    const index = fields.findIndex((f) => f.id === from.id);
    const next = index >= 0 ? fields[index + 1] : undefined;
    this.cursorFieldId = next ? next.id : null;
  }

  // ------------------------------------------------------------------ paging

  private selectSection(key: SectionKey): void {
    if (this.currentPage().onSection?.(key, this.context())) return;
    const current = this.location;
    const pages = this.sections[key];
    const onBasePage = this.overlays.length === 0;

    if (key === 'MSG') {
      // MSG steps through the message pages, then returns to where it was called from.
      if (current.kind === 'section' && current.key === 'MSG' && onBasePage) {
        const next = current.index + 1;
        if (next < pages.length) this.goTo({ kind: 'section', key: 'MSG', index: next }, true);
        else this.returnFromMessages();
      } else {
        // The pages being left for the moment are not told they have gone: MSG comes back to them.
        this.returnPlace = { location: current, overlays: this.overlays, cursorFieldId: this.cursorFieldId };
        this.location = { kind: 'section', key: 'MSG', index: 0 };
        this.overlays = [];
        this.rejectUntil = 0;
        this.placeInitialCursor();
      }
      return;
    }

    // FLIGHT PLAN LIST follows initialization. Until that is done, FPL leads back to the
    // INITIALIZATION page, which is otherwise unreachable once another page has been selected.
    if (key === 'FPL' && !this.system.initialized) {
      this.goTo({ kind: 'init' });
      return;
    }

    // Any other selector: first page of the section, or the next page if already in it. A page that is
    // several pages itself (a flight plan, the list of them) shows its own next one first.
    if (current.kind === 'section' && current.key === key) {
      if (this.currentPage().onSelector?.(this.context())) return;
      if (onBasePage) {
        this.goTo({ kind: 'section', key, index: (current.index + 1) % pages.length });
        return;
      }
    }
    this.goTo({ kind: 'section', key, index: 0 });
  }

  private returnFromMessages(): void {
    const place = this.returnPlace;
    this.returnPlace = null;
    // The INITIALIZATION page cannot be recalled once it has been completed: the list of flight plans is shown in its place.
    const returning = place !== null && !(place.location.kind === 'init' && this.system.initialized);
    const list: Location = { kind: 'section', key: 'FPL', index: FPL_LIST };
    this.leaveShownPages(returning ? (place.overlays.at(-1)?.page ?? this.basePage(place.location)) : this.basePage(list));
    if (!returning) {
      this.location = list;
      this.overlays = [];
      this.rejectUntil = 0;
      this.placeInitialCursor();
      return;
    }
    this.location = place.location;
    this.overlays = place.overlays;
    this.cursorFieldId = place.cursorFieldId;
    this.rejectUntil = 0;
  }

  /** PRV / NXT: the page may use it; otherwise step inside the section, wrapping around. */
  private stepPage(delta: number): void {
    if (this.currentPage().onStep?.(delta, this.context())) return;
    if (this.overlays.length > 0) return;
    const current = this.location;
    if (current.kind !== 'section') return;
    const count = this.sections[current.key].length;
    if (count <= 1) return;
    // Paging inside the message section does not forget where MSG will return to.
    this.goTo({ kind: 'section', key: current.key, index: (current.index + delta + count) % count }, current.key === 'MSG');
  }

  /** Go to a base page, abandoning any sub-pages. */
  private goTo(location: Location, keepReturnPlace: boolean = false): void {
    this.leaveShownPages(this.basePage(location));
    if (!keepReturnPlace) this.dropReturnPlace();
    this.location = location;
    this.overlays = [];
    this.rejectUntil = 0;
    this.placeInitialCursor();
  }

  private openOverlay(page: Page): void {
    this.overlays = [...this.overlays, { page, cursorBelow: this.cursorFieldId }];
    this.rejectUntil = 0;
    this.placeInitialCursor();
  }

  private closeOverlay(): void {
    const top = this.overlays.at(-1);
    if (!top) return;
    top.page.onLeave?.(this.context(), this.overlays.at(-2)?.page ?? this.basePage(this.location));
    this.overlays = this.overlays.slice(0, -1);
    this.cursorFieldId = top.cursorBelow;
    this.rejectUntil = 0;
  }

  /** Tell the pages on display that they are no longer shown, and which page is shown in their place (null for none). */
  private leaveShownPages(next: Page | null): void {
    if (this.power !== 'on') return;
    const ctx = this.context();
    for (const overlay of [...this.overlays].reverse()) overlay.page.onLeave?.(ctx, next);
    this.basePage(this.location).onLeave?.(ctx, next);
  }

  /** The pages MSG would have returned to will not be returned to after all. */
  private dropReturnPlace(): void {
    const place = this.returnPlace;
    if (place === null) return;
    this.returnPlace = null;
    if (this.power !== 'on') return;
    const ctx = this.context();
    for (const overlay of [...place.overlays].reverse()) overlay.page.onLeave?.(ctx, null);
    this.basePage(place.location).onLeave?.(ctx, null);
  }

  /** Some pages open with the cursor already on a field (INITIALIZATION, NAVIGATION 1/4 before the first leg, DIRECT; later HDG, HOLD, TUNE). */
  private placeInitialCursor(): void {
    this.cursorFieldId = this.currentPage().initialCursor?.(this.context()) ?? null;
  }

  private basePage(location: Location): Page {
    if (location.kind === 'init') return this.initPage;
    return this.sections[location.key][location.index] ?? this.initPage;
  }

  private currentPage(): Page {
    return this.overlays.at(-1)?.page ?? this.basePage(this.location);
  }

  private pageFields(): Field[] {
    return this.currentPage().fields?.(this.context()) ?? [];
  }

  private cursorField(): Field | null {
    if (this.cursorFieldId === null) return null;
    return this.pageFields().find((f) => f.id === this.cursorFieldId) ?? null;
  }

  private context(): PageContext {
    const t = this.now();
    return {
      now: new Date(this.system.unitNow()),
      cursorFieldId: this.cursorFieldId,
      buffer: this.buffer,
      rejectFlash: this.rejectUntil !== 0 && t < this.rejectUntil,
      system: this.system,
      nav: this.nav,
    };
  }

  // ------------------------------------------------------------------- power

  private powerOn(): void {
    this.system.powerUp();
    // Fresh pages: nothing half-entered survives a power cycle.
    this.sections = buildSections();
    this.initPage = new InitializationPage();
    this.power = 'selftest';
    this.system.powered = false;
    this.powerDeadline = this.now() + this.selfTestMs;
    this.brightnessIndex = DEFAULT_BRIGHTNESS_INDEX;
    this.buffer = '';
    this.notice = null;
    this.hintUntil = 0;
    this.cursorFieldId = null;
    this.rejectUntil = 0;
    this.location = { kind: 'init' };
    this.overlays = [];
    this.returnPlace = null;
  }

  private renderSelfTest(b: ScreenBuilder): void {
    b.center(1, 'SELF TEST', 'yellow');
    b.center(3, APP_NAME, 'green');
    b.center(5, 'FLIGHT MANAGEMENT', 'green');
    b.center(6, 'SYSTEM', 'green');
    b.center(9, 'FOR SIMULATION USE', 'green');
    b.center(10, 'ONLY', 'green');
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}
