/**
 * The ARINC 424 records that draw airspace: controlled airspace, which in the
 * FAA's file is the class B, C and D airspace about airports, and restrictive
 * airspace, which is prohibited, restricted, warning and alert areas, military
 * operations areas and the like. One line in, one record out, as in
 * `arinc424.ts`, which calls this; nothing here throws.
 *
 * An airspace is filed as the points of its boundary, one record to a point.
 * It may be in several parts, each a closed shape of its own with limits of
 * its own. A record says how the boundary goes on from its point to the point
 * of the next record, and the last record of a part says that the boundary
 * goes back to the first point of the part. A circle is one record with a
 * centre and a radius, and no point. Of each record only what belongs to its
 * kind of boundary is taken: a centre is nothing to a straight side, and a
 * point nothing to a circle.
 *
 * Columns, counted from 1. The lines of one record are numbered in column 25;
 * only the first line (`0` or `1`) is read.
 *
 *   UC      a point of controlled    region 7-8, type 9, the place the airspace is centred on
 *           airspace                 10-14, class 17, and the rest as below
 *   UR      a point of restrictive   region 7-8, type 9, designation 10-19, and the rest as below
 *           airspace
 *   both                             part 20, sequence 21-24, how the boundary goes on 31, `E` in
 *                                    32 where the part ends, the point 33-51, the centre of an arc
 *                                    or a circle 52-70, its radius 71-74, the bearing from the
 *                                    centre to the point 75-78, lower limit 82-86 and what it is
 *                                    measured from 87, upper limit 88-92 and what it is measured
 *                                    from 93, name 94-123
 *
 * A radius is written in tenths of a nautical mile, a bearing in tenths of a
 * degree from true north. A limit is feet (`01500`), a flight level (`FL180`),
 * `GND` or `UNLTD`; feet are measured from mean sea level (`M`) or from the
 * ground (`A`). The limits and the name are on the first record of a part.
 *
 * A record that cannot be right is refused, and the refusal names the
 * airspace it belongs to, because a boundary with a point missing encloses
 * something else: whoever reads the file must then leave all of the airspace
 * out.
 */

import type { Position } from '../../geo/position.ts';
import type { ArincRefusal } from './arinc424-fields.ts';
import { altitude, columns, digits, identifier, position, refuse, tenths, trimmed } from './arinc424-fields.ts';

/** The two kinds of airspace that are read: section `UC` and section `UR`. */
export type ArincAirspaceKind = 'controlled' | 'restrictive';

/**
 * How the boundary goes on from a point to the next: `G` along a great circle,
 * `H` along a rhumb line, `R` along an arc clockwise, `L` along an arc
 * counter-clockwise. `C` is a whole circle.
 */
export type ArincBoundaryVia = 'G' | 'H' | 'R' | 'L' | 'C';
const VIAS: ReadonlySet<string> = new Set(['G', 'H', 'R', 'L', 'C']);

/** An altitude limit of an airspace. */
export type ArincLimit =
  | { kind: 'altitude'; feet: number; above: 'msl' | 'agl' }
  | { kind: 'ground' }
  | { kind: 'unlimited' };

/** One point of the boundary of an airspace. */
export interface ArincAirspace {
  type: 'airspace';
  airspace: ArincAirspaceKind;
  /** The area the record is filed under, such as `USA` or `CAN`. */
  area: string;
  /** ICAO region, two characters such as `K2`: the one the airspace is filed under, which need not be that of the place it is centred on. */
  region: string;
  /**
   * Column 9: one letter for what the airspace is. Controlled, in the FAA's
   * file: `A` class C, `T` class B, `Z` class D. Restrictive: `A` alert,
   * `C` caution, `D` danger, `M` military operations area, `P` prohibited,
   * `R` restricted, `T` training, `W` warning, `U` unknown.
   */
  code: string;
  /** Controlled: the place it is centred on, though a part may have a centre of its own. Restrictive: its designation. */
  designation: string;
  /** Controlled only: the class, `A` to `G`; otherwise empty. */
  classification: string;
  /** Column 20: the part of the airspace this point belongs to. */
  part: string;
  /** The order of the point along the boundary. */
  sequence: number;
  via: ArincBoundaryVia;
  /** The boundary goes from here back to the first point of the part, and the part ends. */
  ends: boolean;
  /** This record's point; null for a circle, which has only a centre. */
  position: Position | null;
  /** The centre of an arc or a circle; null for a straight side. */
  arcCenter: Position | null;
  /** Nautical miles. Null for a straight side, and for an arc that does not give it. */
  arcRadius: number | null;
  /** Degrees from true north, as written: from the centre to this record's point. Null for all but an arc, and for an arc that does not give it. */
  arcBearing: number | null;
  /** The limits, where this record gives them and they are of a form that is read; otherwise null. */
  lower: ArincLimit | null;
  upper: ArincLimit | null;
  /** True when the record carries limit text at all, so that "no limits given here" can be told from "limits given and not understood". */
  limitsGiven: boolean;
  name: string;
}

/**
 * The designation of restrictive airspace, already trimmed: letters and
 * digits, with blanks between them where it is more than one word. Null for
 * an empty one and for anything else.
 */
function restrictiveDesignation(text: string): string | null {
  return /^[A-Z0-9 ]+$/.test(text) ? text : null;
}

/**
 * One limit: the five columns of its text, and the column that says what feet
 * are measured from. Blank, `NOTAM`, feet that say not from what, and
 * whatever else gives null.
 */
function limit(text: string, unit: string): ArincLimit | null {
  const word = text.trim();
  if (word === 'GND') return { kind: 'ground' };
  if (word === 'UNLTD') return { kind: 'unlimited' };
  const feet = altitude(text);
  if (feet === null) return null;
  // A flight level is measured from one pressure surface wherever it is flown, and needs no column to say so.
  if (text.startsWith('FL') || unit === 'M') return { kind: 'altitude', feet, above: 'msl' };
  return unit === 'A' ? { kind: 'altitude', feet, above: 'agl' } : null;
}

export function airspace(line: string, kind: ArincAirspaceKind): ArincAirspace | ArincRefusal {
  const designation = kind === 'controlled' ? identifier(trimmed(line, 10, 14), 5) : restrictiveDesignation(trimmed(line, 10, 19));
  if (designation === null) return refuse('airspace', 'no usable designation');
  const region = trimmed(line, 7, 8);
  const code = trimmed(line, 9, 9);
  const of = { airspaceOf: { airspace: kind, region, code, designation } };
  const name = `${kind} airspace ${designation}`;

  const sequence = digits(columns(line, 21, 24));
  if (sequence === null) return refuse('airspace', `${name} has a point with no sequence number`, of);
  const via = columns(line, 31, 31);
  if (!VIAS.has(via)) return refuse('airspace', `${name} has a boundary of a kind that is not known`, of);
  // What is taken from a record goes by its kind: a straight side has a point, an arc a point and a centre, a circle a centre and a radius.
  const circle = via === 'C';
  const arc = via === 'R' || via === 'L';
  const round = arc || circle;
  const at = circle ? null : position(line, 33);
  if (at === null && !circle) return refuse('airspace', `${name} has a point with no usable position`, of);
  const center = round ? position(line, 52) : null;
  if (center === null && round) return refuse('airspace', `${name} has ${circle ? 'a circle' : 'an arc'} with no usable centre`, of);
  const written = round ? tenths(columns(line, 71, 74)) : null;
  const radius = written === 0 ? null : written;
  // An arc can do without its radius, which is the distance from its centre to its point. A circle has no point.
  if (radius === null && circle) return refuse('airspace', `${name} has a circle with no radius`, of);

  const classification = columns(line, 17, 17);
  return {
    type: 'airspace',
    airspace: kind,
    area: trimmed(line, 2, 4),
    region,
    code,
    designation,
    classification: kind === 'controlled' && /^[A-G]$/.test(classification) ? classification : '',
    part: trimmed(line, 20, 20),
    sequence,
    via: via as ArincBoundaryVia,
    ends: columns(line, 32, 32) === 'E',
    position: at,
    arcCenter: center,
    arcRadius: radius,
    arcBearing: arc ? tenths(columns(line, 75, 78)) : null,
    lower: limit(columns(line, 82, 86), columns(line, 87, 87)),
    upper: limit(columns(line, 88, 92), columns(line, 93, 93)),
    limitsGiven: trimmed(line, 82, 93) !== '',
    name: trimmed(line, 94, 123),
  };
}
