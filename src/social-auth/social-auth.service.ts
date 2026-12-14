import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UnauthenticatedError } from '../common/errors/domain-errors';
import { Env } from '../config/env.schema';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { AccountsService } from '../accounts/accounts.service';
import { encryptToken } from '../common/token-cipher';
import { normalizeEmail } from '../common/email';
import { SOCIAL_VERIFIERS } from './social-auth.constants';
import { SocialNonceService } from './social-nonce.service';
import { SignupTicketService } from './signup-tickets/signup-ticket.service';
import type { SignupProfile } from './signup-tickets/signup-ticket.service';
import type { SocialSignInDto } from './dto/social-sign-in.dto';
import type { SessionResponse } from '../auth/types/session-response';
import type {
  SocialIdentity,
  SocialIdentityVerifier,
  SocialProvider,
} from './verifiers/social-identity-verifier';

export type SocialSignInResult =
  | ({ status: 'LOGGED_IN' } & SessionResponse)
  | {
      status: 'SIGNUP_REQUIRED';
      signupToken: string;
      expiresInSeconds: number;
      profile: SignupProfile;
    };

@Injectable()
export class SocialAuthService {
  private readonly encryptionKey: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly nonces: SocialNonceService,
    @Inject(SOCIAL_VERIFIERS)
    private readonly verifiers: Record<SocialProvider, SocialIdentityVerifier>,
    private readonly tickets: SignupTicketService,
    private readonly auth: AuthService,
    private readonly accounts: AccountsService,
    config: ConfigService<Env, true>,
  ) {
    this.encryptionKey = config.get('LOGIN_TOKEN_ENCRYPTION_KEY', {
      infer: true,
    });
  }

  issueNonce(): Promise<{ nonce: string; expiresInSeconds: number }> {
    return this.nonces.issue();
  }

  /**
   * Who does this provider credential prove? Shared by sign-in and linking.
   * 1. Spend the nonce first: a replayed request stops here, before any
   *    provider call. (Whether one is REQUIRED is the verifier's call.)
   * 2. Ask that provider's verifier (UnauthenticatedError for a bad
   *    credential, UnavailableError when the provider is unreachable).
   */
  async identify(body: SocialSignInDto): Promise<SocialIdentity> {
    if (body.nonce !== undefined && !(await this.nonces.consume(body.nonce))) {
      throw new UnauthenticatedError('Invalid social credential');
    }
    const identity = await this.verifiers[body.provider].verify(
      body.credential,
      body.nonce,
    );
    // stored like every other email: lowercase (tickets, linked logins)
    return {
      ...identity,
      email:
        identity.email === null
          ? null
          : (normalizeEmail(identity.email) as string),
    };
  }

  /**
   * Sign in with a provider's credential. A known identity gets our tokens;
   * an unknown one gets a signup ticket. Never matched by email: the same
   * address at another provider is NOT the same account.
   */
  async signIn(body: SocialSignInDto): Promise<SocialSignInResult> {
    const provider = body.provider;
    const identity = await this.identify(body);

    // Have we seen this identity before?
    const login = await this.prisma.accountLoginMethod.findUnique({
      where: {
        method_providerUserId: {
          method: provider,
          providerUserId: identity.providerUserId,
        },
      },
      include: {
        account: { select: { id: true, deletedAt: true, lastProfileId: true } },
      },
    });

    if (!login) {
      const ticket = await this.tickets.create(identity);
      return { status: 'SIGNUP_REQUIRED', ...ticket };
    }

    // Known: the same rules as password login — open the last-used company,
    // if it can still be opened; none openable still signs in.
    const account = login.account;
    if (account.deletedAt) {
      throw new UnauthenticatedError('Account cannot sign in');
    }
    const profile = await this.accounts.findProfileToOpen(
      account.id,
      account.lastProfileId,
    );

    // Under the account lock, the sign-in's stamp is also its re-check: if
    // the login was unlinked since the provider vouched for it, the write
    // matches nothing → 401, and no session.
    const session = await this.auth.startConfirmedSession(
      account.id,
      profile,
      async (transaction) => {
        const stamped = await transaction.accountLoginMethod.updateMany({
          where: { id: login.id },
          data: {
            lastLoginAt: new Date(),
            // a new refresh token replaces the old one; none this time → keep the old
            ...(identity.refreshToken !== null
              ? {
                  refreshToken: encryptToken(
                    identity.refreshToken,
                    this.encryptionKey,
                  ),
                }
              : {}),
          },
        });
        if (stamped.count === 0) {
          throw new UnauthenticatedError('Invalid social credential');
        }
      },
    );
    return { status: 'LOGGED_IN', ...session };
  }
}
