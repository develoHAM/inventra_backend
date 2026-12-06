import { Transform } from 'class-transformer';
import { IsIn, Matches } from 'class-validator';
import { PhoneVerificationPurpose } from '../../generated/prisma/enums';
import { KOREAN_MOBILE_PATTERN, normalizePhone } from '../phone';

export class StartVerificationDto {
  @Transform(({ value }) => normalizePhone(value))
  @Matches(KOREAN_MOBILE_PATTERN, {
    message: 'phone must be a Korean mobile number starting with 010',
  })
  phone!: string;

  // What a phone proof is still taken for. FIND_ID and RESET_PASSWORD stay in
  // the enum but are refused: find-email needs no proof, resets prove the email.
  @IsIn([
    PhoneVerificationPurpose.SIGNUP,
    PhoneVerificationPurpose.CHANGE_PHONE,
    PhoneVerificationPurpose.DELETE_ACCOUNT,
  ])
  purpose!: PhoneVerificationPurpose;
}
