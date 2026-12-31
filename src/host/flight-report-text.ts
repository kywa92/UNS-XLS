/**
 * What a recorded flight shows (flight-report.ts), in words: what
 * tools/flight-report.mjs prints.
 *
 * It is written for whoever has just flown the bench session and wants to know
 * whether it came out well, and for whoever tunes the unit from it afterwards:
 * the three numbers that are asked for first, then what they are made of, and
 * last what to do. Text that came out of the file is rid of what a terminal
 * would act on.
 */

import { DEFAULT_TURN_PROFILE, turnBankDeg } from '../core/guidance/turn.ts';
import type { AircraftReport, FlightReport, NotJudged, Verdict } from './flight-report.ts';
import { ALIKE_NM, BEYOND_LIMIT_NM, JUDGED_FROM_DEG, JUDGED_FROM_KT, JUDGED_UP_TO_KT, rightAngleLeadNm, STRAIGHT_LIMIT_NM, suggestedProfile, turnsForFile } from './flight-report.ts';

/** Text from the file, as a terminal may have it. */
function shown(text: string | null | undefined, most: number = 100): string {
  const clean = (text ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, '?');
  return clean.length > most ? `${clean.slice(0, most - 3)}...` : clean;
}

/** A moment of the recording: minutes and seconds from its start. */
function clock(t: number): string {
  const seconds = Math.round(t / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** How long something took, in milliseconds. The moments of a recording are a twentieth of a second apart: less than two of them is no figure. */
function took(ms: number): string {
  return ms < 100 ? 'less than 0.1 s' : `${(ms / 1000).toFixed(1)} s`;
}

function plural(count: number, one: string, more: string = `${one}s`): string {
  return `${count} ${count === 1 ? one : more}`;
}

const VERDICTS: Readonly<Record<Verdict, string>> = { met: 'MET', missed: 'MISSED', 'not-flown': 'not flown' };
/** Why a leg or a turn does not count for the three numbers. */
const NOT_JUDGED: Readonly<Record<NotJudged, string>> = {
  'not-steered': 'not judged: the unit did not steer into it',
  'by-hand': 'not judged: the leg was changed by hand',
  beside: 'not judged: the new leg is a course that does not begin at the waypoint',
  fast: `not judged: faster than ${JUDGED_UP_TO_KT} knots`,
  'turns-back': 'not judged: a turn this large begins at the waypoint',
  'short-leg': 'not judged: a leg is too short for it at this speed',
  'off-leg': 'not judged: the aircraft was not on the leg before it',
  'other-time': 'not judged: the simulator did not run at its usual speed',
  'cut-short': 'not judged: it ended before the aircraft was on the new leg',
};

/** One after the other, and not all in one call: a file can have been made to hold more legs than a call takes. */
function append(lines: string[], more: readonly string[]): void {
  for (const line of more) lines.push(line);
}

/** The columns that hold words and not figures, by their headings. A note has no heading. */
const WORDS: readonly string[] = ['at', 'leg', 'waypoint', ''];

/** Columns of text, each as wide as its widest entry, under their headings: words stand to the left in their column, figures to the right. */
function table(rows: ReadonlyArray<readonly string[]>): string[] {
  const widths = rows.reduce<number[]>((most, row) => row.map((entry, i) => Math.max(most[i] ?? 0, entry.length)), []);
  const words = (rows[0] ?? []).map((heading) => WORDS.includes(heading));
  return rows.map((row) => `  ${row.map((entry, i) => (words[i] === true ? entry.padEnd(widths[i] ?? 0) : entry.padStart(widths[i] ?? 0))).join('   ')}`.trimEnd());
}

function acceptanceText({ acceptance }: AircraftReport): string[] {
  const { straight, corners, hand } = acceptance;
  const [slow, fast] = [corners.slowestKt?.toFixed(0) ?? '', corners.fastestKt?.toFixed(0) ?? ''];
  const turns = `${plural(corners.turns, 'turn')} of up to ${(corners.largestDeg ?? 0).toFixed(0)}° at ${slow === fast ? slow : `${slow} to ${fast}`} knots`;
  const wanted = `a turn from leg to leg of ${JUDGED_FROM_DEG}° or more, at ${JUDGED_FROM_KT} to ${JUDGED_UP_TO_KT} knots`;
  const rows = [
    [`Within ${STRAIGHT_LIMIT_NM} NM of a straight leg`, VERDICTS[straight.verdict], straight.worstNm === null ? 'the unit has to steer along a leg for a minute after the aircraft is on it' : `at worst ${straight.worstNm.toFixed(3)} NM, on ${plural(straight.legs, 'leg')}, ${straight.minutes.toFixed(1)} minutes in all`],
    [`No more than ${BEYOND_LIMIT_NM} NM beyond a new leg`, VERDICTS[corners.verdict], corners.worstNm === null ? `the unit has to steer through ${wanted}` : `${corners.verdict === 'not-flown' ? 'so far ' : ''}at worst ${corners.worstNm.toFixed(3)} NM, in ${turns}${corners.verdict === 'not-flown' ? `; it takes ${wanted}` : ''}`],
    ['A hand on the bug ends the steering', VERDICTS[hand.verdict], hand.times === 0 ? 'turn the heading bug by hand while the unit steers, and leave it there' : `${plural(hand.times, 'time')}${hand.longestSeconds === null ? '' : `, ${hand.longestSeconds.toFixed(1)} s after the simulator showed it moved, at the most`}. Each should have been yours`],
  ];
  const wide = [Math.max(...rows.map(([what]) => what?.length ?? 0)), 9];
  return ['WHAT THE TUNING HAS TO MEET', ...rows.map(([what, verdict, how]) => `  ${(what ?? '').padEnd(wide[0] ?? 0)}   ${(verdict ?? '').padEnd(wide[1] ?? 0)}   ${how}`)];
}

function bugText({ bug, profiles }: AircraftReport): string[] {
  const lines = ['THE HEADING BUG'];
  for (const { name, how, by, fault } of profiles) {
    lines.push(`  By the profile "${shown(name)}": ${shown(how)}${by === 'hand' ? ', picked by hand' : by === 'aircraft' ? ', chosen for this aircraft' : ''}.${fault === null ? '' : ` The link says: ${shown(fault, 200)}.`}`);
  }
  for (const { t, verdict, tookMs, profile } of bug.tests) {
    const by = profile === null ? '' : ` by "${shown(profile)}"`;
    const what =
      verdict === 'taken' ? `taken${tookMs === null ? '' : `, shown after ${took(tookMs)}`}. Did you see it move in the cockpit? The recording cannot tell` :
      verdict === 'not-taken' ? 'NOT taken' : 'the simulator does not say where the bug is';
    lines.push(`  ${clock(t)}  tried${by}: ${what}.`);
  }
  if (bug.commands > 0) {
    const { shownAfterMs } = bug;
    const after = shownAfterMs === null ? 'None stood alone for long enough to tell how soon the simulator shows it.' : `The simulator showed the bug where the unit put it after ${took(shownAfterMs.median)}${shownAfterMs.most > shownAfterMs.median + 50 ? `, at times after ${took(shownAfterMs.most)}` : ''} (measured on ${plural(shownAfterMs.count, 'command')} that stood alone).`;
    lines.push(`  The unit moved it ${plural(bug.commands, 'time')}. ${after}`);
  }
  if (bug.neverShown > 0) lines.push(`  ${plural(bug.neverShown, 'command')} never shown, though nothing followed for three seconds: lost on the way, or not taken.`);
  if (bug.keeps === 'whole-degrees') lines.push('  The aircraft keeps whole degrees of the tenths that the unit asks for. That is allowed for.');
  if (bug.keeps === 'tenths') lines.push('  The aircraft keeps the tenths of a degree that the unit asks for.');
  for (const { t, why, afterSeconds } of bug.letGo) {
    lines.push(`  ${clock(t)}  the unit let go: ${why === 'bug-moved' ? 'the bug was moved by hand' : 'the aircraft did not take the bug'}${afterSeconds === null ? '' : `, ${afterSeconds.toFixed(1)} s after it was seen elsewhere`}.${why === 'bug-moved' ? ' If no hand touched it, that is a fault.' : ''}`);
  }
  if (lines.length === 1) lines.push('  Nothing was asked of it.');
  return lines;
}

function turnsText({ turns, autopilot, saidLimit, modeSaid }: AircraftReport): string[] {
  const lines = ['HOW THE AUTOPILOT TURNS IN HEADING MODE'];
  if (!modeSaid) lines.push('  This aircraft does not say whether its autopilot is in heading mode. Its turns while the unit steered it are taken for turns in heading mode.');
  if (turns.length === 0) return [...lines, '  No turn of twenty degrees or more was flown in heading mode.'];
  append(
    lines,
    table([
      ['at', 'bug by', 'knots', 'turned', 'bank', 'rolls', 'per degree', 'off by', ''],
      ...turns.map(({ t, by, fit, telling, simSpeed }) => [
        clock(t), by === 'unit' ? 'the unit' : 'hand', fit.tasKt.toFixed(0), `${fit.turnedDeg.toFixed(0)}°`,
        fit.limitSeen ? `${fit.bankDeg.toFixed(1)}°` : `over ${fit.steepestDeg.toFixed(0)}°`, `${fit.rollRateDegPerSec.toFixed(1)}°/s`,
        fit.gainSeen ? `${fit.bankPerDegree.toFixed(2)}°` : 'not seen', `${fit.bankErrorDeg.toFixed(1)}°, ${fit.headingErrorDeg.toFixed(1)}°`,
        telling ? '' : simSpeed !== null && (simSpeed < 0.85 || simSpeed > 1.15) ? `left out: ${simSpeed.toFixed(1)} times the usual speed` : 'left out: too rough to say',
      ]),
    ]),
  );
  lines.push('  (bank: the most it uses. per degree: the bank for each degree left to turn. off by: how far the same turn on paper is from the one flown, in bank and heading.)');
  if (autopilot === null) return [...lines, '  None of them says how it turns.'];
  const { profile, tasKt } = autopilot;
  const bank = turnBankDeg(tasKt, profile);
  lines.push(
    `  In all: ${bank.toFixed(1)}° of bank at ${tasKt.toFixed(0)} knots, rolled on at ${profile.rollRateDegPerSec.toFixed(1)}° a second and taken off from ${(bank / profile.bankPerDegree).toFixed(0)}° before the bug.` +
      (profile === DEFAULT_TURN_PROFILE ? ' That is what the unit takes an unknown aircraft for.' : ''),
  );
  if (profile !== DEFAULT_TURN_PROFILE) {
    const [should, usual] = [rightAngleLeadNm(tasKt, profile), rightAngleLeadNm(tasKt, DEFAULT_TURN_PROFILE)];
    lines.push(
      `  A right-angle turn at that speed has to begin ${should.toFixed(1)} NM before the waypoint. For an unknown aircraft the unit begins it at ${usual.toFixed(1)} NM: ` +
        (should > usual + ALIKE_NM ? 'the first turn of a flight may come out wide, unless the aircraft has turned in heading mode before it or has a profile.' : 'near enough.'),
    );
  }
  if (saidLimit !== null) {
    lines.push(
      `  The simulator gives ${saidLimit.saidDeg.toFixed(1)}° as its autopilot's limit. ` +
        (saidLimit.right ? `That is what this aircraft uses (seen in ${plural(saidLimit.turns, 'turn')}).` : `This aircraft used ${saidLimit.usedDeg.toFixed(1)}°: its autopilot goes by something else, and the figure is not to be relied on.`),
    );
  }
  return lines;
}

/** What was flown and is not measured, in words: `2 arcs, 1 procedure turn`. Nothing where there was none. */
function curvedText({ curved }: AircraftReport): string[] {
  const flown = [
    curved.arc > 0 ? plural(curved.arc, 'arc') : null,
    curved['procedure-turn'] > 0 ? plural(curved['procedure-turn'], 'procedure turn') : null,
    curved.hold > 0 ? plural(curved.hold, 'holding pattern') : null,
    curved.heading > 0 ? plural(curved.heading, 'stretch on a typed heading', 'stretches on typed headings') : null,
    curved.beside > 0 ? plural(curved.beside, 'stretch beside a leg', 'stretches beside legs') : null,
  ].filter((part) => part !== null);
  return flown.length === 0 ? [] : [`  Also flown, and not measured here: ${flown.join(', ')}. The numbers are for straight legs and the turns between them.`];
}

function legsText(aircraft: AircraftReport, hasLegs: boolean): string[] {
  const { legs, corners } = aircraft;
  if (!hasLegs) return ['THE LEGS', '  This recording does not say which leg was flown. It was made by a UNS-XLS that did not write that down yet.'];
  const lines: string[] = [];
  if (corners.length > 0) {
    lines.push('THE TURNS FROM LEG TO LEG');
    append(
      lines,
      table([
        ['at', 'waypoint', 'turn', 'knots', 'begun before it', 'after the alert', 'beyond the new leg', 'on it after', 'bank expected', 'used', ''],
        ...corners.map(({ t, at, turnDeg, groundSpeedKt, leadNm, alertSeconds, notJudged, beyondNm, onLegAfterSeconds, reckonedBankDeg, usedBankDeg }) => [
          clock(t), shown(at, 12), `${Math.abs(turnDeg).toFixed(0)}° ${turnDeg < 0 ? 'left' : 'right'}`, groundSpeedKt.toFixed(0), `${leadNm.toFixed(2)} NM`, alertSeconds === null ? '-' : `${alertSeconds.toFixed(0)} s`,
          beyondNm === null ? '-' : `${beyondNm.toFixed(3)} NM`, onLegAfterSeconds === null ? '-' : `${onLegAfterSeconds.toFixed(0)} s`,
          reckonedBankDeg === null ? '-' : `${reckonedBankDeg.toFixed(1)}°`, usedBankDeg === null ? '-' : `${usedBankDeg.toFixed(1)}°`,
          notJudged === null ? '' : NOT_JUDGED[notJudged],
        ]),
      ]),
    );
    lines.push('');
  }
  lines.push('THE LEGS THE UNIT STEERED ALONG');
  if (legs.length === 0) return [...lines, '  None.', ...curvedText(aircraft)];
  append(
    lines,
    table([
      ['at', 'leg', 'began off it', 'on it after', 'then for', 'farthest off', 'usually', 'bug moved', 'to and fro', ''],
      ...legs.map((leg) => [
        clock(leg.t), `${shown(leg.from ?? (leg.typed ? 'course' : 'direct'), 12)} to ${shown(leg.to, 12)}`, `${Math.abs(leg.beganNm).toFixed(2)} NM ${leg.beganNm < 0 ? 'left' : 'right'}`,
        leg.onLegAfterSeconds === null ? 'never' : `${leg.onLegAfterSeconds.toFixed(0)} s`, clock(leg.straightSeconds * 1000), leg.worstNm === null ? '-' : `${leg.worstNm.toFixed(3)} NM`, leg.usualNm === null ? '-' : `${leg.usualNm.toFixed(3)} NM`,
        leg.commandsPerMinute === null ? '-' : `${leg.commandsPerMinute.toFixed(0)} a minute`, leg.reversalsPerMinute === null ? '-' : `${leg.reversalsPerMinute.toFixed(0)} a minute`,
        leg.notJudged === null ? '' : NOT_JUDGED[leg.notJudged],
      ]),
    ]),
  );
  append(lines, curvedText(aircraft));
  return lines;
}

function windText({ wind }: AircraftReport): string[] {
  if (wind === null) return [];
  const lines = ['THE WIND', `  In ${(wind.seconds / 60).toFixed(1)} minutes of level flight the simulator reported ${wind.windKt.toFixed(0)} knots. The aircraft moved over the ground as in that wind, to within ${wind.offKt.toFixed(1)} knots.`];
  if (wind.windKt >= 5 && wind.offKt > wind.windKt * 1.5) lines.push('  THAT IS THE WRONG WAY ROUND: a wind taken from the wrong side is off by twice its strength.');
  else if (wind.offKt > 5) lines.push('  That is a lot: the wind, the airspeed or the heading is not what it is taken for.');
  if (wind.windKt < 5) lines.push('  With so little wind that says nothing of the side it is taken from: fly once with twenty knots across the leg.');
  return lines;
}

function adviceText(report: FlightReport, aircraft: AircraftReport): string[] {
  const { acceptance, bug } = aircraft;
  const lines: string[] = [];
  const profile = suggestedProfile(report, aircraft);
  if ([acceptance.straight, acceptance.corners].some(({ verdict }) => verdict === 'missed')) lines.push('  A number was missed. Keep this recording: the tuning is done from it.');
  for (const { at, beyondNm, notJudged, reckonedBankDeg, usedBankDeg, reckonedLevelDeg, usedLevelDeg, lateNm } of aircraft.corners) {
    if (beyondNm === null || beyondNm <= BEYOND_LIMIT_NM || notJudged !== null) continue;
    const degrees = (value: number | null): string => `${(value ?? 0).toFixed(0)}°`;
    lines.push(
      lateNm !== null && lateNm > ALIKE_NM
        ? `  The turn at ${shown(at, 12)} came out wide because it began ${lateNm.toFixed(1)} NM too late: the unit expected ${degrees(reckonedBankDeg)} of bank, taken off from ${degrees(reckonedLevelDeg)} before the bug, and the aircraft used ${degrees(usedBankDeg)}, taken off from ${degrees(usedLevelDeg)}. With a profile the unit knows that beforehand.`
        : `  The turn at ${shown(at, 12)} came out wide${lateNm === null ? '' : ', though the aircraft turned as the unit expected'}: the reason has to be looked for in the recording.`,
    );
  }
  if (bug.tests.length > 0 && bug.tests.every(({ verdict }) => verdict !== 'taken')) lines.push('  The aircraft took the heading bug by none of the profiles that were tried. It needs one of its own: which event, variable or dataref its panel listens to is what has to be found out.');
  const open = [acceptance.straight, acceptance.corners, acceptance.hand].filter(({ verdict }) => verdict === 'not-flown').length;
  if (open === 3) lines.push('  None of the three numbers has been flown yet.');
  else if (open > 0) lines.push(`  ${plural(open, 'of the three numbers is', 'of the three numbers are')} still to be flown.`);
  if (profile !== null) {
    lines.push('  A profile for this aircraft (tools/flight-report.mjs <recording> --profile=<file> writes it):', ...JSON.stringify(profile, null, 2).split('\n').map((line) => `    ${line}`));
    if (aircraft.title !== null) lines.push('  It is for an aircraft of just this name. A word or two of the name have it chosen for other liveries as well.');
  }
  if (aircraft.profileFits === true) lines.push('  The profile in use fits: the aircraft turned as it says.');
  if (aircraft.profileFits === false) lines.push('  The profile in use does not fit: the aircraft turned otherwise than it says.');
  const own = aircraft.profiles.at(-1);
  const turns = turnsForFile(aircraft);
  if (own?.id.startsWith('file:') === true && turns !== null) lines.push(`  Put how it turned into the file of the profile in use, "${shown(own.name)}":`, `    "turns": ${JSON.stringify(turns)}`);
  if (lines.length === 0) lines.push('  Nothing: the unit flies this aircraft as it is.');
  return ['WHAT TO DO', ...lines];
}

/** The whole report, line by line. */
export function reportText(report: FlightReport): string[] {
  const { label, started, app, simulator, minutes, samplesPerSecond, longestGapMs, timesLost, pausedSeconds, damagedLines, aircraft } = report;
  const lines = [
    `Flight recorded on ${shown(started.slice(0, 16)).replace('T', ' at ')} UTC, ${minutes.toFixed(1)} minutes, from ${shown(label)}${simulator === null ? '' : ` (${shown(simulator)})`}, by UNS-XLS ${shown(app) || 'of an unknown version'}`,
    `  ${samplesPerSecond === null ? 'No samples of the aircraft' : `${samplesPerSecond.toFixed(1)} samples a second, the longest wait ${((longestGapMs ?? 0) / 1000).toFixed(1)} s`}; ` +
      `the simulator was ${timesLost === 0 ? 'never lost' : `lost ${plural(timesLost, 'time')}`}${pausedSeconds >= 1 ? `; paused for ${pausedSeconds.toFixed(0)} s` : ''}${damagedLines > 0 ? `; ${plural(damagedLines, 'line')} of the file could not be read` : ''}.`,
  ];
  if (aircraft.length === 0) lines.push('', 'There is no aircraft in it.');
  for (const one of aircraft) {
    const name = [one.title === null ? null : shown(one.title), one.type === null ? null : `type ${shown(one.type, 10)}`].filter((part) => part !== null).join(', ');
    lines.push('', `=== ${name === '' ? 'An aircraft that the simulator did not name' : name}${aircraft.length > 1 ? `, from ${clock(one.t)}, ${one.minutes.toFixed(1)} minutes` : ''}`);
    for (const part of [acceptanceText(one), bugText(one), turnsText(one), legsText(one, report.hasLegs), windText(one), adviceText(report, one)]) if (part.length > 0) append(lines, ['', ...part]);
  }
  return lines;
}
