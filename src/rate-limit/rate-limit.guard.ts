import {
  type ExecutionContext,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerGuard,
  type ThrottlerLimitDetail,
  type ThrottlerModuleOptions,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import { TokenService } from '../auth/token.service';
import { callerAddress } from './caller-address';
import { RATE_LIMIT_SETTINGS } from './rate-limit.constants';
import type { RateLimitSettings } from './rate-limit-settings';

/**
 * How many requests a caller may make a minute, on all routes together. The
 * library's guard does the counting; this says who a caller is, that the
 * route doesn't matter, and what the 429 looks like.
 *
 * Runs before every other guard (see AppModule): a refused request costs no
 * database query.
 */
@Injectable()
export class RateLimitGuard extends ThrottlerGuard {
  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storage: ThrottlerStorage,
    reflector: Reflector,
    private readonly tokens: TokenService,
    @Inject(RATE_LIMIT_SETTINGS) private readonly settings: RateLimitSettings,
  ) {
    super(options, storage, reflector);
  }

  /**
   * Signed in: the account, so people on one Wi-Fi don't share a count.
   * Otherwise the address. Only the token's signature is checked here;
   * whether it may still be used is JwtAuthGuard's question.
   */
  protected async getTracker(request: {
    headers: { authorization?: string };
    ip?: string;
  }): Promise<string> {
    const [tokenType, token] = String(request.headers.authorization).split(' ');
    if (tokenType === 'Bearer' && token) {
      try {
        const { accountId } = await this.tokens.verifyAccess(token);
        return `account:${accountId}`;
      } catch {
        // Made up or expired: counted by address, so inventing tokens gives
        // no fresh count.
      }
    }
    return `address:${callerAddress(request.ip)}`;
  }

  /** One count for the whole API: the library's own key has the route in it. */
  protected generateKey(_context: ExecutionContext, tracker: string): string {
    return `${this.settings.keyPrefix}:rl:${tracker}`;
  }

  protected throwThrottlingException(
    context: ExecutionContext,
    { timeToBlockExpire }: ThrottlerLimitDetail,
  ): Promise<void> {
    const { res } = this.getRequestResponse(context);
    this.setResponseHeader(res, 'Retry-After', timeToBlockExpire);
    throw new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        message: 'Too many requests',
        retryAfterSeconds: timeToBlockExpire,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
