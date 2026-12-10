import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeJson, decodeJson, encodeBin, decodeBin, decode, SCHEMA, ProtocolError } from '../shared/protocols.js';

const samples = {
  'message.send': { t: 'message.send', id: 'abc', conv: 'c1', iv: 'AAECAwQFBgcICQoL', ct: 'aGVsbG8gd29ybGQ=' },
  'message.new': { t: 'message.new', id: 'abc', conv: 'c1', sender: 'ålice', seq: 7, ts: 1700000000000, iv: '', ct: '' },
  'conversation.list': { t: 'conversation.list', list: [{ id: 'x', members: ['a', 'b'] }] },
  'group.create': { t: 'group.create', title: 'Team|"quoted"', members: ['a', 'b'] },
  'error': { t: 'error', code: 'forbidden', msg: 'nope', ref: '' },
};

test('both protocols round-trip to the same internal object', () => {
  for (const m of Object.values(samples)) {
    assert.deepEqual(decodeJson(encodeJson(m)), m);
    assert.deepEqual(decodeBin(encodeBin(m)), m);
  }
});

test('every schema type round-trips in both protocols', () => {
  for (const [t, s] of Object.entries(SCHEMA)) {
    const m = { t };
    for (const [n, k] of s.f) m[n] = k === 'n' ? 5 : k === 'b' ? 'AAEC' : k === 'j' ? { a: [1] } : 'x';
    assert.deepEqual(decodeBin(encodeBin(m)), m, t);
    assert.deepEqual(decodeJson(encodeJson(m)), m, t);
  }
});

test('the protocols are genuinely different on the wire', () => {
  const j = encodeJson(samples['message.send']), b = encodeBin(samples['message.send']);
  assert.equal(typeof j, 'string');
  assert.ok(b instanceof Uint8Array && b[0] === 0x52 && b[1] === 0x32 && b[2] === 1);
  assert.ok(b.length < j.length, 'binary frame should be smaller');
});

const bad = (fn, code) => assert.throws(fn, (e) => e instanceof ProtocolError && e.code === code, code);

test('binary: malformed frames are rejected with a specific code', () => {
  const good = encodeBin(samples['message.send']);
  bad(() => decodeBin(good.subarray(0, 5)), 'truncated');
  bad(() => decodeBin(good.subarray(0, good.length - 3)), 'truncated');
  bad(() => decodeBin(new Uint8Array([...good, 0])), 'trailing_bytes');
  bad(() => decodeBin(Uint8Array.from(good, (v, i) => (i === 0 ? 0 : v))), 'bad_magic');
  bad(() => decodeBin(Uint8Array.from(good, (v, i) => (i === 2 ? 9 : v))), 'bad_version');
  bad(() => decodeBin(Uint8Array.from(good, (v, i) => (i === 3 ? 99 : v))), 'unknown_type');
  // declared field length larger than the payload
  const evil = Uint8Array.from(good); new DataView(evil.buffer).setUint32(8, 0xffffff);
  bad(() => decodeBin(evil), 'truncated');
});

test('json: malformed envelopes are rejected', () => {
  bad(() => decodeJson('not json'), 'bad_json');
  bad(() => decodeJson('[1]'), 'bad_json');
  bad(() => decodeJson('{"v":2,"type":"ping","ts":1}'), 'bad_version');
  bad(() => decodeJson('{"v":1,"type":"nope"}'), 'unknown_type');
  bad(() => decodeJson('{"v":1,"type":"ping"}'), 'missing_field');
  bad(() => decodeJson('{"v":1,"type":"ping","ts":-1}'), 'bad_field');
  bad(() => decodeJson('{"v":1,"type":"message.send","id":"a","conv":"b","iv":"!!","ct":""}'), 'bad_field');
});

test('delimiter-like and empty payloads survive', () => {
  const m = { t: 'message.send', id: '|||', conv: '\n\0', iv: '', ct: '' };
  assert.deepEqual(decodeBin(encodeBin(m)), m);
  assert.deepEqual(decodeJson(encodeJson(m)), m);
  assert.equal(decode('{"v":1,"type":"ping","ts":3}').proto, 'json');
});
