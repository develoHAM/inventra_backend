import type { ConfigService } from '@nestjs/config';
import type Redis from 'ioredis';
import type { Env } from '../config/env.schema';
import { buildRateLimitRedis, RateLimitModule } from './rate-limit.module';

describe('RateLimitModule', () => {
  describe('buildRateLimitRedis (the client of the rate-limit Redis)', () => {
    const values: Partial<Env> = {
      RATE_LIMIT_REDIS_HOST: 'rate-limit.internal',
      RATE_LIMIT_REDIS_PORT: 6390,
      RATE_LIMIT_REDIS_PASSWORD: 'rl-password',
    };
    const config = {
      get: jest.fn((key: keyof Env) => values[key]),
    } as unknown as ConfigService<Env, true>;
    let redis: Redis;

    beforeEach(() => {
      redis = buildRateLimitRedis(config);
    });

    afterEach(() => {
      redis.disconnect();
    });

    it('connects to the rate-limit Redis from the environment, never BullMQ’s', () => {
      expect(redis.options.host).toBe('rate-limit.internal');
      expect(redis.options.port).toBe(6390);
      expect(redis.options.password).toBe('rl-password');
    });

    it('fails fast: no offline queue, a 300 ms command timeout', () => {
      expect(redis.options.enableOfflineQueue).toBe(false);
      expect(redis.options.commandTimeout).toBe(300);
    });

    it('listens for connection errors, so ioredis never prints "Unhandled error event"', () => {
      expect(redis.listenerCount('error')).toBe(1);
    });
  });

  it('closes the client when the app shuts down', () => {
    const redis = { disconnect: jest.fn() };
    const rateLimitModule = new RateLimitModule(redis as unknown as Redis);

    rateLimitModule.onApplicationShutdown();

    expect(redis.disconnect).toHaveBeenCalledTimes(1);
  });
});
