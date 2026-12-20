import { normalizeIp } from '@nestjs/throttler';

/**
 * The address a caller is counted by. The throttler's own normalization, so
 * the request limits and the password counters agree on who is who:
 * - IPv4 as it is; an IPv4-mapped IPv6 address (`::ffff:203.0.113.9`) as the
 *   IPv4 it carries;
 * - other IPv6 as its /64 (`2001:db8:1:2::/64`): one device usually holds
 *   the whole block and could otherwise pick a fresh address per request.
 * A missing address (a closed socket) is `'unknown'`.
 */
export function callerAddress(ip: string | undefined): string {
  if (ip === undefined || ip === '') {
    return 'unknown';
  }
  return normalizeIp(ip);
}
