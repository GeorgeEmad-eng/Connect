/** Shared helpers for the experiment runners: server/user setup, statistics, CSV output. */
import { writeFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ChatClient, authRequest } from '../shared/client.js';
import { createApp } from '../server/index.js';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const now = () => performance.timeOrigin + performance.now();   // ms, sub-ms resolution, comparable across clients in one process

export function args(argv = process.argv.slice(3)) {
  const o = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) { const k = argv[i].slice(2); o[k] = argv[i + 1]?.startsWith('--') || argv[i + 1] === undefined ? true : argv[++i]; }
  return o;
}

export function stats(xs) {
  if (!xs.length) return { n: 0, mean: NaN, median: NaN, p95: NaN, min: NaN, max: NaN };
  const s = [...xs].sort((a, b) => a - b), q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, mean: s.reduce((a, b) => a + b, 0) / s.length, median: q(0.5), p95: q(0.95), min: s[0], max: s.at(-1) };
}
export const f = (x, d = 3) => (Number.isFinite(x) ? +x.toFixed(d) : '');

export function csv(file, header, rows) {
  mkdirSync(dirname(file), { recursive: true });
  const line = (r) => r.map((v) => (typeof v === 'string' && /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(',');
  const body = [header, ...rows].map(line).join('\n') + '\n';
  writeFileSync(file, body); console.log(`wrote ${file} (${rows.length} rows)`);
}

/** Use --url http://host:port for an existing server, otherwise start a private in-memory one. */
export async function getServer(opts) {
  if (opts.url) return { base: opts.url, ws: opts.url.replace(/^http/, 'ws') + '/ws', close() {}, local: false };
  const app = createApp();
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  return { base: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/ws`, app, close() { app.close(); }, local: true };
}

let uniq = 0; const run = Date.now().toString(36);
export async function newClient(srv, proto, { allowPlain = false } = {}) {
  const name = `u${run}${uniq++}`;
  const { token } = await authRequest(srv.base, 'register', name, 'benchpass123');
  const c = new ChatClient({ url: srv.ws, token, proto, username: name, allowPlain }).connect();
  while (c.status !== 'connected') await sleep(5);
  return c;
}
export async function waitFor(fn, ms = 10000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return; await sleep(2); } throw new Error('timeout'); }

/** Create a private chat between two clients and share the passphrase (or run plaintext). */
export async function dm(a, b, secret = 'bench-secret') {
  a.openDm(b.username); await waitFor(() => a.conversations().length && b.conversations().length);
  const conv = a.conversations()[0].id;
  if (secret) { await a.setPassphrase(conv, secret); await b.setPassphrase(conv, secret); }
  return conv;
}
export async function group(clients, secret = 'bench-secret') {
  const [a, ...rest] = clients; a.createGroup('bench', rest.map((c) => c.username));
  await waitFor(() => clients.every((c) => c.conversations().length));
  const conv = a.conversations()[0].id;
  if (secret) for (const c of clients) await c.setPassphrase(conv, secret);
  return conv;
}
