import { createHash, createHmac, randomInt } from 'node:crypto';
import { EmailVerificationService } from './email-verification.service';
import type { Prisma } from '../generated/prisma/client';
import {
  EmailVerificationPurpose,
  NotificationChannel,
} from '../generated/prisma/enums';

// Replace only randomInt so tests can pick the "random" code; everything
// else in node:crypto (createHmac, timingSafeEqual, randomBytes) stays real.
jest.mock('node:crypto', () => ({
  ...jest.requireActual('node:crypto'),
  randomInt: jest.fn(),
}));
const randomIntMock = randomInt as unknown as jest.Mock;

describe('EmailVerificationService', () => {
  let service: EmailVerificationService;
  let prisma: {
    emailVerification: {
      findFirst: jest.Mock;
      count: jest.Mock;
      create: jest.Mock;
      updateMany: jest.Mock;
    };
    accountLoginMethod: { findFirst: jest.Mock };
  };
  let notifications: { dispatch: jest.Mock };

  const secret = 's'.repeat(32);
  const email = 'new@example.com';
  const { SIGNUP, ADD_PASSWORD, CONTACT_EMAIL, RESET_PASSWORD } =
    EmailVerificationPurpose;
  const now = new Date('2026-10-17T10:00:00.000Z');
  const hmac = (code: string) =>
    createHmac('sha256', secret).update(code).digest('hex');
  const sha256 = (value: string) =>
    createHash('sha256').update(value).digest('hex');

  beforeEach(() => {
    jest.useFakeTimers({ now: now });
    randomIntMock.mockReturnValue(482913);
    prisma = {
      emailVerification: {
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue({ id: 'ev-1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      // null default = "no password login uses this address"
      accountLoginMethod: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    notifications = { dispatch: jest.fn().mockResolvedValue(undefined) };
    const config = { get: jest.fn().mockReturnValue(secret) };
    service = new EmailVerificationService(
      prisma as any,
      notifications as any,
      config as any,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('start', () => {
    it('emails a 6-digit code and stores ONLY its HMAC, expiring in 10 minutes', async () => {
      await expect(service.start(email, CONTACT_EMAIL)).resolves.toEqual({
        expiresInSeconds: 600,
      });

      expect(prisma.emailVerification.create).toHaveBeenCalledWith({
        data: {
          email: email,
          purpose: CONTACT_EMAIL,
          codeHash: hmac('482913'),
          expiresAt: new Date('2026-10-17T10:10:00.000Z'),
        },
      });
      // a keyed hash, not the code and not a plain sha256 of it
      const stored = prisma.emailVerification.create.mock.calls[0][0].data;
      expect(stored.codeHash).not.toBe('482913');
      expect(stored.codeHash).not.toBe(sha256('482913'));
    });

    it('sends through the queue as a REDACTED email: the code only in the body, never in the row text', async () => {
      await service.start(email, CONTACT_EMAIL);

      const sent = notifications.dispatch.mock.calls[0][0];
      expect(sent).toMatchObject({
        eventType: 'email.verificationCode',
        channel: NotificationChannel.EMAIL,
        recipientAddress: email,
        subject: '[Inventra] 이메일 인증번호',
      });
      expect(sent.body).toContain('482913');
      expect(sent.redactedBody).toContain('******');
      expect(sent.redactedBody).not.toContain('482913');
    });

    it('left-pads small codes to 6 digits', async () => {
      randomIntMock.mockReturnValue(42);

      await service.start(email, CONTACT_EMAIL);

      expect(randomIntMock).toHaveBeenCalledWith(0, 1_000_000);
      expect(notifications.dispatch.mock.calls[0][0].body).toContain('000042');
    });

    it('refuses a resend within 60 s (429) and sends nothing', async () => {
      prisma.emailVerification.findFirst.mockResolvedValue({
        createdAt: new Date('2026-10-17T09:59:01.000Z'), // 59 s ago
      });

      await expect(service.start(email, CONTACT_EMAIL)).rejects.toMatchObject({
        name: 'RateLimitedError',
        message: 'Please wait before requesting another code',
        retryAfterSeconds: 1,
      });
      expect(notifications.dispatch).not.toHaveBeenCalled();
      expect(prisma.emailVerification.create).not.toHaveBeenCalled();
    });

    it('tells the app how long to wait (for a countdown), rounded up', async () => {
      prisma.emailVerification.findFirst.mockResolvedValue({
        createdAt: new Date('2026-10-17T09:59:20.500Z'), // 39.5 s ago → 20.5 s left
      });

      await expect(service.start(email, CONTACT_EMAIL)).rejects.toMatchObject({
        name: 'RateLimitedError',
        message: 'Please wait before requesting another code',
        retryAfterSeconds: 21,
      });
    });

    it('allows a resend after 60 s', async () => {
      prisma.emailVerification.findFirst.mockResolvedValue({
        createdAt: new Date('2026-10-17T09:58:59.000Z'), // 61 s ago
      });

      await expect(service.start(email, CONTACT_EMAIL)).resolves.toBeDefined();
    });

    it('refuses the 11th code for an address in 24 h (429)', async () => {
      prisma.emailVerification.count.mockResolvedValue(10);

      await expect(service.start(email, CONTACT_EMAIL)).rejects.toMatchObject({
        name: 'RateLimitedError',
        message: 'Too many codes requested for this address today',
      });
      expect(prisma.emailVerification.count).toHaveBeenCalledWith({
        where: {
          email: email,
          createdAt: { gte: new Date('2026-10-16T10:00:00.000Z') },
        },
      });
      expect(notifications.dispatch).not.toHaveBeenCalled();
    });

    it('if queueing fails: 503 and NO row (so the cooldown does not lock the user out)', async () => {
      notifications.dispatch.mockRejectedValue(new Error('redis down'));

      await expect(service.start(email, CONTACT_EMAIL)).rejects.toMatchObject({
        name: 'UnavailableError',
        message: 'Could not send the verification email; try again',
      });
      expect(prisma.emailVerification.create).not.toHaveBeenCalled();
    });
  });

  describe('start: one purpose per code', () => {
    it('the 60 s wait is per address AND purpose: the latest code of that purpose', async () => {
      await service.start(email, CONTACT_EMAIL);

      expect(prisma.emailVerification.findFirst).toHaveBeenCalledWith({
        where: { email: email, purpose: CONTACT_EMAIL },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
    });

    it('a CONTACT_EMAIL code right after a SIGNUP code goes out; a second SIGNUP code waits (429)', async () => {
      // a SIGNUP code was sent 5 s ago; no CONTACT_EMAIL code yet
      prisma.emailVerification.findFirst.mockImplementation(
        (query: { where: { purpose: EmailVerificationPurpose } }) =>
          Promise.resolve(
            query.where.purpose === SIGNUP
              ? { createdAt: new Date('2026-10-17T09:59:55.000Z') }
              : null,
          ),
      );

      await expect(service.start(email, CONTACT_EMAIL)).resolves.toEqual({
        expiresInSeconds: 600,
      });
      await expect(service.start(email, SIGNUP)).rejects.toMatchObject({
        name: 'RateLimitedError',
        message: 'Please wait before requesting another code',
      });
      expect(notifications.dispatch).toHaveBeenCalledTimes(1);
    });

    it('the daily cap counts every purpose for the address (it protects the inbox)', async () => {
      await service.start(email, SIGNUP);

      expect(prisma.emailVerification.count).toHaveBeenCalledWith({
        where: {
          email: email,
          createdAt: { gte: new Date('2026-10-16T10:00:00.000Z') },
        },
      });
    });

    it.each([SIGNUP, ADD_PASSWORD])(
      '%s for an address a password login already has → 409, nothing sent or stored',
      async (purpose) => {
        prisma.accountLoginMethod.findFirst.mockResolvedValue({ id: 'lm-1' });

        await expect(service.start(email, purpose)).rejects.toMatchObject({
          name: 'ConflictError',
          message: 'Email already registered',
        });
        expect(prisma.accountLoginMethod.findFirst).toHaveBeenCalledWith({
          where: { method: 'local', email: email },
          select: { id: true },
        });
        expect(notifications.dispatch).not.toHaveBeenCalled();
        expect(prisma.emailVerification.create).not.toHaveBeenCalled();
      },
    );

    it('an address that is already a login gets 409 even inside the 60 s wait: no code could ever be used', async () => {
      prisma.accountLoginMethod.findFirst.mockResolvedValue({ id: 'lm-1' });
      prisma.emailVerification.findFirst.mockResolvedValue({
        createdAt: new Date('2026-10-17T09:59:55.000Z'), // a SIGNUP code 5 s ago
      });

      await expect(service.start(email, SIGNUP)).rejects.toMatchObject({
        name: 'ConflictError',
        message: 'Email already registered',
      });
    });

    it('CONTACT_EMAIL does not care whether the address is a login', async () => {
      prisma.accountLoginMethod.findFirst.mockResolvedValue({ id: 'lm-1' });

      await expect(service.start(email, CONTACT_EMAIL)).resolves.toBeDefined();
      expect(prisma.accountLoginMethod.findFirst).not.toHaveBeenCalled();
    });

    describe('RESET_PASSWORD', () => {
      it('a proven password login of a live account → the reset code email, stored with its purpose', async () => {
        prisma.accountLoginMethod.findFirst.mockResolvedValue({ id: 'lm-1' });

        await expect(service.start(email, RESET_PASSWORD)).resolves.toEqual({
          expiresInSeconds: 600,
        });

        expect(prisma.accountLoginMethod.findFirst).toHaveBeenCalledWith({
          where: {
            method: 'local',
            email: email,
            emailVerified: true,
            account: { deletedAt: null },
          },
          select: { id: true },
        });
        const [sent] = notifications.dispatch.mock.lastCall as [
          { body: string; redactedBody: string },
        ];
        expect(sent).toMatchObject({
          eventType: 'email.verificationCode',
          channel: NotificationChannel.EMAIL,
          recipientAddress: email,
          subject: '[Inventra] 비밀번호 재설정 인증번호',
        });
        expect(sent.body).toContain('482913');
        expect(sent.redactedBody).not.toContain('482913');
        expect(prisma.emailVerification.create).toHaveBeenCalledWith({
          data: {
            email: email,
            purpose: RESET_PASSWORD,
            codeHash: hmac('482913'),
            expiresAt: new Date('2026-10-17T10:10:00.000Z'),
          },
        });
      });

      it('any other address → the SAME answer and a stored row, but nothing is sent (Review Focus 1)', async () => {
        await expect(service.start(email, RESET_PASSWORD)).resolves.toEqual({
          expiresInSeconds: 600,
        });

        expect(notifications.dispatch).not.toHaveBeenCalled();
        // the row makes the wait and the daily cap answer exactly as for a real login
        expect(prisma.emailVerification.create).toHaveBeenCalledWith({
          data: {
            email: email,
            purpose: RESET_PASSWORD,
            codeHash: hmac('482913'), // a code nobody ever receives
            expiresAt: new Date('2026-10-17T10:10:00.000Z'),
          },
        });
      });

      it('a quick second request waits (429) whether or not the address is a login', async () => {
        prisma.emailVerification.findFirst.mockResolvedValue({
          createdAt: new Date('2026-10-17T09:59:55.000Z'),
        });

        await expect(
          service.start(email, RESET_PASSWORD),
        ).rejects.toMatchObject({
          name: 'RateLimitedError',
          message: 'Please wait before requesting another code',
        });
        prisma.accountLoginMethod.findFirst.mockResolvedValue({ id: 'lm-1' });
        await expect(
          service.start(email, RESET_PASSWORD),
        ).rejects.toMatchObject({
          name: 'RateLimitedError',
          message: 'Please wait before requesting another code',
        });
      });
    });
  });

  describe('confirm', () => {
    const liveRow = { id: 'ev-1', email: email, codeHash: hmac('482913') };

    beforeEach(() => {
      prisma.emailVerification.findFirst.mockResolvedValue(liveRow);
    });

    it('looks up the newest live code for the address AND the purpose', async () => {
      await service.confirm(email, CONTACT_EMAIL, '482913');

      expect(prisma.emailVerification.findFirst).toHaveBeenCalledWith({
        where: {
          email: email,
          purpose: CONTACT_EMAIL,
          verifiedAt: null,
          expiresAt: { gt: now },
        },
        orderBy: { createdAt: 'desc' },
      });
    });

    it('right code → a 10-minute token; only its SHA-256 is stored', async () => {
      const result = await service.confirm(email, CONTACT_EMAIL, '482913');

      expect(result.expiresInSeconds).toBe(600);
      expect(result.emailVerificationToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(prisma.emailVerification.updateMany).toHaveBeenNthCalledWith(2, {
        where: { id: 'ev-1', verifiedAt: null },
        data: {
          verifiedAt: now,
          tokenHash: sha256(result.emailVerificationToken),
          tokenExpiresAt: new Date('2026-10-17T10:10:00.000Z'),
        },
      });
    });

    it('claims an attempt (conditionally) BEFORE comparing', async () => {
      await service
        .confirm(email, CONTACT_EMAIL, '000000')
        .catch(() => undefined);

      expect(prisma.emailVerification.updateMany).toHaveBeenNthCalledWith(1, {
        where: { id: 'ev-1', attempts: { lt: 5 } },
        data: { attempts: { increment: 1 } },
      });
    });

    it('wrong code → 400, no token issued', async () => {
      await expect(
        service.confirm(email, CONTACT_EMAIL, '000000'),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Invalid or expired code',
      });
      expect(prisma.emailVerification.updateMany).toHaveBeenCalledTimes(1); // the claim only
    });

    it('no attempts left → 400 "Too many attempts", even for the right code', async () => {
      prisma.emailVerification.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        service.confirm(email, CONTACT_EMAIL, '482913'),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Too many attempts; request a new code',
      });
    });

    it('no live code (unknown, expired, already used) → 400 without claiming an attempt', async () => {
      prisma.emailVerification.findFirst.mockResolvedValue(null);

      await expect(
        service.confirm(email, CONTACT_EMAIL, '482913'),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Invalid or expired code',
      });
      expect(prisma.emailVerification.updateMany).not.toHaveBeenCalled();
    });

    it('loses a race with a parallel correct confirm → 400 (no second token)', async () => {
      prisma.emailVerification.updateMany
        .mockResolvedValueOnce({ count: 1 }) // attempt claimed
        .mockResolvedValueOnce({ count: 0 }); // someone else verified first

      await expect(
        service.confirm(email, CONTACT_EMAIL, '482913'),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Invalid or expired code',
      });
    });
  });

  describe('consume', () => {
    let tx: { emailVerification: { updateMany: jest.Mock } };

    beforeEach(() => {
      tx = {
        emailVerification: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };
    });

    it('spends the token once, only for its address and purpose, unexpired, through the caller’s transaction', async () => {
      await service.consume(tx as unknown as Prisma.TransactionClient, {
        token: 'raw-token',
        email: email,
        purpose: CONTACT_EMAIL,
      });

      expect(tx.emailVerification.updateMany).toHaveBeenCalledWith({
        where: {
          tokenHash: sha256('raw-token'),
          email: email,
          purpose: CONTACT_EMAIL,
          consumedAt: null,
          tokenExpiresAt: { gt: now },
        },
        data: { consumedAt: now },
      });
      expect(prisma.emailVerification.updateMany).not.toHaveBeenCalled();
    });

    it('normalizes the address the same way as start (case, spaces)', async () => {
      await service.consume(tx as unknown as Prisma.TransactionClient, {
        token: 'raw-token',
        email: '  New@Example.COM ',
        purpose: CONTACT_EMAIL,
      });

      expect(tx.emailVerification.updateMany.mock.calls[0][0].where.email).toBe(
        'new@example.com',
      );
    });

    it('nothing matched (reused, expired, other address, another purpose, made up) → 400', async () => {
      tx.emailVerification.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.consume(tx as unknown as Prisma.TransactionClient, {
          token: 'raw-token',
          email: email,
          purpose: CONTACT_EMAIL,
        }),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'Invalid or expired email verification',
      });
    });
  });
});
