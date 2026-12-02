import { isIP } from 'node:net';

const MAPPED_V4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

/**
 * One spelling per address, as Python's str(ipaddress.ip_address()): IPv4 as written (leading zeros are not an
 * address), IPv6 compressed and lower-case. The one difference: an IPv4-mapped IPv6 address (::ffff:a.b.c.d) is
 * stored as a.b.c.d, where Python keeps the mapped spelling. Anything else (a port, "unknown", a zone id) is null.
 */
export function canonicalIp(raw: string | undefined): string | null {
  if (!raw) return null;
  const version = isIP(raw);
  if (version === 4) return raw;
  if (version !== 6 || raw.includes('%')) return null;
  const v4 = MAPPED_V4.exec(raw)?.[1];
  if (v4 && isIP(v4) === 4) return v4; // stored as plain IPv4, one spelling for both families of the same client
  return new URL(`http://[${raw}]`).hostname.slice(1, -1);
}

/**
 * The client: Fastify's req.ip (per TRUST_PROXY: the socket, the n-th X-Forwarded-For entry from the right for a hop
 * count, the first untrusted entry for an IP/CIDR list, or the leftmost entry when every hop is trusted),
 * in canonical form. A malformed value falls back to the socket peer, so a bad header never mints its own bucket.
 */
export function clientIp(req: { ip: string; socket: { remoteAddress?: string } }): string | null {
  const peer = req.socket.remoteAddress;
  return canonicalIp(req.ip) ?? canonicalIp(peer) ?? peer ?? null;
}
