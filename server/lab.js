/** Transport-lab echo endpoints: a TCP echo server and a UDP echo server (for the TCP vs UDP experiment). */
import net from 'node:net';
import dgram from 'node:dgram';

export function startLab({ tcpPort = 9101, udpPort = 9102, host = '0.0.0.0' } = {}) {
  const tcp = net.createServer((s) => { s.setNoDelay(true); s.on('error', () => {}); s.pipe(s); });
  const udp = dgram.createSocket('udp4');
  udp.on('message', (msg, rinfo) => udp.send(msg, rinfo.port, rinfo.address));
  udp.on('error', () => {});
  tcp.listen(tcpPort, host); udp.bind(udpPort, host);
  return { tcp, udp, close() { tcp.close(); udp.close(); } };
}
