import { Module } from '@nestjs/common';
import { PermissionsService } from './permissions.service';
import { OwnershipService } from './ownership.service';

@Module({
  providers: [PermissionsService, OwnershipService],
  exports: [PermissionsService, OwnershipService],
})
export class AuthorizationModule {}
