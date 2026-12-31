/**
 * The unit in the host process: several displays, one screen.
 * Displays are faked here; test/display-server.test.ts covers real sockets.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BACK_CLEAR_HOLD_MS, POWER_OFF_HOLD_MS } from '../src/core/cdu/cdu.ts';
import type { ScreenModel } from '../src/core/cdu/screen.ts';
import { KEEP_ALIVE_MS, KEY_HOLD_REFRESH_MS, KEY_HOLD_TIMEOUT_MS, PROTOCOL_VERSION } from '../src/core/display-protocol.ts';
import type { DisplayChannel } from '../src/host/unit-host.ts';
import { HELLO_TIMEOUT_MS, steadyClock, UnitHost } from '../src/host/unit-host.ts';

class FakeDisplay implements DisplayChannel {
  isOpen = true;
  bufferedAmount = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  private messageListener: (text: string) => void = () => {};
  private closeListener: () => void = () => {};

  send(text: string): void {
    this.sent.push(JSON.parse(text) as Record<string, unknown>);
  }

  close(): void {
    this.drop();
  }

  onMessage(listener: (text: string) => void): void {
    this.messageListener = listener;
  }

  onClose(listener: () => void): void {
    this.closeListener = listener;
  }

  /** The display sends a message to the unit. */
  say(message: unknown): void {
    this.messageListener(typeof message === 'string' ? message : JSON.stringify(message));
  }

  /** The connection is lost. */
  drop(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.closeListener();
  }

  hello(): void {
    this.say({ type: 'hello', protocol: PROTOCOL_VERSION });
  }

  ofType(type: string): Array<Record<string, unknown>> {
    return this.sent.filter((m) => m['type'] === type);
  }

  press(key: string): void {
    this.say({ type: 'key', action: 'down', key });
    this.say({ type: 'key', action: 'up', key });
  }

  /** "This key is still down", as a display says at intervals while a key is held. */
  confirm(key: string): void {
    this.say({ type: 'key', action: 'hold', key });
  }

  screens(): Array<{ seq: number; screen: ScreenModel }> {
    return this.sent.filter((m) => m['type'] === 'screen') as unknown as Array<{ seq: number; screen: ScreenModel }>;
  }

  /** The screen this display is showing now. */
  screen(): ScreenModel {
    const last = this.screens().at(-1);
    assert.ok(last, 'the display has not been sent a screen');
    return last.screen;
  }
}

/** A display whose connection goes on delivering what it sends after the unit has closed it. */
class StubbornDisplay extends FakeDisplay {
  closedWith: number | null = null;

  override close(code?: number): void {
    this.closedWith = code ?? 1000;
  }
}

/** A unit past its self test, with a hand-cranked clock. */
function runningUnit(): { host: UnitHost; advance: (ms: number) => void; logged: string[] } {
  let t = Date.UTC(2026, 11, 25, 18, 42, 10);
  const logged: string[] = [];
  const host = new UnitHost({ now: () => t, selfTestMs: 1000, log: (message) => logged.push(message) });
  const advance = (ms: number): void => {
    t += ms;
    host.step();
  };
  advance(1000);
  return { host, advance, logged };
}

/**
 * Press a key and keep it down for `ms`, confirming it the way a real display does.
 * The key is left down: what happens next (a release, or silence) is up to the test.
 */
function holdDown(display: FakeDisplay, key: string, ms: number, advance: (ms: number) => void): void {
  display.say({ type: 'key', action: 'down', key });
  let elapsed = 0;
  while (elapsed + KEY_HOLD_REFRESH_MS <= ms) {
    advance(KEY_HOLD_REFRESH_MS);
    elapsed += KEY_HOLD_REFRESH_MS;
    display.confirm(key);
  }
  if (ms > elapsed) advance(ms - elapsed);
}

/** Let time pass in the unit's ordinary 50 ms steps, with nothing said by any display. */
function silence(ms: number, advance: (ms: number) => void): void {
  for (let elapsed = 0; elapsed < ms; elapsed += 50) advance(50);
}

function attach(host: UnitHost): FakeDisplay {
  const display = new FakeDisplay();
  host.attach(display);
  display.hello();
  return display;
}

test('the host times things by a clock that does not go back when the computer\'s clock is set back, and keeps the time of day apart', () => {
  const real = Date.now;
  try {
    const clock = steadyClock();
    const began = clock();
    assert.ok(Math.abs(began - real()) < 20, `it begins at the time of day: ${began - real()} ms from it`);
    const host = new UnitHost({ selfTestMs: 0 });
    host.step();
    const unitBefore = host.cdu.system.unitNow();
    // The computer's clock is set back two minutes: a correction from the network, or a hand on the settings.
    Date.now = () => real() - 120_000;
    assert.ok(clock() >= began, 'the clock that things are timed by goes on');
    assert.ok(clock() - began < 1000);
    // The unit's own clock shows the time of day, and so it follows.
    assert.ok(host.cdu.system.unitNow() < unitBefore - 100_000);
    host.stop();

    // A host that is given a clock uses it for both, as the tests do.
    let t = 5_000_000;
    const given = new UnitHost({ selfTestMs: 0, now: () => t });
    assert.equal(given.cdu.system.unitNow(), 5_000_000);
    t += 250;
    assert.equal(given.cdu.system.unitNow(), 5_000_250);
    given.stop();
    // And one that is given a time of day apart keeps the two apart.
    const apart = new UnitHost({ selfTestMs: 0, now: () => t, wallNow: () => 9_000_000 });
    assert.equal(apart.cdu.system.unitNow(), 9_000_000);
    apart.stop();
  } finally {
    Date.now = real;
  }
});

test('a display that says hello is welcomed and sent the current screen', () => {
  const { host } = runningUnit();
  const display = attach(host);
  assert.deepEqual(display.sent[0], { type: 'welcome', protocol: PROTOCOL_VERSION, name: 'UNS-XLS', version: '0.1.0', gauges: [] });
  assert.equal(display.screens().length, 1);
  assert.equal(display.screen().rows.length, 10);
  assert.equal(host.displayCount, 1);
});

test('a display speaking another protocol version is refused', () => {
  const { host } = runningUnit();
  const display = new FakeDisplay();
  host.attach(display);
  display.say({ type: 'hello', protocol: 99 });
  assert.equal(display.sent[0]?.['type'], 'refused');
  assert.equal(display.isOpen, false);
  assert.equal(host.displayCount, 0);
});

test('a key pressed on one display shows on every display', () => {
  const { host } = runningUnit();
  const desk = attach(host);
  const tablet = attach(host);
  assert.equal(host.displayCount, 2);

  desk.press('K');
  assert.equal(desk.screen().scratchpad.text, 'K');
  assert.equal(tablet.screen().scratchpad.text, 'K');

  tablet.press('D');
  assert.equal(desk.screen().scratchpad.text, 'KD');
  assert.equal(tablet.screen().scratchpad.text, 'KD');
  assert.deepEqual(desk.screen(), tablet.screen());
});

test('a display that attaches later sees the screen as it is now', () => {
  const { host } = runningUnit();
  const first = attach(host);
  first.press('K');
  first.press('M');
  const second = attach(host);
  assert.equal(second.screen().scratchpad.text, 'KM');
});

test('nothing is accepted before hello, and malformed messages are ignored', () => {
  const { host } = runningUnit();
  const display = new FakeDisplay();
  host.attach(display);
  display.press('K'); // no hello yet
  assert.equal(host.cdu.snapshot().buffer, '');
  assert.equal(display.sent.length, 0);

  display.hello();
  display.say('not json at all');
  display.say({ type: 'key', action: 'down', key: 'NOT_A_KEY' });
  display.say({ type: 'key', action: 'sideways', key: 'K' });
  display.say({ type: 'launch-missiles' });
  display.say([1, 2, 3]);
  assert.equal(host.cdu.snapshot().buffer, '');
  display.press('K');
  assert.equal(host.cdu.snapshot().buffer, 'K');
});

test('a directly typed sign goes into the entry buffer', () => {
  const { host } = runningUnit();
  const display = attach(host);
  display.say({ type: 'char', char: '-' });
  display.press('5');
  display.say({ type: 'char', char: 'toolong' });
  assert.equal(display.screen().scratchpad.text, '-5');
});

test('the same screen is not sent twice, and a clock change is sent without any key press', () => {
  const { host, advance } = runningUnit();
  const display = attach(host);
  const before = display.screens().length;
  advance(100);
  advance(100);
  assert.equal(display.screens().length, before, 'nothing changed, so nothing was sent');

  advance(60_000); // the GMT minute on INITIALIZATION rolls over
  assert.equal(display.screens().length, before + 1);
  const seqs = display.screens().map((s) => s.seq);
  assert.deepEqual([...seqs].sort((a, b) => a - b), seqs, 'sequence numbers only go up');
});

test('a key held on two displays is released only when both let go', () => {
  const { host, advance } = runningUnit();
  const a = attach(host);
  const b = attach(host);
  for (const key of 'ABCD') a.press(key);

  a.say({ type: 'key', action: 'down', key: 'BACK' }); // erases D
  b.say({ type: 'key', action: 'down', key: 'BACK' }); // already down: no second erase
  assert.equal(host.cdu.snapshot().buffer, 'ABC');
  a.say({ type: 'key', action: 'up', key: 'BACK' }); // b still holds it, and goes on saying so
  for (let elapsed = 0; elapsed < BACK_CLEAR_HOLD_MS + 50; elapsed += 100) {
    advance(100);
    b.confirm('BACK');
  }
  assert.equal(host.cdu.snapshot().buffer, '', 'still held, so the long press cleared the buffer');
  b.say({ type: 'key', action: 'up', key: 'BACK' });
});

test('a display that disconnects lets go of the keys it was holding', () => {
  const { host, advance } = runningUnit();
  const display = attach(host);
  for (const key of 'ABC') display.press(key);
  display.say({ type: 'key', action: 'down', key: 'BACK' }); // erases C, then the display vanishes
  display.drop();
  advance(BACK_CLEAR_HOLD_MS + 500);
  assert.equal(host.cdu.snapshot().buffer, 'AB', 'the hold ended with the connection');
  assert.equal(host.displayCount, 0);

  const next = attach(host);
  next.press('BACK'); // the key is usable again
  assert.equal(host.cdu.snapshot().buffer, 'A');
});

test('a release message lets go of everything that display holds', () => {
  const { host, advance } = runningUnit();
  const display = attach(host);
  for (const key of 'AB') display.press(key);
  display.say({ type: 'key', action: 'down', key: 'BACK' });
  display.say({ type: 'release' });
  advance(BACK_CLEAR_HOLD_MS + 500);
  assert.equal(host.cdu.snapshot().buffer, 'A');
});

test('a slow display is skipped and then given only the latest screen', () => {
  const { host, advance } = runningUnit();
  const fast = attach(host);
  const slow = attach(host);
  const sentBefore = slow.screens().length;

  slow.bufferedAmount = 10_000_000;
  fast.press('K');
  fast.press('M');
  assert.equal(slow.screens().length, sentBefore, 'nothing is piled onto a congested connection');

  slow.bufferedAmount = 0;
  advance(50);
  assert.equal(slow.screens().length, sentBefore + 1, 'one catch-up screen, not one per missed change');
  assert.equal(slow.screen().scratchpad.text, 'KM');
});

test('an idle display hears from the unit every keep-alive period, and no more often', () => {
  const { host, advance } = runningUnit();
  const display = attach(host);
  const first = display.screens().length;
  const seq = display.screens().at(-1)?.seq;

  advance(KEEP_ALIVE_MS - 50);
  assert.equal(display.screens().length, first, 'not yet');
  advance(50);
  assert.equal(display.screens().length, first + 1, 'the current screen again, as a sign of life');
  assert.equal(display.screens().at(-1)?.seq, seq, 'the same screen, not a new one');

  for (let i = 0; i < 39; i++) advance(50); // 1.95 s more, in the unit's ordinary steps
  assert.equal(display.screens().length, first + 1);
  advance(50);
  assert.equal(display.screens().length, first + 2);
});

test('a screen change counts as a sign of life, and a congested display is not sent keep-alives', () => {
  const { host, advance } = runningUnit();
  const display = attach(host);
  advance(KEEP_ALIVE_MS - 100);
  display.press('K'); // a new screen goes out now
  const afterKey = display.screens().length;
  advance(KEEP_ALIVE_MS - 100);
  assert.equal(display.screens().length, afterKey, 'the keep-alive time is counted from the last thing sent');
  advance(100);
  assert.equal(display.screens().length, afterKey + 1);

  display.bufferedAmount = 10_000_000;
  advance(KEEP_ALIVE_MS * 3);
  assert.equal(display.screens().length, afterKey + 1, 'nothing is piled onto a congested connection');
  display.bufferedAmount = 0;
  advance(50);
  assert.equal(display.screens().length, afterKey + 2);
});

test('the unit keeps running with no display attached', () => {
  const { host, advance } = runningUnit();
  const display = attach(host);
  display.press('K');
  display.drop();
  advance(5000);
  assert.equal(host.cdu.snapshot().power, 'on');
  assert.equal(attach(host).screen().scratchpad.text, 'K');
});


// ------------------------------------------------- a display that misbehaves
//
// From an independent review on 2026-12-25.

test('saying hello again changes nothing', () => {
  const { host, logged } = runningUnit();
  const display = attach(host);
  const sentBefore = display.sent.length;
  for (let i = 0; i < 50; i++) display.hello();
  assert.equal(display.ofType('welcome').length, 1);
  assert.equal(display.sent.length, sentBefore, 'nothing more is sent');
  assert.equal(logged.filter((line) => line.includes('display attached')).length, 1);
  assert.equal(host.displayCount, 1);
});

test('a display that was refused stays refused, whatever it sends next', () => {
  const { host } = runningUnit();
  const display = new StubbornDisplay();
  host.attach(display);
  display.say({ type: 'hello', protocol: 99 });
  assert.equal(display.ofType('refused').length, 1);
  assert.equal(display.closedWith, 1002);

  display.hello(); // the right version this time, on the same connection
  display.press('K');
  display.say({ type: 'char', char: '-' });
  assert.equal(display.ofType('welcome').length, 0);
  assert.equal(host.displayCount, 0);
  assert.equal(host.cdu.snapshot().buffer, '');
});

test('a connection that never says hello is closed', () => {
  const { host, advance } = runningUnit();
  const quiet = new StubbornDisplay();
  host.attach(quiet);
  quiet.say('not a hello');
  advance(HELLO_TIMEOUT_MS - 100);
  assert.equal(quiet.closedWith, null);
  advance(100);
  assert.equal(quiet.closedWith, 1008);
  quiet.hello(); // too late
  assert.equal(host.displayCount, 0);

  const prompt = attach(host); // a display that says hello at once is not affected
  advance(HELLO_TIMEOUT_MS * 2);
  assert.equal(prompt.isOpen, true);
  assert.equal(host.displayCount, 1);
});

test('a long press takes effect when its display confirms it to the end', () => {
  const { host, advance } = runningUnit();
  const display = attach(host);
  holdDown(display, 'ON', POWER_OFF_HOLD_MS - 200, advance);
  assert.equal(host.cdu.snapshot().power, 'on', 'not before three seconds');
  advance(200);
  display.confirm('ON');
  assert.notEqual(host.cdu.snapshot().power, 'on', 'a real three-second hold switches the unit off');

  const other = runningUnit();
  const second = attach(other.host);
  for (const key of 'ABC') second.press(key);
  holdDown(second, 'BACK', BACK_CLEAR_HOLD_MS, other.advance);
  assert.equal(other.host.cdu.snapshot().buffer, '', 'and a real hold of BACK erases everything typed');
});

test('a display that goes silent cannot complete a long press, however long the key had been down', () => {
  // Found by the user-manual session on 2026-12-25: releasing a key 1.5 s after its last
  // confirmation is not enough, because a key held for 1.6 s is then still down at 3 s.
  for (const heldFor of [0, 400, 1600, 1800, 2000, 2800, POWER_OFF_HOLD_MS - KEY_HOLD_REFRESH_MS, POWER_OFF_HOLD_MS - 10]) {
    const { host, advance } = runningUnit();
    const display = attach(host);
    holdDown(display, 'ON', heldFor, advance);
    silence(POWER_OFF_HOLD_MS + KEY_HOLD_TIMEOUT_MS + 1000, advance); // the display has gone: no key-up, nothing more
    assert.equal(host.cdu.snapshot().power, 'on', `ON confirmed for ${heldFor} ms and then silence must not switch the unit off`);

    display.press('ON'); // the key really was let go: this is an ordinary short press again
    silence(200, advance);
    assert.equal(host.cdu.snapshot().power, 'on');
  }
});

test('a press of BACK whose release is lost does not erase everything typed', () => {
  for (const heldFor of [0, 200, 400]) {
    const { host, advance } = runningUnit();
    const display = attach(host);
    for (const key of 'ABC') display.press(key);
    holdDown(display, 'BACK', heldFor, advance); // erases C; then the release never arrives
    silence(BACK_CLEAR_HOLD_MS + KEY_HOLD_TIMEOUT_MS + 500, advance);
    assert.equal(host.cdu.snapshot().buffer, 'AB', `BACK down for ${heldFor} ms, release lost`);

    display.press('BACK'); // usable again once the unit has let go of it
    assert.equal(host.cdu.snapshot().buffer, 'A');
  }
});

test('a confirmation that arrives late completes the long press then, not never', () => {
  const { host, advance } = runningUnit();
  const display = attach(host);
  holdDown(display, 'ON', POWER_OFF_HOLD_MS - 200, advance);
  silence(800, advance); // a stall on the network: the three seconds pass with nothing heard
  assert.equal(host.cdu.snapshot().power, 'on', 'not on the strength of an old confirmation');
  display.confirm('ON'); // the stall ends and the finger is still down
  assert.notEqual(host.cdu.snapshot().power, 'on');
});

test('a confirmation is never a press', () => {
  const { host, advance } = runningUnit();
  const display = attach(host);
  display.confirm('K'); // for a key that was never pressed
  assert.equal(host.cdu.snapshot().buffer, '');

  for (const key of 'ABC') display.press(key);
  display.say({ type: 'key', action: 'down', key: 'BACK' }); // erases C
  for (let i = 0; i < 3; i++) {
    advance(100);
    display.confirm('BACK');
  }
  display.say({ type: 'key', action: 'down', key: 'BACK' }); // a second "down" without an "up" in between
  assert.equal(host.cdu.snapshot().buffer, 'AB', 'one erase, however often the key is confirmed');

  // The unit lets go of the key after a silence. Confirmations that turn up after that do not press it again.
  silence(KEY_HOLD_TIMEOUT_MS + 200, advance);
  for (let i = 0; i < 3; i++) display.confirm('BACK');
  assert.equal(host.cdu.snapshot().buffer, 'AB');
  display.say({ type: 'key', action: 'up', key: 'BACK' }); // nor does the late release do anything
  assert.equal(host.cdu.snapshot().buffer, 'AB');
});

test('the hold timings leave room for each other', () => {
  assert.ok(KEY_HOLD_REFRESH_MS <= 200, 'a long press takes effect at most this much late');
  assert.ok(KEY_HOLD_REFRESH_MS < BACK_CLEAR_HOLD_MS, 'the shortest long press must need a confirmation after the press itself');
  assert.ok(KEY_HOLD_TIMEOUT_MS > 5 * KEY_HOLD_REFRESH_MS, 'a few late confirmations must not drop the key');
  assert.ok(KEY_HOLD_TIMEOUT_MS < POWER_OFF_HOLD_MS, 'a key nobody confirms is let go before the longest hold');
});

test('a fault while handling a display message does not stop the unit', () => {
  const { host, advance, logged } = runningUnit();
  const display = attach(host);
  const other = attach(host);
  const realKeyDown = host.cdu.keyDown.bind(host.cdu);
  host.cdu.keyDown = () => {
    throw new Error('a page went wrong');
  };
  for (let i = 0; i < 40; i++) display.press('K'); // must not throw out of the display's message handler
  host.cdu.keyDown = realKeyDown;

  const faults = logged.filter((line) => line.includes('could not be handled'));
  assert.equal(faults.length, 1, 'forty faults in a row are one line in the log, not forty');
  assert.match(faults[0] ?? '', /a page went wrong/);

  advance(100);
  other.press('M');
  assert.equal(host.cdu.snapshot().buffer, 'M', 'the unit and its other displays carry on');
  assert.equal(host.displayCount, 2);
});

test('the unit clock survives a step that throws', async () => {
  const logged: string[] = [];
  const host = new UnitHost({ selfTestMs: 0, log: (message) => logged.push(message) });
  const realTick = host.cdu.tick.bind(host.cdu);
  let failures = 3;
  host.cdu.tick = () => {
    if (failures-- > 0) throw new Error('tick went wrong');
    realTick();
  };
  host.start();
  try {
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(logged.filter((line) => line.includes('could not complete a step')).length, 1);
    assert.equal(host.cdu.snapshot().power, 'on', 'later steps ran: the self test finished');
  } finally {
    host.stop();
  }
});
