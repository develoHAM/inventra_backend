import { validateEnv } from './env.schema';

describe('validateEnv — provider selection and secrets', () => {
  // A complete, valid environment; each test changes only what it's about.
  const baseEnv = {
    NODE_ENV: 'test',
    REDIS_PASSWORD: 'redis-password',
    RATE_LIMIT_REDIS_PASSWORD: 'rl-password',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/inventra_test',
    JWT_ACCESS_SECRET: 'a'.repeat(32),
    JWT_REFRESH_SECRET: 'b'.repeat(32),
    SEED_ADMIN_EMAIL: 'admin@example.com',
    SEED_ADMIN_PASSWORD: 'password123',
    SEED_ADMIN_PHONE: '01099000001',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_ACCESS_KEY: 'minio',
    S3_SECRET_KEY: 'minio-secret',
    S3_BUCKET: 'inventra-files-test',
    PHONE_VERIFIER: 'fake',
    PUSH_SENDER: 'fake',
    SOCIAL_VERIFIER: 'fake',
    LOGIN_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    VERIFICATION_CODE_SECRET: 'v'.repeat(32),
  };

  it('accepts the fake verifier outside production', () => {
    const env = validateEnv({ ...baseEnv });

    expect(env.PHONE_VERIFIER).toBe('fake');
  });

  it('accepts octomo when an API key is set', () => {
    const env = validateEnv({
      ...baseEnv,
      PHONE_VERIFIER: 'octomo',
      OCTOMO_API_KEY: 'live-key',
    });

    expect(env.PHONE_VERIFIER).toBe('octomo');
    expect(env.OCTOMO_API_KEY).toBe('live-key');
  });

  it('rejects octomo without an API key, naming the missing variable', () => {
    expect(() => validateEnv({ ...baseEnv, PHONE_VERIFIER: 'octomo' })).toThrow(
      /OCTOMO_API_KEY/,
    );
  });

  it('rejects the fake verifier in production', () => {
    expect(() => validateEnv({ ...baseEnv, NODE_ENV: 'production' })).toThrow(
      /PHONE_VERIFIER/,
    );
  });

  it('rejects an unknown verifier name', () => {
    expect(() => validateEnv({ ...baseEnv, PHONE_VERIFIER: 'twilio' })).toThrow(
      /PHONE_VERIFIER/,
    );
  });

  it('requires PHONE_VERIFIER to be set at all', () => {
    const { PHONE_VERIFIER: _omitted, ...withoutVerifier } = baseEnv;

    expect(() => validateEnv(withoutVerifier)).toThrow(/PHONE_VERIFIER/);
  });

  it("SEED_ADMIN_PHONE is stored as digits: dashes and spaces are stripped, as signup's phone is", () => {
    const env = validateEnv({ ...baseEnv, SEED_ADMIN_PHONE: '010-9900 0001' });

    expect(env.SEED_ADMIN_PHONE).toBe('01099000001');
  });

  it('requires SEED_ADMIN_PHONE: the admin finds its ID and resets its password by it', () => {
    const withoutPhone: Record<string, unknown> = { ...baseEnv };
    delete withoutPhone.SEED_ADMIN_PHONE;

    expect(() => validateEnv(withoutPhone)).toThrow(/SEED_ADMIN_PHONE/);
  });

  it.each([
    ['a landline', '02-123-4567'],
    ['one digit short', '0109900000'],
    ['an old 011 number', '011-9900-0001'],
  ])('SEED_ADMIN_PHONE that is %s (%s) is refused', (_label, phone) => {
    expect(() => validateEnv({ ...baseEnv, SEED_ADMIN_PHONE: phone })).toThrow(
      /SEED_ADMIN_PHONE/,
    );
  });

  it('accepts fcm when the service-account path is set', () => {
    const env = validateEnv({
      ...baseEnv,
      PUSH_SENDER: 'fcm',
      FIREBASE_SERVICE_ACCOUNT_PATH: '/secrets/firebase.json',
    });

    expect(env.PUSH_SENDER).toBe('fcm');
  });

  it('rejects fcm without a service-account path', () => {
    expect(() => validateEnv({ ...baseEnv, PUSH_SENDER: 'fcm' })).toThrow(
      /FIREBASE_SERVICE_ACCOUNT_PATH/,
    );
  });

  it('rejects the fake push sender in production', () => {
    expect(() =>
      validateEnv({
        ...baseEnv,
        NODE_ENV: 'production',
        PHONE_VERIFIER: 'octomo',
        OCTOMO_API_KEY: 'live-key',
      }),
    ).toThrow(/PUSH_SENDER/);
  });

  it('requires PUSH_SENDER to be set at all', () => {
    const { PUSH_SENDER: _omitted, ...withoutPush } = baseEnv;

    expect(() => validateEnv(withoutPush)).toThrow(/PUSH_SENDER/);
  });

  it('accepts a 32-byte base64 encryption key', () => {
    expect(() => validateEnv({ ...baseEnv })).not.toThrow();
  });

  it.each([
    ['16 bytes', Buffer.alloc(16, 1).toString('base64')],
    ['33 bytes', Buffer.alloc(33, 1).toString('base64')],
    ['empty', ''],
  ])('rejects an encryption key of %s', (_label, key) => {
    expect(() =>
      validateEnv({ ...baseEnv, LOGIN_TOKEN_ENCRYPTION_KEY: key }),
    ).toThrow(/LOGIN_TOKEN_ENCRYPTION_KEY/);
  });

  it('requires a verification-code secret of at least 32 characters', () => {
    expect(() =>
      validateEnv({ ...baseEnv, VERIFICATION_CODE_SECRET: 'short' }),
    ).toThrow(/VERIFICATION_CODE_SECRET/);
  });

  describe('SOCIAL_VERIFIER', () => {
    // Everything the real Kakao, Google, Apple and Facebook verifiers need.
    const socialCredentials = {
      KAKAO_NATIVE_APP_KEY: 'kakao-native-app-key',
      KAKAO_ADMIN_KEY: 'kakao-admin-key',
      GOOGLE_CLIENT_IDS:
        'web.apps.googleusercontent.com,ios.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'google-client-secret',
      APPLE_TEAM_ID: 'TEAM123456',
      APPLE_KEY_ID: 'KEY1234567',
      APPLE_PRIVATE_KEY_PATH: '/secrets/AuthKey_KEY1234567.p8',
      APPLE_BUNDLE_ID: 'com.inventra.app',
      FACEBOOK_APP_ID: '1234567890',
      FACEBOOK_APP_SECRET: 'facebook-app-secret',
    };

    it('accepts fake outside production, with no provider credentials', () => {
      expect(validateEnv({ ...baseEnv }).SOCIAL_VERIFIER).toBe('fake');
    });

    it('is required', () => {
      const { SOCIAL_VERIFIER: _omitted, ...withoutSocial } = baseEnv;

      expect(() => validateEnv(withoutSocial)).toThrow(/SOCIAL_VERIFIER/);
    });

    it('rejects an unknown value', () => {
      expect(() =>
        validateEnv({ ...baseEnv, SOCIAL_VERIFIER: 'supabase' }),
      ).toThrow(/SOCIAL_VERIFIER/);
    });

    it('rejects fake in production', () => {
      expect(() =>
        validateEnv({
          ...baseEnv,
          NODE_ENV: 'production',
          PHONE_VERIFIER: 'octomo',
          OCTOMO_API_KEY: 'live-key',
          PUSH_SENDER: 'fcm',
          FIREBASE_SERVICE_ACCOUNT_PATH: '/secrets/firebase.json',
        }),
      ).toThrow(/SOCIAL_VERIFIER: fake is not allowed in production/);
    });

    it('accepts real when every provider credential is set', () => {
      const env = validateEnv({
        ...baseEnv,
        SOCIAL_VERIFIER: 'real',
        ...socialCredentials,
      });

      expect(env.SOCIAL_VERIFIER).toBe('real');
      expect(env.APPLE_BUNDLE_ID).toBe('com.inventra.app');
    });

    it.each(Object.keys(socialCredentials))(
      'real without %s is rejected, naming it',
      (missing) => {
        const credentials: Record<string, string> = { ...socialCredentials };
        delete credentials[missing];

        expect(() =>
          validateEnv({ ...baseEnv, SOCIAL_VERIFIER: 'real', ...credentials }),
        ).toThrow(new RegExp(`${missing}: required when SOCIAL_VERIFIER=real`));
      },
    );

    it('real with no credentials lists all ten at once (one fix, not ten restarts)', () => {
      let message = '';
      try {
        validateEnv({ ...baseEnv, SOCIAL_VERIFIER: 'real' });
      } catch (caught) {
        message = (caught as Error).message;
      }

      for (const name of Object.keys(socialCredentials)) {
        expect(message).toContain(
          `${name}: required when SOCIAL_VERIFIER=real`,
        );
      }
    });
  });

  describe('rate limits (a Redis of their own)', () => {
    it('defaults: the rate-limit Redis on localhost:6380, prefix inventra-rl, the agreed limits', () => {
      const env = validateEnv({ ...baseEnv });

      expect(env.RATE_LIMIT_REDIS_HOST).toBe('localhost');
      expect(env.RATE_LIMIT_REDIS_PORT).toBe(6380);
      expect(env.RATE_LIMIT_PREFIX).toBe('inventra-rl');
      expect(env.RATE_LIMIT_REQUESTS_PER_MINUTE).toBe(100);
      expect(env.RATE_LIMIT_SENDS_PER_MINUTE).toBe(3);
      expect(env.SIGN_IN_FAILURES_PER_ADDRESS).toBe(10);
      expect(env.SIGN_IN_FAILURES_PER_EMAIL_AND_ADDRESS).toBe(10);
      expect(env.SIGN_IN_FAILURES_PER_EMAIL).toBe(100);
      expect(env.PROOF_FAILURES_PER_ACCOUNT).toBe(5);
    });

    it('reads every value from the environment, as numbers', () => {
      const env = validateEnv({
        ...baseEnv,
        RATE_LIMIT_REDIS_HOST: 'rate-limit.internal',
        RATE_LIMIT_REDIS_PORT: '6390',
        RATE_LIMIT_PREFIX: 'inventra-staging-rl',
        RATE_LIMIT_REQUESTS_PER_MINUTE: '200',
        RATE_LIMIT_SENDS_PER_MINUTE: '4',
        SIGN_IN_FAILURES_PER_ADDRESS: '11',
        SIGN_IN_FAILURES_PER_EMAIL_AND_ADDRESS: '12',
        SIGN_IN_FAILURES_PER_EMAIL: '130',
        PROOF_FAILURES_PER_ACCOUNT: '6',
      });

      expect(env.RATE_LIMIT_REDIS_HOST).toBe('rate-limit.internal');
      expect(env.RATE_LIMIT_REDIS_PORT).toBe(6390);
      expect(env.RATE_LIMIT_PREFIX).toBe('inventra-staging-rl');
      expect(env.RATE_LIMIT_REQUESTS_PER_MINUTE).toBe(200);
      expect(env.RATE_LIMIT_SENDS_PER_MINUTE).toBe(4);
      expect(env.SIGN_IN_FAILURES_PER_ADDRESS).toBe(11);
      expect(env.SIGN_IN_FAILURES_PER_EMAIL_AND_ADDRESS).toBe(12);
      expect(env.SIGN_IN_FAILURES_PER_EMAIL).toBe(130);
      expect(env.PROOF_FAILURES_PER_ACCOUNT).toBe(6);
    });

    it('requires the rate-limit Redis password, naming it', () => {
      const withoutPassword: Record<string, unknown> = { ...baseEnv };
      delete withoutPassword.RATE_LIMIT_REDIS_PASSWORD;

      expect(() => validateEnv(withoutPassword)).toThrow(
        /RATE_LIMIT_REDIS_PASSWORD/,
      );
    });

    it.each([
      'RATE_LIMIT_REQUESTS_PER_MINUTE',
      'RATE_LIMIT_SENDS_PER_MINUTE',
      'SIGN_IN_FAILURES_PER_ADDRESS',
      'SIGN_IN_FAILURES_PER_EMAIL_AND_ADDRESS',
      'SIGN_IN_FAILURES_PER_EMAIL',
      'PROOF_FAILURES_PER_ACCOUNT',
    ])('rejects a limit of 0 or below for %s, naming it', (name) => {
      expect(() => validateEnv({ ...baseEnv, [name]: '0' })).toThrow(
        new RegExp(name),
      );
      expect(() => validateEnv({ ...baseEnv, [name]: '-1' })).toThrow(
        new RegExp(name),
      );
    });
  });

  describe('TRUST_PROXY (which proxies in front of the server are ours)', () => {
    const productionEnv = {
      ...baseEnv,
      NODE_ENV: 'production',
      PHONE_VERIFIER: 'octomo',
      OCTOMO_API_KEY: 'live-key',
      PUSH_SENDER: 'fcm',
      FIREBASE_SERVICE_ACCOUNT_PATH: '/run/secrets/firebase.json',
      SOCIAL_VERIFIER: 'real',
      KAKAO_NATIVE_APP_KEY: 'kakao-native',
      KAKAO_ADMIN_KEY: 'kakao-admin',
      GOOGLE_CLIENT_IDS: 'google-web',
      GOOGLE_CLIENT_SECRET: 'google-secret',
      APPLE_TEAM_ID: 'apple-team',
      APPLE_KEY_ID: 'apple-key',
      APPLE_PRIVATE_KEY_PATH: '/run/secrets/apple.p8',
      APPLE_BUNDLE_ID: 'com.example.app',
      FACEBOOK_APP_ID: 'facebook-app',
      FACEBOOK_APP_SECRET: 'facebook-app-secret',
    };

    it('may be left out outside production', () => {
      expect(validateEnv({ ...baseEnv }).TRUST_PROXY).toBeUndefined();
    });

    it.each([
      ['0', 0],
      ['1', 1],
      [' 2 ', 2],
    ])('%j → a number of hops', (value, hops) => {
      expect(validateEnv({ ...baseEnv, TRUST_PROXY: value }).TRUST_PROXY).toBe(
        hops,
      );
    });

    it("anything else stays text: our proxies' addresses", () => {
      expect(
        validateEnv({ ...baseEnv, TRUST_PROXY: ' 10.0.0.0/8, 10.1.2.3 ' })
          .TRUST_PROXY,
      ).toBe('10.0.0.0/8, 10.1.2.3');
    });

    it('is required in production', () => {
      expect(() => validateEnv(productionEnv)).toThrow(
        /TRUST_PROXY: required in production/,
      );
      expect(validateEnv({ ...productionEnv, TRUST_PROXY: '0' })).toMatchObject(
        { NODE_ENV: 'production', TRUST_PROXY: 0 },
      );
    });
  });
});
