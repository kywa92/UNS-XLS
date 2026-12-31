/**
 * What the map display shows after it is switched on, as functions of what is on it:
 * the start-up display and the warning that has to be acknowledged. The map is in
 * map.ts.
 *
 *  * Pure: no Node, no browser, no time.
 */

import { drawText, textWidth } from '../glass/font.ts';
import type { FrameBuffer } from '../glass/frame.ts';
import { drawLine } from '../glass/shapes.ts';
import { BOLD, NARROW, THIN, TITLE } from './font.ts';
import { drawBox, drawSoftLabel } from './furniture.ts';
import { COLOUR } from './panel.ts';

// ------------------------------------------------------------------ power-up

/** The self test's list, and whether each item has its tick. */
export type SelfTest = ReadonlyArray<readonly [name: string, passed: boolean]>;

export function drawStartUp(frame: FrameBuffer, version: string, selfTest: SelfTest): void {
  frame.clear(COLOUR.blue);
  drawBox(frame, [5, 260, 11, 90], COLOUR.white, COLOUR.black);
  drawText(frame, BOLD, 'MULTI-FUNCTION DISPLAY', 12, 22, COLOUR.black);
  drawText(frame, TITLE, 'MAP', 45, 43, COLOUR.black);
  drawText(frame, BOLD, version, 12, 65, COLOUR.blue);
  drawText(frame, THIN, 'For simulation use only', 12, 79, COLOUR.black);

  drawBox(frame, [62, 204, 102, 222], COLOUR.white, COLOUR.black);
  frame.fillRect(63, 103, 141, 12, COLOUR.green);
  frame.hLine(62, 115, 143, COLOUR.black);
  const header = 'SELF TEST COMPLETED';
  drawText(frame, NARROW, header, 62 + ((144 - textWidth(NARROW, header)) >> 1), 104, COLOUR.black);
  frame.vLine(186, 115, 107, COLOUR.black);
  selfTest.forEach(([name, passed], index) => {
    const top = 117 + 13 * index;
    drawText(frame, NARROW, name, 65, top + 1, COLOUR.black);
    if (index > 0) frame.hLine(186, top - 1, 18, COLOUR.black);
    if (passed) {
      // A tick: a short stroke down and a long one up, two pixels thick.
      for (const lower of [0, 1]) {
        drawLine(frame, 190, top + 5 + lower, 193, top + 8 + lower, COLOUR.darkGreen);
        drawLine(frame, 193, top + 8 + lower, 199, top + 2 + lower, COLOUR.darkGreen);
      }
    }
  });
  drawSoftLabel(frame, 1, 'OK');
}

/**
 * The warning. `expires` is the day in the unit's own form, `01/NOV/2001`, and `source` whose data is on the card.
 */
export function drawWarning(frame: FrameBuffer, expires: string, region: string, source: string): void {
  frame.clear(COLOUR.blue);
  drawBox(frame, [12, 253, 16, 216], COLOUR.red, COLOUR.black);
  frame.hLine(13, 35, 240, COLOUR.white);
  const line = (text: string, y: number, colour: number, centred: boolean): void => {
    drawText(frame, BOLD, text, centred ? 12 + ((243 - textWidth(BOLD, text)) >> 1) : 18, y, colour);
  };
  line('WARNING', 22, COLOUR.white, true);
  line('FOR FLIGHT SIMULATION ONLY.', 42, COLOUR.white, false);
  line('NEVER USE THIS DISPLAY TO', 59, COLOUR.white, false);
  line('NAVIGATE A REAL AIRCRAFT.', 76, COLOUR.white, false);
  line('ITS DATA CAN BE WRONG OR', 110, COLOUR.yellow, false);
  line('OUT OF DATE.', 127, COLOUR.yellow, false);
  line(`${source} DATABASE EXPIRES`.trim().toUpperCase(), 147, COLOUR.yellow, false);
  line(expires, 164, COLOUR.yellow, true);
  line(region, 184, COLOUR.yellow, true);
  line('PLEASE ACKNOWLEDGE.', 204, COLOUR.white, true);
  drawSoftLabel(frame, 1, 'OK');
}
