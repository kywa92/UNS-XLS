/**
 * A navigation database that remembers what it was asked, for the tests that go through every procedure there is. The unit asks for
 * a procedure once for each choice of it, and a pilot makes one choice; such a test makes them all.
 */

import type { Procedure } from '../../src/core/navdb/routes.ts';
import type { NavSource, WaypointRecord } from '../../src/core/navdb/types.ts';

export interface CachedNav extends NavSource {
  /** What was read is forgotten: to be said between one airport and the next. */
  forget(): void;
}

export function cachedNav(db: NavSource): CachedNav {
  const read = new Map<string, Procedure | null>();
  const found = new Map<string, WaypointRecord[]>();
  return {
    info: db.info,
    nearestAirports: (near, limits) => db.nearestAirports(near, limits),
    airway: (name) => db.airway(name),
    procedures: (airport) => db.procedures(airport),
    procedure: (airport, kind, ident) => {
      const key = `${airport} ${kind} ${ident}`;
      if (!read.has(key)) read.set(key, db.procedure(airport, kind, ident));
      return read.get(key) ?? null;
    },
    find: (ident, near) => {
      const key = `${ident} ${near?.lat ?? ''} ${near?.lon ?? ''}`;
      let records = found.get(key);
      if (records === undefined) found.set(key, (records = db.find(ident, near)));
      return records;
    },
    forget: () => {
      read.clear();
      found.clear();
    },
  };
}
