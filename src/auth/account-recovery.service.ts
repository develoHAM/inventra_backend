import { Injectable } from '@nestjs/common';
import {
  InvalidInputError,
  NotFoundError,
  RateLimitedError,
} from '../common/errors/domain-errors';
import { PrismaService } from '../prisma/prisma.service';
import { EmailVerificationService } from '../email-verification/email-verification.service';
import {
  EmailVerificationPurpose,
  RefreshTokenRevokedReason,
} from '../generated/prisma/enums';
import { emailHint } from './mask-email';
import {
  AccountEmailLookedUpEvent,
  AccountPasswordResetEvent,
  NotificationEvent,
} from '../notifications/notification-events';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PasswordService } from './password.service';
import { COOLDOWN_DAYS } from '../accounts/accounts.service';
import { PasswordAttemptsService } from '../rate-limit/password-attempts.service';

/** Find-email lookups one number may make per rolling 24 hours. */
const DAILY_EMAIL_LOOKUP_LIMIT = 5;

@Injectable()
export class AccountRecoveryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly emailVerification: EmailVerificationService,
    private readonly passwordService: PasswordService,
    private readonly eventEmitter: EventEmitter2,
    private readonly passwordAttempts: PasswordAttemptsService,
  ) {}

  /**
   * POST /auth/find-email: the number on the account, no proof (the old
   * number may be gone). The answer is a hint of the password-login email,
   * or null for an account that has none (its providers are not named). The
   * real owner is alerted at that address. Five lookups per number a day.
   */
  async findEmail(phone: string): Promise<{ emailHint: string | null }> {
    const now = Date.now();

    // Count, then record, BEFORE the lookup: a number nobody has counts too,
    // or a script could try unknown numbers forever. (Two requests at the
    // same instant may go one over, as with OCTOMO's cap: a brake, not a lock.)
    const lookupsToday = await this.prisma.emailLookup.count({
      where: {
        phone: phone,
        createdAt: { gte: new Date(now - 24 * 60 * 60 * 1000) },
      },
    });
    if (lookupsToday >= DAILY_EMAIL_LOOKUP_LIMIT) {
      throw new RateLimitedError('Too many lookups for this phone today');
    }
    await this.prisma.emailLookup.create({ data: { phone: phone } });

    const account = await this.prisma.account.findFirst({
      where: { phone: phone, deletedAt: null },
      select: {
        id: true,
        loginMethods: {
          where: { method: 'local' },
          select: { email: true },
        },
      },
    });
    if (!account) {
      throw new NotFoundError('No account uses this phone');
    }

    const email = account.loginMethods[0]?.email ?? null;
    if (email === null) {
      return { emailHint: null }; // social only: they recover through their provider
    }

    const event: AccountEmailLookedUpEvent = { accountId: account.id };
    this.eventEmitter.emit(NotificationEvent.ACCOUNT_EMAIL_LOOKED_UP, event);
    return { emailHint: emailHint(email) };
  }

  /**
   * POST /auth/reset-password: a new password for the proven password login
   * with this email, proven again by a RESET_PASSWORD code. Every session is
   * logged out and the owner is emailed. `ip` is the caller's address: its
   * wrong sign-ins with this email are forgotten.
   */
  async resetPassword(input: {
    email: string;
    token: string;
    newPassword: string;
    ip: string;
  }): Promise<void> {
    // Slow by design — do it before the transaction holds a connection.
    const passwordHash = await this.passwordService.hash(input.newPassword);

    const reset = await this.prisma.$transaction(async (transaction) => {
      await this.emailVerification.consume(transaction, {
        token: input.token,
        email: input.email,
        purpose: EmailVerificationPurpose.RESET_PASSWORD,
      });

      // Only a PROVEN address may take over a password: an unproven one
      // might be a typo that belongs to someone else.
      const loginMethod = await transaction.accountLoginMethod.findFirst({
        where: {
          method: 'local',
          email: input.email,
          emailVerified: true,
          account: { deletedAt: null },
        },
        select: { id: true, accountId: true },
      });
      if (!loginMethod) {
        return null; // commit: the proof stays spent, so every try costs a code
      }

      // The account lock FIRST (account → login method, the order DELETE /me
      // takes them in, so the two can't deadlock), on a live account only.
      const locked = await transaction.account.updateMany({
        where: { id: loginMethod.accountId, deletedAt: null },
        data: { updatedAt: new Date() },
      });
      if (locked.count === 0) {
        return null; // deleted since the lookup: the same answer as no login
      }

      // The sign-out moment, read only now that we hold the lock: later
      // than any access token a refresh holding it before us issued. The
      // guard refuses every token issued before it; and the 7-day cooldown
      // starts (a reset needs only the inbox, so the real owner gets time
      // to see the alerts).
      const now = new Date();
      await transaction.account.update({
        where: { id: loginMethod.accountId },
        data: {
          lastSignedOutAt: now,
          cooldownUntil: new Date(
            now.getTime() + COOLDOWN_DAYS * 24 * 60 * 60 * 1000,
          ),
        },
      });

      const changed = await transaction.accountLoginMethod.updateMany({
        where: { id: loginMethod.id },
        data: { passwordHash: passwordHash },
      });
      if (changed.count === 0) {
        // unlinked between the lookup and our lock: refuse with the same
        // words, and roll back (no sign-out or lock for a reset that wasn't)
        throw new InvalidInputError('Invalid or expired email verification');
      }
      // Log out every device of the account, whichever company each had
      // open: refresh tokens stop working now, and access tokens issued
      // before `now` are refused by the guard.
      // SIGNED_OUT (on purpose): an old device presenting its token later
      // gets a plain 401, and can't end the session opened after the reset.
      await transaction.refreshToken.updateMany({
        where: { accountId: loginMethod.accountId, revokedAt: null },
        data: {
          revokedAt: now,
          revokedReason: RefreshTokenRevokedReason.SIGNED_OUT,
        },
      });
      // …and out of pushes: a signed-out (maybe stolen) phone must stop
      // showing the account's notifications. Read first, so the alert can
      // reach each of them one last time after the commit.
      const devices = await transaction.deviceToken.findMany({
        where: { accountId: loginMethod.accountId },
        select: { token: true },
      });
      await transaction.deviceToken.deleteMany({
        where: { accountId: loginMethod.accountId },
      });
      return {
        accountId: loginMethod.accountId,
        signedOutDeviceTokens: devices.map((device) => device.token),
      };
    });

    if (!reset) {
      // the same words as a bad proof: nothing tells the two apart
      throw new InvalidInputError('Invalid or expired email verification');
    }

    const event: AccountPasswordResetEvent = {
      accountId: reset.accountId,
      signedOutDeviceTokens: reset.signedOutDeviceTokens,
    };
    this.eventEmitter.emit(NotificationEvent.ACCOUNT_PASSWORD_RESET, event);

    // Whoever filled the sign-in counters, the owner can sign in now. Never
    // throws: the reset is already saved.
    await this.passwordAttempts.clearAfterReset(input.email, input.ip);
  }
}
