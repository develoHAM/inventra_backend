import { Injectable } from '@nestjs/common';
import {
  InvalidInputError,
  NotAllowedError,
} from '../common/errors/domain-errors';
import { AuthProfile } from '../auth/types/auth-profile';

@Injectable()
export class OwnershipService {
  scopeToCompany(
    profile: AuthProfile,
    field: string = 'companyId',
  ): Record<string, string> {
    if (profile.roleCode === 'ADMIN') {
      return {};
    }

    if (!profile.companyId) {
      throw new NotAllowedError('User must have a company');
    }

    return { [field]: profile.companyId };
  }

  resolveTargetCompany(
    caller: AuthProfile,
    requestedCompanyId?: string,
  ): string {
    const companyId =
      caller.roleCode === 'ADMIN' ? requestedCompanyId : caller.companyId;
    if (!companyId) {
      throw new InvalidInputError('companyId is required');
    }
    return companyId;
  }
}
