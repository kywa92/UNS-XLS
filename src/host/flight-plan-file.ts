/**
 * The stored flight plans on disk: one file of JSON beside the settings.
 *
 * The document is made and read by `src/core/fpl/plans-file.ts`. Here it is kept:
 *
 * - A change is written at once. The unit has no step that saves a flight plan,
 *   so there is nothing to wait for. Changes that arrive while a write is under
 *   way are written together when it has finished.
 * - The file is written whole, to a temporary file that then takes the place of
 *   the real one, so a crash cannot leave half a file.
 * - Stored plans cannot be made again from anything. So a file that could not be
 *   read whole is never written over before a copy of it has been kept beside
 *   it (`flight-plans.unread-<time>.json`). If no copy can be kept, nothing is
 *   written for the rest of the run, and the file stays as it was found.
 */

import { copyFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { PlansDocument, PlansRead } from '../core/fpl/plans-file.ts';
import { plansDocument, readPlansDocument } from '../core/fpl/plans-file.ts';
import type { FlightPlans } from '../core/fpl/plans.ts';
import { replaceFile } from './replace-file.ts';

/**
 * A file of 56 plans of 50 waypoints is under a megabyte. Anything much larger is
 * not one of ours, and is not read into memory to find that out.
 */
export const PLANS_FILE_LIMIT = 4 * 1024 * 1024;

export interface FlightPlanFileOptions {
  /** A write failed, or was not attempted. Never called with anything that should stop the unit. */
  onError?(error: unknown): void;
  /** The time, for the name of a copy that is kept. */
  now?(): Date;
}

/** What was found in the file. */
export interface PlansLoaded extends PlansRead {
  /** Where the file as it was has been kept, when it could not be read whole. Null when it could, or when no copy could be made. */
  copy: string | null;
}

function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class FlightPlanFile {
  readonly file: string;
  private readonly onError: (error: unknown) => void;
  private readonly now: () => Date;
  /** Null until the file has been looked at. After that: whether it may be written over. */
  private writable: boolean | null = null;
  private pending: string | null = null;
  private busy = false;
  private writing: Promise<void> = Promise.resolve();

  constructor(file: string, options: FlightPlanFileOptions = {}) {
    this.file = file;
    this.onError = options.onError ?? (() => {});
    this.now = options.now ?? (() => new Date());
  }

  /** Read the stored plans. Never fails: no file gives no plans, and a file that cannot be read says why. */
  async load(): Promise<PlansLoaded> {
    const read = await this.read();
    let copy: string | null = null;
    this.writable = true;
    if (read.problems.length > 0) {
      try {
        copy = await this.keepCopy(read.tooLarge);
      } catch (error) {
        this.writable = false;
        read.problems.push(`no copy of the file could be kept (${failure(error)}), so flight plans are not saved this time and the file stays as it is`);
      }
    }
    return { plans: read.plans, procedures: read.procedures, problems: read.problems, copy };
  }

  private async read(): Promise<PlansRead & { tooLarge: boolean }> {
    const none = (problem?: string, tooLarge: boolean = false): PlansRead & { tooLarge: boolean } => ({
      plans: new Map(),
      procedures: new Map(),
      problems: problem === undefined ? [] : [problem],
      tooLarge,
    });
    let text: string;
    try {
      const info = await stat(this.file);
      if (!info.isFile()) return none('it is not a file');
      if (info.size > PLANS_FILE_LIMIT) return none(`it is ${info.size} bytes, more than a file of flight plans can be`, true);
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return none(`it could not be read (${failure(error)})`);
      // Windows says the same of a file that is not there yet and of a place where none can ever be.
      const folder = path.dirname(this.file);
      const blocked = await stat(folder).then((info) => !info.isDirectory(), () => false);
      return blocked ? none(`it could not be read (${folder} is not a folder)`) : none();
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return none('it is damaged: it cannot be read as JSON');
    }
    return { ...readPlansDocument(raw), tooLarge: false };
  }

  /** Keep the file as it was, under a name of its own. A file too large to be ours is moved, not copied. */
  private async keepCopy(move: boolean): Promise<string> {
    const stamp = this.now().toISOString().replace(/[-:]/g, '').slice(0, 15);
    const parsed = path.parse(this.file);
    const copy = path.join(parsed.dir, `${parsed.name}.unread-${stamp}${parsed.ext}`);
    if (move) await rename(this.file, copy);
    else await copyFile(this.file, copy);
    return copy;
  }

  /** Keep the stored plans of a unit: from now on every change to one is written. Returns the way to stop. */
  keep(plans: FlightPlans): () => void {
    return plans.onStoredChange(() => this.save(plansDocument(plans)));
  }

  /** Write the document, as soon as the write before it has finished. */
  save(document: PlansDocument): void {
    if (this.writable === null) {
      this.report(new Error('the file of flight plans has not been read yet, so it is not written'));
      return;
    }
    if (!this.writable) return; // said once, when the file was read
    this.pending = `${JSON.stringify(document, null, 1)}\n`;
    if (!this.busy) this.writing = this.drain();
  }

  /** Wait until everything that was to be written has been. */
  async flush(): Promise<void> {
    await this.writing;
  }

  private async drain(): Promise<void> {
    this.busy = true;
    try {
      while (this.pending !== null) {
        const text = this.pending;
        this.pending = null;
        try {
          await mkdir(path.dirname(this.file), { recursive: true });
          const temporary = `${this.file}.tmp`;
          await writeFile(temporary, text, 'utf8');
          await replaceFile(temporary, this.file);
        } catch (error) {
          // A file that cannot be written must never stop the unit; it is only reported.
          this.report(error);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  private report(error: unknown): void {
    try {
      this.onError(error);
    } catch {
      // Nor may the reporting.
    }
  }
}
