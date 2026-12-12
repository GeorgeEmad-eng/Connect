/**
 * Runs the real client/app.js against a minimal fake page and a live server, so the rendering and dialog code
 * (group list, chat header, members dialog, leave-group, admin-only add, monitor cards) executes for real.
 * It does NOT replace trying the UI on a phone: layout, touch behaviour and visuals are not covered.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApp } from '../server/index.js';
import { ChatClient, authRequest } from '../shared/client.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await wait(15); } throw new Error('timeout waiting for condition'); }

class El {
  constructor(id) { this.id = id; this.children = []; this._h = ''; this.hidden = false; this.value = ''; this.dataset = {}; this.style = {}; this.textContent = ''; this.className = '';
    this.disabled = false; this.scrollTop = 0; this.scrollHeight = 0; this.clientHeight = 0; this.listeners = {}; this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false }; }
  set innerHTML(v) { this._h = v; this.children = []; }
  get innerHTML() { return this._h; }
  all() { return this._h + this.children.map((c) => c.all()).join(''); }
  append(...c) { this.children.push(...c); }
  querySelector() { return new El('q'); } querySelectorAll() { return []; }
  addEventListener(ev, fn) { (this.listeners[ev] ??= []).push(fn); }
  replaceChildren(...c) { this.children = c; }
  focus() {} showModal() {} close() { this.closed = true; } requestSubmit() {}
}

test('app.js: login page has no encryption blurb; groups: members can leave, only admins can add', async () => {
  const html = readFileSync(resolve('client/index.html'), 'utf8');
  const authSection = html.slice(html.indexOf('<main id="auth"'), html.indexOf('</main>'));
  assert.ok(!/encrypt|AES|passphrase|key/i.test(authSection), 'login page must not describe encryption');
  assert.match(html, /<title>Connect<\/title>/); assert.ok(!/Relay|SyncNet/.test(html));

  const app = createApp({ heartbeat: { pingMs: 200, deadMs: 5000 } });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port, base = `http://127.0.0.1:${port}`, realFetch = globalThis.fetch;
  const els = new Map();
  const doc = { getElementById: (id) => els.get(id) ?? els.set(id, new El(id)).get(id), createElement: () => new El('x'), querySelectorAll: () => [], addEventListener() {}, visibilityState: 'visible', hasFocus: () => true };
  const mkStore = () => { const s = {}; return { s, getItem: (k) => s[k] ?? null, setItem: (k, v) => { s[k] = String(v); }, removeItem: (k) => { delete s[k]; } }; };
  const local = mkStore(), session = mkStore(); let reloaded = false;
  Object.assign(globalThis, { document: doc, window: { addEventListener() {}, matchMedia: () => ({ matches: false }) }, location: { protocol: 'http:', host: `127.0.0.1:${port}`, reload() { reloaded = true; } },
    localStorage: local, sessionStorage: session, fetch: (u, o) => realFetch(u.startsWith('/') ? base + u : u, o) });

  const reg = (n) => authRequest(base, 'register', n, 'password123');
  const { token } = await reg('alice'); await reg('bob'); await reg('carol');
  const login = async (n) => { const { token: t } = await authRequest(base, 'login', n, 'password123'); return new ChatClient({ url: `ws://127.0.0.1:${port}/ws`, token: t, username: n }).connect(); };
  local.s.token = token; local.s.username = 'alice';
  const src = readFileSync(resolve('client/app.js'), 'utf8').replace("'/shared/client.js'", `'${pathToFileURL(resolve('shared/client.js')).href}'`);
  const tmp = join(mkdtempSync(join(tmpdir(), 'ui-')), 'app.mjs'); writeFileSync(tmp, src);
  await import(pathToFileURL(tmp).href);
  assert.equal(doc.getElementById('app').hidden, false);

  const bob = await login('bob'); await until(() => bob.status === 'connected');
  const convs = doc.getElementById('convs'), chat = doc.getElementById('chat'), toast = doc.getElementById('toast');

  /* ---- alice is a regular member of bob's group ---- */
  bob.createGroup('crew', ['alice', 'carol']);
  await until(() => convs.children.length === 1); assert.match(convs.children[0].all(), /crew/);
  convs.children[0].onclick();
  assert.equal(chat.hidden, false);
  assert.match(doc.getElementById('chatSub').textContent, /3 members/);
  assert.ok(!/encrypt|AES/i.test(doc.getElementById('chatSub').textContent + doc.getElementById('banner').textContent), 'no encryption text at the start of a chat');

  await doc.getElementById('membersBtn').onclick();
  let body = doc.getElementById('dlgBody').innerHTML;
  assert.match(body, /Leave group/); assert.match(body, /Only group admins can add members/);
  assert.ok(!body.includes('id="chips"'), 'a regular member gets no add-member picker');
  assert.match(body, /bob · admin/);
  const leave = doc.getElementById('leaveBtn');
  leave.onclick(); assert.match(leave.textContent, /Tap again to leave/, 'first tap only arms the button');
  assert.equal(convs.children.length, 1, 'nothing happened yet');
  leave.onclick();                                                // second tap leaves
  await until(() => convs.children.length === 0);
  assert.equal(chat.hidden, true, 'the open chat closes'); assert.match(toast.textContent, /You left “crew”/);
  await until(() => bob.conversations()[0].members.length === 2);

  /* ---- alice is the admin of her own group ---- */
  const alice2 = await login('alice'); await until(() => alice2.status === 'connected');   // second device of alice creates the group, so alice is admin
  alice2.createGroup('ops', ['bob']);
  await until(() => convs.children.length === 1); convs.children[0].onclick();
  await doc.getElementById('membersBtn').onclick();
  body = doc.getElementById('dlgBody').innerHTML;
  assert.match(body, /Only admins can add members/); assert.match(body, /data-u="carol"/);
  assert.ok(!body.includes('data-u="bob"') && !body.includes('data-u="alice"'), 'people already in the group are not offered');
  assert.match(body, /alice · admin · you/);
  doc.getElementById('chips').onclick({ target: { dataset: { u: 'carol' }, classList: { toggle() {} } } });
  await doc.getElementById('dlgForm').onsubmit({ submitter: { value: 'ok' }, preventDefault() {} });
  const ops = app.db.prepare("SELECT id FROM conversations WHERE title='ops'").get().id;
  await until(() => app.svc.membership(ops, app.svc.userByName('carol').id));

  doc.getElementById('logout').listeners.click[0]();
  assert.ok(reloaded); bob.close(); alice2.close(); app.close(); globalThis.fetch = realFetch;
});

test('monitor is its own page, linked from the chat site (no in-app monitor tab)', async () => {
  const html = readFileSync(resolve('client/index.html'), 'utf8'), appJs = readFileSync(resolve('client/app.js'), 'utf8');
  assert.match(html, /<a [^>]*href="\/monitor"[^>]*target="_blank"[^>]*>Monitor/, 'the tab bar links to /monitor');
  assert.ok(!html.includes('id="tab-monitor"') && !html.includes('data-tab="monitor"'), 'no in-app monitor tab any more');
  assert.ok(!/renderMonitor|\/metrics/.test(appJs), 'monitor code lives in monitor.js, not app.js');
  const app = createApp(); await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const page = await fetch(base + '/monitor'); assert.equal(page.status, 200); assert.match(page.headers.get('content-type'), /text\/html/);
  const body = await page.text(); assert.match(body, /Server monitor/); assert.match(body, /href="\/"[^>]*>← Back to chat/); assert.match(body, /src="\/client\/monitor\.js"/);
  for (const path of ['/client/monitor.js', '/client/logo.jpg', '/client/styles.css']) assert.equal((await fetch(base + path)).status, 200, path);
  app.close();
});

test('monitor.js: shows live numbers from /metrics (connections, rates, counters, events)', async () => {
  const app = createApp({ heartbeat: { pingMs: 200, deadMs: 5000 } }); await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port, base = `http://127.0.0.1:${port}`, realFetch = globalThis.fetch, realSetInterval = globalThis.setInterval;
  const els = new Map(), timers = [];
  const doc = { getElementById: (id) => els.get(id) ?? els.set(id, new El(id)).get(id), createElement: () => new El('x') };
  Object.assign(globalThis, { document: doc, fetch: (u, o) => realFetch(u.startsWith('/') ? base + u : u, o) });
  const { token } = await authRequest(base, 'register', 'alice', 'password123');
  const c = new ChatClient({ url: `ws://127.0.0.1:${port}/ws`, token, username: 'alice' }).connect(); await until(() => c.status === 'connected');
  const tmp = join(mkdtempSync(join(tmpdir(), 'mon-')), 'monitor.mjs'); writeFileSync(tmp, readFileSync(resolve('client/monitor.js'), 'utf8'));
  globalThis.setInterval = (fn) => { timers.push(fn); return 0; };      // capture ONLY the monitor's refresh timer
  await import(pathToFileURL(tmp).href);
  globalThis.setInterval = realSetInterval;
  await until(() => String(doc.getElementById('active').textContent) === '1');
  assert.equal(String(doc.getElementById('online').textContent), '1'); assert.match(doc.getElementById('liveTxt').textContent, /^live/);
  assert.equal(doc.getElementById('dot').className, 'dot');
  assert.ok(doc.getElementById('counters').children.length >= 10, 'counters rendered'); assert.match(doc.getElementById('events').textContent, /connect|auth/);
  assert.ok(doc.getElementById('s1').innerHTML.includes('polyline'), 'sparkline drawn');
  c.close(); await until(() => app.metrics.active === 0);                      // a closed phone: the next refresh shows 0
  await timers[0](); await until(() => String(doc.getElementById('active').textContent) === '0');
  app.close(); Object.assign(globalThis, { fetch: realFetch, setInterval: realSetInterval });
});
