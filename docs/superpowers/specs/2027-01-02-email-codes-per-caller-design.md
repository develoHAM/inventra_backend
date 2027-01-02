# Email codes per caller — design

**Date:** 2027-01-02
**Status:** approved by the user, 2027-01-02
**Size:** a small change (one endpoint pair, no migration)

## Why

A password reset is the owner's way back in when someone fills the wrong-password counters (`2026-12-16-request-throttling-design.md`). It needs an emailed code, and today everything about a code belongs to the **email**, not to **whoever asked for it**. So a stranger who only knows the email can keep the owner from resetting. Checked against the real service, 2027-01-02:

| Shared by everyone who asks about an email | What a stranger can do |
|---|---|
| 10 codes a day | use them all up |
| the 60-second wait | ask first, so the owner is told to wait |
| only the newest code works | ask again, so the owner's code stops working |
| 5 tries per code | send 5 wrong codes, so the owner's **right** code is refused (no email sent, works again on every new code) |

## Goal

One stranger on one address can't keep the owner of an email from getting or using a code, in any of these four ways.

## Decided by the user (2027-01-02)

- **Each request gets its own code.** `start` returns an ID that only the caller receives; `confirm` needs it.
- **The counts live in the rate-limit Redis**, by the same rule as the password counters. That Redis down → no codes are sent (503).
- **The limits**, all purposes together, in 24 hours: **10 per email + address** (people may need several resends while signing up and creating a company) and **30 per email**.

## How it works

### `POST /auth/email/start { email, purpose }` → `{ verificationId, expiresInSeconds }`

1. `SIGNUP` and `ADD_PASSWORD` for an email that is already a password login → 409, before anything is counted (as today).
2. Reserve on three counters. If any is full, count nothing → 429.

   | Counter | Limit | Window |
   |---|---|---|
   | email + purpose + address | 1 | 60 seconds (the wait between codes) |
   | email + address | 10 | 24 hours |
   | email | 30 | 24 hours |

3. Queue the email. A `RESET_PASSWORD` code still goes only to a proven password login, and any other email gets the same answer, now including an ID.
4. Save the row and return its `id`. Ids are random UUIDs already.

If step 3 or 4 fails, take the count back on all three counters, so the person can retry at once (as today). If Redis fails too, only log.

### `POST /auth/email/confirm { verificationId, code }` → unchanged answer

Finds **that** row (live, not yet verified) instead of the newest row for the email. The 5 tries stay on the row, in Postgres, and now only someone holding the ID can use them. An unknown, expired or already used ID → 400 `Invalid or expired code`.

`email` and `purpose` leave the request body (proposed): the row knows both, and phone verification already takes only the ID. Spending the token still checks the email and the purpose.

### Errors

- **429** `{ statusCode, message: 'Please wait before requesting another code', retryAfterSeconds }` for all three counters (proposed: one message instead of two). The daily limit gains `retryAfterSeconds`, which it didn't have.
- **503** `Email verification is temporarily unavailable` when the rate-limit Redis is down (proposed wording).

## What stays possible

- **Blocking an email from 3 addresses** (3 × 10 fills the 30). Nobody gets in this way, and social logins and open sessions keep working.
- **A stranger on the owner's own address** (the same Wi-Fi) shares the owner's 10 and the wait, for that one email. They still can't touch the owner's code or its tries.
- **Two codes in one inbox:** if a stranger asks at the same time, the owner gets two emails and only the code from their own request works. A wrong one costs 1 of 5 tries.
- **Guessing a reset code:** a stranger guesses on their own request. One address: 50 tries in 1,000,000 a day (1 in 20,000, as today). All addresses together: 150 (about 1 in 6,700).

## Not included

- The daily limits on phone verifications and find-email, which are also shared by everyone who asks (proposed: a password reset doesn't use them).
- Longer codes, and giving counts back after a right code.
- Dropping `IDX_email_verifications_email_created`, which these queries no longer need: it would take a migration, and it's harmless.

## Approaches

**What to change** (the user picked **B**):

| | | Trade-off |
|---|---|---|
| A | the daily limit only | smallest; the wait, the newest-code rule and the tries stay shared, so the owner can still be blocked |
| **B ✓** | **A, plus an ID per request** | one more field for the apps to keep, which don't exist yet; closes all four |

**Where to count** (the user picked **Redis**):

| | | Trade-off |
|---|---|---|
| **Redis ✓** | **the password counters' rule, with three keys** | no migration, no addresses kept in the database, exact when requests arrive together; codes stop when that Redis is down, and a failed send must be uncounted |
| Postgres | an `address` column, rows counted as today | works without Redis and uncounts itself; a migration, addresses kept in the database, and a few extra codes can slip through together |

**The daily limits** (the user picked **10 and 30**; 5 and 30 was proposed): more room for real people's resends, and 3 addresses instead of 6 to block an email.

## Constraints

- `CLAUDE.md`: only `src/rate-limit` talks to that Redis; rules are TypeScript in `RedisTransactionService.run`; emails are hashed in keys; logs never hold an email or an address; services throw domain errors.
- `confirm`'s conditional writes stay as they are (claim a try before comparing; issue one token).
- No migration. The human runs the e2e.

## Left to the builder

- How `PasswordAttemptsService` and the code limits share the counting rule (proposed: move the rule into a service of its own in `src/rate-limit`, used by both).
- Names of the keys and of the two new settings (defaults 10 and 30, in `env.schema.ts` and `.env.example`).
- The e2e use fixed emails and one key prefix, and these counters last 24 hours, so each run must start with empty counters.
- Updating the e2e helpers to the new `confirm`, and `CLAUDE.md`, `STATUS.md` and the throttling spec's known gap.
