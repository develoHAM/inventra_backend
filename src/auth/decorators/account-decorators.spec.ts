import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { ACCOUNT_ROUTE_KEY, AccountRoute } from './account-route.decorator';
import { CurrentAccount } from './current-account.decorator';
import { AccessTokenIssuedAt } from './access-token-issued-at.decorator';

describe('@AccountRoute()', () => {
  it('marks a route with ACCOUNT_ROUTE_KEY = true, like @Public() marks IS_PUBLIC_KEY', () => {
    class SomeController {
      @AccountRoute()
      handler() {}
    }

    expect(
      Reflect.getMetadata(ACCOUNT_ROUTE_KEY, SomeController.prototype.handler),
    ).toBe(true);
  });

  it('can mark a whole controller class', () => {
    @AccountRoute()
    class SomeController {}

    expect(Reflect.getMetadata(ACCOUNT_ROUTE_KEY, SomeController)).toBe(true);
  });
});

describe('@CurrentAccount()', () => {
  // A param decorator stores a factory in the route-args metadata; Nest calls
  // it with (data, ExecutionContext) for each request. Pull it out and call it.
  function factoryOf(): (data: unknown, context: ExecutionContext) => unknown {
    class SomeController {
      handler(@CurrentAccount() account: unknown) {
        return account;
      }
    }
    const args = Reflect.getMetadata(
      ROUTE_ARGS_METADATA,
      SomeController,
      'handler',
    );
    return args[Object.keys(args)[0]].factory;
  }

  const contextWith = (request: unknown) =>
    ({
      switchToHttp: () => ({ getRequest: () => request }),
    }) as unknown as ExecutionContext;

  it('returns request.account (what the guard set), not request.profile', () => {
    const request = {
      account: { accountId: 'account-1', profileId: null },
      profile: { id: 'profile-1' },
    };

    expect(factoryOf()(undefined, contextWith(request))).toEqual({
      accountId: 'account-1',
      profileId: null,
    });
  });
});

describe('@AccessTokenIssuedAt()', () => {
  function factoryOf(): (data: unknown, context: ExecutionContext) => unknown {
    class SomeController {
      handler(@AccessTokenIssuedAt() issuedAtMs: number) {
        return issuedAtMs;
      }
    }
    const args = Reflect.getMetadata(
      ROUTE_ARGS_METADATA,
      SomeController,
      'handler',
    ) as Record<
      string,
      { factory: (data: unknown, context: ExecutionContext) => unknown }
    >;
    return args[Object.keys(args)[0]].factory;
  }

  const contextWith = (request: unknown) =>
    ({
      switchToHttp: () => ({ getRequest: () => request }),
    }) as unknown as ExecutionContext;

  it("returns the access token's issue time in ms (request.accessTokenIssuedAtMs, set by the guard)", () => {
    const request = {
      account: { accountId: 'account-1', profileId: null },
      accessTokenIssuedAtMs: 1_765_000_000_123,
    };

    expect(factoryOf()(undefined, contextWith(request))).toBe(
      1_765_000_000_123,
    );
  });

  it.each([
    ['missing (the guard never ran: a @Public() route)', undefined],
    ['not a number', '1765000000123'],
    ['not a finite number', Number.NaN],
  ])(
    'fails closed when the issue time is %s: 401, never a request that skips the re-check',
    (_label, issuedAtMs) => {
      const request = { accessTokenIssuedAtMs: issuedAtMs };

      expect(() => factoryOf()(undefined, contextWith(request))).toThrow(
        UnauthorizedException,
      );
    },
  );
});
