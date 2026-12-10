/** Live server metrics: counters, per-second rates, per-protocol breakdown, recent event log. */
export class Metrics {
  constructor() {
    this.startedAt = Date.now();
    this.c = { connectionsTotal: 0, messagesIn: 0, messagesDelivered: 0, duplicatesRejected: 0, bytesIn: 0, bytesOut: 0, protocolErrors: 0, authFailures: 0, rateLimited: 0, heartbeatDrops: 0 };
    this.byProto = { json: { framesIn: 0, bytesIn: 0 }, bin: { framesIn: 0, bytesIn: 0 } };
    this.active = 0;
    this.events = [];
    this.last = { t: Date.now(), messagesIn: 0, messagesDelivered: 0, bytesIn: 0, bytesOut: 0 };
    this.rates = { messagesInPerSec: 0, messagesDeliveredPerSec: 0, bytesInPerSec: 0, bytesOutPerSec: 0 };
    this.timer = setInterval(() => this.#tick(), 1000); this.timer.unref();
  }
  #tick() {
    const now = Date.now(), dt = (now - this.last.t) / 1000 || 1;
    this.rates = {
      messagesInPerSec: +((this.c.messagesIn - this.last.messagesIn) / dt).toFixed(2),
      messagesDeliveredPerSec: +((this.c.messagesDelivered - this.last.messagesDelivered) / dt).toFixed(2),
      bytesInPerSec: Math.round((this.c.bytesIn - this.last.bytesIn) / dt),
      bytesOutPerSec: Math.round((this.c.bytesOut - this.last.bytesOut) / dt),
    };
    this.last = { t: now, messagesIn: this.c.messagesIn, messagesDelivered: this.c.messagesDelivered, bytesIn: this.c.bytesIn, bytesOut: this.c.bytesOut };
  }
  inc(k, n = 1) { this.c[k] += n; }
  frameIn(proto, bytes) { this.c.bytesIn += bytes; this.byProto[proto].framesIn++; this.byProto[proto].bytesIn += bytes; }
  event(kind, detail = '') {
    this.events.push({ t: Date.now(), kind, detail });
    if (this.events.length > 200) this.events.shift();
  }
  snapshot(extra = {}) {
    const m = process.memoryUsage();
    return {
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      activeConnections: this.active,
      counters: { ...this.c }, rates: { ...this.rates }, byProtocol: this.byProto,
      process: { rssMB: +(m.rss / 1048576).toFixed(1), heapUsedMB: +(m.heapUsed / 1048576).toFixed(1) },
      ...extra, recentEvents: this.events.slice(-50),
    };
  }
}
