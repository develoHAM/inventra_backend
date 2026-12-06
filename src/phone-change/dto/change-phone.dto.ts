import { Transform } from 'class-transformer';
import {
  IsDefined,
  IsNotEmpty,
  IsObject,
  IsString,
  Matches,
  ValidateNested,
} from 'class-validator';
import {
  KOREAN_MOBILE_PATTERN,
  normalizePhone,
} from '../../phone-verification/phone';
import { OwnerProofType } from '../../social-auth/owner-proof/owner-proof.dto';
import type { OwnerProof } from '../../social-auth/owner-proof/owner-proof.dto';

/** PUT /me/phone: the new number, proven, and "prove it's you". */
export class ChangePhoneDto {
  // stored as digits, like every phone: '010-1234-5678' works
  @Transform(({ value }) => normalizePhone(value))
  @Matches(KOREAN_MOBILE_PATTERN, {
    message: 'phone must be a Korean mobile number starting with 010',
  })
  phone!: string;

  // from POST /auth/phone/confirm, started with purpose CHANGE_PHONE for
  // the NEW number
  @IsString()
  @IsNotEmpty()
  phoneVerificationToken!: string;

  // the account's password, or a fresh sign-in with one of its own social logins
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @OwnerProofType()
  proof!: OwnerProof;
}
