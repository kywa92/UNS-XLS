/**
 * Skins: a gauge's bezel picture plus the numbers that say where everything on
 * it is.
 *
 * A skin is a folder with a `skin.json` and a bezel image. Keeping geometry in
 * data means the bezel artwork can be replaced (with a picture, or with
 * original artwork for a public release) without touching code: no file of
 * the program holds a position on a bezel.
 *
 * Copied from UNS-XLS and widened here: a skin belongs to one
 * gauge, its screen is a rectangle a frame is drawn into, and its controls are
 * buttons and knobs, by the names the gauge's panel gives them.
 *
 * The file is checked as it is read. It comes from the host that served the
 * page, so it is not an attacker's; the checks are there because a skin is
 * drawn and measured by hand, and a slip in it should be said plainly and not
 * show as a button that does nothing.
 */

import type { GaugeId, PanelDef } from '../../core/mfd/unit/contract.ts';
import { isGaugeId } from '../../core/mfd/unit/contract.ts';

/** [x, y, width, height] in bezel-image pixels. */
export type Rect = [number, number, number, number];

/**
 * A control's place on the bezel.
 *   button   a rectangle
 *   knob     a circle. Its left half turns it against the clock, its right half with it,
 *            and the wheel turns it. Knobs that sit on one shaft are listed from the
 *            largest to the smallest, so that the smaller lies on top.
 */
export type SkinControl =
  | { id: string; kind: 'button'; rect: Rect; round?: boolean }
  | { id: string; kind: 'knob'; center: [number, number]; radius: number };

/**
 * A lamp's place on the bezel.
 *   round    a small light with a glass over it
 *   bar      a lit strip, such as the one over a function key
 *   legend   words that light up. The picture has them lit, and `color` is the shade that is
 *            laid over them while they are not
 */
export type SkinLamp =
  | { kind: 'round'; center: [number, number]; radius: number; color: string }
  | { kind: 'bar' | 'legend'; rect: Rect; color: string };

export interface Skin {
  name: string;
  gauge: GaugeId;
  /** Bezel image file, relative to the skin folder. */
  image: string;
  /** The bezel picture's size in its own pixels: every position below is in these. */
  size: [number, number];
  /** Where the display's pixels go, and what the glass round them looks like when the unit is dark. */
  screen: { rect: Rect; color: string };
  controls: SkinControl[];
  /** The lamps on the bezel, by the gauge's names for them. */
  lamps: Record<string, SkinLamp>;
}

export interface LoadedSkin {
  skin: Skin;
  /** Folder URL (ending in a slash) the skin was loaded from. */
  baseUrl: string;
  /** Problems found while loading, such as a control with no hotspot. */
  warnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numbers(value: unknown, count: number): number[] | null {
  if (!Array.isArray(value) || value.length !== count) return null;
  return value.every((part) => typeof part === 'number' && Number.isFinite(part)) ? (value as number[]) : null;
}

/**
 * A skin from what its file holds. Throws, in plain words, when the file is not a skin at
 * all; a control it cannot place is left out and named in the warnings.
 */
export function readSkin(raw: unknown): { skin: Skin; warnings: string[] } {
  if (!isRecord(raw)) throw new Error('skin.json is not a skin');
  const warnings: string[] = [];
  const size = numbers(raw['size'], 2);
  const screen = isRecord(raw['screen']) ? raw['screen'] : null;
  const screenRect = numbers(screen?.['rect'], 4);
  if (!isGaugeId(raw['gauge'])) throw new Error('skin.json does not say which gauge it is the bezel of');
  if (typeof raw['image'] !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw['image'])) throw new Error('skin.json names no image, or names it by a path');
  if (size === null || !(size[0]! > 0) || !(size[1]! > 0)) throw new Error('skin.json gives no size for its image');
  if (screenRect === null) throw new Error('skin.json does not say where the screen is');

  const controls: SkinControl[] = [];
  const seen = new Set<string>();
  for (const entry of Array.isArray(raw['controls']) ? raw['controls'] : []) {
    if (!isRecord(entry) || typeof entry['id'] !== 'string') {
      warnings.push('skin.json: a control without a name was ignored');
      continue;
    }
    const id = entry['id'];
    if (seen.has(id)) warnings.push(`skin.json: control "${id}" is placed more than once`);
    seen.add(id);
    const rect = numbers(entry['rect'], 4);
    const center = numbers(entry['center'], 2);
    if (entry['kind'] === 'button' && rect !== null) {
      controls.push({ id, kind: 'button', rect: rect as Rect, ...(entry['round'] === true ? { round: true } : {}) });
    } else if (entry['kind'] === 'knob' && center !== null && typeof entry['radius'] === 'number' && entry['radius'] > 0) {
      controls.push({ id, kind: 'knob', center: center as [number, number], radius: entry['radius'] });
    } else {
      warnings.push(`skin.json: control "${id}" has no place that can be read`);
    }
  }

  const lamps: Skin['lamps'] = {};
  if (isRecord(raw['lamps'])) {
    for (const [name, lamp] of Object.entries(raw['lamps'])) {
      const center = isRecord(lamp) ? numbers(lamp['center'], 2) : null;
      const rect = isRecord(lamp) ? numbers(lamp['rect'], 4) : null;
      const color = isRecord(lamp) && typeof lamp['color'] === 'string' ? lamp['color'] : '#ffb000';
      if (isRecord(lamp) && rect !== null) lamps[name] = { kind: lamp['legend'] === true ? 'legend' : 'bar', rect: rect as Rect, color };
      else if (isRecord(lamp) && center !== null && typeof lamp['radius'] === 'number') lamps[name] = { kind: 'round', center: center as [number, number], radius: lamp['radius'], color };
      else warnings.push(`skin.json: lamp "${name}" has no place that can be read`);
    }
  }

  return {
    skin: {
      name: typeof raw['name'] === 'string' ? raw['name'] : '',
      gauge: raw['gauge'],
      image: raw['image'],
      size: size as [number, number],
      screen: { rect: screenRect as Rect, color: typeof screen?.['color'] === 'string' ? screen['color'] : '#000000' },
      controls,
      lamps,
    },
    warnings,
  };
}

/**
 * What a skin lacks, or has too much of, for the gauge as the host describes it: a control
 * of the unit that has no hotspot cannot be worked, and a hotspot for a control the unit
 * does not have does nothing.
 */
export function skinProblems(skin: Skin, panel: PanelDef): string[] {
  const problems: string[] = [];
  const placed = new Map(skin.controls.map((control) => [control.id, control.kind]));
  for (const control of panel.controls) {
    const kind = placed.get(control.id);
    if (kind === undefined) problems.push(`the skin has no hotspot for "${control.id}" (${control.label})`);
    else if (kind !== control.kind) problems.push(`the skin places "${control.id}" as a ${kind}, and the unit has it as a ${control.kind}`);
  }
  const known = new Set(panel.controls.map((control) => control.id));
  for (const id of placed.keys()) if (!known.has(id)) problems.push(`the skin places "${id}", which the unit does not have`);
  for (const lamp of panel.lamps) if (skin.lamps[lamp] === undefined) problems.push(`the skin has no place for the lamp "${lamp}"`);
  return problems;
}

export async function loadSkin(baseUrl: string): Promise<LoadedSkin> {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const response = await fetch(`${base}skin.json`, { cache: 'no-store' });
  if (!response.ok) throw new Error(`Could not load ${base}skin.json (HTTP ${response.status})`);
  const { skin, warnings } = readSkin(await response.json());
  return { skin, baseUrl: base, warnings };
}
