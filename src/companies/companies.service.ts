import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../prisma/prisma.service';
import { AuthProfile } from '../auth/types/auth-profile';
import {
  MembershipChangeReason,
  ProfileStatus,
} from '../generated/prisma/enums';
import { NotificationEvent } from '../notifications/notification-events';
import type {
  CompanyApprovedEvent,
  CompanyRefusedEvent,
} from '../notifications/notification-events';
import { StorageService } from '../storage/storage.service';
import { RefuseCompanyDto } from './dto/refuse-company.dto';
import { generateUniqueJoinCode } from './join-code';
import { MembershipHistoryService } from '../membership-history/membership-history.service';
import { HistoryQueryDto } from '../membership-history/dto/history-query.dto';
import type { MembershipHistoryPage } from '../membership-history/membership-change-view';

/** One waiting company as the admin's review list shows it. */
export interface WaitingCompanyView {
  id: string;
  name: string;
  taxId: string;
  ownerName: string;
  createdAt: Date;
  certificateUrl: string | null; // a short-lived link; null for a company from before certificates
}

@Injectable()
export class CompaniesService {
  private readonly logger = new Logger(CompaniesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly history: MembershipHistoryService,
    private readonly eventEmitter: EventEmitter2,
    private readonly storage: StorageService,
  ) {}

  /**
   * GET /companies/waiting: the companies waiting for the admin's review,
   * oldest first, each with a short-lived link to its certificate.
   */
  async listWaiting(caller: AuthProfile): Promise<WaitingCompanyView[]> {
    if (caller.roleCode !== 'ADMIN') {
      throw new ForbiddenException(
        'Only the platform admin can review companies',
      );
    }

    const rows = await this.prisma.company.findMany({
      // waiting = never approved, and not refused, withdrawn or closed
      where: { approvedAt: null, deletedAt: null },
      orderBy: { createdAt: 'asc' }, // the longest wait first
      select: {
        id: true,
        name: true,
        taxId: true,
        createdAt: true,
        certificateKey: true,
        // the founder, in the same query (a waiting company has exactly one)
        profiles: {
          where: { role: { code: 'OWNER' } },
          select: { name: true },
          take: 1,
        },
      },
    });

    // Presigning is local signing (no network call), so a link per row is cheap.
    return Promise.all(
      rows.map(async (row) => ({
        id: row.id,
        name: row.name,
        taxId: row.taxId,
        ownerName: row.profiles[0]?.name ?? '',
        createdAt: row.createdAt,
        certificateUrl:
          row.certificateKey === null
            ? null
            : await this.storage.presignGetUrl(row.certificateKey),
      })),
    );
  }

  /**
   * PATCH /companies/:id/approve: the platform admin approves a waiting
   * company. It records approved_at (from then on its tax ID stays taken,
   * even if it closes) and activates its owner, in one transaction.
   */
  async approveCompany(caller: AuthProfile, companyId: string) {
    // The role, not just the permission: a personal GRANT of
    // companies.approve never opens company review to anyone else.
    if (caller.roleCode !== 'ADMIN') {
      throw new ForbiddenException(
        'Only the platform admin can review companies',
      );
    }

    const company = await this.prisma.company.findUnique({
      where: { id: companyId },
      select: { id: true, approvedAt: true, deletedAt: true },
    });
    if (!company) {
      throw new NotFoundException('Company not found');
    }
    // Waiting = never approved, and not refused, withdrawn or closed.
    if (company.approvedAt !== null || company.deletedAt !== null) {
      throw new BadRequestException('This company is not waiting for approval');
    }

    const approvedOwner = await this.prisma.$transaction(
      async (transaction) => {
        // The check again, at the moment of writing (a refusal or the founder
        // withdrawing may have got there first). Writing the row also locks it.
        const approved = await transaction.company.updateMany({
          where: { id: company.id, approvedAt: null, deletedAt: null },
          data: { approvedAt: new Date() },
        });
        if (approved.count === 0) {
          throw new ConflictException('This company was just changed; reload');
        }

        const [owner] = await transaction.profile.updateManyAndReturn({
          where: {
            companyId: company.id,
            role: { code: 'OWNER' },
            status: ProfileStatus.PENDING_APPROVAL,
          },
          data: { status: ProfileStatus.ACTIVE },
        });
        if (!owner) {
          throw new ConflictException('This company was just changed; reload');
        }
        return owner;
      },
    );

    // Only now, after the commit: never announce an approval that rolled back.
    const event: CompanyApprovedEvent = {
      companyId: company.id,
      ownerProfileId: approvedOwner.id,
    };
    this.eventEmitter.emit(NotificationEvent.COMPANY_APPROVED, event);

    return approvedOwner;
  }

  /**
   * PATCH /companies/:id/refuse: the platform admin refuses a waiting company
   * (반려), with an optional message. The request is deleted, never having
   * been approved, so its tax ID is free again; the founder's profile becomes
   * REJECTED, so they can ask again.
   */
  async refuse(
    caller: AuthProfile,
    companyId: string,
    dto: RefuseCompanyDto,
  ): Promise<void> {
    // The same checks as approval, in the same order.
    if (caller.roleCode !== 'ADMIN') {
      throw new ForbiddenException(
        'Only the platform admin can review companies',
      );
    }
    const company = await this.prisma.company.findUnique({
      where: { id: companyId },
      select: {
        id: true,
        approvedAt: true,
        deletedAt: true,
        certificateKey: true,
      },
    });
    if (!company) {
      throw new NotFoundException('Company not found');
    }
    if (company.approvedAt !== null || company.deletedAt !== null) {
      throw new BadRequestException('This company is not waiting for approval');
    }
    const message = dto.reason ?? null;

    const founder = await this.prisma.$transaction(async (transaction) => {
      // The same guarded write on the company row as approval: whichever of
      // the two comes second finds it decided, and gets 409.
      const refused = await transaction.company.updateMany({
        where: { id: company.id, approvedAt: null, deletedAt: null },
        data: { deletedAt: new Date(), deletedByProfileId: caller.id },
      });
      if (refused.count === 0) {
        throw new ConflictException('This company was just changed; reload');
      }

      const [owner] = await transaction.profile.updateManyAndReturn({
        where: {
          companyId: company.id,
          role: { code: 'OWNER' },
          status: ProfileStatus.PENDING_APPROVAL,
        },
        data: { status: ProfileStatus.REJECTED },
      });
      if (!owner) {
        throw new ConflictException('This company was just changed; reload');
      }

      // Who said no, when, and why (the same reason as a declined join request).
      await this.history.record(transaction, [
        {
          companyId: company.id,
          profileId: owner.id,
          reason: MembershipChangeReason.DECLINED,
          fromRoleId: null,
          toRoleId: null,
          fromCornerId: null,
          toCornerId: null,
          changedByProfileId: caller.id,
          message: message,
        },
      ]);
      return owner;
    });

    // Only now, after the commit: tell the founder, then let the file go.
    const event: CompanyRefusedEvent = {
      companyId: company.id,
      ownerProfileId: founder.id,
      refusedByProfileId: caller.id,
      reason: message,
    };
    this.eventEmitter.emit(NotificationEvent.COMPANY_REFUSED, event);
    if (company.certificateKey !== null) {
      await this.deleteCertificateQuietly(company.certificateKey);
    }
  }

  /** Best-effort: the refusal is already committed; a stray file is only logged. */
  private async deleteCertificateQuietly(key: string): Promise<void> {
    try {
      await this.storage.deleteObject(key);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Could not delete the certificate ${key} of a refused company: ${reason}`,
      );
    }
  }

  /** The code people type at POST /me/companies/join. */
  async getJoinCode(caller: AuthProfile): Promise<{ joinCode: string }> {
    const companyId = this.requireCompany(caller);
    const company = await this.prisma.company.findFirst({
      where: { id: companyId, deletedAt: null },
      select: { joinCode: true },
    });
    if (!company) {
      throw new NotFoundException('Company not found');
    }
    return { joinCode: company.joinCode };
  }

  /**
   * Replace the code: the old one stops working immediately. Members who
   * already joined are unaffected — the code is only checked when joining.
   */
  async rotateJoinCode(caller: AuthProfile): Promise<{ joinCode: string }> {
    const companyId = this.requireCompany(caller);
    const joinCode = await generateUniqueJoinCode(this.prisma);
    const result = await this.prisma.company.updateMany({
      where: { id: companyId, deletedAt: null },
      data: { joinCode: joinCode },
    });
    if (result.count === 0) {
      throw new NotFoundException('Company not found');
    }
    return { joinCode: joinCode };
  }

  /**
   * The whole company's history, newest first. The admin reads any company;
   * an owner reads their own. Another company is 404 whoever asks (we don't
   * confirm it exists); this company's managers and staff get 403.
   */
  async listHistory(
    caller: AuthProfile,
    companyId: string,
    query: HistoryQueryDto,
  ): Promise<MembershipHistoryPage> {
    const isAdmin = caller.roleCode === 'ADMIN';
    if (!isAdmin && caller.companyId !== companyId) {
      throw new NotFoundException('Company not found');
    }
    const company = await this.prisma.company.findFirst({
      where: { id: companyId, deletedAt: null },
      select: { id: true },
    });
    if (!company) {
      throw new NotFoundException('Company not found');
    }
    if (!isAdmin && caller.roleCode !== 'OWNER') {
      throw new ForbiddenException('Only owners can read the company history');
    }

    return this.history.page({ companyId: company.id }, query);
  }

  /** The caller's own company id; the platform admin has none. */
  private requireCompany(caller: AuthProfile): string {
    if (!caller.companyId) {
      throw new ForbiddenException('You do not belong to a company');
    }
    return caller.companyId;
  }
}
