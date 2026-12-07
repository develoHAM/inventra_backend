import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { jest } from '@jest/globals';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import {
  EmailVerificationPurpose,
  NotificationChannel,
  NotificationStatus,
} from '../src/generated/prisma/enums';
import { PrismaService } from '../src/prisma/prisma.service';
import { NotificationEvent } from '../src/notifications/notification-events';
import { emailHint } from '../src/auth/mask-email';
import { testPhones, verifiedPhoneToken } from './helpers/phone';
import { clearInbox, emailProof, inbox, waitFor } from './helpers/email';

// The emails are delivered asynchronously (queue + worker): allow polling.
jest.setTimeout(30_000);

/**
 * Recovery without the phone, end to end: find your email by typing the
 * number (a hint on screen, an alert in the inbox), then reset the password
 * with an email code → sessions revoked → "password changed" lands in Mailpit.
 */
describe('Account recovery (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  // Nest types its HTTP server as any; supertest wants its own type
  let http: Parameters<typeof request>[0];

  const ownerEmail = 'owner@ar.test';
  const oldPassword = 'password123';
  const newPassword = 'brand-new-password';

  // accounts.phone is unique across the shared DB: suite 13's own block
  const nextPhone = testPhones(13);
  const ownerPhone = nextPhone(); // digits, e.g. '01013000001'
  const ownerPhoneDashed = `${ownerPhone.slice(0, 3)}-${ownerPhone.slice(3, 7)}-${ownerPhone.slice(7)}`;

  let oldRefreshToken: string;

  type MessageBody = { message: string };

  const login = (email: string, password: string) =>
    request(http)
      .post('/auth/login')
      .send({ email: email, password: password });
  const findEmail = (phone: string) =>
    request(http).post('/auth/find-email').send({ phone: phone });
  const resetPassword = (body: Record<string, unknown>) =>
    request(http)
      .post('/auth/reset-password')
      .send({ email: ownerEmail, newPassword: newPassword, ...body });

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

    // an earlier run must not make the Mailpit checks pass
    await clearInbox(ownerEmail);

    // the account to recover: a sign-in with a verified phone and a proven
    // password email (recovery is about the sign-in, so no company is needed)
    await request(http)
      .post('/auth/signup')
      .send({
        phone: ownerPhone,
        phoneVerificationToken: await verifiedPhoneToken(app, ownerPhone),
        credentials: {
          type: 'password',
          email: ownerEmail,
          password: oldPassword,
          emailVerificationToken: await emailProof(app, ownerEmail, 'SIGNUP'),
        },
      })
      .expect(201);

    // a logged-in session that the reset must end
    oldRefreshToken = (
      (await login(ownerEmail, oldPassword).expect(201)).body as {
        refreshToken: string;
      }
    ).refreshToken;
  });

  afterAll(async () => {
    await app.close();
  });

  describe('find your email: no proof, a hint on screen, an alert in the inbox', () => {
    it('the number on the account, typed with dashes (Review Focus 5) → the hint', async () => {
      const response = await findEmail(ownerPhoneDashed).expect(200);

      expect(response.body).toEqual({ emailHint: 'ow*****@a****.test' });
    });

    it('…and the owner is alerted at that address', async () => {
      const alert = await waitFor(async () => {
        const messages = await inbox(ownerEmail);
        return (
          messages.find(
            (message) =>
              message.Subject === '[Inventra] 로그인 이메일 조회 안내',
          ) ?? null
        );
      });

      expect(alert.Subject).toBe('[Inventra] 로그인 이메일 조회 안내');
    });

    it('a number nobody has → 404', async () => {
      const response = await findEmail(nextPhone()).expect(404);

      expect((response.body as MessageBody).message).toBe(
        'No account uses this phone',
      );
    });

    it('the 6th lookup of one number in a day → 429, whether or not anyone has it', async () => {
      const strangerPhone = nextPhone();
      for (let lookup = 1; lookup <= 5; lookup += 1) {
        await findEmail(strangerPhone).expect(404);
      }

      const sixth = await findEmail(strangerPhone).expect(429);
      expect((sixth.body as MessageBody).message).toBe(
        'Too many lookups for this phone today',
      );
    });

    it('find-id is gone', async () => {
      await request(http)
        .post('/auth/find-id')
        .send({ phone: ownerPhone })
        .expect(404);
    });
  });

  describe('the platform admin (its phone comes from SEED_ADMIN_PHONE)', () => {
    // .env.test's SEED_ADMIN_PHONE: the pretest seeds the admin with it. It
    // must stay outside every suite's testPhones block (010 + suite + counter).
    const adminPhone = process.env.SEED_ADMIN_PHONE!;
    const adminEmail = process.env.SEED_ADMIN_EMAIL!.trim().toLowerCase();

    it('finds its email hint by its phone, like every other account', async () => {
      const response = await findEmail(adminPhone).expect(200);

      expect(response.body).toEqual({ emailHint: emailHint(adminEmail) });
    });

    it("its number can't start a signup: one live account per phone", async () => {
      const response = await request(http)
        .post('/auth/phone/start')
        .send({ phone: adminPhone, purpose: 'SIGNUP' })
        .expect(409);

      expect((response.body as MessageBody).message).toBe(
        'Phone already registered',
      );
    });
  });

  describe('password reset: an email code, no phone', () => {
    let resetToken: string;

    it('a reset code for an address that is no login → the same 200, nothing sent, and the same wait', async () => {
      const stranger = 'nobody@ar.test';
      const startReset = () =>
        request(http)
          .post('/auth/email/start')
          .send({ email: stranger, purpose: 'RESET_PASSWORD' });

      await startReset().expect(200);
      // start awaited the queueing, so a sent code would have its row by now
      expect(
        await prisma.notification.count({
          where: { recipientAddress: stranger },
        }),
      ).toBe(0);
      expect(
        await prisma.emailVerification.count({
          where: {
            email: stranger,
            purpose: EmailVerificationPurpose.RESET_PASSWORD,
          },
        }),
      ).toBe(1);
      await startReset().expect(429); // exactly what a real login would get
    });

    it('a CONTACT_EMAIL code cannot reset the password', async () => {
      const contactToken = await emailProof(app, ownerEmail, 'CONTACT_EMAIL');

      const response = await resetPassword({
        emailVerificationToken: contactToken,
      }).expect(400);
      expect((response.body as MessageBody).message).toBe(
        'Invalid or expired email verification',
      );
      await login(ownerEmail, oldPassword).expect(201); // unchanged
    });

    it('a reset code works only for its own address', async () => {
      resetToken = await emailProof(app, ownerEmail, 'RESET_PASSWORD');

      await resetPassword({
        email: 'someone-else@ar.test',
        emailVerificationToken: resetToken,
      }).expect(400);
      await login(ownerEmail, oldPassword).expect(201); // unchanged
    });

    it('a too-short new password is rejected by validation (400)', async () => {
      await resetPassword({
        emailVerificationToken: resetToken,
        newPassword: 'short',
      }).expect(400);
      await login(ownerEmail, oldPassword).expect(201); // unchanged
    });

    // the access token of a device signed in before the reset
    let accessBeforeReset: string;

    it('(a device that gets pushes, registered before the reset)', async () => {
      const session = (await login(ownerEmail, oldPassword).expect(201))
        .body as { accessToken: string };
      accessBeforeReset = session.accessToken;

      await request(http)
        .post('/devices')
        .set('Authorization', `Bearer ${session.accessToken}`)
        .send({ token: 'ar-owner-phone', platform: 'ANDROID' })
        .expect(204);
    });

    it('the email and its RESET_PASSWORD code reset the password (204, no body)', async () => {
      const response = await resetPassword({
        emailVerificationToken: resetToken,
      }).expect(204);

      expect(response.body).toEqual({});
    });

    it('the code is single-use', async () => {
      await resetPassword({ emailVerificationToken: resetToken }).expect(400);
    });

    // the session the owner opens with the new password
    let newRefreshToken: string;

    it('the old password stops working; the new one works', async () => {
      await login(ownerEmail, oldPassword).expect(401);
      newRefreshToken = (
        (await login(ownerEmail, newPassword).expect(201)).body as {
          refreshToken: string;
        }
      ).refreshToken;
    });

    it('every earlier session is logged out: an old device gets a plain 401, and the new session survives it', async () => {
      const stale = await request(http)
        .post('/auth/refresh')
        .send({ refreshToken: oldRefreshToken })
        .expect(401);
      // SIGNED_OUT, not ROTATED: not mistaken for a copied token
      expect((stale.body as MessageBody).message).toBe('Invalid refresh token');
      await request(http)
        .post('/auth/refresh')
        .send({ refreshToken: newRefreshToken })
        .expect(201);
    });

    it('the 7-day cooldown starts (an inbox alone must not be able to delete the account, leave as the last owner, or unlink a login at once)', async () => {
      const account = await prisma.account.findFirstOrThrow({
        where: { phone: ownerPhone, deletedAt: null },
        select: { cooldownUntil: true },
      });

      const daysAhead =
        (account.cooldownUntil!.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
      expect(daysAhead).toBeGreaterThan(6.9);
      expect(daysAhead).toBeLessThanOrEqual(7);
    });

    it('the reset signed every device out of pushes: the row is gone, and it got the alert one last time', async () => {
      expect(
        await prisma.deviceToken.count({ where: { token: 'ar-owner-phone' } }),
      ).toBe(0);
      await waitFor(() =>
        prisma.notification.findFirst({
          where: {
            eventType: NotificationEvent.ACCOUNT_PASSWORD_RESET,
            channel: NotificationChannel.PUSH,
            recipientAddress: 'ar-owner-phone',
            status: NotificationStatus.SENT,
          },
        }),
      );
    });

    it("an access token from before the reset is refused (401), so that phone can't sign back up for pushes", async () => {
      await request(http)
        .post('/devices')
        .set('Authorization', `Bearer ${accessBeforeReset}`)
        .send({ token: 'ar-owner-phone', platform: 'ANDROID' })
        .expect(401);
      expect(
        await prisma.deviceToken.count({ where: { token: 'ar-owner-phone' } }),
      ).toBe(0);
    });

    it('the owner is emailed "password changed" through the queue', async () => {
      const notification = await waitFor(() =>
        prisma.notification.findFirst({
          where: {
            eventType: NotificationEvent.ACCOUNT_PASSWORD_RESET,
            recipientAddress: ownerEmail,
            status: NotificationStatus.SENT,
          },
        }),
      );
      expect(notification.subject).toBe('[Inventra] 비밀번호가 변경되었습니다');

      // the inbox also holds the codes and the lookup alert: look for this one
      const changed = await waitFor(async () => {
        const messages = await inbox(ownerEmail);
        return (
          messages.find(
            (message) =>
              message.Subject === '[Inventra] 비밀번호가 변경되었습니다',
          ) ?? null
        );
      });
      expect(changed.Subject).toBe('[Inventra] 비밀번호가 변경되었습니다');
    });

    it('exactly one "password changed" email, not one per attempt', async () => {
      const sent = await prisma.notification.count({
        where: {
          eventType: NotificationEvent.ACCOUNT_PASSWORD_RESET,
          recipientAddress: ownerEmail,
        },
      });
      expect(sent).toBe(1); // the refused attempts sent nothing
    });
  });
});
