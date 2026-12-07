# Final-Review Follow-ups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** close the four findings the user decided after the phone-change review: a refresh can't outlive a same-instant sign-out, "email already registered" means a password login everywhere, signed-out devices hear once and then stop, and an account can't be deleted for 7 days after a password reset or a number change.

**Architecture:** Task 1 changes behavior only (no schema): conditional rotation in `AuthService`, sign-up's email check, and device tokens read-then-deleted in the reset and change transactions, with their events carrying the tokens to a `notifyAccount` that can push to given tokens. Task 2 adds `accounts.deletion_locked_until` (one migration), set by reset and change and checked by `DELETE /me`, then the docs.

**Tech Stack:** NestJS 11 · Prisma 7 · PostgreSQL · `@nestjs/event-emitter` · Jest + supertest · the fake push sender · Mailpit.

**Spec:** `docs/superpowers/specs/2026-12-06-final-review-follow-ups-design.md`

**Working mode:** native. Per task, Claude teaches the concepts, applies the tests first and then the code, and explains the diff file by file. A human runs `prisma migrate` and the e2e. Claude commits and pushes after green.

## Global Constraints

- **Cooldown:** 7 days, from the moment of a password reset or a number change; `deletionLockedUntil = now + 7 days`, written every time (a later change moves it later).
- **Exact responses:**
  - `DELETE /me` while locked → **403**, body `{ statusCode: 403, message: 'Account deletion is locked until <ISO date>: its password or phone number changed recently', deletionLockedUntil: '<ISO date>' }` (as email start's 429 carries `retryAfterSeconds`);
  - rotation that finds the token already revoked → 401 `Invalid refresh token`.
- **"Email already registered"** = a **password** login (`method: 'local'`) has the address, at the code start and at sign-up alike.
- **`notifyAccount`'s `deviceTokens`:** given (even `[]`) → push to exactly those; absent → look up the account's devices as today.
- Conditional writes plus a count; events after the commit; Prisma `select`/`where` inline; braces on every body; `{ id: id }`.
- A human runs `prisma migrate` and the e2e.

## Review Focus

1. **A number change or reset on an account with no registered devices** → the alert email goes out and no push is attempted: `deviceTokens: []` must mean "nobody", not "look them up" (Task 1, a unit test on `notifyAccount`).
2. **The device that made the number change** is among the signed-out tokens: it gets the alert, its row is gone, and `POST /devices` with the same token brings it back (Task 1, e2e).
3. **A lock that has already passed** (`deletionLockedUntil` in the past) is no lock: `DELETE /me` proceeds (Task 2, unit).
4. **A refused deletion during the cooldown doesn't spend the phone proof:** the same `DELETE_ACCOUNT` token works once the lock passes (Task 2, e2e).
5. **A password sign-up with an address a social login mentions** gets 201 and makes a separate account; the social account still signs in (Task 1, e2e).

---

### Task 1: Sessions, devices and the one email rule (no migration) — ✅ done (unit 1626, e2e 390, measured 2026-12-06)

**As built:** as planned, with no rulings needed.
- The reset's transaction returns `{ accountId, signedOutDeviceTokens } | null`; the change's returns the token list.
- `notifyAccount` maps the looked-up devices to plain tokens, so the given list and the lookup share one loop.
- The e2e registers devices through `POST /devices`, which is an `@AccountRoute()`, so it works with no company open.

**Files:**
- Modify:
  - `src/auth/auth.service.ts` (`revokeSession` conditional; `isLoginEmailTaken` local only);
  - `src/notifications/notifications.service.ts` (`notifyAccount` gains `deviceTokens?`);
  - `src/notifications/notification-events.ts` (`signedOutDeviceTokens` on `AccountPasswordResetEvent` and `AccountPhoneChangedEvent`);
  - `src/notifications/notifications.listener.ts` (both handlers pass the tokens);
  - `src/auth/account-recovery.service.ts`, `src/phone-change/phone-change.service.ts` (read then delete the devices inside the transaction; the events carry them).
- Test: the specs beside each; e2e `test/phone-change.e2e-spec.ts`, `test/account-recovery.e2e-spec.ts`, `test/social-auth.e2e-spec.ts`.

**Interfaces:**
- Produces:
  - `NotificationsService.notifyAccount(input: { accountId: string; eventType: NotificationEventName; message: RenderedMessage; deviceTokens?: string[] }): Promise<void>`;
  - `AccountPasswordResetEvent { accountId: string; signedOutDeviceTokens: string[] }`, `AccountPhoneChangedEvent { accountId: string; signedOutDeviceTokens: string[] }`.

- [ ] **Step 1 (Claude): Write the tests.**
  - **Rotation (`auth.service.spec`):** refresh and switch write `ROTATED` via `refreshToken.updateMany({ where: { tokenHash: 'hashed-refresh', revokedAt: null }, data: { revokedAt: ANY_DATE, revokedReason: ROTATED } })`; `{ count: 0 }` → 401 `Invalid refresh token`, no `refreshToken.create`.
  - **Sign-up's early check:** `accountLoginMethod.findFirst` called with `{ where: { method: 'local', email: 'sam@acme.com' } }`.
  - **`notifyAccount`:** with `deviceTokens: ['t-1', 't-2']` → two push dispatches to those tokens and no `devices.findTokens` call; with `deviceTokens: []` → no push and no lookup (Review Focus 1); without it → looks devices up as before; the email part unchanged.
  - **Reset (`account-recovery.service.spec`) and change (`phone-change.service.spec`):** inside the transaction, after revoking the sessions, `deviceToken.findMany({ where: { accountId }, select: { token: true } })` then `deviceToken.deleteMany({ where: { accountId } })`; the event is `{ accountId, signedOutDeviceTokens: [the tokens read] }`; a refusal deletes nothing (rollback). The change's timeline gains `read devices`, `delete devices` after `revoke sessions`.
  - **Listener:** `handleAccountPasswordReset` and `handleAccountPhoneChanged` call `notifyAccount` with `deviceTokens: event.signedOutDeviceTokens`.
  - **E2e:**
    - phone change: register two devices for Kim (`POST /devices`, `ANDROID`) → change → no `device_tokens` rows for the account; a `PUSH` notification for `account.phoneChanged` to each old token (SENT); `POST /devices` with this device's token → 204 and the row is back (Review Focus 2);
    - password reset: register a device → reset → no device rows; a `PUSH` notification for `account.passwordReset` to that token;
    - social-auth: a password sign-up with `owner@social.test` (the owner's Kakao email) → 201, and the owner's Kakao sign-in still → `LOGGED_IN` (Review Focus 5).
- [ ] **Step 2:** Run `npx jest src/auth src/notifications src/phone-change`. Expected: FAIL (the new tests only).
- [ ] **Step 3 (Claude): the code** to the interfaces. The devices are read and deleted with the transaction client, after the refresh tokens are revoked.
- [ ] **Step 4:** `npm test`, `npm run build`, and lint on the changed files. Expected: PASS, 0 on added lines.
- [ ] **Step 5 (human):** `npm run test:e2e 2>&1 | tee e2e.log`. Expected: all green.
- [ ] **Step 6:** Commit and push: `fix(auth,notifications): rotation is a conditional write; one rule for a taken email; signed-out devices hear once, then stop`.

### Task 2: The deletion cooldown, then the docs (one migration) — ✅ done (unit 1630, e2e 391, measured 2026-12-07)

**As built:**
- **Ruling (found while explaining the diff):** the reset takes the account lock first (`updateMany` on a live account, writing the lock; count 0 → the generic 400). The plan's "an `account.update` in the reset's transaction" would have locked login method → account, against `DELETE /me`'s account → login method.
- The migration is `20261206145727_account_deletion_lock` (Prisma's SQL, no edit).
- The e2e moves the lock into the past with Prisma to simulate the week passing, then reuses the unspent proof.

**Files:**
- Modify:
  - `prisma/schema.prisma`: `Account.deletionLockedUntil DateTime? @map("deletion_locked_until") @db.Timestamptz(6)`;
  - a new migration `<timestamp>_account_deletion_lock` (Prisma's SQL as generated: one nullable column);
  - `src/accounts/accounts.service.ts`: `export const DELETION_LOCK_DAYS = 7;`;
  - `src/auth/account-recovery.service.ts`, `src/phone-change/phone-change.service.ts`: set the lock inside their transactions;
  - `src/account-deletion/account-deletion.service.ts`: check it right after the account lock;
  - docs: `docs/superpowers/STATUS.md`, `CLAUDE.md`, the spec ("As built"), this plan.
- Test: the three specs; e2e `test/phone-change.e2e-spec.ts` (its deletion test), `test/account-recovery.e2e-spec.ts`.

**Interfaces:**
- Consumes: Task 1's reset and change transactions.
- Produces: `DELETION_LOCK_DAYS` (`src/accounts/accounts.service.ts`); `accounts.deletion_locked_until`.

- [ ] **Step 1 (Claude): Write the tests.**
  - **Reset:** inside the transaction, `account.update({ where: { id: 'account-1' }, data: { deletionLockedUntil: <now + 7 days> } })` (fake timers).
  - **Change:** the phone write is `account.update({ where: { id }, data: { phone: newPhone, deletionLockedUntil: <now + 7 days> } })`.
  - **Deletion:** the lock's `updateManyAndReturn` selects `{ phone: true, deletionLockedUntil: true }`; a lock in the future → 403 with the exact body above, and nothing after the lock runs (no proof spent, no leave, no event); a lock in the past or `null` → proceeds (Review Focus 3).
  - **E2e:**
    - phone change, its deletion test: right after the change, `DELETE /me` with a proof of the new number → 403, `deletionLockedUntil` about 7 days ahead; set `deletionLockedUntil` to the past in the test DB; the old number's proof → 400; **the same** new-number token from the 403 attempt → 204 (Review Focus 4); then the claim is released, as today;
    - password reset: after the reset, the account's `deletion_locked_until` is about 7 days ahead.
- [ ] **Step 2:** Run `npx jest src/auth src/phone-change src/account-deletion`. Expected: FAIL.
- [ ] **Step 3 (Claude): the schema**, then `npx prisma generate`, then **the code**.
- [ ] **Step 4 (human):** `npx prisma migrate dev --name account_deletion_lock`, then again: nothing to apply.
- [ ] **Step 5:** `npm test`, `npm run build`, and lint on the changed files. Expected: PASS.
- [ ] **Step 6 (human):** the e2e. Expected: all green.
- [ ] **Step 7 (Claude): the docs**, with measured counts only: STATUS.md (this follow-up piece, the app contract "re-register the push token after `PUT /me/phone`", the latest migration, the counts), CLAUDE.md (the current state; the cooldown in the conventions), the spec ("As built"), this plan (each task ✅).
- [ ] **Step 8:** Commit and push: `feat(account-deletion)!: no deleting an account for 7 days after a reset or a number change; docs`.

### Task 3: The review's fixes — refresh in one locked transaction; tokens issued before a sign-out refused (one migration) — ✅ done (unit 1643, e2e 393, measured 2026-12-07)

**As built:**
- **Ruling (found while writing it):** the reset and the change read the sign-out moment **after** taking the account lock, not at the start of the transaction, so `signedOutAt` is later than any access token a refresh holding the lock issued. The reset now locks with `{ updatedAt }`, then writes `{ signedOutAt, deletionLockedUntil }`. Pinned by unit tests that move the clock inside the lock mock.
- **The reset's password write finding nothing throws** (rolls back) rather than returning `null`: committing would keep a sign-out and a deletion lock for a reset that didn't happen.
- `issueSessionFor` and `revokeSession` take the client; `startSession` / `sessionResponse` serve login and sign-up unchanged.

> Added 2026-12-07 after this piece's final review (spec: "Amended after this piece's own final review").

**Files:**
- Modify:
  - `prisma/schema.prisma`: `Account.signedOutAt DateTime? @map("signed_out_at") @db.Timestamptz(6)`; a new migration `<timestamp>_account_signed_out_at` (Prisma's SQL);
  - `src/auth/token.service.ts`: `signAccess` adds `iatMs: Date.now()`; `verifyAccess(token): Promise<{ accountId: string; profileId: string | null; issuedAtMs: number }>` (`iatMs ?? 0`);
  - `src/auth/guards/jwt-auth.guard.ts`: both lookups also select `signedOutAt`; `signedOutAt && issuedAtMs < signedOutAt.getTime()` → 401; `request.account` stays `{ accountId, profileId }`;
  - `src/auth/auth.service.ts`: `refresh` and `switchProfile` run lock → rotate → insert in one `$transaction`; `issueSessionFor(client, accountId, profileId)` takes the client; `revokeSession(client, tokenHash)`; the JSDoc above `isLoginEmailTaken` (minor 4);
  - `src/auth/account-recovery.service.ts`: the account lock also sets `signedOutAt: now`; the password write is `updateMany({ where: { id: loginMethod.id } })`, count 0 → `null` (minor 3);
  - `src/phone-change/phone-change.service.ts`: the phone write also sets `signedOutAt: now`;
  - docs: `CLAUDE.md` (minor 5; the current state), `docs/superpowers/STATUS.md`, the spec ("As built"), this plan.
- Test: `token.service.spec.ts`, `jwt-auth.guard.spec.ts`, `auth.service.spec.ts`, `account-recovery.service.spec.ts`, `phone-change.service.spec.ts`; e2e `test/phone-change.e2e-spec.ts`, `test/account-recovery.e2e-spec.ts`.

**Interfaces:**
- Produces: `TokenService.verifyAccess` returning `issuedAtMs`; `accounts.signed_out_at`.

- [ ] **Step 1 (Claude): Write the tests.**
  - **Token:** the access payload has `iatMs` (fake timers); `verifyAccess` returns `issuedAtMs`, and `0` when the claim is missing.
  - **Guard:** with no company open and with one open: `signedOutAt` after the token's `issuedAtMs` → 401; before it, or `null` → allowed; `request.account` is exactly `{ accountId, profileId }`.
  - **Refresh / switch:** inside one transaction, in this order: `account.updateMany({ where: { id: 'account-1', deletedAt: null }, … })` → the conditional rotation → `refreshToken.create`; the lock's count 0 → 401 and nothing rotated or created; switch's lock statement writes `lastProfileId: 'profile-2'`; a rotation count 0 → 401 and no new session (the transaction rolls back the lock's write).
  - **Reset:** the lock writes `{ deletionLockedUntil, signedOutAt: now }`; the password write is `updateMany({ where: { id: 'login-1' }, data: { passwordHash } })`; count 0 → the generic 400, nothing revoked or deleted.
  - **Change:** the phone write also has `signedOutAt: now`.
  - **E2e:**
    - phone change: after the change, Kim's **old** access token → 401 on `GET /auth/me` and on `POST /devices`; the new one works;
    - password reset: the access token from before the reset → 401 on `POST /devices`.
- [ ] **Step 2:** Run `npx jest src/auth src/phone-change`. Expected: FAIL.
- [ ] **Step 3 (Claude): the schema**, then `npx prisma generate`, then **the code**.
- [ ] **Step 4 (human):** `npx prisma migrate dev --name account_signed_out_at`, then again: nothing to apply.
- [ ] **Step 5:** `npm test`, `npm run build`, and lint on the changed files. Expected: PASS.
- [ ] **Step 6 (human):** the e2e. Expected: all green.
- [ ] **Step 7 (Claude): the docs**, measured counts only.
- [ ] **Step 8:** Commit and push: `fix(auth)!: a refresh can't straddle a sign-out; tokens issued before a sign-out are refused; review minors`.

