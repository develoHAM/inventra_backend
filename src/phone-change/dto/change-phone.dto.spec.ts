import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ChangePhoneDto } from './change-phone.dto';
import { SocialProofDto } from '../../social-auth/owner-proof/owner-proof.dto';

/** What the global ValidationPipe does: build the DTO, then validate it. */
async function check(body: Record<string, unknown>) {
  const instance = plainToInstance(ChangePhoneDto, body);
  const errors = await validate(instance, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return {
    instance: instance,
    failedFields: errors.map((error) => error.property),
  };
}

const validBody = {
  phone: '01033334444',
  phoneVerificationToken: 'change-phone-token',
  proof: { type: 'password', password: 'kims-password' },
};

describe('ChangePhoneDto', () => {
  it('accepts the new number, its CHANGE_PHONE token and the proof', async () => {
    const { failedFields } = await check(validBody);

    expect(failedFields).toEqual([]);
  });

  it.each([
    ['dashes', '010-3333-4444'],
    ['spaces', '010 3333 4444'],
  ])(
    'a number typed with %s is stored as digits, like everywhere else',
    async (_label, typed) => {
      const { instance, failedFields } = await check({
        ...validBody,
        phone: typed,
      });

      expect(failedFields).toEqual([]);
      expect(instance.phone).toBe('01033334444');
    },
  );

  it.each([
    ['not a mobile number', '0212345678'],
    ['too short', '0101234567'],
  ])('a phone that is %s → refused', async (_label, phone) => {
    const { failedFields } = await check({ ...validBody, phone: phone });

    expect(failedFields).toEqual(['phone']);
  });

  it.each(['phone', 'phoneVerificationToken', 'proof'])(
    'requires %s',
    async (field) => {
      const body: Record<string, unknown> = { ...validBody };
      delete body[field];

      const { failedFields } = await check(body);

      expect(failedFields).toEqual([field]);
    },
  );

  it('a social proof is built as such (the same proof as the login methods)', async () => {
    const { instance, failedFields } = await check({
      ...validBody,
      proof: {
        type: 'social',
        provider: 'kakao',
        credential: { accessToken: 'kakao-access' },
        nonce: 'proof-nonce',
      },
    });

    expect(failedFields).toEqual([]);
    expect(instance.proof).toBeInstanceOf(SocialProofDto);
  });

  it('an unknown field (e.g. an accountId: the caller comes from the JWT) → refused', async () => {
    const { failedFields } = await check({
      ...validBody,
      accountId: 'someone-else',
    });

    expect(failedFields).toEqual(['accountId']);
  });
});
