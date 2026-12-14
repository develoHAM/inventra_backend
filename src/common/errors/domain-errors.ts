/**
 * What services throw when they can't do what was asked. Named for what went
 * wrong, and nothing here knows about HTTP: a worker or a script can call the
 * same service. DomainErrorFilter (the edge) turns these into responses.
 *
 * No `status` or `statusCode` field, ever: the filter's map is the only place
 * that knows them. (Nest would even answer with that `statusCode` for a class
 * missing from the map, instead of the generic 500.)
 */
export abstract class DomainError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = new.target.name; // the class that was thrown, e.g. 'ConflictError'
  }
}

/** The request itself is wrong: a bad value, or one that makes no sense here. */
export class InvalidInputError extends DomainError {}

/** We don't know who this is: a wrong password, an ended session. */
export class UnauthenticatedError extends DomainError {}

/** We know who this is, and they may not do it. */
export class NotAllowedError extends DomainError {}

/** It doesn't exist, or the caller may not know that it does. */
export class NotFoundError extends DomainError {}

/** It clashes with what is already there: a duplicate, a lost race. */
export class ConflictError extends DomainError {}

/** Something we depend on can't answer right now. */
export class UnavailableError extends DomainError {}

/** Too many tries. `retryAfterSeconds` only when there is a wait to tell. */
export class RateLimitedError extends DomainError {
  constructor(
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

/**
 * Locked for a while after the account's password or phone number changed.
 * `action` starts the sentence: 'Account deletion', 'Unlinking a login', …
 */
export class CooldownActiveError extends NotAllowedError {
  constructor(
    action: string,
    public readonly cooldownUntil: Date,
  ) {
    super(
      `${action} is locked until ${cooldownUntil.toISOString()}: the account's password or phone number changed recently`,
    );
  }
}

/** A CSV/xlsx import with bad rows: which ones, and what is wrong with each. */
export class ImportFailedError extends InvalidInputError {
  constructor(public readonly errors: { row: number; error: string }[]) {
    super('Import failed');
  }
}
