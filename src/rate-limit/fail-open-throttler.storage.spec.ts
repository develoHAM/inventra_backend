import { Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { FailOpenThrottlerStorage } from './fail-open-throttler.storage';

describe('FailOpenThrottlerStorage', () => {
  let client: Redis;
  let call: jest.SpyInstance;
  let logError: jest.SpyInstance;
  let storage: FailOpenThrottlerStorage;

  beforeEach(() => {
    client = new Redis({ lazyConnect: true }); // never connects
    call = jest.spyOn(client, 'call');
    logError = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    storage = new FailOpenThrottlerStorage(client);
  });

  afterEach(() => {
    logError.mockRestore();
    client.disconnect();
  });

  it("counts through the library's Redis storage, on OUR client", async () => {
    call.mockResolvedValue([3, 59_000, 0, 0]); // hits, ms left, blocked, ms blocked

    await expect(
      storage.increment('k', 60_000, 100, 60_000, 'default'),
    ).resolves.toEqual({
      totalHits: 3,
      timeToExpire: 59,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
    expect(call).toHaveBeenCalledTimes(1);
    expect(logError).not.toHaveBeenCalled();
  });

  it('passes a block on', async () => {
    call.mockResolvedValue([101, 20_000, 1, 42_000]);

    await expect(
      storage.increment('k', 60_000, 100, 60_000, 'default'),
    ).resolves.toMatchObject({ isBlocked: true, timeToBlockExpire: 42 });
  });

  it('Redis down → the request goes through, with one log line that names nobody', async () => {
    call.mockRejectedValue(new Error('Connection is closed.'));

    await expect(
      storage.increment(
        'rl-test:rl:address:203.0.113.9',
        60_000,
        100,
        60_000,
        'default',
      ),
    ).resolves.toEqual({
      totalHits: 0,
      timeToExpire: 0,
      isBlocked: false,
      timeToBlockExpire: 0,
    });
    expect(logError.mock.calls).toEqual([
      [
        'Rate-limit Redis failed while counting a request; let through: Connection is closed.',
      ],
    ]);
  });
});
