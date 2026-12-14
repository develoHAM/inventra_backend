import type { EventEmitter2 } from '@nestjs/event-emitter';
import { InvalidInputError } from '../common/errors/domain-errors';
import { PhoneChangeService } from './phone-change.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { OwnerProofService } from '../social-auth/owner-proof/owner-proof.service';
import type { PhoneVerificationService } from '../phone-verification/phone-verification.service';
import type { AccountsService } from '../accounts/accounts.service';
import type { AuthService } from '../auth/auth.service';
import type { AuthAccount } from '../auth/types/auth-account';
import {
  PhoneVerificationPurpose,
  ProfileStatus,
  RefreshTokenRevokedReason,
} from '../generated/prisma/enums';
import { NotificationEvent } from '../notifications/notification-events';

/** "Some Date": the moment a row was stamped isn't what these tests check. */
const ANY_DATE: unknown = expect.any(Date);

describe('PhoneChangeService', () => {
  let service: PhoneChangeService;
  let timeline: string[];
  let lockedRows: { phone: string; lastSignedOutAt: Date | null }[];
  let tx: {
    account: { updateManyAndReturn: jest.Mock; update: jest.Mock };
    refreshToken: { updateMany: jest.Mock };
    deviceToken: { findMany: jest.Mock; deleteMany: jest.Mock };
  };
  let prisma: { $transaction: jest.Mock };
  let ownerProof: { prove: jest.Mock };
  let phoneVerification: { consume: jest.Mock };
  let accounts: {
    claimPhone: jest.Mock;
    releasePhone: jest.Mock;
    findProfileToOpen: jest.Mock;
  };
  let auth: { startSession: jest.Mock };
  let eventEmitter: { emit: jest.Mock };

  const kim: AuthAccount = {
    accountId: 'account-of-kim',
    profileId: 'profile-of-kim',
  };
  // when the caller's access token was issued (the guard hands it over)
  const tokenIssuedAtMs = new Date('2026-12-06T08:50:00.000Z').getTime();
  const oldPhone = '01011112222';
  const newPhone = '01033334444';
  const proof = { type: 'password' as const, password: 'kims-password' };
  const dto = {
    phone: newPhone,
    phoneVerificationToken: 'change-phone-token',
    proof: proof,
  };
  const openProfile = {
    id: 'profile-of-kim',
    status: ProfileStatus.ACTIVE,
    companyId: 'company-1',
    roleId: 4,
  };
  const session = {
    accessToken: 'new-access',
    refreshToken: 'new-refresh',
    profile: openProfile,
    companies: [],
  };

  /** A mock that records its name on the timeline, then resolves `value`. */
  const step = (name: string, value?: unknown) =>
    jest.fn(() => {
      timeline.push(name);
      return Promise.resolve(value);
    });

  beforeEach(() => {
    timeline = [];
    lockedRows = [{ phone: oldPhone, lastSignedOutAt: null }];
    tx = {
      account: {
        updateManyAndReturn: jest.fn(() => {
          timeline.push('lock account');
          return Promise.resolve(lockedRows);
        }),
        update: step('write phone', {}),
      },
      refreshToken: { updateMany: step('revoke sessions', { count: 2 }) },
      deviceToken: {
        findMany: step('read devices', [
          { token: 'kim-phone' },
          { token: 'kim-tablet' },
        ]),
        deleteMany: step('delete devices', { count: 2 }),
      },
    };
    prisma = {
      $transaction: jest.fn(
        async (work: (client: typeof tx) => Promise<unknown>) => {
          const result = await work(tx);
          timeline.push('commit');
          return result;
        },
      ),
    };
    ownerProof = { prove: step('prove') };
    phoneVerification = { consume: step('spend proof') };
    accounts = {
      claimPhone: step('claim new number', true),
      releasePhone: step('release old number'),
      findProfileToOpen: step('find profile', openProfile),
    };
    auth = { startSession: step('start session', session) };
    eventEmitter = {
      emit: jest.fn((name: string) => {
        timeline.push(`emit ${name}`);
        return true;
      }),
    };
    service = new PhoneChangeService(
      prisma as unknown as PrismaService,
      ownerProof as unknown as OwnerProofService,
      phoneVerification as unknown as PhoneVerificationService,
      accounts as unknown as AccountsService,
      auth as unknown as AuthService,
      eventEmitter as unknown as EventEmitter2,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('in this order: the proof outside; one transaction (lock, spend, claim, release, write, revoke, devices, the new session); then the event', async () => {
    await expect(
      service.changePhone(kim, dto, tokenIssuedAtMs),
    ).resolves.toEqual(session);

    expect(timeline).toEqual([
      'prove',
      'lock account',
      'spend proof',
      'claim new number',
      'release old number',
      'write phone',
      'revoke sessions',
      'read devices',
      'delete devices',
      'find profile',
      'start session',
      'commit',
      `emit ${NotificationEvent.ACCOUNT_PHONE_CHANGED}`,
    ]);
  });

  it("asks for the owner's proof first", async () => {
    await service.changePhone(kim, dto, tokenIssuedAtMs);

    expect(ownerProof.prove).toHaveBeenCalledWith('account-of-kim', proof);
  });

  it('a failed proof → its 400: no transaction, nothing spent, no event, no session', async () => {
    ownerProof.prove.mockRejectedValue(
      new InvalidInputError('Password is incorrect'),
    );

    await expect(
      service.changePhone(kim, dto, tokenIssuedAtMs),
    ).rejects.toMatchObject({
      name: 'InvalidInputError',
      message: 'Password is incorrect',
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(phoneVerification.consume).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
    expect(auth.startSession).not.toHaveBeenCalled();
  });

  it('locks only a live account, and reads its number and its last sign-out everywhere in the same statement', async () => {
    await service.changePhone(kim, dto, tokenIssuedAtMs);

    expect(tx.account.updateManyAndReturn).toHaveBeenCalledWith({
      where: { id: 'account-of-kim', deletedAt: null },
      data: { updatedAt: ANY_DATE },
      select: { phone: true, lastSignedOutAt: true },
    });
  });

  it("a sign-out everywhere committed while this waited for the lock (a password reset): the caller's access token is older → 401, nothing else runs, the proof not spent", async () => {
    lockedRows = [
      { phone: oldPhone, lastSignedOutAt: new Date(tokenIssuedAtMs + 1000) },
    ];

    await expect(
      service.changePhone(kim, dto, tokenIssuedAtMs),
    ).rejects.toMatchObject({ name: 'UnauthenticatedError', message: '' });
    expect(timeline).toEqual(['prove', 'lock account']);
    expect(phoneVerification.consume).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
    expect(auth.startSession).not.toHaveBeenCalled();
  });

  it('a token issued at or after the last sign-out everywhere (a session opened since) → the change goes ahead', async () => {
    lockedRows = [
      { phone: oldPhone, lastSignedOutAt: new Date(tokenIssuedAtMs) },
    ];

    await expect(
      service.changePhone(kim, dto, tokenIssuedAtMs),
    ).resolves.toEqual(session);
  });

  it('the account was deleted meanwhile (the lock matched nothing) → 401, nothing else runs', async () => {
    lockedRows = [];

    await expect(
      service.changePhone(kim, dto, tokenIssuedAtMs),
    ).rejects.toMatchObject({ name: 'UnauthenticatedError', message: '' });
    expect(timeline).toEqual(['prove', 'lock account']);
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('the number it already has → 400, before the proof of it is spent', async () => {
    lockedRows = [{ phone: newPhone, lastSignedOutAt: null }];

    await expect(
      service.changePhone(kim, dto, tokenIssuedAtMs),
    ).rejects.toMatchObject({
      name: 'InvalidInputError',
      message: 'This is already your phone number',
    });
    expect(phoneVerification.consume).not.toHaveBeenCalled();
    expect(accounts.claimPhone).not.toHaveBeenCalled();
  });

  it('spends a CHANGE_PHONE proof of the NEW number, inside the transaction', async () => {
    await service.changePhone(kim, dto, tokenIssuedAtMs);

    expect(phoneVerification.consume).toHaveBeenCalledWith(tx, {
      token: 'change-phone-token',
      phone: newPhone,
      purpose: PhoneVerificationPurpose.CHANGE_PHONE,
    });
  });

  it('a bad phone proof (another number or purpose, used, expired) → its 400; nothing claimed or written', async () => {
    phoneVerification.consume.mockRejectedValue(
      new InvalidInputError('Invalid or expired verification token'),
    );

    await expect(
      service.changePhone(kim, dto, tokenIssuedAtMs),
    ).rejects.toMatchObject({
      name: 'InvalidInputError',
      message: 'Invalid or expired verification token',
    });
    expect(accounts.claimPhone).not.toHaveBeenCalled();
    expect(tx.account.update).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('claims the new number for this account', async () => {
    await service.changePhone(kim, dto, tokenIssuedAtMs);

    expect(accounts.claimPhone).toHaveBeenCalledWith(
      tx,
      'account-of-kim',
      newPhone,
    );
  });

  it('another live account holds the new number (the claim inserted nothing) → 409; rolled back, so the proof is not spent', async () => {
    accounts.claimPhone.mockResolvedValue(false);

    await expect(
      service.changePhone(kim, dto, tokenIssuedAtMs),
    ).rejects.toMatchObject({
      name: 'ConflictError',
      message: 'Phone already registered',
    });
    expect(accounts.releasePhone).not.toHaveBeenCalled();
    expect(tx.account.update).not.toHaveBeenCalled();
    expect(tx.refreshToken.updateMany).not.toHaveBeenCalled();
    expect(tx.deviceToken.deleteMany).not.toHaveBeenCalled();
    await expect(
      prisma.$transaction.mock.results[0].value,
    ).rejects.toMatchObject({
      name: 'ConflictError',
      message: 'Phone already registered',
    });
    expect(eventEmitter.emit).not.toHaveBeenCalled();
    expect(auth.startSession).not.toHaveBeenCalled();
  });

  it('takes the sign-out moment AFTER the account lock is held: later than any token a refresh holding the lock issued while we waited', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-06T09:00:00.000Z') });
    const afterTheWait = new Date('2026-12-06T09:00:03.000Z');
    tx.account.updateManyAndReturn.mockImplementation(() => {
      timeline.push('lock account');
      jest.setSystemTime(afterTheWait); // the lock made us wait 3 s
      return Promise.resolve(lockedRows);
    });

    await service.changePhone(kim, dto, tokenIssuedAtMs);

    expect(tx.account.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          lastSignedOutAt: afterTheWait,
        }) as unknown,
      }),
    );
  });

  it('releases the old number (as read by the lock), so someone else may take it', async () => {
    await service.changePhone(kim, dto, tokenIssuedAtMs);

    expect(accounts.releasePhone).toHaveBeenCalledWith(
      tx,
      'account-of-kim',
      oldPhone,
    );
  });

  it('writes the new number on the account, starting the 7-day cooldown in the same statement, and ends every one of its sessions (all devices)', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-06T09:00:00.000Z') });

    await service.changePhone(kim, dto, tokenIssuedAtMs);

    expect(tx.account.update).toHaveBeenCalledWith({
      where: { id: 'account-of-kim' },
      data: {
        phone: newPhone,
        cooldownUntil: new Date('2026-12-13T09:00:00.000Z'), // now + 7 days
        lastSignedOutAt: new Date('2026-12-06T09:00:00.000Z'), // access tokens issued before now stop working
      },
    });
    expect(tx.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { accountId: 'account-of-kim', revokedAt: null },
      // on purpose: an old device presenting one later gets a plain 401,
      // so it can't end the new session this device is about to get
      data: {
        revokedAt: ANY_DATE,
        revokedReason: RefreshTokenRevokedReason.SIGNED_OUT,
      },
    });
  });

  it("signs every device out of pushes too: reads the account's device tokens, then deletes them (this device's included: it registers again)", async () => {
    await service.changePhone(kim, dto, tokenIssuedAtMs);

    expect(tx.deviceToken.findMany).toHaveBeenCalledWith({
      where: { accountId: 'account-of-kim' },
      select: { token: true },
    });
    expect(tx.deviceToken.deleteMany).toHaveBeenCalledWith({
      where: { accountId: 'account-of-kim' },
    });
  });

  it('after the commit: account.phoneChanged with the devices it signed out (the alert email, and one last push to each)', async () => {
    await service.changePhone(kim, dto, tokenIssuedAtMs);

    expect(eventEmitter.emit).toHaveBeenCalledWith(
      NotificationEvent.ACCOUNT_PHONE_CHANGED,
      {
        accountId: 'account-of-kim',
        signedOutDeviceTokens: ['kim-phone', 'kim-tablet'],
      },
    );
  });

  it('this device stays signed in: a new session, with the company it had open', async () => {
    await expect(
      service.changePhone(kim, dto, tokenIssuedAtMs),
    ).resolves.toEqual(session);

    expect(accounts.findProfileToOpen).toHaveBeenCalledWith(
      'account-of-kim',
      'profile-of-kim',
    );
    // through the transaction: saved before the commit, so a reset landing
    // right after it ends this session too
    expect(auth.startSession).toHaveBeenCalledWith(
      'account-of-kim',
      openProfile,
      tx,
    );
  });

  it("the new session can't be saved → the whole change rolls back: no commit, no event", async () => {
    auth.startSession.mockRejectedValue(new Error('db down'));

    await expect(
      service.changePhone(kim, dto, tokenIssuedAtMs),
    ).rejects.toThrow('db down');
    expect(timeline).not.toContain('commit');
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('no company open (the admin, or before joining one) → the new session opens none unless one can be', async () => {
    await service.changePhone(
      { accountId: 'account-of-kim', profileId: null },
      dto,
      tokenIssuedAtMs,
    );

    expect(accounts.findProfileToOpen).toHaveBeenCalledWith(
      'account-of-kim',
      null,
    );
  });

  it('a failure mid-way rolls everything back: no event, no session', async () => {
    tx.refreshToken.updateMany.mockRejectedValue(new Error('db down'));

    await expect(
      service.changePhone(kim, dto, tokenIssuedAtMs),
    ).rejects.toThrow('db down');
    expect(eventEmitter.emit).not.toHaveBeenCalled();
    expect(auth.startSession).not.toHaveBeenCalled();
  });
});
