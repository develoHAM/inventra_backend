import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import type Redis from 'ioredis';
import { RATE_LIMIT_REDIS } from './rate-limit.constants';

type ThrottlerRecord = Awaited<ReturnType<ThrottlerStorage['increment']>>;

/**
 * Where the request limits count: the library's Redis storage, on our shared
 * client. Redis unreachable or slow → the request goes through: a counter
 * that is down must not take the whole API with it. (The password counters
 * do the opposite, and refuse.)
 */
@Injectable()
export class FailOpenThrottlerStorage implements ThrottlerStorage {
  private readonly logger = new Logger(FailOpenThrottlerStorage.name);
  private readonly storage: ThrottlerStorageRedisService;

  constructor(@Inject(RATE_LIMIT_REDIS) redis: Redis) {
    this.storage = new ThrottlerStorageRedisService(redis);
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerRecord> {
    try {
      return await this.storage.increment(
        key,
        ttl,
        limit,
        blockDuration,
        throttlerName,
      );
    } catch (error) {
      // Only why: never the key (it holds an account or an address).
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Rate-limit Redis failed while counting a request; let through: ${reason}`,
      );
      return {
        totalHits: 0,
        timeToExpire: 0,
        isBlocked: false,
        timeToBlockExpire: 0,
      };
    }
  }
}
