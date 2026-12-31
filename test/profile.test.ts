/**
 * Aircraft profiles (src/core/sim/profile.ts): what is built in, what a file
 * may say and what is refused, and which profile is chosen for an aircraft.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_TURN_PROFILE } from '../src/core/guidance/turn.ts';
import type { AircraftProfile, MsfsProfile, ProfileSimulator, XPlaneProfile } from '../src/core/sim/profile.ts';
import {
  BUILT_IN_PROFILES, checkProfile, describeBug, isProfileFileName, isProfileId, namesOf, NO_PROFILES, PROFILE_FORMAT, PROFILE_VERSION, profileFileId, sameProfile, selectProfile,
  STOCK_FSUIPC, STOCK_MSFS, STOCK_TURNS, STOCK_XPLANE, stockProfile,
} from '../src/core/sim/profile.ts';

/** A profile file with a head that holds up, and whatever else. */
function file(simulator: ProfileSimulator, rest: Record<string, unknown> = {}): Record<string, unknown> {
  return { format: PROFILE_FORMAT, version: PROFILE_VERSION, name: 'A test aircraft', simulator, ...rest };
}

function made(value: unknown, name: string = 'test.json'): AircraftProfile {
  const checked = checkProfile(value, name);
  assert.ok(checked.ok, checked.ok ? '' : checked.reason);
  return checked.profile;
}

function refused(value: unknown, name: string = 'test.json'): string {
  const checked = checkProfile(value, name);
  assert.equal(checked.ok, false, 'the file should have been refused');
  return checked.ok ? '' : checked.reason;
}

// ---------------------------------------------------------------- built in

test('each simulator has a stock profile, and it is the usual way to the heading bug', () => {
  assert.equal(stockProfile('xplane'), STOCK_XPLANE);
  assert.equal(stockProfile('msfs'), STOCK_MSFS);
  assert.equal(stockProfile('fsuipc'), STOCK_FSUIPC);
  assert.deepEqual(STOCK_XPLANE.bug, {
    set: 'sim/cockpit2/autopilot/heading_dial_deg_mag_pilot',
    read: 'sim/cockpit2/autopilot/heading_dial_deg_mag_pilot',
    steps: 'fractional',
    engaged: 'sim/cockpit2/autopilot/servos_on',
    headingMode: { dataref: 'sim/cockpit2/autopilot/heading_status', on: [2] },
  });
  assert.deepEqual(STOCK_MSFS.bug, {
    set: { event: 'HEADING_BUG_SET', unit: 'degrees', index: null },
    read: { variable: 'AUTOPILOT HEADING LOCK DIR', units: 'degrees' },
    steps: 'whole-degrees',
    engaged: { variable: 'AUTOPILOT MASTER', units: 'bool' },
    headingMode: { variable: 'AUTOPILOT HEADING LOCK', units: 'bool', on: null },
  });
  assert.equal(describeBug(STOCK_XPLANE), 'dataref sim/cockpit2/autopilot/heading_dial_deg_mag_pilot, in tenths of a degree');
  assert.equal(describeBug(STOCK_MSFS), 'event HEADING_BUG_SET, in whole degrees');
  assert.equal(describeBug(STOCK_FSUIPC), 'FSUIPC offset 07CC, in whole degrees');
  assert.deepEqual(namesOf(STOCK_FSUIPC), ['offset 07CC', 'offset 07BC', 'offset 07C8']);
});

test('the built-in profiles: the three stock ones, and other ways to the same bug that name no aircraft', () => {
  assert.deepEqual(BUILT_IN_PROFILES.map((profile) => `${profile.simulator} ${profile.id}`), [
    'xplane stock-xplane', 'xplane xplane-copilot', 'msfs stock-msfs', 'msfs msfs-slot-1', 'msfs msfs-fine', 'msfs msfs-direct', 'fsuipc stock-fsuipc', 'fsuipc fsuipc-control',
  ]);
  for (const profile of BUILT_IN_PROFILES) {
    assert.ok(isProfileId(profile.id), profile.id);
    assert.equal(profile.file, null);
    assert.deepEqual([profile.titles, profile.types, profile.turns], [[], [], null], `${profile.id} names no aircraft, and says nothing of its turns`);
    // Whatever aircraft is loaded, none of them is chosen for it: only the stock one is, as what is left.
    assert.equal(selectProfile(BUILT_IN_PROFILES, profile.simulator, { title: 'Any aircraft at all', type: 'B738' }, null).profile, stockProfile(profile.simulator));
  }
  const by = (id: string): AircraftProfile => BUILT_IN_PROFILES.find((profile) => profile.id === id) ?? assert.fail(id);
  assert.equal(describeBug(by('xplane-copilot')), 'dataref sim/cockpit2/autopilot/heading_dial_deg_mag_copilot, in tenths of a degree');
  assert.equal(describeBug(by('msfs-slot-1')), 'event HEADING_BUG_SET, slot 1, in whole degrees');
  assert.equal(describeBug(by('msfs-fine')), 'event AP_HEADING_BUG_SET_EX1, in tenths of a degree');
  assert.equal(describeBug(by('msfs-direct')), 'variable AUTOPILOT HEADING LOCK DIR, in tenths of a degree');
  assert.equal(describeBug(by('fsuipc-control')), 'control 66042, in whole degrees');
  // The copilot's bug is read back where it is written; the other ways for MSFS are read back from MSFS's own variable.
  assert.equal((by('xplane-copilot') as XPlaneProfile).bug.read, 'sim/cockpit2/autopilot/heading_dial_deg_mag_copilot');
  for (const id of ['msfs-slot-1', 'msfs-fine', 'msfs-direct']) assert.deepEqual((by(id) as MsfsProfile).bug.read, STOCK_MSFS.bug.read, id);
  assert.deepEqual(namesOf(by('msfs-fine')), ['AP_HEADING_BUG_SET_EX1', 'AUTOPILOT HEADING LOCK DIR', 'AUTOPILOT MASTER', 'AUTOPILOT HEADING LOCK']);
  assert.deepEqual(namesOf(STOCK_XPLANE), ['sim/cockpit2/autopilot/heading_dial_deg_mag_pilot', 'sim/cockpit2/autopilot/servos_on', 'sim/cockpit2/autopilot/heading_status']);
});

test('the turns a profile leaves out are the ones the unit reckons with for any aircraft', () => {
  assert.deepEqual({ ...STOCK_TURNS }, { ...DEFAULT_TURN_PROFILE });
});

// ---------------------------------------------------------------- the files

test('a profile for an X-Plane aircraft: its datarefs, and what it leaves out is X-Plane\'s own', () => {
  const profile = made(
    file('xplane', {
      name: '  Zibo 737  ',
      aircraft: { title: ['Zibo', ' 737-800X '], type: ['b738'] },
      headingBug: { set: 'laminar/B738/autopilot/mcp_hdg_dial', steps: 'whole-degrees' },
      autopilot: { engaged: 'laminar/B738/autopilot/cmd_a_status', headingMode: { dataref: 'laminar/B738/autopilot/hdg_sel_status', on: [1] } },
      turns: { bankLimitDeg: 30, turnRateLimit: 0 },
      notes: 'From the aircraft\u2019s own documentation.',
    }),
    'zibo-737.json',
  );
  assert.deepEqual(profile, {
    id: 'file:zibo-737.json',
    name: 'Zibo 737',
    file: 'zibo-737.json',
    titles: ['zibo', '737-800x'],
    types: ['B738'],
    turns: { bankLimitDeg: 30, turnRateLimit: 0, rollRateDegPerSec: 5, bankPerDegree: 1.5 },
    simulator: 'xplane',
    bug: {
      set: 'laminar/B738/autopilot/mcp_hdg_dial',
      read: 'laminar/B738/autopilot/mcp_hdg_dial',
      steps: 'whole-degrees',
      engaged: 'laminar/B738/autopilot/cmd_a_status',
      headingMode: { dataref: 'laminar/B738/autopilot/hdg_sel_status', on: [1] },
    },
  });
  assert.equal(profileFileId('zibo-737.json'), profile.id);
  assert.ok(isProfileId(profile.id));

  // Only how it turns: the bug and the autopilot are X-Plane's own.
  const turnsOnly = made(file('xplane', { turns: { rollRateDegPerSec: 8 } }));
  assert.deepEqual(turnsOnly.bug, STOCK_XPLANE.bug);
  assert.deepEqual(turnsOnly.turns, { ...STOCK_TURNS, rollRateDegPerSec: 8 });
  assert.deepEqual([turnsOnly.titles, turnsOnly.types], [[], []], 'it names no aircraft: it can be picked by hand');
  // Nothing but its head: X-Plane's own in everything, and nothing said of the turns.
  const bare = made(file('xplane'));
  assert.deepEqual(bare.bug, STOCK_XPLANE.bug);
  assert.equal(bare.turns, null);

  // The bug read back from another dataref than it is written to, or not at all; an aircraft that does not say what its autopilot does.
  const apart = made(file('xplane', { headingBug: { set: 'a/b/set', read: 'a/b/shown[0]' }, autopilot: { engaged: null, headingMode: null } })) as XPlaneProfile;
  assert.deepEqual(apart.bug, { set: 'a/b/set', read: 'a/b/shown[0]', steps: 'fractional', engaged: null, headingMode: null });
  assert.equal((made(file('xplane', { headingBug: { set: 'a/b/set', read: null } })) as XPlaneProfile).bug.read, null);
  // The autopilot named and the bug left alone.
  assert.deepEqual((made(file('xplane', { autopilot: { engaged: 'my/ap/on' } })) as XPlaneProfile).bug, { ...STOCK_XPLANE.bug, engaged: 'my/ap/on' });
});

test('a profile for an MSFS aircraft: an event or a variable, and what it leaves out is MSFS\'s own', () => {
  const airbus = made(
    file('msfs', {
      name: 'FlyByWire A32NX',
      aircraft: { title: ['FlyByWire', 'A32NX'], type: ['A20N'] },
      headingBug: { set: { event: 'A32NX.FCU_HDG_SET' }, read: { variable: 'L:A32NX_FCU_AFS_DISPLAY_HDG_TRK_VALUE' } },
      autopilot: { engaged: { variable: 'L:A32NX_AUTOPILOT_ACTIVE', units: 'bool' }, headingMode: null },
    }),
    'a32nx.json',
  ) as MsfsProfile;
  assert.deepEqual(airbus.bug, {
    set: { event: 'A32NX.FCU_HDG_SET', unit: 'degrees', index: null },
    read: { variable: 'L:A32NX_FCU_AFS_DISPLAY_HDG_TRK_VALUE', units: 'number' },
    steps: 'whole-degrees',
    engaged: { variable: 'L:A32NX_AUTOPILOT_ACTIVE', units: 'bool' },
    headingMode: null,
  });
  assert.deepEqual([airbus.titles, airbus.types, airbus.id], [['flybywire', 'a32nx'], ['A20N'], 'file:a32nx.json']);
  assert.equal(describeBug(airbus), 'event A32NX.FCU_HDG_SET, in whole degrees');

  // An event in 16384ths of a circle moves in fractions; one with a slot number says so; an add-on's numbered event.
  const fine = made(file('msfs', { headingBug: { set: { event: 'AP_HEADING_BUG_SET_EX1', unit: 'ex1', index: 2 } } })) as MsfsProfile;
  assert.deepEqual(fine.bug.set, { event: 'AP_HEADING_BUG_SET_EX1', unit: 'ex1', index: 2 });
  assert.equal(fine.bug.steps, 'fractional');
  assert.deepEqual(fine.bug.read, STOCK_MSFS.bug.read, 'read back from MSFS\'s own variable unless the profile says otherwise');
  assert.deepEqual((made(file('msfs', { headingBug: { set: { event: '#69632' } } })) as MsfsProfile).bug.set, { event: '#69632', unit: 'degrees', index: null });
  assert.equal((made(file('msfs', { headingBug: { set: { event: 'AP_HEADING_BUG_SET_EX1', unit: 'ex1' }, steps: 'whole-degrees' } })) as MsfsProfile).bug.steps, 'whole-degrees');

  // A variable written directly: in degrees, in fractions, and read back where it was written unless the profile says otherwise.
  const direct = made(file('msfs', { headingBug: { set: { variable: 'L:MY_HEADING_BUG' } } })) as MsfsProfile;
  assert.deepEqual(direct.bug.set, { variable: 'L:MY_HEADING_BUG', units: 'degrees' });
  assert.deepEqual(direct.bug.read, { variable: 'L:MY_HEADING_BUG', units: 'degrees' });
  assert.equal(direct.bug.steps, 'fractional');
  assert.equal(describeBug(direct), 'variable L:MY_HEADING_BUG, in tenths of a degree');
  const unseen = made(file('msfs', { headingBug: { set: { variable: 'L:E_FCU_HEADING', units: 'number' }, read: null, steps: 'whole-degrees' } })) as MsfsProfile;
  assert.deepEqual([unseen.bug.set, unseen.bug.read, unseen.bug.steps], [{ variable: 'L:E_FCU_HEADING', units: 'number' }, null, 'whole-degrees']);
  // A mode that is a number among others: the values it has while the heading bug steers.
  const moded = made(file('msfs', { autopilot: { headingMode: { variable: 'L:MY_LATERAL_MODE', on: [10, 11] } } })) as MsfsProfile;
  assert.deepEqual(moded.bug.headingMode, { variable: 'L:MY_LATERAL_MODE', units: 'number', on: [10, 11] });
  assert.deepEqual((made(file('msfs', { autopilot: { headingMode: { variable: 'L:MY_HDG_ON', units: 'bool' } } })) as MsfsProfile).bug.headingMode, { variable: 'L:MY_HDG_ON', units: 'bool', on: null });
  // Nothing but its head: MSFS's own in everything.
  assert.deepEqual(made(file('msfs')).bug, STOCK_MSFS.bug);
});

test('a profile file that does not hold up is refused, and the reason names the place', () => {
  const cases: Array<[string, unknown, RegExp]> = [
    ['not a group at all', ['a list'], /^"" has to be a group of values in braces$/],
    ['a key it does not know', file('xplane', { headingbug: {} }), /^"headingbug" is not something a profile can say \(here: format, version, name, simulator, aircraft, headingBug, autopilot, turns, notes\)$/],
    ['another kind of file', { ...file('xplane'), format: 'uns-xls-flight' }, /^"format" has to be "uns-xls-aircraft-profile"$/],
    ['a later version', { ...file('xplane'), version: 2 }, /^"version" has to be 1: this is not a profile this version of the program reads$/],
    ['no name', { ...file('xplane'), name: '' }, /^"name" has to be a name of 1 to 60 characters$/],
    ['a name of spaces', { ...file('xplane'), name: '   ' }, /^"name" has to be a name of 1 to 60 characters$/],
    ['a name that draws on the screen', { ...file('xplane'), name: 'Zibo\u001b[31m' }, /^"name" has to be a name of 1 to 60 characters$/],
    ['a name of 61 characters', { ...file('xplane'), name: 'x'.repeat(61) }, /^"name" has to be/],
    ['no simulator', { ...file('xplane'), simulator: 'fsx' }, /^"simulator" is "xplane", "msfs" or "fsuipc"$/],
    ['notes that are no text', file('xplane', { notes: 5 }), /^"notes" has to be text/],
    ['an aircraft that is a word', file('xplane', { aircraft: 'B738' }), /^"aircraft" has to be a group of values in braces$/],
    ['a title that is no list', file('xplane', { aircraft: { title: 'Zibo' } }), /^"aircraft\.title" has to be a list of at most 8 entries in square brackets$/],
    ['a title of one letter', file('xplane', { aircraft: { title: ['Z'] } }), /^"aircraft\.title\[0\]" has to be part of an aircraft\u2019s name, 2 to 80 characters$/],
    ['a title of one letter and spaces', file('xplane', { aircraft: { title: [' Z '] } }), /^"aircraft\.title" entries have to be at least two characters/],
    ['nine titles', file('xplane', { aircraft: { title: new Array(9).fill('Zibo') } }), /^"aircraft\.title" has to be a list of at most 8/],
    ['a type that is no designator', file('xplane', { aircraft: { type: ['B-738'] } }), /^"aircraft\.type\[0\]" has to be a type designator of 2 to 8 letters and digits, such as B738$/],
    ['a key the aircraft does not have', file('xplane', { aircraft: { name: ['Zibo'] } }), /^"aircraft\.name" is not something a profile can say \(here: title, type\)$/],

    ['a heading bug with nothing to write to', file('xplane', { headingBug: {} }), /^"headingBug\.set" has to be the name of a dataref/],
    ['a dataref with a space in it', file('xplane', { headingBug: { set: 'sim/cockpit2/heading bug' } }), /^"headingBug\.set" has to be the name of a dataref/],
    ['a dataref that is a command line', file('xplane', { headingBug: { set: 'a/b; rm -rf /' } }), /^"headingBug\.set" has to be the name of a dataref/],
    ['a dataref of 201 characters', file('xplane', { headingBug: { set: `a/${'b'.repeat(199)}` } }), /^"headingBug\.set" has to be the name of a dataref/],
    ['a dataref to read that is a number', file('xplane', { headingBug: { set: 'a/b/c', read: 5 } }), /^"headingBug\.read" has to be the name of a dataref/],
    ['steps that are neither', file('xplane', { headingBug: { set: 'a/b/c', steps: 'tenths' } }), /^"headingBug\.steps" is "fractional" or "whole-degrees"$/],
    ['an event, in an X-Plane profile', file('xplane', { headingBug: { set: { event: 'HEADING_BUG_SET' } } }), /^"headingBug\.set" has to be the name of a dataref/],
    ['a heading mode without its values', file('xplane', { autopilot: { headingMode: { dataref: 'a/b/c' } } }), /^"autopilot\.headingMode\.on" has to be a list of one to eight whole numbers: the values it has in heading mode$/],
    ['a heading mode with a value that is no whole number', file('xplane', { autopilot: { headingMode: { dataref: 'a/b/c', on: [1.5] } } }), /^"autopilot\.headingMode\.on\[0\]" has to be a whole number$/],
    ['a heading mode with a value that is no number', file('xplane', { autopilot: { headingMode: { dataref: 'a/b/c', on: ['2'] } } }), /^"autopilot\.headingMode\.on\[0\]" has to be a number from -100000 to 100000$/],
    ['a heading mode with no values', file('xplane', { autopilot: { headingMode: { dataref: 'a/b/c', on: [] } } }), /^"autopilot\.headingMode\.on" has to be a list/],
    ['an autopilot key it does not know', file('xplane', { autopilot: { navMode: 'a/b/c' } }), /^"autopilot\.navMode" is not something a profile can say \(here: engaged, headingMode\)$/],

    ['an MSFS bug with nothing to set it by', file('msfs', { headingBug: { set: {} } }), /^"headingBug\.set" has to name an "event" or a "variable"$/],
    ['an MSFS bug set by a word', file('msfs', { headingBug: { set: 'HEADING_BUG_SET' } }), /^"headingBug\.set" has to be a group of values in braces$/],
    ['an event and a variable', file('msfs', { headingBug: { set: { event: 'HEADING_BUG_SET', variable: 'L:X' } } }), /^"headingBug\.set" names an event or a variable, not both$/],
    ['a variable with a slot', file('msfs', { headingBug: { set: { variable: 'L:XY', index: 1 } } }), /^"headingBug\.set" names an event or a variable, not both$/],
    ['an event with a space in it', file('msfs', { headingBug: { set: { event: 'HEADING BUG SET' } } }), /^"headingBug\.set\.event" has to be the name of an event/],
    ['an event that is calculator code', file('msfs', { headingBug: { set: { event: '(>K:AP_MASTER)' } } }), /^"headingBug\.set\.event" has to be the name of an event/],
    ['a unit it does not know', file('msfs', { headingBug: { set: { event: 'HEADING_BUG_SET', unit: 'radians' } } }), /^"headingBug\.set\.unit" is "degrees" \(whole degrees\) or "ex1" \(16384ths of a circle\)$/],
    ['a slot of nine', file('msfs', { headingBug: { set: { event: 'HEADING_BUG_SET', index: 9 } } }), /^"headingBug\.set\.index" has to be a number from 0 to 8$/],
    ['half a slot', file('msfs', { headingBug: { set: { event: 'HEADING_BUG_SET', index: 1.5 } } }), /^"headingBug\.set\.index" has to be a whole number$/],
    ['fractions by an event that takes whole degrees', file('msfs', { headingBug: { set: { event: 'HEADING_BUG_SET' }, steps: 'fractional' } }), /^"headingBug\.steps" cannot be "fractional" for an event that takes whole degrees$/],
    ['a variable with a bracket in it', file('msfs', { headingBug: { set: { variable: 'L:X (>K:Y)' } } }), /^"headingBug\.set\.variable" has to be the name of a variable/],
    ['units that are no unit', file('msfs', { headingBug: { set: { variable: 'L:XY', units: 'degrees;' } } }), /^"headingBug\.set\.units" has to be a unit/],
    ['a variable to read that is a word', file('msfs', { headingBug: { set: { event: 'HEADING_BUG_SET' }, read: 'AUTOPILOT HEADING LOCK DIR' } }), /^"headingBug\.read" has to be a group of values in braces$/],
    ['an autopilot variable without a name', file('msfs', { autopilot: { engaged: { units: 'bool' } } }), /^"autopilot\.engaged\.variable" has to be the name of a variable/],
    ['a dataref, in an MSFS profile', file('msfs', { autopilot: { headingMode: { dataref: 'a/b/c', on: [1] } } }), /^"autopilot\.headingMode\.dataref" is not something a profile can say \(here: variable, units, on\)$/],
    ['an MSFS heading mode with half a value', file('msfs', { autopilot: { headingMode: { variable: 'L:MODE', on: [10.5] } } }), /^"autopilot\.headingMode\.on\[0\]" has to be a whole number$/],
    ['an MSFS heading mode with no values in its list', file('msfs', { autopilot: { headingMode: { variable: 'L:MODE', on: [] } } }), /^"autopilot\.headingMode\.on" has to be a list of one to eight whole numbers/],

    ['a bank of four degrees', file('msfs', { turns: { bankLimitDeg: 4 } }), /^"turns\.bankLimitDeg" has to be a number from 5 to 45$/],
    ['a turn of nine degrees a second', file('msfs', { turns: { turnRateLimit: 9 } }), /^"turns\.turnRateLimit" has to be a number from 0\.5 to 8$/],
    ['a turn rate that is a word', file('msfs', { turns: { turnRateLimit: 'none' } }), /^"turns\.turnRateLimit" has to be a number from 0\.5 to 8$/],
    ['no roll at all', file('msfs', { turns: { rollRateDegPerSec: 0 } }), /^"turns\.rollRateDegPerSec" has to be a number from 1 to 30$/],
    ['a bank for each degree that is no number', file('msfs', { turns: { bankPerDegree: Number.NaN } }), /^"turns\.bankPerDegree" has to be a number from 0\.2 to 5$/],
    ['a turns key it does not know', file('msfs', { turns: { lagSeconds: 6 } }), /^"turns\.lagSeconds" is not something a profile can say/],
  ];
  for (const [what, value, reason] of cases) assert.match(refused(value), reason, what);

  // The file's own name is part of the check: it becomes the profile's id.
  for (const name of ['../a320.json', 'a320.txt', '.hidden.json', 'a b.json', 'a320.json/', `${'x'.repeat(90)}.json`, 'a..json']) {
    assert.match(refused(file('msfs'), name), /^the file\u2019s name has to be letters, digits, dots, hyphens and underscores, and end in \.json$/, name);
    assert.equal(isProfileFileName(name), false, name);
  }
  for (const name of ['a320.json', 'PMDG_737-800.v2.json', '1.json']) assert.equal(isProfileFileName(name), true, name);
});

test('an id from a display is a short word or a file\'s name, and never a path', () => {
  for (const id of ['stock-msfs', 'msfs-slot-1', 'file:a320.json', 'file:PMDG_737-800.json']) assert.equal(isProfileId(id), true, id);
  for (const id of ['', 'ab', 'Stock-MSFS', 'file:', 'file:../a320.json', 'file:a320.txt', 'file:/etc/passwd', 'stock msfs', `file:${'x'.repeat(120)}.json`, 5, null, undefined, {}]) {
    assert.equal(isProfileId(id), false, String(id));
  }
  // Three to forty small letters, digits and hyphens, every digit among them; and a file's name whole, from its first character.
  assert.equal(isProfileId('abc'), true);
  assert.equal(isProfileId('a2z'), true);
  assert.equal(isProfileId('profile-0123456789'), true);
  assert.equal(isProfileId('a'.repeat(40)), true);
  assert.equal(isProfileId('a'.repeat(41)), false);
  assert.equal(isProfileFileName('.hidden.json'), false);
  assert.equal(isProfileId('file:.hidden.json'), false, 'not the name less its first character');
  assert.equal(isProfileId('file:a.json'), true);
  assert.equal(NO_PROFILES.hasFolder, false);
});

test('what a profile may say is held to its limits, and each limit is the last value that passes', () => {
  const turns = (bankLimitDeg: number): unknown => file('xplane', { turns: { bankLimitDeg } });
  assert.equal(made(turns(5)).turns?.bankLimitDeg, 5);
  assert.equal(made(turns(45)).turns?.bankLimitDeg, 45);
  assert.match(refused(turns(4.99)), /^"turns\.bankLimitDeg" has to be a number from 5 to 45/);
  assert.match(refused(turns(45.01)), /^"turns\.bankLimitDeg" has to be a number from 5 to 45/);
  // The values that mean heading mode: one to eight of them.
  const mode = (on: number[]): unknown => file('xplane', { autopilot: { headingMode: { dataref: 'my/ap/mode', on } } });
  assert.deepEqual((made(mode([1, 2, 3, 4, 5, 6, 7, 8])) as XPlaneProfile).bug.headingMode?.on, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.match(refused(mode([1, 2, 3, 4, 5, 6, 7, 8, 9])), /one to eight whole numbers/);
  assert.match(refused(mode([])), /one to eight whole numbers/);
  // Names of at least two characters, eight of them at the most; sixteen types; notes of two thousand characters.
  assert.deepEqual(made(file('msfs', { aircraft: { title: ['AB'] } })).titles, ['ab']);
  assert.match(refused(file('msfs', { aircraft: { title: ['A'] } })), /2 to 80 characters/);
  assert.match(refused(file('msfs', { aircraft: { title: [' A '] } })), /at least two characters without the spaces around them/);
  assert.deepEqual(made(file('msfs', { aircraft: { title: [' AB '] } })).titles, ['ab']);
  assert.equal(made(file('msfs', { aircraft: { title: Array.from({ length: 8 }, (_, i) => `name ${i}`) } })).titles.length, 8);
  assert.match(refused(file('msfs', { aircraft: { title: Array.from({ length: 9 }, (_, i) => `name ${i}`) } })), /at most 8 entries/);
  assert.equal(made(file('msfs', { aircraft: { type: Array.from({ length: 16 }, (_, i) => `T${i}`) } })).types.length, 16);
  assert.match(refused(file('msfs', { aircraft: { type: Array.from({ length: 17 }, (_, i) => `T${i}`) } })), /at most 16 entries/);
  made(file('msfs', { notes: 'n'.repeat(2000) }));
  assert.match(refused(file('msfs', { notes: 'n'.repeat(2001) })), /"notes" has to be text of at most/);
  // A line that is not one a profile has is named in the reason, up to a length: the file's own text is not quoted whole.
  const long = refused(file('msfs', { ['k'.repeat(16_000)]: 1 }));
  assert.ok(long.length < 250, `${long.length} characters`);
  assert.ok(long.startsWith(`"${'k'.repeat(40)}..." is not something a profile can say`), long.slice(0, 80));
  assert.equal(refused(file('msfs', { headingBugg: {} })).startsWith('"headingBugg" is not something a profile can say'), true);
  assert.ok(refused(file('msfs', { ['k'.repeat(40)]: 1 })).startsWith(`"${'k'.repeat(40)}" is not something`), 'forty characters are quoted whole');
  assert.ok(refused(file('msfs', { ['k'.repeat(41)]: 1 })).startsWith(`"${'k'.repeat(40)}..." is not something`), 'and forty-one are cut');
});

// ----------------------------------------------------------------- choosing

test('the profile for an aircraft: the one that names it, the more it asks for the better', () => {
  const byTitle = made(file('xplane', { name: 'Zibo by name', aircraft: { title: ['Zibo'] } }), 'zibo.json');
  const byType = made(file('xplane', { name: 'Any 737-800', aircraft: { type: ['B738', 'B739'] } }), 'b738.json');
  const byBoth = made(file('xplane', { name: 'Zibo 737-800', aircraft: { title: ['zibo'], type: ['B738'] } }), 'zibo-738.json');
  const byHandOnly = made(file('xplane', { name: 'Turns only', turns: { bankLimitDeg: 20 } }), 'turns.json');
  const forMsfs = made(file('msfs', { name: 'MSFS 737', aircraft: { type: ['B738'] } }), 'msfs-738.json');
  const book = [...BUILT_IN_PROFILES, byType, forMsfs, byHandOnly, byTitle, byBoth];
  const pick = (title: string | null, type: string | null, byHand: string | null = null, simulator: 'xplane' | 'msfs' = 'xplane'): string => {
    const chosen = selectProfile(book, simulator, { title, type }, byHand);
    return `${chosen.profile.name} (${chosen.by})`;
  };

  assert.equal(pick('Cessna 172 SP', 'C172'), 'X-Plane heading bug (stock)');
  assert.equal(pick(null, null), 'X-Plane heading bug (stock)', 'nothing is known of the aircraft');
  assert.equal(pick('Boeing 737-800', 'B738'), 'Any 737-800 (aircraft)');
  assert.equal(pick('Boeing 737-900', 'b739'), 'Any 737-800 (aircraft)', 'any of its types, in capitals or not');
  assert.equal(pick('ZIBO Mod 737-800X', 'B738'), 'Zibo 737-800 (aircraft)', 'the name and the type together say more than either');
  assert.equal(pick('Zibo Mod 737-700', 'B737'), 'Zibo by name (aircraft)', 'the name alone: the type is not the one the fuller profile asks for');
  // Over UDP X-Plane gives no name: a profile that asks for one cannot be chosen by it.
  assert.equal(pick(null, 'B738'), 'Any 737-800 (aircraft)');
  assert.equal(pick('Zibo Mod 737-800X', null), 'Zibo by name (aircraft)');
  // A profile for the other simulator is not for this aircraft, whatever it names.
  assert.equal(pick('Boeing 737-800', 'B738', null, 'msfs'), 'MSFS 737 (aircraft)');
  assert.equal(pick('Cessna 172', 'C172', null, 'msfs'), 'MSFS heading bug (stock)');

  // By hand: whatever the aircraft; but a profile of the other simulator, or one that is not there, is no choice.
  assert.equal(pick('ZIBO Mod 737-800X', 'B738', 'file:turns.json'), 'Turns only (hand)');
  assert.equal(pick('ZIBO Mod 737-800X', 'B738', 'xplane-copilot'), 'X-Plane heading bug, copilot\u2019s side (hand)');
  assert.equal(pick('ZIBO Mod 737-800X', 'B738', 'stock-xplane'), 'X-Plane heading bug (hand)', 'the stock one can be picked against a profile that names the aircraft');
  assert.equal(pick('ZIBO Mod 737-800X', 'B738', 'file:msfs-738.json'), 'Zibo 737-800 (aircraft)');
  assert.equal(pick('ZIBO Mod 737-800X', 'B738', 'file:gone.json'), 'Zibo 737-800 (aircraft)');

  // Whatever order the book is in: the name and the type before the name alone, and the name before the type alone.
  const name = made(file('xplane', { name: 'By name', aircraft: { title: ['zibo'] } }), 'n.json');
  const type = made(file('xplane', { name: 'By type', aircraft: { type: ['B738'] } }), 't.json');
  const both = made(file('xplane', { name: 'By both', aircraft: { title: ['zibo'], type: ['B738'] } }), 'b.json');
  const seen = { title: 'Zibo Mod 737-800X', type: 'B738' };
  for (const order of [[name, type], [type, name]]) assert.equal(selectProfile(order, 'xplane', seen, null).profile.name, 'By name', order.map((profile) => profile.name).join(', '));
  for (const order of [[name, both], [both, name], [type, both], [both, type], [type, name, both], [both, name, type]]) {
    assert.equal(selectProfile(order, 'xplane', seen, null).profile.name, 'By both', order.map((profile) => profile.name).join(', '));
  }
});

test('of two profiles that ask for as much, a file comes before what is built in, the longer name before the shorter, and the first before the next', () => {
  const short = made(file('msfs', { name: 'Short name', aircraft: { title: ['A320'] } }), 'a.json');
  const long = made(file('msfs', { name: 'Long name', aircraft: { title: ['FlyByWire A320'] } }), 'b.json');
  const twin = made(file('msfs', { name: 'The same again', aircraft: { title: ['A320'] } }), 'c.json');
  const seen = { title: 'FlyByWire A320neo (LEAP)', type: 'A20N' };
  assert.equal(selectProfile([short, long, twin], 'msfs', seen, null).profile.name, 'Long name');
  assert.equal(selectProfile([twin, short], 'msfs', seen, null).profile.name, 'The same again', 'the book is in a fixed order, and the first of two alike stays');
  // A built-in profile that named an aircraft would give way to a file that names it as well.
  const builtIn: AircraftProfile = { ...STOCK_MSFS, id: 'built-in-a320', name: 'Built in', titles: ['a320'] };
  assert.equal(selectProfile([builtIn, short], 'msfs', seen, null).profile.name, 'Short name');
  assert.equal(selectProfile([builtIn], 'msfs', seen, null).profile.name, 'Built in');
});

test('a file for an aircraft that is reached through FSUIPC: the control, what it does not show, how it turns, and what it cannot say', () => {
  assert.deepEqual(made(file('fsuipc')).bug, STOCK_FSUIPC.bug, 'nothing said is the usual way');
  const own = made(file('fsuipc', {
    aircraft: { title: ['Q400'] }, headingBug: { set: { control: 66_042 }, read: null }, autopilot: { engaged: null, headingMode: null }, turns: { bankLimitDeg: 27 },
  }));
  assert.deepEqual(own.bug, { set: { control: 66_042 }, read: null, steps: 'whole-degrees', engaged: null, headingMode: null });
  assert.deepEqual([own.simulator, own.turns?.bankLimitDeg, describeBug(own), namesOf(own)], ['fsuipc', 27, 'control 66042, in whole degrees', ['control 66042']]);
  assert.deepEqual(made(file('fsuipc', { headingBug: { set: { control: 66_042 }, steps: 'whole-degrees' } })).bug, { ...STOCK_FSUIPC.bug, set: { control: 66_042 } });
  assert.deepEqual(selectProfile([...BUILT_IN_PROFILES, own], 'fsuipc', { title: 'Majestic Q400 Pilot', type: 'DH8D' }, null), { profile: own, by: 'aircraft' });
  for (const [more, reason] of [
    [{ headingBug: { set: { control: 65_807 } } }, /"headingBug\.set\.control" can only be 66042, the simulator\u2019s own control for the heading bug/],
    [{ headingBug: { set: { control: '66042' } } }, /can only be 66042/],
    [{ headingBug: { set: { control: 71_234 } } }, /can only be 66042/],
    [{ headingBug: { set: {} } }, /can only be 66042/],
    [{ headingBug: { set: { event: 'HEADING_BUG_SET' } } }, /"headingBug\.set\.event" is not something a profile can say \(here: control\)/],
    [{ headingBug: { set: 'table' } }, /"headingBug\.set" has to be a group/],
    [{ headingBug: { read: 'L:HDG' } }, /"headingBug\.read" can only be null/],
    [{ headingBug: { steps: 'fractional' } }, /cannot be "fractional" through FSUIPC/],
    [{ autopilot: { engaged: true } }, /"autopilot\.engaged" can only be null/],
    [{ autopilot: { headingMode: { variable: 'X' } } }, /"autopilot\.headingMode" can only be null/],
  ] as Array<[Record<string, unknown>, RegExp]>) assert.match(refused(file('fsuipc', more)), reason, JSON.stringify(more));
});

test('two profiles are the same if they say the same, whether or not they are one object', () => {
  const one = made(file('msfs', { aircraft: { title: ['A320'] }, turns: { bankLimitDeg: 30 } }), 'a.json');
  const again = made(file('msfs', { aircraft: { title: ['A320'] }, turns: { bankLimitDeg: 30 } }), 'a.json');
  assert.notEqual(one, again);
  assert.equal(sameProfile(one, again), true, 'a file read again gives the same profile');
  assert.equal(sameProfile(one, made(file('msfs', { aircraft: { title: ['A320'] }, turns: { bankLimitDeg: 31 } }), 'a.json')), false);
  assert.equal(sameProfile(one, made(file('msfs', { aircraft: { title: ['A320'] }, turns: { bankLimitDeg: 30 } }), 'b.json')), false, 'another file is another profile');
  assert.equal(sameProfile(STOCK_MSFS, STOCK_MSFS), true);
  assert.equal(sameProfile(STOCK_MSFS, STOCK_XPLANE), false);
});
