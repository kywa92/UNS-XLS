/**
 * An airway as the unit lists it: one line of fixes, from end to end.
 *
 * A navigation database gives an airway as stretches, each from one fix to the
 * next (`AirwaySegment`, routes.ts). One name can be several lines that do not
 * meet: in data that has nothing of Canada, J501 is one line along the west
 * coast of the United States and another in Alaska. The unit lists the line
 * that a waypoint of the flight plan is on, from its first fix to its last.
 *
 * Whether a stretch may be flown one way only is in the data (`direction`) and
 * is not looked at here: the unit puts the waypoints of a stretch into a flight
 * plan in either direction and leaves the rules of the air to the pilot.
 * `alongAirway` (routes.ts) is the function that does respect it.
 */

import type { Position } from '../../geo/position.ts';
import { distanceNm } from '../../geo/position.ts';
import type { AirwaySegment, PlaceRef } from './routes.ts';
import type { NavSource, WaypointRecord } from './types.ts';

/**
 * A waypoint of a flight plan and a fix of an airway are the same place when
 * they have one name and are no further apart than this, in nautical miles. A
 * plan keeps its waypoints by value, so the same fix may have been taken from
 * the data of an earlier cycle, a little way off.
 */
export const SAME_PLACE_NM = 1;

/** One line of an airway: its fixes from end to end, in the order the data has them. */
export interface AirwayLine {
  /** The airway's name, such as `J501`. */
  airway: string;
  fixes: PlaceRef[];
}

function keyOf(place: PlaceRef): string {
  return `${place.ident}/${place.region}/${place.kind}`;
}

/**
 * The lines the stretches of one airway make, in the order the data has them,
 * each running the way its first stretch in the data runs.
 *
 * Stretches that share a fix belong to one line, wherever in the data they
 * are: a source that files an airway under two parts of the world lists it in
 * two places. What is joined but is not a line (it branches, or it closes on
 * itself) cannot be listed from end to end and is left out.
 */
export function airwayLines(segments: readonly AirwaySegment[]): AirwayLine[] {
  const places = new Map<string, PlaceRef>();
  const joined = new Map<string, string[]>();
  /** Each stretch once, as the data has it. */
  const stretches: Array<{ airway: string; from: string; to: string }> = [];
  const link = (a: string, b: string): void => {
    const list = joined.get(a);
    if (!list) joined.set(a, [b]);
    else if (!list.includes(b)) list.push(b);
  };
  for (const segment of segments) {
    const from = keyOf(segment.from);
    const to = keyOf(segment.to);
    // A stretch from a fix to itself joins nothing.
    if (from === to) continue;
    if (!places.has(from)) places.set(from, segment.from);
    if (!places.has(to)) places.set(to, segment.to);
    if (!joined.get(from)?.includes(to)) stretches.push({ airway: segment.airway, from, to });
    link(from, to);
    link(to, from);
  }

  const lines: AirwayLine[] = [];
  const taken = new Set<string>();
  for (const stretch of stretches) {
    if (taken.has(stretch.from)) continue;
    // Everything that is joined to this stretch.
    const part: string[] = [];
    const waiting = [stretch.from];
    taken.add(stretch.from);
    for (let at = waiting.pop(); at !== undefined; at = waiting.pop()) {
      part.push(at);
      for (const neighbour of joined.get(at) ?? []) {
        if (taken.has(neighbour)) continue;
        taken.add(neighbour);
        waiting.push(neighbour);
      }
    }
    // A line has two ends, and nothing branches off it.
    const neighbours = (key: string): string[] => joined.get(key) ?? [];
    const ends = part.filter((key) => neighbours(key).length === 1);
    if (ends.length !== 2 || part.some((key) => neighbours(key).length > 2)) continue;

    // Back from this stretch to the end of the line that lies behind it, and from that end
    // the whole line: so the line runs the way its first stretch in the data runs.
    let start = stretch.from;
    for (let behind = stretch.to; ; ) {
      const further: string | undefined = neighbours(start).find((key) => key !== behind);
      if (further === undefined) break;
      behind = start;
      start = further;
    }
    const fixes: PlaceRef[] = [];
    let before: string | undefined;
    for (let at: string | undefined = start; at !== undefined; ) {
      const place = places.get(at);
      if (place) fixes.push(place);
      const onward: string | undefined = neighbours(at).find((key) => key !== before);
      before = at;
      at = onward;
    }
    lines.push({ airway: stretch.airway, fixes });
  }
  return lines;
}

/**
 * Where on a line a place is: the number of the fix that has this name and is
 * within SAME_PLACE_NM of the position, or -1 if the line does not pass there.
 */
export function placeOnLine(line: AirwayLine, ident: string, position: Position): number {
  return line.fixes.findIndex((fix) => fix.ident === ident && fix.position !== null && distanceNm(fix.position, position) <= SAME_PLACE_NM);
}

/**
 * The record of every fix of a line, as looking its identifier up gives it:
 * what a flight plan keeps of a waypoint. Null if the database does not hold
 * one of them. An airway with a hole in it is not offered at all, because a
 * stretch of it would silently miss a waypoint.
 */
export function lineRecords(nav: NavSource, line: AirwayLine): WaypointRecord[] | null {
  const records: WaypointRecord[] = [];
  for (const fix of line.fixes) {
    const at = fix.position;
    if (at === null) return null;
    const record = nav.find(fix.ident, at).find((found) => found.kind === fix.kind && distanceNm(found.position, at) <= SAME_PLACE_NM);
    if (!record) return null;
    records.push(record);
  }
  return records;
}

/** What is passed on the way along a line from one of its fixes to another, both included, in the order it is passed. */
export function alongLine<T>(fixes: readonly T[], from: number, to: number): T[] {
  return from <= to ? fixes.slice(from, to + 1) : fixes.slice(to, from + 1).reverse();
}

/**
 * The run of waypoints of a flight plan that follow one another along a line,
 * around the waypoint at `index`: where the run starts and ends in the plan.
 * `onLine[i]` is where waypoint i of the plan is on the line, or -1 if it is
 * not on it. Null if the waypoint at `index` is not on the line, or if neither
 * the waypoint before it nor the one after it carries on along the line.
 *
 * The run goes one way along the line: the way the plan reaches the waypoint,
 * or else the way it leaves it. A plan that flies out along an airway and back
 * has two runs, and the waypoint where it turns belongs to the first.
 */
export function runAlongLine(onLine: readonly number[], index: number): { first: number; last: number } | null {
  const step = (a: number | undefined, b: number | undefined): number =>
    a === undefined || b === undefined || a < 0 || b < 0 ? 0 : Math.sign(b - a);
  const direction = step(onLine[index - 1], onLine[index]) || step(onLine[index], onLine[index + 1]);
  if (direction === 0) return null;
  let first = index;
  while (step(onLine[first - 1], onLine[first]) === direction) first--;
  let last = index;
  while (step(onLine[last], onLine[last + 1]) === direction) last++;
  return { first, last };
}
