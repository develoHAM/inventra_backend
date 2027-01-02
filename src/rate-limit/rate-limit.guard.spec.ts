import { HttpException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { TokenService } from '../auth/token.service';
import type { RateLimitSettings } from './rate-limit-settings';
import { RateLimitGuard } from './rate-limit.guard';

describe('RateLimitGuard', () => {
  let guard: RateLimitGuard;
  let storage: { increment: jest.Mock };
  let tokens: { verifyAccess: jest.Mock };
  let response: { header: jest.Mock };

  const settings = { keyPrefix: 'rl-test' } as RateLimitSettings;

  class OrdersController {
    list(this: void) {}
    create(this: void) {}
  }

  const contextOf = (
    request: { headers: Record<string, string>; ip?: string },
    handler: () => void = OrdersController.prototype.list,
  ) =>
    ({
      getHandler: () => handler,
      getClass: () => OrdersController,
      switchToHttp: () => ({
        getRequest: () => request,
        getResponse: () => response,
      }),
    }) as unknown as ExecutionContext;

  /** The key the request was counted under. */
  const countedKey = async (
    request: { headers: Record<string, string>; ip?: string },
    handler?: () => void,
  ): Promise<unknown> => {
    storage.increment.mockClear();
    await expect(guard.canActivate(contextOf(request, handler))).resolves.toBe(
      true,
    );
    expect(storage.increment).toHaveBeenCalledTimes(1);
    return (storage.increment.mock.calls as unknown[][])[0][0];
  };

  beforeEach(() => {
    storage = {
      increment: jest.fn().mockResolvedValue({
        totalHits: 1,
        timeToExpire: 60,
        isBlocked: false,
        timeToBlockExpire: 0,
      }),
    };
    tokens = {
      verifyAccess: jest.fn().mockResolvedValue({
        accountId: 'account-1',
        profileId: null,
        issuedAtMs: 0,
      }),
    };
    response = { header: jest.fn() };
    guard = new RateLimitGuard(
      { throttlers: [{ name: 'default', ttl: 60_000, limit: 100 }] },
      storage,
      new Reflector(),
      tokens as unknown as TokenService,
      settings,
    );
  });

  describe('who is counted', () => {
    it('a valid access token → its account, whatever the address', async () => {
      await expect(
        countedKey({
          headers: { authorization: 'Bearer good' },
          ip: '203.0.113.9',
        }),
      ).resolves.toBe('rl-test:rl:account:account-1');
      expect(tokens.verifyAccess).toHaveBeenCalledWith('good');
    });

    it('an invalid or expired token → the address (making tokens up gives no fresh count)', async () => {
      tokens.verifyAccess.mockRejectedValue(new Error('jwt expired'));

      await expect(
        countedKey({
          headers: { authorization: 'Bearer bad' },
          ip: '203.0.113.9',
        }),
      ).resolves.toBe('rl-test:rl:address:203.0.113.9');
    });

    it.each([
      ['no header', {}],
      ['another scheme', { authorization: 'Basic x' }],
      ['a bare Bearer', { authorization: 'Bearer' }],
    ])('%s → the address, nothing verified', async (_case, headers) => {
      await expect(
        countedKey({
          headers: headers,
          ip: '203.0.113.9',
        }),
      ).resolves.toBe('rl-test:rl:address:203.0.113.9');
      expect(tokens.verifyAccess).not.toHaveBeenCalled();
    });

    it('an IPv6 address by its /64, like the password counters', async () => {
      await expect(
        countedKey({ headers: {}, ip: '2001:db8:1:2:aaaa::1' }),
      ).resolves.toBe('rl-test:rl:address:2001:db8:1:2::/64');
    });

    it('every route adds to one count', async () => {
      const request = { headers: {}, ip: '203.0.113.9' };

      const listKey = await countedKey(
        request,
        OrdersController.prototype.list,
      );
      const createKey = await countedKey(
        request,
        OrdersController.prototype.create,
      );

      expect(createKey).toBe(listKey);
    });
  });

  it('over the limit → 429 with the wait, in the body and in Retry-After', async () => {
    storage.increment.mockResolvedValue({
      totalHits: 101,
      timeToExpire: 42,
      isBlocked: true,
      timeToBlockExpire: 42,
    });

    const refusal: unknown = await guard
      .canActivate(contextOf({ headers: {}, ip: '203.0.113.9' }))
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(HttpException);
    expect((refusal as HttpException).getStatus()).toBe(429);
    expect((refusal as HttpException).getResponse()).toStrictEqual({
      statusCode: 429,
      message: 'Too many requests',
      retryAfterSeconds: 42,
    });
    expect(response.header).toHaveBeenCalledWith('Retry-After', 42);
  });

  it('a limit with a name of its own (the sending one) also answers a plain Retry-After', async () => {
    guard = new RateLimitGuard(
      { throttlers: [{ name: 'sending', ttl: 60_000, limit: 3 }] },
      storage,
      new Reflector(),
      tokens as unknown as TokenService,
      settings,
    );
    storage.increment.mockResolvedValue({
      totalHits: 4,
      timeToExpire: 30,
      isBlocked: true,
      timeToBlockExpire: 30,
    });

    await expect(
      guard.canActivate(contextOf({ headers: {}, ip: '203.0.113.9' })),
    ).rejects.toBeInstanceOf(HttpException);
    expect(response.header).toHaveBeenCalledWith('Retry-After', 30);
  });
});
