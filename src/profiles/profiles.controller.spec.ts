import { ParseUUIDPipe, RequestMethod } from '@nestjs/common';
import {
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { ProfilesController } from './profiles.controller';
import { ProfilesService } from './profiles.service';
import { LeavingService } from './leaving.service';
import { DeclineRequestDto } from './dto/decline-request.dto';
import { REQUIRE_PERMISSIONS_KEY } from '../authorization/decorators/require-permissions.decorator';
import { ProfileStatus } from '../generated/prisma/enums';
import type { AuthProfile } from '../auth/types/auth-profile';

/** The removal and decline routes. The other routes are covered by the profiles e2e suite. */
describe('ProfilesController', () => {
  let controller: ProfilesController;
  let profiles: { decline: jest.Mock };
  let leaving: { remove: jest.Mock };

  const ownerCaller: AuthProfile = {
    id: 'jisoo',
    accountId: 'account-of-jisoo',
    companyId: 'company-1',
    roleId: 2,
    roleCode: 'OWNER',
    branchIds: [],
    status: ProfileStatus.ACTIVE,
  };

  const metadata = (key: string, method: keyof ProfilesController): unknown =>
    Reflect.getMetadata(key, ProfilesController.prototype[method]);

  beforeEach(() => {
    profiles = { decline: jest.fn().mockResolvedValue(undefined) };
    leaving = { remove: jest.fn().mockResolvedValue(undefined) };
    controller = new ProfilesController(
      profiles as unknown as ProfilesService,
      leaving as unknown as LeavingService,
    );
  });

  it('POST /profiles/:id/remove needs profiles.remove: the owners hold it, and the admin holds every permission', () => {
    expect(metadata(METHOD_METADATA, 'remove')).toBe(RequestMethod.POST);
    expect(metadata(PATH_METADATA, 'remove')).toBe(':id/remove');
    expect(metadata(REQUIRE_PERMISSIONS_KEY, 'remove')).toEqual([
      'profiles.remove',
    ]);
  });

  it('answers 204: a removal has nothing to report (no successor, no closing)', () => {
    expect(metadata(HTTP_CODE_METADATA, 'remove')).toBe(204);
  });

  it('a malformed id is 400 before any query: the id goes through ParseUUIDPipe', () => {
    const routeArguments = Reflect.getMetadata(
      ROUTE_ARGS_METADATA,
      ProfilesController,
      'remove',
    ) as Record<string, { data?: string; pipes?: unknown[] }>;
    const idArgument = Object.values(routeArguments).find(
      (argument) => argument.data === 'id',
    );

    expect(idArgument?.pipes).toEqual([ParseUUIDPipe]);
  });

  it('passes the caller from the token and the id from the path', async () => {
    await expect(
      controller.remove(ownerCaller, 'lee'),
    ).resolves.toBeUndefined();

    expect(leaving.remove).toHaveBeenCalledWith(ownerCaller, 'lee');
  });

  describe('PATCH /profiles/:id/decline', () => {
    it('needs profiles.decline: the owners hold it, and the admin holds every permission', () => {
      expect(metadata(METHOD_METADATA, 'decline')).toBe(RequestMethod.PATCH);
      expect(metadata(PATH_METADATA, 'decline')).toBe(':id/decline');
      expect(metadata(REQUIRE_PERMISSIONS_KEY, 'decline')).toEqual([
        'profiles.decline',
      ]);
    });

    it('answers 204: the requester is out, there is nothing to return', () => {
      expect(metadata(HTTP_CODE_METADATA, 'decline')).toBe(204);
    });

    it('a malformed id is 400 before any query: the id goes through ParseUUIDPipe', () => {
      const routeArguments = Reflect.getMetadata(
        ROUTE_ARGS_METADATA,
        ProfilesController,
        'decline',
      ) as Record<string, { data?: string; pipes?: unknown[] }>;
      const idArgument = Object.values(routeArguments).find(
        (argument) => argument.data === 'id',
      );

      expect(idArgument?.pipes).toEqual([ParseUUIDPipe]);
    });

    it('takes the optional 반려 사유 from the body, checked by DeclineRequestDto', () => {
      const parameterTypes = Reflect.getMetadata(
        'design:paramtypes',
        ProfilesController.prototype,
        'decline',
      ) as unknown[];

      expect(parameterTypes[2]).toBe(DeclineRequestDto);
    });

    it('passes the caller from the token, the id from the path, and the body', async () => {
      const dto = { reason: '이번 달은 채용 계획이 없습니다.' };

      await expect(
        controller.decline(ownerCaller, 'requester-1', dto),
      ).resolves.toBeUndefined();

      expect(profiles.decline).toHaveBeenCalledWith(
        ownerCaller,
        'requester-1',
        dto,
      );
    });
  });
});
