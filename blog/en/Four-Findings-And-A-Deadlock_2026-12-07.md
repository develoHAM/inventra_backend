# Four Findings and a Deadlock

> A code review left me four decisions about how an account gets taken over. Making them took two small tasks, and explaining my own diff turned up a deadlock I had just written.

*2026-12-07*

## Intro

[Inventra](https://github.com/develoHAM/inventra_backend) is a multi-tenant inventory SaaS built on **NestJS 11 + Prisma 7 + PostgreSQL**, modeled on the Korean concession-store world: companies run branches inside department stores, and owners, managers and staff keep the stock in sync.

The last piece let people **change their phone number**, and it ended with a fresh reviewer reading the whole branch. The verdict was good, but four findings were really product decisions, so they came back to me. This post covers how I decided them and what building them taught me. It took **two tasks over two days** and one migration. The unit suite went from 1619 to **1630**, and the end-to-end suites from 385 to **391**.

## Architectural Decisions

### 1. Signed-out devices hear once, then stop

**The goal:** when a password reset or a number change signs every device out, a signed-out phone (possibly a **stolen** one) must stop showing the company's pushes.

Sessions ended correctly, but each device kept its **push token**, so the thief's lock screen kept lighting up with the company's notifications.

**The options:**

| | Approach | |
|---|---|---|
| | Delete the device tokens | simple, but see below |
| | Keep the devices and filter pushes per session | needs a device ↔ session link we don't have |
| **✓** | **Read the tokens, delete them, and send the alert to them one last time** | the owner still hears about it; then the device goes quiet |

The first row was my original suggestion, and it had a catch I only saw while explaining the next finding. The alert ("your number was changed, every other device was signed out") is sent **after** the commit. By then the device rows are gone, so the alert would reach **no phone at all**. That alert is the owner's one warning a thief can't intercept, because the email may be in the thief's hands.

**The choice:** capture the tokens before deleting them, and let the event carry them.

```ts
// inside the transaction, after revoking the sessions
const devices = await transaction.deviceToken.findMany({
  where: { accountId: accountId },
  select: { token: true },
});
await transaction.deviceToken.deleteMany({ where: { accountId: accountId } });
return devices.map((device) => device.token);   // → the event's signedOutDeviceTokens
```
`notifyAccount` learned one optional argument, where `undefined` and `[]` mean different things:

```ts
// ?? and not ||: only a missing list means "look them up"
const tokens = input.deviceTokens ?? (await this.devices.findTokens([accountId])).map(…);
```

**The result:** each signed-out device gets the alert, and then nothing more. The device that made the change is among them (the request doesn't say which token is "this" device), so the app registers its token again after it gets its new session.

### 2. A week before an account can be deleted

**The goal:** close a takeover chain that the phone change made possible.

The chain, step by step, with an attacker who gets into someone's email:

```
1. ask for a password-reset code → it lands in the victim's inbox → read it
2. reset the password → every session ends
3. sign in with the new password
4. change the number: "prove it's you" = the new password ✓, plus OCTOMO with the ATTACKER's phone ✓
5. DELETE /me with a proof of "the account's number" (now the attacker's) ✓
```
Every step was legitimate by our rules. Before this piece, a reset also needed the phone, so an inbox alone wasn't enough. And deleting an owner's account makes them leave every company: ownership passes on, or the company closes.

**The options:** a deletion cooldown after a reset or a number change; delaying the number change itself (cancellable from the old devices); or accepting it.

**The choice:** a **7-day cooldown on deletion**. It blocks the one irreversible step and gives the real owner a week to notice the alerts, while an honest user who just changed their number rarely needs to delete their account the same week.

It lives in **one column holding a moment**, `accounts.deletion_locked_until`:

| Design | The check in `DELETE /me` |
|---|---|
| **`deletion_locked_until`** | `lockedUntil > now`: one comparison; the rule ("7 days") lives where it's *set* |
| `password_reset_at` + `phone_changed_at` | `max(…) + 7 days > now`: the rule spread across every reader |

The lock expires by itself, since nothing has to clear it, and `null` means never locked, so the migration needed no backfill. The check reads the column **in the same statement that locks the account row**:

```ts
const [locked] = await transaction.account.updateManyAndReturn({
  where: { id: accountId, deletedAt: null },
  data: { updatedAt: now },
  select: { phone: true, deletionLockedUntil: true },
});
```
If a reset is committing at that moment, this `UPDATE` waits for it and then returns the row *after* its commit, so a lock written a millisecond earlier is seen, not missed.

**The result:** a 403 that the app can explain, shaped like our existing 429 that carries `retryAfterSeconds`:

```json
{ "statusCode": 403,
  "message": "Account deletion is locked until 2026-12-14T09:00:00.000Z: its password or phone number changed recently",
  "deletionLockedUntil": "2026-12-14T09:00:00.000Z" }
```
The throw rolls the transaction back, so the phone proof sent with the request **isn't spent**.

### 3. One rule for "email already registered"

**The goal:** never send someone a verification code only to refuse them afterwards.

The new email-code start refused an address only if a **password** login had it. Sign-up refused it if **any** login had it, including a social login's provider email. So someone whose address matched a Kakao account's email got a code, typed it, and *then* heard 409.

**The options:** make the code start check social logins too, or make sign-up check password logins only.

**The choice:** password logins only. That's what the database's unique index (`UQ_login_methods_local_email`), adding a password, and social sign-in's own principle ("never matched by email: the same address at another provider is not the same account") already said. Sign-up was the odd one out. It wasn't even needed to prevent duplicate accounts: one person has one phone, and a second account on that phone is already refused.

**The result:** the code start and sign-up agree, and the 409 comes before any code is sent. That's one condition: `where: { method: 'local', email }`.

### 4. Rotation as a conditional write

**The goal:** a refresh must not outlive a sign-out that lands in the same instant.

A refresh read the token row, decided, and then wrote "revoked" with an unconditional `update`. A forced sign-out committing in between would be overwritten, and the refresh would issue a brand-new session.

**The choice:** the codebase's own pattern. Put the condition in the write, and let the count decide:

```ts
const rotated = await this.prisma.refreshToken.updateMany({
  where: { tokenHash: tokenHash, revokedAt: null },
  data: { revokedAt: new Date(), revokedReason: RefreshTokenRevokedReason.ROTATED },
});
if (rotated.count === 0) {
  throw new UnauthorizedException('Invalid refresh token');
}
```
**The result:** a count of 0 stops the refresh (and `/auth/switch`) before a new session exists. Two simultaneous uses of one token now give one winner and one 401, where before both succeeded.

### 5. The deadlock I wrote, and caught while explaining it

My first draft of the cooldown wrote the lock at the **end** of the password reset. While walking through that diff, I noticed the order:

```
DELETE /me:      lock the account row ──────► … later, delete the login methods (needs the login row)
password reset:  update the login method (locks the login row) ──► … later, account.update (needs the account row)

each holds what the other waits for → a deadlock → Postgres kills one → a 500
```
Before this piece, the reset never touched the account row, so there was only one shared resource and no cycle. My new line made it two resources, locked in opposite orders.

**The fix:** take the account lock **first**, as a conditional write on a live account, writing the deletion lock in that same statement:

```ts
const locked = await transaction.account.updateMany({
  where: { id: loginMethod.accountId, deletedAt: null },
  data: { deletionLockedUntil: new Date(Date.now() + DELETION_LOCK_DAYS * 24 * 60 * 60 * 1000) },
});
if (locked.count === 0) {
  return null; // deleted since the lookup: the same answer as no login
}
```
**The result:** every writer now takes locks in the same order (account first), so they can only queue, never deadlock. A unit test pins that order, and the rule went into the project's conventions: **"Lock order: the account row first."** The unit tests hadn't caught it, because mocks run one statement after another and can't deadlock. Only two real transactions can.

## TIL (Today I Learned)

**"I didn't quite get the inbox finding. What's the current situation, and why could it be a problem?"**
It's a chain of individually legitimate steps (decision 2). Each step proves exactly what it's supposed to, but together they let an email inbox alone end in a deleted account and possibly a closed company. The lesson: security review isn't only "is each endpoint correct?". It also asks what an attacker can *compose* from correct endpoints.

**"I didn't get the 'two rules' one either."**
A concrete case made it click. Lee signs up with Kakao, and Kakao's email for Lee is `lee@gmail.com`. Later someone starts a password sign-up with `lee@gmail.com`. The code start says "no password login has it" and sends a code; sign-up says "a Kakao login has it" and refuses. Two checks that look the same but ask different questions will eventually disagree in front of a user.

And a few I didn't know to ask:

| Thing | Lesson |
|---|---|
| Capture before you destroy | Events run after the commit. If the transaction deletes what the listener needs, the event has to carry a snapshot |
| `??` vs `\|\|` | `??` falls back only on `null`/`undefined`. An empty list is a real answer ("nobody"), not a missing one |
| `update` vs `updateMany` | Prisma's `update` needs a unique `where` and throws on no match; `updateMany` takes any condition and returns a count, which is what a conditional write needs |
| A waiting `UPDATE` re-reads | In READ COMMITTED, an `UPDATE` that waited for another transaction's lock sees the row as that transaction committed it, and `RETURNING` hands back that version |
| Lock order | Two transactions that lock the same two rows in opposite orders can deadlock. Pick one order for the whole codebase and write it down |
| A test that passes first | "A lock that has passed is no lock" passed before the check existed. That's a guard test: it stops the check from becoming too strict |
| `toISOString()` | UTC and unambiguous (`2026-12-14T09:00:00.000Z`); the app turns it into local time. Using the same string in the message and the field means they can never disagree |

## NestJS Concepts & Libraries

| Concept / library | Why we used it |
|---|---|
| **`HttpException` with an object body** | A 403 that carries `deletionLockedUntil`, like the 429's `retryAfterSeconds` |
| **`@nestjs/event-emitter` events with a payload snapshot** | `signedOutDeviceTokens` travels from the transaction to the listener |
| **Optional service parameters (`deviceTokens?`)** | One `notifyAccount` for "these devices" and "look them up" |
| **Prisma `updateMany` + count** | Conditional rotation; the reset's account lock on a live account only |
| **Prisma `updateManyAndReturn` + `select`** | Lock the account row and read its deletion lock in one statement |
| **Prisma `findMany` + `deleteMany` in one transaction** | Read the device tokens, then delete them (Prisma has no `deleteManyAndReturn`) |
| **A nullable `Timestamptz` column** | A lock that expires by itself, with no backfill |
| **Jest fake timers, `invocationCallOrder`** | Exact "now + 7 days" dates; "the account lock before the login method" |
| **supertest + the fake push sender** | The last alert's push rows, re-registering a device, the 403 then 204 |

## Wrap-up

This small piece closed the review's four findings:
- **signed-out devices hear once, then stop;**
- **an account can't be deleted for a week** after a password reset or a number change;
- **one rule** decides whether an email is taken;
- **token rotation can't outlive a sign-out.**

Along the way it fixed a deadlock before it ever shipped, and turned the lesson into a written rule. The total: one migration, one breaking change (`DELETE /me` can answer 403), and **1630 unit + 391 end-to-end tests** green.

The theme: **a review's findings are decisions, not to-dos.** Each of these four had a cheap fix with a hidden cost (silencing the alert, blocking honest users, keeping the odd rule), and asking "what does a person actually get?" picked the right one.

Next is open. The spec's "Built for later" list is waiting: identity verification (PASS/NICE/KCB), recycled numbers, the admin restoring an account by hand, and request throttling.

## Postscript: the second review

A fresh reviewer read this piece too, and found that two of the four goals were only **half** met. Both are now fixed (unit **1643**, e2e **393**):

- **The conditional rotation closed one gap, not two.** "Rotate the old token" and "insert the new session" were still separate statements, so a reset landing *between* them couldn't see the new session. Refresh and switch now run all three steps (**lock the account row → rotate → insert**) in one transaction, so a sign-out lands wholly before or wholly after.
- **An old access token still worked for 15 minutes after a sign-out everywhere.** That's long enough for a stolen phone's app to re-register its push token and keep the notifications for 60 days. The account now records `signed_out_at`, and the guard refuses any token issued before it. Tokens carry their issue time in **milliseconds**, because the standard `iat` counts whole seconds and couldn't tell the thief's token from the changing device's new one in the same second.

Building that turned up one more timing catch: **read the clock after taking the lock**, not before. A refresh holding the lock signs its new token before it commits, so a "sign-out moment" read while still waiting could be *earlier* than that token. A unit test now moves the clock forward inside the lock to pin it.
