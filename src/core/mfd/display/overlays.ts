/**
 * What is laid over a page: the flight plan, lightning, traffic. Each page keeps its own
 * choice, made with OVLY and the labels that then stand beside the keys, and the column of
 * icons at the left edge says what there is and what is drawn.
 *
 * Pure: no Node, no browser.
 */

import type { FrameBuffer } from '../glass/frame.ts';
import { drawGlyph, drawText, glyphFromRows } from '../glass/font.ts';
import { drawLine } from '../glass/shapes.ts';
import { TINY } from './font.ts';
import { drawPopUp, drawSoftLabel } from './furniture.ts';
import { drawFlightPlanIcon } from './icons.ts';
import { COLOUR } from './panel.ts';
import type { Shared } from './shared.ts';

/** What can be laid over a page. */
export type Source = 'plan' | 'storm' | 'traffic';

/** The key beside each label, and the label. */
const LABELS: Readonly<Record<Source, { slot: 1 | 2 | 3; key: string; text: string }>> = {
  plan: { slot: 1, key: 'KEY1', text: 'FLIGHT PLAN' },
  storm: { slot: 2, key: 'KEY2', text: 'STORM SCOPE' },
  traffic: { slot: 3, key: 'KEY3', text: 'TRFC' },
};
const SAVE_KEY = 'KEY5';

export class Overlays {
  private readonly shared: Shared;
  private readonly name: string;
  private readonly offered: readonly Source[];
  private chosen: Set<Source>;
  /** The choice as it was before OVLY was pressed, while one is being made. */
  private before: Set<Source> | null = null;

  /** `name` is what the page's choice is kept by; `first` is what is laid over it until one is made. */
  constructor(shared: Shared, name: string, offered: readonly Source[], first: readonly Source[]) {
    this.shared = shared;
    this.name = `${name}.overlays`;
    this.offered = offered;
    const kept = new Map(shared.store.entries()).get(this.name);
    this.chosen = new Set(kept === undefined ? first : offered.filter((source) => kept.split(' ').includes(source)));
  }

  /** It is drawn on the page: it was chosen, and there is something to draw. */
  shows(source: Source): boolean {
    return this.chosen.has(source) && this.shared.available(source);
  }

  isChosen(source: Source): boolean {
    return this.chosen.has(source);
  }

  /** The labels are up, and a choice is being made. */
  get choosing(): boolean {
    return this.before !== null;
  }

  /** OVLY does something only where there is something to lay over the page. */
  get offers(): boolean {
    return this.offered.some((source) => this.shared.available(source));
  }

  begin(): void {
    if (this.choosing || !this.offers) return;
    this.before = new Set(this.chosen);
    this.shared.stale = true;
  }

  end(save: boolean): void {
    if (this.before === null) return;
    if (save) this.shared.store.set(this.name, [...this.chosen].join(' '));
    else this.chosen = this.before;
    this.before = null;
    this.shared.stale = true;
  }

  /** A key was pressed while the labels are up. */
  press(control: string): void {
    if (control === SAVE_KEY) {
      this.end(true);
      return;
    }
    const source = this.offered.find((each) => LABELS[each].key === control);
    if (source === undefined || !this.shared.available(source)) return;
    if (this.chosen.has(source)) this.chosen.delete(source);
    else this.chosen.add(source);
    this.shared.stale = true;
  }

  drawLabels(frame: FrameBuffer, withSave: boolean = true): void {
    for (const source of this.offered) if (this.shared.available(source)) drawSoftLabel(frame, LABELS[source].slot, LABELS[source].text);
    if (withSave) drawSoftLabel(frame, 5, 'SAVE & EXIT');
  }

  /** The pop-up while OVLY is held: what there is, and whether it is on the map. */
  drawStatus(frame: FrameBuffer): void {
    const there = this.offered.filter((source) => this.shared.available(source));
    const words = { plan: 'Flight plan', storm: 'Stormscope', traffic: 'Traffic (active)' } as const;
    drawPopUp(frame, [29, 245, 44, 70 + 18 * there.length], 'MAP OVERLAYS', there.map((source) => ({ text: `      ${words[source]} ${this.chosen.has(source) ? 'shown' : 'not shown'}`, chosen: false })));
    there.forEach((source, index) => drawSourceIcon(frame, this.shared, source, 35, 69 + 18 * index, this.chosen.has(source)));
  }
}

// -------------------------------------------------------------------- legend

const BOLT = glyphFromRows(['.........##', '.......###.', '.....###...', '...###.....', '..######...', '.....###...', '...###.....', '.###.......', '##.........', '#..........'], 0, 0, 0);
const PLANE = glyphFromRows(['....#....', '....#....', '...###...', '#########', '.#######.', '...###...', '...###...', '...###...', '..#####..'], 0, 0, 0);
const RAYS = glyphFromRows(['#...#...#', '.#..#..#.', '.........'], 0, 0, 0);
const PEAKS = glyphFromRows(['...#.........', '..###........', '..###.....#..', '.#####...###.', '.######.####.', '#############', '#############', '#############'], 0, 0, 0);
const MAST = glyphFromRows(['.....#.....', '....###....', '.....#.....', '....#.#....', '....###....', '....#.#....', '...#...#...', '...#####...', '...#...#...', '..#.....#..', '..#.....#..'], 0, 0, 0);
const FLASHES = glyphFromRows(['..#..', '.#...', '..##.', '...#.', '..#..'], 0, 0, 0);

/** What a page draws of what the column stands for. Left out: its icon says that it is there and is not drawn. */
export interface Drawn {
  plan?: boolean;
  storm?: boolean;
  traffic?: boolean;
  terrain?: boolean;
  datalink?: boolean;
}

/** A strike nearer than this turns the bolt red. */
export const NEAR_LIGHTNING_NM = 25;

/** The column of what there is, from the bottom up: one icon for each source that is installed. */
export function drawLegend(frame: FrameBuffer, shared: Shared, drawn: Drawn): void {
  const { traffic, weather } = shared.sensors;
  const icons: Array<(x: number, y: number) => void> = [];
  const ground = (x: number, y: number, shown: boolean): void => frame.fillRect(x, y, 15, 15, shown ? COLOUR.cyan : COLOUR.lightGrey);
  if (shared.available('plan')) icons.push((x, y) => drawSourceIcon(frame, shared, 'plan', x, y, drawn.plan === true));
  if (shared.available('storm')) icons.push((x, y) => drawSourceIcon(frame, shared, 'storm', x, y, drawn.storm === true));
  if (traffic !== null) icons.push((x, y) => drawSourceIcon(frame, shared, 'traffic', x, y, drawn.traffic === true));
  if (shared.terrain !== null) {
    icons.push((x, y) => {
      ground(x, y, drawn.terrain === true);
      drawGlyph(frame, PEAKS, x + 1, y + 4, drawn.terrain === true ? COLOUR.brown : COLOUR.black);
    });
  }
  if (weather !== null) {
    icons.push((x, y) => {
      ground(x, y, drawn.datalink === true);
      drawGlyph(frame, MAST, x, y + 2, COLOUR.black);
      if (weather.read().radar !== null) drawGlyph(frame, FLASHES, x + 9, y + 1, COLOUR.black);
    });
  }
  icons.forEach((draw, index) => {
    const top = 185 - 16 * (icons.length - 1 - index);
    frame.outlineRect(2, top, 17, 17, COLOUR.white);
    draw(3, top + 1);
  });
}

/** The icon of one of the sources that can be laid over a page: on cyan where it is drawn, on grey where it is not. */
function drawSourceIcon(frame: FrameBuffer, shared: Shared, source: Source, x: number, y: number, shown: boolean): void {
  if (source === 'plan') {
    drawFlightPlanIcon(frame, x, y, shown);
    return;
  }
  frame.fillRect(x, y, 15, 15, shown ? COLOUR.cyan : COLOUR.lightGrey);
  if (source === 'storm') {
    const near = shared.lightningNear();
    drawGlyph(frame, BOLT, x + 2, y + (near ? 1 : 3), near ? COLOUR.red : shown ? COLOUR.yellow : COLOUR.black);
    if (near) drawText(frame, TINY, String(NEAR_LIGHTNING_NM), x + 7, y + 9, COLOUR.red);
    return;
  }
  const mode = shared.sensors.traffic?.read().mode ?? 'failed';
  drawGlyph(frame, PLANE, x + 3, y + 4, COLOUR.black);
  if (mode === 'ta-only' || mode === 'ta-ra' || mode === 'test') drawGlyph(frame, RAYS, x + 3, y + 1, COLOUR.black);
  if (mode === 'failed') drawFailed(frame, x, y);
}

/** The red circle and slash over a source that gives nothing. */
function drawFailed(frame: FrameBuffer, x: number, y: number): void {
  for (const lower of [0, 1]) drawLine(frame, x + 2, y + 2 + lower, x + 12, y + 12 + lower, COLOUR.red);
  frame.outlineRect(x + 1, y + 1, 13, 13, COLOUR.red);
}
