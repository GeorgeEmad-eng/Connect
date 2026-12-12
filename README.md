# Connect - CSEN 503 Real-Time Messaging System

A laptop runs the server; phones open the chat as a web page on the same Wi-Fi.
No installs beyond **Node.js 22.5 or newer** (https://nodejs.org, LTS). There are **no npm packages** to download.

## Quick start (3 steps)

1. **Start the server**
   - **Windows:** double-click **`start.bat`**  (or in PowerShell, inside this folder: `npm start`)
   - **macOS / Linux:** `./start.sh`  (or `npm start`)
2. **Read the banner** it prints, for example:
   ```
   This computer :  https://localhost:8080
   Phones (Wi-Fi):  https://192.168.1.6:8080
   ```
3. **Open the "Phones" address on each phone** (same Wi-Fi) and accept the certificate warning once
   (Chrome: *Advanced > Proceed*. Safari: *Show Details > visit this website*).

The launcher does the hard parts automatically: it finds your Wi-Fi IP, creates a self-signed HTTPS certificate for it
(phones only allow encryption on HTTPS), renews the certificate when your IP changes, and warns you if Windows Firewall may block phones.
To stop: press **Ctrl+C** (or close the window).

> HTTPS needs `openssl`. On Windows install **Git for Windows** (https://git-scm.com) once; it includes openssl.
> Without openssl the server still starts over plain HTTP: chat works normally, only the *optional* encryption is unavailable on phones (browsers allow encryption only on HTTPS).

### Launcher options
```
npm start -- --port 9000        another port
npm start -- --http             plain HTTP, no certificate
npm start -- --ip 192.168.1.6   force the address used in the certificate / banner
npm start -- --db my.db         another database file (default data/chat.db)
npm start -- --log-messages     print every relayed message as the SERVER sees it (PLAINTEXT or ENCRYPTED ciphertext)
npm start -- --no-lab           do not open the TCP/UDP echo ports 9101/9102
npm run cert                    only create/refresh the certificate
npm run start:plain             bare server, configured with environment variables (below)
```
Environment variables (advanced): `PORT`, `HOST`, `DB_FILE`, `TLS_CERT`, `TLS_KEY`, `RATE_LIMIT` (frames/s per connection, default 100), `HEARTBEAT_MS` (server ping interval, default 2000), `IDLE_MS` (silence after which a connection is dropped, default 6000), `LOG_MESSAGES=1`, `LAB=0`, `CERT_DIR`.

## Using the app
1. Create an account on each device (username 3-24 chars, password 8+).
2. **New chat** (pick a user) or **New group** (name + members); the creator is the group's admin.
3. Chat right away: **encryption is optional**, and a chat without it is plain text readable on every device. To encrypt a conversation, every member presses **Key** and types the **same passphrase** (needs the `https://` address). It never leaves the browser. Encrypted messages show a lock; a device without the passphrase sees them as locked, and **Key** can turn encryption off again.
4. Chat. Ticks on your messages (like WhatsApp):
   - `🕓` sending  ·  `✓` sent (server saved it)  ·  `✓✓` delivered (the other device has it)  ·  blue `✓✓` read
   - In groups, `✓✓` appears when **every** other member has it, and blue when **every** member has read it.
5. The unread badge counts only messages you have not read. It is stored on the server, so it survives reloads and works across your devices.
   A message counts as read only when the conversation is open, the tab is in view, and every message in it is readable.
6. Header dropdown: switch between **Protocol A (JSON)** and **B (binary)**; both interoperate.
7. **Monitor ↗** (in the tab bar) opens the **live server monitor page** in a new tab: `https://<laptop-ip>:8080/monitor`. It shows active connections, users online, messages/s, bytes/s, counters and recent events, refreshes every second without a reload, and has a *Back to chat* link. Open it on the laptop screen during the demo. The raw numbers are also at `/metrics` (JSON). **Lab** tab: round-trip time from this device.

### Groups: who may do what
| | Admin | Regular member |
|---|---|---|
| Send / read messages | yes | yes |
| **Add members** (Members > pick people) | **yes** | no (the button only shows who is in the group) |
| Remove another member | yes | no |
| **Leave the group** (Members > Leave group, tap twice) | yes | **yes** |

If the only admin leaves, the member who has been in the group longest becomes admin automatically. After leaving, the group disappears from your list and you can no longer read or send in it; an admin can add you back (you then see messages from that moment on).

## If something does not work
| Symptom | Fix |
|---|---|
| Phone page never loads (timeout) | Windows Firewall: run once in an **Administrator** PowerShell: `netsh advfirewall firewall add rule name="Connect chat" dir=in action=allow protocol=TCP localport=8080 profile=private,public`. Also set the Wi-Fi network profile to *Private*, and turn off router *AP/Client isolation* (or use your phone's hotspot). |
| Certificate warning on the phone | Expected (self-signed). Accept it once per device. If it says the name does not match, your IP changed: restart the server (it renews the certificate). |
| "Encryption unavailable" when pressing Key | You opened the page over plain `http://`. Chatting works; to use encryption open the `https://` address from the banner. |
| `Port 8080 is already in use` | Another server window is open. Close it, or `npm start -- --port 9000`. |
| `Node.js ... is too old` | Install Node.js 22.5+ from nodejs.org. |
| A message shows "Encrypted: tap Key to read" | Someone turned encryption on. Press **Key** and enter the conversation's passphrase (same on all members). |
| Phone shows "reconnecting" after airplane mode | Normal: it reconnects and syncs by itself within a few seconds of the network returning. The server drops a vanished phone from the connection count after about 6 s. |
| Wrong IP in the banner (VPN/virtual adapters) | `npm start -- --ip <your Wi-Fi IPv4 from ipconfig>` |
| Reset everything | Stop the server, delete `data/chat.db*`, start again. |

## Tests and experiments
```bash
npm test                        # 40 tests: codecs, E2EE, optional encryption, dead-connection detection, auth, reconnect sync, dedup, groups (leave / admin-only add / admin handover), receipts, persistence, rate limit, launcher, UI smoke test
npm run bench:protocols         # JSON vs binary, AES-GCM vs plaintext  -> experiments/results/protocols.csv
npm run bench:scale             # 2/3/4/8 clients                       -> scalability.csv
npm run bench:crypto            # AES-GCM micro-benchmark               -> crypto.csv
npm run bench:transport         # TCP vs UDP echo                       -> tcp_vs_udp.csv
# against the real server, ideally from a second computer on the Wi-Fi:
node --no-warnings experiments/bench.js protocols --url http://<laptop-ip>:8080     # start the server with --http for this
node --no-warnings experiments/bench.js transport --host <laptop-ip>
```
(Benchmarks over HTTPS with a self-signed certificate need `$env:NODE_TLS_REJECT_UNAUTHORIZED="0"` in PowerShell, or `export NODE_TLS_REJECT_UNAUTHORIZED=0`. A benchmark run on the server's own laptop is loopback, not Wi-Fi.)

## Layout
```
start.bat / start.sh   one-click launchers          scripts/run.js   launcher (IP, certificate, banner)
shared/protocols.js    both application protocols    shared/e2ee.js   AES-256-GCM + PBKDF2
shared/client.js       ChatClient: reconnect, retry, dedup, cursor sync, E2EE, receipts, unread
server/                ws.js (RFC 6455) db.js auth.js service.js metrics.js lab.js net.js index.js
client/                mobile-friendly web UI (no build step): index.html + app.js (chat), monitor.html + monitor.js (live monitor page), styles.css, logo.jpg, icon.png
experiments/           bench.js, lib.js, results/*.csv       tests/   node:test suites
docs/DESIGN.md         design document (source for the 3-page report)
```

## Honest scope
Implemented and tested: accounts, persistent history, group chat, two protocols, optional E2EE, heartbeat-based dead-connection detection (server and client), read/delivered receipts, metrics, TCP/UDP experiment, one-command launcher.
Graded additional features (declared in `docs/DESIGN.md`): registration + persistent storage, and group chat. E2EE is an optional extra.
**Not verified:** the web UI and the Windows launcher (`start.bat`, firewall hint) are covered by automated tests (including a UI smoke test that runs `app.js` against a simulated page) but have not been seen on real phones or a Windows machine; layout, look and airplane-mode recovery in a real phone browser still need a manual dry run before the demo.
**Not implemented:** native Android client (the web-vs-native comparison is incomplete; the Lab tab gives the web half), WebRTC P2P mode / Architecture Lab. See `docs/DESIGN.md`.
