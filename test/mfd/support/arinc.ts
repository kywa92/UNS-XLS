/**
 * Hand-made ARINC 424 lines for tests. Nothing here is copied from a data
 * file: a few places (KSNA and its runways, the two TRM navaids) are written out in the columns the
 * standard gives them, plus a few that are plainly invented.
 */

/** A line of 132 characters with text put at the given columns, counted from 1. */
export function arincLine(fields: Record<number, string>): string {
  const line = new Array<string>(132).fill(' ');
  for (const [column, text] of Object.entries(fields)) {
    [...text].forEach((character, index) => {
      line[Number(column) - 1 + index] = character;
    });
  }
  return line.join('');
}

/** The header of a file of cycle 2613, the way the FAA writes it. */
export const FAA_HEADER: readonly string[] = [
  arincLine({ 1: 'HDR01FAACIFP18', 21: '001P0132', 29: '0000012', 36: '2613', 42: '03-DEC-202612:18:09', 63: 'U.S.A. DOT FAA' }),
  arincLine({ 1: 'HDR04', 39: 'CODED INSTRUMENT FLIGHT PROCEDURES VOLUME 2613  EFFECTIVE 24 DEC 2026' }),
];

export const KSNA_AIRPORT = arincLine({
  1: 'SUSAP KSNAK2ASNA',
  22: '0',
  28: '057YH',
  33: 'N33403000W117520600',
  52: 'E0120',
  57: '00056',
  71: '1800018000C',
  86: 'MNAR',
  94: 'JOHN WAYNE/ORANGE COUNTY',
  124: '212692104',
});

/** A runway of KSNA: identifier, threshold position, length and magnetic bearing in tenths. */
export function ksnaRunway(ident: string, position: string, length = '05700', bearing = '1960'): string {
  return arincLine({ 1: 'SUSAP KSNAK2G', 14: ident, 22: '0', 23: length, 28: bearing, 33: position, 67: '00054', 72: '0000', 76: '51', 78: '150' });
}

export const KSNA_RUNWAYS: readonly string[] = [
  ksnaRunway('RW01L', 'N33400660W117521800', '05700', '0160'),
  ksnaRunway('RW01R', 'N33400300W117521200', '02886', '0160'),
  ksnaRunway('RW19L', 'N33404800W117514800', '02886', '1960'),
  ksnaRunway('RW19R', 'N33405340W117515400', '05700', '1960'),
];

export const TRM_USA = arincLine({
  1: 'SUSAD',
  14: 'TRM',
  20: 'K2',
  22: '0',
  23: '11620',
  28: 'VTHW',
  33: 'N33374200W116093600',
  56: 'N33374200W116093600',
  75: 'E0130',
  80: '-0110',
  85: '2',
  91: 'NAR',
  94: 'THERMAL',
});

export const TRM_PORTUGAL = arincLine({
  1: 'SEURD',
  14: 'TRM',
  20: 'LP',
  22: '0',
  23: '11620',
  28: 'VDHW',
  33: 'N38453600W027053600',
  56: 'N38453600W027053600',
  75: 'W0140',
  80: '00172',
  94: 'TERCEIRA',
});

/** An invented NDB, filed once among the enroute navaids. */
export const ZZ_NDB = arincLine({ 1: 'SUSADB', 14: 'ZZ', 20: 'K2', 22: '0', 23: '02780', 28: 'H MW', 33: 'N33000000W117000000', 75: 'E0120', 94: 'INVENTED' });
/** The same NDB filed again under an airport, as the FAA's file does for a locator. */
export const ZZ_NDB_AT_KSNA = arincLine({ 1: 'SUSAPNKSNAK2', 14: 'ZZ', 20: 'K2', 22: '0', 23: '02780', 28: 'HO W', 33: 'N33000000W117000000', 75: 'E0120', 94: 'INVENTED' });

/** The DME of an ILS: filed among the VHF navaids, and not a place to fly to. */
export const ILS_DME = arincLine({ 1: 'SUSAD KSNAK2', 14: 'ISNA', 20: 'K2', 22: '0', 23: '11130', 28: ' ITW', 56: 'N33405340W117515400', 75: 'E0120', 80: '00054', 94: 'JOHN WAYNE ILS DME' });

export const ENROUTE_WAYPOINT = arincLine({ 1: 'SUSAEAENRT', 14: 'TESTA', 20: 'K2', 22: '0', 27: 'W', 31: 'B', 33: 'N34000000W118000000', 75: 'E0120', 85: 'NAR', 99: 'TESTA' });
export const TERMINAL_WAYPOINT = arincLine({ 1: 'SUSAP KSNAK2C', 14: 'TESTB', 20: 'K2', 22: '0', 27: 'W', 33: 'N33300000W117300000', 75: 'E0112', 85: 'NAR', 99: 'TESTB' });

/** A whole small file: header, then every record above. */
export function smallFile(extra: readonly string[] = []): string {
  const lines = [
    ...FAA_HEADER,
    TRM_USA,
    TRM_PORTUGAL,
    ILS_DME,
    ZZ_NDB,
    ENROUTE_WAYPOINT,
    KSNA_AIRPORT,
    TERMINAL_WAYPOINT,
    ...KSNA_RUNWAYS,
    ZZ_NDB_AT_KSNA,
    ...extra,
  ];
  return `${lines.join('\n')}\n`;
}

// ------------------------------------------------------------------ what joins the places
//
// Everything below is invented: an airway, a departure, an arrival and two
// approaches at KSNA that exist nowhere, laid out in the standard's columns.

export const TESTC = arincLine({ 1: 'SUSAEAENRT', 14: 'TESTC', 20: 'K2', 22: '0', 27: 'W', 33: 'N35000000W119000000', 75: 'E0120', 99: 'TESTC' });
export const TESTD = arincLine({ 1: 'SUSAEAENRT', 14: 'TESTD', 20: 'K2', 22: '0', 27: 'W', 33: 'N36000000W120000000', 75: 'E0120', 99: 'TESTD' });

/** The localizer of the invented approaches. The DME that goes with it is ILS_DME, above. */
export const KSNA_LOCALIZER = arincLine({
  1: 'SUSAP KSNAK2IISNA1',
  22: '0',
  23: '11175',
  28: 'RW19R',
  33: 'N33395400W117523200',
  52: '1960',
  56: 'N33404700W117520200',
  75: '1100',
  80: '0887',
  84: '0590',
  88: '300',
  91: 'E0120',
  96: '51',
  98: '00042',
});

/** One fix of an airway. `more` puts other text at other columns. */
export function airwayLine(airway: string, sequence: string, fix: string, region: string, section: string, more: Record<number, string> = {}): string {
  return arincLine({ 1: 'SUSAER', 14: airway, 26: sequence, 30: fix, 35: region, 37: section, 39: '0', 40: 'E', 45: 'OL', ...more });
}

/** V999: TRM, TESTA, TESTC, then a gap, then TESTD and ZZ. Courses, distances and altitudes are on the fix a stretch leaves from. */
export const V999: readonly string[] = [
  airwayLine('V999', '0100', 'TRM', 'K2', 'D ', { 40: 'V', 71: '3040', 75: '0134', 84: '03000', 94: '17500' }),
  airwayLine('V999', '0110', 'TESTA', 'K2', 'EA', { 71: '3050', 75: '0267', 79: '3033', 84: '06000', 89: '07000', 94: '17500' }),
  airwayLine('V999', '0120', 'TESTC', 'K2', 'EA', { 41: 'E', 79: '3044' }),
  airwayLine('V999', '0130', 'TESTD', 'K2', 'EA', { 71: '1200', 75: '0500', 84: 'UNKNN' }),
  airwayLine('V999', '0140', 'ZZ', 'K2', 'DB', { 40: 'N', 41: 'E', 79: '1210' }),
];

/** One leg of a procedure at KSNA. `kind` is D for a departure, E for an arrival, F for an approach. */
export function legLine(kind: 'D' | 'E' | 'F', procedure: string, routeType: string, transition: string, sequence: string, path: string, more: Record<number, string> = {}): string {
  return arincLine({ 1: 'SUSAP KSNAK2', 13: kind, 14: procedure, 20: routeType, 21: transition, 27: sequence, 39: '0', 48: path, ...more });
}

/** The fix of a leg: identifier in 30-34, region in 35-36, section in 37-38. */
const at = (ident: string, section: string): Record<number, string> => ({ 30: ident, 35: 'K2', 37: section });

/** A departure: runway heading to 520 feet, then direct TESTB; and from there to TESTA. */
export const TEST1_DEPARTURE: readonly string[] = [
  legLine('D', 'TEST1', '2', 'RW19R', '010', 'VD', { 51: 'ISNA', 55: 'K2', 71: '1960', 75: '0010', 79: 'D', 95: '18000' }),
  legLine('D', 'TEST1', '2', 'RW19R', '020', 'DF', { ...at('TESTB', 'PC'), 40: 'E', 44: 'L', 50: 'Y', 83: '+', 85: '03000', 100: '250', 118: '-' }),
  legLine('D', 'TEST1', '3', 'TESTA', '010', 'IF', { ...at('TESTB', 'PC'), 40: 'E' }),
  legLine('D', 'TEST1', '3', 'TESTA', '020', 'TF', { ...at('TESTA', 'EA'), 40: 'EE' }),
];

/** An arrival: from TRM, and then the same way for every runway, down to the airport. */
export const TEST2_ARRIVAL: readonly string[] = [
  legLine('E', 'TEST2', '1', 'TRM', '010', 'IF', { ...at('TRM', 'D '), 40: 'V', 95: '18000' }),
  legLine('E', 'TEST2', '1', 'TRM', '020', 'TF', { ...at('TESTA', 'EA'), 40: 'EE', 83: 'B', 85: 'FL190', 90: '17000', 100: '280' }),
  legLine('E', 'TEST2', '2', 'ALL', '010', 'IF', { ...at('TESTA', 'EA'), 40: 'E' }),
  legLine('E', 'TEST2', '2', 'ALL', '020', 'TF', { ...at('TESTB', 'PC'), 40: 'E', 83: '-', 85: '10000' }),
  legLine('E', 'TEST2', '2', 'ALL', '030', 'TF', { ...at('KSNA', 'PA'), 40: 'A' }),
];

/** An ILS approach: a transition from TESTA, the final to the runway, and the missed approach to a hold at TESTA. */
export const I19R_APPROACH: readonly string[] = [
  legLine('F', 'I19R', 'A', 'TESTA', '010', 'IF', { ...at('TESTA', 'EA'), 40: 'E', 95: '18000', 117: '0', 119: 'NS' }),
  legLine('F', 'I19R', 'A', 'TESTA', '020', 'TF', { ...at('TESTB', 'PC'), 40: 'EE', 83: '+', 85: '04000', 117: '0', 119: 'NS' }),
  legLine('F', 'I19R', 'I', '', '010', 'IF', { ...at('TESTB', 'PC'), 40: 'E', 43: 'I', 51: 'ISNA', 55: 'K2', 63: '0159', 67: '0173', 79: 'PI', 83: 'J', 85: '03500', 90: '02200', 117: '0', 119: 'NS' }),
  legLine('F', 'I19R', 'I', '', '020', 'CF', { ...at('RW19R', 'PG'), 40: 'GY', 43: 'M', 51: 'ISNA', 55: 'K2', 63: '0159', 67: '0011', 71: '1960', 75: '0066', 79: 'PI', 85: '00092', 103: '-300', 117: '0', 119: 'NS' }),
  legLine('F', 'I19R', 'I', '', '030', 'CA', { 42: 'M', 71: '1960', 83: '+', 85: '00520', 117: '0', 119: 'NS' }),
  legLine('F', 'I19R', 'I', '', '040', 'DF', { ...at('TESTA', 'EA'), 40: 'EY', 44: 'R', 117: '0', 119: 'NS' }),
  legLine('F', 'I19R', 'I', '', '050', 'HM', { ...at('TESTA', 'EA'), 40: 'EE', 44: 'R', 71: '0160', 75: 'T010', 83: '+', 85: '03000', 117: '0', 119: 'NS' }),
];

/** An approach with a turn of constant radius about TESTC, and a width of path it must be flown to. */
export const H19R_APPROACH: readonly string[] = [
  legLine('F', 'H19R', 'H', '', '010', 'IF', { ...at('TESTB', 'PC'), 40: 'E', 45: '011' }),
  legLine('F', 'H19R', 'H', '', '020', 'RF', { ...at('TESTA', 'EA'), 40: 'E', 44: 'R', 45: '011', 57: '002500', 75: '0039', 107: 'TESTC', 113: 'K2', 115: 'EA' }),
];

/** Everything above in one file, after the places it names. */
export function fileWithRoutes(extra: readonly string[] = []): string {
  const lines = [
    ...FAA_HEADER,
    TRM_USA,
    TRM_PORTUGAL,
    ILS_DME,
    ZZ_NDB,
    ENROUTE_WAYPOINT,
    TESTC,
    TESTD,
    ...V999,
    KSNA_AIRPORT,
    TERMINAL_WAYPOINT,
    ...TEST1_DEPARTURE,
    ...TEST2_ARRIVAL,
    ...I19R_APPROACH,
    ...H19R_APPROACH,
    ...KSNA_RUNWAYS,
    KSNA_LOCALIZER,
    ZZ_NDB_AT_KSNA,
    ...extra,
  ];
  return `${lines.join('\n')}\n`;
}

// ------------------------------------------------------------------ levels of service, and airspace
//
// Invented as well, and in none of the files above: an approach that says
// which levels of service it may be flown to, airspace about KSNA that is laid
// out like no airspace there or anywhere, and two areas that exist nowhere.

/**
 * An RNAV approach. The leg to its final approach fix runs over two lines, and
 * the second says which levels of service are authorised: LPV and LNAV here,
 * and LNAV/VNAV not.
 */
export const R19R_APPROACH: readonly string[] = [
  legLine('F', 'R19R', 'R', '', '010', 'IF', { ...at('TESTA', 'EA'), 40: 'E', 43: 'I', 83: '+', 85: '04000', 95: '18000' }),
  legLine('F', 'R19R', 'R', '', '020', 'TF', { ...at('TESTB', 'PC'), 39: '1', 40: 'E', 43: 'F', 83: '+', 85: '02000' }),
  legLine('F', 'R19R', 'R', '', '020', '', { ...at('TESTB', 'PC'), 39: '2', 40: 'W', 41: 'A', 42: 'LPV', 52: 'N', 63: 'A', 64: 'LNAV' }),
  legLine('F', 'R19R', 'R', '', '030', 'TF', { ...at('RW19R', 'PG'), 40: 'GY', 43: 'M', 85: '00092', 103: '-300' }),
];

/**
 * One point of the boundary of controlled airspace in region K2: what it is in
 * column 9, the place it is centred on in 10-14 (an airport: section `PA` in
 * 15-16), its class in 17, the part in 20, the sequence number in 21-24, and
 * in 31-32 how the boundary goes on. `more` puts other text at other columns.
 */
export function controlledLine(code: string, center: string, classification: string, part: string, sequence: string, via: string, more: Record<number, string> = {}): string {
  return arincLine({ 1: 'SUSAUCK2', 9: code, 10: center, 15: 'PA', 17: classification, 20: part, 21: sequence, 25: '0', 31: via, ...more });
}

/** One point of the boundary of restrictive airspace in region K2: what it is in column 9, its designation in 10-19, and the rest as for controlled airspace. */
export function restrictiveLine(code: string, designation: string, part: string, sequence: string, via: string, more: Record<number, string> = {}): string {
  return arincLine({ 1: 'SUSAURK2', 9: code, 10: designation, 20: part, 21: sequence, 25: '0', 26: 'L', 31: via, ...more });
}

/** What the first record of a part gives besides its point: the lower limit in 82-86 and what it is measured from in 87, the upper limit in 88-92 and 93, the name from 94. */
const limits = (lower: string, lowerFrom: string, upper: string, upperFrom: string, name: string): Record<number, string> => ({ 82: lower, 87: lowerFrom, 88: upper, 93: upperFrom, 94: name });

/** Where the hand-made KSNA is: the centre of the airspace below. */
const KSNA_CENTER = 'N33403000W117520600';

/**
 * Class C airspace about KSNA in two parts. Part A is a circle of four
 * nautical miles, from the ground to 3,000 feet. Part B is a shelf from 1,500
 * to 3,000 feet between four and ten miles out, from due east of the airport
 * round to due south: out along a great circle, clockwise along the ten mile
 * arc, in along a rhumb line, and back counter-clockwise along the four mile
 * arc. The corners are where spherical arithmetic puts them, to the hundredth
 * of a second.
 */
export const KSNA_CLASS_C: readonly string[] = [
  controlledLine('A', 'KSNA', 'C', 'A', '0010', 'CE', { 52: KSNA_CENTER, 71: '0040', ...limits('GND', 'A', '03000', 'M', 'INVENTED CLASS C') }),
  controlledLine('A', 'KSNA', 'C', 'B', '0020', 'G', { 33: 'N33402991W117471780', ...limits('01500', 'M', '03000', 'M', 'INVENTED CLASS C') }),
  controlledLine('A', 'KSNA', 'C', 'B', '0030', 'R', { 33: 'N33402942W117400550', 52: KSNA_CENTER, 71: '0100', 75: '0900' }),
  controlledLine('A', 'KSNA', 'C', 'B', '0040', 'H', { 33: 'N33303040W117520600' }),
  controlledLine('A', 'KSNA', 'C', 'B', '0050', 'LE', { 33: 'N33363016W117520600', 52: KSNA_CENTER, 71: '0040', 75: '1800' }),
];

/**
 * A military operations area with four corners, from 500 feet above the
 * ground to flight level 180. Its first record runs over two lines: the second
 * names who controls the area, and is not read.
 */
export const INVENTED_MOA: readonly string[] = [
  restrictiveLine('M', 'INVENTED 1', 'A', '0010', 'G', { 25: '1', 33: 'N35000000W119000000', ...limits('00500', 'A', 'FL180', 'M', 'INVENTED ONE MOA') }),
  arincLine({ 1: 'SUSAURK2MINVENTED 1A00102C', 100: 'NOBODY AT ALL' }),
  restrictiveLine('M', 'INVENTED 1', 'A', '0020', 'G', { 33: 'N35000000W118300000' }),
  restrictiveLine('M', 'INVENTED 1', 'A', '0030', 'H', { 33: 'N34400000W118300000' }),
  restrictiveLine('M', 'INVENTED 1', 'A', '0040', 'GE', { 33: 'N34400000W119000000' }),
];

/** A restricted area that is one circle of five and a half nautical miles, from the ground up without limit. */
export const INVENTED_RESTRICTED = restrictiveLine('R', 'INVENTED 2', 'A', '0010', 'CE', { 26: 'B', 52: 'N36000000W120000000', 71: '0055', ...limits('GND', 'A', 'UNLTD', 'M', 'INVENTED TWO') });
