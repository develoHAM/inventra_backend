# No HTTP Exceptions in Services Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** services and their helpers throw domain errors instead of HTTP exceptions, and one global filter turns them into exactly today's responses.

**Architecture:**
- Task 1 adds the error classes and `DomainErrorFilter` and registers it with `APP_FILTER`. No throw site changes; the filter passes everything else to Nest untouched, so the app keeps working while the sites move over.
- Tasks 2–4 convert the throw sites one area at a time: sign-in and accounts; membership; catalog and stock.
- Task 4 also adds the ESLint rule that keeps HTTP exceptions at the edge, and the docs.

**Tech Stack:** NestJS 11.1 (`@Catch`, `BaseExceptionFilter`, `APP_FILTER`) · TypeScript (target ES2023) · Jest 30 + ts-jest · ESLint flat config.

**Spec:** `docs/superpowers/specs/2026-12-14-no-http-exceptions-in-services-design.md`

**Working mode:** native. Per task, Claude teaches the concepts and waits; the user says to apply. Claude then writes the tests first, then the code. **Claude owns the tests entirely**: the user reviews only the production files, one per "next file", before anything is committed. A human runs the e2e (no migration in this piece). Claude commits and pushes after green.

## Global Constraints

- **The classes** (`src/common/errors/domain-errors.ts`):
  - `abstract class DomainError extends Error`: `constructor(message?: string)`, `this.name = new.target.name`.
  - The families (no extra members): `InvalidInputError`, `UnauthenticatedError`, `NotAllowedError`, `NotFoundError`, `ConflictError`, `UnavailableError`, each `extends DomainError`.
  - `RateLimitedError extends DomainError`: `constructor(message: string, public readonly retryAfterSeconds?: number)`.
  - `CooldownActiveError extends NotAllowedError`: `constructor(action: string, public readonly cooldownUntil: Date)`; the message is `` `${action} is locked until ${cooldownUntil.toISOString()}: the account's password or phone number changed recently` ``.
  - `ImportFailedError extends InvalidInputError`: `constructor(public readonly errors: { row: number; error: string }[])`; the message is `'Import failed'`.
  - **No class has a `status`, `statusCode` or body.**
- **The filter's map** (named classes before their families; `message` = `error.message === '' ? undefined : error.message`):

  | Error | Becomes |
  |---|---|
  | `CooldownActiveError` | `new HttpException({ statusCode: 403, message: error.message, cooldownUntil: error.cooldownUntil.toISOString() }, 403)` |
  | `ImportFailedError` | `new BadRequestException({ message: error.message, errors: error.errors })` |
  | `RateLimitedError`, `retryAfterSeconds` set | `new HttpException({ statusCode: 429, message: error.message, retryAfterSeconds: error.retryAfterSeconds }, 429)` |
  | `RateLimitedError`, not set | `new HttpException(error.message, 429)` |
  | `InvalidInputError` / `UnauthenticatedError` / `NotAllowedError` / `NotFoundError` / `ConflictError` / `UnavailableError` | `new BadRequestException(message)` / `UnauthorizedException(message)` / `ForbiddenException(message)` / `NotFoundException(message)` / `ConflictException(message)` / `ServiceUnavailableException(message)` |
  | any other `DomainError` | the error itself (Nest's generic 500, logged) |

- **Each converted throw keeps its message expression verbatim** (string, template literal or awaited reason), **or its lack of one**: `throw new UnauthorizedException()` → `throw new UnauthenticatedError()`.
- **Conversions:** `BadRequestException` → `InvalidInputError`; `UnauthorizedException` → `UnauthenticatedError`; `ForbiddenException` → `NotAllowedError`; `NotFoundException` → `NotFoundError`; `ConflictException` → `ConflictError`; `ServiceUnavailableException` → `UnavailableError`; `HttpException(…, 429)` → `RateLimitedError`. The three cooldown bodies become `CooldownActiveError`, the two import bodies `ImportFailedError`, and the two `InternalServerErrorException`s `new Error(<the same message>)`.
- **The edge stays HTTP:** guards, param decorators, controllers, pipes, `main.ts`, and their specs are untouched.
- **Spec assertion style** for a converted site: `await expect(call).rejects.toMatchObject({ name: '<Class>', message: '<exact text>' })`, plus the data fields for the named classes (`cooldownUntil`, `retryAfterSeconds`, `errors`), and `message: ''` for a message-less site. No converted service's spec asserts an HTTP exception class or builds one, and mocked rejections of converted services use domain errors.
- **No e2e file is edited.** Every task's e2e run: 19 suites, 394 tests, 40 migrations.
- The project conventions: `{ id: id }`, braces on every body, Prisma inline. Lint only the changed files (`--no-fix`), with 0 problems on added lines; Prettier only on files that were clean at HEAD.

## Review Focus

1. **The filter isn't registered** (unit tests green, but every domain error answers 500 in the app). The first proof is Task 2's e2e: its converted 401, 403, 409 and 429 sites must keep their e2e statuses. Task 1 pins the label with a metadata test.
2. **A message-less site gets a message, or the reverse**, so the body gains or loses `error`. Each of the 13 message-less service sites asserts `message: ''` (Tasks 2 and 3 name them).
3. **A dynamic message frozen into one text** (`await this.whyNotLinked(…)`, template literals with ids or dates). The existing reason tests keep asserting each text, now with `name`.
4. **A cooldown site passing a different action word**, which changes the message. Each of the three asserts the full message string and `cooldownUntil` (Tasks 2 and 3).
5. **A named class caught by its family first** (an ordering bug in the map). Task 1's filter rows for `CooldownActiveError` and `ImportFailedError` assert their extra fields.

---

### Task 1: The domain errors and the filter (no throw site changes) — ✅ done (unit 1718, e2e 394, measured 2026-12-14)

**Files:**
- Create: `src/common/errors/domain-errors.ts`, `src/common/errors/domain-error.filter.ts`
- Modify: `src/app.module.ts` (providers)
- Test: `src/common/errors/domain-errors.spec.ts`, `src/common/errors/domain-error.filter.spec.ts`

**Interfaces:**
- Produces: the classes exactly as in Global Constraints; `@Catch(DomainError) export class DomainErrorFilter extends BaseExceptionFilter` with `catch(error: DomainError, host: ArgumentsHost): void` and `private toHttpException(error: DomainError): HttpException | DomainError`.

- [ ] **Step 1 (Claude): Write the tests.**
  - `domain-errors.spec.ts`:
    - `it.each` over the 8 concrete classes (`CooldownActiveError` and `ImportFailedError` with their own arguments): `error.name` equals the class name.
    - No message gives `''`: `new UnauthenticatedError().message === ''`.
    - The named classes are also their families: `CooldownActiveError` is an instance of `NotAllowedError`, `DomainError` and `Error`; `ImportFailedError` is an instance of `InvalidInputError`.
    - `new CooldownActiveError('Unlinking a login', new Date('2026-12-15T09:00:00.000Z'))`: its message is `"Unlinking a login is locked until 2026-12-15T09:00:00.000Z: the account's password or phone number changed recently"`, and `cooldownUntil` is that `Date`.
    - `RateLimitedError('m').retryAfterSeconds` is `undefined`; `RateLimitedError('m', 42).retryAfterSeconds` is `42`.
    - `ImportFailedError([{ row: 3, error: 'Barcode is required' }])`: its message is `'Import failed'` and it keeps the rows.
    - No class carries a status: `new ConflictError('m')` has neither `status` nor `statusCode`.
  - `domain-error.filter.spec.ts`, using a fake adapter `{ reply: jest.fn(), isHeadersSent: jest.fn(() => false), end: jest.fn() }`, `new DomainErrorFilter(adapter as unknown as HttpServer)`, and a host whose `getArgByIndex(1)` is the response. Each row expects `reply(response, body, status)`, compared with `toEqual`:

    | Error | Status | Body |
    |---|---|---|
    | `ConflictError('Phone already registered')` | 409 | `{ message: 'Phone already registered', error: 'Conflict', statusCode: 409 }` |
    | `InvalidInputError('This is already your phone number')` | 400 | `{ message: …, error: 'Bad Request', statusCode: 400 }` |
    | `UnauthenticatedError('Invalid credentials')` | 401 | `{ message: …, error: 'Unauthorized', statusCode: 401 }` |
    | `UnauthenticatedError()` | 401 | `{ message: 'Unauthorized', statusCode: 401 }` |
    | `NotAllowedError('Only owners can decline')` | 403 | `{ message: …, error: 'Forbidden', statusCode: 403 }` |
    | `NotAllowedError()` | 403 | `{ message: 'Forbidden', statusCode: 403 }` |
    | `NotFoundError('Login method not found')` | 404 | `{ message: …, error: 'Not Found', statusCode: 404 }` |
    | `NotFoundError()` | 404 | `{ message: 'Not Found', statusCode: 404 }` |
    | `UnavailableError('Could not check the message right now; try again')` | 503 | `{ message: …, error: 'Service Unavailable', statusCode: 503 }` |
    | `RateLimitedError('Too many lookups for this phone today')` | 429 | `{ statusCode: 429, message: … }` |
    | `RateLimitedError('Please wait before requesting another code', 42)` | 429 | `{ statusCode: 429, message: …, retryAfterSeconds: 42 }` |
    | `CooldownActiveError('Unlinking a login', <2026-12-15T09:00:00.000Z>)` | 403 | `{ statusCode: 403, message: <the full message>, cooldownUntil: '2026-12-15T09:00:00.000Z' }` |
    | `ImportFailedError([{ row: 3, error: 'Barcode is required' }])` | 400 | `{ message: 'Import failed', errors: [{ row: 3, error: 'Barcode is required' }] }` |

    - An unknown subclass (`class StrayError extends DomainError {}` in the spec) → 500 `{ statusCode: 500, message: 'Internal server error' }`, with `Logger.prototype.error` spied on and silenced.
    - The label: `Reflect.getMetadata(FILTER_CATCH_EXCEPTIONS, DomainErrorFilter)` (from `@nestjs/common/constants`) equals `[DomainError]`.
- [ ] **Step 2:** `npx jest src/common/errors`. Expected: FAIL (cannot find `./domain-errors`).
- [ ] **Step 3 (Claude):** write `domain-errors.ts` (Global Constraints), then the filter: `catch` calls `super.catch(this.toHttpException(error), host)`, and `toHttpException` follows the map, as an `instanceof` chain in the map's order.
- [ ] **Step 4:** register it in `AppModule`: `providers: [AppService, { provide: APP_FILTER, useClass: DomainErrorFilter }]` (`APP_FILTER` from `@nestjs/core`).
- [ ] **Step 5:** `npx jest src/common/errors`, then `npm test`, `npm run build`, and lint on the changed files. Expected: PASS; 0 problems on added lines.
- [ ] **Step 6 (human):** the e2e. Expected: 394 passed, unchanged (no domain error is thrown yet).
- [ ] **Step 7:** commit and push: `feat(errors): domain errors, and a filter that turns them into today's responses`.

### Task 2: Sign-in, accounts and verification throw domain errors — ✅ done (unit 1718, e2e 394, measured 2026-12-15)

**Files:**
- Modify (production, 85 throw sites):
  - `src/auth/auth.service.ts` (18), `account-recovery.service.ts` (4);
  - `src/phone-change/phone-change.service.ts` (4), `src/devices/devices.service.ts` (2), `src/account-deletion/account-deletion.service.ts` (3), `src/accounts/account-companies.service.ts` (8);
  - `src/email-verification/email-verification.service.ts` (9), `src/phone-verification/phone-verification.service.ts` (8);
  - `src/social-auth/login-methods/login-methods.service.ts` (12), `owner-proof/owner-proof.service.ts` (3), `signup-tickets/signup-ticket.service.ts` (1), `social-auth.service.ts` (3), `verifiers/id-token.ts` (5), `verifiers/facebook.verifier.ts` (4), `verifiers/fake.verifier.ts` (1).
- Test: each file's spec (the verifiers' specs included).

**Interfaces:**
- Consumes: Task 1's classes.

- [ ] **Step 1 (Claude): Rewrite the specs** in the Global Constraints' assertion style, for every site in these files. Pinned:
  - **The six 429s → `RateLimitedError`, with their texts:**
    - phone: `'Too many verifications for this phone today'`, `'Too many checks; start a new verification'`;
    - email: `'Please wait before requesting another code'` with `retryAfterSeconds` (the cooldown left, rounded up), `'Too many codes requested for this address today'`;
    - `'Too many lookups for this phone today'`;
    - `'Too many invite code attempts; try again later'`.
  - **The cooldowns:** deletion `{ name: 'CooldownActiveError', message: 'Account deletion is locked until <ISO>: …', cooldownUntil: <Date> }`; unlink the same with `'Unlinking a login'`.
  - **The 11 message-less sites → `message: ''`:** account-deletion 1, account-companies 2, devices 1, phone-change 2, login-methods 5, all `UnauthenticatedError`.
  - **The four 503s → `UnavailableError`:** phone, email, `id-token.ts`, `facebook.verifier.ts`.
- [ ] **Step 2:** `npx jest src/auth src/phone-change src/devices src/account-deletion src/accounts src/email-verification src/phone-verification src/social-auth`. Expected: FAIL (`name` reads `ConflictException`, and so on).
- [ ] **Step 3 (Claude): Convert** every throw in the listed files (Global Constraints), and remove the HTTP-exception and `HttpStatus` imports they no longer use.
- [ ] **Step 4:** the same jest run, then `npm test`, `npm run build`, and lint on the changed files. Also check that `grep -nE "[A-Za-z]+Exception\b|HttpStatus" <the listed files>` finds nothing (comments that name an HTTP exception are reworded too). Expected: PASS; no matches.
- [ ] **Step 5 (human):** the e2e. Expected: 394 passed. **This is the first proof the filter is registered** (Review Focus 1).
- [ ] **Step 6:** commit and push: `refactor(auth,accounts,verification,social-auth): throw domain errors`.

### Task 3: Membership throws domain errors — ✅ done (unit 1715, e2e 394, measured 2026-12-15; `assertOwns` deleted instead of converted)

**Files:**
- Modify (production, 78 throw sites):
  - `src/companies/companies.service.ts` (17), `join-code.ts` (1);
  - `src/profiles/profiles.service.ts` (23), `leaving.service.ts` (18), `profile-branches.service.ts` (8), `profile-photos.service.ts` (3), `member-rules.ts` (4);
  - `src/membership-history/membership-history.service.ts` (1), `src/authorization/ownership.service.ts` (3).
- Test: each file's spec (`member-rules`' included).

**Interfaces:**
- Consumes: Task 1's classes.

- [ ] **Step 1 (Claude): Rewrite the specs.** Pinned:
  - **Leaving's cooldown:** `{ name: 'CooldownActiveError', message: 'Leaving as the last owner is locked until <ISO>: …', cooldownUntil: <Date> }`.
  - **The two message-less sites → `message: ''`:** leaving's `UnauthenticatedError` and `OwnershipService`'s `NotFoundError`.
  - **`join-code.ts`:** `{ name: 'Error', message: 'Could not generate a unique join code' }`, and not a `DomainError`.
- [ ] **Step 2:** `npx jest src/companies src/profiles src/membership-history src/authorization/ownership`. Expected: FAIL.
- [ ] **Step 3 (Claude): Convert** (Global Constraints), and remove the unused imports.
- [ ] **Step 4:** the same jest run, `npm test`, `npm run build`, lint on the changed files, and the same grep. Expected: PASS; none left.
- [ ] **Step 5 (human):** the e2e. Expected: 394 passed.
- [ ] **Step 6:** commit and push: `refactor(companies,profiles,authorization): throw domain errors`.

### Task 4: Catalog, stock, orders and audits; the lint rule; docs — ✅ done (unit 1716, e2e 394, measured 2026-12-15; the lint rule uses a name pattern, see the spec's As built)

**Files:**
- Modify (production, 53 throw sites):
  - `src/brands/brands.service.ts` (3), `src/categories/categories.service.ts` (1), `src/products/products.service.ts` (9), `src/stores/stores.service.ts` (1), `src/corners/corners.service.ts` (5), `src/placements/placements.service.ts` (3);
  - `src/inventory/inventory.service.ts` (6), `src/orders/orders.service.ts` (9), `src/audits/audits.service.ts` (12), `src/reservations/reservations.service.ts` (4).
- Modify: `eslint.config.mjs`, `CLAUDE.md`, `docs/superpowers/STATUS.md`, the spec ("As built"), this plan.
- Test: each service's spec.

**Interfaces:**
- Consumes: Task 1's classes.

- [ ] **Step 1 (Claude): Rewrite the specs.** Pinned:
  - **Both imports:** `{ name: 'ImportFailedError', message: 'Import failed', errors: [<the rows>] }`.
  - **The inventory misconfiguration:** `{ name: 'Error', message: 'Inventory effect misconfigured: …' }`, and not a `DomainError`.
- [ ] **Step 2:** `npx jest src/brands src/categories src/products src/stores src/corners src/placements src/inventory src/orders src/audits src/reservations`. Expected: FAIL.
- [ ] **Step 3 (Claude): Convert** (Global Constraints), and remove the unused imports.
- [ ] **Step 4 (Claude): Add the lint rule.** A new block in `eslint.config.mjs`, after the rules block:
  ```js
  {
    // Services throw domain errors (src/common/errors); only the edge throws HTTP exceptions.
    files: ['src/**/*.ts'],
    ignores: [
      'src/**/*.spec.ts', 'src/**/*.guard.ts', 'src/**/decorators/**', 'src/**/*.controller.ts',
      'src/**/*.filter.ts', 'src/**/*.pipe.ts', 'src/main.ts', 'src/common/errors/**',
    ],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [{
          name: '@nestjs/common',
          importNames: [
            'HttpException', 'HttpStatus', 'BadRequestException', 'UnauthorizedException',
            'ForbiddenException', 'NotFoundException', 'ConflictException',
            'ServiceUnavailableException', 'InternalServerErrorException',
          ],
          message: 'Services throw domain errors (src/common/errors); only the edge throws HTTP exceptions.',
        }],
      }],
    },
  },
  ```
- [ ] **Step 5:** verify:
  - the same jest run, `npm test`, `npm run build`, and lint on the changed files;
  - the rule fires: `printf "import { ConflictException } from '@nestjs/common';\nexport const kept = ConflictException;\n" | npx eslint --no-fix --stdin --stdin-filename src/example/example.service.ts` reports 1 `no-restricted-imports` error;
  - it's clean everywhere: `npx eslint --no-fix -f json src` has 0 `no-restricted-imports` messages;
  - only the edge throws HTTP: `grep -rnE "throw new [A-Za-z]*Exception" src --include='*.ts'` lists only guards and the decorator.

  Expected: all four.
- [ ] **Step 6 (human):** the e2e. Expected: 394 passed.
- [ ] **Step 7 (Claude): The docs**, measured counts only:
  - **CLAUDE.md:** a Repo-conventions bullet: "**Errors: services throw domain errors, never HTTP exceptions.** `src/common/errors/domain-errors.ts` holds the families (`InvalidInputError` 400, `UnauthenticatedError` 401, `NotAllowedError` 403, `NotFoundError` 404, `ConflictError` 409, `RateLimitedError` 429, `UnavailableError` 503) and the named classes that carry data (`CooldownActiveError`, `ImportFailedError`); no class knows a status. `DomainErrorFilter` (`APP_FILTER`) maps each to the HTTP exception Nest renders, so responses are unchanged. Only the edge (guards, param decorators, pipes, controllers) throws HTTP exceptions; ESLint flags the import anywhere else. A bug or an impossible state throws a plain `Error` (500)."
  - Also in CLAUDE.md: "Fetch-then-decide" says the calling service decides the error (not "the 400/403/404"); the current state; Next; the unit count.
  - **STATUS.md:** this piece; the counts; Next.
  - **The spec's "As built"** and this plan's task lines.
- [ ] **Step 8:** commit and push: `refactor(catalog,inventory,orders,audits): throw domain errors; lint keeps HTTP at the edge; docs`.
