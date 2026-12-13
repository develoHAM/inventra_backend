import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { ACCOUNT_ROUTE_KEY } from '../decorators/account-route.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { TokenService } from '../token.service';
import { ProfileStatus } from '../../generated/prisma/enums';
import { AuthProfile } from '../types/auth-profile';
import { AuthAccount } from '../types/auth-account';

/**
 * Every request, unless @Public(): who is it (the account), and which
 * company profile is open (if any)? The token says; the database confirms,
 * fresh each time, so a deleted account or a suspended profile is shut out
 * on its very next request.
 *
 * - 401: no usable sign-in (bad token, deleted account, a token issued
 *   before the account's last sign-out everywhere, a profile that is not
 *   this account's or can't be opened).
 * - 403 "Choose a company first": signed in, no company open, and the route
 *   is a company route (not marked @AccountRoute()).
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    private tokenService: TokenService,
    private prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.isMarked(context, IS_PUBLIC_KEY)) {
      return true;
    }

    const request = context.switchToHttp().getRequest<{
      headers: { authorization?: string };
      account?: AuthAccount;
      profile?: AuthProfile;
      accessTokenIssuedAtMs?: number;
    }>();
    const authorizationHeader = request.headers.authorization;

    if (!authorizationHeader) {
      throw new UnauthorizedException();
    }

    const [tokenType, token] = String(authorizationHeader).split(' ');

    if (tokenType !== 'Bearer' || !token) {
      throw new UnauthorizedException();
    }

    let verified: AuthAccount & { issuedAtMs: number };
    try {
      verified = await this.tokenService.verifyAccess(token);
    } catch {
      throw new UnauthorizedException();
    }
    // who and which company: the issue time is only for the check below
    const session: AuthAccount = {
      accountId: verified.accountId,
      profileId: verified.profileId,
    };

    if (session.profileId === null) {
      // Signed in, no company open: only the account has to be alive, and
      // not signed out everywhere since this token was issued…
      const account = await this.prisma.account.findUnique({
        where: { id: session.accountId },
        select: { deletedAt: true, lastSignedOutAt: true },
      });
      if (
        !account ||
        account.deletedAt ||
        this.issuedBeforeSignOut(verified.issuedAtMs, account.lastSignedOutAt)
      ) {
        throw new UnauthorizedException();
      }

      // …and the route must not need a company.
      if (!this.isMarked(context, ACCOUNT_ROUTE_KEY)) {
        throw new ForbiddenException('Choose a company first');
      }

      request.account = session;
      // for a route that re-checks it under the account lock (@AccessTokenIssuedAt)
      request.accessTokenIssuedAtMs = verified.issuedAtMs;
      return true;
    }

    // A company open: the profile, with its account's deletedAt, in one query.
    const profile = await this.prisma.profile.findUnique({
      where: {
        id: session.profileId,
      },
      select: {
        id: true,
        accountId: true,
        companyId: true,
        roleId: true,
        status: true,
        deletedAt: true,
        role: {
          select: {
            code: true,
          },
        },
        account: {
          select: {
            deletedAt: true,
            lastSignedOutAt: true,
          },
        },
        // Where they work, read fresh like the role: adding or removing a
        // branch takes effect on their very next request. Live only: an
        // ended assignment, or one in a deleted branch, doesn't count.
        branches: {
          where: { deletedAt: null, companyStore: { deletedAt: null } },
          select: { companyStoreId: true },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (
      !profile ||
      // The pair must match. Our signature proves WE issued the token, not
      // that the code which issued it was right: never act as a profile of
      // another account, whatever the token says.
      profile.accountId !== session.accountId ||
      profile.account.deletedAt ||
      // signed out everywhere (a password reset, a number change) since
      // this token was issued: it's one of the sessions that just ended
      this.issuedBeforeSignOut(
        verified.issuedAtMs,
        profile.account.lastSignedOutAt,
      ) ||
      profile.deletedAt ||
      // Only these statuses keep a session (login checks the same two):
      // a pending member may wait for approval; suspended, rejected and
      // left profiles may not.
      (profile.status !== ProfileStatus.PENDING_APPROVAL &&
        profile.status !== ProfileStatus.ACTIVE)
    ) {
      throw new UnauthorizedException();
    }

    const authenticatedProfile: AuthProfile = {
      id: profile.id,
      accountId: profile.accountId,
      companyId: profile.companyId,
      roleId: profile.roleId,
      roleCode: profile.role?.code ?? null,
      branchIds: profile.branches.map(
        (assignment) => assignment.companyStoreId,
      ),
      status: profile.status,
    };

    request.account = session;
    request.profile = authenticatedProfile;
    // for a route that re-checks it under the account lock (@AccessTokenIssuedAt)
    request.accessTokenIssuedAtMs = verified.issuedAtMs;

    return true;
  }

  /**
   * Was this access token issued before the account's last sign-out
   * everywhere? Then it belongs to a session that ended, even though its
   * 15 minutes haven't run out. Compared in milliseconds (`iatMs`).
   */
  private issuedBeforeSignOut(
    issuedAtMs: number,
    lastSignedOutAt: Date | null,
  ): boolean {
    return lastSignedOutAt !== null && issuedAtMs < lastSignedOutAt.getTime();
  }

  /** Is this route (its handler, else its controller class) marked with `key`? */
  private isMarked(context: ExecutionContext, key: string): boolean {
    return (
      this.reflector.getAllAndOverride<boolean>(key, [
        context.getHandler(),
        context.getClass(),
      ]) === true
    );
  }
}
