/**
 * What the pages of the PLAN section have in common: where the title stands,
 * where the values end, and where a value that the pilot typed is marked.
 *
 * The title is one phrase on every page of the section and stands at one place:
 * column 8.
 */

import type { ScreenBuilder } from '../screen.ts';

/** How many pages the PLAN section has. */
export const PLAN_PAGES = 8;
const TITLE_COL = 8;
/** The values on the right end in this column, one short of the edge. */
export const PLAN_END = 22;
/** `(MAN)` beside a value that the pilot typed in place of the unit's own, and `AUTO?` when the way back is proposed. */
export const MANUAL_COL = 9;
export const MANUAL = '(MAN)';
export const AUTO_PROPOSED = 'AUTO?';

/** `PLAN  1/8` on line 1. */
export function drawPlanTitle(b: ScreenBuilder, page: number): void {
  b.text(1, TITLE_COL, `PLAN  ${page}/${PLAN_PAGES}`, 'white');
}
