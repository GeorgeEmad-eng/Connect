/**
 * Server entry point: HTTP (static client, REST auth, /metrics), WebSocket chat endpoint,
 * and the TCP/UDP lab echo endpoints.
 *
 *   PORT=8080 HOST=0.0.0.0 DB_FILE=data/chat.db node server/index.js
 */
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, normalize, extname } from 'node:path';
import { lanIPv4 } from './net.js';
import { openDb } from './db.js';
import { Auth } from './auth.js';
import { Metrics } from './metrics.js';
import { MessagingService, ServiceError } from './service.js';
import { acceptUpgrade } from './ws.js';
import { startLab } from './lab.js';
import { decode, encode, ProtocolError } from '../shared/protocols.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.jpg': 'image/jpeg', '.png': 'image/png', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

export function createApp({ dbFile = ':memory:', tls = null, rateLimit = {}, heartbeat = {}, logMessages = process.env.LOG_MESSAGES === '1' } = {}) {
  // Liveness: ping every pingMs; a connection that sent NOTHING (not even a pong) for idleMs is dead and is dropped.
  // Defaults detect a phone that vanished (airplane mode, Wi-Fi off) within ~6-7 s.
  const hb = { pingMs: Number(process.env.HEARTBEAT_MS ?? 2000), idleMs: Number(process.env.IDLE_MS ?? 6000), ...heartbeat };
  const rl = { perSec: Number(process.env.RATE_LIMIT ?? 100), burst: 200, ...rateLimit };
  const db = openDb(dbFile), auth = new Auth(db), svc = new MessagingService(db), metrics = new Metrics();
  /** userId -> Set<Session> */
  const online = new Map();

  /* ---------- sending helpers ---------- */
  function push(session, msg) {
    let wire;
    try { wire = encode(session.proto, msg); } catch { return; }
    const n = session.ws.send(wire);
    metrics.inc('bytesOut', n);
    return n > 0;
  }
  function pushToUser(userId, msg, except) {
    let delivered = 0;
    for (const s of online.get(userId) ?? []) if (s !== except && push(s, msg)) delivered++;
    return delivered;
  }
  function pushInfo(conv, userIds) {
    for (const uid of userIds) pushToUser(uid, { t: 'conversation.info', c: svc.info(conv, uid) });
  }
  const err = (s, code, msg, ref = '') => push(s, { t: 'error', code, msg, ref });

  /* ---------- per-message handlers (post-authentication) ---------- */
  const handlers = {
    'message.send'(s, m) {
      const r = svc.send(s.user.id, m);
      metrics.inc('messagesIn');
      if (r.dup) { metrics.inc('duplicatesRejected'); }
      push(s, { t: 'message.ack', id: m.id, conv: m.conv, seq: r.seq, dup: r.dup ? 1 : 0 });
      if (r.dup) return;
      if (logMessages) console.log(`[relay] ${new Date().toISOString()} conv=${m.conv.slice(0, 8)} id=${m.id.slice(0, 8)} from=${s.user.username} ` +
        (m.iv ? `ENCRYPTED (server cannot read) iv=${m.iv} ct=${m.ct.slice(0, 48)}${m.ct.length > 48 ? '...' : ''}` : `PLAINTEXT ${JSON.stringify(Buffer.from(m.ct, 'base64').toString('utf8'))}`));   // shows what the server really sees
      const out = { t: 'message.new', id: m.id, conv: m.conv, sender: s.user.username, seq: r.seq, ts: r.ts, iv: m.iv, ct: m.ct };
      for (const uid of r.memberIds) metrics.inc('messagesDelivered', pushToUser(uid, out, s));
    },
    'history.sync'(s, m) {
      const rows = svc.history(s.user.id, m.conv, m.after, 500);
      for (const r of rows) push(s, { t: 'message.new', ...r });
      push(s, { t: 'history.done', conv: m.conv, last: rows.length ? rows.at(-1).seq : m.after, count: rows.length });
    },
    'conversation.open'(s, m) {
      const { id } = svc.openDm(s.user.id, m.with);
      const other = svc.userByName(m.with);
      pushInfo(id, [s.user.id, other.id]);
    },
    'group.create'(s, m) {
      const id = svc.createGroup(s.user.id, m.title, m.members);
      pushInfo(id, svc.memberIds(id));
    },
    'group.add'(s, m) { svc.addMember(s.user.id, m.conv, m.user); pushInfo(m.conv, svc.memberIds(m.conv)); },
    'group.remove'(s, m) {
      const removed = svc.removeMember(s.user.id, m.conv, m.user);
      pushInfo(m.conv, svc.memberIds(m.conv));
      pushToUser(removed, { t: 'conversation.info', c: { id: m.conv, removed: true, type: 'group', title: '', members: [], admins: [], lastSeq: 0, firstSeq: 1 } });
    },
    'receipt'(s, m) {
      const r = svc.receipt(s.user.id, m.conv, m.delivered, m.read);
      if (!r.changed) return;
      const out = { t: 'receipt.info', conv: m.conv, user: s.user.username, delivered: r.delivered, read: r.read };
      for (const uid of svc.memberIds(m.conv)) pushToUser(uid, out);      // every member's devices, including the reader's other devices
    },
    'ping'(s, m) { push(s, { t: 'pong', ts: m.ts }); },
  };

  /* ---------- connection lifecycle ---------- */
  function onConnection(ws) {
    const s = { ws, proto: 'json', user: null, errors: 0, tokens: rl.burst, refill: Date.now() };
    metrics.active++; metrics.inc('connectionsTotal'); metrics.event('connect');
    const authTimer = setTimeout(() => { if (!s.user) ws.close(1008, 'auth timeout'); }, 10000);
    let lastPing = 0;
    const hbTimer = setInterval(() => {
      const now = Date.now();
      if (now - ws.lastRx > hb.idleMs) {                                   // silent peer: a half-open TCP connection would otherwise stay "active" for minutes
        metrics.inc('heartbeatDrops'); metrics.event('dead_connection', `${s.user?.username ?? 'unauthenticated'} silent for ${Math.round((now - ws.lastRx) / 1000)}s`);
        return ws.terminate();
      }
      if (now - lastPing >= hb.pingMs) { lastPing = now; ws.ping(); }
    }, Math.min(1000, hb.pingMs));

    ws.on('message', (data, isBinary) => {
      const bytes = isBinary ? data.length : Buffer.byteLength(data);
      let frame;
      try { frame = decode(data); }
      catch (e) {
        s.proto = isBinary ? 'bin' : 'json';
        metrics.inc('protocolErrors'); metrics.inc('bytesIn', bytes);
        metrics.event('protocol_error', `${e.code ?? 'error'}: ${e.message}`);
        err(s, e.code ?? 'protocol_error', e.message);
        if (++s.errors > 20) ws.close(1008, 'too many protocol errors');
        return;
      }
      s.proto = frame.proto; metrics.frameIn(frame.proto, bytes);
      const m = frame.msg;
      // token bucket per connection (default burst 200, 100 frames/s sustained); the error names the
      // message so the client keeps it pending and retries instead of losing track of it
      const t = Date.now(); s.tokens = Math.min(rl.burst, s.tokens + (t - s.refill) * rl.perSec / 1000); s.refill = t;
      if (rl.perSec > 0 && --s.tokens < 0) { metrics.inc('rateLimited'); err(s, 'rate_limited', 'too many messages, retry shortly', m.id ?? m.conv ?? ''); return; }
      try {
        if (!s.user) {
          if (m.t === 'ping') return handlers.ping(s, m);
          if (m.t !== 'auth') return err(s, 'unauthenticated', 'authenticate first');
          const u = auth.verify(m.token);
          if (!u) { metrics.inc('authFailures'); metrics.event('auth_failed'); err(s, 'auth_failed', 'invalid or expired token'); return ws.close(1008, 'auth failed'); }
          clearTimeout(authTimer);
          s.user = u;
          if (!online.has(u.id)) online.set(u.id, new Set());
          online.get(u.id).add(s);
          metrics.event('auth', u.username);
          push(s, { t: 'auth.ok', userId: u.id, username: u.username });
          push(s, { t: 'conversation.list', list: svc.listConversations(u.id) });
          return;
        }
        const h = handlers[m.t];
        if (!h) return err(s, 'bad_request', `${m.t} is not a client operation`);
        h(s, m);
      } catch (e) {
        if (e instanceof ServiceError || e instanceof ProtocolError) err(s, e.code, e.message, m.id ?? m.conv ?? '');
        else { metrics.event('internal_error', String(e.message)); console.error(e); err(s, 'internal', 'internal error'); }
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimer); clearInterval(hbTimer);
      metrics.active--;
      if (s.user) { online.get(s.user.id)?.delete(s); if (!online.get(s.user.id)?.size) online.delete(s.user.id); }
      metrics.event('disconnect', s.user?.username ?? '');
    });
  }

  /* ---------- HTTP ---------- */
  const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  const readBody = (req) => new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > 16384) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { reject(Object.assign(new Error('invalid JSON'), { status: 400 })); } });
  });

  const handler = async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      if (req.method === 'POST' && (url.pathname === '/api/register' || url.pathname === '/api/login')) {
        const b = await readBody(req);
        const u = url.pathname === '/api/register' ? auth.register(b.username, b.password) : auth.login(b.username, b.password);
        metrics.event(url.pathname.slice(5), u.username);
        return json(res, 200, { token: auth.sign(u.id), username: u.username });
      }
      if (req.method === 'GET' && url.pathname === '/api/users') {
        const u = auth.verify((req.headers.authorization ?? '').replace(/^Bearer /, ''));
        if (!u) return json(res, 401, { error: 'unauthorized' });
        return json(res, 200, { users: svc.allUsernames() });
      }
      if (req.method === 'GET' && url.pathname === '/metrics') return json(res, 200, metrics.snapshot({ online: [...online.keys()].length }));
      if (req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, { ok: true });
      if (req.method === 'GET') {
        let p = url.pathname === '/' ? '/client/index.html' : url.pathname === '/monitor' ? '/client/monitor.html' : url.pathname;
        if (!(p.startsWith('/client/') || p.startsWith('/shared/'))) return json(res, 404, { error: 'not found' });
        const file = join(ROOT, normalize(p).replace(/^(\.\.[/\\])+/, ''));
        if (!file.startsWith(ROOT)) return json(res, 403, { error: 'forbidden' });
        const body = await readFile(file);
        res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'x-content-type-options': 'nosniff', 'cache-control': 'no-cache' });
        return res.end(body);
      }
      json(res, 404, { error: 'not found' });
    } catch (e) {
      if (e.code === 'ENOENT') return json(res, 404, { error: 'not found' });
      json(res, e.status ?? 500, { error: e.status ? e.message : 'internal error' });
    }
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  server.on('upgrade', (req, socket) => {
    if (new URL(req.url, 'http://x').pathname !== '/ws') return socket.destroy();
    const ws = acceptUpgrade(req, socket);
    if (ws) onConnection(ws);
  });

  return { server, db, auth, svc, metrics, online, close() { server.close(); server.closeAllConnections?.(); db.close(); } };
}

/* ---------- start / run as a program ---------- */
/** Create the app and listen. Used by `npm start` (scripts/run.js) and by running this file directly. */
export function startServer({ port = 8080, host = '0.0.0.0', dbFile, tls = null, lab = true, quiet = false, onListening = null, logMessages } = {}) {
  const app = createApp({ dbFile, tls, ...(logMessages !== undefined && { logMessages }) }), scheme = tls ? 'https' : 'http';
  app.server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${port} is already in use. Close the other server window, or choose another port: npm start -- --port 9000` : `Server error: ${e.message}`);
    process.exit(1);
  });
  app.server.listen(port, host, () => {
    onListening?.();
    if (quiet) return;
    const ips = lanIPv4().map((i) => i.address);
    console.log(`Chat server listening on port ${port}. Open on phones: ${ips.map((ip) => `${scheme}://${ip}:${port}`).join('  ') || `${scheme}://localhost:${port}`}`);
    console.log(`Metrics: ${scheme}://localhost:${port}/metrics   DB: ${dbFile}`);
  });
  if (lab) { app.lab = startLab({ tcpPort: Number(process.env.LAB_TCP ?? 9101), udpPort: Number(process.env.LAB_UDP ?? 9102) }); }
  process.on('SIGINT', () => { app.close(); process.exit(0); });
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tls = process.env.TLS_CERT && process.env.TLS_KEY ? { cert: readFileSync(process.env.TLS_CERT), key: readFileSync(process.env.TLS_KEY) } : null;
  startServer({ port: Number(process.env.PORT ?? 8080), host: process.env.HOST ?? '0.0.0.0', dbFile: process.env.DB_FILE ?? join(ROOT, 'data', 'chat.db'), tls, lab: process.env.LAB !== '0' });
}
