/**
 * Put a new file in the place of an old one, in one step.
 *
 * What the user cannot make again (stored flight plans, settings, the map
 * display's memory) is written to a temporary file, which then takes the place
 * of the real one. A rename does that, and nobody ever sees half a file.
 *
 * Windows refuses the rename for as long as anybody has the old file open: a
 * virus scanner, a backup, an editor, a second program that reads it. That is
 * over in a moment, so the rename is tried again for a while. Without that the
 * last change before the program ends would be lost, and nothing would be
 * written until the next one.
 *
 * Everywhere else a rename that is refused stays refused, and is said at once.
 */

import { rename } from 'node:fs/promises';

/** How long the rename is tried again, in milliseconds, and the longest wait between two attempts. */
export const REPLACE_PATIENCE_MS = 2000;
const LONGEST_WAIT_MS = 100;

/** What Windows says of a file that somebody has open. */
const IN_USE: ReadonlySet<string> = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** For tests: another computer than this one, and another way to rename. */
export interface ReplaceOptions {
  platform?: NodeJS.Platform;
  rename?(from: string, to: string): Promise<void>;
  patienceMs?: number;
}

/** Rename `from` to `to`, which may be there already. Rejects with the last refusal when patience is at its end. */
export async function replaceFile(from: string, to: string, options: ReplaceOptions = {}): Promise<void> {
  const move = options.rename ?? rename;
  const waits = (options.platform ?? process.platform) === 'win32';
  const until = performance.now() + (options.patienceMs ?? REPLACE_PATIENCE_MS);
  for (let wait = 5; ; wait = Math.min(2 * wait, LONGEST_WAIT_MS)) {
    try {
      await move(from, to);
      return;
    } catch (error) {
      const inUse = IN_USE.has((error as NodeJS.ErrnoException).code ?? '');
      if (!waits || !inUse || performance.now() >= until) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}
