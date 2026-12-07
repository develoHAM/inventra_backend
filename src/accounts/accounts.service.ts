import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma/client';
import {
  MembershipChangeReason,
  ProfileStatus,
} from '../generated/prisma/enums';
import { StorageService } from '../storage/storage.service';
import type {
  CompanyProfileRow,
  CompanyProfileView,
  OpenProfileSummary,
} from './company-profile-view';

/** One of the account's requests, as GET /me/requests shows it. */
export interface AccountRequestView {
  profileId: string;
  company: { id: string; name: string };
  kind: 'create' | 'join'; // a founder's company request, or a join request
  status: 'WAITING' | 'DECLINED';
  declinedAt: Date | null;
  message: string | null; // the 반려 사유, when one was written
}

/**
 * The cooldown after a password reset or a number change: for this long the
 * account can't be deleted, leave a company as its last ACTIVE owner, or
 * unlink a login. Time for the real owner to notice the alerts before an
 * account taken over through its inbox does any of those.
 */
export const COOLDOWN_DAYS = 7;

/** Sign-ins (accounts) and which of their company profiles to open. */
@Injectable()
export class AccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  /**
   * Inside the caller's transaction: a new account for this phone. Whether
   * the number is free is decided by claimPhone, right after (phone_claims
   * is the one rule for numbers).
   */
  async createAccount(
    transaction: Prisma.TransactionClient,
    phone: string,
  ): Promise<string> {
    const created = await transaction.account.create({
      data: { phone: phone },
      select: { id: true },
    });
    return created.id;
  }

  /**
   * Inside the caller's transaction: this number is now the account's. The
   * insert asks "unless someone holds it" (ON CONFLICT DO NOTHING on the
   * number, phone_claims' key): a request claiming the same number at the
   * same moment waits for this transaction, then inserts nothing. false =
   * taken; the caller decides it means 409.
   */
  async claimPhone(
    transaction: Prisma.TransactionClient,
    accountId: string,
    phone: string,
  ): Promise<boolean> {
    const claimed = await transaction.phoneClaim.createMany({
      data: [{ phone: phone, accountId: accountId }],
      skipDuplicates: true,
    });
    return claimed.count === 1;
  }

  /**
   * Inside the caller's transaction: the account lets go of this number
   * (a change, or the account's deletion), so someone else may claim it.
   * Only its own claim: the account id is part of the condition.
   */
  async releasePhone(
    transaction: Prisma.TransactionClient,
    accountId: string,
    phone: string,
  ): Promise<void> {
    await transaction.phoneClaim.deleteMany({
      where: { phone: phone, accountId: accountId },
    });
  }

  /**
   * Which profile a sign-in opens: the preferred one (the account's last
   * used, or the session's own) if it can still be opened, else the newest
   * one that can, else none. "Can be opened" = this account's, not
   * deleted, ACTIVE or PENDING_APPROVAL.
   */
  async findProfileToOpen(
    accountId: string,
    preferredProfileId: string | null,
  ): Promise<OpenProfileSummary | null> {
    if (preferredProfileId !== null) {
      const preferred = await this.findOpenableProfile(
        accountId,
        preferredProfileId,
      );
      if (preferred) {
        return preferred;
      }
    }
    return this.prisma.profile.findFirst({
      where: {
        // openable: this account's, not deleted, ACTIVE or PENDING_APPROVAL
        accountId: accountId,
        deletedAt: null,
        status: { in: [ProfileStatus.PENDING_APPROVAL, ProfileStatus.ACTIVE] },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, status: true, companyId: true, roleId: true },
    });
  }

  /**
   * This one profile, if this account may open it; else null (another
   * account's, left, suspended, deleted, or no such id). One query with
   * every rule in the WHERE, so a miss never says WHICH rule failed. The
   * caller decides what null means (switch: 404; refresh: fall back).
   */
  findOpenableProfile(
    accountId: string,
    profileId: string,
  ): Promise<OpenProfileSummary | null> {
    return this.prisma.profile.findFirst({
      where: {
        id: profileId,
        // openable: this account's, not deleted, ACTIVE or PENDING_APPROVAL
        accountId: accountId,
        deletedAt: null,
        status: { in: [ProfileStatus.PENDING_APPROVAL, ProfileStatus.ACTIVE] },
      },
      select: { id: true, status: true, companyId: true, roleId: true },
    });
  }

  /** The company dropdown: every profile the account can open, oldest first. */
  async listCompanies(accountId: string): Promise<CompanyProfileView[]> {
    const rows = await this.prisma.profile.findMany({
      where: {
        // openable: this account's, not deleted, ACTIVE or PENDING_APPROVAL
        accountId: accountId,
        deletedAt: null,
        status: { in: [ProfileStatus.PENDING_APPROVAL, ProfileStatus.ACTIVE] },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        status: true,
        name: true,
        profileImageUrl: true,
        role: { select: { code: true, name: true } },
        company: { select: { id: true, name: true } },
      },
    });
    return Promise.all(rows.map((row) => this.toCompanyProfileView(row)));
  }

  /**
   * GET /me/requests: the account's waiting and declined requests, newest
   * first, each with the decision's time and 반려 사유. Readable in the app,
   * because someone may have neither a contact email nor a signed-in device.
   */
  async listRequests(accountId: string): Promise<AccountRequestView[]> {
    const rows = await this.prisma.profile.findMany({
      where: {
        accountId: accountId,
        deletedAt: null,
        // a withdrawn request (DEACTIVATED) isn't one any more
        status: {
          in: [ProfileStatus.PENDING_APPROVAL, ProfileStatus.REJECTED],
        },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        status: true,
        role: { select: { code: true } },
        // no deletedAt filter: a refused company is deleted, and keeps its name
        company: { select: { id: true, name: true } },
        // the decision: the latest DECLINED row, in the same query
        membershipChanges: {
          where: { reason: MembershipChangeReason.DECLINED },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { createdAt: true, message: true },
        },
      },
    });

    // only the admin's profile has no company, and it is never waiting or declined
    return rows.flatMap((row): AccountRequestView[] => {
      if (row.company === null) {
        return [];
      }
      const decision = row.membershipChanges[0];
      return [
        {
          profileId: row.id,
          company: row.company,
          // a founder has the OWNER role from the start; a join request has none
          kind: row.role?.code === 'OWNER' ? 'create' : 'join',
          status:
            row.status === ProfileStatus.PENDING_APPROVAL
              ? 'WAITING'
              : 'DECLINED',
          declinedAt: decision?.createdAt ?? null,
          message: decision?.message ?? null,
        },
      ];
    });
  }

  /**
   * Is this the platform admin's account (a live ADMIN profile)? The admin
   * runs the platform, so it never joins or creates companies.
   */
  async isPlatformAdmin(accountId: string): Promise<boolean> {
    const adminProfile = await this.prisma.profile.findFirst({
      where: {
        accountId: accountId,
        deletedAt: null,
        role: { code: 'ADMIN' },
      },
      select: { id: true },
    });
    return adminProfile !== null;
  }

  /** One dropdown entry from a CompanyProfileRow (join and create answer with it too). */
  async toCompanyProfileView(
    row: CompanyProfileRow,
  ): Promise<CompanyProfileView> {
    return {
      profileId: row.id,
      status: row.status,
      name: row.name,
      // the bucket is private: the stored key becomes a short-lived URL
      profileImageUrl: row.profileImageUrl
        ? await this.storage.presignGetUrl(row.profileImageUrl)
        : null,
      role: row.role,
      company: row.company,
    };
  }
}
