import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { PhoneChangeController } from './phone-change.controller';
import { PhoneChangeService } from './phone-change.service';
import { ChangePhoneDto } from './dto/change-phone.dto';
import { ACCOUNT_ROUTE_KEY } from '../auth/decorators/account-route.decorator';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator';
import { REQUIRE_PERMISSIONS_KEY } from '../authorization/decorators/require-permissions.decorator';
import type { AuthAccount } from '../auth/types/auth-account';

describe('PhoneChangeController', () => {
  let controller: PhoneChangeController;
  let phoneChange: { changePhone: jest.Mock };

  const kim: AuthAccount = {
    accountId: 'account-of-kim',
    profileId: 'profile-of-kim',
  };
  const session = {
    accessToken: 'new-access',
    refreshToken: 'new-refresh',
    profile: null,
    companies: [],
  };

  const metadata = (
    key: string,
    method: keyof PhoneChangeController = 'changePhone',
  ): unknown =>
    Reflect.getMetadata(key, PhoneChangeController.prototype[method]);

  beforeEach(() => {
    phoneChange = { changePhone: jest.fn().mockResolvedValue(session) };
    controller = new PhoneChangeController(
      phoneChange as unknown as PhoneChangeService,
    );
  });

  it('PUT /me/phone (it replaces the number: PUT)', () => {
    expect(Reflect.getMetadata(PATH_METADATA, PhoneChangeController)).toBe(
      'me',
    );
    expect(metadata(METHOD_METADATA)).toBe(RequestMethod.PUT);
    expect(metadata(PATH_METADATA)).toBe('phone');
  });

  it('an @AccountRoute(): about the sign-in, so it works with no company open (the admin too)', () => {
    expect(Reflect.getMetadata(ACCOUNT_ROUTE_KEY, PhoneChangeController)).toBe(
      true,
    );
  });

  it('needs a signed-in user but no permission: it is their own account', () => {
    expect(metadata(IS_PUBLIC_KEY)).toBeUndefined();
    expect(metadata(REQUIRE_PERMISSIONS_KEY)).toBeUndefined();
  });

  it('the body is checked as a ChangePhoneDto (a value import: with `import type`, validation would be skipped)', () => {
    const parameterTypes = Reflect.getMetadata(
      'design:paramtypes',
      PhoneChangeController.prototype,
      'changePhone',
    ) as unknown[];

    expect(parameterTypes[1]).toBe(ChangePhoneDto);
  });

  it("passes the account from the token, the body and the access token's issue time; answers with the new session", async () => {
    const dto = {
      phone: '01033334444',
      phoneVerificationToken: 'change-phone-token',
      proof: { type: 'password' as const, password: 'kims-password' },
    };

    await expect(
      controller.changePhone(kim, dto, 1_765_000_000_123),
    ).resolves.toEqual(session);

    expect(phoneChange.changePhone).toHaveBeenCalledWith(
      kim,
      dto,
      1_765_000_000_123,
    );
  });
});
