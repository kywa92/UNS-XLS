/**
 * What MORE INFO says of the thing the pointer is on: a navaid, an airspace, or
 * any other place.
 *
 * Where the database does not say, the unit writes SEE CHART. The FAA's file names
 * no controller and no frequency for an airspace that this project's reader takes
 * from it, so those two lines always read so.
 *
 * Pure: no Node, no browser.
 */

import type { Position } from '../../geo/position.ts';
import { drawText, textWidth } from '../glass/font.ts';
import type { FrameBuffer } from '../glass/frame.ts';
import type { NavAirspace, NavLimit, NavPlace } from '../navdb/navdata.ts';
import { BOLD, SMALL } from './font.ts';
import { drawCentred, drawPanel } from './furniture.ts';
import { COLOUR } from './panel.ts';
import { facility } from './position-reference.ts';

const MORSE: Readonly<Record<string, string>> = {
  A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', F: '..-.', G: '--.', H: '....', I: '..', J: '.---', K: '-.-', L: '.-..', M: '--',
  N: '-.', O: '---', P: '.--.', Q: '--.-', R: '.-.', S: '...', T: '-', U: '..-', V: '...-', W: '.--', X: '-..-', Y: '-.--', Z: '--..',
  0: '-----', 1: '.----', 2: '..---', 3: '...--', 4: '....-', 5: '.....', 6: '-....', 7: '--...', 8: '---..', 9: '----.',
};

function degreesAndMinutes(angle: number, digits: number): string {
  // To the hundredth of a minute first, so that no 60.00 minutes come out.
  const hundredths = Math.round(Math.abs(angle) * 6000);
  const minutes = (hundredths % 6000) / 100;
  return `${String(Math.floor(hundredths / 6000)).padStart(digits, '0')}${minutes.toFixed(2).padStart(5, '0')}`;
}

/** `N3743.52 W09630.57` */
export function latitudeLongitude({ lat, lon }: Position): string {
  return `${lat < 0 ? 'S' : 'N'}${degreesAndMinutes(lat, 2)} ${lon < 0 ? 'W' : 'E'}${degreesAndMinutes(lon, 3)}`;
}

export type Info =
  | { kind: 'navaid'; place: NavPlace }
  | { kind: 'airspace'; shape: NavAirspace }
  | { kind: 'place'; ident: string; position: Position };

const TYPES: Readonly<Record<string, string>> = {
  A: 'ALERT', C: 'CAUTION', D: 'DANGER', M: 'MILITARY', P: 'PROHIBITED', R: 'RESTRICTED', T: 'TRAINING', W: 'WARNING',
};

/** One limit as the figure writes it: `2500MSL`. */
export function limitText(limit: NavLimit | null): string {
  if (limit === null) return 'SEE CHART';
  if (limit.kind === 'ground') return 'GND';
  if (limit.kind === 'unlimited') return 'UNL';
  return `${limit.feet}${limit.above === 'msl' ? 'MSL' : 'AGL'}`;
}

export function airspaceLines(shape: NavAirspace): string[] {
  const type = shape.kind === 'controlled' ? `CLASS ${shape.classification}` : (TYPES[shape.code] ?? 'UNSPECIFIED');
  return [`NAME: ${shape.name.toUpperCase()}`, `TYPE: ${type}`, `LIMITS: ${limitText(shape.lower)} / ${limitText(shape.upper)}`, 'CONTROLLER: SEE CHART', 'FREQ: SEE CHART'];
}

export function navaidLines(place: NavPlace): string[] {
  const frequency = place.frequency === null ? 'SEE CHART' : place.kind === 'ndb' ? String(place.frequency) : place.frequency.toFixed(2);
  return [`NAME: ${place.name.toUpperCase()}`, `FACILITY: ${facility(place)}`, `FREQUENCY: ${frequency}`, `IDENT: ${place.ident}`, 'MORSE:'];
}

export function drawInfo(frame: FrameBuffer, info: Info): void {
  if (info.kind === 'airspace') {
    // Digest: x 9 to 310, y 73 to 160: a title over a rule, four lines, a rule and the frequency.
    drawPanel(frame, [9, 308, 73, 158]);
    drawCentred(frame, SMALL, 'AIRSPACE INFO', 9, 308, 77, COLOUR.black);
    frame.hLine(9, 88, 300, COLOUR.black);
    frame.hLine(9, 144, 300, COLOUR.black);
    frame.clipped(10, 74, 298, 84, () => {
      airspaceLines(info.shape).forEach((line, index) => drawText(frame, SMALL, line, 12, index < 4 ? 93 + 13 * index : 148, COLOUR.black));
    });
    return;
  }
  drawPanel(frame, [24, 293, 73, 158]);
  const lines = info.kind === 'navaid' ? navaidLines(info.place) : [`IDENT: ${info.ident}`, `POS: ${latitudeLongitude(info.position)}`];
  frame.clipped(25, 74, 268, 84, () => {
    lines.forEach((line, index) => drawText(frame, BOLD, line, 28, 79 + 17 * index, COLOUR.black));
    if (info.kind === 'navaid') drawMorse(frame, info.place.ident, 28 + textWidth(BOLD, 'MORSE:') + 3, 79 + 17 * 4 + 4);
  });
}

/** Digest: a dot is 3 by 3 pixels and a dash 9 by 3, with 3 between the parts of a letter and 9 between letters. */
function drawMorse(frame: FrameBuffer, ident: string, x: number, y: number): void {
  let pen = x;
  for (const letter of ident) {
    for (const part of MORSE[letter] ?? '') {
      const length = part === '.' ? 3 : 9;
      frame.fillRect(pen, y, length, 3, COLOUR.black);
      pen += length + 3;
    }
    pen += 6;
  }
}
