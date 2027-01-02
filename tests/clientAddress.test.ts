import { describe, expect, it } from 'vitest';
import { createTrustedProxyMatcher, effectiveClientIp, LOOPBACK_ADDRESSES, trustedProxyRangeError } from '../src/server/clientAddress.js';

describe('createTrustedProxyMatcher', () => {
  it('accepts configured addresses and CIDR ranges, including mapped IPv4 sockets', () => {
    const trusted = createTrustedProxyMatcher(['127.0.0.1', '10.20.30.0/24', '2001:db8::/48']);
    expect(trusted('127.0.0.1')).toBe(true);
    expect(trusted('::ffff:127.0.0.1')).toBe(true);
    expect(trusted('10.20.30.40')).toBe(true);
    expect(trusted('2001:db8::1')).toBe(true);
  });

  it('trusts only the verified direct platform peer within a link-local network', () => {
    const trusted = createTrustedProxyMatcher(['169.254.10.10']);
    expect(trusted('::ffff:169.254.10.10')).toBe(true);
    expect(trusted('169.254.10.11')).toBe(false);
  });

  it('rejects every unlisted peer, including private and link-local addresses', () => {
    const trusted = createTrustedProxyMatcher(['10.20.30.5']);
    expect(trusted('10.20.30.6')).toBe(false);
    expect(trusted('172.16.0.1')).toBe(false);
    expect(trusted('192.168.1.1')).toBe(false);
    expect(trusted('169.254.10.10')).toBe(false);
    expect(trusted('fd00::1')).toBe(false);
    expect(trusted('fe80::1')).toBe(false);
    expect(trusted(undefined)).toBe(false);
  });

  it.each(['0.0.0.0/0', '::/0', '192.0.2.1/00'])('rejects unrestricted %s', (entry) => {
    expect(() => createTrustedProxyMatcher([entry])).toThrow('must not trust all addresses');
  });

  it('reports malformed addresses and CIDR prefixes', () => {
    expect(trustedProxyRangeError('not-an-ip')).toContain('valid IPv4 or IPv6');
    expect(trustedProxyRangeError('10.0.0.1/33')).toContain('between 1 and 32');
    expect(trustedProxyRangeError('2001:db8::/129')).toContain('between 1 and 128');
    expect(trustedProxyRangeError('10.0.0.1/24')).toBeUndefined();
  });
});

describe('effectiveClientIp', () => {
  const trusted = createTrustedProxyMatcher(['127.0.0.1', '10.0.0.5']);

  it('keys on the socket address when no proxy is trusted', () => {
    expect(effectiveClientIp(0, trusted, '8.8.8.8', '1.2.3.4')).toBe('8.8.8.8');
  });

  it('uses the proxied address only when an allowlisted proxy is the direct peer', () => {
    expect(effectiveClientIp(1, trusted, '127.0.0.1', '1.2.3.4')).toBe('1.2.3.4');
    expect(effectiveClientIp(1, trusted, '10.0.0.5', '1.2.3.4')).toBe('1.2.3.4');
  });

  it('ignores forged forwarding from an unlisted private client', () => {
    expect(effectiveClientIp(1, trusted, '10.0.0.6', '1.2.3.4')).toBe('10.0.0.6');
  });

  it('falls back to unknown when nothing is known', () => {
    expect(effectiveClientIp(0, trusted, undefined, undefined)).toBe('unknown');
    expect(effectiveClientIp(1, trusted, '8.8.8.8', '1.2.3.4')).toBe('8.8.8.8');
  });
});

describe('LOOPBACK_ADDRESSES', () => {
  it('contains the addresses the admin routes test against', () => {
    expect(LOOPBACK_ADDRESSES.has('127.0.0.1')).toBe(true);
    expect(LOOPBACK_ADDRESSES.has('::1')).toBe(true);
    expect(LOOPBACK_ADDRESSES.has('::ffff:127.0.0.1')).toBe(true);
  });
});
