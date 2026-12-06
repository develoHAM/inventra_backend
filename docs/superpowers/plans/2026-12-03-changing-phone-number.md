# Changing Your Phone Number Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** anyone signed in changes their phone number after proving it's them; password recovery moves from the phone to a proven login email (a code, never a link); finding your email needs no proof (a masked hint plus an alert); a session alone can no longer change how an account signs in.

**Architecture:**
- Task 1 is the one migration (email-code purposes, `CHANGE_PHONE`, `email_lookups`), email codes that carry a purpose, and a password sign-up that proves its email.
- Task 2 rebuilds recovery: `POST /auth/find-email` replaces `find-id`, and `POST /auth/reset-password` takes an email code.
- Task 3 adds the shared "prove it's you" check and requires it on linking, adding a password and unlinking.
- Task 4 adds `PUT /me/phone` in a module of its own, the number claims (`phone_claims`, a second migration; the user's pick over an advisory lock, 2026-12-06), the seed change, then the docs.

**Tech Stack:** NestJS 11 · Prisma 7 (no raw SQL) · PostgreSQL · class-transformer type functions for the `proof` variants · Jest + supertest · Mailpit.

**Spec:** `docs/superpowers/specs/2026-12-03-changing-phone-number-design.md`

**Working mode:** native. Per task, Claude teaches the concepts, applies the tests first and then the code, and the user reviews the diff file by file. A human runs every `prisma migrate` command and the e2e. Claude commits and pushes after green.

## Global Constraints

- **Email-code purposes:** `SIGNUP`, `ADD_PASSWORD`, `CONTACT_EMAIL`, `RESET_PASSWORD`. The 60-second wait is per address **and purpose**; the daily cap (10) is per address across purposes.
- **Phone-proof purposes accepted at `POST /auth/phone/start`:** `SIGNUP`, `CHANGE_PHONE`, `DELETE_ACCOUNT` (`FIND_ID`, `RESET_PASSWORD` → 400).
- **Find-email:** 5 lookups per number per rolling 24 h. The hint is the name's first 2 characters (1 if it's ≤ 2 long) + `*****`, `@`, the domain's first character + `****` + everything from its first dot.
- **Exact responses:**
  - 409 `Email already registered` (email start, `SIGNUP`/`ADD_PASSWORD`);
  - 400 `Invalid or expired email verification` (a token of another purpose, too);
  - 429 `Too many lookups for this phone today`;
  - 404 `No account uses this phone`;
  - 400 `This account has no password; use one of its social logins`;
  - 400 `Password is incorrect`;
  - 400 `This sign-in doesn't belong to this account`;
  - 400 `This is already your phone number`;
  - 409 `Phone already registered`.
- **Exact copy:**
  - reset code: subject `[Inventra] 비밀번호 재설정 인증번호`, body `비밀번호 재설정 인증번호 [${code}]를 입력해 주세요. 10분 안에 입력해야 합니다. 본인이 요청하지 않았다면 이 메일을 무시해 주세요.`;
  - `account.phoneChanged`: subject `[Inventra] 전화번호가 변경되었습니다`, body `계정의 전화번호가 변경되었고, 다른 모든 기기에서 로그아웃되었습니다. 본인이 변경하지 않았다면 즉시 비밀번호를 재설정하고 회사 관리자에게 알려 주세요.`;
  - `account.emailLookedUp` (**email only**): subject `[Inventra] 로그인 이메일 조회 안내`, body `전화번호로 Inventra 로그인 이메일이 조회되었습니다. 이 메일을 받은 주소가 로그인 이메일입니다. 비밀번호를 잊으셨다면 앱의 비밀번호 재설정에서 이 주소로 인증번호를 받아 주세요. 본인이 조회하지 않았다면 아무것도 바뀌지 않으니 무시하셔도 됩니다.`
- The proof check (argon2, provider calls) always runs **outside** any transaction.
- Conditional writes plus a count; events after the commit; Prisma `select`/`where` inline; braces on every body; `{ id: id }`.
- A human runs `prisma migrate` and the e2e.

## Review Focus

1. **A reset code asked for an address that isn't a proven password login** (a typo, someone's contact email) answers exactly like a real one: the same 200, and the same 429 on a quick second try. No email is sent. Task 1: the row is inserted either way, holding a code nobody receives.
2. **A proof made with the very identity being linked** (link Facebook, proving it with that same Facebook sign-in) → 400 `This sign-in doesn't belong to this account`. The proof must come from a login the account **already** has (Task 3).
3. **Unlinking the login used as the proof** (remove the password, proving it with the password) is allowed (Task 3).
4. **The platform admin changes its number** and stays signed in with its company-less ADMIN profile (Task 4, e2e; the test changes it back, since suites share the seeded admin).
5. **A number typed with dashes or spaces at find-email** (`010-1234-5678`) finds the account, like everywhere else (Task 2).

---

### Task 1: The migration; email codes with a purpose; a password sign-up proves its email — ✅ done (unit 1524, e2e 362, measured 2026-12-04)

**As built:**
- **"Already a login" is checked first** in `start`, before the 60-second wait and the daily cap (a ruling: the plan's order put the wait first). A code for that address could never be used and a 409 sends nothing, so "wait 42 s" would mislead. Found by e2e test 27; pinned by a unit test.
- **The migration** is `20261203162255_phone_changes`; `purpose` was hand-edited to `ADD COLUMN … NOT NULL DEFAULT 'CONTACT_EMAIL'`, then `DROP DEFAULT`. A second `migrate dev` had nothing to apply.
- **E2e consequences of proven sign-up emails:**
  - `leaving.e2e`'s re-sign-up of a deleted account's email within 60 s answers 429 (correct), so that test moves Han's earlier codes back two minutes;
  - `account-recovery.e2e` finds the "password changed" email by subject, since the inbox now also holds the sign-up code;
  - sign-ups that must fail on the phone or a taken email send `emailVerificationToken: 'never-spent'`.
- **One run saw an unexplained 401** in `profiles.e2e:293`: a request right after one that passed with the same token, the staff profile ACTIVE throughout. Concurrent profile lookups were ruled out (200 rounds, 0 nulls), and the next two runs passed. Explained in Task 2: a port collision in the test harness, now fixed.

**Files:**
- Modify:
  - `prisma/schema.prisma`:
    - `enum EmailVerificationPurpose { SIGNUP ADD_PASSWORD CONTACT_EMAIL RESET_PASSWORD @@map("email_verification_purpose") }`;
    - `EmailVerification.purpose EmailVerificationPurpose`;
    - `CHANGE_PHONE` in `PhoneVerificationPurpose`;
    - `model EmailLookup { id, phone VarChar(20), createdAt; @@index([phone, createdAt], map: "IDX_email_lookups_phone_created"); @@map("email_lookups") }`;
  - a new migration `<timestamp>_phone_changes` (hand-edited);
  - `src/email-verification/email-verification.service.ts`, `email-verification.controller.ts`, `dto/start-email-verification.dto.ts`, `dto/confirm-email-verification.dto.ts`;
  - `src/notifications/notification-templates.ts` (`passwordResetCode`);
  - `src/auth/dto/credentials.dto.ts`, `src/auth/auth.service.ts`;
  - the other three spenders: `src/social-auth/login-methods/login-methods.service.ts` (`ADD_PASSWORD`), `src/accounts/account-companies.service.ts` (`spendContactEmailProof`, `CONTACT_EMAIL`), `src/profiles/my-profile.service.ts` (`CONTACT_EMAIL`);
  - `test/helpers/email.ts`, `test/helpers/accounts.ts`.
- Test:
  - `email-verification.service.spec.ts`, `email-verification.controller.spec.ts`;
  - the DTO specs;
  - `auth.service.spec.ts`, `credentials.dto.spec.ts`, `signup.dto.spec.ts`;
  - the three spenders' specs;
  - e2e: every direct `/auth/email/start` / `emailProof` caller (`accounts`, `leaving`, `social-auth`, `account-recovery`), and `auth.e2e-spec.ts`.

**Interfaces:**
- Produces:
  - `EmailVerificationService.start(email: string, purpose: EmailVerificationPurpose): Promise<{ expiresInSeconds: number }>`;
  - `confirm(email: string, purpose: EmailVerificationPurpose, code: string)`, the same return as today;
  - `consume(tx, { token: string; email: string; purpose: EmailVerificationPurpose }): Promise<void>`;
  - `notificationTemplates.passwordResetCode(code: string): RenderedMessage`;
  - `emailProof(app, address: string, purpose: 'SIGNUP' | 'ADD_PASSWORD' | 'CONTACT_EMAIL' | 'RESET_PASSWORD'): Promise<string>` (e2e helper);
  - Prisma: `EmailLookup`, `PhoneVerificationPurpose.CHANGE_PHONE`, `EmailVerificationPurpose`.

- [ ] **Step 1 (Claude): Write the tests.**
  - **`start`:**
    - the wait reads the latest row `where: { email, purpose }`: a `CONTACT_EMAIL` code right after a `SIGNUP` one is sent; the same purpose within 60 s → 429 with `retryAfterSeconds`;
    - the daily cap counts `where: { email, createdAt }` (no purpose);
    - `SIGNUP` or `ADD_PASSWORD` for an address that's already a password login → 409 `Email already registered`, nothing dispatched or inserted;
    - `RESET_PASSWORD`:
      - with a proven (`emailVerified: true`) password login on a live account → dispatches `passwordResetCode` (redacted as today);
      - otherwise **dispatches nothing but still inserts the row** and returns `{ expiresInSeconds: 600 }` (Review Focus 1);
    - the row stores `purpose`.
  - **`confirm`:** the row is looked up with `purpose` in its `where`.
  - **`consume`:** `purpose` in the `updateMany`'s `where`; another purpose's token → 400 `Invalid or expired email verification`.
  - **The DTOs:** `purpose` is required and must be one of the four.
  - **Sign-up:**
    - `PasswordCredentialsDto` requires a non-empty `emailVerificationToken`;
    - `spendLoginProof` consumes `{ token, email: credentials.email, purpose: SIGNUP }` inside the transaction, and the new login method has `emailVerified: true`;
    - a social sign-up consumes no email proof.
  - **The spenders:** `linkPassword` passes `ADD_PASSWORD`; `spendContactEmailProof` and `setMyContactEmail` pass `CONTACT_EMAIL`.
  - **The template:** `passwordResetCode`'s exact copy.
  - **E2e:**
    - `emailProof` takes the purpose;
    - `signUp` proves the email with `SIGNUP`; `setContactEmail` and `suiteAccounts`' `contactEmail` use `CONTACT_EMAIL`;
    - `auth.e2e`:
      - a password sign-up without a token → 400; with a `CONTACT_EMAIL` token → 400; with a `SIGNUP` token → 201 and `emailVerified` true in the database;
      - a `SIGNUP` code, then a `CONTACT_EMAIL` code for the same address at once → both 200; a second `SIGNUP` code → 429;
      - `SIGNUP` start for an existing login → 409.
- [ ] **Step 2:** Run `npx jest src/email-verification src/auth src/accounts src/profiles src/social-auth`. Expected: FAIL.
- [ ] **Step 3 (Claude): the schema**, then `npx prisma generate`.
- [ ] **Step 4 (human):** `npx prisma migrate dev --create-only --name phone_changes`.
- [ ] **Step 5 (Claude, before it's applied):** make the `purpose` column safe for existing rows: `ADD COLUMN "purpose" "email_verification_purpose" NOT NULL DEFAULT 'CONTACT_EMAIL'`, then `ALTER COLUMN "purpose" DROP DEFAULT`. Show the whole file to the user.
- [ ] **Step 6 (human):** `npx prisma migrate dev`, then again: nothing to apply.
- [ ] **Step 7 (Claude): the code** to the interfaces. The `RESET_PASSWORD` row for a non-login address holds the hash of a random code that is never sent.
- [ ] **Step 8:** `npm test`, `npm run build`, and lint on the changed files. Expected: PASS.
- [ ] **Step 9 (human):** `npm run test:e2e 2>&1 | tee e2e.log`. Expected: all green.
- [ ] **Step 10:** Commit and push: `feat(email-verification,auth)!: email codes carry a purpose; a password sign-up proves its email`.

### Task 2: Recovery: find your email without a proof; reset with an email code — ✅ done (unit 1539, e2e 367, measured 2026-12-05)

**As built:**
- **No proven login at reset → the same 400 as a bad code** (`Invalid or expired email verification`), after the commit. A reset code is only sent to a proven login, so this branch means the login vanished between the code and the reset; the same words tell a prober nothing.
- **`FIND_ID` and `RESET_PASSWORD` stay in the enum** (old `phone_verifications` rows use them). `@IsIn` refuses them at `phone/start`:
  - `verifiedPhoneToken`'s `purpose` narrows to `'SIGNUP' | 'DELETE_ACCOUNT'`;
  - `leaving.e2e` keeps "a proof for another purpose" covered by inserting a FIND_ID proof as the service stored them before;
  - `phone-verification.e2e` checks that both purposes are refused at start (400).
- **Extra e2e:**
  - `/auth/find-id` → 404;
  - the seeded admin's hint equals `emailHint(SEED_ADMIN_EMAIL)`;
  - a reset code for a non-login address stores its row (nothing sent), and a second request → 429, the same wait as a real login.
- **The one-off 401s were the test harness** (e2e run 1: 357/367, the push suite's `beforeAll`; also Task 1's `profiles.e2e:293`).
  - Cause: given an app that isn't listening, supertest calls `listen(0)` for each request (bound to `::`) and connects to `127.0.0.1:<port>`. macOS lets `::` share a port another program holds on 127.0.0.1, and that program gets the request.
  - Reproduced: a VS Code helper holds 127.0.0.1:50680 and answers 401.
  - Fix: every e2e suite listens on its own port, `await app.listen(0, '127.0.0.1')`, in place of `app.init()`. Run 2: 367/367.

**Files:**
- Create: `src/auth/dto/find-email.dto.ts` (`{ phone }`, normalized like every phone; replaces `find-id.dto.ts`, deleted).
- Modify:
  - `src/auth/account-recovery.controller.ts`, `account-recovery.service.ts`, `dto/reset-password.dto.ts`;
  - `src/auth/mask-email.ts` (adds `emailHint`);
  - `src/phone-verification/dto/start-verification.dto.ts` (`@IsIn([SIGNUP, DELETE_ACCOUNT])`, until Task 4 adds `CHANGE_PHONE`);
  - notifications: `notification-events.ts` (`ACCOUNT_EMAIL_LOOKED_UP: 'account.emailLookedUp'`, `AccountEmailLookedUpEvent { accountId }`), `event-channels.ts` (email only), `notification-templates.ts` (`emailLookedUp()`), `notifications.listener.ts` (`notifyAccount`).
- Test:
  - `account-recovery.service.spec.ts`, its controller spec, the DTO specs;
  - `mask-email.spec.ts`; `start-verification` DTO spec;
  - the listener and template specs;
  - e2e: `test/account-recovery.e2e-spec.ts` (rewritten around find-email and the email reset); `test/social-auth.e2e-spec.ts`'s two find-my-ID tests → find-email.

**Interfaces:**
- Consumes: Task 1's `emailProof(..., 'RESET_PASSWORD')` and `consume(..., { purpose })`.
- Produces:
  - `emailHint(email: string): string`;
  - `AccountRecoveryService.findEmail(phone: string): Promise<{ emailHint: string | null }>`;
  - `AccountRecoveryService.resetPassword(input: { email: string; token: string; newPassword: string }): Promise<void>`;
  - `POST /auth/find-email` (200), `POST /auth/reset-password` (204).

- [ ] **Step 1 (Claude): Write the tests.**
  - **`emailHint`:**
    - `kim.daewon@gmail.com` → `ki*****@g****.com`;
    - `ab@naver.com` → `a*****@n****.com`;
    - `staff@hongdaefoods.co.kr` → `st*****@h****.co.kr`;
    - `a@b.io` → `a*****@b****.io`.
  - **`findEmail`:**
    - 5 rows for the number in the last 24 h → 429, nothing inserted, no account lookup;
    - otherwise a row is inserted **before** the lookup;
    - no live account → 404;
    - a password login → its hint;
    - social only → `null`;
    - `account.emailLookedUp` emitted only when there's a hint.
  - **The DTO:** `010-1234-5678` → `01012345678` (Review Focus 5); no proof field accepted.
  - **`resetPassword`:**
    - consumes `{ token, email, purpose: RESET_PASSWORD }`;
    - the login lookup requires `method: 'local'`, `emailVerified: true` and a live account; none → 400, after the commit (the proof stays spent);
    - stores the hash; revokes the live refresh tokens;
    - `account.passwordReset` after the commit, never on a throw.
  - **Phone start:** `FIND_ID` and `RESET_PASSWORD` → 400.
  - **Notifications:**
    - `EVENT_CHANNELS['account.emailLookedUp']` is `[EMAIL]`;
    - the listener calls `notifyAccount` with `emailLookedUp()`, whose copy is exact.
  - **E2e:**
    - find-email: a password account's dashed number → the hint, and the alert in Mailpit; a social-only account → `null` and no email; an unknown number → 404; the 6th lookup in a day → 429;
    - reset:
      - a `RESET_PASSWORD` code right after sign-up → 204 → the old password fails, the new one signs in, the old refresh token → 401, the "password changed" email;
      - a `CONTACT_EMAIL` token → 400;
      - another account's email → 400;
      - a reset code requested for an unknown address → 200, and no email arrives.
- [ ] **Step 2:** Run `npx jest src/auth src/phone-verification src/notifications`. Expected: FAIL.
- [ ] **Step 3 (Claude): the code** to the interfaces. The cap is a constant (`DAILY_EMAIL_LOOKUP_LIMIT = 5`) at the top of the service: count, then insert, as OCTOMO's start does.
- [ ] **Step 4:** `npm test`, `npm run build`, and lint on the changed files. Expected: PASS.
- [ ] **Step 5 (human):** the e2e. Expected: all green.
- [ ] **Step 6:** Commit and push: `feat(auth)!: find your email by phone without a proof; reset the password with an email code`.

### Task 3: "Prove it's you", and the login methods require it — ✅ done (unit 1576, e2e 372, measured 2026-12-05)

**As built:**
- **Each method proves first, before any read:**
  - `linkPassword` asks for the proof before its 409 checks, so a session alone can't probe which emails are registered (`Email already registered`);
  - `linkProvider` asks before the new provider is called, so a failed proof spends neither the new login's nonce nor a network call.
- **`PasswordProofDto.password`** has no minimum (it's compared, not stored) and a maximum of 128 (argon2 isn't cheap).
- **`LowercaseTag`** is exported from `credentials.dto.ts` and reused, so the proof's tag behaves exactly like sign-up's.
- **`leaving.e2e`:**
  - `linkKakao` proves with the account's password;
  - the link-vs-deletion race now also accepts 400 (a deletion that commits first leaves no password login for the proof to read). Nothing is ever linked either way, which the test's counts check.
- **Attempt limits:** there are none here, and none at `POST /auth/login` either. Guessing a password through the proof is no easier than at login. A rate limit belongs on both, as later work.

**Files:**
- Create:
  - `src/social-auth/owner-proof/owner-proof.dto.ts`:
    - `PasswordProofDto { type: 'password'; password }`;
    - `SocialProofDto extends SocialSignInDto { type: 'social' }`;
    - `type OwnerProof`;
    - `OwnerProofType()`, a type function like `SignupCredentialsType`: `'social'` in any case → `SocialProofDto`, anything else → `PasswordProofDto`, whose `@Equals('password')` refuses it;
  - `src/social-auth/owner-proof/owner-proof.service.ts`;
  - their specs.
- Modify:
  - `src/social-auth/social-auth.module.ts` (provides and **exports** `OwnerProofService`);
  - `login-methods.service.ts` and `login-methods.controller.ts`;
  - `login-methods/dto/`:
    - `LinkProviderDto extends SocialSignInDto { proof }` (new file);
    - `LinkPasswordDto` gains `proof`;
    - `UnlinkLoginMethodDto { proof }` (new file).
- Test: the owner-proof specs; `login-methods.service.spec.ts` and `login-methods.controller.spec.ts`; e2e `test/social-auth.e2e-spec.ts` (the login-methods describe sends proofs).

**Interfaces:**
- Produces:
  - `OwnerProofService.prove(accountId: string, proof: OwnerProof): Promise<void>` (throws the 400s, or the verifier's 401/503);
  - `OwnerProofType()` for a `proof` property, used as `@IsDefined() @IsObject() @ValidateNested() @OwnerProofType() proof!: OwnerProof`;
  - `linkProvider(accountId, dto: LinkProviderDto)`, `linkPassword(accountId, dto: LinkPasswordDto)`, `unlink(accountId, loginMethodId, dto: UnlinkLoginMethodDto)`: each awaits `ownerProof.prove(accountId, dto.proof)` first.

- [ ] **Step 1 (Claude): Write the tests.**
  - **`prove`, password:**
    - the `{ accountId, method: 'local' }` login's `passwordHash` is checked with `PasswordService.verify`;
    - no password login → 400 `This account has no password; use one of its social logins`;
    - a mismatch → 400 `Password is incorrect`.
  - **`prove`, social:**
    - `SocialAuthService.identify(proof)`, then a login method `{ accountId, method: identity.provider, providerUserId: identity.providerUserId }`; none → 400 `This sign-in doesn't belong to this account`;
    - the verifier's 401 passes through.
  - **The DTO:** `{ type: 'Social', … }` → `SocialProofDto`; `{ type: 'password', password }` → valid; `{ type: 'magic' }` → 400; a missing `proof` → 400.
  - **Login methods:** each method calls `prove` before any read or write, and a failing proof leaves everything untouched (no `identify` of the new provider, no hash, no transaction).
  - **E2e:**
    - every existing login-methods test sends the owner's proof;
    - with only a session and no valid proof (a wrong password, another person's Kakao), linking, adding a password and unlinking each → 400 and nothing changes;
    - linking Facebook with that same Facebook credential as the proof → 400 (Review Focus 2);
    - an account with Kakao and a password unlinks the password, proving it with the password → 204 (Review Focus 3).
- [ ] **Step 2:** Run `npx jest src/social-auth`. Expected: FAIL.
- [ ] **Step 3 (Claude): the code** to the interfaces. The unlink route keeps `DELETE` and takes a body, as `DELETE /me` does.
- [ ] **Step 4:** `npm test`, `npm run build`, and lint on the changed files. Expected: PASS.
- [ ] **Step 5 (human):** the e2e. Expected: all green.
- [ ] **Step 6:** Commit and push: `feat(social-auth)!: prove it's you before changing login methods`.

### Task 4: Changing your number; the number claims; the seed; the docs — ✅ done (unit 1619, e2e 385, measured 2026-12-06)

**As built:**
- **Two migrations, both applied by the user:**
  - `20261206020717_phone_claims` (Prisma's SQL, plus the hand-added backfill `INSERT … SELECT phone, id FROM accounts WHERE deleted_at IS NULL`);
  - `20261206121331_refresh_token_revoked_reason` (the enum and a nullable column, no edit).
- **e2e run 1 → 384/385** (`phone-change`: the new session's refresh → 401). Reuse detection treated the old, force-revoked token as a copy. Fixed by the session reasons (spec Approach 8, the user's pick B). Run 2 ran before the new migration existed and isn't counted. Run 3 → 385/385.
- **`createAccount`** is a plain insert returning `string`; `claimPhone` decides.
- **The seed's "existing admin without a phone" branch is dropped** (a ruling: unreachable since the phone became required).
- **The e2e's admin test has an `afterAll` safety net** that restores the admin's number and claim, since every suite shares the seeded admin.
- **Reasons in tests:** the suite-level `any` (`prisma` in `auth.service.spec`, `http` in `auth.e2e`) gets typed handles in new lines only (`ANY_DATE`, `refreshTokens()`, `typedServer()`).

> **Amended 2026-12-06 (the user's decision):** the number lock (`pg_advisory_xact_lock`) is replaced by a `phone_claims` table (spec, Approach 7). This adds a migration, a human step, and drops `UQ_accounts_phone`.
>
> **Amended again 2026-12-06 (the user's decision, spec Approach 8):** each revoked refresh token records why (`RefreshTokenRevokedReason`: `ROTATED`, `LOGGED_OUT`, `SIGNED_OUT`; a third migration, human). Only a `ROTATED` token coming back sets off reuse detection; rotation and switch write `ROTATED`, logout `LOGGED_OUT`, password reset / number change / deletion / the alarm `SIGNED_OUT`; a row without a reason counts as `ROTATED`. Tests: each writer's reason; `findLiveSession`'s three cases plus the legacy null; e2e: after a change or a reset, an old device's refresh → 401 `Invalid refresh token` and the new session still refreshes; after a logout, the logged-out token → 401 and the other session survives.

**Files:**
- Create:
  - `src/phone-change/phone-change.module.ts`: imports `AuthModule`, `SocialAuthModule`, `PhoneVerificationModule`, `AccountsModule`; nothing imports it;
  - `phone-change.controller.ts`: `@AccountRoute() @Controller('me')`, `@Put('phone')`;
  - `phone-change.service.ts`;
  - `dto/change-phone.dto.ts`: `{ phone, phoneVerificationToken, proof }`;
  - their specs, including a module wiring spec like `account-deletion.module.spec.ts`;
  - `test/phone-change.e2e-spec.ts` (phone suite 19).
- Modify:
  - `src/app.module.ts`;
  - `prisma/schema.prisma`: `model PhoneClaim { phone @id VarChar(20), accountId uuid FK, createdAt; @@index([accountId], map: "IDX_phone_claims_account"); @@map("phone_claims") }`; `Account.phoneClaims`; `UQ_accounts_phone` → `@@index([phone], map: "IDX_accounts_phone", where: raw("(deleted_at IS NULL)"))`;
  - a new migration `<timestamp>_phone_claims` (hand-edited: the backfill `INSERT … SELECT phone, id FROM accounts WHERE deleted_at IS NULL`);
  - `src/accounts/accounts.service.ts` (`createAccount` a plain insert; `claimPhone`, `releasePhone`);
  - `src/auth/auth.service.ts` (sign-up claims its number);
  - `src/account-deletion/account-deletion.service.ts` (deletion releases it);
  - `src/phone-verification/dto/start-verification.dto.ts` and `phone-verification.service.ts` (`CHANGE_PHONE`, and its 409 like `SIGNUP`);
  - notifications: `ACCOUNT_PHONE_CHANGED: 'account.phoneChanged'`, `AccountPhoneChangedEvent { accountId }`, email + push, `phoneChanged()`, the listener;
  - `prisma/seed.ts`;
  - docs: `docs/superpowers/STATUS.md`, `CLAUDE.md`, the spec (status and "As built"), this plan.

**Interfaces:**
- Consumes: `OwnerProofService.prove` and `OwnerProofType()` (Task 3); `PhoneVerificationService.consume`; `AuthService.startSession(accountId, profile)`; `AccountsService.findProfileToOpen(accountId, preferredProfileId)`.
- Produces:
  - `AccountsService.createAccount(transaction, phone): Promise<string>` (no unique rule left to skip on);
  - `AccountsService.claimPhone(transaction: Prisma.TransactionClient, accountId: string, phone: string): Promise<boolean>`: `phoneClaim.createMany({ data: [{ phone, accountId }], skipDuplicates: true })`, `count === 1`;
  - `AccountsService.releasePhone(transaction: Prisma.TransactionClient, accountId: string, phone: string): Promise<void>`: `phoneClaim.deleteMany({ where: { phone, accountId } })`;
  - `PhoneChangeService.changePhone(account: AuthAccount, dto: ChangePhoneDto): Promise<SessionResponse>`;
  - `PUT /me/phone` → 200.

- [ ] **Step 1 (Claude): Write the tests.**
  - **`changePhone`, in order:**
    - `prove` first, before any transaction; a failing proof spends nothing;
    - then one transaction:
      - `account.updateManyAndReturn({ where: { id, deletedAt: null }, data: { updatedAt }, select: { phone } })`; `[]` → 401;
      - the same number → 400 `This is already your phone number`;
      - consume `{ token, phone: dto.phone, purpose: CHANGE_PHONE }`;
      - `claimPhone(transaction, accountId, dto.phone)` → `false` → 409 `Phone already registered`;
      - `releasePhone(transaction, accountId, <the old number>)`;
      - the phone written;
      - live refresh tokens revoked;
    - after the commit, `account.phoneChanged`, then `startSession(accountId, findProfileToOpen(accountId, account.profileId))` returned;
    - any refusal → no event, no session.
  - **Sign-up:** `claimPhone` runs inside its transaction right after `createAccount`; `false` → 409 `Phone already registered`, nothing else written.
  - **Deletion:** `releasePhone(transaction, accountId, <its number>)` inside its transaction.
  - **`AccountsService`:** `createAccount` a plain create; `claimPhone`'s insert and its `true`/`false`; `releasePhone`'s delete.
  - **Phone start:** `CHANGE_PHONE` is accepted; with a number a live account holds → 409.
  - **The route:** `PUT`, `phone`, `@AccountRoute()`, `@CurrentAccount()` passed.
  - **The module:** wiring spec (the real module graph, database, storage and queue swapped out).
  - **Notifications:** the channels (email + push), the listener, `phoneChanged()`'s exact copy.
  - **E2e (`phone-change.e2e-spec.ts`):**
    - a password account changes with its password → 200, a session that works; `GET /auth/me` shows the new number; the old refresh token → 401; the "전화번호가 변경되었습니다" email;
    - find-email finds it by the new number, not the old one;
    - a social account changes with a fake-verifier sign-in;
    - a wrong password → 400, the number unchanged;
    - a number another account holds → 409, both at `phone/start` and at the change (with a token from before that account took it);
    - `DELETE /me` afterwards needs a proof of the **new** number; one of the old → 400;
    - a change and a sign-up of one number at once (`Promise.all`) → exactly one succeeds, the other 409, never 500, and exactly one claim on the number;
    - the claims follow the account: after a change the new number is claimed and the old released; after `DELETE /me`, none;
    - the seeded admin changes its number with its password, `GET /auth/me` still opens its ADMIN profile, then it changes back (Review Focus 4).
- [ ] **Step 2:** Run `npx jest src/phone-change src/accounts src/auth src/phone-verification src/notifications`. Expected: FAIL.
- [ ] **Step 3 (Claude): the schema**, then `npx prisma generate`, then **the code** to the interfaces. **The seed:** creating the admin creates its claim; an existing admin is left alone and the log says `Platform admin already exists (<email>) — phone unchanged (the app owns it).`; the "already used by another account" check (against `phone_claims`) runs only before creating.
- [ ] **Step 3b (human):** `npx prisma migrate dev --create-only --name phone_claims`; Claude adds the backfill and shows the whole file; then `npx prisma migrate dev`, and again: nothing to apply.
- [ ] **Step 4:** `npm test`, `npm run build`, and lint on the changed files. Expected: PASS.
- [ ] **Step 5 (Claude):** `npm run seed` against the dev database: the log says the phone is unchanged.
- [ ] **Step 6 (human):** the e2e. Expected: all green.
- [ ] **Step 7 (Claude): the docs**, with measured counts only:
  - STATUS.md: the piece complete, the breaking changes, the counts, the latest migration, Mailpit now needed by every suite that signs up with a password;
  - CLAUDE.md: the current state;
  - the spec: built, plus "As built";
  - this plan: each task ✅.
- [ ] **Step 8:** Commit and push: `feat(accounts)!: change your phone number, proven and guarded; docs`.
