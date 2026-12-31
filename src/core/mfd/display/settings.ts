/**
 * What the pilot sets on the map set-up pages: how the map is drawn, and for every kind of thing on
 * it the ranges at which its symbol and its name are.
 *
 * Pure: no Node, no browser.
 */

import { COLOUR, MAP_RANGES } from './panel.ts';
import type { PositionReferenceSetting } from './position-reference.ts';

/** The ranges of one item in nautical miles. Null is the pages' OFF: at no range. */
export interface Limits {
  /** The largest range at which its symbol or line is drawn. */
  symbol: number | null;
  /** The largest range at which its name is drawn. */
  name: number | null;
  /** The smallest range at which either is. */
  min: number;
}

export interface MapSettings {
  orientation: 'track' | 'north';
  airportName: 'code' | 'name' | 'city';
  extendedTrack: boolean;
  rangeRings: boolean;
  declutter: boolean;
  reference: PositionReferenceSetting;
  limits: Record<ItemId, Limits>;
}

export interface ItemDef {
  id: ItemId;
  /** Its name on the set-up page. */
  title: string;
  /** Its colour with the topography on, and off. Null: a dash on the page, not drawn there. */
  on: number | null;
  off: number | null;
  /** Whether it can have a name on the map. */
  named: boolean;
  first: Limits;
}

export type ItemId =
  | 'airports' | 'vors' | 'ndbs' | 'ints' | 'cities' | 'obstacles' | 'lightning' | 'helipads' | 'traffic' | 'vrps'
  | 'airways' | 'majorRoads' | 'primeRoads' | 'otherRoads' | 'railroads' | 'water' | 'urban'
  | 'fir' | 'classB' | 'classC' | 'tower' | 'danger' | 'restricted' | 'prohibited' | 'military' | 'otherSua';

const item = (id: ItemId, title: string, on: number | null, off: number | null, symbol: number | null, name: number | null | '-', min = 1): ItemDef => ({
  id, title, on, off, named: name !== '-', first: { symbol, name: name === '-' ? null : name, min },
});

const { black, white, green, cyan, darkRed, darkGrey, blue, lightGrey, magenta, brown } = COLOUR;

/** Page 2. */
export const POINT_ITEMS: readonly ItemDef[] = [
  item('airports', 'AIRPORTS', black, green, 80, 40),
  item('vors', 'VORs', black, green, 80, 40),
  item('ndbs', 'NDBs', black, green, 40, 20),
  item('ints', 'INTs', black, white, null, null),
  item('cities', 'CITIES', black, null, 40, 20),
  item('obstacles', 'OBSTACLES', black, cyan, 40, 10),
  item('lightning', 'LIGHTNING', darkRed, darkRed, 320, '-'),
  item('helipads', 'HELIPADS', black, white, null, null),
  item('traffic', 'TRAFFIC', null, null, 40, '-'),
  item('vrps', 'VRPs', black, null, 40, 20),
];

/** Page 3. */
export const LINE_ITEMS: readonly ItemDef[] = [
  item('airways', 'V. AIRWAYS', cyan, cyan, null, null),
  item('majorRoads', 'MAJOR ROADS', darkGrey, null, 40, 20),
  item('primeRoads', 'PRIME ROADS', darkGrey, null, 20, 10),
  item('otherRoads', 'OTHER ROADS', darkGrey, null, 10, 5),
  item('railroads', 'RAILROADS', darkGrey, null, 20, '-'),
  item('water', 'RIVERS/LAKES', blue, null, 320, '-'),
  item('urban', 'URBAN', lightGrey, null, 160, '-'),
];

/** Page 4. */
export const AIRSPACE_ITEMS: readonly ItemDef[] = [
  item('fir', 'FIR/UIR', magenta, blue, 160, 80, 80),
  item('classB', 'CLASS B/CTA', magenta, blue, 80, 40),
  item('classC', 'CLASS C/TMA', magenta, blue, 80, 40),
  item('tower', 'TOWER/CTZ', magenta, green, 20, 20),
  item('danger', 'DANGER', brown, brown, 160, 80),
  item('restricted', 'RESTRICTED', brown, brown, 160, 80),
  item('prohibited', 'PROHIBITED', brown, brown, 160, 80),
  item('military', 'MILITARY', magenta, blue, 80, 40),
  item('otherSua', 'OTHER SUA', magenta, blue, 160, 80),
];

const ITEMS: readonly ItemDef[] = [...POINT_ITEMS, ...LINE_ITEMS, ...AIRSPACE_ITEMS];
const BY_ID = new Map(ITEMS.map((each) => [each.id, each]));

export function itemDef(id: ItemId): ItemDef {
  return BY_ID.get(id) as ItemDef;
}

export function firstLimits(items: readonly ItemDef[]): Partial<Record<ItemId, Limits>> {
  return Object.fromEntries(items.map((each) => [each.id, { ...each.first }]));
}

export function firstSettings(): MapSettings {
  return { ...firstGeneral(), limits: firstLimits(ITEMS) as Record<ItemId, Limits> };
}

/** What page 1 sets. */
export function firstGeneral(): Omit<MapSettings, 'limits'> {
  return { orientation: 'track', airportName: 'code', extendedTrack: true, rangeRings: true, declutter: true, reference: 'all' };
}

export function copySettings(settings: MapSettings): MapSettings {
  return { ...settings, limits: Object.fromEntries(Object.entries(settings.limits).map(([id, limits]) => [id, { ...limits }])) as Record<ItemId, Limits> };
}

export const symbolShown = ({ symbol, min }: Limits, rangeNm: number): boolean => symbol !== null && rangeNm <= symbol && rangeNm >= min;
/** A name goes with a symbol: where the symbol is not drawn, nor is its name. */
export const nameShown = (limits: Limits, rangeNm: number): boolean => symbolShown(limits, rangeNm) && limits.name !== null && rangeNm <= limits.name;

// ------------------------------------------------------------------- memory

const isLimit = (value: unknown): value is number | null => value === null || (typeof value === 'number' && MAP_RANGES.includes(value));
const oneOf = <T extends string>(value: unknown, choices: readonly T[], otherwise: T): T => (choices.includes(value as T) ? (value as T) : otherwise);
const flag = (value: unknown, otherwise: boolean): boolean => (typeof value === 'boolean' ? value : otherwise);

/** The settings as the unit keeps them: one text. */
export function writeSettings(settings: MapSettings): string {
  return JSON.stringify(settings);
}

/** Settings from what was kept. Each value that is not one the unit could have written is the first one again. */
export function readSettings(text: string | undefined): MapSettings {
  const settings = firstSettings();
  let kept: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(text ?? 'null');
    if (typeof value !== 'object' || value === null) return settings;
    kept = value as Record<string, unknown>;
  } catch {
    return settings;
  }
  settings.orientation = oneOf(kept['orientation'], ['track', 'north'], settings.orientation);
  settings.airportName = oneOf(kept['airportName'], ['code', 'name', 'city'], settings.airportName);
  settings.reference = oneOf(kept['reference'], ['all', 'vors', 'vors-airports'], settings.reference);
  settings.extendedTrack = flag(kept['extendedTrack'], settings.extendedTrack);
  settings.rangeRings = flag(kept['rangeRings'], settings.rangeRings);
  settings.declutter = flag(kept['declutter'], settings.declutter);
  const limits = kept['limits'];
  if (typeof limits !== 'object' || limits === null) return settings;
  for (const { id, named } of ITEMS) {
    const given = (limits as Record<string, unknown>)[id];
    if (typeof given !== 'object' || given === null) continue;
    const { symbol, name, min } = given as Record<string, unknown>;
    if (isLimit(symbol) && isLimit(name) && isLimit(min) && min !== null) settings.limits[id] = { symbol, name: named ? name : null, min };
  }
  return settings;
}
