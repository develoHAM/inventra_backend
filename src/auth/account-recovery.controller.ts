import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Ip,
  Post,
} from '@nestjs/common';
import { Public } from './decorators/public.decorator';
import { SendsMessages } from '../rate-limit/sends-messages.decorator';
import { AccountRecoveryService } from './account-recovery.service';
import { FindEmailDto } from './dto/find-email.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';

@Controller('auth')
export class AccountRecoveryController {
  constructor(private readonly accountRecovery: AccountRecoveryService) {}

  // Public: someone recovering their account cannot log in.
  @Public()
  @SendsMessages() // the owner's alert
  @Post('find-email')
  @HttpCode(HttpStatus.OK)
  findEmail(@Body() dto: FindEmailDto) {
    return this.accountRecovery.findEmail(dto.phone);
  }

  @Public()
  @Post('reset-password')
  @HttpCode(HttpStatus.NO_CONTENT)
  resetPassword(
    @Body() dto: ResetPasswordDto,
    @Ip() ip: string,
  ): Promise<void> {
    return this.accountRecovery.resetPassword({
      email: dto.email,
      token: dto.emailVerificationToken,
      newPassword: dto.newPassword,
      ip: ip,
    });
  }
}
