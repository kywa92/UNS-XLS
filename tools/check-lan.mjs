#!/usr/bin/env node
/**
 * End-to-end check of displays on other devices.
 *
 *   node tools/check-lan.mjs      (also: npm run check:lan)
 *
 * Starts the no-install runner with --lan on port 5176, then reaches it through
 * this computer's own network address. The server then sees a client that is
 * not on the loopback interface, so the pairing-token rules apply for real,
 * which the unit tests (loopback sockets only) cannot show.
 *
 * It is not part of `npm test`: it listens on the network for a few seconds
 * (a firewall may ask about that) and needs a network interface to exist.
 * Exits 0 only if every line says PASS.
 */

import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { PROTOCOL_VERSION } = await import('../src/core/display-protocol.ts');
const port = 5176;
const child = spawn(process.execPath, ['tools/lite.mjs', '--lan', `--port=${port}`], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
child.stdout.on('data', (d) => (output += d));
child.stderr.on('data', (d) => (output += d));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let lanUrl = null;
for (let i = 0; i < 100 && !lanUrl; i++) {
  await wait(100);
  lanUrl = /On another device:\s+(\S+)/.exec(output)?.[1] ?? null;
}
const results = [];
const record = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`); };

try {
  if (!lanUrl) throw new Error(`no network address printed:\n${output}`);
  const url = new URL(lanUrl);
  const host = url.hostname;
  const token = url.searchParams.get('token');
  console.log(`network address: http://${host}:${port}/?token=<${token.length} characters>`);

  // A request that gets no answer, or an answer that stops half-way, has to fail the check, not hold it up for good.
  // The path is named without what follows its question mark, because that is where the pairing token travels.
  const limit = (req, what, path) => req.setTimeout(5000, () => req.destroy(new Error(`${what} ${path.split('?')[0]}: nothing for 5 s`)));
  const get = (path, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host, port, path, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
      res.on('error', reject); // Node reports an answer that was cut off only here, and only to a listener
    });
    req.on('error', reject); limit(req, 'GET', path); req.end();
  });
  /** Try a WebSocket handshake by hand; resolves with the HTTP status (101 when accepted). */
  const handshake = (path, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host, port, path, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(101); });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); limit(req, 'handshake at', path); req.end();
  });

  const page = await get('/');
  record('display page over the network address', page === 200, `HTTP ${page}`);
  const spoofed = await get('/', { Host: `evil.example:${port}` });
  record('page request with a foreign Host header', spoofed === 403, `HTTP ${spoofed}`);
  const noToken = await handshake('/ws');
  record('link without a token', noToken === 403, `HTTP ${noToken}`);
  const wrong = await handshake('/ws?token=' + 'x'.repeat(token.length));
  record('link with a wrong token', wrong === 403, `HTTP ${wrong}`);
  const foreign = await handshake(`/ws?token=${encodeURIComponent(token)}`, { Origin: 'http://evil.example' });
  record('link with the right token from another web site', foreign === 403, `HTTP ${foreign}`);
  const right = await handshake(`/ws?token=${encodeURIComponent(token)}`, { Origin: `http://${host}:${port}` });
  record('link with the right token from the display page', right === 101, `HTTP ${right}`);

  // And a whole session with Node's own WebSocket client: hello, welcome, a screen, a key press.
  const seen = await new Promise((resolve, reject) => {
    const messages = [];
    const ws = new WebSocket(`ws://${host}:${port}/ws?token=${encodeURIComponent(token)}`);
    const timer = setTimeout(() => { ws.close(); reject(new Error('timed out; got ' + JSON.stringify(messages.map((m) => m.type)))); }, 8000);
    ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION }));
    ws.onerror = () => { clearTimeout(timer); reject(new Error('socket error')); };
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      messages.push(message);
      const title = message.type === 'screen' ? (message.screen.rows[0]?.spans ?? []).map((span) => span.text).join('') : '';
      if (title.includes('INITIALIZATION') && !messages.sentKey) { // the self test (also power "on") ignores typing
        messages.sentKey = true;
        ws.send(JSON.stringify({ type: 'key', action: 'down', key: 'K' }));
        ws.send(JSON.stringify({ type: 'key', action: 'up', key: 'K' }));
      }
      if (message.type === 'screen' && message.screen.scratchpad.text === 'K') { clearTimeout(timer); ws.close(); resolve(messages); }
    };
  });
  record('whole session over the network address', seen[0].type === 'welcome' && seen.at(-1).screen.scratchpad.text === 'K',
    `first message "${seen[0].type}" (${seen[0].name} ${seen[0].version}), ${seen.length - 1} screens, scratchpad "${seen.at(-1).screen.scratchpad.text}" after pressing K`);
} catch (error) {
  record('check ran to the end', false, error.message);
} finally {
  child.kill();
}
await wait(300);
await rm(path.join(repo, 'dist', `lite-${port}`), { recursive: true, force: true }); // the runner's own build folder
console.log('--- runner log (token masked) ---');
console.log(output.replace(/token=[^\s&]+/g, 'token=<masked>').trim());
process.exit(results.every(Boolean) ? 0 : 1);
