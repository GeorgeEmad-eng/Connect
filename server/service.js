/**
 * Messaging service: conversations, group membership, send, history.
 * Protocol-agnostic - it only sees plain objects. All authorization lives here:
 * the sender identity always comes from the authenticated session, never from the client.
 */
import { randomUUID } from 'node:crypto';
import { tx } from './db.js';
import { httpErr } from './auth.js';

export class ServiceError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export class MessagingService {
  constructor(db) { this.db = db; }

  userByName(name) {
    return this.db.prepare('SELECT id, username FROM users WHERE username=?').get(String(name)) ?? null;
  }
  allUsernames() { return this.db.prepare('SELECT username FROM users ORDER BY username').all().map((r) => r.username); }

  memberIds(conv) { return this.db.prepare('SELECT user_id FROM members WHERE conversation_id=?').all(conv).map((r) => r.user_id); }
  membership(conv, userId) { return this.db.prepare('SELECT * FROM members WHERE conversation_id=? AND user_id=?').get(conv, userId) ?? null; }

  /** Public description of a conversation, from one member's point of view (includes every member's receipt state). */
  info(conv, userId) {
    const c = this.db.prepare('SELECT * FROM conversations WHERE id=?').get(conv);
    if (!c) return null;
    const rows = this.db.prepare(`SELECT u.username, m.role, m.first_seq AS f, COALESCE(r.delivered_seq,0) AS d, COALESCE(r.read_seq,0) AS r
      FROM members m JOIN users u ON u.id=m.user_id
      LEFT JOIN receipts r ON r.conversation_id=m.conversation_id AND r.user_id=m.user_id
      WHERE m.conversation_id=? ORDER BY u.username`).all(conv);
    const me = this.membership(conv, userId);
    return { id: c.id, type: c.type, title: c.title, members: rows.map((n) => n.username),
      admins: rows.filter((n) => n.role === 'admin').map((n) => n.username), lastSeq: c.last_seq, firstSeq: me?.first_seq ?? 1,
      receipts: Object.fromEntries(rows.map((n) => [n.username, { d: n.d, r: n.r, f: n.f }])) };
  }

  listConversations(userId) {
    const ids = this.db.prepare('SELECT conversation_id FROM members WHERE user_id=? ORDER BY joined_at').all(userId);
    return ids.map((r) => this.info(r.conversation_id, userId));
  }

  openDm(userId, withName) {
    const other = this.userByName(withName);
    if (!other) throw new ServiceError('no_such_user', `no such user: ${withName}`);
    if (other.id === userId) throw new ServiceError('bad_request', 'cannot open a private chat with yourself');
    const key = `${Math.min(userId, other.id)}:${Math.max(userId, other.id)}`;
    return tx(this.db, () => {
      let c = this.db.prepare('SELECT id FROM conversations WHERE dm_key=?').get(key);
      let created = false;
      if (!c) {
        c = { id: randomUUID() }; created = true;
        const now = Date.now();
        this.db.prepare("INSERT INTO conversations (id,type,title,dm_key,created_by,created_at) VALUES (?, 'private', NULL, ?, ?, ?)").run(c.id, key, userId, now);
        for (const uid of [userId, other.id]) this.db.prepare("INSERT INTO members (conversation_id,user_id,role,joined_at) VALUES (?,?, 'member', ?)").run(c.id, uid, now);
      }
      return { id: c.id, created };
    });
  }

  createGroup(userId, title, usernames) {
    if (!title || title.length > 80) throw new ServiceError('bad_request', 'group title required (max 80 chars)');
    if (!Array.isArray(usernames)) throw new ServiceError('bad_request', 'members must be a list');
    const users = [...new Set(usernames.map(String))].map((n) => {
      const u = this.userByName(n); if (!u) throw new ServiceError('no_such_user', `no such user: ${n}`); return u;
    }).filter((u) => u.id !== userId);
    if (users.length > 49) throw new ServiceError('bad_request', 'too many members');
    return tx(this.db, () => {
      const id = randomUUID(), now = Date.now();
      this.db.prepare("INSERT INTO conversations (id,type,title,created_by,created_at) VALUES (?, 'group', ?, ?, ?)").run(id, title, userId, now);
      this.db.prepare("INSERT INTO members (conversation_id,user_id,role,joined_at) VALUES (?,?, 'admin', ?)").run(id, userId, now);
      for (const u of users) this.db.prepare("INSERT INTO members (conversation_id,user_id,role,joined_at) VALUES (?,?, 'member', ?)").run(id, u.id, now);
      return id;
    });
  }

  #adminGroup(userId, conv) {
    const c = this.db.prepare('SELECT * FROM conversations WHERE id=?').get(conv);
    const m = c && this.membership(conv, userId);
    if (!m) throw new ServiceError('forbidden', 'not a member of this conversation');
    if (c.type !== 'group') throw new ServiceError('bad_request', 'not a group');
    return { c, m };
  }

  addMember(userId, conv, username) {
    const { c, m } = this.#adminGroup(userId, conv);
    if (m.role !== 'admin') throw new ServiceError('forbidden', 'only group admins can add members');
    const u = this.userByName(username); if (!u) throw new ServiceError('no_such_user', `no such user: ${username}`);
    if (this.membership(conv, u.id)) return u.id;
    // new members see history only from the moment they join
    this.db.prepare("INSERT INTO members (conversation_id,user_id,role,joined_at,first_seq) VALUES (?,?, 'member', ?, ?)").run(conv, u.id, Date.now(), c.last_seq + 1);
    return u.id;
  }

  /** Admin removes someone, or a member leaves. Returns the removed user id. */
  removeMember(userId, conv, username) {
    const { m } = this.#adminGroup(userId, conv);
    const u = this.userByName(username); if (!u) throw new ServiceError('no_such_user', `no such user: ${username}`);
    if (u.id !== userId && m.role !== 'admin') throw new ServiceError('forbidden', 'only group admins can remove others');
    if (!this.membership(conv, u.id)) throw new ServiceError('bad_request', 'user is not a member');
    tx(this.db, () => {
      this.db.prepare('DELETE FROM members WHERE conversation_id=? AND user_id=?').run(conv, u.id);
      this.db.prepare('DELETE FROM receipts WHERE conversation_id=? AND user_id=?').run(conv, u.id);
      // a group must never be left without an admin: if the last admin left or was removed, the longest-standing member becomes admin
      const admins = this.db.prepare("SELECT COUNT(*) AS n FROM members WHERE conversation_id=? AND role='admin'").get(conv).n;
      if (!admins) {
        const next = this.db.prepare('SELECT user_id FROM members WHERE conversation_id=? ORDER BY joined_at, user_id LIMIT 1').get(conv);
        if (next) this.db.prepare("UPDATE members SET role='admin' WHERE conversation_id=? AND user_id=?").run(conv, next.user_id);
      }
    });
    return u.id;
  }

  /** Record that `userId` has received / read everything up to the given seq (monotonic; never goes backwards). */
  receipt(userId, conv, delivered, read) {
    if (!this.membership(conv, userId)) throw new ServiceError('forbidden', 'not a member of this conversation');
    const last = this.db.prepare('SELECT last_seq FROM conversations WHERE id=?').get(conv).last_seq;
    const r = Math.min(read, last), d = Math.min(Math.max(delivered, read), last);   // reading implies delivery; cannot exceed what exists
    const cur = this.db.prepare('SELECT delivered_seq AS d, read_seq AS r FROM receipts WHERE conversation_id=? AND user_id=?').get(conv, userId) ?? { d: 0, r: 0 };
    const nd = Math.max(cur.d, d), nr = Math.max(cur.r, r), changed = nd !== cur.d || nr !== cur.r;
    if (changed) this.db.prepare(`INSERT INTO receipts (conversation_id,user_id,delivered_seq,read_seq) VALUES (?,?,?,?)
      ON CONFLICT(conversation_id,user_id) DO UPDATE SET delivered_seq=excluded.delivered_seq, read_seq=excluded.read_seq`).run(conv, userId, nd, nr);
    return { changed, delivered: nd, read: nr };
  }

  /**
   * Persist-before-ack, idempotent on (sender, client message id).
   * @returns {{dup:boolean, seq:number, ts:number, memberIds:number[]}}
   */
  send(userId, { id, conv, iv, ct }) {
    if (!id || id.length > 64) throw new ServiceError('bad_request', 'message id required (max 64 chars)');
    return tx(this.db, () => {
      if (!this.membership(conv, userId)) throw new ServiceError('forbidden', 'not a member of this conversation');
      const prior = this.db.prepare('SELECT conversation_id, seq, created_at FROM messages WHERE sender_id=? AND client_msg_id=?').get(userId, id);
      if (prior) {
        if (prior.conversation_id !== conv) throw new ServiceError('bad_request', 'message id already used in another conversation');
        return { dup: true, seq: prior.seq, ts: prior.created_at, memberIds: [] };
      }
      const seq = this.db.prepare('SELECT last_seq FROM conversations WHERE id=?').get(conv).last_seq + 1;
      const ts = Date.now();
      this.db.prepare('UPDATE conversations SET last_seq=? WHERE id=?').run(seq, conv);
      this.db.prepare('INSERT INTO messages (client_msg_id,conversation_id,sender_id,seq,iv,ct,created_at) VALUES (?,?,?,?,?,?,?)').run(id, conv, userId, seq, iv, ct, ts);
      return { dup: false, seq, ts, memberIds: this.memberIds(conv) };
    });
  }

  /** Messages after `after` (exclusive), limited to what the member may see. */
  history(userId, conv, after, limit = 500) {
    const m = this.membership(conv, userId);
    if (!m) throw new ServiceError('forbidden', 'not a member of this conversation');
    const from = Math.max(after, m.first_seq - 1);
    return this.db.prepare(`SELECT m.client_msg_id AS id, m.conversation_id AS conv, u.username AS sender, m.seq, m.created_at AS ts, m.iv, m.ct
      FROM messages m JOIN users u ON u.id=m.sender_id WHERE m.conversation_id=? AND m.seq>? ORDER BY m.seq LIMIT ?`).all(conv, from, limit);
  }
}
export { httpErr };
