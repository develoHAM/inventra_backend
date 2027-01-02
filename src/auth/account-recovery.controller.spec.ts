import { HttpStatus, RequestMethod } from '@nestjs/common';
import {
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
} from '@nestjs/common/constants';
import { AccountRecoveryController } from './account-recovery.controller';
import { IS_PUBLIC_KEY } from './decorators/public.decorator';
import { SENDS_MESSAGES_KEY } from '../rate-limit/sends-messages.decorator';

describe('AccountRecoveryController', () => {
  let controller: AccountRecoveryController;
  let accountRecovery: { findEmail: jest.Mock; resetPassword: jest.Mock };

  const metadata = (key: string, method: keyof AccountRecoveryController) =>
    Reflect.getMetadata(key, AccountRecoveryController.prototype[method]);

  beforeEach(() => {
    accountRecovery = {
      findEmail: jest
        .fn()
        .mockResolvedValue({ emailHint: 'ow*****@e****.com' }),
      resetPassword: jest.fn().mockResolvedValue(undefined),
    };
    controller = new AccountRecoveryController(accountRecovery as any);
  });

  describe('POST /auth/find-email (replaces find-id)', () => {
    it('is POST find-email, public, and answers 200', () => {
      expect(metadata(METHOD_METADATA, 'findEmail')).toBe(RequestMethod.POST);
      expect(metadata(PATH_METADATA, 'findEmail')).toBe('find-email');
      expect(metadata(IS_PUBLIC_KEY, 'findEmail')).toBe(true);
      expect(metadata(HTTP_CODE_METADATA, 'findEmail')).toBe(HttpStatus.OK);
    });

    it('alerts the owner by email, so it is under the stricter sending limit', () => {
      expect(metadata(SENDS_MESSAGES_KEY, 'findEmail')).toBe(true);
    });

    it('passes the number to the service', async () => {
      await expect(
        controller.findEmail({ phone: '01012345678' }),
      ).resolves.toEqual({ emailHint: 'ow*****@e****.com' });
      expect(accountRecovery.findEmail).toHaveBeenCalledWith('01012345678');
    });

    it('find-id is gone', () => {
      expect(
        (
          AccountRecoveryController.prototype as unknown as Record<
            string,
            unknown
          >
        ).findId,
      ).toBeUndefined();
    });
  });

  describe('POST /auth/reset-password', () => {
    it('is public and answers 204 No Content', () => {
      expect(metadata(IS_PUBLIC_KEY, 'resetPassword')).toBe(true);
      expect(metadata(HTTP_CODE_METADATA, 'resetPassword')).toBe(
        HttpStatus.NO_CONTENT,
      );
    });

    it("maps the body and the caller's address onto the service input", async () => {
      await expect(
        controller.resetPassword(
          {
            email: 'owner@example.com',
            emailVerificationToken: 'reset-token',
            newPassword: 'brand-new-password',
          },
          '203.0.113.9',
        ),
      ).resolves.toBeUndefined();
      expect(accountRecovery.resetPassword).toHaveBeenCalledWith({
        email: 'owner@example.com',
        token: 'reset-token',
        newPassword: 'brand-new-password',
        ip: '203.0.113.9',
      });
    });
  });
});
