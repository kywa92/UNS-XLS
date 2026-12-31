/**
 * The data card of the map display: a navigation database of its own, in a folder of
 * its own (tools/map-card.mjs makes it; the desktop application makes it when the user
 * imports navigation data).
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { arincInfo, importArinc424, ourAirportsBeside, readArincHeader } from './navdb/import-arinc424.ts';
import { NavDatabase } from './navdb/database.ts';

/** The newest card in a folder, by its file's date, or null. */
export function newestCard(folder: string): string | null {
  if (!existsSync(folder)) return null;
  const cards = readdirSync(folder).filter((name) => name.endsWith('.sqlite')).map((name) => path.join(folder, name));
  return cards.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
}

/** Open the newest card of the first folder that has one. Null where none has, or it cannot be read: the log then says why. */
export function openCard(folders: readonly string[], log: (message: string) => void): NavDatabase | null {
  const file = folders.map(newestCard).find((each) => each !== null) ?? null;
  if (file === null) return null;
  try {
    return NavDatabase.open(file, log);
  } catch (error) {
    log(`the map display's data card ${file} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * Make a card from a file in ARINC 424, such as the FAA's CIFP, and put it into the folder. Its
 * name says what is on it. Throws an error in plain words when the file cannot be read.
 */
export async function makeCard(file: string, folder: string): Promise<{ card: string; withDetails: boolean }> {
  const head = await readArincHeader(file);
  if (head === null) throw new Error('That is no ARINC 424 file: it has no header.');
  const info = arincInfo(head.header, head.label);
  const card = path.join(folder, `${info.source.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${info.cycle}.sqlite`);
  const ourAirports = ourAirportsBeside(file);
  await importArinc424({ file, database: card, ...(ourAirports === null ? {} : { ourAirports }) });
  return { card, withDetails: ourAirports !== null };
}
