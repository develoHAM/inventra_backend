import { InvalidInputError } from '../common/errors/domain-errors';
import { AccountRecoveryService } from './account-recovery.service';
import type { EmailVerificationService } from '../email-verification/email-verification.service';
import {
  EmailVerificationPurpose,
  RefreshTokenRevokedReason,
} from '../generated/prisma/enums';
import { NotificationEvent } from '../notifications/notification-events';
import type { PasswordAttemptsService } from '../rate-limit/password-attempts.service';

describe('AccountRecoveryService', () => {
  let service: AccountRecoveryService;
  let tx: {
    accountLoginMethod: { findFirst: jest.Mock; updateMany: jest.Mock };
    refreshToken: { updateMany: jest.Mock };
    deviceToken: { findMany: jest.Mock; deleteMany: jest.Mock };
    account: { updateMany: jest.Mock; update: jest.Mock };
  };
  let prisma: {
    emailLookup: { count: jest.Mock; create: jest.Mock };
    account: { findFirst: jest.Mock };
    $transaction: jest.Mock;
  };
  let emailVerification: { consume: jest.Mock };
  let passwordService: { hash: jest.Mock };
  let eventEmitter: { emit: jest.Mock };
  let passwordAttempts: { clearAfterReset: jest.Mock };

  const phone = '01012345678';
  const now = new Date('2026-12-04T10:00:00.000Z');

  beforeEach(() => {
    jest.useFakeTimers({ now: now });
    tx = {
      accountLoginMethod: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'login-1',
          accountId: 'account-1',
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      refreshToken: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) },
      deviceToken: {
        findMany: jest.fn().mockResolvedValue([{ token: 'old-phone' }]),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      account: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    prisma = {
      emailLookup: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue({ id: 'lookup-1' }),
      },
      // find-email: the live account on the number, with its password login
      account: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'account-1',
          loginMethods: [{ email: 'owner@example.com' }],
        }),
      },
      $transaction: jest.fn(
        (callback: (client: typeof tx) => Promise<unknown>) => callback(tx),
      ),
    };
    emailVerification = { consume: jest.fn().mockResolvedValue(undefined) };
    passwordService = { hash: jest.fn().mockResolvedValue('new-hash') };
    eventEmitter = { emit: jest.fn().mockReturnValue(true) };
    passwordAttempts = {
      clearAfterReset: jest.fn().mockResolvedValue(undefined),
    };
    service = new AccountRecoveryService(
      prisma as any,
      emailVerification as unknown as EmailVerificationService,
      passwordService as any,
      eventEmitter as any,
      passwordAttempts as unknown as PasswordAttemptsService,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('findEmail (no proof: a hint on screen, an alert in the inbox)', () => {
    it('a password login → its hint', async () => {
      await expect(service.findEmail(phone)).resolves.toEqual({
        emailHint: 'ow*****@e****.com',
      });
    });

    it('looks up the live account on the number, and only its password login', async () => {
      await service.findEmail(phone);

      expect(prisma.account.findFirst).toHaveBeenCalledWith({
        where: { phone: phone, deletedAt: null },
        select: {
          id: true,
          loginMethods: {
            where: { method: 'local' },
            select: { email: true },
          },
        },
      });
    });

    it('a social-only account → null: no hint, and the providers are not named', async () => {
      prisma.account.findFirst.mockResolvedValue({
        id: 'account-1',
        loginMethods: [],
      });

      await expect(service.findEmail(phone)).resolves.toEqual({
        emailHint: null,
      });
      expect(eventEmitter.emit).not.toHaveBeenCalled(); // no email to alert
    });

    it('a hint → account.emailLookedUp for that account (the alert email)', async () => {
      await service.findEmail(phone);

      expect(eventEmitter.emit).toHaveBeenCalledWith(
        NotificationEvent.ACCOUNT_EMAIL_LOOKED_UP,
        { accountId: 'account-1' },
      );
    });

    it('no live account on the number → 404, no alert', async () => {
      prisma.account.findFirst.mockResolvedValue(null);

      await expect(service.findEmail(phone)).rejects.toMatchObject({
        name: 'NotFoundError',
        message: 'No account uses this phone',
      });
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('counts the number’s lookups over the last 24 h', async () => {
      await service.findEmail(phone);

      expect(prisma.emailLookup.count).toHaveBeenCalledWith({
        where: {
          phone: phone,
          createdAt: { gte: new Date('2026-12-03T10:00:00.000Z') },
        },
      });
    });

    it('records this lookup BEFORE looking the account up, so unknown numbers count too', async () => {
      prisma.account.findFirst.mockResolvedValue(null);

      await service.findEmail(phone).catch(() => undefined);

      expect(prisma.emailLookup.create).toHaveBeenCalledWith({
        data: { phone: phone },
      });
      expect(
        prisma.emailLookup.create.mock.invocationCallOrder[0],
      ).toBeLessThan(prisma.account.findFirst.mock.invocationCallOrder[0]);
    });

    it('the 6th lookup of a number in 24 h → 429, nothing recorded or looked up', async () => {
      prisma.emailLookup.count.mockResolvedValue(5);

      await expect(service.findEmail(phone)).rejects.toMatchObject({
        name: 'RateLimitedError',
        message: 'Too many lookups for this phone today',
      });
      expect(prisma.emailLookup.create).not.toHaveBeenCalled();
      expect(prisma.account.findFirst).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('resetPassword (a RESET_PASSWORD email code, no phone)', () => {
    const input = {
      email: 'owner@example.com',
      token: 'reset-token',
      newPassword: 'brand-new-password',
      ip: '203.0.113.9',
    };

    it('hashes the new password BEFORE opening the transaction (keeps it short)', async () => {
      await service.resetPassword(input);

      expect(passwordService.hash).toHaveBeenCalledWith('brand-new-password');
      expect(passwordService.hash.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.$transaction.mock.invocationCallOrder[0],
      );
    });

    it('spends a RESET_PASSWORD proof for that email first, inside the transaction', async () => {
      await service.resetPassword(input);

      expect(emailVerification.consume).toHaveBeenCalledWith(tx, {
        token: 'reset-token',
        email: 'owner@example.com',
        purpose: EmailVerificationPurpose.RESET_PASSWORD,
      });
      expect(
        emailVerification.consume.mock.invocationCallOrder[0],
      ).toBeLessThan(
        tx.accountLoginMethod.findFirst.mock.invocationCallOrder[0],
      );
    });

    it('only a PROVEN password login of a live account can be reset', async () => {
      await service.resetPassword(input);

      expect(tx.accountLoginMethod.findFirst).toHaveBeenCalledWith({
        where: {
          method: 'local',
          email: 'owner@example.com',
          emailVerified: true,
          account: { deletedAt: null },
        },
        select: { id: true, accountId: true },
      });
    });

    it('stores the new hash on that login method (a conditional write)', async () => {
      await service.resetPassword(input);

      expect(tx.accountLoginMethod.updateMany).toHaveBeenCalledWith({
        where: { id: 'login-1' },
        data: { passwordHash: 'new-hash' },
      });
    });

    it('the password login vanished meanwhile (unlinked before our lock) → the same generic 400, rolled back: no lock or sign-out left behind', async () => {
      tx.accountLoginMethod.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.resetPassword(input)).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Invalid or expired email verification',
      });
      expect(tx.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(tx.deviceToken.deleteMany).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      // thrown inside: the account lock's writes roll back with everything
      await expect(
        prisma.$transaction.mock.results[0].value,
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Invalid or expired email verification',
      });
    });

    it('revokes every active refresh token of that account (all devices logged out)', async () => {
      await service.resetPassword(input);

      expect(tx.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { accountId: 'account-1', revokedAt: null },
        // on purpose: an old device presenting one later gets a plain 401
        data: {
          revokedAt: now,
          revokedReason: RefreshTokenRevokedReason.SIGNED_OUT,
        },
      });
    });

    it('signs every device out of pushes too: reads its device tokens, then deletes them, inside the transaction, after the sessions', async () => {
      await service.resetPassword(input);

      expect(tx.deviceToken.findMany).toHaveBeenCalledWith({
        where: { accountId: 'account-1' },
        select: { token: true },
      });
      expect(tx.deviceToken.deleteMany).toHaveBeenCalledWith({
        where: { accountId: 'account-1' },
      });
      expect(
        tx.refreshToken.updateMany.mock.invocationCallOrder[0],
      ).toBeLessThan(tx.deviceToken.findMany.mock.invocationCallOrder[0]);
      expect(tx.deviceToken.findMany.mock.invocationCallOrder[0]).toBeLessThan(
        tx.deviceToken.deleteMany.mock.invocationCallOrder[0],
      );
    });

    it('takes the account lock FIRST, on a live account only (account → login method: the order DELETE /me uses)', async () => {
      await service.resetPassword(input);

      expect(tx.account.updateMany).toHaveBeenCalledWith({
        where: { id: 'account-1', deletedAt: null },
        data: { updatedAt: now },
      });
      expect(tx.account.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        tx.accountLoginMethod.updateMany.mock.invocationCallOrder[0],
      );
    });

    it('then records the sign-out moment (access tokens issued before it stop working) and the 7-day cooldown', async () => {
      await service.resetPassword(input);

      expect(tx.account.update).toHaveBeenCalledWith({
        where: { id: 'account-1' },
        data: {
          lastSignedOutAt: now,
          cooldownUntil: new Date('2026-12-11T10:00:00.000Z'), // now + 7 days
        },
      });
    });

    it('takes that moment AFTER the lock is held: later than any token a refresh holding the lock issued while we waited', async () => {
      const afterTheWait = new Date('2026-12-04T10:00:03.000Z');
      tx.account.updateMany.mockImplementation(() => {
        jest.setSystemTime(afterTheWait); // the lock made us wait 3 s
        return Promise.resolve({ count: 1 });
      });

      await service.resetPassword(input);

      expect(tx.account.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            lastSignedOutAt: afterTheWait,
          }) as unknown,
        }),
      );
    });

    it('the account was deleted meanwhile (the lock matched nothing) → the same generic 400, nothing changed', async () => {
      tx.account.updateMany.mockResolvedValue({ count: 0 });
      // (the sign-out moment isn't recorded either: see below)

      await expect(service.resetPassword(input)).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Invalid or expired email verification',
      });
      expect(tx.accountLoginMethod.updateMany).not.toHaveBeenCalled();
      expect(tx.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(tx.deviceToken.deleteMany).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('emits account.passwordReset with the account id and the devices it signed out (for one last push), after the commit', async () => {
      await service.resetPassword(input);

      expect(eventEmitter.emit).toHaveBeenCalledWith(
        NotificationEvent.ACCOUNT_PASSWORD_RESET,
        { accountId: 'account-1', signedOutDeviceTokens: ['old-phone'] },
      );
      expect(prisma.$transaction.mock.invocationCallOrder[0]).toBeLessThan(
        eventEmitter.emit.mock.invocationCallOrder[0],
      );
    });

    it("clears the sign-in counters of that email and address last (the owner's way back in)", async () => {
      await service.resetPassword(input);

      expect(passwordAttempts.clearAfterReset).toHaveBeenCalledTimes(1);
      expect(passwordAttempts.clearAfterReset).toHaveBeenCalledWith(
        'owner@example.com',
        '203.0.113.9',
      );
      expect(eventEmitter.emit.mock.invocationCallOrder[0]).toBeLessThan(
        passwordAttempts.clearAfterReset.mock.invocationCallOrder[0],
      );
    });

    it('resolves with nothing (the route answers 204)', async () => {
      await expect(service.resetPassword(input)).resolves.toBeUndefined();
    });

    it('no proven password login with that email → one generic 400, nothing changed, the proof spent', async () => {
      tx.accountLoginMethod.findFirst.mockResolvedValue(null);

      await expect(service.resetPassword(input)).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Invalid or expired email verification',
      });
      expect(tx.accountLoginMethod.updateMany).not.toHaveBeenCalled();
      expect(tx.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(tx.deviceToken.deleteMany).not.toHaveBeenCalled();
      expect(tx.account.updateMany).not.toHaveBeenCalled(); // no lock either
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(passwordAttempts.clearAfterReset).not.toHaveBeenCalled();
      // committed, so the proof stays spent: every attempt costs a new code
      await expect(
        prisma.$transaction.mock.results[0].value,
      ).resolves.toBeNull();
    });

    it('an invalid proof (another purpose, reused, expired) → its 400, nothing looked up or changed', async () => {
      emailVerification.consume.mockRejectedValue(
        new InvalidInputError('Invalid or expired email verification'),
      );

      await expect(service.resetPassword(input)).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Invalid or expired email verification',
      });
      expect(tx.accountLoginMethod.findFirst).not.toHaveBeenCalled();
      expect(tx.accountLoginMethod.updateMany).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(passwordAttempts.clearAfterReset).not.toHaveBeenCalled();
    });

    it('a failure mid-way rolls everything back and emits nothing', async () => {
      tx.refreshToken.updateMany.mockRejectedValue(new Error('db down'));

      await expect(service.resetPassword(input)).rejects.toThrow('db down');
      await expect(prisma.$transaction.mock.results[0].value).rejects.toThrow(
        'db down',
      );
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(passwordAttempts.clearAfterReset).not.toHaveBeenCalled();
    });
  });
});
