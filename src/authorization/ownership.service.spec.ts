import { OwnershipService } from './ownership.service';
import { AuthProfile } from '../auth/types/auth-profile';
import { ProfileStatus } from '../generated/prisma/enums';

describe('OwnershipService', () => {
  let service: OwnershipService;

  const member: AuthProfile = {
    id: 'u1',
    accountId: 'account-of-u1',
    companyId: 'company-1',
    roleId: 3,
    roleCode: 'MANAGER',
    branchIds: [],
    status: ProfileStatus.ACTIVE,
  };
  const admin: AuthProfile = {
    id: 'admin',
    accountId: 'account-of-admin',
    companyId: null,
    roleId: 1,
    roleCode: 'ADMIN',
    branchIds: [],
    status: ProfileStatus.ACTIVE,
  };

  beforeEach(() => {
    service = new OwnershipService();
  });

  describe('scopeToCompany', () => {
    it('scopes a regular caller to their own company', () => {
      expect(service.scopeToCompany(member)).toEqual({
        companyId: 'company-1',
      });
    });

    it('returns an empty scope for ADMIN (all companies)', () => {
      expect(service.scopeToCompany(admin)).toEqual({});
    });

    it('scopes to a custom owner column when a field is given', () => {
      expect(service.scopeToCompany(member, 'createdByCompanyId')).toEqual({
        createdByCompanyId: 'company-1',
      });
    });

    it('throws 403 for a non-admin caller with no company', () => {
      expect(() =>
        service.scopeToCompany({ ...member, companyId: null }),
      ).toThrow(
        expect.objectContaining({
          name: 'NotAllowedError',
          message: 'User must have a company',
        }) as Error,
      );
    });
  });

  describe('resolveTargetCompany', () => {
    it('uses the caller company for a company user', () => {
      expect(service.resolveTargetCompany(member)).toBe('company-1');
    });

    it('uses the requested company for ADMIN', () => {
      expect(service.resolveTargetCompany(admin, 'company-9')).toBe(
        'company-9',
      );
    });

    it('throws 400 when ADMIN supplies no company', () => {
      expect(() => service.resolveTargetCompany(admin)).toThrow(
        expect.objectContaining({
          name: 'InvalidInputError',
          message: 'companyId is required',
        }) as Error,
      );
    });
  });
});
