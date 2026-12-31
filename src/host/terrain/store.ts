/**
 * The ground as this computer has it: the terrain packs and the borders in one
 * folder, as tools/terrain.mjs puts them there. Whatever is missing is missing: the map
 * is then drawn without it, and the pages that need it say so.
 *
 * Of the packs, the one of the United States is asked first, and the one of the world
 * for every place the first does not know.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import type { MapLine } from '../../core/terrain/lines.ts';
import { readMapLines } from '../../core/terrain/lines.ts';
import type { TerrainSource } from '../../core/terrain/terrain.ts';
import { layered } from '../../core/terrain/terrain.ts';
import { TerrainPack } from './pack.ts';

/** In the order in which they are asked. */
export const TERRAIN_FILES = ['terrain-us.sqlite', 'terrain-world.sqlite'] as const;
export const LINES_FILE = 'lines.json';

export interface MapStore {
  /** Null: there is no pack. */
  terrain: TerrainSource | null;
  borders: MapLine[];
  /** What was opened, for the log: `United States, World`. */
  packs: string[];
  close(): void;
}

export function openMapStore(folder: string, log: (message: string) => void = () => {}): MapStore {
  const packs: TerrainPack[] = [];
  for (const file of TERRAIN_FILES) {
    const at = path.join(folder, file);
    if (!existsSync(at)) continue;
    try {
      packs.push(TerrainPack.open(at, log));
    } catch (error) {
      log(error instanceof Error ? error.message : String(error));
    }
  }
  let borders: MapLine[] = [];
  const lines = path.join(folder, LINES_FILE);
  if (existsSync(lines)) {
    const read = readMapLines(readFileSync(lines, 'utf8'));
    if (read === null) log(`${lines} holds no borders, or is of another version. Make it again with tools/terrain.mjs.`);
    else borders = read;
  }
  return {
    terrain: packs.length === 0 ? null : layered(packs),
    borders,
    packs: packs.map(({ info }) => info.name),
    close() {
      for (const pack of packs) pack.close();
    },
  };
}
