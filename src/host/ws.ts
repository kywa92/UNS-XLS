/**
 * A small WebSocket server endpoint (RFC 6455), text messages only.
 *
 * Why not the `ws` package: the display link carries a few short JSON messages
 * a second on a private connection, and the project's no-install path
 * (tools/lite.mjs) must keep working with nothing in node_modules. What is
 * here: the opening handshake, masked client frames of any length,
 * fragmented messages, ping/pong, the closing handshake, and limits.
 * What is not: extensions (compression), subprotocols, binary messages.
 *
 * A client is not trusted to behave. Whatever it sends, this endpoint must not
 * throw, must not hold more than a bounded amount of memory for it, and must
 * not keep its socket once the connection is over:
 *
 *   - a message is at most MAX_CLIENT_MESSAGE_BYTES long and MAX_FRAGMENTS pieces;
 *   - a client that stops reading is cut off once MAX_BACKLOG_BYTES are waiting for it;
 *   - once either side has started to close, nothing more is parsed, delivered
 *     or stored, and the socket is destroyed when the client hangs up or after
 *     a short wait, whichever comes first;
 *   - a listener that throws closes that one connection (code 1011).
 */

import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const HANDSHAKE_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Largest message accepted from a client. A key press is under 100 bytes. */
export const MAX_CLIENT_MESSAGE_BYTES = 64 * 1024;
/** Most pieces one message may arrive in. Without this, empty pieces could be sent for ever. */
export const MAX_FRAGMENTS = 1024;
/** A client with more than this waiting to be sent to it has stopped reading and is cut off. */
export const MAX_BACKLOG_BYTES = 1024 * 1024;

/** How long a close started by this side waits for the client to hang up. */
const CLOSE_TIMEOUT_MS = 2000;
/** How long the last bytes for a client that has hung up may take to go out. */
const FLUSH_TIMEOUT_MS = 1000;

const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

/** Close codes used here (RFC 6455 section 7.4.1). */
export const CLOSE_NORMAL = 1000;
export const CLOSE_GOING_AWAY = 1001;
export const CLOSE_PROTOCOL_ERROR = 1002;
export const CLOSE_UNSUPPORTED = 1003;
export const CLOSE_BAD_DATA = 1007;
export const CLOSE_POLICY = 1008;
export const CLOSE_TOO_BIG = 1009;
export const CLOSE_INTERNAL_ERROR = 1011;

const EMPTY = Buffer.alloc(0);

export interface WsConnection {
  /** False once either side has started closing. */
  readonly isOpen: boolean;
  /** Bytes written but not yet handed to the network; large values mean a slow client. */
  readonly bufferedAmount: number;
  /** When anything was last received from the client, in milliseconds on the clock of `performance.now()`. */
  readonly lastSeen: number;
  send(text: string): void;
  ping(): void;
  close(code?: number, reason?: string): void;
  /** Drop the connection without a closing handshake. */
  terminate(): void;
  /** Add listeners in the same turn as the connection is accepted, or early messages go unheard. */
  onMessage(listener: (text: string) => void): void;
  onClose(listener: () => void): void;
}

export interface AcceptOptions {
  /** How long a close started by this side waits for the client before the socket is cut (default 2 s). */
  closeTimeoutMs?: number;
  /** Told when a listener throws. The connection concerned is closed with code 1011. */
  onError?(error: unknown): void;
}

/** The value of Sec-WebSocket-Accept for a given Sec-WebSocket-Key. */
export function acceptKey(key: string): string {
  return createHash('sha1').update(key + HANDSHAKE_GUID).digest('base64');
}

/** True if the request is a well-formed WebSocket opening handshake. */
export function isWebSocketRequest(request: IncomingMessage): boolean {
  const upgrade = String(request.headers.upgrade ?? '').toLowerCase();
  const connection = String(request.headers.connection ?? '').toLowerCase();
  const key = request.headers['sec-websocket-key'];
  return (
    request.method === 'GET' &&
    upgrade === 'websocket' &&
    connection.split(/\s*,\s*/).includes('upgrade') &&
    request.headers['sec-websocket-version'] === '13' &&
    typeof key === 'string' &&
    Buffer.from(key, 'base64').length === 16
  );
}

/** Answer an HTTP request that will not be upgraded, then close the socket. */
export function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  // Once a request has been handed over for an upgrade nobody else listens for errors on its socket.
  socket.on('error', () => {});
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  const timer = setTimeout(() => socket.destroy(), FLUSH_TIMEOUT_MS);
  timer.unref?.();
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n` +
      `Content-Length: ${Buffer.byteLength(reason)}\r\n\r\n${reason}`,
    () => {
      clearTimeout(timer);
      socket.destroy();
    },
  );
}

/**
 * Complete the opening handshake and return the connection.
 * The caller is responsible for deciding whether this client is allowed
 * (host, origin, token) BEFORE calling this.
 */
export function acceptWebSocket(request: IncomingMessage, socket: Duplex, head: Buffer, options: AcceptOptions = {}): WsConnection {
  const key = String(request.headers['sec-websocket-key']);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
  );
  return new Connection(socket, head, options);
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function closeBody(code: number, reason: string = ''): Buffer {
  const body = Buffer.alloc(2 + Buffer.byteLength(reason));
  body.writeUInt16BE(code, 0);
  body.write(reason, 2, 'utf8');
  return body.subarray(0, 125);
}

/** A close code that an endpoint is allowed to put in a close frame. */
function isSendableCloseCode(code: number): boolean {
  return (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999);
}

/** What to answer a client's close frame with: its own code if that was a proper one. */
function closeReply(payload: Buffer): Buffer {
  if (payload.length === 0) return EMPTY;
  if (payload.length === 1) return closeBody(CLOSE_PROTOCOL_ERROR);
  const code = payload.readUInt16BE(0);
  if (!isSendableCloseCode(code)) return closeBody(CLOSE_PROTOCOL_ERROR);
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(2));
  } catch {
    return closeBody(CLOSE_BAD_DATA);
  }
  return closeBody(code);
}

class Connection implements WsConnection {
  private readonly socket: Duplex;
  private readonly closeTimeoutMs: number;
  private readonly reportError: (error: unknown) => void;
  private readonly messageListeners: Array<(text: string) => void> = [];
  private readonly closeListeners: Array<() => void> = [];
  // ignoreBOM: a byte order mark is part of the message and is delivered like any other character.
  private readonly decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

  private pending: Buffer = EMPTY;
  /** Pieces of a fragmented message that has started but not finished. */
  private fragments: Buffer[] | null = null;
  private fragmentBytes = 0;
  /** True until either side starts to close. After that nothing is sent, parsed, stored or delivered. */
  private open = true;
  /** True once the socket is finished with and the close listeners have been told. */
  private closed = false;
  private seen = performance.now();

  constructor(socket: Duplex, head: Buffer, options: AcceptOptions) {
    this.socket = socket;
    this.closeTimeoutMs = options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
    const onError = options.onError;
    this.reportError = (error) => {
      try {
        onError?.(error);
      } catch {
        // Reporting must not make things worse.
      }
    };
    // Bytes that arrived in the same packet as the handshake go back to the front of the stream.
    // They are then read on the next turn, after the caller has had the chance to add its listeners.
    if (head.length > 0) socket.unshift(head);
    socket.on('data', (chunk: Buffer) => this.receive(chunk));
    socket.on('error', () => this.finish());
    socket.on('close', () => this.finish());
    socket.on('end', () => this.clientHungUp());
  }

  get isOpen(): boolean {
    return this.open;
  }

  get bufferedAmount(): number {
    return this.socket.writableLength;
  }

  get lastSeen(): number {
    return this.seen;
  }

  send(text: string): void {
    if (this.open) this.write(encodeFrame(OP_TEXT, Buffer.from(text, 'utf8')));
  }

  ping(): void {
    if (this.open) this.write(encodeFrame(OP_PING, EMPTY));
  }

  close(code: number = CLOSE_NORMAL, reason: string = ''): void {
    if (!this.open) return;
    this.stopListening();
    // Ending our side tells the client to hang up. If it does not, the socket is not kept.
    const timer = setTimeout(() => this.finish(), this.closeTimeoutMs);
    timer.unref?.();
    this.socket.end(encodeFrame(OP_CLOSE, closeBody(code, reason)));
  }

  terminate(): void {
    this.finish();
  }

  onMessage(listener: (text: string) => void): void {
    this.messageListeners.push(listener);
  }

  onClose(listener: () => void): void {
    if (this.closed) listener();
    else this.closeListeners.push(listener);
  }

  /** Queue a frame, unless the client has stopped reading: then it is cut off instead. */
  private write(frame: Buffer): void {
    if (this.socket.writableLength > MAX_BACKLOG_BYTES) {
      this.finish();
      return;
    }
    this.socket.write(frame);
  }

  /** From here on the client is not listened to, and what was half-received is dropped. */
  private stopListening(): void {
    this.open = false;
    this.pending = EMPTY;
    this.fragments = null;
    this.fragmentBytes = 0;
  }

  /** The connection is over: let go of the socket and tell the listeners, once. */
  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopListening();
    // Sockets that come from an HTTP server stay half-open when the other end goes, unless destroyed.
    this.socket.destroy();
    for (const listener of this.closeListeners) {
      try {
        listener();
      } catch (error) {
        this.reportError(error);
      }
    }
  }

  /** Send what is already queued (a close reply, usually), then finish. */
  private finishAfterFlush(last?: Buffer): void {
    this.stopListening();
    if (this.socket.destroyed || !this.socket.writable) {
      this.finish();
      return;
    }
    const timer = setTimeout(() => this.finish(), FLUSH_TIMEOUT_MS);
    timer.unref?.();
    const done = (): void => {
      clearTimeout(timer);
      this.finish();
    };
    if (last) this.socket.end(last, done);
    else this.socket.end(done);
  }

  /** The client will send nothing more, with or without a closing handshake. */
  private clientHungUp(): void {
    if (this.closed) return;
    if (this.socket.writableLength === 0) this.finish();
    else this.finishAfterFlush();
  }

  private receive(chunk: Buffer): void {
    if (!this.open) return; // closing or closed: whatever else arrives is thrown away
    this.seen = performance.now();
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);

    // Parse as many complete frames as the buffer holds.
    while (this.open) {
      const buffer = this.pending;
      if (buffer.length < 2) return;
      const first = buffer[0] ?? 0;
      const second = buffer[1] ?? 0;
      const fin = (first & 0x80) !== 0;
      const reserved = first & 0x70;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;

      if (reserved !== 0) return this.close(CLOSE_PROTOCOL_ERROR, 'reserved bits set');
      if (!masked) return this.close(CLOSE_PROTOCOL_ERROR, 'client frames must be masked');

      if (length === 126) {
        if (buffer.length < offset + 2) return;
        length = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (length === 127) {
        if (buffer.length < offset + 8) return;
        const big = buffer.readBigUInt64BE(offset);
        if (big > BigInt(MAX_CLIENT_MESSAGE_BYTES)) return this.close(CLOSE_TOO_BIG, 'message too large');
        length = Number(big);
        offset += 8;
      }
      if (length > MAX_CLIENT_MESSAGE_BYTES) return this.close(CLOSE_TOO_BIG, 'message too large');

      const isControl = (opcode & 0x8) !== 0;
      if (isControl && (!fin || length > 125)) return this.close(CLOSE_PROTOCOL_ERROR, 'bad control frame');

      if (buffer.length < offset + 4 + length) return; // wait for the rest of this frame
      const mask = buffer.subarray(offset, offset + 4);
      offset += 4;
      const payload = Buffer.from(buffer.subarray(offset, offset + length)); // copy, then unmask in place
      for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
      this.pending = buffer.subarray(offset + length);

      this.handleFrame(fin, opcode, payload);
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    switch (opcode) {
      case OP_PING:
        this.write(encodeFrame(OP_PONG, payload));
        return;
      case OP_PONG:
        return;
      case OP_CLOSE:
        // Answer, and hang up as soon as the answer has gone out.
        this.finishAfterFlush(encodeFrame(OP_CLOSE, closeReply(payload)));
        return;
      case OP_BINARY:
        this.close(CLOSE_UNSUPPORTED, 'binary messages are not accepted');
        return;
      case OP_TEXT:
        if (this.fragments !== null) {
          this.close(CLOSE_PROTOCOL_ERROR, 'new message before the previous one finished');
          return;
        }
        if (fin) {
          this.deliver(payload);
          return;
        }
        this.fragments = [payload];
        this.fragmentBytes = payload.length;
        return;
      case OP_CONTINUATION: {
        const fragments = this.fragments;
        if (fragments === null) {
          this.close(CLOSE_PROTOCOL_ERROR, 'continuation without a message');
          return;
        }
        if (fragments.length >= MAX_FRAGMENTS) {
          this.close(CLOSE_POLICY, 'too many fragments');
          return;
        }
        fragments.push(payload);
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > MAX_CLIENT_MESSAGE_BYTES) {
          this.close(CLOSE_TOO_BIG, 'message too large');
          return;
        }
        if (!fin) return;
        this.fragments = null;
        this.fragmentBytes = 0;
        this.deliver(Buffer.concat(fragments));
        return;
      }
      default:
        this.close(CLOSE_PROTOCOL_ERROR, 'unknown opcode');
    }
  }

  private deliver(payload: Buffer): void {
    let text: string;
    try {
      text = this.decoder.decode(payload);
    } catch {
      this.close(CLOSE_BAD_DATA, 'text is not valid UTF-8');
      return;
    }
    for (const listener of this.messageListeners) {
      if (!this.open) return; // an earlier listener closed the connection
      try {
        listener(text);
      } catch (error) {
        this.reportError(error);
        this.close(CLOSE_INTERNAL_ERROR, 'internal error');
        return;
      }
    }
  }
}
