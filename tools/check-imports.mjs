#!/usr/bin/env node
/**
 * Enforce the module boundaries.
 *
 *   node tools/check-imports.mjs      (also: npm run lint:imports)
 *
 * The rules, and why they exist:
 *
 *   src/core      imports only from src/core, and nothing from Node, Electron or
 *                 the browser. It must run unchanged in tests, in the host
 *                 process and in a display.
 *     core/geo    imports nothing outside core/geo.
 *     core/navdb  imports core/geo and core/navdb.
 *     core/sim    imports core/geo and core/sim. The simulator link contract,
 *                 the built-in flight model and the recording format must not
 *                 depend on the pages that show them.
 *     core/bus    imports core/geo, core/navdb and core/bus. What goes over the wires
 *                 between gauges must not depend on any of the gauges.
 *     core/fpl    imports core/geo, core/navdb and core/fpl. The flight plans
 *                 and the document they are kept in must not depend on the
 *                 pages either.
 *     core/planning imports core/geo, core/navdb, core/fpl and core/planning.
 *                 What the planning pages reckon with must not depend on the
 *                 pages that show it, nor on the simulator feed.
 *     core/guidance imports core/geo, core/fpl and core/guidance. The leg being
 *                 flown and what steers along it are told of the aircraft in
 *                 their own words: they must not depend on the pages, nor on
 *                 which simulator link there is.
 *     core/terrain imports core/geo and core/terrain: the ground, whoever draws it.
 *     core/sensors imports core/geo, core/sim, core/bus and core/sensors. The traffic computer and
 *                 the weather receiver stand between a simulator and the wires of the map gauge:
 *                 they know neither the gauge nor which simulator there is.
 *     core/world  imports core/geo, core/navdb, core/sim, core/bus, core/sensors, core/terrain and core/world.
 *                 The built-in simulator stands where a real one would: it must not know the
 *                 unit, nor the gauge that shows its weather and its traffic.
 *     core/mfd    imports core/geo, core/bus, core/terrain, core/sim and core/mfd. The map display is
 *                 fed over wires and knows neither the unit nor the simulator, so that it can go
 *                 back to the project it came from.
 *   src/renderer  imports src/core and src/renderer. No Node, no host: a display
 *                 is a web page, possibly on another device.
 *   src/host      imports src/core, src/host and Node's own modules.
 *   src/electron  imports src/host, src/core, Node's own modules and `electron`.
 *
 * Every relative import must name an existing `.ts` file (the project's
 * convention; Node and tsc both need the extension).
 *
 * No dependencies: imports are found with a regular expression after comments
 * are stripped, which is enough for this code base's plain import statements.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'src');

/** Packages (not Node built-ins) a layer may import. */
const ALLOWED_PACKAGES = {
  core: [],
  renderer: [],
  host: [],
  electron: ['electron'],
};

/** Names that must not appear in core code: they belong to Node or to the browser. */
const CORE_FORBIDDEN_GLOBALS = ['document', 'window', 'process', 'Buffer', 'require', 'localStorage', 'navigator', 'setInterval', 'setTimeout'];

function walk(dir) {
  const files = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) files.push(...walk(full));
    else if (name.endsWith('.ts')) files.push(full);
  }
  return files;
}

function stripComments(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

function stripStrings(code) {
  return code
    .replace(/`(?:\\[\s\S]|[^`\\])*`/g, '``')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""');
}

function importsOf(code) {
  const specifiers = [];
  // `from` and `import` as words of a statement, not as text inside a string: a quote just before the word means
  // it is the content of a string (a column named 'from', say), and a specifier never runs over a line end.
  const pattern = /(?<!['"`.\w])from\s*['"]([^'"\n]+)['"]|(?<!['"`.\w])import\s*\(\s*['"]([^'"\n]+)['"]\s*\)|(?<!['"`.\w])import\s*['"]([^'"\n]+)['"]/g;
  for (const match of code.matchAll(pattern)) specifiers.push(match[1] ?? match[2] ?? match[3]);
  return specifiers;
}

/** Which layer a file under src/ belongs to, and its sub-area inside core. */
function layerOf(file) {
  const parts = path.relative(src, file).split(path.sep);
  return { layer: parts[0], area: parts[0] === 'core' && parts.length > 2 ? parts[1] : null };
}

const LAYER_MAY_IMPORT = {
  core: ['core'],
  renderer: ['core', 'renderer'],
  host: ['core', 'host'],
  electron: ['core', 'host', 'electron'],
};

/** Inside core, which sub-areas a sub-area may import. Areas not listed may import any of core. */
const CORE_AREA_MAY_IMPORT = {
  geo: ['geo'],
  navdb: ['geo', 'navdb'],
  sim: ['geo', 'sim'],
  bus: ['geo', 'navdb', 'bus'],
  fpl: ['geo', 'navdb', 'fpl'],
  planning: ['geo', 'navdb', 'fpl', 'planning'],
  guidance: ['geo', 'fpl', 'guidance'],
  terrain: ['geo', 'terrain'],
  sensors: ['geo', 'sim', 'bus', 'sensors'],
  world: ['geo', 'navdb', 'sim', 'bus', 'sensors', 'terrain', 'world'],
  mfd: ['geo', 'bus', 'terrain', 'sim', 'mfd'],
};

export function checkImports() {
  const problems = [];
  const report = (file, message) => problems.push(`${path.relative(root, file)}: ${message}`);

  for (const file of walk(src)) {
    const { layer, area } = layerOf(file);
    const allowedLayers = LAYER_MAY_IMPORT[layer];
    if (!allowedLayers) {
      report(file, `is in src/${layer}, which has no import rules; add it to tools/check-imports.mjs`);
      continue;
    }
    const code = stripComments(readFileSync(file, 'utf8'));

    for (const specifier of importsOf(code)) {
      if (specifier.startsWith('.')) {
        if (!specifier.endsWith('.ts')) {
          report(file, `relative import "${specifier}" must name the .ts file`);
          continue;
        }
        const target = path.resolve(path.dirname(file), specifier);
        if (!existsSync(target)) {
          report(file, `import "${specifier}" does not exist`);
          continue;
        }
        if (!target.startsWith(src + path.sep)) {
          report(file, `import "${specifier}" leaves src/`);
          continue;
        }
        const to = layerOf(target);
        if (!allowedLayers.includes(to.layer)) {
          report(file, `src/${layer} must not import src/${to.layer} ("${specifier}")`);
        } else if (layer === 'core' && area && to.area && CORE_AREA_MAY_IMPORT[area] && !CORE_AREA_MAY_IMPORT[area].includes(to.area)) {
          report(file, `core/${area} must not import core/${to.area} ("${specifier}")`);
        }
      } else if (specifier.startsWith('node:')) {
        if (layer === 'core' || layer === 'renderer') report(file, `src/${layer} must not import Node modules ("${specifier}")`);
      } else if (!ALLOWED_PACKAGES[layer].includes(specifier)) {
        report(file, `package "${specifier}" is not on the allowed list for src/${layer}`);
      }
    }

    if (layer === 'core') {
      const bare = stripStrings(code);
      for (const name of CORE_FORBIDDEN_GLOBALS) {
        // Not a property (x.name), not a declaration of our own (name: ..., function name).
        if (new RegExp(`(?<![.\\w])${name}(?![\\w:])\\s*[.(]`).test(bare)) {
          report(file, `core code must not use "${name}" (it belongs to Node or the browser)`);
        }
      }
    }
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = checkImports();
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) {
    console.error(`${problems.length} import rule violation${problems.length === 1 ? '' : 's'}`);
    process.exit(1);
  }
  console.log('import rules: ok');
}
