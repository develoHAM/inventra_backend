import { Inject, Logger, Module, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import type { Env } from '../config/env.schema';
import { PasswordAttemptsService } from './password-attempts.service';
import {
  RATE_LIMIT_REDIS,
  RATE_LIMIT_SETTINGS,
  REDIS_COMMAND_TIMEOUT_MS,
} from './rate-limit.constants';
import { buildRateLimitSettings } from './rate-limit-settings';

/**
 * The client of the rate-limit Redis: its own instance, never BullMQ's (that
 * one must never drop a key; this one drops the counters closest to expiring
 * when its memory is full).
 *
 * Fails fast: with no offline queue a command fails at once while
 * disconnected, and one with no answer within the timeout fails too. Not
 * awaited at startup: ioredis connects (and reconnects) on its own, and
 * until then each user decides what a failure means (the password counters
 * answer 503).
 */
export function buildRateLimitRedis(config: ConfigService<Env, true>): Redis {
  const redis = new Redis({
    host: config.get('RATE_LIMIT_REDIS_HOST', { infer: true }),
    port: config.get('RATE_LIMIT_REDIS_PORT', { infer: true }),
    password: config.get('RATE_LIMIT_REDIS_PASSWORD', { infer: true }),
    enableOfflineQueue: false,
    commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
  });
  const logger = new Logger('RateLimitRedis');
  redis.on('error', (error: Error) => {
    logger.error(`Rate-limit Redis connection: ${error.message}`);
  });
  return redis;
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
    PasswordAttemptsService,
  ],
  exports: [RATE_LIMIT_SETTINGS, RATE_LIMIT_REDIS, PasswordAttemptsService],
})
export class RateLimitModule implements OnApplicationShutdown {
  constructor(@Inject(RATE_LIMIT_REDIS) private readonly redis: Redis) {}

  /** On app.close(): close the socket, whatever state it's in. */
  onApplicationShutdown(): void {
    this.redis.disconnect();
  }
}
