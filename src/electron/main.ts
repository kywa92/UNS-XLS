/**
 * The desktop application.
 *
 * The main process hosts the unit (src/host/unit-host.ts) and a display server.
 * Every window is just a display attached to that unit, so closing a window
 * does not stop the unit, and a second window or a browser shows the same screen.
 *
 *   npm start        build, then open the application
 *   npm run smoke    build and run an end-to-end check with no person watching:
 *                    real mouse and keyboard events in one window, the window's
 *                    place being remembered, the menu's Always on Top and New
 *                    Display Window items, a second window that must show the
 *                    same screen, closing every window while the unit keeps
 *                    running and opening one again, the simulator connection
 *                    window with the built-in simulator, navigation data, a
 *                    flight plan built with the unit's keys, the map display
 *                    above the unit with its PLAN view and the unit's STEP, the
 *                    simulator's own window, the flight plan files window (a plan
 *                    written to a file and a file read in), and a three-second
 *                    hold of ON with the mouse. Saves a screenshot to
 *                    dist/smoke.png and exits 0 only if all of it held.
 *
 * The simulator connection (which link feeds the unit, src/host/simlink) is
 * chosen in a window of its own, opened from the Simulator menu. The choice
 * is kept in the settings and used again at the next start.
 *
 * Flight plan files of other programs are read and written in a window of
 * their own too, opened from the Flight Plans menu (src/renderer/plans.ts).
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { MenuItemConstructorOptions } from 'electron';
import { app, BrowserWindow, clipboard, dialog, Menu, screen, shell } from 'electron';

import { isKeyId } from '../core/cdu/keys.ts';
import { PLANS_VERSION } from '../core/fpl/plans-file.ts';
import type { DisplayServer } from '../host/display-server.ts';
import { startDisplayServer } from '../host/display-server.ts';
import { FlightPlanFile } from '../host/flight-plan-file.ts';
import { makeCard, openCard } from '../host/mfd/card.ts';
import { FileUnitStore } from '../host/mfd/unit-store.ts';
import type { Logger } from '../host/log.ts';
import { createLogger } from '../host/log.ts';
import type { NavDataOutcome } from '../host/navdb/manager.ts';
import { NavDataManager } from '../host/navdb/manager.ts';
import type { ShownParts, WindowBounds } from '../host/settings.ts';
import { SettingsStore } from '../host/settings.ts';
import { SimLinkManager } from '../host/simlink/manager.ts';
import type { MapStore } from '../host/terrain/store.ts';
import { openMapStore } from '../host/terrain/store.ts';
import { UnitHost } from '../host/unit-host.ts';

/** How high each part is for its width: the unit's bezel picture is 2304 x 1782, the map display's 1152 x 720. They are as wide as each other. */
const UNIT_HEIGHT = 1782 / 2304;
const MAP_HEIGHT = 720 / 1152;
const START_WIDTH = 960;
/** Width over height of a window that shows these parts. It keeps that shape. */
const ASPECT: Readonly<Record<ShownParts, number>> = { both: 1 / (UNIT_HEIGHT + MAP_HEIGHT), map: 1 / MAP_HEIGHT, unit: 1 / UNIT_HEIGHT };
/** A window takes no more of the screen's height than this when it is opened, or when it takes another shape. */
const MOST_OF_SCREEN = 0.94;
/** Used when network displays are switched on, so the address on a tablet stays the same between runs. */
const DEFAULT_NETWORK_PORT = 5174;

const here = path.dirname(fileURLToPath(import.meta.url));
/** Compiled layout: dist/app/electron/main.js, with the web files in dist/app/. */
const webRoot = path.resolve(here, '..');

const smokeArgument = process.argv.find((argument) => argument.startsWith('--smoke-test='));
const smokeFile = smokeArgument ? path.resolve(smokeArgument.slice('--smoke-test='.length)) : null;

const SMOKE_FOLDER = /^uns-xls-smoke-(\d+)$/;

function removeFolder(folder: string): void {
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch {
    // Best effort: a leftover folder in the temporary directory does no harm.
  }
}

/** Remove what earlier smoke tests left behind, unless the process that owns a folder is still running. */
function removeOldSmokeFolders(temp: string): void {
  let names: string[];
  try {
    names = readdirSync(temp);
  } catch {
    return;
  }
  for (const name of names) {
    const owner = Number(SMOKE_FOLDER.exec(name)?.[1] ?? Number.NaN);
    if (!Number.isInteger(owner) || owner === process.pid) continue;
    try {
      process.kill(owner, 0); // signal 0 only asks whether the process exists
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') removeFolder(path.join(temp, name));
    }
  }
}

// For development: UNS_XLS_USER_DATA=<folder> keeps this run's settings, log and browser data in
// that folder instead of the usual place, so a trial run cannot touch the real ones.
const userDataOverride = process.env['UNS_XLS_USER_DATA'];
if (userDataOverride && !smokeFile) app.setPath('userData', path.resolve(userDataOverride));

// The smoke test must not read or change the user's settings: it gets a folder of its own.
// That folder is removed on exit; Chromium's helper processes write a few small files back
// as they shut down, and the next smoke test removes those.
if (smokeFile) {
  const temp = app.getPath('temp');
  const smokeData = path.join(temp, `uns-xls-smoke-${process.pid}`);
  removeOldSmokeFolders(temp);
  app.setPath('userData', smokeData);
  process.on('exit', () => removeFolder(smokeData));
}

let log: Logger = createLogger();
let settings: SettingsStore;
/** The stored flight plans on disk. */
let planFile: FlightPlanFile;
let unit: UnitHost;
let sim: SimLinkManager;
let navData: NavDataManager;
/** Why the navigation data in use last time could not be used this time, for the menu. Null when there is nothing to say. */
let navDataProblem: string | null = null;
/** The ground and the borders, for the simulator and the map display. */
let ground: MapStore;
/** What the map display keeps of its settings, on disk. */
let mapMemory: FileUnitStore;
/** The simulator's own window, while it is open. */
let simulatorWindow: BrowserWindow | null = null;
/** The simulator connection window, while it is open. */
let connectionWindow: BrowserWindow | null = null;
/** The flight plan files window, while it is open. */
let plansWindow: BrowserWindow | null = null;
/** The steering panel, while it is open. */
let steeringWindow: BrowserWindow | null = null;
/** The map data window, while it is open. */
let mapDataWindow: BrowserWindow | null = null;
let server: DisplayServer;
const windows = new Set<BrowserWindow>();
/** Records where the main window is right now. Set while there is a main window. */
let rememberMainWindow: (() => void) | null = null;

// --------------------------------------------------------------------- host

async function openServer(): Promise<DisplayServer> {
  const current = settings.value;
  let token = current.pairingToken;
  let port = current.port;
  if (current.networkDisplays) {
    if (!token) token = randomBytes(12).toString('base64url');
    if (port === 0) port = DEFAULT_NETWORK_PORT;
    settings.update({ pairingToken: token, port });
  }
  const start = (usePort: number): Promise<DisplayServer> =>
    startDisplayServer({
      root: webRoot,
      port: usePort,
      lan: current.networkDisplays,
      ...(current.networkDisplays && token ? { token } : {}),
      onDisplay: (connection, info) => {
        if (!info.local) log.info(`display from ${info.remoteAddress}`);
        // Only a display on this computer may change the simulator connection.
        unit.attach(connection, { local: info.local });
      },
      log: (message) => log.warn(message),
    });
  try {
    return await start(port);
  } catch (error) {
    if (port === 0) throw error;
    log.warn(`port ${port} is not available (${error instanceof Error ? error.message : String(error)}); using a free one`);
    return start(0);
  }
}

// ------------------------------------------------------------------ windows

function isOnScreen(bounds: WindowBounds): boolean {
  if (bounds.x === null || bounds.y === null) return false;
  const { x, y } = bounds;
  return screen.getAllDisplays().some(({ workArea }) => {
    const overlapX = Math.min(x + bounds.width, workArea.x + workArea.width) - Math.max(x, workArea.x);
    const overlapY = Math.min(y + bounds.height, workArea.y + workArea.height) - Math.max(y, workArea.y);
    return overlapX >= 120 && overlapY >= 80; // enough of the window to grab
  });
}

/** The address of the display with the parts that are to be shown. */
function displayUrl(): string {
  return `${server.localUrl}?show=${settings.value.show}`;
}

/**
 * A width no larger than the one asked for, with which a window that shows these parts fits the screen it is on. Never
 * less than the least that such a window may have: the system would widen it by itself and leave its height, and so its shape, wrong.
 */
function widthThatFits(width: number, show: ShownParts, screenHeight: number): number {
  return Math.max(MIN_WIDTH[show], Math.round(Math.min(width, screenHeight * MOST_OF_SCREEN * ASPECT[show])));
}

/** Show the map display above the unit, or one of them by itself, in every display window. */
function setShownParts(show: ShownParts): void {
  settings.update({ show });
  for (const window of windows) {
    const [width = START_WIDTH] = window.getContentSize();
    const { workArea } = screen.getDisplayMatching(window.getBounds());
    const fitted = widthThatFits(width, show, workArea.height);
    window.setAspectRatio(ASPECT[show]);
    window.setMinimumSize(MIN_WIDTH[show], Math.round(MIN_WIDTH[show] / ASPECT[show]));
    window.setContentSize(fitted, Math.round(fitted / ASPECT[show]));
    void window.loadURL(displayUrl());
  }
  buildMenu();
}

const MIN_WIDTH: Readonly<Record<ShownParts, number>> = { both: 320, map: 320, unit: 480 };

function openDisplayWindow(primary: boolean): BrowserWindow {
  const { show } = settings.value;
  const aspect = ASPECT[show];
  const saved = primary ? settings.value.window : null;
  const placed = saved !== null && saved.x !== null && saved.y !== null && isOnScreen(saved) ? { x: saved.x, y: saved.y, width: saved.width, height: saved.height } : null;
  const position = placed === null ? {} : { x: placed.x, y: placed.y };
  const { workArea } = placed === null ? screen.getPrimaryDisplay() : screen.getDisplayMatching(placed);
  const width = widthThatFits(saved?.width ?? START_WIDTH, show, workArea.height);

  const window = new BrowserWindow({
    title: 'UNS-XLS',
    width,
    height: Math.round(width / aspect),
    ...position,
    minWidth: MIN_WIDTH[show],
    minHeight: Math.round(MIN_WIDTH[show] / aspect),
    useContentSize: true,
    backgroundColor: '#141516',
    autoHideMenuBar: true,
    alwaysOnTop: settings.value.alwaysOnTop,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // The smoke test's windows may be covered by whatever else is on screen. A covered page has its
      // timers slowed to one a second, which would make the test's timing depend on the desktop.
      ...(smokeFile ? { backgroundThrottling: false } : {}),
    },
  });
  window.setAspectRatio(aspect);
  windows.add(window);

  // A display only ever shows the unit's own pages.
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(server.localUrl)) event.preventDefault();
  });

  if (primary) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const remember = (): void => {
      if (window.isDestroyed() || window.isMinimized() || window.isFullScreen()) return;
      const [x, y] = window.getPosition();
      const [contentWidth, contentHeight] = window.getContentSize();
      settings.update({ window: { x: x ?? null, y: y ?? null, width: contentWidth ?? START_WIDTH, height: contentHeight ?? 0 } });
    };
    const rememberSoon = (): void => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(remember, 500);
    };
    window.on('resize', rememberSoon);
    window.on('move', rememberSoon);
    window.on('close', remember);
    // Quitting must not depend on the timer above: a window moved a moment before is recorded then and there.
    rememberMainWindow = remember;
    window.on('closed', () => {
      if (timer !== null) clearTimeout(timer);
      if (rememberMainWindow === remember) rememberMainWindow = null;
    });
  }

  window.on('closed', () => {
    windows.delete(window);
  });

  void window.loadURL(displayUrl());
  return window;
}

function setAlwaysOnTop(on: boolean): void {
  settings.update({ alwaysOnTop: on });
  for (const window of windows) window.setAlwaysOnTop(on);
  // The steering panel is watched in flight, like the unit: it stays in front with it.
  steeringWindow?.setAlwaysOnTop(on);
}

/** Switch displays on other devices on or off. The display server restarts on its new address. */
async function setNetworkDisplays(on: boolean): Promise<void> {
  settings.update({ networkDisplays: on });
  const previous = server;
  try {
    await previous.close();
    server = await openServer();
  } catch (error) {
    log.error(`could not restart the display server: ${error instanceof Error ? error.message : String(error)}`);
    settings.update({ networkDisplays: false });
    server = await openServer();
  }
  for (const window of windows) void window.loadURL(displayUrl());
  if (connectionWindow !== null) void connectionWindow.loadURL(connectionUrl());
  if (plansWindow !== null) void plansWindow.loadURL(plansUrl());
  if (steeringWindow !== null) void steeringWindow.loadURL(steeringUrl());
  if (mapDataWindow !== null) void mapDataWindow.loadURL(mapDataUrl());
  if (simulatorWindow !== null) void simulatorWindow.loadURL(simulatorUrl());
  buildMenu();
  log.info(`network displays ${settings.value.networkDisplays ? 'on' : 'off'}; display server at ${server.localUrl}`);

  const address = server.lanUrls[0];
  if (settings.value.networkDisplays && address) {
    clipboard.writeText(address);
    void dialog.showMessageBox({
      type: 'info',
      message: 'Displays on other devices are allowed',
      detail:
        `Open this address in a browser on the other device (it has been copied to the clipboard):\n\n${address}\n\n` +
        'Anyone on your network who has this address can press the unit\'s keys. Switch this off when you do not need it.',
    });
  }
}

// ------------------------------------------------------ simulator connection

function connectionUrl(): string {
  return `${server.localUrl}connect.html`;
}

function recordingsFolder(): string {
  return path.join(app.getPath('userData'), 'recordings');
}

/** The unit's pages beside the display, and what opens the window of each. */
const PAGE_WINDOWS: Readonly<Record<string, () => BrowserWindow>> = {
  'connect.html': openConnectionWindow,
  'steer.html': openSteeringWindow,
  'mapdata.html': openMapDataWindow,
  'simulator.html': openSimulatorWindow,
  'plans.html': openPlansWindow,
};

/**
 * A window for one of the unit's own pages, shut in with it. A link to another of those pages brings that
 * page's own window and leaves this one where it is, so the menu finds each page in its window; and no link
 * leads anywhere else. A page that saves files may go to one it has made itself.
 */
function pageWindow(page: string, options: { title: string; width: number; height: number; minWidth: number; minHeight: number; alwaysOnTop?: boolean; savesFiles?: boolean }): BrowserWindow {
  const { savesFiles = false, ...size } = options;
  const window = new BrowserWindow({
    ...size,
    backgroundColor: '#141516',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      ...(smokeFile ? { backgroundThrottling: false } : {}),
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    if (savesFiles && url.startsWith(`blob:${server.localUrl}`)) return;
    const asked = url.startsWith(server.localUrl) ? new URL(url).pathname.slice(1) : '';
    if (asked === page) return;
    event.preventDefault();
    PAGE_WINDOWS[asked]?.();
  });
  return window;
}

/** Open the simulator connection window, or bring it to the front if it is open. */
function openConnectionWindow(): BrowserWindow {
  if (connectionWindow !== null) {
    connectionWindow.focus();
    return connectionWindow;
  }
  const window = pageWindow('connect.html', { title: 'UNS-XLS simulator connection', width: 760, height: 860, minWidth: 380, minHeight: 400 });
  connectionWindow = window;
  window.on('closed', () => {
    if (connectionWindow === window) connectionWindow = null;
  });
  void window.loadURL(connectionUrl());
  return window;
}

// ------------------------------------------------------------------ steering

function steeringUrl(): string {
  return `${server.localUrl}steer.html`;
}

function simulatorUrl(): string {
  return `${server.localUrl}simulator.html`;
}

/** Open the window of the built-in simulator, or bring it to the front if it is open. */
function openSimulatorWindow(): BrowserWindow {
  if (simulatorWindow !== null) {
    simulatorWindow.focus();
    return simulatorWindow;
  }
  const window = pageWindow('simulator.html', { title: 'UNS-XLS simulator', width: 560, height: 900, minWidth: 340, minHeight: 300 });
  simulatorWindow = window;
  window.on('closed', () => {
    if (simulatorWindow === window) simulatorWindow = null;
  });
  void window.loadURL(simulatorUrl());
  return window;
}

function mapDataUrl(): string {
  return `${server.localUrl}mapdata.html`;
}

/** Open the map data window, or bring it to the front if it is open: what the unit tells a map gauge. */
function openMapDataWindow(): BrowserWindow {
  if (mapDataWindow !== null) {
    mapDataWindow.focus();
    return mapDataWindow;
  }
  const window = pageWindow('mapdata.html', { title: 'UNS-XLS map data', width: 520, height: 860, minWidth: 320, minHeight: 300 });
  mapDataWindow = window;
  window.on('closed', () => {
    if (mapDataWindow === window) mapDataWindow = null;
  });
  void window.loadURL(mapDataUrl());
  return window;
}

/** Where the user's aircraft profile files are read from. */
function profilesFolder(): string {
  return path.join(app.getPath('userData'), 'profiles');
}

/** The source of the bridge to FSUIPC, which the link starts when the simulator is on this computer. */
function bridgeFile(): string {
  return path.join(app.getAppPath(), 'bridge', 'fsuipc-bridge.cs');
}

/**
 * Open the steering panel, or bring it to the front if it is open: a small window with the switch
 * that lets the unit move the heading bug. It stays in front of other windows when the unit does.
 */
function openSteeringWindow(): BrowserWindow {
  if (steeringWindow !== null) {
    steeringWindow.focus();
    return steeringWindow;
  }
  const window = pageWindow('steer.html', { title: 'UNS-XLS steering', width: 440, height: 720, minWidth: 320, minHeight: 300, alwaysOnTop: settings.value.alwaysOnTop });
  steeringWindow = window;
  window.on('closed', () => {
    if (steeringWindow === window) steeringWindow = null;
  });
  void window.loadURL(steeringUrl());
  return window;
}

/** Have the unit steer if it does not, and stop if it does: the switch of the steering panel, on a key. */
function toggleSteering(): void {
  const steering = unit.cdu.system.coupling.state === 'off';
  // A connection that cannot set the heading bug: there is nothing to switch on.
  if (!unit.cdu.setSteering(steering) && steering) shell.beep();
}

function showProfilesFolder(): void {
  const folder = profilesFolder();
  try {
    mkdirSync(folder, { recursive: true });
  } catch {
    // It is shown if it exists.
  }
  void shell.openPath(folder);
}

// --------------------------------------------------------- flight plan files

function plansUrl(): string {
  return `${server.localUrl}plans.html`;
}

/** Where the smoke test has the files that the flight plan files window saves put, so that no dialog asks. */
function smokeDownloads(): string {
  return path.join(app.getPath('userData'), 'smoke-downloads');
}

/**
 * Open the flight plan files window, or bring it to the front if it is open. A file that the page
 * writes is saved through the system's own dialog, so the user says where it goes: X-Plane wants
 * its flight plans in one folder of its own.
 */
function openPlansWindow(): BrowserWindow {
  if (plansWindow !== null) {
    plansWindow.focus();
    return plansWindow;
  }
  const window = pageWindow('plans.html', { title: 'UNS-XLS flight plan files', width: 760, height: 860, minWidth: 380, minHeight: 400, savesFiles: true });
  plansWindow = window;
  if (smokeFile) {
    // With no person to answer a dialog, the file goes to a folder of the test's own.
    window.webContents.session.on('will-download', (_event, item) => {
      item.setSavePath(path.join(smokeDownloads(), path.basename(item.getFilename())));
    });
  }
  window.on('closed', () => {
    if (plansWindow === window) plansWindow = null;
  });
  void window.loadURL(plansUrl());
  return window;
}

/** Let the user pick a recorded flight from anywhere on this computer, and play it. */
async function replayRecording(): Promise<void> {
  const folder = recordingsFolder();
  const picked = await dialog.showOpenDialog({
    title: 'Replay a recorded flight',
    defaultPath: folder,
    properties: ['openFile'],
    filters: [{ name: 'UNS-XLS flight recordings', extensions: ['jsonl'] }],
  });
  const file = picked.filePaths[0];
  if (picked.canceled || !file) return;
  await sim.replayFile(file);
}

function showRecordingsFolder(): void {
  const folder = recordingsFolder();
  try {
    mkdirSync(folder, { recursive: true });
  } catch {
    // It is shown if it exists.
  }
  void shell.openPath(folder);
}

/** The navigation database in use, in one line: for the menu and for message boxes. */
function navDataLine(): string {
  const inUse = navData.inUse;
  if (inUse === null) return 'No navigation data in use';
  const { info } = inUse;
  return `${info.source}, cycle ${info.cycle}${info.expires === null ? '' : `, until ${info.expires}`}`;
}

/** Where the map display's data card is kept. */
function cardFolder(): string {
  return path.join(app.getPath('userData'), 'mfd');
}

/** Read a file of navigation data into a database and give it to the unit. */
async function importNavigationData(file: string): Promise<NavDataOutcome> {
  const outcome = await navData.importArinc(file);
  if (outcome.ok) {
    navDataProblem = null;
    // The map display has a data card of its own, made from the same file.
    try {
      const { card } = await makeCard(file, cardFolder());
      log.info(`map display: data card made, ${path.basename(card)}`);
      const opened = openCard([cardFolder()], (message) => log.warn(message));
      if (opened !== null) unit.setMapCard(opened);
    } catch (error) {
      log.warn(`map display: no data card could be made: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  buildMenu(); // its first line says which data is in use
  return outcome;
}

/** Let the user pick the FAA's CIFP file from anywhere on this computer, and read it in. */
async function chooseNavigationData(): Promise<void> {
  const picked = await dialog.showOpenDialog({
    title: 'Import navigation data',
    message: 'Choose the FAA CIFP file (FAACIFP18)',
    properties: ['openFile'],
  });
  const file = picked.filePaths[0];
  if (picked.canceled || !file) return;
  const outcome = await importNavigationData(file);
  if (!outcome.ok) {
    void dialog.showMessageBox({ type: 'warning', message: 'The navigation data was not imported', detail: outcome.reason });
    return;
  }
  const taken = outcome.imported?.taken;
  const routes = outcome.imported?.routes;
  const count = (value: number | undefined): string => (value ?? 0).toLocaleString('en-US');
  void dialog.showMessageBox({
    type: 'info',
    message: 'Navigation data imported',
    detail:
      `${navDataLine()}.\n` +
      `${count(taken?.airport)} airports, ${count(taken?.runway)} runways, ${count((taken?.vor ?? 0) + (taken?.ndb ?? 0))} navaids, ${count(taken?.fix)} waypoints.\n` +
      `${count(routes?.airways)} airways, ${count(routes?.sids)} departures, ${count(routes?.stars)} arrivals, ${count(routes?.approaches)} approaches.\n\n` +
      'For flight simulation only. Not for navigation.',
  });
}

function buildMenu(): void {
  const isMac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: 'appMenu' } satisfies MenuItemConstructorOptions] : []),
    {
      label: 'Unit',
      submenu: [
        { label: 'New Display Window', accelerator: 'CmdOrCtrl+N', click: () => void openDisplayWindow(false) },
        { type: 'separator' },
        {
          label: 'Always on Top',
          type: 'checkbox',
          checked: settings.value.alwaysOnTop,
          click: (item) => setAlwaysOnTop(item.checked),
        },
        { type: 'separator' },
        { label: 'Open Display in Browser', click: () => void shell.openExternal(server.localUrl) },
        { label: 'Copy Display Address', click: () => clipboard.writeText(server.localUrl) },
        { type: 'separator' },
        {
          label: 'Allow Displays on Other Devices',
          type: 'checkbox',
          checked: settings.value.networkDisplays,
          click: (item) => void setNetworkDisplays(item.checked),
        },
        {
          label: 'Copy Address for Other Devices',
          enabled: server.lanUrls.length > 0,
          click: () => clipboard.writeText(server.lanUrls[0] ?? ''),
        },
        ...(isMac ? [] : [{ type: 'separator' } satisfies MenuItemConstructorOptions, { role: 'quit' } satisfies MenuItemConstructorOptions]),
      ],
    },
    {
      label: 'Simulator',
      submenu: [
        { label: 'Built-in Simulator…', accelerator: 'CmdOrCtrl+B', click: () => void openSimulatorWindow() },
        { label: 'Simulator Connection…', accelerator: 'CmdOrCtrl+L', click: () => void openConnectionWindow() },
        { type: 'separator' },
        { label: 'Steering…', accelerator: 'CmdOrCtrl+J', click: () => void openSteeringWindow() },
        { label: 'Steer, or Stop Steering', accelerator: 'CmdOrCtrl+Shift+J', click: () => toggleSteering() },
        { label: 'Show Aircraft Profiles Folder', click: () => showProfilesFolder() },
        { type: 'separator' },
        { label: 'Map Data…', click: () => void openMapDataWindow() },
        { type: 'separator' },
        { label: 'Replay a Recorded Flight…', click: () => void replayRecording() },
        { label: 'Show Recordings Folder', click: () => showRecordingsFolder() },
      ],
    },
    {
      label: 'Flight Plans',
      submenu: [{ label: 'Flight Plan Files…', click: () => void openPlansWindow() }],
    },
    {
      label: 'Navigation Data',
      submenu: [
        { label: navDataLine(), enabled: false },
        // After an update that stores the data differently, the data loaded before cannot be used: say so here.
        ...(navDataProblem === null ? [] : [{ label: navDataProblem, enabled: false } satisfies MenuItemConstructorOptions]),
        { type: 'separator' },
        { label: 'Import FAA CIFP File…', click: () => void chooseNavigationData() },
        {
          label: 'Use No Navigation Data',
          enabled: navData.inUse !== null,
          click: () => {
            navData.useNone();
            buildMenu();
          },
        },
      ],
    },
    {
      label: 'View',
      submenu: [
        ...(
          [
            ['both', 'Map Display and UNS-XLS', 'CmdOrCtrl+1'],
            ['map', 'Map Display Only', 'CmdOrCtrl+2'],
            ['unit', 'UNS-XLS Only', 'CmdOrCtrl+3'],
          ] as const
        ).map(([show, label, accelerator]): MenuItemConstructorOptions => ({ label, accelerator, type: 'radio', checked: settings.value.show === show, click: () => setShownParts(show) })),
        { type: 'separator' },
        {
          label: 'Show Key Hotspots',
          accelerator: 'CmdOrCtrl+Shift+H',
          click: (_item, window) => {
            if (window instanceof BrowserWindow) {
              void window.webContents.executeJavaScript("for (const id of ['unit', 'stack']) document.getElementById(id).classList.toggle('show-hotspots')");
            }
          },
        },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --------------------------------------------------------------- smoke test

/** A line of the FAA's file format, 132 characters, with text put at the given columns (counted from 1). */
function arincLine(fields: Record<number, string>): string {
  const line = Array<string>(132).fill(' ');
  for (const [column, text] of Object.entries(fields)) {
    [...text].forEach((character, index) => {
      line[Number(column) - 1 + index] = character;
    });
  }
  return line.join('');
}

/** Navigation data for the smoke test: one made-up airport with one runway, in a file of the FAA's format. */
function smokeNavigationFile(): string {
  const lines = [
    arincLine({ 1: 'HDR01SMOKETEST', 21: '001P0132', 29: '0000002', 36: '2613' }),
    // A longest runway of 5,000 feet, hard: an airport for the closest airports of the direct-to key.
    arincLine({ 1: 'SUSAP KSMKK2A', 22: '0', 28: '050 H', 33: 'N33000000W117000000', 52: 'E0120', 57: '00100', 94: 'SMOKE TEST FIELD' }),
    arincLine({ 1: 'SUSAP KSMKK2GRW09', 22: '0', 23: '05000', 28: '0900', 33: 'N33000000W117003000', 67: '00100', 78: '100' }),
  ];
  return `${lines.join('\n')}\n`;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What a display page reports about itself (see the debug object at the end of renderer/main.ts). */
interface DisplayReport {
  link: string;
  title: string;
  scratchpad: string;
  keyboardEntry: boolean;
}

async function reportOf(window: BrowserWindow): Promise<DisplayReport | null> {
  const json: unknown = await window.webContents.executeJavaScript(
    `(() => {
      const d = globalThis.unsxls;
      if (!d) return 'null';
      const row = d.screen ? d.screen.rows[0].spans.map((s) => s.text).join(' ') : '';
      return JSON.stringify({
        link: d.link.status,
        title: row,
        scratchpad: d.screen ? d.screen.scratchpad.text : '',
        keyboardEntry: d.keyboardEntry,
      });
    })()`,
  );
  return JSON.parse(String(json)) as DisplayReport | null;
}

/** Where the middle of an element is in the window, for input events. */
async function centerOf(window: BrowserWindow, selector: string): Promise<{ x: number; y: number }> {
  return (await window.webContents.executeJavaScript(
    `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();` +
      ' return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()',
  )) as { x: number; y: number };
}

/** A real left click in the middle of an element, as the mouse would deliver it. */
async function click(window: BrowserWindow, selector: string): Promise<void> {
  const { x, y } = await centerOf(window, selector);
  window.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  window.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  await delay(250);
}

/** Activate an item of the Unit menu exactly as a click on it would. */
function clickUnitMenuItem(label: string, window: BrowserWindow): boolean {
  const unitMenu = Menu.getApplicationMenu()?.items.find((item) => item.label === 'Unit')?.submenu;
  const item = unitMenu?.items.find((candidate) => candidate.label === label);
  if (!item) return false;
  item.click(undefined, window, window.webContents);
  return true;
}

async function runSmokeTest(first: BrowserWindow, file: string): Promise<void> {
  const problems: string[] = [];
  const expect = (condition: boolean, problem: string): void => {
    if (!condition) problems.push(problem);
  };
  const watch = (window: BrowserWindow, name: string): void => {
    window.webContents.on('console-message', (details) => {
      if (details.level === 'error') problems.push(`${name} console error: ${details.message}`);
    });
    window.webContents.on('did-fail-load', (_event, code, description) => {
      problems.push(`${name} failed to load: ${code} ${description}`);
    });
    window.webContents.on('render-process-gone', (_event, details) => {
      problems.push(`${name} renderer stopped: ${details.reason}`);
    });
  };
  watch(first, 'window 1');

  const timeout = setTimeout(() => {
    console.error('smoke-test problem: timed out');
    console.log('smoke-test: FAILED');
    app.exit(1);
  }, 120_000);

  try {
    await delay(settings.value.selfTestSeconds * 1000 + 2000); // page load plus the self test

    const power = unit.cdu.snapshot();
    const shown = await reportOf(first);
    console.log(`smoke-test unit after power-up: ${JSON.stringify(power)}`);
    console.log(`smoke-test window 1 shows: ${JSON.stringify(shown)}`);
    expect(power.pageId === 'INITIALIZATION', `expected the unit on INITIALIZATION, found ${power.pageId}`);
    expect(shown?.link === 'live', `window 1 is not connected to the unit (${shown?.link ?? 'no page'})`);
    expect(shown?.title.includes('INITIALIZATION') === true, 'window 1 does not show the INITIALIZATION page');

    // Real input events: an on-screen key, the scratchpad, then the PC keyboard.
    first.focus();
    first.webContents.focus();
    await click(first, '[data-key="K"]');
    await click(first, '.scratchpad');
    first.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'M' });
    first.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'M' });
    await delay(300);
    const typed = await reportOf(first);
    console.log(`smoke-test after clicking K and typing M: unit buffer "${unit.cdu.snapshot().buffer}", window 1 ${JSON.stringify(typed)}`);
    expect(unit.cdu.snapshot().buffer === 'KM', `expected the unit's entry buffer to be KM, found "${unit.cdu.snapshot().buffer}"`);
    expect(typed?.scratchpad === 'KM', `window 1 scratchpad shows "${typed?.scratchpad ?? ''}", expected KM`);
    expect(typed?.keyboardEntry === true, 'clicking the scratchpad did not switch keyboard entry on');

    const image = await first.webContents.capturePage();
    await writeFile(file, image.toPNG());
    console.log(`smoke-test screenshot: ${file} (${image.getSize().width}x${image.getSize().height})`);

    // The main window's size and position are remembered in the settings.
    // They have to fit the screen, however small it is: a window that reaches past its edge is moved, and made smaller, when it is opened again.
    const { workArea } = screen.getDisplayMatching(first.getBounds());
    const placeWidth = Math.round(Math.min(620, workArea.height * 0.8 * ASPECT.both));
    first.setContentSize(placeWidth, Math.round(placeWidth / ASPECT.both));
    first.setPosition(workArea.x + 140, workArea.y + Math.round(Math.min(100, workArea.height * 0.08)));
    await delay(1000);
    const [placedX, placedY] = first.getPosition();
    const [placedWidth, placedHeight] = first.getContentSize();
    const remembered = settings.value.window;
    console.log(`smoke-test window placed at ${placedX},${placedY} ${placedWidth}x${placedHeight}; settings remember ${JSON.stringify(remembered)}`);
    expect(
      remembered !== null && remembered.x === placedX && remembered.y === placedY && remembered.width === placedWidth && remembered.height === placedHeight,
      'the window position and size were not saved to the settings',
    );

    // Menu: Always on Top.
    expect(clickUnitMenuItem('Always on Top', first), 'the Unit menu has no Always on Top item');
    await delay(200);
    console.log(`smoke-test always on top: window ${first.isAlwaysOnTop()}, settings ${settings.value.alwaysOnTop}`);
    expect(first.isAlwaysOnTop() && settings.value.alwaysOnTop, 'Always on Top did not take effect');

    // Both must reach the settings file by themselves, a moment after the change, and the log file must exist.
    await delay(900);
    const userData = app.getPath('userData');
    const onDisk = JSON.parse(await readFile(path.join(userData, 'settings.json'), 'utf8')) as Record<string, unknown>;
    const diskWindow = onDisk['window'] as Record<string, unknown> | null;
    console.log(`smoke-test settings file: window ${JSON.stringify(diskWindow)}, alwaysOnTop ${String(onDisk['alwaysOnTop'])}`);
    expect(onDisk['alwaysOnTop'] === true && diskWindow?.['x'] === placedX && diskWindow?.['width'] === placedWidth, 'the settings file does not hold what was set');
    const logText = await readFile(path.join(userData, 'logs', 'uns-xls.log'), 'utf8');
    expect(logText.includes('started; display server at'), 'the log file has no start-up line');

    // Menu: New Display Window. The second display must show the same unit.
    expect(clickUnitMenuItem('New Display Window', first), 'the Unit menu has no New Display Window item');
    await delay(2000);
    const second = [...windows].find((window) => window !== first);
    if (!second) throw new Error('New Display Window did not open a window');
    watch(second, 'window 2');
    expect(second.isAlwaysOnTop(), 'a new window did not inherit Always on Top');
    const other = await reportOf(second);
    console.log(`smoke-test window 2 shows: ${JSON.stringify(other)}; displays attached: ${unit.displayCount}`);
    expect(other?.link === 'live', 'window 2 is not connected to the unit');
    expect(other?.scratchpad === 'KM', `window 2 scratchpad shows "${other?.scratchpad ?? ''}", expected KM`);
    expect(other?.keyboardEntry === false, 'keyboard entry leaked from window 1 to window 2');
    expect(unit.displayCount === 2, `expected 2 displays attached, found ${unit.displayCount}`);

    // Closing a window must not stop the unit.
    first.close();
    await delay(800);
    console.log(`smoke-test after closing window 1: unit buffer "${unit.cdu.snapshot().buffer}", displays attached: ${unit.displayCount}`);
    expect(unit.cdu.snapshot().power === 'on', 'the unit stopped when a window was closed');
    expect(unit.cdu.snapshot().buffer === 'KM', 'the unit lost its state when a window was closed');
    expect(unit.displayCount === 1, `expected 1 display attached after closing one, found ${unit.displayCount}`);

    // With every window closed the unit still runs, and a window opened later picks it up
    // in the place the main window was left.
    second.close();
    await delay(800);
    console.log(`smoke-test with no window: unit power "${unit.cdu.snapshot().power}", buffer "${unit.cdu.snapshot().buffer}", displays attached: ${unit.displayCount}`);
    expect(windows.size === 0 && unit.displayCount === 0, 'a display was still attached with every window closed');
    expect(unit.cdu.snapshot().power === 'on' && unit.cdu.snapshot().buffer === 'KM', 'the unit did not survive having no window');
    const third = openDisplayWindow(true);
    watch(third, 'window 3');
    await delay(2000);
    const reopened = await reportOf(third);
    const [reopenedX, reopenedY] = third.getPosition();
    const [reopenedWidth, reopenedHeight] = third.getContentSize();
    console.log(`smoke-test reopened window at ${reopenedX},${reopenedY} ${reopenedWidth}x${reopenedHeight} shows: ${JSON.stringify(reopened)}`);
    expect(reopened?.link === 'live' && reopened?.scratchpad === 'KM', 'a window opened later did not show the running unit');
    expect(
      reopenedX === placedX && reopenedY === placedY && reopenedWidth === placedWidth && reopenedHeight === placedHeight,
      'the reopened window did not come back where the main window was left',
    );

    // The simulator connection. Its window opens from the menu and shows that there is none;
    // the built-in simulator, chosen on that page with a click, feeds the unit; the choice is
    // remembered; and switching it off again leaves the unit without a link.
    const connectItem = Menu.getApplicationMenu()
      ?.items.find((item) => item.label === 'Simulator')
      ?.submenu?.items.find((item) => item.label === 'Simulator Connection…');
    expect(connectItem !== undefined, 'the Simulator menu has no Simulator Connection item');
    connectItem?.click(undefined, third, third.webContents);
    await delay(1500);
    const panel = connectionWindow;
    if (!panel) throw new Error('Simulator Connection did not open a window');
    watch(panel, 'connection window');
    const panelText = async (id: string): Promise<string> =>
      String(await panel.webContents.executeJavaScript(`document.getElementById(${JSON.stringify(id)}).textContent`));
    /** A real click on something in the connection window, scrolled into view first: the page is longer than the window. */
    const clickInPanel = async (selector: string): Promise<void> => {
      await panel.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center' })`);
      await delay(100);
      await click(panel, selector);
    };
    const before = await panelText('state-text');
    await clickInPanel('input[name="link"][value="internal"]');
    await clickInPanel('#connect');
    await delay(1500);
    const flying = await panelText('state-text');
    const position = unit.cdu.system.position;
    console.log(
      `smoke-test simulator connection: window showed "${before}", then "${flying}"; unit link state "${unit.cdu.system.sim.state}", ` +
        `position ${position ? `${position.lat.toFixed(3)}, ${position.lon.toFixed(3)}` : 'none'}; settings remember "${settings.value.simulator.link}"`,
    );
    expect(before === 'No simulator connection', `the connection window started with "${before}"`);
    expect(flying === 'SIMULATOR: live', `after choosing the built-in simulator the connection window shows "${flying}"`);
    expect(unit.cdu.system.sim.state === 'live' && position !== null, 'the built-in simulator did not feed the unit');
    expect(settings.value.simulator.link === 'internal', 'the choice of connection was not remembered');

    // The connection to MSFS, as far as it goes without one: nothing listens at the address given, and the
    // link has to say so. That it says this, and not that the node-simconnect package is missing or cannot
    // be loaded, shows that the application finds the package and makes the link's own connection from here.
    const nothingThere = createServer();
    await new Promise<void>((resolve) => nothingThere.listen(0, '127.0.0.1', resolve));
    const closedPort = (nothingThere.address() as AddressInfo).port;
    await new Promise<void>((resolve) => nothingThere.close(() => resolve()));
    await sim.choose({ link: 'msfs', host: '127.0.0.1', port: closedPort, recording: null });
    await delay(1500);
    const msfs = unit.cdu.system.sim.status;
    console.log(`smoke-test MSFS link with nothing at its address: state "${msfs.state}", "${msfs.detail}"`);
    expect(msfs.state === 'connecting' && msfs.detail === `MSFS is not answering at 127.0.0.1:${closedPort}`, `the MSFS link, with nothing to connect to, reported ${JSON.stringify(msfs)}`);

    // And the one to FSUIPC, as far: with nobody at the address of a bridge, and with the bridge's own file where the application looks for it.
    await sim.choose({ link: 'fsuipc', host: '127.0.0.1', port: closedPort, recording: null });
    await delay(1000);
    const fsuipc = unit.cdu.system.sim.status;
    console.log(`smoke-test FSUIPC link with nothing at its address: state "${fsuipc.state}", "${fsuipc.detail}"; the bridge is ${existsSync(bridgeFile()) ? 'there' : 'missing'}`);
    expect(fsuipc.state === 'connecting' && fsuipc.detail === `the bridge to FSUIPC is not answering at 127.0.0.1:${closedPort}`, `the FSUIPC link, with nothing to connect to, reported ${JSON.stringify(fsuipc)}`);
    expect(existsSync(bridgeFile()), `the bridge to FSUIPC is not at ${bridgeFile()}`);

    await clickInPanel('input[name="link"][value="off"]');
    await clickInPanel('#connect');
    await delay(800);
    expect(unit.cdu.system.sim.link === null, 'switching the connection off left a link attached');
    panel.close();
    await delay(400);
    expect(connectionWindow === null, 'the connection window did not close');

    // Navigation data: a small file in the FAA's format is read into a database, the unit finds its
    // airport there, the choice is remembered, and the unit goes back to having none. This is also
    // where it shows that Node's SQLite loads inside the application.
    const navFile = path.join(app.getPath('userData'), 'smoke-nav.dat');
    await writeFile(navFile, smokeNavigationFile(), 'latin1');
    const imported = await importNavigationData(navFile);
    const found = unit.cdu.system.findWaypoint('KSMK');
    const databaseLine = unit.cdu.system.listMessages().find((message) => message.id === 'NDB')?.text ?? 'none';
    console.log(
      `smoke-test navigation data: ${imported.ok ? `${imported.inUse.info.source}, cycle ${imported.inUse.info.cycle}` : `not imported (${imported.reason})`}; ` +
        `KSMK found ${found.length} time(s), with ${found[0]?.continuation?.map((record) => record.ident).join(' ') ?? 'no runway'}; ` +
        `message line "${databaseLine}"; settings remember ${JSON.stringify(settings.value.navDatabase)}`,
    );
    expect(imported.ok, 'the navigation data file was not imported');
    expect(found.length === 1 && found[0]?.kind === 'airport' && found[0]?.continuation?.[0]?.ident === 'RW09', 'the unit did not find the airport of the imported navigation data');
    expect(databaseLine === 'NDB- WW EXP 21JAN', `the database line on SYSTEM MESSAGES reads "${databaseLine}"`);
    expect(settings.value.navDatabase === 'arinc-424-2613.sqlite', 'the navigation database in use was not remembered');

    // Flight plans: the unit is initialized at the airport of that data, a plan is built with the unit's
    // own keys, and it must be in the file on disk without anything being asked to save it.
    const keys = (...pressed: string[]): void => {
      for (const word of pressed) {
        if (isKeyId(word)) unit.cdu.press(word);
        else for (const char of word) unit.cdu.typeChar(char);
      }
    };
    keys('BACK', 'BACK', 'KSMK', 'ENTER', 'ENTER', 'ENTER'); // the two letters typed earlier rubbed out; identifier, its data, its position
    const listed = unit.cdu.snapshot().pageId;
    keys('R2', 'ENTER', 'KSMK', 'ENTER', 'ENTER', 'RW09', 'ENTER', 'ENTER'); // a new plan, and two waypoints taken from their pages
    keys('R5', 'ENTER'); // SELECT: the plan becomes the active one
    await planFile.flush();
    const plansOnDisk = JSON.parse(await readFile(planFile.file, 'utf8')) as { version?: unknown; plans?: { number?: unknown; waypoints?: { ident?: unknown }[] }[] };
    const diskPlan = plansOnDisk.plans?.[0];
    const diskIdents = diskPlan?.waypoints?.map((waypoint) => String(waypoint.ident)).join(' ') ?? '';
    const activeIdents = unit.cdu.system.plans.waypoints('active').map((waypoint) => waypoint.ident).join(' ');
    console.log(
      `smoke-test flight plans: after initialization the unit showed ${String(listed)}; the file on disk has plan ${String(diskPlan?.number)} with "${diskIdents}"; ` +
        `the active plan is "${activeIdents}" on ${String(unit.cdu.snapshot().pageId)}`,
    );
    expect(listed === 'FPL_LIST', `after initialization the unit showed ${String(listed)}, not the list of flight plans`);
    expect(plansOnDisk.version === PLANS_VERSION && plansOnDisk.plans?.length === 1 && diskPlan?.number === 1 && diskIdents === 'KSMK RW09', 'the flight plan built on the unit is not in the file on disk');
    expect(activeIdents === 'KSMK RW09' && unit.cdu.snapshot().pageId === 'ACTIVE_FPL', 'selecting the stored plan did not make it the active one');

    // The direct-to key, with a real click: the list of the active plan, then the closest airports, which the database
    // inside the application has to find by their runways, and direct to the nearest. That makes the leg being flown.
    await click(third, '[data-key="DTO"]');
    await delay(300);
    const directPage = unit.cdu.snapshot().pageId;
    const directTitle = (await reportOf(third))?.title ?? '';
    keys('PRV');
    const closestPage = unit.cdu.snapshot().pageId;
    const nearest = unit.cdu.getScreen().rows[1]?.spans.map((span) => span.text).join(' ') ?? '';
    keys('ENTER');
    const flown = unit.cdu.system.tracker.leg;
    console.log(
      `smoke-test direct-to: the key showed ${String(directPage)} ("${directTitle}"), then ${String(closestPage)} with "${nearest}"; ` +
        `ENTER made the leg ${flown === null ? 'none' : `${flown.from?.ident ?? 'DIRECT'} to ${flown.to.ident}`} on ${String(unit.cdu.snapshot().pageId)}`,
    );
    expect(directPage === 'DIRECT' && directTitle.includes('DIRECT'), `the direct-to key showed ${String(directPage)} ("${directTitle}")`);
    expect(closestPage === 'DIR_CLOSEST' && nearest.includes('KSMK'), `the closest airports page showed "${nearest}" on ${String(closestPage)}`);
    expect(flown !== null && flown.from === null && flown.to.ident === 'KSMK' && unit.cdu.snapshot().pageId === 'NAV_1', 'ENTER on the closest airport did not make a leg direct to it');

    // The steering. With that leg, and the built-in simulator chosen again on the connection page, the steering panel
    // is opened from the menu. A real click there tries the heading bug: the unit moves the built-in aircraft's bug five
    // degrees, sees it there, and puts it back. Another click has the unit steer: the bug goes where the unit puts it,
    // through the link, and the simulator's own word of where its bug is comes back the same. One more, and it lets go.
    connectItem?.click(undefined, third, third.webContents);
    await delay(1500);
    const againPanel = connectionWindow;
    if (!againPanel) throw new Error('Simulator Connection did not open a window the second time');
    watch(againPanel, 'connection window, for the steering');
    const inPanel = (panelWindow: BrowserWindow) => async (selector: string): Promise<void> => {
      await panelWindow.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center' })`);
      await delay(100);
      await click(panelWindow, selector);
    };
    const inAgainPanel = inPanel(againPanel);
    await inAgainPanel('input[name="link"][value="internal"]');
    await inAgainPanel('#connect');
    await delay(1500);
    const pointer = String(await againPanel.webContents.executeJavaScript(`document.getElementById('steer-text').textContent`));
    expect(pointer === 'Off: the unit does not move the heading bug', `the connection page said "${pointer}" of the steering`);

    const steeringItem = Menu.getApplicationMenu()
      ?.items.find((item) => item.label === 'Simulator')
      ?.submenu?.items.find((item) => item.label === 'Steering…');
    expect(steeringItem !== undefined, 'the Simulator menu has no Steering item');
    steeringItem?.click(undefined, third, third.webContents);
    await delay(1500);
    const steerPanel = steeringWindow;
    if (!steerPanel) throw new Error('Steering did not open a window');
    watch(steerPanel, 'steering panel');
    const inSteerPanel = inPanel(steerPanel);
    const steerPanelText = async (id: string): Promise<string> => String(await steerPanel.webContents.executeJavaScript(`document.getElementById(${JSON.stringify(id)}).textContent`));
    const steerText = (): Promise<string> => steerPanelText('steer-text');
    const unasked = await steerText();
    const bugAtFirst = unit.cdu.system.sim.slow?.autopilot.headingBugMag ?? null;
    await inSteerPanel('#test');
    // The bug stays away for a second, and the aircraft says where its bug is once a second.
    await delay(3000);
    const tried = await steerPanelText('test-result');
    const test = unit.cdu.system.steeringPanel().test;
    const bugAfterTest = unit.cdu.system.sim.slow?.autopilot.headingBugMag ?? null;
    console.log(`smoke-test heading bug test: "${tried}" (${test.state}); the bug was on ${bugAtFirst?.toFixed(1) ?? 'unknown'}, and is on ${bugAfterTest?.toFixed(1) ?? 'unknown'} afterwards`);
    expect(test.state === 'taken' && tried.startsWith('The aircraft takes the heading bug'), `the test of the heading bug said "${tried}"`);
    expect(bugAtFirst !== null && bugAfterTest !== null && Math.abs(bugAtFirst - bugAfterTest) < 0.01, 'the test of the heading bug did not put the bug back');
    expect(test.toMag !== null && bugAtFirst !== null && Math.abs(((test.toMag - bugAtFirst + 540) % 360) - 180 - 5) < 0.11, 'the test of the heading bug did not move the bug five degrees');
    const bugBefore = unit.cdu.system.sim.slow?.autopilot.headingBugMag ?? null;
    await inSteerPanel('#steer');
    await delay(2500);
    const steering = await steerText();
    const asked = unit.cdu.system.coupling.bugMag;
    const bugNow = unit.cdu.system.sim.slow?.autopilot.headingBugMag ?? null;
    const coupled = unit.cdu.system.coupling.state;
    await inSteerPanel('#steer');
    await delay(600);
    const stopped = await steerText();
    console.log(
      `smoke-test steering: the page said "${unasked}", then "${steering}" (${coupled}); the unit put the bug on ${asked === null ? 'nothing' : asked.toFixed(1)} ` +
        `and the aircraft's bug went from ${bugBefore === null ? 'unknown' : bugBefore.toFixed(1)} to ${bugNow === null ? 'unknown' : bugNow.toFixed(1)}; then "${stopped}" (${unit.cdu.system.coupling.state})`,
    );
    expect(unasked === 'Off: the unit does not move the heading bug', `before it was asked to steer the page said "${unasked}"`);
    expect(steering === 'The unit is moving the heading bug' && coupled === 'active', `asked to steer, the page said "${steering}" and the unit was ${coupled}`);
    expect(asked !== null && bugNow !== null && bugBefore !== null && Math.abs(asked - bugNow) < 0.11 && Math.abs(bugNow - bugBefore) > 1, 'the heading bug of the built-in aircraft did not go where the unit put it');
    expect(stopped === 'Off: the unit does not move the heading bug' && unit.cdu.system.coupling.state === 'off', `told to stop, the page said "${stopped}"`);
    // What the unit tells a map gauge: the page shows the aircraft and the leg from the line alone. A link on the
    // connection page opens its window and leaves the connection page in its own; the menu item brings the same
    // window, not a second one; and the link back brings the connection window.
    await inAgainPanel('#to-map-data');
    await delay(1500);
    const mapPanel = mapDataWindow;
    if (!mapPanel) throw new Error('the link on the connection page did not open the map data window');
    watch(mapPanel, 'map data');
    const pageIn = (window: BrowserWindow): string => new URL(window.webContents.getURL()).pathname;
    const mapItem = Menu.getApplicationMenu()
      ?.items.find((item) => item.label === 'Simulator')
      ?.submenu?.items.find((item) => item.label === 'Map Data…');
    expect(mapItem !== undefined, 'the Simulator menu has no Map Data item');
    const windowsOpen = BrowserWindow.getAllWindows().length;
    mapItem?.click(undefined, third, third.webContents);
    await inPanel(mapPanel)('#to-connection');
    await delay(500);
    expect(mapDataWindow === mapPanel && connectionWindow === againPanel && BrowserWindow.getAllWindows().length === windowsOpen, 'the menu item or the link back opened a second window');
    expect(pageIn(againPanel) === '/connect.html' && pageIn(mapPanel) === '/mapdata.html', `the links left ${pageIn(againPanel)} in the connection window and ${pageIn(mapPanel)} in the map data window`);
    const onMap = async (script: string): Promise<string> => String(await mapPanel.webContents.executeJavaScript(script));
    const mapSays = (): Promise<string> => onMap("document.getElementById('line-text').textContent");
    const [sending, onTheLine, drawn] = [await mapSays(), await onMap("document.getElementById('values').textContent"), await onMap("document.querySelectorAll('#view .line.active').length + ' active, ' + document.querySelectorAll('#view .aircraft').length + ' aircraft'")];
    const flownTo = unit.cdu.system.tracker.leg?.to.ident ?? 'no leg';
    console.log(`smoke-test map data: "${sending}"; drawn: ${drawn}; ${onTheLine.replace(/\s+/g, ' ').slice(0, 200)}`);
    expect(sending === 'Sending once a second' && drawn === '1 active, 1 aircraft', `the map data page said "${sending}" and drew ${drawn}`);
    expect(onTheLine.includes(`to ${flownTo}`) && onTheLine.includes('NM, bearing'), `the map data page did not show the leg to ${flownTo}: ${onTheLine}`);

    // The map display above the unit, with real clicks. OK twice leads past its start-up pages to the map. VIEW switches
    // it to the flight plan, the unit's flight plan page then offers STEP, and STEP moves the mark to the next waypoint.
    const inDisplay = async (script: string): Promise<string> => String(await third.webContents.executeJavaScript(script));
    const rowsOfUnit = (): string[] => unit.cdu.getScreen().rows.map((line) => line.spans.map((span) => span.text).join(' '));
    third.focus();
    for (const key of ['KEY1', 'KEY1']) await click(third, `[data-control="${key}"]`);
    await delay(1300);
    const mapLit = Number(await inDisplay('globalThis.unsxls.map.lit'));
    const lampsLit = await inDisplay("[...document.querySelectorAll('.gauge-lamp.bar.lit')].length + ' of ' + document.querySelectorAll('.gauge-lamp.bar').length");
    await click(third, '[data-control="KEY4"]');
    // The stored plan, which has both its waypoints on the page wherever the aircraft is: the active plan, the list, the plan.
    await click(third, '[data-key="FPL"]');
    await click(third, '[data-key="FPL"]');
    keys('R2', 'ENTER');
    await delay(200);
    const inPlan = rowsOfUnit();
    await click(third, '[data-key="R4"]');
    const stepped = rowsOfUnit();
    await click(third, '[data-control="KEY4"]');
    const back = rowsOfUnit();
    console.log(`smoke-test map display: ${mapLit} pixels lit, lamps ${lampsLit}; in PLAN "${inPlan.find((line) => line.includes('<CTR>')) ?? 'no mark'}", after STEP "${stepped.find((line) => line.includes('<CTR>')) ?? 'no mark'}"`);
    expect(mapLit > 5000 && lampsLit === '1 of 5', `the map display has ${mapLit} pixels lit and ${lampsLit} lamps, and should show its map`);
    const marked = (rows: string[]): number => rows.findIndex((line) => line.includes('<CTR>'));
    expect(inPlan.some((line) => line.includes('STEP')) && marked(inPlan) > 0, `with the map display in PLAN the flight plan page read ${JSON.stringify(inPlan)}`);
    expect(marked(stepped) > marked(inPlan), `after STEP the flight plan page read ${JSON.stringify(stepped)}`);
    expect(!back.some((line) => line.includes('STEP') || line.includes('<CTR>')), 'back in MAP the flight plan page still offers STEP');

    // The simulator's own window, from the menu: a real click pauses the world, and another lets it go on.
    const simulatorItem = Menu.getApplicationMenu()
      ?.items.find((item) => item.label === 'Simulator')
      ?.submenu?.items.find((item) => item.label === 'Built-in Simulator…');
    expect(simulatorItem !== undefined, 'the Simulator menu has no Built-in Simulator item');
    simulatorItem?.click(undefined, third, third.webContents);
    await delay(1500);
    const simulatorPanel = simulatorWindow;
    if (!simulatorPanel) throw new Error('Built-in Simulator did not open a window');
    watch(simulatorPanel, 'simulator window');
    const simulatorSays = async (): Promise<string> => String(await simulatorPanel.webContents.executeJavaScript(`document.getElementById('now-text').textContent`));
    const inTheAir = await simulatorSays();
    await inPanel(simulatorPanel)('#pause');
    await delay(500);
    const standing = [await simulatorSays(), unit.cdu.system.sim.ownship?.paused];
    await inPanel(simulatorPanel)('#pause');
    await delay(500);
    console.log(`smoke-test simulator window: "${inTheAir}", then "${standing[0]}", then "${await simulatorSays()}"`);
    expect(inTheAir.startsWith('Flying') && String(standing[0]).startsWith('Paused') && standing[1] === true && unit.cdu.system.sim.ownship?.paused === false, 'the simulator window did not pause the flight, or did not let it go on');
    simulatorPanel.close();

    // The View menu: the unit by itself, and the two together again. The window keeps the shape of what it shows.
    const viewItem = (label: string): void => Menu.getApplicationMenu()?.items.find((item) => item.label === 'View')?.submenu?.items.find((item) => item.label === label)?.click(undefined, third, third.webContents);
    const shapeOf = async (): Promise<string> => {
      await delay(1500);
      const [width = 1, height = 1] = third.getContentSize();
      return `${(width / height).toFixed(2)}, map ${await inDisplay("document.getElementById('map').hidden ? 'hidden' : 'shown'")}`;
    };
    // From a window narrower than the unit by itself may be.
    third.setContentSize(400, Math.round(400 / ASPECT.both));
    await delay(500);
    viewItem('UNS-XLS Only');
    const alone = await shapeOf();
    viewItem('Map Display and UNS-XLS');
    const together = await shapeOf();
    console.log(`smoke-test View menu: the unit by itself ${alone}; both ${together}; settings remember "${settings.value.show}"`);
    expect(alone === `${ASPECT.unit.toFixed(2)}, map hidden` && together === `${ASPECT.both.toFixed(2)}, map shown`, `the View menu made windows of ${alone} and ${together}`);
    await inAgainPanel('input[name="link"][value="off"]');
    await inAgainPanel('#connect');
    await delay(800);
    expect(unit.cdu.system.sim.link === null, 'switching the connection off after the steering left a link attached');
    await delay(1000);
    const without = await mapSays();
    expect(without === 'Sending, without a position', `with the connection off the map data page said "${without}"`);
    mapPanel.close();
    const noLink = await steerText();
    expect(noLink === 'No simulator connection', `with the connection off the steering panel said "${noLink}"`);
    steerPanel.close();
    againPanel.close();
    await delay(400);
    expect(connectionWindow === null && steeringWindow === null && mapDataWindow === null, 'the connection window, the steering panel and the map data window did not close after the steering');

    // Flight plan files. The window opens from the menu and lists the plan that was just built. The plan is written
    // as a file for X-Plane with a real click, and what lands on disk is read back here. Then a file is chosen on the
    // page, as a person chooses one, and read in with a real click: it must be the unit's second stored plan, with
    // its two places of the pilot's own, and it must be in the file of stored plans without anything being asked.
    const filesItem = Menu.getApplicationMenu()
      ?.items.find((item) => item.label === 'Flight Plans')
      ?.submenu?.items.find((item) => item.label === 'Flight Plan Files…');
    expect(filesItem !== undefined, 'the Flight Plans menu has no Flight Plan Files item');
    filesItem?.click(undefined, third, third.webContents);
    await delay(1500);
    const filesPanel = plansWindow;
    if (!filesPanel) throw new Error('Flight Plan Files did not open a window');
    watch(filesPanel, 'flight plan files window');
    const inFiles = async (script: string): Promise<string> => String(await filesPanel.webContents.executeJavaScript(script));
    const clickInFiles = async (selector: string): Promise<void> => {
      await filesPanel.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center' })`);
      await delay(100);
      await click(filesPanel, selector);
    };
    const listedPlans = await inFiles("document.getElementById('plans').textContent");
    await clickInFiles('#write');
    await delay(1500);
    const writtenAs = await inFiles("document.getElementById('export-summary').textContent");
    const savedFile = await readFile(path.join(smokeDownloads(), 'KSMKRW09.fms'), 'utf8').catch(() => '');
    console.log(`smoke-test flight plan files: the window lists "${listedPlans}"; writing said "${writtenAs}"; the file on disk is ${JSON.stringify(savedFile)}`);
    expect(listedPlans.includes('KSMK to RW09, 2 waypoints'), `the flight plan files window lists "${listedPlans}"`);
    expect(writtenAs === 'Written as KSMKRW09.fms.', `after writing a file the window says "${writtenAs}"`);
    expect(
      savedFile === 'I\n1100 Version\nCYCLE 2613\nADEP KSMK\nDES RW09\nNUMENR 2\n1 KSMK ADEP 100.000000 33.000000 -117.000000\n28 RW09 DES 0.000000 33.000000 -117.008333\n',
      'the flight plan was not saved as a file for X-Plane',
    );

    const fileToRead = path.join(app.getPath('userData'), 'smoke-plan.fms');
    await writeFile(
      fileToRead,
      ['I', '1100 Version', 'CYCLE 2613', 'ADEP KSMK', 'DES SMOKE1', 'NUMENR 3', '1 KSMK ADEP 100.000000 33.000000 -117.000000', '28 +33.200_-117.100 DRCT 0.000000 33.200000 -117.100000', '28 SMOKE1 DES 0.000000 33.400000 -117.200000', ''].join('\n'),
      'utf8',
    );
    // The file is put on the page's own file field through the browser's debugging interface: what the page then
    // does with it is exactly what it does with a file picked in the dialog, which no test can click through.
    const debug = filesPanel.webContents.debugger;
    debug.attach('1.3');
    const { root: pageRoot } = (await debug.sendCommand('DOM.getDocument')) as { root: { nodeId: number } };
    const { nodeId: fileField } = (await debug.sendCommand('DOM.querySelector', { nodeId: pageRoot.nodeId, selector: '#file' })) as { nodeId: number };
    await debug.sendCommand('DOM.setFileInputFiles', { nodeId: fileField, files: [fileToRead] });
    debug.detach();
    await clickInFiles('#read');
    await delay(1500);
    const readInAs = await inFiles("document.getElementById('import-summary').textContent");
    const secondPlan = unit.cdu.system.plans.waypoints(2).map((waypoint) => `${waypoint.ident}/${waypoint.kind}`).join(' ');
    await planFile.flush();
    const numbersOnDisk = (JSON.parse(await readFile(planFile.file, 'utf8')) as { plans?: { number?: unknown }[] }).plans?.map((plan) => String(plan.number)).join(',') ?? '';
    console.log(`smoke-test flight plan files: reading said "${readInAs}"; stored plan 2 is "${secondPlan}"; the file of stored plans has plans ${numbersOnDisk}`);
    expect(readInAs === 'Flight plan 2: KSMK to SMOKE1, 3 waypoints. Read from an X-Plane .fms file, version 1100.', `after reading a file the window says "${readInAs}"`);
    expect(secondPlan === 'KSMK/airport WPT001/pilot SMOKE1/pilot', `the file was read into the unit as "${secondPlan}"`);
    expect(unit.cdu.system.pilotWaypoint('SMOKE1') !== null, 'a place of the pilot\'s own that came with the file is not the unit\'s');
    expect(numbersOnDisk === '1,2', 'the plan that was read from a file is not in the file of stored plans');
    filesPanel.close();
    await delay(400);
    expect(plansWindow === null, 'the flight plan files window did not close');
    navData.useNone();
    expect(unit.cdu.system.findWaypoint('KSMK').length === 0 && settings.value.navDatabase === null, 'the unit kept navigation data it was told to drop');

    // A long press with the real mouse: holding ON for three seconds switches the unit off.
    // The display has to keep confirming the hold for that to work, so this covers it end to end.
    // A window that loses focus lets go of its keys, as it should. When someone is using this
    // computer while the test runs, that happens here and the hold proves nothing either way.
    // So it is tried up to three times, and if focus was lost every time the check is reported
    // as not made rather than as failed. A hold that fails with focus kept is a failure.
    const onKey = await centerOf(third, '[data-key="ON"]');
    const holdOn = async (): Promise<{ power: string; lostFocus: boolean }> => {
      let lostFocus = false;
      const noteBlur = (): void => {
        lostFocus = true;
      };
      third.on('blur', noteBlur);
      third.focus();
      third.webContents.focus();
      third.webContents.sendInputEvent({ type: 'mouseDown', x: onKey.x, y: onKey.y, button: 'left', clickCount: 1 });
      await delay(3500);
      const power = unit.cdu.snapshot().power;
      third.webContents.sendInputEvent({ type: 'mouseUp', x: onKey.x, y: onKey.y, button: 'left', clickCount: 1 });
      third.off('blur', noteBlur);
      return { power, lostFocus };
    };
    let held = await holdOn();
    for (let attempt = 2; attempt <= 3 && held.power === 'on' && held.lostFocus; attempt++) {
      console.log(`smoke-test ON hold interrupted: the window lost focus; attempt ${attempt} of 3`);
      await delay(2000);
      held = await holdOn();
    }
    if (held.power === 'on' && held.lostFocus) {
      skipped.push('the long press of ON (the window lost focus in all three attempts; this computer is in use)');
    } else {
      await delay(1800);
      console.log(`smoke-test ON held for 3.5 s: unit power "${held.power}", then "${unit.cdu.snapshot().power}"`);
      expect(held.power === 'shutdown' || held.power === 'off', `holding ON did not start the shutdown (power "${held.power}")`);
      expect(unit.cdu.snapshot().power === 'off', 'the unit did not switch off after ON was held');
      await click(third, '[data-key="ON"]');
      await delay(settings.value.selfTestSeconds * 1000 + 800);
      const restarted = unit.cdu.snapshot();
      console.log(`smoke-test after a short press of ON: ${JSON.stringify({ power: restarted.power, pageId: restarted.pageId, buffer: restarted.buffer })}`);
      expect(restarted.power === 'on' && restarted.pageId === 'INITIALIZATION' && restarted.buffer === '', 'the unit did not come back on with a short press of ON');
      // Switched off and on: the stored plan is still there, and the active plan is not.
      const plans = unit.cdu.system.plans;
      console.log(`smoke-test flight plans after the power-off: stored plan 1 has ${plans.waypoints(1).length} waypoints, the active plan ${plans.waypoints('active').length}`);
      expect(plans.waypoints(1).length === 2 && plans.waypoints('active').length === 0, 'a power-off did not keep the stored plan and lose the active one');
    }
  } catch (error) {
    problems.push(`smoke test stopped: ${error instanceof Error ? error.message : String(error)}`);
  }

  clearTimeout(timeout);
  for (const problem of problems) console.error(`smoke-test problem: ${problem}`);
  const last = [...windows][0];
  if (problems.length > 0 || !last) {
    console.log('smoke-test: FAILED');
    app.exit(1);
    return;
  }

  // The way out is the real one. The window is moved and the application quit in the same
  // breath, as when someone drags it aside and quits: the new place must still be saved.
  // The check itself is in the will-quit handler, once everything has been shut down.
  last.setPosition(190, 140);
  const [quitX, quitY] = last.getPosition();
  smokeQuitCheck = { x: quitX ?? 0, y: quitY ?? 0 };
  app.quit();
}

/** Set by the smoke test just before it quits: where the settings file must say the window is. */
let smokeQuitCheck: { x: number; y: number } | null = null;
/** Checks the smoke test could not make, and why. They are reported, and do not count as failures. */
const skipped: string[] = [];

/** The last step of the smoke test, run when the application has finished shutting down. */
function checkAfterQuit(): void {
  if (smokeQuitCheck === null) return;
  const expected = smokeQuitCheck;
  let saved: { x?: unknown; y?: unknown } | null = null;
  let logText = '';
  try {
    const userData = app.getPath('userData');
    saved = (JSON.parse(readFileSync(path.join(userData, 'settings.json'), 'utf8')) as { window: { x?: unknown; y?: unknown } | null }).window;
    logText = readFileSync(path.join(userData, 'logs', 'uns-xls.log'), 'utf8');
  } catch (error) {
    console.error(`smoke-test problem: the files could not be read after quitting: ${error instanceof Error ? error.message : String(error)}`);
  }
  const placeSaved = saved?.x === expected.x && saved?.y === expected.y;
  const stopLogged = logText.includes('stopped');
  console.log(`smoke-test at quit: window moved to ${expected.x},${expected.y}; settings file says ${JSON.stringify(saved)}; stop line in the log: ${stopLogged}`);
  if (!placeSaved) console.error('smoke-test problem: a window moved just before quitting was not saved');
  if (!stopLogged) console.error('smoke-test problem: the log does not record that the application stopped');
  if (placeSaved && stopLogged) {
    for (const check of skipped) console.log(`smoke-test not checked: ${check}`);
    console.log(skipped.length === 0 ? 'smoke-test: OK' : `smoke-test: OK, with ${skipped.length} check not made (see above)`);
    return; // the application goes on to exit with code 0
  }
  console.log('smoke-test: FAILED');
  app.exit(1);
}

// ------------------------------------------------------------------ startup

async function startApplication(): Promise<void> {
  const userData = app.getPath('userData');
  log = createLogger({ file: path.join(userData, 'logs', 'uns-xls.log'), echo: !app.isPackaged });
  settings = new SettingsStore(path.join(userData, 'settings.json'), {
    onError: (error) => log.warn(`settings could not be saved: ${error instanceof Error ? error.message : String(error)}`),
  });
  await settings.load();

  // The stored flight plans: read before the unit starts, and written from then on whenever one changes.
  planFile = new FlightPlanFile(path.join(userData, 'flight-plans.json'), {
    onError: (error) => log.warn(`flight plans could not be saved: ${error instanceof Error ? error.message : String(error)}`),
  });
  const storedPlans = await planFile.load();
  for (const problem of storedPlans.problems) log.warn(`flight plans: ${problem}`);
  if (storedPlans.copy !== null) log.warn(`flight plans: the file as it was has been kept as ${storedPlans.copy}`);

  // The ground, and the map display with its data card. They are in the program's own folder, or, in a checkout of the
  // project, where the project's tools put them. Whatever is not there is left out, and the display says so.
  const project = path.resolve(webRoot, '..', '..', 'data');
  const mapFolder = [path.join(userData, 'map'), ...(app.isPackaged ? [] : [path.join(project, 'map')])].find((folder) => existsSync(folder)) ?? path.join(userData, 'map');
  ground = openMapStore(mapFolder, (message) => log.warn(message));
  log.info(ground.packs.length > 0 ? `terrain: ${ground.packs.join(', ')}` : 'terrain: none');
  const card = openCard([cardFolder(), ...(app.isPackaged || smokeFile ? [] : [path.join(project, 'mfd')])], (message) => log.warn(message));
  log.info(card === null ? 'map display: no data card' : `map display: data card of ${card.info.source}, cycle ${card.info.cycle}`);
  mapMemory = new FileUnitStore(path.join(userData, 'mapdisplay.json'), {
    unit: 'mapdisplay',
    onError: (error) => log.warn(`the map display's settings could not be saved: ${error instanceof Error ? error.message : String(error)}`),
  });
  for (const problem of mapMemory.load().problems) log.warn(`the map display's settings: ${problem}`);

  unit = new UnitHost({
    selfTestMs: settings.value.selfTestSeconds * 1000,
    terrain: ground.terrain,
    map: { store: mapMemory, borders: ground.borders, ...(card === null ? {} : { card }) },
    storedPlans: storedPlans.plans,
    storedProcedures: storedPlans.procedures,
    log: (message) => log.info(message),
  });
  planFile.keep(unit.cdu.system.plans);
  unit.start();

  // The navigation database: the one in use last time, if its file is still there. None until the user imports one.
  navData = new NavDataManager({
    unit,
    folder: path.join(userData, 'navdb'),
    log: (message) => log.info(message),
    onChange: (name) => {
      settings.update({ navDatabase: name });
    },
  });
  const lastDatabase = settings.value.navDatabase;
  if (lastDatabase !== null) {
    const outcome = navData.use(lastDatabase);
    if (!outcome.ok) navDataProblem = outcome.reason;
  }

  // The simulator link: the one chosen last time, which is none until the user has chosen one.
  sim = new SimLinkManager({
    unit,
    recordingsFolder: recordingsFolder(),
    profilesFolder: profilesFolder(),
    bridgeFile: bridgeFile(),
    appVersion: app.getVersion(),
    log: (message) => log.info(message),
    onChoice: (choice) => {
      settings.update({ simulator: choice });
    },
  });
  unit.setSimPanel(sim);
  // The smoke test starts with no link, whatever a settings file says: it must not go looking on the network.
  if (!smokeFile) void sim.choose(settings.value.simulator);

  server = await openServer();
  log.info(`UNS-XLS ${app.getVersion()} started; display server at ${server.localUrl}`);

  buildMenu();
  const first = openDisplayWindow(true);
  if (smokeFile) void runSmokeTest(first, smokeFile);

  // Plans that could not be read are not lost without a word: the user is told once, and where the file is.
  if (storedPlans.problems.length > 0 && !smokeFile) {
    const kept =
      storedPlans.copy === null
        ? 'No copy of the file could be made. It is left as it is, and flight plans are not saved until the program is started again.'
        : `The file as it was has been kept as ${path.basename(storedPlans.copy)}, in ${path.dirname(storedPlans.copy)}.`;
    void dialog.showMessageBox({
      type: 'warning',
      message: 'Stored flight plans could not all be read',
      detail: `${storedPlans.problems.map((problem) => `${problem.charAt(0).toUpperCase()}${problem.slice(1)}.`).join('\n')}\n\n${kept}`,
    });
  }
}

// One unit per computer: a second launch opens another display on the running unit.
if (!smokeFile && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (app.isReady()) openDisplayWindow(false);
  });

  app.whenReady().then(startApplication).catch((error: unknown) => {
    console.error(error);
    app.exit(1);
  });

  app.on('activate', () => {
    // macOS: the application keeps running with no window; clicking its icon opens a display again.
    if (app.isReady() && windows.size === 0 && !smokeFile) openDisplayWindow(true);
  });

  app.on('window-all-closed', () => {
    // On macOS the unit keeps running with no window. Elsewhere there is no way back in yet, so quit.
    if (process.platform !== 'darwin' && !smokeFile) app.quit();
  });

  app.on('will-quit', checkAfterQuit);

  let stopping = false;
  app.on('before-quit', (event) => {
    if (stopping || !settings) return;
    stopping = true;
    event.preventDefault();
    void (async () => {
      // Everything that is still only in memory goes to disk before the windows close.
      rememberMainWindow?.();
      // The simulator link gets a moment to tell the simulator that it is going. One that is stuck does not keep the program from quitting.
      await Promise.race([sim?.close().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 3000))]);
      unit?.stop();
      navData?.close();
      ground?.close();
      await mapMemory?.flush();
      await planFile?.flush();
      await settings.flush();
      await server?.close().catch(() => {});
      log.info('UNS-XLS stopped');
      await log.flush();
      app.quit();
    })();
  });
}
