import { AccountsService } from './accounts.service';
import type { Prisma } from '../generated/prisma/client';
import {
  MembershipChangeReason,
  ProfileStatus,
} from '../generated/prisma/enums';

describe('AccountsService', () => {
  let service: AccountsService;
  let prisma: { profile: { findFirst: jest.Mock; findMany: jest.Mock } };
  let transaction: {
    account: { create: jest.Mock };
    phoneClaim: { createMany: jest.Mock; deleteMany: jest.Mock };
  };
  let storage: { presignGetUrl: jest.Mock };
  /** The mock transaction, typed as the client the service expects. */
  const client = () => transaction as unknown as Prisma.TransactionClient;

  /** A profile as findProfileToOpen selects it. */
  const profile = (id: string, changes: Record<string, unknown> = {}) => ({
    id: id,
    status: ProfileStatus.ACTIVE,
    companyId: 'company-1',
    roleId: 4,
    ...changes,
  });

  beforeEach(() => {
    prisma = {
      profile: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    transaction = {
      account: {
        create: jest.fn().mockResolvedValue({ id: 'account-1' }),
      },
      phoneClaim: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    storage = {
      presignGetUrl: jest
        .fn()
        .mockImplementation((key: string) =>
          Promise.resolve(`https://signed/${key}`),
        ),
    };
    service = new AccountsService(prisma as any, storage as any);
  });

  describe('createAccount', () => {
    it('inserts the account and returns its id (the number is claimed separately: phone_claims decides)', async () => {
      await expect(
        service.createAccount(client(), '01012345678'),
      ).resolves.toBe('account-1');

      expect(transaction.account.create).toHaveBeenCalledWith({
        data: { phone: '01012345678' },
        select: { id: true },
      });
    });
  });

  describe('claimPhone', () => {
    it('inserts the claim with ON CONFLICT DO NOTHING: one row in → true', async () => {
      await expect(
        service.claimPhone(client(), 'account-1', '01012345678'),
      ).resolves.toBe(true);

      expect(transaction.phoneClaim.createMany).toHaveBeenCalledWith({
        data: [{ phone: '01012345678', accountId: 'account-1' }],
        skipDuplicates: true,
      });
    });

    it('another live account holds the number (nothing inserted) → false, for the caller to answer 409', async () => {
      transaction.phoneClaim.createMany.mockResolvedValue({ count: 0 });

      await expect(
        service.claimPhone(client(), 'account-1', '01012345678'),
      ).resolves.toBe(false);
    });
  });

  describe('releasePhone', () => {
    it("deletes this account's claim on that number, and only its own", async () => {
      await service.releasePhone(client(), 'account-1', '01012345678');

      expect(transaction.phoneClaim.deleteMany).toHaveBeenCalledWith({
        where: { phone: '01012345678', accountId: 'account-1' },
      });
    });
  });

  describe('findProfileToOpen', () => {
    it('opens the preferred profile when it is still openable and belongs to the account', async () => {
      prisma.profile.findFirst.mockResolvedValueOnce(profile('profile-2'));

      await expect(
        service.findProfileToOpen('account-1', 'profile-2'),
      ).resolves.toEqual(profile('profile-2'));

      expect(prisma.profile.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.profile.findFirst).toHaveBeenCalledWith({
        where: {
          id: 'profile-2',
          // openable: this account's, not deleted, ACTIVE or PENDING_APPROVAL
          accountId: 'account-1',
          deletedAt: null,
          status: {
            in: [ProfileStatus.PENDING_APPROVAL, ProfileStatus.ACTIVE],
          },
        },
        select: { id: true, status: true, companyId: true, roleId: true },
      });
    });

    it('a preferred profile that is left, suspended, deleted or another account’s → the newest openable one instead', async () => {
      prisma.profile.findFirst
        .mockResolvedValueOnce(null) // the preferred one didn't match "openable, this account"
        .mockResolvedValueOnce(profile('profile-3'));

      await expect(
        service.findProfileToOpen('account-1', 'profile-2'),
      ).resolves.toEqual(profile('profile-3'));

      expect(prisma.profile.findFirst).toHaveBeenLastCalledWith({
        where: {
          // openable: this account's, not deleted, ACTIVE or PENDING_APPROVAL
          accountId: 'account-1',
          deletedAt: null,
          status: {
            in: [ProfileStatus.PENDING_APPROVAL, ProfileStatus.ACTIVE],
          },
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, status: true, companyId: true, roleId: true },
      });
    });

    it('no preferred profile → straight to the newest openable one', async () => {
      prisma.profile.findFirst.mockResolvedValueOnce(profile('profile-3'));

      await expect(
        service.findProfileToOpen('account-1', null),
      ).resolves.toEqual(profile('profile-3'));

      expect(prisma.profile.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.profile.findFirst).toHaveBeenCalledWith({
        where: {
          // openable: this account's, not deleted, ACTIVE or PENDING_APPROVAL
          accountId: 'account-1',
          deletedAt: null,
          status: {
            in: [ProfileStatus.PENDING_APPROVAL, ProfileStatus.ACTIVE],
          },
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true, status: true, companyId: true, roleId: true },
      });
    });

    it('nothing openable at all → null', async () => {
      await expect(
        service.findProfileToOpen('account-1', 'profile-2'),
      ).resolves.toBeNull();
    });
  });
  describe('findOpenableProfile', () => {
    it("returns the profile when it is this account's and openable", async () => {
      prisma.profile.findFirst.mockResolvedValueOnce(profile('profile-2'));

      await expect(
        service.findOpenableProfile('account-1', 'profile-2'),
      ).resolves.toEqual(profile('profile-2'));

      // one query: the id AND every "openable" rule, so a miss is a miss for any reason
      expect(prisma.profile.findFirst).toHaveBeenCalledWith({
        where: {
          id: 'profile-2',
          // openable: this account's, not deleted, ACTIVE or PENDING_APPROVAL
          accountId: 'account-1',
          deletedAt: null,
          status: {
            in: [ProfileStatus.PENDING_APPROVAL, ProfileStatus.ACTIVE],
          },
        },
        select: { id: true, status: true, companyId: true, roleId: true },
      });
    });

    it("another account's profile, or one left, suspended or deleted → null (the caller decides 404)", async () => {
      await expect(
        service.findOpenableProfile('account-1', 'profile-of-someone-else'),
      ).resolves.toBeNull();
    });
  });

  describe('listCompanies (the company dropdown)', () => {
    /** A profile row as listCompanies selects it. */
    const companyRow = (id: string, changes: Record<string, unknown> = {}) => ({
      id: id,
      status: ProfileStatus.ACTIVE,
      name: '김알바',
      profileImageUrl: null,
      role: { code: 'STAFF', name: 'Staff' },
      company: { id: 'company-1', name: '카페 A' },
      ...changes,
    });

    it('lists only openable profiles of the account, oldest first', async () => {
      await service.listCompanies('account-1');

      expect(prisma.profile.findMany).toHaveBeenCalledWith({
        where: {
          // openable: this account's, not deleted, ACTIVE or PENDING_APPROVAL
          accountId: 'account-1',
          deletedAt: null,
          status: {
            in: [ProfileStatus.PENDING_APPROVAL, ProfileStatus.ACTIVE],
          },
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
    });

    it('returns each as a CompanyProfileView, with role and company', async () => {
      prisma.profile.findMany.mockResolvedValue([
        companyRow('profile-1'),
        companyRow('profile-2', {
          status: ProfileStatus.PENDING_APPROVAL,
          role: null, // a join request: no role until approved
          company: { id: 'company-2', name: '편의점 B' },
        }),
      ]);

      await expect(service.listCompanies('account-1')).resolves.toEqual([
        {
          profileId: 'profile-1',
          status: ProfileStatus.ACTIVE,
          name: '김알바',
          profileImageUrl: null,
          role: { code: 'STAFF', name: 'Staff' },
          company: { id: 'company-1', name: '카페 A' },
        },
        {
          profileId: 'profile-2',
          status: ProfileStatus.PENDING_APPROVAL,
          name: '김알바',
          profileImageUrl: null,
          role: null,
          company: { id: 'company-2', name: '편의점 B' },
        },
      ]);
    });

    it('presigns a stored photo key (the bucket is private); no photo → null, no presign', async () => {
      prisma.profile.findMany.mockResolvedValue([
        companyRow('profile-1', {
          profileImageUrl: 'profiles/profile-1/avatar.png',
        }),
        companyRow('profile-2'),
      ]);

      const [withPhoto, withoutPhoto] =
        await service.listCompanies('account-1');

      expect(withPhoto.profileImageUrl).toBe(
        'https://signed/profiles/profile-1/avatar.png',
      );
      expect(withoutPhoto.profileImageUrl).toBeNull();
      expect(storage.presignGetUrl).toHaveBeenCalledTimes(1);
    });

    it('nothing openable → an empty list', async () => {
      await expect(service.listCompanies('account-1')).resolves.toEqual([]);
    });
  });

  describe('listRequests (GET /me/requests)', () => {
    /** A profile row as listRequests selects it: by default, a waiting join request. */
    const requestRow = (id: string, changes: Record<string, unknown> = {}) => ({
      id: id,
      status: ProfileStatus.PENDING_APPROVAL,
      role: null, // a join request: no role until approved
      company: { id: 'company-1', name: '카페 A' },
      membershipChanges: [], // no decision yet
      ...changes,
    });
    const declinedAt = new Date('2026-12-01T09:00:00.000Z');

    it("reads the account's waiting and declined requests, newest first, each with its latest DECLINED row", async () => {
      await service.listRequests('account-1');

      expect(prisma.profile.findMany).toHaveBeenCalledWith({
        where: {
          accountId: 'account-1',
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
          membershipChanges: {
            where: { reason: MembershipChangeReason.DECLINED },
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { createdAt: true, message: true },
          },
        },
      });
    });

    it('a waiting join request: kind join, WAITING, no decision yet', async () => {
      prisma.profile.findMany.mockResolvedValue([requestRow('profile-1')]);

      await expect(service.listRequests('account-1')).resolves.toEqual([
        {
          profileId: 'profile-1',
          company: { id: 'company-1', name: '카페 A' },
          kind: 'join',
          status: 'WAITING',
          declinedAt: null,
          message: null,
        },
      ]);
    });

    it("a refused company request: kind create (the founder's OWNER role), DECLINED, with the decision's time and 반려 사유", async () => {
      prisma.profile.findMany.mockResolvedValue([
        requestRow('profile-2', {
          status: ProfileStatus.REJECTED,
          role: { code: 'OWNER' },
          company: { id: 'company-2', name: 'UPL Co' },
          membershipChanges: [
            {
              createdAt: declinedAt,
              message: '사업자등록번호가 입력하신 번호와 다릅니다.',
            },
          ],
        }),
      ]);

      await expect(service.listRequests('account-1')).resolves.toEqual([
        {
          profileId: 'profile-2',
          company: { id: 'company-2', name: 'UPL Co' },
          kind: 'create',
          status: 'DECLINED',
          declinedAt: declinedAt,
          message: '사업자등록번호가 입력하신 번호와 다릅니다.',
        },
      ]);
    });

    it('a declined join request with no 반려 사유 → message null', async () => {
      prisma.profile.findMany.mockResolvedValue([
        requestRow('profile-3', {
          status: ProfileStatus.REJECTED,
          membershipChanges: [{ createdAt: declinedAt, message: null }],
        }),
      ]);

      const [declined] = await service.listRequests('account-1');

      expect(declined).toMatchObject({
        kind: 'join',
        status: 'DECLINED',
        declinedAt: declinedAt,
        message: null,
      });
    });

    it('a profile with no company is skipped (only the admin has one, and it is never waiting)', async () => {
      prisma.profile.findMany.mockResolvedValue([
        requestRow('admin-profile', { company: null }),
      ]);

      await expect(service.listRequests('account-1')).resolves.toEqual([]);
    });

    it('nothing waiting or declined → an empty list', async () => {
      await expect(service.listRequests('account-1')).resolves.toEqual([]);
    });
  });

  describe('toCompanyProfileView (public: join and create answer with it too)', () => {
    it('turns one selected row into a dropdown entry, presigning the photo', async () => {
      await expect(
        service.toCompanyProfileView({
          id: 'profile-1',
          status: ProfileStatus.PENDING_APPROVAL,
          name: 'Sam',
          profileImageUrl: 'profiles/profile-1/photo.png',
          role: null,
          company: { id: 'company-1', name: 'Acme' },
        }),
      ).resolves.toEqual({
        profileId: 'profile-1',
        status: ProfileStatus.PENDING_APPROVAL,
        name: 'Sam',
        profileImageUrl: 'https://signed/profiles/profile-1/photo.png',
        role: null,
        company: { id: 'company-1', name: 'Acme' },
      });
    });
  });

  describe('isPlatformAdmin', () => {
    it('asks for a live ADMIN profile of this account', async () => {
      await service.isPlatformAdmin('account-1');

      expect(prisma.profile.findFirst).toHaveBeenCalledWith({
        where: {
          accountId: 'account-1',
          deletedAt: null,
          role: { code: 'ADMIN' },
        },
        select: { id: true },
      });
    });

    it('found → true', async () => {
      prisma.profile.findFirst.mockResolvedValue({ id: 'admin-profile' });

      await expect(service.isPlatformAdmin('account-1')).resolves.toBe(true);
    });

    it('none (an ordinary account) → false', async () => {
      await expect(service.isPlatformAdmin('account-1')).resolves.toBe(false);
    });
  });
});
