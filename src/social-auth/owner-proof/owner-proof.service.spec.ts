import { UnauthenticatedError } from '../../common/errors/domain-errors';
import { OwnerProofService } from './owner-proof.service';
import type { PasswordService } from '../../auth/password.service';
import type { SocialAuthService } from '../social-auth.service';
import type { PasswordProofDto, SocialProofDto } from './owner-proof.dto';
import type { SocialIdentity } from '../verifiers/social-identity-verifier';

describe('OwnerProofService', () => {
  let service: OwnerProofService;
  let prisma: {
    accountLoginMethod: { findUnique: jest.Mock; findFirst: jest.Mock };
  };
  let passwords: { verify: jest.Mock };
  let socialAuth: { identify: jest.Mock };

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
    service = new OwnerProofService(
      prisma as never,
      passwords as unknown as PasswordService,
      socialAuth as unknown as SocialAuthService,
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
    });
  });
});
