import { Transform } from 'class-transformer';
import { IsEmail, IsEnum, MaxLength } from 'class-validator';
import { normalizeEmail } from '../../common/email';
import { EmailVerificationPurpose } from '../../generated/prisma/enums';

export class StartEmailVerificationDto {
  @Transform(({ value }) => normalizeEmail(value))
  @IsEmail()
  @MaxLength(255)
  email!: string;

  // what the code proves the address for; its token is spent only for that
  @IsEnum(EmailVerificationPurpose)
  purpose!: EmailVerificationPurpose;
}
