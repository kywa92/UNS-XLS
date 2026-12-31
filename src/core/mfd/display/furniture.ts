/**
 * What the map display's pages have in common: soft labels beside the power keys,
 * the white boxes for data, the message box. All places are pixels of the 320 by 234 display,
 * given as the first and the last column and row.
 *
 * Pure: no Node, no browser.
 */

import type { BitmapFont, Glyph } from '../glass/font.ts';
import { drawGlyph, drawText, textWidth } from '../glass/font.ts';
import type { FrameBuffer } from '../glass/frame.ts';
import { BOLD, SMALL, THIN, TINY } from './font.ts';
import { ARROW_CROSS, drawKnob } from './icons.ts';
import { COLOUR } from './panel.ts';

/** A box by its first and last column and its first and last row, its frame included. */
export type Box = readonly [left: number, right: number, top: number, bottom: number];

/** Fill a box and put a frame of one pixel round it. */
export function drawBox(frame: FrameBuffer, [left, right, top, bottom]: Box, fill: number, edge: number): void {
  frame.fillRect(left, top, right - left + 1, bottom - top + 1, fill);
  frame.outlineRect(left, top, right - left + 1, bottom - top + 1, edge);
}

export type SoftLabelSlot = 1 | 2 | 3 | 4 | 5;

/** The label of a power key: a white box with a shadow, its text split at the first blank. */
export function drawSoftLabel(frame: FrameBuffer, slot: SoftLabelSlot, text: string): void {
  const left = 267;
  const top = 56 + 33 * (slot - 1);
  // The frame, x 267 to 315, and a second black line to its right and below it. The corners are rounded by a pixel.
  frame.fillRect(left + 1, top, 47, 30, COLOUR.black);
  frame.fillRect(left, top + 1, 50, 28, COLOUR.black);
  frame.fillRect(left + 2, top + 29, 48, 1, COLOUR.black);
  frame.fillRect(left + 1, top + 1, 47, 27, COLOUR.white);
  const cut = text.indexOf(' ');
  const lines = cut < 0 ? [text] : [text.slice(0, cut), text.slice(cut + 1)];
  lines.forEach((line, index) => {
    const y = top + (lines.length === 1 ? 11 : 5 + 11 * index);
    drawText(frame, THIN, line, left + 1 + ((48 - textWidth(THIN, line)) >> 1), y, COLOUR.black);
  });
}

/** Bold text that ends at a column. The column is that of its last pixel. */
export function drawBoldTo(frame: FrameBuffer, text: string, right: number, y: number, colour: number): void {
  drawText(frame, BOLD, text, right + 2 - textWidth(BOLD, text), y, colour);
}

export interface DataBox {
  box: Box;
  label: string;
  value: string;
  /** Where the value ends. Without it the value follows the label. */
  valueRight?: number;
  /** The small letters behind the value, and the column they begin at. */
  unit?: { glyph: Glyph; x: number };
}

/** A white box with a label and a value, black. What is too long for the box is cut off at its edge. */
export function drawDataBox(frame: FrameBuffer, { box, label, value, valueRight, unit }: DataBox): void {
  drawBox(frame, box, COLOUR.white, COLOUR.black);
  const [left, right, top, bottom] = box;
  frame.clipped(left + 1, top + 1, right - left - 1, bottom - top - 1, () => {
    const y = top + 2;
    const end = drawText(frame, BOLD, label, left + 3, y, COLOUR.black);
    if (valueRight === undefined) drawText(frame, BOLD, value, end, y, COLOUR.black);
    else drawBoldTo(frame, value, valueRight, y, COLOUR.black);
    if (unit !== undefined) drawGlyph(frame, unit.glyph, unit.x, y + 1, COLOUR.black);
  });
}

/** One line of text in a white box in the middle of the screen's width, as wide as the text needs. */
export function drawMessageBox(frame: FrameBuffer, text: string, top: number): void {
  const width = textWidth(BOLD, text) + 15;
  const left = (frame.width - width) >> 1;
  drawBox(frame, [left, left + width - 1, top, top + 19], COLOUR.white, COLOUR.black);
  drawText(frame, BOLD, text, left + 8, top + 5, COLOUR.black);
}

/** A small white box with its corners off, for the joystick's and the knobs' labels. */
function drawTag(frame: FrameBuffer, [left, right, top, bottom]: Box): void {
  frame.fillRect(left + 1, top, right - left - 1, bottom - top + 1, COLOUR.black);
  frame.fillRect(left, top + 1, right - left + 1, bottom - top - 1, COLOUR.black);
  frame.fillRect(left + 1, top + 1, right - left - 1, bottom - top - 1, COLOUR.white);
}

/** The joystick's label at the top right: the arrow cross, and before it what the joystick does where the page says so. */
export function drawJoystickLabel(frame: FrameBuffer, text: 'CLEAR' | 'EDIT' | null): void {
  const left = text === null ? 299 : 298 - textWidth(THIN, text);
  drawTag(frame, [left, 317, 11, 27]);
  if (text !== null) drawText(frame, THIN, text, left + 3, 15, COLOUR.black);
  drawGlyph(frame, ARROW_CROSS, 302, 13, COLOUR.black);
}

/** The knobs' label at the bottom right: what they do, and a knob. */
export function drawKnobLabel(frame: FrameBuffer, text: 'DATA' | 'SCAN'): void {
  drawTag(frame, [267, 314, 204, 216]);
  drawText(frame, THIN, text, 270, 206, COLOUR.black);
  drawKnob(frame, 303, 210, COLOUR.black);
}

/** A white box with a black frame and a shadow to its right and below: pop-ups, information, the messages of the blue pages. */
export function drawPanel(frame: FrameBuffer, box: Box): void {
  const [left, right, top, bottom] = box;
  frame.fillRect(left + 2, top + 2, right - left + 1, bottom - top + 1, COLOUR.black);
  drawBox(frame, box, COLOUR.white, COLOUR.black);
}

export function drawCentred(frame: FrameBuffer, font: BitmapFont, text: string, left: number, right: number, y: number, colour: number): void {
  // The last letter's own column of air does not count.
  drawText(frame, font, text, left + ((right - left + 2 - textWidth(font, text)) >> 1), y, colour);
}

/** One line of a pop-up: blue, or yellow on a black bar for the one that is chosen. */
export interface PopUpLine {
  text: string;
  chosen: boolean;
}

/** A status pop-up: a title over a rule, and its lines, 18 rows apart. */
export function drawPopUp(frame: FrameBuffer, [left, right, top, bottom]: Box, title: string, lines: readonly PopUpLine[]): void {
  drawPanel(frame, [left, right, top, bottom]);
  drawCentred(frame, BOLD, title, left, right, top + 7, COLOUR.blue);
  frame.hLine(left, top + 20, right - left + 1, COLOUR.blue);
  lines.forEach(({ text, chosen }, index) => {
    const y = top + 28 + 18 * index;
    if (chosen) frame.fillRect(left + 2, y - 2, textWidth(BOLD, text) + 3, 14, COLOUR.black);
    drawText(frame, BOLD, text, left + 4, y, chosen ? COLOUR.yellow : COLOUR.blue);
  });
}

/** A name on the boundary of an airspace or on an airway: tiny, black on white. The box it takes is given back. */
export function tinyLabelBox(text: string, x: number, y: number): Box {
  const width = textWidth(TINY, text) + 3;
  return [Math.round(x) - (width >> 1), Math.round(x) - (width >> 1) + width - 1, Math.round(y) - 4, Math.round(y) + 4];
}

export function drawTinyLabel(frame: FrameBuffer, text: string, [left, right, top, bottom]: Box): void {
  frame.fillRect(left, top, right - left + 1, bottom - top + 1, COLOUR.white);
  drawText(frame, TINY, text, left + 2, top + 2, COLOUR.black);
}

/** A label and its value in the small bold face: the label blue and ending at a column, the value black. */
export function drawField(frame: FrameBuffer, label: string, value: string, labelRight: number, y: number): void {
  drawText(frame, SMALL, label, labelRight + 2 - textWidth(SMALL, label), y, COLOUR.blue);
  drawText(frame, SMALL, value, labelRight + 4, y, COLOUR.black);
}
