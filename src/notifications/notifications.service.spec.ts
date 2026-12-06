import { NotificationsService } from './notifications.service';
import { NotificationEvent } from './notification-events';
import { NotificationChannel, ProfileStatus } from '../generated/prisma/enums';
import {
  REDACTED_SEND_JOB_OPTIONS,
  SEND_JOB_OPTIONS,
  SEND_NOTIFICATION_JOB,
} from './notifications.constants';

describe('NotificationsService', () => {
  let service: NotificationsService;
  let prisma: {
    notification: { create: jest.Mock };
    accountLoginMethod: { findFirst: jest.Mock };
    profile: { findMany: jest.Mock; findUnique: jest.Mock };
    companyStore: { findUnique: jest.Mock };
  };
  let queue: { add: jest.Mock };
  let devices: { findTokens: jest.Mock };

  beforeEach(() => {
    prisma = {
      notification: {
        create: jest.fn().mockResolvedValue({ id: 'notification-1' }),
      },
      accountLoginMethod: { findFirst: jest.fn() },
      profile: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      companyStore: { findUnique: jest.fn() },
    };
    queue = { add: jest.fn().mockResolvedValue({ id: 'job-1' }) };
    devices = { findTokens: jest.fn().mockResolvedValue([]) };
    // constructor: (prisma, queue, devices) — the queue is injected by token in
    // the app, but a unit test can just pass the mock positionally.
    service = new NotificationsService(
      prisma as any,
      queue as any,
      devices as any,
    );
  });

  describe('dispatch', () => {
    it('writes the Notification row first, then enqueues a job carrying only its id', async () => {
      await service.dispatch({
        eventType: 'company.approved',
        channel: NotificationChannel.EMAIL,
        recipientProfileId: 'owner-1',
        recipientAddress: 'owner@example.com',
        subject: 'Approved',
        body: 'Your company was approved.',
      });

      expect(prisma.notification.create).toHaveBeenCalledWith({
        data: {
          eventType: 'company.approved',
          channel: NotificationChannel.EMAIL,
          recipientProfileId: 'owner-1',
          recipientAddress: 'owner@example.com',
          subject: 'Approved',
          body: 'Your company was approved.',
          redacted: false,
        },
      });
      // jobId = the row id, so re-enqueueing the same notification is a no-op
      expect(queue.add).toHaveBeenCalledWith(
        SEND_NOTIFICATION_JOB,
        { notificationId: 'notification-1' },
        { ...SEND_JOB_OPTIONS, jobId: 'notification-1' },
      );
      // the row must exist before the worker could possibly look for it
      expect(
        prisma.notification.create.mock.invocationCallOrder[0],
      ).toBeLessThan(queue.add.mock.invocationCallOrder[0]);
    });

    it('stores the deep-link data on the row (so a replayed job keeps it)', async () => {
      await service.dispatch({
        eventType: 'order.created',
        channel: NotificationChannel.PUSH,
        recipientAddress: 'owner-phone',
        body: 'Body',
        data: { orderId: 'order-1' },
      });

      expect(prisma.notification.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ data: { orderId: 'order-1' } }),
      });
    });

    it('stores null for the optional recipientProfileId and subject when omitted', async () => {
      await service.dispatch({
        eventType: 'reservation.created',
        channel: NotificationChannel.SMS,
        recipientAddress: '01012345678',
        body: '예약이 확정되었습니다.',
      });

      expect(prisma.notification.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          recipientProfileId: null,
          subject: null,
        }),
      });
    });

    it('uses the shared retry policy (3 attempts, exponential backoff, drop on success, priority 10)', () => {
      expect(SEND_JOB_OPTIONS).toEqual({
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: true,
        // BullMQ runs unprioritized jobs first: regular mail yields to codes
        priority: 10,
      });
    });

    describe('redacted (secret text, e.g. a verification code)', () => {
      const input = {
        eventType: 'email.verificationCode',
        channel: NotificationChannel.EMAIL,
        recipientAddress: 'new@example.com',
        subject: '[Inventra] 이메일 인증번호',
        body: '인증번호 [482913]',
        redactedBody: '인증번호 [******]',
      };

      it('stores ONLY the placeholder in the row, marked redacted', async () => {
        await service.dispatch(input);

        const row = prisma.notification.create.mock.calls[0][0].data;
        expect(row.body).toBe('인증번호 [******]');
        expect(row.redacted).toBe(true);
        expect(JSON.stringify(row)).not.toContain('482913');
      });

      it('carries the real text inside the job, with the redacted options', async () => {
        await service.dispatch(input);

        expect(queue.add).toHaveBeenCalledWith(
          SEND_NOTIFICATION_JOB,
          { notificationId: 'notification-1', body: '인증번호 [482913]' },
          { ...REDACTED_SEND_JOB_OPTIONS, jobId: 'notification-1' },
        );
      });

      it('redacted options: short fixed retries, nothing left in Redis, no priority (front of the line)', () => {
        expect(REDACTED_SEND_JOB_OPTIONS).toEqual({
          attempts: 3,
          backoff: { type: 'fixed', delay: 2000 },
          removeOnComplete: true,
          removeOnFail: true,
        });
        expect(REDACTED_SEND_JOB_OPTIONS).not.toHaveProperty('priority');
      });

      it('a normal notification carries no body in its job', async () => {
        await service.dispatch({ ...input, redactedBody: undefined });

        expect(queue.add.mock.calls[0][1]).toEqual({
          notificationId: 'notification-1',
        });
      });
    });
  });

  describe('findProfileEmail', () => {
    it("returns the user's contact email (where notifications go)", async () => {
      prisma.profile.findUnique.mockResolvedValue({
        contactEmail: 'owner@example.com',
      });

      const email = await service.findProfileEmail('owner-1');

      expect(email).toBe('owner@example.com');
      expect(prisma.profile.findUnique).toHaveBeenCalledWith({
        where: { id: 'owner-1' },
        select: { contactEmail: true },
      });
    });

    it('does not depend on a password login (a social-only user still has one)', async () => {
      prisma.profile.findUnique.mockResolvedValue({
        contactEmail: 'kakao-user@example.com',
      });

      await service.findProfileEmail('social-user');

      expect(prisma.accountLoginMethod.findFirst).not.toHaveBeenCalled();
    });

    it('returns null when the user has no contact email, or does not exist', async () => {
      prisma.profile.findUnique.mockResolvedValueOnce({ contactEmail: null });
      expect(await service.findProfileEmail('no-email')).toBeNull();

      prisma.profile.findUnique.mockResolvedValueOnce(null);
      expect(await service.findProfileEmail('ghost')).toBeNull();
    });
  });

  describe('recipient finders', () => {
    it('findPlatformAdminIds returns active, non-deleted ADMIN ids', async () => {
      prisma.profile.findMany.mockResolvedValue([
        { id: 'admin-1' },
        { id: 'admin-2' },
      ]);

      expect(await service.findPlatformAdminIds()).toEqual([
        'admin-1',
        'admin-2',
      ]);
      expect(prisma.profile.findMany).toHaveBeenCalledWith({
        where: {
          role: { code: 'ADMIN' },
          status: ProfileStatus.ACTIVE,
          deletedAt: null,
        },
        select: { id: true },
      });
    });

    it("findCompanyOwnerIds returns that company's active OWNER ids", async () => {
      prisma.profile.findMany.mockResolvedValue([{ id: 'owner-1' }]);

      expect(await service.findCompanyOwnerIds('company-1')).toEqual([
        'owner-1',
      ]);
      expect(prisma.profile.findMany).toHaveBeenCalledWith({
        where: {
          companyId: 'company-1',
          role: { code: 'OWNER' },
          status: ProfileStatus.ACTIVE,
          deletedAt: null,
        },
        select: { id: true },
      });
    });

    it('findCornerRecipientIds returns every active manager working in the branch first, then the owners', async () => {
      prisma.companyStore.findUnique.mockResolvedValue({
        companyId: 'company-1',
      });
      prisma.profile.findMany
        .mockResolvedValueOnce([{ id: 'manager-1' }, { id: 'manager-2' }]) // the branch's managers
        .mockResolvedValueOnce([{ id: 'owner-1' }]); // the owners

      expect(await service.findCornerRecipientIds('corner-1')).toEqual([
        'manager-1',
        'manager-2',
        'owner-1',
      ]);
      expect(prisma.companyStore.findUnique).toHaveBeenCalledWith({
        where: { id: 'corner-1' },
        select: { companyId: true },
      });
      expect(prisma.profile.findMany).toHaveBeenNthCalledWith(1, {
        where: {
          // works there now: a live assignment, in a live branch
          branches: {
            some: {
              companyStoreId: 'corner-1',
              deletedAt: null,
              companyStore: { deletedAt: null },
            },
          },
          role: { code: 'MANAGER' },
          status: ProfileStatus.ACTIVE,
          deletedAt: null,
        },
        select: { id: true },
      });
    });

    it('findCornerRecipientIds returns just the owners when the branch has no manager', async () => {
      prisma.companyStore.findUnique.mockResolvedValue({
        companyId: 'company-1',
      });
      prisma.profile.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'owner-1' }]);

      expect(await service.findCornerRecipientIds('corner-1')).toEqual([
        'owner-1',
      ]);
    });

    it('findCornerRecipientIds returns nobody for an unknown corner', async () => {
      prisma.companyStore.findUnique.mockResolvedValue(null);

      expect(await service.findCornerRecipientIds('ghost')).toEqual([]);
      expect(prisma.profile.findMany).not.toHaveBeenCalled();
    });
  });

  describe('notifyProfiles', () => {
    const message = { subject: 'Hello', body: 'Body' };

    beforeEach(() => {
      // Every user has an email derived from their id, except 'no-email'.
      jest
        .spyOn(service, 'findProfileEmail')
        .mockImplementation(async (profileId: string) =>
          profileId === 'no-email' ? null : `${profileId}@example.com`,
        );
      jest.spyOn(service, 'dispatch').mockResolvedValue(undefined);
      // Each profile belongs to the account "account-of-<profile id>" and
      // works for Acme, except the platform admin, who has no company.
      prisma.profile.findMany.mockImplementation(
        async (args: { where: { id: { in: string[] } } }) =>
          args.where.id.in.map((id) => ({
            id: id,
            accountId: `account-of-${id}`,
            company:
              id === 'admin-1' ? null : { id: 'company-1', name: 'Acme' },
          })),
      );
    });

    /** The PUSH rows dispatched, in order. */
    const pushCalls = () =>
      (service.dispatch as jest.Mock).mock.calls
        .map((call) => call[0])
        .filter((call) => call.channel === NotificationChannel.PUSH);

    it('dispatches one EMAIL per user with the rendered message', async () => {
      await service.notifyProfiles({
        profileIds: ['manager-1', 'owner-1'],
        eventType: 'order.created',
        message: message,
      });

      expect(service.dispatch).toHaveBeenCalledWith({
        eventType: 'order.created',
        channel: NotificationChannel.EMAIL,
        recipientProfileId: 'manager-1',
        recipientAddress: 'manager-1@example.com',
        subject: 'Hello',
        body: 'Body',
      });
      expect(service.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: NotificationChannel.EMAIL,
          recipientProfileId: 'owner-1',
        }),
      );
    });

    it("dispatches one PUSH per device of the profile's ACCOUNT, recording the profile, titled with its company", async () => {
      devices.findTokens.mockResolvedValue([
        { accountId: 'account-of-owner-1', token: 'owner-phone' },
        { accountId: 'account-of-owner-1', token: 'owner-laptop' },
      ]);

      await service.notifyProfiles({
        profileIds: ['owner-1'],
        eventType: 'order.created',
        message: message,
      });

      // one query for every recipient's account AND company (no N+1)
      expect(prisma.profile.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.profile.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['owner-1'] } },
        select: {
          id: true,
          accountId: true,
          company: { select: { id: true, name: true } },
        },
      });
      expect(devices.findTokens).toHaveBeenCalledWith(['account-of-owner-1']);
      for (const token of ['owner-phone', 'owner-laptop']) {
        expect(service.dispatch).toHaveBeenCalledWith({
          eventType: 'order.created',
          channel: NotificationChannel.PUSH,
          recipientProfileId: 'owner-1',
          recipientAddress: token,
          subject: 'Acme · Hello',
          body: 'Body',
          data: { profileId: 'owner-1', companyId: 'company-1' },
        });
      }
      // 1 email + 2 devices
      expect(service.dispatch).toHaveBeenCalledTimes(3);
    });

    it('two recipients in one company, with one and two devices → three pushes, each tagged with ITS profile and the company', async () => {
      devices.findTokens.mockResolvedValue([
        { accountId: 'account-of-manager-1', token: 'manager-phone' },
        { accountId: 'account-of-owner-1', token: 'owner-phone' },
        { accountId: 'account-of-owner-1', token: 'owner-tablet' },
      ]);

      await service.notifyProfiles({
        profileIds: ['manager-1', 'owner-1'],
        eventType: 'order.created',
        message: message,
        data: { cornerId: 'corner-1', orderId: 'order-1' },
      });

      expect(
        pushCalls().map((call) => [
          call.recipientAddress,
          call.subject,
          call.data,
        ]),
      ).toEqual([
        [
          'manager-phone',
          'Acme · Hello',
          {
            cornerId: 'corner-1',
            orderId: 'order-1',
            profileId: 'manager-1',
            companyId: 'company-1',
          },
        ],
        [
          'owner-phone',
          'Acme · Hello',
          {
            cornerId: 'corner-1',
            orderId: 'order-1',
            profileId: 'owner-1',
            companyId: 'company-1',
          },
        ],
        [
          'owner-tablet',
          'Acme · Hello',
          {
            cornerId: 'corner-1',
            orderId: 'order-1',
            profileId: 'owner-1',
            companyId: 'company-1',
          },
        ],
      ]);
    });

    it("the platform admin (no company) keeps the event's own data and title, plus its profileId", async () => {
      devices.findTokens.mockResolvedValue([
        { accountId: 'account-of-admin-1', token: 'admin-phone' },
      ]);

      await service.notifyProfiles({
        profileIds: ['admin-1'],
        eventType: 'company.registered',
        message: message,
        data: { companyId: 'company-new' }, // the company to review
      });

      expect(pushCalls()).toEqual([
        expect.objectContaining({
          subject: 'Hello', // no company of its own to name
          data: { companyId: 'company-new', profileId: 'admin-1' },
        }),
      ]);
    });

    it("the recipient's own ids win over event keys of the same name", async () => {
      devices.findTokens.mockResolvedValue([
        { accountId: 'account-of-owner-1', token: 'owner-phone' },
      ]);

      await service.notifyProfiles({
        profileIds: ['owner-1'],
        eventType: 'order.created',
        message: message,
        data: { profileId: 'someone-else', companyId: 'another-company' },
      });

      expect(pushCalls()[0].data).toEqual({
        profileId: 'owner-1',
        companyId: 'company-1',
      });
    });

    it('EMAIL rows are unchanged: the title is not prefixed and no data is attached', async () => {
      await service.notifyProfiles({
        profileIds: ['owner-1'],
        eventType: 'order.created',
        message: message,
        data: { cornerId: 'corner-1' },
      });

      expect(service.dispatch).toHaveBeenCalledWith({
        eventType: 'order.created',
        channel: NotificationChannel.EMAIL,
        recipientProfileId: 'owner-1',
        recipientAddress: 'owner-1@example.com',
        subject: 'Hello',
        body: 'Body',
      });
    });

    it('passes deep-link data to PUSH rows only, never to EMAIL rows', async () => {
      devices.findTokens.mockResolvedValue([
        { accountId: 'account-of-owner-1', token: 'owner-phone' },
      ]);

      await service.notifyProfiles({
        profileIds: ['owner-1'],
        eventType: 'order.created',
        message: message,
        data: { cornerId: 'corner-1', orderId: 'order-1' },
      });

      const calls = (service.dispatch as jest.Mock).mock.calls.map(
        (call) => call[0],
      );
      const pushCall = calls.find(
        (call) => call.channel === NotificationChannel.PUSH,
      );
      const emailCall = calls.find(
        (call) => call.channel === NotificationChannel.EMAIL,
      );
      // the event's own keys survive, next to the recipient's ids
      expect(pushCall.data).toEqual({
        cornerId: 'corner-1',
        orderId: 'order-1',
        profileId: 'owner-1',
        companyId: 'company-1',
      });
      expect(emailCall.data).toBeUndefined();
    });

    it('a user with no devices still gets the email', async () => {
      devices.findTokens.mockResolvedValue([]);

      await service.notifyProfiles({
        profileIds: ['owner-1'],
        eventType: 'order.created',
        message: message,
      });

      expect(service.dispatch).toHaveBeenCalledTimes(1);
      expect(service.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ channel: NotificationChannel.EMAIL }),
      );
    });

    it('a user with no email still gets the push', async () => {
      devices.findTokens.mockResolvedValue([
        { accountId: 'account-of-no-email', token: 'their-phone' },
      ]);

      await service.notifyProfiles({
        profileIds: ['no-email'],
        eventType: 'order.created',
        message: message,
      });

      expect(service.dispatch).toHaveBeenCalledTimes(1);
      expect(service.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: NotificationChannel.PUSH,
          recipientAddress: 'their-phone',
        }),
      );
    });

    it('notifies a person only once even if listed twice (manager who is also the owner)', async () => {
      await service.notifyProfiles({
        profileIds: ['owner-1', 'owner-1'],
        eventType: 'order.created',
        message: message,
      });

      expect(service.dispatch).toHaveBeenCalledTimes(1); // one email
      expect(devices.findTokens).toHaveBeenCalledWith(['account-of-owner-1']);
    });

    it('never notifies the actor, on any channel', async () => {
      await service.notifyProfiles({
        profileIds: ['manager-1', 'owner-1'],
        excludeProfileId: 'manager-1',
        eventType: 'order.created',
        message: message,
      });

      expect(service.dispatch).toHaveBeenCalledTimes(1);
      expect(service.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ recipientProfileId: 'owner-1' }),
      );
      expect(devices.findTokens).toHaveBeenCalledWith(['account-of-owner-1']);
    });

    it('does nothing — not even a device lookup — for an empty recipient list', async () => {
      await service.notifyProfiles({
        profileIds: ['manager-1'],
        excludeProfileId: 'manager-1', // the only recipient was the actor
        eventType: 'order.created',
        message: message,
      });

      expect(service.dispatch).not.toHaveBeenCalled();
      expect(prisma.profile.findMany).not.toHaveBeenCalled();
      expect(devices.findTokens).not.toHaveBeenCalled();
    });

    it("a device only gets its own account's profiles' pushes", async () => {
      devices.findTokens.mockResolvedValue([
        { accountId: 'account-of-owner-1', token: 'owner-phone' },
        { accountId: 'account-of-manager-1', token: 'manager-phone' },
      ]);

      await service.notifyProfiles({
        profileIds: ['owner-1', 'manager-1'],
        eventType: 'order.created',
        message: message,
      });

      const pushes = (service.dispatch as jest.Mock).mock.calls
        .map((call) => call[0])
        .filter((call) => call.channel === NotificationChannel.PUSH)
        .map((call) => [call.recipientProfileId, call.recipientAddress]);
      expect(pushes).toEqual([
        ['owner-1', 'owner-phone'],
        ['manager-1', 'manager-phone'],
      ]);
    });
  });

  describe('notifyAccount (account-wide notices, e.g. the password reset)', () => {
    const message = { subject: 'Password changed', body: 'Body' };

    beforeEach(() => {
      jest.spyOn(service, 'dispatch').mockResolvedValue(undefined);
      prisma.accountLoginMethod.findFirst.mockResolvedValue({
        email: 'owner@example.com',
      });
      devices.findTokens.mockResolvedValue([
        { accountId: 'account-1', token: 'phone' },
        { accountId: 'account-1', token: 'tablet' },
      ]);
    });

    it("emails the account's password-login address once, recording no profile", async () => {
      await service.notifyAccount({
        accountId: 'account-1',
        eventType: NotificationEvent.ACCOUNT_PASSWORD_RESET,
        message: message,
      });

      expect(prisma.accountLoginMethod.findFirst).toHaveBeenCalledWith({
        where: { accountId: 'account-1', method: 'local' },
        select: { email: true },
      });
      expect(service.dispatch).toHaveBeenCalledWith({
        eventType: NotificationEvent.ACCOUNT_PASSWORD_RESET,
        channel: NotificationChannel.EMAIL,
        recipientAddress: 'owner@example.com',
        subject: 'Password changed',
        body: 'Body',
      });
    });

    it('pushes every device of the account once (not once per company profile)', async () => {
      await service.notifyAccount({
        accountId: 'account-1',
        eventType: NotificationEvent.ACCOUNT_PASSWORD_RESET,
        message: message,
      });

      expect(devices.findTokens).toHaveBeenCalledWith(['account-1']);
      for (const token of ['phone', 'tablet']) {
        expect(service.dispatch).toHaveBeenCalledWith({
          eventType: NotificationEvent.ACCOUNT_PASSWORD_RESET,
          channel: NotificationChannel.PUSH,
          recipientAddress: token,
          subject: 'Password changed',
          body: 'Body',
        });
      }
      expect(service.dispatch).toHaveBeenCalledTimes(3); // 1 email + 2 devices
    });

    it('given deviceTokens (the devices a sign-out just removed): pushes exactly those, without looking devices up', async () => {
      await service.notifyAccount({
        accountId: 'account-1',
        eventType: NotificationEvent.ACCOUNT_PHONE_CHANGED,
        message: message,
        deviceTokens: ['old-phone', 'old-tablet'],
      });
      const dispatch = jest.spyOn(service, 'dispatch'); // the spy from beforeEach

      expect(devices.findTokens).not.toHaveBeenCalled();
      for (const token of ['old-phone', 'old-tablet']) {
        expect(dispatch).toHaveBeenCalledWith({
          eventType: NotificationEvent.ACCOUNT_PHONE_CHANGED,
          channel: NotificationChannel.PUSH,
          recipientAddress: token,
          subject: 'Password changed',
          body: 'Body',
        });
      }
      expect(dispatch).toHaveBeenCalledTimes(3); // 1 email + 2 given devices
    });

    it('given an EMPTY deviceTokens: no push at all, and no lookup (the account had no devices)', async () => {
      await service.notifyAccount({
        accountId: 'account-1',
        eventType: NotificationEvent.ACCOUNT_PHONE_CHANGED,
        message: message,
        deviceTokens: [],
      });
      const dispatch = jest.spyOn(service, 'dispatch'); // the spy from beforeEach

      expect(devices.findTokens).not.toHaveBeenCalled();
      expect(dispatch).toHaveBeenCalledTimes(1); // the email only
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ channel: NotificationChannel.EMAIL }),
      );
    });

    it('an account with no password login gets the push only', async () => {
      prisma.accountLoginMethod.findFirst.mockResolvedValue(null);

      await service.notifyAccount({
        accountId: 'account-1',
        eventType: NotificationEvent.ACCOUNT_PASSWORD_RESET,
        message: message,
      });

      const channels = (service.dispatch as jest.Mock).mock.calls.map(
        (call) => call[0].channel,
      );
      expect(channels).toEqual([
        NotificationChannel.PUSH,
        NotificationChannel.PUSH,
      ]);
    });
  });
});
