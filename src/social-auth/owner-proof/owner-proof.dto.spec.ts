import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { PasswordProofDto, SocialProofDto } from './owner-proof.dto';
import { UnlinkLoginMethodDto } from '../login-methods/dto/unlink-login-method.dto';

// The proof rules, seen through the smallest DTO that carries one
// (DELETE /accounts/me/login-methods/:id). What the global ValidationPipe
// does: build the DTO (running @Type and @Transform), then validate.
async function check(body: Record<string, unknown>) {
  const instance = plainToInstance(UnlinkLoginMethodDto, body);
  const errors = await validate(instance, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return { instance: instance, messages: flatten(errors) };
}

// "proof.type: type must be equal to password", one per failure
function flatten(errors: ValidationError[], parent = ''): string[] {
  return errors.flatMap((error) => {
    const path = parent ? `${parent}.${error.property}` : error.property;
    return [
      ...Object.values(error.constraints ?? {}).map(
        (message) => `${path}: ${message}`,
      ),
      ...flatten(error.children ?? [], path),
    ];
  });
}

const socialProof = {
  type: 'social',
  provider: 'kakao',
  credential: { accessToken: 'kakao-access' },
  nonce: 'proof-nonce',
};

describe('the "prove it\'s you" proof', () => {
  it('a password proof → PasswordProofDto, the tag kept', async () => {
    const { instance, messages } = await check({
      proof: { type: 'password', password: 'the-password' },
    });

    expect(messages).toEqual([]);
    expect(instance.proof).toBeInstanceOf(PasswordProofDto);
    expect(instance.proof.type).toBe('password');
  });

  it('a social proof → SocialProofDto: the same fields as a social sign-in', async () => {
    const { instance, messages } = await check({ proof: socialProof });

    expect(messages).toEqual([]);
    expect(instance.proof).toBeInstanceOf(SocialProofDto);
  });

  it.each([
    ['Social', SocialProofDto, 'social'],
    ['PASSWORD', PasswordProofDto, 'password'],
  ] as const)(
    'the tag is case-insensitive: "%s" builds the right class, stored lowercase',
    async (tag, expectedClass, stored) => {
      const body =
        stored === 'social'
          ? { ...socialProof, type: tag }
          : { type: tag, password: 'the-password' };

      const { instance, messages } = await check({ proof: body });

      expect(messages).toEqual([]);
      expect(instance.proof).toBeInstanceOf(expectedClass);
      expect(instance.proof.type).toBe(stored);
    },
  );

  it.each([
    ['an unknown tag', { type: 'magic', password: 'x' }],
    ['no tag', { password: 'the-password' }],
    ['a tag that is not a string', { type: 7, password: 'the-password' }],
  ])(
    '%s → the password class, whose tag check refuses it',
    async (_label, proof) => {
      const { messages } = await check({ proof: proof });

      expect(messages).toContain('proof.type: type must be equal to password');
    },
  );

  it.each([
    ['missing', {}],
    ['null', { proof: null }],
    ['not an object', { proof: 'the-password' }],
  ])('a proof that is %s → refused', async (_label, body) => {
    const { messages } = await check(body);

    expect(messages.some((message) => message.startsWith('proof'))).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['longer than any password we accept (129)', 'x'.repeat(129)],
  ])('a password that is %s → refused', async (_label, password) => {
    const { messages } = await check({
      proof: { type: 'password', password: password },
    });

    expect(
      messages.some((message) => message.startsWith('proof.password:')),
    ).toBe(true);
  });

  it("a social proof keeps the sign-in's rules: an unknown provider, a missing credential", async () => {
    const { messages } = await check({
      proof: { type: 'social', provider: 'myspace' },
    });

    expect(
      messages.some((message) => message.startsWith('proof.provider:')),
    ).toBe(true);
    expect(
      messages.some((message) => message.startsWith('proof.credential:')),
    ).toBe(true);
  });

  it("each shape is whitelisted on its own: a password proof can't carry a provider", async () => {
    const { messages } = await check({
      proof: { type: 'password', password: 'the-password', provider: 'kakao' },
    });

    expect(messages).toEqual([
      'proof.provider: property provider should not exist',
    ]);
  });

  it('nothing but the proof: an accountId in the body is refused (the caller comes from the JWT)', async () => {
    const { messages } = await check({
      proof: { type: 'password', password: 'the-password' },
      accountId: 'someone-else',
    });

    expect(messages).toEqual([
      'accountId: property accountId should not exist',
    ]);
  });
});
