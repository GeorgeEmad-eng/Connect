/**
 * Minimal RFC 6455 WebSocket server endpoint (no dependencies).
 * Handles the HTTP upgrade handshake, masked client frames, fragmentation,
 * ping/pong, close, and enforces a maximum message size.
 */
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 512 * 1024;
const MAX_BUFFERED = 8 * 1024 * 1024; // drop clients that cannot keep up

export class WsConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.frag = null;   // { opcode, chunks, size }
    this.closed = false;
    this.lastRx = Date.now();   // time of the last byte received (any frame, incl. pong) - used for dead-peer detection
    socket.on('data', (d) => this.#onData(d));
    socket.on('close', () => this.#finish());
    socket.on('error', () => this.#finish()); // a broken socket must never crash the server
    socket.setNoDelay(true);
  }

  #finish() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  #onData(d) {
    this.lastRx = Date.now();
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    try {
      for (;;) { if (!this.#parseOne()) break; }
    } catch (e) { this.close(1002, e.message); }
  }

  #parseOne() {
    const b = this.buf;
    if (b.length < 2) return false;
    const fin = (b[0] & 0x80) !== 0, opcode = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f, off = 2;
    if (!masked) throw new Error('client frames must be masked');
    if (len === 126) { if (b.length < 4) return false; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) {
      if (b.length < 10) return false;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(MAX_MESSAGE)) throw new Error('message too large');
      len = Number(big); off = 10;
    }
    if (len > MAX_MESSAGE) throw new Error('message too large');
    if (b.length < off + 4 + len) return false;
    const mask = b.subarray(off, off + 4);
    const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    this.buf = b.subarray(off + 4 + len);

    if (opcode >= 0x8) { // control frames
      if (!fin || len > 125) throw new Error('bad control frame');
      if (opcode === 0x8) { this.close(1000); }
      else if (opcode === 0x9) this.#write(0xA, payload);
      return true;
    }
    if (opcode === 0x0) { // continuation
      if (!this.frag) throw new Error('unexpected continuation');
      this.frag.chunks.push(payload); this.frag.size += payload.length;
      if (this.frag.size > MAX_MESSAGE) throw new Error('message too large');
      if (fin) { const f = this.frag; this.frag = null; this.#deliver(f.opcode, Buffer.concat(f.chunks)); }
    } else if (opcode === 0x1 || opcode === 0x2) {
      if (this.frag) throw new Error('interleaved data frames');
      if (fin) this.#deliver(opcode, payload); else this.frag = { opcode, chunks: [payload], size: payload.length };
    } else throw new Error('bad opcode');
    return true;
  }

  #deliver(opcode, payload) {
    if (opcode === 0x1) this.emit('message', payload.toString('utf8'), false);
    else this.emit('message', new Uint8Array(payload.buffer, payload.byteOffset, payload.length), true);
  }

  #write(opcode, payload) {
    if (this.closed || this.socket.destroyed) return false;
    const n = payload.length;
    const head = n < 126 ? Buffer.from([0x80 | opcode, n])
      : n < 65536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 255])
      : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | opcode; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); return h; })();
    if (this.socket.writableLength > MAX_BUFFERED) { this.socket.destroy(); return false; }
    this.socket.write(Buffer.concat([head, Buffer.from(payload)]));
    return true;
  }

  /** @returns {number} bytes put on the wire (0 if not sent) */
  send(data) {
    const isText = typeof data === 'string';
    const payload = isText ? Buffer.from(data, 'utf8') : data;
    return this.#write(isText ? 0x1 : 0x2, payload) ? payload.length : 0;
  }

  /** Send a protocol-level ping (RFC 6455 opcode 0x9). Browsers answer with a pong automatically. */
  ping() { return this.#write(0x9, Buffer.alloc(0)); }

  /** Drop the connection at once, without a closing handshake: used for peers that went silent (no FIN ever arrives when a phone loses Wi-Fi). */
  terminate() { if (this.closed) return; this.socket.destroy(); this.#finish(); }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const r = Buffer.from(reason.slice(0, 100));
    const p = Buffer.alloc(2 + r.length); p.writeUInt16BE(code); r.copy(p, 2);
    this.#write(0x8, p);
    this.socket.end();
    this.#finish();
  }
}

/** Complete the handshake for an HTTP 'upgrade' event; returns a WsConnection or null. */
export function acceptUpgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') { socket.destroy(); return null; }
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  return new WsConnection(socket);
}
