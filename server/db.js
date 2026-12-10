/**
 * Persistence (SQLite via node:sqlite). Durable accounts, conversations,
 * memberships and messages. Messages hold CIPHERTEXT + IV only: the server
 * never sees plaintext.
 *
 * Reliability constraints live in the schema:
 *  - UNIQUE(sender_id, client_msg_id)   => a retried send can never duplicate
 *  - UNIQUE(conversation_id, seq)       => gap-free per-conversation ordering
 */
import { DatabaseSync } from 'node:sqlite';

export function openDb(file = ':memory:') {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      pw_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL CHECK (type IN ('private','group')),
      title TEXT,
      dm_key TEXT UNIQUE,            -- "minId:maxId" so a pair has exactly one private chat
      created_by INTEGER NOT NULL REFERENCES users(id),
      created_at INTEGER NOT NULL,
      last_seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS members (
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      role TEXT NOT NULL DEFAULT 'member',
      joined_at INTEGER NOT NULL,
      first_seq INTEGER NOT NULL DEFAULT 1,   -- history visible from here (new members don't see older messages)
      PRIMARY KEY (conversation_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_msg_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      sender_id INTEGER NOT NULL REFERENCES users(id),
      seq INTEGER NOT NULL,
      iv TEXT NOT NULL,
      ct TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (sender_id, client_msg_id),
      UNIQUE (conversation_id, seq)
    );
    CREATE TABLE IF NOT EXISTS receipts (          -- per member: highest seq received / read (drives the tick marks and unread counts)
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      delivered_seq INTEGER NOT NULL DEFAULT 0,
      read_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (conversation_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_messages_conv_seq ON messages(conversation_id, seq);
  `);
  return db;
}

/** Run fn inside a transaction (node:sqlite has no helper). */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}
