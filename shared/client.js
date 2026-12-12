/**
 * ChatClient: connection, reconnection, retry, deduplication, cursor sync and E2EE in one
 * UI-independent class. Encryption is optional per conversation: without a passphrase messages travel as plain text. Used by the browser UI, the headless benchmark client and the tests.
 *
 * Reliability rules implemented here (see docs/DESIGN.md):
 *  - the message id is generated once; every retry re-sends the SAME frame (same id, iv, ciphertext)
 *  - pending messages are re-sent after every reconnect and when an ack is late
 *  - history is requested from the last CONTIGUOUS sequence number held per conversation
 *  - every incoming message is deduplicated by id
 */
import { encode, decode } from './protocols.js';
import { deriveKey, encrypt, decrypt, cryptoAvailable } from './e2ee.js';

/** RFC 4122 v4 id. crypto.randomUUID only exists on https/localhost, so fall back to getRandomValues (available everywhere). */
const uuid = () => {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  const b = c?.getRandomValues ? c.getRandomValues(new Uint8Array(16)) : Uint8Array.from({ length: 16 }, () => (Math.random() * 256) | 0);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

export class ChatClient {
  /**
   * @param {{url:string, token:string, proto?:'json'|'bin', username?:string, allowPlain?:boolean, heartbeat?:{pingMs?:number, idleMs?:number}, WebSocketImpl?:any}} o
   */
  constructor(o) {
    this.url = o.url; this.token = o.token; this.proto = o.proto ?? 'json'; this.allowPlain = o.allowPlain ?? true;           // encryption is optional; pass false to REQUIRE a key (benchmarks/tests)
    this.hb = { pingMs: 2500, idleMs: 7000, ...o.heartbeat };   // liveness: ping every pingMs, drop a connection silent for idleMs
    this.lastRx = 0; this.lastPingAt = 0; this.openedAt = 0;
    this.WS = o.WebSocketImpl ?? globalThis.WebSocket;
    this.username = o.username ?? null;
    this.status = 'disconnected';            // connecting | connected | reconnecting | disconnected
    this.convs = new Map();                  // id -> conversation info
    this.keys = new Map();                   // conv -> CryptoKey
    this.log = new Map();                    // conv -> Map(id -> entry)
    this.recv = new Map();                   // conv -> { contig, above:Set }
    this.pending = new Map();                // id -> { frame, entry, sentAt }
    this.syncing = new Set();
    this.rq = new Map(); this.rtimer = null;  // receipts waiting to be sent (debounced)
    this.inflight = new Set();               // messages currently being decrypted (duplicate guard)
    this.handlers = {};
    this.stats = { bytesOut: 0, bytesIn: 0, framesOut: 0, framesIn: 0 };
    this.ws = null; this.attempt = 0; this.stopped = true; this.ready = false;
  }

  on(ev, fn) { (this.handlers[ev] ??= []).push(fn); return this; }
  #emit(ev, ...a) { for (const f of this.handlers[ev] ?? []) { try { f(...a); } catch (e) { console.error(e); } } }
  #setStatus(s) { if (this.status !== s) { this.status = s; this.#emit('status', s); } }

  /* ---- connection ---- */
  connect() {
    this.stopped = false; this.#open();
    this.retryTimer ??= setInterval(() => this.#retryPending(), 3000); this.retryTimer.unref?.();
    this.hbTimer ??= setInterval(() => this.#heartbeat(), Math.min(1000, this.hb.pingMs)); this.hbTimer.unref?.();
    return this;
  }
  close() { this.stopped = true; clearInterval(this.retryTimer); clearInterval(this.hbTimer); this.retryTimer = this.hbTimer = null; clearTimeout(this.reconnTimer); this.ws?.close(); this.#setStatus('disconnected'); }

  /* ---- liveness: a phone that loses Wi-Fi / enters airplane mode gets NO close event, so the socket looks open forever.
         We therefore ping the server and treat silence as a dead connection. ---- */
  #heartbeat() {
    const ws = this.ws, now = Date.now(); if (this.stopped || !ws) return;
    if (ws.readyState === 0) { if (now - this.openedAt > this.hb.idleMs) this.#dead(); return; }   // handshake hanging (no network)
    if (ws.readyState !== 1) return;
    if (now - this.lastRx > this.hb.idleMs) return this.#dead();
    if (now - this.lastPingAt >= this.hb.pingMs) { this.lastPingAt = now; this.#send({ t: 'ping', ts: now }); }
  }
  /** Abandon the current socket (ignoring anything it does later) and reconnect quickly; pending messages are re-sent after re-auth. */
  #dead() {
    const ws = this.ws; if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = null; ws.onerror = () => {};
    try { ws.close(); } catch { /* already gone */ }
    this.ws = null; this.ready = false; this.syncing.clear();
    this.attempt = Math.min(this.attempt, 1);
    this.#scheduleReconnect();
  }
  /** Call when the network may have changed (browser 'online' event, tab visible again): verify the connection NOW instead of waiting for the next heartbeat. */
  probe() {
    if (this.stopped) return;
    const ws = this.ws;
    if (!ws || ws.readyState > 1) { clearTimeout(this.reconnTimer); this.attempt = 0; return this.#open(); }
    if (ws.readyState === 0) return this.#dead();
    const t0 = Date.now(); this.lastPingAt = t0; this.#send({ t: 'ping', ts: t0 });
    const timer = setTimeout(() => { if (!this.stopped && this.ws === ws && this.lastRx < t0) this.#dead(); }, Math.min(2500, this.hb.idleMs)); timer.unref?.();
  }

  #open() {
    this.#setStatus(this.attempt === 0 ? 'connecting' : 'reconnecting');
    let ws;
    try { ws = new this.WS(this.url); } catch { return this.#scheduleReconnect(); }
    ws.binaryType = 'arraybuffer';
    this.ws = ws; this.ready = false; this.openedAt = this.lastRx = Date.now();
    ws.onopen = () => { this.lastRx = Date.now(); this.#send({ t: 'auth', token: this.token }); };
    ws.onmessage = (ev) => this.#onFrame(ev.data);
    ws.onclose = () => { if (this.ws === ws) { this.ready = false; this.syncing.clear(); this.#scheduleReconnect(); } };
    ws.onerror = () => {};
  }
  #scheduleReconnect() {
    if (this.stopped) return;
    this.#setStatus('reconnecting');
    clearTimeout(this.reconnTimer);
    const delay = Math.min(10000, 500 * 2 ** this.attempt++) * (0.5 + Math.random() / 2);
    this.reconnTimer = setTimeout(() => this.#open(), delay);
  }

  #send(msg) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    const wire = encode(this.proto, msg);
    this.ws.send(wire);
    this.stats.framesOut++; this.stats.bytesOut += typeof wire === 'string' ? new TextEncoder().encode(wire).length : wire.length;
    return true;
  }
  setProtocol(p) { this.proto = p; }

  /* ---- incoming ---- */
  #onFrame(data) {
    this.lastRx = Date.now();
    this.stats.framesIn++; this.stats.bytesIn += typeof data === 'string' ? data.length : data.byteLength;
    let m;
    try { m = decode(typeof data === 'string' ? data : new Uint8Array(data)).msg; } catch (e) { return this.#emit('error', { code: e.code ?? 'protocol', msg: e.message }); }
    switch (m.t) {
      case 'auth.ok':
        this.username = m.username; this.attempt = 0; this.ready = true; this.#setStatus('connected');
        this.#retryPending(true);
        this.#flushReceipts();
        break;
      case 'conversation.list': for (const c of m.list) this.#upsertConv(c); this.#syncAll(); break;
      case 'conversation.info': this.#upsertConv(m.c); if (!m.c.removed) this.#sync(m.c.id); break;
      case 'message.new': this.#onMessage(m); break;
      case 'history.done':
        this.syncing.delete(m.conv);
        if (m.count >= 500) this.#sync(m.conv);          // more pages
        else this.#emit('synced', m.conv);
        this.#queueReceipt(m.conv, { delivered: this.recv.get(m.conv)?.contig ?? 0 });
        break;
      case 'message.ack': this.#onAck(m); break;
      case 'receipt.info': this.#onReceipt(m); break;
      case 'error': this.#onError(m); break;
      case 'pong': this.#emit('pong', m.ts); break;
    }
  }

  #upsertConv(c) {
    if (c.removed) {                                   // left the group, or an admin removed us: forget its local data too
      this.convs.delete(c.id); this.log.delete(c.id); this.recv.delete(c.id); this.keys.delete(c.id); this.syncing.delete(c.id); this.rq.delete(c.id);
      this.#emit('removed', c.id); this.#emit('conversations', this.conversations()); return;
    }
    this.convs.set(c.id, c);
    if (!this.recv.has(c.id)) this.recv.set(c.id, { contig: 0, above: new Set() });
    const r = this.recv.get(c.id); if (r.contig < c.firstSeq - 1) { r.contig = c.firstSeq - 1; this.#advance(r); }
    if (!this.log.has(c.id)) this.log.set(c.id, new Map());
    this.#emit('conversations', this.conversations());
  }
  conversations() { return [...this.convs.values()]; }

  #advance(r) { while (r.above.has(r.contig + 1)) { r.above.delete(r.contig + 1); r.contig++; } }
  #syncAll() { for (const id of this.convs.keys()) this.#sync(id); }
  #sync(conv) {
    if (!this.ready || this.syncing.has(conv)) return;
    this.syncing.add(conv);
    this.#send({ t: 'history.sync', conv, after: this.recv.get(conv)?.contig ?? 0 });
  }

  async #onMessage(m) {
    const log = this.log.get(m.conv) ?? this.log.set(m.conv, new Map()).get(m.conv);
    const r = this.recv.get(m.conv) ?? this.recv.set(m.conv, { contig: 0, above: new Set() }).get(m.conv);
    if (m.seq > r.contig) { r.above.add(m.seq); this.#advance(r); }
    const key = `${m.conv}|${m.id}`, existing = log.get(m.id);
    if ((existing && existing.state !== 'pending') || this.inflight.has(key)) return;   // duplicate: already shown / being decrypted
    this.inflight.add(key);
    const entry = existing ?? { id: m.id, conv: m.conv };
    const fresh = { sender: m.sender, seq: m.seq, ts: m.ts, iv: m.iv, ct: m.ct, state: 'sent', mine: m.sender === this.username };
    try {
      const probe = { ...entry, ...fresh };
      await this.#decryptEntry(probe);                  // decrypt BEFORE the entry becomes visible
      Object.assign(entry, probe); log.set(m.id, entry);
    } finally { this.inflight.delete(key); }
    this.#queueReceipt(m.conv, { delivered: r.contig });              // tell the server this device has it (-> sender sees double tick)
    this.#emit('update', m.conv, entry);
  }

  async #decryptEntry(e) {
    if (e.iv === '') { e.text = new TextDecoder().decode(Uint8Array.from(atob(e.ct), (c) => c.charCodeAt(0))); e.encrypted = false; e.error = null; return; }
    e.encrypted = true;
    const key = this.keys.get(e.conv);
    if (!key) { e.text = null; e.error = 'no_key'; return; }
    try { e.text = await decrypt(key, e, { conv: e.conv, id: e.id, sender: e.sender }); e.error = null; }
    catch { e.text = null; e.error = 'decrypt_failed'; }
  }

  /** Set/replace a conversation passphrase and re-decrypt everything already received. */
  async setPassphrase(conv, passphrase) {
    this.keys.set(conv, await deriveKey(passphrase, conv));
    for (const e of this.log.get(conv)?.values() ?? []) if (e.ct && e.state !== 'pending') await this.#decryptEntry(e);
    this.#emit('update', conv);
  }
  /** Turn encryption off for this conversation on this device: new messages go out as plain text; encrypted ones become locked again. */
  async clearPassphrase(conv) {
    this.keys.delete(conv);
    for (const e of this.log.get(conv)?.values() ?? []) if (e.ct && e.state !== 'pending') await this.#decryptEntry(e);
    this.#emit('update', conv);
  }
  hasKey(conv) { return this.keys.has(conv); }
  cryptoAvailable() { return cryptoAvailable(); }
  /** True when every message of the conversation can be shown (none is waiting for a key). */
  canRead(conv) { for (const e of this.log.get(conv)?.values() ?? []) if (e.error === 'no_key') return false; return true; }

  /* ---- receipts: delivered / read, unread counts, tick marks ---- */
  #onReceipt(m) {
    const c = this.convs.get(m.conv); if (!c) return;
    c.receipts ??= {};
    const cur = (c.receipts[m.user] ??= { d: 0, r: 0, f: 1 });
    cur.d = Math.max(cur.d, m.delivered); cur.r = Math.max(cur.r, m.read);
    this.#emit('receipts', m.conv); this.#emit('update', m.conv);
  }
  #queueReceipt(conv, { delivered = 0, read = 0 }) {
    const q = this.rq.get(conv) ?? { delivered: 0, read: 0 };
    q.delivered = Math.max(q.delivered, delivered); q.read = Math.max(q.read, read); this.rq.set(conv, q);
    if (!this.rtimer) { this.rtimer = setTimeout(() => { this.rtimer = null; this.#flushReceipts(); }, 200); this.rtimer.unref?.(); }
  }
  #flushReceipts() {
    if (!this.ready) return;                                          // kept in the queue; flushed again after (re)authentication
    for (const [conv, q] of this.rq) {
      const me = this.convs.get(conv)?.receipts?.[this.username] ?? { d: 0, r: 0 };
      if (q.delivered > me.d || q.read > me.r) this.#send({ t: 'receipt', conv, delivered: q.delivered, read: q.read });
      this.rq.delete(conv);
    }
  }
  /** Call when the person is actually looking at this conversation (and can read it). */
  markRead(conv) { const c = this.recv.get(conv)?.contig; if (c) this.#queueReceipt(conv, { delivered: c, read: c }); }
  /** Messages from others that this account has not read yet - persisted on the server, so it survives reloads and other devices. */
  unread(conv) {
    const readSeq = this.convs.get(conv)?.receipts?.[this.username]?.r ?? 0; let n = 0;
    for (const e of this.log.get(conv)?.values() ?? []) if (!e.mine && e.seq > readSeq && e.state !== 'pending') n++;
    return n;
  }
  /** 'pending' | 'failed' | 'sent' (one tick) | 'delivered' (two ticks) | 'read' (two blue ticks). Groups: all other members must have reached it. */
  ticks(e) {
    if (e.state === 'pending' || e.state === 'failed') return e.state;
    const c = this.convs.get(e.conv); if (!c || !e.seq) return 'sent';
    let del = true, rd = true, any = false;
    for (const name of c.members) {
      if (name === this.username) continue;
      const r = c.receipts?.[name]; if (e.seq < (r?.f ?? 1)) continue;          // joined after this message: not expected to have it
      any = true; if (!r || r.d < e.seq) del = false; if (!r || r.r < e.seq) rd = false;
    }
    return !any ? 'sent' : rd ? 'read' : del ? 'delivered' : 'sent';
  }

  #onAck(m) {
    const p = this.pending.get(m.id); if (!p) return;
    this.pending.delete(m.id);
    Object.assign(p.entry, { state: 'sent', seq: m.seq });
    const r = this.recv.get(m.conv);
    if (r && m.seq > r.contig) { r.above.add(m.seq); this.#advance(r); }
    this.#emit('ack', m); this.#emit('update', m.conv, p.entry);
  }
  #onError(m) {
    const p = m.ref && this.pending.get(m.ref);
    if (p && m.code === 'rate_limited') { p.sentAt = Date.now() - 3000; return; }   // transient: keep pending, retry in ~1s with the SAME id
    if (p) { p.entry.state = 'failed'; p.entry.error = m.msg; this.pending.delete(m.ref); this.failed ??= new Map(); this.failed.set(m.ref, p); this.#emit('update', p.entry.conv, p.entry); }
    this.#emit('error', { code: m.code, msg: m.msg, ref: m.ref });
    if (m.code === 'auth_failed') { this.stopped = true; this.#emit('auth_failed'); }
  }

  /* ---- outgoing ---- */
  /** Encrypts if a key is set for this conversation, otherwise sends plain text (iv = ''). Resolves to the message id once queued (not yet acknowledged). */
  async send(conv, text) {
    const id = uuid();
    let iv, ct;
    if (this.keys.has(conv)) ({ iv, ct } = await encrypt(this.keys.get(conv), text, { conv, id, sender: this.username }));
    else if (this.allowPlain) { iv = ''; ct = btoa(String.fromCharCode(...new TextEncoder().encode(text))); }
    else throw new Error('no encryption key for this conversation: set its passphrase first');
    const frame = { t: 'message.send', id, conv, iv, ct };
    const entry = { id, conv, sender: this.username, mine: true, text, ts: Date.now(), seq: null, state: 'pending', encrypted: iv !== '', iv, ct };
    (this.log.get(conv) ?? this.log.set(conv, new Map()).get(conv)).set(id, entry);
    this.pending.set(id, { frame, entry, sentAt: 0 });
    this.#flush(id);
    this.#emit('update', conv, entry);
    return id;
  }
  #flush(id) { const p = this.pending.get(id); if (p && this.ready && this.#send(p.frame)) p.sentAt = Date.now(); }
  #retryPending(all = false) { for (const [id, p] of this.pending) if (all || Date.now() - p.sentAt > 4000) this.#flush(id); }
  retry(id) { const p = this.failed?.get(id); if (!p) return; this.failed.delete(id); p.entry.state = 'pending'; p.entry.error = null; this.pending.set(id, p); this.#flush(id); this.#emit('update', p.entry.conv, p.entry); }

  openDm(username) { this.#send({ t: 'conversation.open', with: username }); }
  createGroup(title, members) { this.#send({ t: 'group.create', title, members }); }
  addMember(conv, user) { this.#send({ t: 'group.add', conv, user }); }
  removeMember(conv, user) { this.#send({ t: 'group.remove', conv, user }); }
  /** Leave a group (any member may; the server hands admin rights on if the last admin leaves). */
  leaveGroup(conv) { this.#send({ t: 'group.remove', conv, user: this.username }); }
  ping() { this.#send({ t: 'ping', ts: Date.now() }); }

  /** Messages of a conversation in display order (confirmed by seq, then pending by local time). */
  messages(conv) {
    return [...(this.log.get(conv)?.values() ?? [])].sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity) || a.ts - b.ts);
  }
}

/* ---- tiny REST helper shared by UI, tests and benchmarks ---- */
export async function authRequest(base, kind, username, password) {
  const r = await fetch(`${base}/api/${kind}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
  const j = await r.json();
  if (!r.ok) throw Object.assign(new Error(j.error ?? 'request failed'), { status: r.status });
  return j;
}
