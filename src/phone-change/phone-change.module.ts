import { Module } from '@nestjs/common';
import { AccountsModule } from '../accounts/accounts.module';
import { AuthModule } from '../auth/auth.module';
import { PhoneVerificationModule } from '../phone-verification/phone-verification.module';
import { SocialAuthModule } from '../social-auth/social-auth.module';
import { PhoneChangeController } from './phone-change.controller';
import { PhoneChangeService } from './phone-change.service';

/**
 * PUT /me/phone. Its own small module, like DELETE /me: the change needs
 * four others (the proof, the phone proof, a new session, the claims).
 * Inside AccountsModule it would be an import cycle (SocialAuthModule and
 * AuthModule already import AccountsModule). Nothing imports this module,
 * so it can't be part of a cycle.
 */
@Module({
  imports: [
    SocialAuthModule, // OwnerProofService
    PhoneVerificationModule, // PhoneVerificationService.consume
    AuthModule, // AuthService.startSession
    AccountsModule, // AccountsService: the claims, the profile to open
  ],
  controllers: [PhoneChangeController],
  providers: [PhoneChangeService],
})
export class PhoneChangeModule {}
