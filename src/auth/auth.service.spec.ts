import {
  InvalidInputError,
  RateLimitedError,
} from '../common/errors/domain-errors';
import type { AuthProfile } from './types/auth-profile';
import { AuthService } from './auth.service';
import type { EmailVerificationService } from '../email-verification/email-verification.service';
import type { SignupDto } from './dto/signup.dto';
import {
  EmailVerificationPurpose,
  PhoneVerificationPurpose,
  ProfileStatus,
  RefreshTokenRevokedReason,
} from '../generated/prisma/enums';
import { NotificationEvent } from '../notifications/notification-events';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { PasswordAttemptsService } from '../rate-limit/password-attempts.service';

/** "Some Date": the moment a row was stamped isn't what these tests check. */
const ANY_DATE: unknown = expect.any(Date);

describe('AuthService', () => {
  let service: AuthService;
  let prisma: any;
  let tx: {
    profile: { create: jest.Mock; update: jest.Mock };
    company: { create: jest.Mock; findUnique: jest.Mock };
    accountLoginMethod: { createMany: jest.Mock };
  };
  let passwordService: { hash: jest.Mock; verify: jest.Mock };
  let tokenService: {
    signAccess: jest.Mock;
    signRefresh: jest.Mock;
    hashToken: jest.Mock;
    verifyRefresh: jest.Mock;
  };
  let phoneVerification: { consume: jest.Mock };
  let emailVerification: { consume: jest.Mock };
  let devices: { unregister: jest.Mock };
  let signupTickets: { consume: jest.Mock };
  let eventEmitter: { emit: jest.Mock };
  let passwordAttempts: {
    reserveSignIn: jest.Mock;
    giveBackSignIn: jest.Mock;
    cancelSignIn: jest.Mock;
  };
  let accounts: {
    createAccount: jest.Mock;
    claimPhone: jest.Mock;
    findProfileToOpen: jest.Mock;
    findOpenableProfile: jest.Mock;
    listCompanies: jest.Mock;
  };

  /** The profile AccountsService opens at login. */
  const openProfile = (changes: Record<string, unknown> = {}) => ({
    id: 'profile-1',
    status: ProfileStatus.ACTIVE,
    companyId: 'company-1',
    roleId: 2,
    ...changes,
  });

  /** The account's company list, as AccountsService.listCompanies returns it. */
  const companies = [
    {
      profileId: 'profile-1',
      status: ProfileStatus.ACTIVE,
      name: 'Jane Owner',
      profileImageUrl: null,
      role: { code: 'OWNER', name: 'Owner' },
      company: { id: 'company-1', name: 'Acme' },
    },
  ];

  /** A spent Kakao ticket whose provider email is verified. */
  const kakaoTicket = {
    provider: 'kakao',
    providerUserId: '4012345678',
    email: 'owner@kakao.com',
    emailVerified: true,
    name: '김사장',
    providerRefreshToken: null,
  };

  beforeEach(() => {
    // transaction-scoped client used by signup
    tx = {
      profile: {
        create: jest.fn().mockResolvedValue({ id: 'profile-1' }),
        update: jest.fn().mockResolvedValue({
          id: 'profile-1',
          status: 'PENDING_APPROVAL',
          companyId: 'company-1',
          roleId: 2,
        }),
      },
      company: {
        create: jest.fn().mockResolvedValue({ id: 'company-1' }),
        // member signup looks the join code up inside its transaction
        findUnique: jest.fn().mockResolvedValue({
          id: 'company-1',
          joinCode: '48291307',
        }),
      },
      // the first login method: ON CONFLICT DO NOTHING → count 1 inserted, 0 skipped
      accountLoginMethod: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };

    prisma = {
      accountLoginMethod: {
        findFirst: jest.fn().mockResolvedValue(null),
        // a sign-in's re-check: the login still has the hash just verified
        count: jest.fn().mockResolvedValue(1),
      },
      // the devices a sign-out everywhere removes (the reuse alarm)
      deviceToken: {
        findMany: jest.fn().mockResolvedValue([{ token: 'old-phone' }]),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      // null default = "not taken" (register tax-ID check) / "not found" (member join-code)
      company: { findUnique: jest.fn().mockResolvedValue(null) },
      role: {
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ id: 2, code: 'OWNER' }),
      },
      account: {
        // null default = "phone not taken" (the phone lives on the account)
        findFirst: jest.fn().mockResolvedValue(null),
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ phone: '01012345678' }),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      refreshToken: {
        create: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };

    passwordService = {
      hash: jest.fn().mockResolvedValue('hashed-pw'),
      verify: jest.fn().mockResolvedValue(true),
    };
    tokenService = {
      signAccess: jest.fn().mockResolvedValue('access-token'),
      signRefresh: jest.fn().mockResolvedValue({
        token: 'refresh-token',
        jti: 'jti-1',
        expiresAt: new Date('2030-01-01T00:00:00Z'),
      }),
      hashToken: jest.fn().mockReturnValue('hashed-refresh'),
      verifyRefresh: jest
        .fn()
        .mockResolvedValue({ accountId: 'account-1', jti: 'jti-1' }),
    };

    phoneVerification = { consume: jest.fn().mockResolvedValue(undefined) };
    emailVerification = { consume: jest.fn().mockResolvedValue(undefined) };
    devices = { unregister: jest.fn().mockResolvedValue(undefined) };
    signupTickets = { consume: jest.fn().mockResolvedValue(kakaoTicket) };
    accounts = {
      createAccount: jest.fn().mockResolvedValue('account-1'),
      claimPhone: jest.fn().mockResolvedValue(true),
      findProfileToOpen: jest.fn().mockResolvedValue(openProfile()),
      findOpenableProfile: jest.fn().mockResolvedValue(openProfile()),
      listCompanies: jest.fn().mockResolvedValue(companies),
    };
    eventEmitter = { emit: jest.fn().mockReturnValue(true) };
    passwordAttempts = {
      reserveSignIn: jest.fn().mockResolvedValue(undefined),
      giveBackSignIn: jest.fn().mockResolvedValue(undefined),
      cancelSignIn: jest.fn().mockResolvedValue(undefined),
    };
    // constructor order: (prisma, passwordService, tokenService,
    // phoneVerification, devices, signupTickets, accounts, emailVerification,
    // eventEmitter, passwordAttempts)
    service = new AuthService(
      prisma,
      passwordService,
      tokenService as any,
      phoneVerification as any,
      devices as any,
      signupTickets as any,
      accounts as any,
      emailVerification as unknown as EmailVerificationService,
      eventEmitter as unknown as EventEmitter2,
      passwordAttempts as unknown as PasswordAttemptsService,
    );
  });

  describe('signup (the sign-in only: an account and its first login method)', () => {
    const passwordSignup: SignupDto = {
      phone: '01055556666',
      phoneVerificationToken: 'signup-phone-token',
      credentials: {
        type: 'password',
        email: 'sam@acme.com',
        password: 'password123',
        emailVerificationToken: 'signup-email-token',
      },
    };
    const socialSignup = {
      phone: '01055556666',
      phoneVerificationToken: 'signup-phone-token',
      credentials: { type: 'social', signupToken: 'raw-signup-token' },
    };

    beforeEach(() => {
      accounts.listCompanies.mockResolvedValue([]); // a brand-new account belongs nowhere
    });

    it('answers a session with no company open: profile null, companies []', async () => {
      const result = await service.signup(passwordSignup as any);

      expect(tokenService.signAccess).toHaveBeenCalledWith({
        accountId: 'account-1',
        profileId: null,
      });
      expect(prisma.refreshToken.create).toHaveBeenCalledWith({
        data: {
          accountId: 'account-1',
          profileId: null,
          tokenHash: 'hashed-refresh',
          expiresAt: expect.any(Date),
        },
      });
      expect(accounts.listCompanies).toHaveBeenCalledWith('account-1');
      expect(result).toEqual({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        profile: null,
        companies: [],
      });
    });

    it('creates the account with the verified phone and its password login — and no profile, no company', async () => {
      await service.signup(passwordSignup as any);

      expect(accounts.createAccount).toHaveBeenCalledWith(tx, '01055556666');
      expect(tx.accountLoginMethod.createMany).toHaveBeenCalledWith({
        data: [
          {
            method: 'local',
            email: 'sam@acme.com',
            passwordHash: 'hashed-pw',
            emailVerified: true, // proven by the SIGNUP email code
            accountId: 'account-1',
          },
        ],
        skipDuplicates: true,
      });
      expect(tx.profile.create).not.toHaveBeenCalled();
      expect(tx.company.create).not.toHaveBeenCalled();
    });

    it('spends the SIGNUP phone token inside the transaction, before the account is created', async () => {
      await service.signup(passwordSignup as any);

      expect(phoneVerification.consume).toHaveBeenCalledWith(tx, {
        token: 'signup-phone-token',
        phone: '01055556666',
        purpose: PhoneVerificationPurpose.SIGNUP,
      });
      expect(
        phoneVerification.consume.mock.invocationCallOrder[0],
      ).toBeLessThan(accounts.createAccount.mock.invocationCallOrder[0]);
    });

    it('spends the SIGNUP email proof of the login email inside the transaction, before the account is created', async () => {
      await service.signup(passwordSignup);

      expect(emailVerification.consume).toHaveBeenCalledWith(tx, {
        token: 'signup-email-token',
        email: 'sam@acme.com',
        purpose: EmailVerificationPurpose.SIGNUP,
      });
      expect(
        emailVerification.consume.mock.invocationCallOrder[0],
      ).toBeLessThan(accounts.createAccount.mock.invocationCallOrder[0]);
    });

    it('a bad email proof → its 400 passes through: no account, no session', async () => {
      emailVerification.consume.mockRejectedValue(
        new InvalidInputError('Invalid or expired email verification'),
      );

      await expect(service.signup(passwordSignup)).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Invalid or expired email verification',
      });
      expect(accounts.createAccount).not.toHaveBeenCalled();
      expect(tokenService.signAccess).not.toHaveBeenCalled(); // no session
    });

    it('starts the session only AFTER the transaction commits (the account must be visible to it)', async () => {
      prisma.$transaction.mockImplementation(async (callback: any) => {
        const result = await callback(tx);
        // still inside the transaction: no session row yet
        expect(prisma.refreshToken.create).not.toHaveBeenCalled();
        return result;
      });

      await service.signup(passwordSignup as any);

      expect(prisma.refreshToken.create).toHaveBeenCalledTimes(1);
    });

    it('hashes the password BEFORE the transaction (argon2 is slow)', async () => {
      await service.signup(passwordSignup as any);

      expect(passwordService.hash).toHaveBeenCalledWith('password123');
      expect(passwordService.hash.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.$transaction.mock.invocationCallOrder[0],
      );
    });

    describe('a social signup', () => {
      it('spends the ticket inside the transaction and links the provider identity', async () => {
        await service.signup(socialSignup as any);

        expect(signupTickets.consume).toHaveBeenCalledWith(
          tx,
          'raw-signup-token',
        );
        expect(tx.accountLoginMethod.createMany).toHaveBeenCalledWith({
          data: [
            {
              method: 'kakao',
              providerUserId: '4012345678',
              email: 'owner@kakao.com',
              emailVerified: true,
              refreshToken: null,
              accountId: 'account-1',
            },
          ],
          skipDuplicates: true,
        });
      });

      it('no password: no email-taken check, no hashing, no email proof', async () => {
        await service.signup(socialSignup as any);

        expect(prisma.accountLoginMethod.findFirst).not.toHaveBeenCalled();
        expect(passwordService.hash).not.toHaveBeenCalled();
        expect(emailVerification.consume).not.toHaveBeenCalled();
      });

      it('an invalid ticket → its error passes through: no account, no session', async () => {
        signupTickets.consume.mockRejectedValue(
          new InvalidInputError('Invalid or expired signup token'),
        );

        await expect(service.signup(socialSignup as any)).rejects.toMatchObject(
          {
            name: 'InvalidInputError',
            message: 'Invalid or expired signup token',
          },
        );
        expect(accounts.createAccount).not.toHaveBeenCalled();
        expect(prisma.refreshToken.create).not.toHaveBeenCalled();
      });

      it('the identity got registered meanwhile (count 0) → 409, no session', async () => {
        tx.accountLoginMethod.createMany.mockResolvedValue({ count: 0 });

        await expect(service.signup(socialSignup as any)).rejects.toMatchObject(
          {
            name: 'ConflictError',
            message: 'This account is already registered',
          },
        );
        expect(prisma.refreshToken.create).not.toHaveBeenCalled();
      });
    });

    describe('409s', () => {
      it('an email a password login already has → 409 before anything is spent', async () => {
        prisma.accountLoginMethod.findFirst.mockResolvedValue({ id: 'lm-1' });

        await expect(
          service.signup(passwordSignup as any),
        ).rejects.toMatchObject({
          name: 'ConflictError',
          message: 'Email already registered',
        });
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(phoneVerification.consume).not.toHaveBeenCalled();
      });

      it("only a PASSWORD login's email counts as taken (a social login's provider email doesn't)", async () => {
        await service.signup(passwordSignup);

        expect(loginMethods().findFirst).toHaveBeenCalledWith({
          where: { method: 'local', email: 'sam@acme.com' },
        });
      });

      it('a phone a live account already has → 409 before anything is spent', async () => {
        prisma.account.findFirst.mockResolvedValue({ id: 'account-9' });

        await expect(
          service.signup(passwordSignup as any),
        ).rejects.toMatchObject({
          name: 'ConflictError',
          message: 'Phone already registered',
        });
        expect(prisma.account.findFirst).toHaveBeenCalledWith({
          where: { phone: '01055556666', deletedAt: null },
          select: { id: true },
        });
        expect(prisma.$transaction).not.toHaveBeenCalled();
      });

      it('claims the number inside the transaction, right after the account exists (phone_claims decides)', async () => {
        await service.signup(passwordSignup);

        expect(accounts.claimPhone).toHaveBeenCalledWith(
          tx,
          'account-1',
          '01055556666',
        );
        expect(accounts.createAccount.mock.invocationCallOrder[0]).toBeLessThan(
          accounts.claimPhone.mock.invocationCallOrder[0],
        );
        expect(accounts.claimPhone.mock.invocationCallOrder[0]).toBeLessThan(
          tx.accountLoginMethod.createMany.mock.invocationCallOrder[0],
        );
      });

      it('the phone got taken meanwhile (the claim inserted nothing) → 409 thrown inside: no login method, no session', async () => {
        accounts.claimPhone.mockResolvedValue(false);

        await expect(
          service.signup(passwordSignup as any),
        ).rejects.toMatchObject({
          name: 'ConflictError',
          message: 'Phone already registered',
        });
        expect(tx.accountLoginMethod.createMany).not.toHaveBeenCalled();
        expect(prisma.refreshToken.create).not.toHaveBeenCalled();
      });

      it('the email got taken meanwhile (count 0) → 409 Email already registered, no session', async () => {
        tx.accountLoginMethod.createMany.mockResolvedValue({ count: 0 });

        await expect(
          service.signup(passwordSignup as any),
        ).rejects.toMatchObject({
          name: 'ConflictError',
          message: 'Email already registered',
        });
        expect(prisma.refreshToken.create).not.toHaveBeenCalled();
      });
    });
  });

  describe('login', () => {
    const loginDto = { email: 'jane@acme.com', password: 'password123' };
    const ip = '203.0.113.9';

    beforeEach(() => {
      runSessionTransactionsOnPrisma();
    });

    /** The password login, with the account it belongs to. */
    const passwordLogin = (accountChanges: Record<string, unknown> = {}) => ({
      id: 'login-1',
      passwordHash: 'stored-hash',
      account: {
        id: 'account-1',
        deletedAt: null,
        lastProfileId: 'profile-1',
        ...accountChanges,
      },
    });

    it('finds the password login by email, with its account', async () => {
      prisma.accountLoginMethod.findFirst.mockResolvedValue(passwordLogin());

      await service.login(loginDto, ip);

      expect(prisma.accountLoginMethod.findFirst).toHaveBeenCalledWith({
        where: { email: 'jane@acme.com', method: 'local' },
        include: {
          account: {
            select: { id: true, deletedAt: true, lastProfileId: true },
          },
        },
      });
    });

    it("opens the profile AccountsService picks (the account's last-used one) and returns a SessionResponse", async () => {
      prisma.accountLoginMethod.findFirst.mockResolvedValue(passwordLogin());

      const result = await service.login(loginDto, ip);

      // verify(storedHash, candidate) — argument order matters
      expect(passwordService.verify).toHaveBeenCalledWith(
        'stored-hash',
        'password123',
      );
      expect(accounts.findProfileToOpen).toHaveBeenCalledWith(
        'account-1',
        'profile-1',
      );
      expect(tokenService.signAccess).toHaveBeenCalledWith({
        accountId: 'account-1',
        profileId: 'profile-1',
      });
      expect(prisma.refreshToken.create).toHaveBeenCalledWith({
        data: {
          accountId: 'account-1',
          profileId: 'profile-1',
          tokenHash: 'hashed-refresh',
          expiresAt: expect.any(Date),
        },
      });
      expect(accounts.listCompanies).toHaveBeenCalledWith('account-1');
      expect(result).toEqual({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        profile: {
          id: 'profile-1',
          status: ProfileStatus.ACTIVE,
          companyId: 'company-1',
          roleId: 2,
        },
        companies: companies, // the company dropdown
      });
    });

    it('a PENDING profile may be opened (lands on the pending screen)', async () => {
      prisma.accountLoginMethod.findFirst.mockResolvedValue(passwordLogin());
      accounts.findProfileToOpen.mockResolvedValue(
        openProfile({ status: ProfileStatus.PENDING_APPROVAL }),
      );

      const result = await service.login(loginDto, ip);

      expect(result.profile?.status).toBe(ProfileStatus.PENDING_APPROVAL);
    });

    it('rejects an unknown email with a generic 401 (no enumeration)', async () => {
      prisma.accountLoginMethod.findFirst.mockResolvedValue(null);

      await expect(service.login(loginDto, ip)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Invalid credentials',
      });
      expect(passwordService.verify).not.toHaveBeenCalled();
    });

    it('rejects a wrong password with a generic 401', async () => {
      prisma.accountLoginMethod.findFirst.mockResolvedValue(passwordLogin());
      passwordService.verify.mockResolvedValue(false);

      await expect(service.login(loginDto, ip)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Invalid credentials',
      });
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('no profile can be opened (no company yet, or every one left…) → signs in with profile null', async () => {
      prisma.accountLoginMethod.findFirst.mockResolvedValue(passwordLogin());
      accounts.findProfileToOpen.mockResolvedValue(null);
      accounts.listCompanies.mockResolvedValue([]);

      const result = await service.login(loginDto, ip);

      // a session of the account with nothing open: the app shows join-or-create
      expect(tokenService.signAccess).toHaveBeenCalledWith({
        accountId: 'account-1',
        profileId: null,
      });
      expect(prisma.refreshToken.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          accountId: 'account-1',
          profileId: null,
        }),
      });
      expect(result).toEqual({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        profile: null,
        companies: [],
      });
    });

    it('locks the live account, re-checks the hash it verified, then inserts the session: all in ONE transaction (a reset can only come before or after)', async () => {
      loginMethods().findFirst.mockResolvedValue(passwordLogin());
      const insertedInside: boolean[] = [];
      refreshTokens().create.mockImplementation(() => {
        insertedInside.push(insideTransaction);
        return Promise.resolve({});
      });

      await service.login(loginDto, ip);

      expect(accountRows().updateMany).toHaveBeenCalledWith({
        where: { id: 'account-1', deletedAt: null },
        data: { updatedAt: ANY_DATE },
      });
      expect(loginMethods().count).toHaveBeenCalledWith({
        where: { id: 'login-1', passwordHash: 'stored-hash' },
      });
      const lock = accountRows().updateMany.mock.invocationCallOrder[0];
      const recheck = loginMethods().count.mock.invocationCallOrder[0];
      const insert = refreshTokens().create.mock.invocationCallOrder[0];
      expect(lock).toBeLessThan(recheck);
      expect(recheck).toBeLessThan(insert);
      expect(insertedInside).toEqual([true]);
    });

    it('the password changed between the check and the lock (a reset got there first) → 401 Invalid credentials, no session', async () => {
      loginMethods().findFirst.mockResolvedValue(passwordLogin());
      loginMethods().count.mockResolvedValue(0);

      await expect(service.login(loginDto, ip)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Invalid credentials',
      });
      expect(refreshTokens().create).not.toHaveBeenCalled();
    });

    it('the account was deleted between the check and the lock → 401 Account cannot sign in, no session', async () => {
      loginMethods().findFirst.mockResolvedValue(passwordLogin());
      accountRows().updateMany.mockResolvedValue({ count: 0 });

      await expect(service.login(loginDto, ip)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Account cannot sign in',
      });
      expect(loginMethods().count).not.toHaveBeenCalled();
      expect(refreshTokens().create).not.toHaveBeenCalled();
    });

    it('a soft-deleted account → 401, no profile looked up, no session', async () => {
      prisma.accountLoginMethod.findFirst.mockResolvedValue(
        passwordLogin({ deletedAt: new Date('2026-12-01') }),
      );

      await expect(service.login(loginDto, ip)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Account cannot sign in',
      });
      expect(accounts.findProfileToOpen).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    describe('wrong passwords are counted', () => {
      it('counts the attempt by email and address BEFORE the lookup', async () => {
        loginMethods().findFirst.mockResolvedValue(passwordLogin());

        await service.login(loginDto, ip);

        expect(passwordAttempts.reserveSignIn).toHaveBeenCalledTimes(1);
        expect(passwordAttempts.reserveSignIn).toHaveBeenCalledWith(
          'jane@acme.com',
          '203.0.113.9',
        );
        expect(
          passwordAttempts.reserveSignIn.mock.invocationCallOrder[0],
        ).toBeLessThan(loginMethods().findFirst.mock.invocationCallOrder[0]);
      });

      it('too many: its 429 passes through, and nothing is looked up or verified', async () => {
        const refusal = new RateLimitedError('Too many sign-in attempts', 60);
        passwordAttempts.reserveSignIn.mockRejectedValue(refusal);

        await expect(service.login(loginDto, ip)).rejects.toBe(refusal);
        expect(loginMethods().findFirst).not.toHaveBeenCalled();
        expect(passwordService.verify).not.toHaveBeenCalled();
        // a refused attempt was never counted, so there is nothing to cancel
        expect(passwordAttempts.cancelSignIn).not.toHaveBeenCalled();
      });

      it('the database fails during the lookup → not a wrong guess: cancelled, and the failure passes through', async () => {
        const failure = new Error("Can't reach database server");
        loginMethods().findFirst.mockRejectedValue(failure);

        await expect(service.login(loginDto, ip)).rejects.toBe(failure);
        expect(passwordAttempts.cancelSignIn).toHaveBeenCalledTimes(1);
        expect(passwordAttempts.cancelSignIn).toHaveBeenCalledWith(
          'jane@acme.com',
          '203.0.113.9',
        );
        expect(passwordAttempts.giveBackSignIn).not.toHaveBeenCalled();
      });

      it('argon2 fails → not a wrong guess: cancelled, and the failure passes through', async () => {
        const failure = new Error('Memory allocation error');
        loginMethods().findFirst.mockResolvedValue(passwordLogin());
        passwordService.verify.mockRejectedValue(failure);

        await expect(service.login(loginDto, ip)).rejects.toBe(failure);
        expect(passwordAttempts.cancelSignIn).toHaveBeenCalledTimes(1);
        expect(passwordAttempts.giveBackSignIn).not.toHaveBeenCalled();
      });

      it('a right password gives its count back, before the profile is chosen', async () => {
        loginMethods().findFirst.mockResolvedValue(passwordLogin());

        await service.login(loginDto, ip);

        expect(passwordAttempts.giveBackSignIn).toHaveBeenCalledTimes(1);
        expect(passwordAttempts.giveBackSignIn).toHaveBeenCalledWith(
          'jane@acme.com',
          '203.0.113.9',
        );
        expect(
          passwordAttempts.giveBackSignIn.mock.invocationCallOrder[0],
        ).toBeLessThan(accounts.findProfileToOpen.mock.invocationCallOrder[0]);
      });

      it('a right password on a deleted account gives back too (it was no guess), and is still a 401', async () => {
        loginMethods().findFirst.mockResolvedValue(
          passwordLogin({ deletedAt: new Date('2026-12-01') }),
        );

        await expect(service.login(loginDto, ip)).rejects.toMatchObject({
          name: 'UnauthenticatedError',
          message: 'Account cannot sign in',
        });
        expect(passwordAttempts.giveBackSignIn).toHaveBeenCalledWith(
          'jane@acme.com',
          '203.0.113.9',
        );
      });

      it('a wrong password stays counted', async () => {
        loginMethods().findFirst.mockResolvedValue(passwordLogin());
        passwordService.verify.mockResolvedValue(false);

        await expect(service.login(loginDto, ip)).rejects.toMatchObject({
          message: 'Invalid credentials',
        });
        expect(passwordAttempts.reserveSignIn).toHaveBeenCalledTimes(1);
        expect(passwordAttempts.giveBackSignIn).not.toHaveBeenCalled();
        expect(passwordAttempts.cancelSignIn).not.toHaveBeenCalled();
      });

      it('an email with no account is counted the same way (a 429 tells nothing about it)', async () => {
        loginMethods().findFirst.mockResolvedValue(null);

        await expect(service.login(loginDto, ip)).rejects.toMatchObject({
          message: 'Invalid credentials',
        });
        expect(passwordAttempts.reserveSignIn).toHaveBeenCalledTimes(1);
        expect(passwordAttempts.giveBackSignIn).not.toHaveBeenCalled();
        expect(passwordAttempts.cancelSignIn).not.toHaveBeenCalled();
      });
    });
  });

  /** The refresh-token mocks, typed (this suite's prisma is untyped). */
  const refreshTokens = () =>
    (
      prisma as {
        refreshToken: {
          findUnique: jest.Mock;
          updateMany: jest.Mock;
          create: jest.Mock;
        };
      }
    ).refreshToken;
  /** The account-row mocks (the lock), typed the same way. */
  const accountRows = () =>
    (prisma as { account: { updateMany: jest.Mock; update: jest.Mock } })
      .account;
  /** The device mocks, typed the same way. */
  const deviceRows = () =>
    (prisma as { deviceToken: { findMany: jest.Mock; deleteMany: jest.Mock } })
      .deviceToken;
  /** prisma.$transaction, typed. */
  const transactions = () =>
    (prisma as { $transaction: jest.Mock }).$transaction;
  /**
   * A session's statements run on the transaction's client: here, the same
   * mocks, with a flag telling whether a statement ran inside it.
   */
  let insideTransaction = false;
  const runSessionTransactionsOnPrisma = () => {
    transactions().mockImplementation(
      async (work: (client: unknown) => Promise<unknown>) => {
        insideTransaction = true;
        try {
          return await work(prisma);
        } finally {
          insideTransaction = false;
        }
      },
    );
  };
  /** The login-method mocks outside the transaction, typed the same way. */
  const loginMethods = () =>
    (
      prisma as {
        accountLoginMethod: { findFirst: jest.Mock; count: jest.Mock };
      }
    ).accountLoginMethod;

  /** A live session of account-1, with profile-1 open; the account last chose profile-2. */
  const storedSession = (changes: Record<string, unknown> = {}) => ({
    tokenHash: 'hashed-refresh',
    accountId: 'account-1',
    profileId: 'profile-1',
    revokedAt: null,
    revokedReason: null,
    expiresAt: new Date('2030-01-01T00:00:00Z'),
    account: { deletedAt: null, lastProfileId: 'profile-2' },
    ...changes,
  });

  /**
   * The reuse alarm's transaction, on its OWN mocks: a statement that ran on
   * this.prisma instead of the transaction would show up as missing here.
   * `lockedRows`: what the lock returns (the account's last sign-out
   * everywhere; [] = deleted).
   */
  const alarmTransaction = (
    lockedRows: { lastSignedOutAt: Date | null }[] = [
      { lastSignedOutAt: null },
    ],
  ) => {
    const alarm = {
      account: {
        updateManyAndReturn: jest.fn().mockResolvedValue(lockedRows),
        update: jest.fn().mockResolvedValue({}),
      },
      refreshToken: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) },
      deviceToken: {
        findMany: jest.fn().mockResolvedValue([{ token: 'old-phone' }]),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    transactions().mockImplementation(
      async (work: (client: unknown) => Promise<unknown>) => work(alarm),
    );
    return alarm;
  };

  describe('refresh (rotation + reuse detection)', () => {
    const refreshDto = { refreshToken: 'refresh-token-string' };

    beforeEach(() => {
      runSessionTransactionsOnPrisma();
    });

    it('locks the live account FIRST, then rotates, then inserts the new session, all in ONE transaction (a sign-out can only come before or after)', async () => {
      refreshTokens().findUnique.mockResolvedValue(storedSession());
      const insertedInside: boolean[] = [];
      refreshTokens().create.mockImplementation(() => {
        insertedInside.push(insideTransaction);
        return Promise.resolve({});
      });

      await service.refresh(refreshDto);

      expect(accountRows().updateMany).toHaveBeenCalledWith({
        where: { id: 'account-1', deletedAt: null },
        data: { updatedAt: ANY_DATE },
      });
      const lock = accountRows().updateMany.mock.invocationCallOrder[0];
      const rotation = refreshTokens().updateMany.mock.invocationCallOrder[0];
      const insert = refreshTokens().create.mock.invocationCallOrder[0];
      expect(lock).toBeLessThan(rotation);
      expect(rotation).toBeLessThan(insert);
      expect(insertedInside).toEqual([true]);
    });

    it('the account was deleted meanwhile (the lock matched nothing) → 401, nothing rotated or created', async () => {
      refreshTokens().findUnique.mockResolvedValue(storedSession());
      accountRows().updateMany.mockResolvedValue({ count: 0 });

      await expect(service.refresh(refreshDto)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Invalid refresh token',
      });
      expect(refreshTokens().updateMany).not.toHaveBeenCalled();
      expect(refreshTokens().create).not.toHaveBeenCalled();
    });

    it("finds the session by the token's hash, with the account's deletedAt and lastProfileId", async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(storedSession());

      await service.refresh(refreshDto);

      expect(prisma.refreshToken.findUnique).toHaveBeenCalledWith({
        where: { tokenHash: 'hashed-refresh' },
        include: {
          account: { select: { deletedAt: true, lastProfileId: true } },
        },
      });
    });

    it("rotates: revokes the old token and keeps the session's profile while it is still openable", async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(storedSession());

      const result = await service.refresh(refreshDto);

      expect(accounts.findOpenableProfile).toHaveBeenCalledWith(
        'account-1',
        'profile-1',
      );
      // kept: no fallback was needed, so lastProfileId was never consulted
      expect(accounts.findProfileToOpen).not.toHaveBeenCalled();
      // old token revoked, as ROTATED: if it ever comes back, it was copied
      expect(refreshTokens().updateMany).toHaveBeenCalledWith({
        where: { tokenHash: 'hashed-refresh', revokedAt: null },
        data: {
          revokedAt: ANY_DATE,
          revokedReason: RefreshTokenRevokedReason.ROTATED,
        },
      });
      // new pair issued + stored, the session keeps its open profile
      expect(prisma.refreshToken.create).toHaveBeenCalledWith({
        data: {
          accountId: 'account-1',
          profileId: 'profile-1',
          tokenHash: 'hashed-refresh',
          expiresAt: expect.any(Date),
        },
      });
      expect(result).toEqual({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        profile: openProfile(),
        companies: companies,
      });
    });

    it("Review Focus 3: the session's profile stopped being openable → falls back the sign-in way (lastProfileId)", async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(storedSession());
      accounts.findOpenableProfile.mockResolvedValue(null); // left, suspended or deleted
      accounts.findProfileToOpen.mockResolvedValue(
        openProfile({ id: 'profile-2', companyId: 'company-2' }),
      );

      const result = await service.refresh(refreshDto);

      expect(accounts.findProfileToOpen).toHaveBeenCalledWith(
        'account-1',
        'profile-2', // the account's last choice, not the dead session profile
      );
      expect(tokenService.signAccess).toHaveBeenCalledWith({
        accountId: 'account-1',
        profileId: 'profile-2',
      });
      expect(prisma.refreshToken.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ profileId: 'profile-2' }),
      });
      expect(result.profile?.id).toBe('profile-2');
    });

    it('Review Focus 3: nothing openable any more → the new session has no profile (never the dead one)', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(storedSession());
      accounts.findOpenableProfile.mockResolvedValue(null);
      accounts.findProfileToOpen.mockResolvedValue(null);
      accounts.listCompanies.mockResolvedValue([]);

      const result = await service.refresh(refreshDto);

      expect(tokenService.signAccess).toHaveBeenCalledWith({
        accountId: 'account-1',
        profileId: null,
      });
      expect(result.profile).toBeNull();
      expect(result.companies).toEqual([]);
    });

    it('a session with no profile open → straight to the sign-in choice (e.g. a company joined since)', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(
        storedSession({ profileId: null }),
      );

      await service.refresh(refreshDto);

      expect(accounts.findOpenableProfile).not.toHaveBeenCalled();
      expect(accounts.findProfileToOpen).toHaveBeenCalledWith(
        'account-1',
        'profile-2',
      );
    });

    it('a soft-deleted account → 401, nothing revoked or issued', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(
        storedSession({
          account: { deletedAt: new Date('2026-11-01'), lastProfileId: null },
        }),
      );

      await expect(service.refresh(refreshDto as any)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Invalid refresh token',
      });
      expect(refreshTokens().updateMany).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('the token was revoked between the read and the rotation (a sign-out at the same instant) → 401, no new session', async () => {
      refreshTokens().findUnique.mockResolvedValue(storedSession());
      refreshTokens().updateMany.mockResolvedValue({ count: 0 });

      await expect(service.refresh(refreshDto)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Invalid refresh token',
      });
      expect(refreshTokens().create).not.toHaveBeenCalled();
    });

    it('rejects an invalid refresh JWT with 401', async () => {
      tokenService.verifyRefresh.mockRejectedValue(new Error('bad'));

      await expect(service.refresh(refreshDto as any)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Invalid refresh token',
      });
      expect(prisma.refreshToken.findUnique).not.toHaveBeenCalled();
    });

    it('rejects a token that is not in the store with 401', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(null);

      await expect(service.refresh(refreshDto as any)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Invalid refresh token',
      });
      expect(refreshTokens().updateMany).not.toHaveBeenCalled();
    });

    it.each([
      [
        'ROTATED (exchanged at a refresh or a switch)',
        RefreshTokenRevokedReason.ROTATED,
      ],
      ['without a reason (a row from before reasons: as before)', null],
    ])(
      "detects reuse: a token revoked as %s coming back was copied → ALL the account's sessions revoked, 401",
      async (_label, reason) => {
        refreshTokens().findUnique.mockResolvedValue(
          storedSession({
            revokedAt: new Date('2027-01-01T00:00:00Z'),
            revokedReason: reason,
          }),
        );
        const alarm = alarmTransaction();

        await expect(service.refresh(refreshDto)).rejects.toMatchObject({
          name: 'UnauthenticatedError',
          message: 'Refresh token reuse detected',
        });
        // a sign-out everywhere, like a reset: under the live account lock,
        // which also reads the account's last sign-out everywhere…
        expect(alarm.account.updateManyAndReturn).toHaveBeenCalledWith({
          where: { id: 'account-1', deletedAt: null },
          data: { updatedAt: ANY_DATE },
          select: { lastSignedOutAt: true },
        });
        // …older access tokens refused from now on…
        expect(alarm.account.update).toHaveBeenCalledWith({
          where: { id: 'account-1' },
          data: { lastSignedOutAt: ANY_DATE },
        });
        // …every session, whichever company each had open, ended on purpose
        // (so none of THEM sets the alarm off again)…
        expect(alarm.refreshToken.updateMany).toHaveBeenCalledWith({
          where: { accountId: 'account-1', revokedAt: null },
          data: {
            revokedAt: ANY_DATE,
            revokedReason: RefreshTokenRevokedReason.SIGNED_OUT,
          },
        });
        // …and the devices read, then removed
        expect(alarm.deviceToken.findMany).toHaveBeenCalledWith({
          where: { accountId: 'account-1' },
          select: { token: true },
        });
        expect(alarm.deviceToken.deleteMany).toHaveBeenCalledWith({
          where: { accountId: 'account-1' },
        });
        // every write went through the transaction, none through this.prisma
        expect(accountRows().update).not.toHaveBeenCalled();
        expect(refreshTokens().updateMany).not.toHaveBeenCalled();
        expect(deviceRows().deleteMany).not.toHaveBeenCalled();
        // after the commit, the alert, with one last push to those devices
        expect(eventEmitter.emit).toHaveBeenCalledWith(
          NotificationEvent.ACCOUNT_REUSE_DETECTED,
          { accountId: 'account-1', signedOutDeviceTokens: ['old-phone'] },
        );
        expect(transactions().mock.invocationCallOrder[0]).toBeLessThan(
          eventEmitter.emit.mock.invocationCallOrder[0],
        );
        // and NO new session issued
        expect(refreshTokens().create).not.toHaveBeenCalled();
      },
    );

    it('the alarm reads its sign-out moment AFTER the account lock (later than any token issued while it waited)', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-07T09:00:00.000Z') });
      try {
        const afterTheWait = new Date('2026-12-07T09:00:03.000Z');
        refreshTokens().findUnique.mockResolvedValue(
          storedSession({
            revokedAt: new Date('2027-01-01T00:00:00Z'),
            revokedReason: RefreshTokenRevokedReason.ROTATED,
          }),
        );
        const alarm = alarmTransaction();
        alarm.account.updateManyAndReturn.mockImplementation(() => {
          jest.setSystemTime(afterTheWait); // the lock made us wait 3 s
          return Promise.resolve([{ lastSignedOutAt: null }]);
        });

        await expect(service.refresh(refreshDto)).rejects.toMatchObject({
          name: 'UnauthenticatedError',
          message: 'Refresh token reuse detected',
        });
        expect(alarm.account.update).toHaveBeenCalledWith({
          where: { id: 'account-1' },
          data: { lastSignedOutAt: afterTheWait },
        });
      } finally {
        jest.useRealTimers(); // even when an expectation fails
      }
    });

    it.each([
      [
        'after the rotation (this alarm, on an earlier replay)',
        '2027-01-01T00:05:00Z',
      ],
      ['at the very moment of the rotation', '2027-01-01T00:00:00Z'],
    ])(
      'the same copy replayed after a sign-out everywhere %s → the same 401, but nothing signed out again and no second alert',
      async (_label, lastSignedOutAt) => {
        refreshTokens().findUnique.mockResolvedValue(
          storedSession({
            revokedAt: new Date('2027-01-01T00:00:00Z'), // when it was rotated
            revokedReason: RefreshTokenRevokedReason.ROTATED,
          }),
        );
        const alarm = alarmTransaction([
          { lastSignedOutAt: new Date(lastSignedOutAt) },
        ]);

        await expect(service.refresh(refreshDto)).rejects.toMatchObject({
          name: 'UnauthenticatedError',
          message: 'Refresh token reuse detected',
        });
        // every session that came from this token has already ended: the
        // sessions opened since (a new sign-in) are left alone
        expect(alarm.account.update).not.toHaveBeenCalled();
        expect(alarm.refreshToken.updateMany).not.toHaveBeenCalled();
        expect(alarm.deviceToken.findMany).not.toHaveBeenCalled();
        expect(alarm.deviceToken.deleteMany).not.toHaveBeenCalled();
        expect(eventEmitter.emit).not.toHaveBeenCalled();
      },
    );

    it('a sign-out everywhere from BEFORE the rotation (an older reset) ended none of its sessions: the alarm runs', async () => {
      refreshTokens().findUnique.mockResolvedValue(
        storedSession({
          revokedAt: new Date('2027-01-01T00:00:00Z'),
          revokedReason: RefreshTokenRevokedReason.ROTATED,
        }),
      );
      const alarm = alarmTransaction([
        { lastSignedOutAt: new Date('2026-12-31T23:00:00Z') },
      ]);

      await expect(service.refresh(refreshDto)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Refresh token reuse detected',
      });
      expect(alarm.account.update).toHaveBeenCalled();
      expect(alarm.refreshToken.updateMany).toHaveBeenCalled();
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        NotificationEvent.ACCOUNT_REUSE_DETECTED,
        { accountId: 'account-1', signedOutDeviceTokens: ['old-phone'] },
      );
    });

    it('the alarm on a DELETED account: nothing left to sign out (no writes, no alert), the same 401', async () => {
      refreshTokens().findUnique.mockResolvedValue(
        storedSession({
          revokedAt: new Date('2027-01-01T00:00:00Z'),
          revokedReason: RefreshTokenRevokedReason.ROTATED,
        }),
      );
      const alarm = alarmTransaction([]); // the lock matched nothing

      await expect(service.refresh(refreshDto)).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Refresh token reuse detected',
      });
      expect(alarm.account.update).not.toHaveBeenCalled();
      expect(alarm.refreshToken.updateMany).not.toHaveBeenCalled();
      expect(alarm.deviceToken.deleteMany).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it.each([
      [
        'LOGGED_OUT (that device signed out)',
        RefreshTokenRevokedReason.LOGGED_OUT,
      ],
      [
        'SIGNED_OUT (a password reset, a number change: everyone, on purpose)',
        RefreshTokenRevokedReason.SIGNED_OUT,
      ],
    ])(
      'a token revoked as %s → a plain 401: no alarm, every other session untouched',
      async (_label, reason) => {
        refreshTokens().findUnique.mockResolvedValue(
          storedSession({
            revokedAt: new Date('2027-01-01T00:00:00Z'),
            revokedReason: reason,
          }),
        );

        await expect(service.refresh(refreshDto)).rejects.toMatchObject({
          name: 'UnauthenticatedError',
          message: 'Invalid refresh token',
        });
        expect(refreshTokens().updateMany).not.toHaveBeenCalled();
        expect(refreshTokens().create).not.toHaveBeenCalled();
      },
    );
  });

  describe('switchProfile (POST /auth/switch)', () => {
    /** The caller, as the guard put it on the request: profile-1 open. */
    const caller = { accountId: 'account-1', profileId: 'profile-1' };
    const switchDto = {
      refreshToken: 'refresh-token-string',
      profileId: 'profile-2',
    };
    const profileTwo = openProfile({ id: 'profile-2', companyId: 'company-2' });

    beforeEach(() => {
      prisma.refreshToken.findUnique.mockResolvedValue(storedSession());
      accounts.findOpenableProfile.mockResolvedValue(profileTwo);
      runSessionTransactionsOnPrisma();
    });

    it('locks the live account FIRST (remembering the choice in the same write), then rotates, then inserts, in ONE transaction', async () => {
      const insertedInside: boolean[] = [];
      refreshTokens().create.mockImplementation(() => {
        insertedInside.push(insideTransaction);
        return Promise.resolve({});
      });

      await service.switchProfile(caller, switchDto);

      const lock = accountRows().updateMany.mock.invocationCallOrder[0];
      const rotation = refreshTokens().updateMany.mock.invocationCallOrder[0];
      const insert = refreshTokens().create.mock.invocationCallOrder[0];
      expect(lock).toBeLessThan(rotation);
      expect(rotation).toBeLessThan(insert);
      expect(insertedInside).toEqual([true]);
    });

    it("checks the target is the caller's own, openable profile", async () => {
      await service.switchProfile(caller, switchDto);

      expect(accounts.findOpenableProfile).toHaveBeenCalledWith(
        'account-1',
        'profile-2',
      );
    });

    it('rotates the session onto the new profile: old row revoked (ROTATED), new row remembers profile-2', async () => {
      await service.switchProfile(caller, switchDto);

      expect(refreshTokens().updateMany).toHaveBeenCalledWith({
        where: { tokenHash: 'hashed-refresh', revokedAt: null },
        data: {
          revokedAt: ANY_DATE,
          revokedReason: RefreshTokenRevokedReason.ROTATED,
        },
      });
      expect(prisma.refreshToken.create).toHaveBeenCalledWith({
        data: {
          accountId: 'account-1',
          profileId: 'profile-2',
          tokenHash: 'hashed-refresh',
          expiresAt: expect.any(Date),
        },
      });
      expect(tokenService.signAccess).toHaveBeenCalledWith({
        accountId: 'account-1',
        profileId: 'profile-2',
      });
    });

    it('remembers the choice for the next sign-in (accounts.lastProfileId) in the locking write — only switching writes it', async () => {
      await service.switchProfile(caller, switchDto);

      expect(accountRows().updateMany).toHaveBeenCalledWith({
        where: { id: 'account-1', deletedAt: null },
        data: { lastProfileId: 'profile-2' },
      });
    });

    it('returns the new SessionResponse', async () => {
      await expect(service.switchProfile(caller, switchDto)).resolves.toEqual({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        profile: profileTwo,
        companies: companies,
      });
    });

    it("another account's profile, or one not openable → 404 Company profile not found, and nothing is revoked", async () => {
      accounts.findOpenableProfile.mockResolvedValue(null);

      await expect(
        service.switchProfile(caller, switchDto),
      ).rejects.toMatchObject({
        name: 'NotFoundError',
        message: 'Company profile not found',
      });
      expect(refreshTokens().updateMany).not.toHaveBeenCalled();
      expect(accountRows().updateMany).not.toHaveBeenCalled();
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('a refresh token of ANOTHER account → 401, before the target is even looked at', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(
        storedSession({ accountId: 'account-2' }),
      );

      await expect(
        service.switchProfile(caller, switchDto),
      ).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Invalid refresh token',
      });
      expect(accounts.findOpenableProfile).not.toHaveBeenCalled();
      expect(refreshTokens().updateMany).not.toHaveBeenCalled();
    });

    it('a ROTATED refresh token coming back → reuse detection: every session of the account revoked, 401', async () => {
      prisma.refreshToken.findUnique.mockResolvedValue(
        storedSession({
          revokedAt: new Date('2027-01-01T00:00:00Z'),
          revokedReason: RefreshTokenRevokedReason.ROTATED,
        }),
      );
      const alarm = alarmTransaction();

      await expect(
        service.switchProfile(caller, switchDto),
      ).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Refresh token reuse detected',
      });
      expect(alarm.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { accountId: 'account-1', revokedAt: null },
        data: {
          revokedAt: ANY_DATE,
          revokedReason: RefreshTokenRevokedReason.SIGNED_OUT,
        },
      });
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('the token was revoked between the read and the rotation → 401, no new session, the choice not remembered', async () => {
      refreshTokens().updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.switchProfile(caller, switchDto),
      ).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Invalid refresh token',
      });
      expect(refreshTokens().create).not.toHaveBeenCalled();
      // the choice was written by the lock, then rolled back with the rest
      await expect(transactions().mock.results[0].value).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Invalid refresh token',
      });
    });

    it('an invalid refresh JWT → 401, nothing looked up', async () => {
      tokenService.verifyRefresh.mockRejectedValue(new Error('bad'));

      await expect(
        service.switchProfile(caller, switchDto),
      ).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Invalid refresh token',
      });
      expect(prisma.refreshToken.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('startSession', () => {
    it('saves the new refresh row through this.prisma by default', async () => {
      await service.startSession('account-1', openProfile());

      expect(refreshTokens().create).toHaveBeenCalledWith({
        data: {
          accountId: 'account-1',
          profileId: 'profile-1',
          tokenHash: 'hashed-refresh',
          expiresAt: ANY_DATE,
        },
      });
    });

    it("saves it through the caller's transaction when given one (the number change: the new session commits or rolls back with the change)", async () => {
      const sessionClient = {
        refreshToken: { create: jest.fn().mockResolvedValue({}) },
      };

      const result = await service.startSession(
        'account-1',
        openProfile(),
        sessionClient as unknown as Parameters<AuthService['startSession']>[2],
      );

      expect(sessionClient.refreshToken.create).toHaveBeenCalledWith({
        data: {
          accountId: 'account-1',
          profileId: 'profile-1',
          tokenHash: 'hashed-refresh',
          expiresAt: ANY_DATE,
        },
      });
      expect(refreshTokens().create).not.toHaveBeenCalled();
      expect(result).toEqual({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        profile: openProfile(),
        companies: companies,
      });
    });
  });

  describe('me (GET /auth/me)', () => {
    const openAuthProfile: AuthProfile = {
      id: 'profile-1',
      accountId: 'account-1',
      companyId: 'company-1',
      branchIds: [],
      roleId: 2,
      roleCode: 'OWNER',
      status: ProfileStatus.ACTIVE,
    };

    it('returns the account (id + phone) and the open profile', async () => {
      await expect(
        service.me(
          { accountId: 'account-1', profileId: 'profile-1' },
          openAuthProfile,
        ),
      ).resolves.toEqual({
        accountId: 'account-1',
        phone: '01012345678',
        profile: openAuthProfile,
      });

      expect(prisma.account.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: 'account-1' },
        select: { phone: true },
      });
    });

    it('no profile open → profile: null', async () => {
      await expect(
        service.me({ accountId: 'account-1', profileId: null }, null),
      ).resolves.toEqual({
        accountId: 'account-1',
        phone: '01012345678',
        profile: null,
      });
    });
  });

  describe('logout', () => {
    it("revokes the presented refresh token, scoped to the caller's account", async () => {
      await service.logout('account-1', {
        refreshToken: 'refresh-token-string',
      });

      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: {
          tokenHash: 'hashed-refresh',
          accountId: 'account-1',
          revokedAt: null,
        },
        data: {
          revokedAt: ANY_DATE,
          revokedReason: RefreshTokenRevokedReason.LOGGED_OUT,
        },
      });
    });

    it('also removes the device token, so the phone stops showing pushes from every company', async () => {
      await service.logout('account-1', {
        refreshToken: 'refresh-token-string',
        deviceToken: 'phone-token',
      });

      // scoped to the caller's account: someone else's device is never touched
      expect(devices.unregister).toHaveBeenCalledWith(
        'account-1',
        'phone-token',
      );
    });

    it('leaves devices alone when no deviceToken is sent (e.g. the web console)', async () => {
      await service.logout('account-1', {
        refreshToken: 'refresh-token-string',
      });

      expect(devices.unregister).not.toHaveBeenCalled();
    });
  });
});
