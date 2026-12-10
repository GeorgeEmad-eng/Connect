/** Encryption is OPTIONAL: a chat without a passphrase is plain text, readable everywhere; a passphrase turns it on per conversation. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
  return { app, mk };
}
async function dm(a, b) { a.openDm(b.username); await until(() => a.conversations()[0] && b.conversations()[0]); return a.conversations()[0].id; }

for (const proto of ['json', 'bin']) {
  test(`[${proto}] chat works with NO key: messages are readable on both sides, special characters intact`, async () => {
    const { app, mk } = await setup();
    const a = await mk('alice', proto), b = await mk('bob', proto), conv = await dm(a, b);
    const tricky = 'مرحبا "quoted" {brace} | back\\slash literal \\n \\t\nsecond line';
    await a.send(conv, tricky); await b.send(conv, 'plain reply');
    await until(() => b.messages(conv).some((m) => m.text === tricky) && a.messages(conv).some((m) => m.text === 'plain reply'));
    assert.ok(b.messages(conv).every((m) => m.encrypted === false && !m.error));
    assert.equal(a.canRead(conv), true);
    assert.equal(a.hasKey(conv), false);
    // the server stores what it was given: plain text is readable in the DB (that is what "not encrypted" means)
    const stored = app.db.prepare('SELECT iv, ct FROM messages ORDER BY seq').all();
    assert.equal(stored[0].iv, '');
    assert.equal(Buffer.from(stored[0].ct, 'base64').toString('utf8'), tricky);
    a.close(); b.close(); app.close();
  });
}

test('encryption can be turned on mid-conversation, per device, and off again; old plain messages stay readable', async () => {
  const { app, mk } = await setup();
  const a = await mk('alice'), b = await mk('bob'), conv = await dm(a, b);
  await a.send(conv, 'before encryption');
  await until(() => b.messages(conv).length === 1);

  await a.setPassphrase(conv, 'correct horse'); await b.setPassphrase(conv, 'correct horse');
  await a.send(conv, 'secret');
  await until(() => b.messages(conv).some((m) => m.text === 'secret'));
  const rows = app.db.prepare('SELECT iv, ct FROM messages ORDER BY seq').all();
  assert.equal(rows[0].iv, '');                                          // first: plain
  assert.notEqual(rows[1].iv, '');                                       // second: AES-GCM
  assert.ok(!Buffer.from(rows[1].ct, 'base64').toString('latin1').includes('secret'));
  assert.deepEqual(b.messages(conv).map((m) => m.encrypted), [false, true]);

  const c = await mk('carol');                                           // a device WITHOUT the key sees the encrypted message as locked, plain ones normally
  const g = await (async () => { a.createGroup('trio', ['carol']); await until(() => c.conversations()[0]); return c.conversations()[0].id; })();
  await a.setPassphrase(g, 'group pass'); await a.send(g, 'only for key holders');
  await until(() => c.messages(g).length === 1);
  assert.equal(c.messages(g)[0].text, null); assert.equal(c.messages(g)[0].error, 'no_key'); assert.equal(c.canRead(g), false);
  await c.setPassphrase(g, 'group pass');
  assert.equal(c.messages(g)[0].text, 'only for key holders'); assert.equal(c.canRead(g), true);

  await b.clearPassphrase(conv);                                         // turn it off again on bob's device
  assert.equal(b.hasKey(conv), false);
  assert.equal(b.messages(conv)[1].error, 'no_key');                     // encrypted message is locked again
  await b.send(conv, 'plain again');
  await until(() => a.messages(conv).some((m) => m.text === 'plain again'));
  a.close(); b.close(); c.close(); app.close();
});

test('the AES/Web Crypto code is lazy: the client module loads and a plain chat client works with crypto missing', () => {
  const code = `
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });   // simulate a phone on plain http://
    const { ChatClient } = await import('./shared/client.js');
    const { cryptoAvailable } = await import('./shared/e2ee.js');
    const c = new ChatClient({ url: 'ws://127.0.0.1:1/ws', token: 'x', username: 'u' });
    let err = ''; try { await c.setPassphrase('conv', 'secret1'); } catch (e) { err = e.message; }
    console.log(JSON.stringify({ avail: cryptoAvailable(), has: c.hasKey('conv'), err }));
  `;
  const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout.trim());
  assert.equal(o.avail, false); assert.equal(o.has, false); assert.match(o.err, /plain .*chat still works/i);
});

test('without Web Crypto a plain message can still be sent (id generation does not need randomUUID)', async () => {
  const code = `
    import { createApp } from './server/index.js';
    import { authRequest } from './shared/client.js';
    const app = createApp(); await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const port = app.server.address().port, base = 'http://127.0.0.1:' + port;
    const mkTok = async (n) => (await authRequest(base, 'register', n, 'password123')).token;
    const ta = await mkTok('alice1'), tb = await mkTok('bobby1');
    Object.defineProperty(globalThis, 'crypto', { value: { getRandomValues: (u) => { for (let i = 0; i < u.length; i++) u[i] = (Math.random() * 256) | 0; return u; } }, configurable: true });   // like http:// in a browser: no subtle, no randomUUID
    const { ChatClient } = await import('./shared/client.js');
    const a = new ChatClient({ url: 'ws://127.0.0.1:' + port + '/ws', token: ta, username: 'alice1' }).connect();
    const b = new ChatClient({ url: 'ws://127.0.0.1:' + port + '/ws', token: tb, username: 'bobby1' }).connect();
    const until = async (f) => { for (let i = 0; i < 300 && !f(); i++) await new Promise((r) => setTimeout(r, 20)); if (!f()) throw new Error('timeout'); };
    await until(() => a.status === 'connected' && b.status === 'connected');
    a.openDm('bobby1'); await until(() => a.conversations()[0] && b.conversations()[0]);
    const conv = a.conversations()[0].id;
    const id = await a.send(conv, 'hello without crypto');
    await until(() => b.messages(conv).some((m) => m.text === 'hello without crypto'));
    console.log(JSON.stringify({ ok: true, uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) }));
    a.close(); b.close(); app.close(); process.exit(0);
  `;
  const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], { encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').pop()), { ok: true, uuid: true });
});
