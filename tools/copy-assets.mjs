#!/usr/bin/env node
/**
 * Copy the files that are not TypeScript into a build folder: the display's
 * HTML and CSS, and the skins folder. `npm run build` uses dist/app (the tsc
 * build that Electron runs); tools/lite.mjs passes dist/lite.
 */

import { cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function copyAssets(root = projectRoot, out = path.join(root, 'dist', 'app')) {
  await mkdir(out, { recursive: true });
  // The unit's display, the simulator connection page, the simulator's own page, the steering panel, the flight plan files page, and the map data page.
  for (const file of ['index.html', 'style.css', 'connect.html', 'connect.css', 'simulator.html', 'simulator.css', 'steer.html', 'steer.css', 'plans.html', 'plans.css', 'mapdata.html', 'mapdata.css']) {
    await cp(path.join(root, 'src', 'renderer', file), path.join(out, file));
  }
  await cp(path.join(root, 'skins'), path.join(out, 'skins'), { recursive: true });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await copyAssets();
}
