/**
 * Application-layer protocols (isomorphic: runs in Node and in the browser).
 *
 * Both protocols carry the SAME set of operations and decode into the SAME
 * internal object `{ t: <type>, ...fields }`, so everything behind the codec
 * (auth, persistence, fan-out) is protocol-agnostic.
 *
 *  Protocol A  "json"  - WebSocket TEXT frame, one JSON envelope per frame:
 *                        {"v":1,"type":"message.send","id":...,"conv":...,"iv":b64,"ct":b64}
 *  Protocol B  "bin"   - WebSocket BINARY frame, custom versioned,
 *                        length-delimited format:
 *
 *      offset  size  field
 *      0       2     magic      0x52 0x32 ("R2")
 *      2       1     version    1
 *      3       1     opcode     see OPS
 *      4       4     length     big-endian byte length of the payload
 *      8       len   payload    the op's fields, in schema order:
 *                               s,b,j : u32 BE length + bytes (UTF-8 / raw / UTF-8 JSON)
 *                               n     : u64 BE unsigned integer
 *
 * The reader trusts nothing: it checks magic, version, opcode, that the
 * declared length matches the frame exactly, and that no field overruns the
 * payload. Binary fields (iv, ct) travel as raw bytes in B and base64 in A,
 * but are base64 strings in the internal object.
 */

export const LIMITS = { frame: 256 * 1024, str: 4096, blob: 128 * 1024 };
export const MAGIC = [0x52, 0x32];
export const VERSION = 1;

/** type -> { op, f: [[name, kind], ...] }  kinds: s string, b bytes(base64 internally), n uint, j json value */
export const SCHEMA = {
  'auth':               { op: 1,  f: [['token', 's']] },
  'auth.ok':            { op: 2,  f: [['userId', 'n'], ['username', 's']] },
  'message.send':       { op: 3,  f: [['id', 's'], ['conv', 's'], ['iv', 'b'], ['ct', 'b']] },
  'message.ack':        { op: 4,  f: [['id', 's'], ['conv', 's'], ['seq', 'n'], ['dup', 'n']] },
  'message.new':        { op: 5,  f: [['id', 's'], ['conv', 's'], ['sender', 's'], ['seq', 'n'], ['ts', 'n'], ['iv', 'b'], ['ct', 'b']] },
  'history.sync':       { op: 6,  f: [['conv', 's'], ['after', 'n']] },
  'history.done':       { op: 7,  f: [['conv', 's'], ['last', 'n'], ['count', 'n']] },
  'conversation.open':  { op: 8,  f: [['with', 's']] },
  'group.create':       { op: 9,  f: [['title', 's'], ['members', 'j']] },
  'group.add':          { op: 10, f: [['conv', 's'], ['user', 's']] },
  'group.remove':       { op: 11, f: [['conv', 's'], ['user', 's']] },
  'conversation.list':  { op: 12, f: [['list', 'j']] },
  'conversation.info':  { op: 13, f: [['c', 'j']] },
  'error':              { op: 14, f: [['code', 's'], ['msg', 's'], ['ref', 's']] },
  'ping':               { op: 15, f: [['ts', 'n']] },
  'pong':               { op: 16, f: [['ts', 'n']] },
  'receipt':            { op: 17, f: [['conv', 's'], ['delivered', 'n'], ['read', 'n']] },          // client -> server: "I have received / read everything up to seq"
  'receipt.info':       { op: 18, f: [['conv', 's'], ['user', 's'], ['delivered', 'n'], ['read', 'n']] }, // server -> members: someone's receipt state changed
};
const BY_OP = Object.fromEntries(Object.entries(SCHEMA).map(([t, s]) => [s.op, t]));

export class ProtocolError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const te = new TextEncoder(), td = new TextDecoder('utf-8', { fatal: true });
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function b64enc(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}
export function b64dec(str) {
  if (!B64.test(str) || str.length % 4) throw new ProtocolError('bad_base64', 'invalid base64');
  const bin = atob(str), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Validate an internal message against its schema; returns a clean copy. */
export function validate(msg) {
  const spec = SCHEMA[msg?.t];
  if (!spec) throw new ProtocolError('unknown_type', `unknown message type: ${msg?.t}`);
  const out = { t: msg.t };
  for (const [name, kind] of spec.f) {
    const v = msg[name];
    if (v === undefined || v === null) throw new ProtocolError('missing_field', `${msg.t}: missing ${name}`);
    if (kind === 's') {
      if (typeof v !== 'string' || v.length > LIMITS.str) throw new ProtocolError('bad_field', `${msg.t}.${name} must be a string <= ${LIMITS.str}`);
    } else if (kind === 'n') {
      if (!Number.isSafeInteger(v) || v < 0) throw new ProtocolError('bad_field', `${msg.t}.${name} must be a non-negative integer`);
    } else if (kind === 'b') {
      if (typeof v !== 'string' || v.length > LIMITS.blob * 2 || !B64.test(v)) throw new ProtocolError('bad_field', `${msg.t}.${name} must be base64`);
    } else if (kind === 'j') {
      if (JSON.stringify(v).length > LIMITS.blob) throw new ProtocolError('bad_field', `${msg.t}.${name} too large`);
    }
    out[name] = v;
  }
  return out;
}

/* ---------------- Protocol A: JSON ---------------- */
export function encodeJson(msg) {
  const { t, ...rest } = validate(msg);
  return JSON.stringify({ v: VERSION, type: t, ...rest });
}
export function decodeJson(text) {
  if (text.length > LIMITS.frame) throw new ProtocolError('too_large', 'frame too large');
  let o;
  try { o = JSON.parse(text); } catch { throw new ProtocolError('bad_json', 'invalid JSON'); }
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new ProtocolError('bad_json', 'envelope must be an object');
  if (o.v !== VERSION) throw new ProtocolError('bad_version', `unsupported version ${o.v}`);
  const { v, type, ...rest } = o;
  return validate({ t: type, ...rest });
}

/* ---------------- Protocol B: binary, length-delimited ---------------- */
export function encodeBin(msg) {
  const m = validate(msg), spec = SCHEMA[m.t];
  const parts = [];
  let size = 0;
  for (const [name, kind] of spec.f) {
    let bytes;
    if (kind === 'n') { bytes = new Uint8Array(8); new DataView(bytes.buffer).setBigUint64(0, BigInt(m[name])); }
    else {
      const raw = kind === 's' ? te.encode(m[name]) : kind === 'b' ? b64dec(m[name]) : te.encode(JSON.stringify(m[name]));
      bytes = new Uint8Array(4 + raw.length);
      new DataView(bytes.buffer).setUint32(0, raw.length);
      bytes.set(raw, 4);
    }
    parts.push(bytes); size += bytes.length;
  }
  const out = new Uint8Array(8 + size);
  out.set(MAGIC, 0); out[2] = VERSION; out[3] = spec.op;
  new DataView(out.buffer).setUint32(4, size);
  let o = 8; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function decodeBin(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (u8.length > LIMITS.frame) throw new ProtocolError('too_large', 'frame too large');
  if (u8.length < 8) throw new ProtocolError('truncated', 'frame shorter than header');
  if (u8[0] !== MAGIC[0] || u8[1] !== MAGIC[1]) throw new ProtocolError('bad_magic', 'bad magic');
  if (u8[2] !== VERSION) throw new ProtocolError('bad_version', `unsupported version ${u8[2]}`);
  const t = BY_OP[u8[3]];
  if (!t) throw new ProtocolError('unknown_type', `unknown opcode ${u8[3]}`);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const len = dv.getUint32(4);
  if (len !== u8.length - 8) throw new ProtocolError(len > u8.length - 8 ? 'truncated' : 'trailing_bytes', 'declared length does not match frame');
  let o = 8; const msg = { t };
  for (const [name, kind] of SCHEMA[t].f) {
    if (kind === 'n') {
      if (o + 8 > u8.length) throw new ProtocolError('truncated', `field ${name} overruns payload`);
      const big = dv.getBigUint64(o); o += 8;
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new ProtocolError('bad_field', `${name} too large`);
      msg[name] = Number(big);
    } else {
      if (o + 4 > u8.length) throw new ProtocolError('truncated', `field ${name} overruns payload`);
      const n = dv.getUint32(o); o += 4;
      if (o + n > u8.length) throw new ProtocolError('truncated', `field ${name} overruns payload`);
      const raw = u8.subarray(o, o + n); o += n;
      try {
        msg[name] = kind === 's' ? td.decode(raw) : kind === 'b' ? b64enc(raw) : JSON.parse(td.decode(raw));
      } catch { throw new ProtocolError('bad_field', `field ${name} is not valid`); }
    }
  }
  if (o !== u8.length) throw new ProtocolError('trailing_bytes', 'extra bytes after last field');
  return validate(msg);
}

/** Decode a WebSocket payload: string => Protocol A, binary => Protocol B. */
export function decode(data) {
  return typeof data === 'string' ? { proto: 'json', msg: decodeJson(data) } : { proto: 'bin', msg: decodeBin(data) };
}
export function encode(proto, msg) { return proto === 'bin' ? encodeBin(msg) : encodeJson(msg); }
