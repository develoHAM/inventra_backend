# Request Throttling Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Restarted 2026-12-22.** The first Task 1 (`2122785`, Lua scripts) was reverted (`9e2cc93`): the user chose optimistic locking (`WATCH`, `MULTI`, `EXEC`). Task 1 below is the new version. Tasks 2 and 3 are unchanged: `PasswordAttemptsService` keeps the same methods.

**Goal:** wrong passwords and request floods are counted and refused (429), on a Redis of their own, without one device on a shared address blocking another for more than a minute.

**Architecture:**
- Task 1 adds the rate-limit Redis (a new docker-compose service), the settings, and a small pool of connections, `RedisTransactionService` (optimistic locking) and `PasswordAttemptsService` (the counters), with no callers yet.
- Task 2 makes `POST /auth/login`, the "prove it's you" password and `POST /auth/reset-password` use it.
- Task 3 adds the request limits: `@nestjs/throttler` with Redis storage behind a guard subclass, `TRUST_PROXY`, the three global guards registered in order in `AppModule`, and the docs.

**Tech Stack:** NestJS 11.1 · `@nestjs/throttler` 6.8.0 · `@nest-lab/throttler-storage-redis` 1.2.0 · ioredis 6.0.0 (already installed; `default === Redis`) · tarn 3.1 (connection pool) · Redis 8 · Jest 30 + supertest.

**Spec:** `docs/superpowers/specs/2026-12-16-request-throttling-design.md`

**Working mode:** native. Per task: Claude teaches the concepts listed in the task's Step 0 and waits; the user says to apply; Claude writes the tests first, watches them fail, then writes the code; Claude explains the **production** diff file by file before committing (files that only swap one thing for another get a single line); a human starts the new Redis container (Task 1) and runs the e2e (`npm run test:e2e 2>&1 | tee e2e.log`, then says "done"); Claude reads `e2e.log`, records only measured counts, commits by path and pushes. Every commit message ends with `Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>`, as `CLAUDE.md` says. **Claude owns the tests.** No migration in this piece.

## Global Constraints

- **Wrong passwords at `POST /auth/login`**, every attempt checked against three counters:
  - address: 10 wrong in 1 minute
  - email + address: 10 wrong in 24 hours
  - email: 100 wrong in 24 hours
- **The proof:** 5 wrong in 15 minutes, per account.
- **Requests:**
  - every route: 100 a minute, counted by the account when the request carries a valid access token, otherwise by the address;
  - `POST /auth/email/start` and `POST /auth/find-email` together: 3 a minute per address, always the address.
- **Counting rules:**
  - Only wrong passwords count. An email with no password login counts like a wrong password.
  - Every read-then-write on the counters is one optimistic transaction (`WATCH`, read, decide, `MULTI`/`EXEC`), on a connection no one else is using, retried from the read when `EXEC` answers `null`. No Lua in our code.
  - It runs before the database lookup and argon2.
  - A refused attempt counts nothing.
  - A right password gives back its count (subtract from address and email, delete email + address).
  - A completed password reset deletes the email counter and the email + address counter of the reset's own address.
- **Windows** are fixed and start at a counter's first counted attempt. `retryAfterSeconds` is the longest remaining time among the full counters, rounded up.
- **Keys** (the prefix from settings, then a colon):
  - `<prefix>:pw:address:<address>`
  - `<prefix>:pw:pair:<sha256hex(email)>:<address>`
  - `<prefix>:pw:email:<sha256hex(email)>`
  - `<prefix>:pw:proof:<accountId>`
  - the throttler's: `<prefix>:rl:<tracker>`, plus the storage's own `{…:<throttler name>}:hits` / `:blocked` wrapping
- **The address** is `normalizeIp(req.ip)` from `@nestjs/throttler`: IPv4 as is, IPv4-mapped IPv6 as IPv4, other IPv6 as its `/64`. A missing or empty IP becomes `'unknown'`.
- **Responses (exact text):**
  - 429 `{ statusCode: 429, message: 'Too many sign-in attempts', retryAfterSeconds }`
  - 429 `{ statusCode: 429, message: 'Too many password attempts', retryAfterSeconds }`
  - 429 `{ statusCode: 429, message: 'Too many requests', retryAfterSeconds }`, plus a `Retry-After` header with the same number
  - 503 `'Sign-in is temporarily unavailable'` (login)
  - 503 `'Password check is temporarily unavailable'` (the proof)
- **Redis unreachable or slow:**
  - the request limit lets the request through and logs;
  - the password counters answer 503;
  - a reset still succeeds and logs.
  - Every connection has no offline queue, and a connect and a command timeout of 300 ms. None is awaited at startup.
  - A transaction that loses 20 times counts as "unavailable".
- **Rate-limit Redis:** its own docker-compose service, `maxmemory 256mb`, `maxmemory-policy volatile-ttl`, no persistence. BullMQ's Redis is never touched.
- **Env defaults:**

  | Env | Default |
  |---|---|
  | `RATE_LIMIT_REDIS_HOST` | `localhost` |
  | `RATE_LIMIT_REDIS_PORT` | 6380 |
  | `RATE_LIMIT_REDIS_PASSWORD` | required |
  | `RATE_LIMIT_PREFIX` | `inventra-rl` |
  | `RATE_LIMIT_REQUESTS_PER_MINUTE` | 100 |
  | `RATE_LIMIT_SENDS_PER_MINUTE` | 3 |
  | `SIGN_IN_FAILURES_PER_ADDRESS` | 10 |
  | `SIGN_IN_FAILURES_PER_EMAIL_AND_ADDRESS` | 10 |
  | `SIGN_IN_FAILURES_PER_EMAIL` | 100 |
  | `PROOF_FAILURES_PER_ACCOUNT` | 5 |
  | `TRUST_PROXY` | 0 outside production, **required** in production; digits → a number, anything else → the trimmed string |

- **Conventions** (`CLAUDE.md`):
  - verbose object literals and braces on every body;
  - services throw domain errors (`RateLimitedError`, `UnavailableError`);
  - HTTP exceptions only in `*.guard.ts` and other edge files;
  - lint only the changed files (`npx eslint --no-fix <files>`), 0 problems on added lines;
  - never `prisma format`.
- **Secrets:**
  - the rate-limit Redis password is generated straight into `.env` and `.env.test` and is never printed;
  - `.env` and `.env.test` are never committed (they aren't tracked);
  - never stage `.vscode/settings.json`.

## Review Focus

1. **Wrong guesses arriving together at the limit.** Twenty parallel wrong attempts against a limit of 3 let exactly 3 through. The test is in Task 1's e2e. (On a shared connection, `WATCH` lets all 20 through: measured.)
2. **A give-back racing a counter's expiry.** It never leaves a key without an expiry and never leaves a negative count, which would lock someone out forever. The test is in Task 1's e2e.
3. **A pooled connection reused after a failure, or after a reconnect.** It could carry someone else's `WATCH`, or have silently lost its own. A failed connection is closed and never lent again, and pooled connections don't reconnect. The tests are Task 1 unit tests.
4. **The Redis storage not recognising our ioredis client.** It checks with `instanceof Redis`. If that check failed, the storage would silently open its own connection to `localhost:6379`, which is BullMQ's Redis. It must call our client. The test is a Task 3 unit test with a real `new Redis({ lazyConnect: true })`.
5. **An `Authorization` header that isn't a valid access token.** A refresh token, an expired token, `Basic …` or a bare `Bearer` is counted by address and never causes a 500. The test is a Task 3 unit test.
6. **One caller written several ways.** `Jane@Acme.com` and `jane@acme.com`, `::ffff:203.0.113.9` and `203.0.113.9`, and two IPv6 addresses in one `/64` each count as one caller. The tests are the Task 1 unit tests (`callerAddress`) and Task 2's e2e (the email case).

---

### Task 1: The rate-limit Redis and the wrong-password counters

**Files:**
- Create:
  - `src/rate-limit/rate-limit.constants.ts`
  - `src/rate-limit/rate-limit-settings.ts`
  - `src/rate-limit/caller-address.ts`
  - `src/rate-limit/redis-transaction.service.ts`
  - `src/rate-limit/password-attempts.service.ts`
  - `src/rate-limit/rate-limit.module.ts`
- Modify:
  - `src/config/env.schema.ts` (the env rows above, except `TRUST_PROXY`)
  - `src/app.module.ts` (import `RateLimitModule`)
  - `docker-compose.yml`
  - `.env.example`
  - `package.json` and `package-lock.json` (`npm install @nestjs/throttler@^6.8.0 tarn@^3.1.2`)
- Local only (not tracked): `.env`, `.env.test` (their rows are already there from the first version)
- **Back unchanged from `2122785`** (`git checkout 2122785 -- <path>`), already explained to the user: `caller-address.ts`, `rate-limit-settings.ts`, `env.schema.ts`, `app.module.ts`, `.env.example`, the `redis-rate-limit` service in `docker-compose.yml` (by hand: the BullMQ healthcheck fix stays), and their specs.
- Test:
  - `src/rate-limit/caller-address.spec.ts`
  - `src/rate-limit/rate-limit-settings.spec.ts`
  - `src/rate-limit/redis-transaction.service.spec.ts`
  - `src/rate-limit/password-attempts.service.spec.ts`
  - `src/rate-limit/rate-limit.module.spec.ts`
  - `src/config/env.schema.spec.ts`
  - `test/rate-limit.e2e-spec.ts` (new)

**Interfaces:**
- Produces:
  - `rate-limit.constants.ts`:
    - the tokens `RATE_LIMIT_REDIS = 'RATE_LIMIT_REDIS'` (the shared client), `RATE_LIMIT_REDIS_POOL = 'RATE_LIMIT_REDIS_POOL'` and `RATE_LIMIT_SETTINGS = 'RATE_LIMIT_SETTINGS'`
    - `REQUEST_WINDOW_MS = 60_000`
    - `SIGN_IN_ADDRESS_WINDOW_MS = 60_000`
    - `SIGN_IN_EMAIL_AND_ADDRESS_WINDOW_MS = 86_400_000`
    - `SIGN_IN_EMAIL_WINDOW_MS = 86_400_000`
    - `PROOF_WINDOW_MS = 900_000`
    - `REDIS_COMMAND_TIMEOUT_MS = 300` and `REDIS_CONNECT_TIMEOUT_MS = 300`
    - `REDIS_POOL_SIZE = 10` and `REDIS_POOL_WAIT_MS = 1_000`
    - `REDIS_TRANSACTION_MAX_TRIES = 20` and `REDIS_TRANSACTION_MAX_WAIT_MS = 200`
  - `rate-limit-settings.ts`:
    - `interface RateLimitSettings { keyPrefix: string; requestsPerMinute: number; sendsPerMinute: number; signInFailuresPerAddress: number; signInFailuresPerEmailAndAddress: number; signInFailuresPerEmail: number; proofFailuresPerAccount: number }`
    - `buildRateLimitSettings(config: ConfigService<Env, true>): RateLimitSettings`
  - `caller-address.ts`: `callerAddress(ip: string | undefined): string`
  - `RedisTransactionService`, constructed with `(@Inject(RATE_LIMIT_REDIS_POOL) pool: Pool<PooledConnection>)`, where `PooledConnection = { redis: Redis; failed: boolean }`:
    - `run<Result>(watchedKeys: string[], work: (redis: Redis, transaction: ChainableCommander) => Promise<Result>): Promise<Result>`
  - `PasswordAttemptsService`, constructed with `(transactions: RedisTransactionService, @Inject(RATE_LIMIT_REDIS) redis: Redis, @Inject(RATE_LIMIT_SETTINGS) settings: RateLimitSettings)`:
    - `reserveSignIn(email: string, ip: string): Promise<void>`
    - `giveBackSignIn(email: string, ip: string): Promise<void>`
    - `reserveProof(accountId: string): Promise<void>`
    - `giveBackProof(accountId: string): Promise<void>`
    - `clearAfterReset(email: string, ip: string): Promise<void>`
  - `rate-limit.module.ts`:
    - `buildRateLimitRedis(config: ConfigService<Env, true>): Redis`
    - `buildRateLimitRedisPool(config: ConfigService<Env, true>): Pool<PooledConnection>`
    - `RateLimitModule`, which provides all of the above, exports `RATE_LIMIT_REDIS`, `RATE_LIMIT_SETTINGS` and `PasswordAttemptsService`, and in `onApplicationShutdown` destroys the pool and disconnects the client (`disconnect`, not `quit`, which rejects while Redis is down)

- [ ] **Step 0: Teach, then wait for "apply".** Cover:
  - optimistic against pessimistic locking, next to this repo's conditional writes (`updateMany` and its count);
  - `WATCH`, `MULTI`, `EXEC`, and what `EXEC` answering `null` means;
  - why `WATCH` needs a connection of its own (the measured 20 of 20), and what a pool does;
  - the retry loop, why it ends, and why the work inside it must have no side effects;
  - what a rule looks like now, and how a new one would be added.

- [ ] **Step 1: Write the failing unit tests**
  - **`caller-address.spec.ts`:**
    - `'203.0.113.9'` → `'203.0.113.9'`
    - `'::ffff:203.0.113.9'` → `'203.0.113.9'`
    - `'2001:db8:1:2:aaaa::1'` and `'2001:db8:1:2:bbbb::2'` → both `'2001:db8:1:2::/64'`
    - `undefined` → `'unknown'`, and `''` → `'unknown'`
  - **`rate-limit-settings.spec.ts`:** `buildRateLimitSettings` maps each env value into its field, using a `ConfigService` stub that returns the values from the table.
  - **`env.schema.spec.ts`:**
    - add `RATE_LIMIT_REDIS_PASSWORD: 'rl-password'` to `baseEnv`;
    - the defaults are the table's: host `'localhost'`, port `6380`, prefix `'inventra-rl'`, 100 / 3 / 10 / 10 / 100 / 5;
    - a missing `RATE_LIMIT_REDIS_PASSWORD` fails with an issue on that path;
    - `'0'` or a negative limit fails.
  - **`redis-transaction.service.spec.ts`** (a stub pool lending stub connections):
    - It calls `watch(...keys)`, then `work(redis, transaction)`, then `exec()`, on one borrowed connection, and resolves with what `work` returned.
    - `exec` answering `null` twice, then `[]` → `work` ran 3 times; the last run's result is returned.
    - `exec` always `null` → rejects after exactly 20 tries.
    - `work` queueing nothing → `exec` still runs.
    - `exec` answering `[[new Error('WRONGTYPE')]]` → rejects with that error.
    - `watch`, `work` or `exec` rejecting → the connection is marked `failed`, then released, and the error comes through. (Not `disconnect`: ioredis still says `ready` right after it, so the pool would lend the dying connection to the next sign-in. The pool refuses marked ones and closes them.)
    - Between tries: a random wait of up to 2, 4, 8 … ms, 200 at most, after the connection went back.
    - Every borrowed connection is released exactly once, on every path.
  - **`password-attempts.service.spec.ts`:** a stub `run` that calls `work` with a fake `redis` (`get`, `pttl` from a table of counts) and a fake `transaction` that records its writes; limits 10 / 10 / 100 / 5, `keyPrefix: 'rl'`, `emailHash = sha256hex('jane@acme.com')`.
    - `reserveSignIn('jane@acme.com', '203.0.113.9')` watches `rl:pw:address:203.0.113.9`, `rl:pw:pair:${emailHash}:203.0.113.9` and `rl:pw:email:${emailHash}`.
    - Address 3, pair missing, email 37 → writes exactly `incr` on all three, plus `pexpire(pair, 86400000)`.
    - Address 10 with 35_001 ms left → no writes, and rejects `{ name: 'RateLimitedError', message: 'Too many sign-in attempts', retryAfterSeconds: 36 }`.
    - Two full counters → the longer wait.
    - A full counter with no expiry (`pttl` −1) → its only write is `pexpire` with its own window, and that window is the wait.
    - `giveBackSignIn`: address 4 and email 1 → `decr(address)`, `del(email)`, `del(pair)`; a missing address or email → no write for it.
    - `reserveProof('account-1')` / `giveBackProof('account-1')`: the same rules on `rl:pw:proof:account-1`, 5 and 900000, message `'Too many password attempts'`.
    - `run` rejecting → `UnavailableError`, `'Sign-in is temporarily unavailable'` or `'Password check is temporarily unavailable'`, for a reserve and for a give-back, and one logged error with no email, address or account in it.
    - `clearAfterReset` → one `redis.del(<email key>, <pair key>)` on the shared client. When it rejects, it **resolves** and logs once.
    - Every key starts with `'rl:'`, and none contains `'jane@acme.com'`.
  - **`rate-limit.module.spec.ts`:** the client's options and its one `'error'` listener; the pool's connections use the same options plus `lazyConnect` and a `retryStrategy` that returns `null`; the pool refuses a connection whose `status` isn't `'ready'`; shutdown destroys the pool and disconnects the client.

- [ ] **Step 2: Run them to make sure they fail**

Run: `npx jest src/rate-limit src/config`
Expected: FAIL, because `Cannot find module './caller-address'` and the others don't exist yet, and the env defaults are missing.

- [ ] **Step 3: Implement**
  - **The constants and settings**, as above.
  - **`callerAddress`:** `normalizeIp` from `@nestjs/throttler`, after the `npm install` above.
  - **`RedisTransactionService.run`**, the algorithm:

```ts
for (let tries = 1; tries <= REDIS_TRANSACTION_MAX_TRIES; tries++) {
  // after a lost try: a random wait, longer each time
  const connection = await this.pool.acquire().promise;
  try {
    await connection.redis.watch(...watchedKeys);
    const transaction = connection.redis.multi();
    const result = await work(connection.redis, transaction); // reads now, queues writes
    const replies = await transaction.exec();
    if (replies !== null) {
      // throw the first command error, if any
      return result;
    }
    // null: a watched key changed. Nothing was written; read again.
  } catch (error) {
    connection.failed = true; // unknown state: never lend it again
    throw error;
  } finally {
    this.pool.release(connection);
  }
}
throw new Error(…);
```

  - The class comment says `work` can run several times, so it only reads, queues and returns; the caller throws after `run` returns.
  - **`PasswordAttemptsService`:** the rules in TypeScript, as in the tests. Only a failure of `run` becomes the `UnavailableError`; our own `RateLimitedError` is thrown after it.
  - **`buildRateLimitRedisPool`:** `new Pool<PooledConnection>({ create, validate, destroy, min: 0, max: REDIS_POOL_SIZE, propagateCreateError: true, acquireTimeoutMillis: REDIS_POOL_WAIT_MS, … })`. `create` opens a client with `lazyConnect: true` and awaits `connect()`.
  - **`buildRateLimitRedis`:** `new Redis({ host, port, password, enableOfflineQueue: false, commandTimeout: REDIS_COMMAND_TIMEOUT_MS, connectTimeout: REDIS_CONNECT_TIMEOUT_MS })`, with an `'error'` listener that logs through a Nest `Logger` (so ioredis never prints "Unhandled error event").
  - **`AppModule`** imports `RateLimitModule`.
  - **`docker-compose.yml`** gets a new `redis-rate-limit` service:
    - `redis:8-alpine`, `container_name: inventra_redis_rate_limit`
    - command `['redis-server', '--requirepass', '${RATE_LIMIT_REDIS_PASSWORD}', '--maxmemory', '256mb', '--maxmemory-policy', 'volatile-ttl', '--save', '', '--appendonly', 'no']`
    - `ports: ['${RATE_LIMIT_REDIS_PORT}:6379']`
    - the same healthcheck as `redis` (`REDISCLI_AUTH`), and no volume
  - **`.env.example`:** the new rows, with a comment on why it's a separate Redis.

- [ ] **Step 4: Run the unit tests to make sure they pass**

Run: `npx jest src/rate-limit src/config`, then `npm test`
Expected: PASS. Then `npx tsc --noEmit` is clean, and `npx eslint --no-fix` on the changed files shows 0 problems on added lines.

- [ ] **Step 5: Write the e2e, the service against a real Redis** (`test/rate-limit.e2e-spec.ts`)
  - **Setup:**
    - Boot `AppModule` with `.overrideProvider(RATE_LIMIT_SETTINGS).useValue(TEST_SETTINGS)`, where `TEST_SETTINGS = { keyPrefix: `inventra-test-rl-${randomUUID()}`, requestsPerMinute: 50, sendsPerMinute: 3, signInFailuresPerAddress: 4, signInFailuresPerEmailAndAddress: 3, signInFailuresPerEmail: 6, proofFailuresPerAccount: 2 }`. The fresh prefix means no run sees another's counts.
    - `app.get(PasswordAttemptsService)` and `app.get(RATE_LIMIT_REDIS)` to read keys.
  - **Cases:**
    - 20 parallel `reserveSignIn('race@e2e.test', '203.0.113.20')` calls → exactly 3 fulfilled and 17 `RateLimitedError`. The pair key reads `'3'`, with `0 < PTTL ≤ 86_400_000`.
    - After the pair is full, 5 more reserves are refused, and the email key still reads `'3'` (a refused attempt counts nothing).
    - 100 parallel `reserveSignIn` on **one email from 100 addresses** against the email limit of 6 → exactly 6 fulfilled and 94 `RateLimitedError` (none `UnavailableError`): the retries are enough.
    - `reserveProof`, then `DEL` its key, then `giveBackProof` → `EXISTS` is 0, so a give-back never creates a key.
    - A counter that expires **between the read and `EXEC`** (through `RedisTransactionService.run`, waiting inside `work`) → `work` runs again and no key is left without an expiry.
    - `reserveSignIn` with a fresh email from two addresses, then `clearAfterReset` from the first → the email key and the first address's pair key are gone; the second address's pair key is still there.
    - The address key's `PTTL` is ≤ 60_000 and the proof key's is ≤ 900_000.
  - **Local env:** the rows are already in `.env` and `.env.test`. Check that they're there; never print them.

- [ ] **Step 6: Explain the production diff file by file, then hand over.** Files that come back unchanged get one line. The human runs `docker compose up -d redis-rate-limit` (already running, so it only confirms), then `npm run test:e2e 2>&1 | tee e2e.log`, then says "done".
Expected: every suite green, including the new one. Record only the measured `Tests:` line.

- [ ] **Step 7: Commit and push**

```bash
git add src/rate-limit src/config/env.schema.ts src/config/env.schema.spec.ts src/app.module.ts docker-compose.yml .env.example package.json package-lock.json test/rate-limit.e2e-spec.ts
git commit -m "feat(rate-limit): a Redis of its own and wrong-password counters with optimistic locking"
git push origin main
```

---

### Task 2: Login, the proof and the reset use the counters

**Files:**
- Modify:
  - `src/auth/auth.controller.ts`, `src/auth/auth.service.ts`
  - `src/auth/account-recovery.controller.ts`, `src/auth/account-recovery.service.ts`
  - `src/social-auth/owner-proof/owner-proof.service.ts`
  - `src/auth/auth.module.ts` and `src/social-auth/social-auth.module.ts` (import `RateLimitModule`)
- Test:
  - `src/auth/auth.service.spec.ts`, `src/auth/auth.controller.spec.ts`
  - `src/auth/account-recovery.service.spec.ts`, `src/auth/account-recovery.controller.spec.ts`
  - `src/social-auth/owner-proof/owner-proof.service.spec.ts`
  - `test/rate-limit.e2e-spec.ts`

**Interfaces:**
- Consumes: `PasswordAttemptsService` (Task 1).
- Produces:
  - `AuthService.login(dto: LoginDto, ip: string): Promise<SessionResponse>`, with `PasswordAttemptsService` as the constructor's last parameter;
  - `AccountRecoveryService.resetPassword(input: { email: string; token: string; newPassword: string; ip: string }): Promise<void>`, with `PasswordAttemptsService` last;
  - `OwnerProofService`, with `PasswordAttemptsService` last.
  - The controllers read the IP with Nest's `@Ip()`.

- [ ] **Step 0: Teach, then wait for "apply".** Cover:
  - Nest's `@Ip()`, and where `req.ip` comes from;
  - reserving before the lookup, so a blocked caller costs nothing and unknown emails count the same;
  - giving back right after argon2 says right;
  - why the reset clears only its own address's pair counter;
  - why login answers 503 when Redis is down while the reset doesn't.

- [ ] **Step 1: Write the failing unit tests**
  - **`AuthService.login`:**
    - `passwordAttempts.reserveSignIn` is called with `('jane@acme.com', '203.0.113.9')` **before** `prisma.accountLoginMethod.findFirst`, compared by `invocationCallOrder`.
    - A rejection from `reserveSignIn` propagates as is, and neither `findFirst` nor `passwordService.verify` is called.
    - A right password → `giveBackSignIn('jane@acme.com', '203.0.113.9')` is called before `accounts.findProfileToOpen`, and also when the account turns out to be deleted (still a 401 `'Account cannot sign in'`).
    - A wrong password, or an unknown email → `giveBackSignIn` is not called, and the 401 is `'Invalid credentials'` as today.
  - **`AuthController.login`:** it passes the `@Ip()` value through.
  - **`OwnerProofService.prove`, password branch:**
    - `reserveProof('account-1')` is called after `findUnique` and before `passwords.verify`.
    - An account with no password → 400 as today, and `reserveProof` is not called.
    - Right → `giveBackProof('account-1')`. Wrong → not called, and the 400 `'Password is incorrect'` as today.
    - The social branch never touches `passwordAttempts`.
  - **`AccountRecoveryService.resetPassword`:**
    - After a committed reset → `clearAfterReset('owner@example.com', '203.0.113.9')`, called after `eventEmitter.emit`.
    - When the transaction rejects (a bad proof) or no login matched → not called.
  - **`AccountRecoveryController.resetPassword`:** it passes `ip` into the input.

- [ ] **Step 2: Run them to make sure they fail**

Run: `npx jest src/auth src/social-auth/owner-proof`
Expected: FAIL, on the missing calls and the constructor arity.

- [ ] **Step 3: Implement**
  - Wire the service in, as the Interfaces say.
  - `AuthModule` and `SocialAuthModule` import `RateLimitModule`.

- [ ] **Step 4: Run the unit tests to make sure they pass**

Run: `npx jest src/auth src/social-auth`, then `npm test`
Expected: PASS. `npx tsc --noEmit` is clean, and lint on the changed files is clean.

- [ ] **Step 5: Add the HTTP cases to `test/rate-limit.e2e-spec.ts`.** Create the app with `createNestApplication<NestExpressApplication>()` and `app.set('trust proxy', 1)`.
  - Each case sends its own `X-Forwarded-For` address from `203.0.113.0/24`, and each case signs up its **own** account, so no two cases share a counter. The one exception is the reset case, which continues the email-counter case.
  - The helpers' own traffic (`signUp`, email codes) has no `X-Forwarded-For`, so it counts against `127.0.0.1`. Keep it under `requestsPerMinute` or raise that number in `TEST_SETTINGS`: a 429 during setup means the setup went over.
  - **Way 2:** 4 wrong passwords on 4 different emails from `.31` → the 5th, with a **right** password for a real account, gets 429 `'Too many sign-in attempts'` with `retryAfterSeconds` between 1 and 60. The same right password from `.32` → 200.
  - **Way 1:** 3 wrong on the owner's email from `.33` → the 4th, right password, gets 429. The right password from `.34` → 200.
  - **Email counter:** 3 wrong from `.35` and 3 wrong from `.36` → the right password from `.37` gets 429.
  - **Reset** (the email-counter case's account, whose email counter is still full): a password reset (email code helper, purpose `RESET_PASSWORD`) from `.38` → the new password from `.38` → 200. Without the clear, this would be 429.
  - **Unknown email:** wrong passwords on an email with no account give the same 401 body three times, then the same 429 body as a real email.
  - **Case:** `Owner@…` and `owner@…` fill one counter.
  - **The proof:** 2 wrong passwords on a route that asks for the proof (the builder picks the one needing the least setup) → the 3rd gets 429 `'Too many password attempts'`.

- [ ] **Step 6: Explain the production diff file by file, then hand over.** The human runs the e2e and says "done".
Expected: all green. Record only the measured `Tests:` line.

- [ ] **Step 7: Commit and push**

```bash
git add src/auth src/social-auth test/rate-limit.e2e-spec.ts
git commit -m "feat(auth): count wrong passwords at login and the proof; a reset clears them"
git push origin main
```

---

### Task 3: Request limits, TRUST_PROXY, guard order; docs

**Files:**
- Create:
  - `src/rate-limit/rate-limit.guard.ts`
  - `src/rate-limit/fail-open-throttler.storage.ts`
  - `src/rate-limit/sends-messages.decorator.ts`
- Modify:
  - `src/rate-limit/rate-limit.module.ts` (add `buildThrottlerOptions`; provide and export `FailOpenThrottlerStorage`)
  - `src/app.module.ts` (`ThrottlerModule.forRootAsync`, the three `APP_GUARD`s in order)
  - `src/auth/auth.module.ts` and `src/authorization/authorization.module.ts` (drop their `APP_GUARD`s)
  - `src/email-verification/email-verification.controller.ts`, `src/auth/account-recovery.controller.ts` (`@SendsMessages()`)
  - `src/config/env.schema.ts` (`TRUST_PROXY`)
  - `src/main.ts`
  - `.env.example`
  - `package.json` and `package-lock.json` (`npm install @nest-lab/throttler-storage-redis@^1.2.0`)
  - `CLAUDE.md`, `docs/superpowers/STATUS.md`
- Test:
  - `src/rate-limit/rate-limit.guard.spec.ts`
  - `src/rate-limit/fail-open-throttler.storage.spec.ts`
  - `src/rate-limit/rate-limit.module.spec.ts`
  - `src/config/env.schema.spec.ts`
  - `test/rate-limit.e2e-spec.ts`

**Interfaces:**
- Consumes:
  - `RATE_LIMIT_REDIS`, `RATE_LIMIT_SETTINGS`, `RateLimitSettings`, `REQUEST_WINDOW_MS` and `callerAddress` (Task 1);
  - `TokenService.verifyAccess(token): Promise<{ accountId; profileId; issuedAtMs }>` (signature only, no database).
- Produces:
  - `SENDS_MESSAGES_KEY = 'sendsMessages'` and `SendsMessages()`
  - `FailOpenThrottlerStorage implements ThrottlerStorage`, constructed with `(@Inject(RATE_LIMIT_REDIS) redis: Redis)`
  - `RateLimitGuard extends ThrottlerGuard`, constructed with `(@InjectThrottlerOptions() options, @InjectThrottlerStorage() storage, reflector: Reflector, tokens: TokenService, @Inject(RATE_LIMIT_SETTINGS) settings: RateLimitSettings)`
  - `buildThrottlerOptions(settings: RateLimitSettings, storage: FailOpenThrottlerStorage, reflector: Reflector): ThrottlerModuleOptions`
  - The `TRUST_PROXY` env value: `number | string | undefined`.

- [ ] **Step 0: Teach, then wait for "apply".** Cover:
  - what a global guard is, and why `APP_GUARD`s registered in one module run in array order;
  - why the limit runs before `JwtAuthGuard` (which reads the database on every request);
  - `@nestjs/throttler`: named throttlers, `skipIf`, `getTracker`, `generateKey`, the storage interface;
  - the library's default per-route key, and why we drop the route;
  - wrapping the storage to fail open;
  - `trust proxy` and `X-Forwarded-For`;
  - why the guard may throw an `HttpException`.

- [ ] **Step 1: Write the failing unit tests**
  - **`rate-limit.guard.spec.ts`** (build the guard with stubs):
    - `getTracker`:
      - `{ headers: { authorization: 'Bearer good' }, ip: '203.0.113.9' }`, with `verifyAccess` resolving `{ accountId: 'account-1' }` → `'account:account-1'`;
      - `verifyAccess` rejecting, `'Basic x'`, a bare `'Bearer'` or no header → `'address:203.0.113.9'`, and never a throw.
    - `generateKey(context, 'address:203.0.113.9', 'default')` → `'rl-test:rl:address:203.0.113.9'`, with `keyPrefix: 'rl-test'`. It is the same for any controller or handler.
    - `throwThrottlingException(context, { timeToBlockExpire: 42, … })` sets the `Retry-After` header to `42` on the response and rejects with an `HttpException` whose `getStatus()` is 429 and whose `getResponse()` is `toStrictEqual({ statusCode: 429, message: 'Too many requests', retryAfterSeconds: 42 })`.
  - **`fail-open-throttler.storage.spec.ts`:**
    - With `const client = new Redis({ lazyConnect: true })` and `jest.spyOn(client, 'call').mockResolvedValue([3, 59_000, 0, 0])`: `increment('k', 60_000, 100, 60_000, 'default')` → `{ totalHits: 3, timeToExpire: 59, isBlocked: false, timeToBlockExpire: 0 }`, and `client.call` was called. This proves the storage uses **our** client.
    - With `call` rejecting → `{ totalHits: 0, timeToExpire: 0, isBlocked: false, timeToBlockExpire: 0 }` and one logged error.
    - `afterEach`: `client.disconnect()`.
  - **`rate-limit.module.spec.ts`:** `buildThrottlerOptions(settings, storage, new Reflector())` returns:
    - `storage === storage`;
    - throttlers `[{ name: 'default', ttl: 60000, limit: settings.requestsPerMinute }, { name: 'sending', ttl: 60000, limit: settings.sendsPerMinute, … }]`;
    - for `sending`: `skipIf(context)` is `true` for a handler without `@SendsMessages()` and `false` for one with it, and `getTracker({ ip: '::ffff:203.0.113.9' })` is `'address:203.0.113.9'`, even with a valid token in the headers.
  - **`env.schema.spec.ts` (`TRUST_PROXY`):**
    - unset outside production → `undefined` (`main.ts` uses `?? 0`);
    - `'1'` → `1`;
    - `' 10.0.0.0/8, 10.1.2.3 '` → `'10.0.0.0/8, 10.1.2.3'`;
    - `NODE_ENV: 'production'` with real verifiers and no `TRUST_PROXY` → an issue on `TRUST_PROXY`, `'required in production'`.

- [ ] **Step 2: Run them to make sure they fail**

Run: `npx jest src/rate-limit src/config`
Expected: FAIL, because the new modules are missing and `TRUST_PROXY` isn't parsed.

- [ ] **Step 3: Implement**
  - **`RateLimitGuard`:**
    - `getTracker` reads `Authorization: Bearer <token>`, uses `verifyAccess` with any rejection meaning "no account", and otherwise falls back to `callerAddress(req.ip)`.
    - `generateKey` → `` `${settings.keyPrefix}:rl:${tracker}` ``.
    - `throwThrottlingException` as tested. The library's `X-RateLimit-*` headers stay.
  - **`FailOpenThrottlerStorage`:** wraps `new ThrottlerStorageRedisService(redis)`; on a failure, logs with no request data and returns the not-blocked record.
  - **`buildThrottlerOptions`:** as tested. The `sending` throttler's `getTracker` is `` (req) => `address:${callerAddress(req.ip)}` `` and its `skipIf` reads `SENDS_MESSAGES_KEY` with `reflector.getAllAndOverride` on the handler, then the class.
  - **`AppModule`:**
    - import `ThrottlerModule.forRootAsync({ imports: [RateLimitModule], inject: [RATE_LIMIT_SETTINGS, FailOpenThrottlerStorage, Reflector], useFactory: buildThrottlerOptions })`;
    - providers in this order: `{ provide: APP_GUARD, useClass: RateLimitGuard }`, then `JwtAuthGuard`, then `PermissionsGuard`, each with a one-line comment saying why it comes where it does.
  - Remove the `APP_GUARD` lines from `auth.module.ts` and `authorization.module.ts`.
  - `@SendsMessages()` goes on `EmailVerificationController.start` and `AccountRecoveryController.findEmail`.
  - **`main.ts`:** `NestFactory.create<NestExpressApplication>(AppModule)`, then `app.set('trust proxy', config.get('TRUST_PROXY', { infer: true }) ?? 0)`.
  - **`.env.example`:** `TRUST_PROXY`, with:
    - what each value means;
    - the warning that `1` with no proxy lets callers choose their address;
    - that it's required in production;
    - that a CDN passing the caller in its own header (such as `CF-Connecting-IP`) isn't covered.
  - **`.env.test`:** nothing new, because `TRUST_PROXY` is optional outside production.

- [ ] **Step 4: Run the unit tests to make sure they pass**

Run: `npx jest src/rate-limit src/config`, then `npm test`
Expected: PASS. `npx tsc --noEmit` and `npm run build` are clean, and lint on the changed files is clean.

- [ ] **Step 5: Add the request cases to `test/rate-limit.e2e-spec.ts`**, each from its own `X-Forwarded-For`:
  - **Requests:** 50 `GET /` from `.51` → the 51st gets 429 with the body `{ statusCode: 429, message: 'Too many requests', retryAfterSeconds }`, `retryAfterSeconds` between 1 and 60, and a `Retry-After` header equal to it. `GET /` from `.52` → 200.
  - **Accounts:** two signed-in accounts on `.53` each make 50 `GET /auth/me` → all 200.
  - **Sending:** `POST /auth/email/start` twice (two emails) and `POST /auth/find-email` once from `.54` → the 4th send, to either route, gets 429. From `.55` → 200.
  - **Guard order:** from `.56`, 50 requests with an invalid token → each 401; the 51st → **429**, not 401. A signed-in account without `products.create` (or any permission it lacks) over its 50 → **429**, not 403.

- [ ] **Step 6: Docs**
  - **`CLAUDE.md`:**
    - the current-state paragraph gets the throttling sentence: counters, limits, a Redis of its own, `TRUST_PROXY`, the guard order;
    - Conventions get one line: rate-limit keys live only in the rate-limit Redis, and every global guard is registered in `AppModule`, in order;
    - the unit count, measured.
  - **`STATUS.md`:** the piece, its deploy notes (start `redis-rate-limit`, set `TRUST_PROXY` in production), and the counts, measured.

- [ ] **Step 7: Explain the production diff file by file, then hand over.** The human runs the e2e and says "done".
Expected: all green. Record only the measured counts.

- [ ] **Step 8: Commit and push**

```bash
git add src/rate-limit src/app.module.ts src/auth/auth.module.ts src/authorization/authorization.module.ts src/email-verification/email-verification.controller.ts src/auth/account-recovery.controller.ts src/config src/main.ts .env.example package.json package-lock.json test/rate-limit.e2e-spec.ts CLAUDE.md docs/superpowers/STATUS.md
git commit -m "feat(rate-limit): request limits before sign-in checks; TRUST_PROXY; guards in order"
git push origin main
```
