import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { jest } from '@jest/globals';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import {
  NotificationChannel,
  NotificationStatus,
} from '../src/generated/prisma/enums';
import { PrismaService } from '../src/prisma/prisma.service';
import { NotificationEvent } from '../src/notifications/notification-events';
import { FakeSocialVerifier } from '../src/social-auth/verifiers/fake.verifier';
import { testPhones, verifiedPhoneToken } from './helpers/phone';
import { clearInbox, emailProof, waitFor } from './helpers/email';
import { signUp, suiteAccounts, type Session } from './helpers/accounts';

// The alert email goes out through the queue: allow polling.
jest.setTimeout(30_000);

/**
 * Changing your number end to end: prove it's you + a CHANGE_PHONE proof of
 * the new number → PUT /me/phone → a new session here, every other session
 * ended, the alert email. phone_claims keeps one live account per number,
 * even when a change and a sign-up race for it.
 */
describe('Changing your phone number (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  // Nest types its HTTP server as any; supertest wants its own type
  let http: Parameters<typeof request>[0];

  // accounts.phone is unique among live accounts: suite 19's own block
  const nextPhone = testPhones(19);
  const password = 'password123';
  const passwordProof = { type: 'password', password: password };

  type MessageBody = { message: string | string[] };
  type SessionBody = Session & { profile: { id: string } | null };
  type MeBody = {
    accountId: string;
    phone: string;
    profile: { id: string; roleCode: string | null } | null;
  };

  const messageOf = (response: { body: unknown }) =>
    (response.body as MessageBody).message;
  const changePhone = (accessToken: string, body: Record<string, unknown>) =>
    request(http)
      .put('/me/phone')
      .set('Authorization', `Bearer ${accessToken}`)
      .send(body);
  const me = async (accessToken: string): Promise<MeBody> =>
    (
      await request(http)
        .get('/auth/me')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200)
    ).body as MeBody;
  const claimOf = (phone: string) =>
    prisma.phoneClaim.findUnique({
      where: { phone: phone },
      select: { accountId: true },
    });
  const accountIdOf = async (phone: string): Promise<string> =>
    (
      await prisma.account.findFirstOrThrow({
        where: { phone: phone, deletedAt: null },
        select: { id: true },
      })
    ).id;
  /** A fresh sign-up with a password, on a number we pick. */
  const signUpOn = (phone: string, email: string) =>
    signUp(app, () => phone, { email: email, password: password });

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
    http = app.getHttpServer() as Parameters<typeof request>[0];
  });

  afterAll(async () => {
    await app.close();
  });

  describe('a password account changes its number', () => {
    const kimEmail = 'kim@pc.test';
    const kimPhone = nextPhone();
    const kimNewPhone = nextPhone();
    let kim: Session;
    let kimAccountId: string;
    let kimNewAccess: string; // the session the change hands this device
    const kimDevices = ['pc-kim-phone', 'pc-kim-tablet'];

    beforeAll(async () => {
      // an earlier run must not make the Mailpit check pass
      await clearInbox(kimEmail);
      kim = await signUpOn(kimPhone, kimEmail);
      kimAccountId = await accountIdOf(kimPhone);
      // two devices that get pushes before the change
      for (const token of kimDevices) {
        await request(http)
          .post('/devices')
          .set('Authorization', `Bearer ${kim.accessToken}`)
          .send({ token: token, platform: 'ANDROID' })
          .expect(204);
      }
    });

    it('a sign-up claims its number', async () => {
      await expect(claimOf(kimPhone)).resolves.toEqual({
        accountId: kimAccountId,
      });
    });

    it('no proof → 400; no session → 401', async () => {
      await changePhone(kim.accessToken, {
        phone: kimNewPhone,
        phoneVerificationToken: 'never-spent',
      }).expect(400);
      await request(http)
        .put('/me/phone')
        .send({
          phone: kimNewPhone,
          phoneVerificationToken: 'never-spent',
          proof: passwordProof,
        })
        .expect(401);
    });

    it('a wrong password → 400, the number unchanged', async () => {
      const response = await changePhone(kim.accessToken, {
        phone: kimNewPhone,
        phoneVerificationToken: 'never-spent', // never reached: the proof comes first
        proof: { type: 'password', password: 'not-kims-password' },
      }).expect(400);

      expect(messageOf(response)).toBe('Password is incorrect');
      expect((await me(kim.accessToken)).phone).toBe(kimPhone);
    });

    it('a CHANGE_PHONE proof of another number → 400', async () => {
      const otherNumberToken = await verifiedPhoneToken(
        app,
        nextPhone(),
        'CHANGE_PHONE',
      );

      await changePhone(kim.accessToken, {
        phone: kimNewPhone,
        phoneVerificationToken: otherNumberToken,
        proof: passwordProof,
      }).expect(400);
      expect((await me(kim.accessToken)).phone).toBe(kimPhone);
    });

    it('with its password and a proof of the new number (typed with dashes) → 200 and a new session that works', async () => {
      const token = await verifiedPhoneToken(app, kimNewPhone, 'CHANGE_PHONE');
      const dashed = `${kimNewPhone.slice(0, 3)}-${kimNewPhone.slice(3, 7)}-${kimNewPhone.slice(7)}`;

      const response = await changePhone(kim.accessToken, {
        phone: dashed,
        phoneVerificationToken: token,
        proof: passwordProof,
      }).expect(200);
      const session = response.body as SessionBody;
      kimNewAccess = session.accessToken;

      expect(session.accessToken).toEqual(expect.any(String));
      expect(session.refreshToken).toEqual(expect.any(String));
      expect((await me(session.accessToken)).phone).toBe(kimNewPhone);
      // every earlier session ended (SIGNED_OUT): an old device presenting
      // its token gets a plain 401, not the reuse alarm…
      const stale = await request(http)
        .post('/auth/refresh')
        .send({ refreshToken: kim.refreshToken })
        .expect(401);
      expect(messageOf(stale)).toBe('Invalid refresh token');
      // …so the new session this device just got still works
      await request(http)
        .post('/auth/refresh')
        .send({ refreshToken: session.refreshToken })
        .expect(201);
    });

    it("an access token from BEFORE the change is refused everywhere (401), so a signed-out phone can't sign back up for pushes; the new one works", async () => {
      await request(http)
        .get('/auth/me')
        .set('Authorization', `Bearer ${kim.accessToken}`)
        .expect(401);
      await request(http)
        .post('/devices')
        .set('Authorization', `Bearer ${kim.accessToken}`)
        .send({ token: 'pc-thief-phone', platform: 'ANDROID' })
        .expect(401);
      await request(http)
        .get('/auth/me')
        .set('Authorization', `Bearer ${kimNewAccess}`)
        .expect(200);
    });

    it('the claims follow: the new number is claimed, the old one released (free for someone else)', async () => {
      await expect(claimOf(kimNewPhone)).resolves.toEqual({
        accountId: kimAccountId,
      });
      await expect(claimOf(kimPhone)).resolves.toBeNull();
      await request(http)
        .post('/auth/phone/start')
        .send({ phone: kimPhone, purpose: 'SIGNUP' })
        .expect(200);
    });

    it('every device was signed out of pushes: its rows are gone, and each got the alert one last time', async () => {
      expect(
        await prisma.deviceToken.count({ where: { accountId: kimAccountId } }),
      ).toBe(0);
      for (const token of kimDevices) {
        await waitFor(() =>
          prisma.notification.findFirst({
            where: {
              eventType: NotificationEvent.ACCOUNT_PHONE_CHANGED,
              channel: NotificationChannel.PUSH,
              recipientAddress: token,
              status: NotificationStatus.SENT,
            },
          }),
        );
      }
    });

    it('this device registers its push token again with its new session (the app does it after the change)', async () => {
      await request(http)
        .post('/devices')
        .set('Authorization', `Bearer ${kimNewAccess}`)
        .send({ token: kimDevices[0], platform: 'ANDROID' })
        .expect(204);

      expect(
        await prisma.deviceToken.count({
          where: { accountId: kimAccountId, token: kimDevices[0] },
        }),
      ).toBe(1);
    });

    it('Kim is emailed "phone number changed" through the queue', async () => {
      const notification = await waitFor(() =>
        prisma.notification.findFirst({
          where: {
            eventType: NotificationEvent.ACCOUNT_PHONE_CHANGED,
            recipientAddress: kimEmail,
            status: NotificationStatus.SENT,
          },
        }),
      );

      expect(notification.subject).toBe('[Inventra] 전화번호가 변경되었습니다');
    });

    it('find-email finds Kim by the new number, not the old one', async () => {
      const found = await request(http)
        .post('/auth/find-email')
        .send({ phone: kimNewPhone })
        .expect(200);
      expect(found.body).toEqual({ emailHint: 'ki*****@p****.test' });

      await request(http)
        .post('/auth/find-email')
        .send({ phone: kimPhone })
        .expect(404);
    });
  });

  describe('a social account changes its number with a fresh sign-in', () => {
    it('proven with its own Kakao (fake verifier) → 200', async () => {
      const fake = app.get(FakeSocialVerifier);
      fake.register('kakao-pc-social', {
        provider: 'kakao',
        providerUserId: 'e2e-pc-kakao-social',
        email: null,
        emailVerified: false,
        name: null,
        refreshToken: null,
      });
      const newNonce = async (): Promise<string> =>
        (
          (await request(http).post('/auth/social/nonce').expect(200)).body as {
            nonce: string;
          }
        ).nonce;

      const ticket = await request(http)
        .post('/auth/social/login')
        .send({
          provider: 'kakao',
          credential: { token: 'kakao-pc-social' },
          nonce: await newNonce(),
        })
        .expect(200);
      const socialPhone = nextPhone();
      const signedUp = await request(http)
        .post('/auth/signup')
        .send({
          phone: socialPhone,
          phoneVerificationToken: await verifiedPhoneToken(app, socialPhone),
          credentials: {
            type: 'social',
            signupToken: (ticket.body as { signupToken: string }).signupToken,
          },
        })
        .expect(201);
      const socialNewPhone = nextPhone();

      const response = await changePhone(
        (signedUp.body as Session).accessToken,
        {
          phone: socialNewPhone,
          phoneVerificationToken: await verifiedPhoneToken(
            app,
            socialNewPhone,
            'CHANGE_PHONE',
          ),
          proof: {
            type: 'social',
            provider: 'kakao',
            credential: { token: 'kakao-pc-social' },
            nonce: await newNonce(),
          },
        },
      ).expect(200);

      expect((await me((response.body as Session).accessToken)).phone).toBe(
        socialNewPhone,
      );
    });
  });

  describe('a number another account holds', () => {
    it('→ 409 at phone/start, and at the change with a proof from before that account took it', async () => {
      const changer = await signUpOn(nextPhone(), 'changer@pc.test');
      const heldPhone = nextPhone();
      const earlyToken = await verifiedPhoneToken(
        app,
        heldPhone,
        'CHANGE_PHONE',
      ); // the number was still free
      await signUpOn(heldPhone, 'holder@pc.test'); // now it isn't

      const started = await request(http)
        .post('/auth/phone/start')
        .send({ phone: heldPhone, purpose: 'CHANGE_PHONE' })
        .expect(409);
      expect(messageOf(started)).toBe('Phone already registered');

      const changed = await changePhone(changer.accessToken, {
        phone: heldPhone,
        phoneVerificationToken: earlyToken,
        proof: passwordProof,
      }).expect(409);
      expect(messageOf(changed)).toBe('Phone already registered');
      await expect(claimOf(heldPhone)).resolves.toEqual({
        accountId: await accountIdOf(heldPhone),
      });
    });
  });

  describe('a change and a sign-up of one number at the same moment', () => {
    it('exactly one wins, the other gets 409 (never a 500), and the number has one claim', async () => {
      const racer = await signUpOn(nextPhone(), 'racer@pc.test');
      const racePhone = nextPhone();
      const changeToken = await verifiedPhoneToken(
        app,
        racePhone,
        'CHANGE_PHONE',
      );
      const signupToken = await verifiedPhoneToken(app, racePhone, 'SIGNUP');
      const strangerEmail = 'stranger@pc.test';
      const strangerEmailToken = await emailProof(app, strangerEmail, 'SIGNUP');

      const [changed, signedUp] = await Promise.all([
        changePhone(racer.accessToken, {
          phone: racePhone,
          phoneVerificationToken: changeToken,
          proof: passwordProof,
        }),
        request(http)
          .post('/auth/signup')
          .send({
            phone: racePhone,
            phoneVerificationToken: signupToken,
            credentials: {
              type: 'password',
              email: strangerEmail,
              password: password,
              emailVerificationToken: strangerEmailToken,
            },
          }),
      ]);

      expect([
        [200, 409],
        [409, 201],
      ]).toContainEqual([changed.status, signedUp.status]);
      expect(
        await prisma.account.count({
          where: { phone: racePhone, deletedAt: null },
        }),
      ).toBe(1);
      expect(
        await prisma.phoneClaim.count({ where: { phone: racePhone } }),
      ).toBe(1);
    });
  });

  describe('the cooldown after a change: an owner with a company and a member', () => {
    it('unlinking a login and leaving as the last owner → 403 with the date; removing the member still works; once the window has passed, unlinking works', async () => {
      const accounts = suiteAccounts(app, {
        nextPhone: nextPhone,
        emailDomain: 'pc.test',
        taxIdOf: (n) => `019-19-0000${n}`, // suite 19's own
        companyNameOf: (n) => `Cooldown Co ${n}`,
      });
      const adminLogin = await request(http)
        .post('/auth/login')
        .send({
          email: process.env.SEED_ADMIN_EMAIL,
          password: process.env.SEED_ADMIN_PASSWORD,
        })
        .expect(201);
      const owner = await accounts.registerOwner(
        (adminLogin.body as Session).accessToken,
        1,
      );
      const staff = await accounts.registerJoinedMember(
        owner.access,
        owner.joinCode,
        'STAFF',
        'cooldown-staff',
      );
      // a second login, so unlinking one is otherwise allowed
      app.get(FakeSocialVerifier).register('kakao-pc-cooldown', {
        provider: 'kakao',
        providerUserId: 'e2e-pc-kakao-cooldown',
        email: null,
        emailVerified: false,
        name: null,
        refreshToken: null,
      });
      const linked = await request(http)
        .post('/accounts/me/login-methods')
        .set('Authorization', `Bearer ${owner.access}`)
        .send({
          provider: 'kakao',
          credential: { token: 'kakao-pc-cooldown' },
          proof: passwordProof,
        })
        .expect(201);
      const kakaoLoginId = (linked.body as { id: string }).id;

      const ownerNewPhone = nextPhone();
      const changed = await changePhone(owner.access, {
        phone: ownerNewPhone,
        phoneVerificationToken: await verifiedPhoneToken(
          app,
          ownerNewPhone,
          'CHANGE_PHONE',
        ),
        proof: passwordProof,
      }).expect(200);
      const ownerAccess = (changed.body as Session).accessToken; // the company still open
      const ownerAccountId = await accountIdOf(ownerNewPhone);
      const unlinkKakao = () =>
        request(http)
          .delete(`/accounts/me/login-methods/${kakaoLoginId}`)
          .set('Authorization', `Bearer ${ownerAccess}`)
          .send({ proof: passwordProof });

      // unlinking: refused, about 7 days ahead
      const unlinkRefused = await unlinkKakao().expect(403);
      const cooldownUntil = (unlinkRefused.body as { cooldownUntil: string })
        .cooldownUntil;
      const daysAhead =
        (new Date(cooldownUntil).getTime() - Date.now()) /
        (24 * 60 * 60 * 1000);
      expect(daysAhead).toBeGreaterThan(6.9);
      expect(daysAhead).toBeLessThanOrEqual(7);
      expect(messageOf(unlinkRefused)).toBe(
        `Unlinking a login is locked until ${cooldownUntil}: the account's password or phone number changed recently`,
      );

      // leaving as the last owner: refused with the same date
      const leaveRefused = await request(http)
        .post('/profiles/me/leave')
        .set('Authorization', `Bearer ${ownerAccess}`)
        .send({})
        .expect(403);
      expect(leaveRefused.body).toEqual({
        statusCode: 403,
        message: `Leaving as the last owner is locked until ${cooldownUntil}: the account's password or phone number changed recently`,
        cooldownUntil: cooldownUntil,
      });
      await expect(
        prisma.profile.findUniqueOrThrow({
          where: { id: owner.profileId },
          select: { status: true, role: { select: { code: true } } },
        }),
      ).resolves.toEqual({ status: 'ACTIVE', role: { code: 'OWNER' } });

      // running the business still works: removing a member
      await request(http)
        .post(`/profiles/${staff.profileId}/remove`)
        .set('Authorization', `Bearer ${ownerAccess}`)
        .expect(204);

      // a week later (simulated: the window moved into the past)
      await prisma.account.update({
        where: { id: ownerAccountId },
        data: { cooldownUntil: new Date(Date.now() - 60 * 1000) },
      });
      await unlinkKakao().expect(204);
      expect(
        await prisma.accountLoginMethod.count({
          where: { accountId: ownerAccountId },
        }),
      ).toBe(1);
    });
  });

  describe('deleting the account after a change', () => {
    it('is locked for 7 days (403 with the date, the proof not spent); afterwards it takes a proof of the NEW number, then releases its claim', async () => {
      const parkPhone = nextPhone();
      const parkNewPhone = nextPhone();
      const park = await signUpOn(parkPhone, 'park@pc.test');
      const changed = await changePhone(park.accessToken, {
        phone: parkNewPhone,
        phoneVerificationToken: await verifiedPhoneToken(
          app,
          parkNewPhone,
          'CHANGE_PHONE',
        ),
        proof: passwordProof,
      }).expect(200);
      const parkAccess = (changed.body as Session).accessToken;
      const parkAccountId = await accountIdOf(parkNewPhone);
      const deleteMe = (phoneVerificationToken: string) =>
        request(http)
          .delete('/me')
          .set('Authorization', `Bearer ${parkAccess}`)
          .send({ phoneVerificationToken: phoneVerificationToken });
      const newNumberProof = await verifiedPhoneToken(
        app,
        parkNewPhone,
        'DELETE_ACCOUNT',
      );

      // right after the change: locked, about 7 days ahead
      const locked = await deleteMe(newNumberProof).expect(403);
      const lockedUntil = (locked.body as { cooldownUntil: string })
        .cooldownUntil;
      const daysAhead =
        (new Date(lockedUntil).getTime() - Date.now()) / (24 * 60 * 60 * 1000);
      expect(daysAhead).toBeGreaterThan(6.9);
      expect(daysAhead).toBeLessThanOrEqual(7);
      expect(messageOf(locked)).toBe(
        `Account deletion is locked until ${lockedUntil}: the account's password or phone number changed recently`,
      );

      // a week later (simulated: the lock moved into the past)
      await prisma.account.update({
        where: { id: parkAccountId },
        data: { cooldownUntil: new Date(Date.now() - 60 * 1000) },
      });
      await deleteMe(
        await verifiedPhoneToken(app, parkPhone, 'DELETE_ACCOUNT'),
      ).expect(400); // the old number's proof
      await deleteMe(newNumberProof).expect(204); // the same proof as the 403: it wasn't spent

      expect(
        await prisma.phoneClaim.count({ where: { accountId: parkAccountId } }),
      ).toBe(0);
      // the number is free again: a new sign-up may start with it
      await request(http)
        .post('/auth/phone/start')
        .send({ phone: parkNewPhone, purpose: 'SIGNUP' })
        .expect(200);
    });
  });

  describe('the platform admin (its number from SEED_ADMIN_PHONE)', () => {
    // .env.test's SEED_ADMIN_PHONE, outside every suite's testPhones block
    const adminPhone = process.env.SEED_ADMIN_PHONE!;
    const adminEmail = process.env.SEED_ADMIN_EMAIL!.trim().toLowerCase();
    const adminProof = {
      type: 'password',
      password: process.env.SEED_ADMIN_PASSWORD,
    };

    afterAll(async () => {
      // Every suite shares the seeded admin: whatever happened above, put
      // its number (and its claim) back.
      const admin = await prisma.account.findFirstOrThrow({
        where: {
          loginMethods: { some: { method: 'local', email: adminEmail } },
        },
        select: { id: true, phone: true },
      });
      if (admin.phone !== adminPhone) {
        await prisma.$transaction([
          prisma.phoneClaim.deleteMany({ where: { accountId: admin.id } }),
          prisma.phoneClaim.create({
            data: { phone: adminPhone, accountId: admin.id },
          }),
          prisma.account.update({
            where: { id: admin.id },
            data: { phone: adminPhone },
          }),
        ]);
      }
    });

    it('changes its number with its password, keeps its ADMIN profile open, then changes it back (Review Focus 4)', async () => {
      const login = await request(http)
        .post('/auth/login')
        .send({
          email: process.env.SEED_ADMIN_EMAIL,
          password: process.env.SEED_ADMIN_PASSWORD,
        })
        .expect(201);
      const adminProfileId = (login.body as SessionBody).profile!.id;
      const adminNewPhone = nextPhone();

      const moved = await changePhone((login.body as Session).accessToken, {
        phone: adminNewPhone,
        phoneVerificationToken: await verifiedPhoneToken(
          app,
          adminNewPhone,
          'CHANGE_PHONE',
        ),
        proof: adminProof,
      }).expect(200);
      const movedSession = moved.body as SessionBody;
      expect(movedSession.profile?.id).toBe(adminProfileId);
      const meAfterMove = await me(movedSession.accessToken);
      expect(meAfterMove.phone).toBe(adminNewPhone);
      expect(meAfterMove.profile?.roleCode).toBe('ADMIN');

      // and back: its old number was released, so it can prove and take it again
      const back = await changePhone(movedSession.accessToken, {
        phone: adminPhone,
        phoneVerificationToken: await verifiedPhoneToken(
          app,
          adminPhone,
          'CHANGE_PHONE',
        ),
        proof: adminProof,
      }).expect(200);
      expect((await me((back.body as Session).accessToken)).phone).toBe(
        adminPhone,
      );
    });
  });
});
