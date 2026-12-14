import {
  ConflictError,
  CooldownActiveError,
  DomainError,
  ImportFailedError,
  InvalidInputError,
  NotAllowedError,
  NotFoundError,
  RateLimitedError,
  UnauthenticatedError,
  UnavailableError,
} from './domain-errors';

describe('domain errors', () => {
  const cooldownUntil = new Date('2026-12-15T09:00:00.000Z');
  const rowErrors = [{ row: 3, error: 'Barcode is required' }];

  it.each<[string, DomainError]>([
    ['InvalidInputError', new InvalidInputError('m')],
    ['UnauthenticatedError', new UnauthenticatedError('m')],
    ['NotAllowedError', new NotAllowedError('m')],
    ['NotFoundError', new NotFoundError('m')],
    ['ConflictError', new ConflictError('m')],
    ['RateLimitedError', new RateLimitedError('m')],
    ['UnavailableError', new UnavailableError('m')],
    [
      'CooldownActiveError',
      new CooldownActiveError('Unlinking a login', cooldownUntil),
    ],
    ['ImportFailedError', new ImportFailedError(rowErrors)],
  ])('%s is named after its own class', (className, error) => {
    expect(error.name).toBe(className);
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toBeInstanceOf(Error);
  });

  it('keeps the message it was given', () => {
    expect(new ConflictError('Barcode already exists').message).toBe(
      'Barcode already exists',
    );
  });

  it('has an empty message when none was given', () => {
    expect(new UnauthenticatedError().message).toBe('');
  });

  it('knows nothing about HTTP', () => {
    const error = new ConflictError('m');

    expect(error).not.toHaveProperty('status');
    expect(error).not.toHaveProperty('statusCode');
  });

  it('a cooldown says what is locked and until when, and is a NotAllowedError', () => {
    const error = new CooldownActiveError('Unlinking a login', cooldownUntil);

    expect(error).toBeInstanceOf(NotAllowedError);
    expect(error.message).toBe(
      "Unlinking a login is locked until 2026-12-15T09:00:00.000Z: the account's password or phone number changed recently",
    );
    expect(error.cooldownUntil).toEqual(cooldownUntil);
  });

  it('a failed import keeps its row errors, and is an InvalidInputError', () => {
    const error = new ImportFailedError(rowErrors);

    expect(error).toBeInstanceOf(InvalidInputError);
    expect(error.message).toBe('Import failed');
    expect(error.errors).toEqual(rowErrors);
  });

  it('a rate limit carries the wait only when there is one to tell', () => {
    expect(new RateLimitedError('m').retryAfterSeconds).toBeUndefined();
    expect(new RateLimitedError('m', 42).retryAfterSeconds).toBe(42);
  });
});
