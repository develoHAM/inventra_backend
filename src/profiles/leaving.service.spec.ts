import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ConflictError } from '../common/errors/domain-errors';
import { LeavingService } from './leaving.service';
import type { LeaveOutcome } from './leaving.service';
import { PrismaService } from '../prisma/prisma.service';
import { MembershipHistoryService } from '../membership-history/membership-history.service';
import { OwnershipService } from '../authorization/ownership.service';
import { StorageService } from '../storage/storage.service';
import type { Prisma } from '../generated/prisma/client';
import type { AuthProfile } from '../auth/types/auth-profile';
import {
  MembershipChangeReason,
  ProfileStatus,
} from '../generated/prisma/enums';
import { NotificationEvent } from '../notifications/notification-events';

/** "Some Date": the moment a row was stamped isn't what these tests check. */
const ANY_DATE: unknown = expect.any(Date);

/**
 * UPL Co: owners Jisoo (and sometimes a co-owner), manager Lee, staff Kim
 * and Park. Park works in Branches A and B.
 */
describe('LeavingService', () => {
  let service: LeavingService;
  let tx: {
    account: { updateManyAndReturn: jest.Mock };
    company: { updateMany: jest.Mock; updateManyAndReturn: jest.Mock };
    companyStore: { updateManyAndReturn: jest.Mock };
    profile: {
      findFirst: jest.Mock;
      count: jest.Mock;
      findMany: jest.Mock;
      updateMany: jest.Mock;
      updateManyAndReturn: jest.Mock;
    };
    profileBranch: { updateManyAndReturn: jest.Mock };
    role: { findUniqueOrThrow: jest.Mock };
  };
  let prisma: {
    $transaction: jest.Mock;
    profile: { count: jest.Mock; findMany: jest.Mock; findFirst: jest.Mock };
  };
  let history: { record: jest.Mock };
  let eventEmitter: { emit: jest.Mock };
  let storage: { deleteObject: jest.Mock };
  let warn: jest.SpyInstance;
  /** The order things happened in: locks, reads, writes, the commit, events. */
  let timeline: string[];
  /** What closing the company returns: whether it was ever approved, and its file. */
  let closedCompanyRows: {
    approvedAt: Date | null;
    certificateKey: string | null;
  }[];
  /** The live assignments each person's assignments-ending statement ends. */
  let assignmentsOf: Record<string, { companyStoreId: string }[]>;
  /** What ending the closed branches' assignments returns. */
  let closedBranchAssignments: { profileId: string; companyStoreId: string }[];
  /** What leave's account lock returns: the live account and its cooldown. */
  let accountRows: { cooldownUntil: Date | null }[];
  /** What the re-read of the leaver returns, and what the candidates query returns. */
  let leaverRow: unknown;
  let candidateRows: unknown[];

  // The leaver as the re-read under the lock returns them.
  const park = {
    id: 'park',
    name: 'Park',
    roleId: 4,
    status: ProfileStatus.ACTIVE,
    role: { code: 'STAFF' },
  };
  const jisoo = {
    id: 'jisoo',
    name: 'Jisoo',
    roleId: 2,
    status: ProfileStatus.ACTIVE,
    role: { code: 'OWNER' },
  };
  // The owner candidates as their query returns them.
  const lee = {
    id: 'lee',
    name: 'Lee',
    createdAt: new Date('2026-05-01T00:00:00.000Z'),
    roleId: 3,
    role: { code: 'MANAGER' },
  };
  const kim = {
    id: 'kim',
    name: 'Kim',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    roleId: 4,
    role: { code: 'STAFF' },
  };

  const ownerCaller: AuthProfile = {
    id: 'jisoo',
    accountId: 'account-of-jisoo',
    companyId: 'company-1',
    roleId: 2,
    roleCode: 'OWNER',
    branchIds: [],
    status: ProfileStatus.ACTIVE,
  };
  const staffCaller: AuthProfile = {
    id: 'park',
    accountId: 'account-of-park',
    companyId: 'company-1',
    roleId: 4,
    roleCode: 'STAFF',
    branchIds: ['corner-a', 'corner-b'],
    status: ProfileStatus.ACTIVE,
  };
  const adminCaller: AuthProfile = {
    id: 'admin-1',
    accountId: 'account-of-admin-1',
    companyId: null,
    roleId: 1,
    roleCode: 'ADMIN',
    branchIds: [],
    status: ProfileStatus.ACTIVE,
  };

  beforeEach(() => {
    timeline = [];
    assignmentsOf = {
      park: [{ companyStoreId: 'corner-a' }, { companyStoreId: 'corner-b' }],
    };
    closedBranchAssignments = [];
    leaverRow = park;
    candidateRows = [];
    accountRows = [{ cooldownUntil: null }];
    // an approved company, with its certificate
    closedCompanyRows = [
      {
        approvedAt: new Date('2026-01-01T00:00:00.000Z'),
        certificateKey: 'companies/company-1/certificate.png',
      },
    ];
    tx = {
      account: {
        updateManyAndReturn: jest.fn(() => {
          timeline.push('lock account');
          return Promise.resolve(accountRows);
        }),
      },
      company: {
        updateMany: jest.fn(() => {
          timeline.push('lock company');
          return Promise.resolve({ count: 1 });
        }),
        updateManyAndReturn: jest.fn(() => {
          timeline.push('close company');
          return Promise.resolve(closedCompanyRows);
        }),
      },
      companyStore: {
        updateManyAndReturn: jest.fn(() => {
          timeline.push('close branches');
          return Promise.resolve([]);
        }),
      },
      profile: {
        findFirst: jest.fn(() => {
          timeline.push('read leaver');
          return Promise.resolve(leaverRow);
        }),
        count: jest.fn(() => {
          timeline.push('count owners');
          return Promise.resolve(0);
        }),
        findMany: jest.fn(() => {
          timeline.push('read candidates');
          return Promise.resolve(candidateRows);
        }),
        updateMany: jest.fn((args: { where: { id: string } }) => {
          timeline.push(`write ${args.where.id}`);
          return Promise.resolve({ count: 1 });
        }),
        updateManyAndReturn: jest.fn(() => {
          timeline.push('deactivate the rest');
          return Promise.resolve([]);
        }),
      },
      profileBranch: {
        updateManyAndReturn: jest.fn(
          (args: { where: { profileId?: string } }) => {
            const profileId = args.where.profileId;
            if (profileId === undefined) {
              timeline.push('end assignments of closed branches');
              return Promise.resolve(closedBranchAssignments);
            }
            timeline.push(`end assignments of ${profileId}`);
            return Promise.resolve(assignmentsOf[profileId] ?? []);
          },
        ),
      },
      role: {
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValue({ id: 2, code: 'OWNER' }),
      },
    };
    prisma = {
      $transaction: jest.fn(async (callback: (client: unknown) => unknown) => {
        const result = await callback(tx);
        timeline.push('commit');
        return result;
      }),
      profile: { count: jest.fn(), findMany: jest.fn(), findFirst: jest.fn() },
    };
    history = { record: jest.fn().mockResolvedValue(undefined) };
    eventEmitter = {
      emit: jest.fn(() => {
        timeline.push('emit');
        return true;
      }),
    };
    storage = {
      deleteObject: jest.fn(() => {
        timeline.push('delete certificate');
        return Promise.resolve();
      }),
    };
    warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    // constructor order: (prisma, history, eventEmitter, ownership, storage).
    // The real OwnershipService: it has no dependencies, and its scoping is
    // what the removal lookup relies on.
    service = new LeavingService(
      prisma as unknown as PrismaService,
      history as unknown as MembershipHistoryService,
      eventEmitter as unknown as EventEmitter2,
      new OwnershipService(),
      storage as unknown as StorageService,
    );
  });

  /** Run the shared procedure inside the fake transaction. */
  const leaveInTransaction = (input: {
    profileId: string;
    companyId: string;
    actorProfileId: string;
    reason: 'LEFT_COMPANY' | 'REMOVED' | 'ACCOUNT_DELETED';
    ownerSuccessorProfileId?: string;
    expectedStatus?: ProfileStatus;
    cooldownUntil?: Date | null;
  }) =>
    service.leaveInTransaction(
      tx as unknown as Prisma.TransactionClient,
      input,
    );

  describe('leaveInTransaction: staff or a manager', () => {
    it('locks the company row before anything else, then re-reads the leaver under the lock', async () => {
      await leaveInTransaction({
        profileId: 'park',
        companyId: 'company-1',
        actorProfileId: 'park',
        reason: 'LEFT_COMPANY',
      });

      expect(tx.company.updateMany).toHaveBeenNthCalledWith(1, {
        where: { id: 'company-1' },
        data: { updatedAt: ANY_DATE },
      });
      expect(tx.profile.findFirst).toHaveBeenCalledWith({
        where: { id: 'park', companyId: 'company-1', deletedAt: null },
        select: {
          id: true,
          name: true,
          roleId: true,
          status: true,
          role: { select: { code: true } },
        },
      });
      expect(timeline).toEqual([
        'lock company',
        'read leaver',
        'write park',
        'end assignments of park',
      ]);
    });

    it('deactivates them with a write guarded on the exact status re-read, then ends their live assignments, stamped with the actor', async () => {
      await leaveInTransaction({
        profileId: 'park',
        companyId: 'company-1',
        actorProfileId: 'park',
        reason: 'LEFT_COMPANY',
      });

      expect(tx.profile.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'park',
          status: ProfileStatus.ACTIVE, // what everything below was decided from
          deletedAt: null,
        },
        data: { status: ProfileStatus.DEACTIVATED },
      });
      expect(tx.profileBranch.updateManyAndReturn).toHaveBeenCalledWith({
        where: { profileId: 'park', deletedAt: null },
        data: { deletedAt: ANY_DATE, deletedByProfileId: 'park' },
        select: { companyStoreId: true },
      });
    });

    it('writes one LEFT_COMPANY row per ended assignment: (STAFF, A) and (STAFF, B) → (none, none)', async () => {
      await leaveInTransaction({
        profileId: 'park',
        companyId: 'company-1',
        actorProfileId: 'park',
        reason: 'LEFT_COMPANY',
      });

      expect(history.record).toHaveBeenCalledWith(tx, [
        {
          companyId: 'company-1',
          profileId: 'park',
          reason: MembershipChangeReason.LEFT_COMPANY,
          fromRoleId: 4,
          toRoleId: null,
          fromCornerId: 'corner-a',
          toCornerId: null,
          changedByProfileId: 'park',
        },
        {
          companyId: 'company-1',
          profileId: 'park',
          reason: MembershipChangeReason.LEFT_COMPANY,
          fromRoleId: 4,
          toRoleId: null,
          fromCornerId: 'corner-b',
          toCornerId: null,
          changedByProfileId: 'park',
        },
      ]);
    });

    it('someone with no branch gets one row: (STAFF, none) → (none, none)', async () => {
      assignmentsOf.park = [];

      await leaveInTransaction({
        profileId: 'park',
        companyId: 'company-1',
        actorProfileId: 'park',
        reason: 'LEFT_COMPANY',
      });

      expect(history.record).toHaveBeenCalledWith(tx, [
        {
          companyId: 'company-1',
          profileId: 'park',
          reason: MembershipChangeReason.LEFT_COMPANY,
          fromRoleId: 4,
          toRoleId: null,
          fromCornerId: null,
          toCornerId: null,
          changedByProfileId: 'park',
        },
      ]);
    });

    it('returns member.left with the branches that just ended, and promotes nobody', async () => {
      const outcome = await leaveInTransaction({
        profileId: 'park',
        companyId: 'company-1',
        actorProfileId: 'park',
        reason: 'LEFT_COMPANY',
      });

      expect(outcome).toEqual({
        summary: { companyClosed: false, newOwner: null },
        events: [
          {
            name: NotificationEvent.MEMBER_LEFT,
            payload: {
              companyId: 'company-1',
              memberProfileId: 'park',
              memberName: 'Park',
              cornerIds: ['corner-a', 'corner-b'],
              reason: 'LEFT_COMPANY',
              changedByProfileId: 'park',
            },
          },
        ],
        withdrawnCertificateKey: null, // nothing closed, nothing withdrawn
      });
      expect(tx.profile.count).not.toHaveBeenCalled();
      expect(tx.role.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it("a branch's only manager leaving promotes nobody: owners cover the branch", async () => {
      leaverRow = {
        id: 'lee',
        name: 'Lee',
        roleId: 3,
        status: ProfileStatus.ACTIVE,
        role: { code: 'MANAGER' },
      };
      assignmentsOf.lee = [{ companyStoreId: 'corner-a' }];

      const outcome = await leaveInTransaction({
        profileId: 'lee',
        companyId: 'company-1',
        actorProfileId: 'lee',
        reason: 'LEFT_COMPANY',
      });

      expect(outcome.summary.newOwner).toBeNull();
      expect(tx.profile.count).not.toHaveBeenCalled();
      expect(tx.profile.findMany).not.toHaveBeenCalled();
      expect(tx.profile.updateMany).toHaveBeenCalledTimes(1); // only the leaver
    });

    it.each([
      ['LEFT_COMPANY', [ProfileStatus.ACTIVE, ProfileStatus.PENDING_APPROVAL]],
      ['REMOVED', [ProfileStatus.ACTIVE, ProfileStatus.SUSPENDED]],
      [
        'ACCOUNT_DELETED',
        [
          ProfileStatus.PENDING_APPROVAL,
          ProfileStatus.ACTIVE,
          ProfileStatus.SUSPENDED,
          ProfileStatus.REJECTED,
        ],
      ],
    ] as const)(
      // Which statuses a way out accepts is checked on the re-read; the write
      // then guards on exactly the status found, never on the whole list.
      '%s goes ahead from %j, its write guarded on exactly the status re-read',
      async (reason, allowedStatuses) => {
        for (const status of allowedStatuses) {
          leaverRow = { ...park, status: status };

          await leaveInTransaction({
            profileId: 'park',
            companyId: 'company-1',
            actorProfileId: 'park',
            reason: reason,
          });

          expect(tx.profile.updateMany).toHaveBeenLastCalledWith(
            expect.objectContaining({
              where: { id: 'park', status: status, deletedAt: null },
            }),
          );
        }
      },
    );

    it('a removal names the remover as the actor: changed_by, deleted_by, and in the event', async () => {
      const outcome = await leaveInTransaction({
        profileId: 'park',
        companyId: 'company-1',
        actorProfileId: 'jisoo',
        reason: 'REMOVED',
      });

      expect(tx.profileBranch.updateManyAndReturn).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { deletedAt: ANY_DATE, deletedByProfileId: 'jisoo' },
        }),
      );
      expect(history.record).toHaveBeenCalledWith(tx, [
        expect.objectContaining({
          reason: MembershipChangeReason.REMOVED,
          changedByProfileId: 'jisoo',
        }),
        expect.objectContaining({
          reason: MembershipChangeReason.REMOVED,
          changedByProfileId: 'jisoo',
        }),
      ]);
      expect(outcome.events).toEqual([
        {
          name: NotificationEvent.MEMBER_LEFT,
          payload: expect.objectContaining({
            reason: 'REMOVED',
            changedByProfileId: 'jisoo',
          }) as unknown,
        },
      ]);
    });

    it('409 when the guarded write finds them changed: nothing recorded', async () => {
      tx.profile.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        leaveInTransaction({
          profileId: 'park',
          companyId: 'company-1',
          actorProfileId: 'park',
          reason: 'LEFT_COMPANY',
        }),
      ).rejects.toMatchObject({
        name: 'ConflictError',
        message: 'This member was just changed; reload',
      });
      expect(history.record).not.toHaveBeenCalled();
    });

    it.each([
      ['gone (another company, or deleted)', null],
      [
        'in a status this way out does not allow (SUSPENDED, leaving)',
        { ...park, status: ProfileStatus.SUSPENDED },
      ],
      [
        'already gone (DEACTIVATED)',
        { ...park, status: ProfileStatus.DEACTIVATED },
      ],
    ])('409 when the re-read finds them %s', async (_label, row) => {
      leaverRow = row;

      await expect(
        leaveInTransaction({
          profileId: 'park',
          companyId: 'company-1',
          actorProfileId: 'park',
          reason: 'LEFT_COMPANY',
        }),
      ).rejects.toMatchObject({
        name: 'ConflictError',
        message: 'This member was just changed; reload',
      });
      expect(tx.profile.updateMany).not.toHaveBeenCalled();
    });

    it('a non-owner naming an owner successor is 400: nothing to succeed', async () => {
      await expect(
        leaveInTransaction({
          profileId: 'park',
          companyId: 'company-1',
          actorProfileId: 'park',
          reason: 'LEFT_COMPANY',
          ownerSuccessorProfileId: 'kim',
        }),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'No owner successor is needed',
      });
      expect(tx.profile.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('leaveInTransaction: an owner', () => {
    beforeEach(() => {
      leaverRow = jisoo;
      candidateRows = [lee, kim];
      assignmentsOf.lee = [{ companyStoreId: 'corner-a' }];
    });

    it('counts the other ACTIVE owners under the lock', async () => {
      await leaveInTransaction({
        profileId: 'jisoo',
        companyId: 'company-1',
        actorProfileId: 'jisoo',
        reason: 'LEFT_COMPANY',
      });

      expect(tx.profile.count).toHaveBeenCalledWith({
        where: {
          companyId: 'company-1',
          id: { not: 'jisoo' },
          role: { code: 'OWNER' },
          status: ProfileStatus.ACTIVE,
          deletedAt: null,
        },
      });
      expect(timeline.indexOf('count owners')).toBeGreaterThan(
        timeline.indexOf('lock company'),
      );
    });

    describe('with another ACTIVE owner', () => {
      beforeEach(() => {
        tx.profile.count.mockResolvedValue(1);
      });

      it('nobody is promoted: one (OWNER, none) row and member.left', async () => {
        const outcome = await leaveInTransaction({
          profileId: 'jisoo',
          companyId: 'company-1',
          actorProfileId: 'jisoo',
          reason: 'LEFT_COMPANY',
        });

        expect(tx.profile.findMany).not.toHaveBeenCalled();
        expect(tx.role.findUniqueOrThrow).not.toHaveBeenCalled();
        expect(history.record).toHaveBeenCalledWith(tx, [
          {
            companyId: 'company-1',
            profileId: 'jisoo',
            reason: MembershipChangeReason.LEFT_COMPANY,
            fromRoleId: 2,
            toRoleId: null,
            fromCornerId: null,
            toCornerId: null,
            changedByProfileId: 'jisoo',
          },
        ]);
        expect(outcome.summary).toEqual({
          companyClosed: false,
          newOwner: null,
        });
        expect(outcome.events.map((event) => event.name)).toEqual([
          NotificationEvent.MEMBER_LEFT,
        ]);
      });

      it('naming a successor anyway is 400: nothing written', async () => {
        await expect(
          leaveInTransaction({
            profileId: 'jisoo',
            companyId: 'company-1',
            actorProfileId: 'jisoo',
            reason: 'LEFT_COMPANY',
            ownerSuccessorProfileId: 'lee',
          }),
        ).rejects.toMatchObject({
          name: 'InvalidInputError',
          message: 'No owner successor is needed',
        });
        expect(tx.profile.updateMany).not.toHaveBeenCalled();
      });

      it('the admin removes the owner: one REMOVED (OWNER, none) row by the admin, and member.left', async () => {
        const outcome = await leaveInTransaction({
          profileId: 'jisoo',
          companyId: 'company-1',
          actorProfileId: 'admin-1',
          reason: 'REMOVED',
        });

        expect(tx.profile.findMany).not.toHaveBeenCalled();
        expect(history.record).toHaveBeenCalledWith(tx, [
          {
            companyId: 'company-1',
            profileId: 'jisoo',
            reason: MembershipChangeReason.REMOVED,
            fromRoleId: 2,
            toRoleId: null,
            fromCornerId: null,
            toCornerId: null,
            changedByProfileId: 'admin-1',
          },
        ]);
        expect(outcome.summary).toEqual({
          companyClosed: false,
          newOwner: null,
        });
        expect(outcome.events.map((event) => event.name)).toEqual([
          NotificationEvent.MEMBER_LEFT,
        ]);
      });
    });

    describe('the last ACTIVE owner', () => {
      it('a removal never hands the company over or closes it: 409 after the count, nothing written', async () => {
        await expect(
          leaveInTransaction({
            profileId: 'jisoo',
            companyId: 'company-1',
            actorProfileId: 'admin-1',
            reason: 'REMOVED',
          }),
        ).rejects.toMatchObject({
          name: 'ConflictError',
          message: 'A company needs at least one owner',
        });
        expect(timeline).toEqual([
          'lock company',
          'read leaver',
          'count owners',
        ]);
        expect(tx.profile.findMany).not.toHaveBeenCalled();
        expect(tx.profile.updateMany).not.toHaveBeenCalled();
        expect(history.record).not.toHaveBeenCalled();
      });

      it('reads the candidates: the ACTIVE managers and staff of the company, not the leaver', async () => {
        await leaveInTransaction({
          profileId: 'jisoo',
          companyId: 'company-1',
          actorProfileId: 'jisoo',
          reason: 'LEFT_COMPANY',
        });

        expect(tx.profile.findMany).toHaveBeenCalledWith({
          where: {
            companyId: 'company-1',
            status: ProfileStatus.ACTIVE,
            deletedAt: null,
            id: { not: 'jisoo' },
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
      });

      it('a named successor becomes OWNER through a guarded write, before the leaver goes', async () => {
        const outcome = await leaveInTransaction({
          profileId: 'jisoo',
          companyId: 'company-1',
          actorProfileId: 'jisoo',
          reason: 'LEFT_COMPANY',
          ownerSuccessorProfileId: 'kim',
        });

        expect(tx.role.findUniqueOrThrow).toHaveBeenCalledWith({
          where: { code: 'OWNER' },
        });
        expect(tx.profile.updateMany).toHaveBeenNthCalledWith(1, {
          where: {
            id: 'kim',
            companyId: 'company-1',
            roleId: 4,
            status: ProfileStatus.ACTIVE,
            deletedAt: null,
          },
          data: { roleId: 2 },
        });
        expect(timeline).toEqual([
          'lock company',
          'read leaver',
          'count owners',
          'read candidates',
          'write kim',
          'end assignments of kim',
          'write jisoo',
          'end assignments of jisoo',
        ]);
        expect(outcome.summary).toEqual({
          companyClosed: false,
          newOwner: { profileId: 'kim', name: 'Kim', picked: 'CHOSEN' },
        });
      });

      it('the named successor: ROLE_CHANGED by the leaver, their assignments ended by the leaver, member.roleChanged', async () => {
        assignmentsOf.kim = [{ companyStoreId: 'corner-b' }];

        const outcome = await leaveInTransaction({
          profileId: 'jisoo',
          companyId: 'company-1',
          actorProfileId: 'jisoo',
          reason: 'LEFT_COMPANY',
          ownerSuccessorProfileId: 'kim',
        });

        expect(tx.profileBranch.updateManyAndReturn).toHaveBeenCalledWith({
          where: { profileId: 'kim', deletedAt: null },
          data: { deletedAt: ANY_DATE, deletedByProfileId: 'jisoo' },
          select: { companyStoreId: true },
        });
        expect(history.record).toHaveBeenCalledWith(tx, [
          {
            companyId: 'company-1',
            profileId: 'kim',
            reason: MembershipChangeReason.ROLE_CHANGED,
            fromRoleId: 4,
            toRoleId: 2,
            fromCornerId: 'corner-b',
            toCornerId: null,
            changedByProfileId: 'jisoo',
          },
          {
            companyId: 'company-1',
            profileId: 'jisoo',
            reason: MembershipChangeReason.LEFT_COMPANY,
            fromRoleId: 2,
            toRoleId: null,
            fromCornerId: null,
            toCornerId: null,
            changedByProfileId: 'jisoo',
          },
        ]);
        expect(outcome.events).toEqual([
          {
            name: NotificationEvent.MEMBER_ROLE_CHANGED,
            payload: {
              memberProfileId: 'kim',
              changedByProfileId: 'jisoo',
              toRoleCode: 'OWNER',
            },
          },
          {
            name: NotificationEvent.MEMBER_LEFT,
            payload: {
              companyId: 'company-1',
              memberProfileId: 'jisoo',
              memberName: 'Jisoo',
              cornerIds: [],
              reason: 'LEFT_COMPANY',
              changedByProfileId: 'jisoo',
            },
          },
        ]);
      });

      it('none named: pickSuccessor picks the manager over earlier staff; AUTO_PROMOTED by nobody', async () => {
        const outcome = await leaveInTransaction({
          profileId: 'jisoo',
          companyId: 'company-1',
          actorProfileId: 'jisoo',
          reason: 'LEFT_COMPANY',
        });

        expect(tx.profile.updateMany).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            where: expect.objectContaining({ id: 'lee', roleId: 3 }) as unknown,
          }),
        );
        // the system chose: nobody's name goes on the change
        expect(tx.profileBranch.updateManyAndReturn).toHaveBeenCalledWith({
          where: { profileId: 'lee', deletedAt: null },
          data: { deletedAt: ANY_DATE, deletedByProfileId: null },
          select: { companyStoreId: true },
        });
        expect(history.record).toHaveBeenCalledWith(tx, [
          {
            companyId: 'company-1',
            profileId: 'lee',
            reason: MembershipChangeReason.AUTO_PROMOTED,
            fromRoleId: 3,
            toRoleId: 2,
            fromCornerId: 'corner-a',
            toCornerId: null,
            changedByProfileId: null,
          },
          expect.objectContaining({
            profileId: 'jisoo',
            reason: MembershipChangeReason.LEFT_COMPANY,
          }),
        ]);
        expect(outcome.summary.newOwner).toEqual({
          profileId: 'lee',
          name: 'Lee',
          picked: 'AUTO',
        });
        expect(outcome.events[0]).toEqual({
          name: NotificationEvent.MEMBER_ROLE_CHANGED,
          payload: {
            memberProfileId: 'lee',
            changedByProfileId: null,
            toRoleCode: 'OWNER',
          },
        });
      });

      it('409 when the successor changed meanwhile: the leaver stays', async () => {
        tx.profile.updateMany.mockResolvedValueOnce({ count: 0 });

        await expect(
          leaveInTransaction({
            profileId: 'jisoo',
            companyId: 'company-1',
            actorProfileId: 'jisoo',
            reason: 'LEFT_COMPANY',
            ownerSuccessorProfileId: 'kim',
          }),
        ).rejects.toMatchObject({
          name: 'ConflictError',
          message: 'This member was just changed; reload',
        });
        expect(tx.profile.updateMany).toHaveBeenCalledTimes(1); // the leaver is never written
        expect(history.record).not.toHaveBeenCalled();
      });

      it.each([
        [
          'someone who is not a candidate (pending, an owner, of another company)',
          'stranger',
        ],
        ['the leaver themselves', 'jisoo'],
      ])('400 for %s, and nothing is written', async (_label, successorId) => {
        await expect(
          leaveInTransaction({
            profileId: 'jisoo',
            companyId: 'company-1',
            actorProfileId: 'jisoo',
            reason: 'LEFT_COMPANY',
            ownerSuccessorProfileId: successorId,
          }),
        ).rejects.toMatchObject({
          name: 'InvalidInputError',
          message: 'This person cannot take over as owner',
        });
        expect(tx.profile.updateMany).not.toHaveBeenCalled();
        expect(history.record).not.toHaveBeenCalled();
      });
    });
  });

  describe('leaveInTransaction: the cooldown (the 7 days after a password reset or a number change)', () => {
    const windowAhead = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    const windowPassed = new Date(Date.now() - 60 * 1000);

    beforeEach(() => {
      leaverRow = jisoo;
      candidateRows = [lee, kim];
      assignmentsOf.lee = [{ companyStoreId: 'corner-a' }];
    });

    it('the last ACTIVE owner, the window ahead → 403 with the date, after the owner count and before any successor is read or anything written', async () => {
      const refusal = await leaveInTransaction({
        profileId: 'jisoo',
        companyId: 'company-1',
        actorProfileId: 'jisoo',
        reason: 'LEFT_COMPANY',
        expectedStatus: ProfileStatus.ACTIVE,
        cooldownUntil: windowAhead,
      })
        .then(() => null)
        .catch((error: unknown) => error);

      expect(refusal).toMatchObject({
        name: 'CooldownActiveError',
        message: `Leaving as the last owner is locked until ${windowAhead.toISOString()}: the account's password or phone number changed recently`,
        cooldownUntil: windowAhead,
      });
      expect(timeline).toEqual(['lock company', 'read leaver', 'count owners']);
      expect(tx.profile.findMany).not.toHaveBeenCalled();
      expect(tx.profile.updateMany).not.toHaveBeenCalled();
      expect(history.record).not.toHaveBeenCalled();
    });

    it('naming a successor does not get past it: 403, nobody promoted', async () => {
      await expect(
        leaveInTransaction({
          profileId: 'jisoo',
          companyId: 'company-1',
          actorProfileId: 'jisoo',
          reason: 'LEFT_COMPANY',
          ownerSuccessorProfileId: 'lee',
          expectedStatus: ProfileStatus.ACTIVE,
          cooldownUntil: windowAhead,
        }),
      ).rejects.toMatchObject({
        name: 'CooldownActiveError',
        message: `Leaving as the last owner is locked until ${windowAhead.toISOString()}: the account's password or phone number changed recently`,
        cooldownUntil: windowAhead,
      });
      expect(tx.role.findUniqueOrThrow).not.toHaveBeenCalled();
      expect(tx.profile.updateMany).not.toHaveBeenCalled();
    });

    it('the window has passed → the last owner leaves as usual (a successor takes over)', async () => {
      const outcome = await leaveInTransaction({
        profileId: 'jisoo',
        companyId: 'company-1',
        actorProfileId: 'jisoo',
        reason: 'LEFT_COMPANY',
        expectedStatus: ProfileStatus.ACTIVE,
        cooldownUntil: windowPassed,
      });

      expect(tx.profile.findMany).toHaveBeenCalled();
      expect(outcome.summary.companyClosed).toBe(false);
      expect(outcome.summary.newOwner).not.toBeNull();
    });

    it('another ACTIVE owner remains → allowed in the window: nothing changes hands', async () => {
      tx.profile.count.mockResolvedValue(1);

      const outcome = await leaveInTransaction({
        profileId: 'jisoo',
        companyId: 'company-1',
        actorProfileId: 'jisoo',
        reason: 'LEFT_COMPANY',
        expectedStatus: ProfileStatus.ACTIVE,
        cooldownUntil: windowAhead,
      });

      expect(outcome.summary).toEqual({ companyClosed: false, newOwner: null });
    });

    it('staff leaving → allowed in the window (only an owner is ever refused)', async () => {
      leaverRow = park;

      await expect(
        leaveInTransaction({
          profileId: 'park',
          companyId: 'company-1',
          actorProfileId: 'park',
          reason: 'LEFT_COMPANY',
          expectedStatus: ProfileStatus.ACTIVE,
          cooldownUntil: windowAhead,
        }),
      ).resolves.toMatchObject({
        summary: { companyClosed: false, newOwner: null },
      });
    });

    it('a waiting founder withdrawing → allowed in the window (a never-approved company has nothing to protect)', async () => {
      leaverRow = {
        id: 'founder',
        name: 'Founder',
        roleId: 2,
        status: ProfileStatus.PENDING_APPROVAL,
        role: { code: 'OWNER' },
      };
      closedCompanyRows = [
        {
          approvedAt: null,
          certificateKey: 'companies/company-1/certificate.png',
        },
      ];

      const outcome = await leaveInTransaction({
        profileId: 'founder',
        companyId: 'company-1',
        actorProfileId: 'founder',
        reason: 'LEFT_COMPANY',
        expectedStatus: ProfileStatus.PENDING_APPROVAL,
        cooldownUntil: windowAhead,
      });

      expect(outcome.summary.companyClosed).toBe(true);
    });
  });

  describe('leaveInTransaction: closing the company', () => {
    beforeEach(() => {
      // the last ACTIVE owner, and no ACTIVE member to take over
      leaverRow = jisoo;
      candidateRows = [];
      tx.companyStore.updateManyAndReturn.mockImplementation(() => {
        timeline.push('close branches');
        return Promise.resolve([{ id: 'corner-a' }, { id: 'corner-b' }]);
      });
      // a suspended manager and a waiting newcomer are still on the books
      tx.profile.updateManyAndReturn.mockImplementation(() => {
        timeline.push('deactivate the rest');
        return Promise.resolve([
          { id: 'suspended-lee', roleId: 3 },
          { id: 'waiting-newcomer', roleId: null },
        ]);
      });
      closedBranchAssignments = [
        { profileId: 'suspended-lee', companyStoreId: 'corner-a' },
      ];
    });

    it('soft-deletes the company, its branches and their assignments, stamped with the leaver', async () => {
      await leaveInTransaction({
        profileId: 'jisoo',
        companyId: 'company-1',
        actorProfileId: 'jisoo',
        reason: 'LEFT_COMPANY',
      });

      // the same write says whether it was ever approved, and names its file
      expect(tx.company.updateManyAndReturn).toHaveBeenCalledWith({
        where: { id: 'company-1', deletedAt: null },
        data: { deletedAt: ANY_DATE, deletedByProfileId: 'jisoo' },
        select: { approvedAt: true, certificateKey: true },
      });
      expect(tx.companyStore.updateManyAndReturn).toHaveBeenCalledWith({
        where: { companyId: 'company-1', deletedAt: null },
        data: { deletedAt: ANY_DATE, deletedByProfileId: 'jisoo' },
        select: { id: true },
      });
      expect(tx.profileBranch.updateManyAndReturn).toHaveBeenCalledWith({
        where: {
          companyStoreId: { in: ['corner-a', 'corner-b'] },
          deletedAt: null,
        },
        data: { deletedAt: ANY_DATE, deletedByProfileId: 'jisoo' },
        select: { profileId: true, companyStoreId: true },
      });
    });

    it('deactivates the leaver (guarded) and every other live profile of the company', async () => {
      await leaveInTransaction({
        profileId: 'jisoo',
        companyId: 'company-1',
        actorProfileId: 'jisoo',
        reason: 'LEFT_COMPANY',
      });

      expect(tx.profile.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'jisoo' }) as unknown,
          data: { status: ProfileStatus.DEACTIVATED },
        }),
      );
      expect(tx.profile.updateManyAndReturn).toHaveBeenCalledWith({
        where: {
          companyId: 'company-1',
          id: { not: 'jisoo' },
          deletedAt: null,
          status: { not: ProfileStatus.DEACTIVATED },
        },
        data: { status: ProfileStatus.DEACTIVATED },
        select: { id: true, roleId: true },
      });
    });

    it('takes its locks in the usual order: company, branches, profiles, then assignments', async () => {
      await leaveInTransaction({
        profileId: 'jisoo',
        companyId: 'company-1',
        actorProfileId: 'jisoo',
        reason: 'LEFT_COMPANY',
      });

      expect(timeline).toEqual([
        'lock company',
        'read leaver',
        'count owners',
        'read candidates',
        'close company',
        'close branches',
        'write jisoo',
        'deactivate the rest',
        'end assignments of closed branches',
      ]);
    });

    it('COMPANY_CLOSED rows for the leaver and everyone else who had a role, one per ended assignment', async () => {
      await leaveInTransaction({
        profileId: 'jisoo',
        companyId: 'company-1',
        actorProfileId: 'jisoo',
        reason: 'LEFT_COMPANY',
      });

      expect(history.record).toHaveBeenCalledWith(tx, [
        {
          companyId: 'company-1',
          profileId: 'jisoo',
          reason: MembershipChangeReason.COMPANY_CLOSED,
          fromRoleId: 2,
          toRoleId: null,
          fromCornerId: null,
          toCornerId: null,
          changedByProfileId: 'jisoo',
        },
        {
          companyId: 'company-1',
          profileId: 'suspended-lee',
          reason: MembershipChangeReason.COMPANY_CLOSED,
          fromRoleId: 3,
          toRoleId: null,
          fromCornerId: 'corner-a',
          toCornerId: null,
          changedByProfileId: 'jisoo',
        },
      ]);
    });

    it('says the company closed, and tells nobody: nobody is left; an approved company keeps its certificate', async () => {
      const outcome = await leaveInTransaction({
        profileId: 'jisoo',
        companyId: 'company-1',
        actorProfileId: 'jisoo',
        reason: 'LEFT_COMPANY',
      });

      expect(outcome).toEqual({
        summary: { companyClosed: true, newOwner: null },
        events: [],
        withdrawnCertificateKey: null, // approved: the file stays, as the tax ID does
      });
      expect(tx.role.findUniqueOrThrow).not.toHaveBeenCalled();
    });
  });

  describe('leaveInTransaction: a pending leaver', () => {
    it('a waiting newcomer only becomes DEACTIVATED: no assignments, no history, no events', async () => {
      leaverRow = {
        id: 'newcomer',
        name: 'Newcomer',
        roleId: null,
        status: ProfileStatus.PENDING_APPROVAL,
        role: null,
      };

      const outcome = await leaveInTransaction({
        profileId: 'newcomer',
        companyId: 'company-1',
        actorProfileId: 'newcomer',
        reason: 'LEFT_COMPANY',
      });

      expect(timeline).toEqual([
        'lock company',
        'read leaver',
        'write newcomer',
      ]);
      // record([]) is a no-op (MembershipHistoryService), so check the rows
      const rowsWritten = history.record.mock.calls.flatMap(
        (call: unknown[]) => call[1] as unknown[],
      );
      expect(rowsWritten).toEqual([]);
      expect(outcome).toEqual({
        summary: { companyClosed: false, newOwner: null },
        events: [],
        withdrawnCertificateKey: null,
      });
    });

    it('a waiting newcomer: the write is guarded on PENDING_APPROVAL, so an approval landing between the read and the write matches nothing', async () => {
      leaverRow = {
        id: 'newcomer',
        name: 'Newcomer',
        roleId: null,
        status: ProfileStatus.PENDING_APPROVAL,
        role: null,
      };

      await leaveInTransaction({
        profileId: 'newcomer',
        companyId: 'company-1',
        actorProfileId: 'newcomer',
        reason: 'LEFT_COMPANY',
      });

      // Never "ACTIVE or PENDING_APPROVAL": an ACTIVE row would match that,
      // and be deactivated as a withdrawal (no history, its branch left on).
      expect(tx.profile.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'newcomer',
          status: ProfileStatus.PENDING_APPROVAL,
          deletedAt: null,
        },
        data: { status: ProfileStatus.DEACTIVATED },
      });
    });

    describe('a pending owner withdraws their waiting company', () => {
      beforeEach(() => {
        leaverRow = {
          id: 'founder',
          name: 'Founder',
          roleId: 2,
          status: ProfileStatus.PENDING_APPROVAL,
          role: { code: 'OWNER' },
        };
        // never approved, with its certificate
        closedCompanyRows = [
          {
            approvedAt: null,
            certificateKey: 'companies/company-1/certificate.png',
          },
        ];
      });

      it('it closes, with no row for them', async () => {
        const outcome = await leaveInTransaction({
          profileId: 'founder',
          companyId: 'company-1',
          actorProfileId: 'founder',
          reason: 'LEFT_COMPANY',
        });

        expect(tx.profile.count).not.toHaveBeenCalled(); // not an ACTIVE owner
        expect(timeline).toContain('close company');
        const rowsWritten = history.record.mock.calls.flatMap(
          (call: unknown[]) => call[1] as unknown[],
        );
        expect(rowsWritten).toEqual([]);
        expect(outcome.summary).toEqual({
          companyClosed: true,
          newOwner: null,
        });
        expect(outcome.events).toEqual([]);
      });

      it('names its certificate, for the caller to delete after the commit: never approved, so nothing keeps it', async () => {
        const outcome = await leaveInTransaction({
          profileId: 'founder',
          companyId: 'company-1',
          actorProfileId: 'founder',
          reason: 'LEFT_COMPANY',
        });

        expect(outcome.withdrawnCertificateKey).toBe(
          'companies/company-1/certificate.png',
        );
        expect(storage.deleteObject).not.toHaveBeenCalled(); // not before the commit
      });

      it('a company from before certificates (no file) → null', async () => {
        closedCompanyRows = [{ approvedAt: null, certificateKey: null }];

        const outcome = await leaveInTransaction({
          profileId: 'founder',
          companyId: 'company-1',
          actorProfileId: 'founder',
          reason: 'LEFT_COMPANY',
        });

        expect(outcome.withdrawnCertificateKey).toBeNull();
      });
    });
  });

  describe('leaveInTransaction: the status they asked from (expectedStatus)', () => {
    const founder = {
      id: 'founder',
      name: 'Founder',
      roleId: 2,
      status: ProfileStatus.PENDING_APPROVAL,
      role: { code: 'OWNER' },
    };

    it('the re-read status differs (the admin approved the founder a moment ago) → 409: nothing written, nothing closed', async () => {
      leaverRow = { ...founder, status: ProfileStatus.ACTIVE };

      await expect(
        leaveInTransaction({
          profileId: 'founder',
          companyId: 'company-1',
          actorProfileId: 'founder',
          reason: 'LEFT_COMPANY',
          expectedStatus: ProfileStatus.PENDING_APPROVAL,
        }),
      ).rejects.toMatchObject({
        name: 'ConflictError',
        message: 'This member was just changed; reload',
      });
      expect(timeline).toEqual(['lock company', 'read leaver']);
      expect(history.record).not.toHaveBeenCalled();
    });

    it('a join request approved a moment ago → 409, never "an approved member leaves"', async () => {
      leaverRow = {
        id: 'newcomer',
        name: 'Newcomer',
        roleId: 4,
        status: ProfileStatus.ACTIVE,
        role: { code: 'STAFF' },
      };

      await expect(
        leaveInTransaction({
          profileId: 'newcomer',
          companyId: 'company-1',
          actorProfileId: 'newcomer',
          reason: 'LEFT_COMPANY',
          expectedStatus: ProfileStatus.PENDING_APPROVAL,
        }),
      ).rejects.toMatchObject({
        name: 'ConflictError',
        message: 'This member was just changed; reload',
      });
      expect(tx.profile.updateMany).not.toHaveBeenCalled();
    });

    it('the same status → it goes ahead: the waiting company is withdrawn', async () => {
      leaverRow = founder;
      closedCompanyRows = [{ approvedAt: null, certificateKey: null }];

      const outcome = await leaveInTransaction({
        profileId: 'founder',
        companyId: 'company-1',
        actorProfileId: 'founder',
        reason: 'LEFT_COMPANY',
        expectedStatus: ProfileStatus.PENDING_APPROVAL,
      });

      expect(outcome.summary.companyClosed).toBe(true);
    });
  });

  describe('leave', () => {
    const OUTCOME: LeaveOutcome = {
      summary: {
        companyClosed: false,
        newOwner: { profileId: 'lee', name: 'Lee', picked: 'CHOSEN' },
      },
      events: [
        {
          name: NotificationEvent.MEMBER_ROLE_CHANGED,
          payload: { memberProfileId: 'lee' },
        },
        {
          name: NotificationEvent.MEMBER_LEFT,
          payload: { memberProfileId: 'jisoo' },
        },
      ],
      withdrawnCertificateKey: null,
    };

    it('runs the procedure for the caller, as the actor, and sends its events only after the commit', async () => {
      const procedure = jest
        .spyOn(service, 'leaveInTransaction')
        .mockImplementation(() => {
          timeline.push('procedure');
          return Promise.resolve(OUTCOME);
        });

      await expect(
        service.leave(ownerCaller, { ownerSuccessorProfileId: 'lee' }),
      ).resolves.toEqual(OUTCOME.summary);

      expect(procedure).toHaveBeenCalledWith(tx, {
        profileId: 'jisoo',
        companyId: 'company-1',
        actorProfileId: 'jisoo',
        reason: 'LEFT_COMPANY',
        ownerSuccessorProfileId: 'lee',
        // leaving is only ever from ACTIVE, checked again under the lock
        expectedStatus: ProfileStatus.ACTIVE,
        cooldownUntil: null, // no reset or number change lately
      });
      expect(eventEmitter.emit).toHaveBeenNthCalledWith(
        1,
        NotificationEvent.MEMBER_ROLE_CHANGED,
        { memberProfileId: 'lee' },
      );
      expect(eventEmitter.emit).toHaveBeenNthCalledWith(
        2,
        NotificationEvent.MEMBER_LEFT,
        { memberProfileId: 'jisoo' },
      );
      expect(timeline).toEqual([
        'lock account',
        'procedure',
        'commit',
        'emit',
        'emit',
      ]);
    });

    it("locks the caller's live account first (account → company, the order deletion uses), reading its cooldown", async () => {
      jest.spyOn(service, 'leaveInTransaction').mockResolvedValue(OUTCOME);

      await service.leave(ownerCaller, {});

      expect(tx.account.updateManyAndReturn).toHaveBeenCalledWith({
        where: { id: 'account-of-jisoo', deletedAt: null },
        data: { updatedAt: ANY_DATE },
        select: { cooldownUntil: true },
      });
    });

    it('hands the cooldown read under the lock to the procedure, which decides (only it knows, under the company lock, whether this is the last owner)', async () => {
      const windowAhead = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
      accountRows = [{ cooldownUntil: windowAhead }];
      const procedure = jest
        .spyOn(service, 'leaveInTransaction')
        .mockResolvedValue(OUTCOME);

      await service.leave(ownerCaller, {});

      expect(procedure).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ cooldownUntil: windowAhead }),
      );
    });

    it('deleted meanwhile (the lock matches nothing) → 401: the procedure never runs, nothing sent', async () => {
      accountRows = [];
      const procedure = jest
        .spyOn(service, 'leaveInTransaction')
        .mockResolvedValue(OUTCOME);

      await expect(service.leave(ownerCaller, {})).rejects.toMatchObject({
        name: 'UnauthenticatedError',
        message: '',
      });
      expect(procedure).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('a waiting caller → 400: a waiting request is withdrawn, never left; nothing runs', async () => {
      const waiting: AuthProfile = {
        ...staffCaller,
        status: ProfileStatus.PENDING_APPROVAL,
      };

      await expect(service.leave(waiting, {})).rejects.toMatchObject({
        name: 'InvalidInputError',
        message:
          'To withdraw a waiting request, use POST /profiles/me/withdraw',
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('null means nobody named, the same as leaving the field out: the system picks', async () => {
      const procedure = jest
        .spyOn(service, 'leaveInTransaction')
        .mockResolvedValue(OUTCOME);

      await service.leave(ownerCaller, { ownerSuccessorProfileId: null });

      expect(procedure).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ ownerSuccessorProfileId: undefined }),
      );
    });

    it('sends nothing when the procedure throws (the transaction rolled back)', async () => {
      jest
        .spyOn(service, 'leaveInTransaction')
        .mockRejectedValue(
          new ConflictError('This member was just changed; reload'),
        );

      await expect(service.leave(staffCaller, {})).rejects.toMatchObject({
        name: 'ConflictError',
        message: 'This member was just changed; reload',
      });
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('the platform admin has no company to leave (403)', async () => {
      await expect(service.leave(adminCaller, {})).rejects.toMatchObject({
        name: 'NotAllowedError',
        message: 'The platform admin has no company to leave',
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('withdraw', () => {
    // A waiting founder: their company request, still waiting for the admin.
    const waitingFounder: AuthProfile = {
      ...ownerCaller,
      status: ProfileStatus.PENDING_APPROVAL,
    };
    // Their withdrawal: the company closed, never approved, its file named.
    const WITHDRAWAL_OUTCOME: LeaveOutcome = {
      summary: { companyClosed: true, newOwner: null },
      events: [],
      withdrawnCertificateKey: 'companies/company-1/certificate.png',
    };

    it('runs the procedure for the caller, only ever from PENDING_APPROVAL, then deletes the certificate after the commit', async () => {
      const procedure = jest
        .spyOn(service, 'leaveInTransaction')
        .mockImplementation(() => {
          timeline.push('procedure');
          return Promise.resolve(WITHDRAWAL_OUTCOME);
        });

      await expect(service.withdraw(waitingFounder)).resolves.toBeUndefined();

      // The intent is the endpoint's, not a guess from a status read earlier:
      // approved a moment ago → the procedure's re-read finds ACTIVE → 409.
      expect(procedure).toHaveBeenCalledWith(tx, {
        profileId: 'jisoo',
        companyId: 'company-1',
        actorProfileId: 'jisoo',
        reason: 'LEFT_COMPANY',
        expectedStatus: ProfileStatus.PENDING_APPROVAL,
      });
      expect(storage.deleteObject).toHaveBeenCalledWith(
        'companies/company-1/certificate.png',
      );
      expect(timeline).toEqual(['procedure', 'commit', 'delete certificate']);
    });

    it('a join request has no file: nothing deleted', async () => {
      jest.spyOn(service, 'leaveInTransaction').mockResolvedValue({
        summary: { companyClosed: false, newOwner: null },
        events: [],
        withdrawnCertificateKey: null,
      });

      await service.withdraw({
        ...staffCaller,
        status: ProfileStatus.PENDING_APPROVAL,
      });

      expect(storage.deleteObject).not.toHaveBeenCalled();
    });

    it('approved a moment ago (the procedure answers 409): nothing sent, nothing deleted', async () => {
      jest
        .spyOn(service, 'leaveInTransaction')
        .mockRejectedValue(
          new ConflictError('This member was just changed; reload'),
        );

      await expect(service.withdraw(waitingFounder)).rejects.toMatchObject({
        name: 'ConflictError',
        message: 'This member was just changed; reload',
      });
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(storage.deleteObject).not.toHaveBeenCalled();
    });

    it('a failing delete is only logged: the withdrawal is already committed', async () => {
      jest
        .spyOn(service, 'leaveInTransaction')
        .mockResolvedValue(WITHDRAWAL_OUTCOME);
      storage.deleteObject.mockRejectedValue(new Error('storage down'));

      await expect(service.withdraw(waitingFounder)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('companies/company-1/certificate.png'),
      );
    });

    it('the platform admin has no request to withdraw (403)', async () => {
      await expect(service.withdraw(adminCaller)).rejects.toMatchObject({
        name: 'NotAllowedError',
        message: 'The platform admin has no request to withdraw',
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    // The target as the removal lookup returns them.
    const leeTarget = {
      id: 'lee',
      companyId: 'company-1',
      status: ProfileStatus.ACTIVE,
      role: { code: 'MANAGER' },
    };
    const managerCaller: AuthProfile = {
      id: 'lee',
      accountId: 'account-of-lee',
      companyId: 'company-1',
      roleId: 3,
      roleCode: 'MANAGER',
      branchIds: ['corner-a'],
      status: ProfileStatus.ACTIVE,
    };
    const REMOVAL_OUTCOME: LeaveOutcome = {
      summary: { companyClosed: false, newOwner: null },
      events: [
        {
          name: NotificationEvent.MEMBER_LEFT,
          payload: { memberProfileId: 'lee', reason: 'REMOVED' },
        },
      ],
      withdrawnCertificateKey: null, // a removal never closes a company
    };

    it('runs the procedure as a removal by the caller, then tells the removed person and the rest, only after the commit', async () => {
      prisma.profile.findFirst.mockResolvedValue(leeTarget);
      const procedure = jest
        .spyOn(service, 'leaveInTransaction')
        .mockImplementation(() => {
          timeline.push('procedure');
          return Promise.resolve(REMOVAL_OUTCOME);
        });

      await expect(service.remove(ownerCaller, 'lee')).resolves.toBeUndefined();

      expect(prisma.profile.findFirst).toHaveBeenCalledWith({
        where: { id: 'lee', companyId: 'company-1', deletedAt: null },
        select: {
          id: true,
          companyId: true,
          status: true,
          role: { select: { code: true } },
        },
      });
      expect(procedure).toHaveBeenCalledWith(tx, {
        profileId: 'lee',
        companyId: 'company-1',
        actorProfileId: 'jisoo',
        reason: 'REMOVED',
      });
      expect(eventEmitter.emit).toHaveBeenNthCalledWith(
        1,
        NotificationEvent.MEMBER_REMOVED,
        {
          companyId: 'company-1',
          memberProfileId: 'lee',
          removedByProfileId: 'jisoo',
        },
      );
      expect(eventEmitter.emit).toHaveBeenNthCalledWith(
        2,
        NotificationEvent.MEMBER_LEFT,
        { memberProfileId: 'lee', reason: 'REMOVED' },
      );
      expect(timeline).toEqual(['procedure', 'commit', 'emit', 'emit']);
    });

    it("the admin reaches any company: an unscoped lookup, and the procedure runs in the target's company", async () => {
      prisma.profile.findFirst.mockResolvedValue({
        id: 'jisoo',
        companyId: 'company-1',
        status: ProfileStatus.ACTIVE,
        role: { code: 'OWNER' },
      });
      const procedure = jest
        .spyOn(service, 'leaveInTransaction')
        .mockResolvedValue(REMOVAL_OUTCOME);

      await service.remove(adminCaller, 'jisoo');

      expect(prisma.profile.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'jisoo', deletedAt: null } }),
      );
      expect(procedure).toHaveBeenCalledWith(tx, {
        profileId: 'jisoo',
        companyId: 'company-1',
        actorProfileId: 'admin-1',
        reason: 'REMOVED',
      });
    });

    it('a SUSPENDED member can be removed: still a member, only blocked', async () => {
      prisma.profile.findFirst.mockResolvedValue({
        ...leeTarget,
        status: ProfileStatus.SUSPENDED,
      });
      const procedure = jest
        .spyOn(service, 'leaveInTransaction')
        .mockResolvedValue(REMOVAL_OUTCOME);

      await service.remove(ownerCaller, 'lee');

      expect(procedure).toHaveBeenCalled();
    });

    it('only owners and the admin: a personal grant gets a manager past the guard, not past this (403)', async () => {
      await expect(service.remove(managerCaller, 'park')).rejects.toMatchObject(
        {
          name: 'NotAllowedError',
          message: 'Only owners and the admin can remove members',
        },
      );
      expect(prisma.profile.findFirst).not.toHaveBeenCalled();
    });

    it('removing yourself is leaving, not removal (400)', async () => {
      await expect(service.remove(ownerCaller, 'jisoo')).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'To leave, use POST /profiles/me/leave',
      });
      expect(prisma.profile.findFirst).not.toHaveBeenCalled();
    });

    it.each([
      ['nobody, or someone in another company', null],
      [
        'a profile with no company (the platform admin)',
        { ...leeTarget, companyId: null },
      ],
    ])('404 for %s', async (_label, row) => {
      prisma.profile.findFirst.mockResolvedValue(row);

      await expect(service.remove(ownerCaller, 'lee')).rejects.toMatchObject({
        name: 'NotFoundError',
        message: 'Member not found',
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('an owner cannot remove an owner (403)', async () => {
      prisma.profile.findFirst.mockResolvedValue({
        ...leeTarget,
        role: { code: 'OWNER' },
      });

      await expect(service.remove(ownerCaller, 'lee')).rejects.toMatchObject({
        name: 'NotAllowedError',
        message: 'Owners cannot remove an owner',
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it.each([
      [
        'a waiting request (PENDING_APPROVAL)',
        ProfileStatus.PENDING_APPROVAL,
        null,
      ],
      [
        'someone already gone (DEACTIVATED)',
        ProfileStatus.DEACTIVATED,
        { code: 'STAFF' },
      ],
      ['a rejected request (REJECTED)', ProfileStatus.REJECTED, null],
    ])(
      'only ACTIVE or SUSPENDED members: %s is 400',
      async (_label, status, role) => {
        prisma.profile.findFirst.mockResolvedValue({
          ...leeTarget,
          status: status,
          role: role,
        });

        await expect(service.remove(ownerCaller, 'lee')).rejects.toMatchObject({
          name: 'InvalidInputError',
          message: 'Only active members can be removed',
        });
        expect(prisma.$transaction).not.toHaveBeenCalled();
      },
    );

    it('sends nothing when the procedure throws (the transaction rolled back)', async () => {
      prisma.profile.findFirst.mockResolvedValue(leeTarget);
      jest
        .spyOn(service, 'leaveInTransaction')
        .mockRejectedValue(
          new ConflictError('A company needs at least one owner'),
        );

      await expect(service.remove(adminCaller, 'lee')).rejects.toMatchObject({
        name: 'ConflictError',
        message: 'A company needs at least one owner',
      });
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('preview', () => {
    it('staff need no successor, and the company stays', async () => {
      await expect(service.preview(staffCaller)).resolves.toEqual({
        companyWillClose: false,
        owner: null,
      });
      expect(prisma.profile.count).not.toHaveBeenCalled();
    });

    it("a pending owner's leaving withdraws their waiting company", async () => {
      await expect(
        service.preview({
          ...ownerCaller,
          id: 'founder',
          status: ProfileStatus.PENDING_APPROVAL,
        }),
      ).resolves.toEqual({ companyWillClose: true, owner: null });
    });

    it('an owner with a co-owner needs no successor', async () => {
      prisma.profile.count.mockResolvedValue(1);

      await expect(service.preview(ownerCaller)).resolves.toEqual({
        companyWillClose: false,
        owner: { successorNeeded: false, candidates: [], defaultPick: null },
      });
      expect(prisma.profile.count).toHaveBeenCalledWith({
        where: {
          companyId: 'company-1',
          id: { not: 'jisoo' },
          role: { code: 'OWNER' },
          status: ProfileStatus.ACTIVE,
          deletedAt: null,
        },
      });
      expect(prisma.profile.findMany).not.toHaveBeenCalled();
    });

    it('the last owner sees the candidates, oldest first, and who the system would pick', async () => {
      prisma.profile.count.mockResolvedValue(0);
      prisma.profile.findMany.mockResolvedValue([kim, lee]);

      await expect(service.preview(ownerCaller)).resolves.toEqual({
        companyWillClose: false,
        owner: {
          successorNeeded: true,
          candidates: [
            { profileId: 'kim', name: 'Kim', role: 'STAFF' },
            { profileId: 'lee', name: 'Lee', role: 'MANAGER' },
          ],
          defaultPick: 'lee', // managers first
        },
      });
      expect(prisma.profile.findMany).toHaveBeenCalledWith({
        where: {
          companyId: 'company-1',
          status: ProfileStatus.ACTIVE,
          deletedAt: null,
          id: { not: 'jisoo' },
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
    });

    it('a lone owner: the company would close', async () => {
      prisma.profile.count.mockResolvedValue(0);
      prisma.profile.findMany.mockResolvedValue([]);

      await expect(service.preview(ownerCaller)).resolves.toEqual({
        companyWillClose: true,
        owner: { successorNeeded: true, candidates: [], defaultPick: null },
      });
    });

    it('the platform admin has no company to leave (403)', async () => {
      await expect(service.preview(adminCaller)).rejects.toMatchObject({
        name: 'NotAllowedError',
        message: 'The platform admin has no company to leave',
      });
    });
  });
});
