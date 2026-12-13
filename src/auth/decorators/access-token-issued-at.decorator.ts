import {
  createParamDecorator,
  ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';

/**
 * When the request's access token was issued, in milliseconds
 * (`request.accessTokenIssuedAtMs`, set by JwtAuthGuard). For a route that
 * re-checks it under the account lock against the account's last sign-out
 * everywhere (registering a device, changing the number, linking a provider
 * or a password), since the guard's own check ran before a sign-out still in
 * progress could commit.
 */
export const AccessTokenIssuedAt = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): number => {
    const request = ctx
      .switchToHttp()
      .getRequest<{ accessTokenIssuedAtMs?: unknown }>();
    const issuedAtMs = request.accessTokenIssuedAtMs;
    // Fails closed: without it (the guard never ran, as on a @Public()
    // route), `issuedAtMs < lastSignedOutAt` would be false and the re-check
    // would let anything through.
    if (typeof issuedAtMs !== 'number' || !Number.isFinite(issuedAtMs)) {
      throw new UnauthorizedException();
    }
    return issuedAtMs;
  },
);
