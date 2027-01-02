import { BlockList, isIP } from 'node:net';

/** Loopback addresses as reported by `socket.remoteAddress` (the IPv4-mapped form included). */
export const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

type IpFamily = 'ipv4' | 'ipv6';

function normalizedAddress(address: string): string {
  return address.toLowerCase().replace(/^::ffff:(?=\d{1,3}(?:\.\d{1,3}){3}$)/, '');
}

function parsedProxyRange(entry: string):
  | { address: string; family: IpFamily; prefix?: number }
  | { error: string } {
  const parts = entry.split('/');
  if (parts.length > 2 || parts[0].length === 0) return { error: 'must be an IP address or CIDR range' };

  const address = normalizedAddress(parts[0]);
  const version = isIP(address);
  if (version === 0) return { error: 'must contain a valid IPv4 or IPv6 address' };

  const family = version === 4 ? 'ipv4' : 'ipv6';
  if (parts.length === 1) return { address, family };

  const prefixText = parts[1];
  const maxPrefix = version === 4 ? 32 : 128;
  if (!/^\d+$/.test(prefixText)) return { error: 'must use a numeric CIDR prefix' };
  const prefix = Number(prefixText);
  if (prefix === 0) return { error: 'must not trust all addresses (/0)' };
  if (prefix > maxPrefix) return { error: `must use a CIDR prefix between 1 and ${maxPrefix}` };
  return { address, family, prefix };
}

/** Returns a configuration error for an invalid trusted-proxy entry. */
export function trustedProxyRangeError(entry: string): string | undefined {
  const parsed = parsedProxyRange(entry);
  return 'error' in parsed ? parsed.error : undefined;
}

export type TrustedProxyMatcher = (address: string | undefined) => boolean;

/** Compile the operator's explicit proxy IP/CIDR allowlist into one shared identity predicate. */
export function createTrustedProxyMatcher(entries: readonly string[]): TrustedProxyMatcher {
  const blockList = new BlockList();
  for (const entry of entries) {
    const parsed = parsedProxyRange(entry);
    if ('error' in parsed) throw new Error(`Invalid trusted proxy range '${entry}': ${parsed.error}.`);
    if (parsed.prefix === undefined) blockList.addAddress(parsed.address, parsed.family);
    else blockList.addSubnet(parsed.address, parsed.prefix, parsed.family);
  }

  return (address) => {
    if (!address) return false;
    const normalized = normalizedAddress(address);
    const version = isIP(normalized);
    return version !== 0 && blockList.check(normalized, version === 4 ? 'ipv4' : 'ipv6');
  };
}

/**
 * The client address a request is attributed to. Express' `req.ip` is used only when proxy trust
 * is enabled and the direct socket peer matches the operator's explicit proxy allowlist.
 */
export function effectiveClientIp(
  trustProxyHops: number,
  isTrustedProxy: TrustedProxyMatcher,
  socketAddress: string | undefined,
  proxiedIp: string | undefined
): string {
  return trustProxyHops > 0 && isTrustedProxy(socketAddress) ? (proxiedIp ?? 'unknown') : (socketAddress ?? 'unknown');
}
