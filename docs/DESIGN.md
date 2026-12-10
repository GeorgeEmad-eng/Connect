# Design Document - CSEN 503 Real-Time Messaging

## 1. Architecture
- Laptop = server (Node.js, no dependencies). Phones = clients (mobile web UI served by the same server). One port: HTTP + WebSocket (`/ws`), plus TCP 9101 / UDP 9102 echo endpoints for the transport experiment.
- Path of a message: client encrypts -> protocol encoder -> WebSocket (TCP) -> `ws.js` -> protocol decoder -> auth/session -> `service.send` (SQLite, persist) -> ACK to sender -> push to online members.
- Modules: `ws.js` (framing), `protocols.js` (codecs), `index.js` (connection manager, rate limit, routing), `service.js` (authorization, persistence), `metrics.js` (monitoring). Codecs decode to one internal object; nothing behind them knows which protocol was used.

## 2. IP-stack decisions
- **Link/Network:** laptop and phones on one Wi-Fi; server binds `0.0.0.0` and prints its LAN URLs; address never hard-coded (clients use `location.host`).
- **Transport:** WebSocket over TCP for chat (ordered, reliable). Separate native TCP and UDP echo sockets for the TCP-vs-UDP experiment, because a browser WebSocket cannot be UDP.
- **Application:** two protocols (below), REST for register/login, JSON `/metrics`.
- **TLS:** optional self-signed HTTPS. Chat works over plain HTTP too; HTTPS is only needed on phones for the optional encryption (Web Crypto exists only in secure contexts).

## 3. Application-layer protocols (same 18 operations in both)
- **A - JSON** (WebSocket text frame): `{"v":1,"type":"message.send","id":..,"conv":..,"iv":b64,"ct":b64}`. Versioned; required fields/types/lengths validated.
- **B - binary, length-delimited** (WebSocket binary frame): `magic "R2" | version u8 | opcode u8 | payload length u32 | fields`. Fields: strings/bytes as `u32 length + bytes`, integers as `u64`. IV/ciphertext are raw bytes (no base64).
- Parser rejects: bad magic, unknown version/opcode, truncated frame, declared length mismatch, trailing bytes, field overrun, invalid UTF-8/JSON/base64, oversize. Covered by dedicated parser tests.
- Server answers in the protocol the client last used; A and B clients talk to each other.

## 4. Reliability (no loss, no duplication)
- Sender generates a UUID per message once; **retries re-send the identical frame** (same id, IV, ciphertext).
- Server **persists before ACK**; `UNIQUE(sender_id, client_msg_id)` makes retries idempotent (duplicate -> ACK with `dup=1`, not re-delivered).
- Per-conversation `seq` (`UNIQUE(conversation_id, seq)`). Client tracks the last **contiguous** seq per conversation and sends `history.sync{after}` automatically after every (re)connect; overlap is deduplicated by id.
- Pending messages are re-sent on reconnect and when an ACK is late (>4 s). Rate-limit rejections name the message and trigger a fast retry.
- **Receipts (ticks + unread):** each member's `delivered_seq` and `read_seq` per conversation are stored on the server (`receipts` table, monotonic, clamped to the conversation's last seq, member-only). Clients send `receipt` automatically on receipt of messages (debounced 200 ms) and when the person actually views a readable conversation; the server fans out `receipt.info` to all members. UI ticks: sent = server ACK, delivered = every other member's device has it, read = every other member has read it. Unread badge = messages from others with seq > my `read_seq`, so it survives reloads and other devices (fixes the earlier in-memory counter).
- **Dead connections (airplane mode / Wi-Fi off send no FIN, so the socket looks open):** both ends run a heartbeat.
  - *Server:* every 2 s a WebSocket ping frame; any connection that sent nothing (not even a pong) for 6 s is destroyed, the active count drops and `heartbeatDrops` is incremented (about 6-7 s after the phone vanished).
  - *Client:* pings every 2.5 s; no frame for 7 s (or a handshake hanging that long) = dead -> abandon the socket, reconnect, re-authenticate, `history.sync` from the last contiguous seq, re-send pending messages. The browser `online` / tab-visible events call `probe()`, which verifies the connection immediately instead of waiting for the next tick. No manual refresh is ever needed.
- Closed/garbage sockets: errors are isolated per connection (`ws.js` swallows socket errors; bad frames get an `error` reply; >20 errors closes only that socket).
- Verified by tests: a silent raw TCP peer is dropped while healthy clients stay connected; a client whose socket goes dark reconnects by itself and receives the missed messages; offline recipient auto-sync in order; lost-ACK retry creates one row; 400-message burst over the rate limit arrives complete and ordered; restart keeps accounts and history.

## 5. Additional functionality (graded features: **registration + persistent storage** and **group chat**; encryption is an optional extra)
**Registration + persistent storage**
- *What:* accounts, login, full history from any device, nothing lost on a server restart.
- *How (main decision):* scrypt-hashed passwords with a per-user salt (never plain text); HMAC-signed 7-day tokens; SQLite stores users, conversations, members, messages and receipts; the server **persists before it ACKs**.
- *Limits:* no password reset or e-mail verification; token kept in the browser's localStorage; a single SQLite file (no replication); no account deletion.

**Group chat**
- *What:* admin creates a group, adds/removes members; every member gets each message exactly once, including after being offline.
- *How (main decision):* **one stored copy of each message per conversation** with a per-conversation `seq`; each member has their own cursor, so offline members catch up by `history.sync`. Membership is checked on every send and history request; a member added later sees history only from the join point; group messages never enter one-to-one chats.
- *Limits:* one admin role only; no message deletion/editing; a removed member keeps what they already received.

**Optional symmetric E2EE (extra, off by default)**
- *Optional by design:* a conversation without a passphrase is plain text (`iv` empty, `ct` = UTF-8 bytes), readable on every device, also over plain HTTP. Setting a passphrase (Key button) turns encryption on for that conversation on that device; the key dialog can also turn it off again. Encrypted and plain messages can coexist: each message carries its own marker (`iv` empty or not), the UI shows a lock on encrypted messages and a warning on plain ones inside an encrypted chat, and a device without the key sees only the encrypted ones as locked. The AES code is loaded lazily and never runs (or throws) until a passphrase is set.
- *Cipher:* AES-256-GCM in the client. Key = PBKDF2-SHA256(passphrase, salt `csen503|<conversationId>`, 250k iterations), non-extractable. Fresh random 96-bit IV per message. AAD = `conv|messageId|sender`, so ciphertext cannot be replayed into another conversation or re-attributed. The server stores/relays only ciphertext (tested: DB rows contain no plaintext; tampering, wrong key and wrong AAD all fail). `npm start -- --log-messages` prints what the server sees: `PLAINTEXT "..."` or `ENCRYPTED ... ct=...`.
- *Limits:* the passphrase is shared out of band (prototype-grade key distribution); the server still sees metadata (who, when, size); removing a member does not rotate the key; the passphrase is kept in `sessionStorage` for the tab session; a plain message in an encrypted chat is possible (flagged in the UI).

**Operations / monitoring**
- `npm start` (scripts/run.js) detects the LAN IP, creates/renews a self-signed certificate valid for it (openssl), starts the server, prints phone URLs and the Windows Firewall hint.
- `/metrics` and the Monitor tab: active connections, users online, messages in/delivered per second, bytes/s, duplicates dropped, protocol errors, auth failures, rate-limit hits, dead peers dropped, per-protocol frame counts, memory, recent events (connect, disconnect, dead_connection).

## 6. Performance evaluation (loopback, one machine - NOT Wi-Fi; re-run on the demo setup)
Method: warm-up, 5 trials per configuration (interleaved), raw rows in `experiments/results/*.csv`, medians of per-trial medians. Latency = sender `send()` to recipient decrypted text, same process clock.

| Metric | Result (5 trials) |
|---|---|
| Protocol A JSON vs B binary, 256 B payload, 300 msgs/trial | wire bytes per message sender->server: **A 515, B 380** (B 26% smaller). Median e2e latency 0.73 ms (A) vs 0.77 ms (B); p95 1.76 vs 1.43 ms: not meaningfully different at loopback. Serialization (micro-benchmark): A encode 2.6 us / decode 2.3 us; B 6.1 / 7.7 us - **B is smaller but slower to (de)serialize in JavaScript**. 0 messages lost. |
| Encrypted vs plaintext (same runs) | AES-GCM adds ~0.2 ms median e2e latency (A: 0.51 -> 0.73 ms; B: 0.54 -> 0.77 ms) and 28-36 B on the wire. AES-GCM alone: 16 us / 36 us / 455 us encrypt for 64 B / 1 KB / 16 KB; PBKDF2 key derivation ~30-45 ms once per conversation. |
| Scalability, group, each client 20 msg/s x 100, JSON | clients 2 / 3 / 4 / 8: median latency **1.1 / 1.5 / 2.0 / 2.7 ms**, p95 2.6 / 2.9 / 5.8 / 8.5 ms; deliveries/s 39 / 118 / 237 / 1098; **0 lost** in every trial. |
| TCP vs UDP echo, 1000 packets at 500 pps | RTT median 0.03-0.04 ms for both at 64/512/1024 B; loss 0% both. On loopback UDP cannot lose packets, so this shows nothing about Wi-Fi: **run with `--host <laptop-ip>` from a phone-adjacent machine and report those numbers.** |
| Dead-peer detection (silent TCP peer, production timings, 1 run) | dropped after **5.8 s**, active-connection count -1, healthy clients unaffected. |

Limitations: **Wi-Fi measurements still to be run (near vs far, phones):** loopback only; sub-millisecond values are dominated by timer/GC noise; single machine runs client and server; no CPU measurement; Wi-Fi proximity and web-vs-native comparisons still to be measured.

## 7. Not implemented
- Native Android client and the web-vs-native comparison (only the browser Lab tab exists).
- WebRTC P2P mode and Architecture Lab; the TCP/UDP experiment is a CLI runner, not a web "Network Lab" page.
- No TURN/STUN, no read receipts, no message editing/deletion, no password reset.
