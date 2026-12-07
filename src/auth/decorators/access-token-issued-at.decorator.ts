import { createParamDecorator, ExecutionContext } from '@nestjs/common';

/**
 * When the request's access token was issued, in milliseconds
 * (`request.accessTokenIssuedAtMs`, set by JwtAuthGuard). For a route that
 * re-checks it under the account lock against the account's last sign-out
 * everywhere (a device registration), since the guard's own check ran before
 * a sign-out still in progress could commit.
 */
export const AccessTokenIssuedAt = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): number => {
    const request = ctx
      .switchToHttp()
      .getRequest<{ accessTokenIssuedAtMs: number }>();
    return request.accessTokenIssuedAtMs;
  },
);
