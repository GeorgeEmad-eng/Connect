/**
 * One-command launcher:  npm start     (or double-click start.bat on Windows / start.sh on Mac/Linux)
 *
 *  1. checks the Node.js version
 *  2. finds this machine's LAN IP address(es)
 *  3. creates (or reuses) a self-signed HTTPS certificate valid for those addresses
 *     - phones only allow the OPTIONAL encryption (Web Crypto) on HTTPS
 *  4. starts the chat server and prints the URLs to open on the phones
 *
 * Options:  --http          plain HTTP (no certificate; phones cannot use encryption)
 *           --port 9000     listen on another port (default 8080)
 *           --ip 192.168.1.6   force the address used for the certificate / printed URLs
 *           --db file.db    database file (default data/chat.db)
 *           --log-messages  print every relayed message as the SERVER sees it (ciphertext for encrypted chats)
 *           --no-lab        do not start the TCP/UDP echo endpoints (9101 / 9102)
 *           --cert-only     just create/refresh the certificate and exit
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CERT_DIR = process.env.CERT_DIR ?? join(ROOT, 'certs');
const CERT = join(CERT_DIR, 'cert.pem'), KEY = join(CERT_DIR, 'key.pem');

const [maj, min] = process.versions.node.split('.').map(Number);
if (maj < 22 || (maj === 22 && min < 5)) {
  console.error(`\nNode.js ${process.versions.node} is too old. This project needs Node.js 22.5 or newer.\nDownload the current LTS from https://nodejs.org and run this again.\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]; if (!a.startsWith('--')) continue;
    const k = a.slice(2), next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { o[k] = next; i++; } else o[k] = true;
  }
  return o;
}
const opts = parseArgs(process.argv.slice(2));

const { lanIPv4 } = await import('../server/net.js');
const lan = lanIPv4();
const ips = opts.ip ? [String(opts.ip)] : lan.map((i) => i.address);
const mainIp = ips[0];

/* ---------- certificate ---------- */
function findOpenssl() {
  const cands = [process.env.OPENSSL, 'openssl',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
    'C:\\Program Files (x86)\\Git\\usr\\bin\\openssl.exe', '/opt/homebrew/bin/openssl', '/usr/local/bin/openssl'].filter(Boolean);
  for (const c of cands) { try { if (spawnSync(c, ['version'], { stdio: 'ignore' }).status === 0) return c; } catch { /* try next */ } }
  return null;
}

/** Existing certificate still valid (>2 days left) and covering every address we will advertise? */
function certIsGood(addresses) {
  if (!existsSync(CERT) || !existsSync(KEY)) return false;
  try {
    const x = new X509Certificate(readFileSync(CERT));
    if (new Date(x.validTo).getTime() < Date.now() + 2 * 86400e3) return false;
    return addresses.every((a) => x.checkIP(a));
  } catch { return false; }
}

function ensureCert(addresses) {
  if (certIsGood(addresses)) return { ok: true, reused: true };
  const openssl = findOpenssl();
  if (!openssl) return { ok: false, why: 'openssl was not found. Install Git for Windows (https://git-scm.com, includes openssl) or OpenSSL, then run again.' };
  mkdirSync(CERT_DIR, { recursive: true });
  const san = ['DNS:localhost', 'IP:127.0.0.1', ...addresses.map((a) => `IP:${a}`)].join(',');
  const r = spawnSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-keyout', KEY, '-out', CERT,
    '-subj', `/CN=${addresses[0] ?? 'localhost'}`, '-addext', `subjectAltName=${san}`], { encoding: 'utf8' });
  if (r.status !== 0) return { ok: false, why: `openssl failed: ${(r.stderr || '').trim().split('\n').pop()}` };
  return { ok: true, reused: false };
}

/* ---------- main ---------- */
let tls = null, scheme = 'http';
if (!opts.http) {
  const c = ensureCert(ips);
  if (c.ok) {
    tls = { cert: readFileSync(CERT), key: readFileSync(KEY) }; scheme = 'https';
    if (!c.reused) console.log(`Created a new HTTPS certificate for: localhost, ${ips.join(', ') || '(no LAN address found)'}`);
  } else {
    console.warn(`\n! Could not set up HTTPS: ${c.why}\n! Starting with plain HTTP instead. Phones will load the page and chat normally, but cannot turn encryption on.\n`);
  }
}
if (opts['cert-only']) { console.log(tls ? `Certificate ready: ${CERT}` : 'No certificate created.'); process.exit(tls ? 0 : 1); }

const port = Number(opts.port ?? process.env.PORT ?? 8080);
const { startServer } = await import('../server/index.js');
function banner() {
  const line = '─'.repeat(64);
  console.log(`\n${line}\n  Connect is running\n${line}`);
  console.log(`  This computer :  ${scheme}://localhost:${port}`);
  if (ips.length) for (const a of ips) console.log(`  Phones (Wi-Fi):  ${scheme}://${a}:${port}${a === mainIp && ips.length > 1 ? '   <- most likely' : ''}`);
  else console.log('  No Wi-Fi/LAN address found: connect the laptop to the same Wi-Fi as the phones.');
  console.log(`  Live monitor  :  ${scheme}://localhost:${port}/monitor   (also linked in the app: Monitor)`);
  console.log(`  Stop          :  press Ctrl+C\n${line}`);
  if (scheme === 'https') console.log('  First visit on each device: accept the certificate warning once\n  (Chrome: Advanced > Proceed.  Safari: Show Details > visit this website).');
  else console.log('  Running WITHOUT HTTPS: chat works, but phones cannot turn encryption on (needs https).');

  if (process.platform === 'win32') {
    const has = (n) => { try { return spawnSync('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${n}`], { stdio: 'ignore' }).status === 0; } catch { return true; } };
    if (!has('Connect chat') && !has('Relay chat') && !has('Chat server 8080'))
      console.log(`\n  If phones cannot connect, allow the port once. In an ADMINISTRATOR PowerShell run:\n  netsh advfirewall firewall add rule name="Connect chat" dir=in action=allow protocol=TCP localport=${port} profile=private,public`);
  }
  console.log('');
}
startServer({ port, host: process.env.HOST ?? '0.0.0.0', dbFile: opts.db ? String(opts.db) : (process.env.DB_FILE ?? join(ROOT, 'data', 'chat.db')), tls, lab: !opts['no-lab'] && process.env.LAB !== '0', quiet: true, onListening: banner, logMessages: opts['log-messages'] ? true : undefined });
