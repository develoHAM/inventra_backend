import type { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.schema';
import { buildRateLimitSettings } from './rate-limit-settings';

describe('buildRateLimitSettings (the one place .env becomes limits)', () => {
  const values: Partial<Env> = {
    RATE_LIMIT_PREFIX: 'inventra-rl',
    RATE_LIMIT_REQUESTS_PER_MINUTE: 100,
    RATE_LIMIT_SENDS_PER_MINUTE: 3,
    SIGN_IN_FAILURES_PER_ADDRESS: 10,
    SIGN_IN_FAILURES_PER_EMAIL_AND_ADDRESS: 11,
    SIGN_IN_FAILURES_PER_EMAIL: 100,
    PROOF_FAILURES_PER_ACCOUNT: 5,
  };
  const config = {
    get: jest.fn((key: keyof Env) => values[key]),
  } as unknown as ConfigService<Env, true>;

  it('maps each value into its field', () => {
    expect(buildRateLimitSettings(config)).toStrictEqual({
      keyPrefix: 'inventra-rl',
      requestsPerMinute: 100,
      sendsPerMinute: 3,
      signInFailuresPerAddress: 10,
      signInFailuresPerEmailAndAddress: 11,
      signInFailuresPerEmail: 100,
      proofFailuresPerAccount: 5,
    });
  });
});
