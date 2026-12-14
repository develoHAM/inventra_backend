import { Logger } from '@nestjs/common';
import { DevicesService } from './devices.service';
import { DevicePlatform } from '../generated/prisma/enums';

describe('DevicesService', () => {
  let service: DevicesService;
  let prisma: {
    deviceToken: {
      upsert: jest.Mock;
      deleteMany: jest.Mock;
      findMany: jest.Mock;
    };
    $transaction: jest.Mock;
  };
  /** The registration's transaction: the account lock, then the upsert. */
  let tx: {
    account: { updateManyAndReturn: jest.Mock };
    deviceToken: { upsert: jest.Mock };
  };

  let push: { isValidToken: jest.Mock };

  const now = new Date('2026-10-05T09:00:00.000Z');

  beforeEach(() => {
    jest.useFakeTimers({ now: now });
    tx = {
      account: {
        updateManyAndReturn: jest
          .fn()
          .mockResolvedValue([{ lastSignedOutAt: null }]),
      },
      deviceToken: { upsert: jest.fn().mockResolvedValue({}) },
    };
    prisma = {
      deviceToken: {
        upsert: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      $transaction: jest.fn((work: (client: typeof tx) => Promise<unknown>) =>
        work(tx),
      ),
    };
    push = { isValidToken: jest.fn().mockResolvedValue(true) };
    service = new DevicesService(prisma as any, push as any);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('register', () => {
    /** The access token's issue time (ms): a minute ago. */
    const issuedAtMs = now.getTime() - 60 * 1000;
    const register = (tokenIssuedAtMs: number) =>
      service.register(
        'account-1',
        { token: 'fcm-token-abc', platform: DevicePlatform.ANDROID },
        tokenIssuedAtMs,
      );

    it('locks the live account first, in ONE transaction with the upsert, reading its last sign-out (a reset holding the lock is waited for)', async () => {
      await register(issuedAtMs);

      expect(tx.account.updateManyAndReturn).toHaveBeenCalledWith({
        where: { id: 'account-1', deletedAt: null },
        data: { updatedAt: now },
        select: { lastSignedOutAt: true },
      });
      expect(
        tx.account.updateManyAndReturn.mock.invocationCallOrder[0],
      ).toBeLessThan(tx.deviceToken.upsert.mock.invocationCallOrder[0]);
      // the provider (a network call) is asked before, outside the lock
      expect(push.isValidToken.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.$transaction.mock.invocationCallOrder[0],
      );
    });

    it("a token issued BEFORE the account was signed out everywhere → 401, nothing stored (a signed-out phone can't sign back up)", async () => {
      tx.account.updateManyAndReturn.mockResolvedValue([
        { lastSignedOutAt: new Date(issuedAtMs + 1) },
      ]);

      await expect(register(issuedAtMs)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: '',
      });
      expect(tx.deviceToken.upsert).not.toHaveBeenCalled();
    });

    it("a token issued AFTER the sign-out (the changing device's new one) → stored", async () => {
      tx.account.updateManyAndReturn.mockResolvedValue([
        { lastSignedOutAt: new Date(issuedAtMs - 1) },
      ]);

      await expect(register(issuedAtMs)).resolves.toBeUndefined();
      expect(tx.deviceToken.upsert).toHaveBeenCalled();
    });

    it('a deleted account (the lock matched nothing) → 401, nothing stored', async () => {
      tx.account.updateManyAndReturn.mockResolvedValue([]);

      await expect(register(issuedAtMs)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: '',
      });
      expect(tx.deviceToken.upsert).not.toHaveBeenCalled();
    });

    it("upserts by token: creates it for the caller's account, or moves an existing one to it", async () => {
      await service.register(
        'account-1',
        { token: 'fcm-token-abc', platform: DevicePlatform.ANDROID },
        issuedAtMs,
      );

      expect(tx.deviceToken.upsert).toHaveBeenCalledWith({
        where: { token: 'fcm-token-abc' },
        create: {
          accountId: 'account-1',
          token: 'fcm-token-abc',
          platform: DevicePlatform.ANDROID,
          lastSeenAt: now,
        },
        // a token re-registered by another account now belongs to it
        update: {
          accountId: 'account-1',
          platform: DevicePlatform.ANDROID,
          lastSeenAt: now,
        },
      });
    });

    it('validates the token with the push sender before storing it', async () => {
      await service.register(
        'account-1',
        { token: 'fcm-token-abc', platform: DevicePlatform.ANDROID },
        issuedAtMs,
      );

      expect(push.isValidToken).toHaveBeenCalledWith('fcm-token-abc');
      expect(push.isValidToken.mock.invocationCallOrder[0]).toBeLessThan(
        tx.deviceToken.upsert.mock.invocationCallOrder[0],
      );
    });

    it('a token FCM rejects → 400, nothing stored', async () => {
      push.isValidToken.mockResolvedValue(false);

      await expect(
        service.register(
          'account-1',
          {
            token: 'garbage',
            platform: DevicePlatform.WEB,
          },
          issuedAtMs,
        ),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Invalid device token',
      });
      expect(tx.deviceToken.upsert).not.toHaveBeenCalled();
    });

    it('FCM unreachable → fail open: store it anyway (and warn)', async () => {
      push.isValidToken.mockRejectedValue(new Error('server-unavailable'));

      await expect(
        service.register(
          'account-1',
          {
            token: 'fcm-token-abc',
            platform: DevicePlatform.IOS,
          },
          issuedAtMs,
        ),
      ).resolves.toBeUndefined();
      expect(tx.deviceToken.upsert).toHaveBeenCalled();
      expect(Logger.prototype.warn).toHaveBeenCalled();
    });

    it('resolves with nothing (the route answers 204)', async () => {
      await expect(
        service.register(
          'account-1',
          {
            token: 'fcm-token-abc',
            platform: DevicePlatform.WEB,
          },
          issuedAtMs,
        ),
      ).resolves.toBeUndefined();
    });
  });

  describe('unregister', () => {
    it("deletes the token only if it is the caller's account's own", async () => {
      await service.unregister('account-1', 'fcm-token-abc');

      expect(prisma.deviceToken.deleteMany).toHaveBeenCalledWith({
        where: { token: 'fcm-token-abc', accountId: 'account-1' },
      });
    });

    it("is quiet when the token is unknown or someone else's (count 0)", async () => {
      prisma.deviceToken.deleteMany.mockResolvedValue({ count: 0 });

      await expect(
        service.unregister('account-1', 'not-mine'),
      ).resolves.toBeUndefined();
    });
  });

  describe('findTokens', () => {
    it('returns every device of the given accounts', async () => {
      prisma.deviceToken.findMany.mockResolvedValue([
        { accountId: 'account-1', token: 'phone' },
        { accountId: 'account-1', token: 'laptop' },
        { accountId: 'account-2', token: 'tablet' },
      ]);

      const tokens = await service.findTokens(['account-1', 'account-2']);

      expect(tokens).toHaveLength(3);
      expect(prisma.deviceToken.findMany).toHaveBeenCalledWith({
        where: { accountId: { in: ['account-1', 'account-2'] } },
        select: { accountId: true, token: true },
      });
    });

    it('skips the query entirely for an empty list', async () => {
      await expect(service.findTokens([])).resolves.toEqual([]);
      expect(prisma.deviceToken.findMany).not.toHaveBeenCalled();
    });
  });
});
