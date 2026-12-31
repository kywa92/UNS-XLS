/**
 * Flight plan files through the unit: a file of another program is read into
 * a flight plan, a plan is written as a file, and the page that carries both
 * asks the unit over the display link (src/core/fpl/files-panel.ts).
 *
 * The formats and the rules by which a plan comes in and goes out have tests
 * of their own (fms-file, pln-file, plan-transfer). Here they are put together:
 * what a unit says and does when it is handed a file, that a refusal changes
 * nothing, and that a plan which is written and read back is the same plan.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { Cdu } from '../src/core/cdu/cdu.ts';
import { POWER_OFF_HOLD_MS } from '../src/core/cdu/cdu.ts';
import type { KeyId } from '../src/core/cdu/keys.ts';
import { ALL_KEYS } from '../src/core/cdu/keys.ts';
import { MAX_DISPLAY_MESSAGE_BYTES, parseDisplayMessage, parseUnitMessage, PROTOCOL_VERSION } from '../src/core/display-protocol.ts';
import type { FileExport, FileImport, PlansPanelState } from '../src/core/fpl/files-panel.ts';
import { checkPlansRequest, CRUISE_MAX_FT } from '../src/core/fpl/files-panel.ts';
import { readPlanFile } from '../src/core/fpl/formats/files.ts';
import { plansDocument, readPlansDocument } from '../src/core/fpl/plans-file.ts';
import type { PlanId, PlanProcedure, PlanProcedures, PlanWaypoint } from '../src/core/fpl/plans.ts';
import { FlightPlans, planWaypoint, STORED_PLAN_COUNT } from '../src/core/fpl/plans.ts';
import { PLAN_FILE_LIMIT, WRITTEN_FORMATS } from '../src/core/fpl/portable.ts';
import type { WrittenFormat } from '../src/core/fpl/portable.ts';
import { planProcedure, procedureOptions, procedureWaypoints } from '../src/core/fpl/procedures.ts';
import type { Position } from '../src/core/geo/position.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import type { NavSource, WaypointRecord } from '../src/core/navdb/types.ts';
import { FlightPlanFile } from '../src/host/flight-plan-file.ts';
import type { DisplayChannel } from '../src/host/unit-host.ts';
import { UnitHost } from '../src/host/unit-host.ts';
import { MAX_CLIENT_MESSAGE_BYTES } from '../src/host/ws.ts';
import { fixtureNav, J501, KDAL, KHPN, KLAX, KSEA, KSNA, ROUTE_TO_KHPN, TRM_USA } from './fixtures/nav.ts';
import { KEWK } from './fixtures/nav.ts';
import { KTST, MEETS, TSTND, transferNav, TWICE_NEAR } from './fixtures/transfer.ts';
import type { TestUnit } from './support/unit.ts';
import { overdrawn, poweredUnit, press, screenText, type } from './support/unit.ts';

const NAV = transferNav();
const named = (ident: string): WaypointRecord => J501.find((place) => place.ident === ident) as WaypointRecord;

/** A unit with the test data, switched on and initialized at KDAL: FLIGHT PLAN LIST is showing. */
function unitWith(nav: NavSource = NAV, stored: [number, PlanWaypoint[]][] = []): TestUnit {
  const unit = poweredUnit({ nav, storedPlans: new Map(stored) });
  type(unit.cdu, 'KDAL');
  press(unit.cdu, 'ENTER', 'ENTER', 'ENTER');
  assert.equal(unit.cdu.snapshot().pageId, 'FPL_LIST');
  return unit;
}

/** Hold ON until the unit is off. */
function switchOff(unit: TestUnit): void {
  unit.cdu.keyDown('ON');
  unit.advance(POWER_OFF_HOLD_MS);
  unit.cdu.keyUp('ON');
  unit.advance(2000);
  assert.equal(unit.cdu.snapshot().power, 'off');
}

function line(waypoints: readonly PlanWaypoint[]): string {
  return waypoints.map((waypoint) => `${waypoint.ident}${waypoint.procedure === undefined ? '' : `:${waypoint.procedure}`}`).join(' ');
}

function read(cdu: Cdu, text: string, target: 'stored' | 'active' = 'stored'): Extract<FileImport, { ok: true }> {
  const outcome = cdu.importFile(text, target);
  if (!outcome.ok) throw new Error(`not read: ${outcome.reason}`);
  return outcome;
}

function written(cdu: Cdu, plan: PlanId, format: WrittenFormat, cruiseFt: number | null = null): Extract<FileExport, { ok: true }> {
  const outcome = cdu.exportFile(plan, format, cruiseFt);
  if (!outcome.ok) throw new Error(`not written: ${outcome.reason}`);
  return outcome;
}

/** Everything of a unit that a file could change. */
function everything(cdu: Cdu): unknown {
  const plans = cdu.system.plans;
  return JSON.parse(
    JSON.stringify({
      stored: [...plans.storedPlans()].sort(([a], [b]) => a - b),
      procedures: [...plans.storedPlans().keys()].map((number) => [number, plans.procedures(number)]),
      active: plans.waypoints('active'),
      activeProcedures: plans.procedures('active'),
      pilot: ['MYPT', 'WPT001', 'WPT002', 'HOME'].map((ident) => cdu.system.pilotWaypoint(ident)),
      room: cdu.system.pilotWaypointsAvailable(),
    }),
  );
}

// ------------------------------------------------------------ files, as text

/** As X-Plane or a planning program writes a plan from Seattle to the test field, with a place of the pilot's own on the way. */
const FMS = [
  'I',
  '1100 Version',
  'CYCLE 2613',
  'ADEP KSEA',
  'DEPRWY RW16L',
  'SID ELMAA5',
  'SIDTRANS HQM',
  'ADES KTST',
  'DESRWY RW27',
  'STAR TESTY2',
  'STARTRANS RZS',
  'APP R27',
  'APPTRANS LASTY',
  'NUMENR 5',
  '1 KSEA ADEP 433.000000 47.450000 -122.316667',
  '3 HQM DRCT 0.000000 46.950000 -124.150000',
  '28 MYPT DRCT 0.000000 44.000000 -124.000000',
  '3 RZS J501 0.000000 34.516667 -119.766667',
  '1 KTST ADES 120.000000 34.200000 -119.200000',
  '',
].join('\n');

/** The same flight as the flight bag of MSFS 2024 saves it: no place for what is in the simulator's data. */
const PLN_2024 = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<SimBase.Document>',
  '  <FlightPlan.FlightPlan>',
  '    <Title>KSEA to KTST</Title><Descr>Flight from KSEA to KTST</Descr><FPType>IFR</FPType><CruisingAlt>31000</CruisingAlt>',
  '    <AppVersion><AppVersionMajor>12</AppVersionMajor></AppVersion>',
  '    <DepartureID>KSEA</DepartureID><DestinationID>KTST</DestinationID>',
  '    <DepartureDetails><RunwayNumberFP>16</RunwayNumberFP><RunwayDesignatorFP>LEFT</RunwayDesignatorFP><DepartureFP>ELMAA5</DepartureFP><TransitionFP>HQM</TransitionFP></DepartureDetails>',
  '    <ATCWaypoint><ATCWaypointType>VOR</ATCWaypointType><ICAO><ICAOIdent>OED</ICAOIdent></ICAO></ATCWaypoint>',
  '    <ATCWaypoint id="MYPT"><ATCWaypointType>User</ATCWaypointType><WorldPosition>N44° 0\' 0.00", W124° 0\' 0.00",+000000.00</WorldPosition><ICAO><ICAOIdent>MYPT</ICAOIdent></ICAO></ATCWaypoint>',
  '    <ATCWaypoint><ATCWaypointType>Intersection</ATCWaypointType><ICAO><ICAORegion>K2</ICAORegion><ICAOIdent>MEETS</ICAOIdent></ICAO></ATCWaypoint>',
  '    <ArrivalDetails><ArrivalFP>ONEWY1</ArrivalFP></ArrivalDetails>',
  '    <ApproachDetails><ApproachTypeFP>RNAV</ApproachTypeFP><RunwayNumberFP>9</RunwayNumberFP><SuffixFP>Y</SuffixFP></ApproachDetails>',
  '  </FlightPlan.FlightPlan>',
  '</SimBase.Document>',
  '',
].join('\r\n');

// --------------------------------------------------------------- coming in

test('a file of X-Plane is read into the stored plan of the lowest free number, and the unit lists it', () => {
  const { cdu } = unitWith(NAV, [[1, [KDAL, KHPN].map(planWaypoint)], [3, [KSNA, KDAL].map(planWaypoint)]]);
  let changes = 0;
  cdu.system.plans.onStoredChange(() => changes++);

  const outcome = cdu.importFile(FMS, 'stored');
  assert.deepEqual(outcome, {
    ok: true,
    plan: 2,
    origin: 'RW16L',
    destination: 'KTST',
    waypoints: 11,
    fileKind: 'X-Plane .fms file, version 1100',
    notes: [
      'Airway J501 does not join MYPT and RZS in the unit\'s navigation data: the two are joined directly.',
      'The departure ELMAA5 from runway 16L by way of HQM was put in from the unit\'s navigation data.',
      'The arrival TESTY2 by way of RZS was put in from the unit\'s navigation data.',
      'The approach RNAV to runway 27 by way of LASTY was put in from the unit\'s navigation data.',
    ],
  });
  assert.equal(line(cdu.system.plans.waypoints(2)), 'RW16L:sid ELMAA:sid HQM:sid MYPT RZS:star MEETS:star LASTY:star LASTY:approach FAF27:approach RW27:approach HOLD1:approach');
  assert.equal(changes, 1, 'the plan came in as one change, so it is written to the file of stored plans once');
  // The list was showing, and shows the new plan without a key being pressed. A plan with a departure begins at its runway.
  assert.deepEqual(screenText(cdu).slice(0, 5).map((text) => text.trimEnd()), ['  FLIGHT PLAN LIST 1/1', '', 'KDAL     KHPN         1', 'KSNA     KDAL         3', 'RW16L    KTST         2']);
  // The place of the pilot's own is the pilot's now: it can be typed like any other.
  assert.deepEqual(cdu.system.findWaypoint('MYPT'), [{ ident: 'MYPT', kind: 'pilot', position: { lat: 44, lon: -124 } }]);
  // The next file gets the next free number, which is 4.
  assert.equal(read(cdu, FMS).plan, 4);
});

test('a file of the flight bag of MSFS 2024 is read with nothing but the names of its places', () => {
  const { cdu } = unitWith();
  const outcome = read(cdu, PLN_2024);
  assert.deepEqual([outcome.plan, outcome.origin, outcome.destination, outcome.waypoints, outcome.fileKind], [1, 'RW16L', 'KTST', 11, 'MSFS .pln file']);
  assert.equal(line(cdu.system.plans.waypoints(1)), 'RW16L:sid ELMAA:sid HQM:sid OED MYPT MEETS ONEWA:star LASTY:star FAF09:approach RW09:approach HOLD1:approach');
  assert.deepEqual(outcome.notes, [
    'The departure ELMAA5 from runway 16L by way of HQM was put in from the unit\'s navigation data.',
    'The arrival ONEWY1 by way of ONEWA was put in from the unit\'s navigation data.',
    'The approach RNAV Y to runway 09 was put in from the unit\'s navigation data.',
  ]);
  // Every waypoint is the unit's own record of it, with all that the data says.
  assert.deepEqual(cdu.system.plans.waypoints(1)[3], planWaypoint(named('OED')));
  assert.deepEqual(cdu.system.plans.waypoints(1)[5], planWaypoint(MEETS));
});

test('a file read into the active plan takes the place of what that held, and needs a unit that is switched on', () => {
  const unit = unitWith(NAV, [[1, [KDAL, KHPN].map(planWaypoint)]]);
  const { cdu } = unit;
  assert.ok(cdu.system.plans.select(1));
  let changes = 0;
  cdu.system.plans.onStoredChange(() => changes++);
  const outcome = read(cdu, PLN_2024, 'active');
  assert.deepEqual([outcome.plan, outcome.waypoints], ['active', 11]);
  assert.equal(cdu.system.plans.waypoints('active').length, 11);
  assert.deepEqual(cdu.system.plans.procedures('active').sid?.ident, 'ELMAA5');
  assert.equal(line(cdu.system.plans.waypoints(1)), 'KDAL KHPN', 'the stored plan it was made from is as it was');
  assert.equal(changes, 0, 'the active plan is not kept in the file of stored plans');

  // Switched off, the unit has no active plan. A stored plan can be read in all the same.
  switchOff(unit);
  assert.deepEqual(cdu.importFile(FMS, 'active'), { ok: false, reason: 'The unit is switched off and has no active flight plan. Switch it on, or read the file into a stored flight plan.' });
  assert.equal(read(cdu, FMS, 'stored').plan, 2);
  // And while it runs its test of itself, likewise.
  press(cdu, 'ON');
  assert.equal(cdu.snapshot().power, 'selftest');
  assert.equal(cdu.importFile(FMS, 'active').ok, false);
  assert.deepEqual(cdu.plansPanel().powered, false);
});

test('with every stored plan in use a file can still go to the active plan, and the unit says what to do', () => {
  const full: [number, PlanWaypoint[]][] = Array.from({ length: STORED_PLAN_COUNT }, (_, index) => [index + 1, [KDAL, KHPN].map(planWaypoint)]);
  const { cdu } = unitWith(NAV, full);
  const before = everything(cdu);
  assert.deepEqual(cdu.importFile(FMS, 'stored'), { ok: false, reason: 'All 56 stored flight plans are in use. Erase one on the unit first, or read the file into the active flight plan.' });
  assert.deepEqual(everything(cdu), before);
  assert.equal(read(cdu, FMS, 'active').plan, 'active');
});

test('a file that cannot be taken whole changes nothing in the unit, and the reason is said', () => {
  const { cdu } = unitWith(NAV, [[1, [KDAL, KHPN].map(planWaypoint)]]);
  assert.ok(cdu.system.storePilotWaypoint('HOME', { lat: 40, lon: -100 }));
  assert.ok(cdu.system.plans.select(1));
  let changes = 0;
  cdu.system.plans.onStoredChange(() => changes++);
  let screens = 0;
  cdu.onChange(() => screens++);
  const before = everything(cdu);

  const many = ['I', '1100 Version', 'CYCLE 2613', 'NUMENR 51', ...Array.from({ length: 51 }, (_, index) => `28 P${index} DRCT 0 ${30 + index * 0.1} -100`)].join('\n');
  const cases: Array<[string, string]> = [
    ['', 'The file was not read: it is neither a flight plan of X-Plane (.fms) nor one of MSFS (.pln).'],
    ['{"format":"uns-xls-flight-plans"}', 'The file was not read: it is neither a flight plan of X-Plane (.fms) nor one of MSFS (.pln).'],
    ['I\n1200 Version\n', 'The file was not read: it is version 1200 of the format, and the unit reads versions 3 and 1100.'],
    ['<SimBase.Document><FlightPlan.FlightPlan></FlightPlan.FlightPlan>', 'The file was not read: it cannot be read as a flight plan of MSFS (line 1: the file ends inside <SimBase.Document>).'],
    ['I\u0000\n\u00001\u00001\u00000\u00000', 'The file was not read: it is not written as the unit reads text (a flight plan of FSX or Prepar3D is written that way, and the unit does not read those).'],
    [`I\n1100 Version\n${'#'.repeat(PLAN_FILE_LIMIT)}`, `The file was not read: it is ${PLAN_FILE_LIMIT + 15} characters long, and a flight plan file has ${PLAN_FILE_LIMIT} at most.`],
    // A file that is a flight plan, of places the unit cannot find.
    [PLN_2024.replace('<ICAOIdent>OED</ICAOIdent>', '<ICAOIdent>NOSUCH</ICAOIdent>'), 'NOSUCH is not in the unit\'s navigation data, and the file does not say where it is.'],
    [many, 'The plan has 51 waypoints, and a stored flight plan holds 50. The active flight plan holds 100.'],
  ];
  for (const [text, reason] of cases) {
    assert.deepEqual(cdu.importFile(text, 'stored'), { ok: false, reason }, text.slice(0, 40));
    assert.deepEqual(everything(cdu), before, reason);
  }
  assert.deepEqual([changes, screens], [0, 0], 'nothing was written and nothing was drawn again');
  // The file with 51 waypoints is a plan for the active plan, and brings its places with it.
  assert.equal(read(cdu, many, 'active').waypoints, 51);
  assert.equal(cdu.system.pilotWaypointsAvailable(), 999 - 1 - 51);
});

test('the places of the pilot\'s own that come with a stored plan outlast a power-off, and those of the active plan do not', () => {
  const unit = unitWith();
  const { cdu } = unit;
  const file = (name: string, lat: number): string => ['I', '1100 Version', 'CYCLE 2613', 'NUMENR 2', '1 KDAL ADEP 0 32.847167 -96.851833', `28 ${name} DES 0 ${lat} -100`].join('\n');
  read(cdu, file('KEPT', 40), 'stored');
  read(cdu, file('FLOWN', 41), 'active');
  assert.deepEqual([cdu.system.pilotWaypoint('KEPT'), cdu.system.pilotWaypoint('FLOWN')], [{ lat: 40, lon: -100 }, { lat: 41, lon: -100 }]);
  switchOff(unit);
  press(cdu, 'ON');
  unit.advance(1000);
  assert.equal(cdu.snapshot().power, 'on');
  assert.deepEqual([cdu.system.pilotWaypoint('KEPT'), cdu.system.pilotWaypoint('FLOWN')], [{ lat: 40, lon: -100 }, null]);
});

test('a place of the pilot\'s own that the unit has already is used as it is, and one of that name somewhere else is left alone', () => {
  const file = ['I', '1100 Version', 'CYCLE 2613', 'NUMENR 3', '1 KSEA ADEP 433 47.45 -122.316667', '28 MYPT DRCT 0 44 -124', '1 KTST ADES 120 34.2 -119.2', ''].join('\n');
  const having = (spot: Position | null): { cdu: Cdu; before: number; notes: string[] } => {
    const { cdu } = unitWith();
    if (spot !== null) assert.ok(cdu.system.storePilotWaypoint('MYPT', spot));
    const before = cdu.system.pilotWaypointsAvailable();
    return { cdu, before, notes: read(cdu, file).notes };
  };
  // The unit has no such place: the file's is the pilot's now.
  const fresh = having(null);
  assert.deepEqual([fresh.cdu.system.plans.waypoints(1)[1], fresh.cdu.system.pilotWaypointsAvailable(), fresh.notes], [{ ident: 'MYPT', kind: 'pilot', position: { lat: 44, lon: -124 } }, fresh.before - 1, []]);
  // It has it, where the file says: nothing new is stored, and the plan goes through the unit's own.
  const same = having({ lat: 44, lon: -124 });
  assert.deepEqual([same.cdu.system.plans.waypoints(1)[1], same.cdu.system.pilotWaypointsAvailable(), same.notes], [{ ident: 'MYPT', kind: 'pilot', position: { lat: 44, lon: -124 } }, same.before, []]);
  // It has one of that name somewhere else. That one stays where it is, and the file's comes in under a name of its own.
  const other = having({ lat: 10, lon: 10 });
  assert.deepEqual(other.cdu.system.plans.waypoints(1)[1], { ident: 'MYPT1', kind: 'pilot', position: { lat: 44, lon: -124 } });
  assert.deepEqual([other.cdu.system.pilotWaypoint('MYPT'), other.cdu.system.pilotWaypoint('MYPT1')], [{ lat: 10, lon: 10 }, { lat: 44, lon: -124 }]);
  assert.deepEqual([other.cdu.system.pilotWaypointsAvailable(), other.notes], [other.before - 1, ['A place of the pilot\'s own: MYPT1 (in the file: MYPT).']]);
});

test('a file as long as a flight plan file may be is read, and one character more is not', () => {
  const { cdu } = unitWith();
  const padded = (length: number): string => FMS + '\n'.repeat(length - FMS.length);
  assert.equal(padded(PLAN_FILE_LIMIT).length, PLAN_FILE_LIMIT);
  assert.equal(read(cdu, padded(PLAN_FILE_LIMIT)).waypoints, 11);
  assert.deepEqual(cdu.importFile(padded(PLAN_FILE_LIMIT + 1), 'stored'), { ok: false, reason: `The file was not read: it is ${PLAN_FILE_LIMIT + 1} characters long, and a flight plan file has ${PLAN_FILE_LIMIT} at most.` });
});

// --------------------------------------------------------------- going out

test('a plan is written under a name that any keypad can type, with the cycle of the unit\'s data', () => {
  const { cdu } = unitWith(NAV, [[6, [KDAL, ...ROUTE_TO_KHPN, KHPN].map(planWaypoint)]]);
  const fms = written(cdu, 6, 'fms', 35000);
  assert.equal(fms.name, 'KDALKHPN.fms');
  assert.deepEqual(fms.text.split('\n').slice(0, 7), ['I', '1100 Version', 'CYCLE 2613', 'ADEP KDAL', 'ADES KHPN', 'NUMENR 7', '1 KDAL ADEP 0.000000 32.847167 -96.851833']);
  assert.deepEqual(fms.notes, []);
  // The cruising altitude is for MSFS, which has a place for it. X-Plane's file has none.
  assert.doesNotMatch(fms.text, /35000/);
  for (const format of ['pln-2024', 'pln-2020'] as const) {
    const pln = written(cdu, 6, format, 35000);
    assert.equal(pln.name, 'KDALKHPN.pln');
    assert.match(pln.text, /<CruisingAlt>35000<\/CruisingAlt>/);
    assert.match(written(cdu, 6, format).text, /<CruisingAlt>0<\/CruisingAlt>/);
    assert.match(written(cdu, 6, format, 0).text, /<CruisingAlt>0<\/CruisingAlt>/);
  }
  // Data that does not say which cycle it is: the year and month of the unit's date, as other programs write it.
  const undated = unitWith(fixtureNav(), [[6, [KDAL, KHPN].map(planWaypoint)]]);
  assert.equal(written(undated.cdu, 6, 'fms').text.split('\n')[2], 'CYCLE 2612');
  // A plan that is not there, and one that is a single waypoint.
  assert.deepEqual(cdu.exportFile(7, 'fms'), { ok: false, reason: 'The flight plan has no waypoints.' });
  assert.deepEqual(cdu.exportFile('active', 'pln-2024'), { ok: false, reason: 'The flight plan has no waypoints.' });
  cdu.system.plans.replace(8, [planWaypoint(KDAL)]);
  assert.deepEqual(cdu.exportFile(8, 'fms'), { ok: false, reason: 'The flight plan has one waypoint: a file needs a place to begin at and a place to end at.' });
  // A name of waypoints that are not letters and digits alone cannot come about, but a file gets a name whatever happens.
  cdu.system.plans.replace(9, [{ ident: 'A', kind: 'fix', position: { lat: 1, lon: 1 } }, { ident: 'B', kind: 'fix', position: { lat: 2, lon: 2 } }]);
  assert.equal(written(cdu, 9, 'pln-2020').name, 'AB.pln');
});

test('what the page is told of the unit: every plan in a line, the next free number, and whether it is switched on', () => {
  const { cdu } = unitWith(NAV, [[6, [KDAL, ...ROUTE_TO_KHPN, KHPN].map(planWaypoint)], [2, [planWaypoint(KSNA)]]]);
  const expected: PlansPanelState = {
    active: null,
    stored: [{ number: 2, origin: 'KSNA', destination: '', waypoints: 1 }, { number: 6, origin: 'KDAL', destination: 'KHPN', waypoints: 7 }],
    nextFree: 1,
    powered: true,
  };
  assert.deepEqual(cdu.plansPanel(), expected);
  assert.ok(cdu.system.plans.select(6, true));
  read(cdu, FMS);
  assert.deepEqual(cdu.plansPanel(), {
    active: { origin: 'KHPN', destination: 'KDAL', waypoints: 7 },
    stored: [{ number: 1, origin: 'RW16L', destination: 'KTST', waypoints: 11 }, ...expected.stored],
    nextFree: 3,
    powered: true,
  });
  // An active plan of a single waypoint is a plan, and is listed as one.
  assert.ok(cdu.system.plans.replace('active', [planWaypoint(KSNA)]));
  assert.deepEqual(cdu.plansPanel().active, { origin: 'KSNA', destination: '', waypoints: 1 });
});

test('a whole plan is put in the place of another, or nothing is', () => {
  const plans = new FlightPlans();
  assert.ok(plans.replace(3, [KDAL, KHPN].map(planWaypoint)));
  let changes = 0;
  plans.onStoredChange(() => changes++);
  const two = [KSNA, KDAL].map(planWaypoint);
  for (const noPlan of [0, 57, 1.5, -1]) assert.equal(plans.replace(noPlan as PlanId, two), false, String(noPlan));
  assert.equal(plans.replace(3, []), false, 'a plan of nothing is no plan: that is erasing, and is asked for by its own name');
  assert.equal(plans.replace(3, Array.from({ length: 51 }, () => planWaypoint(KDAL))), false);
  assert.deepEqual([changes, line(plans.waypoints(3)), plans.storedPlans().size], [0, 'KDAL KHPN', 1]);
  assert.ok(plans.replace(3, two));
  assert.ok(plans.replace('active', Array.from({ length: 100 }, () => planWaypoint(KDAL))));
  assert.deepEqual([changes, line(plans.waypoints(3)), plans.waypoints('active').length], [1, 'KSNA KDAL', 100]);
});

test('the region that a file for MSFS wants of a waypoint is kept with the stored plans, and what is no region is not', () => {
  const plans = new FlightPlans();
  assert.ok(plans.replace(3, [MEETS, KSEA].map(planWaypoint)));
  const document = plansDocument(plans);
  assert.deepEqual(document.plans[0]?.waypoints.map((waypoint) => waypoint.icaoRegion), ['K2', undefined]);
  const back = readPlansDocument(JSON.parse(JSON.stringify(document)));
  assert.deepEqual(back.problems, []);
  assert.deepEqual(back.plans.get(3), plans.waypoints(3));
  assert.equal(back.plans.get(3)?.[0]?.icaoRegion, 'K2');
  // A region that cannot be one is left out, and the waypoint is kept: the plan leads where it led.
  for (const wrong of ['k2', 'K', 'K22', 'K-', '', 2, null, ['K2']]) {
    const raw = JSON.parse(JSON.stringify(document)) as { plans: { waypoints: Record<string, unknown>[] }[] };
    (raw.plans[0]?.waypoints[0] as Record<string, unknown>)['icaoRegion'] = wrong;
    const read = readPlansDocument(raw);
    assert.deepEqual(read.problems, [], JSON.stringify(wrong));
    const { icaoRegion: _region, ...without } = planWaypoint(MEETS);
    assert.deepEqual(read.plans.get(3)?.[0], without, JSON.stringify(wrong));
  }
});

// ------------------------------------------------- there and back again

type Choice = [airport: string, ident: string, transition: string | null, runway: string | null];
interface Spec {
  base: PlanWaypoint[];
  choices: Partial<Record<PlanProcedure, Choice>>;
}

/** A plan as the unit's own pages make it. A procedure that the plan does not take (an approach to another runway than the arrival's) is left out, and said. */
function make(spec: Spec): { waypoints: PlanWaypoint[]; procedures: PlanProcedures; skipped: PlanProcedure[] } {
  const plans = new FlightPlans();
  assert.ok(plans.replace(1, spec.base));
  const skipped: PlanProcedure[] = [];
  for (const kind of ['sid', 'star', 'approach'] as const) {
    const choice = spec.choices[kind];
    if (choice === undefined) continue;
    const [airport, ident, transition, runway] = choice;
    const option = procedureOptions(NAV, airport, kind).find((known) => known.ident === ident && known.transition === transition && known.runway === runway);
    assert.ok(option);
    const own = procedureWaypoints(NAV, airport, option);
    assert.ok(own !== null);
    const whole = planProcedure(NAV, airport, option, own);
    if (plans.setProcedure(1, kind, whole.record, whole.waypoints) !== 'done') skipped.push(kind);
  }
  return { waypoints: plans.waypoints(1).map(planWaypoint), procedures: plans.procedures(1), skipped };
}

/** The same waypoints, less a plain one that stands beside a procedure's waypoint of the same name at the same place: a plan that is read in has that waypoint once. */
function seamless(waypoints: readonly PlanWaypoint[]): PlanWaypoint[] {
  const kept = [...waypoints];
  for (let index = 0; index + 1 < kept.length; ) {
    const [here, next] = [kept[index] as PlanWaypoint, kept[index + 1] as PlanWaypoint];
    const seam = (here.procedure === undefined) !== (next.procedure === undefined) && here.ident === next.ident && distanceNm(here.position, next.position) <= 1;
    if (seam) kept.splice(here.procedure === undefined ? index : index + 1, 1);
    else index++;
  }
  return kept;
}

/** Two plans are the same: every waypoint in every particular, but that a place given by position may be a third of a metre off, which is what a file's digits hold. */
function samePlan(actual: readonly PlanWaypoint[], expected: readonly PlanWaypoint[], what: string): void {
  assert.equal(line(actual), line(expected), what);
  actual.forEach((waypoint, index) => {
    const was = expected[index] as PlanWaypoint;
    const { position, ...rest } = waypoint;
    const { position: wasAt, ...wasRest } = was;
    assert.deepEqual(rest, wasRest, `${what}: ${was.ident}`);
    assert.ok(distanceNm(position, wasAt) < 0.0005, `${what}: ${was.ident} is ${distanceNm(position, wasAt)} NM off`);
  });
}

test('a plan that is written and read back is the same plan, in every format, whatever it is made of', () => {
  let seed = 31415;
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
  const optionsAt = (airport: string, kind: PlanProcedure): Choice[] => procedureOptions(NAV, airport, kind).map((option): Choice => [airport, option.ident, option.transition, option.runway]);

  // What a plan can have between its ends: places of the data of every kind, a runway and a marker by themselves,
  // places of the pilot's own, and fixes of an earlier cycle that the data no longer has, with and without a region.
  const own: PlanWaypoint[] = [
    { ident: 'MINE', kind: 'pilot', position: { lat: 40.123456789, lon: -120.987654321 } },
    { ident: 'CABIN', kind: 'pilot', position: { lat: 44.5, lon: -121.25 } },
    { ident: 'GONE1', kind: 'fix', position: { lat: 41.3333333333, lon: -119.6666666667 }, icaoRegion: 'K7' },
    { ident: 'GONE2', kind: 'ndb', position: { lat: 39.1, lon: -118.2 } },
  ];
  const ofData: WaypointRecord[] = [
    ...['OED', 'COPPO', 'PYE', 'BSR', 'ZONAL', 'RZS', 'HQM', 'TOU'].map(named),
    ...ROUTE_TO_KHPN.slice(0, 3),
    TRM_USA,
    TWICE_NEAR,
    MEETS,
    TSTND,
    KSNA,
    KTST.continuation?.[0] as WaypointRecord,
    KSNA.continuation?.[0] as WaypointRecord,
  ];
  const pool: PlanWaypoint[] = [...ofData.map(planWaypoint), ...own];
  const departures: Array<{ airport: WaypointRecord | null; sids: Choice[] }> = [
    { airport: KSEA, sids: optionsAt('KSEA', 'sid') },
    { airport: KTST, sids: optionsAt('KTST', 'sid') },
    { airport: KDAL, sids: [] },
    { airport: null, sids: [] },
  ];
  const destinations: Array<{ airport: WaypointRecord | null; stars: Choice[]; approaches: Choice[] }> = [
    { airport: KTST, stars: optionsAt('KTST', 'star'), approaches: optionsAt('KTST', 'approach') },
    { airport: KLAX, stars: optionsAt('KLAX', 'star'), approaches: [] },
    { airport: KEWK, stars: [], approaches: optionsAt('KEWK', 'approach') },
    { airport: KHPN, stars: [], approaches: [] },
    { airport: null, stars: [], approaches: [] },
  ];

  const seen = { plans: 0, files: 0, sid: 0, star: 0, approach: 0, seams: 0, pilot: 0, gone: 0, noWord: 0, manyWays: 0, openEnds: 0, notes: new Set<string>() };
  for (let round = 0; round < 400; round++) {
    const departure = pick(departures);
    const destination = pick(destinations);
    const between = Array.from({ length: Math.floor(random() * 6) }, () => pick(pool));
    const choices: Spec['choices'] = {};
    if (departure.sids.length > 0 && random() < 0.7) choices.sid = pick(departure.sids);
    if (destination.stars.length > 0 && random() < 0.7) choices.star = pick(destination.stars);
    if (destination.approaches.length > 0 && random() < 0.7) choices.approach = pick(destination.approaches);
    // As a pilot does who types the route as it was cleared: the waypoint where the departure ends, and the one where the arrival begins.
    const ends = (kind: 'sid' | 'star'): PlanWaypoint[] => {
      const choice = choices[kind];
      const airport = kind === 'sid' ? departure.airport : destination.airport;
      if (choice === undefined || airport === null) return [];
      return make({ base: [planWaypoint(airport)], choices: { [kind]: choice } }).waypoints.filter((waypoint) => waypoint.procedure === kind && waypoint.kind !== 'runway');
    };
    const [leavesAt, joinsAt] = [ends('sid').at(-1), ends('star')[0]];
    if (leavesAt !== undefined && random() < 0.3) between.unshift(planWaypoint({ ...leavesAt, procedure: undefined }));
    if (joinsAt !== undefined && random() < 0.3) between.push(planWaypoint({ ...joinsAt, procedure: undefined }));
    const base = [...(departure.airport === null ? [] : [planWaypoint(departure.airport)]), ...between, ...(destination.airport === null ? [] : [planWaypoint(destination.airport)])];
    if (base.length < 2) continue;
    // The unit's own pages do not let an approach be chosen to another runway than the arrival's.
    const original = make({ base, choices });
    for (const kind of original.skipped) delete choices[kind];
    seen.plans++;
    if (departure.airport === null || destination.airport === null) seen.openEnds++;

    for (const format of WRITTEN_FORMATS) {
      const source = unitWith();
      // The places of the pilot's own are the pilot's in the unit that writes the file. The unit that reads it has never heard of them.
      assert.ok(source.cdu.system.plans.replace(1, original.waypoints, original.procedures));
      const file = written(source.cdu, 1, format, 31000);
      assert.ok(file.text.length < PLAN_FILE_LIMIT);

      // What the format cannot carry, and what therefore comes back otherwise.
      const expectedChoices = { ...choices };
      const approach = choices.approach;
      if (approach !== undefined && format !== 'fms' && approach[1] === 'T09') {
        // MSFS has no word for a TACAN approach.
        delete expectedChoices.approach;
        seen.noWord++;
      }
      // MSFS 2020 names no transition. Which way in an approach has, shows in the waypoints its file lists.
      if (approach !== undefined && format === 'pln-2020' && approach[2] !== null && optionsAt(approach[0], 'approach').filter((option) => option[1] === approach[1]).length > 1) seen.manyWays++;
      const expected = make({ base, choices: expectedChoices });
      assert.deepEqual(expected.skipped, []);

      const target = unitWith();
      const outcome = read(target.cdu, file.text);
      const what = `round ${round}, ${format}: ${line(original.waypoints)}`;
      const got = target.cdu.system.plans.waypoints(outcome.plan);
      const wanted = seamless(expected.waypoints);
      // A fix that the data no longer has keeps its region in a file for MSFS. X-Plane's file has no place for one.
      samePlan(got, format === 'fms' ? wanted.map((waypoint) => (waypoint.ident.startsWith('GONE') ? (({ icaoRegion: _region, ...rest }) => rest)(waypoint) : waypoint)) : wanted, what);
      assert.deepEqual(target.cdu.system.plans.procedures(outcome.plan), expected.procedures, what);
      // The names are taken out of what was said, so that every kind of sentence is there once.
      for (const note of [...file.notes, ...outcome.notes]) seen.notes.add(note.replace(/\b(?!MSFS\b)[A-Z0-9][A-Z0-9-]+\b( [A-Z]\b)?|runway \d\d[LCR]?/g, '#'));
      seen.files++;
    }
    for (const kind of ['sid', 'star', 'approach'] as const) if (choices[kind] !== undefined) seen[kind]++;
    if (seamless(original.waypoints).length < original.waypoints.length) seen.seams++;
    if (between.some((waypoint) => waypoint.kind === 'pilot')) seen.pilot++;
    if (between.some((waypoint) => waypoint.ident.startsWith('GONE'))) seen.gone++;
  }
  // The test has to have done its work: every kind of plan, often.
  assert.ok(seen.plans > 350 && seen.files === seen.plans * 3, JSON.stringify(seen));
  assert.ok(seen.sid > 100 && seen.star > 80 && seen.approach > 80 && seen.openEnds > 100, JSON.stringify(seen));
  assert.ok(seen.seams > 30 && seen.pilot > 60 && seen.gone > 60 && seen.noWord > 2 && seen.manyWays > 10, JSON.stringify(seen));
  // Every kind of thing that is said about a plan on the way out or on the way in was said, and nothing else was.
  assert.deepEqual([...seen.notes].sort(), [
    'MSFS expects a flight plan to begin and to end at an airport. This one begins at # and ends at #, and MSFS may not load it.',
    'MSFS expects a flight plan to begin and to end at an airport. This one begins at #, and MSFS may not load it.',
    'MSFS expects a flight plan to begin and to end at an airport. This one ends at #, and MSFS may not load it.',
    'MSFS has no name for the approach #: it is left out of the file.',
    'Not in the unit\'s navigation data, and kept as the file gives it: #.',
    'Not in the unit\'s navigation data, and kept as the file gives them: #, #.',
    'The approach # to # by way of # was put in from the unit\'s navigation data.',
    'The approach # to # was put in from the unit\'s navigation data.',
    'The approach # was put in from the unit\'s navigation data.',
    'The arrival # by way of # was put in from the unit\'s navigation data.',
    'The arrival # to # by way of # was put in from the unit\'s navigation data.',
    'The departure # from # by way of # was put in from the unit\'s navigation data.',
    'The departure # from # was put in from the unit\'s navigation data.',
    'The departure # was put in from the unit\'s navigation data.',
  ]);
});

test('the largest plan the unit has makes a file that the page can send back', () => {
  const { cdu } = unitWith();
  // A hundred waypoints of the pilot's own, which take the most room in a file.
  const waypoints = Array.from({ length: 100 }, (_, index): PlanWaypoint => ({ ident: `P${String(index).padStart(5, '0')}`, kind: 'pilot', position: { lat: -89.123456 + index * 0.5, lon: -179.123456 + index } }));
  assert.ok(cdu.system.plans.replace('active', waypoints));
  for (const format of WRITTEN_FORMATS) {
    const file = written(cdu, 'active', format, CRUISE_MAX_FT);
    assert.ok(file.text.length < PLAN_FILE_LIMIT, `${format}: ${file.text.length} characters`);
    // As the page sends it: one message, which the unit's server takes only up to its limit.
    const message = JSON.stringify({ type: 'plans', action: 'import', id: 1, name: file.name, text: file.text, target: 'active' });
    assert.ok(Buffer.byteLength(message, 'utf8') < MAX_DISPLAY_MESSAGE_BYTES - 512, `${format}: ${Buffer.byteLength(message, 'utf8')} bytes`);
    assert.ok(parseDisplayMessage(message) !== null);
    assert.equal(read(cdu, file.text, 'active').waypoints, 100);
  }
  // The limit the page looks at is the one the server holds to, and a file of the most characters fits a message when it is plain text.
  assert.equal(MAX_DISPLAY_MESSAGE_BYTES, MAX_CLIENT_MESSAGE_BYTES);
  assert.ok(Buffer.byteLength(JSON.stringify({ type: 'plans', action: 'import', id: 1e9, name: 'x'.repeat(120), text: 'x'.repeat(PLAN_FILE_LIMIT), target: 'stored' })) < MAX_CLIENT_MESSAGE_BYTES);
});

// ------------------------------------------------- what a display may ask

test('what a display asks about flight plan files is taken only if it is exactly what such a request is', () => {
  const ask = (more: Record<string, unknown>): unknown => parseDisplayMessage(JSON.stringify({ type: 'plans', ...more }));
  assert.deepEqual(ask({ action: 'watch' }), { type: 'plans', action: 'watch' });
  assert.deepEqual(ask({ action: 'unwatch', extra: 1 }), { type: 'plans', action: 'unwatch' });
  assert.deepEqual(ask({ action: 'import', id: 7, name: 'KSEAKTST.fms', text: FMS, target: 'active', extra: true }), { type: 'plans', action: 'import', id: 7, name: 'KSEAKTST.fms', text: FMS, target: 'active' });
  assert.deepEqual(ask({ action: 'export', id: 0, plan: 56, format: 'pln-2024', cruiseFt: 35000 }), { type: 'plans', action: 'export', id: 0, plan: 56, format: 'pln-2024', cruiseFt: 35000 });
  assert.deepEqual(ask({ action: 'export', id: 3, plan: 'active', format: 'fms' }), { type: 'plans', action: 'export', id: 3, plan: 'active', format: 'fms', cruiseFt: null });
  // A file's name is shown and nothing else: one that is not plainly a name is replaced, and the file is read all the same.
  for (const name of [undefined, 7, '', 'a\nb', 'x'.repeat(121), 'caf\u00e9.fms']) {
    assert.deepEqual(ask({ action: 'import', id: 1, name, text: '', target: 'stored' }), { type: 'plans', action: 'import', id: 1, name: 'a file', text: '', target: 'stored' });
  }

  const good = { action: 'import', id: 1, name: 'x.fms', text: 'I', target: 'stored' };
  const wrongImports: Array<Record<string, unknown>> = [
    { ...good, id: undefined },
    { ...good, id: '1' },
    { ...good, id: -1 },
    { ...good, id: 1.5 },
    { ...good, id: 1e9 + 1 },
    { ...good, text: undefined },
    { ...good, text: 7 },
    { ...good, text: 'x'.repeat(PLAN_FILE_LIMIT + 1) },
    { ...good, target: 'everywhere' },
    { ...good, target: undefined },
    { ...good, action: 'destroy' },
    { ...good, action: undefined },
  ];
  for (const wrong of wrongImports) assert.equal(ask(wrong), null, JSON.stringify(wrong).slice(0, 80));
  assert.ok(ask({ ...good, text: 'x'.repeat(PLAN_FILE_LIMIT), id: 1e9 }) !== null, 'the longest file and the highest number are still a request');

  const out = { action: 'export', id: 1, plan: 1, format: 'fms', cruiseFt: null };
  const wrongExports: Array<Record<string, unknown>> = [
    { ...out, plan: 0 },
    { ...out, plan: 57 },
    { ...out, plan: 1.5 },
    { ...out, plan: '1' },
    { ...out, plan: 'stored' },
    { ...out, plan: undefined },
    { ...out, format: 'pdf' },
    { ...out, format: 'fms-3' },
    { ...out, format: undefined },
    { ...out, cruiseFt: -1 },
    { ...out, cruiseFt: CRUISE_MAX_FT + 1 },
    { ...out, cruiseFt: 350.5 },
    { ...out, cruiseFt: '35000' },
  ];
  for (const wrong of wrongExports) assert.equal(ask(wrong), null, JSON.stringify(wrong));
  assert.ok(ask({ ...out, cruiseFt: CRUISE_MAX_FT, plan: 1 }) !== null);
  assert.deepEqual(ask({ ...out, cruiseFt: 0 }), { type: 'plans', ...out, cruiseFt: 0 }, 'nought is what a page sends for a field with 0 in it');
  assert.equal(CRUISE_MAX_FT, 60_000);
  for (const notOne of [null, 7, 'import', [], [good]]) assert.equal(checkPlansRequest(notOne), null);

  // And what the unit says to a display, as the display reads it.
  const state: PlansPanelState = { active: null, stored: [], nextFree: 1, powered: true };
  assert.deepEqual(parseUnitMessage(JSON.stringify({ type: 'plans', state })), { type: 'plans', state });
  const result = { kind: 'export', id: 4, ok: true, name: 'A.fms', text: 'I', notes: [] };
  assert.deepEqual(parseUnitMessage(JSON.stringify({ type: 'plans', result })), { type: 'plans', result });
  for (const wrong of [{ type: 'plans' }, { type: 'plans', state: { stored: 'none' } }, { type: 'plans', result: { id: '4', ok: true } }, { type: 'plans', result: { id: 4 } }, { type: 'plans', state: null, result: null }]) {
    assert.equal(parseUnitMessage(JSON.stringify(wrong)), null, JSON.stringify(wrong));
  }
});

/** A display that says what it is told to, and keeps what it is sent. */
class FakeDisplay implements DisplayChannel {
  isOpen = true;
  bufferedAmount = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  private messageListener: (text: string) => void = () => {};

  send(text: string): void {
    this.sent.push(JSON.parse(text) as Record<string, unknown>);
  }

  close(): void {
    this.isOpen = false;
  }

  onMessage(listener: (text: string) => void): void {
    this.messageListener = listener;
  }

  onClose(): void {}

  say(message: unknown): void {
    this.messageListener(typeof message === 'string' ? message : JSON.stringify(message));
  }

  /** What it was sent about flight plan files since this was last asked: the lists of plans, and the answers. */
  plans(): { states: PlansPanelState[]; results: Array<Record<string, unknown>> } {
    const about = this.sent.splice(0).filter((message) => message['type'] === 'plans');
    return {
      states: about.flatMap((message) => (message['state'] === undefined ? [] : [message['state'] as PlansPanelState])),
      results: about.flatMap((message) => (message['result'] === undefined ? [] : [message['result'] as Record<string, unknown>])),
    };
  }
}

function hostWith(log: string[] = []): { host: UnitHost; advance(ms: number): void; attach(): FakeDisplay } {
  let t = Date.UTC(2026, 11, 26, 18, 0, 0);
  const host = new UnitHost({ now: () => t, selfTestMs: 1000, nav: NAV, log: (message) => log.push(message) });
  const advance = (ms: number): void => {
    for (let passed = 0; passed < ms; passed += 50) {
      t += 50;
      host.step();
    }
  };
  advance(1000);
  return {
    host,
    advance,
    attach: () => {
      const display = new FakeDisplay();
      host.attach(display);
      display.say({ type: 'hello', protocol: PROTOCOL_VERSION });
      display.sent.length = 0;
      return display;
    },
  };
}

test('a display that asks is told which plans the unit has: at once, again when that changes, and not otherwise', () => {
  const { host, advance, attach } = hostWith();
  const page = attach();
  const other = attach();
  page.say({ type: 'plans', action: 'watch' });
  assert.deepEqual(page.plans().states, [{ active: null, stored: [], nextFree: 1, powered: true }], 'told at once');
  advance(3000);
  assert.deepEqual(page.plans().states, [], 'nothing changed, so nothing is said again');
  assert.deepEqual(other.plans().states, [], 'and a display that did not ask is told nothing');

  // A plan made with the unit's own keys.
  host.cdu.system.plans.replace(4, [KDAL, KHPN].map(planWaypoint));
  host.cdu.press('MSG');
  advance(50);
  assert.deepEqual(page.plans().states, [{ active: null, stored: [{ number: 4, origin: 'KDAL', destination: 'KHPN', waypoints: 2 }], nextFree: 1, powered: true }]);
  // Keys that change no plan say nothing.
  for (const key of ['MSG', 'A', 'B', 'BACK'] as KeyId[]) host.cdu.press(key);
  advance(1000);
  assert.deepEqual(page.plans().states, []);

  // A page that connects again asks again and is told again, though nothing has changed.
  page.say({ type: 'plans', action: 'watch' });
  assert.equal(page.plans().states.length, 1);
  page.say({ type: 'plans', action: 'unwatch' });
  host.cdu.system.plans.erase(4);
  host.cdu.press('MSG');
  advance(1000);
  assert.deepEqual(page.plans().states, [], 'no longer watching');
});

test('a display hands the unit a file and is told what came of it, and every watching display sees the new plan', () => {
  const log: string[] = [];
  const { attach } = hostWith(log);
  const page = attach();
  const watcher = attach();
  const bystander = attach();
  page.say({ type: 'plans', action: 'watch' });
  watcher.say({ type: 'plans', action: 'watch' });
  page.plans();
  watcher.plans();
  log.length = 0;

  page.say({ type: 'plans', action: 'import', id: 41, name: 'KSEAKTST.fms', text: FMS, target: 'stored' });
  const told = page.plans();
  assert.equal(told.results.length, 1);
  assert.deepEqual({ ...told.results[0], notes: (told.results[0]?.['notes'] as string[]).length }, { kind: 'import', id: 41, ok: true, plan: 1, origin: 'RW16L', destination: 'KTST', waypoints: 11, fileKind: 'X-Plane .fms file, version 1100', notes: 4 });
  const listed = [{ number: 1, origin: 'RW16L', destination: 'KTST', waypoints: 11 }];
  assert.deepEqual(told.states.map((state) => state.stored), [listed], 'the asking display is told of the new plan in the same breath');
  assert.deepEqual(watcher.plans(), { states: [{ active: null, stored: listed, nextFree: 2, powered: true }], results: [] }, 'the answer is for the display that asked; the list is for all that watch');
  assert.deepEqual(bystander.plans(), { states: [], results: [] });
  assert.deepEqual(log, ['flight plan file "KSEAKTST.fms" (X-Plane .fms file, version 1100) read into flight plan 1: RW16L to KTST, 11 waypoints']);

  // A file that is none: the answer says why, and it is logged.
  page.say({ type: 'plans', action: 'import', id: 42, name: 'notes.txt', text: 'not a plan', target: 'active' });
  assert.deepEqual(page.plans(), { states: [], results: [{ kind: 'import', id: 42, ok: false, reason: 'The file was not read: it is neither a flight plan of X-Plane (.fms) nor one of MSFS (.pln).' }] });
  assert.equal(log.at(-1), 'flight plan file "notes.txt" not read: The file was not read: it is neither a flight plan of X-Plane (.fms) nor one of MSFS (.pln).');
  assert.deepEqual(watcher.plans(), { states: [], results: [] });
});

test('a display asks for a plan as a file and gets its name and what is in it', () => {
  const log: string[] = [];
  const { host, attach } = hostWith(log);
  host.cdu.system.plans.replace(6, [KDAL, ...ROUTE_TO_KHPN, KHPN].map(planWaypoint));
  const page = attach();
  log.length = 0;
  page.say({ type: 'plans', action: 'export', id: 5, plan: 6, format: 'pln-2024', cruiseFt: 24000 });
  const [result] = page.plans().results;
  assert.deepEqual({ ...result, text: '' }, { kind: 'export', id: 5, ok: true, name: 'KDALKHPN.pln', text: '', notes: [] });
  // What it was sent is the file: read as one, it is the plan.
  const back = readPlanFile(String(result?.['text']));
  assert.ok('plan' in back);
  assert.deepEqual([back.plan.departure, back.plan.destination, back.plan.cruiseFt, back.plan.waypoints.length], ['KDAL', 'KHPN', 24000, 7]);
  page.say({ type: 'plans', action: 'export', id: 6, plan: 'active', format: 'fms', cruiseFt: null });
  assert.deepEqual(page.plans().results, [{ kind: 'export', id: 6, ok: false, reason: 'The flight plan has no waypoints.' }]);
  assert.deepEqual(log, ['flight plan 6 written as KDALKHPN.pln (pln-2024)', 'the active flight plan not written as a file: The flight plan has no waypoints.']);
});

test('what is no request is not answered, and a connection that has not said hello is not served', () => {
  const { host, attach } = hostWith();
  const page = attach();
  const before = host.cdu.plansPanel();
  for (const wrong of [
    { type: 'plans' },
    { type: 'plans', action: 'import', id: 1, text: FMS, target: 'nowhere' },
    { type: 'plans', action: 'import', text: FMS, target: 'stored' },
    { type: 'plans', action: 'export', id: 1, plan: 99, format: 'fms' },
    { type: 'plans', action: 'erase', id: 1, plan: 1 },
    '{"type":"plans","action":"import"',
  ]) {
    page.say(wrong);
  }
  assert.deepEqual(page.plans(), { states: [], results: [] });
  assert.deepEqual(host.cdu.plansPanel(), before);

  const stranger = new FakeDisplay();
  host.attach(stranger);
  stranger.say({ type: 'plans', action: 'watch' });
  stranger.say({ type: 'plans', action: 'import', id: 1, name: 'x.fms', text: FMS, target: 'stored' });
  assert.deepEqual(stranger.sent, []);
  assert.deepEqual(host.cdu.plansPanel(), before, 'nothing was read in');
});

test('a display that reads slowly is told of the plans once it has caught up, and gets the newest list only', () => {
  const { host, advance, attach } = hostWith();
  const page = attach();
  page.say({ type: 'plans', action: 'watch' });
  page.plans();
  page.bufferedAmount = 10_000_000;
  host.cdu.system.plans.replace(1, [KDAL, KHPN].map(planWaypoint));
  host.cdu.press('MSG');
  advance(200);
  host.cdu.system.plans.replace(2, [KHPN, KDAL].map(planWaypoint));
  host.cdu.press('MSG');
  advance(2000);
  assert.deepEqual(page.plans().states, []);
  page.bufferedAmount = 0;
  advance(600);
  assert.deepEqual(page.plans().states.map((state) => state.stored.map((plan) => plan.number)), [[1, 2]]);
});

test('a plan that changed without the unit saying so is told of within half a second, and the list is not worked out at every step', () => {
  const { host, advance, attach } = hostWith();
  const page = attach();
  page.say({ type: 'plans', action: 'watch' });
  assert.equal(page.plans().states.length, 1);
  // Nothing tells the host of this change, as nothing would of one made by a part of the unit that is still to be built.
  host.cdu.system.plans.replace(9, [KDAL, KHPN].map(planWaypoint));
  advance(450);
  assert.deepEqual(page.plans().states, []);
  advance(50);
  assert.deepEqual(page.plans().states.map((state) => state.stored.map((plan) => plan.number)), [[9]]);

  // Looking costs the whole list of plans, so it is done twice a second and not twenty times.
  let looked = 0;
  const panel = host.cdu.plansPanel.bind(host.cdu);
  host.cdu.plansPanel = () => {
    looked++;
    return panel();
  };
  advance(3000);
  assert.equal(looked, 6);
  assert.deepEqual(page.plans().states, []);
});

test('a display that is behind by no more than the unit allows is still told of the plans', () => {
  const { host, attach } = hostWith();
  const page = attach();
  // What the host lets a display fall behind by before it stops writing to it: 256 KiB.
  page.bufferedAmount = 256 * 1024;
  page.say({ type: 'plans', action: 'watch' });
  assert.equal(page.plans().states.length, 1);
  page.bufferedAmount = 256 * 1024 + 1;
  host.cdu.system.plans.replace(1, [KDAL, KHPN].map(planWaypoint));
  host.cdu.press('MSG');
  host.step();
  assert.deepEqual(page.plans().states, []);
});

// ---------------------------------------------- from the keys to a file

test('a plan with a departure, an airway, an arrival and an approach: made with the keys, kept on disk, written as a file and read back', async () => {
  const { cdu } = unitWith();
  const folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-plan-files-'));
  try {
    const file = path.join(folder, 'user', 'flight-plans.json');
    const store = new FlightPlanFile(file);
    await store.load();
    store.keep(cdu.system.plans);

    // A new stored plan from Seattle to the test field. Each name is typed, entered, and confirmed on the page that shows the place.
    press(cdu, 'R2', 'ENTER');
    for (const airport of ['KSEA', 'KTST']) {
      type(cdu, airport);
      press(cdu, 'ENTER', 'ENTER');
    }
    assert.equal(line(cdu.system.plans.waypoints(1)), 'KSEA KTST');
    // DEPART: the departure ELMAA5 by way of HQM from runway 16L, then SELECT.
    press(cdu, 'L4', 'ENTER', 'L4', 'ENTER', 'L3', 'ENTER', 'ENTER', 'ENTER');
    assert.equal(line(cdu.system.plans.waypoints(1)), 'RW16L:sid ELMAA:sid HQM:sid KTST');
    // On the row below HQM: airway J501 as far as RZS.
    cdu.press('L3');
    for (const char of '#J501+RZS') cdu.press(char === '#' ? 'HASH' : char === '+' ? 'PLUSMINUS' : (char as KeyId));
    press(cdu, 'ENTER', 'ENTER');
    assert.equal(line(cdu.system.plans.waypoints(1)), 'RW16L:sid ELMAA:sid HQM:sid OED COPPO NIECE PYE PESCA BSR ZONAL RZS KTST');
    // ARRIVE: by way of RZS, the arrival TESTY2. APPROACH: runway 27, RNAV, by way of LASTY.
    press(cdu, 'L5', 'ENTER', 'ENTER', 'ENTER', 'ENTER');
    press(cdu, 'L5', 'L5', 'ENTER', 'ENTER', 'ENTER', 'ENTER', 'ENTER');
    assert.equal(cdu.snapshot().pageId, 'FLIGHT_PLAN');
    const made = 'RW16L:sid ELMAA:sid HQM:sid OED COPPO NIECE PYE PESCA BSR ZONAL RZS RZS:star MEETS:star LASTY:star LASTY:approach FAF27:approach RW27:approach HOLD1:approach';
    const procedures: PlanProcedures = {
      sid: { airport: 'KSEA', ident: 'ELMAA5', name: 'ELMAA5', transition: 'HQM', runway: 'RW16L' },
      star: { airport: 'KTST', ident: 'TESTY2', name: 'TESTY2', transition: 'RZS', runway: null },
      approach: { airport: 'KTST', ident: 'R27', name: 'RNAV', transition: 'LASTY', runway: 'RW27' },
    };
    assert.equal(line(cdu.system.plans.waypoints(1)), made);
    assert.deepEqual(cdu.system.plans.procedures(1), procedures);

    // Kept: a unit that is started from the file on disk has the plan as it was made, with all it remembers.
    await store.flush();
    const kept = await new FlightPlanFile(file).load();
    assert.deepEqual(kept.problems, []);
    const next = poweredUnit({ nav: NAV, storedPlans: kept.plans, storedProcedures: kept.procedures }).cdu;
    assert.deepEqual(next.system.plans.waypoints(1), cdu.system.plans.waypoints(1));
    assert.deepEqual(next.system.plans.procedures(1), procedures);

    // Written by that unit in each of the three formats, and read back by it: the same plan. RZS, where the airway
    // ends and the arrival begins, is in a file once, and so it is once in the plan that comes back.
    const back = made.replace(' RZS RZS:star', ' RZS:star');
    const fms = written(next, 1, 'fms');
    assert.deepEqual(fms.text.split('\n').slice(0, 15), [
      'I',
      '1100 Version',
      'CYCLE 2613',
      'ADEP KSEA',
      'DEPRWY RW16L',
      'SID ELMAA5',
      'SIDTRANS HQM',
      'ADES KTST',
      'DESRWY RW27',
      'STAR TESTY2',
      'STARTRANS RZS',
      'APP R27',
      'APPTRANS LASTY',
      'NUMENR 10',
      '1 KSEA ADEP 0.000000 47.450000 -122.316667',
    ]);
    for (const format of WRITTEN_FORMATS) {
      const out = written(next, 1, format, 31000);
      assert.deepEqual([out.name, out.notes], [format === 'fms' ? 'KSEAKTST.fms' : 'KSEAKTST.pln', []], format);
      const came = read(next, out.text);
      assert.equal(line(next.system.plans.waypoints(came.plan)), back, format);
      assert.deepEqual(next.system.plans.procedures(came.plan), procedures, format);
      assert.deepEqual([came.origin, came.destination, came.waypoints], ['RW16L', 'KTST', 17], format);
    }
    assert.deepEqual([...next.system.plans.storedPlans().keys()].sort(), [1, 2, 3, 4]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

// ------------------------------------------------------- keys and files

test('ten thousand things done to a unit, keys and files in any order: nothing breaks, and nothing is drawn over anything', () => {
  let seed = 16180339;
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
  const unit = unitWith();
  const { cdu } = unit;
  const plans = cdu.system.plans;

  // Files of every kind: good ones, ones that are refused, and one that was cut off.
  const longer = ['I', '1100 Version', 'CYCLE 2613', 'NUMENR 60', ...Array.from({ length: 60 }, (_, index) => `28 +${(30 + index * 0.1).toFixed(3)}_-100.000 DRCT 0 ${30 + index * 0.1} -100`)].join('\n');
  const short = ['I', '1100 Version', 'CYCLE 2613', 'ADEP KSEA', 'ADES KTST', 'NUMENR 3', '1 KSEA ADEP 0 47.45 -122.316667', '3 HQM DRCT 0 46.95 -124.15', '1 KTST ADES 0 34.2 -119.2'].join('\n');
  const files = [FMS, PLN_2024, short, short, longer, FMS.replace('SIDTRANS HQM', 'SIDTRANS UBG'), PLN_2024.replace('<ICAOIdent>OED</ICAOIdent>', '<ICAOIdent>NOSUCH</ICAOIdent>'), FMS.slice(0, 300), 'nothing'];
  const lineKeys: KeyId[] = ['L1', 'L2', 'L3', 'L4', 'L5', 'R1', 'R2', 'R3', 'R4', 'R5'];

  const seen = { read: 0, refused: 0, activeRead: 0, underThePage: 0, written: 0, notWritten: 0, erased: 0, full: 0, steps: 0 };
  const pages = new Set<string>();
  /** What the unit shows is looked at after everything that is done to it. */
  const look = (): void => {
    seen.steps++;
    assert.equal(cdu.getScreen().rows.length, 10);
    assert.deepEqual(overdrawn(cdu), [], `step ${seen.steps}`);
    pages.add(cdu.snapshot().pageId ?? '');
  };
  const hit = (...keys: KeyId[]): void => {
    for (const key of keys) {
      cdu.press(key);
      look();
    }
  };
  const clear = (): void => {
    for (let i = 0; i < 26 && cdu.snapshot().buffer.length > 0; i++) hit('BACK');
  };
  const entry = (text: string, ...keys: KeyId[]): void => {
    clear();
    hit(...([...text] as KeyId[]), ...keys);
  };
  /** Show a plan's page: the active plan, or a stored one that has a waypoint. */
  const showPlan = (id: PlanId): boolean => {
    clear();
    hit('NAV', 'FPL');
    if (id === 'active') return cdu.snapshot().pageId === 'ACTIVE_FPL';
    if (plans.waypoints(id).length === 0) return false;
    for (let i = 0; i < 20 && cdu.snapshot().pageId !== 'FPL_LIST'; i++) hit('FPL');
    hit(...([...String(id)] as KeyId[]), 'R2');
    return cdu.snapshot().pageId === 'FLIGHT_PLAN';
  };
  const somePlan = (): PlanId => (random() < 0.4 ? 'active' : 1 + Math.floor(random() * 8));
  const readFile = (target: 'stored' | 'active'): void => {
    const before = cdu.snapshot().pageId;
    const outcome = cdu.importFile(pick(files), target);
    if (outcome.ok) {
      seen.read++;
      if (outcome.plan === 'active') seen.activeRead++;
      // A plan read in under a page that shows a plan, or that is choosing a procedure for one.
      if (['ACTIVE_FPL', 'FLIGHT_PLAN', 'DEPARTURE', 'ARRIVAL', 'APCH', 'PLAN_2', 'PLAN_3', 'FPL_LIST'].includes(before ?? '')) seen.underThePage++;
      assert.ok(outcome.waypoints > 0 && plans.waypoints(outcome.plan).length === outcome.waypoints);
    } else {
      seen.refused++;
      if (outcome.reason.startsWith('All 56')) seen.full++;
    }
    look();
  };

  const things: [number, () => void][] = [
    [10, () => hit(pick(lineKeys))],
    [8, () => hit('ENTER')],
    [2, () => hit('BACK')],
    [2, () => hit(pick<KeyId>(['PRV', 'NXT', 'PLUSMINUS']))],
    [1, () => hit('MSG', 'MSG', 'MSG')],
    [1, () => hit(pick<KeyId>(['NAV', 'VNAV', 'TUNE', 'HDG', 'DTO']))],
    [3, () => entry(pick(['KSEA', 'KTST', 'HQM', 'RZS', 'KDAL', 'MYPT', 'WPT001', 'OED', 'A', '1', '2']), 'ENTER', 'ENTER')],
    // A file, wherever the unit happens to be.
    [6, () => readFile(random() < 0.45 ? 'active' : 'stored')],
    // A file read into the plan whose page is showing, with the cursor somewhere in it.
    [5, () => {
      if (!showPlan('active')) return;
      hit(pick(lineKeys), pick(lineKeys));
      readFile('active');
      hit(pick<KeyId>(['ENTER', 'BACK', 'L1', 'L3', 'R5']), 'ENTER');
    }],
    // A departure, an arrival or an approach being chosen for a plan, and a file read into that plan meanwhile.
    [6, () => {
      const id = somePlan();
      if (!showPlan(id)) return;
      const which = pick(['DEPART', 'ARRIVE', 'APPROACH'] as const);
      const key: KeyId = which === 'DEPART' ? 'L4' : 'L5';
      for (let i = 0; i < 4 && cdu.snapshot().cursorFieldId !== which; i++) hit(key);
      if (cdu.snapshot().cursorFieldId !== which) return;
      hit('ENTER');
      for (let more = 1 + Math.floor(random() * 5); more > 0; more--) hit(random() < 0.55 ? 'ENTER' : pick<KeyId>([...lineKeys, 'NXT']));
      if (random() < 0.5) readFile(id === 'active' ? 'active' : 'stored');
      for (let more = 1 + Math.floor(random() * 4); more > 0; more--) hit(random() < 0.55 ? 'ENTER' : pick<KeyId>([...lineKeys, 'BACK']));
    }],
    // TRIP PLAN and FUEL PLAN on the active plan, which a file then takes the place of.
    [4, () => {
      clear();
      hit('PLAN', 'PLAN');
      if (random() < 0.5) hit('PLAN');
      entry(pick(['A', '1', '2', '3']));
      hit('R1', 'ENTER', 'ENTER');
      if (random() < 0.6) readFile('active');
      hit('ENTER', pick(lineKeys), 'ENTER');
    }],
    // A plan written as a file. Whatever the unit writes, it can read.
    [5, () => {
      const outcome = cdu.exportFile(somePlan(), pick(WRITTEN_FORMATS), random() < 0.5 ? 31000 : null);
      if (outcome.ok) {
        seen.written++;
        assert.ok('plan' in readPlanFile(outcome.text), outcome.text.slice(0, 200));
      } else seen.notWritten++;
      look();
    }],
    // A stored plan made the active one, so that there is one to write and to read over.
    [2, () => {
      if (!showPlan(1 + Math.floor(random() * 8))) return;
      for (let i = 0; i < 3 && cdu.snapshot().cursorFieldId !== 'SELECT'; i++) hit('R5');
      hit('ENTER');
    }],
    // Room for more files, once every number is taken and a file has been turned away for it.
    [1, () => {
      if (plans.nextFree() !== null || seen.full <= seen.erased) return;
      for (const number of [...plans.storedPlans().keys()].slice(0, 40)) plans.erase(number);
      hit('MSG', 'MSG', 'MSG');
      seen.erased++;
    }],
    [1, () => unit.advance(1000)],
  ];
  const weight = things.reduce((sum, [share]) => sum + share, 0);
  while (seen.steps < 10_000) {
    let at = random() * weight;
    const thing = things.find(([share]) => (at -= share) < 0) ?? things[0];
    thing?.[1]();
    // Every plan the unit holds is one it could have been given by hand.
    for (const [, waypoints] of plans.storedPlans()) assert.ok(waypoints.length >= 1 && waypoints.length <= 50);
    assert.ok(plans.waypoints('active').length <= 100);
  }
  // The test has to have done its work.
  const counts = JSON.stringify({ ...seen, pages: [...pages].join(' ') });
  assert.ok(seen.read > 150 && seen.refused > 100 && seen.activeRead > 60 && seen.underThePage > 100 && seen.written > 100 && seen.notWritten > 5 && seen.erased > 1 && seen.full > 1, counts);
  assert.ok(['FPL_LIST', 'FLIGHT_PLAN', 'ACTIVE_FPL', 'DEPARTURE', 'ARRIVAL', 'APCH', 'PLAN_2', 'PLAN_3', 'DATABASE_WPT', 'PILOT_WPT'].every((page) => pages.has(page)), counts);
});
