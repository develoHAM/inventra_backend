import { Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type Redis from 'ioredis';
import {
  GIVE_BACK_SCRIPT,
  PasswordAttemptsService,
  RESERVE_SCRIPT,
} from './password-attempts.service';
import type { RateLimitSettings } from './rate-limit-settings';

describe('PasswordAttemptsService (wrong-password counters, one atomic step each)', () => {
  let redis: { eval: jest.Mock };
  let service: PasswordAttemptsService;
  let logError: jest.SpyInstance;

  const settings: RateLimitSettings = {
    keyPrefix: 'rl',
    requestsPerMinute: 100,
    sendsPerMinute: 3,
    signInFailuresPerAddress: 10,
    signInFailuresPerEmailAndAddress: 10,
    signInFailuresPerEmail: 100,
    proofFailuresPerAccount: 5,
  };
  const emailHash = createHash('sha256').update('jane@acme.com').digest('hex');
  const addressKey = 'rl:pw:address:203.0.113.9';
  const pairKey = `rl:pw:pair:${emailHash}:203.0.113.9`;
  const emailKey = `rl:pw:email:${emailHash}`;
  const proofKey = 'rl:pw:proof:account-1';

  beforeEach(() => {
    redis = { eval: jest.fn().mockResolvedValue(0) };
    service = new PasswordAttemptsService(redis as unknown as Redis, settings);
    logError = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => {
    logError.mockRestore();
  });

  /** Every key the service handed to Redis, across all calls. */
  const keysSent = (): string[] =>
    redis.eval.mock.calls.flatMap((call: unknown[]) => {
      const keyCount = call[1] as number;
      return call.slice(2, 2 + keyCount) as string[];
    });

  describe('reserveSignIn', () => {
    it('checks and counts the address, email + address and email counters in one script', async () => {
      await expect(
        service.reserveSignIn('jane@acme.com', '203.0.113.9'),
      ).resolves.toBeUndefined();

      expect(redis.eval).toHaveBeenCalledWith(
        RESERVE_SCRIPT,
        3,
        addressKey,
        pairKey,
        emailKey,
        10,
        60_000,
        10,
        86_400_000,
        100,
        86_400_000,
      );
    });

    it('counts the caller by its normalized address (IPv4-mapped IPv6 → IPv4)', async () => {
      await service.reserveSignIn('jane@acme.com', '::ffff:203.0.113.9');

      expect(redis.eval).toHaveBeenCalledWith(
        RESERVE_SCRIPT,
        3,
        addressKey,
        pairKey,
        emailKey,
        10,
        60_000,
        10,
        86_400_000,
        100,
        86_400_000,
      );
    });

    it('a full counter → 429 Too many sign-in attempts, the wait rounded up to seconds', async () => {
      redis.eval.mockResolvedValue(35_001);

      await expect(
        service.reserveSignIn('jane@acme.com', '203.0.113.9'),
      ).rejects.toMatchObject({
        name: 'RateLimitedError',
        message: 'Too many sign-in attempts',
        retryAfterSeconds: 36,
      });
    });

    it('a wait of exactly 60 s is 60, not 61', async () => {
      redis.eval.mockResolvedValue(60_000);

      await expect(
        service.reserveSignIn('jane@acme.com', '203.0.113.9'),
      ).rejects.toMatchObject({ retryAfterSeconds: 60 });
    });

    it('Redis unreachable or slow → 503 Sign-in is temporarily unavailable, and the cause is logged', async () => {
      redis.eval.mockRejectedValue(new Error('Command timed out'));

      await expect(
        service.reserveSignIn('jane@acme.com', '203.0.113.9'),
      ).rejects.toMatchObject({
        name: 'UnavailableError',
        message: 'Sign-in is temporarily unavailable',
      });
      expect(logError).toHaveBeenCalledTimes(1);
    });
  });

  describe('giveBackSignIn (a right password)', () => {
    it('subtracts from the address and email counters and deletes the email + address one', async () => {
      await expect(
        service.giveBackSignIn('jane@acme.com', '203.0.113.9'),
      ).resolves.toBeUndefined();

      expect(redis.eval).toHaveBeenCalledWith(
        GIVE_BACK_SCRIPT,
        3,
        addressKey,
        emailKey,
        pairKey,
        2,
      );
    });

    it('Redis unreachable → 503 Sign-in is temporarily unavailable', async () => {
      redis.eval.mockRejectedValue(new Error('Connection is closed.'));

      await expect(
        service.giveBackSignIn('jane@acme.com', '203.0.113.9'),
      ).rejects.toMatchObject({
        name: 'UnavailableError',
        message: 'Sign-in is temporarily unavailable',
      });
    });
  });

  describe('reserveProof / giveBackProof ("prove it\'s you")', () => {
    it('one counter per account: 5 wrong in 15 minutes', async () => {
      await expect(service.reserveProof('account-1')).resolves.toBeUndefined();

      expect(redis.eval).toHaveBeenCalledWith(
        RESERVE_SCRIPT,
        1,
        proofKey,
        5,
        900_000,
      );
    });

    it('a full counter → 429 Too many password attempts', async () => {
      redis.eval.mockResolvedValue(120_000);

      await expect(service.reserveProof('account-1')).rejects.toMatchObject({
        name: 'RateLimitedError',
        message: 'Too many password attempts',
        retryAfterSeconds: 120,
      });
    });

    it('Redis unreachable → 503 Password check is temporarily unavailable', async () => {
      redis.eval.mockRejectedValue(new Error('Command timed out'));

      await expect(service.reserveProof('account-1')).rejects.toMatchObject({
        name: 'UnavailableError',
        message: 'Password check is temporarily unavailable',
      });
    });

    it('a right password subtracts from the proof counter', async () => {
      await expect(service.giveBackProof('account-1')).resolves.toBeUndefined();

      expect(redis.eval).toHaveBeenCalledWith(GIVE_BACK_SCRIPT, 1, proofKey, 1);
    });

    it('a give-back with Redis unreachable → 503 Password check is temporarily unavailable', async () => {
      redis.eval.mockRejectedValue(new Error('Connection is closed.'));

      await expect(service.giveBackProof('account-1')).rejects.toMatchObject({
        name: 'UnavailableError',
        message: 'Password check is temporarily unavailable',
      });
    });
  });

  describe('clearAfterReset (the owner’s way back in)', () => {
    it("deletes the email counter and this address's email + address counter", async () => {
      await expect(
        service.clearAfterReset('jane@acme.com', '203.0.113.9'),
      ).resolves.toBeUndefined();

      expect(redis.eval).toHaveBeenCalledWith(
        GIVE_BACK_SCRIPT,
        2,
        emailKey,
        pairKey,
        0,
      );
    });

    it('Redis unreachable → still resolves (the reset is what matters) and logs once', async () => {
      redis.eval.mockRejectedValue(new Error('Connection is closed.'));

      await expect(
        service.clearAfterReset('jane@acme.com', '203.0.113.9'),
      ).resolves.toBeUndefined();
      expect(logError).toHaveBeenCalledTimes(1);
    });
  });

  it('every key carries the prefix, and no key holds the email itself', async () => {
    await service.reserveSignIn('jane@acme.com', '203.0.113.9');
    await service.giveBackSignIn('jane@acme.com', '203.0.113.9');
    await service.reserveProof('account-1');
    await service.giveBackProof('account-1');
    await service.clearAfterReset('jane@acme.com', '203.0.113.9');

    const keys = keysSent();
    expect(keys).toHaveLength(10); // 3 + 3 + 1 + 1 + 2
    for (const key of keys) {
      expect(key.startsWith('rl:')).toBe(true);
      expect(key).not.toContain('jane@acme.com');
    }
  });
});
