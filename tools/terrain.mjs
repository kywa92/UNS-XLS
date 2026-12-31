#!/usr/bin/env node
/**
 * The ground under the map: fetch what it is made from, make the packs, look at them.
 *
 *   node tools/terrain.mjs status               what is there: downloads, packs, lines
 *   node tools/terrain.mjs fetch us|world       download the public files (says which and how large; asks for --yes)
 *   node tools/terrain.mjs build [us|world|lines]   make the packs, all of them or one
 *   node tools/terrain.mjs at 36.5786 -118.2920     how high the ground is there, and from which pack
 *
 * Two packs, and the first goes before the second where both know a place:
 *
 *   us      data/map/terrain-us.sqlite      from five tiles of GMTED2010: 10 to 50 degrees north, 150 to 60 degrees
 *                                           west, less the open Pacific. Without Alaska and Hawaii.
 *   world   data/map/terrain-world.sqlite   from the whole of GMTED2010: 84 degrees north to 56 degrees south
 *
 * and data/map/lines.json, the borders of countries and states.
 *
 * GMTED2010 is the US Geological Survey's, and in the public domain. It is used at 30 seconds of arc, about half a
 * mile, in the edition that has the highest ground of each cell. The outlines are Natural Earth's, 1:10 million, also
 * in the public domain. The two sets of GMTED2010 are one work: inside the United States they have the same numbers.
 *
 * Everything is under data/, which git ignores. Not for navigation.
 */

import { createWriteStream, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sources = path.join(root, 'data', 'map-source');
const packs = path.join(root, 'data', 'map');
const GMTED = 'https://edcintl.cr.usgs.gov/downloads/sciweb1/shared/topo/downloads/GMTED';
const NATURAL_EARTH = 'https://naciscdn.org/naturalearth/10m';

/** The public files, by what they are for. Sizes in bytes, as the servers gave them on 2026-12-29. */
const FILES = {
  us: [
    ['W150', '30N150W', 17_339_076],
    ['W120', '30N120W', 17_339_077],
    ['W090', '30N090W', 17_339_076],
    ['W120', '10N120W', 17_339_076],
    ['W090', '10N090W', 17_339_076],
  ].map(([folder, tile, bytes]) => ({ file: `gmted2010/us/${tile}_20101117_gmted_max300.tif`, url: `${GMTED}/Global_tiles_GMTED/300darcsec/max/${folder}/${tile}_20101117_gmted_max300.tif`, bytes })),
  world: [{ file: 'gmted2010/world/mx30_grd.zip', url: `${GMTED}/Grid_ZipFiles/mx30_grd.zip`, bytes: 248_593_143 }],
  outlines: [
    ['physical', 'ne_10m_land', 3_269_070],
    ['physical', 'ne_10m_lakes', 2_349_685],
    ['cultural', 'ne_10m_admin_1_states_provinces_lines', 5_993_148],
    ['cultural', 'ne_10m_admin_0_boundary_lines_land', 1_036_202],
  ].map(([folder, name, bytes]) => ({ file: `natural-earth/${name}.zip`, url: `${NATURAL_EARTH}/${folder}/${name}.zip`, bytes })),
};

const megabytes = (bytes) => `${(bytes / 1_000_000).toFixed(1)} MB`;
const at = ({ file }) => path.join(sources, file);
const whole = (entry) => existsSync(at(entry)) && statSync(at(entry)).size === entry.bytes;
const packPath = (name) => path.join(packs, `terrain-${name}.sqlite`);
const linesPath = path.join(packs, 'lines.json');

function stop(message) {
  console.error(message);
  process.exit(1);
}

function need(kinds) {
  const missing = kinds.flatMap((kind) => FILES[kind]).filter((entry) => !whole(entry));
  if (missing.length > 0) stop(`These files are missing or not whole:\n${missing.map((entry) => `  ${path.relative(root, at(entry))}`).join('\n')}\nGet them with: node tools/terrain.mjs fetch ${kinds[0] === 'world' ? 'world' : 'us'}`);
}

async function fetchFiles(kind) {
  if (kind !== 'us' && kind !== 'world') stop('fetch what? us or world');
  const wanted = [...FILES[kind], ...FILES.outlines].filter((entry) => !whole(entry));
  if (wanted.length === 0) return console.log('Everything is there already.');
  console.log(`To download, ${megabytes(wanted.reduce((sum, { bytes }) => sum + bytes, 0))} in all, public domain:`);
  for (const { url, bytes } of wanted) console.log(`  ${megabytes(bytes).padStart(9)}  ${url}`);
  if (!process.argv.includes('--yes')) stop('Say --yes to download them.');
  for (const entry of wanted) {
    mkdirSync(path.dirname(at(entry)), { recursive: true });
    const response = await fetch(entry.url);
    if (!response.ok || response.body === null) stop(`${entry.url}: ${response.status}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(`${at(entry)}.part`));
    const { size } = statSync(`${at(entry)}.part`);
    if (size !== entry.bytes) stop(`${entry.file} came with ${size} bytes in place of ${entry.bytes}. It may have been changed since this tool was written; it is kept as ${entry.file}.part.`);
    renameSync(`${at(entry)}.part`, at(entry));
    console.log(`  ${entry.file}`);
  }
}

async function build(which) {
  const { readArcGrid, readGeoTiff, readShapes, ZipFile } = await import('../src/host/terrain/files.ts');
  mkdirSync(packs, { recursive: true });
  const ringsOf = (name) => readShapes(new ZipFile(path.join(sources, 'natural-earth', `${name}.zip`))).flatMap(({ parts }) => parts);
  if (which !== 'lines') {
    const { buildTerrainPack, Outlines } = await import('../src/host/terrain/build.ts');
    for (const name of which === undefined ? ['us', 'world'] : [which]) {
      need([name, 'outlines']);
      const started = Date.now();
      const grids = name === 'us' ? FILES.us.map((entry) => readGeoTiff(at(entry))) : [readArcGrid(new ZipFile(at(FILES.world[0])))];
      let said = 0;
      const report = buildTerrainPack(
        packPath(name),
        { name: name === 'us' ? 'United States' : 'World', source: 'GMTED2010, 30 arc-seconds, maximum elevation (US Geological Survey); coast and lakes from Natural Earth 1:10m', created: new Date().toISOString() },
        { grids, land: new Outlines(ringsOf('ne_10m_land')), lakes: new Outlines(ringsOf('ne_10m_lakes')) },
        (done) => {
          if (done - said < 0.1 && done < 1) return;
          said = done;
          process.stdout.write(`\r${name}: ${Math.round(done * 100)} %`);
        },
      );
      const { land, lake, sea } = report.cells;
      console.log(`\r${name}: ${report.tiles.join(' + ')} tiles, ${megabytes(statSync(packPath(name)).size)}, ground from ${report.lowestFeet} to ${report.highestFeet} feet, ${((land / (land + lake + sea)) * 100).toFixed(1)} % land and ${((lake / (land + lake + sea)) * 100).toFixed(1)} % lakes, in ${((Date.now() - started) / 1000).toFixed(0)} s`);
    }
  }
  if (which === undefined || which === 'lines') {
    need(['outlines']);
    const { buildMapLines } = await import('../src/host/terrain/lines.ts');
    const lines = buildMapLines({
      country: readShapes(new ZipFile(path.join(sources, 'natural-earth', 'ne_10m_admin_0_boundary_lines_land.zip'))),
      state: readShapes(new ZipFile(path.join(sources, 'natural-earth', 'ne_10m_admin_1_states_provinces_lines.zip')), ['min_zoom']),
    });
    writeFileSync(`${linesPath}.part`, JSON.stringify(lines));
    renameSync(`${linesPath}.part`, linesPath);
    console.log(`lines: ${lines.lines.length} borders, ${megabytes(statSync(linesPath).size)}`);
  }
}

async function openPacks() {
  const { TerrainPack } = await import('../src/host/terrain/pack.ts');
  return ['us', 'world'].filter((name) => existsSync(packPath(name))).map((name) => TerrainPack.open(packPath(name), (message) => console.error(message)));
}

async function look(lat, lon) {
  if (!(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) stop('at where? A latitude and a longitude in degrees, north and east positive, for example: at 36.5786 -118.2920');
  const { groundFeet, isWater, NO_TERRAIN, TERRAIN_LEVELS, TerrainReader } = await import('../src/core/terrain/terrain.ts');
  for (const pack of await openPacks()) {
    const levels = TERRAIN_LEVELS.map((_level, index) => new TerrainReader(pack, index).at(lat, lon));
    console.log(`${pack.info.name.padEnd(14)} ${levels.map((ground) => (ground === NO_TERRAIN ? 'not covered' : `${groundFeet(ground)} ft${isWater(ground) ? ' (water)' : ''}`)).join(', ')}`);
    pack.close();
  }
}

async function status() {
  for (const [kind, entries] of Object.entries(FILES)) {
    const have = entries.filter(whole).length;
    console.log(`${kind.padEnd(9)} ${have} of ${entries.length} public files (${megabytes(entries.reduce((sum, { bytes }) => sum + bytes, 0))})`);
  }
  for (const pack of await openPacks()) {
    console.log(`pack      ${pack.info.name}, made ${pack.info.created}: ${pack.info.coverage.map(({ south, west, north, east }) => `${south} to ${north}, ${west} to ${east}`).join('; ')}`);
    pack.close();
  }
  console.log(`lines     ${existsSync(linesPath) ? megabytes(statSync(linesPath).size) : 'not made'}`);
}

const [command, ...rest] = process.argv.slice(2).filter((argument) => !argument.startsWith('--'));
if (command === 'fetch') await fetchFiles(rest[0]);
else if (command === 'build') {
  if (rest[0] !== undefined && !['us', 'world', 'lines'].includes(rest[0])) stop('build what? us, world or lines, or nothing for all three');
  await build(rest[0]);
} else if (command === 'at') await look(Number(rest[0]), Number(rest[1]));
else if (command === 'status' || command === undefined) await status();
else stop('node tools/terrain.mjs status | fetch us|world | build [us|world|lines] | at <latitude> <longitude>');
