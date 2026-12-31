/**
 * What the link's own connection to MSFS lets through of the calls that can
 * change something in the simulator (`WriteGuard`, src/host/simlink/msfs-wire.ts):
 * the heading bug of the user's aircraft, by the event or the variable that
 * the link has named for the connection, and nothing else.
 *
 * The packets are built here by hand, from the layouts of the node-simconnect
 * package (version 4.2.1), not with the package: this is the guard's own
 * reading of them held against a second writing. That the package really
 * writes them so is test/msfs-package.test.ts.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { WRITES_IN_FLIGHT_MS, WriteGuard } from '../src/host/simlink/msfs-wire.ts';

/** A packet from the package: its length, the protocol, the call with its mark, the number of the packet, and the contents. */
function packet(call: number, body: Buffer): Buffer {
  const head = Buffer.alloc(16);
  head.writeInt32LE(16 + body.length, 0);
  head.writeInt32LE(5, 4);
  head.writeUInt32LE((0xf000_0000 | call) >>> 0, 8);
  head.writeInt32LE(7, 12);
  return Buffer.concat([head, body]);
}

function numbers(...values: number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32LE(value >>> 0, index * 4));
  return bytes;
}

function text(value: string, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  bytes.write(value, 'latin1');
  return bytes;
}

const mapEvent = (id: number, name: string): Buffer => packet(0x04, Buffer.concat([numbers(id), text(name, 256)]));
const sendEvent = (object: number, id: number, value: number, group: number = 1, flags: number = 16): Buffer => packet(0x05, numbers(object, id, value, group, flags));
const sendEventEx = (object: number, id: number, values: number[], group: number = 1, flags: number = 16): Buffer =>
  packet(0x44, numbers(object, id, group, flags, ...values, ...new Array<number>(5 - values.length).fill(0)));
const addToDefinition = (definition: number, name: string, units: string = 'degrees'): Buffer =>
  packet(0x0c, Buffer.concat([numbers(definition), text(name, 256), text(units, 256), numbers(4), Buffer.alloc(4), numbers(0xffff_ffff)]));
function write(definition: number, value: number, more: { object?: number; flags?: number; count?: number; size?: number } = {}): Buffer {
  const number = Buffer.alloc(8);
  number.writeDoubleLE(value);
  return packet(0x10, Buffer.concat([numbers(definition, more.object ?? 0, more.flags ?? 0, more.count ?? 1, more.size ?? 8), number]));
}

const check = (guard: WriteGuard, bytes: Buffer): string | null => guard.check(bytes.readUInt32LE(8) & 0x0fff_ffff, bytes);

test('with nothing named, nothing that changes the simulator passes', () => {
  const guard = new WriteGuard();
  assert.equal(check(guard, mapEvent(10, 'HEADING_BUG_SET')), 'the event "HEADING_BUG_SET", which is not the one the heading bug is set by');
  assert.equal(check(guard, sendEvent(0, 10, 90)), 'an event that the link has not named');
  assert.equal(check(guard, sendEventEx(0, 10, [90, 1])), 'an event that the link has not named');
  assert.equal(check(guard, addToDefinition(5, 'AUTOPILOT HEADING LOCK DIR')), null, 'a definition is made; that changes nothing');
  assert.equal(check(guard, write(5, 90)), 'a value written to what is not the heading bug\u2019s variable');
  // The calls that only ask are not the guard's to judge.
  assert.equal(check(guard, packet(0x01, Buffer.alloc(280))), null);
  assert.equal(check(guard, packet(0x0e, Buffer.alloc(32))), null);
  assert.equal(check(guard, packet(0x17, Buffer.alloc(260))), null);
});

test('the event that the link has named can be given a number and sent, with a value that can be a heading', () => {
  const guard = new WriteGuard({ events: ['HEADING_BUG_SET'], variables: [] });
  assert.equal(check(guard, sendEvent(0, 10, 90)), 'an event that the link has not named', 'not before it has its number');
  assert.equal(check(guard, mapEvent(10, 'HEADING_BUG_SET')), null);
  assert.equal(check(guard, sendEvent(0, 10, 90)), null);
  assert.equal(check(guard, sendEvent(0, 10, 0)), null);
  assert.equal(check(guard, sendEvent(0, 10, 359)), null);
  assert.equal(check(guard, sendEvent(0, 10, 16_384)), null, 'the most that a circle in 16384 parts comes to');
  assert.equal(check(guard, sendEvent(0, 10, 16_385)), 'an event with the value 16385, which is no heading');
  assert.equal(check(guard, sendEvent(0, 10, 0xffff_ffff)), 'an event with the value 4294967295, which is no heading', 'a negative number, as it would arrive');

  // Only for the user's aircraft, only under the number it was given, and only sent as the link sends it.
  assert.equal(check(guard, sendEvent(1, 10, 90)), 'an event for another aircraft than the user\u2019s');
  assert.equal(check(guard, sendEvent(0, 11, 90)), 'an event that the link has not named');
  assert.equal(check(guard, sendEvent(0, 10, 90, 0, 0)), 'an event sent in another way than the link sends one');
  assert.equal(check(guard, sendEvent(0, 10, 90, 1, 0)), 'an event sent in another way than the link sends one');
  assert.equal(check(guard, sendEvent(0, 10, 90, 2_000_000_000, 16)), 'an event sent in another way than the link sends one');

  // Another event is not given a number, whatever it is called; a name that only begins like the right one is another.
  for (const name of ['AP_MASTER', 'HEADING_BUG_SET_EX', 'heading_bug_set', 'HEADING_BUG_SE', '', 'AP_HDG_HOLD_ON', 'THROTTLE_SET']) {
    assert.match(check(guard, mapEvent(11, name)) ?? '', /which is not the one the heading bug is set by$/, name);
  }
  assert.equal(check(guard, sendEvent(0, 11, 90)), 'an event that the link has not named', 'and the number that was refused stands for nothing');
  // A name that runs the full 256 bytes with no zero at its end is read as far as it goes, and is not the event.
  assert.match(check(guard, packet(0x04, Buffer.concat([numbers(12), Buffer.alloc(256, 0x41)]))) ?? '', /^the event "A{60}", which is not/);

  // A packet of another length than the call has is not that call.
  assert.equal(check(guard, packet(0x05, numbers(0, 10, 90, 1))), 'a call to send an event that is 32 bytes long');
  assert.equal(check(guard, packet(0x05, numbers(0, 10, 90, 1, 16, 0))), 'a call to send an event that is 40 bytes long');
  assert.equal(check(guard, packet(0x04, Buffer.concat([numbers(10), text('HEADING_BUG_SET', 255)]))), 'a call to give an event a number that is 275 bytes long');
});

test('an event with more values: the heading, and a heading slot, and nothing after them', () => {
  const guard = new WriteGuard({ events: ['HEADING_BUG_SET'], variables: [] });
  assert.equal(check(guard, mapEvent(10, 'HEADING_BUG_SET')), null);
  assert.equal(check(guard, sendEventEx(0, 10, [90, 1])), null);
  assert.equal(check(guard, sendEventEx(0, 10, [359, 0])), null);
  assert.equal(check(guard, sendEventEx(0, 10, [90, 8])), null);
  assert.equal(check(guard, sendEventEx(0, 10, [90, 9])), 'an event with the second value 9, which is no heading slot');
  assert.equal(check(guard, sendEventEx(0, 10, [20_000, 1])), 'an event with the value 20000, which is no heading');
  assert.equal(check(guard, sendEventEx(0, 10, [90, 1, 1])), 'an event with more than two values');
  assert.equal(check(guard, sendEventEx(0, 10, [90, 1, 0, 0, 5])), 'an event with more than two values');
  assert.equal(check(guard, sendEventEx(2, 10, [90, 1])), 'an event for another aircraft than the user\u2019s');
  assert.equal(check(guard, sendEventEx(0, 12, [90, 1])), 'an event that the link has not named');
  assert.equal(check(guard, sendEventEx(0, 10, [90, 1], 1, 1)), 'an event sent in another way than the link sends one');
  assert.equal(check(guard, packet(0x44, numbers(0, 10, 1, 16, 90, 1, 0, 0))), 'a call to send an event that is 48 bytes long');
});

test('the variable that the link has named can be written: one number that can be a heading, through a definition that holds that variable and nothing else', () => {
  const guard = new WriteGuard({ events: [], variables: ['AUTOPILOT HEADING LOCK DIR'] });
  assert.equal(check(guard, write(1_000_000, 90)), 'a value written to what is not the heading bug\u2019s variable', 'not before the definition is made');
  assert.equal(check(guard, addToDefinition(1_000_000, 'AUTOPILOT HEADING LOCK DIR')), null);
  assert.equal(check(guard, write(1_000_000, 90)), null);
  assert.equal(check(guard, write(1_000_000, 0)), null);
  assert.equal(check(guard, write(1_000_000, 359.99)), null);
  assert.equal(check(guard, write(1_000_000, 360)), null);
  assert.equal(check(guard, write(1_000_000, 360.01)), 'the value 360.01, which is no heading');
  assert.equal(check(guard, write(1_000_000, -0.5)), 'the value -0.5, which is no heading');
  assert.equal(check(guard, write(1_000_000, Number.NaN)), 'the value NaN, which is no heading');
  assert.equal(check(guard, write(1_000_000, Number.POSITIVE_INFINITY)), 'the value Infinity, which is no heading');

  // For the user's aircraft, one number of eight bytes, laid out the plain way.
  assert.equal(check(guard, write(1_000_000, 90, { object: 3 })), 'a value written for another aircraft than the user\u2019s');
  assert.equal(check(guard, write(1_000_000, 90, { flags: 1 })), 'a value written in another way than the link writes one');
  assert.equal(check(guard, write(1_000_000, 90, { count: 2 })), 'a value written in another way than the link writes one');
  assert.equal(check(guard, write(1_000_000, 90, { size: 4 })), 'a value written in another way than the link writes one');
  assert.equal(check(guard, packet(0x10, Buffer.concat([numbers(1_000_000, 0, 0, 1, 8), Buffer.alloc(16)]))), 'a call to write a value that is 52 bytes long');
  assert.equal(check(guard, packet(0x10, numbers(1_000_000, 0, 0, 0, 0))), 'a call to write a value that is 36 bytes long', 'the package\u2019s empty write');

  // The definitions the link reads from are not written through: they hold other variables, or more than one.
  assert.equal(check(guard, addToDefinition(1, 'PLANE LATITUDE')), null);
  assert.equal(check(guard, write(1, 33)), 'a value written to what is not the heading bug\u2019s variable');
  assert.equal(check(guard, addToDefinition(10, 'AUTOPILOT HEADING LOCK DIR')), null);
  assert.equal(check(guard, addToDefinition(10, 'AUTOPILOT MASTER', 'bool')), null);
  assert.equal(check(guard, write(10, 90)), 'a value written to what is not the heading bug\u2019s variable', 'the named variable, but not alone: the number could land on the other');
  // And a definition that could be written through is spoilt by anything added to it afterwards.
  assert.equal(check(guard, addToDefinition(1_000_000, 'AUTOPILOT MASTER', 'bool')), null);
  assert.equal(check(guard, write(1_000_000, 1)), 'a value written to what is not the heading bug\u2019s variable');
  // A name that only begins like the right one is another variable.
  assert.equal(check(guard, addToDefinition(20, 'AUTOPILOT HEADING LOCK DIR:2')), null);
  assert.equal(check(guard, write(20, 90)), 'a value written to what is not the heading bug\u2019s variable');
});

test('another profile: what the link wrote before the change still passes, and nothing of the profile before once the new one has been seen', () => {
  let now = 1000;
  const guard = new WriteGuard({ events: ['HEADING_BUG_SET'], variables: [] }, () => now);
  assert.equal(check(guard, mapEvent(10, 'HEADING_BUG_SET')), null);
  assert.equal(check(guard, sendEvent(0, 10, 90)), null);

  // The link takes up another profile. It says so at once; a command it gave a moment before is still on its way here.
  guard.allow({ events: ['A32NX.FCU_HDG_SET'], variables: [] });
  assert.equal(check(guard, sendEvent(0, 10, 91)), null, 'written before the change: it passes, as it would have');
  // The first packet that only the new profile has. From here on the profile before is gone.
  assert.equal(check(guard, mapEvent(11, 'A32NX.FCU_HDG_SET')), null);
  assert.equal(check(guard, sendEvent(0, 11, 200)), null);
  assert.equal(check(guard, sendEvent(0, 10, 92)), 'an event that the link has not named', 'the number of the event before');
  assert.equal(check(guard, mapEvent(12, 'HEADING_BUG_SET')), 'the event "HEADING_BUG_SET", which is not the one the heading bug is set by');
  // A number is given once: MSFS keeps the first event it was given to.
  assert.equal(check(guard, mapEvent(11, 'A32NX.FCU_HDG_SET')), 'a number given to an event that was given to one before');

  // From an event to a variable.
  assert.equal(check(guard, addToDefinition(1_000_001, 'L:MY_BUG')), null);
  assert.equal(check(guard, write(1_000_001, 90)), 'a value written to what is not the heading bug\u2019s variable');
  guard.allow({ events: [], variables: ['L:MY_BUG'] });
  assert.equal(check(guard, write(1_000_001, 90)), null, 'the definition was made before; what counts is what it holds and what is named now');
  assert.equal(check(guard, sendEvent(0, 11, 200)), 'an event that the link has not named');

  // Two changes in one go, as when two profiles are picked one right after the other: each packet is held against
  // the profiles in their order, and none is refused for having been written under the one before.
  const quick = new WriteGuard({ events: ['A'], variables: [] }, () => now);
  assert.equal(check(quick, mapEvent(10, 'A')), null);
  quick.allow({ events: ['B'], variables: [] });
  quick.allow({ events: ['C'], variables: [] });
  assert.equal(check(quick, sendEvent(0, 10, 1)), null, 'under A');
  assert.equal(check(quick, mapEvent(11, 'B')), null, 'under B');
  assert.equal(check(quick, sendEvent(0, 10, 1)), 'an event that the link has not named', 'A is gone');
  assert.equal(check(quick, sendEvent(0, 11, 1)), null);
  assert.equal(check(quick, mapEvent(12, 'C')), null, 'under C');
  assert.equal(check(quick, sendEvent(0, 11, 1)), 'an event that the link has not named', 'B is gone');
  assert.equal(check(quick, sendEvent(0, 12, 1)), null);

  // A change that no packet ever needs is in force all the same once nothing older can still be on its way.
  assert.equal(WRITES_IN_FLIGHT_MS, 5000);
  const timed = new WriteGuard({ events: ['A'], variables: [] }, () => now);
  assert.equal(check(timed, mapEvent(10, 'A')), null);
  timed.allow({ events: [], variables: [] });
  now += WRITES_IN_FLIGHT_MS - 1;
  assert.equal(check(timed, sendEvent(0, 10, 1)), null);
  now += 1;
  assert.equal(check(timed, sendEvent(0, 10, 1)), 'an event that the link has not named');
  // A flood of changes: the oldest that wait go, and what was written under them is refused. Nothing is let through for it.
  const flooded = new WriteGuard({ events: ['A'], variables: [] }, () => now);
  assert.equal(check(flooded, mapEvent(10, 'A')), null);
  for (let i = 0; i < 600; i++) flooded.allow({ events: [`E${i}`], variables: [] });
  assert.equal(check(flooded, sendEvent(0, 10, 1)), 'an event that the link has not named');
  assert.equal(check(flooded, mapEvent(11, 'E100')), 'the event "E100", which is not the one the heading bug is set by');
  // Two hundred and fifty-six wait at the most: the last of the six hundred, the first of which is number 344.
  assert.equal(check(flooded, mapEvent(11, 'E343')), 'the event "E343", which is not the one the heading bug is set by');
  assert.equal(check(flooded, mapEvent(11, 'E344')), null);
  assert.equal(check(flooded, mapEvent(12, 'E599')), null);
  assert.equal(check(flooded, mapEvent(13, 'E344')), 'the event "E344", which is not the one the heading bug is set by', 'and what a later one overtook is gone');
});

test('a sender that makes definitions without end is stopped, and what a definition holds is not kept at any length', () => {
  const guard = new WriteGuard({ events: [], variables: ['L:MY_BUG'] });
  for (let id = 0; id < 256; id++) assert.equal(check(guard, addToDefinition(id, `VARIABLE ${id}`)), null);
  assert.equal(check(guard, addToDefinition(256, 'ONE MORE')), 'more than 256 data definitions');
  // A definition that is known takes more names, and none of them makes it writable.
  for (let i = 0; i < 1000; i++) assert.equal(check(guard, addToDefinition(3, 'L:MY_BUG')), null);
  assert.equal(check(guard, write(3, 90)), 'a value written to what is not the heading bug\u2019s variable');
  // A packet too short to hold a name is not one the package makes: it does not pass.
  assert.equal(check(guard, packet(0x0c, Buffer.alloc(100))), 'a call to add to a data definition that is 116 bytes long');
  // And events are not given numbers without end either.
  const events = new WriteGuard({ events: ['HEADING_BUG_SET'], variables: [] });
  for (let id = 0; id < 256; id++) assert.equal(check(events, mapEvent(id, 'HEADING_BUG_SET')), null);
  assert.equal(check(events, mapEvent(256, 'HEADING_BUG_SET')), 'more than 256 events given a number');
});
