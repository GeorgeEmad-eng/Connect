/** Group rules: any member may leave; only admins may add (or remove others); a group never ends up without an admin. */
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
  const mk = async (name) => {
    const { token } = await authRequest(base, 'register', name, 'password123');
    const c = new ChatClient({ url: `ws://127.0.0.1:${port}/ws`, token, username: name }).connect();
    await until(() => c.status === 'connected'); return c;
  };
  return { app, mk };
}
const members = (app, conv) => app.svc.info(conv, app.svc.userByName('alice').id)?.members ?? [];
const roleOf = (app, conv, name) => app.db.prepare('SELECT role FROM members WHERE conversation_id=? AND user_id=?').get(conv, app.svc.userByName(name).id)?.role;

async function group3() {
  const { app, mk } = await setup();
  const a = await mk('alice'), b = await mk('bob'), c = await mk('carol');
  a.createGroup('team', ['bob', 'carol']);                                  // alice = admin
  const conv = (await until(() => a.conversations()[0] && b.conversations()[0] && c.conversations()[0] && a.conversations()[0])).id;
  return { app, a, b, c, conv, mk, stop() { [a, b, c].forEach((x) => x.close()); app.close(); } };
}

test('a regular member can leave: the group disappears for them, stays for the others, and they lose access', async () => {
  const { app, a, b, c, conv, stop } = await group3();
  const removed = []; b.on('removed', (id) => removed.push(id));
  b.leaveGroup(conv);
  await until(() => b.conversations().length === 0 && removed.includes(conv));
  await until(() => a.conversations()[0].members.length === 2);
  assert.deepEqual(a.conversations()[0].members.sort(), ['alice', 'carol']);
  assert.deepEqual(c.conversations()[0].members.sort(), ['alice', 'carol']);
  assert.equal(b.messages(conv).length, 0, 'local copy of the group is forgotten');
  const errs = []; b.on('error', (e) => errs.push(e.code));
  b.convs.set(conv, { id: conv, firstSeq: 1, members: [], admins: [] });         // try to use the group anyway
  b.allowPlain = true; await b.send(conv, 'still here?'); b.ws.send(JSON.stringify({ v: 1, type: 'history.sync', conv, after: 0 }));
  await until(() => errs.length >= 2); assert.ok(errs.every((x) => x === 'forbidden'));
  await a.send(conv, 'after bob left').catch(() => {}); await wait(150);
  stop();
});

test('only admins can add members: a regular member is refused, an admin succeeds', async () => {
  const { app, a, b, mk, conv, stop } = await group3();
  const dave = await mk('dave');
  const errs = []; b.on('error', (e) => errs.push(e.code));
  b.addMember(conv, 'dave');                                                  // bob is a plain member
  await until(() => errs.includes('forbidden'));
  assert.ok(!members(app, conv).includes('dave'));
  a.addMember(conv, 'dave');                                                  // alice is admin
  await until(() => members(app, conv).includes('dave') && dave.conversations().length === 1);
  dave.close(); stop();
});

test('a regular member cannot remove other members (only leave themselves)', async () => {
  const { app, a, b, conv, stop } = await group3();
  const errs = []; b.on('error', (e) => errs.push(e.code));
  b.removeMember(conv, 'carol');
  await until(() => errs.includes('forbidden'));
  assert.ok(members(app, conv).includes('carol'));
  a.removeMember(conv, 'carol');                                              // admin may
  await until(() => !members(app, conv).includes('carol'));
  stop();
});

test('when the only admin leaves, the longest-standing member becomes admin and can add people', async () => {
  const { app, a, b, mk, conv, stop } = await group3();
  const dave = await mk('dave');
  a.leaveGroup(conv);
  await until(() => roleOf(app, conv, 'alice') === undefined);                // alice is gone ...
  assert.equal(roleOf(app, conv, 'bob'), 'admin', 'bob joined first (ties broken by account order), so he is promoted');
  assert.equal(roleOf(app, conv, 'carol'), 'member');
  assert.equal(app.db.prepare("SELECT COUNT(*) n FROM members WHERE conversation_id=? AND role='admin'").get(conv).n, 1);
  await until(() => b.conversations()[0].admins.includes('bob'));             // everyone is told
  b.addMember(conv, 'dave');
  await until(() => dave.conversations().length === 1);
  dave.close(); stop();
});

test('everyone can leave: an empty group is harmless, and a private chat cannot be left', async () => {
  const { app, a, b, c, conv, stop } = await group3();
  for (const x of [a, b, c]) { x.leaveGroup(conv); await until(() => x.conversations().length === 0); }
  assert.equal(app.db.prepare('SELECT COUNT(*) n FROM members WHERE conversation_id=?').get(conv).n, 0);
  assert.equal(app.metrics.active, 3, 'server keeps running, nobody disconnected');
  const { app: app2, mk } = await setup();
  const x = await mk('xena'), y = await mk('yuri'); x.openDm('yuri');
  const dm = (await until(() => x.conversations()[0])).id; const errs = []; x.on('error', (e) => errs.push(e.code));
  x.leaveGroup(dm); await until(() => errs.includes('bad_request'));
  assert.equal(x.conversations().length, 1, 'still in the private chat');
  x.close(); y.close(); app2.close(); stop();
});

test('someone who left and is added again only sees messages from the moment they rejoin', async () => {
  const { app, a, b, conv, stop } = await group3();
  for (const x of [a, b]) await x.setPassphrase(conv, 'pw-123456');
  await a.send(conv, 'before'); await until(() => b.messages(conv).length === 1);
  b.leaveGroup(conv); await until(() => b.conversations().length === 0);
  await a.send(conv, 'while away'); await wait(100);
  a.addMember(conv, 'bob'); await until(() => b.conversations().length === 1);
  await b.setPassphrase(conv, 'pw-123456'); await a.send(conv, 'after'); 
  await until(() => b.messages(conv).some((m) => m.text === 'after'));
  assert.deepEqual(b.messages(conv).map((m) => m.text), ['after']);
  stop();
});
