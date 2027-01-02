import {
  type ExecutionContext,
  Inject,
  Logger,
  Module,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Reflector } from '@nestjs/core';
import type { ThrottlerModuleOptions } from '@nestjs/throttler';
import Redis from 'ioredis';
import type { RedisOptions } from 'ioredis';
import { Pool } from 'tarn';
import type { Env } from '../config/env.schema';
import { callerAddress } from './caller-address';
import { FailOpenThrottlerStorage } from './fail-open-throttler.storage';
import { PasswordAttemptsService } from './password-attempts.service';
import {
  RATE_LIMIT_REDIS,
  RATE_LIMIT_REDIS_POOL,
  RATE_LIMIT_SETTINGS,
  REDIS_COMMAND_TIMEOUT_MS,
  REDIS_CONNECT_TIMEOUT_MS,
  REDIS_POOL_SIZE,
  REDIS_POOL_WAIT_MS,
  REQUEST_WINDOW_MS,
} from './rate-limit.constants';
import {
  buildRateLimitSettings,
  type RateLimitSettings,
} from './rate-limit-settings';
import {
  type PooledConnection,
  RedisTransactionService,
} from './redis-transaction.service';
import { SENDS_MESSAGES_KEY } from './sends-messages.decorator';

const connectionLogger = new Logger('RateLimitRedis');

/**
 * A connection to the rate-limit Redis: its own instance, never BullMQ's
 * (that one must never drop a key; this one drops the counters closest to
 * expiring when its memory is full).
 *
 * Fails fast: with no offline queue a command fails at once while
 * disconnected, and one with no answer within the timeout fails too. What a
 * failure means is up to each user (the password counters answer 503).
 */
function openRateLimitRedis(
  config: ConfigService<Env, true>,
  options: RedisOptions,
): Redis {
  const redis = new Redis({
    host: config.get('RATE_LIMIT_REDIS_HOST', { infer: true }),
    port: config.get('RATE_LIMIT_REDIS_PORT', { infer: true }),
    password: config.get('RATE_LIMIT_REDIS_PASSWORD', { infer: true }),
    enableOfflineQueue: false,
    connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
    commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
    ...options,
  });
  redis.on('error', (error: NodeJS.ErrnoException) => {
    // nothing listening on localhost: Node gives a code and an empty message
    const reason = error.message || error.code;
    connectionLogger.error(`Rate-limit Redis connection: ${reason}`);
  });
  return redis;
}

/**
 * The shared client, for single commands. Not awaited at startup: ioredis
 * connects, and reconnects, on its own.
 */
export function buildRateLimitRedis(config: ConfigService<Env, true>): Redis {
  return openRateLimitRedis(config, {});
}

/**
 * Connections for transactions, each lent to one at a time and opened when
 * first needed. They never reconnect: a new connection wouldn't have the
 * WATCH, so EXEC would save without checking. A dropped or failed one is
 * closed here, and the next transaction gets a fresh one.
 */
export function buildRateLimitRedisPool(
  config: ConfigService<Env, true>,
): Pool<PooledConnection> {
  return new Pool<PooledConnection>({
    create: async () => {
      const redis = openRateLimitRedis(config, {
        lazyConnect: true,
        retryStrategy: () => null,
      });
      await redis.connect();
      return { redis: redis, failed: false };
    },
    validate: (connection) =>
      !connection.failed && connection.redis.status === 'ready',
    destroy: (connection) => connection.redis.disconnect(),
    min: 0,
    max: REDIS_POOL_SIZE,
    acquireTimeoutMillis: REDIS_POOL_WAIT_MS,
    // Redis down: fail at once with the cause, instead of retrying until the
    // wait runs out
    propagateCreateError: true,
  });
}

/**
 * The two request limits, for ThrottlerModule in AppModule:
 * - `default`: every request, by account or address (RateLimitGuard decides);
 * - `sending`: the routes marked @SendsMessages(), a second and stricter
 *   count, always by address: signing in must not give more emails to send.
 */
export function buildThrottlerOptions(
  settings: RateLimitSettings,
  storage: FailOpenThrottlerStorage,
  reflector: Reflector,
): ThrottlerModuleOptions {
  return {
    storage: storage,
    throttlers: [
      {
        name: 'default',
        ttl: REQUEST_WINDOW_MS,
        limit: settings.requestsPerMinute,
      },
      {
        name: 'sending',
        ttl: REQUEST_WINDOW_MS,
        limit: settings.sendsPerMinute,
        skipIf: (context: ExecutionContext) =>
          !reflector.getAllAndOverride<boolean | undefined>(
            SENDS_MESSAGES_KEY,
            [context.getHandler(), context.getClass()],
          ),
        getTracker: (request: { ip?: string }) =>
          `address:${callerAddress(request.ip)}`,
      },
    ],
  };
}

@Module({
  providers: [
    {
      provide: RATE_LIMIT_SETTINGS,
      inject: [ConfigService],
      useFactory: buildRateLimitSettings,
    },
    {
      provide: RATE_LIMIT_REDIS,
      inject: [ConfigService],
      useFactory: buildRateLimitRedis,
    },
    {
      provide: RATE_LIMIT_REDIS_POOL,
      inject: [ConfigService],
      useFactory: buildRateLimitRedisPool,
    },
    RedisTransactionService,
    PasswordAttemptsService,
    FailOpenThrottlerStorage,
  ],
  exports: [
    RATE_LIMIT_SETTINGS,
    PasswordAttemptsService,
    FailOpenThrottlerStorage, // ThrottlerModule, in AppModule
  ],
})
export class RateLimitModule implements OnApplicationShutdown {
  constructor(
    @Inject(RATE_LIMIT_REDIS) private readonly redis: Redis,
    @Inject(RATE_LIMIT_REDIS_POOL)
    private readonly pool: Pool<PooledConnection>,
  ) {}

  /** On app.close(): close every connection, whatever state it's in. */
  async onApplicationShutdown(): Promise<void> {
    await this.pool.destroy(); // waits for the transactions still running
    this.redis.disconnect();
  }
}
