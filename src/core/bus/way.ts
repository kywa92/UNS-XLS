/**
 * A way over the ground on the GPS data line: what is flown between two
 * waypoints where that is no straight leg, and the holding pattern at one.
 *
 * It is a row of pieces, each beginning where the one before it ended, and each
 * straight (a great circle) or an arc round a place. That is enough for an arc of
 * an approach, a procedure turn and a racetrack, and a receiver needs to know
 * nothing of what they are.
 *
 * Pure.
 */

import type { ArcPath, Path, TurnSide } from '../geo/path.ts';
import { pathPoints } from '../geo/path.ts';
import type { Position } from '../geo/position.ts';
import { distanceNm } from '../geo/position.ts';

/** One piece of a way. It begins where the one before it ended. */
export interface WayPiece {
  to: Position;
  /** The middle of the arc, and the way it goes round: to the right (clockwise) or to the left. Left out: the piece is straight. */
  arc?: { center: Position; turn: TurnSide };
}

/**
 * Whether the way of a leg that begins at its own waypoint is the holding pattern there. A pattern begins with the turn away
 * from the waypoint. A procedure turn can begin and end at one waypoint too, and it begins with the straight way out.
 */
export function isPattern(way: readonly WayPiece[] | undefined): boolean {
  return way?.[0]?.arc !== undefined;
}

/** A row of ways that follow each other, as pieces. */
export function piecesOf(paths: readonly Path[]): WayPiece[] {
  return paths.map((path) => (path.kind === 'arc' ? { to: path.end, arc: { center: path.center, turn: path.turn } } : { to: path.end }));
}

/** Each piece of a way that begins at `start` as places to draw a line through: two for a straight one, and as many as make an arc look round. */
export function wayLines(start: Position, way: readonly WayPiece[]): Position[][] {
  let from = start;
  return way.map(({ to, arc }) => {
    const begin = from;
    from = to;
    if (arc === undefined) return [begin, to];
    const path: ArcPath = { kind: 'arc', start: begin, end: to, center: arc.center, radiusNm: (distanceNm(arc.center, begin) + distanceNm(arc.center, to)) / 2, turn: arc.turn };
    return pathPoints(path);
  });
}
