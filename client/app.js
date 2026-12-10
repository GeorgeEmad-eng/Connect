import { ChatClient, authRequest } from '/shared/client.js';

const $ = (id) => document.getElementById(id);
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} }, del: (k) => { try { localStorage.removeItem(k); } catch {} } };
const pass = { get: (c) => { try { return sessionStorage.getItem('pw:' + c); } catch { return null; } }, set: (c, v) => { try { sessionStorage.setItem('pw:' + c, v); } catch {} }, del: (c) => { try { sessionStorage.removeItem('pw:' + c); } catch {} } };

let client = null, current = null, unread = new Map(), monitorTimer = null;
const wsUrl = () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const looking = () => document.visibilityState === 'visible' && document.hasFocus();
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/* ---------- auth ---------- */
async function doAuth(kind) {
  $('authErr').textContent = '';
  try {
    const { token, username } = await authRequest('', kind, $('u').value.trim(), $('p').value);
    store.set('token', token); store.set('username', username); start(token, username);
  } catch (e) { $('authErr').textContent = e.message; }
}
$('authForm').addEventListener('submit', (e) => { e.preventDefault(); doAuth('login'); });
$('regBtn').addEventListener('click', () => doAuth('register'));
$('logout').addEventListener('click', () => { client?.close(); store.del('token'); location.reload(); });

function start(token, username) {
  $('auth').hidden = true; $('app').hidden = false; $('me').textContent = username;
  client = new ChatClient({ url: wsUrl(), token, username, proto: store.get('proto') ?? 'json' });
  $('proto').value = client.proto; $('labProto').value = client.proto;
  client.on('status', (s) => { const el = $('status'); el.dataset.s = s; el.textContent = s === 'connected' ? 'online' : s; });
  client.on('conversations', renderConvs);
  client.on('update', (conv) => { if (conv === current) renderMsgs(); else renderConvs(); });
  client.on('synced', (conv) => { if (conv === current) renderMsgs(); });
  client.on('auth_failed', () => { store.del('token'); location.reload(); });
  client.on('error', (e) => { if (e.code !== 'auth_failed') showBanner(`${e.code}: ${e.msg}`); });
  client.on('message-in', () => {});
  client.connect();
  // restore passphrases (encryption is optional: only conversations where one was set) once conversations are known
  client.on('conversations', async (list) => { for (const c of list) { const p = pass.get(c.id); if (p && !client.hasKey(c.id) && client.cryptoAvailable()) await client.setPassphrase(c.id, p); } });
}

/* ---------- conversation list & chat ---------- */
const convTitle = (c) => (c.type === 'group' ? c.title : c.members.find((m) => m !== client.username) ?? 'Chat');
function renderConvs() {
  const ul = $('convs'); ul.innerHTML = '';
  for (const c of client.conversations()) {
    const unreadN = c.id === current && looking() ? 0 : client.unread(c.id);
    const li = document.createElement('li'); li.className = c.id === current ? 'on' : '';
    const last = client.messages(c.id).at(-1);
    li.innerHTML = `<div><div class="t">${esc(convTitle(c))}</div><div class="muted small-t">${c.type === 'group' ? c.members.length + ' members' : 'private'}${last?.text ? ' · ' + esc(last.text.slice(0, 28)) : last ? ' · 🔒' : ''}</div></div>${unreadN ? `<span class="badge">${unreadN}</span>` : ''}`;
    li.onclick = () => openConv(c.id); ul.append(li);
  }
}
function openConv(id) {
  current = id; $('app').classList.add('in-chat'); $('chat').hidden = false; $('empty').hidden = true;
  const c = client.convs.get(id);
  $('chatTitle').textContent = convTitle(c);
  $('membersBtn').hidden = c.type !== 'group';
  if (!client.hasKey(id) && pass.get(id) && client.cryptoAvailable()) client.setPassphrase(id, pass.get(id));
  renderConvs(); renderMsgs();                  // no key prompt: a chat works in plain text until someone turns encryption on
}
$('back').onclick = () => { current = null; $('app').classList.remove('in-chat'); $('chat').hidden = true; $('empty').hidden = false; renderConvs(); };

function showBanner(t) { const b = $('banner'); b.textContent = t; b.hidden = !t; if (t) setTimeout(() => { if (b.textContent === t) b.hidden = true; }, 6000); }

const LOCK_MSG = 'This chat has encrypted messages. Tap Key and enter the passphrase to read them.';
function renderMsgs() {
  if (!current || !client.convs.has(current)) return;
  const c = client.convs.get(current), list = $('msgs'), atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  const keyed = client.hasKey(current), locked = !client.canRead(current);   // locked: some messages are encrypted and this device has no key yet
  $('chatSub').textContent = keyed ? '🔒 End-to-end encrypted · AES-256-GCM' : locked ? 'Some messages are encrypted · tap Key to unlock' : 'Not encrypted · tap Key to turn encryption on';
  $('keyBtn').textContent = keyed ? '🔒 Key' : 'Key';
  if (looking() && !locked) client.markRead(current);               // read receipt: only when the tab is in view and every message is readable
  const bn = $('banner'); if (locked) { bn.textContent = LOCK_MSG; bn.hidden = false; } else if (bn.textContent === LOCK_MSG) bn.hidden = true;
  $('composer').querySelector('button').disabled = false;           // sending never requires a key
  list.innerHTML = '';
  for (const m of client.messages(current)) {
    const li = document.createElement('li'); li.className = `msg${m.mine ? ' mine' : ''}${m.state === 'failed' ? ' failed' : ''}`;
    const body = m.text != null ? esc(m.text) : `<span class="locked">${m.error === 'decrypt_failed' ? 'Could not decrypt (wrong key or tampered)' : '🔒 Encrypted: tap Key to read'}</span>`;
    const tk = m.mine ? client.ticks(m) : '';
    const state = tk === 'pending' ? '<span class="tick pending" title="Sending">🕓</span>'
      : tk === 'failed' ? `failed <button class="retry" data-id="${m.id}">retry</button>`
      : tk === 'sent' ? '<span class="tick" role="img" aria-label="Sent" title="Sent">✓</span>'
      : tk === 'delivered' ? '<span class="tick" role="img" aria-label="Delivered" title="Delivered">✓✓</span>'
      : tk === 'read' ? '<span class="tick read" role="img" aria-label="Read" title="Read">✓✓</span>' : '';
    li.innerHTML = `${!m.mine && c.type === 'group' ? `<div class="who">${esc(m.sender)}</div>` : ''}${body}<div class="meta"><span>${m.encrypted ? '🔒 ' : keyed ? '⚠ not encrypted · ' : ''}${fmtTime(m.ts)}</span><span>${state}</span></div>`;
    list.append(li);
  }
  list.querySelectorAll('.retry').forEach((b) => (b.onclick = () => client.retry(b.dataset.id)));
  if (atBottom) list.scrollTop = list.scrollHeight;
}
$('composer').addEventListener('submit', async (e) => {
  e.preventDefault(); const t = $('text').value.trim(); if (!t || !current) return;
  $('text').value = '';
  try { await client.send(current, t); } catch (err) { showBanner(err.message); }
  $('msgs').scrollTop = $('msgs').scrollHeight;
});
$('proto').onchange = (e) => { client.setProtocol(e.target.value); store.set('proto', e.target.value); $('labProto').value = e.target.value; };

document.addEventListener('visibilitychange', () => { if (!client) return; if (document.visibilityState === 'visible') client.probe(); renderConvs(); renderMsgs(); });
window.addEventListener('focus', () => { if (!client) return; renderConvs(); renderMsgs(); });
// Network came back (airplane mode off / Wi-Fi rejoined): check the connection immediately and reconnect + sync without any manual refresh.
window.addEventListener('online', () => client?.probe());

/* ---------- dialogs ---------- */
function dialog(title, bodyHtml, onOk, okLabel = 'OK') {
  $('dlgTitle').textContent = title; $('dlgBody').innerHTML = bodyHtml; $('dlgErr').textContent = ''; $('dlgOk').textContent = okLabel;
  const d = $('dlg'); d.returnValue = ''; d.showModal();
  $('dlgForm').onsubmit = async (e) => { if (e.submitter?.value !== 'ok') return; e.preventDefault(); try { await onOk(); d.close(); } catch (err) { $('dlgErr').textContent = err.message; } };
  d.querySelector('input')?.focus();
}
async function userChips(multi) {
  const r = await fetch('/api/users', { headers: { authorization: 'Bearer ' + store.get('token') } });
  const users = (await r.json()).users.filter((u) => u !== client.username), picked = new Set();
  return { html: `<div class="chips" id="chips">${users.map((u) => `<span class="chip" data-u="${esc(u)}">${esc(u)}</span>`).join('') || '<span class="muted">No other users yet.</span>'}</div>`, picked, bind() { $('chips').onclick = (e) => { const u = e.target.dataset.u; if (!u) return; if (!multi) picked.clear(), $('chips').querySelectorAll('.chip').forEach((c) => c.classList.remove('on')); picked.has(u) ? picked.delete(u) : picked.add(u); e.target.classList.toggle('on', picked.has(u)); }; } };
}
$('newDm').onclick = async () => { const u = await userChips(false); dialog('New private chat', u.html, () => { if (!u.picked.size) throw new Error('Pick a user'); client.openDm([...u.picked][0]); }, 'Open'); u.bind(); };
$('newGroup').onclick = async () => { const u = await userChips(true); dialog('New group', `<input id="gt" placeholder="Group name" maxlength="80">${u.html}`, () => { const t = $('gt').value.trim(); if (!t) throw new Error('Name the group'); client.createGroup(t, [...u.picked]); }, 'Create'); u.bind(); };
function askKey(id) {
  if (!client.cryptoAvailable()) { dialog('Encryption unavailable', '<p class="muted">This page was opened over plain http://, where the browser disables encryption. Chatting without encryption works normally. To turn encryption on, open the https:// address printed by the server.</p>', () => {}, 'OK'); return; }
  const on = client.hasKey(id);
  dialog(on ? 'Encryption is on' : 'Turn on encryption (optional)', '<p class="muted">Encryption is optional: without it this chat is readable by the server. To encrypt, agree on a passphrase with the other members out of band. It is turned into the AES key in this browser and never sent to the server. Anyone who knows it can read the conversation.</p><input id="pw" type="password" autocomplete="off" placeholder="Passphrase">' + (on ? '<p><button type="button" id="keyOff" class="ghost small">Turn encryption off on this device</button></p>' : ''),
    async () => { const v = $('pw').value; if (v.length < 6) throw new Error('At least 6 characters'); await client.setPassphrase(id, v); pass.set(id, v); renderMsgs(); }, on ? 'Change passphrase' : 'Turn on');
  if ($('keyOff')) $('keyOff').onclick = async () => { await client.clearPassphrase(id); pass.del(id); $('dlg').close(); renderMsgs(); };
}
$('keyBtn').onclick = () => current && askKey(current);
$('membersBtn').onclick = async () => {
  const c = client.convs.get(current), admin = c.admins.includes(client.username);
  const u = admin ? await userChips(false) : null;
  dialog(c.title, `<p>${c.members.map((m) => esc(m) + (c.admins.includes(m) ? ' (admin)' : '')).join(', ')}</p>${admin ? '<p class="muted">Add a member (they see history from the moment they join and need the passphrase). Removing someone does not change the passphrase: rotate it.</p>' + u.html : ''}`,
    () => { if (admin && u.picked.size) client.addMember(current, [...u.picked][0]); }, admin ? 'Add selected' : 'Close');
  u?.bind();
};

/* ---------- tabs, monitor, lab ---------- */
document.querySelectorAll('.tabs button').forEach((b) => (b.onclick = () => {
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
  for (const t of ['chats', 'monitor', 'lab']) $('tab-' + t).hidden = t !== b.dataset.tab;
  clearInterval(monitorTimer);
  if (b.dataset.tab === 'monitor') { const poll = async () => { try { const m = await (await fetch('/metrics')).json(); $('monitor').textContent = fmtMonitor(m); } catch { $('monitor').textContent = 'server unreachable'; } }; poll(); monitorTimer = setInterval(poll, 1000); }
}));
function fmtMonitor(m) {
  const c = m.counters, r = m.rates;
  return [`uptime              ${m.uptimeSec}s`, `active connections   ${m.activeConnections}`, `users online        ${m.online}`, '',
    `messages in         ${c.messagesIn}  (${r.messagesInPerSec}/s)`, `deliveries          ${c.messagesDelivered}  (${r.messagesDeliveredPerSec}/s)`, `duplicates dropped  ${c.duplicatesRejected}`,
    `bytes in            ${c.bytesIn}  (${r.bytesInPerSec} B/s)`, `bytes out           ${c.bytesOut}  (${r.bytesOutPerSec} B/s)`,
    `protocol errors     ${c.protocolErrors}`, `dead peers dropped  ${c.heartbeatDrops}`, `auth failures       ${c.authFailures}`, `connections total   ${c.connectionsTotal}`, '',
    `frames json / bin   ${m.byProtocol.json.framesIn} / ${m.byProtocol.bin.framesIn}`, `server memory       ${m.process.rssMB} MB`, '', 'recent events:',
    ...m.recentEvents.slice(-8).reverse().map((e) => `  ${new Date(e.t).toLocaleTimeString()} ${e.kind} ${e.detail}`)].join('\n');
}
$('runLab').onclick = async () => {
  const out = $('labOut'), prev = client.proto; client.setProtocol($('labProto').value); out.textContent = 'running…';
  const rtts = []; const N = 50;
  for (let i = 0; i < N; i++) { const t0 = performance.now(); const p = new Promise((res) => { const h = () => { res(performance.now() - t0); }; client.handlers.pong = [h]; }); client.ping(); const r = await Promise.race([p, new Promise((res) => setTimeout(() => res(null), 2000))]); if (r != null) rtts.push(r); await new Promise((r) => setTimeout(r, 40)); }
  client.setProtocol(prev); client.handlers.pong = [];
  const s = [...rtts].sort((a, b) => a - b), q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  out.textContent = s.length ? `protocol ${$('labProto').value}\nreplies ${s.length}/${N}\nmedian ${q(.5).toFixed(2)} ms\np95    ${q(.95).toFixed(2)} ms\nmin/max ${s[0].toFixed(2)} / ${s.at(-1).toFixed(2)} ms\n\n${navigator.userAgent}` : 'no replies';
};

/* ---------- boot ---------- */
const t = store.get('token'), n = store.get('username');
if (t && n) start(t, n); else $('auth').hidden = false;
