/**
 * A small program of its own, run by test/msfs-package.test.ts in a folder
 * that holds a damaged SimConnect.cfg: the MSFS link, the real node-simconnect
 * package, and a stand-in simulator that listens on a pipe, as MSFS does for
 * programs on its own computer. It prints what the link came to and what it
 * wrote to the log.
 *
 *   node test/support/msfs-local-child.ts <the pipe's name>
 *
 * The pipe is one of the test's own, so that an MSFS that happens to be
 * running on this computer is left alone.
 */

import { MsfsLink } from '../../src/host/simlink/msfs.ts';
import { openWire } from '../../src/host/simlink/msfs-wire.ts';
import { FakeSimConnectServer } from './fake-simconnect-server.ts';

const pipe = process.argv[2] ?? '';
const server = new FakeSimConnectServer();
await server.listen(pipe);

const lines: string[] = [];
const link = new MsfsLink({
  // "MSFS on this computer", whatever system this is.
  platform: 'win32',
  rateHz: 100,
  retryMs: 100,
  log: (line) => lines.push(line),
  wire: (target, options) => openWire(target, { ...options, pipe, registryPort: async () => null }),
});
await link.connect();
const deadline = performance.now() + 5000;
while (link.status.state !== 'live' && performance.now() < deadline) {
  server.frame();
  await new Promise((resolve) => setTimeout(resolve, 10));
}
console.log(JSON.stringify({ status: link.status, lines, calls: server.clients.at(-1)?.calls.length ?? 0 }));
await link.disconnect();
await server.close();
