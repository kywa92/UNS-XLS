/**
 * Makes the file of borders (src/core/terrain/lines.ts) from Natural Earth's
 * shapefiles. Run by tools/terrain.mjs.
 */

import type { PackedLine, PackedLines } from '../../core/terrain/lines.ts';
import { LINE_UNITS_PER_DEGREE, MAP_LINES_FORMAT } from '../../core/terrain/lines.ts';
import type { Path } from './files.ts';

/** How far a line may leave its true course when places are left out of it, in degrees: about 0.15 and 1.8 miles. */
const FINE_DEGREES = 0.0025;
const COARSE_DEGREES = 0.03;

/** The places of a line that have to stay for it to keep within `tolerance` of its course (the rule of Douglas and Peucker). */
export function simplify(path: Path, tolerance: number): Path {
  const count = path.length / 2;
  const keep = new Uint8Array(count);
  keep[0] = 1;
  keep[count - 1] = 1;
  // A degree of longitude is shorter than one of latitude: both are reckoned in degrees of latitude.
  const narrow = Math.cos(((path[1] ?? 0) * Math.PI) / 180);
  const stack: Array<[number, number]> = [[0, count - 1]];
  while (stack.length > 0) {
    const [first, last] = stack.pop() as [number, number];
    const [ax, ay] = [(path[first * 2] as number) * narrow, path[first * 2 + 1] as number];
    const [dx, dy] = [(path[last * 2] as number) * narrow - ax, (path[last * 2 + 1] as number) - ay];
    const length = Math.hypot(dx, dy);
    let [furthest, at] = [0, -1];
    for (let i = first + 1; i < last; i++) {
      const [px, py] = [(path[i * 2] as number) * narrow - ax, (path[i * 2 + 1] as number) - ay];
      // A line that comes back to where it began has no direction: the distance from that place counts.
      const off = length < 1e-9 ? Math.hypot(px, py) : Math.abs(px * dy - py * dx) / length;
      if (off > furthest) [furthest, at] = [off, i];
    }
    if (furthest > tolerance) {
      keep[at] = 1;
      stack.push([first, at], [at, last]);
    }
  }
  return path.filter((_value, index) => keep[index >> 1] === 1);
}

function packed(path: Path): number[] {
  const out: number[] = [];
  let [lat, lon] = [0, 0];
  for (let i = 0; i + 1 < path.length; i += 2) {
    const [nextLon, nextLat] = [Math.round((path[i] as number) * LINE_UNITS_PER_DEGREE), Math.round((path[i + 1] as number) * LINE_UNITS_PER_DEGREE)];
    out.push(nextLat - lat, nextLon - lon);
    [lat, lon] = [nextLat, nextLon];
  }
  return out;
}

type Shapes = ReadonlyArray<{ parts: Path[]; numbers: number[] }>;

/** The first number of each shape is its rank. One without a rank that can be read counts among the least. */
export function buildMapLines({ country, state }: { country: Shapes; state: Shapes }): PackedLines {
  const lines: PackedLine[] = [];
  for (const [kind, shapes] of [['country', country], ['state', state]] as const) {
    for (const { parts, numbers } of shapes) {
      const rank = kind === 'country' ? 0 : Number.isFinite(numbers[0]) ? (numbers[0] as number) : 11;
      for (const part of parts) if (part.length >= 4) lines.push({ kind, rank, fine: packed(simplify(part, FINE_DEGREES)), coarse: packed(simplify(part, COARSE_DEGREES)) });
    }
  }
  return { format: MAP_LINES_FORMAT, source: 'Natural Earth 1:10m, borders of countries and of states and provinces', lines };
}
