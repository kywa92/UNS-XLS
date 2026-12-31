/**
 * The flight plan file of MSFS, `.pln`: what the unit makes of one in either
 * of its two forms, and what it writes. The files here were written by hand
 * from the SDK's description of the format; none was made by MSFS, and none
 * was tried in it.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readPlace, readPln, writePlace, writePln } from '../src/core/fpl/formats/pln.ts';
import type { PlacedPlan, PortableKind, PortablePlan, PortableWaypoint } from '../src/core/fpl/portable.ts';
import { emptyPortablePlan, portableWaypoint } from '../src/core/fpl/portable.ts';

type Placed = PortableWaypoint & { position: { lat: number; lon: number } };

function wp(ident: string, kind: PortableKind, lat: number, lon: number, more: Partial<PortableWaypoint> = {}): Placed {
  return { ...portableWaypoint(ident, kind, { lat, lon }), ...more, position: { lat, lon } };
}

function planOf(source: string): PortablePlan {
  const read = readPln(source);
  if ('error' in read) throw new Error(`not read: ${read.error}`);
  return read.plan;
}

function errorOf(source: string): string {
  const read = readPln(source);
  assert.ok('error' in read, 'read, though it should not have been');
  return read.error;
}

/** A waypoint in one line: name, kind, what it is listed with, region, elevation, and where it is to four decimals. */
function brief(waypoint: PortableWaypoint): string {
  const place = waypoint.position === null ? 'nowhere' : `${waypoint.position.lat.toFixed(4)} ${waypoint.position.lon.toFixed(4)}`;
  return [waypoint.ident, waypoint.kind, waypoint.listedWith ?? '-', waypoint.icaoRegion ?? '-', waypoint.elevationFt ?? '-', waypoint.airway ?? '-', place].join(' ');
}

const close = (a: number, b: number): boolean => Math.abs(a - b) < 2e-6;

// ----------------------------------------------------------------- positions

test('a position is read as MSFS writes it, and as other programs write it', () => {
  const kvny = { position: { lat: 34 + 12 / 60 + 36.57 / 3600, lon: -(118 + 29 / 60 + 24.03 / 3600) }, altitudeFt: 775.5 };
  const same = [
    'N34° 12\' 36.57",W118° 29\' 24.03",+000775.50',
    'N34° 12\' 36.57", W118° 29\' 24.03",+000775.50', // a space after the first comma, as the newer description has it
    ' n34°12\'36.57" , w118°29\'24.03" , 775.5 ',
    'N34* 12\' 36.57",W118* 29\' 24.03",+000775.50', // a star for the degree sign, as some programs write for others
    'N34\uFFFD 12\' 36.57",W118\uFFFD 29\' 24.03",+000775.50', // a degree sign that was written in another way than the file says
    'N34\u00c2\u00b0 12\' 36.57",W118\u00c2\u00b0 29\' 24.03",+000775.50',
    'N34 12\' 36.57",W118 29\' 24.03",+000775.50',
  ];
  for (const text of same) {
    const read = readPlace(text);
    assert.ok(read !== null && close(read.position.lat, kvny.position.lat) && close(read.position.lon, kvny.position.lon) && read.altitudeFt === 775.5, text);
  }
  // Seconds are written with as many decimals as they need, and the altitude may be missing or below the sea.
  assert.deepEqual(readPlace('N34° 13\' 16.8",W118° 28\' 46",+001000.00'), { position: { lat: 34 + 13 / 60 + 16.8 / 3600, lon: -(118 + 28 / 60 + 46 / 3600) }, altitudeFt: 1000 });
  assert.deepEqual(readPlace('S0° 0\' 0",E0° 0\' 0"'), { position: { lat: -0, lon: 0 }, altitudeFt: null });
  assert.equal(readPlace('S33° 56\' 46.00",E151° 10\' 38.00",-000210.00')?.altitudeFt, -210);
  assert.deepEqual(readPlace('N90° 0\' 0.00",W180° 0\' 0.00",+000000.00')?.position, { lat: 90, lon: -180 });
});

test('what is no position is none', () => {
  const wrong = [
    '',
    'somewhere',
    '34.21, -118.49',
    'N91° 0\' 0.00",W118° 29\' 24.03",+000000.00',
    'N90° 0\' 0.01",W118° 29\' 24.03",+000000.00',
    'N34° 60\' 0.00",W118° 29\' 24.03",+000000.00',
    'N34° 12\' 60.00",W118° 29\' 24.03",+000000.00',
    'N34° 12\' 36.57",W181° 0\' 0.00",+000000.00',
    'N34° 12\' 36.57",W180° 0\' 0.01",+000000.00',
    'X34° 12\' 36.57",W118° 29\' 24.03",+000000.00',
    'N34° 12\' 36.57",N118° 29\' 24.03",+000000.00',
    'N34° 12\' 36.57"',
    'N34° 12\' 36.57",W118° 29\' 24.03",high',
    'N34° 12\' 36.57",W118° 29\' 24.03",+000775.50 and more',
    'N3412\' 36.57",W118° 29\' 24.03",+000775.50',
  ];
  for (const text of wrong) assert.equal(readPlace(text), null, text);
});

test('a position is written as MSFS writes it, to a hundredth of a second, and read back as the same place', () => {
  assert.equal(writePlace({ lat: 34 + 12 / 60 + 36.57 / 3600, lon: -(118 + 29 / 60 + 24.03 / 3600) }, 775.5), 'N34° 12\' 36.57",W118° 29\' 24.03",+000775.50');
  assert.equal(writePlace({ lat: -33.946111, lon: 151.177222 }, -6.4), 'S33° 56\' 46.00",E151° 10\' 38.00",-000006.40');
  assert.equal(writePlace({ lat: 0, lon: 0 }, 0), 'N0° 0\' 0.00",E0° 0\' 0.00",+000000.00');
  assert.equal(writePlace({ lat: -0, lon: -0 }, -0), 'N0° 0\' 0.00",E0° 0\' 0.00",+000000.00');
  // Sixty seconds are a minute and sixty minutes a degree: nothing is ever written as 60.
  assert.equal(writePlace({ lat: 47 + 59 / 60 + 59.999 / 3600, lon: -(122 + 59 / 60 + 59.996 / 3600) }, 0), 'N48° 0\' 0.00",W123° 0\' 0.00",+000000.00');
  // And what is just short of the next hundredth stays where it is.
  assert.equal(writePlace({ lat: 47 + 59 / 60 + 59.994 / 3600, lon: -(122 + 59 / 60 + 59.994 / 3600) }, 0), 'N47° 59\' 59.99",W122° 59\' 59.99",+000000.00');
  assert.equal(writePlace({ lat: 89.9999999, lon: 179.9999999 }, 12345.678), 'N90° 0\' 0.00",E180° 0\' 0.00",+012345.68');

  let seed = 2024;
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  for (let round = 0; round < 3000; round++) {
    const position = { lat: random() * 180 - 90, lon: random() * 360 - 180 };
    const text = writePlace(position, Math.round(random() * 20000 - 1000));
    const back = readPlace(text);
    // A hundredth of a second of arc is a third of a metre.
    assert.ok(back !== null && Math.abs(back.position.lat - position.lat) < 1.5e-6 && Math.abs(back.position.lon - position.lon) < 1.5e-6, `${JSON.stringify(position)} as ${text}`);
    assert.doesNotMatch(text, /60\.00"|60'/);
  }
});

// ------------------------------------------------------------------- reading

const head2020 = (inner: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\r\n<SimBase.Document Type="AceXML" version="1,0">\r\n<Descr>AceXML Document</Descr>\r\n<FlightPlan.FlightPlan>\r\n${inner}\r\n</FlightPlan.FlightPlan>\r\n</SimBase.Document>\r\n`;

const point = (id: string, type: string, place: string, more: string = '', icao: string = `<ICAO><ICAOIdent>${id}</ICAOIdent></ICAO>`): string =>
  `<ATCWaypoint id="${id}"><ATCWaypointType>${type}</ATCWaypointType><WorldPosition>${place}</WorldPosition>${more}${icao}</ATCWaypoint>`;

/** As MSFS 2020 saves a plan with a departure, an airway, an arrival and an approach. */
const OF_2020 = head2020(
  [
    '<Title>KSEA to KTST</Title><FPType>IFR</FPType><RouteType>HighAlt</RouteType><CruisingAlt>35000.000</CruisingAlt>',
    '<DepartureID>KSEA</DepartureID><DepartureLLA>N47° 27\' 0.00",W122° 19\' 0.00",+000433.00</DepartureLLA>',
    '<DestinationID>KTST</DestinationID><DestinationLLA>N34° 12\' 0.00",W119° 12\' 0.00",+000120.00</DestinationLLA>',
    '<Descr>KSEA, KTST</Descr><DeparturePosition>16L</DeparturePosition><DepartureName>Seattle-Tacoma Intl</DepartureName><DestinationName>Test Field</DestinationName>',
    '<AppVersion><AppVersionMajor>11</AppVersionMajor><AppVersionBuild>282174</AppVersionBuild></AppVersion>',
    point('KSEA', 'Airport', 'N47° 27\' 0.00",W122° 19\' 0.00",+000433.00'),
    point('ELMAA', 'Intersection', 'N47° 8\' 0.00",W123° 10\' 0.00",+006000.00', '<DepartureFP>ELMAA5</DepartureFP><RunwayNumberFP>16</RunwayNumberFP><RunwayDesignatorFP>LEFT</RunwayDesignatorFP>', '<ICAO><ICAORegion>K1</ICAORegion><ICAOIdent>ELMAA</ICAOIdent><ICAOAirport>KSEA</ICAOAirport></ICAO>'),
    point('HQM', 'VOR', 'N46° 57\' 0.00",W124° 9\' 0.00",+012000.00', '<DepartureFP>ELMAA5</DepartureFP><RunwayNumberFP>16</RunwayNumberFP><RunwayDesignatorFP>LEFT</RunwayDesignatorFP>', '<ICAO><ICAORegion>K1</ICAORegion><ICAOIdent>HQM</ICAOIdent></ICAO>'),
    point('OED', 'VOR', 'N42° 29\' 0.00",W122° 55\' 0.00",+035000.00', '<ATCAirway>J501</ATCAirway>', '<ICAO><ICAORegion>K1</ICAORegion><ICAOIdent>OED</ICAOIdent></ICAO>'),
    point('CUST0', 'User', 'N38° 0\' 0.00",W121° 0\' 0.00",+035000.00', '', ''),
    point('RZS', 'VOR', 'N34° 31\' 0.00",W119° 46\' 0.00",+010000.00', '<ArrivalFP>TESTY2</ArrivalFP><RunwayNumberFP>9</RunwayNumberFP><RunwayDesignatorFP>NONE</RunwayDesignatorFP>', '<ICAO><ICAORegion>K2</ICAORegion><ICAOIdent>RZS</ICAOIdent></ICAO>'),
    point('MEETS', 'Intersection', 'N34° 24\' 0.00",W119° 30\' 0.00",+006000.00', '<ArrivalFP>TESTY2</ArrivalFP><RunwayNumberFP>9</RunwayNumberFP><RunwayDesignatorFP>NONE</RunwayDesignatorFP>', '<ICAO><ICAORegion>K2</ICAORegion><ICAOIdent>MEETS</ICAOIdent></ICAO>'),
    point('KTST', 'Airport', 'N34° 12\' 0.00",W119° 12\' 0.00",+000120.00', '<ApproachTypeFP>RNAV</ApproachTypeFP><RunwayNumberFP>9</RunwayNumberFP><RunwayDesignatorFP>NONE</RunwayDesignatorFP><SuffixFP>Y</SuffixFP>'),
  ].join('\r\n'),
);

test('a file of MSFS 2020 is read: every waypoint with its place, and the procedures from what the waypoints carry', () => {
  const read = readPln(OF_2020);
  assert.ok('plan' in read);
  const { waypoints, ...rest } = read.plan;
  assert.deepEqual(read.notes, []);
  assert.deepEqual(rest, {
    departure: 'KSEA',
    destination: 'KTST',
    // This form names no transition anywhere.
    sid: { name: 'ELMAA5', transition: null, runway: 'RW16L' },
    star: { name: 'TESTY2', transition: null, runway: 'RW09' },
    approach: { ident: null, type: 'RNAV', suffix: 'Y', runway: 'RW09', transition: null },
    departureRunway: null,
    destinationRunway: null,
    cruiseFt: 35000,
  });
  assert.deepEqual(waypoints.map(brief), [
    'KSEA airport - - 433 - 47.4500 -122.3167',
    'ELMAA fix sid K1 - - 47.1333 -123.1667',
    'HQM vor sid K1 - - 46.9500 -124.1500',
    'OED vor - K1 - J501 42.4833 -122.9167',
    'CUST0 user - - - - 38.0000 -121.0000',
    'RZS vor star K2 - - 34.5167 -119.7667',
    'MEETS fix star K2 - - 34.4000 -119.5000',
    'KTST airport - - 120 - 34.2000 -119.2000',
  ]);
});

/** As the flight bag of MSFS 2024 saves the same plan: the airports by name, the procedures in elements of their own, and no place for what is in its data. */
const OF_2024 = [
  '<SimBase.Document>',
  '    <FlightPlan.FlightPlan>',
  '        <Title>KSEA - KTST</Title>',
  '        <Descr>Flight from KSEA to KTST</Descr>',
  '        <FPType>IFR</FPType>',
  '        <CruisingAlt>28000</CruisingAlt>',
  '        <AppVersion><AppVersionMajor>12</AppVersionMajor></AppVersion>',
  '        <DepartureID>KSEA</DepartureID>',
  '        <DestinationID>KTST</DestinationID>',
  '        <DepartureDetails><RunwayNumberFP>16</RunwayNumberFP><RunwayDesignatorFP>LEFT</RunwayDesignatorFP><DepartureFP>ELMAA5</DepartureFP><TransitionFP>HQM</TransitionFP></DepartureDetails>',
  '        <ATCWaypoint><ATCWaypointType>VOR</ATCWaypointType><ICAO><ICAORegion>K1</ICAORegion><ICAOIdent>OED</ICAOIdent></ICAO></ATCWaypoint>',
  '        <ATCWaypoint><ATCWaypointType>Intersection</ATCWaypointType><ATCAirway>J501</ATCAirway><ICAO><ICAORegion>K2</ICAORegion><ICAOIdent>ZONAL</ICAOIdent><ICAOAirport>KTST</ICAOAirport></ICAO></ATCWaypoint>',
  '        <ATCWaypoint id="MY POINT"><ATCWaypointType>User</ATCWaypointType><WorldPosition>N35° 0\' 0.00", W120° 0\' 0.00",+006000.00</WorldPosition><ICAO><ICAOIdent>MYPT1</ICAOIdent></ICAO></ATCWaypoint>',
  '        <ArrivalDetails><RunwayNumberFP>27</RunwayNumberFP><ArrivalFP>TESTY2</ArrivalFP><TransitionFP>RZS</TransitionFP></ArrivalDetails>',
  '        <ApproachDetails><ApproachTypeFP>RNAV</ApproachTypeFP><RunwayNumberFP>27</RunwayNumberFP><TransitionFP>LASTY</TransitionFP></ApproachDetails>',
  '    </FlightPlan.FlightPlan>',
  '</SimBase.Document>',
].join('\n');

test('a file of the flight bag of MSFS 2024 is read: the airports from their names, the procedures from their own elements', () => {
  const read = readPln(OF_2024);
  assert.ok('plan' in read);
  const { waypoints, ...rest } = read.plan;
  assert.deepEqual(rest, {
    departure: 'KSEA',
    destination: 'KTST',
    sid: { name: 'ELMAA5', transition: 'HQM', runway: 'RW16L' },
    star: { name: 'TESTY2', transition: 'RZS', runway: 'RW27' },
    approach: { ident: null, type: 'RNAV', suffix: null, runway: 'RW27', transition: 'LASTY' },
    departureRunway: null,
    destinationRunway: null,
    cruiseFt: 28000,
  });
  // The two airports are put at the ends. What the simulator has in its own data comes with no place.
  assert.deepEqual(waypoints.map(brief), ['KSEA airport - - - - nowhere', 'OED vor - K1 - - nowhere', 'ZONAL fix - K2 - J501 nowhere', 'MYPT1 user - - - - 35.0000 -120.0000', 'KTST airport - - - - nowhere']);
});

test('the airports of a file of the flight bag are not put in twice, and a plan can lead back to where it began', () => {
  const body = (inner: string): string => `<SimBase.Document><FlightPlan.FlightPlan><AppVersion><AppVersionMajor>12</AppVersionMajor></AppVersion>${inner}</FlightPlan.FlightPlan></SimBase.Document>`;
  const airport = (ident: string): string => `<ATCWaypoint><ATCWaypointType>Airport</ATCWaypointType><ICAO><ICAOIdent>${ident}</ICAOIdent></ICAO></ATCWaypoint>`;
  const fix = '<ATCWaypoint><ATCWaypointType>Intersection</ATCWaypointType><ICAO><ICAOIdent>ELMAA</ICAOIdent></ICAO></ATCWaypoint>';
  const names = (inner: string): string => planOf(body(inner)).waypoints.map((waypoint) => waypoint.ident).join(' ');

  assert.equal(names(`<DepartureID>KSEA</DepartureID><DestinationID>KTST</DestinationID>${fix}`), 'KSEA ELMAA KTST');
  // A program that lists them all the same, with something between them and with nothing.
  assert.equal(names(`<DepartureID>KSEA</DepartureID><DestinationID>KTST</DestinationID>${airport('KSEA')}${fix}${airport('KTST')}`), 'KSEA ELMAA KTST');
  assert.equal(names(`<DepartureID>KSEA</DepartureID><DestinationID>KTST</DestinationID>${airport('KSEA')}${airport('KTST')}`), 'KSEA KTST');
  // Out and back, with a waypoint between and with none.
  assert.equal(names(`<DepartureID>KSEA</DepartureID><DestinationID>KSEA</DestinationID>${fix}`), 'KSEA ELMAA KSEA');
  assert.equal(names('<DepartureID>KSEA</DepartureID><DestinationID>KSEA</DestinationID>'), 'KSEA KSEA');
  // With no airport named, the plan begins and ends at its waypoints, as the description says.
  const open = planOf(body(`${fix}${fix}`));
  assert.deepEqual([open.departure, open.destination, open.waypoints.length], [null, null, 2]);
  const half = planOf(body(`<DestinationID>KTST</DestinationID>${fix}`));
  assert.deepEqual([half.departure, half.destination, half.waypoints.map((waypoint) => waypoint.ident).join(' ')], [null, 'KTST', 'ELMAA KTST']);
  // Where a file of this form does say where its airports are, that is taken.
  const placed = planOf(body('<DepartureID>KSEA</DepartureID><DepartureLLA>N47° 27\' 0.00",W122° 19\' 0.00",+000433.00</DepartureLLA><DestinationID>KTST</DestinationID>'));
  assert.deepEqual(placed.waypoints.map(brief), ['KSEA airport - - 433 - 47.4500 -122.3167', 'KTST airport - - - - nowhere']);
});

test('in the older form the plan begins and ends at what is listed, whatever the file names as its airports', () => {
  // The older form wants a DepartureID even where the plan begins at no airport.
  const plan = planOf(head2020(`<DepartureID>RW16L</DepartureID><DestinationID>HQM</DestinationID>${point('RW16L', 'User', 'N47° 27\' 14.40",W122° 18\' 49.20",+000000.00', '', '')}${point('HQM', 'VOR', 'N46° 57\' 0.00",W124° 9\' 0.00",+000000.00')}`));
  assert.deepEqual([plan.departure, plan.destination, plan.waypoints.map((waypoint) => waypoint.kind)], [null, null, ['user', 'vor']]);
});

test('a runway, an approach and a transition are read from the words MSFS has for them', () => {
  const details = (inner: string): PortablePlan => planOf(`<SimBase.Document><FlightPlan.FlightPlan><DepartureID>KSEA</DepartureID><DestinationID>KTST</DestinationID>${inner}</FlightPlan.FlightPlan></SimBase.Document>`);
  const runway = (number: string, word: string | null): string | null =>
    details(`<DepartureDetails><RunwayNumberFP>${number}</RunwayNumberFP>${word === null ? '' : `<RunwayDesignatorFP>${word}</RunwayDesignatorFP>`}<DepartureFP>X1</DepartureFP></DepartureDetails>`).sid?.runway ?? null;
  assert.deepEqual(
    [runway('16', 'LEFT'), runway('16', 'RIGHT'), runway('16', 'CENTER'), runway('16', 'NONE'), runway('16', null), runway('2', 'left'), runway('02', 'L'), runway('36', 'WATER'), runway('1', 'A')],
    ['RW16L', 'RW16R', 'RW16C', 'RW16', 'RW16', 'RW02L', 'RW02L', 'RW36W', 'RW01A'],
  );
  // What is no runway the unit can spell is none: a number that no runway has, a point of the compass, a word it does not know.
  assert.deepEqual([runway('0', 'LEFT'), runway('37', null), runway('NORTH', null), runway('16', 'MIDDLE'), runway('', 'LEFT')], [null, null, null, null, null]);

  // A runway with no procedure is kept apart.
  const lone = details('<DepartureDetails><RunwayNumberFP>16</RunwayNumberFP><RunwayDesignatorFP>LEFT</RunwayDesignatorFP></DepartureDetails><ArrivalDetails><RunwayNumberFP>27</RunwayNumberFP></ArrivalDetails>');
  assert.deepEqual([lone.sid, lone.star, lone.departureRunway, lone.destinationRunway], [null, null, 'RW16L', 'RW27']);

  const approach = (inner: string): PortablePlan['approach'] => details(`<ApproachDetails>${inner}</ApproachDetails>`).approach;
  assert.deepEqual(approach('<ApproachTypeFP>vor</ApproachTypeFP><SuffixFP>a</SuffixFP>'), { ident: null, type: 'VOR', suffix: 'A', runway: null, transition: null });
  assert.deepEqual(approach('<ApproachTypeFP>LOCALIZER_BACK_COURSE</ApproachTypeFP><RunwayNumberFP>9</RunwayNumberFP><SuffixFP>AB</SuffixFP><TransitionFP>ONE-2</TransitionFP>'), { ident: null, type: 'LOCALIZER_BACK_COURSE', suffix: null, runway: 'RW09', transition: 'ONE-2' });
  // A pattern flown by eye is no approach procedure, and neither is a name with nothing in it.
  assert.equal(approach('<ApproachVisualPattern><ApproachVisualPatternType>Final</ApproachVisualPatternType></ApproachVisualPattern>'), null);
  assert.equal(approach('<ApproachTypeFP> </ApproachTypeFP>'), null);
  const empty = readPln('<SimBase.Document><FlightPlan.FlightPlan><DepartureID>KSEA</DepartureID><ApproachDetails><ApproachTypeFP> </ApproachTypeFP></ApproachDetails></FlightPlan.FlightPlan></SimBase.Document>');
  assert.deepEqual('notes' in empty ? empty.notes : null, [], 'and nothing is said of it');
  // A name that is none is no name.
  assert.equal(details('<DepartureDetails><DepartureFP>not a name</DepartureFP></DepartureDetails>').sid, null);
});

test('a cruising altitude is one that an aircraft can fly at, and nought is none', () => {
  const cruise = (text: string): number | null => planOf(`<SimBase.Document><FlightPlan.FlightPlan><CruisingAlt>${text}</CruisingAlt><AppVersion><AppVersionMajor>12</AppVersionMajor></AppVersion><DepartureID>KSEA</DepartureID></FlightPlan.FlightPlan></SimBase.Document>`).cruiseFt;
  assert.deepEqual(['35000', '35000.400', '1', '99999', '0', '0.000', '-5000', '100000', 'high', ''].map(cruise), [35000, 35000, 1, 99999, null, null, null, null, null, null]);
});

test('the runway of a procedure may stand on the airport at that end of the plan, where its waypoints carry none', () => {
  const runway = '<RunwayNumberFP>16</RunwayNumberFP><RunwayDesignatorFP>LEFT</RunwayDesignatorFP>';
  const landing = '<RunwayNumberFP>27</RunwayNumberFP>';
  const plan = planOf(
    head2020(
      [
        point('KSEA', 'Airport', 'N47° 27\' 0.00",W122° 19\' 0.00",+000433.00', runway),
        point('ELMAA', 'Intersection', 'N47° 8\' 0.00",W123° 10\' 0.00",+000000.00', '<DepartureFP>ELMAA5</DepartureFP>'),
        point('OED', 'VOR', 'N42° 29\' 0.00",W122° 55\' 0.00",+000000.00'),
        point('RZS', 'VOR', 'N34° 31\' 0.00",W119° 46\' 0.00",+000000.00', '<ArrivalFP>TESTY2</ArrivalFP>'),
        point('LASTY', 'Intersection', 'N34° 18\' 0.00",W119° 21\' 0.00",+000000.00', '<ApproachTypeFP>RNAV</ApproachTypeFP>'),
        point('KTST', 'Airport', 'N34° 12\' 0.00",W119° 12\' 0.00",+000120.00', landing),
      ].join(''),
    ),
  );
  assert.deepEqual([plan.sid?.runway, plan.star?.runway, plan.approach?.runway], ['RW16L', 'RW27', 'RW27']);
  assert.deepEqual(plan.waypoints.map((waypoint) => waypoint.listedWith), [null, 'sid', null, 'star', 'approach', null]);
});

test('an approach of a kind the unit has never heard of is passed over, and it says so', () => {
  const read = readPln('<SimBase.Document><FlightPlan.FlightPlan><DepartureID>KSEA</DepartureID><DestinationID>KTST</DestinationID><ApproachDetails><ApproachTypeFP>Hyperspace</ApproachTypeFP></ApproachDetails></FlightPlan.FlightPlan></SimBase.Document>');
  assert.ok('plan' in read);
  assert.equal(read.plan.approach, null);
  assert.deepEqual(read.notes, ['The file names an approach of a kind the unit does not know (HYPERSPACE), and it is passed over.']);
});

test('a file is read for what it means: the case of its names, what it has too much of, and how a waypoint is named', () => {
  const plan = planOf(
    [
      '<?xml version="1.0"?>',
      '<!-- made by another program -->',
      '<simbase.document type="AceXML">',
      '<flightplan.flightplan>',
      '<SomethingNew><Deep>1</Deep></SomethingNew>',
      '<cruisingalt>abc</cruisingalt>',
      // Named in the element and nowhere else.
      '<atcwaypoint id="kdal"><atcwaypointtype>AIRPORT</atcwaypointtype><worldposition>N32° 50\' 49.80",W96° 51\' 6.60",+000487.00</worldposition></atcwaypoint>',
      // Named in both places: what the simulator's data calls it counts.
      '<ATCWaypoint id="Little Rock VOR"><ATCWaypointType>VOR</ATCWaypointType><WorldPosition>N34° 40\' 39.60",W92° 10\' 49.80",+000000.00</WorldPosition><ICAO><ICAOIdent> lit </ICAOIdent><ICAORegion>toolong</ICAORegion></ICAO></ATCWaypoint>',
      // A name with a space in it, and a kind that MSFS writes for what it has no kind for.
      '<ATCWaypoint id="my  place"><ATCWaypointType>ATC</ATCWaypointType><WorldPosition>N35° 0\' 0.00",W90° 0\' 0.00",+000000.00</WorldPosition><ATCAirway>not an airway</ATCAirway></ATCWaypoint>',
      '<ATCWaypoint id="X"><WorldPosition>N36° 0\' 0.00",W89° 0\' 0.00",+000000.00</WorldPosition></ATCWaypoint>',
      '</flightplan.flightplan>',
      '</simbase.document>',
    ].join('\n'),
  );
  assert.equal(plan.cruiseFt, null);
  assert.deepEqual(plan.waypoints.map(brief), ['KDAL airport - - 487 - 32.8472 -96.8518', 'LIT vor - - - - 34.6777 -92.1805', 'MY_PLACE user - - - - 35.0000 -90.0000', 'X user - - - - 36.0000 -89.0000']);
  assert.deepEqual([plan.departure, plan.destination], ['KDAL', null]);
});

test('a departure that has no waypoint of its own is said on the airport, and is read from there', () => {
  const tags = '<DepartureFP>BANGR1</DepartureFP><RunwayNumberFP>34</RunwayNumberFP><RunwayDesignatorFP>RIGHT</RunwayDesignatorFP>';
  const plan = planOf(head2020(`${point('KSEA', 'Airport', 'N47° 27\' 0.00",W122° 19\' 0.00",+000433.00', tags)}${point('KTST', 'Airport', 'N34° 12\' 0.00",W119° 12\' 0.00",+000120.00', '<ArrivalFP>ONEWY1</ArrivalFP>')}`));
  assert.deepEqual(plan.sid, { name: 'BANGR1', transition: null, runway: 'RW34R' });
  assert.deepEqual(plan.star, { name: 'ONEWY1', transition: null, runway: null });
  // An airport is never a waypoint of a procedure, whatever it carries.
  assert.deepEqual(plan.waypoints.map((waypoint) => waypoint.listedWith), [null, null]);
});

test('what is no flight plan of MSFS is refused, and the reason says why', () => {
  const flight = (inner: string): string => `<SimBase.Document><FlightPlan.FlightPlan>${inner}</FlightPlan.FlightPlan></SimBase.Document>`;
  const cases: Array<[string, string]> = [
    ['<SimBase.Document>', 'it cannot be read as a flight plan of MSFS (line 1: the file ends inside <SimBase.Document>)'],
    ['<html><body>404</body></html>', 'it is not a flight plan of MSFS: it has no FlightPlan.FlightPlan'],
    ['<SimBase.Document><Descr>AceXML Document</Descr></SimBase.Document>', 'it is not a flight plan of MSFS: it has no FlightPlan.FlightPlan'],
    ['<FlightPlan.FlightPlan></FlightPlan.FlightPlan>', 'it is not a flight plan of MSFS: it has no FlightPlan.FlightPlan'],
    [flight('<Title>nothing</Title>'), 'it lists no waypoints'],
    [flight('<ATCWaypoint><ATCWaypointType>VOR</ATCWaypointType></ATCWaypoint>'), 'waypoint 1 has no name the unit can read'],
    [flight(`<ATCWaypoint id="${'X'.repeat(33)}"><ATCWaypointType>VOR</ATCWaypointType></ATCWaypoint>`), 'waypoint 1 has no name the unit can read'],
    [flight(`${point('KSEA', 'Airport', 'N47° 27\' 0.00",W122° 19\' 0.00",+000433.00')}${point('HQM', 'VOR', 'somewhere in Washington')}`), 'waypoint 2, HQM, has a position that cannot be read'],
    [flight('<ATCWaypoint id="MINE"><ATCWaypointType>User</ATCWaypointType></ATCWaypoint>'), 'waypoint 1, MINE, is a place of the pilot\'s own and the file does not say where it is'],
    [flight('<ATCWaypoint id="ODD"><ATCWaypointType>Unheard</ATCWaypointType></ATCWaypoint>'), 'waypoint 1, ODD, is a place of the pilot\'s own and the file does not say where it is'],
  ];
  for (const [source, error] of cases) assert.equal(errorOf(source), error, source.slice(0, 80));
});

// ------------------------------------------------------------------- writing

/** One plan for both forms: everything a file can say. The older form has the waypoints of the departure and the arrival in its list. */
function everything(listed: boolean): PlacedPlan {
  return {
    ...emptyPortablePlan(),
    departure: 'KSEA',
    destination: 'KTST',
    cruiseFt: 35000,
    sid: { name: 'ELMAA5', transition: 'HQM', runway: 'RW16L' },
    star: { name: 'TESTY2', transition: 'RZS', runway: null },
    approach: { ident: 'R09-Y', type: 'RNAV', suffix: 'Y', runway: 'RW09', transition: null },
    waypoints: [
      wp('KSEA', 'airport', 47.45, -122.316667, { elevationFt: 433, icaoRegion: 'K1' }),
      ...(listed ? [wp('ELMAA', 'fix', 47.133333, -123.166667, { icaoRegion: 'K1', listedWith: 'sid' }), wp('HQM', 'vor', 46.95, -124.15, { icaoRegion: 'K1', listedWith: 'sid' })] : []),
      wp('OED', 'vor', 42.483333, -122.916667, { icaoRegion: 'K1' }),
      wp('TSTND', 'ndb', 34.25, -119.3),
      wp('MYPLACE', 'user', 34.4, -119.8),
      wp('MYPLACE', 'user', 34.45, -119.85),
      ...(listed ? [wp('RZS', 'vor', 34.516667, -119.766667, { icaoRegion: 'K2', listedWith: 'star' }), wp('MEETS', 'fix', 34.4, -119.5, { icaoRegion: 'K2', listedWith: 'star' })] : []),
      wp('KTST', 'airport', 34.2, -119.2, { elevationFt: 120, icaoRegion: 'K2' }),
    ],
  };
}

const WORDS = { departureName: 'SEATTLE-TACOMA INTL', destinationName: 'TEST & FIELD' };

test('a plan is written as the flight bag of MSFS 2024 loads it', () => {
  const lines = writePln(everything(false), '2024', WORDS).split('\r\n');
  assert.deepEqual(lines, [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<SimBase.Document>',
    '    <FlightPlan.FlightPlan>',
    '        <Title>KSEA to KTST</Title>',
    '        <Descr>Flight from KSEA to KTST</Descr>',
    '        <FPType>IFR</FPType>',
    '        <CruisingAlt>35000</CruisingAlt>',
    '        <AppVersion>',
    '            <AppVersionMajor>12</AppVersionMajor>',
    '        </AppVersion>',
    '        <DepartureID>KSEA</DepartureID>',
    '        <DestinationID>KTST</DestinationID>',
    '        <DepartureDetails>',
    '            <RunwayNumberFP>16</RunwayNumberFP>',
    '            <RunwayDesignatorFP>LEFT</RunwayDesignatorFP>',
    '            <DepartureFP>ELMAA5</DepartureFP>',
    '            <TransitionFP>HQM</TransitionFP>',
    '        </DepartureDetails>',
    // The two airports are named above and are not in the list. What is in the simulator's data has no name in its element.
    '        <ATCWaypoint>',
    '            <ATCWaypointType>VOR</ATCWaypointType>',
    '            <WorldPosition>N42° 29\' 0.00",W122° 55\' 0.00",+000000.00</WorldPosition>',
    '            <ICAO>',
    '                <ICAORegion>K1</ICAORegion>',
    '                <ICAOIdent>OED</ICAOIdent>',
    '            </ICAO>',
    '        </ATCWaypoint>',
    '        <ATCWaypoint>',
    '            <ATCWaypointType>NDB</ATCWaypointType>',
    '            <WorldPosition>N34° 15\' 0.00",W119° 18\' 0.00",+000000.00</WorldPosition>',
    '            <ICAO>',
    '                <ICAOIdent>TSTND</ICAOIdent>',
    '            </ICAO>',
    '        </ATCWaypoint>',
    // The pilot's own places are named in both, and no two places of a plan alike.
    '        <ATCWaypoint id="MYPLACE">',
    '            <ATCWaypointType>User</ATCWaypointType>',
    '            <WorldPosition>N34° 24\' 0.00",W119° 48\' 0.00",+000000.00</WorldPosition>',
    '            <ICAO>',
    '                <ICAOIdent>MYPLACE</ICAOIdent>',
    '            </ICAO>',
    '        </ATCWaypoint>',
    '        <ATCWaypoint id="MYPLACE2">',
    '            <ATCWaypointType>User</ATCWaypointType>',
    '            <WorldPosition>N34° 27\' 0.00",W119° 51\' 0.00",+000000.00</WorldPosition>',
    '            <ICAO>',
    '                <ICAOIdent>MYPLACE2</ICAOIdent>',
    '            </ICAO>',
    '        </ATCWaypoint>',
    '        <ArrivalDetails>',
    '            <ArrivalFP>TESTY2</ArrivalFP>',
    '            <TransitionFP>RZS</TransitionFP>',
    '        </ArrivalDetails>',
    '        <ApproachDetails>',
    '            <ApproachTypeFP>RNAV</ApproachTypeFP>',
    '            <RunwayNumberFP>9</RunwayNumberFP>',
    '            <SuffixFP>Y</SuffixFP>',
    '        </ApproachDetails>',
    '    </FlightPlan.FlightPlan>',
    '</SimBase.Document>',
    '',
  ]);
});

test('a plan is written as MSFS 2020 loads it', () => {
  const lines = writePln(everything(true), '2020', WORDS).split('\r\n');
  const waypoint = (id: string, type: string, place: string, tags: string[], icao: string[]): string[] => [
    `        <ATCWaypoint id="${id}">`,
    `            <ATCWaypointType>${type}</ATCWaypointType>`,
    `            <WorldPosition>${place}</WorldPosition>`,
    ...tags.map((tag) => `            ${tag}`),
    ...(icao.length === 0 ? [] : ['            <ICAO>', ...icao.map((line) => `                ${line}`), '            </ICAO>']),
    '        </ATCWaypoint>',
  ];
  const departs = ['<DepartureFP>ELMAA5</DepartureFP>', '<RunwayNumberFP>16</RunwayNumberFP>', '<RunwayDesignatorFP>LEFT</RunwayDesignatorFP>'];
  assert.deepEqual(lines, [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<SimBase.Document Type="AceXML" version="1,0">',
    '    <Descr>AceXML Document</Descr>',
    '    <FlightPlan.FlightPlan>',
    '        <Title>KSEA to KTST</Title>',
    '        <FPType>IFR</FPType>',
    '        <RouteType>HighAlt</RouteType>',
    '        <CruisingAlt>35000</CruisingAlt>',
    '        <DepartureID>KSEA</DepartureID>',
    '        <DepartureLLA>N47° 27\' 0.00",W122° 19\' 0.00",+000433.00</DepartureLLA>',
    '        <DestinationID>KTST</DestinationID>',
    '        <DestinationLLA>N34° 12\' 0.00",W119° 12\' 0.00",+000120.00</DestinationLLA>',
    '        <Descr>KSEA to KTST</Descr>',
    '        <DepartureName>SEATTLE-TACOMA INTL</DepartureName>',
    '        <DestinationName>TEST &amp; FIELD</DestinationName>',
    '        <AppVersion>',
    '            <AppVersionMajor>11</AppVersionMajor>',
    '            <AppVersionBuild>282174</AppVersionBuild>',
    '        </AppVersion>',
    ...waypoint('KSEA', 'Airport', 'N47° 27\' 0.00",W122° 19\' 0.00",+000433.00', [], ['<ICAOIdent>KSEA</ICAOIdent>']),
    // The waypoints of the departure are in the list, each with the departure's name and its runway.
    ...waypoint('ELMAA', 'Intersection', 'N47° 8\' 0.00",W123° 10\' 0.00",+000000.00', departs, ['<ICAORegion>K1</ICAORegion>', '<ICAOIdent>ELMAA</ICAOIdent>']),
    ...waypoint('HQM', 'VOR', 'N46° 57\' 0.00",W124° 9\' 0.00",+000000.00', departs, ['<ICAORegion>K1</ICAORegion>', '<ICAOIdent>HQM</ICAOIdent>']),
    ...waypoint('OED', 'VOR', 'N42° 29\' 0.00",W122° 55\' 0.00",+000000.00', [], ['<ICAORegion>K1</ICAORegion>', '<ICAOIdent>OED</ICAOIdent>']),
    ...waypoint('TSTND', 'NDB', 'N34° 15\' 0.00",W119° 18\' 0.00",+000000.00', [], ['<ICAOIdent>TSTND</ICAOIdent>']),
    // In this form a name is a label: two places may have one.
    ...waypoint('MYPLACE', 'User', 'N34° 24\' 0.00",W119° 48\' 0.00",+000000.00', [], []),
    ...waypoint('MYPLACE', 'User', 'N34° 27\' 0.00",W119° 51\' 0.00",+000000.00', [], []),
    // The arrival is for no one runway, so its waypoints carry none.
    ...waypoint('RZS', 'VOR', 'N34° 31\' 0.00",W119° 46\' 0.00",+000000.00', ['<ArrivalFP>TESTY2</ArrivalFP>'], ['<ICAORegion>K2</ICAORegion>', '<ICAOIdent>RZS</ICAOIdent>']),
    ...waypoint('MEETS', 'Intersection', 'N34° 24\' 0.00",W119° 30\' 0.00",+000000.00', ['<ArrivalFP>TESTY2</ArrivalFP>'], ['<ICAORegion>K2</ICAORegion>', '<ICAOIdent>MEETS</ICAOIdent>']),
    // The approach is said on the airport it leads to.
    ...waypoint('KTST', 'Airport', 'N34° 12\' 0.00",W119° 12\' 0.00",+000120.00', ['<SuffixFP>Y</SuffixFP>', '<ApproachTypeFP>RNAV</ApproachTypeFP>', '<RunwayNumberFP>9</RunwayNumberFP>', '<RunwayDesignatorFP>NONE</RunwayDesignatorFP>'], ['<ICAOIdent>KTST</ICAOIdent>']),
    '    </FlightPlan.FlightPlan>',
    '</SimBase.Document>',
    '',
  ]);
});

test('what a plan does not have is not written, and what the older form must have is written all the same', () => {
  const bare: PlacedPlan = { ...emptyPortablePlan(), waypoints: [wp('HQM', 'vor', 46.95, -124.15), wp('RZS', 'vor', 34.5, -119.75, { airway: 'J501' })] };
  const newer = writePln(bare, '2024', { departureName: null, destinationName: null });
  // No airport is named, so the plan begins and ends at its waypoints, and both are in the list.
  assert.doesNotMatch(newer, /DepartureID|DestinationID|Details/);
  assert.equal(newer.match(/<ATCWaypoint>/g)?.length, 2);
  assert.match(newer, /<CruisingAlt>0<\/CruisingAlt>/);
  assert.match(newer, /<ATCAirway>J501<\/ATCAirway>/);

  const older = writePln(bare, '2020', { departureName: null, destinationName: null });
  assert.match(older, /<DepartureID>HQM<\/DepartureID>/);
  assert.match(older, /<DestinationID>RZS<\/DestinationID>/);
  assert.match(older, /<DepartureName>HQM<\/DepartureName>/);
  assert.match(older, /<RouteType>LowAlt<\/RouteType>/);
  assert.doesNotMatch(older, /FP>/);

  // An approach that MSFS has no word for is not in the plan that is written, and so not in the file.
  const withApproach: PlacedPlan = { ...bare, approach: { ident: 'T09', type: null, suffix: null, runway: 'RW09', transition: null } };
  assert.doesNotMatch(writePln(withApproach, '2024', WORDS), /Approach/);
  assert.doesNotMatch(writePln(withApproach, '2020', WORDS), /Approach/);
});

test('the flight bag knows a place of the pilot\'s own by its name: two places get two names, and one place passed twice keeps its one', () => {
  const plan: PlacedPlan = {
    ...emptyPortablePlan(),
    waypoints: [wp('HOME', 'user', 40, -100), wp('A LONG NAME!', 'user', 41, -100), wp('HOME', 'user', 42, -100), wp('HOME', 'user', 40, -100), wp('HOME', 'user', 43, -100), wp('ALONGNAM', 'user', 44, -100), wp('--', 'user', 45, -100)],
  };
  const names = (form: '2024' | '2020'): string[] => planOf(writePln(plan, form, { departureName: null, destinationName: null })).waypoints.map((waypoint) => waypoint.ident);
  assert.deepEqual(names('2024'), ['HOME', 'ALONGNAM', 'HOME2', 'HOME', 'HOME3', 'ALONGNA2', 'WPT']);
  assert.deepEqual(names('2020'), ['HOME', 'A_LONG_NAME!', 'HOME', 'HOME', 'HOME', 'ALONGNAM', '--']);
});

test('what the two forms write of the things a plan may or may not have', () => {
  const twoAirports: PlacedPlan = { ...emptyPortablePlan(), departure: 'KSEA', destination: 'KTST', waypoints: [wp('KSEA', 'airport', 47.45, -122.316667), wp('KTST', 'airport', 34.2, -119.2)] };
  // The flight bag has the two airports by name: with nothing between them there is no waypoint to list.
  assert.doesNotMatch(writePln(twoAirports, '2024', WORDS), /ATCWaypoint/);
  // An airport of which no elevation is known is written at the level of the sea.
  const older = writePln(twoAirports, '2020', WORDS);
  assert.match(older, /<DepartureLLA>N47° 27' 0.00",W122° 19' 0.00",\+000000.00<\/DepartureLLA>/);
  assert.match(older, /<DestinationLLA>N34° 12' 0.00",W119° 12' 0.00",\+000000.00<\/DestinationLLA>/);
  assert.equal(older.match(/\+000000.00<\/WorldPosition>/g)?.length, 2);
  // Above 18,000 ft the airways are the high ones, and MSFS wants to be told which kind a plan is of.
  const route = (cruiseFt: number | null): string => /<RouteType>(\w+)</.exec(writePln({ ...twoAirports, cruiseFt }, '2020', WORDS))?.[1] ?? '';
  assert.deepEqual([route(null), route(0), route(17_999), route(18_000), route(45_000)], ['LowAlt', 'LowAlt', 'LowAlt', 'HighAlt', 'HighAlt']);

  // Two places of the data that share a name are two places with one name: only the pilot's own are told apart by a number.
  const twins: PlacedPlan = { ...emptyPortablePlan(), waypoints: [wp('TRM', 'vor', 33.6, -116.2), wp('TRM', 'vor', 38.8, -27.1), wp('TRM', 'user', 40, -100), wp('TRM', 'user', 41, -100)] };
  assert.deepEqual(planOf(writePln(twins, '2024', WORDS)).waypoints.map((waypoint) => waypoint.ident), ['TRM', 'TRM', 'TRM', 'TRM2']);

  // An arrival for one runway says the runway on each of its waypoints.
  const arrival: PlacedPlan = {
    ...twoAirports,
    star: { name: 'RNWAY3', transition: 'RZS', runway: 'RW27' },
    waypoints: [twoAirports.waypoints[0] as Placed, wp('RZS', 'vor', 34.516667, -119.766667, { listedWith: 'star' }), wp('MEETS', 'fix', 34.4, -119.5, { listedWith: 'star' }), twoAirports.waypoints[1] as Placed],
  };
  const text = writePln(arrival, '2020', WORDS);
  assert.equal(text.match(/<ArrivalFP>RNWAY3<\/ArrivalFP>\s+<RunwayNumberFP>27<\/RunwayNumberFP>\s+<RunwayDesignatorFP>NONE<\/RunwayDesignatorFP>/g)?.length, 2);
  assert.deepEqual(planOf(text).star, { name: 'RNWAY3', transition: null, runway: 'RW27' });
});

test('a departure and an arrival that have no waypoint in the list are said on the airports', () => {
  const plan: PlacedPlan = {
    ...emptyPortablePlan(),
    departure: 'KSEA',
    destination: 'KTST',
    sid: { name: 'BANGR1', transition: null, runway: 'RW34R' },
    star: { name: 'ONEWY1', transition: null, runway: 'RW27' },
    approach: { ident: 'R27', type: 'RNAV', suffix: null, runway: 'RW27', transition: 'LASTY' },
    waypoints: [wp('KSEA', 'airport', 47.45, -122.316667), wp('KTST', 'airport', 34.2, -119.2)],
  };
  const text = writePln(plan, '2020', WORDS);
  const of = (id: string): string => (text.split(`<ATCWaypoint id="${id}">`)[1] ?? '').split('</ATCWaypoint>')[0] ?? '';
  assert.match(of('KSEA'), /<DepartureFP>BANGR1<\/DepartureFP>\s+<RunwayNumberFP>34<\/RunwayNumberFP>\s+<RunwayDesignatorFP>RIGHT<\/RunwayDesignatorFP>/);
  assert.match(of('KTST'), /<ArrivalFP>ONEWY1<\/ArrivalFP>\s+<ApproachTypeFP>RNAV<\/ApproachTypeFP>\s+<RunwayNumberFP>27<\/RunwayNumberFP>\s+<RunwayDesignatorFP>NONE<\/RunwayDesignatorFP>/);
  // Read back, it is the same departure, arrival and approach. This form names no transition, so that of the approach is gone.
  const back = planOf(text);
  assert.deepEqual([back.sid, back.star, back.approach], [{ ...plan.sid, transition: null }, { ...plan.star, transition: null }, { ident: null, type: 'RNAV', suffix: null, runway: 'RW27', transition: null }]);
});

test('in the older form an approach is said on its waypoints where the list has any, and on the airport where it has none', () => {
  const plan: PlacedPlan = {
    ...emptyPortablePlan(),
    departure: 'KSEA',
    destination: 'KTST',
    approach: { ident: 'R27', type: 'RNAV', suffix: null, runway: 'RW27', transition: 'OTHER' },
    waypoints: [wp('KSEA', 'airport', 47.45, -122.316667), wp('OTHER', 'fix', 34.1, -119.4, { listedWith: 'approach' }), wp('FAF27', 'fix', 34.2, -119.05, { listedWith: 'approach' }), wp('KTST', 'airport', 34.2, -119.2)],
  };
  const text = writePln(plan, '2020', WORDS);
  const of = (id: string): string => (text.split(`<ATCWaypoint id="${id}">`)[1] ?? '').split('</ATCWaypoint>')[0] ?? '';
  const tags = /<ApproachTypeFP>RNAV<\/ApproachTypeFP>\s+<RunwayNumberFP>27<\/RunwayNumberFP>\s+<RunwayDesignatorFP>NONE<\/RunwayDesignatorFP>/;
  assert.match(of('OTHER'), tags);
  assert.match(of('FAF27'), tags);
  assert.doesNotMatch(of('KTST'), /FP>/);
  assert.doesNotMatch(of('KSEA'), /FP>/);
  // Read back: the approach, and the waypoints that say which way in it has. The newer form has an element for that and lists none of them.
  const back = planOf(text);
  assert.deepEqual(back.approach, { ident: null, type: 'RNAV', suffix: null, runway: 'RW27', transition: null });
  assert.deepEqual(back.waypoints.map((waypoint) => `${waypoint.ident} ${waypoint.listedWith ?? '-'}`), ['KSEA -', 'OTHER approach', 'FAF27 approach', 'KTST -']);
  const newer = writePln({ ...plan, waypoints: [plan.waypoints[0] as Placed, plan.waypoints[3] as Placed] }, '2024', WORDS);
  assert.match(newer, /<ApproachDetails>\s+<ApproachTypeFP>RNAV<\/ApproachTypeFP>\s+<RunwayNumberFP>27<\/RunwayNumberFP>\s+<TransitionFP>OTHER<\/TransitionFP>\s+<\/ApproachDetails>/);
});

test('what is written in either form is read back as the same plan', () => {
  const sameWaypoints = (read: readonly PortableWaypoint[], written: readonly Placed[], withRegions: boolean): void => {
    assert.equal(read.length, written.length);
    read.forEach((waypoint, index) => {
      const was = written[index] as Placed;
      assert.deepEqual([waypoint.kind, waypoint.listedWith, waypoint.airway], [was.kind, was.listedWith, was.airway], was.ident);
      if (waypoint.position !== null) assert.ok(close(waypoint.position.lat, was.position.lat) && close(waypoint.position.lon, was.position.lon), was.ident);
      if (withRegions && was.kind !== 'user' && was.kind !== 'airport') assert.equal(waypoint.icaoRegion, was.icaoRegion, was.ident);
    });
  };

  const newer = everything(false);
  const fromNewer = planOf(writePln(newer, '2024', WORDS));
  const { waypoints: newerRead, ...newerRest } = fromNewer;
  const { waypoints: _n, ...newerWas } = newer;
  // The newer form says everything of the procedures. The data's own name of the approach is X-Plane's way of naming it.
  assert.deepEqual(newerRest, { ...newerWas, approach: { ...newer.approach, ident: null } });
  // The two airports come back without a place: the file names them and nothing more.
  assert.deepEqual(newerRead.map((waypoint) => waypoint.ident), ['KSEA', 'OED', 'TSTND', 'MYPLACE', 'MYPLACE2', 'KTST']);
  assert.deepEqual([newerRead[0]?.position, newerRead.at(-1)?.position], [null, null]);
  sameWaypoints(newerRead.slice(1, -1), newer.waypoints.slice(1, -1), true);

  const older = everything(true);
  const fromOlder = planOf(writePln(older, '2020', WORDS));
  assert.deepEqual([fromOlder.departure, fromOlder.destination, fromOlder.cruiseFt], ['KSEA', 'KTST', 35000]);
  // The older form has no transitions, and its one runway at the destination is the approach's.
  assert.deepEqual([fromOlder.sid, fromOlder.star, fromOlder.approach], [{ name: 'ELMAA5', transition: null, runway: 'RW16L' }, { name: 'TESTY2', transition: null, runway: 'RW09' }, { ident: null, type: 'RNAV', suffix: 'Y', runway: 'RW09', transition: null }]);
  sameWaypoints(fromOlder.waypoints, older.waypoints, true);
  assert.deepEqual(fromOlder.waypoints.map((waypoint) => waypoint.ident), ['KSEA', 'ELMAA', 'HQM', 'OED', 'TSTND', 'MYPLACE', 'MYPLACE', 'RZS', 'MEETS', 'KTST']);
  assert.deepEqual(fromOlder.waypoints.map((waypoint) => waypoint.elevationFt), [433, null, null, null, null, null, null, null, null, 120]);
});

test('whatever it is given, it answers', () => {
  let seed = 2020;
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pieces = ['<', '>', '/', '"', "'", '°', ',', '&', ' ', '\n', 'N', '9', '<ATCWaypoint>', '</ATCWaypoint>', '<ICAO>', 'id="', '<WorldPosition>', '\u0000', '<RunwayNumberFP>99</RunwayNumberFP>'];
  for (const good of [OF_2020, OF_2024]) {
    let read = 0;
    for (let round = 0; round < 2500; round++) {
      let text = good;
      for (let change = 1 + Math.floor(random() * 3); change > 0; change--) {
        const at = Math.floor(random() * (text.length + 1));
        const piece = pieces[Math.floor(random() * pieces.length)] ?? '';
        text = random() < 0.5 ? text.slice(0, at) + piece + text.slice(at) : text.slice(0, at) + text.slice(at + 1 + Math.floor(random() * 8));
      }
      const result = readPln(text);
      if ('error' in result) {
        assert.equal(typeof result.error, 'string');
        continue;
      }
      read++;
      assert.ok(result.plan.waypoints.length > 0);
      for (const waypoint of result.plan.waypoints) {
        assert.match(waypoint.ident, /^[\x21-\x7e]{1,32}$/);
        const position = waypoint.position;
        assert.ok(position === null || (Math.abs(position.lat) <= 90 && Math.abs(position.lon) <= 180), text);
        assert.ok(waypoint.kind !== 'user' || position !== null);
      }
      for (const runway of [result.plan.sid?.runway, result.plan.star?.runway, result.plan.approach?.runway, result.plan.departureRunway, result.plan.destinationRunway]) {
        assert.ok(runway === null || runway === undefined || /^RW(0[1-9]|[12]\d|3[0-6])[A-Z]?$/.test(runway), String(runway));
      }
    }
    // A document survives fewer small changes than a list of lines does: most of them leave an element open.
    assert.ok(read > 60 && read < 2300, `${read} of 2500 were read`);
  }
});
