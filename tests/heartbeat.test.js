/**
 * Dead-connection handling. A phone that enters airplane mode or loses Wi-Fi never sends a FIN/RST, so
 * from the server's side the TCP connection looks alive. These tests prove both ends notice anyway.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createApp } from '../server/index.js';
import { ChatClient, authRequest } from '../shared/client.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await wait(15); } throw new Error('timeout waiting for condition'); }

const HB = { pingMs: 100, idleMs: 500 };   // fast timings for tests (production defaults: server 2 s / 6 s, client 2.5 s / 7 s)

async function setup() {
  const app = createApp({ heartbeat: HB });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port, base = `http://127.0.0.1:${port}`;
  return { app, port, base };
}

test('server drops a silent (half-open) connection and the active count goes down, others unaffected', async () => {
  const { app, port, base } = await setup();
  const { token } = await authRequest(base, 'register', 'carol', 'password123');
  const carol = new ChatClient({ url: `ws://127.0.0.1:${port}/ws`, token, username: 'carol', heartbeat: HB }).connect();
  await until(() => carol.status === 'connected');

  // A raw TCP peer that completes the WebSocket handshake and then goes completely silent: it never answers
  // pings and never closes, exactly like a phone that just switched to airplane mode.
  const ghost = net.connect(port, '127.0.0.1'); ghost.on('error', () => {});
  ghost.write('GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
  await until(() => app.metrics.active === 2);

  const t0 = Date.now();
  await until(() => app.metrics.active === 1, 3000);
  assert.ok(Date.now() - t0 < 1500, 'silent peer must be dropped about idleMs after its last byte');
  assert.equal(app.metrics.c.heartbeatDrops, 1);
  assert.equal(carol.status, 'connected', 'a healthy client must not be dropped by the heartbeat');
  await wait(HB.idleMs * 3);                                           // healthy client survives several idle periods
  assert.equal(carol.status, 'connected');
  assert.equal(app.metrics.c.heartbeatDrops, 1);
  ghost.destroy(); carol.close(); app.close();
});

test('client notices a dead connection by itself, reconnects, and missed messages appear without any refresh', async () => {
  const { app, port, base } = await setup();
  const sockets = [];
  // WebSocket wrapper that can "go dark": from then on nothing is delivered and nothing is sent, no close event fires.
  class FlakyWS {
    constructor(url) {
      this.w = new WebSocket(url); this.dark = false; sockets.push(this);
      this.w.onopen = () => this.onopen?.();
      this.w.onmessage = (e) => { if (!this.dark) this.onmessage?.(e); };
      this.w.onclose = () => { if (!this.dark) this.onclose?.(); };     // a dead network produces no close event
      this.w.onerror = () => {};
    }
    set binaryType(v) { this.w.binaryType = v; }
    get readyState() { return this.dark ? 1 : this.w.readyState; }
    send(d) { if (!this.dark) this.w.send(d); }
    close() { try { this.w.close(); } catch {} }
  }
  const reg = async (n) => (await authRequest(base, 'register', n, 'password123')).token;
  const url = `ws://127.0.0.1:${port}/ws`;
  const a = new ChatClient({ url, token: await reg('alice'), username: 'alice', heartbeat: HB }).connect();
  const b = new ChatClient({ url, token: await reg('bob'), username: 'bob', heartbeat: HB, WebSocketImpl: FlakyWS }).connect();
  await until(() => a.status === 'connected' && b.status === 'connected');
  a.openDm('bob'); const conv = (await until(() => b.conversations()[0] && a.conversations()[0] && a.conversations()[0])).id;
  await a.send(conv, 'one'); await until(() => b.messages(conv).length === 1);

  const before = sockets.length;
  sockets.at(-1).dark = true;                                           // bob's phone enters airplane mode
  assert.equal(b.status, 'connected', 'the client still believes it is connected: no event was raised');
  for (const t of ['two', 'three']) await a.send(conv, t);
  await until(() => sockets.length > before, 3000);                     // heartbeat timeout -> new socket without any user action
  await until(() => b.status === 'connected' && b.messages(conv).length === 3, 4000);   // network back: history sync, no refresh
  assert.deepEqual(b.messages(conv).map((m) => m.text), ['one', 'two', 'three']);
  assert.deepEqual(b.messages(conv).map((m) => m.seq), [1, 2, 3]);      // no loss, no duplicate
  a.close(); b.close(); app.close();
});

test('probe() (browser "online" event) replaces a dead connection immediately', async () => {
  const { app, port, base } = await setup();
  const sockets = [];
  class DarkWS {
    constructor(url) { this.w = new WebSocket(url); this.dark = false; sockets.push(this); this.w.onopen = () => this.onopen?.(); this.w.onmessage = (e) => { if (!this.dark) this.onmessage?.(e); }; this.w.onclose = () => { if (!this.dark) this.onclose?.(); }; this.w.onerror = () => {}; }
    set binaryType(v) { this.w.binaryType = v; }
    get readyState() { return this.dark ? 1 : this.w.readyState; }
    send(d) { if (!this.dark) this.w.send(d); }
    close() { try { this.w.close(); } catch {} }
  }
  const { token } = await authRequest(base, 'register', 'dave', 'password123');
  // heartbeat effectively off (huge idleMs) so only probe() can notice
  const c = new ChatClient({ url: `ws://127.0.0.1:${port}/ws`, token, username: 'dave', heartbeat: { pingMs: 60000, idleMs: 60000 }, WebSocketImpl: DarkWS }).connect();
  await until(() => c.status === 'connected');
  const n = sockets.length; sockets.at(-1).dark = true;
  c.probe();
  await until(() => sockets.length > n, 4000);
  await until(() => c.status === 'connected', 4000);
  c.close(); app.close();
});
