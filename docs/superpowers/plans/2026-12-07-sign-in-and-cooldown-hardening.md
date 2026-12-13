# Sign-in and Cooldown Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** close the five gaps left by the follow-up piece: sign-ins and device registrations serialize with sign-outs, the reuse alarm signs out like a reset, join and create refuse a deleted account, and the 7-day cooldown also blocks leaving as the last owner and unlinking a login.

**Architecture:**
- Task 1 puts password and social sign-ins under the account lock with a re-check of their credential, and turns the reuse alarm into a full sign-out-everywhere with its own alert.
- Task 2 serializes device registration (re-checking the token's issue time under the lock) and gives join and create the live lock.
- Task 3 renames the deletion lock to a general cooldown and enforces it on leaving as the last owner and on unlinking, then the docs.

**Tech Stack:** NestJS 11 · Prisma 7 · PostgreSQL · `@nestjs/event-emitter` · Jest + supertest.

**Spec:** `docs/superpowers/specs/2026-12-07-sign-in-and-cooldown-hardening-design.md`

**Working mode:** native. Per task, Claude teaches the concepts, applies the tests first and then the code, and explains the diff file by file. A human runs `prisma migrate` and the e2e. Claude commits and pushes after green.

## Global Constraints

- **The account lock first, on a live account:** `account.updateMany` (or `updateManyAndReturn`) `{ where: { id, deletedAt: null } }`, before any other write of the transaction; count 0 → 401.
- **Times read after the lock:** any `signedOutAt` is `new Date()` taken after the lock statement returns.
- **Exact responses:**
  - sign-in re-check failed: 401 `Invalid credentials` (password) / `Invalid social credential` (social); a deleted account at the lock: 401 `Account cannot sign in`;
  - the cooldown: 403 `{ statusCode: 403, message, cooldownUntil: '<ISO>' }`, with the three messages from the spec ("Account deletion is locked until <ISO>: …", "Leaving as the last owner is locked until <ISO>: …", "Unlinking a login is locked until <ISO>: …", each ending `the account's password or phone number changed recently`).
- **`account.reuseDetected` copy:** subject `[Inventra] 보안을 위해 모든 기기에서 로그아웃되었습니다`, body `계정의 로그인 정보가 다른 곳에서 함께 사용된 것으로 보여, 안전을 위해 모든 기기에서 로그아웃했습니다. 다시 로그인해 주세요. 본인이 한 일이 아니라면 비밀번호를 재설정해 주세요.`; email + push.
- Conditional writes plus a count; events after the commit; Prisma `select`/`where` inline; braces on every body; `{ id: id }`.
- A human runs `prisma migrate` and the e2e.

## Review Focus

1. **A social sign-in whose provider gives no new refresh token** (Kakao): the conditional `lastLoginAt` write still matches the row (count 1), so the sign-in succeeds (Task 1, unit).
2. **The alarm on a deleted account:** nothing is left to sign out; no sign-out writes, no event, still 401 `Refresh token reuse detected` (Task 1, unit).
3. **An owner leaving while another ACTIVE owner remains,** during the cooldown → allowed; only the last ACTIVE owner is refused (Task 3, unit).
4. **A waiting founder withdrawing during the cooldown** → allowed (the withdraw path doesn't check it) (Task 3, unit).
5. **The changing device re-registering with its new token** (issued after the sign-out) → allowed under the lock (Task 2, unit; the phone-change e2e already re-registers).

---

### Task 1: Sign-ins under the lock; the reuse alarm signs out everywhere (no migration) — ✅ done (unit 1652, e2e 393, measured 2026-12-07)

**As built:** as planned.
- Login captures the login id and the verified hash in `const`s before the callback, so the narrowed types survive the closure.
- The alarm lives in `signOutAfterReuse` (`findLiveSession` calls it, then throws).
- `auth.e2e` test 10 got a 30-second timeout, since it waits for the alert's push.

**Files:**
- Modify:
  - `src/auth/auth.service.ts`: `startConfirmedSession`; `login` uses it; `findLiveSession`'s alarm becomes a transaction plus the event; the constructor gains `EventEmitter2` (last);
  - `src/social-auth/social-auth.service.ts`: the known-identity path uses `startConfirmedSession`, its `lastLoginAt` write moved into `confirm` as `updateMany`;
  - notifications: `ACCOUNT_REUSE_DETECTED: 'account.reuseDetected'`, `AccountReuseDetectedEvent { accountId: string; signedOutDeviceTokens: string[] }`, `EMAIL_AND_PUSH`, `reuseDetected()`, the listener (`notifyAccount` with `deviceTokens`).
- Test: `auth.service.spec.ts`, `social-auth.service.spec.ts`, `notifications.listener.spec.ts`, `event-channels.spec.ts` (automatic); e2e `test/auth.e2e-spec.ts` (test 10).

**Interfaces:**
- Produces: `AuthService.startConfirmedSession(accountId: string, profile: OpenProfileSummary | null, confirm: (transaction: Prisma.TransactionClient) => Promise<void>): Promise<SessionResponse>`.

- [ ] **Step 1 (Claude): Write the tests.**
  - **Login:** inside one transaction, in order: the live lock `{ where: { id: 'account-1', deletedAt: null } }` → `accountLoginMethod.count({ where: { id: <login id>, passwordHash: <the verified hash> } })` → `refreshToken.create`; count 0 → 401 `Invalid credentials`, no session; the lock's count 0 → 401 `Account cannot sign in`.
  - **Social sign-in:** inside the transaction, `accountLoginMethod.updateMany({ where: { id: login.id }, data: { lastLoginAt, …refreshToken? } })` before the insert; count 0 → 401 `Invalid social credential`; a Kakao identity (no refresh token) → count 1, signed in (Review Focus 1).
  - **The alarm:** a `ROTATED` token → one transaction: the live lock, then `account.update({ signedOutAt: <time after the lock> })`, revoke every live session `SIGNED_OUT`, read and delete the devices; after the commit `account.reuseDetected` `{ accountId, signedOutDeviceTokens }`; then 401 `Refresh token reuse detected`. On a deleted account (lock count 0): no `update`, no revoke, no event, the same 401 (Review Focus 2).
  - **Notifications:** the listener calls `notifyAccount` with `reuseDetected()` and `deviceTokens`; the exact copy.
  - **E2e (auth.e2e test 10):** the member registers a device before the rotation; after the replayed token: the device row is gone, a `PUSH` notification for `account.reuseDetected` to that token (SENT), and the member's earlier access token → 401 on `GET /auth/me`.
- [ ] **Step 2:** Run `npx jest src/auth src/social-auth src/notifications`. Expected: FAIL.
- [ ] **Step 3 (Claude): the code.**
- [ ] **Step 4:** `npm test`, `npm run build`, and lint on the changed files. Expected: PASS.
- [ ] **Step 5 (human):** the e2e. Expected: all green.
- [ ] **Step 6:** Commit and push: `fix(auth): sign-ins serialize with sign-outs; the reuse alarm signs out everywhere`.

### Task 2: Device registration under the lock; join and create refuse a deleted account (no migration) — ✅ done (unit 1662, e2e 393, measured 2026-12-08)

**As built:** as planned.
- The decorator's own test is in `account-decorators.spec.ts`, beside `@CurrentAccount()`.
- The guard now types its request (`getRequest<{ headers, account?, profile?, accessTokenIssuedAtMs? }>()`), so the new assignment isn't an unsafe member access; the whole guard file is lint-clean.
- A create refused for a deleted account goes through the existing `.catch`, which deletes the uploaded certificate.

**Files:**
- Create: `src/auth/decorators/access-token-issued-at.decorator.ts` (`AccessTokenIssuedAt()`, reading `request.accessTokenIssuedAtMs`).
- Modify: `src/auth/guards/jwt-auth.guard.ts` (sets `request.accessTokenIssuedAtMs`); `src/devices/devices.controller.ts`, `devices.service.ts`; `src/accounts/account-companies.service.ts`.
- Test: the guard spec, the devices specs, `account-companies.service.spec.ts`.

**Interfaces:**
- Produces: `DevicesService.register(accountId: string, input: { token: string; platform: DevicePlatform }, tokenIssuedAtMs: number): Promise<void>`.

- [ ] **Step 1 (Claude): Write the tests.**
  - **Guard:** with and without a company open, `request.accessTokenIssuedAtMs` is the verified token's `issuedAtMs`.
  - **Devices:** the provider check before the transaction; inside: `account.updateManyAndReturn({ where: { id, deletedAt: null }, data: { updatedAt }, select: { signedOutAt: true } })` → `[]` → 401; `tokenIssuedAtMs < signedOutAt` → 401, no upsert; issued after → the upsert through the transaction (Review Focus 5); the controller passes the decorator's value.
  - **Join:** the transaction starts with the live lock; count 0 → 401, no profile inserted, no proof spent. **Create:** its lock has `deletedAt: null`; count 0 → 401.
- [ ] **Step 2:** Run `npx jest src/auth/guards src/devices src/accounts`. Expected: FAIL.
- [ ] **Step 3 (Claude): the code.**
- [ ] **Step 4:** `npm test`, `npm run build`, and lint on the changed files. Expected: PASS.
- [ ] **Step 5 (human):** the e2e. Expected: all green (regression; the races aren't reproducible end to end).
- [ ] **Step 6:** Commit and push: `fix(devices,accounts): register devices and join or create companies under the live account lock`.

### Task 3: The cooldown also blocks leaving as the last owner and unlinking; docs (one migration) — ✅ done (unit 1674, e2e 394, measured 2026-12-08)

**As built:** as planned.
- Migration `20261207162039_account_cooldown`: Prisma generated a drop-and-add, which was replaced by the `RENAME COLUMN` before it was applied.
- The procedure's check sits in the "last ACTIVE owner, not a removal" branch, before the candidates are read. A named successor doesn't get past it.
- Unlink's `now` is taken just before its lock statement, as deletion's is.
- The e2e covers removing a member, not changing a role (ruling: the role-change code is untouched and has no cooldown check).

**Files:**
- Modify:
  - `prisma/schema.prisma`: `deletionLockedUntil` → `cooldownUntil DateTime? @map("cooldown_until") @db.Timestamptz(6)`;
  - a new migration `<timestamp>_account_cooldown` (hand-edited: `ALTER TABLE "accounts" RENAME COLUMN "deletion_locked_until" TO "cooldown_until";`);
  - `src/accounts/accounts.service.ts`: `COOLDOWN_DAYS = 7` (replaces `DELETION_LOCK_DAYS`);
  - `src/auth/account-recovery.service.ts`, `src/phone-change/phone-change.service.ts`: write `cooldownUntil`;
  - `src/account-deletion/account-deletion.service.ts`: reads `cooldownUntil`; the 403 body `cooldownUntil` and the new message;
  - `src/profiles/leaving.service.ts`: `leave` locks the live account first, reading `cooldownUntil`, and passes it as `cooldownUntil` to `leaveInTransaction`, which refuses only the last ACTIVE owner;
  - `src/social-auth/login-methods/login-methods.service.ts`: `unlink`'s lock becomes `updateManyAndReturn` on a live account, reading `cooldownUntil`;
  - docs: `CLAUDE.md`, `docs/superpowers/STATUS.md` (the app contract lines for rulings 7 and 8), the spec ("As built"), this plan.
- Test: the reset, change, deletion, leaving and login-methods specs; e2e `test/phone-change.e2e-spec.ts`.

- [ ] **Step 1 (Claude): Write the tests.**
  - **Reset and change:** write `cooldownUntil` (not `deletionLockedUntil`).
  - **Deletion:** the 403 body `{ statusCode, message: 'Account deletion is locked until <ISO>: the account's password or phone number changed recently', cooldownUntil }`.
  - **Leaving:** `leave` locks the live account before the company (`updateManyAndReturn` … `select: { cooldownUntil: true }`); the last ACTIVE owner with a window ahead → 403 (exact body), before any successor is chosen or anything written; another ACTIVE owner remaining → allowed (Review Focus 3); a member → allowed; `withdraw` → allowed (Review Focus 4); a passed window → allowed.
  - **Unlink:** the live lock reads `cooldownUntil`; a window ahead → 403 (exact body), nothing deleted or disconnected; passed → as today; lock count 0 → 401.
  - **E2e (phone-change):** a password account with a company it owns (approved by the admin) and a member; right after a number change: unlinking a login → 403 with `cooldownUntil`; leaving → 403; removing the member → 204; then the window moved into the past → unlinking → 204. `DELETE /me`'s 403 reads `cooldownUntil`.
- [ ] **Step 2:** Run `npx jest src/auth src/phone-change src/account-deletion src/profiles src/social-auth`. Expected: FAIL.
- [ ] **Step 3 (Claude): the schema**, then `npx prisma generate`, then **the code**.
- [ ] **Step 4 (human):** `npx prisma migrate dev --create-only --name account_cooldown`; Claude replaces Prisma's drop-and-add with the `RENAME COLUMN` and shows the whole file; then `npx prisma migrate dev`, and again: nothing to apply.
- [ ] **Step 5:** `npm test`, `npm run build`, and lint on the changed files. Expected: PASS.
- [ ] **Step 6 (human):** the e2e. Expected: all green.
- [ ] **Step 7 (Claude): the docs**, measured counts only.
- [ ] **Step 8:** Commit and push: `feat(accounts)!: the 7-day cooldown also blocks leaving as the last owner and unlinking; docs`.

### Final review fix pass (no migration) — ✅ done (unit 1688, e2e 394, measured 2026-12-14)

A fresh reviewer (range `69d1cad..30e7e7e`) said "with fixes". The user's decisions (2026-12-08): fix #1 and #2, accept #3 as a known gap, fix the minors.

**As built:**
- **#1, a copied refresh token signs the account out at most once:** `signOutAfterReuse(accountId, rotatedAt)` gets the copy's `refresh_tokens.revoked_at`; its lock (`updateManyAndReturn`, live account) reads `signed_out_at`; `signedOutAt >= rotatedAt` → nothing written, no alert, the same 401. Two replays at once: the second reads the first's sign-out under the lock.
- **#2, a number change or a link can't outlive a sign-out everywhere:** `PUT /me/phone`, `POST /accounts/me/login-methods` and `POST /accounts/me/login-methods/local` take `@AccessTokenIssuedAt()`; each lock reads `signed_out_at`, and a token issued before it → 401 (nothing written, no proof spent). The number change's new session is saved inside its transaction (`AuthService.startSession(accountId, profile, client = this.prisma)`).
- **#3 accepted:** promoting a member to OWNER and then leaving during the cooldown (STATUS.md, the known gap).
- **Minors:** `@AccessTokenIssuedAt()` fails closed (not a finite number → 401); the alarm's unit tests run on their own transaction mock; the fake-timer test restores real timers in `finally`; create's 401 test asserts the certificate delete; the app-contract line on a second concurrent refresh; CLAUDE.md names the lock rule's exceptions; STATUS.md's rolling-deploy note.
- **E2e:** test 10 signs in again after the alarm, replays the same copy (401 `Refresh token reuse detected`), and the new session keeps working (`GET /auth/me` 200, its refresh 201).
- RED 25 failed (6 suites) → GREEN 1688/1688 (106 suites); build, tsc and lint clean.

### The rename (one migration) — ✅ done (unit 1688, e2e 394 on 40 migrations, measured 2026-12-14)

The user's choice (2026-12-13), its own commit after the fix pass: `signedOutAt` → `lastSignedOutAt` (column `last_signed_out_at`) in the schema, the 7 files that read or write it and their 6 specs; CLAUDE.md and STATUS.md say the new name; this plan's and the spec's earlier text keep the old one. Migration `20261213153847_account_last_signed_out_at`: Prisma's drop-and-add replaced by `ALTER TABLE "accounts" RENAME COLUMN "signed_out_at" TO "last_signed_out_at";` before it was applied. RED 68 failed (6 suites, the specs renamed first) → GREEN 1688/1688.
