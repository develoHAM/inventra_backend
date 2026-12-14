import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  InvalidInputError,
  UnauthenticatedError,
} from '../common/errors/domain-errors';
import { PrismaService } from '../prisma/prisma.service';
import { DevicePlatform } from '../generated/prisma/enums';
import { PUSH_SENDER } from '../notifications/notifications.constants';
import type { PushSender } from '../notifications/channels/push-sender';

@Injectable()
export class DevicesService {
  private readonly logger = new Logger(DevicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(PUSH_SENDER) private readonly push: PushSender,
  ) {}

  /**
   * Remember (or refresh) the caller's device, on their account: every
   * company's notifications reach it, whichever company is open. The token is
   * checked with the push provider first, so garbage never enters the table.
   * A token re-registered by another account — a shared or handed-over
   * device — moves to it.
   */
  async register(
    accountId: string,
    input: { token: string; platform: DevicePlatform },
    tokenIssuedAtMs: number,
  ): Promise<void> {
    // Fail open: if the provider can't answer, store the token anyway —
    // missing every push until the next launch would be worse.
    let isValid = true;
    try {
      isValid = await this.push.isValidToken(input.token);
    } catch {
      this.logger.warn(
        'Could not validate a device token (push provider unreachable); storing it anyway',
      );
    }
    if (!isValid) {
      throw new InvalidInputError('Invalid device token');
    }

    await this.prisma.$transaction(async (transaction) => {
      // The account lock first, on a live account, reading its last sign-out
      // everywhere. A reset (or a number change, or the reuse alarm) holding
      // the lock is waited for, so a token it signed out can't slip a device
      // in after its delete: the guard checked before that sign-out committed.
      const [account] = await transaction.account.updateManyAndReturn({
        where: { id: accountId, deletedAt: null },
        data: { updatedAt: new Date() },
        select: { lastSignedOutAt: true },
      });
      if (
        !account ||
        (account.lastSignedOutAt !== null &&
          tokenIssuedAtMs < account.lastSignedOutAt.getTime())
      ) {
        throw new UnauthenticatedError();
      }

      await transaction.deviceToken.upsert({
        where: { token: input.token },
        create: {
          accountId: accountId,
          token: input.token,
          platform: input.platform,
          lastSeenAt: new Date(),
        },
        update: {
          accountId: accountId,
          platform: input.platform,
          lastSeenAt: new Date(),
        },
      });
    });
  }

  /** Forget the caller's device. Another account's token is never touched. */
  async unregister(accountId: string, token: string): Promise<void> {
    await this.prisma.deviceToken.deleteMany({
      where: { token: token, accountId: accountId },
    });
  }

  /** Every registered device of these accounts (for push fan-out). */
  async findTokens(
    accountIds: string[],
  ): Promise<{ accountId: string; token: string }[]> {
    if (accountIds.length === 0) {
      return [];
    }
    return this.prisma.deviceToken.findMany({
      where: { accountId: { in: accountIds } },
      select: { accountId: true, token: true },
    });
  }
}
