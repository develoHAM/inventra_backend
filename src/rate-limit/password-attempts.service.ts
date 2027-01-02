import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type Redis from 'ioredis';
import type { ChainableCommander } from 'ioredis';
import {
  RateLimitedError,
  UnavailableError,
} from '../common/errors/domain-errors';
import { callerAddress } from './caller-address';
import {
  PROOF_WINDOW_MS,
  RATE_LIMIT_REDIS,
  RATE_LIMIT_SETTINGS,
  SIGN_IN_ADDRESS_WINDOW_MS,
  SIGN_IN_EMAIL_AND_ADDRESS_WINDOW_MS,
  SIGN_IN_EMAIL_WINDOW_MS,
} from './rate-limit.constants';
import type { RateLimitSettings } from './rate-limit-settings';
import { RedisTransactionService } from './redis-transaction.service';

/** One counter to check and count: its key, how many it allows, over how long. */
interface Counter {
  key: string;
  limit: number;
  windowMs: number;
}

/**
 * Wrong passwords, counted in the rate-limit Redis: at sign-in by address,
 * email + address and email; at "prove it's you" by account. Reserve BEFORE
 * looking anything up (a blocked caller costs nothing, and an unknown email
 * counts like a known one); then, unless the password was wrong, give back
 * (it was right) or cancel (nobody could tell: the database or argon2 failed).
 *
 * Redis unreachable or slow: a reserve or a give-back refuses with
 * UnavailableError (letting everything through would give unlimited
 * guessing to anyone who can disrupt Redis); a cancel and clearing after a
 * reset only log (the first failure, or the reset, is what matters, and the
 * counters expire on their own).
 */
@Injectable()
export class PasswordAttemptsService {
  private readonly logger = new Logger(PasswordAttemptsService.name);

  constructor(
    private readonly transactions: RedisTransactionService,
    @Inject(RATE_LIMIT_REDIS) private readonly redis: Redis,
    @Inject(RATE_LIMIT_SETTINGS) private readonly settings: RateLimitSettings,
  ) {}

  async reserveSignIn(email: string, ip: string): Promise<void> {
    const keys = this.signInKeys(email, ip);
    await this.reserve(
      [
        {
          key: keys.address,
          limit: this.settings.signInFailuresPerAddress,
          windowMs: SIGN_IN_ADDRESS_WINDOW_MS,
        },
        {
          key: keys.pair,
          limit: this.settings.signInFailuresPerEmailAndAddress,
          windowMs: SIGN_IN_EMAIL_AND_ADDRESS_WINDOW_MS,
        },
        {
          key: keys.email,
          limit: this.settings.signInFailuresPerEmail,
          windowMs: SIGN_IN_EMAIL_WINDOW_MS,
        },
      ],
      'Too many sign-in attempts',
      'Sign-in is temporarily unavailable',
    );
  }

  /** A right password: its count comes back, and this address starts over on this email. */
  async giveBackSignIn(email: string, ip: string): Promise<void> {
    const keys = this.signInKeys(email, ip);
    await this.giveBack(
      [keys.address, keys.email],
      [keys.pair],
      'Sign-in is temporarily unavailable',
    );
  }

  /**
   * The password was never judged: one less on all three counters. Unlike a
   * right password it proves nothing, so earlier wrong guesses stay.
   */
  async cancelSignIn(email: string, ip: string): Promise<void> {
    const keys = this.signInKeys(email, ip);
    await this.cancel([keys.address, keys.pair, keys.email]);
  }

  async reserveProof(accountId: string): Promise<void> {
    await this.reserve(
      [
        {
          key: this.proofKey(accountId),
          limit: this.settings.proofFailuresPerAccount,
          windowMs: PROOF_WINDOW_MS,
        },
      ],
      'Too many password attempts',
      'Password check is temporarily unavailable',
    );
  }

  async giveBackProof(accountId: string): Promise<void> {
    await this.giveBack(
      [this.proofKey(accountId)],
      [],
      'Password check is temporarily unavailable',
    );
  }

  async cancelProof(accountId: string): Promise<void> {
    await this.cancel([this.proofKey(accountId)]);
  }

  /**
   * After a completed password reset: the owner's way back in. The email's
   * counter, and the email + address counter of the address the reset came
   * from; the counters other addresses (an attacker's) filled stay.
   */
  async clearAfterReset(email: string, ip: string): Promise<void> {
    const keys = this.signInKeys(email, ip);
    try {
      // one command, with nothing read first: no transaction needed
      await this.redis.del(keys.email, keys.pair);
    } catch (error) {
      this.logRedisFailure(
        'clearing the sign-in counters after a reset',
        error,
      );
    }
  }

  private signInKeys(
    email: string,
    ip: string,
  ): { address: string; pair: string; email: string } {
    const address = callerAddress(ip);
    // hashed: Redis never holds a list of the emails people tried
    const emailHash = createHash('sha256').update(email).digest('hex');
    const prefix = this.settings.keyPrefix;
    return {
      address: `${prefix}:pw:address:${address}`,
      pair: `${prefix}:pw:pair:${emailHash}:${address}`,
      email: `${prefix}:pw:email:${emailHash}`,
    };
  }

  private proofKey(accountId: string): string {
    return `${this.settings.keyPrefix}:pw:proof:${accountId}`;
  }

  private async reserve(
    counters: Counter[],
    refusedMessage: string,
    unavailableMessage: string,
  ): Promise<void> {
    let waitMs: number;
    try {
      waitMs = await this.transactions.run(
        counters.map((counter) => counter.key),
        (redis, transaction) =>
          this.countUnlessFull(counters, redis, transaction),
      );
    } catch (error) {
      this.logRedisFailure('counting a password attempt', error);
      throw new UnavailableError(unavailableMessage);
    }

    if (waitMs > 0) {
      throw new RateLimitedError(refusedMessage, Math.ceil(waitMs / 1000));
    }
  }

  /**
   * The rule, run inside a transaction. If any counter is full, count nothing
   * (a refused attempt must not push another counter towards its limit) and
   * return the longest wait in ms; otherwise count on every one and return 0.
   */
  private async countUnlessFull(
    counters: Counter[],
    redis: Redis,
    transaction: ChainableCommander,
  ): Promise<number> {
    const current = await Promise.all(
      counters.map(async (counter) => {
        const [count, remainingMs] = await Promise.all([
          redis.get(counter.key),
          redis.pttl(counter.key),
        ]);
        return {
          ...counter,
          count: Number(count ?? 0),
          remainingMs: remainingMs,
        };
      }),
    );

    const full = current.filter((counter) => counter.count >= counter.limit);
    if (full.length > 0) {
      const waits = full.map((counter) => {
        if (counter.remainingMs === -1) {
          // full with no expiry would lock forever: give it its window
          transaction.pexpire(counter.key, counter.windowMs);
          return counter.windowMs;
        }
        return Math.max(counter.remainingMs, 1); // in its last ms: still full
      });
      return Math.max(...waits);
    }

    for (const counter of current) {
      transaction.incr(counter.key);
      if (counter.count === 0) {
        transaction.pexpire(counter.key, counter.windowMs);
      }
    }
    return 0;
  }

  private async giveBack(
    subtractKeys: string[],
    deleteKeys: string[],
    unavailableMessage: string,
  ): Promise<void> {
    try {
      await this.subtractOne(subtractKeys, deleteKeys);
    } catch (error) {
      this.logRedisFailure('giving a password attempt back', error);
      throw new UnavailableError(unavailableMessage);
    }
  }

  /** Never throws: the caller is about to report the failure that came first. */
  private async cancel(keys: string[]): Promise<void> {
    try {
      await this.subtractOne(keys, []);
    } catch (error) {
      this.logRedisFailure('cancelling a password attempt', error);
    }
  }

  /** One less on each of `subtractKeys`; `deleteKeys` go entirely. */
  private async subtractOne(
    subtractKeys: string[],
    deleteKeys: string[],
  ): Promise<void> {
    await this.transactions.run(subtractKeys, async (redis, transaction) => {
      const counts = await Promise.all(
        subtractKeys.map((key) => redis.get(key)),
      );
      subtractKeys.forEach((key, index) => {
        const count = Number(counts[index] ?? 0);
        if (count > 1) {
          transaction.decr(key); // keeps the expiry
        } else if (count === 1) {
          transaction.del(key);
        }
        // 0: it expired meanwhile. DECR would create it at -1, without an
        // expiry: a free guess, for good.
      });
      for (const key of deleteKeys) {
        transaction.del(key);
      }
    });
  }

  /** Only what failed and why: never the email, the address or the account. */
  private logRedisFailure(doing: string, error: unknown): void {
    const reason = error instanceof Error ? error.message : String(error);
    this.logger.error(`Rate-limit Redis failed while ${doing}: ${reason}`);
  }
}
