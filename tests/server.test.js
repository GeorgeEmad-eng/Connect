import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/index.js';
import { ChatClient, authRequest } from '../shared/client.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await wait(15); } throw new Error('timeout waiting for condition'); }

async function setup() {
  const app = createApp();
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port, base = `http://127.0.0.1:${port}`;
  const mk = async (name, proto = 'json') => {
    const { token } = await authRequest(base, 'register', name, 'password123');
    const c = new ChatClient({ url: `ws://127.0.0.1:${port}/ws`, token, proto, username: name }).connect();
    await until(() => c.status === 'connected'); return c;
  };
  return { app, base, port, mk };
}

for (const proto of ['json', 'bin']) {
  test(`[${proto}] private chat is bidirectional, encrypted, and the DB holds ciphertext only`, async () => {
    const { app, mk } = await setup();
    const a = await mk('alice', proto), b = await mk('bob', proto);
    a.openDm('bob');
    const conv = (await until(() => a.conversations()[0] && b.conversations()[0] && a.conversations()[0])).id;
    await a.setPassphrase(conv, 'shared secret'); await b.setPassphrase(conv, 'shared secret');
    await a.send(conv, 'hi bob'); await b.send(conv, 'hi alice');
    await until(() => b.messages(conv).some((m) => m.text === 'hi bob') && a.messages(conv).some((m) => m.text === 'hi alice'));
    await until(() => a.messages(conv).every((m) => m.state === 'sent'));
    const rows = app.db.prepare('SELECT iv, ct FROM messages').all();
    assert.equal(rows.length, 2);
    for (const r of rows) assert.ok(!Buffer.from(r.ct, 'base64').toString('latin1').includes('hi '));
    a.close(); b.close(); app.close();
  });
}

test('mixed protocols interoperate (json sender, binary receiver)', async () => {
  const { app, mk } = await setup();
  const a = await mk('alice', 'json'), b = await mk('bob', 'bin');
  a.openDm('bob'); const conv = (await until(() => b.conversations()[0])).id;
  await until(() => a.conversations()[0]);
  await a.setPassphrase(conv, 'x'); await b.setPassphrase(conv, 'x');
  await a.send(conv, 'across protocols');
  await until(() => b.messages(conv).some((m) => m.text === 'across protocols'));
  a.close(); b.close(); app.close();
});

test('offline recipient gets messages automatically on reconnect, in order, no duplicates', async () => {
  const { app, port, mk } = await setup();
  const a = await mk('alice'), b = await mk('bob');
  a.openDm('bob'); const conv = (await until(() => b.conversations()[0])).id; await until(() => a.conversations()[0]);
  await a.setPassphrase(conv, 'k'); await b.setPassphrase(conv, 'k');
  await a.send(conv, 'one'); await until(() => b.messages(conv).length === 1);
  b.ws.close();                                  // bob drops off (client keeps reconnecting)
  await until(() => b.status !== 'connected');
  for (const t of ['two', 'three', 'four']) await a.send(conv, t);
  await until(() => a.messages(conv).every((m) => m.state === 'sent'));
  await until(() => b.status === 'connected' && b.messages(conv).length === 4, 8000);
  assert.deepEqual(b.messages(conv).map((m) => m.text), ['one', 'two', 'three', 'four']);
  assert.deepEqual(b.messages(conv).map((m) => m.seq), [1, 2, 3, 4]);
  a.close(); b.close(); app.close();
});

test('a retried send (lost ack) never duplicates', async () => {
  const { app, mk } = await setup();
  const a = await mk('alice'), b = await mk('bob');
  a.openDm('bob'); const conv = (await until(() => b.conversations()[0])).id; await until(() => a.conversations()[0]);
  await a.setPassphrase(conv, 'k'); await b.setPassphrase(conv, 'k');
  const id = await a.send(conv, 'once');
  await until(() => a.messages(conv)[0].state === 'sent');
  const frame = { t: 'message.send', id, conv, iv: a.log.get(conv).get(id).iv, ct: a.log.get(conv).get(id).ct };
  a.pending.set(id, { frame, entry: a.log.get(conv).get(id), sentAt: 0 });   // simulate: ack never arrived
  a.ws.send(JSON.stringify({ v: 1, type: 'message.send', ...Object.fromEntries(Object.entries(frame).filter(([k]) => k !== 't')) }));
  await wait(300);
  assert.equal(app.db.prepare('SELECT COUNT(*) n FROM messages').get().n, 1);
  assert.equal(b.messages(conv).length, 1);
  assert.ok(app.metrics.c.duplicatesRejected >= 1);
  a.close(); b.close(); app.close();
});

test('groups: members only, new member sees history from join, removed member loses access', async () => {
  const { app, mk } = await setup();
  const a = await mk('alice'), b = await mk('bob'), c = await mk('carol');
  a.createGroup('team', ['bob']);
  const conv = (await until(() => b.conversations()[0])).id; await until(() => a.conversations()[0]);
  for (const x of [a, b]) await x.setPassphrase(conv, 'g');
  await a.send(conv, 'before carol'); await until(() => b.messages(conv).length === 1);
  // outsider cannot send or read
  const rogue = new ChatClient({ url: c.url, token: c.token, username: 'carol' }); rogue.keys.set(conv, await a.keys.get(conv));
  await rogue.connect(); await until(() => rogue.status === 'connected');
  rogue.convs.set(conv, { id: conv, firstSeq: 1 });
  const errs = []; rogue.on('error', (e) => errs.push(e.code));
  await rogue.send(conv, 'let me in'); rogue.ws.send(JSON.stringify({ v: 1, type: 'history.sync', conv, after: 0 }));
  await until(() => errs.length >= 2); assert.ok(errs.every((x) => x === 'forbidden'));
  rogue.close();
  a.addMember(conv, 'carol'); await until(() => c.conversations()[0]); await c.setPassphrase(conv, 'g');
  await a.send(conv, 'after carol');
  await until(() => c.messages(conv).some((m) => m.text === 'after carol'));
  assert.ok(!c.messages(conv).some((m) => m.text === 'before carol'));
  a.removeMember(conv, 'carol'); await until(() => c.conversations().length === 0);
  await a.send(conv, 'carol is gone'); await wait(200);
  assert.ok(!c.messages(conv).some((m) => m.text === 'carol is gone'));
  a.close(); b.close(); c.close(); app.close();
});

test('malformed frames and closed sockets do not disturb other clients; metrics reflect reality', async () => {
  const { app, port, mk } = await setup();
  const a = await mk('alice'), b = await mk('bob');
  a.openDm('bob'); const conv = (await until(() => b.conversations()[0])).id; await until(() => a.conversations()[0]);
  await a.setPassphrase(conv, 'k'); await b.setPassphrase(conv, 'k');
  const evil = new WebSocket(`ws://127.0.0.1:${port}/ws`); await new Promise((r) => (evil.onopen = r));
  evil.send('garbage'); evil.send(new Uint8Array([1, 2, 3])); evil.send('{"v":1,"type":"message.send"}');
  await wait(100); evil.close();
  await a.send(conv, 'still works'); await until(() => b.messages(conv).some((m) => m.text === 'still works'));
  const m = app.metrics.snapshot();
  assert.ok(m.counters.protocolErrors >= 3); assert.equal(m.activeConnections, 2);
  const http = await (await fetch(`http://127.0.0.1:${port}/metrics`)).json();
  assert.equal(http.activeConnections, 2); assert.ok(http.counters.messagesDelivered >= 1);
  a.close(); b.close(); app.close();
});

test('data survives a server restart (persistence)', async () => {
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path'); const { rmSync } = await import('node:fs');
  const file = join(tmpdir(), `csen503-${Date.now()}.db`);
  let app = createApp({ dbFile: file }); await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  let base = `http://127.0.0.1:${app.server.address().port}`;
  await authRequest(base, 'register', 'alice', 'password123'); const { token: tb } = await authRequest(base, 'register', 'bob', 'password123');
  const { token: ta } = await authRequest(base, 'login', 'alice', 'password123');
  let a = new ChatClient({ url: base.replace('http', 'ws') + '/ws', token: ta, username: 'alice' }).connect(); await until(() => a.status === 'connected');
  a.openDm('bob'); const conv = (await until(() => a.conversations()[0])).id; await a.setPassphrase(conv, 'k'); await a.send(conv, 'persist me');
  await until(() => a.messages(conv)[0].state === 'sent'); a.close(); app.close();
  app = createApp({ dbFile: file }); await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
  const { token } = await authRequest(base, 'login', 'bob', 'password123'); assert.ok(token && tb);
  const b = new ChatClient({ url: base.replace('http', 'ws') + '/ws', token, username: 'bob' }).connect();
  await until(() => b.conversations().length === 1); await b.setPassphrase(conv, 'k');
  await until(() => b.messages(conv).some((m) => m.text === 'persist me'));
  b.close(); app.close(); rmSync(file, { force: true });
});

test('auth: bad passwords/tokens are rejected', async () => {
  const { app, base, port } = await setup();
  await authRequest(base, 'register', 'alice', 'password123');
  await assert.rejects(authRequest(base, 'login', 'alice', 'wrongpass1'), /invalid/);
  await assert.rejects(authRequest(base, 'register', 'alice', 'password123'), /taken/);
  await assert.rejects(authRequest(base, 'register', 'x', 'password123'), /username/);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`); const got = [];
  ws.onmessage = (e) => got.push(e.data); await new Promise((r) => (ws.onopen = r));
  ws.send('{"v":1,"type":"auth","token":"1.2.forged"}'); await wait(200);
  assert.ok(got.some((g) => g.includes('auth_failed'))); app.close();
});

test('burst above the rate limit is throttled but nothing is lost or duplicated', async () => {
  const { app, mk } = await setup();
  const a = await mk('alice'), b = await mk('bob');
  a.openDm('bob'); const conv = (await until(() => b.conversations()[0])).id; await until(() => a.conversations()[0]);
  await a.setPassphrase(conv, 'k'); await b.setPassphrase(conv, 'k');
  for (let i = 0; i < 400; i++) await a.send(conv, `m${i}`);               // 400 frames back-to-back > burst of 200
  await until(() => b.messages(conv).length === 400, 20000);
  assert.deepEqual(b.messages(conv).map((m) => m.text), Array.from({ length: 400 }, (_, i) => `m${i}`));
  assert.ok(app.metrics.c.rateLimited > 0, 'limiter should have engaged');
  assert.equal(app.db.prepare('SELECT COUNT(*) n FROM messages').get().n, 400);
  a.close(); b.close(); app.close();
});

test('receipts: sent -> delivered -> read ticks, and unread survives a reload', async () => {
  const { app, mk } = await setup();
  const a = await mk('alice'), b = await mk('bob');
  a.openDm('bob'); const conv = (await until(() => b.conversations()[0])).id; await until(() => a.conversations()[0]);
  await a.setPassphrase(conv, 'k'); await b.setPassphrase(conv, 'k');
  const id = await a.send(conv, 'hello');
  const entry = () => a.log.get(conv).get(id);
  await until(() => entry().state === 'sent');
  await until(() => a.ticks(entry()) === 'delivered');           // bob's device auto-confirms receipt -> two grey ticks
  assert.equal(b.unread(conv), 1);                                // bob has not looked at it yet
  b.markRead(conv);
  await until(() => a.ticks(entry()) === 'read');                 // -> two blue ticks
  assert.equal(b.unread(conv), 0);
  // bob reloads (new client, empty memory): nothing is unread; one new message counts as exactly 1
  const { url, token } = b; b.close();
  const b2 = new ChatClient({ url, token, username: 'bob' }).connect();
  await until(() => b2.status === 'connected' && b2.messages(conv).length === 1);
  await b2.setPassphrase(conv, 'k');
  assert.equal(b2.unread(conv), 0, 'history already read must not count as unread after reload');
  await a.send(conv, 'second');
  await until(() => b2.messages(conv).length === 2);
  assert.equal(b2.unread(conv), 1);
  a.close(); b2.close(); app.close();
});

test('receipts in a group: two ticks only when everyone has it, blue only when everyone read it', async () => {
  const { app, mk } = await setup();
  const a = await mk('alice'), b = await mk('bob'), c = await mk('carol');
  a.createGroup('team', ['bob', 'carol']);
  const conv = (await until(() => c.conversations()[0] && b.conversations()[0] && a.conversations()[0])).id;
  for (const x of [a, b, c]) await x.setPassphrase(conv, 'g');
  c.close();                                                      // carol goes offline
  const id = await a.send(conv, 'hi team');
  const e = () => a.log.get(conv).get(id);
  await until(() => e().state === 'sent'); await until(() => b.messages(conv).length === 1);
  b.markRead(conv); await wait(700);
  assert.equal(a.ticks(e()), 'sent', 'carol has not received it yet, so still one tick');
  c.connect(); await until(() => c.status === 'connected' && c.messages(conv).length === 1);
  await until(() => a.ticks(e()) === 'delivered');
  c.markRead(conv); await until(() => a.ticks(e()) === 'read');
  a.close(); b.close(); c.close(); app.close();
});

test('receipts cannot be forged: non-members are rejected and values never exceed what exists', async () => {
  const { app, mk } = await setup();
  const a = await mk('alice'), b = await mk('bob'), c = await mk('carol');
  a.openDm('bob'); const conv = (await until(() => b.conversations()[0])).id;
  const errs = []; c.on('error', (e) => errs.push(e.code));
  c.ws.send(JSON.stringify({ v: 1, type: 'receipt', conv, delivered: 5, read: 5 }));
  await until(() => errs.includes('forbidden'));
  const r = app.svc.receipt(app.svc.userByName('bob').id, conv, 999, 999);
  assert.equal(r.read, 0, 'cannot mark non-existent messages as read');
  a.close(); b.close(); c.close(); app.close();
});
