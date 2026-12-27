import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { AuthController } from './auth.controller';
import { IS_PUBLIC_KEY } from './decorators/public.decorator';
import { ACCOUNT_ROUTE_KEY } from './decorators/account-route.decorator';
import { ProfileStatus } from '../generated/prisma/enums';
import type { AuthAccount } from './types/auth-account';
import type { AuthProfile } from './types/auth-profile';

describe('AuthController', () => {
  let controller: AuthController;
  let authService: {
    signup: jest.Mock;
    login: jest.Mock;
    me: jest.Mock;
    logout: jest.Mock;
    switchProfile: jest.Mock;
  };

  const account: AuthAccount = {
    accountId: 'account-1',
    profileId: 'profile-1',
  };
  const profile: AuthProfile = {
    id: 'profile-1',
    accountId: 'account-1',
    companyId: 'company-1',
    roleId: 2,
    roleCode: 'OWNER',
    branchIds: [],
    status: ProfileStatus.ACTIVE,
  };
  const metadata = (key: string, method: keyof AuthController) =>
    Reflect.getMetadata(key, AuthController.prototype[method]);

  beforeEach(() => {
    authService = {
      signup: jest.fn().mockResolvedValue({}),
      login: jest.fn().mockResolvedValue({}),
      me: jest.fn().mockResolvedValue({}),
      logout: jest.fn().mockResolvedValue(undefined),
      switchProfile: jest.fn().mockResolvedValue({}),
    };
    controller = new AuthController(authService as any);
  });

  it.each(['signup', 'login', 'refresh'] as const)(
    '%s is public (no token yet)',
    (method) => {
      expect(metadata(IS_PUBLIC_KEY, method)).toBe(true);
    },
  );

  it('the old one-step signups are gone (POST /auth/register, /auth/register/member)', () => {
    expect('register' in AuthController.prototype).toBe(false);
    expect('registerMember' in AuthController.prototype).toBe(false);
  });

  it.each(['me', 'logout', 'switchProfile'] as const)(
    '%s is an @AccountRoute(): works with no company open, still needs a sign-in',
    (method) => {
      expect(metadata(ACCOUNT_ROUTE_KEY, method)).toBe(true);
      expect(metadata(IS_PUBLIC_KEY, method)).toBeUndefined();
    },
  );

  it('signup is POST /auth/signup and passes the body through', async () => {
    expect(metadata(METHOD_METADATA, 'signup')).toBe(RequestMethod.POST);
    expect(metadata(PATH_METADATA, 'signup')).toBe('signup');

    const dto = {
      phone: '01012345678',
      phoneVerificationToken: 'phone-token',
      credentials: {
        type: 'password' as const,
        email: 'sam@acme.com',
        password: 'password123',
        emailVerificationToken: 'signup-email-token',
      },
    };
    await controller.signup(dto);

    expect(authService.signup).toHaveBeenCalledWith(dto);
  });

  it("login passes the body and the caller's address (wrong passwords are counted by it)", async () => {
    const dto = { email: 'sam@acme.com', password: 'password123' };

    await controller.login(dto, '203.0.113.9');

    expect(authService.login).toHaveBeenCalledWith(dto, '203.0.113.9');
  });

  it('switchProfile is POST /auth/switch', () => {
    expect(metadata(METHOD_METADATA, 'switchProfile')).toBe(RequestMethod.POST);
    expect(metadata(PATH_METADATA, 'switchProfile')).toBe('switch');
  });

  it('me passes the account and the open profile', async () => {
    await controller.me(account, profile);

    expect(authService.me).toHaveBeenCalledWith(account, profile);
  });

  it('me with no profile open passes null (request.profile is undefined)', async () => {
    const profileLess: AuthAccount = {
      accountId: 'account-1',
      profileId: null,
    };

    await controller.me(profileLess, undefined);

    expect(authService.me).toHaveBeenCalledWith(profileLess, null);
  });

  it("logout revokes on the caller's account", async () => {
    const dto = { refreshToken: 'refresh-token' };

    await controller.logout(account, dto);

    expect(authService.logout).toHaveBeenCalledWith('account-1', dto);
  });

  it('switchProfile passes the account from the JWT and the body', async () => {
    const dto = { refreshToken: 'refresh-token', profileId: 'profile-2' };

    await controller.switchProfile(account, dto);

    expect(authService.switchProfile).toHaveBeenCalledWith(account, dto);
  });
});
