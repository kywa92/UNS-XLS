/**
 * The unit steers an aircraft through the X-Plane UDP link, in real time: the
 * built-in flight model stands behind the stand-in for X-Plane, and everything
 * from the unit's coupling to the packets on the socket is the real thing
 * (test/support/link-flight.ts has the flight).
 */

import { test } from 'node:test';

import { XPlaneUdpLink } from '../src/host/simlink/xplane-udp.ts';
import { FakeXPlane } from './support/fake-xplane.ts';
import { aircraftBesideTheLeg, asXPlaneDatarefs, asXPlanePosition, Flyer, steerThrough } from './support/link-flight.ts';

const BUG = 'sim/cockpit2/autopilot/heading_dial_deg_mag_pilot';

test('through the X-Plane UDP link the unit brings the aircraft onto its leg by the heading bug, lets go at the pilot\'s hand, and tells an aircraft that does not listen', async () => {
  const model = aircraftBesideTheLeg();
  const flyer = new Flyer(model);
  const xplane = new FakeXPlane();
  let deaf = false;
  // X-Plane flies the aircraft, and says of it what the link asks for.
  xplane.beforeSend = () => {
    const sample = flyer.advance();
    xplane.aircraft = asXPlanePosition(sample);
    Object.assign(xplane.datarefs, asXPlaneDatarefs(sample, model));
  };
  // A heading bug that is written to is the aircraft's heading bug, unless the aircraft has a panel of its own that overrules it.
  xplane.onWrite = (name, value) => {
    if (name === BUG && !deaf) model.setHeadingBug(value);
  };
  await xplane.start(20);
  await steerThrough({
    link: new XPlaneUdpLink({ host: '127.0.0.1', port: xplane.port, staleAfterMs: 2000 }),
    model,
    bugTolerance: 0.1,
    deaf: (on) => {
      deaf = on;
    },
    writes: () => xplane.writes.length,
    stop: () => xplane.stop(),
  });
});
