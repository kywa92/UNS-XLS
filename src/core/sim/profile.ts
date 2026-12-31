/**
 * Aircraft profiles: how the heading bug of an aircraft is set and read back,
 * how its autopilot says what it is doing, and how it turns.
 *
 * Most aircraft need no profile of their own. Each simulator has a usual way
 * to the heading bug, and the profile for it is built in (`STOCK_XPLANE`,
 * `STOCK_MSFS`, `STOCK_FSUIPC`). An aircraft whose makers gave it its own
 * autopilot panel may not listen there: it then needs a profile that names its
 * own dataref, event, variable or control. Such a profile is a small file of
 * JSON that the user writes, and that the host reads from a folder
 * (src/host/profiles.ts).
 *
 * A profile file is somebody's typing, and what it names is sent to the
 * simulator. So it is checked as strictly as anything else that comes from
 * outside: every name has to look like what it is said to be, every number has
 * to be in range, and a key that this version does not know is a reason to
 * refuse the file, with the key named. A misspelt key that was quietly ignored
 * would leave its author wondering why nothing changed.
 *
 * What a profile leaves out is taken from the stock profile of its simulator.
 *
 * Pure. Nothing here reads a file or talks to a simulator.
 */

/** What a profile is for. `fsuipc` is any simulator that is reached through FSUIPC: there it is FSUIPC that the names are given to. */
export type ProfileSimulator = 'xplane' | 'msfs' | 'fsuipc';
/** How finely the heading bug moves: in fractions of a degree, or in whole degrees only. */
export type BugSteps = 'fractional' | 'whole-degrees';

/** A variable of MSFS and the unit it is asked for in: a simulation variable, or an aircraft's own `L:` variable. */
export interface MsfsVariable {
  variable: string;
  units: string;
}

/** The heading bug in X-Plane: datarefs. */
export interface XPlaneBug {
  /** The dataref the heading is written to, in degrees magnetic. */
  set: string;
  /** The dataref the bug is read back from. Null: this aircraft does not say where its bug is. */
  read: string | null;
  steps: BugSteps;
  /** A dataref that is not zero while the autopilot flies the aircraft. Null: the aircraft does not say. */
  engaged: string | null;
  /** A dataref that says which mode steers, and the values it has while that is the heading bug. Null: the aircraft does not say. */
  headingMode: { dataref: string; on: readonly number[] } | null;
}

/**
 * How the heading is sent to MSFS. An event: a key event of the simulator, or an aircraft's own event
 * (a name with a period in it, or `#` and a number). `degrees` sends whole degrees, 0 to 359; `ex1`
 * sends 16384ths of a circle, as `AP_HEADING_BUG_SET_EX1` takes them. With an `index`, that number goes
 * along as the event's second value (the heading slot). Or a variable that is written directly.
 */
export type MsfsBugSet = { event: string; unit: 'degrees' | 'ex1'; index: number | null } | MsfsVariable;

/** The heading bug in MSFS: an event or a variable to set it, variables to read. */
export interface MsfsBug {
  set: MsfsBugSet;
  /** The variable the bug is read back from, in degrees magnetic. Null: this aircraft does not say where its bug is. */
  read: MsfsVariable | null;
  steps: BugSteps;
  /** A variable that is not zero while the autopilot flies the aircraft. Null: the aircraft does not say. */
  engaged: MsfsVariable | null;
  /**
   * A variable that says whether the heading bug steers: while it has one of the values in `on`, or,
   * with no such values given, while it is not zero. Null: the aircraft does not say.
   */
  headingMode: (MsfsVariable & { on: readonly number[] | null }) | null;
}

/**
 * The heading bug through FSUIPC (Prepar3D, FSX, MSFS). It is set at its own place in FSUIPC's table, or by the simulator's control for
 * it, with the heading in whole degrees. Read back is the simulator's own bug, unless the aircraft leaves that where it is.
 */
export interface FsuipcBug {
  set: 'table' | { control: typeof HEADING_BUG_CONTROL };
  /** Null: this aircraft's bug is not where the simulator has its own. */
  read: 'table' | null;
  steps: BugSteps;
  /** Whether the simulator's own autopilot is the one that flies the aircraft, so that what FSUIPC says of it holds. Null: it is not. */
  engaged: 'table' | null;
  headingMode: 'table' | null;
}

/**
 * The simulator's control that sets the heading bug, `HEADING_BUG_SET`. The bridge to FSUIPC lets no other through. The numbers that
 * add-on aircraft have for controls of their own begin at 69632, and stand for every switch in their cockpits: to let one of those
 * through, the bridge would have to be told which, on the simulator's computer.
 */
export const HEADING_BUG_CONTROL = 66_042;

/** How an aircraft's autopilot turns in heading mode: the four figures the unit reckons its turns with. */
export interface ProfileTurns {
  /** The steepest bank, degrees. */
  bankLimitDeg: number;
  /** The fastest turn, degrees a second. 0: no such limit. */
  turnRateLimit: number;
  /** How fast the bank comes on and off, degrees a second. */
  rollRateDegPerSec: number;
  /** Degrees of bank for each degree between heading and bug. */
  bankPerDegree: number;
}

/** What the unit reckons with for an aircraft of which it knows nothing. The same figures as `DEFAULT_TURN_PROFILE` of the guidance. */
export const STOCK_TURNS: ProfileTurns = Object.freeze({ bankLimitDeg: 25, turnRateLimit: 3, rollRateDegPerSec: 5, bankPerDegree: 1.5 });

interface ProfileCommon {
  /** What tells it from the others: `stock-msfs` for one that is built in, `file:a320.json` for one read from a file. */
  id: string;
  /** A name to show. */
  name: string;
  /** The file it was read from. Null for one that is built in. */
  file: string | null;
  /** The aircraft it is for: words to find in the aircraft's name, and type designators. Both empty: chosen by hand only. */
  titles: readonly string[];
  types: readonly string[];
  /** How the autopilot turns. Null where the profile does not say: the unit then starts from the usual figures. */
  turns: ProfileTurns | null;
}

export interface XPlaneProfile extends ProfileCommon {
  simulator: 'xplane';
  bug: XPlaneBug;
}

export interface MsfsProfile extends ProfileCommon {
  simulator: 'msfs';
  bug: MsfsBug;
}

export interface FsuipcProfile extends ProfileCommon {
  simulator: 'fsuipc';
  bug: FsuipcBug;
}

export type AircraftProfile = XPlaneProfile | MsfsProfile | FsuipcProfile;

// ---------------------------------------------------------------- built in

const XPLANE_PILOT_BUG = 'sim/cockpit2/autopilot/heading_dial_deg_mag_pilot';
const XPLANE_COPILOT_BUG = 'sim/cockpit2/autopilot/heading_dial_deg_mag_copilot';

/** X-Plane's own heading bug, which its own autopilot follows. The dataref is a float: fractions are kept. */
export const STOCK_XPLANE: XPlaneProfile = Object.freeze({
  id: 'stock-xplane',
  name: 'X-Plane heading bug',
  file: null,
  simulator: 'xplane',
  titles: [],
  types: [],
  turns: null,
  bug: Object.freeze({
    set: XPLANE_PILOT_BUG,
    read: XPLANE_PILOT_BUG,
    steps: 'fractional',
    engaged: 'sim/cockpit2/autopilot/servos_on',
    // 0 is off and 2 is captured; 1 would be armed, which is not yet flying the heading.
    headingMode: Object.freeze({ dataref: 'sim/cockpit2/autopilot/heading_status', on: Object.freeze([2]) }),
  }),
});

const MSFS_READ: MsfsVariable = Object.freeze({ variable: 'AUTOPILOT HEADING LOCK DIR', units: 'degrees' });
const MSFS_ENGAGED: MsfsVariable = Object.freeze({ variable: 'AUTOPILOT MASTER', units: 'bool' });
const MSFS_HEADING_MODE = Object.freeze({ variable: 'AUTOPILOT HEADING LOCK', units: 'bool', on: null });

/**
 * MSFS's heading bug, by the key event that hardware panels and older add-ons have always used: one
 * value, whole degrees. Without a slot number the simulator sets every heading slot.
 */
export const STOCK_MSFS: MsfsProfile = Object.freeze({
  id: 'stock-msfs',
  name: 'MSFS heading bug',
  file: null,
  simulator: 'msfs',
  titles: [],
  types: [],
  turns: null,
  bug: Object.freeze({
    set: Object.freeze({ event: 'HEADING_BUG_SET', unit: 'degrees', index: null }),
    read: MSFS_READ,
    steps: 'whole-degrees',
    engaged: MSFS_ENGAGED,
    headingMode: MSFS_HEADING_MODE,
  }),
});

/**
 * The simulator's heading bug through FSUIPC, at its place in FSUIPC's table. FSUIPC hands it on to the simulator as
 * the control that the knob in the cockpit has, which takes whole degrees.
 */
export const STOCK_FSUIPC: FsuipcProfile = Object.freeze({
  id: 'stock-fsuipc',
  name: 'Heading bug through FSUIPC',
  file: null,
  simulator: 'fsuipc',
  titles: [],
  types: [],
  turns: null,
  bug: Object.freeze({ set: 'table', read: 'table', steps: 'whole-degrees', engaged: 'table', headingMode: 'table' }),
});

function msfsVariant(id: string, name: string, set: MsfsBugSet, steps: BugSteps): MsfsProfile {
  return Object.freeze({ ...STOCK_MSFS, id, name, bug: Object.freeze({ ...STOCK_MSFS.bug, set: Object.freeze(set), steps }) });
}

/**
 * The profiles that are part of the program. The three stock ones are used for every aircraft that no
 * other profile claims. The others name no aircraft: they are other ways to the same heading bug, to
 * be chosen by hand for an aircraft that does not take the stock one, and to find out on a first
 * meeting with a simulator which way it listens.
 */
export const BUILT_IN_PROFILES: readonly AircraftProfile[] = Object.freeze([
  STOCK_XPLANE,
  Object.freeze({ ...STOCK_XPLANE, id: 'xplane-copilot', name: 'X-Plane heading bug, copilot\u2019s side', bug: Object.freeze({ ...STOCK_XPLANE.bug, set: XPLANE_COPILOT_BUG, read: XPLANE_COPILOT_BUG }) }),
  STOCK_MSFS,
  msfsVariant('msfs-slot-1', 'MSFS heading bug, slot 1', { event: 'HEADING_BUG_SET', unit: 'degrees', index: 1 }, 'whole-degrees'),
  msfsVariant('msfs-fine', 'MSFS heading bug, fine steps', { event: 'AP_HEADING_BUG_SET_EX1', unit: 'ex1', index: null }, 'fractional'),
  msfsVariant('msfs-direct', 'MSFS heading variable, written directly', { ...MSFS_READ }, 'fractional'),
  STOCK_FSUIPC,
  Object.freeze({ ...STOCK_FSUIPC, id: 'fsuipc-control', name: 'Heading bug through FSUIPC, by the simulator\u2019s control', bug: Object.freeze({ ...STOCK_FSUIPC.bug, set: Object.freeze({ control: HEADING_BUG_CONTROL }) }) }),
]);

/** The profile for an aircraft of this simulator that no other profile claims. */
export function stockProfile(simulator: ProfileSimulator): AircraftProfile {
  return simulator === 'xplane' ? STOCK_XPLANE : simulator === 'msfs' ? STOCK_MSFS : STOCK_FSUIPC;
}

// ------------------------------------------------------------------ files

export const PROFILE_FORMAT = 'uns-xls-aircraft-profile';
export const PROFILE_VERSION = 1;
/** No profile file is nearly this long. One that is longer is not read. */
export const MAX_PROFILE_BYTES = 16 * 1024;
/** A profile file's name: letters, digits, dots, hyphens and underscores, ending in `.json`. Never a path. */
const FILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.json$/;

/**
 * What a name may be made of. Each is as wide as the names of its kind really are and no wider: a
 * name is sent to the simulator as it is.
 */
const DATAREF_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./[\]-]{2,199}$/;
const EVENT_PATTERN = /^(#[0-9]{1,10}|[A-Za-z][A-Za-z0-9_.]{1,119})$/;
const VARIABLE_PATTERN = /^[A-Za-z][A-Za-z0-9_ :.]{1,119}$/;
const UNITS_PATTERN = /^[A-Za-z][A-Za-z0-9 ]{0,39}$/;
const TYPE_PATTERN = /^[A-Za-z0-9]{2,8}$/;

export function isProfileFileName(value: unknown): value is string {
  return typeof value === 'string' && FILE_NAME_PATTERN.test(value) && !value.includes('..');
}

/** The id of the profile read from a file of this name. */
export function profileFileId(file: string): string {
  return `file:${file}`;
}

/** An id as a display may send it: of a built-in profile, or of a file. Nothing is looked up here. */
export function isProfileId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 100) return false;
  if (value.startsWith('file:')) return isProfileFileName(value.slice(5));
  return /^[a-z0-9-]{3,40}$/.test(value);
}

export type ProfileCheck = { ok: true; profile: AircraftProfile } | { ok: false; reason: string };

/** Thrown inside the check with the reason; never leaves this file. */
class Refusal extends Error {}

function refuse(reason: string): never {
  throw new Refusal(reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The value as a group of keys, with every key one of those known. */
function group(value: unknown, where: string, known: readonly string[]): Record<string, unknown> {
  if (!isRecord(value)) return refuse(`"${where}" has to be a group of values in braces`);
  for (const key of Object.keys(value)) {
    // The key is the file's own text: quoted up to a length, however long it is.
    const quoted = key.length > 40 ? `${key.slice(0, 40)}...` : key;
    if (!known.includes(key)) refuse(`"${where === '' ? quoted : `${where}.${quoted}`}" is not something a profile can say${known.length > 0 ? ` (here: ${known.join(', ')})` : ''}`);
  }
  return value;
}

function text(value: unknown, where: string, pattern: RegExp, what: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) return refuse(`"${where}" has to be ${what}`);
  return value;
}

function numberIn(value: unknown, where: string, low: number, high: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < low || value > high) return refuse(`"${where}" has to be a number from ${low} to ${high}`);
  return value;
}

function steps(value: unknown, where: string, otherwise: BugSteps): BugSteps {
  if (value === undefined) return otherwise;
  if (value !== 'fractional' && value !== 'whole-degrees') return refuse(`"${where}" is "fractional" or "whole-degrees"`);
  return value;
}

function msfsVariable(value: unknown, where: string): MsfsVariable {
  const source = group(value, where, ['variable', 'units']);
  return {
    variable: text(source['variable'], `${where}.variable`, VARIABLE_PATTERN, 'the name of a variable, such as AUTOPILOT HEADING LOCK DIR or L:MY_HEADING'),
    units: source['units'] === undefined ? 'number' : text(source['units'], `${where}.units`, UNITS_PATTERN, 'a unit, such as degrees, bool or number'),
  };
}

/** The values a mode has while the heading bug steers: one to eight whole numbers. */
function modeValues(value: unknown, where: string): number[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) return refuse(`"${where}" has to be a list of one to eight whole numbers: the values it has in heading mode`);
  return value.map((entry: unknown, index) => {
    const number = numberIn(entry, `${where}[${index}]`, -100_000, 100_000);
    return Number.isInteger(number) ? number : refuse(`"${where}[${index}]" has to be a whole number`);
  });
}

function words(value: unknown, where: string, most: number, check: (entry: unknown, at: string) => string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > most) return refuse(`"${where}" has to be a list of at most ${most} entries in square brackets`);
  return value.map((entry, index) => check(entry, `${where}[${index}]`));
}

function turns(value: unknown): ProfileTurns | null {
  if (value === undefined) return null;
  const source = group(value, 'turns', ['bankLimitDeg', 'turnRateLimit', 'rollRateDegPerSec', 'bankPerDegree']);
  const given = (key: keyof ProfileTurns, low: number, high: number): number => (source[key] === undefined ? STOCK_TURNS[key] : numberIn(source[key], `turns.${key}`, low, high));
  const turnRateLimit = source['turnRateLimit'] === 0 ? 0 : given('turnRateLimit', 0.5, 8);
  return { bankLimitDeg: given('bankLimitDeg', 5, 45), turnRateLimit, rollRateDegPerSec: given('rollRateDegPerSec', 1, 30), bankPerDegree: given('bankPerDegree', 0.2, 5) };
}

function xplaneBug(bug: unknown, autopilot: unknown): XPlaneBug {
  const stock = STOCK_XPLANE.bug;
  const dataref = (value: unknown, where: string): string => text(value, where, DATAREF_PATTERN, 'the name of a dataref, such as sim/cockpit2/autopilot/heading_dial_deg_mag_pilot');
  let made: XPlaneBug = { ...stock };
  if (bug !== undefined) {
    const source = group(bug, 'headingBug', ['set', 'read', 'steps']);
    const set = dataref(source['set'], 'headingBug.set');
    // Read back where it was written, unless the profile says otherwise. Null says that the aircraft does not show its bug.
    const read = source['read'] === undefined ? set : source['read'] === null ? null : dataref(source['read'], 'headingBug.read');
    made = { ...made, set, read, steps: steps(source['steps'], 'headingBug.steps', 'fractional') };
  }
  if (autopilot !== undefined) {
    const source = group(autopilot, 'autopilot', ['engaged', 'headingMode']);
    if (source['engaged'] !== undefined) made.engaged = source['engaged'] === null ? null : dataref(source['engaged'], 'autopilot.engaged');
    if (source['headingMode'] !== undefined) {
      if (source['headingMode'] === null) {
        made.headingMode = null;
      } else {
        const mode = group(source['headingMode'], 'autopilot.headingMode', ['dataref', 'on']);
        made.headingMode = { dataref: dataref(mode['dataref'], 'autopilot.headingMode.dataref'), on: modeValues(mode['on'], 'autopilot.headingMode.on') };
      }
    }
  }
  return made;
}

function msfsBug(bug: unknown, autopilot: unknown): MsfsBug {
  const stock = STOCK_MSFS.bug;
  let made: MsfsBug = { ...stock };
  if (bug !== undefined) {
    const source = group(bug, 'headingBug', ['set', 'read', 'steps']);
    const how = group(source['set'], 'headingBug.set', ['event', 'unit', 'index', 'variable', 'units']);
    let set: MsfsBugSet;
    let usual: BugSteps;
    if (how['event'] !== undefined) {
      if (how['variable'] !== undefined || how['units'] !== undefined) return refuse('"headingBug.set" names an event or a variable, not both');
      const unit = how['unit'] ?? 'degrees';
      if (unit !== 'degrees' && unit !== 'ex1') return refuse('"headingBug.set.unit" is "degrees" (whole degrees) or "ex1" (16384ths of a circle)');
      const index = how['index'] === undefined || how['index'] === null ? null : numberIn(how['index'], 'headingBug.set.index', 0, 8);
      if (index !== null && !Number.isInteger(index)) return refuse('"headingBug.set.index" has to be a whole number');
      set = { event: text(how['event'], 'headingBug.set.event', EVENT_PATTERN, 'the name of an event, such as HEADING_BUG_SET or A32NX.FCU_HDG_SET'), unit, index };
      usual = unit === 'ex1' ? 'fractional' : 'whole-degrees';
    } else if (how['variable'] !== undefined) {
      if (how['unit'] !== undefined || how['index'] !== undefined) return refuse('"headingBug.set" names an event or a variable, not both');
      set = msfsVariable({ variable: how['variable'], units: how['units'] ?? 'degrees' }, 'headingBug.set');
      usual = 'fractional';
    } else {
      return refuse('"headingBug.set" has to name an "event" or a "variable"');
    }
    const stepsNow = steps(source['steps'], 'headingBug.steps', usual);
    // An event that carries whole degrees has no way to carry a fraction.
    if ('event' in set && set.unit === 'degrees' && stepsNow === 'fractional') return refuse('"headingBug.steps" cannot be "fractional" for an event that takes whole degrees');
    // The bug is read back from the stock variable unless the profile says otherwise. Null says that the aircraft does not show its bug.
    const read = source['read'] === undefined ? ('variable' in set ? { ...set } : stock.read) : source['read'] === null ? null : msfsVariable(source['read'], 'headingBug.read');
    made = { ...made, set, read, steps: stepsNow };
  }
  if (autopilot !== undefined) {
    const source = group(autopilot, 'autopilot', ['engaged', 'headingMode']);
    if (source['engaged'] !== undefined) made.engaged = source['engaged'] === null ? null : msfsVariable(source['engaged'], 'autopilot.engaged');
    if (source['headingMode'] !== undefined) {
      if (source['headingMode'] === null) {
        made.headingMode = null;
      } else {
        const mode = group(source['headingMode'], 'autopilot.headingMode', ['variable', 'units', 'on']);
        made.headingMode = {
          ...msfsVariable({ variable: mode['variable'], ...(mode['units'] === undefined ? {} : { units: mode['units'] }) }, 'autopilot.headingMode'),
          on: mode['on'] === undefined ? null : modeValues(mode['on'], 'autopilot.headingMode.on'),
        };
      }
    }
  }
  return made;
}

/** Null, or left out: the two things that a profile can say of what FSUIPC shows. */
function shown(source: Record<string, unknown>, key: string, where: string, otherwise: 'table' | null): 'table' | null {
  if (source[key] === undefined) return otherwise;
  return source[key] === null ? null : refuse(`"${where}" can only be null, for an aircraft that does not use the simulator\u2019s own; left out, it is read where FSUIPC has it`);
}

function fsuipcBug(bug: unknown, autopilot: unknown): FsuipcBug {
  let made: FsuipcBug = { ...STOCK_FSUIPC.bug };
  if (bug !== undefined) {
    const source = group(bug, 'headingBug', ['set', 'read', 'steps']);
    if (source['set'] !== undefined) {
      const control = group(source['set'], 'headingBug.set', ['control'])['control'];
      if (control !== HEADING_BUG_CONTROL) return refuse(`"headingBug.set.control" can only be ${HEADING_BUG_CONTROL}, the simulator\u2019s own control for the heading bug`);
      made = { ...made, set: { control } };
    }
    if (steps(source['steps'], 'headingBug.steps', 'whole-degrees') === 'fractional') return refuse('"headingBug.steps" cannot be "fractional" through FSUIPC: it sets whole degrees');
    made = { ...made, read: shown(source, 'read', 'headingBug.read', made.read) };
  }
  if (autopilot !== undefined) {
    const source = group(autopilot, 'autopilot', ['engaged', 'headingMode']);
    made = { ...made, engaged: shown(source, 'engaged', 'autopilot.engaged', made.engaged), headingMode: shown(source, 'headingMode', 'autopilot.headingMode', made.headingMode) };
  }
  return made;
}

/**
 * Check what a profile file holds, already parsed from JSON, and make the profile of it. `file` is
 * the file's name, which gives the profile its id. Whatever is wrong is said in one plain sentence
 * that names the place: the file's author reads it on the steering panel.
 */
export function checkProfile(value: unknown, file: string): ProfileCheck {
  try {
    if (!isProfileFileName(file)) refuse('the file\u2019s name has to be letters, digits, dots, hyphens and underscores, and end in .json');
    const source = group(value, '', ['format', 'version', 'name', 'simulator', 'aircraft', 'headingBug', 'autopilot', 'turns', 'notes']);
    if (source['format'] !== PROFILE_FORMAT) refuse(`"format" has to be "${PROFILE_FORMAT}"`);
    if (source['version'] !== PROFILE_VERSION) refuse(`"version" has to be ${PROFILE_VERSION}: this is not a profile this version of the program reads`);
    // A name is shown on the panel, as text. What cannot be shown is not a name.
    const name = text(source['name'], 'name', /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]{1,60}$/, 'a name of 1 to 60 characters').trim();
    if (name === '') refuse('"name" has to be a name of 1 to 60 characters');
    const simulator = source['simulator'];
    if (simulator !== 'xplane' && simulator !== 'msfs' && simulator !== 'fsuipc') return refuse('"simulator" is "xplane", "msfs" or "fsuipc"');
    if (source['notes'] !== undefined && (typeof source['notes'] !== 'string' || source['notes'].length > 2000)) refuse('"notes" has to be text of at most 2000 characters');

    const aircraft = source['aircraft'] === undefined ? {} : group(source['aircraft'], 'aircraft', ['title', 'type']);
    const titles = words(aircraft['title'], 'aircraft.title', 8, (entry, at) => text(entry, at, /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]{2,80}$/, 'part of an aircraft\u2019s name, 2 to 80 characters').trim().toLowerCase());
    if (titles.some((title) => title.length < 2)) refuse('"aircraft.title" entries have to be at least two characters without the spaces around them');
    const types = words(aircraft['type'], 'aircraft.type', 16, (entry, at) => text(entry, at, TYPE_PATTERN, 'a type designator of 2 to 8 letters and digits, such as B738').toUpperCase());

    const common = { id: profileFileId(file), name, file, titles, types, turns: turns(source['turns']) };
    const profile: AircraftProfile =
      simulator === 'xplane'
        ? { ...common, simulator, bug: xplaneBug(source['headingBug'], source['autopilot']) }
        : simulator === 'msfs'
          ? { ...common, simulator, bug: msfsBug(source['headingBug'], source['autopilot']) }
          : { ...common, simulator, bug: fsuipcBug(source['headingBug'], source['autopilot']) };
    return { ok: true, profile };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, reason: error.message };
    throw error;
  }
}

// --------------------------------------------------------------- choosing

/** What the simulator says of the aircraft that is loaded. */
export interface AircraftSeen {
  title: string | null;
  type: string | null;
}

/** Why a profile is the one in use: the user picked it, it names this aircraft, or no profile names this aircraft. */
export type ProfileChosenBy = 'hand' | 'aircraft' | 'stock';

/** How well a profile fits the aircraft: 0 if it does not, more for a profile that asks for more. */
function fit(profile: AircraftProfile, aircraft: AircraftSeen): number {
  const { titles, types } = profile;
  if (titles.length === 0 && types.length === 0) return 0;
  const title = aircraft.title?.toLowerCase() ?? null;
  const type = aircraft.type?.toUpperCase() ?? null;
  // Everything the profile asks for has to hold. An aircraft whose name the simulator does not give cannot be told by its name.
  const named = titles.length === 0 ? 0 : title === null ? -1 : Math.max(-1, ...titles.filter((part) => title.includes(part)).map((part) => part.length));
  if (named < 0) return 0;
  if (types.length > 0 && (type === null || !types.includes(type))) return 0;
  // A profile that names the aircraft comes before one that only names its type, a file before what is built in,
  // and of two names found in the aircraft's, the longer says more.
  return (titles.length > 0 ? 2000 : 0) + (types.length > 0 ? 1000 : 0) + (profile.file !== null ? 500 : 0) + Math.min(named, 400);
}

/**
 * The profile to use for an aircraft: the one the user picked, if it is one for this simulator;
 * otherwise the one that fits the aircraft best; otherwise the simulator's stock profile.
 */
export function selectProfile(
  book: readonly AircraftProfile[],
  simulator: ProfileSimulator,
  aircraft: AircraftSeen,
  byHand: string | null,
): { profile: AircraftProfile; by: ProfileChosenBy } {
  const picked = byHand === null ? undefined : book.find((profile) => profile.id === byHand && profile.simulator === simulator);
  if (picked !== undefined) return { profile: picked, by: 'hand' };
  let best: AircraftProfile | null = null;
  let bestFit = 0;
  for (const profile of book) {
    if (profile.simulator !== simulator) continue;
    const fits = fit(profile, aircraft);
    // Of two that fit alike, the first in the book stays: the book is in a fixed order.
    if (fits > bestFit) {
      best = profile;
      bestFit = fits;
    }
  }
  return best === null ? { profile: stockProfile(simulator), by: 'stock' } : { profile: best, by: 'aircraft' };
}

/** True if two profiles say the same of the same aircraft, whether or not they are one object: a file read again gives a new one. */
export function sameProfile(a: AircraftProfile, b: AircraftProfile): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/** In a few words how a profile sets the heading bug, for the steering panel. */
export function describeBug(profile: AircraftProfile): string {
  const fine = profile.bug.steps === 'fractional' ? 'in tenths of a degree' : 'in whole degrees';
  if (profile.simulator === 'xplane') return `dataref ${profile.bug.set}, ${fine}`;
  if (profile.simulator === 'fsuipc') return `${profile.bug.set === 'table' ? 'FSUIPC offset 07CC' : `control ${profile.bug.set.control}`}, ${fine}`;
  const set = profile.bug.set;
  if ('event' in set) return `event ${set.event}${set.index === null ? '' : `, slot ${set.index}`}, ${fine}`;
  return `variable ${set.variable}, ${fine}`;
}

/** Every name a profile has the link ask the simulator for or send to it, for the log. */
export function namesOf(profile: AircraftProfile): string[] {
  const names: Array<string | null> = [];
  if (profile.simulator === 'xplane') {
    names.push(profile.bug.set, profile.bug.read, profile.bug.engaged, profile.bug.headingMode?.dataref ?? null);
  } else if (profile.simulator === 'fsuipc') {
    const { set, read, engaged, headingMode } = profile.bug;
    names.push(set === 'table' ? 'offset 07CC' : `control ${set.control}`, read && 'offset 07CC', engaged && 'offset 07BC', headingMode && 'offset 07C8');
  } else {
    const set = profile.bug.set;
    names.push('event' in set ? set.event : set.variable, profile.bug.read?.variable ?? null, profile.bug.engaged?.variable ?? null, profile.bug.headingMode?.variable ?? null);
  }
  return [...new Set(names.filter((name): name is string => name !== null))];
}

// --------------------------------------------------------------- the panel

/** What the steering panel shows of the profiles. */
export interface ProfilePanelState {
  /** The profile in use and why it is the one. Null while there is no simulator that a profile applies to. */
  inUse: { id: string; name: string; by: ProfileChosenBy; how: string; readBack: boolean } | null;
  /** The profile the user picked by hand, whether or not it applies to the simulator in use. Null: the aircraft decides. */
  byHand: string | null;
  /** The profiles for the simulator in use, the stock one first. */
  choices: Array<{ id: string; name: string; file: string | null }>;
  /** Files in the profiles folder that could not be used, and why. */
  problems: Array<{ file: string; reason: string }>;
  /** Whether there is a folder that profile files are read from here. */
  hasFolder: boolean;
}

export const NO_PROFILES: ProfilePanelState = Object.freeze({ inUse: null, byHand: null, choices: [], problems: [], hasFolder: false });
