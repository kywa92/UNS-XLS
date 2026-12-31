/**
 * A display: the bezel picture with a transparent button over every key and a
 * canvas over the glass. It shows whatever screen the unit sends and reports
 * key presses back. The unit itself runs in the host process (src/host), so
 * every display attached to it shows the same thing.
 *
 * Above the unit stands the map display, the map display, which is a gauge of its own
 * (gauge/view.ts). Either of the two can be hidden, and the display then has the shape
 * of what is left: `?show=map` or `?show=unit` in the address, or the two boxes beside
 * the unit, whose choice this browser remembers.
 *
 * What stays local to one display: which hotspot looks pressed, whether this
 * display has captured its PC keyboard, and the blink phase of flashing items.
 */

import type { KeyId } from '../core/cdu/keys.ts';
import { keyLabel, keyboardAction } from '../core/cdu/keys.ts';
import type { LampState, ScreenModel } from '../core/cdu/screen.ts';
import { ScreenBuilder } from '../core/cdu/screen.ts';
import { KEY_HOLD_REFRESH_MS } from '../core/display-protocol.ts';
import { GaugeView } from './gauge/view.ts';
import { GlassRenderer } from './glass.ts';
import type { LinkStatus } from './link.ts';
import { UnitLink, unitSocketUrl } from './link.ts';
import type { Rect, Skin } from './skin.ts';
import { loadSkin } from './skin.ts';

const SKIN_URL = './skins/uns-xls/';
const MAP_SKIN_URL = './skins/map-display/';
/** What this browser was last told to show is kept under this name. */
const SHOW_KEY = 'uns-xls.show';
/** The list beside the unit is shown where this much is free, in pixels. */
const ROOM_BESIDE = 170;
/** Redraw at least this often so blinking items and the caret keep moving. */
const IDLE_REDRAW_MS = 250;

function percentBox(el: HTMLElement, rect: Rect, skin: Skin): void {
  const [w, h] = skin.size;
  el.style.left = `${(rect[0] / w) * 100}%`;
  el.style.top = `${(rect[1] / h) * 100}%`;
  el.style.width = `${(rect[2] / w) * 100}%`;
  el.style.height = `${(rect[3] / h) * 100}%`;
}

function required<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`index.html is missing #${id}`);
  return el as T;
}

/** What the glass shows while there is no unit to show: drawn by the display itself. */
function linkDownScreen(status: LinkStatus, detail: string): ScreenModel {
  const b = new ScreenBuilder();
  if (status === 'refused') {
    b.center(5, 'DISPLAY REFUSED', 'yellow');
    b.center(7, detail.toUpperCase().slice(0, 24), 'dim');
  } else {
    b.center(5, 'NO LINK TO UNIT', 'yellow');
    b.center(7, status === 'connecting' ? 'CONNECTING' : 'RETRYING', 'dim');
  }
  return {
    power: 'on',
    brightness: 1,
    rows: b.rows,
    markers: b.markers,
    scratchpad: { text: '', message: null },
    msgLamp: 'off',
    animated: false,
  };
}

async function start(): Promise<void> {
  const { skin, baseUrl, warnings } = await loadSkin(SKIN_URL);
  for (const warning of warnings) console.warn(warning);

  const unit = required<HTMLDivElement>('unit');
  const canvas = required<HTMLCanvasElement>('glass');
  unit.style.setProperty('--w', String(skin.size[0]));
  unit.style.setProperty('--h', String(skin.size[1]));
  unit.style.backgroundImage = `url("${baseUrl}${skin.image}")`;
  percentBox(canvas, skin.glass.rect, skin);

  const glass = new GlassRenderer(canvas, skin);
  const link = new UnitLink(unitSocketUrl(location), { gauges: ['mapdisplay'] });

  // ------------------------------------------------------- the map display above

  const stack = required<HTMLDivElement>('stack');
  const beside = required<HTMLElement>('beside');
  const mapRoot = required<HTMLDivElement>('map');
  const map = await GaugeView.load(mapRoot, 'mapdisplay', link, MAP_SKIN_URL);
  const asked = new URLSearchParams(location.search).get('show') ?? localStorage.getItem(SHOW_KEY);
  const show = { map: asked !== 'unit', unit: asked !== 'map' };
  /** The host has the gauge. Until it says so there is no room kept for one. */
  let hasMap = false;

  /** The parts are as wide as each other, and the stack has the shape they come to. */
  const layOut = (): void => {
    const withMap = hasMap && show.map;
    // Something is always shown: a host without a map display has the unit.
    const withUnit = show.unit || !hasMap;
    mapRoot.hidden = !withMap;
    unit.hidden = !withUnit;
    const tall = (withMap ? map.skin.size[1] / map.skin.size[0] : 0) + (withUnit ? skin.size[1] / skin.size[0] : 0);
    stack.style.setProperty('--w', '1000');
    stack.style.setProperty('--h', String(Math.round(1000 * tall)));
    required('show-map').setAttribute('aria-pressed', String(withMap));
    required('show-unit').setAttribute('aria-pressed', String(withUnit));
    required('show-map').hidden = !hasMap;
    required('show-unit').hidden = !hasMap;
    // The desktop application has all this in its menu.
    beside.hidden = navigator.userAgent.includes('Electron') || (window.innerWidth - stack.getBoundingClientRect().width) / 2 < ROOM_BESIDE;
  };
  for (const part of ['map', 'unit'] as const) {
    required(`show-${part}`).addEventListener('click', () => {
      const other = part === 'map' ? 'unit' : 'map';
      show[part] = !show[part];
      // Hiding the one that is left brings the other back.
      if (!show[part]) show[other] = true;
      localStorage.setItem(SHOW_KEY, show.map && show.unit ? 'both' : show.map ? 'map' : 'unit');
      layOut();
    });
  }
  // The token that lets another device in goes along to the other pages.
  for (const anchor of beside.querySelectorAll('a')) {
    const token = new URLSearchParams(location.search).get('token');
    if (token !== null) anchor.search = `?token=${encodeURIComponent(token)}`;
  }
  window.addEventListener('resize', layOut);
  layOut();
  link.onGauges((panels) => {
    const panel = panels.find((each) => each.gauge === map.gauge);
    hasMap = panel !== undefined;
    if (panel !== undefined) map.describe(panel);
    layOut();
  });

  /** The last screen received from the unit, or null while the link is down. */
  let unitScreen: ScreenModel | null = null;
  let fallbackScreen = linkDownScreen('connecting', '');
  let keyboardEntry = false;
  let dirty = true;

  link.onScreen((screen) => {
    unitScreen = screen;
    dirty = true;
  });
  link.onStatus((status, detail) => {
    unit.dataset['link'] = status;
    if (status !== 'live') {
      unitScreen = null;
      fallbackScreen = linkDownScreen(status, detail);
      map.say(status === 'refused' ? 'DISPLAY REFUSED' : 'NO LINK');
      releaseEverything();
    }
    dirty = true;
  });

  // ---------------------------------------------------------------- hotspots

  const buttons = new Map<KeyId, HTMLButtonElement>();
  for (const key of skin.keys) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'key';
    button.tabIndex = -1;
    button.dataset['key'] = key.id;
    button.setAttribute('aria-label', keyLabel(key.id));
    percentBox(button, key.rect, skin);

    const release = (): void => {
      if (!button.classList.contains('pressed')) return;
      button.classList.remove('pressed');
      link.keyUp(key.id);
    };
    button.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault(); // keep keyboard focus where it is
      button.setPointerCapture(event.pointerId);
      button.classList.add('pressed');
      link.keyDown(key.id);
    });
    button.addEventListener('pointerup', release);
    button.addEventListener('pointercancel', release);
    button.addEventListener('lostpointercapture', release);
    button.addEventListener('contextmenu', (event) => event.preventDefault());

    unit.appendChild(button);
    buttons.set(key.id, button);
  }

  // The scratchpad strip: click it to capture (or release) this display's PC keyboard.
  const scratchpad = document.createElement('button');
  scratchpad.type = 'button';
  scratchpad.className = 'scratchpad';
  scratchpad.tabIndex = -1;
  scratchpad.setAttribute('aria-label', 'Scratchpad: click to type with the computer keyboard');
  scratchpad.setAttribute('aria-pressed', 'false');
  percentBox(scratchpad, skin.scratchpad.rect, skin);
  scratchpad.addEventListener('pointerdown', (event) => event.preventDefault());
  scratchpad.addEventListener('click', () => setKeyboardEntry(!keyboardEntry));
  unit.appendChild(scratchpad);

  // The MSG annunciator lamp.
  const lamp = document.createElement('div');
  lamp.className = 'lamp';
  const { center, radius } = skin.lamps.msg;
  percentBox(lamp, [center[0] - radius, center[1] - radius, radius * 2, radius * 2], skin);
  unit.appendChild(lamp);

  // ------------------------------------------------------------- PC keyboard

  /** Keys currently held on the PC keyboard, so key-up reaches the same CDU key. */
  const heldByKeyboard = new Map<string, KeyId>();

  function releaseKeyboard(): void {
    for (const key of heldByKeyboard.values()) {
      link.keyUp(key);
      buttons.get(key)?.classList.remove('pressed');
    }
    heldByKeyboard.clear();
  }

  /** Nothing on this display is pressed any more (link lost, window lost focus). */
  function releaseEverything(): void {
    heldByKeyboard.clear();
    for (const button of buttons.values()) button.classList.remove('pressed');
    map.forget();
    link.releaseAll();
  }

  function setKeyboardEntry(on: boolean): void {
    if (keyboardEntry === on) return;
    if (!on) releaseKeyboard();
    keyboardEntry = on;
    unit.classList.toggle('keyboard-entry', on);
    scratchpad.setAttribute('aria-pressed', String(on));
    dirty = true;
  }

  window.addEventListener('keydown', (event) => {
    if (event.ctrlKey && event.shiftKey && event.code === 'KeyH') {
      unit.classList.toggle('show-hotspots'); // developer aid: outline every hotspot
      stack.classList.toggle('show-hotspots');
      event.preventDefault();
      return;
    }
    if (!keyboardEntry) {
      if (map.keyDown(event)) event.preventDefault();
      return;
    }
    const action = keyboardAction(event);
    if (!action) return;
    event.preventDefault();
    if (action.kind === 'exit') {
      setKeyboardEntry(false);
    } else if (action.kind === 'char') {
      if (!event.repeat) link.typeChar(action.char);
    } else if (!event.repeat) {
      heldByKeyboard.set(event.code, action.key);
      buttons.get(action.key)?.classList.add('pressed');
      link.keyDown(action.key);
    }
  });

  window.addEventListener('keyup', (event) => {
    map.keyUp(event);
    const key = heldByKeyboard.get(event.code);
    if (key === undefined) return;
    heldByKeyboard.delete(event.code);
    link.keyUp(key);
    buttons.get(key)?.classList.remove('pressed');
  });

  window.addEventListener('blur', releaseEverything);

  // While a key is held, say so again at intervals. The unit completes a long press
  // only while it keeps hearing this, so a display that vanishes cannot complete one.
  setInterval(() => {
    for (const [key, button] of buttons) {
      if (button.classList.contains('pressed')) link.keyHold(key);
    }
    map.confirm();
  }, KEY_HOLD_REFRESH_MS);

  // ------------------------------------------------------------- render loop

  let lastDraw = 0;
  new ResizeObserver(() => {
    if (glass.resize()) dirty = true;
  }).observe(canvas);

  const showLamp = (state: LampState, timeMs: number): void => {
    const lit = state === 'on' || (state === 'flash' && timeMs % 600 < 360);
    lamp.classList.toggle('lit', lit);
  };

  const frame = (timeMs: number): void => {
    const screen = unitScreen ?? fallbackScreen;
    const animated = screen.animated || keyboardEntry;
    if (dirty || (animated && timeMs - lastDraw >= 40) || timeMs - lastDraw >= IDLE_REDRAW_MS) {
      glass.draw(screen, timeMs, { keyboardEntry });
      dirty = false;
      lastDraw = timeMs;
    }
    showLamp(screen.msgLamp, timeMs);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  if (new URLSearchParams(location.search).has('hotspots')) for (const part of [unit, stack]) part.classList.add('show-hotspots');

  link.connect();

  // Handy while developing, and used by the smoke test: inspect the display from the console.
  const debug = {
    skin,
    link,
    map,
    get screen(): ScreenModel | null {
      return unitScreen;
    },
    get keyboardEntry(): boolean {
      return keyboardEntry;
    },
  };
  (globalThis as { unsxls?: unknown }).unsxls = debug;
}

start().catch((error: unknown) => {
  console.error(error);
  const message = document.createElement('pre');
  message.className = 'fatal';
  message.textContent = `UNS-XLS could not start.\n${error instanceof Error ? error.message : String(error)}`;
  document.body.appendChild(message);
});
