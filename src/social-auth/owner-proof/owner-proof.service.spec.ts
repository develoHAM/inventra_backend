import {
  RateLimitedError,
  UnauthenticatedError,
} from '../../common/errors/domain-errors';
import { OwnerProofService } from './owner-proof.service';
import type { PasswordService } from '../../auth/password.service';
import type { SocialAuthService } from '../social-auth.service';
import type { PasswordAttemptsService } from '../../rate-limit/password-attempts.service';
import type { PasswordProofDto, SocialProofDto } from './owner-proof.dto';
import type { SocialIdentity } from '../verifiers/social-identity-verifier';

describe('OwnerProofService', () => {
  let service: OwnerProofService;
  let prisma: {
    accountLoginMethod: { findUnique: jest.Mock; findFirst: jest.Mock };
  };
  let passwords: { verify: jest.Mock };
  let socialAuth: { identify: jest.Mock };
  let passwordAttempts: {
    reserveProof: jest.Mock;
    giveBackProof: jest.Mock;
    cancelProof: jest.Mock;
  };

  const kakaoIdentity: SocialIdentity = {
    provider: 'kakao',
    providerUserId: 'kakao-123',
    email: null,
    emailVerified: false,
    name: null,
    refreshToken: null,
  };
  const passwordProof: PasswordProofDto = {
    type: 'password',
    password: 'the-password',
  };
  const socialProof: SocialProofDto = {
    type: 'social',
    provider: 'kakao',
    credential: { accessToken: 'kakao-access' },
    nonce: 'proof-nonce',
  };

  beforeEach(() => {
    prisma = {
      accountLoginMethod: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ passwordHash: 'stored-hash' }),
        findFirst: jest.fn().mockResolvedValue({ id: 'lm-kakao' }),
      },
    };
    passwords = { verify: jest.fn().mockResolvedValue(true) };
    socialAuth = { identify: jest.fn().mockResolvedValue(kakaoIdentity) };
    passwordAttempts = {
      reserveProof: jest.fn().mockResolvedValue(undefined),
      giveBackProof: jest.fn().mockResolvedValue(undefined),
      cancelProof: jest.fn().mockResolvedValue(undefined),
    };
    service = new OwnerProofService(
      prisma as never,
      passwords as unknown as PasswordService,
      socialAuth as unknown as SocialAuthService,
      passwordAttempts as unknown as PasswordAttemptsService,
    );
  });

  describe('a password', () => {
    it("is checked against this account's password login", async () => {
      await expect(
        service.prove('account-1', passwordProof),
      ).resolves.toBeUndefined();

      expect(prisma.accountLoginMethod.findUnique).toHaveBeenCalledWith({
        where: {
          accountId_method: { accountId: 'account-1', method: 'local' },
        },
        select: { passwordHash: true },
      });
      expect(passwords.verify).toHaveBeenCalledWith(
        'stored-hash',
        'the-password',
      );
    });

    it('a wrong one → 400 Password is incorrect', async () => {
      passwords.verify.mockResolvedValue(false);

      await expect(
        service.prove('account-1', passwordProof),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Password is incorrect',
      });
      // it stays counted
      expect(passwordAttempts.reserveProof).toHaveBeenCalledTimes(1);
      expect(passwordAttempts.giveBackProof).not.toHaveBeenCalled();
      expect(passwordAttempts.cancelProof).not.toHaveBeenCalled();
    });

    it('argon2 fails → not a wrong guess: cancelled, and the failure passes through', async () => {
      const failure = new Error('Memory allocation error');
      passwords.verify.mockRejectedValue(failure);

      await expect(service.prove('account-1', passwordProof)).rejects.toBe(
        failure,
      );
      expect(passwordAttempts.cancelProof).toHaveBeenCalledTimes(1);
      expect(passwordAttempts.cancelProof).toHaveBeenCalledWith('account-1');
      expect(passwordAttempts.giveBackProof).not.toHaveBeenCalled();
    });

    it('is counted by account BEFORE it is verified, and given back when right', async () => {
      await service.prove('account-1', passwordProof);

      expect(passwordAttempts.reserveProof).toHaveBeenCalledWith('account-1');
      expect(passwordAttempts.giveBackProof).toHaveBeenCalledWith('account-1');
      const [lookup, reserve, verify, giveBack] = [
        prisma.accountLoginMethod.findUnique,
        passwordAttempts.reserveProof,
        passwords.verify,
        passwordAttempts.giveBackProof,
      ].map((mock) => mock.mock.invocationCallOrder[0]);
      expect(lookup).toBeLessThan(reserve);
      expect(reserve).toBeLessThan(verify);
      expect(verify).toBeLessThan(giveBack);
    });

    it('too many wrong ones: the 429 passes through, nothing verified', async () => {
      const refusal = new RateLimitedError('Too many password attempts', 900);
      passwordAttempts.reserveProof.mockRejectedValue(refusal);

      await expect(service.prove('account-1', passwordProof)).rejects.toBe(
        refusal,
      );
      expect(passwords.verify).not.toHaveBeenCalled();
    });

    it('an account without a password login → 400, pointing at its social logins; nothing verified', async () => {
      prisma.accountLoginMethod.findUnique.mockResolvedValue(null);

      await expect(
        service.prove('account-1', passwordProof),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'This account has no password; use one of its social logins',
      });
      expect(passwords.verify).not.toHaveBeenCalled();
      expect(passwordAttempts.reserveProof).not.toHaveBeenCalled(); // no guess
    });

    it('never asks a provider', async () => {
      await service.prove('account-1', passwordProof);

      expect(socialAuth.identify).not.toHaveBeenCalled();
    });
  });

  describe('a social sign-in', () => {
    it('is verified like any sign-in (nonce + provider), then must be one of THIS account’s logins', async () => {
      await expect(
        service.prove('account-1', socialProof),
      ).resolves.toBeUndefined();

      expect(socialAuth.identify).toHaveBeenCalledWith(socialProof);
      expect(prisma.accountLoginMethod.findFirst).toHaveBeenCalledWith({
        where: {
          accountId: 'account-1',
          method: 'kakao',
          providerUserId: 'kakao-123',
        },
        select: { id: true },
      });
    });

    it("someone else's sign-in, or one this account hasn't linked yet (Review Focus 2) → 400", async () => {
      prisma.accountLoginMethod.findFirst.mockResolvedValue(null);

      await expect(
        service.prove('account-1', socialProof),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: "This sign-in doesn't belong to this account",
      });
    });

    it("a credential the provider doesn't vouch for → its 401, nothing looked up", async () => {
      socialAuth.identify.mockRejectedValue(
        new UnauthenticatedError('Invalid social credential'),
      );

      await expect(
        service.prove('account-1', socialProof),
      ).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: 'Invalid social credential',
      });
      expect(prisma.accountLoginMethod.findFirst).not.toHaveBeenCalled();
    });

    it('never touches the password', async () => {
      await service.prove('account-1', socialProof);

      expect(prisma.accountLoginMethod.findUnique).not.toHaveBeenCalled();
      expect(passwords.verify).not.toHaveBeenCalled();
      expect(passwordAttempts.reserveProof).not.toHaveBeenCalled();
      expect(passwordAttempts.giveBackProof).not.toHaveBeenCalled();
    });
  });
});
