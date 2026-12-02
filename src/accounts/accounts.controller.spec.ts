import {
  FileTypeValidator,
  MaxFileSizeValidator,
  ParseFilePipe,
  RequestMethod,
} from '@nestjs/common';
import {
  HTTP_CODE_METADATA,
  INTERCEPTORS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { AccountsController } from './accounts.controller';
import { ACCOUNT_ROUTE_KEY } from '../auth/decorators/account-route.decorator';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator';
import { REQUIRE_PERMISSIONS_KEY } from '../authorization/decorators/require-permissions.decorator';
import type { AuthAccount } from '../auth/types/auth-account';

describe('AccountsController', () => {
  let controller: AccountsController;
  let accounts: { listCompanies: jest.Mock; listRequests: jest.Mock };
  let accountCompanies: { join: jest.Mock; create: jest.Mock };

  // joining and creating are for a sign-in with no company open (yet)
  const account: AuthAccount = { accountId: 'account-1', profileId: null };

  const metadata = (key: string, method: keyof AccountsController) =>
    Reflect.getMetadata(key, AccountsController.prototype[method]);

  beforeEach(() => {
    accounts = {
      listCompanies: jest.fn().mockResolvedValue([]),
      listRequests: jest.fn().mockResolvedValue([]),
    };
    accountCompanies = {
      join: jest.fn().mockResolvedValue({ profileId: 'profile-new' }),
      create: jest.fn().mockResolvedValue({ profileId: 'profile-new' }),
    };
    controller = new AccountsController(
      accounts as any,
      accountCompanies as any,
    );
  });

  it('lives at /me, and the whole controller is an @AccountRoute(): no company needs to be open', () => {
    expect(Reflect.getMetadata(PATH_METADATA, AccountsController)).toBe('me');
    expect(Reflect.getMetadata(ACCOUNT_ROUTE_KEY, AccountsController)).toBe(
      true,
    );
  });

  it.each(['listCompanies', 'listRequests', 'join', 'create'] as const)(
    '%s needs a sign-in but no permission (not public, no @RequirePermissions)',
    (method) => {
      expect(metadata(IS_PUBLIC_KEY, method)).toBeUndefined();
      expect(metadata(REQUIRE_PERMISSIONS_KEY, method)).toBeUndefined();
    },
  );

  it.each([
    ['listCompanies', RequestMethod.GET, 'companies'],
    ['listRequests', RequestMethod.GET, 'requests'],
    ['join', RequestMethod.POST, 'companies/join'],
    ['create', RequestMethod.POST, 'companies'],
  ] as const)('%s is %s /me/%s', (method, httpMethod, path) => {
    expect(metadata(METHOD_METADATA, method)).toBe(httpMethod);
    expect(metadata(PATH_METADATA, method)).toBe(path);
  });

  it.each(['join', 'create'] as const)(
    '%s answers 201 Created (the POST default: no @HttpCode)',
    (method) => {
      expect(metadata(HTTP_CODE_METADATA, method)).toBeUndefined();
    },
  );

  it("GET /me/companies lists the caller's own companies", async () => {
    await controller.listCompanies(account);

    expect(accounts.listCompanies).toHaveBeenCalledWith('account-1');
  });

  it("GET /me/requests lists the caller's own waiting and declined requests", async () => {
    await controller.listRequests(account);

    expect(accounts.listRequests).toHaveBeenCalledWith('account-1');
  });

  it('POST /me/companies/join passes the account from the JWT and the body', async () => {
    const dto = { joinCode: '48291307', name: 'Sam' };

    await expect(controller.join(account, dto)).resolves.toEqual({
      profileId: 'profile-new',
    });
    expect(accountCompanies.join).toHaveBeenCalledWith(account, dto);
  });

  it('POST /me/companies passes the account from the JWT, the form fields and the certificate', async () => {
    const dto = {
      companyName: 'New Co',
      taxId: '123-45-67890',
      ownerName: 'Owner Kim',
    };
    const certificate = {
      originalname: 'certificate.png',
      mimetype: 'image/png',
      size: 9,
      buffer: Buffer.from('png-bytes'),
    } as Express.Multer.File;

    await expect(controller.create(account, dto, certificate)).resolves.toEqual(
      { profileId: 'profile-new' },
    );
    expect(accountCompanies.create).toHaveBeenCalledWith(
      account,
      dto,
      certificate,
    );
  });

  describe('POST /me/companies is a form upload', () => {
    /** The ParseFilePipe on the @UploadedFile() argument of create. */
    const certificatePipe = () => {
      const routeArguments = Reflect.getMetadata(
        ROUTE_ARGS_METADATA,
        AccountsController,
        'create',
      ) as Record<string, { pipes?: unknown[] }>;
      const pipe = Object.values(routeArguments)
        .flatMap((argument) => argument.pipes ?? [])
        .find((candidate) => candidate instanceof ParseFilePipe);
      if (!(pipe instanceof ParseFilePipe)) {
        throw new Error('no ParseFilePipe on create');
      }
      return pipe;
    };

    it('a file interceptor reads the multipart body (the "certificate" part)', () => {
      expect(metadata(INTERCEPTORS_METADATA, 'create')).toHaveLength(1);
    });

    it('the certificate is at most 10 MB', () => {
      const sizeRule = certificatePipe()
        .getValidators()
        .find((validator) => validator instanceof MaxFileSizeValidator) as
        | (MaxFileSizeValidator & { validationOptions: { maxSize: number } })
        | undefined;

      expect(sizeRule?.validationOptions.maxSize).toBe(10 * 1024 * 1024);
    });

    it('two type checks: the bytes, and the type the client declares (the stored extension comes from it)', () => {
      const typeRules = certificatePipe()
        .getValidators()
        .filter(
          (validator) => validator instanceof FileTypeValidator,
        ) as (FileTypeValidator & {
        validationOptions: { skipMagicNumbersValidation?: boolean };
      })[];

      expect(
        typeRules.map(
          (rule) => rule.validationOptions.skipMagicNumbersValidation ?? false,
        ),
      ).toEqual([false, true]);
    });

    it('the certificate is a JPEG, PNG, WebP or PDF (its bytes are checked in the e2e)', () => {
      const typeRule = certificatePipe()
        .getValidators()
        .find((validator) => validator instanceof FileTypeValidator) as
        | (FileTypeValidator & { validationOptions: { fileType: RegExp } })
        | undefined;
      const accepts = (type: string) =>
        typeRule?.validationOptions.fileType.test(type) ?? false;

      for (const type of [
        'image/jpeg',
        'image/png',
        'image/webp',
        'application/pdf',
      ]) {
        expect(accepts(type)).toBe(true);
      }
      for (const type of ['image/gif', 'text/plain', 'application/zip']) {
        expect(accepts(type)).toBe(false);
      }
    });
  });
});
