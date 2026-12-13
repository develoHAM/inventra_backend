# Check at the Door, Check Again at the Counter

> Five races between signing in and signing out, a week-long cooldown, and a dead refresh token that could have kept its owner signed out forever.

*2026-12-14*

## Intro

[Inventra](https://github.com/develoHAM/inventra_backend) is a multi-tenant inventory SaaS built on **NestJS 11 + Prisma 7 + PostgreSQL**, modeled on the Korean concession-store world: companies run branches inside department stores, and owners, managers and staff keep the stock in sync.

The last piece ended with five open rulings, and they all had the same shape: **something that signs in, signs out or changes an account without lining up behind the others.** This piece closed them in three tasks. A fresh reviewer then found two more gaps of the same kind, which a fix pass closed, and a final rename made one column's name match what it holds. On top of the spec and plan, that came to five commits and two migrations. The unit suite went from 1643 to **1688**, and the end-to-end suite from 393 to **394** (19 suites, on a database rebuilt from all 40 migrations).

## Architectural Decisions

### 1. A sign-in can't outlive a sign-out

**The goal:** a password sign-in that is in flight while a password reset commits must not keep its session.

The race looked like this:

```
sign-in:  argon2 checks the OLD password (≈100 ms) ───────────────► insert the session
reset:                 new password + revoke every session ──► commit
→ the new session lands after the revoke, and lives
```

The reset revoked every session that existed, but this one didn't exist yet.

**The options:**

| | Approach | |
|---|---|---|
| | Run the whole sign-in inside one transaction | argon2 would hold the account lock, so every write to the account waits on a hash |
| | Insert, then check afterwards and revoke if needed | a second race inside the fix |
| **✓** | **Slow check outside; then lock → cheap re-check → insert, in one transaction** | the lock is held for two small statements |

**The choice:** `AuthService.startConfirmedSession(accountId, profile, confirm)`. It locks the live account, runs the caller's `confirm` re-check, and inserts the session, all in one transaction. For a password, the re-check asks whether the hash argon2 just verified is **still** the hash on the row:

```ts
return this.startConfirmedSession(account.id, profile, async (transaction) => {
  const unchanged = await transaction.accountLoginMethod.count({
    where: { id: loginMethodId, passwordHash: verifiedHash },
  });
  if (unchanged === 0) {
    throw new UnauthorizedException('Invalid credentials'); // a reset changed it meanwhile
  }
});
```

A social sign-in's `lastLoginAt` write became its re-check: a conditional `updateMany`, where a count of 0 means the login was unlinked meanwhile.

**The result:** the reset and the sign-in both take the account lock, so only two orders are possible. If the reset is first, the re-check fails with a 401. If the sign-in is first, the reset (waiting behind it) revokes the session it just created. There is no third order.

### 2. The reuse alarm signs out everywhere, but only once per copied token

**The goal:** refresh tokens **rotate**: every refresh hands out a new one and marks the old row `ROTATED`. If a `ROTATED` token ever comes back, someone kept a copy, and we can't tell the thief from the owner. Task 1 made this **reuse alarm** do everything a password reset does:
- every session ends;
- the push devices are removed after one last alert;
- `last_signed_out_at` is set, so older access tokens are refused.

Then the reviewer found the alarm could go off **forever**. Say a thief has a copy of Jisoo's old token **A**:

| Time | What happens | Before the fix |
|---|---|---|
| 09:00 | Jisoo's app refreshes: A → B. A's row: `revoked_at = 09:00`, `revoked_reason = ROTATED` | |
| 10:00 | The thief sends A | alarm: everything signed out, alert #1. Correct |
| 10:05 | Jisoo signs in again with the password → session C | |
| 10:10 | The thief sends **A again** | A is *still* `ROTATED` → alarm again: **C is killed**, alert #2 |

A's row never changes, because the alarm only revokes **live** tokens. So one dead token was enough to keep Jisoo signed out, and every replay brought another alert email.

**The options:**

| | Approach | |
|---|---|---|
| | Rate-limit the alarm (say, once an hour) | arbitrary; the thief just waits an hour |
| | After it fires, rewrite the copy's reason so it can't fire again | covers that one row only; a reset that already did the job would still trigger one redundant alarm |
| **✓** | **Compare the copy's rotation time with the account's last sign-out everywhere** | one rule, no extra writes; covers the alarm, a reset and a number change alike |

**The choice:** if the account has been signed out everywhere **since** the copy was rotated, every session that grew out of that token is already dead. A session opened since then came from a fresh sign-in, not from the copy, so there's nothing left to protect:

```ts
const [account] = await transaction.account.updateManyAndReturn({
  where: { id: accountId, deletedAt: null },
  data: { updatedAt: new Date() },
  select: { lastSignedOutAt: true }, // read in the lock statement itself
});
if (!account) {
  return null; // deleted: nothing left to sign out
}
if (account.lastSignedOutAt !== null && account.lastSignedOutAt >= rotatedAt) {
  return null; // already done: no sign-out, no alert; the caller still answers 401
}
```

At 10:10 that's `10:00 >= 09:00`, so the alarm skips. The value is read **under the lock**, so two replays at the same instant give one alarm: the second waits for the lock, then sees the first one's sign-out.

**The result:** a copied token can sign the account out at most once. A copy of a token rotated **after** the last sign-out still fires, because that's a new copy and a real threat. The end-to-end test now signs in again after the alarm, replays the same copy, gets the same 401, and checks that the new session still works.

### 3. Check at the door, check again at the counter

**The goal:** a request that **adds** something to an account must not outlive a sign-out that commits while it runs. That covers a push device, a new phone number, and a linked login.

The guard checks the access token when the request arrives. Then the service does slow work: proving it's the owner (argon2, or a provider's network call), and then waiting for the lock. A reset can commit in that gap. Linking was the worst case: an attacker who knows the old password links **their own** Kakao account to Jisoo's while Jisoo resets the password. Before the fix, the link landed after the reset, so the attacker kept a permanent key. Even worse, the reset starts a 7-day cooldown that blocks **unlinking** (decision 4), so Jisoo couldn't remove it for a week.

**The options:**

| | Approach | |
|---|---|---|
| | Hold the account lock for the whole request | the lock waits on argon2 and the network |
| | Trust the guard's check | the gap above |
| **✓** | **The guard hands the token's issue time to the route; the service re-checks it under the lock** | the check sits where nothing can slip in between |

**The choice:** the guard leaves the issue time on the request, a parameter decorator reads it, and each service compares it with the account's last sign-out inside its locked transaction:

```ts
@Put('phone')
changePhone(
  @CurrentAccount() account: AuthAccount,
  @Body() dto: ChangePhoneDto,
  @AccessTokenIssuedAt() tokenIssuedAtMs: number,
) { … }

// in the service, right after the lock
if (locked.lastSignedOutAt !== null && tokenIssuedAtMs < locked.lastSignedOutAt.getTime()) {
  throw new UnauthorizedException(); // a sign-out landed while we waited
}
```

Four routes use it: registering a device, changing the number, linking a provider, and adding a password. The number change had one more gap. Its new session was created **after** the commit, outside the lock, so a reset landing in between missed it. `startSession` now takes an optional `client` (`= this.prisma` by default), and the number change passes its transaction. The new session commits with the change, or rolls back with it.

The decorator also learned to **fail closed**. If the guard never ran (say someone puts `@Public()` on one of these routes), the value is `undefined`, and the re-check would silently pass:

| `tokenIssuedAtMs` | `tokenIssuedAtMs < lastSignedOutAt` | Re-check |
|---|---|---|
| `undefined` | `NaN < n` → `false` | lets everything through |
| `NaN` | `false` (and `typeof NaN === 'number'`!) | lets everything through |

So the decorator now throws a 401 unless the value is a finite number.

**The result:** for each of these routes, the reset and the request take the same lock, so only two orders are possible. If the reset is first, the re-check gives a 401 and nothing is spent. If the request is first, the reset sees what it created and removes it.

### 4. A cooldown, not a deletion lock

**The goal:** someone who gets into Jisoo's inbox can reset the password. The account already refused to be **deleted** for 7 days after that. But the new password still unlocked two other moves the owner can't easily undo:
- **leaving a company as its last owner**, which hands the company on or closes it;
- **unlinking the owner's other logins**, which removes the owner's way back in.

**The options:**

| | Approach | |
|---|---|---|
| | A separate lock column per action | three columns that always hold the same date |
| | Block everything for a week, including removing members and changing roles | the user's call: those stay allowed, since they're everyday work and reversible |
| **✓** | **One general window, `cooldown_until`, checked by the three irreversible moves** | one date, one 403 shape |

**The choice:** `deletion_locked_until` became `cooldown_until` (`COOLDOWN_DAYS = 7`), set by a password reset and a number change. Three moves are refused during the window, each with the same body:

```json
{ "statusCode": 403, "message": "Unlinking a login is locked until 2026-12-15T09:00:00.000Z: the account's password or phone number changed recently", "cooldownUntil": "2026-12-15T09:00:00.000Z" }
```

The migration was a lesson of its own. Prisma can't tell a rename from "one column removed, another added", so it generated `DROP COLUMN` + `ADD COLUMN`. That would have erased every account's window. I created the migration with `--create-only`, replaced its SQL with `ALTER TABLE "accounts" RENAME COLUMN …` before applying it, and every account kept its value.

**The result:** an inbox alone can't close a company or lock the owner out for a week. One gap is written down rather than fixed, by the user's choice: an owner can promote someone to OWNER and *then* leave, since they're no longer the last owner.

### 5. A name that tells the truth

**The goal:** the alarm fix (decision 2) depends on one property of `accounts.signed_out_at`: **it's never cleared.** Signing in again leaves it alone, and only a later sign-out everywhere moves it forward. But the name read like a state ("is this account signed out?"). That's exactly what confused me while reviewing the fix, and a future developer could reasonably "clean it up" by resetting it on sign-in. That would bring the alarm bug back, and it would let the guard accept access tokens issued before the sign-out again.

**The options:** keep the name and add a comment, or rename it.

**The choice:** rename it to `last_signed_out_at` (`lastSignedOutAt`), in its own commit after the fix pass, with the same hand-written `RENAME COLUMN`.

**The result:** the name now says it's a marker in time. The schema comment says the rest: *"Only ever moved forward, never cleared: signing in again leaves it."*

## TIL (Today I Learned)

**"Why are we assigning values to the request's properties when the guard just returns `true`?"**
Returning `true` only opens the door. The guard has also learned things the later steps need: who this is, which company is open, and when the token was issued. The request object is the one thing that travels through the whole pipeline (guard → interceptors → pipes → param decorators → controller), so the guard writes them onto it, and `@CurrentAccount()` and `@AccessTokenIssuedAt()` read them back.

**"So the request is one object, mutated from several places by reference?"**
Yes. Express creates one object per request, and Nest passes that same reference everywhere. Each request gets its own object, so nothing leaks between requests. But it's an invisible contract: a decorator reading a property that a guard was supposed to set. That's why the decorator now fails closed instead of trusting it.

**"Explain the `POST /devices` endpoint."**
It registers the phone's push token (FCM) for the signed-in account. The risk it closed: a stolen phone's app could have a registration **in flight** when a reset deleted the devices. The guard had already let it in, so it committed right after the delete, and the phone kept getting the company's notifications until the 60-day prune. The re-check under the lock (decision 3) started here.

**"Is it normal for services to throw HTTP exceptions? Isn't handling the request and response the controller's job?"**
It's common in NestJS (the docs do it), and it works because Nest's exception layer catches whatever is thrown. But it ties the business logic to HTTP: a queue worker or a cron job calling the same service would get a `ForbiddenException` that means nothing there. I decided to change that across the codebase in the next piece.

**"'The alarm goes off once per copy' is too vague." / "Which field changed in which table at the 09:00 rotation?" / "Explain in steps how the alarm won't go off when the thief replays token A."**
These three were really one lesson: **explain with the rows, not the idea.** What finally made it click was a table of `refresh_tokens` rows with their `revoked_at` and `revoked_reason`, then a step-by-step trace of both replays with the actual values. They differ at exactly one step: the second replay reads `last_signed_out_at = 10:00` where the first read `NULL`.

**"So keeping the value even after the second sign-in is what allows this?"**
Yes, and that answer is decision 5. The column is a marker ("the last time everything was signed out"), not a flag ("signed out now"). It only refuses things older than itself, so a fresh session isn't affected by it.

And a few things I didn't know to ask:

| Thing | Lesson |
|---|---|
| `updateMany` vs `updateManyAndReturn` | the first gives `{ count }`; the second gives the rows with the `select`ed columns, so one statement can lock a row *and* read it |
| Read under the lock | a value read in the locking statement is the one every waiter sees after the transaction ahead of it commits; read it earlier and two concurrent requests both see the old value |
| `undefined < n` | `undefined` becomes `NaN`, and every comparison with `NaN` is `false`. A missing value in a "refuse if older" check means "allow" |
| `typeof NaN` | it's `'number'`, so checking `typeof` isn't enough; add `Number.isFinite` |
| Default parameters | `client = this.prisma` is evaluated at call time, on the instance, so callers that pass nothing keep the old behavior |
| `Prisma.TransactionClient` | the normal client minus `$transaction` and friends, so either one fits a `client` parameter |
| Editing a migration | Prisma checksums a migration when it **applies** it. Before that, editing the SQL is safe; after that, write a new migration |
| `RENAME COLUMN` | changes only the catalog in Postgres; no rows are rewritten, and every value stays |

## NestJS Concepts & Libraries

| Concept / library | Why we used it |
|---|---|
| **A global guard (`APP_GUARD`) with `@Public()` opt-out** | Every route is authenticated by default; the guard also hands the token's issue time to the route |
| **`createParamDecorator` + `ExecutionContext.switchToHttp().getRequest<T>()`** | `@AccessTokenIssuedAt()`, which fails closed |
| **`UnauthorizedException`, `HttpException` with an object body** | the 401s on a re-check; the cooldown's 403 that carries `cooldownUntil` |
| **`@nestjs/event-emitter`, emitted after the commit** | `account.reuseDetected`: the alarm's alert, never sent for a rolled-back transaction |
| **Prisma interactive transactions** | lock → re-check → write, so a sign-out lands wholly before or wholly after |
| **Prisma `updateManyAndReturn` + `select`** | lock a live account and read `lastSignedOutAt` or `cooldownUntil` in one statement |
| **`Prisma.TransactionClient` as a parameter** | `startSession` writes into the caller's transaction when given one |
| **Prisma Migrate `--create-only`** | two renames, with Prisma's drop-and-add replaced by `RENAME COLUMN` before applying |
| **Jest `it.each`, fake timers in `try/finally`, timeline arrays** | the bad values the decorator refuses; exact dates; "the session is made before the commit" |
| **supertest** | replaying the same copied token twice, and the new session surviving |

## Wrap-up

This piece made every "sign out everywhere" behave the same, and made everything that adds to an account line up behind it:
- **sign-ins** re-check their credential under the account lock;
- **the reuse alarm** signs out everywhere like a reset, at most once per copied token;
- **device registrations, number changes and links** re-check the token's issue time under the lock;
- **a 7-day cooldown** blocks deleting the account, leaving as the last owner, and unlinking a login.

The theme, both times: **a check that ran before the lock is a check of the past.** The guard checks at the door. Anything that can be undone by a sign-out landing in the meantime has to check again at the counter, under the lock, where nothing can slip in between.

The final count was five commits after the spec and plan, two migrations, one breaking change (the cooldown's 403), **1688 unit + 394 end-to-end tests** green, and one name that tells the truth.

Next comes something that grew out of a question I asked mid-piece: **no service throws an HTTP exception directly.** Services will throw their own errors, and exception filters at the edge will turn them into responses, keeping every response body the app relies on.
