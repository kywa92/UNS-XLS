#!/usr/bin/env node
/**
 * What a recorded flight shows: whether the unit held the aircraft to its legs,
 * whether the aircraft took the heading bug, and how its autopilot turns.
 *
 *   node tools/flight-report.mjs                    the newest recording in dist/recordings
 *   node tools/flight-report.mjs <recording>        that one
 *   node tools/flight-report.mjs <recording> --profile=<file.json>
 *                                    also write the aircraft profile that the flight calls for, if it
 *                                    calls for one. An existing file is not overwritten.
 *   node tools/flight-report.mjs <recording> --json the figures, for a program to read
 *
 * Fly with a recording running, then run this. Nothing leaves this computer.
 */

import { createReadStream } from 'node:fs';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { FlightReportReader, suggestedProfile } = await import('../src/host/flight-report.ts');
const { reportText } = await import('../src/host/flight-report-text.ts');

/** The newest recording of the browser version's folder, or null. */
async function newest() {
  const folder = path.join(root, 'dist', 'recordings');
  const names = (await readdir(folder).catch(() => [])).filter((name) => name.endsWith('.jsonl'));
  const files = await Promise.all(names.map(async (name) => ({ file: path.join(folder, name), at: (await stat(path.join(folder, name))).mtimeMs })));
  return files.sort((a, b) => b.at - a.at)[0]?.file ?? null;
}

const given = process.argv.slice(2);
const unknown = given.find((argument) => argument.startsWith('--') && argument !== '--json' && !argument.startsWith('--profile='));
if (unknown !== undefined) {
  console.error(`${unknown} is not something this tool knows. It takes a recording, --json and --profile=<file.json>.`);
  process.exit(1);
}
const file = given.find((argument) => !argument.startsWith('--')) ?? (await newest());
if (file === null) {
  console.error('There is no recording in dist/recordings. Record a flight (node tools/lite.mjs --sim=auto --record), or name the file. The desktop application keeps its recordings in a folder of its own: Simulator > Show Recordings Folder opens it.');
  process.exit(1);
}

const reader = new FlightReportReader();
try {
  for await (const line of createInterface({ input: createReadStream(path.resolve(file), 'utf8'), crlfDelay: Infinity })) reader.take(line);
} catch (error) {
  console.error(`${path.basename(file)} could not be read: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
let report;
try {
  report = reader.report();
} catch (error) {
  console.error(`${path.basename(file)} could not be read: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

/** JSON leaves characters as they are that a terminal would act on, and what a recording names its simulator is not to be trusted. */
const forTerminal = (json) => json.replace(/[\u007f-\u009f\u2028\u2029]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);

if (given.includes('--json')) console.log(forTerminal(JSON.stringify(report, null, 2)));
else console.log(`${path.basename(file)}\n${reportText(report).join('\n')}`);

const wanted = given.find((argument) => argument.startsWith('--profile='))?.slice('--profile='.length);
if (wanted !== undefined) {
  const profiles = report.aircraft.map((aircraft) => suggestedProfile(report, aircraft)).filter((profile) => profile !== null);
  const profile = profiles.at(-1);
  if (profile === undefined) {
    console.error('\nNo profile was written: the flight calls for none.');
  } else {
    try {
      // The profiles folder of the browser version is not there until somebody makes it.
      await mkdir(path.dirname(path.resolve(wanted)), { recursive: true });
      await writeFile(path.resolve(wanted), `${JSON.stringify(profile, null, 2)}\n`, { flag: 'wx' });
      console.error(`\nThe profile "${profile.name}" was written to ${path.resolve(wanted)}.`);
    } catch (error) {
      console.error(`\nThe profile could not be written: ${error.code === 'EEXIST' ? 'there is a file of that name already' : error.message}.`);
      process.exitCode = 1;
    }
  }
}
