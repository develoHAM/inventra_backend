# Changing the Thing You Prove Things With

> Every account proved itself with its phone number, so letting people change that number meant moving recovery to email, asking "prove it's you" one more time, and teaching the database that one number belongs to one person, even when two requests grab it in the same millisecond.

*2026-12-06*

## Intro

[Inventra](https://github.com/develoHAM/inventra_backend) is a multi-tenant inventory SaaS built on **NestJS 11 + Prisma 7 + PostgreSQL**, modeled on the Korean concession-store world: companies run branches ("corners") inside department stores, and owners, managers and staff keep the stock in sync.

Every account has a phone number, proven at sign-up through OCTOMO (reverse SMS: the person texts a code to us, and the carrier vouches for the sender). That number did a lot of work. It was how you **found your login ID**, how you **reset your password** (email *and* phone), and how you **deleted your account**. And there was **no way to change it**. Get a new number (번호변경) and later forget your password, and you were locked out for good.

This piece fixed that, and it took **four days**: one spec (amended twice mid-build), one plan, four tasks and three migrations. The unit suite went from 1501 to **1619** tests, and the end-to-end suites from 357 to **385**. It's also the last of the three pieces I picked (declining a join request → the business registration certificate → this), so the "requests & review" track is done.

## Architectural Decisions

### 1. How a number change is trusted

**The goal:** anyone signed in, the platform admin included, can move to a new number, and a stolen session alone **can't**.

**The options:**

| | Approach | |
|---|---|---|
| **A** | Prove the **new** number (OCTOMO) while signed in, plus a "prove it's you" step | works for someone who lost the old number |
| B | Prove the old **and** the new number | blocks exactly the people who need this: the old number is gone |
| C | Identity verification (본인인증: PASS, NICE, KCB) | its CI recognizes the same person on any number, but only once *every* account has one: a sign-up-wide change, a contract, and fees per check |

**The choice:** A.

**The reason:** B fails the main use case, and C is a much bigger project than this piece. A needs two proofs, each answering a different question: the OCTOMO token says "you really have the new phone", and "prove it's you" says "you're the owner, not just someone holding their session".

**The result:** `PUT /me/phone { phone, phoneVerificationToken, proof }` returns **200 with a fresh session**. Every other device is signed out (the number is a recovery key, like the password), and the device that made the change stays signed in.

### 2. Recovery moves off the phone

Once the number can change, recovery can't depend on it. A forgotten password plus a lost number would be a dead end.

**The goal:** a person with a password login can always get back in, as long as they still have their email inbox.

**For finding your email,** the options were:

| | Approach | |
|---|---|---|
| | Prove the number, then show the masked email | can't help once the number is gone |
| | Email a reminder to the address, show nothing | someone with ten inboxes has to search all ten |
| **✓** | **Type the number, no proof → a masked hint on screen, plus an alert email to that inbox** | enough to pick the right inbox, not enough to write to it |

```text
kim.daewon@gmail.com  →  ki*****@g****.com
```
The star counts are fixed, so the hint never reveals the name's length. The real owner gets an email saying someone looked their address up. A stranger already learns *whether* a number has an account today (sign-up answers "Phone already registered"), so the hint adds only the masked address.

The hint is free to ask for, so it's capped: **5 lookups per number per rolling 24 hours**. The count and the insert happen **before** the account lookup, so numbers nobody has count too. Otherwise a script could try unknown numbers forever.

**For the reset itself,** the choice was **a 6-digit email code, typed into the app**, rather than a reset link (decision 3 covers how codes work).

**The result:** `POST /auth/find-id` is gone, replaced by `POST /auth/find-email { phone } → { emailHint }`. `POST /auth/reset-password` now takes `{ email, emailVerificationToken, newPassword }`, with no phone at all. Only a **proven** password login can be reset. An unproven address might be a typo that belongs to someone else.

### 3. Email codes carry a purpose

**The goal:** reuse one email-code system for four jobs (sign-up, adding a password, a contact email, a password reset) without one job's code working for another.

**The options:** a separate table per purpose, or one table with a **`purpose`** column.

**The choice:** one table, with the purpose in every `where`:
- a code is **spent only for its own purpose**, so a contact-email code can't reset a password;
- the 60-second resend **wait is per address *and* purpose**, so proving the same address for a different reason doesn't make you wait;
- the daily cap of 10 is **per address**, across purposes, because that's what protects the inbox.

**The reason:** the codes are the same thing with different intents, so a column fits. It also gave a cheap way to make **password sign-up prove its email** (`SIGNUP` purpose). That matters now, because the email is the recovery key.

One subtle rule: a `RESET_PASSWORD` code only goes to a proven password login, but the row is **stored either way**, holding a code nobody receives. Every address then behaves identically, including the 429 on a quick second try.

### 4. "Prove it's you", and the hole it closed

**The goal:** a stolen session (a borrowed unlocked phone, a leaked token) must not be able to change how the account proves itself.

While designing this, the builder check raised a chain I hadn't seen: **a session alone could link a provider**. A thief would link *their own* Kakao, then use it to "prove it's them" and change the number. A linked login is also a backdoor that outlives a password reset.

**The options:**

| | Approach | |
|---|---|---|
| **a** | The same "prove it's you" for linking a provider, adding a password and unlinking, always from a login the account **already** has | changing how you sign in is as sensitive as changing your number |
| b | A login added in the last N days doesn't count as a proof | the thief just waits N days |
| c | Accept the gap | the design's main promise wouldn't hold |

**The choice:** a. A proof is either the account's password, or a **fresh sign-in** with one of its own social logins:

```jsonc
"proof": { "type": "password", "password": "…" }
"proof": { "type": "social", "provider": "kakao", "credential": { … }, "nonce": "…" }
```

**Which logins count?** The rule is simple: **any login the account has at the moment of the request.**
- **Adding:** the login being added isn't the account's yet, so it can't vouch for itself. Linking Facebook while "proving" it with that same Facebook → 400.
- **Removing:** the login being removed *is* one of the account's current logins, so removing your password while proving it with that password is allowed.

**The result:** one `OwnerProofService.prove(accountId, proof)`, exported by `SocialAuthModule`, called first by four endpoints, always outside any transaction (argon2 and provider calls are slow on purpose). A wrong proof stops before anything is read, hashed or spent. That also means a session can't use `linkPassword`'s 409 to probe which emails are registered.

### 5. One number, one account, when two requests race

This was the most interesting decision.

**The goal:** never two live accounts on one number, and never a 500, even when a number change and a stranger's sign-up grab the same number at the same instant.

A change is an `UPDATE`, and an `UPDATE` has no `ON CONFLICT DO NOTHING`. Between "is the number free?" and the write, a sign-up can take it, and the unique index then throws: a 500. This codebase never relies on caught database errors.

My plan used a **Postgres advisory lock**: a lock on a *name*, because you can't lock a row that doesn't exist yet. I demoed it with three real `psql` sessions:

```text
A  16:12:39.211  has the lock for 010-9999-0000, works for 3 s
B  16:12:39.718  asks for the SAME number's lock...
C  16:12:39.921  asks for a DIFFERENT number's lock (010-8888-0000)...
C  16:12:39.922  ...got it at once
B  16:12:42.219  ...got it (waited for A)
A  16:12:42.219  COMMIT -> lock released automatically
```
It works. But it was raw SQL, and it was a rule that only holds if every writer **remembers** to take the lock. So I asked for alternatives.

**The options:**

| Option | Cost |
|---|---|
| Advisory lock (`pg_advisory_xact_lock`) | the first raw SQL in the codebase, and a convention every writer must remember |
| Catch the unique-index error | against the codebase's rule; a failed statement aborts the whole transaction anyway |
| Serializable transactions | the loser gets a serialization error to catch and retry |
| **A `phone_claims` table** | **a migration, and the number stored in two places** |
| One global lock row | every sign-up in the app queues behind every other |
| A lock outside the database | breaks with two servers, or isn't tied to the commit |

**The choice:** a claims table, with **the number itself as the primary key**. Claiming is the same move this codebase uses for every duplicate:

```ts
const claimed = await transaction.phoneClaim.createMany({
  data: [{ phone: phone, accountId: accountId }],
  skipDuplicates: true, // INSERT … ON CONFLICT DO NOTHING
});
return claimed.count === 1; // 0 → someone holds it → 409
```

**One consequence I had to accept:** there can be only one referee. If both the claims table *and* the old unique index on `accounts.phone` decided, a sign-up and a change could each grab one and wait for the other:

```text
change:  claims 010-9999 ✓           → UPDATE accounts.phone … waits for sign-up's row
sign-up: inserts account 010-9999 ✓  → claims 010-9999 … waits for the change's claim
→ a deadlock; Postgres kills one → 500
```
So `UQ_accounts_phone` became a plain index, and `phone_claims` became **the** rule. Sign-up creates the account, then claims its number in the same transaction. The change claims the new number before releasing the old one. Deletion releases. The migration backfills a claim for every live account.

**The result:** no raw SQL anywhere. When two requests claim one number, the second insert waits for the first transaction, then inserts nothing → a clean 409. The final review traced every pairing (change vs sign-up, a swap between two accounts, change vs deletion) and found no deadlock and no 500.

### 6. Why a session ended

This one came from a **failing test**.

**The bug:** the e2e did what a second device does after a phone change. It refreshed with the old token, then tried the new session's token, which got 401. Refresh tokens rotate, and **reuse detection** treats a revoked token coming back as theft and ends *every* session. But it couldn't tell "rotated away" (a copy, an alarm) from "signed out on purpose" (a phone change, a password reset). So the first old device to refresh signed out the device that made the change. Password reset had had the same latent bug all along.

**The options:**

| | Approach | |
|---|---|---|
| A | A forced sign-out deletes the sessions | no migration, but the rows go, and logout keeps the quirk |
| **B** | **Record why each session ended** | explicit, keeps the rows; a migration |
| C | Accept it | "this device stays signed in" stays false |

**The choice:** B, a `revoked_reason` column:

| Reason | Written by | If that token comes back |
|---|---|---|
| `ROTATED` | refresh, switching companies | 🚨 a copy → end every session |
| `LOGGED_OUT` | logout | plain 401 |
| `SIGNED_OUT` | password reset, number change, deletion, the alarm itself | plain 401, nobody else touched |

**The result:** the alarm fires only for what it was built for. A row from before the column counts as `ROTATED`, so nothing got weaker. The reviewer pointed out a side effect: because the alarm itself writes `SIGNED_OUT`, a thief's tokens killed by it can no longer re-trigger it against the owner's fresh session.

## TIL (Today I Learned)

**"Some people switch carriers and get a new number. What's the industry practice? Use something like KCB PASS?"**
A carrier switch (번호이동) usually keeps the number; the hard case is a **new** number (번호변경). Large Korean services use identity verification (PASS, NICE, KCB), whose CI recognizes the same person on any number. It's the gold standard, but it only helps once *every* account has a CI, so it's a sign-up-wide change with a contract and fees. That's why decision 1 picked "prove the new number, plus prove it's you".

**"How would a password account recover if it has no email?"**
That premise turned out to be wrong in a useful way: a password login always *has* an email, it's just that sign-up never proved it. Making password sign-up prove its email (decision 3) is what made email-based recovery safe.

**"If someone already lost the old number, they can't use OCTOMO to prove it. And what if they've forgotten which of their ten email accounts they used?"**
Hence find-email with **no proof**: type the number, get `ki*****@g****.com`, and the owner gets an alert. The hint is exactly enough to pick one inbox out of ten.

**"Verification code or reset link?"**
A code typed into the app: no deep-link or universal-link setup, the same flow as every other code in the app, and nothing a mail scanner can "click" on the person's behalf. The code is single-use, purpose-bound and expires in 10 minutes.

**"What's the 429 we're returning?"**
`429 Too Many Requests`. Nest has no ready-made exception class for it, so it's `new HttpException(message, HttpStatus.TOO_MANY_REQUESTS)`. We use it for the 60-second resend wait, the daily caps, and the 6th find-email lookup.

**"I didn't get `domain.indexOf('.')` and `slice` in the hint."**
`indexOf` returns the position of the first dot, or **-1** if there's none, and `slice(-1)` means "the last character", not "nothing". So `'localhost'.slice(-1)` is `'t'`, which is why the code checks `dot === -1` before slicing.

**"Removing a login needs a proof too? One of the logins that remain?"**
Any **current** login, the one being removed included. Requiring "a remaining one" adds nothing: a thief with only a session knows none of your logins, and a thief who knows one can already sign in with it.

**"And adding a login: proof of the new one, or an original one?"**
An original one. The new login gets its *own* check (a fresh sign-in, or an email code), but that only proves you control *it*. If it also counted as the owner check, a thief would link their own Facebook and "prove" it with that same Facebook.

**"I didn't get what `pg_advisory_xact_lock(hashtext(…))` does. Are there ways without raw SQL?"**
It means "take the lock named after this number, or wait until whoever holds it commits". `hashtext` turns the name into the integer key a lock needs, and `_xact_` releases it automatically at commit or rollback. The three-session demo above made it click. The question about alternatives is what led to the claims table.

**"So we create the account first, then claim the number for it?"**
Yes, inside one transaction. Until the commit, the new account is invisible to everyone else, and a commit is all-or-nothing, so nobody ever sees an account without its claim. The claim's foreign key needs the account to exist first.

**"Then we check whether the number is claimed, and throw if it is?"**
Close, but the claim **is** the check: one conditional insert ("insert unless someone holds it") answers with a count. A separate "is it claimed?" query would reopen exactly the race we were closing. And yes, throwing rolls back the whole sign-up: the account row vanishes and the phone and email proofs come back unspent.

**"If I choose B, what's the difference between the reasons?"**
That's the table in decision 6: only a token **rotated away** can't legitimately come back, so only `ROTATED` is the alarm.

And a few I didn't know to ask:

| Thing | Lesson |
|---|---|
| A 401 from a program that wasn't ours | Given an app that isn't listening, supertest calls `listen(0)` on `::` for every request and connects to `127.0.0.1:<port>`. macOS lets `::` share a port another program holds on 127.0.0.1, so once a run, a request reached a VS Code helper that answered 401. Every suite now calls `app.listen(0, '127.0.0.1')` |
| `ON CONFLICT DO NOTHING` waits | A conflicting insert from an in-flight transaction makes the second insert **wait**, then skip or insert depending on commit or rollback. A primary key gives you the advisory lock's "second one waits" for free |
| `skipDuplicates` has no target | It skips a conflict on *any* unique rule. That's why `phone_claims.account_id` isn't unique: "count 0" would become ambiguous |
| Throw or commit on refusal? | A number change throws, so its proof is given back. A password reset commits on failure, because there a valid code is the *only* proof and every attempt should cost one |
| An exhaustive channel table | `EVENT_CHANNELS` is a `Record<EventName, …>`, so a new event without a routing decision doesn't compile |
| Migrations before e2e | The e2e `pretest` rebuilds the test database from the migration **files**: run the tests before `migrate dev` and every sign-in is a 500 |

## NestJS Concepts & Libraries

| Concept / library | Why we used it |
|---|---|
| **`ValidationPipe`** (`whitelist`, `forbidNonWhitelisted`, `transform`) | An old app still sending `phoneVerificationToken` to find-email gets a clear 400, not silence |
| **class-transformer type function (`@Type(fn)`)** | `OwnerProofType()` picks `PasswordProofDto` or `SocialProofDto` from `proof.type`, in any case |
| **class-validator `@IsIn` vs `@IsEnum`, `@ValidateNested`, `@IsDefined`, `@Equals`** | Narrowing phone purposes while keeping old enum values; validating the nested proof |
| **DTO inheritance** | `SocialProofDto extends SocialSignInDto` inherits the sign-in's rules, decorators included |
| **Module `exports`, and a module nothing imports** | `OwnerProofService` is shared with `PhoneChangeModule`, which avoids an import cycle the way `DELETE /me` does |
| **`@AccountRoute()`, `@CurrentAccount()`** | `PUT /me/phone` works with no company open, the admin included |
| **`@Put` (200 by default), `@Body()` on `@Delete`** | Replacing the number; unlinking a login now carries `{ proof }` |
| **`@nestjs/event-emitter` `@OnEvent`** | `account.emailLookedUp` (email only, the one exception) and `account.phoneChanged`, after the commit |
| **`HttpException` + `HttpStatus.TOO_MANY_REQUESTS`** | Nest has no 429 class |
| **Prisma `createMany({ skipDuplicates })`** | Claiming a number: a conditional insert plus a count |
| **Prisma `updateManyAndReturn` with `select`** | Lock the account row and read its current number in one statement |
| **Prisma nested writes, enums, partial indexes** | The seed creates the admin with its claim; `revoked_reason`; `IDX_accounts_phone … WHERE (deleted_at IS NULL)` |
| **Hand-edited migrations** | A temporary default for the new `purpose` column; the claims backfill |
| **argon2 `verify`** | Checking a password proof against the stored hash, outside any transaction |
| **Postgres advisory locks** | Demoed, understood, and deliberately not used |
| **supertest, Mailpit, Jest `it.each` + `invocationCallOrder`** | Races with `Promise.all`, alert emails, and "this happens before that" in unit tests |

## Wrap-up

People can now **change their phone number** with two proofs: the new number through OCTOMO, and "prove it's you". Recovery no longer depends on the phone: **find your email** from the number on the account, then **reset your password** with an email code. Linking, adding or removing a login now needs the same proof, so a stolen session can't plant a backdoor. Underneath, **`phone_claims`** keeps one live account per number under any race, and **refresh tokens remember why they ended**, so signing everyone out on purpose no longer looks like theft. The total: one new endpoint, one replaced (`find-id` → `find-email`), eight changed (email-code start and confirm, sign-up, password reset, phone start, and the three login-method routes), three migrations, and **1619 unit + 385 end-to-end tests** green.

The theme: **proving who you are shouldn't hinge on one thing you can lose.** The number, the email and the logins can each change, and each change asks for a proof of something you still have.

The final review left four decisions on my desk: push tokens that survive "sign out everywhere", a cooldown before deleting an account right after a reset or a number change, one rule for "email already registered", and making token rotation a conditional write. That's the next slice, and it will start, as always, with a question.
