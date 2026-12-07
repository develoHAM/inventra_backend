import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma/client';
import {
  MembershipChangeReason,
  ProfileStatus,
} from '../generated/prisma/enums';
import { MembershipHistoryService } from '../membership-history/membership-history.service';
import type { MembershipChangeInput } from '../membership-history/membership-change';
import { OwnershipService } from '../authorization/ownership.service';
import type { AuthProfile } from '../auth/types/auth-profile';
import { NotificationEvent } from '../notifications/notification-events';
import type {
  MemberLeftEvent,
  MemberRemovedEvent,
  MemberRoleChangedEvent,
} from '../notifications/notification-events';
import type { NotificationEventName } from '../notifications/event-channels';
import { StorageService } from '../storage/storage.service';
import { pickSuccessor } from './member-rules';
import { LeaveCompanyDto } from './dto/leave-company.dto';

/** What leaving would need: GET /profiles/me/leave-preview. */
export interface LeavePreview {
  // the leaver is the last ACTIVE owner and nobody could take over
  companyWillClose: boolean;
  owner: {
    successorNeeded: boolean; // false while another ACTIVE owner remains
    candidates: { profileId: string; name: string; role: string }[];
    defaultPick: string | null; // who the system would pick, if none is named
  } | null; // null when the leaver isn't an ACTIVE owner
}

/** The new owner, and how they were chosen. */
export interface Successor {
  profileId: string;
  name: string;
  picked: 'CHOSEN' | 'AUTO'; // named by the leaver, or picked by the system
}

/** What POST /profiles/me/leave answers. */
export interface LeaveSummary {
  companyClosed: boolean;
  newOwner: Successor | null;
}

/** What the shared procedure hands back: the summary, and what to do after the commit. */
export interface LeaveOutcome {
  summary: LeaveSummary;
  events: { name: NotificationEventName; payload: object }[];
  // A withdrawn company request's certificate, to delete after the commit.
  // null when nothing was withdrawn, or the company had no file; an approved
  // company that closes keeps its file, as it keeps its tax ID.
  withdrawnCertificateKey: string | null;
}

/**
 * Leaving a company. The procedure (leaveInTransaction) is shared by
 * leaving, withdrawing a waiting request, removal and account deletion: each
 * opens its own transaction, runs it, and sends its events after the commit.
 */
@Injectable()
export class LeavingService {
  private readonly logger = new Logger(LeavingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly history: MembershipHistoryService,
    private readonly eventEmitter: EventEmitter2,
    private readonly ownership: OwnershipService,
    private readonly storage: StorageService,
  ) {}

  /** What leaving would need, without changing anything: a forecast, not a promise. */
  async preview(caller: AuthProfile): Promise<LeavePreview> {
    if (caller.companyId === null) {
      throw new ForbiddenException(
        'The platform admin has no company to leave',
      );
    }
    // An owner still waiting for approval: withdrawing (POST
    // /profiles/me/withdraw) closes their company request.
    if (
      caller.roleCode === 'OWNER' &&
      caller.status === ProfileStatus.PENDING_APPROVAL
    ) {
      return { companyWillClose: true, owner: null };
    }
    if (caller.roleCode !== 'OWNER') {
      return { companyWillClose: false, owner: null };
    }

    const otherActiveOwners = await this.prisma.profile.count({
      where: {
        companyId: caller.companyId,
        id: { not: caller.id },
        role: { code: 'OWNER' },
        status: ProfileStatus.ACTIVE,
        deletedAt: null,
      },
    });
    if (otherActiveOwners > 0) {
      return {
        companyWillClose: false,
        owner: { successorNeeded: false, candidates: [], defaultPick: null },
      };
    }

    // Who could take over: the ACTIVE managers and staff, other than the leaver.
    const rows = await this.prisma.profile.findMany({
      where: {
        companyId: caller.companyId,
        status: ProfileStatus.ACTIVE,
        deletedAt: null,
        id: { not: caller.id },
        role: { code: { in: ['MANAGER', 'STAFF'] } },
      },
      select: {
        id: true,
        name: true,
        createdAt: true,
        role: { select: { code: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
    // the where guarantees a role; flatMap drops the impossible null for TypeScript
    const candidates = rows.flatMap((row) =>
      row.role
        ? [
            {
              profileId: row.id,
              name: row.name,
              createdAt: row.createdAt,
              roleCode: row.role.code,
            },
          ]
        : [],
    );
    return {
      companyWillClose: candidates.length === 0,
      owner: {
        successorNeeded: true,
        candidates: candidates.map((candidate) => ({
          profileId: candidate.profileId,
          name: candidate.name,
          role: candidate.roleCode,
        })),
        defaultPick: pickSuccessor(candidates),
      },
    };
  }

  /** POST /profiles/me/leave: the open profile, a member, leaves its company. */
  async leave(
    caller: AuthProfile,
    dto: LeaveCompanyDto,
  ): Promise<LeaveSummary> {
    if (caller.companyId === null) {
      throw new ForbiddenException(
        'The platform admin has no company to leave',
      );
    }
    // Withdrawing has its own endpoint, so neither one ever has to guess what
    // was meant. A status never goes from ACTIVE back to waiting, so this is
    // the app calling the wrong one, not a race.
    if (caller.status === ProfileStatus.PENDING_APPROVAL) {
      throw new BadRequestException(
        'To withdraw a waiting request, use POST /profiles/me/withdraw',
      );
    }
    const companyId = caller.companyId;

    const outcome = await this.prisma.$transaction(async (transaction) => {
      // The account lock first, on a live account (account → company, the
      // order deletion uses), reading its cooldown: a reset or a number
      // change committing just now is seen, not missed.
      const [account] = await transaction.account.updateManyAndReturn({
        where: { id: caller.accountId, deletedAt: null },
        data: { updatedAt: new Date() },
        select: { cooldownUntil: true },
      });
      if (!account) {
        throw new UnauthorizedException(); // deleted since the guard let this request in
      }
      return this.leaveInTransaction(transaction, {
        profileId: caller.id,
        companyId: companyId,
        actorProfileId: caller.id, // who did it: here, themselves
        reason: 'LEFT_COMPANY',
        // null and left out mean the same: nobody named
        ownerSuccessorProfileId: dto.ownerSuccessorProfileId ?? undefined,
        // leaving is only ever from ACTIVE, checked again under the lock
        expectedStatus: ProfileStatus.ACTIVE,
        // the procedure decides: only it knows, under the company lock,
        // whether this is the last ACTIVE owner
        cooldownUntil: account.cooldownUntil,
      });
    });
    // Only now, after the commit: never announce a leave that rolled back.
    // (A member's company was approved, so it never names a file to delete.)
    for (const event of outcome.events) {
      this.eventEmitter.emit(event.name, event.payload);
    }
    return outcome.summary;
  }

  /**
   * POST /profiles/me/withdraw: the open profile withdraws its waiting
   * request: to join, or a founder's company request (which closes it and
   * frees its tax ID). Only ever a withdrawal: the endpoint carries the
   * intent, so a request approved a moment ago is 409, never "left".
   */
  async withdraw(caller: AuthProfile): Promise<void> {
    if (caller.companyId === null) {
      throw new ForbiddenException(
        'The platform admin has no request to withdraw',
      );
    }
    const companyId = caller.companyId;

    const outcome = await this.prisma.$transaction((transaction) =>
      this.leaveInTransaction(transaction, {
        profileId: caller.id,
        companyId: companyId,
        actorProfileId: caller.id, // they did it themselves
        reason: 'LEFT_COMPANY',
        // only from a waiting request, checked under the lock
        expectedStatus: ProfileStatus.PENDING_APPROVAL,
      }),
    );
    // Only now, after the commit: what the procedure has to announce (a
    // withdrawal has nobody to tell today), then let the request's file go.
    for (const event of outcome.events) {
      this.eventEmitter.emit(event.name, event.payload);
    }
    if (outcome.withdrawnCertificateKey !== null) {
      await this.deleteCertificateQuietly(outcome.withdrawnCertificateKey);
    }
  }

  /**
   * POST /profiles/:id/remove: an owner, or the platform admin, takes
   * someone out of the company. The same procedure as leaving, with the
   * remover as the actor.
   */
  async remove(caller: AuthProfile, profileId: string): Promise<void> {
    // The role, not just the permission: a personal GRANT of profiles.remove
    // gets a manager past the guard, but never past this.
    if (caller.roleCode !== 'OWNER' && caller.roleCode !== 'ADMIN') {
      throw new ForbiddenException(
        'Only owners and the admin can remove members',
      );
    }
    if (profileId === caller.id) {
      throw new BadRequestException('To leave, use POST /profiles/me/leave');
    }

    // Scoped to the caller's company (the admin: any company). Another
    // company's member is 404, never 403: we don't confirm they exist.
    const target = await this.prisma.profile.findFirst({
      where: {
        id: profileId,
        ...this.ownership.scopeToCompany(caller),
        deletedAt: null,
      },
      select: {
        id: true,
        companyId: true,
        status: true,
        role: { select: { code: true } },
      },
    });
    if (!target || target.companyId === null) {
      throw new NotFoundException('Member not found');
    }
    if (caller.roleCode === 'OWNER' && target.role?.code === 'OWNER') {
      throw new ForbiddenException('Owners cannot remove an owner');
    }
    // Checked last: nobody learns the state of someone they may not remove.
    if (
      target.status !== ProfileStatus.ACTIVE &&
      target.status !== ProfileStatus.SUSPENDED
    ) {
      throw new BadRequestException('Only active members can be removed');
    }
    // The target's company, not the caller's: the admin has none. A const
    // keeps the narrowing (not null) inside the closure below.
    const companyId = target.companyId;

    const outcome = await this.prisma.$transaction((transaction) =>
      this.leaveInTransaction(transaction, {
        profileId: target.id,
        companyId: companyId,
        actorProfileId: caller.id, // the remover
        reason: 'REMOVED',
      }),
    );
    // Only now, after the commit: the removed person first, then the rest.
    const removed: MemberRemovedEvent = {
      companyId: companyId,
      memberProfileId: target.id,
      removedByProfileId: caller.id,
    };
    this.eventEmitter.emit(NotificationEvent.MEMBER_REMOVED, removed);
    for (const event of outcome.events) {
      this.eventEmitter.emit(event.name, event.payload);
    }
  }

  /**
   * The leave procedure, inside the caller's transaction (leaving,
   * withdrawing, removal and account deletion each open their own). Returns the events instead
   * of sending them: only the caller knows when its transaction commits.
   * The steps follow the spec: lock, re-read, owner part, the leaver, history.
   */
  async leaveInTransaction(
    transaction: Prisma.TransactionClient,
    input: {
      profileId: string;
      companyId: string;
      actorProfileId: string; // the leaver, or the remover
      reason: 'LEFT_COMPANY' | 'REMOVED' | 'ACCOUNT_DELETED';
      ownerSuccessorProfileId?: string;
      // The only status this way out accepts (leave: ACTIVE; withdraw:
      // PENDING_APPROVAL; removal and account deletion pass none). A
      // different one under the lock → 409.
      expectedStatus?: ProfileStatus;
      // The leaver's account cooldown, read under the account lock (only
      // leave passes it). While it's ahead, the last ACTIVE owner may not
      // go: the company would change hands or close.
      cooldownUntil?: Date | null;
    },
  ): Promise<LeaveOutcome> {
    const now = new Date();

    // 1. The company lock, before anything else. Every way out of this
    // company writes this row first, so two of them run one after the other,
    // and the owner count below always sees what the other one left.
    await transaction.company.updateMany({
      where: { id: input.companyId },
      data: { updatedAt: now },
    });

    // 2. Re-read the leaver under the lock: what was read before may be stale.
    const leaver = await transaction.profile.findFirst({
      where: {
        id: input.profileId,
        companyId: input.companyId,
        deletedAt: null,
      },
      select: {
        id: true,
        name: true,
        roleId: true,
        status: true,
        role: { select: { code: true } },
      },
    });
    // Who may go out this way: leaving from ACTIVE or PENDING_APPROVAL (a
    // waiting request is withdrawn), removal from ACTIVE or SUSPENDED, account
    // deletion from anything but DEACTIVATED.
    const allowedStatuses: ProfileStatus[] =
      input.reason === 'LEFT_COMPANY'
        ? [ProfileStatus.ACTIVE, ProfileStatus.PENDING_APPROVAL]
        : input.reason === 'REMOVED'
          ? [ProfileStatus.ACTIVE, ProfileStatus.SUSPENDED]
          : [
              ProfileStatus.PENDING_APPROVAL,
              ProfileStatus.ACTIVE,
              ProfileStatus.SUSPENDED,
              ProfileStatus.REJECTED,
            ];
    // A status other than the one this endpoint is for means the request no
    // longer means what they meant: a waiting founder approved a moment ago
    // would otherwise close the company they had just been given.
    if (
      !leaver ||
      !allowedStatuses.includes(leaver.status) ||
      (input.expectedStatus !== undefined &&
        leaver.status !== input.expectedStatus)
    ) {
      throw new ConflictException('This member was just changed; reload');
    }

    const isPending = leaver.status === ProfileStatus.PENDING_APPROVAL;
    const isOwner = leaver.role?.code === 'OWNER';
    const isActiveOwner = isOwner && leaver.status === ProfileStatus.ACTIVE;
    if (!isActiveOwner && input.ownerSuccessorProfileId !== undefined) {
      throw new BadRequestException('No owner successor is needed');
    }

    // 3. The owner part: who leads the company once the last ACTIVE owner
    // is gone? A named successor, else the system's pick, else nobody: the
    // company closes. A pending owner's company is still waiting for
    // approval, so their leaving withdraws it.
    let successor: {
      profileId: string;
      name: string;
      roleId: number | null;
    } | null = null;
    let picked: Successor['picked'] = 'AUTO';
    let closing = isPending && isOwner;
    if (isActiveOwner) {
      const otherActiveOwners = await transaction.profile.count({
        where: {
          companyId: input.companyId,
          id: { not: leaver.id },
          role: { code: 'OWNER' },
          status: ProfileStatus.ACTIVE,
          deletedAt: null,
        },
      });
      if (otherActiveOwners > 0) {
        if (input.ownerSuccessorProfileId !== undefined) {
          throw new BadRequestException('No owner successor is needed');
        }
      } else if (input.reason === 'REMOVED') {
        // Removing the last ACTIVE owner would hand the company to someone
        // else, or close it. Counted under the lock, so a co-owner leaving at
        // the same moment can't slip past this.
        throw new ConflictException('A company needs at least one owner');
      } else {
        // The last ACTIVE owner, within the cooldown: an account taken over
        // through its inbox must not hand the company over or close it.
        if (input.cooldownUntil && input.cooldownUntil > now) {
          const cooldownUntil = input.cooldownUntil.toISOString();
          throw new HttpException(
            {
              statusCode: HttpStatus.FORBIDDEN,
              message: `Leaving as the last owner is locked until ${cooldownUntil}: the account's password or phone number changed recently`,
              cooldownUntil: cooldownUntil, // for the app to show the date
            },
            HttpStatus.FORBIDDEN,
          );
        }
        const rows = await transaction.profile.findMany({
          where: {
            companyId: input.companyId,
            status: ProfileStatus.ACTIVE,
            deletedAt: null,
            id: { not: leaver.id },
            role: { code: { in: ['MANAGER', 'STAFF'] } },
          },
          select: {
            id: true,
            name: true,
            createdAt: true,
            roleId: true,
            role: { select: { code: true } },
          },
        });
        // the where guarantees a role; flatMap drops the impossible null for TypeScript
        const candidates = rows.flatMap((row) =>
          row.role
            ? [
                {
                  profileId: row.id,
                  name: row.name,
                  createdAt: row.createdAt,
                  roleId: row.roleId,
                  roleCode: row.role.code,
                },
              ]
            : [],
        );
        if (input.ownerSuccessorProfileId !== undefined) {
          // Only a candidate may take over: never someone pending, an owner,
          // someone of another company, or the leaver themselves.
          successor =
            candidates.find(
              (candidate) =>
                candidate.profileId === input.ownerSuccessorProfileId,
            ) ?? null;
          if (!successor) {
            throw new BadRequestException(
              'This person cannot take over as owner',
            );
          }
          picked = 'CHOSEN';
        } else {
          const pickedProfileId = pickSuccessor(candidates);
          successor =
            candidates.find(
              (candidate) => candidate.profileId === pickedProfileId,
            ) ?? null;
          closing = successor === null; // nobody left to lead
        }
      }
    }

    const historyRows: MembershipChangeInput[] = [];
    const events: LeaveOutcome['events'] = [];
    let newOwner: Successor | null = null;

    if (successor) {
      // The leaver names who took over; a system pick names nobody (null).
      const changedBy = picked === 'CHOSEN' ? input.actorProfileId : null;
      const ownerRole = await transaction.role.findUniqueOrThrow({
        where: { code: 'OWNER' },
      });
      // Guarded: still ACTIVE, still the role we read. Promoted, left or
      // removed a moment ago → nothing matches, count 0.
      const promoted = await transaction.profile.updateMany({
        where: {
          id: successor.profileId,
          companyId: input.companyId,
          roleId: successor.roleId,
          status: ProfileStatus.ACTIVE,
          deletedAt: null,
        },
        data: { roleId: ownerRole.id },
      });
      if (promoted.count === 0) {
        throw new ConflictException('This member was just changed; reload');
      }
      // Owners work in every branch: their assignments end, and the receipt
      // says which, one history row each.
      const endedForSuccessor =
        await transaction.profileBranch.updateManyAndReturn({
          where: { profileId: successor.profileId, deletedAt: null },
          data: { deletedAt: now, deletedByProfileId: changedBy },
          select: { companyStoreId: true },
        });
      const successorCornerIds: (string | null)[] =
        endedForSuccessor.length > 0
          ? endedForSuccessor.map((assignment) => assignment.companyStoreId)
          : [null]; // no branch: still one row, (role, none) → (OWNER, none)
      for (const cornerId of successorCornerIds) {
        historyRows.push({
          companyId: input.companyId,
          profileId: successor.profileId,
          reason:
            picked === 'CHOSEN'
              ? MembershipChangeReason.ROLE_CHANGED
              : MembershipChangeReason.AUTO_PROMOTED,
          fromRoleId: successor.roleId,
          toRoleId: ownerRole.id,
          fromCornerId: cornerId,
          toCornerId: null,
          changedByProfileId: changedBy,
        });
      }
      newOwner = {
        profileId: successor.profileId,
        name: successor.name,
        picked: picked,
      };
      const roleChanged: MemberRoleChangedEvent = {
        memberProfileId: successor.profileId,
        changedByProfileId: changedBy,
        toRoleCode: 'OWNER',
      };
      events.push({
        name: NotificationEvent.MEMBER_ROLE_CHANGED,
        payload: roleChanged,
      });
    }

    // Closing: the company and its branches first (the lock order is
    // company → branches → profiles → assignments).
    let closedCornerIds: string[] = [];
    let withdrawnCertificateKey: string | null = null;
    if (closing) {
      // The same write says whether it was ever approved, and names its file.
      const [closedCompany] = await transaction.company.updateManyAndReturn({
        where: { id: input.companyId, deletedAt: null },
        data: { deletedAt: now, deletedByProfileId: leaver.id },
        select: { approvedAt: true, certificateKey: true },
      });
      // Never approved: a withdrawn request, whose file nothing keeps.
      if (closedCompany !== undefined && closedCompany.approvedAt === null) {
        withdrawnCertificateKey = closedCompany.certificateKey;
      }
      const closedBranches = await transaction.companyStore.updateManyAndReturn(
        {
          where: { companyId: input.companyId, deletedAt: null },
          data: { deletedAt: now, deletedByProfileId: leaver.id },
          select: { id: true },
        },
      );
      closedCornerIds = closedBranches.map((branch) => branch.id);
    }

    // 4. The leaver: DEACTIVATED through a write guarded on the exact status
    // re-read above, which everything here was decided from. Not every change
    // takes the company lock (approving a join request doesn't), so one may
    // land between that read and this write: then nothing matches, count 0.
    // The role stays, for the record: owner counts already ask for ACTIVE.
    const deactivated = await transaction.profile.updateMany({
      where: {
        id: leaver.id,
        status: leaver.status,
        deletedAt: null,
      },
      data: { status: ProfileStatus.DEACTIVATED },
    });
    if (deactivated.count === 0) {
      throw new ConflictException('This member was just changed; reload');
    }

    if (closing) {
      // Everyone else still on the books (pending, suspended, rejected) goes
      // too, then every assignment in the closed branches ends.
      const othersClosed = await transaction.profile.updateManyAndReturn({
        where: {
          companyId: input.companyId,
          id: { not: leaver.id },
          deletedAt: null,
          status: { not: ProfileStatus.DEACTIVATED },
        },
        data: { status: ProfileStatus.DEACTIVATED },
        select: { id: true, roleId: true },
      });
      const endedInCompany =
        await transaction.profileBranch.updateManyAndReturn({
          where: { companyStoreId: { in: closedCornerIds }, deletedAt: null },
          data: { deletedAt: now, deletedByProfileId: leaver.id },
          select: { profileId: true, companyStoreId: true },
        });
      // 5. COMPANY_CLOSED rows for the leaver (unless pending: their history
      // hasn't started) and everyone else who had a role, one per ended
      // assignment.
      const closedPeople = [
        ...(isPending ? [] : [{ id: leaver.id, roleId: leaver.roleId }]),
        ...othersClosed.filter((person) => person.roleId !== null),
      ];
      for (const person of closedPeople) {
        const personCornerIds = endedInCompany
          .filter((assignment) => assignment.profileId === person.id)
          .map((assignment) => assignment.companyStoreId);
        const cornerIds: (string | null)[] =
          personCornerIds.length > 0 ? personCornerIds : [null];
        for (const cornerId of cornerIds) {
          historyRows.push({
            companyId: input.companyId,
            profileId: person.id,
            reason: MembershipChangeReason.COMPANY_CLOSED,
            fromRoleId: person.roleId,
            toRoleId: null,
            fromCornerId: cornerId,
            toCornerId: null,
            changedByProfileId: input.actorProfileId,
          });
        }
      }
      // nobody is left to tell
    } else if (!isPending) {
      // A pending leaver had no assignments and no history: only DEACTIVATED.
      const endedForLeaver =
        await transaction.profileBranch.updateManyAndReturn({
          where: { profileId: leaver.id, deletedAt: null },
          data: { deletedAt: now, deletedByProfileId: input.actorProfileId },
          select: { companyStoreId: true },
        });
      const leaverCornerIds = endedForLeaver.map(
        (assignment) => assignment.companyStoreId,
      );
      // 5. One row per ended assignment, (role, branch) → (none, none).
      const cornerIds: (string | null)[] =
        leaverCornerIds.length > 0 ? leaverCornerIds : [null];
      for (const cornerId of cornerIds) {
        historyRows.push({
          companyId: input.companyId,
          profileId: leaver.id,
          reason: MembershipChangeReason[input.reason],
          fromRoleId: leaver.roleId,
          toRoleId: null,
          fromCornerId: cornerId,
          toCornerId: null,
          changedByProfileId: input.actorProfileId,
        });
      }
      const left: MemberLeftEvent = {
        companyId: input.companyId,
        memberProfileId: leaver.id,
        memberName: leaver.name,
        cornerIds: leaverCornerIds,
        reason: input.reason,
        changedByProfileId: input.actorProfileId,
      };
      events.push({ name: NotificationEvent.MEMBER_LEFT, payload: left });
    }

    await this.history.record(transaction, historyRows);
    return {
      summary: { companyClosed: closing, newOwner: newOwner },
      events: events,
      withdrawnCertificateKey: withdrawnCertificateKey,
    };
  }

  /** Best-effort: the withdrawal is already committed; a stray file is only logged. */
  private async deleteCertificateQuietly(key: string): Promise<void> {
    try {
      await this.storage.deleteObject(key);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Could not delete the certificate ${key} of a withdrawn company: ${reason}`,
      );
    }
  }
}
