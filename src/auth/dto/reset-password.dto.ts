import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsNotEmpty,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { normalizeEmail } from '../../common/email';

/** POST /auth/reset-password: the login email, proven by a RESET_PASSWORD code. */
export class ResetPasswordDto {
  // the login ID (find-email only ever shows a hint of it); stored lowercase
  @Transform(({ value }) => normalizeEmail(value))
  @IsEmail()
  email!: string;

  // from POST /auth/email/confirm, started with purpose RESET_PASSWORD
  @IsString()
  @IsNotEmpty()
  emailVerificationToken!: string;

  // same rule as signup
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  newPassword!: string;
}
