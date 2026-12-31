#!/usr/bin/env node
/**
 * Fill in the screen pictures of user-manual.html from the unit itself.
 *
 *   node tools/manual-screens.mjs           redraw every screen in the manual
 *   node tools/manual-screens.mjs --check   change nothing; exit 1 if the manual is out of date
 *
 * A screen in the manual is written like this, with the <pre> left empty:
 *
 *   <figure class="screen" data-keys="KSNA ENTER">
 *   <pre class="glass"></pre>
 *   <figcaption>What the reader should notice.</figcaption>
 *   </figure>
 *
 * This tool starts a unit, presses the keys in data-keys and puts what the unit
 * then shows into the <pre>, so a picture can never show something the unit does
 * not do. data-keys is a list separated by spaces:
 *
 *   ENTER, R2, PLAN ...   a key id from src/core/cdu/keys.ts: that key is pressed
 *   KSNA, N334089 ...     anything else: typed one character at a time
 *   hold:ON               the key is pressed and held for three seconds
 *   sim:past-trm          the simulator's aircraft is somewhere else, at a later time: a moment of a
 *                         flight along the demonstration plan from KSNA by TRM to KDAL (demoScene in
 *                         test/support/sim.ts lists them). Needs data-sim="live"
 *   map:plan              the map display above the unit is switched to its PLAN view, so that the unit offers STEP
 *
 * Other attributes: data-nav="demo" loads the small demonstration
 * database, and data-nav="dated" the same database saying where it is from and
 * when it runs out, as real navigation data does; data-plans="demo" starts the
 * unit with three stored flight plans (test/fixtures/nav.ts);
 * data-start="self-test" shows the unit before its self test ends.
 * The clock always starts at 18:42 on 25 December 2026, as in the tests.
 *
 * data-sim attaches a simulator before the keys are pressed (the made-up
 * aircraft of test/support/sim.ts, fed the way a link feeds the unit):
 *
 *   data-sim="live"        a live link: X-Plane over UDP at 192.168.1.20
 *   data-sim="searching"   a link that is still looking for its simulator
 *   data-sim="lost"        a link that was live and has lost its simulator
 *   data-sim="landed"      a live link, after a flight from 20:43 to 22:45
 *
 * data-flight="arc:on" has the unit fly an approach or a holding pattern by itself, with the built-in aircraft, up to
 * the moment that is named, and then presses the keys. test/support/manual-flights.ts lists the moments. It brings a
 * simulator, a database and a flight plan of its own, so data-nav, data-plans and data-sim have no place beside it.
 *
 * A picture of the map display above the unit is written with what is done to that display
 * in data-map, and an <img> whose src is left empty:
 *
 *   <figure class="map" data-map="WX">
 *   <img class="glass" alt="What it shows, for somebody who cannot see it." src="">
 *   <figcaption>What the reader should notice.</figcaption>
 *   </figure>
 *
 * tools/manual-map.mjs draws it and lists the words of data-map. It needs the terrain packs: where
 * they are not, the pictures are left as they are, and --check only looks whether there is one.
 *
 * It also fills in <span class="app-version"> and reports headings that are
 * missing from the contents list and links that lead nowhere.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Cdu } from '../src/core/cdu/cdu.ts';
import { isKeyId } from '../src/core/cdu/keys.ts';
import { APP_VERSION } from '../src/core/cdu/system.ts';
import { fixtureNav, fixtureNavDated, fixturePlans } from '../test/fixtures/nav.ts';
import { manualFlight } from '../test/support/manual-flights.ts';
import { DEMO_SCENES, demoScene, feedDemo, flyDemoFlight, loseLink, searchForSimulator } from '../test/support/sim.ts';
import { POWER_ON_TIME, poweredUnit } from '../test/support/unit.ts';
import { canDrawMaps, mapPicture, samePicture } from './manual-map.mjs';

const COLUMNS = 24;
const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'user-manual.html');
const bezel = path.resolve(path.dirname(file), 'skins', 'map-display', 'bezel.svg');

const escapeHtml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The value of an attribute in an opening tag, or null. */
function attribute(tag, name) {
  return new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? null;
}

/** The screen a unit shows after the keys in a figure's opening tag. */
function screenFor(tag) {
  const nav = attribute(tag, 'data-nav');
  if (nav !== null && nav !== 'demo' && nav !== 'dated') throw new Error(`data-nav="${nav}" is not one of demo, dated`);
  const plans = attribute(tag, 'data-plans');
  if (plans !== null && plans !== 'demo') throw new Error(`data-plans="${plans}" is not demo`);
  const options = {
    ...(nav === 'demo' ? { nav: fixtureNav() } : nav === 'dated' ? { nav: fixtureNavDated() } : {}),
    ...(plans === 'demo' ? { storedPlans: fixturePlans() } : {}),
  };
  if (attribute(tag, 'data-start') === 'self-test') return new Cdu({ ...options, now: () => POWER_ON_TIME }).getScreen();

  const scene = attribute(tag, 'data-flight');
  const sim = attribute(tag, 'data-sim');
  if (scene !== null && (nav !== null || plans !== null || sim !== null)) throw new Error('data-flight brings its own simulator, database and plan');
  const { cdu, advance } = scene === null ? poweredUnit(options) : { cdu: manualFlight(scene).cdu, advance: () => {} };
  if (sim === 'live') feedDemo(cdu);
  else if (sim === 'searching') searchForSimulator(cdu);
  else if (sim === 'lost') {
    feedDemo(cdu);
    loseLink(cdu);
  } else if (sim === 'landed') flyDemoFlight(cdu, advance);
  else if (sim !== null) throw new Error(`data-sim="${sim}" is not one of live, searching, lost, landed`);
  for (const word of (attribute(tag, 'data-keys') ?? '').split(/\s+/).filter(Boolean)) {
    if (word.startsWith('hold:')) {
      const key = word.slice('hold:'.length);
      if (!isKeyId(key)) throw new Error(`"${word}" does not name a key`);
      cdu.keyDown(key);
      advance(3000);
      cdu.keyUp(key);
    } else if (word.startsWith('sim:')) {
      const scene = word.slice('sim:'.length);
      if (!DEMO_SCENES.includes(scene)) throw new Error(`"${word}" is not one of ${DEMO_SCENES.map((name) => `sim:${name}`).join(', ')}`);
      if (sim !== 'live') throw new Error(`"${word}" needs data-sim="live"`);
      cdu.simOwnship(demoScene(scene));
    } else if (word === 'map:plan') {
      cdu.setMapMode('plan');
    } else if (isKeyId(word)) {
      cdu.press(word);
    } else {
      for (const char of word) {
        if (!isKeyId(char)) throw new Error(`"${char}" in "${word}" is not on the keypad`);
        cdu.press(char);
      }
    }
  }
  return cdu.getScreen();
}

/** One <span class="ln"> per line. Classes l and r put the caret of a line select key beside a pair of lines. */
function screenHtml(screen) {
  const lines = screen.rows.map((row, index) => {
    let html = '';
    let column = 0;
    for (const span of [...row.spans].sort((a, b) => a.col - b.col)) {
      html += ' '.repeat(Math.max(0, span.col - column));
      html += `<span class="${span.inverse ? 'cursor' : span.color}">${escapeHtml(span.text)}</span>`;
      column = span.col + span.text.length;
    }
    html += ' '.repeat(Math.max(0, COLUMNS - column));
    const firstOfPair = index % 2 === 0;
    const left = firstOfPair && screen.markers.left[index / 2] ? ' l' : '';
    const right = firstOfPair && screen.markers.right[index / 2] ? ' r' : '';
    return `<span class="ln${left}${right}">${html}\n</span>`;
  });
  const { text, message } = screen.scratchpad;
  lines.push(`<span class="ln pad"><span class="${message ? 'yellow' : 'white'}">${escapeHtml(message ?? text) || ' '}</span>\n</span>`);
  return lines.join('');
}

/** Headings missing from the contents list, and links to places that do not exist. */
function contentsProblems(html) {
  const problems = [];
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]));
  const contents = /<nav class="toc"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? '';
  for (const [, attributes, text] of html.matchAll(/<h[23]([^>]*)>([\s\S]*?)<\/h[23]>/g)) {
    const id = attribute(attributes, 'id');
    if (id === null) problems.push(`the heading "${text}" has no id`);
    else if (!contents.includes(`href="#${id}"`)) problems.push(`the heading "${text}" is not in the contents list`);
  }
  for (const [, id] of html.matchAll(/href="#([^"]+)"/g)) if (!ids.has(id)) problems.push(`a link leads to #${id}, which does not exist`);
  return problems;
}

/** What a figure shows, in words, for the messages below. */
function describe(tag) {
  if (attribute(tag, 'data-start') === 'self-test') return 'the self test screen';
  const keys = (attribute(tag, 'data-keys') ?? '').trim();
  const sim = attribute(tag, 'data-sim');
  const flight = attribute(tag, 'data-flight');
  const withSimulator = flight !== null ? ` (flight: ${flight})` : sim === null ? '' : ` (simulator: ${sim})`;
  return keys === '' ? `the screen after power-up${withSimulator}` : `the screen after ${keys}${withSimulator}`;
}

const checking = process.argv.includes('--check');
const original = readFileSync(file, 'utf8');
// Git on Windows can check the file out with CRLF line ends. Compare with LF, and write back what was there.
const crlf = original.includes('\r\n');
const before = crlf ? original.replaceAll('\r\n', '\n') : original;
const lineAt = (offset) => before.slice(0, offset).split('\n').length;

const problems = contentsProblems(before.replace(/<!--[\s\S]*?-->/g, ''));
const redrawn = [];
let outdated = false;
let count = 0;
let maps = 0;
const after = before
  .replace(/(<figure class="screen"[^>]*>\s*<pre class="glass">)([\s\S]*?)(<\/pre>)/g, (whole, open, shown, close, offset) => {
    count++;
    try {
      const drawn = screenHtml(screenFor(open));
      if (drawn !== shown) {
        redrawn.push(describe(open));
        if (checking) problems.push(`line ${lineAt(offset)}: ${describe(open)} no longer matches the unit`);
        outdated = true;
      }
      return open + drawn + close;
    } catch (error) {
      problems.push(`line ${lineAt(offset)}: ${error.message}`);
      return whole;
    }
  })
  .replace(/(<img class="bezel"[^>]*? src=")([^"]*)(")/g, (whole, open, shown, close, offset) => {
    // The front of the map display, as the program shows it: this project's own drawing.
    const face = `data:image/svg+xml;base64,${readFileSync(bezel).toString('base64')}`;
    if (shown !== face) {
      redrawn.push('the front of the map display');
      if (checking) problems.push(`line ${lineAt(offset)}: the front of the map display is not the one in skins/map-display`);
      outdated = true;
    }
    return open + face + close;
  })
  .replace(/(<figure class="map(?: whole)?"[^>]*>[\s\S]*?<img class="glass"[^>]*? src=")([^"]*)(")/g, (whole, open, shown, close, offset) => {
    maps++;
    const words = (attribute(/^<figure[^>]*>/.exec(open)[0], 'data-map') ?? '').split(/\s+/).filter(Boolean);
    const about = `the map display after ${words.join(' ') || 'switching on'}`;
    try {
      const PREFIX = 'data:image/png;base64,';
      if (!canDrawMaps) {
        if (!shown.startsWith(PREFIX)) problems.push(`line ${lineAt(offset)}: ${about} has no picture, and it can only be drawn where the terrain packs are`);
        return whole;
      }
      const drawn = mapPicture(words);
      if (shown.startsWith(PREFIX) && samePicture(Buffer.from(shown.slice(PREFIX.length), 'base64'), drawn)) return whole;
      redrawn.push(about);
      if (checking) problems.push(`line ${lineAt(offset)}: ${about} no longer matches the display`);
      outdated = true;
      return open + PREFIX + drawn.toString('base64') + close;
    } catch (error) {
      problems.push(`line ${lineAt(offset)}: ${error.message}`);
      return whole;
    }
  })
  .replace(/(<span class="app-version">)([^<]*)(<\/span>)/g, (whole, open, shown, close) => {
    if (shown !== APP_VERSION) {
      if (checking) problems.push(`the manual is for version ${shown || '(none)'}, but the unit is ${APP_VERSION}`);
      outdated = true;
    }
    return open + APP_VERSION + close;
  });

if (!checking && after !== before) {
  writeFileSync(file, crlf ? after.replaceAll('\n', '\r\n') : after);
  for (const screen of redrawn) console.log(`user-manual.html: redrew ${screen}`);
}
for (const problem of problems) console.error(`user-manual.html: ${problem}`);
if (outdated) {
  console.log(
    checking
      ? 'Run node tools/manual-screens.mjs to redraw the screens, then correct the text around them.'
      : 'Now check that the text around those screens still describes what the unit does.',
  );
}
console.log(`user-manual.html: ${count} screens, ${maps} pictures of the map display${canDrawMaps ? '' : ' (not compared: no terrain packs here)'}, ${problems.length === 0 ? 'ok' : `${problems.length} problem(s)`}`);
process.exitCode = problems.length === 0 ? 0 : 1;
