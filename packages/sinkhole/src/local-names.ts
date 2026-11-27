/**
 * Names that belong to the local network. They are forwarded to the router or LAN DNS the PC was
 * using before install, never to the public upstream, so LAN hosts and router pages keep working
 * and private names do not leak to Quad9.
 */

const LOCAL_SUFFIXES = ['.local', '.lan', '.home.arpa', '.internal'];

function isPrivateIPv4(octets: readonly number[]): boolean {
  const [a, b] = octets;
  if (a === undefined || b === undefined) return false;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

/**
 * Reverse PTR for a private IPv4 address. A full address has four labels, which are reversed
 * before the in-addr.arpa suffix. Partial zones are not classified here.
 */
function isPrivateReverseV4(name: string): boolean {
  const suffix = '.in-addr.arpa';
  if (!name.endsWith(suffix)) return false;
  const labels = name.slice(0, -suffix.length).split('.');
  if (labels.length !== 4) return false;
  const octets = labels.reverse().map((label) => Number(label));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false;
  return isPrivateIPv4(octets);
}

/**
 * Reverse PTR for a unique-local (fc00::/7) or link-local (fe80::/10) IPv6 address. The reverse
 * name lists the nibbles from last to first, so the first address nibble is the last label before
 * ip6.arpa.
 */
function isLocalReverseV6(name: string): boolean {
  const suffix = '.ip6.arpa';
  if (!name.endsWith(suffix)) return false;
  const labels = name.slice(0, -suffix.length).split('.');
  const n = labels.length;
  if (n < 4) return false;
  const first = labels[n - 1];
  const second = labels[n - 2];
  if (first === 'f' && (second === 'c' || second === 'd')) return true;
  if (first === 'f' && second === 'e' && ['8', '9', 'a', 'b'].includes(labels[n - 3] ?? '')) return true;
  return false;
}

/** True when a query name should go to the local forwarders. */
export function isLocal(qname: string): boolean {
  const name = qname.toLowerCase().replace(/\.$/, '');
  if (name === '') return false;
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  if (!name.includes('.')) return true;
  if (LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
  return isPrivateReverseV4(name) || isLocalReverseV6(name);
}
