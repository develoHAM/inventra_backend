import {
  UnauthenticatedError,
  UnavailableError,
} from '../common/errors/domain-errors';
import { SocialAuthService } from './social-auth.service';
import { decryptToken } from '../common/token-cipher';
import { ProfileStatus } from '../generated/prisma/enums';
import type { SocialIdentity } from './verifiers/social-identity-verifier';

describe('SocialAuthService', () => {
  let service: SocialAuthService;
  let prisma: {
    accountLoginMethod: { findUnique: jest.Mock };
  };
  let nonces: { issue: jest.Mock; consume: jest.Mock };
  let verifiers: Record<string, { verify: jest.Mock; disconnect: jest.Mock }>;
  let tickets: { create: jest.Mock };
  let auth: { startConfirmedSession: jest.Mock };
  /** The transaction AuthService.startConfirmedSession hands to the check. */
  let sessionTransaction: { accountLoginMethod: { updateMany: jest.Mock } };
  let accounts: { findProfileToOpen: jest.Mock };

  const encryptionKey = Buffer.alloc(32, 7).toString('base64');
  const now = new Date('2026-10-22T10:00:00.000Z');

  const kakaoIdentity: SocialIdentity = {
    provider: 'kakao',
    providerUserId: '4012345678',
    email: 'owner@kakao.com',
    emailVerified: true,
    name: '김사장',
    refreshToken: null,
  };
  const googleIdentity: SocialIdentity = {
    provider: 'google',
    providerUserId: '109876543210',
    email: 'owner@gmail.com',
    emailVerified: true,
    name: 'Kim Owner',
    refreshToken: '1//google-refresh',
  };
  /** A login method row as findUnique returns it (with its account included). */
  const knownLogin = (accountChanges: Record<string, unknown> = {}) => ({
    id: 'login-method-1',
    method: 'kakao',
    providerUserId: '4012345678',
    account: {
      id: 'account-1',
      deletedAt: null,
      lastProfileId: 'profile-1',
      ...accountChanges,
    },
  });
  /** The profile AccountsService decides to open. */
  const openProfile = (changes: Record<string, unknown> = {}) => ({
    id: 'profile-1',
    status: ProfileStatus.ACTIVE,
    companyId: 'company-1',
    roleId: 2,
    ...changes,
  });
  /** The account's company list, as AuthService.startSession returns it. */
  const companies = [
    {
      profileId: 'profile-1',
      status: ProfileStatus.ACTIVE,
      name: '김사장',
      profileImageUrl: null,
      role: { code: 'OWNER', name: 'Owner' },
      company: { id: 'company-1', name: '카페 A' },
    },
  ];
  const kakaoBody = {
    provider: 'kakao' as const,
    credential: { idToken: 'kakao-id-token' },
    nonce: 'raw-nonce',
  };

  beforeEach(() => {
    jest.useFakeTimers({ now: now });
    prisma = {
      accountLoginMethod: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
    };
    nonces = {
      issue: jest.fn().mockResolvedValue({ nonce: 'n', expiresInSeconds: 300 }),
      consume: jest.fn().mockResolvedValue(true),
    };
    const verifierFor = (identity: SocialIdentity) => ({
      verify: jest.fn().mockResolvedValue(identity),
      disconnect: jest.fn(),
    });
    verifiers = {
      kakao: verifierFor(kakaoIdentity),
      google: verifierFor(googleIdentity),
      apple: verifierFor({ ...kakaoIdentity, provider: 'apple' }),
      facebook: verifierFor({ ...kakaoIdentity, provider: 'facebook' }),
    };
    tickets = {
      create: jest.fn().mockResolvedValue({
        signupToken: 'raw-signup-token',
        expiresInSeconds: 900,
        profile: {
          email: 'owner@kakao.com',
          emailVerified: true,
          name: '김사장',
        },
      }),
    };
    sessionTransaction = {
      accountLoginMethod: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    auth = {
      // the shared "sign in to this account" step, under the account lock:
      // it runs the sign-in's own check, then issues our tokens
      startConfirmedSession: jest
        .fn()
        .mockImplementation(
          async (
            _accountId: string,
            profile: unknown,
            confirm: (transaction: unknown) => Promise<void>,
          ) => {
            await confirm(sessionTransaction);
            return {
              accessToken: 'our-access',
              refreshToken: 'our-refresh',
              profile: profile,
              companies: companies,
            };
          },
        ),
    };
    accounts = {
      findProfileToOpen: jest.fn().mockResolvedValue(openProfile()),
    };
    const config = { get: jest.fn().mockReturnValue(encryptionKey) };
    // constructor order: (prisma, nonces, verifiers, tickets, auth, accounts, config)
    service = new SocialAuthService(
      prisma as any,
      nonces as any,
      verifiers,
      tickets as any,
      auth as any,
      accounts as any,
      config as any,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('identify: spends the nonce, then returns what the verifier proved — and touches no account (linking reuses it)', async () => {
    await expect(service.identify(kakaoBody)).resolves.toEqual(kakaoIdentity);

    expect(nonces.consume).toHaveBeenCalledWith('raw-nonce');
    expect(prisma.accountLoginMethod.findUnique).not.toHaveBeenCalled();
    expect(tickets.create).not.toHaveBeenCalled();
  });

  it('identify lowercases the provider email (stored like every email); a missing one stays null', async () => {
    verifiers.kakao.verify.mockResolvedValueOnce({
      ...kakaoIdentity,
      email: 'Owner@Kakao.COM',
    });
    await expect(service.identify(kakaoBody)).resolves.toMatchObject({
      email: 'owner@kakao.com',
    });

    verifiers.kakao.verify.mockResolvedValueOnce({
      ...kakaoIdentity,
      email: null,
    });
    await expect(service.identify(kakaoBody)).resolves.toMatchObject({
      email: null,
    });
  });

  it('issueNonce hands out a nonce from SocialNonceService', async () => {
    await expect(service.issueNonce()).resolves.toEqual({
      nonce: 'n',
      expiresInSeconds: 300,
    });
  });

  describe('the nonce', () => {
    it('is spent BEFORE the provider is asked', async () => {
      await service.signIn(kakaoBody);

      expect(nonces.consume).toHaveBeenCalledWith('raw-nonce');
      expect(nonces.consume.mock.invocationCallOrder[0]).toBeLessThan(
        verifiers.kakao.verify.mock.invocationCallOrder[0],
      );
    });

    it('unknown, expired or already used → 401, the provider is never asked', async () => {
      nonces.consume.mockResolvedValue(false);

      await expect(service.signIn(kakaoBody)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Invalid social credential',
      });
      expect(verifiers.kakao.verify).not.toHaveBeenCalled();
    });

    it('none sent → nothing spent; the verifier decides if one was required', async () => {
      await service.signIn({
        provider: 'google',
        credential: { idToken: 'g' },
      });

      expect(nonces.consume).not.toHaveBeenCalled();
      expect(verifiers.google.verify).toHaveBeenCalledWith(
        { idToken: 'g' },
        undefined,
      );
    });
  });

  it("asks the route's provider, with the credential and the raw nonce", async () => {
    await service.signIn(kakaoBody);

    expect(verifiers.kakao.verify).toHaveBeenCalledWith(
      { idToken: 'kakao-id-token' },
      'raw-nonce',
    );
    expect(verifiers.google.verify).not.toHaveBeenCalled();
  });

  it.each([
    [
      '401 (bad credential)',
      new UnauthenticatedError('Invalid social credential'),
    ],
    [
      '503 (provider unreachable)',
      new UnavailableError('Kakao could not be reached'),
    ],
  ])(
    'a verifier %s passes through; nothing is looked up',
    async (_label, failure) => {
      verifiers.kakao.verify.mockRejectedValue(failure);

      await expect(service.signIn(kakaoBody)).rejects.toBe(failure);
      expect(prisma.accountLoginMethod.findUnique).not.toHaveBeenCalled();
    },
  );

  it('looks the identity up by (provider, provider user id) — never by email', async () => {
    await service.signIn(kakaoBody);

    expect(prisma.accountLoginMethod.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          method_providerUserId: {
            method: 'kakao',
            providerUserId: '4012345678',
          },
        },
      }),
    );
  });

  describe('a new identity → SIGNUP_REQUIRED', () => {
    it('creates a signup ticket from the verified identity and returns it with the profile', async () => {
      await expect(service.signIn(kakaoBody)).resolves.toEqual({
        status: 'SIGNUP_REQUIRED',
        signupToken: 'raw-signup-token',
        expiresInSeconds: 900,
        profile: {
          email: 'owner@kakao.com',
          emailVerified: true,
          name: '김사장',
        },
      });
      expect(tickets.create).toHaveBeenCalledWith(kakaoIdentity);
    });

    it('issues no session', async () => {
      await service.signIn(kakaoBody);

      expect(auth.startConfirmedSession).not.toHaveBeenCalled();
    });
  });

  describe('a known identity → LOGGED_IN', () => {
    beforeEach(() => {
      prisma.accountLoginMethod.findUnique.mockResolvedValue(knownLogin());
    });

    it('issues OUR session, in the same shape as password login (a SessionResponse)', async () => {
      await expect(service.signIn(kakaoBody)).resolves.toEqual({
        status: 'LOGGED_IN',
        accessToken: 'our-access',
        refreshToken: 'our-refresh',
        profile: {
          id: 'profile-1',
          status: ProfileStatus.ACTIVE,
          companyId: 'company-1',
          roleId: 2,
        },
        companies: companies,
      });
      expect(auth.startConfirmedSession).toHaveBeenCalledWith(
        'account-1',
        openProfile(),
        expect.any(Function),
      );
      expect(tickets.create).not.toHaveBeenCalled();
    });

    it("opens the account's last-used profile, as AccountsService decides", async () => {
      await service.signIn(kakaoBody);

      expect(accounts.findProfileToOpen).toHaveBeenCalledWith(
        'account-1',
        'profile-1',
      );
    });

    it('records lastLoginAt as its re-check, under the account lock; no new provider refresh token (Kakao) → the stored one is kept, and the sign-in succeeds', async () => {
      await expect(service.signIn(kakaoBody)).resolves.toMatchObject({
        status: 'LOGGED_IN',
      });

      expect(
        sessionTransaction.accountLoginMethod.updateMany,
      ).toHaveBeenCalledWith({
        where: { id: 'login-method-1' },
        data: { lastLoginAt: now },
      });
    });

    it('the login was unlinked between the provider check and the lock (the write matched nothing) → 401 Invalid social credential', async () => {
      sessionTransaction.accountLoginMethod.updateMany.mockResolvedValue({
        count: 0,
      });

      await expect(service.signIn(kakaoBody)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Invalid social credential',
      });
    });

    it('a new provider refresh token (Google) replaces the stored one, encrypted', async () => {
      prisma.accountLoginMethod.findUnique.mockResolvedValue({
        ...knownLogin(),
        method: 'google',
      });

      await service.signIn({
        provider: 'google',
        credential: { idToken: 'g' },
      });

      const [[{ data }]] = sessionTransaction.accountLoginMethod.updateMany.mock
        .calls as [[{ data: { lastLoginAt: Date; refreshToken: string } }]];
      expect(data.lastLoginAt).toEqual(now);
      expect(data.refreshToken).not.toContain('1//google-refresh');
      expect(decryptToken(data.refreshToken, encryptionKey)).toBe(
        '1//google-refresh',
      );
    });

    it('a pending-approval profile may be opened (same rule as password login)', async () => {
      accounts.findProfileToOpen.mockResolvedValue(
        openProfile({ status: ProfileStatus.PENDING_APPROVAL }),
      );

      await expect(service.signIn(kakaoBody)).resolves.toMatchObject({
        status: 'LOGGED_IN',
      });
    });

    it('a soft-deleted account → 401, no profile looked up, no session, nothing updated', async () => {
      prisma.accountLoginMethod.findUnique.mockResolvedValue(
        knownLogin({ deletedAt: new Date('2026-10-01') }),
      );

      await expect(service.signIn(kakaoBody)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Account cannot sign in',
      });
      expect(accounts.findProfileToOpen).not.toHaveBeenCalled();
      expect(auth.startConfirmedSession).not.toHaveBeenCalled();
      expect(
        sessionTransaction.accountLoginMethod.updateMany,
      ).not.toHaveBeenCalled();
    });

    it('no profile can be opened (no company yet, or every one left…) → signs in with profile null', async () => {
      accounts.findProfileToOpen.mockResolvedValue(null);

      await expect(service.signIn(kakaoBody)).resolves.toMatchObject({
        status: 'LOGGED_IN',
        profile: null,
      });
      expect(auth.startConfirmedSession).toHaveBeenCalledWith(
        'account-1',
        null,
        expect.any(Function),
      );
      // a real sign-in: the login method is still stamped
      expect(
        sessionTransaction.accountLoginMethod.updateMany,
      ).toHaveBeenCalled();
    });
  });
});
