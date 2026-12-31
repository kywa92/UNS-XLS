/**
 * Skins: the bezel picture plus the numbers that say where everything on it is.
 *
 * A skin is a folder with a `skin.json` and a bezel image. Keeping geometry in
 * data means the bezel artwork can be replaced (for example with original
 * artwork for a public release) without touching code.
 */

import type { KeyId } from '../core/cdu/keys.ts';
import { ALL_KEYS, isKeyId } from '../core/cdu/keys.ts';
import type { Color } from '../core/cdu/screen.ts';

/** [x, y, width, height] in bezel-image pixels. */
export type Rect = [number, number, number, number];

export interface SkinKey {
  id: KeyId;
  rect: Rect;
}

export interface Skin {
  name: string;
  /** Bezel image file, relative to the skin folder. */
  image: string;
  size: [number, number];
  glass: { rect: Rect; radius: number; color: string };
  text: {
    cols: number;
    rows: number;
    /** Left and right edges of the 20-column text area. */
    left: number;
    right: number;
    /** Vertical centre of each line select key. */
    lskY: number[];
    /** How far the centre of each two-line pair sits from its LSK (negative is up). */
    pairOffsetY: number;
    /** Distance between the two lines of a pair. */
    pairPitch: number;
    capHeight: number;
    /** Glyph width as a fraction of the column width. */
    glyphWidthRatio: number;
    /** Stroke width as a fraction of the cap height. */
    strokeRatio: number;
    markerLeftX: number;
    markerRightX: number;
    markerHeight: number;
  };
  scratchpad: { rect: Rect; textLeft: number; textRight: number; centerY: number; capHeight: number };
  lamps: { msg: { center: [number, number]; radius: number } };
  colors: Record<Color, string>;
  keys: SkinKey[];
}

interface RawSkin extends Omit<Skin, 'keys'> {
  keys: { id: string; rect: Rect }[];
}

export interface LoadedSkin {
  skin: Skin;
  /** Folder URL (ending in a slash) the skin was loaded from. */
  baseUrl: string;
  /** Problems found while loading, e.g. a key with no hotspot. */
  warnings: string[];
}

export async function loadSkin(baseUrl: string): Promise<LoadedSkin> {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const response = await fetch(`${base}skin.json`, { cache: 'no-store' });
  if (!response.ok) throw new Error(`Could not load ${base}skin.json (HTTP ${response.status})`);
  const raw = (await response.json()) as RawSkin;

  const warnings: string[] = [];
  const keys: SkinKey[] = [];
  const seen = new Set<string>();
  for (const key of raw.keys) {
    if (!isKeyId(key.id)) {
      warnings.push(`skin.json: unknown key id "${key.id}" ignored`);
      continue;
    }
    if (seen.has(key.id)) warnings.push(`skin.json: key "${key.id}" is defined more than once`);
    seen.add(key.id);
    keys.push({ id: key.id, rect: key.rect });
  }
  for (const id of ALL_KEYS) {
    if (!seen.has(id)) warnings.push(`skin.json: no hotspot for key "${id}"`);
  }

  return { skin: { ...raw, keys }, baseUrl: base, warnings };
}
