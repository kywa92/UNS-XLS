/**
 * The flight behind test/fixtures/flight-demo.jsonl: 30 seconds of the
 * demonstration aircraft at ten samples a second, with the heading bug moved
 * 40 degrees to the right after five seconds.
 *
 * To write the fixture again after a deliberate change of the format:
 *   node test/support/flight.ts > test/fixtures/flight-demo.jsonl
 */

import { recordingText, recordModel } from '../../src/core/sim/recording.ts';
import type { Recording } from '../../src/core/sim/recording.ts';
import { demoModel } from './sim.ts';

export function demoFlight(): Recording {
  return recordModel(demoModel(), {
    seconds: 30,
    rateHz: 10,
    onStep: (model, elapsed) => {
      if (Math.abs(elapsed - 5) < 1e-6) model.setHeadingBug(118);
    },
  });
}

if (process.argv[1] && import.meta.filename === process.argv[1]) process.stdout.write(recordingText(demoFlight()));
