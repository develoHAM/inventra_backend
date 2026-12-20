import type { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.schema';

/** How much each caller may do, and the prefix every rate-limit key starts with. */
export interface RateLimitSettings {
  keyPrefix: string;
  requestsPerMinute: number;
  sendsPerMinute: number;
  signInFailuresPerAddress: number;
  signInFailuresPerEmailAndAddress: number;
  signInFailuresPerEmail: number;
  proofFailuresPerAccount: number;
}

/** The one place the environment's text becomes the limits (validated by env.schema). */
export function buildRateLimitSettings(
  config: ConfigService<Env, true>,
): RateLimitSettings {
  return {
    keyPrefix: config.get('RATE_LIMIT_PREFIX', { infer: true }),
    requestsPerMinute: config.get('RATE_LIMIT_REQUESTS_PER_MINUTE', {
      infer: true,
    }),
    sendsPerMinute: config.get('RATE_LIMIT_SENDS_PER_MINUTE', { infer: true }),
    signInFailuresPerAddress: config.get('SIGN_IN_FAILURES_PER_ADDRESS', {
      infer: true,
    }),
    signInFailuresPerEmailAndAddress: config.get(
      'SIGN_IN_FAILURES_PER_EMAIL_AND_ADDRESS',
      { infer: true },
    ),
    signInFailuresPerEmail: config.get('SIGN_IN_FAILURES_PER_EMAIL', {
      infer: true,
    }),
    proofFailuresPerAccount: config.get('PROOF_FAILURES_PER_ACCOUNT', {
      infer: true,
    }),
  };
}
