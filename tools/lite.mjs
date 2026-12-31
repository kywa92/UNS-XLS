#!/usr/bin/env node
/**
 * Run the unit and show it in a web browser, with nothing installed.
 *
 *   node tools/lite.mjs            build once and serve on http://127.0.0.1:5173/
 *   node tools/lite.mjs --watch    also rebuild the display when a source file changes
 *   node tools/lite.mjs --lan      also allow displays on other devices (tablet, second PC);
 *                                  the address printed for them carries a pairing token
 *   node tools/lite.mjs --demo-nav for development only: load the small database the tests use
 *                                  (KSNA and its runways, KDAL, two TRMs, a route from KDAL to
 *                                  KHPN, airway J501 with KSEA, HQM and KLAX, and six airports
 *                                  around KSNA), so the waypoint pages, flight plans, an airway and
 *                                  the closest airports of the direct-to key can be tried without
 *                                  real navigation data. The positions are examples, not real data.
 *   node tools/lite.mjs --nav=data/navdb/faa-cifp-2613.sqlite
 *                                  use a navigation database made by tools/navdb.mjs: identifiers
 *                                  are then looked up in real data. Not for navigation.
 *   node tools/lite.mjs --card=<file>   the data card of the map display above the unit, made by
 *                                  tools/map-card.mjs. Without it the newest one in data/mfd is taken.
 *   node tools/lite.mjs --port=8080   use another port (the PORT environment variable works too). When the
 *                                  port is taken, which usually means that a unit is running already, the
 *                                  runner says so and stops before it builds anything.
 *   node tools/lite.mjs --plans=<file>   keep the stored flight plans in this file. Without it they are
 *                                  kept in data/user/flight-plans.json, which git ignores (a runner on
 *                                  another port has a file of its own, flight-plans-<port>.json, so that
 *                                  two runners never write over each other's plans).
 *   node tools/lite.mjs --sim=internal   feed the unit from a simulator link. One of:
 *                                  internal (the built-in simulator), auto (look for X-Plane,
 *                                  MSFS and Prepar3D), xplane-web, xplane-udp, msfs, fsuipc (Prepar3D or
 *                                  MSFS through FSUIPC), replay, off (the default).
 *                                  --sim-host=192.168.1.20 and --sim-port=49000 say where the simulator
 *                                  is, for xplane-udp, msfs and fsuipc (there it is the address that the
 *                                  bridge shows: bridge/README.txt). --replay=<file> plays a recorded flight.
 *                                  The connection can also be changed while running, on the page at
 *                                  /connect.html. Recordings go to dist/recordings.
 *   node tools/lite.mjs --sim=msfs --record   record the flight from the first moment on, as the button on
 *                                  that page does. tools/flight-report.mjs says what a recording shows.
 *
 * The page at /simulator.html is the built-in simulator's: it puts the aircraft on a runway or in the
 * air, takes off, and sets the wind, the storms and the other aircraft. The ground comes from the packs in
 * data/map that tools/terrain.mjs makes, or from the folder that --map=<folder> names.
 *
 * The page at /steer.html is the steering panel: the switch that has the unit move the aircraft's
 * heading bug (of the built-in simulator, or of the one that is connected), the test of the bug, and the
 * choice of aircraft profile. Profile files of your own are read from data/user/profiles, or
 * from the folder that --profiles=<folder> names.
 *
 * A flight plan file of X-Plane (.fms) or of MSFS (.pln) is read into the unit, and a plan of the
 * unit written as one, on the page at /plans.html. What the unit tells a map gauge once a
 * second, and the flight plan drawn from it, is on the page at /mapdata.html.
 *
 * This process is the host: it runs the unit itself and serves displays, the
 * same way the Electron application does. Every browser tab that opens the
 * address is another display of the one unit.
 *
 * This uses Node's own TypeScript type stripping (Node 22.18+; developed on 26)
 * instead of the TypeScript compiler, so it needs no `npm install`. It does not
 * type-check: `npm run typecheck` does that once dependencies are installed.
 * The normal build is `npm run build` (tsc), and the Electron app is `npm start`.
 */

import { randomBytes } from 'node:crypto';
import { watch } from 'node:fs';
import { connect } from 'node:net';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { copyAssets } from './copy-assets.mjs';

// stripTypeScriptTypes is flagged experimental; keep its warning out of the console.
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  if (String(warning).includes('stripTypeScriptTypes')) return;
  emitWarning.call(process, warning, ...rest);
};
const { stripTypeScriptTypes } = await import('node:module');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'src');
const portArgument = process.argv.find((argument) => argument.startsWith('--port='));
const port = Number(portArgument ? portArgument.slice('--port='.length) : (process.env.PORT ?? 5173));
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('the port must be a whole number from 1 to 65535');
  process.exit(1);
}
/**
 * Kept apart from dist/app, the tsc build, so a rebuild here never disturbs a running Electron window.
 * A runner on another port gets its own folder, so two runners never clean each other's files.
 */
const out = path.join(root, 'dist', port === 5173 ? 'lite' : `lite-${port}`);
const watching = process.argv.includes('--watch');
const lan = process.argv.includes('--lan');
const demoNav = process.argv.includes('--demo-nav');
/** The value of `--name=value`, or null. */
const option = (name) => process.argv.find((argument) => argument.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;

/** Does something on this computer already answer on the port? */
function portAnswers(number) {
  return new Promise((resolve) => {
    const probe = connect({ port: number, host: '127.0.0.1' });
    const done = (answer) => {
      probe.destroy();
      resolve(answer);
    };
    probe.setTimeout(1000, () => done(false));
    probe.once('connect', () => done(true));
    probe.once('error', () => done(false));
  });
}

/** Say in plain words that the port is taken, and stop. */
function stopBecausePortIsTaken() {
  console.error(`Port ${port} is already in use on this computer, so the unit was not started.`);
  console.error('A unit that was started earlier is probably still running, perhaps in another terminal window. Stop it there with Ctrl+C, then start this one again.');
  console.error(`To run a second unit beside it, give this one a port of its own: add --port=${port === 65535 ? port - 1 : port + 1} to the command.`);
  process.exit(1);
}

// Asked before anything is built: the files this runner builds are the very ones that a unit
// already running on the port is serving, and a build would pull them from under it.
if (await portAnswers(port)) stopBecausePortIsTaken();

/** Folders under src/ that the browser never loads: the Electron shell and the host (which this process runs directly). */
const SKIP = new Set(['electron', 'host']);

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else yield full;
  }
}

/** `from './x.ts'` becomes `from './x.js'`, as tsc's rewriteRelativeImportExtensions does. */
function rewriteImports(code) {
  return code.replace(
    /(\bfrom\s*['"]|\bimport\s*\(\s*['"]|\bimport\s*['"])(\.{1,2}\/[^'"]+)\.ts(['"])/g,
    '$1$2.js$3',
  );
}

async function build() {
  const started = Date.now();
  await rm(out, { recursive: true, force: true });
  let count = 0;
  for await (const file of walk(src)) {
    if (!file.endsWith('.ts')) continue;
    const rel = path.relative(src, file);
    if (SKIP.has(rel.split(path.sep)[0])) continue;
    const js = rewriteImports(stripTypeScriptTypes(await readFile(file, 'utf8'), { mode: 'strip' }));
    const target = path.join(out, rel.replace(/\.ts$/, '.js'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, js);
    count++;
  }
  await copyAssets(root, out);
  console.log(`built ${count} modules in ${Date.now() - started} ms`);
}

await build();

// Node loads the host's TypeScript directly (type stripping), so the unit runs in this process.
const { startDisplayServer } = await import('../src/host/display-server.ts');
const { UnitHost } = await import('../src/host/unit-host.ts');

let nav = demoNav ? (await import('../test/fixtures/nav.ts')).fixtureNav() : undefined;
if (nav) console.log(`demo navigation database loaded (cycle ${nav.cycle}): try KSNA, KDAL or TRM as the IDENT, KDAL LIT BWG HNN JST MXE KHPN as a flight plan, in a plan of KSEA HQM KLAX the airway #J501+RZS typed on KLAX, DEPART and ARRIVE in a plan of KSEA KLAX, and APPROACH in a plan of KORD PNT CAP KEWK`);
const navFile = option('nav');
if (navFile !== null) {
  const { NavDatabase, NavDatabaseError } = await import('../src/host/navdb/database.ts');
  try {
    nav = NavDatabase.open(path.resolve(navFile), (message) => console.log(message));
    console.log(`navigation database: ${nav.info.source}, cycle ${nav.info.cycle}, in force ${nav.info.effective ?? '?'} until ${nav.info.expires ?? '?'}. Not for navigation.`);
  } catch (error) {
    if (!(error instanceof NavDatabaseError)) throw error;
    console.error(`--nav: ${error.message}`);
    process.exit(1);
  }
}

// The stored flight plans are kept between runs, and written whenever one changes.
const { FlightPlanFile } = await import('../src/host/flight-plan-file.ts');
const plansPath = path.resolve(option('plans') ?? path.join(root, 'data', 'user', port === 5173 ? 'flight-plans.json' : `flight-plans-${port}.json`));
const planFile = new FlightPlanFile(plansPath, {
  onError: (error) => console.error(`flight plans could not be saved: ${error instanceof Error ? error.message : String(error)}`),
});
const storedPlans = await planFile.load();
for (const problem of storedPlans.problems) console.error(`flight plans in ${plansPath}: ${problem}`);
if (storedPlans.copy !== null) console.error(`the file as it was has been kept as ${storedPlans.copy}`);
if (storedPlans.plans.size > 0) console.log(`stored flight plans: ${storedPlans.plans.size}, from ${plansPath.startsWith(root + path.sep) ? path.relative(root, plansPath) : plansPath}`);

// The ground, for the simulator and the map gauge: whatever packs there are.
const { openMapStore } = await import('../src/host/terrain/store.ts');
const map = openMapStore(option('map') !== null ? path.resolve(option('map')) : path.join(root, 'data', 'map'), (message) => console.error(message));
console.log(map.packs.length > 0 ? `terrain: ${map.packs.join(', ')}. Not for navigation.` : 'terrain: none. node tools/terrain.mjs says how to get it.');

// The map display above the unit, with its data card and its memory.
const { newestCard } = await import('../src/host/mfd/card.ts');
const { NavDatabase: CardDatabase } = await import('../src/host/mfd/navdb/database.ts');
const { FileUnitStore } = await import('../src/host/mfd/unit-store.ts');
const cardFile = option('card') !== null ? path.resolve(option('card')) : newestCard(path.join(root, 'data', 'mfd'));
let card;
if (cardFile === null) console.log('map display: no data card, so it draws no airports, navaids or airspace. Make one with: node tools/map-card.mjs make');
else {
  try {
    card = CardDatabase.open(cardFile, (message) => console.log(message));
    console.log(`map display: data card ${path.basename(cardFile)}, ${card.info.source}, cycle ${card.info.cycle}`);
  } catch (error) {
    console.error(`--card: ${error instanceof Error ? error.message : String(error)}`);
    if (option('card') !== null) process.exit(1);
  }
}
const mapMemory = new FileUnitStore(path.join(path.dirname(plansPath), port === 5173 ? 'mapdisplay.json' : `mapdisplay-${port}.json`), {
  unit: 'mapdisplay',
  onError: (error) => console.error(`the map display's settings could not be saved: ${error instanceof Error ? error.message : String(error)}`),
});
for (const problem of mapMemory.load().problems) console.error(`the map display's settings in ${mapMemory.file}: ${problem}`);

const unit = new UnitHost({ log: (message) => console.log(message), ...(nav ? { nav } : {}), terrain: map.terrain, map: { store: mapMemory, borders: map.borders, ...(card ? { card } : {}) }, storedPlans: storedPlans.plans, storedProcedures: storedPlans.procedures });
planFile.keep(unit.cdu.system.plans);
unit.start();
/** Lets go of the simulator and ends a recording, so that its last lines reach the file. */
let letGo = async () => {};
// A plan is written the moment it changes. Stopping the runner waits for a write that is under way, and for a recording to end.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    void Promise.allSettled([planFile.flush(), mapMemory.flush(), letGo()]).finally(() => process.exit(0));
  });
}

// The simulator link. Nothing is saved by this runner: the connection is what the command line says.
const { SimLinkManager } = await import('../src/host/simlink/manager.ts');
const { checkSimChoice } = await import('../src/core/sim/panel.ts');
const sim = new SimLinkManager({
  unit,
  recordingsFolder: path.join(root, 'dist', 'recordings'),
  // The user's own aircraft profiles, beside the stored flight plans: git ignores the folder.
  profilesFolder: option('profiles') !== null ? path.resolve(option('profiles')) : path.join(root, 'data', 'user', 'profiles'),
  // The bridge to FSUIPC, which the link starts when this runs on the simulator PC.
  bridgeFile: path.join(root, 'bridge', 'fsuipc-bridge.cs'),
  // Written into each recording, so that whoever reads it later knows what made it.
  appVersion: JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version,
  log: (message) => console.log(message),
});
letGo = () => sim.close();
unit.setSimPanel(sim);
const replayFile = option('replay');
const recording = process.argv.includes('--record');
if (recording && (replayFile !== null || [null, 'off', 'replay'].includes(option('sim')))) {
  console.error('--record records what a simulator link delivers: say which with --sim, for example --sim=auto. A flight that is played back is not recorded again.');
  process.exit(1);
}
if (replayFile !== null) {
  await sim.replayFile(path.resolve(replayFile));
} else if (option('sim') !== null) {
  const simPort = option('sim-port');
  const choice = checkSimChoice({ link: option('sim'), host: option('sim-host'), port: simPort === null ? null : Number(simPort), recording: null });
  if (choice === null) {
    console.error('--sim is one of: off, auto, xplane-web, xplane-udp, msfs, fsuipc, internal, replay; --sim-host is a name or an address; --sim-port is a number');
    process.exit(1);
  }
  await sim.choose(choice);
  // From the first moment on: nobody has to think of it before a flight that is to be looked into afterwards.
  if (recording) sim.record(true);
}

let server;
try {
  server = await startDisplayServer({
    root: out,
    port,
    lan,
    ...(lan ? { token: randomBytes(12).toString('base64url') } : {}),
    // Only a display on this computer may change the simulator connection.
    onDisplay: (connection, info) => unit.attach(connection, { local: info.local }),
    log: (message) => console.log(message),
  });
} catch (error) {
  // Taken in the moment since the look at the start, or on an address that look does not reach.
  if (error?.code === 'EADDRINUSE') stopBecausePortIsTaken();
  if (error?.code === 'EACCES') {
    console.error(`This computer does not let the unit use port ${port}. Use one from 1024 up, for example --port=5173.`);
    process.exit(1);
  }
  throw error;
}
console.log(`UNS-XLS display: ${server.localUrl}`);
console.log(`Simulator connection: ${server.localUrl}connect.html`);
console.log(`Simulator:            ${server.localUrl}simulator.html`);
console.log(`Steering panel:       ${server.localUrl}steer.html`);
console.log(`Flight plan files:    ${server.localUrl}plans.html`);
console.log(`Map data:             ${server.localUrl}mapdata.html`);
for (const url of server.lanUrls) console.log(`On another device:  ${url}`);
console.log('Add ?hotspots to the address (or press Ctrl+Shift+H) to outline the key hotspots.');

if (watching) {
  let timer = null;
  const rebuild = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      build().catch((error) => console.error(`build failed: ${error.message}`));
    }, 120);
  };
  watch(src, { recursive: true }, rebuild);
  watch(path.join(root, 'skins'), { recursive: true }, rebuild);
  console.log('watching src/ and skins/ for display changes (reload the page to see them);');
  console.log('changes to src/core or src/host need this process restarted, because the unit runs here');
}
