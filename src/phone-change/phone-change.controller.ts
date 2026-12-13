import { Body, Controller, Put } from '@nestjs/common';
import { AccountRoute } from '../auth/decorators/account-route.decorator';
import { CurrentAccount } from '../auth/decorators/current-account.decorator';
import { AccessTokenIssuedAt } from '../auth/decorators/access-token-issued-at.decorator';
import type { AuthAccount } from '../auth/types/auth-account';
import type { SessionResponse } from '../auth/types/session-response';
import { PhoneChangeService } from './phone-change.service';
import { ChangePhoneDto } from './dto/change-phone.dto';

/**
 * Changing the sign-in's own number: an @AccountRoute(), so it works with or
 * without a company open (the platform admin too). Shares the /me prefix
 * with AccountsController and DELETE /me.
 */
@AccountRoute()
@Controller('me')
export class PhoneChangeController {
  constructor(private readonly phoneChange: PhoneChangeService) {}

  /** The number replaced (PUT); answers 200 with this device's new session. */
  @Put('phone')
  changePhone(
    @CurrentAccount() account: AuthAccount,
    @Body() dto: ChangePhoneDto,
    @AccessTokenIssuedAt() tokenIssuedAtMs: number,
  ): Promise<SessionResponse> {
    return this.phoneChange.changePhone(account, dto, tokenIssuedAtMs);
  }
}
