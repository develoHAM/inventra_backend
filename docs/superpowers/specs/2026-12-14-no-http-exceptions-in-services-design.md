# No HTTP Exceptions in Services: Design

**Date:** 2026-12-14
**Status:** the user's decisions: the goal (2026-12-08, during the sign-in and cooldown hardening piece); shape C, the class tree and approach A (2026-12-14). Claude owns every test in this piece; the user reviews the production code only.

---

## Why

Today 29 services and the helpers they call throw NestJS HTTP exceptions (`ConflictException`, `ForbiddenException`, `HttpException(…, 429)`, …): about 216 throw sites, and no controller throws or catches anything. The user holds that request and response handling belongs at the edge. A service should work the same when a queue worker, a cron job or a script calls it, without HTTP baggage. A worker that catches a `ForbiddenException` learns an HTTP status, not what went wrong.

So: services throw **their own errors**, named for what went wrong, and **one exception filter** at the edge turns them into the exact responses the app gets today.

## Goals

- No service, and no helper a service calls, throws an `HttpException` or any of its subclasses.
- The errors are plain classes that know **nothing about HTTP**: no status code, no response body.
- One global exception filter maps them to statuses and bodies.
- **Every response stays byte-for-byte what it is today**: status, `message` text, `error`, extra fields, and fields that are absent. The only exception is the two 500s below.
- **The e2e suite passes without a single edit.** It is the contract guard.

## Non-goals

- Guards (`JwtAuthGuard`, `PermissionsGuard`), param decorators (`@AccessTokenIssuedAt()`, `@CurrentAccount()`), pipes (`ValidationPipe`, `ParseUUIDPipe`) and Multer keep throwing HTTP exceptions. They *are* the edge, and that is what Nest expects there.
- `DeadDeviceTokenError` stays as it is. It's an internal signal between the push sender and the notifications worker, and it never reaches HTTP.
- No message text changes, and no status changes.
- No new behavior: no new error cases, no new checks.

## Anti-goals

- **HTTP in disguise:** an error class that carries `status`, `statusCode` or an HTTP body. Nest's built-in filter treats *any* error with both `statusCode` and `message` as an `http-errors` error and answers with that status, so such a field would also quietly bypass the filter's table.
- **A route that answered 4xx now answering 500**, for example because an error that isn't a `DomainError` slipped through.
- **A response body that changes shape**, even by one field (`error` appearing or disappearing, `statusCode` appearing in the import failure, and so on).

## Constraints

- The project conventions in `CLAUDE.md`: verbose object literals (`{ id: id }`), braces on every body, Prisma queries inline, conditional writes rather than caught DB errors.
- No migration and no schema change.
- New files only for the new concept (the classes and the filter), never just to remove repetition.
- The human runs the e2e. Lint only the changed files (the repo has a lint baseline); 0 problems on added lines.

## Approaches

**How fine-grained the classes are** (the user picked **C**):

| | Shape | Trade-off |
|---|---|---|
| A | One class per kind of failure (~8) | mechanical, one-for-one swaps; cases are only told apart by the message |
| B | One class per case (~150) | precise catching; a lot of near-empty classes |
| **C ✓** | **A, plus a named class only where a case carries data in its body** | small; the special bodies get their own types |

**Where the mapping happens** (the user picked **A**):

| | Approach | Trade-off |
|---|---|---|
| **A ✓** | **One global exception filter, `@Catch(DomainError)`, registered with `APP_FILTER`; it converts to the HTTP exception the service throws today and delegates to Nest's `BaseExceptionFilter`** | one place; controllers untouched; Nest still builds every body |
| B | Each controller catches and translates | the mapping copied into 110 routes; a forgotten route answers 500 |
| C | A global interceptor (`catchError`) | a second place where errors are translated, beside Nest's dedicated layer |

## How it works

### 1. The classes: `src/common/errors/domain-errors.ts`

```
DomainError                          the base the filter catches (abstract)
├── InvalidInputError        400
│   └── ImportFailedError          400, carries the row errors
├── UnauthenticatedError     401
├── NotAllowedError          403
│   └── CooldownActiveError        403, carries cooldownUntil
├── NotFoundError            404
├── ConflictError            409
├── RateLimitedError         429, carries retryAfterSeconds when set
└── UnavailableError         503
```

(The statuses are the filter's table, not fields on the classes.)

- **`DomainError extends Error`** (abstract): `constructor(message?: string)`, with `this.name = new.target.name` so logs show `ConflictError`. A missing message stays `''`, which is what tells the filter "no message" (see the table).
- **The families** take an optional `message` and nothing else, except `RateLimitedError(message: string, retryAfterSeconds?: number)`.
- **`CooldownActiveError(action: string, cooldownUntil: Date)`**, a `NotAllowedError`. It builds the shared message `` `${action} is locked until ${cooldownUntil.toISOString()}: the account's password or phone number changed recently` `` and keeps `cooldownUntil` (a `Date`). Its three sites pass `'Account deletion'`, `'Leaving as the last owner'` and `'Unlinking a login'`. Those are today's exact texts.
- **`ImportFailedError(errors: { row: number; error: string }[])`**, an `InvalidInputError`. Its message is `'Import failed'` and it keeps `errors`. Used by the order and audit CSV/xlsx imports.
- Every class lives in that one file, since together they're one concept.

### 2. The filter: `src/common/errors/domain-error.filter.ts`

`@Catch(DomainError) export class DomainErrorFilter extends BaseExceptionFilter`, whose `catch(error, host)` calls `super.catch(<the HTTP exception below>, host)`. It's registered in `AppModule` with `{ provide: APP_FILTER, useClass: DomainErrorFilter }`, not with `app.useGlobalFilters()` in `main.ts` (the user's decision, 2026-12-14, after trying both). Like the two `APP_GUARD`s, it needs something from Nest (the HTTP adapter), so Nest creates it; `main.ts` creates only what stands alone, like the `ValidationPipe`. All 19 e2e suites build the app from `AppModule` and copy `main.ts`'s pipes by hand, so a filter registered in `main.ts` would be missing from every one of them.

The table is the contract. The special classes are checked before their families:

| Thrown | Converted to | Response body |
|---|---|---|
| `new CooldownActiveError(action, until)` | `new HttpException({ statusCode: 403, message: error.message, cooldownUntil: until.toISOString() }, 403)` | that object |
| `new ImportFailedError(errors)` | `new BadRequestException({ message: 'Import failed', errors: errors })` | `{ message, errors }` (no `statusCode`, no `error`) |
| `new RateLimitedError(m, s)` | `new HttpException({ statusCode: 429, message: m, retryAfterSeconds: s }, 429)` | that object |
| `new RateLimitedError(m)` | `new HttpException(m, 429)` | `{ statusCode: 429, message: m }` (no `error`) |
| `new InvalidInputError(m)` | `new BadRequestException(m)` | `{ message: m, error: 'Bad Request', statusCode: 400 }` |
| `new UnauthenticatedError(m)` | `new UnauthorizedException(m)` | `{ message: m, error: 'Unauthorized', statusCode: 401 }` |
| `new NotAllowedError(m)` | `new ForbiddenException(m)` | `{ message: m, error: 'Forbidden', statusCode: 403 }` |
| `new NotFoundError(m)` | `new NotFoundException(m)` | `{ message: m, error: 'Not Found', statusCode: 404 }` |
| `new ConflictError(m)` | `new ConflictException(m)` | `{ message: m, error: 'Conflict', statusCode: 409 }` |
| `new UnavailableError(m)` | `new ServiceUnavailableException(m)` | `{ message: m, error: 'Service Unavailable', statusCode: 503 }` |

**No message:** a family thrown without a message (`message === ''`) converts to the built-in exception **with no argument**. For example, `new UnauthorizedException()` gives `{ message: 'Unauthorized', statusCode: 401 }`, with no `error`. There are 22 such sites today (18 `UnauthorizedException()`, 3 `ForbiddenException()`, 1 `NotFoundException()`). 13 of them are in services (12 `UnauthorizedException()`, `OwnershipService`'s `NotFoundException()`); the rest are in the guards and the decorator, which stay. Each keeps its shape.

A `DomainError` subclass the table doesn't know is a programming mistake. It must not leak a body, so the filter hands the error itself to `super.catch`, which answers Nest's generic 500 and logs it.

### 3. The throw sites

Every `throw new XException(…)` in the services and their helpers becomes its family, **with the same message text, or the same lack of one**:
- `HttpException(…, 429)` becomes `RateLimitedError`; the email code's object body becomes `RateLimitedError(message, retryAfterSeconds)`.
- The three cooldown bodies become `CooldownActiveError`.
- The two import bodies become `ImportFailedError`.

**The two 500s become plain `Error`**: `join-code.ts`'s "Could not generate a unique join code" and `inventory.service.ts`'s "Inventory effect misconfigured: …". These are bugs or bad luck, not a person's mistake. Nest answers `{ statusCode: 500, message: 'Internal server error' }` and logs the real message. **This is the one intended body change** (the user's decision, 2026-12-14): internal details stop reaching the app.

The files that throw today (counts are throw lines):
- **Services:** profiles (23), leaving (18), auth (18), companies (17), login-methods (12), audits (12), products (9), orders (9), email-verification (9), profile-branches (8), phone-verification (8), account-companies (8), inventory (6), corners (5), reservations (4), phone-change (4), account-recovery (4), social-auth (3), owner-proof (3), profile-photos (3), placements (3), brands (3), ownership (3), account-deletion (3), devices (2), stores, signup-ticket, membership-history, categories (1 each).
- **Helpers:** `social-auth/verifiers/id-token.ts` (5), `facebook.verifier.ts` (4), `fake.verifier.ts` (1), `profiles/member-rules.ts` (4), `companies/join-code.ts` (1).

The imports of HTTP exceptions go away with them.

**Order of work:** the filter passes every non-`DomainError` straight to Nest's own handling. So once the classes and the filter exist, services can switch over one area at a time, and the app works the whole way through. The plan decides the areas.

### 4. Keeping it that way (my call)

An ESLint override in `eslint.config.mjs`: `no-restricted-imports` with `importNames` for `@nestjs/common`'s HTTP exceptions (`HttpException`, `HttpStatus`, `BadRequestException`, `UnauthorizedException`, `ForbiddenException`, `NotFoundException`, `ConflictException`, `ServiceUnavailableException`, `InternalServerErrorException`). It applies to `src/**/*.ts`, except:
- the edge: `**/*.guard.ts`, `**/decorators/**`, `**/*.controller.ts`, `**/*.filter.ts`, `**/*.pipe.ts`, `src/main.ts`;
- `src/common/errors/**`;
- specs.

The message says "services throw domain errors (src/common/errors); only the edge throws HTTP exceptions". It shows up in the editor the moment someone types the old import.

### 5. Tests (Claude owns them)

- **The filter:** one spec covering every row of the table: the exact status and the exact body (including absent fields). There's also a spec for the "no message" rule (one family per shape), an unknown subclass giving the generic 500, and the special classes winning over their families.
- **The classes:** `CooldownActiveError`'s message and `cooldownUntil`; `name`; `instanceof` up the tree.
- **The service specs:** every error assertion checks the **class and the message**. That covers the ~110 assertions that check an HTTP class today, and the ~146 `toThrow(new XException('…'))` that Jest compares by message only. A rejection must be the right family *and* say the right thing.
- **The e2e:** unchanged. It must pass without edits (the human runs it). It already checks the statuses, 44 messages, and 14 `retryAfterSeconds` / `cooldownUntil` fields.

## Left to the builder

- How the service specs assert class + message (a shared assertion style, `rejects.toThrow(Class)` plus the message, or `rejects.toEqual(new Class('…'))`), as long as both are checked.
- The order of the areas and how they're grouped into tasks.
- The filter's internal shape (a chain of `instanceof` checks, or a lookup), as long as special classes win over their families.

## As built (2026-12-15)

Built as designed, in four tasks: `cda0115`, `83ce142`, `c2358b2` and Task 4. 215 throws in 34 files were converted, and a script compared each with the old code: 202 kept their text and became the matching family, and 13 are the special shapes (429s, cooldowns, imports, the two 500s). What differs from the text above:

- **The filter's registration:** `APP_FILTER`, after trying `useGlobalFilters` in `main.ts` (section 2 says why).
- **`OwnershipService.assertOwns` was deleted, not converted:** nothing called it. So 12 message-less sites were left in services, all `UnauthenticatedError()`, and `OwnershipService` throws 2 errors.
- **The lint rule matches names by pattern** (`^HttpStatus$|Exception$`), not from the list of nine in section 4: Nest exports 23 exceptions, and the list would have missed `GoneException`, `PayloadTooLargeException` and others. Files are exempt by name (`*.guard.ts`, `*.decorator.ts`, `*.pipe.ts`, `*.filter.ts`, `*.controller.ts`, `main.ts`, specs), so `src/common/errors` needs no exemption of its own.
- **Spec assertions:** `rejects.toMatchObject({ name: '<Class>', message: '<exact text>' })`, plus the data fields.
- **The misconfigured inventory effect got its first test.**

Measured 2026-12-15: 1716 unit (108 suites), 394 e2e (19 suites, 40 migrations, no e2e file edited).
