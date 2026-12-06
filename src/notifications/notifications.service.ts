import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationChannel, ProfileStatus } from '../generated/prisma/enums';
import {
  NOTIFICATIONS_QUEUE,
  REDACTED_SEND_JOB_OPTIONS,
  SEND_JOB_OPTIONS,
  SEND_NOTIFICATION_JOB,
} from './notifications.constants';
import type { SendNotificationJobData } from './notifications.constants';
import type { RenderedMessage } from './notification-templates';
import { DevicesService } from '../devices/devices.service';
import { EVENT_CHANNELS } from './event-channels';
import type { NotificationEventName } from './event-channels';

export interface DispatchInput {
  eventType: string;
  channel: NotificationChannel;
  recipientProfileId?: string;
  recipientAddress: string;
  subject?: string;
  body: string;
  data?: Record<string, string>; // push deep-link payload
  /**
   * Set for secret text (verification codes): the row stores this placeholder
   * and the real `body` travels only inside the queue job.
   */
  redactedBody?: string;
}

@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(NOTIFICATIONS_QUEUE) private readonly queue: Queue,
    private readonly devices: DevicesService,
  ) {}

  async dispatch(input: DispatchInput): Promise<void> {
    const isRedacted = input.redactedBody !== undefined;
    const notification = await this.prisma.notification.create({
      data: {
        eventType: input.eventType,
        channel: input.channel,
        recipientProfileId: input.recipientProfileId ?? null,
        recipientAddress: input.recipientAddress,
        subject: input.subject ?? null,
        // a redacted row never holds the secret text
        body: isRedacted ? input.redactedBody! : input.body,
        data: input.data,
        redacted: isRedacted,
      },
    });
    const jobData: SendNotificationJobData = isRedacted
      ? { notificationId: notification.id, body: input.body }
      : { notificationId: notification.id };
    await this.queue.add(SEND_NOTIFICATION_JOB, jobData, {
      ...(isRedacted ? REDACTED_SEND_JOB_OPTIONS : SEND_JOB_OPTIONS),
      jobId: notification.id,
    });
  }

  /** Where this profile's notifications go: its company's contact email (independent of how the person signs in). */
  async findProfileEmail(profileId: string): Promise<string | null> {
    const profile = await this.prisma.profile.findUnique({
      where: { id: profileId },
      select: { contactEmail: true },
    });
    return profile?.contactEmail ?? null;
  }

  async findPlatformAdminIds(): Promise<string[]> {
    const admins = await this.prisma.profile.findMany({
      where: {
        role: { code: 'ADMIN' },
        status: ProfileStatus.ACTIVE,
        deletedAt: null,
      },
      select: { id: true },
    });
    return admins.map((admin) => admin.id);
  }

  async findCompanyOwnerIds(companyId: string): Promise<string[]> {
    const owners = await this.prisma.profile.findMany({
      where: {
        companyId: companyId,
        role: { code: 'OWNER' },
        status: ProfileStatus.ACTIVE,
        deletedAt: null,
      },
      select: { id: true },
    });
    return owners.map((owner) => owner.id);
  }

  /** Every active manager working in this corner, then the company's owner(s). */
  async findCornerRecipientIds(cornerId: string): Promise<string[]> {
    const corner = await this.prisma.companyStore.findUnique({
      where: { id: cornerId },
      select: { companyId: true },
    });
    if (!corner) {
      return [];
    }
    const managers = await this.prisma.profile.findMany({
      where: {
        // works there now: a live assignment, in a branch that isn't deleted
        branches: {
          some: {
            companyStoreId: cornerId,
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
    const ownerIds = await this.findCompanyOwnerIds(corner.companyId);
    return [...managers.map((manager) => manager.id), ...ownerIds];
  }

  /**
   * Notify users of an event on every channel EVENT_CHANNELS lists for it:
   * one EMAIL per user with an email login, one PUSH per registered device.
   * Duplicates are collapsed and the actor is never notified.
   */
  async notifyProfiles(input: {
    profileIds: string[];
    excludeProfileId?: string;
    eventType: NotificationEventName;
    message: RenderedMessage;
    data?: Record<string, string>; // deep-link ids, sent with push only
  }): Promise<void> {
    const recipientIds = [...new Set(input.profileIds)].filter(
      (profileId) => profileId !== input.excludeProfileId,
    );
    if (recipientIds.length === 0) {
      return;
    }

    const channels = EVENT_CHANNELS[input.eventType];

    if (channels.includes(NotificationChannel.EMAIL)) {
      for (const profileId of recipientIds) {
        const email = await this.findProfileEmail(profileId);
        if (!email) {
          continue;
        }
        await this.dispatch({
          eventType: input.eventType,
          channel: NotificationChannel.EMAIL,
          recipientProfileId: profileId,
          recipientAddress: email,
          subject: input.message.subject,
          body: input.message.body,
        });
      }
    }

    if (channels.includes(NotificationChannel.PUSH)) {
      // A device belongs to the person's account, so each recipient profile
      // leads to its account's devices. One row per device (each succeeds,
      // retries or dies on its own), recording the profile it is for. The
      // same query brings each profile's company (a relation select: one
      // batched lookup for all recipients, not one per recipient).
      const profiles = await this.prisma.profile.findMany({
        where: { id: { in: recipientIds } },
        select: {
          id: true,
          accountId: true,
          company: { select: { id: true, name: true } },
        },
      });
      const devices = await this.devices.findTokens([
        ...new Set(profiles.map((profile) => profile.accountId)),
      ]);
      for (const profile of profiles) {
        // One phone gets every company's pushes (the devices are the
        // account's): the title names the company, and the data says which
        // profile to switch to on tap. The recipient's ids come last, so
        // they win over any event key of the same name.
        const subject = profile.company
          ? `${profile.company.name} · ${input.message.subject}`
          : input.message.subject; // the platform admin: no company to name
        const data: Record<string, string> = {
          ...input.data,
          profileId: profile.id,
          ...(profile.company ? { companyId: profile.company.id } : {}),
        };
        const profileDevices = devices.filter(
          (device) => device.accountId === profile.accountId,
        );
        for (const device of profileDevices) {
          await this.dispatch({
            eventType: input.eventType,
            channel: NotificationChannel.PUSH,
            recipientProfileId: profile.id,
            recipientAddress: device.token,
            subject: subject,
            body: input.message.body,
            data: data,
          });
        }
      }
    }
  }

  /**
   * Notify a person about their sign-in itself, not about a company (the
   * password reset, a number change, a find-email lookup): one email to the
   * account's password-login address, one push per device. The rows record
   * no profile.
   *
   * `deviceTokens`, when given, are the devices to push to instead of the
   * account's registered ones: a sign-out-everywhere has just deleted those
   * rows and hands over what it read, for one last push. Given but empty
   * means nobody (the account had no devices), not "look them up".
   */
  async notifyAccount(input: {
    accountId: string;
    eventType: NotificationEventName;
    message: RenderedMessage;
    deviceTokens?: string[];
  }): Promise<void> {
    const channels = EVENT_CHANNELS[input.eventType];

    if (channels.includes(NotificationChannel.EMAIL)) {
      const passwordLogin = await this.prisma.accountLoginMethod.findFirst({
        where: { accountId: input.accountId, method: 'local' },
        select: { email: true },
      });
      if (passwordLogin?.email) {
        await this.dispatch({
          eventType: input.eventType,
          channel: NotificationChannel.EMAIL,
          recipientAddress: passwordLogin.email,
          subject: input.message.subject,
          body: input.message.body,
        });
      }
    }

    if (channels.includes(NotificationChannel.PUSH)) {
      // ?? and not ||: only a missing list means "look them up"
      const tokens =
        input.deviceTokens ??
        (await this.devices.findTokens([input.accountId])).map(
          (device) => device.token,
        );
      for (const token of tokens) {
        await this.dispatch({
          eventType: input.eventType,
          channel: NotificationChannel.PUSH,
          recipientAddress: token,
          subject: input.message.subject,
          body: input.message.body,
        });
      }
    }
  }
}
