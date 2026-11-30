import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../prisma/prisma.service';
import { AuthProfile } from '../auth/types/auth-profile';
import { ProfileStatus } from '../generated/prisma/enums';
import { NotificationEvent } from '../notifications/notification-events';
import type { CompanyApprovedEvent } from '../notifications/notification-events';
import { generateUniqueJoinCode } from './join-code';
import { MembershipHistoryService } from '../membership-history/membership-history.service';
import { HistoryQueryDto } from '../membership-history/dto/history-query.dto';
import type { MembershipHistoryPage } from '../membership-history/membership-change-view';

@Injectable()
export class CompaniesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly history: MembershipHistoryService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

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
