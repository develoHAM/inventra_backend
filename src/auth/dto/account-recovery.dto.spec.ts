import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { FindEmailDto } from './find-email.dto';
import { ResetPasswordDto } from './reset-password.dto';

// What the global ValidationPipe does: build the DTO (running @Transform),
// then validate. Returns the instance and the names of failed properties.
async function check<T extends object>(
  dtoClass: new () => T,
  body: Record<string, unknown>,
) {
  const instance = plainToInstance(dtoClass, body);
  const errors = await validate(instance, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return {
    instance: instance,
    failedFields: errors.map((error) => error.property),
  };
}

describe('FindEmailDto (no proof: just the number)', () => {
  it.each(['010-1234-5678', '010 1234 5678', '01012345678'])(
    'normalizes %s like every phone (Review Focus 5)',
    async (phone) => {
      const { instance, failedFields } = await check(FindEmailDto, {
        phone: phone,
      });

      expect(failedFields).toEqual([]);
      expect(instance.phone).toBe('01012345678');
    },
  );

  it('refuses a number that is not a Korean mobile', async () => {
    const { failedFields } = await check(FindEmailDto, { phone: '0212345678' });

    expect(failedFields).toEqual(['phone']);
  });

  it('takes no proof any more: a phoneVerificationToken is refused', async () => {
    const { failedFields } = await check(FindEmailDto, {
      phone: '01012345678',
      phoneVerificationToken: 'find-token',
    });

    expect(failedFields).toEqual(['phoneVerificationToken']);
  });
});

describe('ResetPasswordDto (an email code, no phone)', () => {
  const validBody = {
    email: 'owner@example.com',
    emailVerificationToken: 'reset-token',
    newPassword: 'brand-new-password',
  };

  it('lowercases the email, so the account is found however it is typed', async () => {
    const { instance, failedFields } = await check(ResetPasswordDto, {
      ...validBody,
      email: ' Owner@Example.COM ',
    });

    expect(failedFields).toEqual([]);
    expect(instance.email).toBe('owner@example.com');
  });

  it.each(['email', 'emailVerificationToken', 'newPassword'] as const)(
    'requires %s',
    async (field) => {
      const { [field]: _omitted, ...body } = validBody;

      const { failedFields } = await check(ResetPasswordDto, body);

      expect(failedFields).toEqual([field]);
    },
  );

  it.each(['phone', 'phoneVerificationToken'])(
    'refuses the old phone field %s',
    async (field) => {
      const { failedFields } = await check(ResetPasswordDto, {
        ...validBody,
        [field]: 'anything',
      });

      expect(failedFields).toEqual([field]);
    },
  );

  it.each([
    ['too short (7)', 'short12'],
    ['too long (129)', 'x'.repeat(129)],
  ])(
    'rejects a new password that is %s — same rule as signup',
    async (_label, newPassword) => {
      const { failedFields } = await check(ResetPasswordDto, {
        ...validBody,
        newPassword: newPassword,
      });

      expect(failedFields).toEqual(['newPassword']);
    },
  );

  it('rejects a malformed email', async () => {
    const { failedFields } = await check(ResetPasswordDto, {
      ...validBody,
      email: 'not-an-email',
    });

    expect(failedFields).toEqual(['email']);
  });
});
