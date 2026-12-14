import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ConflictError,
  InvalidInputError,
  UnauthenticatedError,
} from '../common/errors/domain-errors';
import { PrismaService } from '../prisma/prisma.service';
import { OwnerProofService } from '../social-auth/owner-proof/owner-proof.service';
import { PhoneVerificationService } from '../phone-verification/phone-verification.service';
import { AccountsService, COOLDOWN_DAYS } from '../accounts/accounts.service';
import { AuthService } from '../auth/auth.service';
import {
  PhoneVerificationPurpose,
  RefreshTokenRevokedReason,
} from '../generated/prisma/enums';
import {
  AccountPhoneChangedEvent,
  NotificationEvent,
} from '../notifications/notification-events';
import type { AuthAccount } from '../auth/types/auth-account';
import type { SessionResponse } from '../auth/types/session-response';
import type { ChangePhoneDto } from './dto/change-phone.dto';

/** PUT /me/phone: a new number for the signed-in account. */
@Injectable()
export class PhoneChangeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ownerProof: OwnerProofService,
    private readonly phoneVerification: PhoneVerificationService,
    private readonly accounts: AccountsService,
    private readonly auth: AuthService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * Proven twice: the owner is here (prove), and the new number is theirs
   * (a CHANGE_PHONE proof). Every refusal inside the transaction throws, so
   * it all rolls back and the phone proof stays unspent. Every other
   * session ends; this device gets a new one, saved inside the transaction.
   * `tokenIssuedAtMs`: when the caller's access token was issued.
   */
  async changePhone(
    account: AuthAccount,
    dto: ChangePhoneDto,
    tokenIssuedAtMs: number,
  ): Promise<SessionResponse> {
    // outside the transaction: argon2 or a provider call must not hold a lock
    await this.ownerProof.prove(account.accountId, dto.proof);

    const changed = await this.prisma.$transaction(async (transaction) => {
      // 1. The account lock, on a live account only, reading its number and
      // its last sign-out everywhere in the same statement. A deletion
      // running now finishes first; then this matches nothing.
      const [locked] = await transaction.account.updateManyAndReturn({
        where: { id: account.accountId, deletedAt: null },
        data: { updatedAt: new Date() },
        select: { phone: true, lastSignedOutAt: true },
      });
      if (!locked) {
        throw new UnauthenticatedError(); // deleted since the guard let this request in
      }
      // A sign-out everywhere (a password reset) committed while this waited
      // for the lock: the guard and the proof both ran before it, so this
      // request belongs to a session that has just ended.
      if (
        locked.lastSignedOutAt !== null &&
        tokenIssuedAtMs < locked.lastSignedOutAt.getTime()
      ) {
        throw new UnauthenticatedError();
      }
      // The sign-out moment, read only now that we hold the lock: later
      // than any access token a refresh holding it before us issued.
      const now = new Date();
      if (locked.phone === dto.phone) {
        throw new InvalidInputError('This is already your phone number');
      }

      // 2. The proof of the new number, for this purpose, once.
      await this.phoneVerification.consume(transaction, {
        token: dto.phoneVerificationToken,
        phone: dto.phone,
        purpose: PhoneVerificationPurpose.CHANGE_PHONE,
      });

      // 3. Claim the new number: a sign-up or another change claiming it
      // right now waits here, and only one of us gets it.
      if (
        !(await this.accounts.claimPhone(
          transaction,
          account.accountId,
          dto.phone,
        ))
      ) {
        throw new ConflictError('Phone already registered');
      }
      // …and let go of the old one, so someone else may take it.
      await this.accounts.releasePhone(
        transaction,
        account.accountId,
        locked.phone,
      );

      // 4. The number itself, on the account, and the 7-day cooldown (the
      // owner gets time to see the alerts first).
      await transaction.account.update({
        where: { id: account.accountId },
        data: {
          phone: dto.phone,
          // every access token issued before now is refused by the guard
          lastSignedOutAt: now,
          cooldownUntil: new Date(
            now.getTime() + COOLDOWN_DAYS * 24 * 60 * 60 * 1000,
          ),
        },
      });

      // 5. Every session ends (the number is a recovery key, like the
      // password): refresh tokens stop working now; issued access tokens
      // lapse on their own (15 min). SIGNED_OUT, not ROTATED: an old device
      // presenting its token later gets a plain 401 instead of setting off
      // reuse detection, which would end this device's new session too.
      await transaction.refreshToken.updateMany({
        where: { accountId: account.accountId, revokedAt: null },
        data: {
          revokedAt: now,
          revokedReason: RefreshTokenRevokedReason.SIGNED_OUT,
        },
      });

      // 6. …and out of pushes, this device's token included (the app
      // registers it again with its new session). Read first, so the alert
      // reaches each signed-out device one last time after the commit.
      const devices = await transaction.deviceToken.findMany({
        where: { accountId: account.accountId },
        select: { token: true },
      });
      await transaction.deviceToken.deleteMany({
        where: { accountId: account.accountId },
      });

      // 7. This device's new session, with the company it had open (if it
      // still can be opened), saved through the transaction: a reset
      // landing right after the commit sees it, and ends it too.
      const profile = await this.accounts.findProfileToOpen(
        account.accountId,
        account.profileId,
      );
      const session = await this.auth.startSession(
        account.accountId,
        profile,
        transaction,
      );
      return {
        signedOut: devices.map((device) => device.token),
        session: session,
      };
    });

    // After the commit: the alert (never for a change that rolled back).
    const event: AccountPhoneChangedEvent = {
      accountId: account.accountId,
      signedOutDeviceTokens: changed.signedOut,
    };
    this.eventEmitter.emit(NotificationEvent.ACCOUNT_PHONE_CHANGED, event);

    return changed.session;
  }
}
