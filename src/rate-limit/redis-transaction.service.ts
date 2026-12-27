import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import type { ChainableCommander } from 'ioredis';
import type { Pool } from 'tarn';
import {
  RATE_LIMIT_REDIS_POOL,
  REDIS_TRANSACTION_MAX_TRIES,
  REDIS_TRANSACTION_MAX_WAIT_MS,
} from './rate-limit.constants';

/** A connection the pool lends out; `failed` ones are closed, never lent again. */
export interface PooledConnection {
  redis: Redis;
  failed: boolean;
}

/**
 * Optimistic transactions on Redis: read, decide in TypeScript, write, and
 * have Redis save it only if nothing it was based on changed meanwhile.
 *
 * WATCH and EXEC belong to a connection, and any EXEC on it ends every WATCH.
 * So each try borrows a connection nobody else is using; on a shared one, two
 * transactions would end each other's WATCH and both save.
 */
@Injectable()
export class RedisTransactionService {
  constructor(
    @Inject(RATE_LIMIT_REDIS_POOL)
    private readonly pool: Pool<PooledConnection>,
  ) {}

  /**
   * Runs `work`, saves the writes it queued on `transaction` all together, and
   * resolves with what it returned. If a watched key changed, expired or was
   * deleted since WATCH, nothing is saved and `work` runs again.
   *
   * So `work` must only read with `redis`, queue on `transaction` and return
   * its decision: anything else in it could happen several times. Act on the
   * decision (throw, send, log) after this resolves. Every key it reads
   * belongs in `watchedKeys`.
   *
   * Rejects when Redis fails, or when every try lost.
   */
  async run<Result>(
    watchedKeys: string[],
    work: (redis: Redis, transaction: ChainableCommander) => Promise<Result>,
  ): Promise<Result> {
    for (let tries = 1; tries <= REDIS_TRANSACTION_MAX_TRIES; tries++) {
      if (tries > 1) {
        await this.waitBeforeRetry(tries - 1);
      }
      const connection = await this.pool.acquire().promise;
      try {
        await connection.redis.watch(...watchedKeys);
        const transaction = connection.redis.multi();
        const result = await work(connection.redis, transaction);
        // Also with nothing queued: it confirms that what `work` read was
        // still true, and ends the WATCH before the next borrower.
        const replies = await transaction.exec();
        if (replies !== null) {
          const failure = replies.find(([error]) => error !== null)?.[0];
          if (failure) {
            throw failure;
          }
          return result;
        }
        // null: a watched key changed. Nothing was saved; read again.
      } catch (error) {
        // It may still hold a WATCH, or an answer that never came.
        connection.failed = true;
        throw error;
      } finally {
        this.pool.release(connection);
      }
    }
    throw new Error(
      `The Redis transaction gave up after ${REDIS_TRANSACTION_MAX_TRIES} tries: its keys kept changing`,
    );
  }

  /**
   * Transactions that collide and all retry at once would collide again. A
   * random wait spreads them out, over a longer time the more often they lost.
   */
  private async waitBeforeRetry(triesLost: number): Promise<void> {
    const longestMs = Math.min(2 ** triesLost, REDIS_TRANSACTION_MAX_WAIT_MS);
    await new Promise((resolve) =>
      setTimeout(resolve, Math.random() * longestMs),
    );
  }
}
