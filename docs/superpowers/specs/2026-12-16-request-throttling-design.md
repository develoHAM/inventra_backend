# Request Throttling: Design

**Date:** 2026-12-16
**Status:** the user's decisions, 2026-12-16: what to protect against; option C for sign-in guessing (Way 1 and Way 2 both covered); no request from one device may lock out another for longer than a minute, so the per-address windows are short; the "known device" pass rejected; build approach A (`@nestjs/throttler` with Redis storage for requests, our own Redis counters for wrong passwords). After the builder check: the email + address window is 24 hours and a completed password reset clears the email's counters; when Redis is down the request limit lets requests through and the password counters refuse; the counters get a Redis of their own. The numbers marked "my call" were proposed by Claude and accepted with the plan ("looks right"). Claude owns every test; the user reviews the production code only. **2026-12-22: the user replaced the Lua scripts with optimistic locking** (`WATCH`, `MULTI`, `EXEC`), so the counting rules are TypeScript and can take on more complex business logic later. The first Task 1 (`2122785`) was reverted (`9e2cc93`); nothing else in the design changed.

---

## Why

The user named two threats:

1. **Password guessing** at `POST /auth/login`. Today nothing limits it: anyone can try passwords on one email forever, and every try costs the server an argon2 hash (slow on purpose). The "prove it's you" password (`OwnerProofService.prove`, used by `PUT /me/phone`, linking a provider, adding a password, unlinking) has no limit either.
2. **Flooding**: sending requests to an endpoint over and over to use up the server's CPU, database and outgoing mail.

The existing limits all count **per target** in Postgres (10 phone verifications per number a day, 5 tries per email code, 5 email lookups per number a day, 5 join attempts per account an hour). None counts **per caller**. They stay as they are.

## Goals

**Wrong passwords at `POST /auth/login`** (three counters, all checked on every attempt):

| Counter | Limit | Stops | When full, who is blocked |
|---|---|---|---|
| address | 10 wrong in 1 minute | one machine trying one password on many emails ("Way 2") | everyone on that address, ≤ 1 minute |
| email + address | 10 wrong in 24 hours | one machine guessing one account ("Way 1") | that email from that address only |
| email | 100 wrong in 24 hours | many machines guessing one account | that email from everywhere (it takes at least 10 addresses) |

- Only **wrong** passwords count. A right password gives its count back and resets the email + address counter. An attempt nobody judged (the database or argon2 failed) is uncounted on all three, and resets nothing.
- One address can never fill the email counter on its own: it gets at most 10 wrong a day at any one email.
- **A completed password reset** (`POST /auth/reset-password`) clears that email's counter and the email + address counter of the address the reset came from: the owner's way back in after an attack.
- An email with no password login (unknown, or social-only) counts exactly like a wrong password, so the limit never tells whether an email exists.
- A full counter refuses the attempt **even with the right password**, and refuses it **before** the database lookup and argon2, so a blocked caller costs nothing.
- Refused: **429** `{ statusCode: 429, message: 'Too many sign-in attempts', retryAfterSeconds }` (my call on the text).

**Wrong passwords at "prove it's you"**: 5 wrong in 15 minutes **per account** (the caller is signed in). Refused: 429 `{ statusCode: 429, message: 'Too many password attempts', retryAfterSeconds }` (my call on the text). The social way of proving is not counted.

**Requests (flooding)**:

| Which requests | Limit | Counted by |
|---|---|---|
| every route | 100 a minute | the account, when the request carries a valid access token; otherwise the address |
| the routes that send something to someone: `POST /auth/email/start` (an email) and `POST /auth/find-email` (an alert) | 3 a minute, both routes together | the address, always |

Refused: **429** `{ statusCode: 429, message: 'Too many requests', retryAfterSeconds }` plus the `Retry-After` header (my call on the text).

**The address** is the real caller's IP, also behind a load balancer (`TRUST_PROXY`, below). IPv6 addresses are grouped by their /64, as the throttler library does, because one device usually holds a whole /64.

## Non-goals

- CAPTCHA, country blocking, a firewall or CDN in front of the server (hosting, not this repo).
- Firebase App Check (proof that a request comes from our real app): a possible later piece, once the iOS, Android and web apps exist to add it.
- A "known device" pass (rejected by the user: a new phone on an attacker's address is still blocked).
- Alerting the owner when their email's counter fills.
- Changing the existing per-target limits.
- Login's response **time** for an unknown email (it skips argon2 today, so it answers faster). The limit's **responses** reveal nothing; the timing is pre-existing and out of scope.

## Anti-goals

- **One device blocking another for long** through the address: every limit counted by address alone has a window of 1 minute. After the wrong guesses stop, neighbours wait at most 1 minute; after a flood stops, just under 2 (the library also counts the requests it refuses, so the next window can already be full).
- **The limit revealing whether an email exists**: same counting, same 429, same 401 for an unknown email as for a known one.
- **A refused request costing a database query or an argon2 hash**: the request limit runs before `JwtAuthGuard` (which reads the database on every request) and the password counters run before the login lookup.
- **Counting by something the caller can make up**: a device ID, an app ID, an `X-Forwarded-For` header the server didn't get from its own proxy.
- **Two guesses at the same moment both getting through on "9 of 10"**: the count is saved only if no counter changed since it was read; otherwise the attempt reads again and decides again.

## Constraints

- `CLAUDE.md` conventions: verbose object literals, braces on every body, inline Prisma queries, domain errors in services (`RateLimitedError` already exists and already renders `retryAfterSeconds`), HTTP exceptions only at the edge (a guard file is `*.guard.ts`, which the lint rule already exempts).
- No migration, no schema change.
- Redis is the one store for every count: a Redis instance of its own, never the BullMQ one.
- The human runs the e2e. Lint only the changed files.

## Approaches

**What happens to the owner when someone guesses wrong on their email** (the user picked **C**, then added the address counter):

| | Counted by | Trade-off |
|---|---|---|
| A | email only | stops guessing from any number of machines; a stranger can keep the owner out on purpose |
| B | email + address | the owner never notices; a thousand machines get 10 guesses each |
| **C ✓** | **email + address (tight) and email (loose)** | **the owner is affected only by a large attack** |
| + address ✓ | address alone | covers one password tried on many emails (Way 2), which C misses |

**Keeping the address counter from hurting neighbours on the same Wi-Fi** (the user picked **the short window**):

| | Approach | Trade-off |
|---|---|---|
| **short window ✓** | **10 wrong in 1 minute, blocked ≤ 1 minute** | neighbours lose at most a minute; one address gets up to 14,400 guesses a day across many emails |
| known-device pass ✗ | a signed token for devices that signed in before | a brand-new phone on the attacker's address is still blocked; the user rejected it for that |
| app ID ✗ | count per installation | the attacker's script sends a new made-up ID on every request |

**One patient machine against the email counter** (found by the builder check; the user picked **1**). With a 15-minute email + address window, one machine could put 10 wrong every 15 minutes, fill the email counter in 2¼ hours and keep the owner out for the rest of the day, every day: option A's behaviour.

| | Fix | Trade-off |
|---|---|---|
| **1 ✓** | **email + address window of 24 hours; a completed password reset clears the email's counters** | one machine: 10 guesses a day at an account, never fills the email counter alone; someone who mistypes their own password 10 times in a day is blocked on that email from that address until they reset or the day passes (social sign-in still works) |
| 2 | keep 15 minutes; email limit 1,000 a day | one machine: 960 guesses a day at an account; two machines fill the email counter in about 12 hours |

Addresses can be cheap (a rented IPv6 block looks like thousands of machines), which is why the reset way out matters.

**Known gap** (found by the final review; the user, 2027-01-02: record it, fix it as the next piece): the reset is not a guaranteed way out. It needs an emailed code, and an email gets 10 codes a day for all purposes together, **whoever asks**, on a public route. So one address can use them up, and the owner can't get a reset code until the next day. Nobody gets in this way; sessions already open and social logins keep working. The fix: count codes like sign-ins, a small cap per email + address and a larger one per email.

**When Redis can't be reached** (the user picked the split):

| | Request limit | Password counters |
|---|---|---|
| **✓** | **let the request through, log an error** | **refuse: 503** |
| why | it protects capacity; the whole API going down with the limiter is worse | it protects accounts; letting everything through would give unlimited guessing to anyone who can disrupt Redis |

**Where the counts live** (the user picked **a Redis of their own**): BullMQ (the `notifications` queue: pushes and emails) needs its Redis never to drop a key (`maxmemory-policy noeviction`, per BullMQ's production guide), and wrong guesses on made-up emails can create counters faster than they expire. On the shared Redis a large attack would fill its memory and stop the queue. A separate Redis with a memory cap that drops the counters closest to expiring can't hurt the queue; in the worst case some counters reset early.

**Keeping the counts exact when guesses arrive together** (the user picked **optimistic locking**):

| | Approach | Trade-off |
|---|---|---|
| **optimistic locking ✓** | **`WATCH` the counters, read them, decide in TypeScript, save with `MULTI`/`EXEC`; if a counter changed meanwhile, start over** | **the rules are ordinary TypeScript, free to grow; three round trips instead of one, retries when guesses collide, and each transaction needs a connection of its own** |
| Lua script ✗ | the check and the count run inside Redis | one round trip and no retries; every rule has to be written in Lua (built first, then rolled back by the user) |

**The connections for it** (proposed by Claude, approved by the user 2026-12-23: **a pool, with `tarn`**). `WATCH` belongs to a connection, and the app's requests normally share one. Measured on our Redis with a limit of 3 and 20 guesses at once: on a shared connection all 20 got through; with a pool, exactly 3.

| | Approach | Trade-off |
|---|---|---|
| **pool ✓** | **up to 10 connections, lent to one transaction at a time (`tarn`, the pool Knex uses)** | **what Redis's own docs recommend for `WATCH`; one small new dependency. Chosen over `generic-pool` (last release January 2023), which, with Redis down, kept retrying for the full second (868 connection attempts) instead of failing at once with the real error** |
| a new connection per attempt | nothing to manage | a connect and a login on every sign-in, and no ceiling during an attack |
| one extra connection, one transaction at a time | no dependency | one slow answer holds up every sign-in behind it |

**How to build it** (the user picked **A**):

| | Approach | Trade-off |
|---|---|---|
| **A ✓** | **`@nestjs/throttler` with `@nest-lab/throttler-storage-redis` for requests; our own Redis counters for wrong passwords** | the library gives the guard, decorators, block times and headers; we change its documented hooks (`getTracker`, `generateKey`, `throwThrottlingException`) |
| B | our own code for both, on Redis | one mechanism; we write and maintain the guard, decorators, atomic windows and headers |
| C | wrong passwords as Postgres rows (requests still need A or B) | the existing pattern and an audit trail; count-then-insert lets extras through together; a cleanup job; limits in two places |
| dropped | the library's default in-memory storage | counts vanish on every restart, and each server instance counts separately |

## How it works

### 1. The address: `TRUST_PROXY` (`src/main.ts`, env)

- New env `TRUST_PROXY`: which proxies in front of the server are ours. Either a number of hops (`0`, `1`, …) or a comma-separated list of our proxies' addresses or subnets, the two forms Express's `trust proxy` accepts (my call: the list form fits a host whose balancers have known addresses).
- `main.ts` passes it to Express's `trust proxy`. With `0`, `req.ip` is the connection's address and `X-Forwarded-For` is ignored. With `1`, `req.ip` is the entry our one load balancer appended to `X-Forwarded-For`.
- **Required in production** (my call): the env check refuses to start with `NODE_ENV=production` and no `TRUST_PROXY`, the way it already refuses the `fake` verifiers there. A forgotten value behind a balancer would put every caller on one counter; a wrong value with no proxy would let callers choose their address. Development and test default to `0`.
- A CDN that passes the caller in its own header (such as `CF-Connecting-IP`) is not covered; it gets decided with the deployment. `.env.example` explains all this.

### 2. A Redis of its own for rate limits

- **A new service in `docker-compose.yml`** beside the BullMQ one: its own password and port, `maxmemory` capped (256 MB, my call) and `maxmemory-policy volatile-ttl`, which, when memory is full, drops the keys closest to expiring (every rate-limit key has an expiry). No persistence (my call): counts last a minute to a day, and a restart only resets limits.
- **New env** `RATE_LIMIT_REDIS_HOST` / `RATE_LIMIT_REDIS_PORT` / `RATE_LIMIT_REDIS_PASSWORD` (`.env.example`, `.env.test`).
- **One shared ioredis client** (ioredis ^6 is already a dependency) for single commands: the throttler's storage, and clearing the counters after a reset.
- **A pool of up to 10 connections** for the counters' transactions, opened when first needed. A connection that fails or times out is closed and never lent again, and pooled connections never reconnect on their own: a reconnect would silently lose the `WATCH`.
- The client and the pool are closed when the app shuts down. Every key carries a prefix from a new env `RATE_LIMIT_PREFIX` (default `inventra-rl`; `.env.test` uses its own, as `BULLMQ_PREFIX` does), so the e2e never shares counts with the dev server.
- **Fails fast:** no offline queue and a short command timeout (a fraction of a second; the exact value is the builder's), so an unreachable or slow Redis turns into an error at once instead of a request that hangs. What each half does with that error is in §3 and §4.
- BullMQ's Redis and connection are unchanged.
- The human starts the new container (`docker compose up -d`) before running the app or the e2e.

### 3. Request limits: `@nestjs/throttler` (a guard subclass)

- Two named throttlers:
  - `default`: limit 100, ttl 60 s (block = ttl, the library's default).
  - `sending`: limit 3, ttl 60 s. It **skips every route that isn't marked** as sending (by a route decorator on `POST /auth/email/start` and `POST /auth/find-email`). Without that skip, a named throttler applies to every route.
- **Tracker** (`getTracker`):
  - `default`: if the `Authorization: Bearer` header holds an access token whose signature `TokenService.verifyAccess` accepts, `account:<accountId>`; otherwise `address:<normalized IP>`. Signature only, no database. A deleted account's still-valid token is counted by its account, and `JwtAuthGuard` refuses it right after.
  - `sending`: always `address:<normalized IP>`.
- **Key** (`generateKey`): the library's default key includes the controller and method, which would make the 100 per route (I read its 6.8.0 source). Ours is the throttler name + the tracker only, so the 100 covers all routes together and the 3 covers both sending routes together. Emails never appear in these keys.
- **429 body** (`throwThrottlingException`): `{ statusCode: 429, message: 'Too many requests', retryAfterSeconds }` with `retryAfterSeconds` = the block's remaining seconds, rounded up, and the standard `Retry-After` header set to the same number. (The library names the header `Retry-After-sending` for a named throttler, so the override sets the standard one itself.)
- **Redis unreachable or slow:** the request is let through, and the error is logged (once per failure, with no request data). The throttler's storage call is where this is caught.
- **Guard order, written down:** all three global guards are registered in `AppModule`, in the order they run: the throttler guard, then `JwtAuthGuard`, then `PermissionsGuard`. They are removed from `auth.module.ts` and `authorization.module.ts`, whose order today depends on module import order.

### 4. Wrong-password counters (our service, Redis)

- **Keys:**
  - `pw:address:<normalized IP>` (10, 60 s)
  - `pw:pair:<sha256(email)>:<normalized IP>` (10, 24 h)
  - `pw:email:<sha256(email)>` (100, 24 h)
  - `pw:proof:<accountId>` (5, 15 min)
  Emails are hashed (my call), so Redis never holds a list of the emails people tried. The IP is normalized with the throttler package's exported `normalizeIp`, so both halves agree on what "an address" is.
- **Windows:** fixed, starting at a counter's first counted attempt (`PEXPIRE` when it becomes 1). When full, the caller waits until it expires; `retryAfterSeconds` = the longest remaining time among the full counters, rounded up.
- **Transactions** (`RedisTransactionService`, optimistic locking), on a pooled connection:
  1. `WATCH` the counters.
  2. Read them and decide, in TypeScript, queueing the writes.
  3. `EXEC`. Redis saves all the writes, or none if a watched counter changed, expired or was deleted since step 1. In that case, start over from step 1.
  - A decision that writes nothing still runs `EXEC`, which confirms that what it read was still true.
  - Before trying again it waits a random time, up to 2, 4, 8 … ms, 200 at most (my call). Found while building: with the address limit raised to 1,000, 100 right sign-ins at once on one address ran out of tries when they retried at once (up to half got a 503); with the wait, none of 2,000 did, on a busy machine and from up to 4 app instances.
  - It gives up after 20 tries (approved by the user) and is treated like Redis being unavailable. With the agreed limits and the wait, no attempt measured needed more than 6.
- **Reserve** (one transaction): if **any** of the given counters is already at its limit, count nothing and return "blocked" with the wait; otherwise add 1 to **every** counter and return "allowed". A refused attempt adds nothing, so one machine hammering a full pair counter can't push the email counter towards 100.
- **Give back** (one transaction) when the password is right: subtract the reservation from the address and email counters (never below zero, never resurrecting an expired key) and delete the pair counter.
- **Login** (`AuthService.login`): the controller passes the caller's IP (Nest's `@Ip()`). Reserve the three counters **first**, before the lookup. A blocked reservation throws `RateLimitedError('Too many sign-in attempts', seconds)`. Then the lookup and argon2 as today. Give back right after argon2 says the password is right, before the deleted-account and session checks. Unknown email or no password: no give-back, the same 401 as today.
- **The proof** (`OwnerProofService.prove`, password branch): after finding the password login (an account without one keeps its 400, uncounted), reserve `pw:proof:<accountId>`. Blocked throws `RateLimitedError('Too many password attempts', seconds)`. Give back when argon2 says right. The social branch is untouched.
- **A completed password reset** (`AccountRecoveryService`, `POST /auth/reset-password`): after the reset commits, delete `pw:email:<sha256(email)>` and `pw:pair:<sha256(email)>:<the reset's normalized IP>`; the controller passes the IP. Attackers' pair counters from other addresses stay. If Redis is down at that moment the reset still succeeds and the error is logged (my call: the reset is the important part, and the counters expire on their own).
- **Redis unreachable or slow, or 20 tries used up,** during a reserve or a give-back: refuse with `UnavailableError` (503), `'Sign-in is temporarily unavailable'` at login, `'Password check is temporarily unavailable'` at the proof (my call on the texts). Password sign-in and the password proof pause; social sign-in, refresh and everything signed in keep working.

### 5. Settings

The numbers come from env with the agreed values as defaults (zod, `src/config/env.schema.ts`), so production needs no new lines. My call, for a production reason: the limits can be tuned without a code change. The e2e sets generous values for the 19 existing suites, which all send from one address; the throttling suite sets its own.

| Env | Default |
|---|---|
| `TRUST_PROXY` | 0 in development and test; **required** in production |
| `RATE_LIMIT_REDIS_HOST` | `localhost` |
| `RATE_LIMIT_REDIS_PORT` | the new container's port (the builder's choice, not 6379) |
| `RATE_LIMIT_REDIS_PASSWORD` | required, like `REDIS_PASSWORD` |
| `RATE_LIMIT_PREFIX` | `inventra-rl` |
| `RATE_LIMIT_REQUESTS_PER_MINUTE` | 100 |
| `RATE_LIMIT_SENDS_PER_MINUTE` | 3 |
| `SIGN_IN_FAILURES_PER_ADDRESS` (1 min) | 10 |
| `SIGN_IN_FAILURES_PER_EMAIL_AND_ADDRESS` (24 h) | 10 |
| `SIGN_IN_FAILURES_PER_EMAIL` (24 h) | 100 |
| `PROOF_FAILURES_PER_ACCOUNT` (15 min) | 5 |

The windows are fixed in code.

### 6. Tests (Claude owns them)

- **Unit:** the guard's tracker (valid token → account, bad or missing → address, sending → address always), its key (no route in it), the sending skip, the 429 body; the transaction service (retry, giving up, never reusing a failed connection); the counters service's decisions given the counts it reads; login and the proof calling reserve before the lookup and give-back only on a right password.
- **e2e (real Redis, the only proof of the locking):** a new throttling suite with `TRUST_PROXY=1`, sending `X-Forwarded-For` to play different addresses:
  - the 101st request in a minute from one address → 429, `retryAfterSeconds`, `Retry-After`; another address unaffected;
  - two accounts on one address each get their own 100;
  - the 4th send in a minute → 429, across both sending routes;
  - Way 2: wrong passwords on many emails from one address → the address blocked even with a right password; another address signs in;
  - Way 1: wrong on one email from one address → that pair blocked; the same email from another address with the right password → 200;
  - many addresses on one email → the email counter blocks everyone;
  - an unknown email behaves exactly like a known one;
  - a right password gives back (the pair resets);
  - a completed password reset lets the owner sign in after the email counter filled;
  - the proof: the 6th wrong password → 429; a social proof unaffected;
  - guard order: a throttled caller gets 429, not 401 or 403.
- **Redis down** (unit, with the client failing): the request limit lets the request through and logs; login and the proof answer 503; a reset still succeeds.

## Left to the builder

- Names of the guard, the service, the decorator, and the ioredis client and pool providers; which module owns them.
- How the throttling e2e suite clears its own keys between runs (the e2e's `pretest` resets Postgres, not Redis).
- `X-RateLimit-*` headers: the library's defaults may stay.
- Docs: `CLAUDE.md`, `STATUS.md`, `.env.example`.
- The Redis storage library for the request limits (`@nest-lab/throttler-storage-redis`) runs a small Lua script of its own. It stays: it's the library's internals, and none of our rules live in it (my call).
