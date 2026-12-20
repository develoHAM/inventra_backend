import { callerAddress } from './caller-address';

describe('callerAddress (one caller, one address, however it is written)', () => {
  it('keeps an IPv4 address as it is', () => {
    expect(callerAddress('203.0.113.9')).toBe('203.0.113.9');
  });

  it('reads an IPv4-mapped IPv6 address as the IPv4 it carries', () => {
    expect(callerAddress('::ffff:203.0.113.9')).toBe('203.0.113.9');
  });

  it('groups IPv6 by its /64: one device usually holds the whole block', () => {
    expect(callerAddress('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(callerAddress('2001:db8:1:2:bbbb::2')).toBe('2001:db8:1:2::/64');
  });

  it('keeps two different /64 blocks apart', () => {
    expect(callerAddress('2001:db8:1:3::1')).not.toBe(
      callerAddress('2001:db8:1:2::1'),
    );
  });

  it.each([undefined, ''])(
    'calls a missing address (%p) "unknown"',
    (missing) => {
      expect(callerAddress(missing)).toBe('unknown');
    },
  );
});
