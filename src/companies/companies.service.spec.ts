import { Logger } from '@nestjs/common';
import { CompaniesService } from './companies.service';
import { AuthProfile } from '../auth/types/auth-profile';
import {
  MembershipChangeReason,
  ProfileStatus,
} from '../generated/prisma/enums';
import { NotificationEvent } from '../notifications/notification-events';
import type { StorageService } from '../storage/storage.service';

/** "Some Date": the moment a row was stamped isn't what these tests check. */
const ANY_DATE: unknown = expect.any(Date);

describe('CompaniesService', () => {
  let service: CompaniesService;
  let prisma: {
    company: {
      findFirst: jest.Mock;
      findUnique: jest.Mock;
      findMany: jest.Mock;
      updateMany: jest.Mock;
    };
    profile: { findFirst: jest.Mock; update: jest.Mock };
    $transaction: jest.Mock;
  };
  let tx: {
    company: { updateMany: jest.Mock };
    profile: { updateManyAndReturn: jest.Mock };
  };
  let history: { page: jest.Mock; record: jest.Mock };
  let eventEmitter: { emit: jest.Mock };
  let storage: { presignGetUrl: jest.Mock; deleteObject: jest.Mock };
  let warn: jest.SpyInstance;
  /** The order things happened in: the writes, the commit, the event. */
  let timeline: string[];

  const owner: AuthProfile = {
    id: 'owner-1',
    accountId: 'account-of-owner-1',
    companyId: 'company-1',
    roleId: 2,
    roleCode: 'OWNER',
    branchIds: [],
    status: ProfileStatus.ACTIVE,
  };
  // the platform admin belongs to no company
  const admin: AuthProfile = {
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
    tx = {
      company: {
        updateMany: jest.fn(() => {
          timeline.push('approve company');
          return Promise.resolve({ count: 1 });
        }),
      },
      profile: {
        updateManyAndReturn: jest.fn(() => {
          timeline.push('activate owner');
          return Promise.resolve([
            { id: 'owner-9', status: ProfileStatus.ACTIVE },
          ]);
        }),
      },
    };
    prisma = {
      company: {
        findFirst: jest.fn().mockResolvedValue({ joinCode: '48291307' }),
        // null = "no company uses this code" (the uniqueness check)
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      profile: {
        findFirst: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
      $transaction: jest.fn(async (work: (client: unknown) => unknown) => {
        const result = await work(tx);
        timeline.push('commit');
        return result;
      }),
    };
    history = {
      page: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
      record: jest.fn(() => {
        timeline.push('history');
        return Promise.resolve();
      }),
    };
    storage = {
      // presigning is local signing: a link per key, no network call
      presignGetUrl: jest.fn((key: string) =>
        Promise.resolve(`https://storage.test/${key}?signed`),
      ),
      deleteObject: jest.fn(() => {
        timeline.push('delete certificate');
        return Promise.resolve();
      }),
    };
    warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    eventEmitter = {
      emit: jest.fn(() => {
        timeline.push('emit');
        return true;
      }),
    };
    // constructor order: (prisma, history, eventEmitter, storage)
    service = new CompaniesService(
      prisma as any,
      history as any,
      eventEmitter as any,
      storage as unknown as StorageService,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('getJoinCode', () => {
    it("returns the caller's own company's code", async () => {
      await expect(service.getJoinCode(owner)).resolves.toEqual({
        joinCode: '48291307',
      });
      expect(prisma.company.findFirst).toHaveBeenCalledWith({
        where: { id: 'company-1', deletedAt: null },
        select: { joinCode: true },
      });
    });

    it('refuses a caller with no company (403) without querying', async () => {
      await expect(service.getJoinCode(admin)).rejects.toMatchObject({
        name: 'NotAllowedError',
        message: 'You do not belong to a company',
      });
      expect(prisma.company.findFirst).not.toHaveBeenCalled();
    });

    it('404s when the company is gone (deleted)', async () => {
      prisma.company.findFirst.mockResolvedValue(null);

      await expect(service.getJoinCode(owner)).rejects.toMatchObject({
        name: 'NotFoundError',
        message: 'Company not found',
      });
    });
  });

  describe('rotateJoinCode', () => {
    it("writes a fresh unused 8-digit code to the caller's own (non-deleted) company and returns it", async () => {
      const result = await service.rotateJoinCode(owner);

      expect(result.joinCode).toMatch(/^\d{8}$/);
      // the new code was checked against existing companies first
      expect(prisma.company.findUnique).toHaveBeenCalledWith({
        where: { joinCode: result.joinCode },
        select: { id: true },
      });
      expect(prisma.company.updateMany).toHaveBeenCalledWith({
        where: { id: 'company-1', deletedAt: null },
        data: { joinCode: result.joinCode }, // the response is exactly what was stored
      });
    });

    it('produces a new code on every rotation', async () => {
      const first = await service.rotateJoinCode(owner);
      const second = await service.rotateJoinCode(owner);

      expect(first.joinCode).not.toBe(second.joinCode);
    });

    it('refuses a caller with no company (403) without writing', async () => {
      await expect(service.rotateJoinCode(admin)).rejects.toMatchObject({
        name: 'NotAllowedError',
        message: 'You do not belong to a company',
      });
      expect(prisma.company.updateMany).not.toHaveBeenCalled();
    });

    it('404s when no row was updated (company deleted)', async () => {
      prisma.company.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.rotateJoinCode(owner)).rejects.toMatchObject({
        name: 'NotFoundError',
        message: 'Company not found',
      });
    });
  });

  // moved unchanged from users.service.spec.ts (2026-10-03)
  describe('approveCompany', () => {
    /** A company waiting for the admin, as the read returns it. */
    const waitingCompany = {
      id: 'company-9',
      approvedAt: null,
      deletedAt: null,
    };

    beforeEach(() => {
      prisma.company.findUnique.mockResolvedValue(waitingCompany);
    });

    it('only the platform admin reviews companies: an owner → 403 before any query, even holding companies.approve', async () => {
      await expect(
        service.approveCompany(owner, 'company-9'),
      ).rejects.toMatchObject({
        name: 'NotAllowedError',
        message: 'Only the platform admin can review companies',
      });
      expect(prisma.company.findUnique).not.toHaveBeenCalled();
    });

    it('no such company → 404, nothing written', async () => {
      prisma.company.findUnique.mockResolvedValue(null);

      await expect(
        service.approveCompany(admin, 'company-9'),
      ).rejects.toMatchObject({
        name: 'NotFoundError',
        message: 'Company not found',
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it.each([
      [
        'already approved',
        { approvedAt: new Date('2026-11-01T00:00:00.000Z'), deletedAt: null },
      ],
      [
        'refused, withdrawn or closed',
        { approvedAt: null, deletedAt: new Date('2026-11-02T00:00:00.000Z') },
      ],
    ])('%s → 400, nothing written', async (_label, state) => {
      prisma.company.findUnique.mockResolvedValue({
        ...waitingCompany,
        ...state,
      });

      await expect(
        service.approveCompany(admin, 'company-9'),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'This company is not waiting for approval',
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('one transaction: the guarded company write records approved_at, then the waiting owner becomes ACTIVE; then company.approved', async () => {
      await expect(service.approveCompany(admin, 'company-9')).resolves.toEqual(
        { id: 'owner-9', status: ProfileStatus.ACTIVE },
      );

      expect(prisma.company.findUnique).toHaveBeenCalledWith({
        where: { id: 'company-9' },
        select: { id: true, approvedAt: true, deletedAt: true },
      });
      // still waiting at the moment of writing: approved, refused or withdrawn
      // meanwhile → nothing matches
      expect(tx.company.updateMany).toHaveBeenCalledWith({
        where: { id: 'company-9', approvedAt: null, deletedAt: null },
        data: { approvedAt: ANY_DATE },
      });
      expect(tx.profile.updateManyAndReturn).toHaveBeenCalledWith({
        where: {
          companyId: 'company-9',
          role: { code: 'OWNER' },
          status: ProfileStatus.PENDING_APPROVAL,
        },
        data: { status: ProfileStatus.ACTIVE },
      });
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        NotificationEvent.COMPANY_APPROVED,
        { companyId: 'company-9', ownerProfileId: 'owner-9' },
      );
      expect(timeline).toEqual([
        'approve company',
        'activate owner',
        'commit',
        'emit',
      ]);
    });

    it('the company changed in between (the guarded write counts 0) → 409: the owner untouched, nothing announced', async () => {
      tx.company.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.approveCompany(admin, 'company-9'),
      ).rejects.toMatchObject({
        name: 'ConflictError',
        message: 'This company was just changed; reload',
      });
      expect(tx.profile.updateManyAndReturn).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('no owner is still waiting (they withdrew in between) → 409, nothing announced', async () => {
      tx.profile.updateManyAndReturn.mockResolvedValue([]);

      await expect(
        service.approveCompany(admin, 'company-9'),
      ).rejects.toMatchObject({
        name: 'ConflictError',
        message: 'This company was just changed; reload',
      });
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('listWaiting', () => {
    /** Waiting companies as the query returns them, oldest first. */
    const waitingRows = [
      {
        id: 'company-7',
        name: 'Seven Co',
        taxId: '777-77-77777',
        createdAt: new Date('2026-11-01T00:00:00.000Z'),
        certificateKey: 'companies/company-7/certificate.png',
        profiles: [{ name: 'Founder Seven' }],
      },
      {
        // from before certificates were required
        id: 'company-8',
        name: 'Eight Co',
        taxId: '888-88-88888',
        createdAt: new Date('2026-11-02T00:00:00.000Z'),
        certificateKey: null,
        profiles: [{ name: 'Founder Eight' }],
      },
    ];

    it('only the platform admin: an owner → 403 before any query', async () => {
      await expect(service.listWaiting(owner)).rejects.toMatchObject({
        name: 'NotAllowedError',
        message: 'Only the platform admin can review companies',
      });
      expect(prisma.company.findMany).not.toHaveBeenCalled();
    });

    it('waiting = not approved, not deleted; oldest first; the founder named in the same query', async () => {
      await service.listWaiting(admin);

      expect(prisma.company.findMany).toHaveBeenCalledWith({
        where: { approvedAt: null, deletedAt: null },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          name: true,
          taxId: true,
          createdAt: true,
          certificateKey: true,
          profiles: {
            where: { role: { code: 'OWNER' } },
            select: { name: true },
            take: 1,
          },
        },
      });
    });

    it('each row: a short-lived link to its certificate, or null for a company from before certificates', async () => {
      prisma.company.findMany.mockResolvedValue(waitingRows);

      await expect(service.listWaiting(admin)).resolves.toEqual([
        {
          id: 'company-7',
          name: 'Seven Co',
          taxId: '777-77-77777',
          ownerName: 'Founder Seven',
          createdAt: new Date('2026-11-01T00:00:00.000Z'),
          certificateUrl:
            'https://storage.test/companies/company-7/certificate.png?signed',
        },
        {
          id: 'company-8',
          name: 'Eight Co',
          taxId: '888-88-88888',
          ownerName: 'Founder Eight',
          createdAt: new Date('2026-11-02T00:00:00.000Z'),
          certificateUrl: null,
        },
      ]);
      expect(storage.presignGetUrl).toHaveBeenCalledTimes(1);
    });
  });

  describe('refuse', () => {
    /** A company waiting for the admin, as the read returns it. */
    const waitingCompany = {
      id: 'company-9',
      approvedAt: null,
      deletedAt: null,
      certificateKey: 'companies/company-9/certificate.pdf',
    };
    const REASON = '사업자등록번호가 입력하신 번호와 다릅니다.';

    beforeEach(() => {
      prisma.company.findUnique.mockResolvedValue(waitingCompany);
      tx.company.updateMany.mockImplementation(() => {
        timeline.push('refuse company');
        return Promise.resolve({ count: 1 });
      });
      tx.profile.updateManyAndReturn.mockImplementation(() => {
        timeline.push('reject owner');
        return Promise.resolve([
          { id: 'owner-9', status: ProfileStatus.REJECTED },
        ]);
      });
    });

    it('only the platform admin: an owner → 403 before any query', async () => {
      await expect(
        service.refuse(owner, 'company-9', {}),
      ).rejects.toMatchObject({
        name: 'NotAllowedError',
        message: 'Only the platform admin can review companies',
      });
      expect(prisma.company.findUnique).not.toHaveBeenCalled();
    });

    it('no such company → 404; one no longer waiting → 400; nothing written', async () => {
      prisma.company.findUnique.mockResolvedValueOnce(null);
      await expect(
        service.refuse(admin, 'company-9', {}),
      ).rejects.toMatchObject({
        name: 'NotFoundError',
        message: 'Company not found',
      });

      prisma.company.findUnique.mockResolvedValueOnce({
        ...waitingCompany,
        approvedAt: new Date('2026-11-01T00:00:00.000Z'),
      });
      await expect(
        service.refuse(admin, 'company-9', {}),
      ).rejects.toMatchObject({
        name: 'InvalidInputError',
        message: 'This company is not waiting for approval',
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('one transaction: the company deleted by the admin (still waiting), the owner REJECTED (still pending), a DECLINED row with the message; then the event; then the file deleted', async () => {
      await expect(
        service.refuse(admin, 'company-9', { reason: REASON }),
      ).resolves.toBeUndefined();

      expect(prisma.company.findUnique).toHaveBeenCalledWith({
        where: { id: 'company-9' },
        select: {
          id: true,
          approvedAt: true,
          deletedAt: true,
          certificateKey: true,
        },
      });
      expect(tx.company.updateMany).toHaveBeenCalledWith({
        where: { id: 'company-9', approvedAt: null, deletedAt: null },
        data: { deletedAt: ANY_DATE, deletedByProfileId: 'admin-1' },
      });
      expect(tx.profile.updateManyAndReturn).toHaveBeenCalledWith({
        where: {
          companyId: 'company-9',
          role: { code: 'OWNER' },
          status: ProfileStatus.PENDING_APPROVAL,
        },
        data: { status: ProfileStatus.REJECTED },
      });
      expect(history.record).toHaveBeenCalledWith(tx, [
        {
          companyId: 'company-9',
          profileId: 'owner-9',
          reason: MembershipChangeReason.DECLINED,
          fromRoleId: null,
          toRoleId: null,
          fromCornerId: null,
          toCornerId: null,
          changedByProfileId: 'admin-1',
          message: REASON,
        },
      ]);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        NotificationEvent.COMPANY_REFUSED,
        {
          companyId: 'company-9',
          ownerProfileId: 'owner-9',
          refusedByProfileId: 'admin-1',
          reason: REASON,
        },
      );
      expect(storage.deleteObject).toHaveBeenCalledWith(
        'companies/company-9/certificate.pdf',
      );
      expect(timeline).toEqual([
        'refuse company',
        'reject owner',
        'history',
        'commit',
        'emit',
        'delete certificate',
      ]);
    });

    it('without a message: the row and the event say null', async () => {
      await service.refuse(admin, 'company-9', {});

      expect(history.record).toHaveBeenCalledWith(tx, [
        expect.objectContaining({ message: null }),
      ]);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        NotificationEvent.COMPANY_REFUSED,
        expect.objectContaining({ reason: null }),
      );
    });

    it('the company changed in between (the guarded write counts 0) → 409: nothing else written, sent or deleted', async () => {
      tx.company.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.refuse(admin, 'company-9', {}),
      ).rejects.toMatchObject({
        name: 'ConflictError',
        message: 'This company was just changed; reload',
      });
      expect(tx.profile.updateManyAndReturn).not.toHaveBeenCalled();
      expect(history.record).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(storage.deleteObject).not.toHaveBeenCalled();
    });

    it('no owner is still waiting (they withdrew in between) → 409, nothing sent or deleted', async () => {
      tx.profile.updateManyAndReturn.mockResolvedValue([]);

      await expect(
        service.refuse(admin, 'company-9', {}),
      ).rejects.toMatchObject({
        name: 'ConflictError',
        message: 'This company was just changed; reload',
      });
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(storage.deleteObject).not.toHaveBeenCalled();
    });

    it('a company from before certificates has no file to delete', async () => {
      prisma.company.findUnique.mockResolvedValue({
        ...waitingCompany,
        certificateKey: null,
      });

      await service.refuse(admin, 'company-9', {});

      expect(storage.deleteObject).not.toHaveBeenCalled();
    });

    it('a failing delete is only logged: the refusal is already committed', async () => {
      storage.deleteObject.mockRejectedValue(new Error('storage down'));

      await expect(
        service.refuse(admin, 'company-9', {}),
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('companies/company-9/certificate.pdf'),
      );
    });
  });

  describe('listHistory', () => {
    const QUERY = { limit: 20 };
    const PAGE = { items: [], nextCursor: null };
    const manager: AuthProfile = {
      id: 'manager-1',
      accountId: 'account-of-manager-1',
      companyId: 'company-1',
      branchIds: ['corner-a'],
      roleId: 3,
      roleCode: 'MANAGER',
      status: ProfileStatus.ACTIVE,
    };
    const staff: AuthProfile = {
      id: 'staff-1',
      accountId: 'account-of-staff-1',
      companyId: 'company-1',
      branchIds: ['corner-a'],
      roleId: 4,
      roleCode: 'STAFF',
      status: ProfileStatus.ACTIVE,
    };

    beforeEach(() => {
      prisma.company.findFirst.mockResolvedValue({ id: 'company-1' });
      history.page.mockResolvedValue(PAGE);
    });

    it("an owner reads their own company's feed", async () => {
      await expect(
        service.listHistory(owner, 'company-1', QUERY),
      ).resolves.toBe(PAGE);

      expect(prisma.company.findFirst).toHaveBeenCalledWith({
        where: { id: 'company-1', deletedAt: null },
        select: { id: true },
      });
      expect(history.page).toHaveBeenCalledWith(
        { companyId: 'company-1' },
        QUERY,
      );
    });

    it("another company is 404 for an owner, not 403: we don't confirm it exists", async () => {
      await expect(
        service.listHistory(owner, 'company-2', QUERY),
      ).rejects.toMatchObject({
        name: 'NotFoundError',
        message: 'Company not found',
      });
      expect(history.page).not.toHaveBeenCalled();
    });

    it('the admin reads any company that exists', async () => {
      prisma.company.findFirst.mockResolvedValue({ id: 'company-2' });

      await service.listHistory(admin, 'company-2', QUERY);

      expect(prisma.company.findFirst).toHaveBeenCalledWith({
        where: { id: 'company-2', deletedAt: null },
        select: { id: true },
      });
      expect(history.page).toHaveBeenCalledWith(
        { companyId: 'company-2' },
        QUERY,
      );
    });

    it('a company that does not exist, or was closed, is 404 even for the admin', async () => {
      prisma.company.findFirst.mockResolvedValue(null);

      await expect(
        service.listHistory(admin, 'company-9', QUERY),
      ).rejects.toMatchObject({
        name: 'NotFoundError',
        message: 'Company not found',
      });
      await expect(
        service.listHistory(owner, 'company-1', QUERY),
      ).rejects.toMatchObject({
        name: 'NotFoundError',
        message: 'Company not found',
      });
      expect(history.page).not.toHaveBeenCalled();
    });

    it("managers and staff cannot read their own company's feed (403)", async () => {
      await expect(
        service.listHistory(manager, 'company-1', QUERY),
      ).rejects.toMatchObject({
        name: 'NotAllowedError',
        message: 'Only owners can read the company history',
      });
      await expect(
        service.listHistory(staff, 'company-1', QUERY),
      ).rejects.toMatchObject({
        name: 'NotAllowedError',
        message: 'Only owners can read the company history',
      });
      expect(history.page).not.toHaveBeenCalled();
    });

    it('a manager asking about another company gets 404: the 404 comes before the 403', async () => {
      await expect(
        service.listHistory(manager, 'company-2', QUERY),
      ).rejects.toMatchObject({
        name: 'NotFoundError',
        message: 'Company not found',
      });
    });
  });
});
