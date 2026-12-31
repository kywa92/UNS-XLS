/**
 * A gauge beside the unit as a display shows it: its bezel picture with a transparent
 * hotspot over every control, a canvas over its glass, and its lamps. The gauge itself
 * runs in the host, so every display shows the same.
 */

import type { GaugeId } from '../../core/mfd/unit/contract.ts';
import type { UnitLink } from '../link.ts';
import type { Picture } from './frame.ts';
import { FrameDecoder } from './frame.ts';
import type { Rect, Skin } from './skin.ts';
import { loadSkin, skinProblems } from './skin.ts';

/** A wheel that reports pixels (a trackpad) turns a knob one detent for this many. */
const WHEEL_PIXELS_PER_DETENT = 40;

/** The computer's keyboard while the pointer is on the map display and the keyboard is not the unit's. */
const SHORTCUTS: Readonly<Record<string, string>> = {
  KeyM: 'MAP', KeyW: 'WX', KeyT: 'TRFC', KeyG: 'TERR', KeyA: 'AUX',
  Digit1: 'KEY1', Digit2: 'KEY2', Digit3: 'KEY3', Digit4: 'KEY4', Digit5: 'KEY5',
  Equal: 'KEY2', Minus: 'KEY3', KeyV: 'KEY4', KeyO: 'KEY5',
  ArrowUp: 'JOY_UP', ArrowDown: 'JOY_DOWN', ArrowLeft: 'JOY_LEFT', ArrowRight: 'JOY_RIGHT',
};

function place(element: HTMLElement, rect: Rect, skin: Skin): void {
  const [width, height] = skin.size;
  element.style.left = `${(rect[0] / width) * 100}%`;
  element.style.top = `${(rect[1] / height) * 100}%`;
  element.style.width = `${(rect[2] / width) * 100}%`;
  element.style.height = `${(rect[3] / height) * 100}%`;
}

export class GaugeView {
  readonly gauge: GaugeId;
  readonly skin: Skin;
  readonly root: HTMLElement;
  private readonly link: UnitLink;
  private readonly canvas = document.createElement('canvas');
  private readonly notice = document.createElement('div');
  private readonly buttons = new Map<string, HTMLButtonElement>();
  private readonly lamps = new Map<string, HTMLElement>();
  private readonly decoder: FrameDecoder;
  /** Keys held on the computer's keyboard, and the button each of them is. */
  private readonly keys = new Map<string, string>();
  /** The pointer is on this gauge. */
  private pointed = false;
  /** A picture of the gauge is on the glass. */
  shown = false;

  private constructor(root: HTMLElement, gauge: GaugeId, link: UnitLink, skin: Skin, imageUrl: string) {
    this.root = root;
    this.gauge = gauge;
    this.link = link;
    this.skin = skin;
    this.decoder = new FrameDecoder((picture) => this.show(picture));
    root.classList.add('gauge');
    root.dataset['gauge'] = gauge;
    root.style.aspectRatio = `${skin.size[0]} / ${skin.size[1]}`;
    root.style.backgroundImage = `url("${imageUrl}")`;
    root.addEventListener('pointerenter', () => {
      this.pointed = true;
    });
    root.addEventListener('pointerleave', () => {
      this.pointed = false;
    });

    const glass = document.createElement('div');
    glass.className = 'gauge-glass';
    glass.style.backgroundColor = skin.screen.color;
    place(glass, skin.screen.rect, skin);
    this.canvas.setAttribute('aria-hidden', 'true');
    this.notice.className = 'gauge-notice';
    glass.append(this.canvas, this.notice);
    root.append(glass);
    for (const control of skin.controls) root.append(control.kind === 'button' ? this.button(control) : this.knob(control));
    for (const [name, lamp] of Object.entries(skin.lamps)) root.append(this.lamp(name, lamp));
    this.say('CONNECTING');
  }

  static async load(root: HTMLElement, gauge: GaugeId, link: UnitLink, skinUrl: string): Promise<GaugeView> {
    const { skin, baseUrl, warnings } = await loadSkin(skinUrl);
    for (const warning of warnings) console.warn(warning);
    const view = new GaugeView(root, gauge, link, skin, `${baseUrl}${skin.image}`);
    link.onFrame((frame) => {
      if (frame.gauge !== gauge) return;
      view.notice.hidden = true;
      view.decoder.push(frame);
    });
    link.onLamps((id, lamps) => {
      if (id === gauge) for (const [name, light] of view.lamps) light.classList.toggle('lit', lamps[name] === true);
    });
    return view;
  }

  /** The host's own description of the gauge: the words for its controls, and whether the bezel has a place for each. */
  describe(panel: { name: string; controls: ReadonlyArray<{ id: string; label: string }> } & Parameters<typeof skinProblems>[1]): void {
    for (const problem of skinProblems(this.skin, panel)) console.warn(`${this.skin.name}: ${problem}`);
    this.root.setAttribute('aria-label', panel.name);
    for (const { id, label } of panel.controls) this.root.querySelector(`[data-control="${id}"]`)?.setAttribute('aria-label', `${panel.name}: ${label}`);
  }

  /** What the glass says when there is nothing of the gauge to show: never an old picture. */
  say(text: string): void {
    this.notice.textContent = text;
    this.notice.hidden = false;
    this.canvas.style.setProperty('--brightness', '0');
    this.shown = false;
  }

  private show(picture: Picture): void {
    const { canvas } = this;
    if (canvas.width !== picture.width || canvas.height !== picture.height) [canvas.width, canvas.height] = [picture.width, picture.height];
    canvas.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(picture.rgba), picture.width, picture.height), 0, 0);
    canvas.style.setProperty('--brightness', String(picture.brightness));
    this.shown = true;
  }

  private hotspot(id: string): HTMLButtonElement {
    const hotspot = document.createElement('button');
    hotspot.type = 'button';
    hotspot.tabIndex = -1;
    hotspot.dataset['control'] = id;
    hotspot.setAttribute('aria-label', id);
    hotspot.addEventListener('contextmenu', (event) => event.preventDefault());
    return hotspot;
  }

  private button({ id, rect, round }: Extract<Skin['controls'][number], { kind: 'button' }>): HTMLElement {
    const hotspot = this.hotspot(id);
    hotspot.className = `control button${round === true ? ' round' : ''}`;
    place(hotspot, rect, this.skin);
    hotspot.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault(); // keep keyboard focus where it is
      hotspot.setPointerCapture(event.pointerId);
      this.press(id);
    });
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) hotspot.addEventListener(event, () => this.letGo(id));
    this.buttons.set(id, hotspot);
    return hotspot;
  }

  private knob({ id, center: [x, y], radius }: Extract<Skin['controls'][number], { kind: 'knob' }>): HTMLElement {
    const hotspot = this.hotspot(id);
    hotspot.className = 'control knob';
    place(hotspot, [x - radius, y - radius, radius * 2, radius * 2], this.skin);
    const turn = (steps: number): void => {
      this.link.turn(this.gauge, id, steps);
      hotspot.classList.remove('turned-left', 'turned-right');
      hotspot.classList.add(steps < 0 ? 'turned-left' : 'turned-right');
      setTimeout(() => hotspot.classList.remove('turned-left', 'turned-right'), 140);
    };
    // A click on the left half turns it a detent against the clock, on the right half a detent with it.
    hotspot.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const box = hotspot.getBoundingClientRect();
      turn(event.clientX < box.left + box.width / 2 ? -1 : 1);
    });
    // The wheel turns it: away from the hand is with the clock.
    let carried = 0;
    hotspot.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault();
        if (event.deltaMode !== 0) {
          turn(event.deltaY < 0 ? 1 : -1); // a wheel that reports lines or pages: one detent for each notch
          return;
        }
        carried += event.deltaY;
        const detents = Math.trunc(carried / WHEEL_PIXELS_PER_DETENT);
        if (detents === 0) return;
        carried -= detents * WHEEL_PIXELS_PER_DETENT;
        turn(Math.max(-4, Math.min(4, -detents)));
      },
      { passive: false },
    );
    return hotspot;
  }

  private lamp(name: string, lamp: Skin['lamps'][string]): HTMLElement {
    const light = document.createElement('div');
    light.className = `gauge-lamp ${lamp.kind}`;
    light.style.setProperty('--lamp', lamp.color);
    place(light, lamp.kind === 'round' ? [lamp.center[0] - lamp.radius, lamp.center[1] - lamp.radius, lamp.radius * 2, lamp.radius * 2] : lamp.rect, this.skin);
    this.lamps.set(name, light);
    return light;
  }

  private press(id: string): void {
    const button = this.buttons.get(id);
    if (button === undefined || button.classList.contains('pressed')) return;
    button.classList.add('pressed');
    this.link.button(this.gauge, id, 'down');
  }

  private letGo(id: string): void {
    const button = this.buttons.get(id);
    if (button === undefined || !button.classList.contains('pressed')) return;
    button.classList.remove('pressed');
    this.link.button(this.gauge, id, 'up');
  }

  /** Say of every button that is down that it still is: a long press takes effect only on that. */
  confirm(): void {
    for (const [id, button] of this.buttons) if (button.classList.contains('pressed')) this.link.button(this.gauge, id, 'hold');
  }

  /** Nothing is pressed any more. The host is told of it by whoever calls this, for all that this display holds at once. */
  forget(): void {
    this.keys.clear();
    for (const button of this.buttons.values()) button.classList.remove('pressed');
  }

  /** A key of the computer went down while the keyboard is not the unit's. True: it was one of this gauge's. */
  keyDown(event: KeyboardEvent): boolean {
    if (!this.pointed || event.ctrlKey || event.metaKey || event.altKey) return false;
    const id = SHORTCUTS[event.code];
    if (id === undefined) return false;
    if (!event.repeat) {
      this.keys.set(event.code, id);
      this.press(id);
    }
    return true;
  }

  keyUp(event: KeyboardEvent): void {
    const id = this.keys.get(event.code);
    if (id === undefined) return;
    this.keys.delete(event.code);
    this.letGo(id);
  }

  /** How many pixels of the glass are lit: for tests. */
  get lit(): number {
    const context = this.canvas.getContext('2d');
    if (context === null || this.canvas.width === 0) return 0;
    const { data } = context.getImageData(0, 0, this.canvas.width, this.canvas.height);
    let lit = 0;
    for (let i = 3; i < data.length; i += 4) if ((data[i] ?? 0) > 0) lit++;
    return lit;
  }
}
