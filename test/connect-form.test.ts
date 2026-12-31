/**
 * The form of the simulator connection page (src/renderer/connect-form.ts): which fields each connection has, and what is
 * made of the words in them. And the page's own markup, as far as it has to go with that.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { SimLinkChoice } from '../src/core/sim/panel.ts';
import { checkSimChoice, SIM_LINK_CHOICES } from '../src/core/sim/panel.ts';
import { BRIDGE_PORT } from '../src/host/simlink/fsuipc-bridge.ts';
import type { FilledIn } from '../src/renderer/connect-form.ts';
import { fieldsFor, readChoice } from '../src/renderer/connect-form.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const filled = (link: SimLinkChoice, rest: Partial<FilledIn> = {}): FilledIn => ({ link, host: '', port: '', recording: '', ...rest });

test('the fields of each connection: an address where there can be one, and a recording for the replay', () => {
  assert.deepEqual(Object.fromEntries(SIM_LINK_CHOICES.map((link) => [link, fieldsFor(link)])), {
    off: { address: false, recording: false, usualPort: '' },
    auto: { address: false, recording: false, usualPort: '' },
    'xplane-web': { address: false, recording: false, usualPort: '8086' },
    'xplane-udp': { address: true, recording: false, usualPort: '49000' },
    msfs: { address: true, recording: false, usualPort: '' },
    fsuipc: { address: true, recording: false, usualPort: String(BRIDGE_PORT) },
    internal: { address: false, recording: false, usualPort: '' },
    replay: { address: false, recording: true, usualPort: '' },
  });
});

test('a form that is filled in well is a choice that the unit takes, without what the connection has no field for', () => {
  for (const [form, choice] of [
    [filled('auto', { host: '10.0.0.1', port: '1', recording: 'x.jsonl' }), { link: 'auto', host: null, port: null, recording: null }],
    [filled('fsuipc'), { link: 'fsuipc', host: null, port: null, recording: null }],
    [filled('fsuipc', { host: ' 192.168.1.40 ', recording: 'x.jsonl' }), { link: 'fsuipc', host: '192.168.1.40', port: null, recording: null }],
    [filled('fsuipc', { host: 'sim-pc', port: ' 18508 ' }), { link: 'fsuipc', host: 'sim-pc', port: 18_508, recording: null }],
    [filled('msfs'), { link: 'msfs', host: null, port: null, recording: null }],
    [filled('msfs', { host: 'sim-pc', port: '500' }), { link: 'msfs', host: 'sim-pc', port: 500, recording: null }],
    [filled('xplane-udp', { port: '49000' }), { link: 'xplane-udp', host: null, port: 49_000, recording: null }],
    [filled('replay', { host: '10.0.0.1', recording: 'flight-1.jsonl' }), { link: 'replay', host: null, port: null, recording: 'flight-1.jsonl' }],
  ] as const) {
    assert.deepEqual(readChoice(form), choice);
    assert.deepEqual(checkSimChoice(choice), choice, 'and the unit has the same idea of it');
  }
});

test('what is wrong with the form is said in a sentence', () => {
  for (const [form, words] of [
    [filled('fsuipc', { host: 'http://192.168.1.40/' }), /^The address is a name or four numbers with dots/],
    [filled('fsuipc', { host: '192.168.1.40:18507' }), /^The address is a name or four numbers with dots/],
    [filled('fsuipc', { port: '18507' }), /give the address that the bridge shows too/],
    [filled('msfs', { port: '500' }), /give the address of the simulator PC too/],
    [filled('msfs', { host: 'sim-pc' }), /give the port that is set in SimConnect\.xml/],
    [filled('xplane-udp', { host: 'sim-pc', port: '0' }), /from 1 to 65535/],
    [filled('xplane-udp', { host: 'sim-pc', port: '65536' }), /from 1 to 65535/],
    [filled('xplane-udp', { host: 'sim-pc', port: '1e3' }), /from 1 to 65535/],
    [filled('replay'), /^There is no recording to play yet/],
  ] as const) {
    const read = readChoice(form);
    assert.ok(typeof read === 'string' && words.test(read), JSON.stringify([form, read]));
  }
});

test('the page has a button for every connection, and the fields it shows and hides', () => {
  const page = readFileSync(path.join(root, 'src', 'renderer', 'connect.html'), 'utf8');
  assert.deepEqual([...page.matchAll(/<input type="radio" name="link" value="([^"]+)"/g)].map(([, link]) => link).sort(), [...SIM_LINK_CHOICES].sort());
  for (const id of ['address-fields', 'recording-fields', 'host', 'port', 'recording']) assert.ok(page.includes(`id="${id}"`), id);
});
