import {
  Body,
  Controller,
  FileTypeValidator,
  Get,
  MaxFileSizeValidator,
  ParseFilePipe,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AccountRoute } from '../auth/decorators/account-route.decorator';
import { CurrentAccount } from '../auth/decorators/current-account.decorator';
import type { AuthAccount } from '../auth/types/auth-account';
import { AccountsService } from './accounts.service';
import type { AccountRequestView } from './accounts.service';
import { AccountCompaniesService } from './account-companies.service';
import type { CompanyProfileView } from './company-profile-view';
import { JoinCompanyDto } from './dto/join-company.dto';
import { CreateCompanyDto } from './dto/create-company.dto';

/**
 * The signed-in account's companies. Every route is an @AccountRoute(): it
 * works with no company open, which is the state a new signup lands in.
 */
@AccountRoute()
@Controller('me')
export class AccountsController {
  constructor(
    private readonly accounts: AccountsService,
    private readonly accountCompanies: AccountCompaniesService,
  ) {}

  /** The company dropdown: every profile this account can open. */
  @Get('companies')
  listCompanies(
    @CurrentAccount() account: AuthAccount,
  ): Promise<CompanyProfileView[]> {
    return this.accounts.listCompanies(account.accountId);
  }

  /**
   * The account's waiting and declined requests, newest first, with any
   * 반려 사유: readable here even with no email or device.
   */
  @Get('requests')
  listRequests(
    @CurrentAccount() account: AuthAccount,
  ): Promise<AccountRequestView[]> {
    return this.accounts.listRequests(account.accountId);
  }

  /** Ask to join a company by its invite code → 201, waiting for approval. */
  @Post('companies/join')
  join(
    @CurrentAccount() account: AuthAccount,
    @Body() dto: JoinCompanyDto,
  ): Promise<CompanyProfileView> {
    return this.accountCompanies.join(account, dto);
  }

  /**
   * Register a new company, owned by this account → 201, waiting for the
   * admin. A form upload: the fields, plus its business registration
   * certificate (사업자등록증) for the admin to review.
   */
  @Post('companies')
  @UseInterceptors(FileInterceptor('certificate'))
  create(
    @CurrentAccount() account: AuthAccount,
    @Body() dto: CreateCompanyDto,
    @UploadedFile(
      new ParseFilePipe({
        // The four allowed types. Keep in step with CERTIFICATE_EXTENSIONS in
        // account-companies.service.ts, which names the stored file by type.
        validators: [
          new MaxFileSizeValidator({ maxSize: 10 * 1024 * 1024 }),
          // the bytes: a renamed text file is refused, whatever its name says
          new FileTypeValidator({
            fileType: /^(image\/(jpeg|png|webp)|application\/pdf)$/,
          }),
          // the type the client declares: the stored file's extension comes from it
          new FileTypeValidator({
            fileType: /^(image\/(jpeg|png|webp)|application\/pdf)$/,
            skipMagicNumbersValidation: true,
          }),
        ],
      }),
    )
    certificate: Express.Multer.File,
  ): Promise<CompanyProfileView> {
    return this.accountCompanies.create(account, dto, certificate);
  }
}
