// @Type reads decorator metadata: load the polyfill even when Nest isn't
// running (unit tests importing only DTOs). Idempotent if already loaded.
import 'reflect-metadata';
import { Type } from 'class-transformer';
import type { TypeHelpOptions } from 'class-transformer';
import { Equals, IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { LowercaseTag } from '../../auth/dto/credentials.dto';
import { SocialSignInDto } from '../dto/social-sign-in.dto';

/** "Prove it's you" with the account's password. */
export class PasswordProofDto {
  @LowercaseTag()
  @Equals('password')
  type!: 'password';

  // compared, not stored: no minimum (an old password may predate today's
  // rule), but no longer than any password we accept (argon2 is not cheap)
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  password!: string;
}

/**
 * "Prove it's you" with a fresh sign-in of one of the account's own social
 * logins: the same fields as POST /auth/social/login, plus the tag.
 */
export class SocialProofDto extends SocialSignInDto {
  @LowercaseTag()
  @Equals('social')
  type!: 'social';
}

export type OwnerProof = PasswordProofDto | SocialProofDto;

/**
 * Builds the right class from `proof.type`, ignoring case, like
 * SignupCredentialsType: unknown, missing or non-string → the password
 * class, whose @Equals('password') refuses it.
 */
export const OwnerProofType = () =>
  Type((options?: TypeHelpOptions) => {
    const proof = options?.object[options.property] as
      { type?: unknown } | null | undefined;
    const tag = proof?.type;
    return typeof tag === 'string' && tag.toLowerCase() === 'social'
      ? SocialProofDto
      : PasswordProofDto;
  });
