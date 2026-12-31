#!/usr/bin/env node
/**
 * Run UNS-XLS's checks inside a container, so that no window opens on this computer.
 *
 *   node tools/container.mjs          type check, import rules, tests, manual pictures, then the Electron smoke test
 *   node tools/container.mjs check    the first four only (npm run check)
 *   node tools/container.mjs smoke    the Electron smoke test only
 *   node tools/container.mjs windows  the bridge to FSUIPC against a stand-in for FSUIPC, under Wine
 *                                     (test/fsuipc-windows.test.ts; it is not part of the first)
 *
 * As npm scripts: npm run verify, npm run check:container, npm run smoke, npm run check:windows.
 *
 * Why: the smoke test drives the real Electron application with mouse and keyboard
 * events. On the desktop its windows come to the front and take the keyboard focus,
 * which is a nuisance for whoever is working there (npm run smoke:host does that, for
 * the rare case it is wanted). In the container the application runs on a virtual
 * screen (Xvfb) that nobody sees.
 *
 * What goes into the container, and what does not:
 *   - The image is built from tools/container/Dockerfile, package.json and
 *     package-lock.json, and nothing else. The one for `windows` is built from
 *     tools/container/windows.Dockerfile alone.
 *   - For each run, the files that git tracks or would track (everything that is not
 *     ignored) are packed and piped in. Ignored files never go in: not node_modules,
 *     not dist, not data.
 *   - Nothing in the project folder is mounted, so a run cannot change a file here.
 *     The one thing that comes back is the smoke test's screenshot, in dist/container/. It is
 *     copied out of the container, not written through a mounted folder, so that the engine
 *     can be on another computer.
 *
 * Needs a container engine with the docker command: OrbStack, Docker Desktop or Docker. To run
 * on another computer, name its docker context in DOCKER_CONTEXT.
 * The Electron in the container runs with --no-sandbox, because a container does not
 * allow the process isolation Chromium's sandbox wants; the application itself is unchanged.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2] ?? 'all';
if (!['all', 'check', 'smoke', 'windows'].includes(mode)) {
  console.error('usage: node tools/container.mjs [check|smoke|windows]');
  process.exit(2);
}

function docker(args, options = {}) {
  return spawnSync('docker', args, { cwd: root, encoding: 'utf8', ...options });
}

if (docker(['info', '--format', '{{.ServerVersion}}']).status !== 0) {
  console.error('No container engine answered. Start OrbStack (or Docker) and try again.');
  process.exit(2);
}

// ------------------------------------------------------------------ the image
// One image per state of the dependencies: it is rebuilt only when one of these files changes.
const windows = mode === 'windows';
const contextFiles = windows ? ['tools/container/windows.Dockerfile'] : ['tools/container/Dockerfile', 'package.json', 'package-lock.json'];
const family = windows ? 'uns-xls-windows' : 'uns-xls-check';
const fingerprint = createHash('sha256');
for (const file of contextFiles) fingerprint.update(readFileSync(path.join(root, file)));
const image = `${family}:${fingerprint.digest('hex').slice(0, 12)}`;

if (docker(['image', 'inspect', image], { stdio: 'ignore' }).status !== 0) {
  console.log(`Building ${image} (first run, or the dependencies changed). This downloads ${windows ? 'Wine, two compilers and .NET for Wine, about 350 MB' : 'Node, Electron\'s libraries and Electron itself'}.`);
  // The build context is a tar of exactly these files, with the Dockerfile at its top.
  const context = spawn('tar', ['-cf', '-', '-C', path.join(root, 'tools/container'), path.basename(contextFiles[0]), '-C', root, ...contextFiles.slice(1)], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  const build = spawn('docker', ['build', '--file', path.basename(contextFiles[0]), '--tag', image, '-'], { stdio: [context.stdout, 'inherit', 'inherit'] });
  const status = await new Promise((resolve) => build.on('close', resolve));
  if (status !== 0) {
    console.error('The image could not be built.');
    process.exit(1);
  }
  // An image for an earlier state of the dependencies is of no further use, and each is over a gigabyte.
  const tags = docker(['image', 'ls', family, '--format', '{{.Repository}}:{{.Tag}}']).stdout.split('\n').filter(Boolean);
  for (const tag of tags) if (tag !== image) docker(['image', 'rm', tag], { stdio: 'ignore' });
}

// ---------------------------------------------------------------- the sources
// Tracked files and untracked files that are not ignored: the work as it stands, without anything ignored.
const listed = spawnSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
if (listed.status !== 0) {
  console.error('git could not list the project files.');
  process.exit(1);
}
const files = listed.stdout.split('\0').filter((file) => file !== '' && !file.toLowerCase().endsWith('.pdf'));

// ---------------------------------------------------------------- the run
const steps = [];
if (windows) steps.push('UNS_XLS_WINE=1 xvfb-run -a timeout 300 node --test test/fsuipc-windows.test.ts');
if (mode === 'all' || mode === 'check') steps.push('npm run check');
if (mode === 'all' || mode === 'smoke') {
  // The screenshot is copied out even when the test fails, since that is when it is most wanted.
  steps.push('xvfb-run -a -s "-screen 0 1600x1200x24" npm run smoke:host -- --no-sandbox');
}
const script = `set -e; mkdir -p /work; tar -xf - -C /work; cd /work; ${steps.join(' && ')}`;

const out = path.join(root, 'dist', 'container');
mkdirSync(out, { recursive: true });

const pack = spawn('tar', ['--no-xattrs', '--null', '-T', '-', '-cf', '-'], {
  cwd: root,
  stdio: ['pipe', 'pipe', 'inherit'],
  env: { ...process.env, COPYFILE_DISABLE: '1' }, // no macOS side files in the archive
});
pack.stdin.end(files.join('\0'));

/** Named, so that the screenshot can be fetched out of it before it is removed. */
const name = `uns-xls-run-${process.pid}-${Date.now().toString(36)}`;
const run = spawn(
  'docker',
  ['run', '--name', name, '--interactive', '--init', '--shm-size=1g', image, 'sh', '-c', script],
  { stdio: [pack.stdout, 'pipe', 'pipe'] },
);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    docker(['rm', '--force', name], { stdio: 'ignore' });
    process.exit(130);
  });
}

/** Pass a stream on line by line, without Chromium's complaints that a container has no D-Bus. */
function relay(from, to) {
  let rest = '';
  from.setEncoding('utf8');
  from.on('data', (chunk) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) if (!line.includes(':ERROR:dbus/')) to.write(`${line}\n`);
  });
  from.on('end', () => {
    if (rest !== '' && !rest.includes(':ERROR:dbus/')) to.write(rest);
  });
}
relay(run.stdout, process.stdout);
relay(run.stderr, process.stderr);
const code = await new Promise((resolve) => run.on('close', resolve));
if (mode === 'all' || mode === 'smoke') {
  const picture = path.join(out, 'smoke.png');
  const copied = docker(['cp', `${name}:/work/dist/smoke.png`, picture]).status === 0;
  console.log(copied ? `Screenshot of the smoke test: ${path.relative(process.cwd(), picture)}` : 'The smoke test left no screenshot.');
}
docker(['rm', '--force', name], { stdio: 'ignore' });
process.exit(code ?? 1);
