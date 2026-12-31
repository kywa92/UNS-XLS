/**
 * The unit steers an aircraft through the FSUIPC link, in real time: the
 * built-in flight model stands behind a stand-in for FSUIPC and its bridge
 * (test/support/fake-fsuipc.ts), and the unit's coupling, the host, the link
 * and the connection to the bridge are the real thing. The same flight is made
 * through the real bridge, with Windows' own calls, by
 * test/fsuipc-windows.test.ts (npm run check:windows).
 */

import { describe, test } from 'node:test';

import type { FsuipcProfile } from '../src/core/sim/profile.ts';
import { BUILT_IN_PROFILES, STOCK_FSUIPC } from '../src/core/sim/profile.ts';
import { FsuipcLink } from '../src/host/simlink/fsuipc.ts';
import { FakeBridge } from './support/fake-fsuipc.ts';
import { aircraftBesideTheLeg, Flyer, steerThrough } from './support/link-flight.ts';

async function flight(profile: FsuipcProfile): Promise<void> {
  const fsuipc = new FakeBridge();
  await fsuipc.listen();
  const model = aircraftBesideTheLeg();
  const flyer = new Flyer(model);
  let deaf = false;
  let written = 0;
  fsuipc.table.onHeadingBug = (degrees) => {
    written += 1;
    if (!deaf) model.setHeadingBug(degrees);
  };
  fsuipc.table.radios();
  fsuipc.table.text(0x3d00, 256, 'Beech King Air 350');
  const fly = (): void => fsuipc.table.model(flyer.advance(), model);
  fly();
  const timer = setInterval(fly, 20);
  const link = new FsuipcLink({ host: '127.0.0.1', port: fsuipc.port, staleAfterMs: 2000, slowEveryMs: 250 });
  link.useProfile(profile);
  await steerThrough({
    link,
    model,
    bugTolerance: 1,
    deaf: (on) => {
      deaf = on;
    },
    writes: () => written,
    stop: async () => {
      clearInterval(timer);
      await fsuipc.close();
    },
  });
}

// Fifteen seconds of real time each, nearly all of it waiting: they share nothing and are flown at once.
describe('a flight through FSUIPC', { concurrency: true }, () => {
  test('by the heading bug\'s place in the table the unit brings the aircraft onto its leg, lets go at the pilot\'s hand, and tells an aircraft that does not listen', () => flight(STOCK_FSUIPC));
  test('and the same by the simulator\'s control', () => flight(BUILT_IN_PROFILES.find(({ id }) => id === 'fsuipc-control') as FsuipcProfile));
});
