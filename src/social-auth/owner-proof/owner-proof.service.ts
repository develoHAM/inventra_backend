import { Injectable } from '@nestjs/common';
import { InvalidInputError } from '../../common/errors/domain-errors';
import { PrismaService } from '../../prisma/prisma.service';
import { PasswordService } from '../../auth/password.service';
import { PasswordAttemptsService } from '../../rate-limit/password-attempts.service';
import { SocialAuthService } from '../social-auth.service';
import type { OwnerProof } from './owner-proof.dto';

/**
 * "Prove it's you": a session shows the device signed in once, not that its
 * owner is here now. Before changing how the account signs in (or its
 * phone), ask again: its password, or a fresh sign-in with one of ITS OWN
 * social logins.
 *
 * Call it outside any transaction: argon2 is slow on purpose, and a social
 * proof is a network call to the provider.
 */
@Injectable()
export class OwnerProofService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly socialAuth: SocialAuthService,
    private readonly passwordAttempts: PasswordAttemptsService,
  ) {}

  /**
   * Resolves when the proof holds; otherwise throws InvalidInputError (or the
   * verifier's UnauthenticatedError / UnavailableError). Wrong passwords are
   * counted by account: too many → RateLimitedError.
   */
  async prove(accountId: string, proof: OwnerProof): Promise<void> {
    if (proof.type === 'password') {
      const passwordLogin = await this.prisma.accountLoginMethod.findUnique({
        where: { accountId_method: { accountId: accountId, method: 'local' } },
        select: { passwordHash: true },
      });
      if (!passwordLogin?.passwordHash) {
        throw new InvalidInputError(
          'This account has no password; use one of its social logins',
        );
      }
      await this.passwordAttempts.reserveProof(accountId);
      let valid: boolean;
      try {
        valid = await this.passwords.verify(
          passwordLogin.passwordHash,
          proof.password,
        );
      } catch (error) {
        // argon2 failed: nobody judged the password, so it was no guess
        await this.passwordAttempts.cancelProof(accountId);
        throw error;
      }
      if (!valid) {
        throw new InvalidInputError('Password is incorrect'); // stays counted
      }
      await this.passwordAttempts.giveBackProof(accountId);
      return;
    }

    // who the provider says this is (spends the proof's nonce; throws
    // UnauthenticatedError if the provider doesn't vouch for the credential)…
    const identity = await this.socialAuth.identify(proof);
    // …and it must be a login this account ALREADY has: never the one being
    // linked, never someone else's
    const ownLogin = await this.prisma.accountLoginMethod.findFirst({
      where: {
        accountId: accountId,
        method: identity.provider,
        providerUserId: identity.providerUserId,
      },
      select: { id: true },
    });
    if (!ownLogin) {
      throw new InvalidInputError(
        "This sign-in doesn't belong to this account",
      );
    }
  }
}
