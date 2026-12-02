# The Business Registration Certificate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a company request carries its 사업자등록증; the admin lists waiting companies with their certificates and approves or refuses (반려, with an optional message); a refused or withdrawn request frees its tax ID and its file; refusal messages, for companies and join requests, are stored with the decision and readable at `GET /me/requests`.

**Architecture:**
- Task 1 is one migration (`companies.approved_at`, `companies.certificate_key`, `membership_changes.message`, a backfill, and a partial tax-ID index). On top of it, `POST /me/companies` becomes a multipart upload, and approval records `approved_at`.
- Task 2 builds the admin's review: the waiting list, and refusal with a message.
- Task 3 handles the person's side: a withdrawal only ever withdraws and deletes its file, declining a join request gains a message, and `GET /me/requests`. Then the docs.

**Tech Stack:** NestJS 11 (`FileInterceptor`, `ParseFilePipe`, `FileTypeValidator` with magic-number checks) · Prisma 7 · PostgreSQL · S3/MinIO via the global `StorageService` · Jest + supertest.

**Spec:** `docs/superpowers/specs/2026-11-30-company-certificate-design.md`

**Working mode:** native. Per task, Claude teaches the concepts, applies the tests first and then the code, and the user reviews the diff file by file. A human runs every `prisma migrate` command and the e2e. Claude commits and pushes after green.

## Global Constraints

- Files: JPEG, PNG, WebP or PDF (`image/jpeg`, `image/png`, `image/webp`, `application/pdf`), at most 10 MB; key `companies/<companyId>/certificate.<ext>`, the extension from the validated MIME type (`jpg`, `png`, `webp`, `pdf`).
- Refusal message: optional, trimmed, at most 500 characters, blank counts as none; stored in `membership_changes.message` on the `DECLINED` row.
- Exact responses:
  - 404 `Company not found`;
  - 400 `This company is not waiting for approval`;
  - 409 `This company was just changed; reload`;
  - 403 `Only the platform admin can review companies`;
  - 409 `This member was just changed; reload` (a withdrawal whose status changed).
- Exact copy (반려):
  - company: subject `[Inventra] 회사 가입 요청이 반려되었습니다`, body `${companyName} 회사 가입 요청이 반려되었습니다. 사업자등록증을 확인한 뒤 다시 요청해 주세요.`;
  - join request: unchanged first line;
  - both, with a message: a second line `반려 사유: ${reason}`.
- File deletion is after the commit, best-effort, and logged: the only error ever caught is the storage call's, to log it.
- Conditional writes plus a count; events after the commit; Prisma `select`/`where` inline; braces on every body; `{ id: id }`.
- A human runs `prisma migrate` and the e2e.

## Review Focus

1. **A create whose transaction fails** (a taken tax ID, already waiting, a bad email proof) leaves no file in storage, and the client sees the original error, even if the delete fails (Task 1, unit).
2. **A text file renamed `.png`** is refused (400): the bytes are checked, not the name (Task 1, e2e).
3. **An approved company that then closes** keeps its tax ID: a new request with it → 409 (Task 1, e2e).
4. **The admin approving while the founder withdraws** never leaves an approved-then-closed company: either approved and open, or withdrawn with its tax ID free (Task 3, e2e).
5. **A company waiting at migration time** stays waiting after the backfill (`approved_at` null) and still shows in the admin's list (Task 1, migration check; Task 2, e2e).

---

### Task 1: The migration; creating with a certificate; approval records `approved_at` — ✅ done (unit 1442, e2e 341, measured 2026-11-30)

**As built:**
- **Two type checks on the file:** the bytes (`FileTypeValidator`) **and** the declared type (the same validator with `skipMagicNumbersValidation: true`). Nest's byte check ignores the declared type, and the stored extension comes from it (`CERTIFICATE_EXTENSIONS` in the service); without the second check, a real PNG declared as `application/octet-stream` would have been stored as `certificate.undefined`. Comments on both sides say to keep the two lists of four in step.
- **The cleanup** is a `.catch` on `createInTransaction` (the old transaction body, moved into its own method): delete the file quietly, then rethrow the same error.
- **Review Focus 3** is covered by `leaving.e2e`'s existing "closing is final: its tax ID stays taken (409)" (an approved company that then closed), now creating with the form.
- `accounts.e2e`'s HTTP server is now typed (`Parameters<typeof request>[0]`), which took its lint problems from 84 to 47.
- Migration `20261130134945_company_certificates`; the backfill marked 0 companies on the dev database (it had none).

**Files:**
- Modify:
  - `prisma/schema.prisma` (`Company.approvedAt`, `Company.certificateKey`, `taxId`'s index; `MembershipChange.message`) and a new migration `<timestamp>_company_certificates` (hand-edited);
  - `src/accounts/accounts.controller.ts` (`create`: multipart) and `src/accounts/account-companies.service.ts` (`create`);
  - `src/companies/companies.controller.ts` and `src/companies/companies.service.ts` (`approveCompany`);
  - `test/helpers/accounts.ts` (`createCompany`).
- Test:
  - `src/accounts/account-companies.service.spec.ts`, `src/accounts/accounts.controller.spec.ts`;
  - `src/companies/companies.service.spec.ts`, `src/companies/companies.controller.spec.ts`;
  - `test/accounts.e2e-spec.ts`; `test/leaving.e2e-spec.ts` (its direct posts);
  - `test/{auth,notifications,push}.e2e-spec.ts` (`findUnique` by `taxId` → `findFirst`).

**Interfaces:**
- Produces:
  - `AccountCompaniesService.create(account: AuthAccount, dto: CreateCompanyDto, certificate: Express.Multer.File): Promise<CompanyProfileView>`;
  - `CompaniesService.approveCompany(caller: AuthProfile, companyId: string)` (returns the approved owner profile, as today);
  - columns `approvedAt`, `certificateKey`, `message` (on `MembershipChange`);
  - `CERTIFICATE_PNG: Buffer` (a valid 1x1 PNG) exported from `test/helpers/accounts.ts`.

- [ ] **Step 1 (Claude): Write the tests.**
  - **`create`** (unit):
    - the file is put first, with the key `companies/<id>/certificate.png` and its MIME type, before `$transaction`;
    - the company row gets that `id` and `certificateKey`;
    - a throw inside the transaction (409 tax ID, 409 already waiting, 400 bad proof) → `deleteObject(key)`, then the **same** error rethrown;
    - a failing `deleteObject` is logged and still rethrows the original error (Review Focus 1);
    - the platform admin → 403 before any upload.
  - **The route** (`accounts.controller.spec.ts`): `FileInterceptor('certificate')`; a `ParseFilePipe` with `MaxFileSizeValidator(10 * 1024 * 1024)` and `FileTypeValidator` for the four types.
  - **`approveCompany`** (unit):
    - a non-ADMIN caller → 403 `Only the platform admin can review companies`;
    - no company → 404 `Company not found`;
    - `approvedAt` or `deletedAt` set → 400 `This company is not waiting for approval`;
    - in one transaction: `company.updateMany({ where: { id, approvedAt: null, deletedAt: null }, data: { approvedAt: <Date> } })`, then the owner's `profile.updateMany({ where: { companyId, role: { code: 'OWNER' }, status: PENDING_APPROVAL }, data: { status: ACTIVE } })`; either count 0 → 409 `This company was just changed; reload`;
    - `company.approved` only after the commit.
  - **The approve route:** `ParseUUIDPipe` on `id`; `@CurrentProfile()` passed.
  - **E2e** (`accounts.e2e-spec.ts`):
    - `createCompany` sends a form with `CERTIFICATE_PNG`, and the stored key's object exists;
    - no file → 400; `Buffer.from('not an image')` as `x.png` → 400 (Review Focus 2); a minimal PDF (`%PDF-1.4` …) → 201;
    - the admin approves → `approved_at` set;
    - an approved company whose lone owner then leaves (it closes) keeps its tax ID: a new request with it → 409 `Tax ID already registered` (Review Focus 3);
    - a non-admin approving → 403.
  - **Existing e2e:** direct posts to `/me/companies` in `accounts.e2e` and `leaving.e2e` → forms with `CERTIFICATE_PNG`; `findUnique({ where: { taxId } })` → `findFirst` in `auth`, `notifications`, `push`.
- [ ] **Step 2:** Run `npx jest src/accounts src/companies`. Expected: FAIL.
- [ ] **Step 3 (Claude): the schema**, then `npx prisma generate`.
  - `approvedAt DateTime? @map("approved_at") @db.Timestamptz(6)` and `certificateKey String? @map("certificate_key") @db.VarChar(255)` on `Company`.
  - `taxId`: drop `@unique`; add `@@unique([taxId], map: "UQ_companies_tax_id", where: raw("((approved_at IS NOT NULL) OR (deleted_at IS NULL))"))`.
  - `message String? @db.VarChar(500)` on `MembershipChange`.
- [ ] **Step 4 (Claude, read-only psql):** record the backfill's expected count. Companies with **no** OWNER profile in `PENDING_APPROVAL`: `SELECT count(*) FROM companies c WHERE NOT EXISTS (SELECT 1 FROM profiles p JOIN roles r ON r.id = p.role_id WHERE p.company_id = c.id AND r.code = 'OWNER' AND p.status = 'PENDING_APPROVAL')`. Also record the number of waiting companies.
- [ ] **Step 5 (human):** `npx prisma migrate dev --create-only --name company_certificates`.
- [ ] **Step 6 (Claude, before it's applied):** edit the SQL so that, after the `ADD COLUMN`s and before the new `CREATE UNIQUE INDEX`, it runs the backfill: `UPDATE "companies" c SET "approved_at" = c."created_at" WHERE NOT EXISTS (…the same subquery…)`. Show the whole file to the user.
- [ ] **Step 7 (human):** `npx prisma migrate dev`.
- [ ] **Step 8 (Claude + human, Review Focus 5):**
  - Claude, read-only psql: `SELECT count(*) FROM companies WHERE approved_at IS NOT NULL` equals Step 4's count, and the waiting companies all have `approved_at` null;
  - Claude: `pg_indexes` shows `UQ_companies_tax_id` with exactly the schema's `raw(…)` text (if not, fix the schema to Postgres's stored form);
  - the human runs `npx prisma migrate dev` again: nothing to apply.
- [ ] **Step 9 (Claude): the code** to the interfaces.
  - `create`: the company id comes from `randomUUID()` (`node:crypto`); `putObject` happens before the transaction; on a throw, delete, then rethrow. The id must be passed in the company's `createManyAndReturn` data.
  - `approveCompany(caller, companyId)`: the checks, then the transaction, then the event.
  - The controllers wire them up.
- [ ] **Step 10:** `npm test`, `npm run build`, and lint on the changed files. Expected: PASS.
- [ ] **Step 11 (human):** `npm run test:e2e 2>&1 | tee e2e.log`. Expected: all green.
- [ ] **Step 12:** Commit and push: `feat(companies)!: a company request carries its business registration certificate; approved_at frees refused tax IDs`.

### Task 2: The admin's review: the waiting list, and refusal with a message — ✅ done (unit 1468, e2e 348, measured 2026-12-02)

**As built:**
- **The e2e's 403 test uses its own ACTIVE owner** (tax ID 45, `suiteAccounts(...).registerOwner`). The first run switched the suite's shared `owner` session into company one: `/auth/switch` revokes the refresh token it is given, so a later test's switch with that token was a reuse, which ends every session of the account (401). Tests that switch must not share a session with later tests.
- One more e2e than listed: a 501-character reason → 400, and nothing refused.
- The listener reads the refused company's name **without** a `deletedAt: null` filter (it is soft-deleted by then). A failed certificate delete is logged as a warning naming the key; the refusal stays 204.
- `companies.refuse` is a permission **row**, not schema: every database needs `npm run seed` after the deploy, or the admin gets 403 too.
- No migration (Task 1 added `membership_changes.message`).

**Files:**
- Modify:
  - `src/companies/companies.controller.ts`, `src/companies/companies.service.ts`, and a new `src/companies/dto/refuse-company.dto.ts`;
  - `src/membership-history/membership-change.ts` (`message`), `membership-history.service.ts` (`record` writes it, `page` selects it) and `membership-change-view.ts` (`message`);
  - `src/notifications/{notification-events,event-channels,notification-templates,notifications.listener}.ts`;
  - `prisma/seed.ts` (`companies.refuse`).
- Test: `src/companies/*.spec.ts`, `src/membership-history/*.spec.ts`, `src/notifications/notifications.listener.spec.ts`, `test/accounts.e2e-spec.ts`.

**Interfaces:**
- Consumes: Task 1's columns; `approveCompany`'s checks (reuse their order).
- Produces:
  - `CompaniesService.listWaiting(caller: AuthProfile): Promise<WaitingCompanyView[]>`, where `WaitingCompanyView { id: string; name: string; taxId: string; ownerName: string; createdAt: Date; certificateUrl: string | null }`;
  - `CompaniesService.refuse(caller: AuthProfile, companyId: string, dto: RefuseCompanyDto): Promise<void>`;
  - `RefuseCompanyDto { reason?: string }`, with `@Transform` (trim; blank → `undefined`), `@IsOptional @IsString @MaxLength(500)`;
  - `MembershipChangeInput.message?: string | null` and `MembershipChangeView.message: string | null`;
  - `NotificationEvent.COMPANY_REFUSED = 'company.refused'`, `CompanyRefusedEvent { companyId: string; ownerProfileId: string; refusedByProfileId: string; reason: string | null }`, `EMAIL_AND_PUSH`;
  - `notificationTemplates.companyRefused(companyName: string, reason: string | null): RenderedMessage`;
  - seed `{ code: 'companies.refuse', name: 'Refuse company requests' }` (in no role list: the admin holds every permission).

- [ ] **Step 1 (Claude): Write the tests.**
  - **`listWaiting`**:
    - non-ADMIN → 403;
    - `where: { approvedAt: null, deletedAt: null }`, oldest first;
    - `ownerName` from the OWNER profile;
    - `certificateUrl` = `presignGetUrl(key)`, or null when no key.
  - **`refuse`**:
    - non-ADMIN → 403; 404 / 400 as approve;
    - one transaction: `company.updateMany({ where: { id, approvedAt: null, deletedAt: null }, data: { deletedAt: <Date>, deletedByProfileId: <admin> } })` (count 0 → 409), then the owner's profile → `REJECTED` guarded on `PENDING_APPROVAL` (count 0 → 409), then one `DECLINED` row with `message`;
    - after the commit: `company.refused` with `reason`, then `deleteObject(certificateKey)` (a failure logged, still 204); nothing sent and nothing deleted on a throw.
  - **The DTO:** `'  '` → no reason; 501 characters → refused; 500 → accepted.
  - **History:** `record` writes `message` (null when absent); `page`'s view includes it.
  - **Routes:** `GET waiting` (`companies.approve`); `PATCH :id/refuse` (`companies.refuse`, 204, `ParseUUIDPipe`, `@Body() RefuseCompanyDto`).
  - **Listener and template:** `company.refused` → `notifyProfiles({ profileIds: [ownerProfileId], excludeProfileId: refusedByProfileId, eventType: 'company.refused', message: companyRefused(<name>, reason), data: { companyId } })`. `companyRefused('UPL Co', null)` → the one-line body; `companyRefused('UPL Co', '번호가 다릅니다.')` → the same body plus `\n반려 사유: 번호가 다릅니다.`
  - **E2e:**
    - the admin's `GET /companies/waiting` lists a fresh request; its `certificateUrl` downloads exactly `CERTIFICATE_PNG`;
    - refuse with `{ reason }` → 204: the owner's profile `REJECTED`; the `DECLINED` row holds the message; a `company.refused` notification for the owner whose body ends with `반려 사유: <reason>`; the owner's old session → 401; the stored object is gone; the same account with the **same tax ID** creates again → 201;
    - approve and refuse at once → exactly one succeeds;
    - a non-admin on the list or refuse → 403.
- [ ] **Step 2:** Run `npx jest src/companies src/membership-history src/notifications`. Expected: FAIL.
- [ ] **Step 3 (Claude): the code** to the interfaces. `listWaiting` reads companies with their OWNER profile through a relation select, inline. `refuse` follows `approveCompany`'s check order.
- [ ] **Step 4 (Claude):** `npm run seed` twice; read-only psql: `companies.refuse` is held by ADMIN only.
- [ ] **Step 5:** `npm test`, `npm run build`, and lint on the changed files. Expected: PASS.
- [ ] **Step 6 (human):** the e2e. Expected: all green.
- [ ] **Step 7:** Commit and push: `feat(companies): the admin lists waiting companies and refuses them, with a message`.

### Task 3: Withdrawals only withdraw; declining with a message; `GET /me/requests`; docs — ✅ done (unit 1501, e2e 357, measured 2026-12-02)

**As built** (details in the spec's "As built"):
- **Withdrawing has its own endpoint**, `POST /profiles/me/withdraw` (204), and `leave` is for members (a waiting caller → 400). Each passes its one status as `expectedStatus` (withdraw: `PENDING_APPROVAL`, leave: `ACTIVE`), not `caller.status`: the intent is the URL's, so no read can be too early.
- **Step 4's write is guarded on `leaver.status`**, not the allowed list: a join approval (no company lock) landing between the re-read and the write is now 409. Two existing unit tests that pinned the old guard and outcome were updated.
- `withdrawnCertificateKey` is deleted by `withdraw` and `deleteAccount`; `leave` never gets one.
- Three more e2e than listed: a waiting caller on `leave` → 400; a member on `withdraw` → 409; the admin's `GET /me/requests` → `[]`. Two older tests (the newcomer's withdrawal, the decline-vs-withdraw race) now use `/withdraw`.

**Files:**
- Modify:
  - `src/profiles/leaving.service.ts` (`expectedStatus`; the closed company's certificate);
  - `src/account-deletion/account-deletion.service.ts` (delete withdrawn certificates);
  - `src/profiles/profiles.service.ts`, `src/profiles/profiles.controller.ts`, and a new `src/profiles/dto/decline-request.dto.ts`;
  - `src/notifications/{notification-events,notification-templates,notifications.listener}.ts` (`reason` on `member.declined`);
  - `src/accounts/accounts.controller.ts` and `src/accounts/accounts.service.ts` (`listRequests`).
- Test: `src/profiles/{leaving.service,profiles.service,profiles.controller}.spec.ts`, `src/account-deletion/account-deletion.service.spec.ts`, `src/accounts/{accounts.service,accounts.controller}.spec.ts`, `src/notifications/notifications.listener.spec.ts`, `test/leaving.e2e-spec.ts`, `test/profiles.e2e-spec.ts`, `test/accounts.e2e-spec.ts`.
- Docs: `docs/superpowers/STATUS.md`, `CLAUDE.md`, the spec (status and "As built"), this plan (✅).

**Interfaces:**
- Consumes: Task 1's `certificateKey` and `approvedAt`; Task 2's `MembershipChangeInput.message`.
- Produces:
  - `leaveInTransaction` input gains `expectedStatus?: ProfileStatus`; `LeaveOutcome` gains `withdrawnCertificateKey: string | null` (set when the closing company was never approved and has a key);
  - `ProfilesService.decline(caller: AuthProfile, profileId: string, dto: DeclineRequestDto): Promise<void>`;
  - `DeclineRequestDto { reason?: string }` (the same rules as `RefuseCompanyDto`);
  - `MemberDeclinedEvent.reason: string | null`; `memberDeclined(companyName: string, reason: string | null)`;
  - `AccountsService.listRequests(accountId: string): Promise<AccountRequestView[]>`, where `AccountRequestView { profileId: string; company: { id: string; name: string }; kind: 'create' | 'join'; status: 'WAITING' | 'DECLINED'; declinedAt: Date | null; message: string | null }`;
  - `GET /me/requests` on `AccountsController` (an `@AccountRoute()` already, on the class).

- [ ] **Step 1 (Claude): Write the tests.**
  - **`leaveInTransaction`:**
    - `expectedStatus` given and the re-read status differs → 409 `This member was just changed; reload`, nothing written, no events;
    - `leave` passes `caller.status`; `remove` and account deletion pass none;
    - the closing write becomes `updateManyAndReturn` with `select: { approvedAt: true, certificateKey: true }`: `withdrawnCertificateKey` is the key when `approvedAt` is null, else null.
  - **`leave` and `deleteAccount`:** after the commit, `deleteObject(withdrawnCertificateKey)` for each non-null key (a failure logged, still a success); none on a throw.
  - **`decline`:** the row's `message` = the trimmed reason or null; the event's `reason`. The route takes `@Body() DeclineRequestDto`.
  - **`memberDeclined`:** with a reason → plus `\n반려 사유: ${reason}`.
  - **`listRequests`:**
    - `where: { accountId, deletedAt: null, status: { in: [PENDING_APPROVAL, REJECTED] } }`, newest first;
    - `kind` from the role (OWNER → `create`, none → `join`);
    - `declinedAt` and `message` from the latest `DECLINED` row (a relation select, `orderBy createdAt desc, take 1`);
    - a refused company's name (the company read with no `deletedAt` filter).
  - **E2e:**
    - **approve and withdraw at once** (`Promise.all`) → exactly one succeeds; the company is either approved and open, or deleted with `approved_at` null and its tax ID free; never both approved and deleted (Review Focus 4);
    - a join request approved while its sender withdraws → exactly one succeeds;
    - a founder withdraws → the certificate object is gone, and the tax ID is free (a new request with it → 201);
    - an owner declines with a reason → it's on the row, in the notification, and in the requester's `GET /me/requests` (`DECLINED`, with the message); 501 characters → 400;
    - `GET /me/requests` lists a waiting request as `WAITING` and a refused company request (Task 2) as `DECLINED`, with its name.
- [ ] **Step 2:** Run the affected specs. Expected: FAIL.
- [ ] **Step 3 (Claude): the code** to the interfaces.
- [ ] **Step 4:** `npm test`, `npm run build`, and lint on the changed files. Expected: PASS.
- [ ] **Step 5 (human):** the e2e. Expected: all green.
- [ ] **Step 6 (Claude): the docs, with measured counts only.**
  - STATUS.md: the three tasks, the migration, the breaking changes (the multipart create; approve's errors), the counts, the next piece (changing your phone number).
  - CLAUDE.md: the current state and the unit count.
  - The spec: "built", plus "As built". This plan: ✅.
- [ ] **Step 7:** Commit and push: `feat(profiles,accounts): withdrawals only withdraw; refusal messages; GET /me/requests; docs`.
