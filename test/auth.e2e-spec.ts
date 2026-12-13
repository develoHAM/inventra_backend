import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { testPhones, verifiedPhone, verifiedPhoneToken } from './helpers/phone';
import { createCompany, signUp } from './helpers/accounts';
import { emailProof, waitFor } from './helpers/email';
import { NotificationEvent } from '../src/notifications/notification-events';
import {
  NotificationChannel,
  NotificationStatus,
} from '../src/generated/prisma/enums';
import type { Session } from './helpers/accounts';

describe('Auth & Authorization (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let http: any;
  // supertest's own type for the untyped server above (used by newer tests)
  const typedServer = () => http as Parameters<typeof request>[0];

  const owner = {
    companyName: 'E2E Corp',
    taxId: '111-11-11111',
    ownerName: 'E2E Owner',
    ownerEmail: 'owner@e2e.test',
    ownerPassword: 'password123',
  };
  const member = {
    email: 'member@e2e.test',
    password: 'password123',
    name: 'E2E Member',
  };

  let ownerAccess: string;
  let adminAccess: string;
  let companyId: string;
  let joinCode: string;
  let memberId: string;
  let memberAccess: string;
  let memberSession: Session; // signed up, no company yet

  // accounts.phone is unique across the shared DB: suite 01's own block
  const nextPhone = testPhones(1);

  const loginMember = () =>
    request(http)
      .post('/auth/login')
      .send({ email: member.email, password: member.password });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    // main.ts does not run in tests — re-apply the same global pipe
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
    http = app.getHttpServer();
  });

  afterAll(async () => {
    await app.close();
  });

  it('1. signs up, then creates a company — the owner is PENDING, and the company opens with a switch', async () => {
    const session = await signUp(app, nextPhone, {
      email: owner.ownerEmail,
      password: owner.ownerPassword,
    });
    const created = await createCompany(app, session, {
      companyName: owner.companyName,
      taxId: owner.taxId,
      ownerName: owner.ownerName,
    });

    const res = await request(http)
      .post('/auth/switch')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({
        refreshToken: session.refreshToken,
        profileId: created.profileId,
      })
      .expect(201);

    expect(res.body.profile.status).toBe('PENDING_APPROVAL');
    expect(res.body.accessToken).toEqual(expect.any(String));
    ownerAccess = res.body.accessToken;
  });

  it('2. a PENDING owner is blocked from protected routes (403)', async () => {
    await request(http)
      .patch('/profiles/00000000-0000-0000-0000-000000000000/approve')
      .set('Authorization', `Bearer ${ownerAccess}`)
      .send({ roleId: 1 })
      .expect(403);
  });

  it('3. platform admin logs in', async () => {
    const res = await request(http)
      .post('/auth/login')
      .send({
        email: process.env.SEED_ADMIN_EMAIL,
        password: process.env.SEED_ADMIN_PASSWORD,
      })
      .expect(201);

    adminAccess = res.body.accessToken;
  });

  it('4. admin approves the company (owner → ACTIVE)', async () => {
    // no endpoint exposes the join code yet — read it straight from the DB
    const company = await prisma.company.findFirst({
      where: { taxId: owner.taxId },
    });
    companyId = company!.id;
    joinCode = company!.joinCode;

    await request(http)
      .patch(`/companies/${companyId}/approve`)
      .set('Authorization', `Bearer ${adminAccess}`)
      .expect(200);
  });

  it('5. the owner can now log in as ACTIVE', async () => {
    const res = await request(http)
      .post('/auth/login')
      .send({ email: owner.ownerEmail, password: owner.ownerPassword })
      .expect(201);

    expect(res.body.profile.status).toBe('ACTIVE');
    ownerAccess = res.body.accessToken;
  });

  it('6. a member signs up, then joins with the code (PENDING, role-less)', async () => {
    memberSession = await signUp(app, nextPhone, {
      email: member.email,
      password: member.password,
    });

    const res = await request(http)
      .post('/me/companies/join')
      .set('Authorization', `Bearer ${memberSession.accessToken}`)
      .send({ joinCode: joinCode, name: member.name })
      .expect(201);

    expect(res.body.status).toBe('PENDING_APPROVAL');
    expect(res.body.role).toBeNull();
  });

  it('7. an unknown join code is rejected (404, and counted by the guessing brake)', async () => {
    const res = await request(http)
      .post('/me/companies/join')
      .set('Authorization', `Bearer ${memberSession.accessToken}`)
      .send({ joinCode: '00000000', name: member.name }) // well-formed, but no company has it
      .expect(404);

    expect(res.body.message).toBe('Invalid join code');
  });

  it('8. the owner approves the member with the STAFF role', async () => {
    const memberProfile = await prisma.profile.findFirst({
      where: { account: { loginMethods: { some: { email: member.email } } } },
    });
    memberId = memberProfile!.id;
    const staff = await prisma.role.findUnique({ where: { code: 'STAFF' } });

    await request(http)
      .patch(`/profiles/${memberId}/approve`)
      .set('Authorization', `Bearer ${ownerAccess}`)
      .send({ roleId: staff!.id, cornerId: null })
      .expect(200);
  });

  it('9. the member logs in as ACTIVE and reaches /auth/me', async () => {
    const res = await loginMember().expect(201);
    memberAccess = res.body.accessToken;
    expect(res.body.profile.status).toBe('ACTIVE');

    const me = await request(http)
      .get('/auth/me')
      .set('Authorization', `Bearer ${memberAccess}`)
      .expect(200);

    // the sign-in, and the company profile it has open
    const memberProfile = await prisma.profile.findUniqueOrThrow({
      where: { id: memberId },
      select: { accountId: true },
    });
    expect(me.body.accountId).toBe(memberProfile.accountId);
    expect(me.body.phone).toEqual(expect.any(String));
    expect(me.body.profile.id).toBe(memberId);
    expect(me.body.profile.status).toBe('ACTIVE');
  });

  it('10. refresh rotates the token; replaying the old one is caught as reuse (401), and signs the account out everywhere', async () => {
    const { body } = await loginMember().expect(201);
    const oldRefresh = body.refreshToken;
    const accessBeforeAlarm = (body as { accessToken: string }).accessToken;
    // a phone that gets the member's pushes
    await request(typedServer())
      .post('/devices')
      .set('Authorization', `Bearer ${accessBeforeAlarm}`)
      .send({ token: 'auth-member-phone', platform: 'ANDROID' })
      .expect(204);

    const rotated = await request(http)
      .post('/auth/refresh')
      .send({ refreshToken: oldRefresh })
      .expect(201);
    expect(rotated.body.refreshToken).toEqual(expect.any(String));

    // replay the now-revoked (ROTATED) token: only a copy can come back →
    // reuse detection → 401, and every session of the account ends
    const replay = await request(typedServer())
      .post('/auth/refresh')
      .send({ refreshToken: oldRefresh })
      .expect(401);
    expect((replay.body as { message: string }).message).toBe(
      'Refresh token reuse detected',
    );
    await request(typedServer())
      .post('/auth/refresh')
      .send({
        refreshToken: (rotated.body as { refreshToken: string }).refreshToken,
      })
      .expect(401);

    // like a reset: older access tokens refused at once…
    await request(typedServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${accessBeforeAlarm}`)
      .expect(401);
    // …and the phone signed out of pushes, after one last alert
    expect(
      await prisma.deviceToken.count({ where: { token: 'auth-member-phone' } }),
    ).toBe(0);
    await waitFor(() =>
      prisma.notification.findFirst({
        where: {
          eventType: NotificationEvent.ACCOUNT_REUSE_DETECTED,
          channel: NotificationChannel.PUSH,
          recipientAddress: 'auth-member-phone',
          status: NotificationStatus.SENT,
        },
      }),
    );

    // The member signs in again; then the same copy comes back. The alarm
    // already ended every session that came from it, so it doesn't go off
    // again: the same 401, and the session opened since keeps working.
    const signedInAgain = await loginMember().expect(201);
    const secondReplay = await request(typedServer())
      .post('/auth/refresh')
      .send({ refreshToken: oldRefresh as string })
      .expect(401);
    expect((secondReplay.body as { message: string }).message).toBe(
      'Refresh token reuse detected',
    );
    const newSession = signedInAgain.body as {
      accessToken: string;
      refreshToken: string;
    };
    await request(typedServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${newSession.accessToken}`)
      .expect(200);
    await request(typedServer())
      .post('/auth/refresh')
      .send({ refreshToken: newSession.refreshToken })
      .expect(201);
  }, 30_000); // the alert is delivered asynchronously (queue → worker)

  it('11. logout revokes the refresh token: a plain 401 later, and no other session is touched', async () => {
    const otherDevice = await loginMember().expect(201);
    const { body } = await loginMember().expect(201);

    await request(http)
      .post('/auth/logout')
      .set('Authorization', `Bearer ${body.accessToken}`)
      .send({ refreshToken: body.refreshToken })
      .expect(201);

    // the revoked (LOGGED_OUT) token can no longer refresh…
    const refused = await request(typedServer())
      .post('/auth/refresh')
      .send({ refreshToken: body.refreshToken })
      .expect(401);
    expect((refused.body as { message: string }).message).toBe(
      'Invalid refresh token',
    );
    // …but it isn't a copy: no alarm, the other device's session still works
    await request(typedServer())
      .post('/auth/refresh')
      .send({
        refreshToken: (otherDevice.body as { refreshToken: string })
          .refreshToken,
      })
      .expect(201);
  });

  it('12. a STAFF member cannot approve a company (403), but ADMIN could', async () => {
    const { body } = await loginMember().expect(201);

    await request(http)
      .patch(`/companies/${companyId}/approve`)
      .set('Authorization', `Bearer ${body.accessToken}`)
      .expect(403);
  });

  describe('one sign-in, many companies', () => {
    const switchTo = (
      session: { accessToken: string; refreshToken: string },
      profileId: string,
    ) =>
      request(http)
        .post('/auth/switch')
        .set('Authorization', `Bearer ${session.accessToken}`)
        .send({ refreshToken: session.refreshToken, profileId: profileId });

    it('13. login answers the company dropdown: one company, the open one', async () => {
      const { body } = await loginMember().expect(201);

      expect(body.profile.id).toBe(memberId);
      expect(body.companies).toEqual([
        {
          profileId: memberId,
          status: 'ACTIVE',
          name: member.name,
          profileImageUrl: null,
          role: { code: 'STAFF', name: expect.any(String) },
          company: { id: companyId, name: owner.companyName },
        },
      ]);
    });

    it('14. switching (here to the same company) rotates the session: new tokens, the old refresh token refused', async () => {
      const { body: session } = await loginMember().expect(201);

      const switched = await switchTo(session, memberId).expect(201);

      expect(switched.body).toEqual({
        accessToken: expect.any(String),
        refreshToken: expect.any(String),
        profile: expect.objectContaining({ id: memberId }),
        companies: [expect.objectContaining({ profileId: memberId })],
      });
      expect(switched.body.refreshToken).not.toBe(session.refreshToken);

      // the new access token has the profile open
      const me = await request(http)
        .get('/auth/me')
        .set('Authorization', `Bearer ${switched.body.accessToken}`)
        .expect(200);
      expect(me.body.profile.id).toBe(memberId);

      // the choice is remembered for the next sign-in
      const account = await prisma.account.findUniqueOrThrow({
        where: { id: me.body.accountId },
        select: { lastProfileId: true },
      });
      expect(account.lastProfileId).toBe(memberId);

      // the old refresh token was spent by the switch
      await request(http)
        .post('/auth/refresh')
        .send({ refreshToken: session.refreshToken })
        .expect(401);
    });

    it("15. switching to another account's profile → 404, and the session is untouched", async () => {
      const ownerProfile = await prisma.profile.findFirstOrThrow({
        where: {
          account: { loginMethods: { some: { email: owner.ownerEmail } } },
        },
        select: { id: true },
      });
      const { body: session } = await loginMember().expect(201);

      const refused = await switchTo(session, ownerProfile.id).expect(404);
      expect(refused.body.message).toBe('Company profile not found');

      // nothing was revoked: the same refresh token still works
      await request(http)
        .post('/auth/refresh')
        .send({ refreshToken: session.refreshToken })
        .expect(201);
    });

    it('16. switch needs a sign-in (401 without a token)', async () => {
      await request(http)
        .post('/auth/switch')
        .send({ refreshToken: 'whatever', profileId: memberId })
        .expect(401);
    });
  });

  describe('signup creates only the sign-in', () => {
    const newcomer = { email: 'newcomer@e2e.test', password: 'password123' };
    let newcomerPhone: string;
    let spareTokenForSamePhone: string;
    let newcomerAccess: string;

    beforeAll(async () => {
      // two SIGNUP tokens for one phone, both taken before it is registered
      // (afterwards the phone check itself refuses a taken phone)
      newcomerPhone = nextPhone();
      spareTokenForSamePhone = await verifiedPhoneToken(app, newcomerPhone);
    });

    it('17. a password signup answers a session with no company open', async () => {
      const token = await verifiedPhoneToken(app, newcomerPhone);

      const res = await request(http)
        .post('/auth/signup')
        .send({
          phone: newcomerPhone,
          phoneVerificationToken: token,
          // any case: stored as 'password'
          credentials: {
            type: 'Password',
            ...newcomer,
            emailVerificationToken: await emailProof(
              app,
              newcomer.email,
              'SIGNUP',
            ),
          },
        })
        .expect(201);

      expect(res.body).toEqual({
        accessToken: expect.any(String),
        refreshToken: expect.any(String),
        profile: null,
        companies: [],
      });
      newcomerAccess = res.body.accessToken;
    });

    it('18. /auth/me shows the account with no profile', async () => {
      const me = await request(http)
        .get('/auth/me')
        .set('Authorization', `Bearer ${newcomerAccess}`)
        .expect(200);

      expect(me.body).toEqual({
        accountId: expect.any(String),
        phone: newcomerPhone,
        profile: null,
      });
      // nothing company-shaped was created for it
      const profiles = await prisma.profile.count({
        where: { accountId: me.body.accountId },
      });
      expect(profiles).toBe(0);
    });

    it('19. a company route answers 403 Choose a company first (Review Focus 2)', async () => {
      const res = await request(http)
        .get('/profiles')
        .set('Authorization', `Bearer ${newcomerAccess}`)
        .expect(403);

      expect(res.body.message).toBe('Choose a company first');
    });

    it('20. an account route still works: the phone can register for pushes', async () => {
      await request(http)
        .post('/devices')
        .set('Authorization', `Bearer ${newcomerAccess}`)
        .send({ token: 'signup-e2e-device', platform: 'WEB' })
        .expect(204);
    });

    it('21. logging in with that password → profile null, companies []', async () => {
      const res = await request(http)
        .post('/auth/login')
        .send(newcomer)
        .expect(201);

      expect(res.body.profile).toBeNull();
      expect(res.body.companies).toEqual([]);
    });

    it('22. the same phone signing up again → 409 Phone already registered', async () => {
      const res = await request(http)
        .post('/auth/signup')
        .send({
          phone: newcomerPhone,
          phoneVerificationToken: spareTokenForSamePhone,
          credentials: {
            type: 'password',
            email: 'someone-else@e2e.test',
            password: 'password123',
            // never spent: the taken phone is refused before any proof is
            emailVerificationToken: 'never-spent',
          },
        })
        .expect(409);

      expect(res.body.message).toBe('Phone already registered');
    });

    it('23. social credentials with a contact email are refused (400)', async () => {
      const { phone, token } = await verifiedPhone(app, nextPhone);

      const res = await request(http)
        .post('/auth/signup')
        .send({
          phone: phone,
          phoneVerificationToken: token,
          credentials: {
            type: 'social',
            signupToken: 'whatever',
            contactEmail: 'me@e2e.test',
          },
        })
        .expect(400);

      expect(res.body.message).toContain(
        'credentials.property contactEmail should not exist',
      );
    });
  });

  describe('a password signup proves its email; email codes carry a purpose', () => {
    const proven = 'proven@e2e.test';
    // read when a test runs: `http` is only set in the suite's beforeAll
    const server = () => http as Parameters<typeof request>[0];
    type MessageBody = { message: string; retryAfterSeconds?: number };

    /** POST /auth/signup with a password for `proven`, and this email token (if any). */
    const signUpProven = async (emailVerificationToken: string | undefined) => {
      const { phone, token } = await verifiedPhone(app, nextPhone);
      return request(server())
        .post('/auth/signup')
        .send({
          phone: phone,
          phoneVerificationToken: token,
          credentials: {
            type: 'password',
            email: proven,
            password: 'password123',
            emailVerificationToken: emailVerificationToken,
          },
        });
    };

    it('24. no email proof → 400', async () => {
      const res = await signUpProven(undefined);

      expect(res.status).toBe(400);
      expect((res.body as MessageBody).message).toContain(
        'credentials.emailVerificationToken should not be empty',
      );
    });

    it('25. a CONTACT_EMAIL proof of the same address → 400: a code works only for its purpose', async () => {
      const contactProof = await emailProof(app, proven, 'CONTACT_EMAIL');

      const res = await signUpProven(contactProof);

      expect(res.status).toBe(400);
      expect((res.body as MessageBody).message).toBe(
        'Invalid or expired email verification',
      );
    });

    it('26. a SIGNUP proof → 201, and the login email is stored as proven', async () => {
      const signupProof = await emailProof(app, proven, 'SIGNUP');

      const res = await signUpProven(signupProof);

      expect(res.status).toBe(201);

      const login = await prisma.accountLoginMethod.findFirstOrThrow({
        where: { method: 'local', email: proven },
      });
      expect(login.emailVerified).toBe(true);
    });

    it('27. a SIGNUP code for an address that is already a login → 409, nothing sent', async () => {
      const res = await request(server())
        .post('/auth/email/start')
        .send({ email: proven, purpose: 'SIGNUP' })
        .expect(409);

      expect((res.body as MessageBody).message).toBe(
        'Email already registered',
      );
    });

    it('28. two purposes for one address at once: no wait; the same purpose again waits (429)', async () => {
      const address = 'two-codes@e2e.test';
      const startCode = (purpose: string) =>
        request(server())
          .post('/auth/email/start')
          .send({ email: address, purpose: purpose });

      await startCode('SIGNUP').expect(200);
      await startCode('CONTACT_EMAIL').expect(200);
      const again = await startCode('SIGNUP').expect(429);
      expect((again.body as MessageBody).retryAfterSeconds).toBeGreaterThan(0);
    });
  });
});
