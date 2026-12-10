import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { X509Certificate } from 'node:crypto';

const hasOpenssl = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;

test('launcher creates a certificate covering the chosen IP, reuses it, and renews it for a new IP', { skip: !hasOpenssl && 'openssl not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'cert-'));
  const run = (ip) => spawnSync(process.execPath, ['--no-warnings', 'scripts/run.js', '--cert-only', '--ip', ip], { env: { ...process.env, CERT_DIR: dir }, encoding: 'utf8' });
  const first = run('10.1.2.3'); assert.equal(first.status, 0, first.stderr);
  const x = new X509Certificate(readFileSync(join(dir, 'cert.pem')));
  assert.ok(x.checkIP('10.1.2.3') && x.checkIP('127.0.0.1'));
  const m1 = statSync(join(dir, 'cert.pem')).mtimeMs;
  assert.equal(run('10.1.2.3').status, 0);
  assert.equal(statSync(join(dir, 'cert.pem')).mtimeMs, m1, 'a valid certificate must be reused, not regenerated');
  assert.equal(run('10.9.9.9').status, 0);
  assert.ok(new X509Certificate(readFileSync(join(dir, 'cert.pem'))).checkIP('10.9.9.9'), 'a new IP address must trigger a new certificate');
});

test('LAN address helper never returns loopback or link-local addresses', async () => {
  const { lanIPv4 } = await import('../server/net.js');
  for (const { address } of lanIPv4()) assert.ok(!address.startsWith('127.') && !address.startsWith('169.254.'));
});
