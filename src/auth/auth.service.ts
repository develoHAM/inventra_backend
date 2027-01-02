import { Injectable } from '@nestjs/common';
import {
  ConflictError,
  NotFoundError,
  UnauthenticatedError,
} from '../common/errors/domain-errors';
import { PrismaService } from '../prisma/prisma.service';
import { PasswordService } from './password.service';
import { TokenService } from './token.service';
import {
  EmailVerificationPurpose,
  PhoneVerificationPurpose,
  RefreshTokenRevokedReason,
} from '../generated/prisma/enums';
import { LoginDto } from './dto/login.dto';
import { RefreshDto } from './dto/refresh.dto';
import { PhoneVerificationService } from '../phone-verification/phone-verification.service';
import { EmailVerificationService } from '../email-verification/email-verification.service';
import { DevicesService } from '../devices/devices.service';
import { LogoutDto } from './dto/logout.dto';
import { Prisma } from '../generated/prisma/client';
import type { AccountSignupCredentials } from './dto/credentials.dto';
import { SignupDto } from './dto/signup.dto';
import { SignupTicketService } from '../social-auth/signup-tickets/signup-ticket.service';
import type { SpentSignupTicket } from '../social-auth/signup-tickets/signup-ticket.service';
import { AccountsService } from '../accounts/accounts.service';
import type { OpenProfileSummary } from '../accounts/company-profile-view';
import type { SessionResponse } from './types/session-response';
import type { AuthAccount } from './types/auth-account';
import type { AuthProfile } from './types/auth-profile';
import { SwitchProfileDto } from './dto/switch-profile.dto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  AccountReuseDetectedEvent,
  NotificationEvent,
} from '../notifications/notification-events';
import { PasswordAttemptsService } from '../rate-limit/password-attempts.service';

/** A login method about to be created: the account doesn't exist yet. */
type NewLoginMethod = Omit<
  Prisma.AccountLoginMethodCreateManyInput,
  'accountId'
>;

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwordService: PasswordService,
    private readonly tokenService: TokenService,
    private readonly phoneVerification: PhoneVerificationService,
    private readonly devices: DevicesService,
    private readonly signupTickets: SignupTicketService,
    private readonly accounts: AccountsService,
    private readonly emailVerification: EmailVerificationService,
    private readonly eventEmitter: EventEmitter2,
    private readonly passwordAttempts: PasswordAttemptsService,
  ) {}

  /**
   * Our access + refresh tokens: a new session of the account, with this
   * company profile open (null = none). The refresh row remembers which.
   * `client`: `this.prisma`, or the transaction a refresh or a switch runs in.
   */
  private async issueSessionFor(
    client: Prisma.TransactionClient,
    accountId: string,
    profileId: string | null,
  ) {
    const accessToken = await this.tokenService.signAccess({
      accountId: accountId,
      profileId: profileId,
    });
    const { token: refreshToken, expiresAt } =
      await this.tokenService.signRefresh(accountId);

    await client.refreshToken.create({
      data: {
        accountId: accountId,
        profileId: profileId,
        tokenHash: this.tokenService.hashToken(refreshToken),
        expiresAt: expiresAt,
      },
    });

    return { accessToken: accessToken, refreshToken: refreshToken };
  }

  /**
   * Every way of signing in ends here (password and social login, refresh,
   * switch): a new session with this profile open (or none), plus the
   * company dropdown. The caller has already decided WHICH profile.
   * `client`: `this.prisma`, or the caller's transaction (the number change),
   * so the new session commits or rolls back with the rest of it.
   */
  async startSession(
    accountId: string,
    profile: OpenProfileSummary | null,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<SessionResponse> {
    const tokens = await this.issueSessionFor(
      client,
      accountId,
      profile?.id ?? null,
    );
    return this.sessionResponse(accountId, profile, tokens);
  }

  /**
   * A sign-in's session (password or social), under the account lock. The
   * slow check (argon2, the provider) ran outside; `confirm` re-checks, inside
   * the lock, that the credential is still the one verified (a reset or an
   * unlink committed meanwhile → its 401). A sign-out everywhere therefore
   * lands wholly before (the re-check fails) or wholly after (it sees, and
   * revokes, this session).
   */
  async startConfirmedSession(
    accountId: string,
    profile: OpenProfileSummary | null,
    confirm: (transaction: Prisma.TransactionClient) => Promise<void>,
  ): Promise<SessionResponse> {
    const tokens = await this.prisma.$transaction(async (transaction) => {
      const locked = await transaction.account.updateMany({
        where: { id: accountId, deletedAt: null },
        data: { updatedAt: new Date() },
      });
      if (locked.count === 0) {
        throw new UnauthenticatedError('Account cannot sign in'); // deleted meanwhile
      }
      await confirm(transaction);
      return this.issueSessionFor(transaction, accountId, profile?.id ?? null);
    });
    return this.sessionResponse(accountId, profile, tokens);
  }

  /** The tokens, the open profile, and the company dropdown. */
  private async sessionResponse(
    accountId: string,
    profile: OpenProfileSummary | null,
    tokens: { accessToken: string; refreshToken: string },
  ): Promise<SessionResponse> {
    const companies = await this.accounts.listCompanies(accountId);
    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      profile: profile,
      companies: companies,
    };
  }

  /** null = no live account has this phone yet (a fast pre-check; the insert decides). */
  private findPhoneOwner(phone: string) {
    return this.prisma.account.findFirst({
      where: { phone: phone, deletedAt: null },
      select: { id: true },
    });
  }

  /** Password signups only: the login email must not be another password login's. */
  private async isLoginEmailTaken(
    credentials: AccountSignupCredentials,
  ): Promise<boolean> {
    if (credentials.type !== 'password') {
      return false;
    }
    // Only a PASSWORD login reserves an address (as the code start, adding a
    // password and UQ_login_methods_local_email say). A social login's email
    // came from its provider, and is never matched to an account by email.
    const existing = await this.prisma.accountLoginMethod.findFirst({
      where: { method: 'local', email: credentials.email },
    });
    return existing !== null;
  }

  /** Hashed BEFORE the transaction (argon2 is slow); social signups have no password. */
  private passwordHashFor(
    credentials: AccountSignupCredentials,
  ): Promise<string | null> {
    return credentials.type === 'password'
      ? this.passwordService.hash(credentials.password)
      : Promise.resolve(null);
  }

  /** The login method a spent social signup ticket becomes. */
  private loginMethodFromTicket(ticket: SpentSignupTicket): NewLoginMethod {
    return {
      method: ticket.provider,
      providerUserId: ticket.providerUserId,
      email: ticket.email,
      emailVerified: ticket.emailVerified,
      refreshToken: ticket.providerRefreshToken, // already encrypted
    };
  }

  /**
   * Inside the signup transaction: spend whatever proves the credentials
   * (a password's SIGNUP email proof; a social signup ticket) and return
   * the login method to create. No contact email: signup makes no profile.
   */
  private async spendLoginProof(
    transaction: Prisma.TransactionClient,
    credentials: AccountSignupCredentials,
    passwordHash: string | null,
  ): Promise<NewLoginMethod> {
    if (credentials.type === 'password') {
      // spent here: if anything after it fails, it rolls back unspent
      await this.emailVerification.consume(transaction, {
        token: credentials.emailVerificationToken,
        email: credentials.email,
        purpose: EmailVerificationPurpose.SIGNUP,
      });
      return {
        method: 'local',
        email: credentials.email,
        passwordHash: passwordHash!, // hashed by passwordHashFor for password credentials
        emailVerified: true, // proven by the code just spent
      };
    }
    const ticket = await this.signupTickets.consume(
      transaction,
      credentials.signupToken,
    );
    return this.loginMethodFromTicket(ticket);
  }

  /**
   * The new account's first login method — unless the database already has it:
   * the same provider identity (UQ_login_methods_identity) or, for a password
   * login, the same email (UQ_login_methods_local_email), registered by a
   * signup that got there first. skipDuplicates makes it INSERT … ON CONFLICT
   * DO NOTHING: a duplicate comes back as count 0 instead of an error. The
   * throw rolls the whole signup back, the new account included.
   */
  private async addFirstLoginMethod(
    transaction: Prisma.TransactionClient,
    accountId: string,
    loginMethod: NewLoginMethod,
  ): Promise<void> {
    const inserted = await transaction.accountLoginMethod.createMany({
      data: [{ ...loginMethod, accountId: accountId }],
      skipDuplicates: true,
    });
    if (inserted.count === 0) {
      // a brand-new account can't collide on (accountId, method): it's the other rule
      throw new ConflictError(
        loginMethod.method === 'local'
          ? 'Email already registered'
          : 'This account is already registered',
      );
    }
  }

  /**
   * POST /auth/signup: the sign-in only — an account (the verified phone)
   * and its first login method. No profile, no company, no event: the app
   * lands on join-or-create. Every failure inside the transaction THROWS,
   * so the whole signup rolls back and the phone token and ticket stay
   * unspent (nothing secret to probe here, unlike a join code).
   */
  async signup(dto: SignupDto): Promise<SessionResponse> {
    const { phone, phoneVerificationToken, credentials } = dto;

    // Fast 409s before anything is spent; the inserts below decide races.
    const [emailTaken, phoneTaken] = await Promise.all([
      this.isLoginEmailTaken(credentials),
      this.findPhoneOwner(phone),
    ]);
    if (emailTaken) {
      throw new ConflictError('Email already registered');
    }
    if (phoneTaken) {
      throw new ConflictError('Phone already registered');
    }

    const passwordHash = await this.passwordHashFor(credentials); // outside: argon2 is slow

    const accountId = await this.prisma.$transaction(async (transaction) => {
      // Spend the proofs first: if anything below fails, they roll back too.
      await this.phoneVerification.consume(transaction, {
        token: phoneVerificationToken,
        phone: phone,
        purpose: PhoneVerificationPurpose.SIGNUP,
      });
      const loginMethod = await this.spendLoginProof(
        transaction,
        credentials,
        passwordHash,
      );

      const newAccountId = await this.accounts.createAccount(
        transaction,
        phone,
      );
      // phone_claims decides: a sign-up or a number change claiming the
      // same number right now waits here, and only one of us gets it
      if (!(await this.accounts.claimPhone(transaction, newAccountId, phone))) {
        throw new ConflictError('Phone already registered'); // taken meanwhile
      }
      await this.addFirstLoginMethod(transaction, newAccountId, loginMethod);
      return newAccountId;
    });

    // After the commit: only now can the session's own insert see the account.
    return this.startSession(accountId, null);
  }

  /** `ip`: the caller's address; wrong passwords are counted by it and by the email. */
  async login(dto: LoginDto, ip: string): Promise<SessionResponse> {
    const { email, password } = dto;

    // Counted BEFORE anything is looked up: a blocked caller costs no query
    // and no argon2, and an unknown email counts like a known one.
    await this.passwordAttempts.reserveSignIn(email, ip);

    const loginMethod = await this.findByPassword(email, password, ip);
    if (!loginMethod) {
      throw new UnauthenticatedError('Invalid credentials'); // stays counted
    }

    // Right password, so not a guess, whatever is decided below.
    await this.passwordAttempts.giveBackSignIn(email, ip);

    const account = loginMethod.account;
    if (account.deletedAt) {
      throw new UnauthenticatedError('Account cannot sign in');
    }

    // Which company opens: the last one used, if it can still be opened.
    // None at all (no company yet, or every one left) still signs in: the
    // app shows join-or-create.
    const profile = await this.accounts.findProfileToOpen(
      account.id,
      account.lastProfileId,
    );
    // Under the account lock, a cheap re-check: is the password still the one
    // argon2 just verified? A reset committed meanwhile changed the hash.
    const loginMethodId = loginMethod.id;
    const verifiedHash = loginMethod.passwordHash;
    return this.startConfirmedSession(
      account.id,
      profile,
      async (transaction) => {
        const unchanged = await transaction.accountLoginMethod.count({
          where: { id: loginMethodId, passwordHash: verifiedHash },
        });
        if (unchanged === 0) {
          throw new UnauthenticatedError('Invalid credentials');
        }
      },
    );
  }

  /**
   * The password login this email and password open, or null when they don't
   * match. If the database or argon2 fails, nobody judged the password: the
   * attempt is uncounted (an outage must not lock out people who typed the
   * right one), and the failure passes through.
   */
  private async findByPassword(email: string, password: string, ip: string) {
    try {
      const loginMethod = await this.prisma.accountLoginMethod.findFirst({
        where: { email: email, method: 'local' },
        include: {
          account: {
            select: { id: true, deletedAt: true, lastProfileId: true },
          },
        },
      });
      if (!loginMethod?.passwordHash) {
        return null;
      }
      const valid = await this.passwordService.verify(
        loginMethod.passwordHash,
        password,
      );
      return valid ? loginMethod : null;
    } catch (error) {
      await this.passwordAttempts.cancelSignIn(email, ip);
      throw error;
    }
  }

  /**
   * The live session behind a refresh token, with its account. Throws
   * UnauthenticatedError for a bad, unknown, revoked or deleted-account
   * token. A ROTATED token coming back means someone kept a copy (rotation
   * hands out a new one each time): we can't tell the thief from the owner,
   * so every session of the account ends.
   */
  private async findLiveSession(refreshToken: string) {
    try {
      await this.tokenService.verifyRefresh(refreshToken);
    } catch {
      throw new UnauthenticatedError('Invalid refresh token');
    }

    const tokenHash = this.tokenService.hashToken(refreshToken);
    const stored = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: tokenHash },
      include: {
        account: { select: { deletedAt: true, lastProfileId: true } },
      },
    });
    if (!stored) {
      throw new UnauthenticatedError('Invalid refresh token');
    }

    if (stored.revokedAt) {
      // Only a token exchanged for a newer one (ROTATED) can't legitimately
      // come back: the real device holds the newer one, so this is a copy.
      // End every session of the person, whichever company each had open.
      // (A row from before reasons counts as ROTATED: the old behavior.)
      if (
        stored.revokedReason === null ||
        stored.revokedReason === RefreshTokenRevokedReason.ROTATED
      ) {
        await this.signOutAfterReuse(stored.accountId, stored.revokedAt);
        throw new UnauthenticatedError('Refresh token reuse detected');
      }
      // Logged out, or signed out everywhere on purpose (a password reset,
      // a number change): that device just signs in again. Nobody else is
      // touched, so the session the person opened since survives.
      throw new UnauthenticatedError('Invalid refresh token');
    }
    if (stored.account.deletedAt) {
      throw new UnauthenticatedError('Invalid refresh token');
    }
    return stored;
  }

  /**
   * The reuse alarm signs the account out everywhere, exactly like a password
   * reset: under the live account lock, the moment read after it; access
   * tokens issued before it refused; every session ended; the devices
   * removed after one last alert. A deleted account has nothing left to sign
   * out, and neither has an account signed out everywhere since the copied
   * token was rotated: a copy replayed again doesn't go off again.
   */
  private async signOutAfterReuse(
    accountId: string,
    rotatedAt: Date, // when the copied token was exchanged for a newer one
  ): Promise<void> {
    const signedOut = await this.prisma.$transaction(async (transaction) => {
      // The lock, on a live account, reading its last sign-out everywhere
      // (under the lock: a second replay waiting here sees the first's).
      const [account] = await transaction.account.updateManyAndReturn({
        where: { id: accountId, deletedAt: null },
        data: { updatedAt: new Date() },
        select: { lastSignedOutAt: true },
      });
      if (!account) {
        return null; // deleted: its sessions and devices are already gone
      }
      // Signed out everywhere since this token was rotated (this alarm, on an
      // earlier replay of the same copy; a reset; a number change): every
      // session that came from it has ended, and any opened since isn't
      // its. Nothing to do; the caller still answers the same 401.
      if (
        account.lastSignedOutAt !== null &&
        account.lastSignedOutAt >= rotatedAt
      ) {
        return null;
      }
      // read only now that we hold the lock: later than any token a
      // refresh holding it before us issued
      const now = new Date();
      await transaction.account.update({
        where: { id: accountId },
        data: { lastSignedOutAt: now },
      });
      // every session, ended on purpose (so none of them sets this off again)
      await transaction.refreshToken.updateMany({
        where: { accountId: accountId, revokedAt: null },
        data: {
          revokedAt: now,
          revokedReason: RefreshTokenRevokedReason.SIGNED_OUT,
        },
      });
      const devices = await transaction.deviceToken.findMany({
        where: { accountId: accountId },
        select: { token: true },
      });
      await transaction.deviceToken.deleteMany({
        where: { accountId: accountId },
      });
      return devices.map((device) => device.token);
    });
    if (signedOut === null) {
      return;
    }
    // after the commit: tell the person why every device was signed out
    const event: AccountReuseDetectedEvent = {
      accountId: accountId,
      signedOutDeviceTokens: signedOut,
    };
    this.eventEmitter.emit(NotificationEvent.ACCOUNT_REUSE_DETECTED, event);
  }

  /**
   * Rotation: a refresh token works once; the next session gets a new one.
   * "Only if it's still live" is part of the write: if a sign-out (or
   * another use of this same token) revoked it since findLiveSession read
   * it, nothing matches → 401, and no new session is issued.
   */
  private async revokeSession(
    client: Prisma.TransactionClient,
    tokenHash: string,
  ) {
    const rotated = await client.refreshToken.updateMany({
      where: { tokenHash: tokenHash, revokedAt: null },
      data: {
        revokedAt: new Date(),
        revokedReason: RefreshTokenRevokedReason.ROTATED, // back again = a copy
      },
    });
    if (rotated.count === 0) {
      throw new UnauthenticatedError('Invalid refresh token');
    }
  }

  async refresh(dto: RefreshDto): Promise<SessionResponse> {
    const session = await this.findLiveSession(dto.refreshToken);

    // Keep the session's company while it can still be opened. If it can't
    // (left, suspended, deleted) — or none was open — choose the way sign-in
    // does. Never a token for a profile that stopped being openable.
    const kept =
      session.profileId === null
        ? null
        : await this.accounts.findOpenableProfile(
            session.accountId,
            session.profileId,
          );
    const profile =
      kept ??
      (await this.accounts.findProfileToOpen(
        session.accountId,
        session.account.lastProfileId,
      ));

    return this.rotateSession(session, profile, { updatedAt: new Date() });
  }

  /**
   * Refresh and switch end here, in ONE transaction: the account lock first
   * (the order a password reset, a number change and DELETE /me take theirs
   * in), then the rotation, then the new session's insert. A sign-out
   * everywhere therefore lands wholly before (the rotation finds the token
   * revoked → 401) or wholly after (it sees, and revokes, the new session).
   * `lockData` is what the locking write records: a switch remembers the
   * chosen company there, so a failed rotation forgets it too.
   */
  private async rotateSession(
    session: { accountId: string; tokenHash: string },
    profile: OpenProfileSummary | null,
    lockData: { updatedAt: Date } | { lastProfileId: string },
  ): Promise<SessionResponse> {
    const tokens = await this.prisma.$transaction(async (transaction) => {
      const locked = await transaction.account.updateMany({
        where: { id: session.accountId, deletedAt: null },
        data: lockData,
      });
      if (locked.count === 0) {
        throw new UnauthenticatedError('Invalid refresh token'); // deleted meanwhile
      }
      await this.revokeSession(transaction, session.tokenHash);
      return this.issueSessionFor(
        transaction,
        session.accountId,
        profile?.id ?? null,
      );
    });
    return this.sessionResponse(session.accountId, profile, tokens);
  }

  /**
   * Open another of the caller's companies, without a password. Rotates the
   * session (so a later refresh stays in the new company) and remembers the
   * choice for the next sign-in.
   */
  async switchProfile(
    account: AuthAccount,
    dto: SwitchProfileDto,
  ): Promise<SessionResponse> {
    const session = await this.findLiveSession(dto.refreshToken);
    if (session.accountId !== account.accountId) {
      throw new UnauthenticatedError('Invalid refresh token'); // not the caller's session
    }

    const profile = await this.accounts.findOpenableProfile(
      account.accountId,
      dto.profileId,
    );
    // checked BEFORE anything is revoked: a wrong id leaves the session as it was
    if (!profile) {
      throw new NotFoundError('Company profile not found');
    }

    // Only switching writes lastProfileId (a refresh that had to fall back
    // must not overwrite the company the person last CHOSE); the locking
    // write records it, so a failed rotation forgets it with the rest.
    return this.rotateSession(session, profile, {
      lastProfileId: profile.id,
    });
  }

  /** GET /auth/me: the sign-in, and the company profile open (null = none). */
  async me(account: AuthAccount, profile: AuthProfile | null) {
    const { phone } = await this.prisma.account.findUniqueOrThrow({
      where: { id: account.accountId },
      select: { phone: true },
    });
    return { accountId: account.accountId, phone: phone, profile: profile };
  }

  async logout(accountId: string, dto: LogoutDto) {
    const tokenHash = this.tokenService.hashToken(dto.refreshToken);
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash: tokenHash, accountId: accountId, revokedAt: null },
      data: {
        revokedAt: new Date(),
        revokedReason: RefreshTokenRevokedReason.LOGGED_OUT,
      },
    });
    // Stop this device showing pushes from every company (only the caller's
    // own token).
    if (dto.deviceToken) {
      await this.devices.unregister(accountId, dto.deviceToken);
    }
  }
}
