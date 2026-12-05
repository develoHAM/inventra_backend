import { IsDefined, IsObject, ValidateNested } from 'class-validator';
import { SocialSignInDto } from '../../dto/social-sign-in.dto';
import { OwnerProofType } from '../../owner-proof/owner-proof.dto';
import type { OwnerProof } from '../../owner-proof/owner-proof.dto';

/** Link a provider: its sign-in (as POST /auth/social/login), plus "prove it's you". */
export class LinkProviderDto extends SocialSignInDto {
  // one of the account's own logins: never the provider being linked
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @OwnerProofType()
  proof!: OwnerProof;
}
