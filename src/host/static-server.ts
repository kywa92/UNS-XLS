/**
 * Serves the display's web files (HTML, CSS, compiled modules, skins) from a folder.
 * Used by display-server.ts, which adds the WebSocket endpoint and access checks.
 *
 * A file request needs no pairing token, and any web page in the user's
 * browser can make one, so nothing a request does may stop the host or use it
 * up: a file that cannot be opened is a 404, a file that vanishes while it is
 * being sent ends that one response, and a client that goes away half-way has
 * its file closed behind it.
 */

import type { FileHandle } from 'node:fs/promises';
import { open, realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline, Transform } from 'node:stream';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function plain(response: ServerResponse, status: number, text: string, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
  response.end(text);
}

/** Answer one GET or HEAD request with a file from `root`, or with an error status. */
export async function serveStatic(root: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    plain(response, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
    return;
  }

  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
  } catch {
    plain(response, 400, 'Bad request');
    return;
  }
  if (pathname.endsWith('/')) pathname += 'index.html';

  // Resolve inside the root and refuse anything that escapes it.
  const base = path.resolve(root);
  const file = path.resolve(base, `.${pathname}`);
  if (file !== base && !file.startsWith(base + path.sep)) {
    plain(response, 403, 'Forbidden');
    return;
  }

  // Open the file itself, not what a link in the folder points to outside it. Opening first
  // and then asking the open file about itself leaves no gap in which the file can change.
  let handle: FileHandle;
  try {
    const [realBase, realFile] = await Promise.all([realpath(base), realpath(file)]);
    if (!realFile.startsWith(realBase + path.sep)) {
      plain(response, 404, 'Not found');
      return;
    }
    handle = await open(realFile, 'r');
  } catch {
    plain(response, 404, 'Not found'); // missing, unreadable, or gone again already
    return;
  }

  let handedOver = false;
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      plain(response, 404, 'Not found');
      return;
    }
    if (response.destroyed) return; // the client has already gone

    response.writeHead(200, {
      'Content-Type': CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    if (request.method === 'HEAD') {
      response.end();
      return;
    }
    if (info.size === 0) {
      response.end();
      return;
    }
    // Exactly as many bytes as the header promised, even if the file has grown since it was
    // measured (a build rewriting it): more would be read by the client as the start of its
    // next answer. And if it has shrunk, the connection is cut, so that the client sees a
    // failed download and not a short file that looks whole.
    // pipeline, not pipe: it closes the file when the client goes away and destroys the
    // response when the file fails, where pipe would leave one of them open for good.
    handedOver = true;
    let sent = 0;
    const body = handle.createReadStream({ start: 0, end: info.size - 1 });
    // A file that turns out shorter than promised counts as a file that failed, and it has to
    // fail here, before the response ends. Once a response has ended in the normal way, Node
    // gives its connection to the next request: there is nothing left to cut, and the client
    // goes on waiting for bytes that will not come.
    const counted = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        sent += chunk.length;
        done(null, chunk);
      },
      flush(done) {
        done(sent === info.size ? null : new Error('the file became shorter while it was being sent'));
      },
    });
    pipeline(body, counted, response, () => {}); // nothing left to do: on a failure pipeline has destroyed all three
  } finally {
    if (!handedOver) await handle.close().catch(() => {});
  }
}
