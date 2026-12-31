/**
 * The unit steers an aircraft through the MSFS link, in real time: the
 * built-in flight model stands behind the stand-in for the simulator's end of
 * SimConnect, and everything from the unit's coupling to the bytes on the
 * connection is the real thing, the node-simconnect package and the link's own
 * checked connection included (test/support/link-flight.ts has the flight).
 *
 * Without the package (it is an optional extra) the same flight is made with
 * the stand-in for the package, so that the link itself is still flown.
 */

import { describe, test } from 'node:test';

import { MsfsLink } from '../src/host/simlink/msfs.ts';
import { FakeSimConnect } from './support/fake-simconnect.ts';
import { FakeSimConnectServer } from './support/fake-simconnect-server.ts';
import { aircraftBesideTheLeg, asSimVars, Flyer, steerThrough } from './support/link-flight.ts';

let installed = true;
try {
  import.meta.resolve('node-simconnect');
} catch {
  installed = false;
}

/** The simulator as these two tests need it: values to set, a frame and a second to send, and a bug that is set from outside. */
interface Simulator {
  values: Record<string, number | string>;
  onHeadingBug: ((degrees: number) => void) | null;
  frame(): void;
  second(): void;
}

/** Fly the model in a stand-in simulator: a frame fifty times a second, and the once-a-second data four times a second to keep the test short. */
function flown(simulator: Simulator): { model: ReturnType<typeof aircraftBesideTheLeg>; deaf(on: boolean): void; writes(): number; stop(): void } {
  const model = aircraftBesideTheLeg();
  const flyer = new Flyer(model);
  let deaf = false;
  let written = 0;
  let frames = 0;
  // An event or a write that sets the heading bug sets the aircraft's, unless the aircraft has a panel of its own that overrules it.
  simulator.onHeadingBug = (degrees) => {
    written += 1;
    if (!deaf) model.setHeadingBug(degrees);
  };
  const timer = setInterval(() => {
    Object.assign(simulator.values, asSimVars(flyer.advance(), model));
    simulator.frame();
    if (++frames % 12 === 0) simulator.second();
  }, 20);
  return {
    model,
    deaf: (on) => {
      deaf = on;
    },
    writes: () => written,
    stop: () => clearInterval(timer),
  };
}

// Fifteen seconds of real time each, nearly all of it waiting: the two share nothing and are flown at once.
describe('a flight through the MSFS link', { concurrency: true }, () => {
  test(
    'through the real SimConnect package the unit brings the aircraft onto its leg by the heading bug, lets go at the pilot\'s hand, and tells an aircraft that does not listen',
    { skip: installed ? false : 'node-simconnect is not installed here' },
    async () => {
      const server = new FakeSimConnectServer();
      await server.listen();
      const flight = flown(server);
      await steerThrough({
        link: new MsfsLink({ host: '127.0.0.1', port: server.port, staleAfterMs: 2000, slowEveryMs: 100 }),
        model: flight.model,
        bugTolerance: 1,
        deaf: flight.deaf,
        writes: flight.writes,
        stop: async () => {
          flight.stop();
          await server.close();
        },
      });
    },
  );

  test('through the MSFS link, with a stand-in for the package, the same flight is made', async () => {
    const msfs = new FakeSimConnect();
    // The stand-in sends to every connection it has; until the link has opened one, there is none.
    const flight = flown({
      values: msfs.values,
      get onHeadingBug() {
        return msfs.onHeadingBug;
      },
      set onHeadingBug(listener) {
        msfs.onHeadingBug = listener;
      },
      frame: () => msfs.frame(),
      second: () => msfs.second(),
    });
    await steerThrough({
      link: new MsfsLink({ host: '192.168.1.30', port: 5111, load: async () => msfs.api, wire: msfs.wire, staleAfterMs: 2000, slowEveryMs: 100 }),
      model: flight.model,
      bugTolerance: 1,
      deaf: flight.deaf,
      writes: flight.writes,
      stop: async () => flight.stop(),
    });
  });
});
