/**
 * Departures, arrivals and approaches for tests:
 *
 *   KSEA   four departures, among them ELMAA5 with its transitions CVO, HQM and UBG
 *          and SUMMA5 with BKE and LKV
 *   KLAX   six arrivals with 21 transitions, among them MOOR3 and SADDE4 by way of AVE
 *   KEWK   approaches to four runways, among them the NDB approach to runway 35 with
 *          its procedure turn
 *
 * The legs are written out by hand in the shape that real data has, and the
 * positions are made up: this is not navigation data.
 */

import type { LegPath, PlaceKind, Procedure, ProcedureKind, ProcedureLeg, ProcedurePart } from '../../src/core/navdb/routes.ts';
import type { WaypointRecord } from '../../src/core/navdb/types.ts';

/** A fix at a made-up place: a few miles from `near`, a different place for every `step`. */
function fix(ident: string, near: { lat: number; lon: number }, step: number, kind: 'fix' | 'vor' | 'ndb' = 'fix'): WaypointRecord {
  const record: WaypointRecord = { ident, kind, region: 'USA', position: { lat: near.lat + 0.11 * step, lon: near.lon - 0.07 * step - 0.3 } };
  if (kind === 'vor') record.frequency = 112 + (step % 50) / 10;
  if (kind === 'ndb') record.frequency = 300 + step;
  return record;
}

/** One leg as the data has it. `mark` is the data's four characters on what the fix is: the last says IAF (`A`), final approach fix (`F`) or missed approach point (`M`), and an `M` in the third place begins the missed approach. */
export function leg(path: LegPath, to: WaypointRecord | null, mark: string = ''): ProcedureLeg {
  return {
    sequence: 0,
    path,
    fix: to === null ? null : { ident: to.ident, region: '', kind: to.kind as PlaceKind, position: to.position },
    description: mark,
    turn: null,
    turnMustBeFlown: false,
    rnp: null,
    navaid: null,
    arcRadius: null,
    theta: null,
    rho: null,
    course: null,
    courseIsTrue: false,
    distance: null,
    holdMinutes: null,
    altitudeDescription: '',
    altitude1: null,
    altitude2: null,
    transitionAltitude: null,
    speedLimit: null,
    speedDescription: '',
    verticalAngle: null,
    center: null,
    multipleCode: '',
    gnssIndicator: '',
    qualifier1: '',
    qualifier2: '',
  };
}

export function part(routeType: string, transition: string, legs: ProcedureLeg[]): ProcedurePart {
  return { routeType, transition, legs: legs.map((given, index) => ({ ...given, sequence: (index + 1) * 10 })) };
}

export function procedure(airport: string, kind: ProcedureKind, ident: string, parts: ProcedurePart[]): Procedure {
  return { airport, region: 'K1', kind, ident, parts };
}

/** A track from each place to the next: the first leg begins there, the others lead on. */
function through(...places: WaypointRecord[]): ProcedureLeg[] {
  return places.map((place, index) => leg(index === 0 ? 'IF' : 'TF', place));
}

export interface ProcedureFixture {
  /** Every place the procedures name that the caller did not hand in. */
  records: WaypointRecord[];
  procedures: Procedure[];
  /** The runways to list under KSEA and under KEWK. */
  runways: { KSEA: WaypointRecord[]; KEWK: WaypointRecord[] };
  KEWK: WaypointRecord;
  KORD: WaypointRecord;
  PNT: WaypointRecord;
  CAP: WaypointRecord;
}

/** The procedures, around places that the navigation fixture already has. */
export function procedureFixture(shared: { KSEA: WaypointRecord; KLAX: WaypointRecord; HQM: WaypointRecord; TOU: WaypointRecord; RZS: WaypointRecord }): ProcedureFixture {
  const { KSEA, KLAX, HQM, TOU, RZS } = shared;
  /** Every place by its name: one name is one place, however often it is asked for. */
  const places = new Map<string, WaypointRecord>([HQM, TOU, RZS].map((record) => [record.ident, record]));
  const made: WaypointRecord[] = [];
  let step = 0;
  const at = (ident: string, near: WaypointRecord, kind: 'fix' | 'vor' | 'ndb' = 'fix'): WaypointRecord => {
    const known = places.get(ident);
    if (known) return known;
    const record = fix(ident, near.position, ++step, kind);
    places.set(ident, record);
    made.push(record);
    return record;
  };
  const runway = (ident: string, airport: WaypointRecord, offset: number): WaypointRecord => ({
    ident,
    kind: 'runway',
    airport: airport.ident,
    position: { lat: airport.position.lat + 0.004 * offset, lon: airport.position.lon + 0.003 * offset },
  });

  // ------------------------------------------------------------------ KSEA
  const seaRunways = [runway('RW16L', KSEA, 1), runway('RW16R', KSEA, 2), runway('RW34L', KSEA, -1), runway('RW34R', KSEA, -2)];
  const sea = (ident: string): WaypointRecord => at(ident, KSEA, ident.length === 3 ? 'vor' : 'fix');
  /** From each runway on a heading, which names no place, to the departure's first waypoint; from there one leg to each transition's. */
  const departure = (ident: string, first: string, ways: string[]): Procedure =>
    procedure('KSEA', 'sid', ident, [
      ...seaRunways.map((from) => part('1', from.ident, [leg('VI', null), leg('CF', sea(first))])),
      ...ways.map((name) => part('3', name, through(sea(first), sea(name)))),
    ]);
  const sids = [
    departure('BANGR1', 'BANGR', ['TOU']),
    departure('BLUTI1', 'BLUTI', ['BLUIT']),
    departure('ELMAA5', 'ELMAA', ['CVO', 'HQM', 'UBG']),
    departure('SUMMA5', 'SUMMA', ['BKE', 'LKV']),
  ];

  // ------------------------------------------------------------------ KLAX
  const lax = (ident: string): WaypointRecord => at(ident, KLAX, ['AVE', 'FIM', 'JLI', 'VTU', 'SMO'].includes(ident) ? 'vor' : 'fix');
  /** An arrival whose ways in meet at one waypoint and go on from there. A way in that is named for that waypoint begins at it. */
  const arrival = (ident: string, ways: (string | string[])[], meet: string, on: string[]): Procedure =>
    procedure('KLAX', 'star', ident, [
      ...ways.map((way) => {
        const [name = '', ...via] = typeof way === 'string' ? [way] : way;
        return part('1', name, through(...(name === meet ? [] : [lax(name)]), ...via.map(lax), lax(meet)));
      }),
      part('2', '', through(lax(meet), ...on.map(lax))),
    ]);
  const stars = [
    arrival('CIVET4', ['CIVET', 'HEL', 'PGS', 'TNP'], 'CIVET', ['BREMR', 'ARNES']),
    arrival('DOWNE3', ['FIM', 'JLI'], 'DOWNE', ['WEEDS']),
    arrival('FIM6', ['EHF', 'LHS', 'PMD', 'PTV'], 'SYMON', ['SADDE']),
    arrival('KIMMO2', ['FICKY', 'GOATZ', 'MALIT', 'ROSIN'], 'KIMMO', ['SMO']),
    // By way of AVE the waypoints are AVE, DERBB, REYES, PIRUE, FIM, PAULA, ILEAN and WAKER.
    arrival('MOOR3', ['AVE', 'DERBB', 'DINTY', 'MUDDE'], 'DERBB', ['REYES', 'PIRUE', 'FIM', 'PAULA', 'ILEAN', 'WAKER']),
    arrival('SADDE4', ['AVE', 'ELKEY', ['RZS', 'VTU'], 'VTU'], 'SADDE', ['SMO']),
  ];

  // ------------------------------------------------------------------ KEWK
  const KEWK: WaypointRecord = { ident: 'KEWK', kind: 'airport', region: 'USA', position: { lat: 38.05, lon: -97.27 } };
  const KORD: WaypointRecord = { ident: 'KORD', kind: 'airport', region: 'USA', position: { lat: 41.98, lon: -87.9 } };
  const PNT = fix('PNT', KORD.position, 3, 'vor');
  const CAP = fix('CAP', KORD.position, -9, 'vor');
  const ewkRunways = [runway('RW17', KEWK, 2), runway('RW35', KEWK, -2), runway('RW06', KEWK, 1), runway('RW24', KEWK, -1)];
  KEWK.continuation = ewkRunways;
  const [RW17, RW35, RW06, RW24] = ewkRunways as [WaypointRecord, WaypointRecord, WaypointRecord, WaypointRecord];
  const ewk = (ident: string): WaypointRecord => at(ident, KEWK, ident === 'CANB' ? 'ndb' : ident === 'PNE' ? 'vor' : 'fix');
  const CANB = ewk('CANB');
  const iaf = (from: string, to: string): ProcedureLeg[] => [leg('IF', ewk(from), 'E  A'), leg('TF', ewk(to))];
  /** Final approach fix, runway, and the missed approach: a climb on a course, then to a waypoint and a hold there. */
  const final = (faf: string, to: WaypointRecord, hold: string): ProcedureLeg[] => [
    leg('IF', ewk(faf), 'E  F'),
    leg('TF', to, 'GY M'),
    leg('CA', null, '  M'),
    leg('DF', ewk(hold)),
    leg('HM', ewk(hold)),
  ];
  const approaches = [
    procedure('KEWK', 'approach', 'N17', [part('A', 'PNE', iaf('PNE', 'CANB')), part('N', '', final('CANB', RW17, 'CANB'))]),
    // From WAIVE to the beacon, a procedure turn there, back to the beacon, the runway,
    // and beyond the fence a hold at the beacon. The beacon after the turn has no mark.
    procedure('KEWK', 'approach', 'N35', [
      part('A', 'COBUS', iaf('COBUS', 'CANB')),
      part('A', 'PNE', iaf('PNE', 'CANB')),
      part('A', 'WAIVE', iaf('WAIVE', 'CANB')),
      part('N', '', [leg('IF', CANB), leg('PI', CANB), leg('CF', CANB), leg('TF', RW35, 'GY M'), leg('CA', null, '  M'), leg('HM', CANB)]),
    ]),
    procedure('KEWK', 'approach', 'R06', [part('A', 'HOVER', iaf('HOVER', 'MAJOR')), part('R', '', final('MAJOR', RW06, 'HOVER'))]),
    procedure('KEWK', 'approach', 'R24', [part('A', 'MAJOR', iaf('MAJOR', 'HOVER')), part('R', '', final('HOVER', RW24, 'MAJOR'))]),
    // As real data has it today: two ways in to a waypoint before the final approach fix, and a step-down fix that is not listed.
    procedure('KEWK', 'approach', 'R35', [
      part('A', 'COBUS', iaf('COBUS', 'JOZRA')),
      part('A', 'WAIVE', iaf('WAIVE', 'JOZRA')),
      part('R', '', [
        leg('IF', ewk('JOZRA'), 'E  I'),
        leg('TF', ewk('EHLEK'), 'E  F'),
        leg('TF', ewk('STEPP'), 'E S'),
        leg('TF', RW35, 'GY M'),
        leg('CA', null, '  M'),
        leg('DF', ewk('GWINN')),
        leg('HM', ewk('GWINN')),
      ]),
    ]),
    // What the unit does not offer: an ILS.
    procedure('KEWK', 'approach', 'I17', [part('A', 'PNE', iaf('PNE', 'CANB')), part('I', '', final('CANB', RW17, 'CANB'))]),
  ];

  return { records: [...made, KEWK, KORD, PNT, CAP], procedures: [...sids, ...stars, ...approaches], runways: { KSEA: seaRunways, KEWK: ewkRunways }, KEWK, KORD, PNT, CAP };
}
