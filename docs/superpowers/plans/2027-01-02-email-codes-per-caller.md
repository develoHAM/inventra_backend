# Email Codes Per Caller Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** one stranger on one address can't keep the owner of an email from getting or using an emailed code.

**Architecture:**
- Task 1 moves the counting rule out of `PasswordAttemptsService` into `CountersService`, and adds `EmailCodeLimitsService` (the three email-code counters) on top of it, with no callers yet.
- Task 2 makes `POST /auth/email/start` count by caller and return a `verificationId`, and makes `POST /auth/email/confirm` take that ID instead of the email and purpose. The e2e, the docs and the app contract follow.

**Tech Stack:** NestJS 11 · Prisma 7 · ioredis 6 · tarn 3.1 · Jest 30 + supertest. Nothing new to install.

**Spec:** `docs/superpowers/specs/2027-01-02-email-codes-per-caller-design.md`

**Working mode:** native, on `main`. Per task: Claude teaches the concepts in Step 0 and waits; the user says to apply; Claude writes the tests first, watches them fail, then writes the code; Claude explains the **production** diff file by file before committing (files that only swap one thing for another get a single line); a human runs the e2e (`npm run test:e2e 2>&1 | tee e2e.log`, then says "done"); Claude reads `e2e.log`, records only measured counts, commits by path and pushes. Every commit message ends with `Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>`, as `CLAUDE.md` says. **Claude owns the tests.** No migration in this piece.

## Global Constraints

- **Limits, all three checked on every `start`:** email + purpose + address: 1 in 60 seconds; email + address: 10 in 24 hours; email: 30 in 24 hours. The last two count all purposes together.
- **Any counter full → count nothing** → 429 `Please wait before requesting another code`, always with `retryAfterSeconds` (the longest wait among the full counters, rounded up).
- **Rate-limit Redis down → no code is sent** → 503 `Email verification is temporarily unavailable`.
- **Order in `start`:** the 409 for an existing login (`SIGNUP`, `ADD_PASSWORD`) → reserve → queue the email → save the row. Anything that fails after the reserve takes the count back on all three counters; if Redis fails too, only log, and the first error is the one reported.
- **`confirm` takes only `{ verificationId, code }`.** Unknown, expired or used ID → 400 `Invalid or expired code`. The 5 tries stay on the row, in Postgres. Its two conditional writes don't change, and neither does `consume`.
- **A `RESET_PASSWORD` request answers the same whether or not the email is a login**, now including a `verificationId`.
- **Keys** (prefix from settings):
  - `<prefix>:code:wait:<sha256hex(email)>:<purpose>:<address>`
  - `<prefix>:code:pair:<sha256hex(email)>:<address>`
  - `<prefix>:code:email:<sha256hex(email)>`
- **Settings:** `EMAIL_CODES_PER_EMAIL_AND_ADDRESS` (default 10) → `emailCodesPerEmailAndAddress`; `EMAIL_CODES_PER_EMAIL` (default 30) → `emailCodesPerEmail`. No row is needed in `.env` or `.env.test`.
- Only `src/rate-limit` talks to that Redis. Rules are TypeScript in `RedisTransactionService.run`, never Lua. Logs never hold an email or an address.
- Verbose object literals, braces on every body, Prisma queries inline. Lint only changed files, with `--no-fix`.

## Review Focus

Inputs the spec doesn't mention, most likely first. Each one has its test in the task named.

1. **Tapping "send code" twice** (two identical requests at once): one email and one 429, never two emails. → Task 1 (the counters) and Task 2 (the route).
2. **The phone moves from Wi-Fi to mobile data** between asking and typing the code: the code still works, because the ID isn't tied to the address. → Task 2.
3. **The same email written differently** (`  Two@RL.test ` and `two@rl.test`) shares one wait and one daily count. → Task 2.
4. **A reset code for an email that isn't a login, then guessing at it:** the same five 400s and then the same "Too many attempts" as for a real login. → Task 2.
5. **The rate-limit Redis goes down after the code arrived:** `confirm` still works, because it never counts anything there. → Task 2.

---

### Task 1: The shared counting rule, and the email-code counters

**Files:**
- Create: `src/rate-limit/counters.service.ts`, `src/rate-limit/email-code-limits.service.ts`
- Modify: `src/rate-limit/password-attempts.service.ts` (the rule at lines 158-278 moves out), `src/rate-limit/rate-limit.constants.ts`, `src/rate-limit/rate-limit-settings.ts`, `src/rate-limit/rate-limit.module.ts`, `src/config/env.schema.ts`, `.env.example`
- Test: `src/rate-limit/email-code-limits.service.spec.ts` (new), `src/rate-limit/password-attempts.service.spec.ts`, `src/rate-limit/rate-limit-settings.spec.ts`, `src/config/env.schema.spec.ts`, `test/rate-limit.e2e-spec.ts`

**Interfaces:**
- Consumes: `RedisTransactionService.run(watchedKeys, work)`, `callerAddress(ip)`, `RATE_LIMIT_REDIS`, `RATE_LIMIT_SETTINGS`.
- Produces:

```ts
// counters.service.ts: the rule, and what a Redis failure means. Not exported from the module.
export interface Counter { key: string; limit: number; windowMs: number }
class CountersService {
  constructor(transactions: RedisTransactionService, redis: Redis /* RATE_LIMIT_REDIS */)
  reserve(counters: Counter[], refusedMessage: string, unavailableMessage: string): Promise<void>
  giveBack(subtractKeys: string[], deleteKeys: string[], unavailableMessage: string): Promise<void>
  cancel(keys: string[]): Promise<void>  // one less on each; only logs if Redis fails
  clear(keys: string[]): Promise<void>   // deletes them; only logs if Redis fails
}

// password-attempts.service.ts: same public methods, new constructor
constructor(counters: CountersService, settings: RateLimitSettings /* RATE_LIMIT_SETTINGS */)

// email-code-limits.service.ts: exported from RateLimitModule
class EmailCodeLimitsService {
  constructor(counters: CountersService, settings: RateLimitSettings)
  reserve(email: string, purpose: EmailVerificationPurpose, ip: string): Promise<void>
  cancel(email: string, purpose: EmailVerificationPurpose, ip: string): Promise<void>
}
```

- [ ] **Step 0: Teach, then wait for "apply".** Cover:
  - What the two services share (the rule) and what they don't (which keys, limits and messages), with the current `PasswordAttemptsService` split into those two halves. The name: extract class (클래스 추출), single responsibility (단일 책임).
  - Refactoring under green tests (리팩터링): the password tests keep every assertion, so they prove the move changed nothing.
  - The three code counters on one trace: an owner and a stranger asking about the same email.

- [ ] **Step 1: Point the password tests at the new shape.** In `password-attempts.service.spec.ts` change only the setup; every assertion stays:

```ts
service = new PasswordAttemptsService(
  new CountersService(
    { run: run } as unknown as RedisTransactionService,
    { del: del } as unknown as Redis,
  ),
  settings, // plus emailCodesPerEmailAndAddress: 10, emailCodesPerEmail: 30
);
```

- [ ] **Step 2: Write the new failing tests.**

`rate-limit-settings.spec.ts`: `EMAIL_CODES_PER_EMAIL_AND_ADDRESS: 12` → `emailCodesPerEmailAndAddress: 12`, `EMAIL_CODES_PER_EMAIL: 30` → `emailCodesPerEmail: 30`. `env.schema.spec.ts`: defaults 10 and 30; `'13'` and `'40'` arrive as 13 and 40.

`email-code-limits.service.spec.ts`, on a real `CountersService` with the same fake Redis as the password tests (`stored`, `writes`, `run`, written out in this file); email `jane@acme.com`, purpose `SIGNUP`, address `203.0.113.9`, and `waitKey`, `pairKey`, `emailKey` as in Global Constraints with prefix `rl`:

```ts
it('the first code starts all three: 60 seconds, 24 hours, 24 hours', async () => {
  await limits.reserve('jane@acme.com', SIGNUP, '203.0.113.9');
  expect(watchedKeys()).toEqual([waitKey, pairKey, emailKey]);
  expect(writes).toEqual([
    ['incr', waitKey], ['pexpire', waitKey, 60_000],
    ['incr', pairKey], ['pexpire', pairKey, 86_400_000],
    ['incr', emailKey], ['pexpire', emailKey, 86_400_000],
  ]);
});

it.each([
  ['the wait', () => waitKey, 1, 20_500, 21],
  ['10 from this address', () => pairKey, 10, 7_200_000, 7_200],
  ['30 for the email', () => emailKey, 30, 3_600_000, 3_600],
])('%s is full → 429 with the time left, and nothing is counted', …)
// name RateLimitedError, message 'Please wait before requesting another code',
// retryAfterSeconds as in the row, writes toEqual([])

it('the 10th code of the day from this address still goes out', …)    // pairKey at 9
it('another purpose has its own wait but shares the daily counts', …) // CONTACT_EMAIL: a different first key, the same other two
it('another address has its own wait and its own 10', …)              // only emailKey is the same
it('cancel takes one off all three: no wait left behind', …)
// wait 1, pair 4, email 9 → [['del', waitKey], ['decr', pairKey], ['decr', emailKey]]
it('Redis down → reserve answers 503 and logs the cause, never who it was', …)
// name UnavailableError, message 'Email verification is temporarily unavailable'
it('Redis down → cancel still resolves, so the first failure is the one reported', …)
it('every key starts with the prefix, and none holds the email itself', …)
```

- [ ] **Step 3: Run them and watch them fail.** `npx jest src/rate-limit src/config` → FAIL: `counters.service` and `email-code-limits.service` can't be found; the settings and env rows are `undefined`.

- [ ] **Step 4: Implement.**
  - `counters.service.ts`: move `Counter`, `reserve`, `countUnlessFull`, `giveBack`, `cancel`, `subtractOne` and `logRedisFailure` from `PasswordAttemptsService` with their comments, bodies unchanged. `clear(keys)` is `clearAfterReset`'s `redis.del` with its catch. Log texts lose the word "password" (`counting an attempt`, `giving an attempt back`, `cancelling an attempt`, `clearing counters`).
  - `password-attempts.service.ts`: keeps the keys, limits, windows and messages; every method calls `this.counters`. It no longer needs a Redis client.
  - `rate-limit.constants.ts`: `EMAIL_CODE_WAIT_WINDOW_MS = 60_000`, `EMAIL_CODE_DAILY_WINDOW_MS = 24 * 60 * 60 * 1000`.
  - `email-code-limits.service.ts`: as in Interfaces; the wait's limit is the literal `1`.
  - `rate-limit.module.ts`: both services in `providers`; only `EmailCodeLimitsService` joins `exports`.
  - `env.schema.ts` and `.env.example`: the two rows, next to the sign-in ones, `z.coerce.number().int().positive()`.

- [ ] **Step 5: Run them and watch them pass.** `npx jest src/rate-limit src/config` → PASS, with no assertion in `password-attempts.service.spec.ts` changed (check with `git diff`). Then `npm test`, `npx tsc --noEmit`, ESLint (`--no-fix`) and Prettier (`--check`) on the changed files → clean.

- [ ] **Step 6: Add the e2e case** to `test/rate-limit.e2e-spec.ts` (Review Focus 1). `TEST_SETTINGS` gains `emailCodesPerEmailAndAddress: 3, emailCodesPerEmail: 5`.

```ts
it('20 requests for one code at once: exactly 1 gets through; cancelled, the next one may', async () => {
  // Promise.allSettled of 20 × limits.reserve(email, 'SIGNUP', '203.0.113.21')
  // → 1 fulfilled, 19 RateLimitedError; all three keys hold '1'
  // → after limits.cancel(…) all three keys are gone, and reserve resolves again
});
```

- [ ] **Step 7: Walk through the production diff** file by file, in this order: `counters.service.ts`, `password-attempts.service.ts`, `email-code-limits.service.ts`, `rate-limit.module.ts`. One line each for the constants, the settings, the env schema and `.env.example`.

- [ ] **Step 8: The user runs the e2e.** Expected: every suite green, including the sign-in and proof cases, which now run through `CountersService`.

- [ ] **Step 9: Commit and push** the files above by path: `feat(rate-limit): one counting rule for passwords and email codes`.

---

### Task 2: Codes belong to the request

**Files:**
- Modify: `src/email-verification/email-verification.service.ts` (`start` 52-127, `confirm` 130-191), `email-verification.controller.ts`, `email-verification.module.ts`, `email-verification.constants.ts`, `dto/confirm-email-verification.dto.ts` (all in `src/email-verification/`), `prisma/schema.prisma` (the comment on line 848 only), `package.json` (`test:e2e`)
- Test: `src/email-verification/email-verification.service.spec.ts`, `email-verification.controller.spec.ts`, `test/helpers/email.ts`, `test/accounts.e2e-spec.ts:792-812`, `test/social-auth.e2e-spec.ts:145-160,370-398`, `test/leaving.e2e-spec.ts:1180-1186`, `test/rate-limit.e2e-spec.ts`
- Docs: `CLAUDE.md`, `docs/superpowers/STATUS.md`, `docs/superpowers/specs/2026-12-16-request-throttling-design.md:99`

**Interfaces:**
- Consumes: `EmailCodeLimitsService.reserve` and `.cancel` from Task 1.
- Produces:

```ts
class EmailVerificationService {
  constructor(prisma, notifications, limits: EmailCodeLimitsService, config)
  start(email: string, purpose: EmailVerificationPurpose, ip: string):
    Promise<{ verificationId: string; expiresInSeconds: number }>
  confirm(verificationId: string, code: string):
    Promise<{ emailVerificationToken: string; expiresInSeconds: number }>
}
class ConfirmEmailVerificationDto { verificationId: string /* @IsUUID() */; code: string /* as today */ }

// test/helpers/email.ts; emailProof keeps its signature and uses it
startEmailCode(app, address, purpose, forwardedFor?: string): Promise<{ verificationId: string; code: string }>
```

- [ ] **Step 0: Teach, then wait for "apply".** Cover:
  - The ID as a secret only the caller holds (소지자 증명), next to phone verification, which already works this way. Trace the four attacks from the spec's table against the new code.
  - Why Redis and Postgres can't share one transaction, and taking a count back when a later step fails: a compensating action (보상 트랜잭션).
  - The order in `start`, and what would go wrong if the reserve came after the email.

- [ ] **Step 1: Write the failing unit tests.** In `email-verification.service.spec.ts`, `limits = { reserve: jest.fn().mockResolvedValue(undefined), cancel: jest.fn().mockResolvedValue(undefined) }`; `ip = '203.0.113.9'`; the `count` mock goes.

`start`, replacing the tests on the 60-second wait and the daily cap (they're Task 1's now):

```ts
it('returns the id of the row it saved', …)
// resolves { verificationId: 'ev-1', expiresInSeconds: 600 }; limits.reserve called with (email, CONTACT_EMAIL, ip)
it('over a limit → that 429 as it is; nothing sent, stored or taken back', …)
// limits.reserve rejects RateLimitedError('Please wait before requesting another code', 21)
it('the email could not be queued → 503, no row, and the count is taken back', …)
// limits.cancel called once with (email, CONTACT_EMAIL, ip)
it('the row could not be saved → that error, and the count is taken back', …)
it('looking up the login fails on a reset → that error, and the count is taken back', …)
it.each([SIGNUP, ADD_PASSWORD])('%s for an existing login → 409 before anything is counted', …)
// limits.reserve not called
it('RESET_PASSWORD for any other email → the same answer, id included, counted the same; nothing sent', …)
```

`confirm`:

```ts
it('looks up exactly the row with this id, live and not yet verified', …)
// where: { id: 'ev-1', verifiedAt: null, expiresAt: { gt: now } }
it('never touches the counters, so it works with the rate-limit Redis down', …) // Review Focus 5: neither limits mock called
```

The other `confirm` and `consume` tests keep their assertions; the calls become `service.confirm('ev-1', code)`.

`email-verification.controller.spec.ts`: `start(dto, ip)` passes `(email, purpose, ip)`; `confirm({ verificationId, code })` passes `(verificationId, code)`. DTO: an ID that is missing, `'not-a-uuid'` or a number fails on `verificationId`; a body still carrying `email` and `purpose` is refused.

- [ ] **Step 2: Run them and watch them fail.** `npx jest src/email-verification` → FAIL on the missing `verificationId`, `limits.reserve` never called, and the old lookup by email.

- [ ] **Step 3: Implement.**
  - `start`: 409 check → `limits.reserve` → one `try` around the login lookup, `sendCode` and `emailVerification.create` (`select: { id: true }`); its `catch` awaits `limits.cancel` and rethrows the same error.
  - `confirm`: the lookup by ID, without `orderBy`.
  - Controller: `@Ip() ip: string` on `start`. Module: import `RateLimitModule`. Constants: delete `EMAIL_RESEND_COOLDOWN_SECONDS` and `DAILY_EMAIL_CODE_LIMIT`.
  - `ConfirmEmailVerificationDto` no longer extends the start DTO.
  - `schema.prisma:848`: the comment becomes `// what the code proves the address for`. A comment needs no migration.

- [ ] **Step 4: Run them and watch them pass.** `npx jest src/email-verification` → PASS. Then `npm test`, `npx tsc --noEmit`, ESLint and Prettier on the changed files → clean.

- [ ] **Step 5: Fresh counters for every e2e run.** In `package.json`, `test:e2e` starts with `RATE_LIMIT_PREFIX=inventra-test-rl-$(date +%s) dotenv -e .env.test -- …` (checked 2027-01-02: a value already set wins over the file). Without it, the third or fourth run in a day would meet the 10 codes a day of the fixed emails.

- [ ] **Step 6: Move the e2e to the new `confirm`.**
  - `helpers/email.ts`: `startEmailCode` (waits for a new message, as `emailProof` does now); `emailProof` confirms with `{ verificationId, code }`.
  - `accounts` and `social-auth`: their own helpers keep `response.body.verificationId`; the two `social-auth` cases that share one code share its ID.
  - `leaving:1180`: moving `createdAt` back no longer ends the wait. Instead: `await app.get(EmailCodeLimitsService).cancel(hanEmail, 'SIGNUP', '127.0.0.1')`.

- [ ] **Step 7: Add the e2e cases** to `test/rate-limit.e2e-spec.ts`, `describe('Email codes')`, each with its own email and addresses (limits there: 3 per email + address, 5 per email):

```ts
it("a stranger who asks first and uses up their own 3 doesn't hold up the owner", …)
// stranger: SIGNUP, ADD_PASSWORD, CONTACT_EMAIL → 200; RESET_PASSWORD → 429, retryAfterSeconds > 60; owner: SIGNUP → 200
it("a stranger's newer code and wrong guesses leave the owner's code working", …)
// owner starts → stranger starts the same purpose → the owner's right code with the stranger's id → 400
// → 4 more wrong, then 400 'Too many attempts; request a new code' → the owner confirms with their own id → 200
it('5 for one email from two addresses → refused from a third', …)
it('two identical requests at once → one 200, one 429, one email', …)                // Review Focus 1
it('asked on one address, confirmed from another → 200', …)                          // Review Focus 2
it('the same email written differently shares the wait', …)                          // Review Focus 3
it('guessing at a reset code: a login and a stranger’s email answer the same, try by try', …) // Review Focus 4
// 6 confirms each: the two lists of [status, message] are equal
```

- [ ] **Step 8: Update the docs.**
  - `STATUS.md`: a section for this piece; the known gap closed; the older 429s without `retryAfterSeconds` are now four; the app contract (`start` returns `verificationId`, `confirm` takes `{ verificationId, code }`: a breaking change); the two settings; the next candidates.
  - `CLAUDE.md`: the current state, **Next**, the unit count as measured, and under **Rate limits** that email codes are counted there too (Redis down → 503).
  - The throttling spec's **Known gap**: fixed, with a link to this spec and what stays possible (3 addresses fill the 30).

- [ ] **Step 9: Walk through the production diff** file by file: `email-verification.service.ts`, `email-verification.controller.ts` with its DTO. One line each for the module, the constants, the schema comment and `package.json`.

- [ ] **Step 10: The user runs the e2e.** Expected: every suite green. Record the measured counts in the docs.

- [ ] **Step 11: Commit and push** by path: `feat(auth): email codes belong to the request and are counted per caller`.

---

## After the last task

- One fresh reviewer on the whole range (`4d87b72..HEAD`), with the spec, this plan and the Review Focus. Critical and important findings get one fix pass, each with a failing test first; minors are listed to the user.
- Offer `/phase-blog`.
