/**
 * The unit steers an aircraft through X-Plane's Web API, in real time: the
 * built-in flight model stands behind the stand-in for X-Plane's web server,
 * and everything from the unit's coupling to the messages on the WebSocket is
 * the real thing (test/support/link-flight.ts has the flight).
 */

import { test } from 'node:test';

import { XPlaneWebLink } from '../src/host/simlink/xplane-web.ts';
import { FakeXPlaneWeb } from './support/fake-xplane-web.ts';
import { aircraftBesideTheLeg, asXPlaneDatarefs, Flyer, steerThrough } from './support/link-flight.ts';

const BUG = 'sim/cockpit2/autopilot/heading_dial_deg_mag_pilot';

test('through X-Plane\'s Web API the unit brings the aircraft onto its leg by the heading bug, lets go at the pilot\'s hand, and tells an aircraft that does not listen', async () => {
  const model = aircraftBesideTheLeg();
  const flyer = new Flyer(model);
  const xplane = new FakeXPlaneWeb();
  let deaf = false;
  const fly = (): void => {
    Object.assign(xplane.datarefs, asXPlaneDatarefs(flyer.advance(), model));
  };
  // X-Plane flies the aircraft, and says of it what the link subscribed to: ten times a second, what has changed.
  xplane.beforeTick = fly;
  // A heading bug that is written to is the aircraft's heading bug, unless the aircraft has a panel of its own that overrules it.
  xplane.onWrite = (name, value) => {
    if (name === BUG && !deaf) model.setHeadingBug(value);
  };
  fly();
  await xplane.start(100);
  await steerThrough({
    link: new XPlaneWebLink({ port: xplane.port }),
    model,
    bugTolerance: 0.1,
    deaf: (on) => {
      deaf = on;
    },
    writes: () => xplane.writes.length,
    stop: () => xplane.stop(),
  });
});
