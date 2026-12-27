import type Redis from 'ioredis';
import type { ChainableCommander } from 'ioredis';
import type { Pool } from 'tarn';
import {
  PooledConnection,
  RedisTransactionService,
} from './redis-transaction.service';

describe('RedisTransactionService (WATCH, read, decide, EXEC; again when a key changed)', () => {
  /** What happened, in order, across every borrowed connection. */
  let steps: string[];
  let lent: PooledConnection[];
  let released: PooledConnection[];
  /** EXEC's answers, one per try; the last one repeats. */
  let execAnswers: unknown[];
  let watch: jest.Mock;
  let acquire: jest.Mock;
  let service: RedisTransactionService;
  /** How long each retry waited, in ms (the tests themselves don't wait). */
  let waits: number[];
  let random: jest.SpyInstance;
  const realSetTimeout = global.setTimeout;

  beforeEach(() => {
    steps = [];
    lent = [];
    released = [];
    execAnswers = [[]];
    waits = [];
    random = jest.spyOn(Math, 'random').mockReturnValue(1);
    global.setTimeout = ((callback: () => void, ms: number) => {
      steps.push('wait');
      waits.push(ms);
      callback();
    }) as unknown as typeof setTimeout;
    watch = jest.fn((...keys: string[]) => {
      steps.push(`watch ${keys.join(' ')}`);
      return Promise.resolve('OK');
    });
    acquire = jest.fn(() => {
      const transaction = {
        exec: () => {
          steps.push('exec');
          const answer =
            execAnswers.length > 1 ? execAnswers.shift() : execAnswers[0];
          return answer instanceof Error
            ? Promise.reject(answer)
            : Promise.resolve(answer);
        },
      };
      const connection: PooledConnection = {
        redis: { watch: watch, multi: () => transaction } as unknown as Redis,
        failed: false,
      };
      lent.push(connection);
      return { promise: Promise.resolve(connection) };
    });
    const pool = {
      acquire: acquire,
      release: (connection: PooledConnection) => {
        steps.push('release');
        released.push(connection);
        return true;
      },
    };
    service = new RedisTransactionService(
      pool as unknown as Pool<PooledConnection>,
    );
  });

  afterEach(() => {
    random.mockRestore();
    global.setTimeout = realSetTimeout;
    // on every path, each borrowed connection goes back exactly once
    expect(released).toEqual(lent);
  });

  const work = (result: string) =>
    jest.fn(() => {
      steps.push('work');
      return Promise.resolve(result);
    });

  it('watches the keys BEFORE the work reads, then saves, then gives the connection back', async () => {
    await expect(service.run(['a', 'b'], work('decision'))).resolves.toBe(
      'decision',
    );

    expect(steps).toEqual(['watch a b', 'work', 'exec', 'release']);
  });

  it("hands the work the borrowed connection and that connection's transaction", async () => {
    const received: { redis?: Redis; transaction?: ChainableCommander } = {};

    await service.run(['a'], (redis, transaction) => {
      received.redis = redis;
      received.transaction = transaction;
      return Promise.resolve();
    });

    expect(received.redis).toBe(lent[0].redis);
    expect(received.transaction).toBe(lent[0].redis.multi());
  });

  it('EXEC answers null (a watched key changed) → the whole work runs again, and the last decision counts', async () => {
    execAnswers = [null, null, [[null, 1]]];
    const decisions = ['first', 'second', 'third'];
    const changing = jest.fn(() => Promise.resolve(decisions.shift()));

    await expect(service.run(['a'], changing)).resolves.toBe('third');

    expect(changing).toHaveBeenCalledTimes(3);
    expect(watch).toHaveBeenCalledTimes(3); // each try watches again
    expect(lent.every((connection) => !connection.failed)).toBe(true);
  });

  it('gives up after 20 tries', async () => {
    execAnswers = [null];
    const neverSaved = work('decision');

    await expect(service.run(['a'], neverSaved)).rejects.toThrow(
      'gave up after 20 tries',
    );

    expect(neverSaved).toHaveBeenCalledTimes(20);
  });

  it('waits between tries, up to twice as long each time and 200 ms at most, and gives the connection back first', async () => {
    execAnswers = [...Array<null>(9).fill(null), []];

    await service.run(['a'], work('decision'));

    expect(waits).toEqual([2, 4, 8, 16, 32, 64, 128, 200, 200]);
    expect(steps.slice(0, 5)).toEqual([
      'watch a',
      'work',
      'exec',
      'release',
      'wait',
    ]);
  });

  it('the wait is random, so transactions that collided spread out', async () => {
    execAnswers = [null, null, []];
    random.mockReturnValueOnce(0.25).mockReturnValueOnce(0.5);

    await service.run(['a'], work('decision'));

    expect(waits).toEqual([0.5, 2]);
  });

  it('no wait when the first try is saved, and none after the last one', async () => {
    await service.run(['a'], work('decision'));
    expect(waits).toEqual([]);

    execAnswers = [null];
    await expect(service.run(['a'], work('decision'))).rejects.toThrow();
    expect(waits).toHaveLength(19);
  });

  it('a command that failed inside EXEC is an error, not a success', async () => {
    execAnswers = [[[null, 1], [new Error('WRONGTYPE')]]];

    await expect(service.run(['a'], work('decision'))).rejects.toThrow(
      'WRONGTYPE',
    );
  });

  describe('a connection that failed is marked, so the pool never lends it again', () => {
    it('WATCH fails', async () => {
      watch.mockRejectedValueOnce(new Error('Command timed out'));

      await expect(service.run(['a'], work('decision'))).rejects.toThrow(
        'Command timed out',
      );
      expect(lent[0].failed).toBe(true);
    });

    it('the work fails', async () => {
      const failing = () => Promise.reject(new Error('Connection is closed.'));

      await expect(service.run(['a'], failing)).rejects.toThrow(
        'Connection is closed.',
      );
      expect(lent[0].failed).toBe(true);
    });

    it('EXEC fails, and nothing is retried (it may have been saved)', async () => {
      execAnswers = [new Error('Command timed out')];
      const once = work('decision');

      await expect(service.run(['a'], once)).rejects.toThrow(
        'Command timed out',
      );
      expect(lent[0].failed).toBe(true);
      expect(once).toHaveBeenCalledTimes(1);
    });
  });

  it('no connection to be had (Redis down) → the cause comes through', async () => {
    acquire.mockReturnValueOnce({
      promise: Promise.reject(new Error('Connection is closed.')),
    });

    await expect(service.run(['a'], work('decision'))).rejects.toThrow(
      'Connection is closed.',
    );
  });
});
