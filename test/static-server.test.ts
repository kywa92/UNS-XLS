/**
 * Serving the display's files. Any program on this computer, and any web page
 * in its browser, can ask this server for a file without a pairing token, so
 * a file request must never be able to stop the host or use it up.
 */

import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, rm, symlink, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { serveStatic } from '../src/host/static-server.ts';

const posix = process.platform !== 'win32';
const notRoot = process.getuid?.() !== 0;

let folder = '';
let root = '';
let server: Server;
let port = 0;

before(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'uns-xls-static-'));
  root = path.join(folder, 'root');
  await mkdir(path.join(root, 'sub'), { recursive: true });
  await writeFile(path.join(root, 'index.html'), '<!doctype html><title>display</title>');
  await writeFile(path.join(root, 'sub', 'index.html'), 'sub index');
  await writeFile(path.join(root, 'style.css'), 'body { margin: 0 }');
  await writeFile(path.join(root, 'big.bin'), Buffer.alloc(3 * 1024 * 1024, 7));
  await writeFile(path.join(folder, 'outside.txt'), 'OUTSIDE THE ROOT');
  await mkdir(path.join(folder, 'root-sibling'));
  await writeFile(path.join(folder, 'root-sibling', 'secret.txt'), 'SIBLING');

  server = createServer((request, response) => {
    serveStatic(root, request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  // Longer than any limit a test sets itself. Left at Node's few seconds, this timer could close
  // a connection that the file server ought to have cut, and a client cannot tell the two apart.
  server.keepAliveTimeout = 60_000;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(folder, { recursive: true, force: true });
});

/** One request with Node's HTTP client. `whenItBegins`, if given, is run once, when the answer's header has arrived. */
function get(target: string, method = 'GET', whenItBegins?: () => Promise<unknown>): Promise<{ status: number; type: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: target, method }, (res) => {
      const begun = whenItBegins?.().catch(reject);
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const answer = { status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body: Buffer.concat(chunks).toString('utf8') };
        void Promise.resolve(begun).then(() => resolve(answer));
      });
      // Node reports an answer that was cut off before its end as an error on the response, and
      // only to a listener. Without this one the request would neither end nor fail, and the
      // test would wait for ever.
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error(`no answer to ${method} ${target} within 5 s`)));
    req.end();
  });
}

/**
 * One GET on a connection of its own, as the bytes came: the status, the length the header
 * promised, and everything that followed the header until the server closed the connection.
 * get() cannot show this. An HTTP client reads as many bytes as the header says and no more,
 * so it notices a body that is longer than promised only if the extra bytes arrive at once.
 *
 * `whenItBegins`, if given, is run once, when the first bytes of the answer have arrived.
 */
function getRaw(target: string, whenItBegins?: () => Promise<unknown>): Promise<{ status: number; promised: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let begun: Promise<unknown> | undefined;
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      if (whenItBegins) begun ??= whenItBegins().catch(reject);
    });
    socket.on('error', reject);
    socket.setTimeout(5000, () => socket.destroy(new Error(`GET ${target} was still open after 5 s with nothing arriving`)));
    socket.on('close', () => {
      const all = Buffer.concat(chunks);
      const headEnd = all.indexOf('\r\n\r\n');
      const head = all.subarray(0, Math.max(headEnd, 0)).toString('latin1');
      const status = /^HTTP\/1\.1 (\d{3}) /.exec(head);
      if (!status) {
        reject(new Error(`no HTTP answer to GET ${target}: ${all.length} bytes arrived`));
        return;
      }
      const length = /^content-length: *(\d+) *$/im.exec(head);
      const answer = { status: Number(status[1]), promised: length ? Number(length[1]) : Number.NaN, body: all.subarray(headEnd + 4) };
      void Promise.resolve(begun).then(() => resolve(answer));
    });
  });
}

/** The text of a module in which no two lines are alike, so that a part of it can only be the part it is. */
function moduleText(lines: number): Buffer {
  return Buffer.from(Array.from({ length: lines }, (_, line) => `export const value${line} = ${line};\n`).join(''));
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** How many files and sockets this process has open (macOS and Linux). */
function openDescriptors(): number {
  return readdirSync('/dev/fd').length;
}

test('files are served with their type, and folders by their index page', async () => {
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.type, /^text\/html/);
  assert.match(page.body, /display/);
  assert.equal((await get('/style.css')).type, 'text/css; charset=utf-8');
  assert.equal((await get('/sub/')).body, 'sub index');
  assert.equal((await get('/sub')).status, 404, 'a folder without its slash is not a file');
  assert.equal((await get('/nothing-here.js')).status, 404);
});

test('HEAD gives the headers only, and other methods are refused', async () => {
  const head = await get('/index.html', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await get('/index.html', method)).status, 405, method);
});

test('nothing outside the folder is served, however the path is written', async () => {
  for (const target of [
    '/../outside.txt',
    '/%2e%2e/outside.txt',
    '/..%2foutside.txt',
    '/sub/../../outside.txt',
    '/../root-sibling/secret.txt',
    '/%2e%2e%2froot-sibling%2fsecret.txt',
    '//etc/hosts',
  ]) {
    const answer = await get(target);
    assert.notEqual(answer.status, 200, target);
    assert.equal(answer.body.includes('OUTSIDE') || answer.body.includes('SIBLING'), false, target);
  }
  assert.equal((await get('/%E0%A4%A')).status, 400, 'malformed percent-encoding');
});

test('a link that leads out of the folder is not followed', { skip: !posix }, async () => {
  await symlink(path.join(folder, 'outside.txt'), path.join(root, 'link.txt'));
  await symlink(path.join(folder, 'root-sibling'), path.join(root, 'linked-folder'));
  await symlink(path.join(root, 'style.css'), path.join(root, 'inside-link.css'));
  try {
    const file = await get('/link.txt');
    assert.notEqual(file.status, 200);
    assert.equal(file.body.includes('OUTSIDE'), false);
    const viaFolder = await get('/linked-folder/secret.txt');
    assert.notEqual(viaFolder.status, 200);
    assert.equal(viaFolder.body.includes('SIBLING'), false);
    assert.equal((await get('/inside-link.css')).status, 200, 'a link that stays inside is fine');
  } finally {
    for (const name of ['link.txt', 'linked-folder', 'inside-link.css']) await rm(path.join(root, name), { force: true });
  }
});

test('a file that exists but cannot be opened is answered, not allowed to stop the host', { skip: !posix || !notRoot }, async () => {
  const locked = path.join(root, 'locked.js');
  await writeFile(locked, 'export {}');
  await chmod(locked, 0o000);
  try {
    // Before the fix this request ended the process: the file's error event had no listener.
    const answer = await get('/locked.js');
    assert.equal(answer.status, 404);
    assert.equal((await get('/index.html')).status, 200, 'and the server goes on serving');
  } finally {
    await chmod(locked, 0o600);
    await rm(locked, { force: true });
  }
});

test('a file that is being replaced while it is requested never stops the host', async () => {
  // What `tools/lite.mjs --watch` does on every rebuild: remove the folder's files and write them
  // again. The file is written in two pieces here, so that on any system some requests find it
  // half written (in most runs, not in all: the next test does not leave that to chance).
  // Written in one piece it is found part-written too, but only on Linux, where a reader can
  // come upon a file when just its first memory page is there, and only a few times in 100,000
  // requests: often enough to fail a test that expects the whole file or nothing, and far too
  // seldom to test anything.
  const target = path.join(root, 'rebuilt.js');
  const whole = moduleText(200);
  const firstPiece = whole.subarray(0, whole.length >> 1);
  const secondPiece = whole.subarray(firstPiece.length);
  let running = true;
  const churn = (async () => {
    while (running) {
      const file = await open(target, 'w');
      try {
        await file.writeFile(firstPiece);
        await file.writeFile(secondPiece);
      } finally {
        await file.close();
      }
      await rm(target, { force: true });
    }
  })();
  try {
    const seen = new Set<number>();
    for (let i = 0; i < 300; i++) {
      // Each answer must be a whole, well-formed one, in whatever state the file was found and
      // however it changed while it was being sent: the body exactly as long as its header says,
      // and made of the file's own bytes from the first one on. How long that is depends on the
      // moment: nothing, a part or all of the file.
      const answer = await getRaw('/rebuilt.js');
      seen.add(answer.status);
      if (answer.status !== 200) continue;
      const arrived = answer.body.length;
      assert.equal(arrived, answer.promised, `the header promised ${answer.promised} bytes and ${arrived} arrived`);
      assert.ok(answer.body.equals(whole.subarray(0, arrived)), `the ${arrived} bytes that arrived are not the first ${arrived} of the file`);
    }
    for (const status of seen) assert.ok(status === 200 || status === 404, `unexpected status ${status}`);
  } finally {
    running = false;
    await churn;
    await rm(target, { force: true });
  }
  assert.equal((await get('/index.html')).status, 200);
});

test('a file that grows while it is being sent is sent only as far as its header says', async () => {
  // A build that is still writing a file the display has asked for. The second piece is added
  // at the moment the answer begins to arrive: by then the server has measured the file and
  // promised that length, and it still has most of the first piece to read. If it read on to
  // the end of the file, the client would get more than it was promised. (That happened once:
  // the extra bytes reached the client as the start of a second answer, and broke the connection.)
  const target = path.join(root, 'growing.js');
  const first = moduleText(70_000);
  const second = Buffer.from('// added while the answer was on its way\n'.repeat(500));
  const file = await open(target, 'w');
  try {
    await file.writeFile(first);
    const answer = await getRaw('/growing.js', () => file.writeFile(second));
    assert.equal(answer.status, 200);
    assert.equal(answer.promised, first.length, 'the header gives the length the file had when it was asked for');
    assert.equal(answer.body.length, answer.promised, `the header promised ${answer.promised} bytes and ${answer.body.length} arrived`);
    assert.ok(answer.body.equals(first), 'the body is the first piece, and nothing else');
  } finally {
    await file.close();
    await rm(target, { force: true });
  }
});

test('a file that shrinks while it is being sent ends as a failed download', async () => {
  // The other way round: something writes the file anew, over the old one, while the old one is
  // on its way. The server has promised more bytes than the file now holds, and a header cannot
  // be taken back. So it cuts the connection: the client sees a failed download at once, not a
  // short file that looks whole and not a download that never ends.
  const target = path.join(root, 'shrinking.js');
  const whole = moduleText(70_000);
  let failure: unknown;
  // The file is emptied at the moment the answer begins to arrive, when the server still has most
  // of it to read. Should the server ever have read all of it by then, the whole file arrives
  // and there was nothing to see: try again.
  for (let attempt = 0; attempt < 20 && failure === undefined; attempt++) {
    const file = await open(target, 'w');
    try {
      await file.writeFile(whole);
      const answer = await get('/shrinking.js', 'GET', () => file.truncate(0)).catch((error: unknown) => {
        failure = error;
        return null;
      });
      if (answer) assert.equal(answer.body.length, whole.length, 'an answer that ends in the normal way is the whole file');
    } finally {
      await file.close();
      await rm(target, { force: true });
    }
  }
  assert.ok(failure instanceof Error, 'in 20 tries the file was never caught shrinking, so nothing was tested');
  assert.equal((failure as NodeJS.ErrnoException).code, 'ECONNRESET', `the download failed, but not because the server cut the connection: ${failure.message}`);
  assert.equal((await get('/index.html')).status, 200, 'and the server goes on serving');
});

test('requests that are dropped half-way do not leave files open', { skip: !posix }, async () => {
  /** Ask for a file and go away, either at once or after the first piece has arrived. */
  const abandon = (target: string, afterFirstChunk: boolean): Promise<void> =>
    new Promise((resolve) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
        if (!afterFirstChunk) socket.destroy();
      });
      if (afterFirstChunk) socket.once('data', () => socket.destroy());
      socket.on('close', () => resolve());
      socket.on('error', () => resolve());
    });

  await get('/index.html'); // settle whatever the first request opens for good
  await pause(100);
  const before = openDescriptors();
  for (let round = 0; round < 3; round++) {
    await Promise.all(Array.from({ length: 20 }, (_, i) => abandon(i % 2 === 0 ? '/big.bin' : '/index.html', round === 1)));
  }
  let now = openDescriptors();
  for (let i = 0; i < 30 && now > before + 3; i++) {
    await pause(100);
    now = openDescriptors();
  }
  assert.ok(now <= before + 3, `${now - before} descriptors still open after 60 abandoned requests`);
  assert.equal((await get('/index.html')).status, 200);
});
