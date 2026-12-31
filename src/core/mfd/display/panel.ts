/**
 * The map display from outside: its display, its controls and its lamps.
 *
 * Pure: no Node, no browser.
 */

import type { PanelDef } from '../unit/contract.ts';

/** The size of the screen, in pixels. */
export const SCREEN_WIDTH = 320;
export const SCREEN_HEIGHT = 234;

/** The fixed colours of the screen. A colour's number is its place here. */
export const COLOUR = {
  black: 0,
  white: 1,
  lightGrey: 2,
  darkGrey: 3,
  blue: 4,
  cyan: 5,
  green: 6,
  darkGreen: 7,
  yellow: 8,
  olive: 9,
  darkOlive: 10,
  brown: 11,
  red: 12,
  darkRed: 13,
  dustyRed: 14,
  magenta: 15,
} as const;

export const SCREEN_PALETTE: readonly string[] = [
  '#000000', '#ffffff', '#aaaaaa', '#555555', '#0000ff', '#00ffff', '#00ff00', '#00aa00',
  '#ffff00', '#aaaa00', '#555500', '#aa5500', '#ff0000', '#aa0000', '#aa5555', '#ff00ff',
];

/** The function select keys, from the left. Each has a lamp of the same name above it. */
export const FUNCTION_KEYS = ['MAP', 'WX', 'TRFC', 'TERR', 'AUX'] as const;
export type FunctionKey = (typeof FUNCTION_KEYS)[number];

/** The map's ranges in nautical miles, and the one it starts at. */
export const MAP_RANGES: readonly number[] = [1, 2.5, 5, 10, 20, 40, 80, 160, 320, 500, 1000, 2000];
export const FIRST_MAP_RANGE = 80;

export const MAP_DISPLAY_PANEL: PanelDef = Object.freeze({
  gauge: 'mapdisplay',
  name: 'MAP DISPLAY',
  display: { width: SCREEN_WIDTH, height: SCREEN_HEIGHT, palette: SCREEN_PALETTE },
  controls: [
    { id: 'POWER', kind: 'button', label: 'OFF and ON' },
    { id: 'BRT', kind: 'knob', label: 'brightness' },
    { id: 'MAP', kind: 'button', label: 'MAP' },
    { id: 'WX', kind: 'button', label: 'WX' },
    { id: 'TRFC', kind: 'button', label: 'TRFC' },
    { id: 'TERR', kind: 'button', label: 'TERR' },
    { id: 'AUX', kind: 'button', label: 'AUX' },
    { id: 'KEY1', kind: 'button', label: 'power key 1, MODE' },
    { id: 'KEY2', kind: 'button', label: 'power key 2, range up' },
    { id: 'KEY3', kind: 'button', label: 'power key 3, range down' },
    { id: 'KEY4', kind: 'button', label: 'power key 4, VIEW' },
    { id: 'KEY5', kind: 'button', label: 'power key 5, OVLY' },
    { id: 'JOY_UP', kind: 'button', label: 'joystick up' },
    { id: 'JOY_DOWN', kind: 'button', label: 'joystick down' },
    { id: 'JOY_LEFT', kind: 'button', label: 'joystick left' },
    { id: 'JOY_RIGHT', kind: 'button', label: 'joystick right' },
    { id: 'OUTER', kind: 'knob', label: 'outer knob' },
    { id: 'INNER', kind: 'knob', label: 'inner knob' },
  ],
  // The lamp over each function key, the power labels beside the power keys, and the letter F of the fault indicator.
  lamps: [...FUNCTION_KEYS, 'MODE', 'RNG_UP', 'RNG_DOWN', 'VIEW', 'OVLY', 'FAULT'],
} satisfies PanelDef);
