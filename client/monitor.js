/* Live server monitor page: polls GET /metrics once a second and re-renders, no reload needed.
   Server values are written with textContent / numeric SVG points only (never as HTML). */
const $ = (id) => document.getElementById(id);
const hist = { conns: [], mps: [] };
const fmtBytes = (n) => (n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B');
const fmtDur = (s) => (s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`);
const clock = (t) => new Date(t).toLocaleTimeString();
const num = (x) => (Number.isFinite(x) ? x : 0);

function spark(svg, data, color) {
  const w = 300, h = 70, max = Math.max(1, ...data), step = w / 59;
  const pts = data.map((v, i) => `${((60 - data.length + i) * step).toFixed(1)},${(h - 4 - (v / max) * (h - 10)).toFixed(1)}`).join(' ');
  svg.innerHTML = `<polyline fill="none" stroke="${color}" stroke-width="2" points="${pts}"/><text x="4" y="12" fill="currentColor" font-size="10" opacity=".6">max ${max}</text>`;
}

let lastOk = 0;
async function tick() {
  try {
    const m = await (await fetch('/metrics', { cache: 'no-store' })).json();
    const r = m.rates ?? {}, c = m.counters ?? {}, bp = m.byProtocol ?? { json: {}, bin: {} };
    lastOk = Date.now(); $('dot').className = 'dot'; $('liveTxt').textContent = 'live · updated ' + clock(lastOk);
    $('active').textContent = num(m.activeConnections); $('online').textContent = num(m.online);
    $('mps').textContent = num(r.messagesInPerSec); $('dps').textContent = num(r.messagesDeliveredPerSec);
    $('bin').textContent = fmtBytes(num(r.bytesInPerSec)); $('bout').textContent = fmtBytes(num(r.bytesOutPerSec));
    $('up').textContent = fmtDur(num(m.uptimeSec)); $('mem').textContent = num(m.process?.rssMB) + ' MB';
    hist.conns.push(num(m.activeConnections)); hist.mps.push(num(r.messagesInPerSec));
    for (const k of Object.keys(hist)) if (hist[k].length > 60) hist[k].shift();
    spark($('s1'), hist.conns, '#29d3e8'); spark($('s2'), hist.mps, '#f59a23');
    const rows = [['Connections (total)', c.connectionsTotal], ['Messages received', c.messagesIn], ['Deliveries', c.messagesDelivered], ['Duplicates dropped', c.duplicatesRejected],
      ['Bytes in', fmtBytes(num(c.bytesIn))], ['Bytes out', fmtBytes(num(c.bytesOut))], ['Protocol errors', c.protocolErrors], ['Dead peers dropped', c.heartbeatDrops],
      ['Auth failures', c.authFailures], ['Rate-limited', c.rateLimited], ['Frames A (JSON)', bp.json?.framesIn], ['Frames B (binary)', bp.bin?.framesIn]];
    $('counters').replaceChildren(...rows.map(([k, v]) => { const d = document.createElement('div'), a = document.createElement('span'), b = document.createElement('strong'); a.textContent = k; b.textContent = String(v ?? 0); d.append(a, b); return d; }));
    $('events').textContent = (m.recentEvents ?? []).slice(-12).reverse().map((e) => `${clock(e.t)}  ${String(e.kind).padEnd(10)} ${e.detail ?? ''}`).join('\n') || 'no events yet';
  } catch {
    $('dot').className = 'dot bad'; $('liveTxt').textContent = lastOk ? 'server unreachable (last update ' + clock(lastOk) + ')' : 'server unreachable';
  }
}
tick(); setInterval(tick, 1000);
