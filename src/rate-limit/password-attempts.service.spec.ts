import { Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type Redis from 'ioredis';
import type { ChainableCommander } from 'ioredis';
import { PasswordAttemptsService } from './password-attempts.service';
import type { RateLimitSettings } from './rate-limit-settings';
import type { RedisTransactionService } from './redis-transaction.service';

type Work = (redis: Redis, transaction: ChainableCommander) => Promise<unknown>;

describe('PasswordAttemptsService (wrong-password counters)', () => {
  /** What Redis holds: a missing key reads as null, -2 left, like the real one. */
  let stored: Record<string, { count: number; remainingMs: number }>;
  /** Every write queued in a transaction, e.g. ['incr', key]. */
  let writes: unknown[][];
  let run: jest.Mock;
  let del: jest.Mock;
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
    stored = {};
    writes = [];
    const redis = {
      get: (key: string) =>
        Promise.resolve(key in stored ? String(stored[key].count) : null),
      pttl: (key: string) =>
        Promise.resolve(key in stored ? stored[key].remainingMs : -2),
    };
    const queue =
      (command: string) =>
      (...args: unknown[]) =>
        writes.push([command, ...args]);
    const transaction = {
      incr: queue('incr'),
      decr: queue('decr'),
      del: queue('del'),
      pexpire: queue('pexpire'),
    };
    run = jest.fn((_watchedKeys: string[], work: Work) =>
      work(
        redis as unknown as Redis,
        transaction as unknown as ChainableCommander,
      ),
    );
    del = jest.fn().mockResolvedValue(2);
    service = new PasswordAttemptsService(
      { run: run } as unknown as RedisTransactionService,
      { del: del } as unknown as Redis,
      settings,
    );
    logError = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => {
    logError.mockRestore();
  });

  const watchedKeys = () => (run.mock.calls as [string[], Work][])[0][0];

  describe('reserveSignIn', () => {
    it('watches the address, email + address and email counters', async () => {
      await service.reserveSignIn('jane@acme.com', '203.0.113.9');

      expect(run).toHaveBeenCalledTimes(1);
      expect(watchedKeys()).toEqual([addressKey, pairKey, emailKey]);
    });

    it('nothing full → counts on every counter; a new one starts its window, the others keep theirs', async () => {
      stored = {
        [addressKey]: { count: 3, remainingMs: 40_000 },
        [emailKey]: { count: 37, remainingMs: 5_000_000 },
      };

      await expect(
        service.reserveSignIn('jane@acme.com', '203.0.113.9'),
      ).resolves.toBeUndefined();

      expect(writes).toEqual([
        ['incr', addressKey],
        ['incr', pairKey],
        ['pexpire', pairKey, 86_400_000],
        ['incr', emailKey],
      ]);
    });

    it('the very first attempt starts all three windows: 1 minute, 24 hours, 24 hours', async () => {
      await service.reserveSignIn('jane@acme.com', '203.0.113.9');

      expect(writes.filter(([command]) => command === 'pexpire')).toEqual([
        ['pexpire', addressKey, 60_000],
        ['pexpire', pairKey, 86_400_000],
        ['pexpire', emailKey, 86_400_000],
      ]);
    });

    it('one below the limit still gets through', async () => {
      stored = {
        [addressKey]: { count: 9, remainingMs: 40_000 },
        [pairKey]: { count: 9, remainingMs: 5_000_000 },
        [emailKey]: { count: 99, remainingMs: 5_000_000 },
      };

      await expect(
        service.reserveSignIn('jane@acme.com', '203.0.113.9'),
      ).resolves.toBeUndefined();
    });

    it.each([
      ['address', addressKey, 10],
      ['email + address', pairKey, 10],
      ['email', emailKey, 100],
    ])(
      'the %s counter full → 429 with the wait rounded up, and NOTHING counted',
      async (_name, key, limit) => {
        stored = { [key]: { count: limit, remainingMs: 35_001 } };

        await expect(
          service.reserveSignIn('jane@acme.com', '203.0.113.9'),
        ).rejects.toMatchObject({
          name: 'RateLimitedError',
          message: 'Too many sign-in attempts',
          retryAfterSeconds: 36,
        });
        expect(writes).toEqual([]);
        expect(logError).not.toHaveBeenCalled();
      },
    );

    it('two counters full → the longer wait', async () => {
      stored = {
        [addressKey]: { count: 10, remainingMs: 20_000 },
        [pairKey]: { count: 10, remainingMs: 7_200_000 },
      };

      await expect(
        service.reserveSignIn('jane@acme.com', '203.0.113.9'),
      ).rejects.toMatchObject({ retryAfterSeconds: 7200 });
    });

    it('a full counter in its last millisecond still refuses (0 left is not "allowed")', async () => {
      stored = { [addressKey]: { count: 10, remainingMs: 0 } };

      await expect(
        service.reserveSignIn('jane@acme.com', '203.0.113.9'),
      ).rejects.toMatchObject({
        name: 'RateLimitedError',
        retryAfterSeconds: 1,
      });
    });

    it('a full counter with no expiry gets one, so it can never lock anyone out for good', async () => {
      stored = { [emailKey]: { count: 100, remainingMs: -1 } };

      await expect(
        service.reserveSignIn('jane@acme.com', '203.0.113.9'),
      ).rejects.toMatchObject({ retryAfterSeconds: 86_400 });
      expect(writes).toEqual([['pexpire', emailKey, 86_400_000]]);
    });

    it('counts the caller by its normalized address (IPv4-mapped IPv6 → IPv4)', async () => {
      await service.reserveSignIn('jane@acme.com', '::ffff:203.0.113.9');

      expect(watchedKeys()).toEqual([addressKey, pairKey, emailKey]);
    });
  });

  describe('giveBackSignIn (a right password)', () => {
    it('takes one off the address and email counters and deletes the email + address one', async () => {
      stored = {
        [addressKey]: { count: 4, remainingMs: 40_000 },
        [pairKey]: { count: 2, remainingMs: 5_000_000 },
        [emailKey]: { count: 38, remainingMs: 5_000_000 },
      };

      await expect(
        service.giveBackSignIn('jane@acme.com', '203.0.113.9'),
      ).resolves.toBeUndefined();

      expect(writes).toEqual([
        ['decr', addressKey],
        ['decr', emailKey],
        ['del', pairKey],
      ]);
      expect(watchedKeys()).toEqual([addressKey, emailKey]);
    });

    it('a counter at 1 is deleted rather than left at 0', async () => {
      stored = {
        [addressKey]: { count: 1, remainingMs: 40_000 },
        [emailKey]: { count: 1, remainingMs: 5_000_000 },
      };

      await service.giveBackSignIn('jane@acme.com', '203.0.113.9');

      expect(writes).toEqual([
        ['del', addressKey],
        ['del', emailKey],
        ['del', pairKey],
      ]);
    });

    it('a counter that expired meanwhile stays gone: never created, never below zero', async () => {
      stored = { [emailKey]: { count: 5, remainingMs: 5_000_000 } };

      await service.giveBackSignIn('jane@acme.com', '203.0.113.9');

      expect(writes).toEqual([
        ['decr', emailKey],
        ['del', pairKey],
      ]);
    });
  });

  describe('cancelSignIn / cancelProof (the password was never judged)', () => {
    it('a sign-in takes one off all three counters: earlier wrong guesses stay, also on email + address', async () => {
      stored = {
        [addressKey]: { count: 4, remainingMs: 40_000 },
        [pairKey]: { count: 2, remainingMs: 5_000_000 },
        [emailKey]: { count: 38, remainingMs: 5_000_000 },
      };

      await expect(
        service.cancelSignIn('jane@acme.com', '203.0.113.9'),
      ).resolves.toBeUndefined();

      expect(writes).toEqual([
        ['decr', addressKey],
        ['decr', pairKey],
        ['decr', emailKey],
      ]);
      expect(watchedKeys()).toEqual([addressKey, pairKey, emailKey]);
    });

    it('a proof takes one off the account', async () => {
      stored = { [proofKey]: { count: 3, remainingMs: 120_000 } };

      await expect(service.cancelProof('account-1')).resolves.toBeUndefined();

      expect(writes).toEqual([['decr', proofKey]]);
    });

    it.each<[string, () => Promise<void>]>([
      [
        'cancelSignIn',
        () => service.cancelSignIn('jane@acme.com', '203.0.113.9'),
      ],
      ['cancelProof', () => service.cancelProof('account-1')],
    ])(
      '%s with Redis down too → still resolves, so the first failure is the one reported; logs the cause, never who it was',
      async (_name, call) => {
        run.mockRejectedValue(new Error('Command timed out'));

        await expect(call()).resolves.toBeUndefined();

        expect(logError).toHaveBeenCalledTimes(1);
        const line = String((logError.mock.calls as unknown[][])[0][0]);
        expect(line).toContain('Command timed out');
        expect(line).not.toMatch(/jane|203\.0\.113\.9|account-1/);
      },
    );
  });

  describe('reserveProof / giveBackProof ("prove it\'s you")', () => {
    it('one counter per account: 5 wrong in 15 minutes', async () => {
      await expect(service.reserveProof('account-1')).resolves.toBeUndefined();

      expect(watchedKeys()).toEqual([proofKey]);
      expect(writes).toEqual([
        ['incr', proofKey],
        ['pexpire', proofKey, 900_000],
      ]);
    });

    it('the 6th → 429 Too many password attempts', async () => {
      stored = { [proofKey]: { count: 5, remainingMs: 120_000 } };

      await expect(service.reserveProof('account-1')).rejects.toMatchObject({
        name: 'RateLimitedError',
        message: 'Too many password attempts',
        retryAfterSeconds: 120,
      });
    });

    it('a right password takes one off', async () => {
      stored = { [proofKey]: { count: 3, remainingMs: 120_000 } };

      await service.giveBackProof('account-1');

      expect(writes).toEqual([['decr', proofKey]]);
    });
  });

  describe('Redis down, too slow, or every try lost', () => {
    const cases: [string, () => Promise<void>, string][] = [
      [
        'reserveSignIn',
        () => service.reserveSignIn('jane@acme.com', '203.0.113.9'),
        'Sign-in is temporarily unavailable',
      ],
      [
        'giveBackSignIn',
        () => service.giveBackSignIn('jane@acme.com', '203.0.113.9'),
        'Sign-in is temporarily unavailable',
      ],
      [
        'reserveProof',
        () => service.reserveProof('account-1'),
        'Password check is temporarily unavailable',
      ],
      [
        'giveBackProof',
        () => service.giveBackProof('account-1'),
        'Password check is temporarily unavailable',
      ],
    ];

    it.each(cases)(
      '%s refuses with a 503 and logs the cause, never who it was',
      async (_name, call, message) => {
        run.mockRejectedValue(new Error('Command timed out'));

        await expect(call()).rejects.toMatchObject({
          name: 'UnavailableError',
          message: message,
        });

        expect(logError).toHaveBeenCalledTimes(1);
        const line = String((logError.mock.calls as unknown[][])[0][0]);
        expect(line).toContain('Command timed out');
        expect(line).not.toMatch(/jane|203\.0\.113\.9|account-1/);
      },
    );
  });

  describe("clearAfterReset (the owner's way back in)", () => {
    it("deletes the email counter and this address's email + address counter, in one command", async () => {
      await expect(
        service.clearAfterReset('jane@acme.com', '203.0.113.9'),
      ).resolves.toBeUndefined();

      expect(del.mock.calls).toEqual([[emailKey, pairKey]]);
      expect(run).not.toHaveBeenCalled(); // nothing to read, so nothing to watch
    });

    it('Redis unreachable → still resolves (the reset is what matters) and logs once', async () => {
      del.mockRejectedValue(new Error('Connection is closed.'));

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

    const keys = [
      ...run.mock.calls.flatMap((call) => (call as [string[]])[0]),
      ...writes.map((write) => write[1] as string),
      ...(del.mock.calls as string[][]).flat(),
    ];
    expect(keys.length).toBeGreaterThan(10);
    for (const key of keys) {
      expect(key.startsWith('rl:')).toBe(true);
      expect(key).not.toContain('jane@acme.com');
    }
  });
});
