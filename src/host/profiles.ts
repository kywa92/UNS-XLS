/**
 * Aircraft profile files: read from one folder, each checked before it is used
 * (the format and the checks are in src/core/sim/profile.ts).
 *
 * A profile file is somebody's typing, and what it names is sent to the
 * simulator. So nothing in the folder is trusted: only plain files whose names
 * end in `.json` are looked at, no file is read that is longer than a profile
 * can be, no more files are read than anyone would write, and a file that does
 * not hold up is left out with a reason that the steering panel shows. One bad
 * file never costs the others.
 *
 * Reading never fails. A folder that is not there holds no profiles.
 */

import type { Stats } from 'node:fs';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import type { AircraftProfile } from '../core/sim/profile.ts';
import { checkProfile, isProfileFileName, MAX_PROFILE_BYTES } from '../core/sim/profile.ts';

/** No more files than this are read from the folder, in the order of their names. */
export const MAX_PROFILE_FILES = 200;
/** No more than this many are reported as not usable: the panel has no room for a folder full of something else. */
export const MAX_PROFILE_PROBLEMS = 20;

export interface ProfileProblem {
  /** The file's name, cut short if it is long. Text from the disk: shown as text only. */
  file: string;
  reason: string;
}

export interface ProfileFolder {
  /** The profiles that held up, in the order of their files' names. */
  profiles: AircraftProfile[];
  problems: ProfileProblem[];
}

/** Text from the disk as it can be shown and written to the log: what cannot be shown is replaced, and it is not shown at any length. */
function shown(text: string, most: number): string {
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, '?');
  return clean.length > most ? `${clean.slice(0, most - 3)}...` : clean;
}

/** A file's name as it can be shown. */
function shownName(name: string): string {
  return shown(name, 60);
}

/** No reason is longer than this: a reason may quote the file, and goes to every display that watches and into the log. */
export const MAX_REASON_LENGTH = 300;

/** Read every profile in a folder. */
export function readProfileFolder(folder: string): ProfileFolder {
  const profiles: AircraftProfile[] = [];
  const problems: ProfileProblem[] = [];
  const problem = (file: string, reason: string): void => {
    if (problems.length < MAX_PROFILE_PROBLEMS) problems.push({ file: shownName(file), reason: shown(reason, MAX_REASON_LENGTH) });
  };

  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return { profiles, problems }; // no folder: nobody has written a profile yet
  }
  const candidates = names.filter((name) => name.toLowerCase().endsWith('.json')).sort();
  if (candidates.length > MAX_PROFILE_FILES) problem(`${candidates.length} files`, `only the first ${MAX_PROFILE_FILES} profile files of the folder are read`);

  for (const name of candidates.slice(0, MAX_PROFILE_FILES)) {
    if (!isProfileFileName(name)) {
      problem(name, 'the file\u2019s name has to be letters, digits, dots, hyphens and underscores, and end in .json');
      continue;
    }
    const file = path.join(folder, name);
    let about: Stats;
    try {
      about = statSync(file);
    } catch {
      continue; // gone since it was listed
    }
    if (!about.isFile()) continue;
    if (about.size > MAX_PROFILE_BYTES) {
      problem(name, `the file is longer than a profile can be (${MAX_PROFILE_BYTES} bytes)`);
      continue;
    }
    let value: unknown;
    try {
      // Read with a limit of its own: the file may have grown since its size was asked for.
      const text = readFileSync(file, 'utf8');
      if (Buffer.byteLength(text) > MAX_PROFILE_BYTES) {
        problem(name, `the file is longer than a profile can be (${MAX_PROFILE_BYTES} bytes)`);
        continue;
      }
      value = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    } catch (error) {
      problem(name, error instanceof SyntaxError ? `the file is not well-formed JSON (${error.message.slice(0, 120)})` : 'the file could not be read');
      continue;
    }
    const checked = checkProfile(value, name);
    if (checked.ok) profiles.push(checked.profile);
    else problem(name, checked.reason);
  }
  return { profiles, problems };
}
