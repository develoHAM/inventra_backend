import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { CurrentAccount } from '../../auth/decorators/current-account.decorator';
import { AccessTokenIssuedAt } from '../../auth/decorators/access-token-issued-at.decorator';
import { AccountRoute } from '../../auth/decorators/account-route.decorator';
import type { AuthAccount } from '../../auth/types/auth-account';
import { LinkProviderDto } from './dto/link-provider.dto';
import { LinkPasswordDto } from './dto/link-password.dto';
import { UnlinkLoginMethodDto } from './dto/unlink-login-method.dto';
import { LoginMethodsService } from './login-methods.service';

/**
 * The signed-in person's own login methods, on their account (no permission
 * needed, and no company needs to be open).
 */
@AccountRoute()
@Controller('accounts/me/login-methods')
export class LoginMethodsController {
  constructor(private readonly loginMethods: LoginMethodsService) {}

  @Get()
  list(@CurrentAccount() account: AuthAccount) {
    return this.loginMethods.list(account.accountId);
  }

  // Social sign-in's body plus the proof: { provider, credential, nonce?, proof }
  @Post()
  linkProvider(
    @CurrentAccount() account: AuthAccount,
    @Body() dto: LinkProviderDto,
    @AccessTokenIssuedAt() tokenIssuedAtMs: number,
  ) {
    return this.loginMethods.linkProvider(
      account.accountId,
      dto,
      tokenIssuedAtMs,
    );
  }

  @Post('local')
  linkPassword(
    @CurrentAccount() account: AuthAccount,
    @Body() dto: LinkPasswordDto,
    @AccessTokenIssuedAt() tokenIssuedAtMs: number,
  ) {
    return this.loginMethods.linkPassword(
      account.accountId,
      dto,
      tokenIssuedAtMs,
    );
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  unlink(
    @CurrentAccount() account: AuthAccount,
    @Param('id', ParseUUIDPipe) loginMethodId: string,
    @Body() dto: UnlinkLoginMethodDto, // a DELETE with a body: { proof }
  ) {
    return this.loginMethods.unlink(account.accountId, loginMethodId, dto);
  }
}
