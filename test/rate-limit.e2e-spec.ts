import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash, randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import { AppModule } from '../src/app.module';
import { PasswordAttemptsService } from '../src/rate-limit/password-attempts.service';
import {
  RATE_LIMIT_REDIS,
  RATE_LIMIT_SETTINGS,
} from '../src/rate-limit/rate-limit.constants';
import type { RateLimitSettings } from '../src/rate-limit/rate-limit-settings';
import { RedisTransactionService } from '../src/rate-limit/redis-transaction.service';

/**
 * The rate limits against the real rate-limit Redis (docker compose service
 * `redis-rate-limit`): the only place WATCH and EXEC really race.
 * Small limits keep the cases short, and a fresh key prefix per run means
 * no run sees another's counts (Redis keeps some for a day).
 */
describe('Rate limits (e2e)', () => {
  let app: INestApplication;
  let attempts: PasswordAttemptsService;
  let redis: Redis;

  const TEST_SETTINGS: RateLimitSettings = {
    keyPrefix: `inventra-test-rl-${randomUUID()}`,
    requestsPerMinute: 50,
    sendsPerMinute: 3,
    signInFailuresPerAddress: 4,
    signInFailuresPerEmailAndAddress: 3,
    signInFailuresPerEmail: 6,
    proofFailuresPerAccount: 2,
  };

  const emailHash = (email: string) =>
    createHash('sha256').update(email).digest('hex');
  const addressKey = (address: string) =>
    `${TEST_SETTINGS.keyPrefix}:pw:address:${address}`;
  const pairKey = (email: string, address: string) =>
    `${TEST_SETTINGS.keyPrefix}:pw:pair:${emailHash(email)}:${address}`;
  const emailKey = (email: string) =>
    `${TEST_SETTINGS.keyPrefix}:pw:email:${emailHash(email)}`;
  const proofKey = (accountId: string) =>
    `${TEST_SETTINGS.keyPrefix}:pw:proof:${accountId}`;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(RATE_LIMIT_SETTINGS)
      .useValue(TEST_SETTINGS)
      .compile();

    app = moduleRef.createNestApplication();
    await app.init();

    attempts = app.get(PasswordAttemptsService);
    redis = app.get<Redis>(RATE_LIMIT_REDIS);
    // the client isn't awaited at startup; these cases need it connected
    if (redis.status !== 'ready') {
      await new Promise((resolve) => redis.once('ready', resolve));
    }
  });

  afterAll(async () => {
    await app.close();
  });

  describe('PasswordAttemptsService on the real Redis', () => {
    const raceEmail = 'race@e2e.test';
    const raceAddress = '203.0.113.20';

    it('20 wrong guesses at once against a limit of 3: exactly 3 get through', async () => {
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, () =>
          attempts.reserveSignIn(raceEmail, raceAddress),
        ),
      );

      const allowed = results.filter((result) => result.status === 'fulfilled');
      const refused = results.filter(
        (result) =>
          result.status === 'rejected' &&
          (result.reason as Error).name === 'RateLimitedError',
      );
      expect(allowed).toHaveLength(3);
      expect(refused).toHaveLength(17);

      expect(await redis.get(pairKey(raceEmail, raceAddress))).toBe('3');
      const pairTtl = await redis.pttl(pairKey(raceEmail, raceAddress));
      expect(pairTtl).toBeGreaterThan(0);
      expect(pairTtl).toBeLessThanOrEqual(86_400_000);
    });

    it('100 addresses guessing at one email at once, limit 6: exactly 6 get through, and nobody gets a 503', async () => {
      const email = 'many-addresses@e2e.test';

      const results = await Promise.allSettled(
        Array.from({ length: 100 }, (_, index) =>
          attempts.reserveSignIn(email, `198.51.100.${index + 1}`),
        ),
      );

      const outcomes = results.map((result) =>
        result.status === 'fulfilled'
          ? 'allowed'
          : (result.reason as Error).name,
      );
      expect(outcomes.filter((name) => name === 'allowed')).toHaveLength(6);
      expect(
        outcomes.filter((name) => name === 'RateLimitedError'),
      ).toHaveLength(94);
      expect(await redis.get(emailKey(email))).toBe('6');
    });

    it('the address counter lives a minute at most', async () => {
      const addressTtl = await redis.pttl(addressKey(raceAddress));

      expect(addressTtl).toBeGreaterThan(0);
      expect(addressTtl).toBeLessThanOrEqual(60_000);
    });

    it('a refused attempt counts nothing: the email counter stays at 3', async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        await expect(
          attempts.reserveSignIn(raceEmail, raceAddress),
        ).rejects.toMatchObject({
          name: 'RateLimitedError',
          message: 'Too many sign-in attempts',
        });
      }

      expect(await redis.get(emailKey(raceEmail))).toBe('3');
    });

    it('the wait is the longest full counter, in whole seconds', async () => {
      const refusal = (await attempts
        .reserveSignIn(raceEmail, raceAddress)
        .catch((caught: unknown) => caught)) as {
        name: string;
        retryAfterSeconds: number;
      };

      expect(refusal.name).toBe('RateLimitedError');
      // the email + address counter (24 h) is the full one
      expect(refusal.retryAfterSeconds).toBeGreaterThan(60);
      expect(refusal.retryAfterSeconds).toBeLessThanOrEqual(86_400);
    });

    it('a right password gives back: address and email go down, the email + address counter is gone', async () => {
      const email = 'give-back@e2e.test';
      const address = '203.0.113.23';
      await attempts.reserveSignIn(email, address);
      await attempts.reserveSignIn(email, address);

      await attempts.giveBackSignIn(email, address);

      expect(await redis.get(addressKey(address))).toBe('1');
      expect(await redis.get(emailKey(email))).toBe('1');
      expect(await redis.exists(pairKey(email, address))).toBe(0);
      // subtracting keeps the expiry
      expect(await redis.pttl(addressKey(address))).toBeGreaterThan(0);
    });

    it('the proof counter: 2 wrong, then refused, and it lives 15 minutes at most', async () => {
      const accountId = `proof-${randomUUID()}`;
      await attempts.reserveProof(accountId);
      await attempts.reserveProof(accountId);

      await expect(attempts.reserveProof(accountId)).rejects.toMatchObject({
        name: 'RateLimitedError',
        message: 'Too many password attempts',
      });
      const proofTtl = await redis.pttl(proofKey(accountId));
      expect(proofTtl).toBeGreaterThan(0);
      expect(proofTtl).toBeLessThanOrEqual(900_000);
    });

    it('a give-back never creates a key (the counter expired meanwhile)', async () => {
      const accountId = `proof-${randomUUID()}`;
      await attempts.reserveProof(accountId);
      await redis.del(proofKey(accountId)); // as if its window just ended

      await attempts.giveBackProof(accountId);

      expect(await redis.exists(proofKey(accountId))).toBe(0);
    });

    it('a counter that expires between the read and EXEC: read again, and no key without an expiry is left', async () => {
      const key = `${TEST_SETTINGS.keyPrefix}:expires-midway`;
      await redis.set(key, '2', 'PX', 50);
      const countsRead: (string | null)[] = [];

      await app
        .get(RedisTransactionService)
        .run([key], async (connection, transaction) => {
          const count = await connection.get(key);
          countsRead.push(count);
          if (count !== null) {
            await new Promise((resolve) => setTimeout(resolve, 150));
            transaction.decr(key); // on a gone key: -1, forever
          }
        });

      expect(countsRead).toEqual(['2', null]);
      expect(await redis.exists(key)).toBe(0);
    });

    it("a reset clears the email counter and its own address's email + address counter, not another address's", async () => {
      const email = 'reset@e2e.test';
      await attempts.reserveSignIn(email, '203.0.113.21');
      await attempts.reserveSignIn(email, '203.0.113.22');

      await attempts.clearAfterReset(email, '203.0.113.21');

      expect(await redis.exists(emailKey(email))).toBe(0);
      expect(await redis.exists(pairKey(email, '203.0.113.21'))).toBe(0);
      expect(await redis.get(pairKey(email, '203.0.113.22'))).toBe('1');
      // the address counters aren't the email's: they stay
      expect(await redis.get(addressKey('203.0.113.21'))).toBe('1');
    });
  });
});
