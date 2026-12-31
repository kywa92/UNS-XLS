/**
 * How the files of navigation databases are named. A name is all that is ever
 * kept about a database outside its folder (in the settings file), so that
 * nothing read from a file can point the program at a path of its choosing.
 */

import type { NavDataInfo } from '../../../core/mfd/navdb/types.ts';

/** A database's file name: lower-case letters, digits and hyphens, then `.sqlite`. Never a path. */
export function isNavDatabaseName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,59}\.sqlite$/.test(name);
}

/** The file name for a source and cycle: `FAA CIFP` and `2613` give `faa-cifp-2613.sqlite`. */
export function navDatabaseName(info: NavDataInfo): string {
  const source = info.source.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'navdata';
  return `${source}-${info.cycle}.sqlite`;
}
