/**
 * A small log: timestamped lines to the console and, optionally, to a file.
 * The file is rolled over when it passes its size limit, at start-up and
 * while running, so at most two files exist (uns-xls.log and uns-xls.log.1)
 * and together they stay under about twice the limit however long the unit
 * runs. Logging never throws.
 */

import { mkdirSync, statSync } from 'node:fs';
import { appendFile, rename } from 'node:fs/promises';
import path from 'node:path';

export interface Logger {
  /** Path of the log file, or null when logging to the console only. */
  readonly file: string | null;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  /** Resolves when everything logged so far has reached the file. */
  flush(): Promise<void>;
}

export interface LoggerOptions {
  file?: string;
  /** Also print to the console (default true). */
  echo?: boolean;
  /** Roll the file over once it is larger than this (default 1 MB). */
  maxBytes?: number;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const echo = options.echo ?? true;
  const maxBytes = options.maxBytes ?? 1_000_000;
  let file = options.file ?? null;
  let queue: Promise<void> = Promise.resolve();
  /** Size of the current file, counted here so that no line needs a look at the disk. */
  let size = 0;

  if (file !== null) {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      size = statSync(file).size;
    } catch (error) {
      // No file yet is normal. A folder that cannot be created means console only.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') file = null;
    }
  }

  const write = (level: 'INFO' | 'WARN' | 'ERROR', message: string): void => {
    const line = `${new Date().toISOString()} ${level.padEnd(5)} ${message}`;
    if (echo) {
      if (level === 'ERROR') console.error(line);
      else console.log(line);
    }
    if (file === null) return;
    const target = file;
    const text = `${line}\n`;
    if (size > maxBytes) {
      // The file is full: it becomes the one older file, and this line starts a new one.
      size = 0;
      queue = queue.then(() => rename(target, `${target}.1`)).catch(() => {});
    }
    size += Buffer.byteLength(text);
    queue = queue.then(() => appendFile(target, text, 'utf8')).catch(() => {});
  };

  return {
    file,
    info: (message) => write('INFO', message),
    warn: (message) => write('WARN', message),
    error: (message) => write('ERROR', message),
    flush: () => queue,
  };
}
