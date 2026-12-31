/**
 * Core CDU behaviour: power, typing, paging, messages, and the two entry
 * flows. Runs on plain Node (22.18 or later) with no dependencies:
 *
 *   npm test
 *
 * PLAN 5/8 (DATE and GMT on one line select key) is used as the test bed for
 * the entry model, because it has the simplest fields on the unit.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BACK_CLEAR_HOLD_MS, BUFFER_MAX, Cdu, POWER_OFF_HOLD_MS, SHUTDOWN_HINT, SHUTDOWN_HINT_MS } from '../src/core/cdu/cdu.ts';
import type { KeyId } from '../src/core/cdu/keys.ts';
import { ALL_KEYS, keyboardAction } from '../src/core/cdu/keys.ts';
import { fixtureNav } from './fixtures/nav.ts';
import { cursorBox, cursorSpans, line, poweredUnit, press, type } from './support/unit.ts';

/** A unit showing PLAN 5/8, with no cursor. */
function onPlan5(): ReturnType<typeof poweredUnit> {
  const unit = poweredUnit();
  for (let i = 0; i < 5; i++) unit.cdu.press('PLAN');
  assert.equal(unit.cdu.snapshot().pageId, 'PLAN_5');
  return unit;
}

test('powers up through the self test into INITIALIZATION with the cursor on IDENT', () => {
  let t = 0;
  const cdu = new Cdu({ now: () => t, selfTestMs: 1000 });
  assert.equal(cdu.snapshot().power, 'selftest');
  assert.match(line(cdu, 1), /SELF TEST/);

  cdu.press('K'); // keys are dead during the self test
  assert.equal(cdu.snapshot().buffer, '');

  t = 1000;
  cdu.tick();
  const snap = cdu.snapshot();
  assert.equal(snap.power, 'on');
  assert.equal(snap.pageId, 'INITIALIZATION');
  assert.equal(snap.cursorFieldId, 'IDENT');
});

test('pressing K prints K on the scratchpad', () => {
  const { cdu } = poweredUnit();
  cdu.press('K');
  assert.equal(cdu.getScreen().scratchpad.text, 'K');
});

test('every character key types its character', () => {
  const { cdu } = poweredUnit();
  type(cdu, 'AZ09');
  press(cdu, 'HASH', 'STAR', 'SP');
  assert.equal(cdu.snapshot().buffer, 'AZ09#* ');
});

test('the +/- key types a minus and then flips the sign', () => {
  const { cdu } = poweredUnit();
  cdu.press('PLUSMINUS');
  assert.equal(cdu.snapshot().buffer, '-');
  cdu.press('PLUSMINUS');
  assert.equal(cdu.snapshot().buffer, '+');
  cdu.press('5');
  cdu.press('PLUSMINUS');
  assert.equal(cdu.snapshot().buffer, '+5-');
});

test('the entry buffer stops at the line width', () => {
  const { cdu } = poweredUnit();
  type(cdu, 'A'.repeat(BUFFER_MAX + 5));
  assert.equal(cdu.snapshot().buffer.length, BUFFER_MAX);
});

test('BACK erases one character; holding BACK clears the buffer', () => {
  const { cdu, advance } = poweredUnit();
  type(cdu, 'KDAL');
  cdu.press('BACK');
  assert.equal(cdu.snapshot().buffer, 'KDA');

  cdu.keyDown('BACK');
  assert.equal(cdu.snapshot().buffer, 'KD');
  advance(BACK_CLEAR_HOLD_MS);
  assert.equal(cdu.snapshot().buffer, '');
  cdu.keyUp('BACK');
});

test('cursor flow: select the field, type, ENTER; the cursor moves to the next field', () => {
  const { cdu } = onPlan5();
  cdu.press('R2');
  assert.equal(cdu.snapshot().cursorFieldId, 'DATE');
  assert.deepEqual(cursorBox(cdu), ['3:14:25 DEC 26']);

  type(cdu, '010395');
  assert.deepEqual(cursorBox(cdu), ['3:14:   010395'], 'typed text shows in the cursor box');
  cdu.press('ENTER');
  assert.equal(line(cdu, 3), 'DATE          01 MAR 95 ');
  assert.equal(cdu.snapshot().buffer, '');
  assert.equal(cdu.snapshot().cursorFieldId, 'GMT', 'ENTER moves the cursor on');

  type(cdu, '0915');
  cdu.press('ENTER');
  assert.equal(line(cdu, 4), 'GMT               09:15 ');
  assert.equal(cdu.snapshot().cursorFieldId, null, 'the cursor leaves after the last field');
});

test('ENTER with nothing typed accepts the value shown and moves on', () => {
  const { cdu } = onPlan5();
  cdu.press('R2');
  cdu.press('ENTER');
  assert.equal(cdu.snapshot().cursorFieldId, 'GMT');
  assert.equal(line(cdu, 3), 'DATE          25 DEC 26 ');
});

test('scratchpad flow: type first, then the line select key drops it into the field', () => {
  const { cdu } = onPlan5();
  type(cdu, '010395');
  assert.equal(cdu.getScreen().scratchpad.text, '010395');
  cdu.press('R2');
  assert.equal(line(cdu, 3), 'DATE          01 MAR 95 ');
  assert.equal(cdu.snapshot().buffer, '');
  assert.equal(cdu.snapshot().cursorFieldId, null, 'a drop-in leaves no cursor behind');
});

test('a line select key steps through its fields and then takes the cursor away', () => {
  const { cdu } = onPlan5();
  cdu.press('R2');
  assert.equal(cdu.snapshot().cursorFieldId, 'DATE');
  cdu.press('R2');
  assert.equal(cdu.snapshot().cursorFieldId, 'GMT', 'second press: the lower line of the key');
  cdu.press('R2');
  assert.equal(cdu.snapshot().cursorFieldId, null, 'third press: no cursor');
  cdu.press('L1'); // no field on that key: nothing happens
  assert.equal(cdu.snapshot().cursorFieldId, null);
});

test('with text typed, the line select key enters it into the field that has the cursor', () => {
  const { cdu } = onPlan5();
  press(cdu, 'R2', 'R2'); // cursor on GMT
  type(cdu, '2359');
  cdu.press('R2');
  assert.equal(line(cdu, 4), 'GMT               23:59 ');
  assert.equal(line(cdu, 3), 'DATE          25 DEC 26 ', 'the date was not touched');
});

test('BACK with nothing typed leaves the cursor on a field that has no alternatives', () => {
  const { cdu } = onPlan5();
  cdu.press('R2');
  cdu.press('BACK');
  assert.equal(cdu.snapshot().cursorFieldId, 'DATE');
  assert.equal(cdu.snapshot().pageId, 'PLAN_5');
});

test('a refused entry keeps the text, flashes the field and explains itself', () => {
  const { cdu, advance } = onPlan5();
  type(cdu, '310295'); // 31 February
  cdu.press('R2');
  let snap = cdu.snapshot();
  assert.equal(snap.buffer, '310295');
  assert.equal(snap.notice, 'DATE IS DDMMYY');
  assert.equal(snap.cursorFieldId, 'DATE');
  assert.equal(cursorSpans(cdu)[0]?.flash, true);
  assert.equal(line(cdu, 3), 'DATE             310295 ', 'the offending text is still in the field');

  advance(2500);
  assert.equal(cursorSpans(cdu)[0]?.flash, undefined, 'the flashing stops by itself');

  cdu.press('BACK'); // the notice goes away on the next key
  snap = cdu.snapshot();
  assert.equal(snap.notice, null);
  assert.equal(snap.buffer, '31029');
});

test('a refused ENTER flashes without a scratchpad notice', () => {
  const { cdu } = onPlan5();
  cdu.press('R2');
  type(cdu, 'ABC');
  cdu.press('ENTER');
  assert.equal(cdu.snapshot().notice, null);
  assert.equal(cdu.snapshot().buffer, 'ABC');
  assert.equal(cursorSpans(cdu)[0]?.flash, true);
});

test('setting the date and time moves the unit clock, which then keeps running', () => {
  const { cdu, advance } = onPlan5();
  type(cdu, '010395');
  cdu.press('R2');
  press(cdu, 'R2', 'R2');
  type(cdu, '2359');
  cdu.press('ENTER');
  assert.equal(line(cdu, 4), 'GMT               23:59 ');
  advance(60_000);
  assert.equal(line(cdu, 3), 'DATE          02 MAR 95 ', 'midnight rolls the date over');
  assert.equal(line(cdu, 4), 'GMT               00:00 ');
});

test('the MSG lamp flashes for a new message, then stays on until initialization is complete', () => {
  const { cdu } = poweredUnit();
  assert.equal(cdu.getScreen().msgLamp, 'flash');

  cdu.press('MSG');
  assert.equal(cdu.snapshot().pageId, 'SYSTEM_MESSAGES');
  assert.equal(line(cdu, 1), ' SYSTEM MESSAGES   1/2  ');
  assert.match(line(cdu, 3), /^\*ENTRY REQUIRED/);
  assert.match(line(cdu, 4), /^\*NO NAV/);
  cdu.press('MSG');
  assert.equal(cdu.snapshot().pageId, 'SENSOR_MESSAGES');
  cdu.press('MSG'); // back to where MSG was first pressed, cursor and all
  assert.equal(cdu.snapshot().pageId, 'INITIALIZATION');
  assert.equal(cdu.snapshot().cursorFieldId, 'IDENT');
  assert.equal(cdu.getScreen().msgLamp, 'on');

  cdu.press('MSG'); // seen messages lose the asterisk and move to column 0
  assert.match(line(cdu, 3), /^ENTRY REQUIRED/);
  press(cdu, 'MSG', 'MSG');

  // Complete initialization by position: the action-required message goes away.
  cdu.press('R4');
  type(cdu, 'N334089');
  cdu.press('ENTER');
  type(cdu, 'W1175190');
  cdu.press('ENTER');
  assert.equal(cdu.getScreen().msgLamp, 'off');
});

test('paging inside the message pages does not forget where MSG returns to', () => {
  const { cdu } = poweredUnit();
  cdu.press('NAV');
  cdu.press('MSG');
  press(cdu, 'NXT', 'PRV', 'NXT'); // now on the last message page
  assert.equal(cdu.snapshot().pageId, 'SENSOR_MESSAGES');
  cdu.press('MSG');
  assert.equal(cdu.snapshot().pageId, 'NAV_1');
});

test('selector keys open their section and step through its pages; PRV and NXT wrap', () => {
  const { cdu } = poweredUnit();
  cdu.press('NAV');
  assert.equal(cdu.snapshot().pageId, 'NAV_1');
  assert.match(line(cdu, 1), /NAVIGATION 1\/4/);
  cdu.press('NAV');
  assert.equal(cdu.snapshot().pageId, 'NAV_2');
  press(cdu, 'PRV', 'PRV');
  assert.equal(cdu.snapshot().pageId, 'NAV_4');
  cdu.press('NXT');
  assert.equal(cdu.snapshot().pageId, 'NAV_1');

  cdu.press('PLAN');
  assert.equal(cdu.snapshot().pageId, 'PLAN_1');
  for (let i = 0; i < 4; i++) cdu.press('PLAN');
  assert.equal(cdu.snapshot().pageId, 'PLAN_5');
  assert.equal(line(cdu, 1), '        PLAN  5/8       ');
  assert.equal(line(cdu, 3), 'DATE          25 DEC 26 ');
  assert.equal(line(cdu, 4), 'GMT               18:42 ');

  cdu.press('BACK'); // nothing typed, no cursor: page backwards
  assert.equal(cdu.snapshot().pageId, 'PLAN_4');
});

test('the entry buffer survives a page change', () => {
  const { cdu } = poweredUnit();
  type(cdu, 'KMCI');
  cdu.press('NAV');
  assert.equal(cdu.snapshot().buffer, 'KMCI');
});

test('BRT steps the brightness and wraps', () => {
  const { cdu } = poweredUnit();
  assert.equal(cdu.snapshot().brightness, 0.75);
  cdu.press('BRT');
  assert.equal(cdu.snapshot().brightness, 1);
  cdu.press('BRT');
  assert.equal(cdu.snapshot().brightness, 0.3);
});

test('holding ON for three seconds switches off; ON switches back on', () => {
  const { cdu, advance } = poweredUnit();
  cdu.keyDown('ON');
  advance(POWER_OFF_HOLD_MS - 1);
  assert.equal(cdu.snapshot().power, 'on');
  advance(1);
  assert.equal(cdu.snapshot().power, 'shutdown');
  assert.match(line(cdu, 5), /SYSTEM TURNING OFF/);
  cdu.keyUp('ON');
  advance(2000);
  assert.equal(cdu.snapshot().power, 'off');
  assert.equal(cdu.getScreen().power, 'off');

  cdu.press('K'); // dead while off
  cdu.keyDown('ON');
  assert.equal(cdu.snapshot().power, 'selftest');
  advance(POWER_OFF_HOLD_MS + 500); // still holding from the power-on press: must not switch off again
  assert.equal(cdu.snapshot().power, 'on');
  cdu.keyUp('ON');
  assert.equal(cdu.snapshot().buffer, '');
});

test('a power cycle forgets half-finished entries but keeps the clock that was set', () => {
  const { cdu, advance } = onPlan5();
  type(cdu, '010395');
  cdu.press('R2');
  cdu.press('NAV');
  type(cdu, 'HALF');
  cdu.keyDown('ON');
  advance(POWER_OFF_HOLD_MS);
  cdu.keyUp('ON');
  advance(2000);
  cdu.press('ON');
  advance(1000);
  assert.equal(cdu.snapshot().pageId, 'INITIALIZATION');
  assert.equal(cdu.snapshot().buffer, '');
  assert.equal(line(cdu, 3), 'DATE          01 MAR 95 ');
});

test('PC keyboard events map onto CDU keys', () => {
  assert.deepEqual(keyboardAction({ key: 'k' }), { kind: 'key', key: 'K' });
  assert.deepEqual(keyboardAction({ key: '7' }), { kind: 'key', key: '7' });
  assert.deepEqual(keyboardAction({ key: 'Enter' }), { kind: 'key', key: 'ENTER' });
  assert.deepEqual(keyboardAction({ key: 'Backspace' }), { kind: 'key', key: 'BACK' });
  assert.deepEqual(keyboardAction({ key: ' ' }), { kind: 'key', key: 'SP' });
  assert.deepEqual(keyboardAction({ key: '-' }), { kind: 'char', char: '-' });
  assert.deepEqual(keyboardAction({ key: 'Escape' }), { kind: 'exit' });
  assert.equal(keyboardAction({ key: 'k', metaKey: true }), null);
  assert.equal(keyboardAction({ key: 'Tab' }), null);
});

test('every key id is safe to press on every page, with and without a database', () => {
  for (const options of [{}, { nav: fixtureNav() }]) {
    const { cdu } = poweredUnit(options);
    const everyKey = (): void => {
      for (const key of ALL_KEYS) {
        if (key === 'ON') continue;
        cdu.press(key);
        assert.equal(cdu.getScreen().rows.length, 10);
      }
    };
    everyKey(); // on INITIALIZATION, which may open waypoint pages along the way
    type(cdu, 'KSNA');
    cdu.press('ENTER'); // a waypoint page, whichever one fits the database
    everyKey();
    for (const section of ['NAV', 'VNAV', 'AFIS', 'FPL', 'TERR', 'PLAN', 'HDG', 'TUNE', 'HOLD', 'MSG', 'DTO'] as KeyId[]) {
      cdu.press(section);
      everyKey();
    }
  }
});

// ------------------------------------------------ long presses on confirmation
//
// The host runs the unit with holdsNeedConfirmation, because a display can
// vanish with a key down. test/unit-host.test.ts has the cases with displays.

test('by default a long press completes by time alone, and a confirmation changes nothing', () => {
  const { cdu, advance } = poweredUnit();
  cdu.keyHeld('ON'); // for a key that is not down
  cdu.keyDown('ON');
  cdu.keyHeld('ON'); // early: nothing happens
  advance(POWER_OFF_HOLD_MS - 1);
  assert.equal(cdu.snapshot().power, 'on');
  advance(1);
  assert.equal(cdu.snapshot().power, 'shutdown');
});

test('with confirmation required, a long press waits for the key to be confirmed still down', () => {
  const { cdu, advance } = poweredUnit({ holdsNeedConfirmation: true });
  type(cdu, 'ABC');
  cdu.keyDown('BACK'); // erases C
  advance(BACK_CLEAR_HOLD_MS - 1);
  cdu.keyHeld('BACK'); // confirmed, but too early
  assert.equal(cdu.snapshot().buffer, 'AB');
  advance(5000); // time passes with no word about the key
  assert.equal(cdu.snapshot().buffer, 'AB', 'time alone does not complete it');
  cdu.keyHeld('BACK');
  assert.equal(cdu.snapshot().buffer, '', 'the confirmation does');
  cdu.keyHeld('BACK'); // once only
  cdu.keyUp('BACK');

  cdu.keyDown('ON');
  advance(POWER_OFF_HOLD_MS + 4000);
  assert.equal(cdu.snapshot().power, 'on');
  cdu.keyUp('ON'); // let go without ever being confirmed
  cdu.keyHeld('ON'); // a confirmation for a key that is no longer down is not a press and completes nothing
  assert.equal(cdu.snapshot().power, 'on');

  cdu.keyDown('ON');
  advance(POWER_OFF_HOLD_MS);
  cdu.keyHeld('ON');
  assert.equal(cdu.snapshot().power, 'shutdown');
});

// ------------------------------------------------------------ the shutdown hint

test('a press of ON on a running unit says how to switch it off', () => {
  const { cdu, advance } = poweredUnit();
  type(cdu, 'KSNA');
  assert.equal(SHUTDOWN_HINT, 'HOLD BUTTON TO SHUT DOWN');

  cdu.keyDown('ON');
  assert.equal(cdu.snapshot().notice, SHUTDOWN_HINT);
  assert.equal(cdu.getScreen().scratchpad.message, SHUTDOWN_HINT, 'it is shown on the scratchpad');
  assert.equal(cdu.snapshot().power, 'on', 'the press itself changes nothing else');
  advance(1000);
  assert.equal(cdu.snapshot().notice, SHUTDOWN_HINT, 'it stays for as long as the key is down');

  cdu.keyUp('ON');
  advance(SHUTDOWN_HINT_MS - 1);
  assert.equal(cdu.snapshot().notice, SHUTDOWN_HINT, 'and a little after');
  advance(1);
  assert.equal(cdu.snapshot().notice, null, 'then it goes away by itself');
  assert.equal(cdu.getScreen().scratchpad.text, 'KSNA', 'and what was typed is on show again, untouched');
});

test('the shutdown hint gives way to the next key, and to the shutdown itself', () => {
  const { cdu, advance } = poweredUnit();
  cdu.press('ON');
  assert.equal(cdu.snapshot().notice, SHUTDOWN_HINT);
  cdu.press('K');
  assert.equal(cdu.snapshot().notice, null, 'any other key clears it');
  advance(SHUTDOWN_HINT_MS + 100);
  assert.equal(cdu.snapshot().buffer, 'K');

  cdu.keyDown('ON');
  advance(POWER_OFF_HOLD_MS);
  assert.equal(cdu.snapshot().power, 'shutdown');
  assert.equal(cdu.getScreen().scratchpad.message, null, 'no scratchpad while the unit is switching off');
  cdu.keyUp('ON');
  advance(5000);
  assert.equal(cdu.snapshot().power, 'off');

  cdu.press('ON'); // switching on is not a press "on a running unit"
  assert.equal(cdu.snapshot().notice, null);
  advance(1000);
  assert.equal(cdu.snapshot().power, 'on');
  assert.equal(cdu.snapshot().notice, null, 'the unit comes up without the hint');
});

test('another notice is not taken away by the hint\'s timer', () => {
  const { cdu, advance } = onPlan5();
  cdu.press('ON');
  press(cdu, 'R2', 'R2'); // off the fields, so that a line select key drops the text in
  type(cdu, '99');
  cdu.press('R2'); // refused: DATE IS DDMMYY
  const refusal = cdu.snapshot().notice;
  assert.ok(refusal !== null && refusal !== SHUTDOWN_HINT);
  advance(SHUTDOWN_HINT_MS + 500);
  assert.equal(cdu.snapshot().notice, refusal, 'the refusal stays until a key is pressed');
});

