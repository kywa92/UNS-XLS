/**
 * What the unit shows under an identifier to say where in the world it is.
 *
 * That is a short country name, such as `USA` or `PORTU`. Navigation data says
 * it with an ICAO region instead, two characters such as `K2` (the south-west of
 * the United States) or `LP` (Portugal). A few countries are named here; any
 * other region is shown by its two characters until the unit has a list of
 * names for the world.
 */

/** ICAO regions that the unit names, by their first character or by both. */
const NAMED: Readonly<Record<string, string>> = {
  K: 'USA', // K1 to K7, the contiguous United States
  PA: 'USA', // Alaska
  PH: 'USA', // Hawaii
  LP: 'PORTU',
};

/** `K2` gives `USA`; a region with no name here gives itself; no region gives nothing. */
export function regionLabel(icaoRegion: string): string {
  const region = icaoRegion.trim().toUpperCase();
  if (region === '') return '';
  return NAMED[region] ?? NAMED[region.slice(0, 1)] ?? region;
}
