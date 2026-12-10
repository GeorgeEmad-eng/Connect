/** Find this machine's LAN IPv4 addresses (the ones phones on the same Wi-Fi can reach), best guess first. */
import { networkInterfaces } from 'node:os';

const VIRTUAL = /vmware|virtualbox|vbox|vethernet|hyper-v|wsl|docker|loopback|bluetooth|tailscale|zerotier|vpn|tap|tun/i;
const isPrivate = (a) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a);

/** @returns {{name:string, address:string}[]} */
export function lanIPv4() {
  const out = [];
  for (const [name, list] of Object.entries(networkInterfaces()))
    for (const i of list ?? []) if (i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.')) out.push({ name, address: i.address, score: (isPrivate(i.address) ? 0 : 2) + (VIRTUAL.test(name) ? 1 : 0) });
  return out.sort((a, b) => a.score - b.score).map(({ name, address }) => ({ name, address }));
}
