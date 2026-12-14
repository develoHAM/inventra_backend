# 215 Throws and One Translator

> Every service in my backend knew what a 409 was. Now none of them do, and the app can't tell the difference.

*2026-12-15*

## Intro

[Inventra](https://github.com/develoHAM/inventra_backend) is a multi-tenant inventory SaaS built on **NestJS 11 + Prisma 7 + PostgreSQL**, modeled on the Korean concession-store world: companies run branches inside department stores, and owners, managers and staff keep the stock in sync.

This piece started with a question I asked while reviewing the last one: *is it normal for a service to throw an HTTP exception?* It is common in NestJS, and 34 of my files did it. I still wanted it gone. Services now throw **their own errors**, and one exception filter translates them into HTTP at the edge of the app.

It's a refactor, so the goal was for nobody to notice. On top of the spec and plan it took six commits and no migration, and it converted 215 throws. The end-to-end suite passed all **394** tests without a single edit, and the unit suite went from 1688 to **1729**.

## Architectural Decisions

### 1. The service says what went wrong; the edge picks the status

**The goal:** a service should work the same whoever calls it: a controller, a queue worker, a cron job or a script. A worker that catches a `ForbiddenException` learns a status code for a response it will never send.

**The options:**

| | Where the error becomes HTTP | |
|---|---|---|
| | In the service, as before | business logic speaks HTTP |
| | In each controller, with `try/catch` | the same mapping repeated across 110 routes; forget one and it answers 500 |
| | In a global interceptor (`catchError`) | a second place for errors, beside the layer Nest already has for them |
| **✓** | **In one global exception filter** | one place, and the controllers don't change |

**The choice:** plain error classes with nothing about HTTP in them, and one filter that catches their common parent.

```ts
// before: the service decides the status
throw new ConflictException('Phone already registered');

// after: the service says what happened
throw new ConflictError('Phone already registered');
```

**The result:** this is what happens when someone changes their phone number to one that's already taken (`PUT /me/phone`):

```
service throws ConflictError
  → Prisma rolls the transaction back and rethrows the same error
  → the controller has no try/catch, so it passes through
  → Nest catches it and finds our filter: ConflictError instanceof DomainError
  → the filter turns it into ConflictException
  → Nest sends 409 { message: 'Phone already registered', error: 'Conflict', statusCode: 409 }
```

Only the second-to-last step is new. The last line is exactly what the app received before.

### 2. How many error classes?

**The goal:** enough classes to say what went wrong, but not so many that nobody can remember them.

**The options:**

| | Shape | |
|---|---|---|
| | One class per case (`PhoneTakenError`, `BarcodeTakenError`, …) | about 150 classes, most of them empty |
| | One class per *kind* of failure | about 8, but a few responses carry extra fields that don't fit |
| **✓** | **One per kind, plus a named class where the response carries data** | small, and the special cases get real types |

**The choice:**

```
DomainError                     the one class the filter catches
├── InvalidInputError           → 400
│   └── ImportFailedError         plus which rows failed
├── UnauthenticatedError        → 401
├── NotAllowedError             → 403
│   └── CooldownActiveError       plus cooldownUntil
├── NotFoundError               → 404
├── ConflictError               → 409
├── RateLimitedError            → 429, plus retryAfterSeconds when there is a wait
└── UnavailableError            → 503
```

The arrows are the filter's knowledge. The classes don't have a `status` field, and that's deliberate for two reasons:
- A status on the class is HTTP in disguise.
- Nest's built-in handler answers with the `statusCode` of *any* error that has both a `statusCode` and a `message`. If I forgot to add a class to the filter, such a field would quietly answer for it instead of giving a 500.

**The result:** a service throws `new CooldownActiveError('Unlinking a login', until)`, and the message and the date travel as typed fields. Before, three different services each built the same 403 body by hand.

### 3. Translate, don't rebuild

**The goal:** every response stays the same, down to which fields are **missing**.

That last part is easy to get wrong. Nest's own exceptions don't all have the same shape:

| Thrown | Body |
|---|---|
| `new ConflictException('Phone already registered')` | `{ message, error: 'Conflict', statusCode }` |
| `new UnauthorizedException()` | `{ message: 'Unauthorized', statusCode }`, no `error` |
| `new HttpException('Too many tries', 429)` | `{ statusCode, message }`, no `error` |
| `new BadRequestException({ message, errors })` | `{ message, errors }`, no `statusCode` at all |

**The options:**

| | Approach | |
|---|---|---|
| | Write the response in the filter: `response.status(409).json({ … })` | I'd have to copy all four shapes by hand, and keep them right |
| **✓** | **Build the HTTP exception the service used to throw, and let Nest send it** | the body comes from the same code as before |

**The choice:** the filter extends Nest's `BaseExceptionFilter` and adds one step in front of it.

```ts
@Catch(DomainError)
export class DomainErrorFilter extends BaseExceptionFilter {
  catch(error: DomainError, host: ArgumentsHost): void {
    super.catch(this.toHttpException(error), host);
  }

  /** The first match wins, so a named class comes before its family. */
  private toHttpException(error: DomainError): HttpException | DomainError {
    if (error instanceof CooldownActiveError) { /* 403 with cooldownUntil */ }
    …
    if (error instanceof ConflictError) {
      return new ConflictException(message);
    }
    …
    return error; // a class nobody added above is our bug: a generic 500
  }
}
```

**The result:** the filter holds the mapping and nothing else. A guard's `UnauthorizedException` or a validation error isn't a `DomainError`, so it never comes here and behaves as it always did.

### 4. `main.ts` or `AppModule`?

**The goal:** one registration that covers every route.

**The options:** Nest's documentation shows both.

| | `app.useGlobalFilters(…)` in `main.ts` | `APP_FILTER` in `AppModule` |
|---|---|---|
| Who creates the filter | I do | Nest does |
| The HTTP adapter it needs to send a response | I pass `app.getHttpAdapter()` by hand | Nest supplies it |
| What can go wrong | leave the adapter out and it still compiles, then crashes on the first error | list the class without the `APP_FILTER` label and it never runs |
| If it needs a service later | fetch it by hand | add it to the constructor |

**The choice:** I tried `main.ts` first and then went back to `APP_FILTER`:

```ts
providers: [
  AppService,
  { provide: APP_FILTER, useClass: DomainErrorFilter }, // every route
],
```

**The reason:** the codebase already followed a rule that nobody had written down. The two global guards need things from Nest, so Nest creates them (`APP_GUARD`). The `ValidationPipe` needs only its own options, so `main.ts` creates it. The filter needs the HTTP adapter, so it belongs with the guards.

**The result:** the rule is written down now: *if it needs something from Nest, let Nest create it.*

### 5. Two 500s stop talking

**The goal:** decide what happens to two errors that nobody using the app can fix: a stock rule that contradicts itself (a bug in my code), and failing to draw a free company join code after five tries.

Both threw `InternalServerErrorException` with a detailed message, so a phone somewhere could have shown *"Inventory effect misconfigured: primaryBucket …"*.

**The options:** add an `InternalError` family that keeps the message, or throw a plain `Error`.

**The choice:** a plain `Error`. It isn't a `DomainError`, because it's not something that can go wrong *in the business*. Nest answers `{ statusCode: 500, message: 'Internal server error' }` and writes the real message to the server log.

**The result:** this is the only intended change to any response. The caller learns nothing internal. I learn more than before, because Nest doesn't log an `HttpException` but does log an unknown error.

### 6. Changing 215 lines without changing one response

**The goal:** prove that nothing changed, rather than hope so.

The change is boring, and that's the danger. Typing `NotAllowedError` where `NotFoundError` belongs looks fine in a diff of 215 similar lines. It would also tell a stranger that another company's record exists, which is exactly why those routes answer 404 and not 403.

**The options:** convert everything in one go and trust the test suite, or go area by area with several independent checks.

**The choice:** four tasks. The filter lets everything that isn't a `DomainError` through untouched, so old and new throws could live side by side and the app worked after every commit. Each area went through the same checks:

| Check | What it catches |
|---|---|
| Unit tests assert the **class and the message**, and were changed first | the wrong family, or a changed word |
| The filter's own tests compare the **whole body, strictly** | an extra field, even one that's `undefined` |
| A script compares every throw with the old code | a typo a test doesn't cover: 202 identical texts, 13 special cases read one by one |
| The end-to-end suite, **with no edits allowed** | anything the app could notice |

At the end, a fresh reviewer who hadn't seen any of the work repeated the comparison with its own script. It also sent real requests through a small Nest app, once with the old exceptions and once with the new errors. The responses matched, except for the two 500s.

**The result:** no defects in the converted code. The reviewer did find two things my checks couldn't:
- **Six comments still promised status codes.** One interface said *"Throws 401 for a bad credential, 503 when the provider can't be reached."* Anyone adding a fifth login provider would have followed it. No compiler or test reads comments.
- **13 of the throws had never had a test**, before or after. Each has one now. Since the code already existed, the new tests passed right away, which proves nothing. So I removed each throw in turn and checked that its test failed.

### 7. Keeping it that way

**The goal:** going back would be invisible. `throw new ConflictException(…)` in a service still compiles, still runs, and still answers 409.

**The options:** write the rule in the docs only, list the forbidden names in ESLint, or describe them with a pattern.

**The choice:** a pattern, applied everywhere except the edge.

```js
files: ['src/**/*.ts'],
ignores: ['src/**/*.guard.ts', 'src/**/*.decorator.ts', 'src/**/*.pipe.ts',
          'src/**/*.filter.ts', 'src/**/*.controller.ts', 'src/main.ts', 'src/**/*.spec.ts'],
rules: {
  'no-restricted-imports': ['error', { patterns: [{
    group: ['@nestjs/common'],
    importNamePattern: '^HttpStatus$|Exception$',
    message: 'Services throw domain errors …',
  }] }],
},
```

**The reason:** my plan listed nine names. `@nestjs/common` exports **23** exceptions, so the list would have missed `GoneException`, `PayloadTooLargeException` and 13 others.

**The result:** a red underline in the editor as soon as someone imports the old way. File names decide who is at the edge, so the naming convention does the work.

## TIL (Today I Learned)

**"Shouldn't the controller catch the service's error and respond?"**
I had the right idea and the wrong place. Nest wraps every route in its own `try/catch`, and exception filters are what it consults there. A `try/catch` in each controller would be a hand-written copy of that, 110 times.

**"Should `CooldownActiveError` extend `ConflictError`?"**
No. In this design **the parent decides the status**, so the cooldown would have turned from a 403 into a 409, and the app reads `cooldownUntil` from the 403. The meaning settles it too. A conflict clashes with what's already there. A cooldown means you may not do this yet.

**"How come a filter that accepts everything doesn't pick the error up before mine?"**
I pictured Nest's built-in handler waiting in the same list as my filter. It isn't in the list. Nest tries the registered filters first, takes the first one whose `@Catch` matches, and uses its own handler only if none did:

```js
next(exception, ctx) {
  if (this.invokeCustomFilters(exception, ctx)) {
    return; // a registered filter took it
  }
  super.catch(exception, ctx); // nobody did: Nest's own handling
}
```

**"I don't get what `super.catch()` is, or what `host` is."**
`super` is the parent class. `super.catch(…)` is an ordinary method that happens to be called `catch`, and Nest wrote it: it sends the response. `host` is a box holding Express's `req`, `res` and `next`. My filter never opens it and only passes it on, because the parent needs `res`. The `context` in a guard is the same kind of box.

**"`new` is a special object that only exists inside the constructor?"**
That was about `this.name = new.target.name`. `new.target` isn't an object you create. It's a piece of syntax that gives you **the class `new` was called with**. The line sits in `DomainError`, but `new ConflictError()` sets the name to `'ConflictError'`. One line in the parent names every child, and the logs say what was really thrown.

**"Does a token starting with `APP_` mean app-wide?"**
The prefix does nothing. Nest recognizes exactly four labels: `APP_GUARD`, `APP_PIPE`, `APP_INTERCEPTOR` and `APP_FILTER`. An `APP_LOGGER` I made up would be stored like any other provider and never used.

**"What's the order when there are two `APP_GUARD`s? And pipes, interceptors, filters?"**
Nest starts at `AppModule`, walks down its imports, and collects them in the order it finds them:

| | Order used | How many run |
|---|---|---|
| Guards | as found | all, until one refuses |
| Pipes | as found | all, each receiving the previous one's result |
| Interceptors | as found on the way in, reversed on the way out | all |
| Filters | **reversed** | **only the first match** |

That showed me something fragile. My permissions guard needs what the sign-in guard puts on the request, and their order depends on the order of module imports. It's right today, but nothing in the code says it matters.

**"If a module doesn't export a service, I can't import it?"**
I can't **inject** it. The TypeScript `import` at the top of the file works, and the project builds. Then Nest crashes at startup, because it looks for the object and not the class name. These are two different things that share one word.

**"Is the lint rule necessary?"**
No. The app runs the same without it. It's there because going back would be silent.

And a few things I didn't know to ask:

| Thing | Lesson |
|---|---|
| Whose fault is it? | A bad login token is the caller's fault (401). A provider whose keys can't be fetched is not (503): the same token may work a minute later |
| "Wrong" or "changed"? | `InvalidInputError` if it was already settled before you asked. `ConflictError` if it changed while we were working |
| 404 instead of 403 | For another company's record, "you may not" already admits that it exists |
| An error inside `$transaction` | Prisma rolls back and rethrows the **same object**, so the filter still recognizes the class |
| `toEqual` vs `toStrictEqual` | `toEqual` ignores a field that is `undefined`; only the strict one notices |

## NestJS Concepts & Libraries

| Concept / library | Why we used it |
|---|---|
| **Exception filters, `@Catch(DomainError)`** | the one place where a business error becomes HTTP |
| **`BaseExceptionFilter` and `super.catch`** | Nest keeps building and sending every response |
| **`APP_FILTER`** | Nest creates the filter and supplies the HTTP adapter |
| **`ArgumentsHost`** | carries the request and response to the code that sends the answer |
| **Nest's built-in HTTP exceptions** | still used, but only inside the filter and by guards and decorators |
| **TypeScript `abstract class`, `instanceof`, `new.target`** | a family tree the filter can ask questions about |
| **ESLint `no-restricted-imports` with `importNamePattern`** | keeps HTTP exceptions out of the services from now on |
| **Jest `toMatchObject({ name, message })`, `toStrictEqual`** | the class and the text of every error; the exact shape of every body |
| **supertest** | 394 unchanged tests: the proof that nobody noticed |

## Wrap-up

Nothing in the app looks different, and that was the point:
- **215 throws in 34 files** now say what went wrong in the language of the business;
- **one filter** knows which status each of them gets;
- **two 500s** stopped leaking internal messages;
- **a lint rule** keeps it that way.

What I'll take with me is where translation belongs. **A service knows what happened. Only the edge knows who is listening.** Today that's a mobile app over HTTP. If a queue worker calls the same service tomorrow, it will get an error it can understand.

The final count was six commits after the spec and plan, no migration, and **1729 unit + 394 end-to-end tests** green.

The next piece isn't chosen yet. The candidates are verifying people's real identity through Korea's carriers, what to do when a phone number gets recycled to someone new, restoring an account by hand, and limiting how fast anyone can send requests.
