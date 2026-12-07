import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma/client';
import {
  EmailVerificationPurpose,
  ProfileStatus,
} from '../generated/prisma/enums';
import { EmailVerificationService } from '../email-verification/email-verification.service';
import { generateUniqueJoinCode } from '../companies/join-code';
import { NotificationEvent } from '../notifications/notification-events';
import type {
  CompanyRegisteredEvent,
  MemberJoinRequestedEvent,
} from '../notifications/notification-events';
import type { AuthAccount } from '../auth/types/auth-account';
import { AccountsService } from './accounts.service';
import type { CompanyProfileView } from './company-profile-view';
import {
  JOIN_ATTEMPT_LIMIT,
  JOIN_ATTEMPT_WINDOW_MS,
} from './accounts.constants';
import { JoinCompanyDto } from './dto/join-company.dto';
import { CreateCompanyDto } from './dto/create-company.dto';
import { ContactEmailProofDto } from './dto/contact-email-proof.dto';
import { StorageService } from '../storage/storage.service';

/**
 * The certificate's file extension, from its checked type. Keep in step with
 * the four types AccountsController's create route allows: a type allowed
 * there but missing here would be stored as "certificate.undefined".
 */
const CERTIFICATE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};

/** A signed-in account joins or creates companies (each a new profile). */
@Injectable()
export class AccountCompaniesService {
  private readonly logger = new Logger(AccountCompaniesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly accounts: AccountsService,
    private readonly emailVerification: EmailVerificationService,
    private readonly eventEmitter: EventEmitter2,
    private readonly storage: StorageService,
  ) {}

  /**
   * Ask to join the company whose invite code this is: a PENDING_APPROVAL
   * profile with no role and no branch, approved as today (admin, owner, or
   * a manager into their own branch). With a proven contact email, the
   * approval email can reach it straight away.
   */
  async join(
    account: AuthAccount,
    dto: JoinCompanyDto,
  ): Promise<CompanyProfileView> {
    const { accountId } = account;
    await this.refuseThePlatformAdmin(accountId);

    // ① The guessing brake. Checked before the code is looked at, so a
    // blocked account learns nothing, not even that this code was right.
    const recentFailures = await this.prisma.companyJoinAttempt.count({
      where: {
        accountId: accountId,
        createdAt: { gte: new Date(Date.now() - JOIN_ATTEMPT_WINDOW_MS) },
      },
    });
    if (recentFailures >= JOIN_ATTEMPT_LIMIT) {
      throw new HttpException(
        'Too many invite code attempts; try again later',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // ② The code. A wrong one must leave its row behind, so no transaction
    // here: a throw inside one would roll the row back with it.
    const company = await this.prisma.company.findFirst({
      where: { joinCode: dto.joinCode, deletedAt: null },
      select: { id: true },
    });
    if (!company) {
      await this.prisma.companyJoinAttempt.create({
        data: { accountId: accountId },
      });
      throw new NotFoundException('Invalid join code');
    }

    // ③ The proof (if sent) and the profile, together: only now does a
    // transaction start, after the 404 above has saved its attempt row.
    const profile = await this.prisma.$transaction(async (transaction) => {
      // The account lock first, on a live account: a DELETE /me running now
      // finishes first (it leaves every company), then this matches nothing,
      // so no waiting profile is left on a deleted account.
      const locked = await transaction.account.updateMany({
        where: { id: accountId, deletedAt: null },
        data: { updatedAt: new Date() },
      });
      if (locked.count === 0) {
        throw new UnauthorizedException(); // deleted since the guard let this request in
      }
      const contactEmail = await this.spendContactEmailProof(transaction, dto);
      // One current profile per account per company: the partial unique
      // index UQ_profiles_account_company decides, even for two joins at once.
      const [inserted] = await transaction.profile.createManyAndReturn({
        data: [
          {
            accountId: accountId,
            companyId: company.id,
            name: dto.name,
            status: ProfileStatus.PENDING_APPROVAL,
            roleId: null, // the approver gives the role (and the branch)
            contactEmail: contactEmail,
          },
        ],
        skipDuplicates: true,
        select: {
          id: true,
          status: true,
          name: true,
          profileImageUrl: true,
          role: { select: { code: true, name: true } },
          company: { select: { id: true, name: true } },
        },
      });
      if (!inserted) {
        // thrown inside, so a proof sent with a refused join stays unspent
        throw new ConflictException(
          'You already belong to or are waiting for this company',
        );
      }
      return inserted;
    });

    const joinRequested: MemberJoinRequestedEvent = {
      companyId: company.id,
      memberProfileId: profile.id,
    };
    this.eventEmitter.emit(
      NotificationEvent.MEMBER_JOIN_REQUESTED,
      joinRequested,
    );

    return this.accounts.toCompanyProfileView(profile);
  }

  /**
   * Register a new company with this account as its PENDING_APPROVAL owner;
   * the platform admin approves it (PATCH /companies/:id/approve). At most
   * one company waiting for approval per account. With a proven contact
   * email, the company-approved email reaches the owner. The business
   * registration certificate is stored for the admin's review.
   */
  async create(
    account: AuthAccount,
    dto: CreateCompanyDto,
    certificate: Express.Multer.File,
  ): Promise<CompanyProfileView> {
    const { accountId } = account;
    await this.refuseThePlatformAdmin(accountId);

    // Read before the transaction: neither changes while it runs.
    const ownerRole = await this.prisma.role.findUniqueOrThrow({
      where: { code: 'OWNER' },
      select: { id: true },
    });
    const joinCode = await generateUniqueJoinCode(this.prisma);

    // The certificate goes to storage FIRST, outside the transaction: storage
    // isn't part of it, and a slow upload must never hold the account lock.
    // So the company's id is made here, not by Postgres, to name the file.
    const newCompanyId = randomUUID();
    const certificateKey = `companies/${newCompanyId}/certificate.${CERTIFICATE_EXTENSIONS[certificate.mimetype]}`;
    await this.storage.putObject(
      certificateKey,
      certificate.buffer,
      certificate.mimetype,
    );

    const { profile, companyId } = await this.createInTransaction(
      accountId,
      dto,
      ownerRole.id,
      joinCode,
      newCompanyId,
      certificateKey,
    ).catch(async (error: unknown) => {
      // A rollback can't undo the upload: remove it by hand, then report the
      // real reason (a taken tax ID, a company already waiting, a bad proof).
      await this.deleteCertificateQuietly(certificateKey);
      throw error;
    });

    // After the commit: never announce a company that rolled back.
    const registered: CompanyRegisteredEvent = { companyId: companyId };
    this.eventEmitter.emit(NotificationEvent.COMPANY_REGISTERED, registered);

    return this.accounts.toCompanyProfileView(profile);
  }

  /** Best-effort: a stray file is better than hiding why the create failed. */
  private async deleteCertificateQuietly(key: string): Promise<void> {
    try {
      await this.storage.deleteObject(key);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Could not delete the certificate ${key} of a failed company create: ${reason}`,
      );
    }
  }

  /** create's transaction: the account lock, the waiting count, the proof, the owner, the company. */
  private createInTransaction(
    accountId: string,
    dto: CreateCompanyDto,
    ownerRoleId: number,
    joinCode: string,
    newCompanyId: string,
    certificateKey: string,
  ) {
    return this.prisma.$transaction(async (transaction) => {
      // ① Lock this account's row by writing it, THEN count. Of two
      // creates at once, the second waits here until the first commits;
      // its count then sees the first's waiting company → 409.
      // On a live account only: a DELETE /me running now finishes first,
      // then this matches nothing (no company for a deleted account).
      const locked = await transaction.account.updateMany({
        where: { id: accountId, deletedAt: null },
        data: { updatedAt: new Date() },
      });
      if (locked.count === 0) {
        throw new UnauthorizedException(); // deleted since the guard let this request in
      }
      const waiting = await transaction.profile.count({
        where: {
          accountId: accountId,
          deletedAt: null,
          status: ProfileStatus.PENDING_APPROVAL,
          role: { code: 'OWNER' },
        },
      });
      if (waiting > 0) {
        throw new ConflictException(
          'You already have a company waiting for approval',
        );
      }

      // ② The proof (if sent), then the owner profile first (the company
      // row names its creator)…
      const contactEmail = await this.spendContactEmailProof(transaction, dto);
      const owner = await transaction.profile.create({
        data: {
          accountId: accountId,
          name: dto.ownerName,
          companyId: null,
          roleId: ownerRoleId,
          status: ProfileStatus.PENDING_APPROVAL,
          contactEmail: contactEmail,
        },
        select: { id: true },
      });

      // …then the company. A taken tax ID inserts nothing; the throw rolls
      // the owner profile back with it. (A join-code clash would too, but
      // the code was just checked free, and the unique index backstops it.)
      const [company] = await transaction.company.createManyAndReturn({
        data: [
          {
            id: newCompanyId, // the id the certificate's key already names
            name: dto.companyName,
            taxId: dto.taxId,
            joinCode: joinCode,
            certificateKey: certificateKey,
            createdByProfileId: owner.id,
          },
        ],
        skipDuplicates: true,
        select: { id: true },
      });
      if (!company) {
        throw new ConflictException('Tax ID already registered');
      }

      // ③ Close the loop: the owner profile now belongs to its company.
      const ownerProfile = await transaction.profile.update({
        where: { id: owner.id },
        data: { companyId: company.id },
        select: {
          id: true,
          status: true,
          name: true,
          profileImageUrl: true,
          role: { select: { code: true, name: true } },
          company: { select: { id: true, name: true } },
        },
      });
      return { profile: ownerProfile, companyId: company.id };
    });
  }

  /**
   * Inside the caller's transaction: spend the contact-email proof, if one
   * was sent, and return the address to store (null = none sent). The DTO
   * guarantees both fields or neither. A bad, used or expired proof (or one
   * issued for another address) throws 400, rolling the transaction back.
   */
  private async spendContactEmailProof(
    transaction: Prisma.TransactionClient,
    dto: ContactEmailProofDto,
  ): Promise<string | null> {
    if (
      dto.contactEmail === undefined ||
      dto.emailVerificationToken === undefined
    ) {
      return null;
    }
    await this.emailVerification.consume(transaction, {
      token: dto.emailVerificationToken,
      email: dto.contactEmail,
      purpose: EmailVerificationPurpose.CONTACT_EMAIL,
    });
    return dto.contactEmail;
  }

  /** The platform admin runs the platform; it never joins or owns a company. */
  private async refuseThePlatformAdmin(accountId: string): Promise<void> {
    if (await this.accounts.isPlatformAdmin(accountId)) {
      throw new ForbiddenException(
        'The platform admin cannot join or create companies',
      );
    }
  }
}
