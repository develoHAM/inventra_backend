import { Transform } from 'class-transformer';
import {
  IsDefined,
  IsEmail,
  IsNotEmpty,
  IsObject,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { normalizeEmail } from '../../../common/email';
import { OwnerProofType } from '../../owner-proof/owner-proof.dto';
import type { OwnerProof } from '../../owner-proof/owner-proof.dto';

/** Add an email + password login to an account that signs in socially. */
export class LinkPasswordDto {
  // the address verified with POST /auth/email/confirm, normalized the same way
  @Transform(({ value }) => normalizeEmail(value))
  @IsEmail()
  @MaxLength(255)
  email!: string;

  // same rule as password signup
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password!: string;

  @IsString()
  @IsNotEmpty()
  emailVerificationToken!: string;

  // "prove it's you": in practice a social login, since an account that
  // already has a password can't add one
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @OwnerProofType()
  proof!: OwnerProof;
}
