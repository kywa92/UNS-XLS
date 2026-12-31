/**
 * The avionics bus: the wires between the units of the stack, and nothing else.
 *
 * A unit is wired to it by its host and knows no other unit. Today it has one
 * line, the GPS's to the multi-function display. Heading and traffic, which
 * reach the map display from the aircraft, join it with the pages that show them
 *
 * In the desktop program and in the X-Plane helper the bus is this object.
 * Inside MSFS, where the units are separate instruments, a bridge will carry
 * its messages.
 *
 * Pure: no Node, no browser, no time.
 */

import { GpsLine } from './gps-line.ts';

export class AvionicsBus {
  /** The data line of the GPS in the tray. */
  readonly gps = new GpsLine();
}
