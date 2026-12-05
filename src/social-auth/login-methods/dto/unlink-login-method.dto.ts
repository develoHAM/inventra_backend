import { IsDefined, IsObject, ValidateNested } from 'class-validator';
import { OwnerProofType } from '../../owner-proof/owner-proof.dto';
import type { OwnerProof } from '../../owner-proof/owner-proof.dto';

/** DELETE /accounts/me/login-methods/:id carries a body, as DELETE /me does. */
export class UnlinkLoginMethodDto {
  // may be the very login being removed: it is checked before the removal
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @OwnerProofType()
  proof!: OwnerProof;
}
