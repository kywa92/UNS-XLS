/**
 * Which navigation database the unit uses.
 *
 * The databases are files in one folder of the application's own (one for each
 * source and cycle that was imported), and the unit uses one of them or none.
 * This is where a file the user picks is read into a new database, where the
 * database in use is changed for another, and where it is closed again. The
 * unit is told through `setNav`; whoever keeps the settings is told through
 * `onChange`, with the file's name and never a path, so that a settings file
 * can only ever name a database in this folder.
 *
 * Nothing here throws at its caller: every way of failing comes back as a
 * reason in plain words, for a message box or the log.
 */

import path from 'node:path';

import type { NavDataInfo, NavSource } from '../../core/navdb/types.ts';
import { EMPTY_NAV_SOURCE } from '../../core/navdb/types.ts';
import { NavDatabase, NavDatabaseError } from './database.ts';
import type { ArincImportProgress, ArincImportResult } from './import-arinc424.ts';
import { arincInfo, importArinc424, NavImportError, readArincHeader } from './import-arinc424.ts';
import { isNavDatabaseName, navDatabaseName } from './names.ts';

export interface NavDataInUse {
  /** The file's name in the folder. */
  name: string;
  info: NavDataInfo;
}

export type NavDataOutcome =
  | { ok: true; inUse: NavDataInUse; imported?: ArincImportResult }
  | { ok: false; reason: string };

export interface NavDataManagerOptions {
  /** What is told which database to look identifiers up in: the unit's host. */
  unit: { setNav(nav: NavSource): void };
  /** The folder the databases are kept in. It is made when the first import needs it. */
  folder: string;
  log?(message: string): void;
  /** The database in use has changed: its file name, or null for none. */
  onChange?(name: string | null): void;
  now?: () => number;
}

export class NavDataManager {
  private readonly unit: NavDataManagerOptions['unit'];
  private readonly folder: string;
  private readonly log: (message: string) => void;
  private readonly onChange: (name: string | null) => void;
  private readonly now: () => number;
  private current: { name: string; database: NavDatabase } | null = null;
  private importing = false;

  constructor(options: NavDataManagerOptions) {
    this.unit = options.unit;
    this.folder = options.folder;
    this.log = options.log ?? (() => {});
    this.onChange = options.onChange ?? (() => {});
    this.now = options.now ?? Date.now;
  }

  /** The database the unit is using, or null. */
  get inUse(): NavDataInUse | null {
    return this.current === null ? null : { name: this.current.name, info: this.current.database.info };
  }

  /** Use a database that is already in the folder. */
  use(name: string): NavDataOutcome {
    if (!isNavDatabaseName(name)) return { ok: false, reason: 'That is not the name of a navigation database.' };
    if (this.importing) return { ok: false, reason: 'Navigation data is being imported. Wait until that has finished.' };
    return this.open(name, true);
  }

  /** Use no database: every identifier is then a pilot waypoint. The files stay where they are. */
  useNone(): void {
    if (this.current === null) return;
    this.release();
    this.log('navigation database: none in use');
    this.onChange(null);
  }

  /**
   * Read an ARINC 424 file, such as the FAA's `FAACIFP18`, into a database of
   * its own, and use it. A database of the same source and cycle is replaced.
   * If the import fails, the unit goes on with what it had.
   */
  async importArinc(file: string, onProgress?: (progress: ArincImportProgress) => void): Promise<NavDataOutcome> {
    if (this.importing) return { ok: false, reason: 'Navigation data is already being imported.' };
    this.importing = true;
    try {
      const top = await readArincHeader(file).catch(() => null);
      if (top === null) return { ok: false, reason: 'The file does not begin as an ARINC 424 file does, with a header that names its cycle.' };
      const name = navDatabaseName(arincInfo(top.header, top.label));
      if (!isNavDatabaseName(name)) return { ok: false, reason: 'The file does not name its cycle in a way that can be used.' };

      // A database that is open cannot be replaced on every system. The unit does without one while its own is rewritten.
      const replacingCurrent = this.current?.name === name;
      if (replacingCurrent) this.release();

      let imported: ArincImportResult;
      try {
        imported = await importArinc424({ file, database: path.join(this.folder, name), now: this.now, ...(onProgress ? { onProgress } : {}) });
      } catch (error) {
        const reason = error instanceof NavImportError ? error.message : 'The navigation data could not be imported.';
        this.log(`navigation database: import failed (${reason})`);
        // The database that was in use is still whole: a failed import replaces nothing.
        if (replacingCurrent) this.open(name, false);
        return { ok: false, reason };
      }

      const opened = this.open(name, true);
      return opened.ok ? { ...opened, imported } : opened;
    } finally {
      this.importing = false;
    }
  }

  /** Close the database in use, for good. The unit is given an empty one, so that it holds on to nothing. */
  close(): void {
    this.release();
  }

  private open(name: string, announce: boolean): NavDataOutcome {
    let database: NavDatabase;
    try {
      database = NavDatabase.open(path.join(this.folder, name), this.log);
    } catch (error) {
      const reason = error instanceof NavDatabaseError ? error.message : 'The navigation database cannot be opened.';
      this.log(`navigation database: ${name} is not used (${reason})`);
      return { ok: false, reason };
    }
    const before = this.current;
    this.current = { name, database };
    this.unit.setNav(database);
    before?.database.close();
    const { info } = database;
    this.log(`navigation database: ${info.source}, cycle ${info.cycle}, in force ${info.effective ?? '?'} until ${info.expires ?? '?'}`);
    if (announce) this.onChange(name);
    return { ok: true, inUse: { name, info } };
  }

  private release(): void {
    if (this.current === null) return;
    const { database } = this.current;
    this.current = null;
    this.unit.setNav(EMPTY_NAV_SOURCE);
    database.close();
  }
}
