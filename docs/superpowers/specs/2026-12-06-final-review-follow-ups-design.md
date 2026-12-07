# Final-Review Follow-ups (Changing Your Phone Number): Design

**Date:** 2026-12-06
**Status:** **built** (2026-12-07; plan `docs/superpowers/plans/2026-12-06-final-review-follow-ups.md`, 2 tasks). The four decisions were made by the user on 2026-12-06 after the final whole-branch review of "changing your phone number" (`docs/superpowers/specs/2026-12-03-changing-phone-number-design.md`); this short design writes them down. A small change: no builder check. See "As built" at the end.

---

## Why

The final review of the phone-change piece left four findings that were the user's to decide:

1. **Push tokens survive "sign out everywhere".** A password reset or a number change ends every session, but each device keeps its push token, so a signed-out (possibly stolen) phone keeps showing the company's pushes.
2. **An email inbox alone can now take over and delete an account:** reset by email code → sign in → move the number to the attacker's phone → `DELETE /me` with a proof of "the account's number". A deleted owner leaves every company (a successor takes over, or the company closes).
3. **Two rules for "email already registered":** the `SIGNUP` code start refuses only a password login's email; sign-up refuses any login's email, a social login's provider email included. So someone is sent a code, types it, and only then gets 409.
4. **Token rotation is an unconditional write:** a refresh racing a forced sign-out can overwrite `SIGNED_OUT` with `ROTATED` and keep a live session.

## Goals

- A signed-out device stops receiving the account's pushes, but **hears once** that it was signed out and why.
- An account can't be deleted for **7 days** after a password reset or a number change.
- "Email already registered" means one thing everywhere: **a password login has this address**.
- A refresh can't outlive a sign-out that lands at the same moment.

## Non-goals

- Delaying the number change itself (the user picked the deletion cooldown instead).
- Clearing devices when the reuse alarm fires (it has no alert of its own today; left as it is).
- The other deferred minors from the review.

## Approaches (the user's picks, 2026-12-06)

| # | Picked | Not picked |
|---|---|---|
| 1 | **Delete the account's device tokens on sign-out-everywhere, after reading them; send the alert to those tokens one last time.** The device that made a number change re-registers its token after its new session | Delete without the last alert (the owner's phone would never hear of the reset or the change, and the email may be in the attacker's hands); keep devices and filter pushes per session (needs a device ↔ session link) |
| 2 | **A deletion cooldown: no `DELETE /me` for 7 days after a password reset or a number change** | Delaying the change itself, cancellable from old devices (heavier, slows every honest change); accept |
| 3 | **Sign-up checks password logins only**, like the code start, `linkPassword` and `UQ_login_methods_local_email` | Make the code start check social logins too (keeps the odd rule: a provider's unverified email could block the address's owner) |
| 4 | **Rotation as a conditional write:** `updateMany({ where: { tokenHash, revokedAt: null } })`, count 0 → 401 `Invalid refresh token` | Leave the unconditional `update` |

## How it works

### 1. Devices on "sign out everywhere"

- **Password reset** and **number change**, inside their transactions, after revoking the refresh tokens: read the account's device tokens, then delete them all.
- Their events carry the tokens read: `AccountPasswordResetEvent { accountId, signedOutDeviceTokens: string[] }`, `AccountPhoneChangedEvent { accountId, signedOutDeviceTokens: string[] }`.
- `NotificationsService.notifyAccount` takes an optional `deviceTokens?: string[]`; when given, the push goes to exactly those tokens instead of the account's registered devices. The email is unchanged.
- The alert copy already says the person was signed out of every other device; no copy change.
- `DELETE /me` already deletes the devices (with no alert: the account is gone); unchanged.
- **App contract:** after `PUT /me/phone` succeeds, the app registers its push token again (`POST /devices`), as it does after any sign-in. After a password reset the person signs in again, which registers as usual.

### 2. The deletion cooldown

- **Data:** `accounts.deletion_locked_until` (`TIMESTAMPTZ`, nullable). A migration with no backfill (null = not locked).
- **Set** to `now + 7 days` inside the password reset's transaction (an `account.update`; it also takes the account row's lock) and inside the number change's transaction (in the same statement as the phone write).
- **Checked** in `DELETE /me`, inside the transaction, right after the account lock: the lock's `updateManyAndReturn` also selects `deletionLockedUntil`; if it's later than now → **403** with message `Account deletion is locked until <ISO date>: its password or phone number changed recently`, and the date in a `deletionLockedUntil` field; the phone proof is not spent (the transaction rolls back).
- Both writers lock the account row, so a reset or a change and a deletion at the same moment run one after the other: the deletion sees the lock or the change sees a deleted account.

### 3. One rule for "email already registered"

- Sign-up's early check (`AuthService.isLoginEmailTaken`) looks only at `method: 'local'`. Its race backstop (the login-method insert, `UQ_login_methods_local_email`) already counts password logins only.
- Effect: a password sign-up with an address a social login mentions gets the code at start and succeeds; an address a password login has gets 409 at start, before any code is sent.

### 4. Conditional rotation

- `AuthService.revokeSession` (refresh and `/auth/switch`) writes `ROTATED` only where `revokedAt` is still null; count 0 → 401 `Invalid refresh token`, before a new session is issued. Not the alarm: the winner of a same-instant double use, or the forced sign-out, already decided.

## Testing

- **Unit:**
  - reset and change read then delete the devices inside the transaction, and their events carry the tokens;
  - `notifyAccount` pushes to the given tokens only, and looks devices up when none are given;
  - the listener passes the tokens;
  - the cooldown is set by reset and change (now + 7 days), and deletion with a future lock → 403 with the date, nothing spent; an expired lock is no lock;
  - sign-up's early check uses `method: 'local'`;
  - rotation's `updateMany` condition, count 0 → 401 and no new session.
- **E2e:**
  - after a number change and after a reset, the account's device rows are gone, and the alert push went to the old device tokens (the fake push sender);
  - `DELETE /me` right after a number change → 403 with `deletionLockedUntil`, then, with the lock moved into the past in the test DB, → 204;
  - a password sign-up with an email a Kakao login mentions → 201;
  - a refresh after a sign-out that already happened → 401 (the conditional write itself is covered by unit tests; the same-instant race isn't reliably reproducible end to end).

## Constraints

- A human runs `prisma migrate` and the e2e.
- Conditional writes plus a count; events after the commit; Prisma `select`/`where` inline; braces on every body; `{ id: id }`.
- English API messages as written above.

## Calls I made (Claude), for the user to check

- The cooldown answers **403** with `deletionLockedUntil` in the body (not 409 or 423): it's a policy refusal, and the app can show the date.
- One column, `deletion_locked_until`, rather than "last reset at" / "last change at": the rule lives in one place, and a later change simply moves it.
- The reuse alarm doesn't clear devices (non-goal above).
- The device that made a number change re-registers its push token (an app step) rather than the server keeping one token by request.

## Left to the builder

- Where the 7 days lives (a constant beside the service).
- Test names and the e2e suite layout.

## As built (2026-12-07)

Measured: **1630 unit tests (106 suites), 391 e2e (19 suites)**, on a database rebuilt from all 37 migrations. Commits: Task 1 `501d8b2`, Task 2 (the cooldown and the docs).

- As designed, with one correction found while explaining the diff: the first draft wrote the reset's deletion lock **after** updating the login method, the opposite of `DELETE /me`'s order (account → login method), so the two could deadlock. The reset now takes the account lock **first**, as `updateMany` on a live account (deleted meanwhile → the same generic 400), writing the lock in that statement. The phone change already locked the account first.
- The migration is `20261206145727_account_deletion_lock`: one nullable column, no backfill.

## Amended after this piece's own final review (the user, 2026-12-07)

The fresh review found two goals only partly met; the user decided:

- **Goal 4, fully (#1, yes):** rotation and the new session's insert were two separate statements, so a sign-out committing between them couldn't see the new row. **Refresh and `/auth/switch` now run in one transaction that locks the account row first** (`account.updateMany({ where: { id, deletedAt: null } })`; count 0 → 401 `Invalid refresh token`), then rotate (conditionally, as before), then insert the new session. A reset, a change or a deletion (all account-first) and a refresh now run one after the other. Switching writes `lastProfileId` in the locking statement, so it's kept only if the rotation succeeds.
- **Goal 1, fully (#2, option A):** an access token stayed valid up to 15 minutes after a sign-out-everywhere, so a signed-out phone could call `POST /devices` again and keep pushes until the 60-day prune. **`accounts.signed_out_at`** (nullable `TIMESTAMPTZ`), set to the transaction's `now` by a password reset and a number change; **the guard refuses an access token issued before it** (401), on every route. The access token carries its issue time in **milliseconds** (a custom claim, `iatMs`), since the standard `iat` (seconds) can't tell a token issued just before the sign-out from the changing device's new one issued just after, in the same second. A token without the claim counts as issued at 0. A third migration of this piece, `account_signed_out_at`.
- **Minors 3–5:** the reset's password write is conditional (`updateMany` by id; count 0 → the generic 400, not a 500 if an unlink committed first); the stale comment above sign-up's email check is corrected; CLAUDE.md's two new conventions name their exceptions.
- STATUS.md's claims are corrected to what the code does.

Not changed: the reuse alarm still doesn't set `signed_out_at` or clear devices (the earlier non-goal); destructive owner actions after an inbox reset are a candidate for later (the review's set-aside item).
- **Task 3 (the review fixes), as built:** as amended above, plus one correction found while writing it: the sign-out moment is read **after** the reset's and the change's account lock (a refresh holding the lock signs its new token before committing, so a moment read before waiting could be earlier than that token). Migration `20261207111647_account_signed_out_at`. Measured: **1643 unit tests (106 suites), 393 e2e (19 suites)**, on a database rebuilt from all 38 migrations.

