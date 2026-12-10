/**
 * Accounts and session tokens.
 *  - Passwords: scrypt with a per-user random salt (never stored in plaintext).
 *  - Tokens: "userId.expiry.HMAC-SHA256" signed with a server secret persisted in the DB.
 */
import { scryptSync, randomBytes, timingSafeEqual, createHmac } from 'node:crypto';

const TOKEN_TTL_MS = 7 * 24 * 3600 * 1000;
const USERNAME = /^[A-Za-z0-9_.-]{3,24}$/;

export function hashPassword(pw) {
  const salt = randomBytes(16);
  const h = scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${h.toString('hex')}`;
}
export function verifyPassword(pw, stored) {
  const [alg, saltHex, hashHex] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const h = scryptSync(pw, Buffer.from(saltHex, 'hex'), 64), want = Buffer.from(hashHex, 'hex');
  return h.length === want.length && timingSafeEqual(h, want);
}

export class Auth {
  constructor(db) {
    this.db = db;
    const row = db.prepare("SELECT v FROM meta WHERE k='token_secret'").get();
    if (row) this.secret = Buffer.from(row.v, 'hex');
    else {
      this.secret = randomBytes(32);
      db.prepare("INSERT INTO meta (k,v) VALUES ('token_secret',?)").run(this.secret.toString('hex'));
    }
  }
  sign(userId) {
    const body = `${userId}.${Date.now() + TOKEN_TTL_MS}`;
    return `${body}.${createHmac('sha256', this.secret).update(body).digest('hex')}`;
  }
  /** @returns {{id:number, username:string}|null} */
  verify(token) {
    if (typeof token !== 'string') return null;
    const [id, exp, mac] = token.split('.');
    if (!id || !exp || !mac) return null;
    const want = createHmac('sha256', this.secret).update(`${id}.${exp}`).digest('hex');
    if (mac.length !== want.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(want))) return null;
    if (Number(exp) < Date.now()) return null;
    return this.db.prepare('SELECT id, username FROM users WHERE id=?').get(Number(id)) ?? null;
  }
  register(username, password) {
    if (typeof username !== 'string' || !USERNAME.test(username)) throw httpErr(400, 'username must be 3-24 chars: letters, digits, _ . -');
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) throw httpErr(400, 'password must be 8-128 characters');
    try {
      const r = this.db.prepare('INSERT INTO users (username, pw_hash, created_at) VALUES (?,?,?)').run(username, hashPassword(password), Date.now());
      return { id: Number(r.lastInsertRowid), username };
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) throw httpErr(409, 'username already taken');
      throw e;
    }
  }
  login(username, password) {
    const u = this.db.prepare('SELECT id, username, pw_hash FROM users WHERE username=?').get(String(username));
    // verify against a dummy hash when the user is unknown, to keep timing similar
    const ok = u ? verifyPassword(String(password), u.pw_hash) : (verifyPassword(String(password), DUMMY), false);
    if (!ok) throw httpErr(401, 'invalid username or password');
    return { id: u.id, username: u.username };
  }
}
const DUMMY = hashPassword('dummy-password');
export function httpErr(status, message) { const e = new Error(message); e.status = status; return e; }
