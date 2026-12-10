import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveKey, encrypt, decrypt } from '../shared/e2ee.js';

const ctx = { conv: 'c1', id: 'm1', sender: 'alice' };

test('encrypt/decrypt round trip, fresh IV each time', async () => {
  const k = await deriveKey('correct horse', 'c1');
  const a = await encrypt(k, 'hello ✓', ctx), b = await encrypt(k, 'hello ✓', ctx);
  assert.notEqual(a.iv, b.iv); assert.notEqual(a.ct, b.ct);
  assert.equal(await decrypt(k, a, ctx), 'hello ✓');
  assert.ok(!Buffer.from(a.ct, 'base64').toString('latin1').includes('hello'));
});

test('tampering, wrong key and wrong context all fail authentication', async () => {
  const k = await deriveKey('pw', 'c1'), wrong = await deriveKey('other', 'c1');
  const e = await encrypt(k, 'secret', ctx);
  const raw = Buffer.from(e.ct, 'base64'); raw[0] ^= 1;
  await assert.rejects(decrypt(k, { iv: e.iv, ct: raw.toString('base64') }, ctx));
  await assert.rejects(decrypt(wrong, e, ctx));
  await assert.rejects(decrypt(k, e, { ...ctx, sender: 'mallory' }));
  await assert.rejects(decrypt(k, e, { ...ctx, conv: 'c2' }));
  await assert.rejects(decrypt(k, e, { ...ctx, id: 'm2' }));
});
