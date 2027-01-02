import { ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { jest } from '@jest/globals';
import { createHash, randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PasswordAttemptsService } from '../src/rate-limit/password-attempts.service';
import {
  RATE_LIMIT_REDIS,
  RATE_LIMIT_SETTINGS,
} from '../src/rate-limit/rate-limit.constants';
import type { RateLimitSettings } from '../src/rate-limit/rate-limit-settings';
import { RedisTransactionService } from '../src/rate-limit/redis-transaction.service';
import { signUp } from './helpers/accounts';
import { emailProof } from './helpers/email';
import { testPhones } from './helpers/phone';

// Sign-ups and resets wait for their emailed codes: allow polling.
jest.setTimeout(30_000);

/**
 * The rate limits against the real rate-limit Redis (docker compose service
 * `redis-rate-limit`): the only place WATCH and EXEC really race.
 * Small limits keep the cases short, and a fresh key prefix per run means
 * no run sees another's counts (Redis keeps some for a day).
 */
describe('Rate limits (e2e)', () => {
  let app: NestExpressApplication;
  let attempts: PasswordAttemptsService;
  let redis: Redis;
  let http: Parameters<typeof request>[0];

  // accounts.phone is unique among live accounts: suite 20's own block
  const nextPhone = testPhones(20);

  const TEST_SETTINGS: RateLimitSettings = {
    keyPrefix: `inventra-test-rl-${randomUUID()}`,
    // above what the helpers send in a minute from 127.0.0.1 (a sign-up is 5
    // requests, one of them an email)
    requestsPerMinute: 70,
    sendsPerMinute: 15,
    signInFailuresPerAddress: 4,
    signInFailuresPerEmailAndAddress: 3,
    signInFailuresPerEmail: 6,
    proofFailuresPerAccount: 2,
  };

  const emailHash = (email: string) =>
    createHash('sha256').update(email).digest('hex');
  const addressKey = (address: string) =>
    `${TEST_SETTINGS.keyPrefix}:pw:address:${address}`;
  const pairKey = (email: string, address: string) =>
    `${TEST_SETTINGS.keyPrefix}:pw:pair:${emailHash(email)}:${address}`;
  const emailKey = (email: string) =>
    `${TEST_SETTINGS.keyPrefix}:pw:email:${emailHash(email)}`;
  const proofKey = (accountId: string) =>
    `${TEST_SETTINGS.keyPrefix}:pw:proof:${accountId}`;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(RATE_LIMIT_SETTINGS)
      .useValue(TEST_SETTINGS)
      .compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
    // each case sends its own address in X-Forwarded-For; the helpers send
    // none, so their sign-ups count against 127.0.0.1
    app.set('trust proxy', 1);
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    // Our own port on 127.0.0.1, where supertest connects (see auth.e2e-spec)
    await app.listen(0, '127.0.0.1');
    http = app.getHttpServer();

    attempts = app.get(PasswordAttemptsService);
    redis = app.get<Redis>(RATE_LIMIT_REDIS);
    // the client isn't awaited at startup; these cases need it connected
    if (redis.status !== 'ready') {
      await new Promise((resolve) => redis.once('ready', resolve));
    }
  });

  afterAll(async () => {
    await app.close();
  });

  describe('PasswordAttemptsService on the real Redis', () => {
    const raceEmail = 'race@e2e.test';
    const raceAddress = '203.0.113.20';

    it('20 wrong guesses at once against a limit of 3: exactly 3 get through', async () => {
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, () =>
          attempts.reserveSignIn(raceEmail, raceAddress),
        ),
      );

      const allowed = results.filter((result) => result.status === 'fulfilled');
      const refused = results.filter(
        (result) =>
          result.status === 'rejected' &&
          (result.reason as Error).name === 'RateLimitedError',
      );
      expect(allowed).toHaveLength(3);
      expect(refused).toHaveLength(17);

      expect(await redis.get(pairKey(raceEmail, raceAddress))).toBe('3');
      const pairTtl = await redis.pttl(pairKey(raceEmail, raceAddress));
      expect(pairTtl).toBeGreaterThan(0);
      expect(pairTtl).toBeLessThanOrEqual(86_400_000);
    });

    it('100 addresses guessing at one email at once, limit 6: exactly 6 get through, and nobody gets a 503', async () => {
      const email = 'many-addresses@e2e.test';

      const results = await Promise.allSettled(
        Array.from({ length: 100 }, (_, index) =>
          attempts.reserveSignIn(email, `198.51.100.${index + 1}`),
        ),
      );

      const outcomes = results.map((result) =>
        result.status === 'fulfilled'
          ? 'allowed'
          : (result.reason as Error).name,
      );
      expect(outcomes.filter((name) => name === 'allowed')).toHaveLength(6);
      expect(
        outcomes.filter((name) => name === 'RateLimitedError'),
      ).toHaveLength(94);
      expect(await redis.get(emailKey(email))).toBe('6');
    });

    it('the address counter lives a minute at most', async () => {
      const addressTtl = await redis.pttl(addressKey(raceAddress));

      expect(addressTtl).toBeGreaterThan(0);
      expect(addressTtl).toBeLessThanOrEqual(60_000);
    });

    it('a refused attempt counts nothing: the email counter stays at 3', async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        await expect(
          attempts.reserveSignIn(raceEmail, raceAddress),
        ).rejects.toMatchObject({
          name: 'RateLimitedError',
          message: 'Too many sign-in attempts',
        });
      }

      expect(await redis.get(emailKey(raceEmail))).toBe('3');
    });

    it('the wait is the longest full counter, in whole seconds', async () => {
      const refusal = (await attempts
        .reserveSignIn(raceEmail, raceAddress)
        .catch((caught: unknown) => caught)) as {
        name: string;
        retryAfterSeconds: number;
      };

      expect(refusal.name).toBe('RateLimitedError');
      // the email + address counter (24 h) is the full one
      expect(refusal.retryAfterSeconds).toBeGreaterThan(60);
      expect(refusal.retryAfterSeconds).toBeLessThanOrEqual(86_400);
    });

    it('a right password gives back: address and email go down, the email + address counter is gone', async () => {
      const email = 'give-back@e2e.test';
      const address = '203.0.113.23';
      await attempts.reserveSignIn(email, address);
      await attempts.reserveSignIn(email, address);

      await attempts.giveBackSignIn(email, address);

      expect(await redis.get(addressKey(address))).toBe('1');
      expect(await redis.get(emailKey(email))).toBe('1');
      expect(await redis.exists(pairKey(email, address))).toBe(0);
      // subtracting keeps the expiry
      expect(await redis.pttl(addressKey(address))).toBeGreaterThan(0);
    });

    it('the proof counter: 2 wrong, then refused, and it lives 15 minutes at most', async () => {
      const accountId = `proof-${randomUUID()}`;
      await attempts.reserveProof(accountId);
      await attempts.reserveProof(accountId);

      await expect(attempts.reserveProof(accountId)).rejects.toMatchObject({
        name: 'RateLimitedError',
        message: 'Too many password attempts',
      });
      const proofTtl = await redis.pttl(proofKey(accountId));
      expect(proofTtl).toBeGreaterThan(0);
      expect(proofTtl).toBeLessThanOrEqual(900_000);
    });

    it('a give-back never creates a key (the counter expired meanwhile)', async () => {
      const accountId = `proof-${randomUUID()}`;
      await attempts.reserveProof(accountId);
      await redis.del(proofKey(accountId)); // as if its window just ended

      await attempts.giveBackProof(accountId);

      expect(await redis.exists(proofKey(accountId))).toBe(0);
    });

    it('a counter that expires between the read and EXEC: read again, and no key without an expiry is left', async () => {
      const key = `${TEST_SETTINGS.keyPrefix}:expires-midway`;
      await redis.set(key, '2', 'PX', 50);
      const countsRead: (string | null)[] = [];

      await app
        .get(RedisTransactionService)
        .run([key], async (connection, transaction) => {
          const count = await connection.get(key);
          countsRead.push(count);
          if (count !== null) {
            await new Promise((resolve) => setTimeout(resolve, 150));
            transaction.decr(key); // on a gone key: -1, forever
          }
        });

      expect(countsRead).toEqual(['2', null]);
      expect(await redis.exists(key)).toBe(0);
    });

    it("a reset clears the email counter and its own address's email + address counter, not another address's", async () => {
      const email = 'reset@e2e.test';
      await attempts.reserveSignIn(email, '203.0.113.21');
      await attempts.reserveSignIn(email, '203.0.113.22');

      await attempts.clearAfterReset(email, '203.0.113.21');

      expect(await redis.exists(emailKey(email))).toBe(0);
      expect(await redis.exists(pairKey(email, '203.0.113.21'))).toBe(0);
      expect(await redis.get(pairKey(email, '203.0.113.22'))).toBe('1');
      // the address counters aren't the email's: they stay
      expect(await redis.get(addressKey('203.0.113.21'))).toBe('1');
    });
  });

  describe('wrong passwords over HTTP (limits: address 4, email + address 3, email 6)', () => {
    const password = 'password123';
    type ErrorBody = {
      statusCode: number;
      message: string;
      retryAfterSeconds?: number;
    };

    const login = (address: string, email: string, attempt: string) =>
      request(http)
        .post('/auth/login')
        .set('X-Forwarded-For', address)
        .send({ email: email, password: attempt });

    const wrongLogins = async (
      address: string,
      email: string,
      times: number,
    ) => {
      for (let attempt = 0; attempt < times; attempt++) {
        const response = await login(address, email, 'not-the-password');
        expect(response.status).toBe(401);
      }
    };

    const expectRefused = (response: { status: number; body: unknown }) => {
      expect(response.status).toBe(429);
      const body = response.body as ErrorBody;
      expect(body.message).toBe('Too many sign-in attempts');
      return body;
    };

    it('one address, many emails: the 5th try is refused for up to a minute, even with a right password; another address signs in', async () => {
      const email = 'address-limit@rl.test';
      await signUp(app, nextPhone, { email: email, password: password });
      for (let person = 1; person <= 4; person++) {
        await wrongLogins('203.0.113.31', `person${person}@rl.test`, 1);
      }

      const body = expectRefused(await login('203.0.113.31', email, password));
      expect(body.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(body.retryAfterSeconds).toBeLessThanOrEqual(60);

      await login('203.0.113.32', email, password).expect(201);
    });

    it('one address, one email: refused after 3 wrong, while the owner signs in from another address', async () => {
      const email = 'pair-limit@rl.test';
      await signUp(app, nextPhone, { email: email, password: password });
      await wrongLogins('203.0.113.33', email, 3);

      const body = expectRefused(await login('203.0.113.33', email, password));
      expect(body.retryAfterSeconds).toBeGreaterThan(60); // the 24-hour counter

      await login('203.0.113.34', email, password).expect(201);
    });

    it('right passwords are never used up: 8 sign-ins in a row from one address', async () => {
      const email = 'right-password@rl.test';
      await signUp(app, nextPhone, { email: email, password: password });

      for (let signIn = 0; signIn < 8; signIn++) {
        await login('203.0.113.42', email, password).expect(201);
      }
    });

    describe('many addresses, one email', () => {
      const email = 'email-limit@rl.test';

      beforeAll(async () => {
        await signUp(app, nextPhone, { email: email, password: password });
      });

      it('6 wrong from two addresses → refused from a third, right password or not', async () => {
        await wrongLogins('203.0.113.35', email, 3);
        await wrongLogins('203.0.113.36', email, 3);

        expectRefused(await login('203.0.113.37', email, password));
      });

      it("a password reset lets the owner back in at once; the attacker's address stays refused", async () => {
        const newPassword = 'brand-new-password';
        const token = await emailProof(app, email, 'RESET_PASSWORD');
        await request(http)
          .post('/auth/reset-password')
          .set('X-Forwarded-For', '203.0.113.38')
          .send({
            email: email,
            emailVerificationToken: token,
            newPassword: newPassword,
          })
          .expect(204);

        await login('203.0.113.38', email, newPassword).expect(201);
        expectRefused(await login('203.0.113.35', email, newPassword));
      });
    });

    it('an email with no account answers exactly like a real one: the same 401s, then the same 429', async () => {
      const realEmail = 'real-person@rl.test';
      await signUp(app, nextPhone, { email: realEmail, password: password });

      const answersFor = async (address: string, email: string) => {
        const answers: Omit<ErrorBody, 'retryAfterSeconds'>[] = [];
        for (let attempt = 0; attempt < 4; attempt++) {
          const response = await login(address, email, 'not-the-password');
          const { retryAfterSeconds, ...answer } = response.body as ErrorBody;
          // only the 429 has a wait (its seconds depend on the moment)
          expect(retryAfterSeconds !== undefined).toBe(attempt === 3);
          answers.push(answer);
        }
        return answers;
      };

      const real = await answersFor('203.0.113.39', realEmail);
      const unknown = await answersFor('203.0.113.40', 'nobody@rl.test');

      expect(unknown).toEqual(real);
      expect(real.map((answer) => answer.statusCode)).toEqual([
        401, 401, 401, 429,
      ]);
    });

    it('capitals in the email fill the same counter', async () => {
      await wrongLogins('203.0.113.41', 'Capital@RL.test', 2);
      await wrongLogins('203.0.113.41', 'capital@rl.test', 1);

      expectRefused(
        await login('203.0.113.41', 'CAPITAL@rl.test', 'not-the-password'),
      );
    });

    it('"prove it\'s you": 2 wrong passwords, then even the right one is refused', async () => {
      const session = await signUp(app, nextPhone, {
        email: 'proof-limit@rl.test',
        password: password,
      });
      const changePhone = (attempt: string) =>
        request(http)
          .put('/me/phone')
          .set('Authorization', `Bearer ${session.accessToken}`)
          .send({
            phone: nextPhone(),
            phoneVerificationToken: 'never-spent', // the proof comes first
            proof: { type: 'password', password: attempt },
          });
      for (let attempt = 0; attempt < 2; attempt++) {
        const wrong = await changePhone('not-the-password').expect(400);
        expect((wrong.body as ErrorBody).message).toBe('Password is incorrect');
      }

      const refused = await changePhone(password).expect(429);

      const body = refused.body as ErrorBody;
      expect(body.message).toBe('Too many password attempts');
      expect(body.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(body.retryAfterSeconds).toBeLessThanOrEqual(900);
    });
  });

  describe('how many requests a minute (limits: 70 per caller, 15 sends per address)', () => {
    type ErrorBody = {
      statusCode: number;
      message: string;
      retryAfterSeconds: number;
    };

    const get = (path: string, address: string, accessToken?: string) => {
      const call = request(http).get(path).set('X-Forwarded-For', address);
      return accessToken === undefined
        ? call
        : call.set('Authorization', `Bearer ${accessToken}`);
    };

    /** Use up the caller's 70, each answered with `status`. */
    const useUp = async (
      status: number,
      path: string,
      address: string,
      accessToken?: string,
    ) => {
      for (let sent = 0; sent < TEST_SETTINGS.requestsPerMinute; sent++) {
        const response = await get(path, address, accessToken);
        expect(response.status).toBe(status);
      }
    };

    const expectTooMany = (response: {
      status: number;
      body: unknown;
      headers: Record<string, string>;
    }) => {
      expect(response.status).toBe(429);
      const body = response.body as ErrorBody;
      expect(body).toStrictEqual({
        statusCode: 429,
        message: 'Too many requests',
        retryAfterSeconds: body.retryAfterSeconds,
      });
      expect(body.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(body.retryAfterSeconds).toBeLessThanOrEqual(60);
      expect(response.headers['retry-after']).toBe(
        String(body.retryAfterSeconds),
      );
    };

    const signUpAs = (name: string) =>
      signUp(app, nextPhone, {
        email: `${name}@rl.test`,
        password: 'password123',
      });

    it('the 71st request from one address → 429, on any route; another address is unaffected', async () => {
      await useUp(200, '/', '203.0.113.51');

      expectTooMany(await get('/', '203.0.113.51'));
      expectTooMany(await get('/auth/me', '203.0.113.51'));
      await get('/', '203.0.113.52').expect(200);
    });

    it('two signed-in people on one Wi-Fi each get their own 70', async () => {
      const first = await signUpAs('wifi-first');
      const second = await signUpAs('wifi-second');

      await useUp(200, '/auth/me', '203.0.113.53', first.accessToken);
      await useUp(200, '/auth/me', '203.0.113.53', second.accessToken);

      // …and a new address gives an account no fresh count
      expectTooMany(await get('/auth/me', '203.0.113.57', first.accessToken));
    });

    it('sending: the two routes share 15 per address, then both answer 429', async () => {
      const findEmail = (address: string) =>
        request(http)
          .post('/auth/find-email')
          .set('X-Forwarded-For', address)
          .send({ phone: nextPhone() }); // nobody's number: 404, still counted
      const startEmail = (address: string, email: string) =>
        request(http)
          .post('/auth/email/start')
          .set('X-Forwarded-For', address)
          .send({ email: email, purpose: 'SIGNUP' });
      for (let sent = 0; sent < TEST_SETTINGS.sendsPerMinute - 1; sent++) {
        await findEmail('203.0.113.54').expect(404);
      }
      await startEmail('203.0.113.54', 'send-1@rl.test').expect(200);

      expectTooMany(await startEmail('203.0.113.54', 'send-2@rl.test'));
      expectTooMany(await findEmail('203.0.113.54'));
      // only sending is used up: other routes still answer
      await get('/', '203.0.113.54').expect(200);
      await startEmail('203.0.113.55', 'send-3@rl.test').expect(200);
    });

    it('comes before the sign-in check: made-up tokens get 401s, then a 429', async () => {
      await useUp(401, '/auth/me', '203.0.113.56', 'not-a-token');

      expectTooMany(await get('/auth/me', '203.0.113.56', 'not-a-token'));
    });

    it('comes before the company and permission checks: 403s, then a 429', async () => {
      const noCompany = await signUpAs('no-company');
      await useUp(403, '/products', '203.0.113.58', noCompany.accessToken);

      expectTooMany(
        await get('/products', '203.0.113.58', noCompany.accessToken),
      );
    });
  });
});
