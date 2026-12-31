#!/usr/bin/env node
/**
 * Make the data card of the map display: the navigation database that the map gauge draws
 * airports, navaids and airspace from.
 *
 *   node tools/map-card.mjs make [ARINC 424 file]
 *       Without a file it takes data/dev-navdata/faa-cifp/FAACIFP18, the FAA's file that
 *       tools/dev-navdata.mjs fetches. The card goes to data/mfd/, named after the source and
 *       the cycle, for example data/mfd/faa-cifp-2613.sqlite; a card of that name is replaced.
 *       What the FAA's file does not hold (towns, surfaces and lights of runways, frequencies)
 *       is taken from the public OurAirports files, where they are in the folder beside it.
 *   node tools/map-card.mjs info
 *       Which card the runner takes, and what is on it.
 *
 * The map display has a data card of its own, apart from the unit's database. It has airspace
 * and frequencies; the unit's own database has neither, and is made with tools/navdb.mjs from the same file.
 *
 * Everything is under data/, which git ignores: navigation data is never committed. Not for
 * navigation.
 */

import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cards = path.join(root, 'data', 'mfd');
const { makeCard, newestCard } = await import('../src/host/mfd/card.ts');

const [command, file] = process.argv.slice(2);
if (command === 'make') {
  const source = path.resolve(file ?? path.join(root, 'data', 'dev-navdata', 'faa-cifp', 'FAACIFP18'));
  if (!existsSync(source)) {
    console.error(`${source} is not there. node tools/dev-navdata.mjs says how to get the FAA's file.`);
    process.exit(1);
  }
  mkdirSync(cards, { recursive: true });
  try {
    const { card, withDetails } = await makeCard(source, cards);
    console.log(`${path.relative(root, card)}, ${(statSync(card).size / 1_000_000).toFixed(1)} MB${withDetails ? '' : '. Without towns, surfaces and frequencies: the OurAirports files are not there.'}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
} else if (command === 'info') {
  const card = newestCard(cards);
  if (card === null) console.log('There is no data card. Make one with: node tools/map-card.mjs make');
  else {
    const { NavDatabase } = await import('../src/host/mfd/navdb/database.ts');
    const nav = NavDatabase.open(card, (message) => console.log(message));
    console.log(`${path.relative(root, card)}: ${nav.info.source}, cycle ${nav.info.cycle}, in force ${nav.info.effective ?? '?'} until ${nav.info.expires ?? '?'}, ${nav.airspaces().length} shapes of airspace`);
    nav.close();
  }
} else {
  console.error('usage: node tools/map-card.mjs make [ARINC 424 file] | info');
  process.exit(1);
}
