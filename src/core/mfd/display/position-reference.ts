/**
 * The place the map display gives its position by: the POS box says how far the
 * aircraft is from something in the database, and which way.
 *
 * There are three settings and a rule for each. `all data` is what the unit
 * starts with. Its last resort is the nearest town. The navigation database has no
 * towns, so the
 * nearest VOR or airport stands in for one.
 *
 * Also decided here: that the five miles hold for
 * NDBs too; that the direction is from true north; that an airport for private
 * use is not named.
 *
 * Pure: no Node, no browser, no time.
 */

import { bearingTrue } from '../../geo/course.ts';
import type { Position } from '../../geo/position.ts';
import type { NavData, NavNearby, NavPlace } from '../navdb/navdata.ts';

export type PositionReferenceSetting = 'all' | 'vors' | 'vors-airports';

export interface PositionReference {
  place: NavPlace;
  distanceNm: number;
  /** From the reference to the aircraft, degrees true. */
  bearingTrue: number;
}

/** A VOR, and in `all data` an airport or an NDB, within this distance goes before anything nearer of another kind. */
export const PREFERRED_WITHIN_NM = 5;
/** How far the search goes, step by step: the near step is cheap and is nearly always enough. */
const REACH_NM = [60, 300] as const;

/** Which of its parts a VHF navaid has, from the source's class: `V` a VOR, `T` or `M` a TACAN, `D` a DME. */
export function facility(place: NavPlace): string {
  if (place.kind === 'ndb') return 'NDB';
  const vor = place.navaidClass.startsWith('V');
  const second = place.navaidClass.charAt(1);
  if (!vor) return second === 'T' || second === 'M' ? 'TACAN' : 'DME';
  return second === 'T' || second === 'M' ? 'VORTAC' : second === 'D' ? 'VOR/DME' : 'VOR';
}

const isVor = (near: NavNearby): boolean => near.place.navaidClass.startsWith('V');
const isPublic = (near: NavNearby): boolean => near.airport?.use !== 'private';

export function positionReference(nav: NavData, from: Position, setting: PositionReferenceSetting): PositionReference | null {
  const answer = (near: NavNearby | undefined): PositionReference | null =>
    near === undefined ? null : { place: near.place, distanceNm: near.distanceNm, bearingTrue: bearingTrue(near.place.position, from) };
  const nearest = (kind: 'airport' | 'vor' | 'ndb', within: number): NavNearby | undefined =>
    nav.nearby(kind, from, within).find(kind === 'vor' ? isVor : kind === 'airport' ? isPublic : () => true);

  if (setting === 'all') {
    const close = nearest('airport', PREFERRED_WITHIN_NM) ?? nearest('vor', PREFERRED_WITHIN_NM) ?? nearest('ndb', PREFERRED_WITHIN_NM);
    if (close !== undefined) return answer(close);
  }
  for (const within of REACH_NM) {
    const vor = nearest('vor', within);
    if (setting === 'vors') {
      if (vor !== undefined) return answer(vor);
      continue;
    }
    if (vor !== undefined && vor.distanceNm <= PREFERRED_WITHIN_NM) return answer(vor);
    const airport = nearest('airport', within);
    if (vor !== undefined && (airport === undefined || vor.distanceNm <= airport.distanceNm)) return answer(vor);
    if (airport !== undefined) return answer(airport);
  }
  return null;
}

const POINTS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'] as const;

/** The nearest of the sixteen points of the compass. */
export function compassPoint(degrees: number): string {
  return POINTS[(((Math.round(degrees / 22.5) % 16) + 16) % 16)] as string;
}

/** A distance as the POS box writes it: one decimal below 10 miles, whole miles from there. */
export function readoutDistance(nm: number): string {
  const tenths = Math.round(nm * 10) / 10;
  return tenths < 10 ? tenths.toFixed(1) : String(Math.round(nm));
}

/** ` 5.1SE *53K OSAGE CITY`, less the label: what the POS box says, as long as it comes. The box cuts it off. */
export function positionReadout(reference: PositionReference): string {
  const { place } = reference;
  // The asterisk says that this is an airport and not a town of the same name.
  const name = place.kind === 'airport' ? `*${place.ident} ${place.name}`.trimEnd() : `${place.ident} ${facility(place)}`;
  return `${readoutDistance(reference.distanceNm)}${compassPoint(reference.bearingTrue)} ${name.toUpperCase()}`;
}
