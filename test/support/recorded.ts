/**
 * A recording of a flight that a test flies on a clock of its own (steered.ts), line for line as the recorder of
 * src/host/simlink writes one of a real flight. (That it does is held against the recorder in test/flight-report.test.ts.)
 */

import type { Cdu } from '../../src/core/cdu/cdu.ts';
import type { LinkKind, LinkStatus, SlowState } from '../../src/core/sim/types.ts';
import { headerLine, ownshipLine, slowLine, statusLine } from '../../src/core/sim/recording.ts';
import type { RecordedProfile } from '../../src/core/sim/unit-lines.ts';
import { bugLine, legLine, profileLine, steeringLine } from '../../src/core/sim/unit-lines.ts';
import type { FlightReport } from '../../src/host/flight-report.ts';
import { FlightReportReader } from '../../src/host/flight-report.ts';
import type { SteeredFlight } from './steered.ts';

export const STOCK: RecordedProfile = { id: 'stock-msfs', name: 'MSFS heading bug', simulator: 'msfs', by: 'stock', how: 'event HEADING_BUG_SET, in whole degrees', readBack: true, fault: null };

export interface FlightRecording {
  /** The lines so far, the header first. */
  readonly lines: string[];
  /** The link says something of itself. */
  status(status: Partial<LinkStatus>): void;
  /** Another aircraft profile is in use from now on. */
  profile(profile: RecordedProfile): void;
  report(): FlightReport;
}

/** Record what a flight does from now on. */
export function record(flown: { cdu: Cdu; flight: SteeredFlight }, options: { kind?: LinkKind; aircraft?: SlowState['aircraft'] } = {}): FlightRecording {
  const { cdu, flight } = flown;
  const { system } = cdu;
  const lines = [headerLine({ kind: options.kind ?? 'msfs', label: 'MSFS SIMCONNECT', started: '2026-12-28T19:02:11.000Z', app: '0.1.0' })];
  const status = (change: Partial<LinkStatus>): void => {
    lines.push(statusLine(flight.elapsedMs, { state: 'live', detail: '', simulator: 'a stand-in', address: null, ...change }));
  };
  status({});
  let leg = '';
  const look = (): void => {
    const now = system.flownLeg();
    const text = JSON.stringify(now);
    if (text !== leg) lines.push(legLine(flight.elapsedMs, now));
    leg = text;
  };
  const { onCommand } = flight;
  flight.onCommand = (bug) => {
    onCommand?.(bug);
    lines.push(bugLine(flight.elapsedMs, bug));
  };
  look();
  lines.push(profileLine(0, STOCK));
  const { simOwnship, simSlow } = cdu;
  cdu.simOwnship = (sample) => {
    const taken = simOwnship.call(cdu, sample);
    look();
    lines.push(ownshipLine(flight.elapsedMs, sample));
    return taken;
  };
  cdu.simSlow = (state) => {
    const taken = simSlow.call(cdu, state);
    lines.push(slowLine(flight.elapsedMs, options.aircraft === undefined ? state : { ...state, aircraft: options.aircraft }));
    look();
    lines.push(steeringLine(flight.elapsedMs, system.steeringPanel()));
    return taken;
  };
  return {
    lines,
    status,
    profile: (profile) => void lines.push(profileLine(flight.elapsedMs, profile)),
    report: () => reportOf(lines),
  };
}

export function reportOf(lines: readonly string[]): FlightReport {
  const reader = new FlightReportReader();
  for (const line of lines) reader.take(line);
  return reader.report();
}
