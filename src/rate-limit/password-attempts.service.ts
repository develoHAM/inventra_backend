import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type Redis from 'ioredis';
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

/**
 * Check every counter and count on all of them, in one step: Redis runs a
 * script whole, before any other command, so two guesses arriving together
 * can't both see "9 of 10".
 * KEYS: the counters. ARGV: limit, window (ms) for each key, in order.
 * Returns 0 (counted on every key) or the wait in ms (nothing counted: a
 * refused attempt must not push another counter towards its limit).
 */
export const RESERVE_SCRIPT = `
local wait = 0
for i, key in ipairs(KEYS) do
  local limit = tonumber(ARGV[i * 2 - 1])
  local count = tonumber(redis.call('GET', key) or '0')
  if count >= limit then
    local ttl = redis.call('PTTL', key)
    if ttl < 1 then
      -- a full counter without an expiry would lock forever: give it one
      ttl = tonumber(ARGV[i * 2])
      redis.call('PEXPIRE', key, ttl)
    end
    if ttl > wait then
      wait = ttl
    end
  end
end
if wait > 0 then
  return wait
end
for i, key in ipairs(KEYS) do
  if redis.call('INCR', key) == 1 then
    redis.call('PEXPIRE', key, ARGV[i * 2])
  end
end
return 0
`;

/**
 * Give counts back. KEYS[1..ARGV[1]]: subtract one, keeping the expiry, never
 * below zero and never creating a key (a counter that expired meanwhile stays
 * gone; a key born without an expiry would never reset). The rest of KEYS:
 * delete.
 */
export const GIVE_BACK_SCRIPT = `
local subtract = tonumber(ARGV[1])
for i, key in ipairs(KEYS) do
  if i <= subtract then
    local count = tonumber(redis.call('GET', key) or '0')
    if count > 1 then
      redis.call('DECR', key)
    elseif count == 1 then
      redis.call('DEL', key)
    end
  else
    redis.call('DEL', key)
  end
end
return 0
`;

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
 * counts like a known one); give back when the password was right.
 *
 * Redis unreachable or slow: a reserve or a give-back refuses with
 * UnavailableError (letting everything through would give unlimited
 * guessing to anyone who can disrupt Redis); clearing after a reset only
 * logs (the reset is what matters, and the counters expire on their own).
 */
@Injectable()
export class PasswordAttemptsService {
  private readonly logger = new Logger(PasswordAttemptsService.name);

  constructor(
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

  /**
   * After a completed password reset: the owner's way back in. The email's
   * counter, and the email + address counter of the address the reset came
   * from; the counters other addresses (an attacker's) filled stay.
   */
  async clearAfterReset(email: string, ip: string): Promise<void> {
    const keys = this.signInKeys(email, ip);
    try {
      await this.runGiveBack([], [keys.email, keys.pair]);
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
      waitMs = Number(
        await this.redis.eval(
          RESERVE_SCRIPT,
          counters.length,
          ...counters.map((counter) => counter.key),
          ...counters.flatMap((counter) => [counter.limit, counter.windowMs]),
        ),
      );
    } catch (error) {
      this.logRedisFailure('counting a password attempt', error);
      throw new UnavailableError(unavailableMessage);
    }

    if (waitMs > 0) {
      throw new RateLimitedError(refusedMessage, Math.ceil(waitMs / 1000));
    }
  }

  private async giveBack(
    subtractKeys: string[],
    deleteKeys: string[],
    unavailableMessage: string,
  ): Promise<void> {
    try {
      await this.runGiveBack(subtractKeys, deleteKeys);
    } catch (error) {
      this.logRedisFailure('giving a password attempt back', error);
      throw new UnavailableError(unavailableMessage);
    }
  }

  private async runGiveBack(
    subtractKeys: string[],
    deleteKeys: string[],
  ): Promise<void> {
    await this.redis.eval(
      GIVE_BACK_SCRIPT,
      subtractKeys.length + deleteKeys.length,
      ...subtractKeys,
      ...deleteKeys,
      subtractKeys.length,
    );
  }

  /** Only what failed and why: never the email, the address or the account. */
  private logRedisFailure(doing: string, error: unknown): void {
    const reason = error instanceof Error ? error.message : String(error);
    this.logger.error(`Rate-limit Redis failed while ${doing}: ${reason}`);
  }
}
