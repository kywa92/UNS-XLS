/**
 * User settings, kept as one small JSON file.
 *
 * Reading never fails: a missing, unreadable or damaged file gives the
 * defaults, and every value is checked and clamped on the way in. Writing is
 * atomic (a temporary file, then a rename), so a crash cannot leave half a file.
 * The file holds the pairing token, so it is created readable by its owner only.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { SimChoice } from '../core/sim/panel.ts';
import { checkSimChoice, NO_SIM_CHOICE } from '../core/sim/panel.ts';
import { isNavDatabaseName } from './navdb/names.ts';
import { replaceFile } from './replace-file.ts';

export interface WindowBounds {
  /** Screen position, or null to let the system place the window. */
  x: number | null;
  y: number | null;
  /** Size of the window's content area. */
  width: number;
  height: number;
}

/** What a display window shows: the map display above the unit, or one of the two by itself. */
export const SHOWN_PARTS = ['both', 'map', 'unit'] as const;
export type ShownParts = (typeof SHOWN_PARTS)[number];

export interface Settings {
  /** Where the main display window was last put; null until it has been moved or resized. */
  window: WindowBounds | null;
  alwaysOnTop: boolean;
  show: ShownParts;
  /** Length of the power-up self test in seconds, 1 to 30. */
  selfTestSeconds: number;
  /** Let displays on other devices connect. They need the pairing token. */
  networkDisplays: boolean;
  /** Port of the display server; 0 lets the system choose one each time. */
  port: number;
  /** Secret that displays on other devices must present. Created when network displays are first switched on. */
  pairingToken: string | null;
  /** Which simulator connection to use, and where the simulator is. Off until the user chooses one. */
  simulator: SimChoice;
  /** The navigation database in use: the name of its file in the application's own folder, never a path. Null for none. */
  navDatabase: string | null;
}

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  window: null,
  alwaysOnTop: false,
  show: 'both',
  selfTestSeconds: 3,
  networkDisplays: false,
  port: 0,
  pairingToken: null,
  simulator: NO_SIM_CHOICE,
  navDatabase: null,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function sanitizeBounds(raw: unknown): WindowBounds | null {
  if (!isRecord(raw)) return null;
  const width = finite(raw['width']);
  const height = finite(raw['height']);
  if (width === null || height === null) return null;
  const x = finite(raw['x']);
  const y = finite(raw['y']);
  return {
    x: x === null || y === null ? null : Math.round(x),
    y: x === null || y === null ? null : Math.round(y),
    width: Math.round(clamp(width, 320, 8000)),
    height: Math.round(clamp(height, 240, 8000)),
  };
}

/** Turn whatever was in the file into valid settings. Unknown keys are dropped. */
export function sanitizeSettings(raw: unknown): Settings {
  const source = isRecord(raw) ? raw : {};
  const selfTest = finite(source['selfTestSeconds']);
  const port = finite(source['port']);
  const token = source['pairingToken'];
  return {
    window: sanitizeBounds(source['window']),
    alwaysOnTop: source['alwaysOnTop'] === true,
    show: SHOWN_PARTS.find((parts) => parts === source['show']) ?? DEFAULT_SETTINGS.show,
    selfTestSeconds: selfTest === null ? DEFAULT_SETTINGS.selfTestSeconds : clamp(Math.round(selfTest), 1, 30),
    networkDisplays: source['networkDisplays'] === true,
    port: port !== null && Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 0,
    pairingToken: typeof token === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(token) ? token : null,
    // A choice that does not hold up (a host that is no host name, a recording given as a path) is no choice.
    simulator: checkSimChoice(source['simulator']) ?? NO_SIM_CHOICE,
    // A name and nothing else: whatever the file says, it can only name a database in the application's own folder.
    navDatabase: isNavDatabaseName(source['navDatabase']) ? source['navDatabase'] : null,
  };
}

export class SettingsStore {
  readonly file: string;
  private current: Settings = { ...DEFAULT_SETTINGS };
  private readonly saveDelayMs: number;
  private readonly onError: (error: unknown) => void;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(file: string, options: { saveDelayMs?: number; onError?(error: unknown): void } = {}) {
    this.file = file;
    this.saveDelayMs = options.saveDelayMs ?? 400;
    this.onError = options.onError ?? (() => {});
  }

  get value(): Readonly<Settings> {
    return this.current;
  }

  async load(): Promise<Readonly<Settings>> {
    try {
      this.current = sanitizeSettings(JSON.parse(await readFile(this.file, 'utf8')));
    } catch {
      this.current = { ...DEFAULT_SETTINGS };
    }
    return this.current;
  }

  /** Change some settings. The file is written shortly afterwards, if anything really changed. */
  update(patch: Partial<Settings>): Readonly<Settings> {
    const next = sanitizeSettings({ ...this.current, ...patch });
    if (JSON.stringify(next) === JSON.stringify(this.current)) return this.current;
    this.current = next;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.write();
    }, this.saveDelayMs);
    return this.current;
  }

  /** Write any pending change now and wait for it to reach the disk. */
  async flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
      void this.write();
    }
    await this.writing;
  }

  private write(): Promise<void> {
    const text = `${JSON.stringify(this.current, null, 2)}\n`;
    this.writing = this.writing
      .then(async () => {
        await mkdir(path.dirname(this.file), { recursive: true });
        const temporary = `${this.file}.tmp`;
        await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 });
        await replaceFile(temporary, this.file);
      })
      .catch((error: unknown) => {
        // A settings file that cannot be written must never stop the unit; it is only reported.
        try {
          this.onError(error);
        } catch {
          // Nor may the reporting.
        }
      });
    return this.writing;
  }
}
