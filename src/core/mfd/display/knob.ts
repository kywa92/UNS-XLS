/**
 * The knob with its choices at the bottom right of the traffic page: a knob seen from
 * the front, and beside it what the outer ring can be turned to, with the present one
 * inverse.
 *
 * Pure: no Node, no browser.
 */

import { drawText } from '../glass/font.ts';
import type { FrameBuffer } from '../glass/frame.ts';
import { drawCircle } from '../glass/shapes.ts';
import { THIN } from './font.ts';
import { COLOUR } from './panel.ts';

export function drawKnobChoices(frame: FrameBuffer, choices: readonly string[], chosen: number): void {
  const [x, y] = [271, 211];
  for (let turn = 0; turn < 360; turn += 30) {
    const at = (turn * Math.PI) / 180;
    frame.fillRect(Math.round(x + 18 * Math.sin(at)) - 1, Math.round(y - 18 * Math.cos(at)) - 1, 3, 3, COLOUR.cyan);
  }
  drawCircle(frame, x, y, 17, COLOUR.cyan);
  drawCircle(frame, x, y, 9, COLOUR.cyan);
  choices.forEach((text, index) => {
    const top = y - 5 * choices.length + 10 * index;
    if (index === chosen) {
      frame.fillRect(293, top, 24, 10, COLOUR.cyan);
      // The mark on the ring points at it.
      const at = Math.atan2(top + 5 - y, 22);
      frame.fillRect(Math.round(x + 14 * Math.cos(at)) - 1, Math.round(y + 14 * Math.sin(at)) - 1, 3, 3, COLOUR.white);
    }
    drawText(frame, THIN, text, 295, top + 1, index === chosen ? COLOUR.black : COLOUR.cyan);
  });
}
