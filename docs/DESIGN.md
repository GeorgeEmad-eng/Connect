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
- **A - JSON** (WebSocket text frame): one envelope per frame, `{"v":1,"type":"message.send","id":..,"conv":..,"iv":b64,"ct":b64}`. Versioned; required fields, types and lengths validated.
- **B - binary, length-delimited** (WebSocket binary frame): `magic "R2" | version u8 | opcode u8 | payload length u32 | fields`. Fields in fixed schema order: strings/bytes as `u32 length + bytes`, integers as `u64`. IV/ciphertext are raw bytes (no base64).
- **Rules (both):** one frame = one message; the first message must be `auth` (10 s timeout, else closed); limits: frame 256 KiB, string 4096 B, blob 128 KiB; token bucket per connection (burst 200, 100 frames/s) answered with `rate_limited` naming the message; >20 protocol errors close only that socket. The parser rejects bad magic, unknown version/opcode, truncated frame, length mismatch, trailing bytes, field overrun, invalid UTF-8/JSON/base64 (dedicated parser tests).
- **Same behaviour:** both decode to one internal object, so nothing behind the codec knows which protocol was used. The server answers in the protocol the client last used; A and B clients chat with each other; the UI has a protocol switch.

| Group | Message type (C=client, S=server) | Fields and meaning |
|---|---|---|
| Session | `auth` (C), `auth.ok` (S) | `token` from login/register; `userId`, `username` of the authenticated user |
| Messages | `message.send` (C) | `id` client UUID (dedup key), `conv`, `iv` (empty = plain text), `ct` (ciphertext or UTF-8 bytes) |
| | `message.ack` (S) | `id`, `conv`, `seq` assigned and stored; `dup`=1 if it was a retry |
| | `message.new` (S) | `id`, `conv`, `sender`, `seq`, `ts` (server time), `iv`, `ct` |
| Sync | `history.sync` (C), `history.done` (S) | `conv`, `after` = last contiguous seq held; reply ends with `last` seq and `count` sent |
| Chats | `conversation.open` (C) | `with` = username; opens or creates the 1-to-1 chat |
| | `group.create` / `group.add` / `group.remove` (C) | `title`, `members`; `conv`, `user` (remove with own name = leave) |
| | `conversation.list`, `conversation.info` (S) | `list` / `c`: id, type, title, `members`, `admins`, `lastSeq`, `firstSeq` (where my history starts), `removed` flag |
| Receipts | `receipt` (C), `receipt.info` (S) | `conv`, `delivered`, `read` = highest seq received / read; `info` adds `user` |
| Liveness | `ping`, `pong` | `ts` for round-trip and dead-connection detection |
| Errors | `error` (S) | `code`, `msg`, `ref` = id of the offending message |

- **How A and B differ:** A is human-readable (field names in every frame), uses base64 for IV/ciphertext (+33%), and is parsed by the native `JSON.parse`; B has no field names (position decides meaning), sends raw bytes, needs the schema to read, and has a fixed 8-byte header that makes truncation and length errors easy to detect. Measured (section 6): B is 26% smaller on the wire, A is faster to encode/decode in JavaScript, end-to-end latency is equal at loopback.

## 4. Reliability (no loss, no duplication)
- Sender generates a UUID per message once; **retries re-send the identical frame** (same id, IV, ciphertext).
- Server **persists before ACK**; `UNIQUE(sender_id, client_msg_id)` makes retries idempotent (duplicate -> ACK with `dup=1`, not re-delivered).
- Per-conversation `seq` (`UNIQUE(conversation_id, seq)`). Client tracks the last **contiguous** seq per conversation and sends `history.sync{after}` automatically after every (re)connect; overlap is deduplicated by id.
- Pending messages are re-sent on reconnect and when an ACK is late (>4 s). Rate-limit rejections name the message and trigger a fast retry.
- **Receipts (ticks + unread):** each member's `delivered_seq` and `read_seq` per conversation are stored on the server (`receipts` table, monotonic, clamped to the conversation's last seq, member-only). Clients send `receipt` automatically (debounced 200 ms) and when the person views the conversation; the server fans out `receipt.info`. UI ticks: sent = server ACK, delivered / read = every other member's device has it / has read it. The unread badge (seq > my `read_seq`) survives reloads and other devices.
- **Dead connections (airplane mode / Wi-Fi off send no FIN, so the socket looks open):** both ends run a heartbeat.
  - *Server:* every 2 s a WebSocket ping frame; any connection that sent nothing (not even a pong) for 6 s is destroyed, the active count drops and `heartbeatDrops` is incremented (about 6-7 s after the phone vanished).
  - *Client:* pings every 2.5 s; no frame for 7 s (or a handshake hanging that long) = dead -> abandon the socket, reconnect, re-authenticate, `history.sync` from the last contiguous seq, re-send pending messages. The browser `online` / tab-visible events call `probe()`, which verifies the connection immediately instead of waiting for the next tick. No manual refresh is ever needed.
- Closed/garbage sockets: errors are isolated per connection (`ws.js` swallows socket errors; bad frames get an `error` reply; >20 errors closes only that socket).
- Verified by tests: silent peer dropped while others stay connected; dark socket reconnects and receives missed messages; lost-ACK retry creates one row; 400-message burst over the rate limit arrives complete and ordered; restart keeps accounts and history.

## 5. Additional functionality (graded features: **registration + persistent storage** and **group chat**; encryption is an optional extra)
**Registration + persistent storage**
- *What:* accounts, login, full history from any device, nothing lost on a server restart.
- *How (main decision):* scrypt-hashed passwords with a per-user salt (never plain text); HMAC-signed 7-day tokens; SQLite stores users, conversations, members, messages and receipts; the server **persists before it ACKs**.
- *Limits:* no password reset or e-mail verification; token kept in the browser's localStorage; a single SQLite file (no replication); no account deletion.

**Group chat**
- *What:* any user creates a group and becomes its admin; **only admins add members (or remove others); any member can leave** (Members > Leave group, two taps); every member gets each message exactly once, including after being offline.
- *How (main decision):* **one stored copy of each message per conversation** with a per-conversation `seq`; each member has their own cursor, so offline members catch up by `history.sync`. Membership is checked on every send and history request; a member added later sees history only from the join point; group messages never enter one-to-one chats.
- *Leaving:* a member who leaves loses access immediately (sends and history requests are rejected) and their device forgets the group's local data. If the **last admin leaves** (or is removed), the longest-standing member is promoted, so a group never has no admin. Re-added members see history only from the new join point.
- *Limits:* one admin role only; no message deletion/editing; a member who leaves or is removed keeps what they already received; leaving does not rotate the passphrase of an encrypted group.

**Optional symmetric E2EE (extra, off by default)**
- *Optional by design:* a conversation without a passphrase is plain text (`iv` empty, `ct` = UTF-8 bytes), readable on every device, also over plain HTTP. Setting a passphrase (Key button) turns encryption on for that conversation on that device; the key dialog can also turn it off again. Encrypted and plain messages can coexist (each carries its own marker, `iv` empty or not); the UI shows a lock on encrypted ones and a warning on plain ones inside an encrypted chat.
- *Cipher:* AES-256-GCM in the client. Key = PBKDF2-SHA256(passphrase, salt `csen503|<conversationId>`, 250k iterations), non-extractable. Fresh random 96-bit IV per message. AAD = `conv|messageId|sender`, so ciphertext cannot be replayed into another conversation or re-attributed. The server stores/relays only ciphertext (tested: DB rows contain no plaintext; tampering, wrong key and wrong AAD all fail). `npm start -- --log-messages` prints what the server sees: `PLAINTEXT "..."` or `ENCRYPTED ... ct=...`.
- *Limits:* the passphrase is shared out of band (prototype-grade key distribution); the server still sees metadata (who, when, size); removing a member does not rotate the key; the passphrase is kept in `sessionStorage` for the tab session; a plain message in an encrypted chat is possible (flagged in the UI).

**Operations / monitoring**
- `npm start` (scripts/run.js) detects the LAN IP, creates/renews a self-signed certificate valid for it (openssl), starts the server, prints phone URLs and the Windows Firewall hint.
- `/metrics` (JSON) and the stand-alone live page `/monitor` (linked from the chat site's tab bar, refreshes every second): active connections, users online, messages/s, bytes/s, duplicates dropped, protocol errors, auth failures, rate-limit hits, dead peers dropped, per-protocol frame counts, recent events.

## 6. Performance evaluation (loopback, one machine - NOT Wi-Fi; re-run on the demo setup)
Method: warm-up, 5 trials per configuration (interleaved), raw rows in `experiments/results/*.csv`, medians of per-trial medians. Latency = sender `send()` to recipient decrypted text, same process clock.

| Metric | Result (5 trials) |
|---|---|
| Protocol A JSON vs B binary, 256 B payload, 300 msgs/trial | wire bytes per message sender->server: **A 515, B 380** (B 26% smaller). Median e2e latency 0.73 ms (A) vs 0.77 ms (B); p95 1.76 vs 1.43 ms: not meaningfully different at loopback. Serialization (micro-benchmark): A encode 2.6 us / decode 2.3 us; B 6.1 / 7.7 us - **B is smaller but slower to (de)serialize in JavaScript**. 0 messages lost. |
| Encrypted vs plaintext (same runs) | AES-GCM adds ~0.2 ms median e2e latency (A: 0.51 -> 0.73 ms; B: 0.54 -> 0.77 ms) and 28-36 B on the wire. AES-GCM alone: 16 us / 36 us / 455 us encrypt for 64 B / 1 KB / 16 KB; PBKDF2 key derivation ~30-45 ms once per conversation. |
| Scalability, group, each client 20 msg/s x 100, JSON | clients 2 / 3 / 4 / 8: median latency **1.1 / 1.5 / 2.0 / 2.7 ms**, p95 2.6 / 2.9 / 5.8 / 8.5 ms; deliveries/s 39 / 118 / 237 / 1098; **0 lost** in every trial. |
| TCP vs UDP echo, 1000 packets at 500 pps | RTT median 0.03-0.04 ms for both at 64/512/1024 B; loss 0% both. On loopback UDP cannot lose packets, so this says nothing about Wi-Fi (re-run with `--host <laptop-ip>`). |
| Dead-peer detection (silent TCP peer, production timings, 1 run) | dropped after **5.8 s**, active-connection count -1, healthy clients unaffected. |

Limitations: **loopback only; Wi-Fi measurements (near vs far, phones) still to be run**; sub-millisecond values are dominated by timer/GC noise; client and server share one machine; no CPU measurement.

## 7. Not implemented
- Native Android client and web-vs-native comparison; WebRTC P2P mode; the TCP/UDP experiment is a CLI runner, not a web page.
- No TURN/STUN, no message editing/deletion, no password reset.
