import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { jest } from '@jest/globals';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { FakeSocialVerifier } from '../src/social-auth/verifiers/fake.verifier';
import type {
  SocialIdentity,
  SocialProvider,
} from '../src/social-auth/verifiers/social-identity-verifier';
import { testPhones, verifiedPhone } from './helpers/phone';
import {
  createCompany,
  joinCompany,
  signUp,
  switchTo,
} from './helpers/accounts';
import type { Session } from './helpers/accounts';

// Emailed codes travel through the queue to Mailpit: allow polling.
jest.setTimeout(30_000);

/**
 * Social login end to end, with SOCIAL_VERIFIER=fake standing in for the
 * providers: sign-in (SIGNUP_REQUIRED → signup with the ticket → LOGGED_IN),
 * nonces, a member whose contact email is proven by an emailed code read
 * from Mailpit, login methods (link, add a password, unlink), find-email,
 * lowercase emails and one account per password email.
 */
describe('Social login (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let fake: FakeSocialVerifier;
  let http: any;

  const mailpitApi = `http://localhost:${process.env.MAILPIT_UI_PORT ?? 8025}/api/v1`;
  // accounts.phone is unique across the shared DB: suite 15's own block
  const nextPhone = testPhones(15);

  /** A provider identity the fake will vouch for, behind `credentialToken`. */
  const vouchFor = (
    credentialToken: string,
    identity: Partial<SocialIdentity> & {
      provider: SocialProvider;
      providerUserId: string;
    },
  ) =>
    fake.register(credentialToken, {
      email: null,
      emailVerified: false,
      name: null,
      refreshToken: null,
      ...identity,
    });

  const newNonce = async (): Promise<string> =>
    (await request(http).post('/auth/social/nonce').expect(200)).body.nonce;

  /** "Prove it's you" with a fresh sign-in of the account's own (or not) social login. */
  const socialProof = async (
    provider: SocialProvider,
    credentialToken: string,
  ) => ({
    type: 'social',
    provider: provider,
    credential: { token: credentialToken },
    nonce: await newNonce(), // its own nonce: a proof is a sign-in
  });

  const socialLogin = (
    provider: SocialProvider,
    credentialToken: string,
    nonce?: string,
  ) =>
    request(http)
      .post('/auth/social/login')
      .send({
        provider: provider,
        credential: { token: credentialToken },
        ...(nonce === undefined ? {} : { nonce: nonce }),
      });

  /** Sign in with an identity we have never seen: its signup ticket. */
  const signupTicketFor = async (
    provider: SocialProvider,
    credentialToken: string,
  ): Promise<string> => {
    const response = await socialLogin(
      provider,
      credentialToken,
      await newNonce(),
    ).expect(200);
    expect(response.body.status).toBe('SIGNUP_REQUIRED');
    return response.body.signupToken;
  };

  const authed = (accessToken: string) => ({
    get: (path: string) =>
      request(http).get(path).set('Authorization', `Bearer ${accessToken}`),
    post: (path: string) =>
      request(http).post(path).set('Authorization', `Bearer ${accessToken}`),
    put: (path: string) =>
      request(http).put(path).set('Authorization', `Bearer ${accessToken}`),
    delete: (path: string) =>
      request(http).delete(path).set('Authorization', `Bearer ${accessToken}`),
  });

  // Delivery is asynchronous, so poll instead of asserting once.
  const waitFor = async <T>(
    probe: () => Promise<T | null>,
    timeoutMs = 10_000,
  ): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await probe();
      if (value) {
        return value;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`waitFor timed out after ${timeoutMs}ms`);
  };

  /** The 6-digit code in the newest email Mailpit received for `address`. */
  const emailedCode = async (address: string): Promise<string> => {
    const messageId = await waitFor(async () => {
      const search = (await (
        await fetch(
          `${mailpitApi}/search?query=${encodeURIComponent(`to:${address}`)}`,
        )
      ).json()) as { messages: { ID: string }[] };
      return search.messages[0]?.ID ?? null;
    });
    const message = (await (
      await fetch(`${mailpitApi}/message/${messageId}`)
    ).json()) as { Text: string };
    const code = message.Text.match(/\[(\d{6})\]/)?.[1];
    if (!code) {
      throw new Error(`no code in the email to ${address}`);
    }
    return code;
  };

  /** POST /auth/email/start → the code from Mailpit → POST /auth/email/confirm. */
  const emailProofFor = async (
    typed: string,
    purpose: 'ADD_PASSWORD' | 'CONTACT_EMAIL',
  ): Promise<string> => {
    await request(http)
      .post('/auth/email/start')
      .send({ email: typed, purpose: purpose })
      .expect(200);
    const code = await emailedCode(typed.trim().toLowerCase());
    const confirmed = await request(http)
      .post('/auth/email/confirm')
      .send({ email: typed, purpose: purpose, code: code })
      .expect(200);
    return confirmed.body.emailVerificationToken;
  };

  const clearMailbox = (address: string) =>
    fetch(`${mailpitApi}/search?query=${encodeURIComponent(`to:${address}`)}`, {
      method: 'DELETE',
    });

  // shared across the steps below (run in order, --runInBand)
  let ownerPhone: string;
  let ownerProfileId: string;
  let ownerAccess: string;
  let joinCode: string;
  let memberProfileId: string;
  let memberAccess: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    // Our own port on 127.0.0.1, where supertest connects. Left to supertest,
    // each request binds a random port on '::', and macOS lets that share a
    // port another program holds on 127.0.0.1, which then gets the request.
    await app.listen(0, '127.0.0.1');
    prisma = app.get(PrismaService);
    fake = app.get(FakeSocialVerifier);
    http = app.getHttpServer();

    // an earlier run must not make the Mailpit checks pass
    await clearMailbox('member@social.test');
    await clearMailbox('owner-pw@social.test');

    // the identities "the providers" will vouch for in this suite
    vouchFor('kakao-owner', {
      provider: 'kakao',
      providerUserId: 'e2e-kakao-owner',
      email: 'Owner@Social.TEST', // mixed case: stored lowercase
      emailVerified: true,
      name: 'Social Owner',
    });
    vouchFor('apple-member', {
      provider: 'apple',
      providerUserId: 'e2e-apple-member',
      email: null, // Apple, a later sign-in: no email at all
    });
  });

  afterAll(async () => {
    await app.close();
  });

  describe('sign-in and signup', () => {
    let ownerTicket: string;

    it('an unknown identity → SIGNUP_REQUIRED, with a ticket and the profile (email lowercased)', async () => {
      const response = await socialLogin(
        'kakao',
        'kakao-owner',
        await newNonce(),
      ).expect(200);

      expect(response.body).toEqual({
        status: 'SIGNUP_REQUIRED',
        signupToken: expect.any(String),
        expiresInSeconds: 900,
        profile: {
          email: 'owner@social.test',
          emailVerified: true,
          name: 'Social Owner',
        },
      });
      ownerTicket = response.body.signupToken;
    });

    it('the owner signs up with the ticket (a Kakao login, no password), then creates a company', async () => {
      const phone = await verifiedPhone(app, nextPhone);
      ownerPhone = phone.phone;

      const response = await request(http)
        .post('/auth/signup')
        .send({
          phone: phone.phone,
          phoneVerificationToken: phone.token,
          credentials: { type: 'social', signupToken: ownerTicket },
        })
        .expect(201);
      expect(response.body.profile).toBeNull(); // the sign-in only
      const session: Session = {
        accessToken: response.body.accessToken,
        refreshToken: response.body.refreshToken,
      };
      const created = await createCompany(app, session, {
        companyName: 'Social Co',
        taxId: '815-00-00001',
        ownerName: 'Social Owner',
      });
      ownerProfileId = created.profileId;
      joinCode = created.joinCode;
      await switchTo(app, session, ownerProfileId); // opens it next sign-in

      const owner = await prisma.profile.findUniqueOrThrow({
        where: { id: ownerProfileId },
        include: { account: { include: { loginMethods: true } } },
      });
      // a contact email is proven per company: the provider's email no
      // longer becomes one by itself
      expect(owner.contactEmail).toBeNull();
      // the logins belong to the sign-in (the account)
      expect(owner.account.loginMethods).toEqual([
        expect.objectContaining({
          method: 'kakao',
          providerUserId: 'e2e-kakao-owner',
          email: 'owner@social.test',
          passwordHash: null,
        }),
      ]);
    });

    it('the same ticket cannot be spent twice → 400', async () => {
      const phone = await verifiedPhone(app, nextPhone);

      const response = await request(http)
        .post('/auth/signup')
        .send({
          phone: phone.phone,
          phoneVerificationToken: phone.token,
          credentials: { type: 'social', signupToken: ownerTicket },
        })
        .expect(400);
      expect(response.body.message).toBe('Invalid or expired signup token');
    });

    it('signing in again → LOGGED_IN with OUR tokens (the same shape as password login)', async () => {
      const response = await socialLogin(
        'kakao',
        'kakao-owner',
        await newNonce(),
      ).expect(200);

      expect(response.body).toEqual({
        status: 'LOGGED_IN',
        accessToken: expect.any(String),
        refreshToken: expect.any(String),
        profile: expect.objectContaining({ id: ownerProfileId }),
        companies: [expect.objectContaining({ profileId: ownerProfileId })],
      });
      ownerAccess = response.body.accessToken;
      const me = await authed(ownerAccess).get('/auth/me').expect(200);
      expect(me.body.profile.id).toBe(ownerProfileId);
    });

    it('a nonce works once: replaying it → 401', async () => {
      const nonce = await newNonce();
      await socialLogin('kakao', 'kakao-owner', nonce).expect(200);

      const replay = await socialLogin('kakao', 'kakao-owner', nonce).expect(
        401,
      );
      expect(replay.body.message).toBe('Invalid social credential');
    });

    it('a credential no provider vouches for → 401', async () => {
      await socialLogin('kakao', 'made-up-token', await newNonce()).expect(401);
    });

    it('a Kakao credential on the Google route → 401', async () => {
      await socialLogin('google', 'kakao-owner', await newNonce()).expect(401);
    });

    it('an unknown provider → 400', async () => {
      await request(http)
        .post('/auth/social/login')
        .send({ provider: 'twitter', credential: { token: 'kakao-owner' } })
        .expect(400);
    });
  });

  describe('a member whose provider shared no email', () => {
    let memberPhone: { phone: string; token: string };
    let memberSession: Session; // the company's profile open

    it('signs up with the ticket alone (no email needed), then joins the company', async () => {
      const memberTicket = await signupTicketFor('apple', 'apple-member');
      memberPhone = await verifiedPhone(app, nextPhone);

      const response = await request(http)
        .post('/auth/signup')
        .send({
          phone: memberPhone.phone,
          phoneVerificationToken: memberPhone.token,
          credentials: { type: 'social', signupToken: memberTicket },
        })
        .expect(201);
      const session: Session = {
        accessToken: response.body.accessToken,
        refreshToken: response.body.refreshToken,
      };
      memberProfileId = (
        await joinCompany(app, session, joinCode, 'Social Member')
      ).profileId;
      memberSession = await switchTo(app, session, memberProfileId);
    });

    it('the code goes out as a REDACTED email: the notifications table never holds it', async () => {
      await request(http)
        .post('/auth/email/start')
        .send({ email: 'member@social.test', purpose: 'CONTACT_EMAIL' })
        .expect(200);
      const code = await emailedCode('member@social.test');

      const row = await prisma.notification.findFirstOrThrow({
        where: {
          eventType: 'email.verificationCode',
          recipientAddress: 'member@social.test',
        },
        orderBy: { createdAt: 'desc' },
      });
      expect(row.redacted).toBe(true);
      expect(row.body).toContain('******');
      expect(row.body).not.toContain(code);
    });

    it("with the code proven, it becomes that company's contact email", async () => {
      const code = await emailedCode('member@social.test');
      const confirmed = await request(http)
        .post('/auth/email/confirm')
        .send({
          email: 'Member@Social.test',
          purpose: 'CONTACT_EMAIL',
          code: code,
        })
        .expect(200);

      await authed(memberSession.accessToken)
        .put('/profiles/me/contact-email')
        .send({
          email: 'Member@Social.TEST', // stored lowercase
          emailVerificationToken: confirmed.body.emailVerificationToken,
        })
        .expect(200);

      const member = await prisma.profile.findUniqueOrThrow({
        where: { id: memberProfileId },
        include: { account: { include: { loginMethods: true } } },
      });
      expect(member.contactEmail).toBe('member@social.test');
      // the logins belong to the sign-in (the account)
      expect(member.account.loginMethods).toEqual([
        expect.objectContaining({
          method: 'apple',
          providerUserId: 'e2e-apple-member',
          email: null,
        }),
      ]);
      memberAccess = (
        await socialLogin('apple', 'apple-member', await newNonce()).expect(200)
      ).body.accessToken;
    });

    it('find-email for a social-only member: no hint, and the provider is not named', async () => {
      const response = await request(http)
        .post('/auth/find-email')
        .send({ phone: memberPhone.phone })
        .expect(200);
      expect(response.body).toEqual({ emailHint: null });
    });
  });

  describe('the same identity signing up twice at once (two tickets)', () => {
    it('exactly one account; the other request gets 409', async () => {
      vouchFor('google-twice', {
        provider: 'google',
        providerUserId: 'e2e-google-twice',
        email: 'twice@social.test',
        emailVerified: true,
      });
      const tickets = [
        await signupTicketFor('google', 'google-twice'),
        await signupTicketFor('google', 'google-twice'),
      ];
      const phones = [
        await verifiedPhone(app, nextPhone),
        await verifiedPhone(app, nextPhone),
      ];

      const responses = await Promise.all(
        tickets.map((ticket, index) =>
          request(http)
            .post('/auth/signup')
            .send({
              phone: phones[index].phone,
              phoneVerificationToken: phones[index].token,
              credentials: { type: 'social', signupToken: ticket },
            }),
        ),
      );

      expect(responses.map((response) => response.status).sort()).toEqual([
        201, 409,
      ]);
      expect(
        responses.find((response) => response.status === 409)!.body.message,
      ).toBe('This account is already registered');
      expect(
        await prisma.accountLoginMethod.count({
          where: { method: 'google', providerUserId: 'e2e-google-twice' },
        }),
      ).toBe(1);
    });
  });

  describe('login methods', () => {
    it("lists the owner's logins (a provider's email is not shown)", async () => {
      const response = await authed(ownerAccess)
        .get('/accounts/me/login-methods')
        .expect(200);

      expect(response.body).toEqual([
        { id: expect.any(String), method: 'kakao', email: null },
      ]);
    });

    it('links Apple (proven like a sign-in, nonce included)', async () => {
      vouchFor('apple-owner', {
        provider: 'apple',
        providerUserId: 'e2e-apple-owner',
        refreshToken: 'apple-refresh-for-revoke',
      });

      const response = await authed(ownerAccess)
        .post('/accounts/me/login-methods')
        .send({
          provider: 'apple',
          credential: { token: 'apple-owner' },
          nonce: await newNonce(),
          proof: await socialProof('kakao', 'kakao-owner'), // the owner's own Kakao
        })
        .expect(201);
      expect(response.body).toEqual({
        id: expect.any(String),
        method: 'apple',
        email: null,
      });

      const stored = await prisma.accountLoginMethod.findFirstOrThrow({
        where: {
          account: { profiles: { some: { id: ownerProfileId } } },
          method: 'apple',
        },
      });
      expect(stored.refreshToken).not.toBe('apple-refresh-for-revoke'); // encrypted
    });

    it("relinking an identity you already have → 409 'already linked to you'", async () => {
      vouchFor('apple-member-again', {
        provider: 'apple',
        providerUserId: 'e2e-apple-member', // the member's own Apple account
      });

      const response = await authed(memberAccess)
        .post('/accounts/me/login-methods')
        .send({
          provider: 'apple',
          credential: { token: 'apple-member-again' },
          proof: await socialProof('apple', 'apple-member'),
        })
        .expect(409);
      expect(response.body.message).toBe(
        'This account is already linked to you',
      );
    });

    it("an identity linked to someone else → 409 'linked to another user', nothing changes", async () => {
      vouchFor('kakao-owner-for-member', {
        provider: 'kakao',
        providerUserId: 'e2e-kakao-owner', // the OWNER's Kakao account
      });

      const response = await authed(memberAccess)
        .post('/accounts/me/login-methods')
        .send({
          provider: 'kakao',
          credential: { token: 'kakao-owner-for-member' },
          proof: await socialProof('apple', 'apple-member'),
        })
        .expect(409);
      expect(response.body.message).toBe(
        'This account is linked to another user',
      );
      expect(
        await prisma.accountLoginMethod.count({
          where: { account: { profiles: { some: { id: memberProfileId } } } },
        }),
      ).toBe(1);
    });

    it("a second login from a provider you already have → 409 'unlink it first'", async () => {
      vouchFor('apple-owner-second', {
        provider: 'apple',
        providerUserId: 'e2e-apple-owner-2', // a different Apple account, held by nobody
      });

      const response = await authed(ownerAccess)
        .post('/accounts/me/login-methods')
        .send({
          provider: 'apple',
          credential: { token: 'apple-owner-second' },
          proof: await socialProof('kakao', 'kakao-owner'),
        })
        .expect(409);
      expect(response.body.message).toBe(
        'You already have a login with this provider; unlink it first',
      );
    });

    it('adds a password (email proven by code); then password login works in ANY letter case', async () => {
      const proof = await emailProofFor('owner-pw@social.test', 'ADD_PASSWORD');

      const response = await authed(ownerAccess)
        .post('/accounts/me/login-methods/local')
        .send({
          email: 'Owner-PW@Social.test',
          password: 'social-owner-password',
          emailVerificationToken: proof,
          proof: await socialProof('kakao', 'kakao-owner'),
        })
        .expect(201);
      expect(response.body).toEqual({
        id: expect.any(String),
        method: 'local',
        email: 'ow***@social.test',
      });

      await request(http)
        .post('/auth/login')
        .send({
          email: 'OWNER-PW@SOCIAL.TEST',
          password: 'social-owner-password',
        })
        .expect(201);
    });

    it('nobody else can take that password email, whatever the letter case → 409', async () => {
      const phone = await verifiedPhone(app, nextPhone);

      const response = await request(http)
        .post('/auth/signup')
        .send({
          phone: phone.phone,
          phoneVerificationToken: phone.token,
          credentials: {
            type: 'password',
            email: 'Owner-Pw@SOCIAL.test',
            password: 'password123',
            // never spent: the taken email is refused before any proof is
            emailVerificationToken: 'never-spent',
          },
        })
        .expect(409);
      expect(response.body.message).toBe('Email already registered');
    });

    it('find-email shows the added password email as a hint (and never the providers)', async () => {
      const response = await request(http)
        .post('/auth/find-email')
        .send({ phone: ownerPhone })
        .expect(200);
      expect(response.body).toEqual({ emailHint: 'ow*****@s****.test' });
    });

    describe('a session alone is not enough: no valid proof → 400, nothing changes', () => {
      type MessageBody = { message: string | string[] };
      const messageOf = (response: { body: unknown }) =>
        (response.body as MessageBody).message;
      const ownerMethods = async () => {
        const response = await authed(ownerAccess)
          .get('/accounts/me/login-methods')
          .expect(200);
        return (response.body as { method: string }[]).map(
          (login) => login.method,
        );
      };
      const wrongPassword = { type: 'password', password: 'not-the-password' };

      beforeAll(() => {
        vouchFor('facebook-owner', {
          provider: 'facebook',
          providerUserId: 'e2e-facebook-owner',
        });
      });

      it('a wrong password: linking, adding a password and unlinking are each refused', async () => {
        const apple = await prisma.accountLoginMethod.findFirstOrThrow({
          where: {
            account: { profiles: { some: { id: ownerProfileId } } },
            method: 'apple',
          },
        });

        const linked = await authed(ownerAccess)
          .post('/accounts/me/login-methods')
          .send({
            provider: 'facebook',
            credential: { token: 'facebook-owner' },
            proof: wrongPassword,
          })
          .expect(400);
        expect(messageOf(linked)).toBe('Password is incorrect');
        // the proof is asked first: before "you already have a password" (409)
        const added = await authed(ownerAccess)
          .post('/accounts/me/login-methods/local')
          .send({
            email: 'another-pw@social.test',
            password: 'another-password',
            emailVerificationToken: 'never-spent',
            proof: wrongPassword,
          })
          .expect(400);
        expect(messageOf(added)).toBe('Password is incorrect');
        const unlinked = await authed(ownerAccess)
          .delete(`/accounts/me/login-methods/${apple.id}`)
          .send({ proof: wrongPassword })
          .expect(400);
        expect(messageOf(unlinked)).toBe('Password is incorrect');

        expect(await ownerMethods()).toEqual(['kakao', 'apple', 'local']);
      });

      it("another person's sign-in as the proof (the member's Apple) → 400", async () => {
        const response = await authed(ownerAccess)
          .post('/accounts/me/login-methods')
          .send({
            provider: 'facebook',
            credential: { token: 'facebook-owner' },
            proof: await socialProof('apple', 'apple-member'),
          })
          .expect(400);

        expect(messageOf(response)).toBe(
          "This sign-in doesn't belong to this account",
        );
        expect(await ownerMethods()).toEqual(['kakao', 'apple', 'local']);
      });

      it('proving with the very identity being linked (Review Focus 2) → 400: the proof must be a login you ALREADY have', async () => {
        const response = await authed(ownerAccess)
          .post('/accounts/me/login-methods')
          .send({
            provider: 'facebook',
            credential: { token: 'facebook-owner' },
            nonce: await newNonce(),
            proof: await socialProof('facebook', 'facebook-owner'),
          })
          .expect(400);

        expect(messageOf(response)).toBe(
          "This sign-in doesn't belong to this account",
        );
        expect(await ownerMethods()).toEqual(['kakao', 'apple', 'local']);
      });

      it('a social-only account proving with a password → 400, pointed at its social logins', async () => {
        const response = await authed(memberAccess)
          .post('/accounts/me/login-methods/local')
          .send({
            email: 'member-pw@social.test',
            password: 'member-password',
            emailVerificationToken: 'never-spent',
            proof: { type: 'password', password: 'any-password' },
          })
          .expect(400);

        expect(messageOf(response)).toBe(
          'This account has no password; use one of its social logins',
        );
      });

      it('no proof at all → 400 (validation), before anything is looked at', async () => {
        const response = await authed(ownerAccess)
          .post('/accounts/me/login-methods')
          .send({
            provider: 'facebook',
            credential: { token: 'facebook-owner' },
          })
          .expect(400);

        expect(messageOf(response)).toContain(
          'proof should not be null or undefined',
        );
      });
    });

    it('unlinks Apple: gone from the list, and Apple is asked to forget us (with the decrypted token)', async () => {
      const apple = await prisma.accountLoginMethod.findFirstOrThrow({
        where: {
          account: { profiles: { some: { id: ownerProfileId } } },
          method: 'apple',
        },
      });

      await authed(ownerAccess)
        .delete(`/accounts/me/login-methods/${apple.id}`)
        .send({ proof: await socialProof('kakao', 'kakao-owner') })
        .expect(204);

      const list = await authed(ownerAccess)
        .get('/accounts/me/login-methods')
        .expect(200);
      expect(
        list.body.map((login: { method: string }) => login.method),
      ).toEqual(['kakao', 'local']);
      expect(fake.disconnected).toContainEqual({
        provider: 'apple',
        providerUserId: 'e2e-apple-owner',
        refreshToken: 'apple-refresh-for-revoke',
      });
    });

    it("someone else's login id → 404; a malformed id → 400", async () => {
      const membersLogin = await prisma.accountLoginMethod.findFirstOrThrow({
        where: { account: { profiles: { some: { id: memberProfileId } } } },
      });

      await authed(ownerAccess)
        .delete(`/accounts/me/login-methods/${membersLogin.id}`)
        .send({ proof: await socialProof('kakao', 'kakao-owner') })
        .expect(404);
      await authed(ownerAccess)
        .delete('/accounts/me/login-methods/not-a-uuid')
        .send({ proof: await socialProof('kakao', 'kakao-owner') })
        .expect(400);
    });

    it('unlinks down to one login; the last one → 409', async () => {
      const local = await prisma.accountLoginMethod.findFirstOrThrow({
        where: {
          account: { profiles: { some: { id: ownerProfileId } } },
          method: 'local',
        },
      });
      // the password, proven with that same password (Review Focus 3)
      await authed(ownerAccess)
        .delete(`/accounts/me/login-methods/${local.id}`)
        .send({
          proof: { type: 'password', password: 'social-owner-password' },
        })
        .expect(204);

      const kakao = await prisma.accountLoginMethod.findFirstOrThrow({
        where: {
          account: { profiles: { some: { id: ownerProfileId } } },
          method: 'kakao',
        },
      });
      const response = await authed(ownerAccess)
        .delete(`/accounts/me/login-methods/${kakao.id}`)
        .send({ proof: await socialProof('kakao', 'kakao-owner') })
        .expect(409);
      expect(response.body.message).toBe(
        'An account needs at least one way to sign in',
      );
    });
  });

  describe("a social login's provider email doesn't reserve the address (only a password login does)", () => {
    it("a password sign-up with the Kakao owner's email → 201, a separate account; the Kakao sign-in still works", async () => {
      // owner@social.test is the email Kakao gave for the owner's login
      const separate = await signUp(app, nextPhone, {
        email: 'owner@social.test',
        password: 'a-separate-password',
      });
      expect(separate.accessToken).toEqual(expect.any(String));

      const kakao = await socialLogin(
        'kakao',
        'kakao-owner',
        await newNonce(),
      ).expect(200);
      expect((kakao.body as { status: string }).status).toBe('LOGGED_IN');
    });
  });
});
