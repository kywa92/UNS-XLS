/**
 * A unit's memory, kept in a file.
 *
 * A unit keeps what must outlive it (user waypoints, flight plans, settings,
 * its last position) as text by key, and does not know where
 * (packages/unit/src/contract.ts, UnitStore). Here it is one JSON file for
 * each unit in the program's data folder.
 *
 * The rules are UNS-XLS's for everything a user cannot make again:
 *
 *   - the file is written whole, through a temporary file and a rename, so a
 *     crash leaves the old file or the new one and never half of either;
 *   - a file that is there but cannot be read is not written over: it is kept
 *     as a copy first, and the unit starts with an empty memory. If the copy
 *     cannot be made, nothing is written at all for the rest of the run, and
 *     the file stays as it is;
 *   - a write that fails is reported and tried again at the next change. It
 *     never stops the unit.
 *
 * Reading is done once, before the unit starts, and waits for the disk;
 * after that the unit's changes are taken at once and written a moment later.
 */

import { existsSync, readFileSync, renameSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { UnitStore } from '../../core/mfd/unit/contract.ts';
import { replaceFile } from '../replace-file.ts';

export const UNIT_MEMORY_FORMAT = 'uns-xls-unit-memory';
export const UNIT_MEMORY_VERSION = 1;

/** No unit of the stack keeps anything near this much: more is a file that is not a unit's memory. */
const MAX_ENTRIES = 20_000;
const MAX_VALUE_LENGTH = 1_000_000;
const MAX_KEY_LENGTH = 400;

export interface UnitStoreOptions {
  /** The unit whose memory this is: written into the file, and a file of another unit is not read. */
  unit: string;
  /** How long after a change the file is written. */
  saveDelayMs?: number;
  onError?(error: unknown): void;
}

export interface LoadedMemory {
  /** What is wrong with the file, in plain words; empty when it was read or was not there. */
  problems: string[];
  /** Where the file as it was has been kept, when it could not be read. */
  copy: string | null;
}

export class FileUnitStore implements UnitStore {
  readonly file: string;
  private readonly unit: string;
  private readonly saveDelayMs: number;
  private readonly onError: (error: unknown) => void;
  private readonly data = new Map<string, string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writing: Promise<void> = Promise.resolve();
  /** False once a file that could not be read could not be put aside either: then it is never written over. */
  private mayWrite = true;
  private dirty = false;

  constructor(file: string, options: UnitStoreOptions) {
    this.file = file;
    this.unit = options.unit;
    this.saveDelayMs = options.saveDelayMs ?? 400;
    this.onError = options.onError ?? (() => {});
  }

  /** Read the file. Call it once, before the unit is given this store. */
  load(): LoadedMemory {
    this.data.clear();
    if (!existsSync(this.file)) return { problems: [], copy: null };
    let problem: string;
    try {
      const raw: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
      problem = this.take(raw);
    } catch (error) {
      problem = `the file could not be read (${error instanceof Error ? error.message : String(error)})`;
    }
    if (problem === '') return { problems: [], copy: null };
    this.data.clear();
    // Never written over unread: the file as it is goes aside first.
    const copy = `${this.file}.unreadable-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`;
    try {
      renameSync(this.file, copy);
      return { problems: [problem], copy };
    } catch (error) {
      this.mayWrite = false;
      return { problems: [problem, `and it could not be put aside (${error instanceof Error ? error.message : String(error)}), so nothing will be written to it`], copy: null };
    }
  }

  /** Take what a file holds. Returns what is wrong with it, or the empty text. */
  private take(raw: unknown): string {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'it is not a memory file';
    const file = raw as Record<string, unknown>;
    if (file['format'] !== UNIT_MEMORY_FORMAT) return 'it is not a memory file of this program';
    if (file['version'] !== UNIT_MEMORY_VERSION) return `it is version ${String(file['version'])} of the memory file, and this program reads version ${UNIT_MEMORY_VERSION}`;
    if (file['unit'] !== this.unit) return `it is the memory of "${String(file['unit'])}", not of "${this.unit}"`;
    const entries = file['entries'];
    if (typeof entries !== 'object' || entries === null || Array.isArray(entries)) return 'it has no entries';
    const pairs = Object.entries(entries as Record<string, unknown>);
    if (pairs.length > MAX_ENTRIES) return `it has ${pairs.length} entries, far more than a unit keeps`;
    for (const [key, value] of pairs) {
      if (typeof value !== 'string' || value.length > MAX_VALUE_LENGTH || key.length > MAX_KEY_LENGTH) return `its entry "${key.slice(0, 60)}" is not text a unit could have kept`;
      this.data.set(key, value);
    }
    return '';
  }

  entries(): Iterable<readonly [string, string]> {
    return [...this.data];
  }

  get size(): number {
    return this.data.size;
  }

  set(key: string, value: string): void {
    if (key.length > MAX_KEY_LENGTH || value.length > MAX_VALUE_LENGTH) return;
    if (this.data.get(key) === value) return;
    if (!this.data.has(key) && this.data.size >= MAX_ENTRIES) return;
    this.data.set(key, value);
    this.changed();
  }

  delete(key: string): void {
    if (this.data.delete(key)) this.changed();
  }

  private changed(): void {
    this.dirty = true;
    if (!this.mayWrite || this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.write();
    }, this.saveDelayMs);
  }

  /** Write any pending change now and wait for it to reach the disk. */
  async flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.dirty && this.mayWrite) void this.write();
    await this.writing;
  }

  private write(): Promise<void> {
    this.dirty = false;
    const entries: Record<string, string> = {};
    for (const [key, value] of [...this.data].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) entries[key] = value;
    const text = `${JSON.stringify({ format: UNIT_MEMORY_FORMAT, version: UNIT_MEMORY_VERSION, unit: this.unit, entries }, null, 1)}\n`;
    this.writing = this.writing
      .then(async () => {
        await mkdir(path.dirname(this.file), { recursive: true });
        const temporary = `${this.file}.tmp`;
        await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 });
        await replaceFile(temporary, this.file);
      })
      .catch((error: unknown) => {
        // Not written: the change is still owed, and goes out with the next one.
        this.dirty = true;
        try {
          this.onError(error);
        } catch {
          // Reporting a fault must not become one.
        }
      });
    return this.writing;
  }
}
