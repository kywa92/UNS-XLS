/**
 * The link's state on the message pages: SENSOR MESSAGES,
 * the NO NAV system message, and the MSG lamp.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { colorAt, DEMO_LINK, DEMO_LIVE, demoSample, demoSlow, feedDemo, loseLink } from './support/sim.ts';
import { line, poweredUnit, press, screenText } from './support/unit.ts';

/**
 * Finish initialization, so that the lamp is not held on by ENTRY REQUIRED: with a
 * live link the position on show is the simulator's, and ENTER on it accepts it.
 * Then look at the messages once, so that none is new.
 */
function initialize(cdu: ReturnType<typeof poweredUnit>['cdu']): void {
  press(cdu, 'R4', 'ENTER');
  assert.equal(cdu.system.initialized, true);
  press(cdu, 'MSG', 'MSG', 'MSG');
}

test('with no link: the one sensor reports NO NAV, and the page says there is no link', () => {
  const { cdu } = poweredUnit();
  press(cdu, 'MSG', 'MSG');
  assert.equal(cdu.snapshot().pageId, 'SENSOR_MESSAGES');
  assert.deepEqual(screenText(cdu), [
    ' SENSOR MESSAGES   2/2  ',
    '                        ',
    '*SIM   - NO NAV         ', // new since power-up: an asterisk in column 0
    '                        ',
    'LINK   NONE             ',
    'STATE  OFF              ',
    '                        ',
    '                        ',
    '                        ',
    '                        ',
  ]);
  assert.equal(colorAt(cdu, 3, 9), 'yellow');
  // Seen once, it loses the asterisk and stands in column 0, like a system message.
  press(cdu, 'MSG', 'MSG', 'MSG');
  assert.equal(line(cdu, 3), 'SIM    - NO NAV         ');
});

test('a live link: NAV RDY, with the link, the simulator and its address', () => {
  const { cdu } = poweredUnit();
  feedDemo(cdu);
  press(cdu, 'MSG', 'MSG');
  assert.deepEqual(screenText(cdu), [
    ' SENSOR MESSAGES   2/2  ',
    '                        ',
    '*SIM   - NAV RDY        ',
    '                        ',
    'LINK   X-PLANE UDP      ',
    'STATE  LIVE             ',
    'FROM   192.168.1.20     ', // the port is dropped when the address would not fit
    '       X-PLANE 12       ',
    '                        ',
    '                        ',
  ]);
  assert.equal(colorAt(cdu, 3, 1), 'yellow', 'the sensor\'s name is yellow');
  assert.equal(colorAt(cdu, 3, 9), 'green', 'NAV RDY is green');
  assert.equal(colorAt(cdu, 6, 7), 'green');
});

test('a link that is looking for its simulator: NO NAV and SEARCHING', () => {
  const { cdu } = poweredUnit();
  cdu.simAttach(DEMO_LINK);
  cdu.simStatus({ state: 'connecting', detail: 'waiting for X-Plane to announce itself', simulator: null, address: null });
  press(cdu, 'MSG', 'MSG');
  assert.deepEqual(screenText(cdu).slice(2), [
    '*SIM   - NO NAV         ',
    '                        ',
    'LINK   X-PLANE UDP      ',
    'STATE  SEARCHING        ',
    '                        ',
    '                        ',
    '                        ',
    'WAITING FOR X-PLANE     ', // the link's own words, as many whole ones as fit, less the small word the cut left hanging
  ]);
  assert.equal(colorAt(cdu, 6, 7), 'yellow');
});

test('NO NAV on SYSTEM MESSAGES goes when the link is live and returns when it is lost', () => {
  const { cdu } = poweredUnit();
  const messages = (): string[] => cdu.system.listMessages().map((message) => message.id);
  // With no leg the unit works out no heading to steer, with or without a link: STRG INVALID stands all the while.
  assert.deepEqual(messages(), ['ENTRY_REQUIRED', 'NO_NAV', 'STRG_INVALID']);
  feedDemo(cdu);
  assert.deepEqual(messages(), ['ENTRY_REQUIRED', 'STRG_INVALID']);
  loseLink(cdu);
  assert.deepEqual(messages(), ['ENTRY_REQUIRED', 'STRG_INVALID', 'NO_NAV']);
  cdu.simStatus(DEMO_LIVE);
  cdu.simOwnship(demoSample());
  assert.deepEqual(messages(), ['ENTRY_REQUIRED', 'STRG_INVALID']);
});

test('losing the simulator: LINK FAIL, and the MSG lamp flashes until the page has been seen', () => {
  const { cdu } = poweredUnit();
  feedDemo(cdu);
  initialize(cdu);
  assert.equal(cdu.getScreen().msgLamp, 'off', 'initialized, linked, every message seen: the lamp is off');

  loseLink(cdu);
  assert.equal(cdu.getScreen().msgLamp, 'flash');

  // Looking at SYSTEM MESSAGES alone does not count as having seen the sensor message.
  cdu.press('MSG');
  assert.equal(line(cdu, 3), 'STRG INVALID            ', 'there is no leg: seen before, and no news');
  assert.equal(line(cdu, 4), '*NO NAV                 ');
  cdu.press('NAV');
  assert.equal(cdu.getScreen().msgLamp, 'flash');

  press(cdu, 'MSG', 'MSG');
  assert.deepEqual(screenText(cdu), [
    ' SENSOR MESSAGES   2/2  ',
    '                        ',
    '*SIM   - LINK FAIL      ',
    '                        ',
    'LINK   X-PLANE UDP      ',
    'STATE  LOST             ',
    'FROM   192.168.1.20     ',
    '       X-PLANE 12       ',
    '                        ',
    'NO DATA FROM X-PLANE    ',
  ]);
  assert.equal(colorAt(cdu, 3, 9), 'yellow');
  assert.equal(colorAt(cdu, 10, 0), 'yellow');
  cdu.press('MSG');
  assert.equal(cdu.snapshot().pageId, 'NAV_1');
  assert.equal(cdu.getScreen().msgLamp, 'off', 'seen: the lamp stops, though the link is still lost');
});

test('the lamp stops by itself when the simulator comes back before anyone has looked', () => {
  const { cdu } = poweredUnit();
  feedDemo(cdu);
  initialize(cdu);
  loseLink(cdu);
  assert.equal(cdu.getScreen().msgLamp, 'flash');
  cdu.simStatus(DEMO_LIVE);
  cdu.simOwnship(demoSample());
  assert.equal(cdu.getScreen().msgLamp, 'off');
  press(cdu, 'MSG', 'MSG');
  assert.equal(line(cdu, 3), '*SIM   - NAV RDY        ', 'the change back is a new message too, but not one for the lamp');
});

test('a link that goes silent without saying so raises LINK FAIL as well', () => {
  const { cdu, advance } = poweredUnit();
  feedDemo(cdu);
  initialize(cdu);
  advance(3500);
  assert.equal(cdu.getScreen().msgLamp, 'flash');
  press(cdu, 'MSG', 'MSG');
  assert.equal(line(cdu, 3), '*SIM   - LINK FAIL      ');
  assert.equal(line(cdu, 6), 'STATE  LOST             ');
});

test('switching the link off: back to NO NAV, with no flashing lamp', () => {
  const { cdu } = poweredUnit();
  feedDemo(cdu);
  initialize(cdu);
  cdu.simAttach(null);
  assert.equal(cdu.getScreen().msgLamp, 'off', 'the user switched it off; that is no fault');
  press(cdu, 'MSG', 'MSG');
  assert.equal(line(cdu, 3), '*SIM   - NO NAV         ');
  assert.equal(line(cdu, 5), 'LINK   NONE             ');
  assert.equal(line(cdu, 6), 'STATE  OFF              ');
  assert.equal(line(cdu, 7), '                        ', 'nothing of the old link is left on the page');
});

test('text from the network is made fit for the screen before it is shown', () => {
  const { cdu } = poweredUnit();
  cdu.simAttach({ kind: 'xplane', label: 'x-plane udp \u0007<script>' });
  cdu.simStatus({
    state: 'live',
    detail: '',
    simulator: 'Désktop-PC\n\u202e{evil}   with   a very long name indeed',
    address: 'fe80::1ff:fe23:4567:890a%en0:49000',
  });
  cdu.simOwnship(demoSample());
  press(cdu, 'MSG', 'MSG');
  for (const text of screenText(cdu)) {
    assert.equal(text.length, 24);
    assert.match(text, /^[A-Z0-9 \-+/.,:#*()?=%_@]*$/, `"${text}" holds a character the display cannot draw`);
  }
  assert.equal(line(cdu, 5), 'LINK   X-PLANE UDP SCRIP');
  assert.equal(line(cdu, 8), '       D SKTOP-PC EVIL W');
});

test('a power cycle of the unit keeps the link: its state is picked up again at once', () => {
  const { cdu, advance } = poweredUnit();
  feedDemo(cdu);
  cdu.keyDown('ON');
  advance(3000);
  cdu.keyUp('ON');
  advance(2000);
  assert.equal(cdu.snapshot().power, 'off');
  cdu.simOwnship(demoSample()); // the link goes on sending while the unit is off
  cdu.press('ON');
  advance(1000);
  assert.equal(cdu.snapshot().pageId, 'INITIALIZATION');
  assert.deepEqual(cdu.system.listMessages().map((message) => message.id), ['ENTRY_REQUIRED', 'STRG_INVALID']);
  press(cdu, 'MSG', 'MSG');
  assert.equal(line(cdu, 3), '*SIM   - NAV RDY        ');
});

test('numbers that cannot be right are refused, whichever link they come from, and never reach the screen or the clock', () => {
  // Found by review: a stand-in X-Plane that sent a time of day of 3e38 seconds left the unit's clock at
  // "N --- NaN" for good, through a power cycle too, and a ground speed of 5.8e38 ran across the page.
  const { cdu, advance } = poweredUnit();
  feedDemo(cdu);
  const good = demoSample();
  for (const [what, bad] of [
    ['a ground speed beyond anything', { groundSpeedKt: 5.83e38 }],
    ['an altitude that is not a number', { altitudeFt: Number.POSITIVE_INFINITY }],
    ['a latitude off the globe', { lat: 200 }],
    ['a heading that is not a number', { headingMag: Number.NaN }],
  ] as const) {
    assert.equal(cdu.simOwnship({ ...good, ...bad }), false, what);
  }
  press(cdu, 'NAV');
  assert.equal(line(cdu, 8), 'GS                  151 ', 'the last good sample is what shows');

  // Found by review, in the first form of this check: a value the unit can do without must not cost the
  // whole sample. A true airspeed of minus a half (a tailwind on the ground, a pushback) had every sample
  // refused, and three seconds later the unit showed LINK FAIL on a link that was live.
  for (const [what, odd] of [
    ['a wind beyond anything', { windKt: 1e9 }],
    ['a Mach number that is not one', { mach: -3 }],
    ['a pitch beyond straight up', { pitchDeg: 400 }],
    ['an indicated airspeed that is not a number', { iasKt: Number.NaN }],
    ['a height above ground beyond anything', { heightFt: 1e30 }],
  ] as const) {
    assert.equal(cdu.simOwnship({ ...good, ...odd, lat: 33.5 }), true, what);
    const held = cdu.system.sim.ownship as unknown as Record<string, unknown>;
    assert.equal(held[Object.keys(odd)[0] ?? ''], null, `${what} is left out`);
    assert.equal(cdu.system.position?.lat, 33.5, 'and the rest of the sample is used');
  }
  // Moving backwards is unusual, not impossible.
  assert.equal(cdu.simOwnship({ ...good, tasKt: -0.5, iasKt: -3 }), true);
  assert.equal(cdu.system.sim.ownship?.tasKt, -0.5);
  cdu.simOwnship(good);

  // A time that is no date is left out, and the rest of the sample is used: the unit keeps its clock.
  const before = cdu.system.unitNow();
  for (const time of [3.0000000054977558e41, Number.POSITIVE_INFINITY, Number.NaN, -1e300, Date.UTC(1700, 0, 1), Date.UTC(9000, 0, 1)]) {
    advance(100);
    assert.equal(cdu.simOwnship({ ...good, simTime: time, lat: 34 }), true);
    assert.equal(cdu.system.position?.lat, 34);
    assert.equal(cdu.system.sim.ownship?.simTime, null);
  }
  assert.equal(cdu.system.unitNow(), before + 600, 'the clock runs on from the last good time');
  assert.equal(cdu.system.clockFromSimulator(), false, 'and since the simulator gives no time, the date can be typed');
  assert.ok(cdu.system.setDate(1, 3, 2027));
  assert.equal(new Date(cdu.system.unitNow()).getUTCFullYear(), 2027);

  // The slow state is held to the same: what cannot be is left out, value by value.
  assert.equal(cdu.simSlow({ ...demoSlow(), radios: { ...demoSlow().radios, transponderCode: 1e12, adfKhz: -4 } }), true);
  assert.deepEqual(cdu.system.sim.slow?.radios, { ...demoSlow().radios, transponderCode: null, adfKhz: null });
  assert.equal(cdu.simSlow({ ...demoSlow(), aircraft: { title: 'x'.repeat(100_000), type: 'C172' } }), true);
  assert.equal(cdu.system.sim.slow?.aircraft.title?.length, 300, 'a title without end is cut');
  assert.equal(cdu.simSlow({ autopilot: null, radios: 7, aircraft: [] } as never), false, 'what is not a slow state at all is refused');
  assert.equal(cdu.simSlow(demoSlow()), true);

  // A spacecraft is unusual, not impossible: the simulators fly them.
  assert.equal(cdu.simOwnship({ ...good, altitudeFt: 1_350_000, heightFt: 1_350_000, groundSpeedKt: 15_100, tasKt: null, mach: null }), true);
});

test('a few words that do not fit lose whole words from the end, never half of one', async () => {
  const { screenWords } = await import('../src/core/cdu/format.ts');
  assert.equal(screenWords('no data from X-Plane for 12 s', 24), 'NO DATA FROM X-PLANE', 'a small word left hanging by the cut goes too');
  assert.equal(screenWords('waiting for X-Plane to announce itself', 24), 'WAITING FOR X-PLANE');
  assert.equal(screenWords('X-Plane is not answering at 127.0.0.1:8086', 24), 'X-PLANE IS NOT ANSWERING');
  assert.equal(screenWords('node-simconnect is not installed', 24), 'NODE-SIMCONNECT');
  assert.equal(screenWords('MSFS runs on Windows: give the address and port of the simulator PC', 24), 'MSFS RUNS ON WINDOWS', 'and so does punctuation');
  assert.equal(screenWords('X-Plane is running, but no flight is loaded yet', 24), 'X-PLANE IS RUNNING');
  assert.equal(screenWords('to be or not to be, that is the question', 10), 'TO BE', 'something is always left');
  assert.equal(screenWords('of the and', 6), 'OF', 'even of nothing but small words');
  assert.equal(screenWords('no data for 3 s', 24), 'NO DATA FOR 3 S', 'what fits is shown as it is, small words and all');
  assert.equal(screenWords('short', 24), 'SHORT');
  assert.equal(screenWords('exactly twenty-four long', 24), 'EXACTLY TWENTY-FOUR LONG');
  assert.equal(screenWords('supercalifragilisticexpialidocious', 24), 'SUPERCALIFRAGILISTICEXPI', 'one word too long for the line is cut');
  assert.equal(screenWords(null, 24), '');
  assert.equal(screenWords('tabs\tand\nnew lines   and <tags>', 24), 'TABS AND NEW LINES');
});
