import { Logger, type ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import Redis from 'ioredis';
import type { Pool } from 'tarn';
import type { Env } from '../config/env.schema';
import { FailOpenThrottlerStorage } from './fail-open-throttler.storage';
import type { RateLimitSettings } from './rate-limit-settings';
import {
  buildRateLimitRedis,
  buildRateLimitRedisPool,
  buildThrottlerOptions,
  RateLimitModule,
} from './rate-limit.module';
import type { PooledConnection } from './redis-transaction.service';
import { SendsMessages } from './sends-messages.decorator';

describe('RateLimitModule', () => {
  const values: Partial<Env> = {
    RATE_LIMIT_REDIS_HOST: 'rate-limit.internal',
    RATE_LIMIT_REDIS_PORT: 6390,
    RATE_LIMIT_REDIS_PASSWORD: 'rl-password',
  };
  const config = {
    get: jest.fn((key: keyof Env) => values[key]),
  } as unknown as ConfigService<Env, true>;
  let connect: jest.SpyInstance;

  beforeEach(() => {
    // no real connection: "connected" means the status says so
    connect = jest
      .spyOn(Redis.prototype, 'connect')
      .mockImplementation(function (this: Redis) {
        this.status = 'ready';
        return Promise.resolve();
      });
  });

  afterEach(() => {
    connect.mockRestore();
  });

  /** What every connection to the rate-limit Redis has in common. */
  const expectRateLimitConnection = (redis: Redis) => {
    // from the environment, never BullMQ's
    expect(redis.options.host).toBe('rate-limit.internal');
    expect(redis.options.port).toBe(6390);
    expect(redis.options.password).toBe('rl-password');
    // fails fast instead of waiting
    expect(redis.options.enableOfflineQueue).toBe(false);
    expect(redis.options.commandTimeout).toBe(300);
    expect(redis.options.connectTimeout).toBe(300);
    // so ioredis never prints "Unhandled error event"
    expect(redis.listenerCount('error')).toBe(1);
  };

  it('buildRateLimitRedis: the shared client, which reconnects on its own', () => {
    const redis = buildRateLimitRedis(config);

    expectRateLimitConnection(redis);
    expect(redis.options.retryStrategy?.(1)).toEqual(expect.any(Number));
  });

  it('logs why a connection failed, also when Node gives a code and no message', () => {
    const logError = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const redis = buildRateLimitRedis(config);

    // what Node raises when nothing listens on localhost
    redis.emit('error', Object.assign(new Error(''), { code: 'ECONNREFUSED' }));
    redis.emit('error', new Error('WRONGPASS invalid password'));

    expect(logError.mock.calls).toEqual([
      ['Rate-limit Redis connection: ECONNREFUSED'],
      ['Rate-limit Redis connection: WRONGPASS invalid password'],
    ]);
    logError.mockRestore();
  });

  describe('buildRateLimitRedisPool (a connection per transaction)', () => {
    let pool: Pool<PooledConnection>;

    beforeEach(() => {
      pool = buildRateLimitRedisPool(config);
    });

    afterEach(async () => {
      await pool.destroy();
    });

    it('opens nothing until a transaction asks', () => {
      expect(connect).not.toHaveBeenCalled();
    });

    it('lends a connected connection that never reconnects (that would lose its WATCH)', async () => {
      const connection = await pool.acquire().promise;

      expectRateLimitConnection(connection.redis);
      expect(connection.redis.status).toBe('ready');
      expect(connection.redis.options.retryStrategy?.(1)).toBeNull();
      expect(connection.failed).toBe(false);
      pool.release(connection);
    });

    it('two transactions at once get two connections; one after the other share one', async () => {
      const first = await pool.acquire().promise;
      const second = await pool.acquire().promise;
      expect(second.redis).not.toBe(first.redis);
      pool.release(second);
      const third = await pool.acquire().promise;

      expect(third.redis).toBe(second.redis);
      pool.release(first);
      pool.release(third);
    });

    it('never lends a failed connection again, even while its status still says ready, and closes it', async () => {
      const failed = await pool.acquire().promise;
      const disconnect = jest.spyOn(failed.redis, 'disconnect');
      failed.failed = true;
      pool.release(failed);

      const next = await pool.acquire().promise;

      expect(next.redis).not.toBe(failed.redis);
      expect(disconnect).toHaveBeenCalledTimes(1);
      pool.release(next);
    });

    it('never lends a connection that dropped while idle', async () => {
      const dropped = await pool.acquire().promise;
      pool.release(dropped);
      dropped.redis.status = 'end';

      const next = await pool.acquire().promise;

      expect(next.redis).not.toBe(dropped.redis);
      pool.release(next);
    });

    it('at most 10 at once: the 11th waits for one to come back', async () => {
      const ten = await Promise.all(
        Array.from({ length: 10 }, () => pool.acquire().promise),
      );
      const eleventh = pool.acquire().promise;
      expect(pool.numPendingAcquires()).toBe(1);

      pool.release(ten[0]);

      expect((await eleventh).redis).toBe(ten[0].redis);
      ten.slice(1).forEach((connection) => pool.release(connection));
      pool.release(await eleventh);
    });

    it('Redis down → fails at once with the cause, after one attempt', async () => {
      connect.mockRejectedValue(new Error('Connection is closed.'));

      await expect(pool.acquire().promise).rejects.toThrow(
        'Connection is closed.',
      );
      expect(connect).toHaveBeenCalledTimes(1);
    });
  });

  describe('buildThrottlerOptions (the request limits)', () => {
    class MailController {
      @SendsMessages()
      send(this: void) {}
      list(this: void) {}
    }
    const contextOf = (handler: () => void) =>
      ({
        getHandler: () => handler,
        getClass: () => MailController,
      }) as unknown as ExecutionContext;

    const settings = {
      requestsPerMinute: 100,
      sendsPerMinute: 3,
    } as RateLimitSettings;
    const storage = {} as FailOpenThrottlerStorage;

    const build = () => {
      const options = buildThrottlerOptions(settings, storage, new Reflector());
      if (Array.isArray(options)) {
        throw new Error('expected the object form');
      }
      return options;
    };

    it('counts in our storage: every request, and the sending routes a second time', () => {
      const options = build();

      expect(options.storage).toBe(storage);
      expect(options.throttlers).toEqual([
        { name: 'default', ttl: 60_000, limit: 100 },
        expect.objectContaining({ name: 'sending', ttl: 60_000, limit: 3 }),
      ]);
    });

    it('the sending limit skips every route not marked @SendsMessages()', () => {
      const sending = build().throttlers[1];

      expect(sending.skipIf?.(contextOf(MailController.prototype.list))).toBe(
        true,
      );
      expect(sending.skipIf?.(contextOf(MailController.prototype.send))).toBe(
        false,
      );
    });

    it('the sending limit counts by address, signed in or not (many accounts give no fresh count)', () => {
      const sending = build().throttlers[1];

      expect(
        sending.getTracker?.(
          {
            headers: { authorization: 'Bearer good' },
            ip: '::ffff:203.0.113.9',
          },
          contextOf(MailController.prototype.send),
        ),
      ).toBe('address:203.0.113.9');
    });
  });

  it('closes the pool and the client when the app shuts down', async () => {
    const redis = { disconnect: jest.fn() };
    const pool = { destroy: jest.fn().mockResolvedValue([]) };
    const rateLimitModule = new RateLimitModule(
      redis as unknown as Redis,
      pool as unknown as Pool<PooledConnection>,
    );

    await rateLimitModule.onApplicationShutdown();

    expect(pool.destroy).toHaveBeenCalledTimes(1);
    expect(redis.disconnect).toHaveBeenCalledTimes(1);
  });
});
