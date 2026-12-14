import {
  InvalidInputError,
  UnauthenticatedError,
} from '../../common/errors/domain-errors';
import { EmailVerificationPurpose } from '../../generated/prisma/enums';
import { LoginMethodsService } from './login-methods.service';
import { decryptToken, encryptToken } from '../../common/token-cipher';
import type { SocialIdentity } from '../verifiers/social-identity-verifier';
import type { OwnerProofService } from '../owner-proof/owner-proof.service';

/** "Some Date": the moment a row was stamped isn't what these tests check. */
const ANY_DATE: unknown = expect.any(Date);

describe('LoginMethodsService', () => {
  let service: LoginMethodsService;
  let prisma: {
    accountLoginMethod: {
      findMany: jest.Mock;
      findUnique: jest.Mock;
      findFirst: jest.Mock;
    };
    $transaction: jest.Mock;
  };
  let tx: {
    account: { updateMany: jest.Mock; updateManyAndReturn: jest.Mock };
    accountLoginMethod: {
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      count: jest.Mock;
      delete: jest.Mock;
      createManyAndReturn: jest.Mock;
    };
  };
  let socialAuth: { identify: jest.Mock };
  let disconnect: { disconnectQuietly: jest.Mock };
  let passwords: { hash: jest.Mock };
  let emailVerification: { consume: jest.Mock };
  let ownerProof: { prove: jest.Mock };

  const encryptionKey = Buffer.alloc(32, 7).toString('base64');
  // when the caller's access token was issued (the guard hands it over)
  const tokenIssuedAtMs = new Date('2026-12-08T09:00:00.000Z').getTime();
  // "prove it's you": the account's own password (checked by OwnerProofService)
  const proof = { type: 'password' as const, password: 'current-password' };
  const wrongProof = new InvalidInputError('Password is incorrect');
  const googleIdentity: SocialIdentity = {
    provider: 'google',
    providerUserId: '109876543210',
    email: 'owner@gmail.com',
    emailVerified: true,
    name: 'Kim Owner',
    refreshToken: '1//google-refresh',
  };
  const linkBody = {
    provider: 'google' as const,
    credential: { idToken: 'g' },
    proof: proof,
  };
  const linkPasswordDto = {
    email: 'owner@example.com',
    password: 'brand-new-password',
    emailVerificationToken: 'raw-email-token',
    proof: proof,
  };

  beforeEach(() => {
    tx = {
      account: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        // the lock's row: the cooldown (unlink) and the last sign-out
        // everywhere (the links); neither by default
        updateManyAndReturn: jest
          .fn()
          .mockResolvedValue([{ cooldownUntil: null, lastSignedOutAt: null }]),
      },
      accountLoginMethod: {
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(2),
        delete: jest.fn().mockResolvedValue({}),
        createManyAndReturn: jest
          .fn()
          .mockResolvedValue([
            { id: 'lm-new', method: 'local', email: 'owner@example.com' },
          ]),
      },
    };
    prisma = {
      accountLoginMethod: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $transaction: jest.fn(async (work: (client: unknown) => unknown) =>
        work(tx),
      ),
    };
    socialAuth = { identify: jest.fn().mockResolvedValue(googleIdentity) };
    disconnect = { disconnectQuietly: jest.fn().mockResolvedValue(undefined) };
    passwords = { hash: jest.fn().mockResolvedValue('hashed-pw') };
    emailVerification = { consume: jest.fn().mockResolvedValue(undefined) };
    ownerProof = { prove: jest.fn().mockResolvedValue(undefined) };
    const config = { get: jest.fn().mockReturnValue(encryptionKey) };
    service = new LoginMethodsService(
      prisma as any,
      socialAuth as any,
      disconnect as any,
      passwords as any,
      emailVerification as any,
      ownerProof as unknown as OwnerProofService,
      config as any,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('list', () => {
    it("the account's logins, oldest first: the password email masked, providers without email", async () => {
      prisma.accountLoginMethod.findMany.mockResolvedValue([
        { id: 'lm-1', method: 'local', email: 'owner@example.com' },
        { id: 'lm-2', method: 'kakao', email: 'owner@kakao.com' },
      ]);

      await expect(service.list('account-1')).resolves.toEqual([
        { id: 'lm-1', method: 'local', email: 'ow***@example.com' },
        { id: 'lm-2', method: 'kakao', email: null },
      ]);
      expect(prisma.accountLoginMethod.findMany).toHaveBeenCalledWith({
        where: { accountId: 'account-1' },
        select: { id: true, method: true, email: true },
        orderBy: { createdAt: 'asc' },
      });
    });
  });

  describe('linkProvider', () => {
    beforeEach(() => {
      tx.accountLoginMethod.createManyAndReturn.mockResolvedValue([
        { id: 'lm-new', method: 'google', email: 'owner@gmail.com' },
      ]);
    });

    it('proves the identity exactly like social sign-in (nonce + verifier)', async () => {
      await service.linkProvider('account-1', linkBody, tokenIssuedAtMs);

      expect(socialAuth.identify).toHaveBeenCalledWith(linkBody);
    });

    it("first proves it's the owner, before the new provider is asked", async () => {
      await service.linkProvider('account-1', linkBody, tokenIssuedAtMs);

      expect(ownerProof.prove).toHaveBeenCalledWith('account-1', proof);
      expect(ownerProof.prove.mock.invocationCallOrder[0]).toBeLessThan(
        socialAuth.identify.mock.invocationCallOrder[0],
      );
    });

    it('a failed proof → its 400: the new provider never asked, no transaction', async () => {
      ownerProof.prove.mockRejectedValue(wrongProof);

      await expect(
        service.linkProvider('account-1', linkBody, tokenIssuedAtMs),
      ).rejects.toBe(wrongProof);
      expect(socialAuth.identify).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("proves it BEFORE the transaction: a provider's network call never holds the account lock", async () => {
      await service.linkProvider('account-1', linkBody, tokenIssuedAtMs);

      expect(socialAuth.identify.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.$transaction.mock.invocationCallOrder[0],
      );
    });

    it('then locks the live account FIRST, reading its last sign-out everywhere: a deletion running now finishes before the insert', async () => {
      await service.linkProvider('account-1', linkBody, tokenIssuedAtMs);

      expect(tx.account.updateManyAndReturn).toHaveBeenCalledWith({
        where: { id: 'account-1', deletedAt: null },
        data: { updatedAt: ANY_DATE },
        select: { lastSignedOutAt: true },
      });
      expect(
        tx.account.updateManyAndReturn.mock.invocationCallOrder[0],
      ).toBeLessThan(
        tx.accountLoginMethod.createManyAndReturn.mock.invocationCallOrder[0],
      );
    });

    it('the account was deleted meanwhile (the lock matched nothing) → 401, nothing inserted', async () => {
      tx.account.updateManyAndReturn.mockResolvedValue([]);

      await expect(
        service.linkProvider('account-1', linkBody, tokenIssuedAtMs),
      ).rejects.toMatchObject({ name: 'UnauthenticatedError', message: '' });
      expect(tx.accountLoginMethod.createManyAndReturn).not.toHaveBeenCalled();
    });

    it("a sign-out everywhere committed while this waited for the lock (a password reset): the caller's access token is older → 401, nothing inserted", async () => {
      tx.account.updateManyAndReturn.mockResolvedValue([
        { lastSignedOutAt: new Date(tokenIssuedAtMs + 1000) },
      ]);

      await expect(
        service.linkProvider('account-1', linkBody, tokenIssuedAtMs),
      ).rejects.toMatchObject({ name: 'UnauthenticatedError', message: '' });
      expect(tx.accountLoginMethod.createManyAndReturn).not.toHaveBeenCalled();
    });

    it('a token issued at or after the last sign-out everywhere (a session opened since) → linked as usual', async () => {
      tx.account.updateManyAndReturn.mockResolvedValue([
        { lastSignedOutAt: new Date(tokenIssuedAtMs) },
      ]);

      await expect(
        service.linkProvider('account-1', linkBody, tokenIssuedAtMs),
      ).resolves.toMatchObject({ id: 'lm-new' });
    });

    it('inserts it for the account with ON CONFLICT DO NOTHING; the refresh token encrypted', async () => {
      await expect(
        service.linkProvider('account-1', linkBody, tokenIssuedAtMs),
      ).resolves.toEqual({
        id: 'lm-new',
        method: 'google',
        email: null,
      });

      const args = tx.accountLoginMethod.createManyAndReturn.mock.calls[0][0];
      expect(args.skipDuplicates).toBe(true);
      expect(args.data).toEqual([
        {
          accountId: 'account-1',
          method: 'google',
          providerUserId: '109876543210',
          email: 'owner@gmail.com',
          emailVerified: true,
          refreshToken: expect.any(String),
        },
      ]);
      expect(decryptToken(args.data[0].refreshToken, encryptionKey)).toBe(
        '1//google-refresh',
      );
    });

    it('a provider without a refresh token (Kakao) → null', async () => {
      socialAuth.identify.mockResolvedValue({
        ...googleIdentity,
        provider: 'kakao',
        refreshToken: null,
      });

      await service.linkProvider(
        'account-1',
        {
          ...linkBody,
          provider: 'kakao',
        },
        tokenIssuedAtMs,
      );

      expect(
        tx.accountLoginMethod.createManyAndReturn.mock.calls[0][0].data[0]
          .refreshToken,
      ).toBeNull();
    });

    it('an unproven credential → its 401, no transaction at all', async () => {
      socialAuth.identify.mockRejectedValue(
        new UnauthenticatedError('Invalid social credential'),
      );

      await expect(
        service.linkProvider('account-1', linkBody, tokenIssuedAtMs),
      ).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Invalid social credential',
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    describe('nothing inserted → 409, with the reason read inside the transaction', () => {
      beforeEach(() => {
        tx.accountLoginMethod.createManyAndReturn.mockResolvedValue([]);
      });

      it.each([
        [
          'the identity is already this account’s',
          { accountId: 'account-1' },
          'This account is already linked to you',
        ],
        [
          'the identity belongs to another account',
          { accountId: 'someone-else' },
          'This account is linked to another user',
        ],
        [
          'the account has another login with this provider',
          null,
          'You already have a login with this provider; unlink it first',
        ],
      ])('%s', async (_label, holder, message) => {
        tx.accountLoginMethod.findUnique.mockResolvedValue(holder);

        await expect(
          service.linkProvider('account-1', linkBody, tokenIssuedAtMs),
        ).rejects.toMatchObject({ name: 'ConflictError', message: message });
        expect(tx.accountLoginMethod.findUnique).toHaveBeenCalledWith({
          where: {
            method_providerUserId: {
              method: 'google',
              providerUserId: '109876543210',
            },
          },
          select: { accountId: true },
        });
      });
    });
  });

  describe('linkPassword', () => {
    it("first proves it's the owner, before any read", async () => {
      await service.linkPassword('account-1', linkPasswordDto, tokenIssuedAtMs);

      expect(ownerProof.prove).toHaveBeenCalledWith('account-1', proof);
      const proved = ownerProof.prove.mock.invocationCallOrder[0];
      expect(proved).toBeLessThan(
        prisma.accountLoginMethod.findUnique.mock.invocationCallOrder[0],
      );
      expect(proved).toBeLessThan(
        prisma.accountLoginMethod.findFirst.mock.invocationCallOrder[0],
      );
    });

    it('a failed proof → its 400: nothing read, hashed or spent', async () => {
      ownerProof.prove.mockRejectedValue(wrongProof);

      await expect(
        service.linkPassword('account-1', linkPasswordDto, tokenIssuedAtMs),
      ).rejects.toBe(wrongProof);
      expect(prisma.accountLoginMethod.findUnique).not.toHaveBeenCalled();
      expect(prisma.accountLoginMethod.findFirst).not.toHaveBeenCalled();
      expect(passwords.hash).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('hashes BEFORE the transaction, then spends the email proof and inserts, together', async () => {
      await expect(
        service.linkPassword('account-1', linkPasswordDto, tokenIssuedAtMs),
      ).resolves.toEqual({
        id: 'lm-new',
        method: 'local',
        email: 'ow***@example.com',
      });

      expect(passwords.hash).toHaveBeenCalledWith('brand-new-password');
      expect(passwords.hash.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.$transaction.mock.invocationCallOrder[0],
      );
      expect(emailVerification.consume).toHaveBeenCalledWith(tx, {
        token: 'raw-email-token',
        email: 'owner@example.com',
        purpose: EmailVerificationPurpose.ADD_PASSWORD,
      });
      expect(tx.accountLoginMethod.createManyAndReturn).toHaveBeenCalledWith({
        data: [
          {
            accountId: 'account-1',
            method: 'local',
            email: 'owner@example.com',
            emailVerified: true,
            passwordHash: 'hashed-pw',
          },
        ],
        skipDuplicates: true,
        select: { id: true, method: true, email: true },
      });
    });

    it('inside the transaction, locks the live account FIRST, reading its last sign-out everywhere, before the proof is spent', async () => {
      await service.linkPassword('account-1', linkPasswordDto, tokenIssuedAtMs);

      expect(tx.account.updateManyAndReturn).toHaveBeenCalledWith({
        where: { id: 'account-1', deletedAt: null },
        data: { updatedAt: ANY_DATE },
        select: { lastSignedOutAt: true },
      });
      expect(
        tx.account.updateManyAndReturn.mock.invocationCallOrder[0],
      ).toBeLessThan(emailVerification.consume.mock.invocationCallOrder[0]);
    });

    it("a sign-out everywhere committed while this waited for the lock: the caller's access token is older → 401, the email code not spent, nothing inserted", async () => {
      tx.account.updateManyAndReturn.mockResolvedValue([
        { lastSignedOutAt: new Date(tokenIssuedAtMs + 1000) },
      ]);

      await expect(
        service.linkPassword('account-1', linkPasswordDto, tokenIssuedAtMs),
      ).rejects.toMatchObject({ name: 'UnauthenticatedError', message: '' });
      expect(emailVerification.consume).not.toHaveBeenCalled();
      expect(tx.accountLoginMethod.createManyAndReturn).not.toHaveBeenCalled();
    });

    it('the account was deleted meanwhile → 401: the proof not spent, nothing inserted', async () => {
      tx.account.updateManyAndReturn.mockResolvedValue([]);

      await expect(
        service.linkPassword('account-1', linkPasswordDto, tokenIssuedAtMs),
      ).rejects.toMatchObject({ name: 'UnauthenticatedError', message: '' });
      expect(emailVerification.consume).not.toHaveBeenCalled();
      expect(tx.accountLoginMethod.createManyAndReturn).not.toHaveBeenCalled();
    });

    it('the account already has a password login → 409 before anything is spent', async () => {
      prisma.accountLoginMethod.findUnique.mockResolvedValue({
        id: 'lm-local',
      });

      await expect(
        service.linkPassword('account-1', linkPasswordDto, tokenIssuedAtMs),
      ).rejects.toMatchObject({
        name: 'ConflictError',
        message: 'You already have a password login',
      });
      expect(passwords.hash).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('another password login uses this email → 409 (emails are stored lowercase, so a plain comparison)', async () => {
      prisma.accountLoginMethod.findFirst.mockResolvedValue({ id: 'lm-other' });

      await expect(
        service.linkPassword('account-1', linkPasswordDto, tokenIssuedAtMs),
      ).rejects.toMatchObject({
        name: 'ConflictError',
        message: 'Email already registered',
      });
      expect(prisma.accountLoginMethod.findFirst).toHaveBeenCalledWith({
        where: { method: 'local', email: 'owner@example.com' },
        select: { id: true },
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('an invalid email proof → its 400, nothing inserted', async () => {
      emailVerification.consume.mockRejectedValue(
        new InvalidInputError('Invalid or expired email verification'),
      );

      await expect(
        service.linkPassword('account-1', linkPasswordDto, tokenIssuedAtMs),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Invalid or expired email verification',
      });
      expect(tx.accountLoginMethod.createManyAndReturn).not.toHaveBeenCalled();
    });

    describe('something changed between the checks and the insert (another device, the same instant)', () => {
      beforeEach(() => {
        // the database refused the row: ON CONFLICT DO NOTHING → nothing returned
        tx.accountLoginMethod.createManyAndReturn.mockResolvedValue([]);
      });

      it('this account got a password login meanwhile → 409, read inside the transaction', async () => {
        tx.accountLoginMethod.findUnique.mockResolvedValue({ id: 'lm-local' });

        await expect(
          service.linkPassword('account-1', linkPasswordDto, tokenIssuedAtMs),
        ).rejects.toMatchObject({
          name: 'ConflictError',
          message: 'You already have a password login',
        });
        expect(tx.accountLoginMethod.findUnique).toHaveBeenCalledWith({
          where: {
            accountId_method: { accountId: 'account-1', method: 'local' },
          },
          select: { id: true },
        });
      });

      it('another account took this email meanwhile (UQ_login_methods_local_email) → 409', async () => {
        await expect(
          service.linkPassword('account-1', linkPasswordDto, tokenIssuedAtMs),
        ).rejects.toMatchObject({
          name: 'ConflictError',
          message: 'Email already registered',
        });
      });

      it('either way the transaction rolls back, so the email proof is not spent', async () => {
        await expect(
          service.linkPassword('account-1', linkPasswordDto, tokenIssuedAtMs),
        ).rejects.toMatchObject({
          name: 'ConflictError',
          message: 'Email already registered',
        });
        await expect(
          prisma.$transaction.mock.results[0].value,
        ).rejects.toMatchObject({
          name: 'ConflictError',
          message: 'Email already registered',
        });
      });
    });
  });

  describe('unlink', () => {
    const googleLogin = {
      id: 'lm-google',
      accountId: 'account-1',
      method: 'google',
      providerUserId: '109876543210',
      refreshToken: encryptToken('1//google-refresh', encryptionKey),
    };

    const unlinkDto = { proof: proof };

    beforeEach(() => {
      tx.accountLoginMethod.findFirst.mockResolvedValue(googleLogin);
    });

    it("first proves it's the owner, before the transaction", async () => {
      await service.unlink('account-1', 'lm-google', unlinkDto);

      expect(ownerProof.prove).toHaveBeenCalledWith('account-1', proof);
      expect(ownerProof.prove.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.$transaction.mock.invocationCallOrder[0],
      );
    });

    it('a failed proof → its 400: nothing locked, deleted or disconnected', async () => {
      ownerProof.prove.mockRejectedValue(wrongProof);

      await expect(
        service.unlink('account-1', 'lm-google', unlinkDto),
      ).rejects.toBe(wrongProof);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(tx.accountLoginMethod.delete).not.toHaveBeenCalled();
      expect(disconnect.disconnectQuietly).not.toHaveBeenCalled();
    });

    it("locks the live account's row FIRST, reading its cooldown, so two unlinks can't both remove the last two logins", async () => {
      await service.unlink('account-1', 'lm-google', unlinkDto);

      expect(tx.account.updateManyAndReturn).toHaveBeenCalledWith({
        where: { id: 'account-1', deletedAt: null },
        data: { updatedAt: ANY_DATE },
        select: { cooldownUntil: true },
      });
      expect(
        tx.account.updateManyAndReturn.mock.invocationCallOrder[0],
      ).toBeLessThan(tx.accountLoginMethod.count.mock.invocationCallOrder[0]);
      expect(tx.account.updateMany).not.toHaveBeenCalled();
    });

    it('deleted meanwhile (the lock matches nothing) → 401: nothing deleted or disconnected', async () => {
      tx.account.updateManyAndReturn.mockResolvedValue([]);

      await expect(
        service.unlink('account-1', 'lm-google', unlinkDto),
      ).rejects.toMatchObject({ name: 'UnauthenticatedError', message: '' });
      expect(tx.accountLoginMethod.delete).not.toHaveBeenCalled();
      expect(disconnect.disconnectQuietly).not.toHaveBeenCalled();
    });

    it('within the 7 days after a password reset or a number change → 403 with the date, after the proof and before anything is read or removed', async () => {
      const windowAhead = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
      tx.account.updateManyAndReturn.mockResolvedValue([
        { cooldownUntil: windowAhead },
      ]);

      const refusal = await service
        .unlink('account-1', 'lm-google', unlinkDto)
        .then(() => null)
        .catch((error: unknown) => error);

      expect(refusal).toMatchObject({
        name: 'CooldownActiveError',
        message: `Unlinking a login is locked until ${windowAhead.toISOString()}: the account's password or phone number changed recently`,
        cooldownUntil: windowAhead,
      });
      expect(ownerProof.prove).toHaveBeenCalled();
      expect(tx.accountLoginMethod.findFirst).not.toHaveBeenCalled();
      expect(tx.accountLoginMethod.delete).not.toHaveBeenCalled();
      expect(disconnect.disconnectQuietly).not.toHaveBeenCalled();
    });

    it('a cooldown that has passed → unlinks as usual', async () => {
      tx.account.updateManyAndReturn.mockResolvedValue([
        { cooldownUntil: new Date(Date.now() - 60 * 1000) },
      ]);

      await service.unlink('account-1', 'lm-google', unlinkDto);

      expect(tx.accountLoginMethod.delete).toHaveBeenCalledWith({
        where: { id: 'lm-google' },
      });
    });

    it('deletes only the caller’s own login', async () => {
      await service.unlink('account-1', 'lm-google', unlinkDto);

      expect(tx.accountLoginMethod.findFirst).toHaveBeenCalledWith({
        where: { id: 'lm-google', accountId: 'account-1' },
      });
      expect(tx.accountLoginMethod.delete).toHaveBeenCalledWith({
        where: { id: 'lm-google' },
      });
    });

    it('not theirs, or no such login → 404, nothing deleted', async () => {
      tx.accountLoginMethod.findFirst.mockResolvedValue(null);

      await expect(
        service.unlink('account-1', 'lm-google', unlinkDto),
      ).rejects.toMatchObject({
        name: 'NotFoundError',
        message: 'Login method not found',
      });
      expect(tx.accountLoginMethod.delete).not.toHaveBeenCalled();
      expect(disconnect.disconnectQuietly).not.toHaveBeenCalled();
    });

    it('the last login → 409, nothing deleted', async () => {
      tx.accountLoginMethod.count.mockResolvedValue(1);

      await expect(
        service.unlink('account-1', 'lm-google', unlinkDto),
      ).rejects.toMatchObject({
        name: 'ConflictError',
        message: 'An account needs at least one way to sign in',
      });
      expect(tx.accountLoginMethod.delete).not.toHaveBeenCalled();
      expect(disconnect.disconnectQuietly).not.toHaveBeenCalled();
    });

    it('then, after the commit, hands the removed row to disconnectQuietly (it decrypts, calls, and logs a failure)', async () => {
      await expect(
        service.unlink('account-1', 'lm-google', unlinkDto),
      ).resolves.toBeUndefined();

      // the row as stored, token still encrypted: decrypting is the disconnect's job
      expect(disconnect.disconnectQuietly).toHaveBeenCalledWith(googleLogin);
      expect(prisma.$transaction.mock.invocationCallOrder[0]).toBeLessThan(
        disconnect.disconnectQuietly.mock.invocationCallOrder[0],
      );
    });
  });
});
