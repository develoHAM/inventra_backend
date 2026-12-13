# Sign-in and Cooldown Hardening: Design

**Date:** 2026-12-07
**Status:** the user's decisions of 2026-12-07 on the rulings left by the follow-up piece (`docs/superpowers/specs/2026-12-06-final-review-follow-ups-design.md`): fix rulings 14, 4, 5, 11 and 2; for 2, the 7-day window blocks **leaving as the last owner** and **unlinking a login**, and still allows removing members and changing roles; rulings 7 and 8 become app-contract lines. A small change: no builder check.

---

## Why

The follow-up piece's final message left five gaps in code, all the same shape: something that signs in, signs out or changes an account without serializing with the others.

| Ruling | The gap |
|---|---|
| 14 | A login (password or social) in flight during a reset inserts its session after the reset revoked everything, and keeps it |
| 4 | The refresh-token reuse alarm ends every session but leaves the devices registered and the old access tokens working for 15 minutes |
| 5 | Join takes no account lock and company create locks without "live": a join or create racing `DELETE /me` leaves a profile on a deleted account |
| 11 | A device registration committing after a reset's device delete, but before its commit, survives (pushes until the 60-day prune) |
| 2 | After an inbox takeover, the new password unlocks leaving as the last owner (the company closes or passes on) and unlinking the real owner's logins |

## Goals

- A sign-in can't outlive a sign-out everywhere that lands at the same moment.
- Every "sign out everywhere" (password reset, number change, the reuse alarm) behaves the same: sessions ended, devices removed after one last alert, older access tokens refused.
- Every writer that touches an account and its rows takes the **live** account lock first.
- For 7 days after a password reset or a number change: no account deletion (as today), no leaving a company as its last ACTIVE owner, no unlinking a login.

## Non-goals

- Removing members and changing roles stay allowed during the 7 days (the user's choice).
- Withdrawing a waiting request stays allowed (a never-approved company has nothing to protect).
- A "this wasn't me" freeze and the admin's manual restore (built for later); request throttling (built for later).

## How it works

### 1. Sign-ins under the account lock (ruling 14)

`AuthService.startConfirmedSession(accountId, profile, confirm)` (public; social sign-in uses it): one transaction that
1. locks the live account (`account.updateMany({ where: { id, deletedAt: null } })`; count 0 → 401 `Account cannot sign in`),
2. runs `confirm(transaction)`, the sign-in's own re-check, which throws its 401 if the credential changed meanwhile,
3. inserts the session (`issueSessionFor(transaction, …)`).

- **Password login:** confirm = the login method still has the hash just verified: `accountLoginMethod.count({ where: { id, passwordHash: <verified> } })`; 0 → 401 `Invalid credentials`.
- **Social sign-in:** confirm = its existing `lastLoginAt` / provider-refresh-token write, made conditional: `accountLoginMethod.updateMany({ where: { id } })`; count 0 (unlinked meanwhile) → 401 `Invalid social credential`.
- A reset holding the lock first → the re-check fails → 401. The sign-in first → the reset, waiting, revokes the new session, and its `signed_out_at` (read after its lock) is later than the new token.
- Sign-up keeps `startSession` (a brand-new account can't be reset at the same moment).

### 2. The reuse alarm signs out like a reset (ruling 4)

In `findLiveSession`, a `ROTATED` (or reason-less) token coming back runs one transaction: lock the account (live; a deleted account has nothing left to sign out → just the 401), then read `now`, then `signedOutAt: now`, revoke every live session (`SIGNED_OUT`), read and delete the devices. After the commit: a new event **`account.reuseDetected`** `{ accountId, signedOutDeviceTokens }` (email + push, `notifyAccount` with the tokens), then 401 `Refresh token reuse detected` as today.

### 3. Device registration under the lock (ruling 11)

- The guard also puts the access token's issue time on the request (`request.accessTokenIssuedAtMs`), read with a new param decorator `@AccessTokenIssuedAt()`; `request.account` stays `{ accountId, profileId }`.
- `DevicesService.register(accountId, input, tokenIssuedAtMs)`: after the provider check (outside), one transaction: lock the live account, reading `signedOutAt`; none → 401; `tokenIssuedAtMs < signedOutAt` → 401; then the upsert. A registration waiting behind a reset's lock now sees its `signed_out_at`.

### 4. Join and create take the live lock (ruling 5)

- Join: its transaction starts with the live-account lock (count 0 → 401).
- Create: its existing lock gains `deletedAt: null` (count 0 → 401).

### 5. The cooldown covers leaving as the last owner and unlinking (ruling 2)

- **One window, renamed:** `accounts.deletion_locked_until` → **`accounts.cooldown_until`** (a hand-edited `RENAME COLUMN`, values kept); `DELETION_LOCK_DAYS` → `COOLDOWN_DAYS` (still 7). Set as today by the reset and the change.
- **Every refusal has one shape:** 403 `{ statusCode, message, cooldownUntil }`. The messages are:
  - `DELETE /me`: `Account deletion is locked until <ISO>: the account's password or phone number changed recently`;
  - leaving: `Leaving as the last owner is locked until <ISO>: the account's password or phone number changed recently`;
  - unlinking: `Unlinking a login is locked until <ISO>: the account's password or phone number changed recently`.
- **Leaving** (`POST /profiles/me/leave`): its transaction now starts with the live-account lock (account → company, the order deletion uses), reading `cooldownUntil`, and passes it to the leave procedure. The procedure refuses only when the leaver is the **last ACTIVE owner** (a successor would take over, or the company would close).
- **Unlinking:** its existing account lock becomes the live lock, reading `cooldownUntil`; a window still ahead → 403, after the proof and before anything is removed.

### 6. The app contract (rulings 7 and 8)

- Single-flight refreshes: one refresh at a time; other calls wait for it. Two refreshes with one token: if the second arrives while the first is still running, it gets a plain 401; if it arrives after the first finished, the reuse alarm signs out every device and emails the person.
- Before logging out, wait for an in-flight refresh and log out with the newest refresh token.

## Testing

- **Unit:**
  - login's and social sign-in's lock → re-check → insert, inside one transaction; a changed hash or a vanished login → 401, no session;
  - the alarm's transaction, `signedOutAt` read after the lock, and the event with the tokens;
  - the guard putting the issue time on the request;
  - registration's lock and both refusals;
  - join and create refusing a deleted account;
  - each cooldown refusal (exact body), and allowed when the window has passed;
  - leaving as a non-last owner, or as a member, is never refused.
- **E2e:**
  - the reuse alarm: a device registered before it is gone, got the alert push, and the old access token → 401;
  - right after a number change: unlinking → 403 and leaving as the last owner → 403 (both with `cooldownUntil`); removing a member and changing a role still work; once the window is moved into the past, unlinking works;
  - `DELETE /me`'s 403 now carries `cooldownUntil`.

## Constraints

- A human runs `prisma migrate` and the e2e.
- Conditional writes plus a count; events after the commit; the account lock first; Prisma `select`/`where` inline; braces on every body; `{ id: id }`.

## Calls I made (Claude), for the user to check

- The rename to `cooldown_until` / `cooldownUntil` and the three messages (the column now guards more than deletion).
- The alarm's event name `account.reuseDetected` and its Korean copy: subject `[Inventra] 보안을 위해 모든 기기에서 로그아웃되었습니다`, body `계정의 로그인 정보가 다른 곳에서 함께 사용된 것으로 보여, 안전을 위해 모든 기기에서 로그아웃했습니다. 다시 로그인해 주세요. 본인이 한 일이 아니라면 비밀번호를 재설정해 주세요.`
- Social sign-in's `lastLoginAt` write becomes its re-check (one conditional write instead of a read plus a write).
- The issue time reaches the devices route through a new decorator, not through `request.account`.

## As built (2026-12-08)

As designed. Measured: 1674 unit (106 suites), 394 e2e (19 suites, 39 migrations). Commits `46ec4a4` (Task 1), `f32c7fd` (Task 2), and Task 3's.

- Login's re-check: `startConfirmedSession`'s `confirm` counts the login method with the hash it verified (`accountLoginMethod.count({ where: { id, passwordHash } })`).
- The reuse alarm lives in `AuthService.signOutAfterReuse`.
- The issue time reaches `POST /devices` as `request.accessTokenIssuedAtMs` (set by the guard on both of its paths) and `@AccessTokenIssuedAt()`. The guard now types its request object.
- `leaveInTransaction` takes an optional `cooldownUntil` (`Date | null`), and only `leave` passes it. The check sits after the owner count, in the branch that would hand the company over or close it, before the candidates are read.
- Unlink compares the cooldown with a `now` taken just before its lock statement (as deletion does). A window that ends while the lock is waited for is enforced a moment longer, never shorter.
- The e2e checks removing a member in the window, not changing a role: the role-change code has no cooldown check and didn't change.

### The final review's fixes (2026-12-08)

A fresh reviewer said "with fixes". The user decided:

- **Fixed: the reuse alarm went off on every replay of the same copy.** Its lock now reads `signed_out_at`; when a sign-out everywhere already followed the copy's rotation (`refresh_tokens.revoked_at`), the alarm does nothing and the same 401 follows. Two replays at once give one alarm.
- **Fixed: a number change or a link in flight could outlive a sign-out everywhere.** `PUT /me/phone`, linking a provider and adding a password re-check the access token's issue time under their lock, like `POST /devices`. The number change's new session is saved inside its transaction.
- **Accepted (a known gap):** during the cooldown an owner can promote a member to OWNER, then leave as a non-last owner.
- **Minors fixed:** `@AccessTokenIssuedAt()` fails closed; the alarm's tests use their own transaction mock; fake timers always restored; create's certificate delete asserted; this app-contract line; CLAUDE.md names the lock rule's exceptions; STATUS.md notes the rename migration's rolling-deploy caveat.

Measured after the fixes (2026-12-14): 1688 unit (106 suites), 394 e2e (19 suites, 39 migrations; the alarm's second replay is part of e2e test 10, so the count didn't change).

**Renamed afterwards (2026-12-13, the user's choice):** `accounts.signed_out_at` → `accounts.last_signed_out_at` (`lastSignedOutAt`), migration `20261213153847_account_last_signed_out_at` (a `RENAME COLUMN`). The design text above keeps the old name. Measured after it (2026-12-14): 1688 unit, 394 e2e (40 migrations).
