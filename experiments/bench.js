/**
 * Experiment runner.   node experiments/bench.js <protocols|scale|crypto|transport> [options]
 *
 * Every experiment: warm-up, then several trials per configuration (interleaved, so drift hits
 * all configurations equally), raw per-trial rows written to experiments/results/*.csv, and a
 * summary table printed. Nothing is estimated: if a run loses messages it is reported as loss.
 *
 * Common options:  --url http://host:port  (default: private in-process server on loopback)
 *                  --trials 5  --n 300  --size 256  --out experiments/results
 */
import { createRequire } from 'node:module';
import net from 'node:net';
import dgram from 'node:dgram';
import { args, stats, f, csv, getServer, newClient, dm, group, waitFor, sleep, now } from './lib.js';
import { encodeJson, decodeJson, encodeBin, decodeBin } from '../shared/protocols.js';
import { deriveKey, encrypt, decrypt } from '../shared/e2ee.js';
import { startLab } from '../server/lab.js';

const mode = process.argv[2], o = args();
const TRIALS = Number(o.trials ?? 5), N = Number(o.n ?? 300), SIZE = Number(o.size ?? 256), OUT = o.out ?? 'experiments/results';
const pad = (s, n) => (s + 'x'.repeat(n)).slice(0, n);
const table = (rows) => console.table(rows);

/* ---------- 1. JSON vs binary protocol (and encrypted vs plaintext) ---------- */
async function pingPong(srv, proto, { plain = false, n = N, size = SIZE } = {}) {
  const a = await newClient(srv, proto, { allowPlain: plain }), b = await newClient(srv, proto, { allowPlain: plain });
  const conv = await dm(a, b, plain ? null : 'bench-secret');
  const waiters = new Map();
  b.on('update', (_c, e) => { if (e?.text && waiters.has(e.text.slice(0, 12))) { waiters.get(e.text.slice(0, 12))(now()); waiters.delete(e.text.slice(0, 12)); } });
  const lat = []; let bytes0 = 0;
  for (let i = 0; i < n + 30; i++) {
    if (i === 30) bytes0 = a.stats.bytesOut;                       // first 30 = warm-up
    const tag = String(i).padStart(12, '0'), text = pad(tag, size);
    const t0 = now(); const got = new Promise((res, rej) => { waiters.set(tag, res); setTimeout(() => rej(new Error('lost message ' + i)), 5000); });
    await a.send(conv, text);
    try { const t1 = await got; if (i >= 30) lat.push(t1 - t0); } catch (e) { if (process.env.DEBUG_LOSS) console.log('LOSS', e.message, 'i=', i); }
    await sleep(12);                                             // stay under the server's 100 frames/s per-connection limit
  }
  const bytesPerMsg = (a.stats.bytesOut - bytes0) / n;
  a.close(); b.close();
  return { lat, lost: n - lat.length, bytesPerMsg };
}

function serializationMicro(proto, iters = 50000) {
  const m = { t: 'message.send', id: crypto.randomUUID(), conv: crypto.randomUUID(), iv: 'AAECAwQFBgcICQoL', ct: btoa('x'.repeat(SIZE + 16)) };
  const [enc, dec] = proto === 'json' ? [encodeJson, decodeJson] : [encodeBin, decodeBin];
  for (let i = 0; i < 2000; i++) dec(enc(m));
  let t = performance.now(); let w; for (let i = 0; i < iters; i++) w = enc(m); const e = (performance.now() - t) / iters * 1000;
  t = performance.now(); for (let i = 0; i < iters; i++) dec(w); const d = (performance.now() - t) / iters * 1000;
  return { encUs: e, decUs: d, frameBytes: typeof w === 'string' ? new TextEncoder().encode(w).length : w.length };
}

async function protocols() {
  const srv = await getServer(o), rows = [], sum = [];
  const cfgs = [['json', false], ['bin', false]];
  if (o.plain !== false) cfgs.push(['json', true], ['bin', true]);
  for (let t = 1; t <= TRIALS; t++) for (const [proto, plain] of cfgs) {
    const r = await pingPong(srv, proto, { plain }); const s = stats(r.lat), m = serializationMicro(proto, 20000);
    rows.push([proto, plain ? 'plaintext' : 'AES-GCM', t, N, SIZE, s.n, r.lost, f(s.mean), f(s.median), f(s.p95), f(r.bytesPerMsg, 1), f(m.encUs, 2), f(m.decUs, 2), m.frameBytes]);
    console.log(`trial ${t} ${proto}/${plain ? 'plain' : 'enc'}: median ${f(s.median)} ms p95 ${f(s.p95)} ms lost ${r.lost}`);
  }
  csv(`${OUT}/protocols.csv`, ['protocol', 'payload', 'trial', 'messages', 'payload_bytes', 'received', 'lost', 'mean_ms', 'median_ms', 'p95_ms', 'wire_bytes_per_msg_sender', 'encode_us', 'decode_us', 'send_frame_bytes'], rows);
  for (const [proto, plain] of cfgs) {
    const rs = rows.filter((r) => r[0] === proto && r[1] === (plain ? 'plaintext' : 'AES-GCM'));
    const med = stats(rs.map((r) => r[8])), p95 = stats(rs.map((r) => r[9]));
    sum.push({ protocol: proto, payload: plain ? 'plaintext' : 'AES-GCM', trials: rs.length, msgsPerTrial: N, 'median of medians (ms)': f(med.median), 'median p95 (ms)': f(p95.median), 'wire B/msg': rs[0][10], 'encode us': rs[0][11], 'decode us': rs[0][12], lost: rs.reduce((a, r) => a + r[6], 0) });
  }
  table(sum); srv.close();
}

/* ---------- 2. Scalability: 2,3,4,8 clients in one group, each sending at a fixed rate ---------- */
async function scale() {
  const srv = await getServer(o), rate = Number(o.rate ?? 20), per = Number(o.per ?? 100), proto = o.proto ?? 'json', rows = [], sum = [];
  const sizes = (o.clients ?? '2,3,4,8').split(',').map(Number);
  for (let t = 1; t <= TRIALS; t++) for (const k of sizes) {
    const cs = []; for (let i = 0; i < k; i++) cs.push(await newClient(srv, proto));
    const conv = await group(cs), lat = []; let sent = 0, expected = 0;
    for (const c of cs) c.on('update', (_c, e) => { if (e?.text && !e.mine && e.text.startsWith('L')) { const [, ts] = e.text.split('|'); lat.push(now() - Number(ts)); } });
    const t0 = now();
    await Promise.all(cs.map(async (c) => { for (let i = 0; i < per; i++) { await c.send(conv, pad(`L|${now()}|`, SIZE)); sent++; expected += k - 1; await sleep(1000 / rate); } }));
    await waitFor(() => lat.length >= expected, 8000).catch(() => {});
    const dur = (now() - t0) / 1000, s = stats(lat);
    rows.push([proto, k, t, sent, expected, lat.length, expected - lat.length, f(s.median), f(s.p95), f(lat.length / dur, 1)]);
    console.log(`trial ${t} clients=${k}: median ${f(s.median)} ms p95 ${f(s.p95)} ms delivered ${lat.length}/${expected}`);
    cs.forEach((c) => c.close()); await sleep(100);
  }
  csv(`${OUT}/scalability.csv`, ['protocol', 'clients', 'trial', 'sent', 'expected_deliveries', 'delivered', 'lost', 'median_ms', 'p95_ms', 'deliveries_per_sec'], rows);
  for (const k of sizes) { const rs = rows.filter((r) => r[1] === k); sum.push({ clients: k, trials: rs.length, 'median latency (ms)': f(stats(rs.map((r) => r[7])).median), 'p95 latency (ms)': f(stats(rs.map((r) => r[8])).median), 'deliveries/s': f(stats(rs.map((r) => r[9])).median, 1), lost: rs.reduce((a, r) => a + r[6], 0) }); }
  table(sum); srv.close();
}

/* ---------- 3. Encryption overhead (AES-GCM micro-benchmark; e2e plain vs encrypted is in `protocols`) ---------- */
async function cryptoBench() {
  const key = await deriveKey('bench', 'conv'), ctx = { conv: 'c', id: 'm', sender: 's' }, rows = [], sum = [];
  const t0 = performance.now(); await deriveKey('bench', 'conv'); const kdf = performance.now() - t0;
  for (const size of [64, 1024, 16384]) {
    const text = 'x'.repeat(size);
    for (let i = 0; i < 300; i++) await decrypt(key, await encrypt(key, text, ctx), ctx);   // warm-up
    const e = [], d = [];
    for (let t = 1; t <= TRIALS; t++) {
      const et = [], dt = []; const iters = 1000;
      for (let i = 0; i < iters; i++) { const a = performance.now(); const x = await encrypt(key, text, ctx); const b = performance.now(); await decrypt(key, x, ctx); const c = performance.now(); et.push(b - a); dt.push(c - b); }
      const se = stats(et), sd = stats(dt); e.push(se.median); d.push(sd.median);
      rows.push([size, t, iters, f(se.median * 1000, 1), f(se.p95 * 1000, 1), f(sd.median * 1000, 1), f(sd.p95 * 1000, 1), 28]);
    }
    sum.push({ plaintext_bytes: size, 'encrypt median (us)': f(stats(e).median * 1000, 1), 'decrypt median (us)': f(stats(d).median * 1000, 1), 'size overhead (B)': '12 IV + 16 tag (+base64 on JSON)' });
  }
  csv(`${OUT}/crypto.csv`, ['plaintext_bytes', 'trial', 'iterations', 'encrypt_median_us', 'encrypt_p95_us', 'decrypt_median_us', 'decrypt_p95_us', 'overhead_bytes'], rows);
  console.log(`PBKDF2 key derivation (250k iterations), once per conversation: ${f(kdf, 1)} ms`); table(sum);
}

/* ---------- 4. TCP vs UDP (native sockets; a browser cannot speak UDP) ---------- */
const HDR = 12; // seq u32, sendTime f64
function tcpRun(host, port, count, size, rate) {
  return new Promise((resolve) => {
    const s = net.connect(port, host), rtt = new Map(); let buf = Buffer.alloc(0), got = 0, t0, sent = 0;
    s.setNoDelay(true);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= size) { const seq = buf.readUInt32BE(0), ts = buf.readDoubleBE(4); rtt.set(seq, now() - ts); buf = buf.subarray(size); got++; }
    });
    s.on('connect', () => {
      t0 = now();
      const iv = setInterval(() => { const b = Buffer.alloc(size); b.writeUInt32BE(sent, 0); b.writeDoubleBE(now(), 4); s.write(b); if (++sent >= count) { clearInterval(iv); setTimeout(() => { s.destroy(); resolve({ rtt: [...rtt.values()], got, dur: (now() - t0) / 1000, reorder: 0 }); }, 1500); } }, 1000 / rate);
    });
    s.on('error', () => resolve({ rtt: [], got: 0, dur: 1, reorder: 0 }));
  });
}
function udpRun(host, port, count, size, rate) {
  return new Promise((resolve) => {
    const u = dgram.createSocket('udp4'), rtt = new Map(); let got = 0, last = -1, reorder = 0, t0, sent = 0;
    u.on('message', (m) => { const seq = m.readUInt32BE(0); if (rtt.has(seq)) return; rtt.set(seq, now() - m.readDoubleBE(4)); got++; if (seq < last) reorder++; last = Math.max(last, seq); });
    t0 = now();
    const iv = setInterval(() => { const b = Buffer.alloc(size); b.writeUInt32BE(sent, 0); b.writeDoubleBE(now(), 4); u.send(b, port, host); if (++sent >= count) { clearInterval(iv); setTimeout(() => { u.close(); resolve({ rtt: [...rtt.values()], got, dur: (now() - t0) / 1000, reorder }); }, 1500); } }, 1000 / rate);
  });
}
async function transport() {
  const host = o.host ?? '127.0.0.1', tcpPort = Number(o.tcp ?? 9101), udpPort = Number(o.udp ?? 9102), count = Number(o.n ?? 1000), rate = Number(o.rate ?? 500);
  const lab = o.host ? null : startLab({ host: '127.0.0.1' }); await sleep(200);
  const sizes = (o.sizes ?? '64,512,1024').split(',').map(Number), rows = [], sum = [];
  for (let t = 1; t <= TRIALS; t++) for (const size of sizes) for (const [name, fn] of [['TCP', tcpRun], ['UDP', udpRun]]) {
    const r = await fn(host, name === 'TCP' ? tcpPort : udpPort, count, Math.max(size, HDR), rate), s = stats(r.rtt);
    rows.push([name, size, t, count, rate, r.got, f((1 - r.got / count) * 100, 2), r.reorder, f(s.median), f(s.p95), f(r.got * size * 8 / r.dur / 1e6, 3)]);
    console.log(`trial ${t} ${name} ${size}B: median ${f(s.median)} ms p95 ${f(s.p95)} ms loss ${f((1 - r.got / count) * 100, 2)}%`);
  }
  csv(`${OUT}/tcp_vs_udp.csv`, ['transport', 'payload_bytes', 'trial', 'sent', 'offered_pps', 'received', 'loss_pct', 'reordered', 'rtt_median_ms', 'rtt_p95_ms', 'goodput_mbps'], rows);
  for (const size of sizes) for (const name of ['TCP', 'UDP']) { const rs = rows.filter((r) => r[0] === name && r[1] === size); sum.push({ transport: name, bytes: size, trials: rs.length, 'RTT median (ms)': f(stats(rs.map((r) => r[8])).median), 'RTT p95 (ms)': f(stats(rs.map((r) => r[9])).median), 'loss %': f(stats(rs.map((r) => r[6])).mean, 2) }); }
  table(sum); console.log(o.host ? `target ${host}` : 'NOTE: loopback run - loss/reordering are not representative of Wi-Fi. Re-run with --host <laptop-ip> from a second device.'); lab?.close();
}

const modes = { protocols, scale, crypto: cryptoBench, transport };
if (!modes[mode]) { console.error('usage: node experiments/bench.js <protocols|scale|crypto|transport> [--trials 5 --n 300 --size 256 --url http://host:8080 --host ip]'); process.exit(1); }
await modes[mode](); process.exit(0);
