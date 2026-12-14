import { ArgumentsHost, HttpServer, Logger } from '@nestjs/common';
import { FILTER_CATCH_EXCEPTIONS } from '@nestjs/common/constants';
import { DomainErrorFilter } from './domain-error.filter';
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

describe('DomainErrorFilter', () => {
  const response = { name: 'the response' };
  const host = {
    getArgByIndex: (index: number) => (index === 1 ? response : undefined),
  } as unknown as ArgumentsHost;

  const adapter = {
    reply: jest.fn(),
    isHeadersSent: jest.fn(() => false),
    end: jest.fn(),
  };
  const filter = new DomainErrorFilter(adapter as unknown as HttpServer);

  beforeEach(() => {
    adapter.reply.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // toStrictEqual, so a field that should be absent can't hide as undefined
  const expectReply = (status: number, body: object) => {
    expect(adapter.reply).toHaveBeenCalledTimes(1);
    const [sentTo, sentBody, sentStatus] = adapter.reply.mock
      .calls[0] as unknown[];
    expect(sentTo).toBe(response);
    expect(sentBody).toStrictEqual(body);
    expect(sentStatus).toBe(status);
  };

  it.each<[string, DomainError, number, object]>([
    [
      'ConflictError',
      new ConflictError('Phone already registered'),
      409,
      {
        message: 'Phone already registered',
        error: 'Conflict',
        statusCode: 409,
      },
    ],
    [
      'InvalidInputError',
      new InvalidInputError('This is already your phone number'),
      400,
      {
        message: 'This is already your phone number',
        error: 'Bad Request',
        statusCode: 400,
      },
    ],
    [
      'UnauthenticatedError',
      new UnauthenticatedError('Invalid credentials'),
      401,
      {
        message: 'Invalid credentials',
        error: 'Unauthorized',
        statusCode: 401,
      },
    ],
    [
      'UnauthenticatedError without a message',
      new UnauthenticatedError(),
      401,
      { message: 'Unauthorized', statusCode: 401 },
    ],
    [
      'NotAllowedError',
      new NotAllowedError('Only owners can decline'),
      403,
      {
        message: 'Only owners can decline',
        error: 'Forbidden',
        statusCode: 403,
      },
    ],
    [
      'NotAllowedError without a message',
      new NotAllowedError(),
      403,
      { message: 'Forbidden', statusCode: 403 },
    ],
    [
      'NotFoundError',
      new NotFoundError('Login method not found'),
      404,
      {
        message: 'Login method not found',
        error: 'Not Found',
        statusCode: 404,
      },
    ],
    [
      'NotFoundError without a message',
      new NotFoundError(),
      404,
      { message: 'Not Found', statusCode: 404 },
    ],
    [
      'UnavailableError',
      new UnavailableError('Could not check the message right now; try again'),
      503,
      {
        message: 'Could not check the message right now; try again',
        error: 'Service Unavailable',
        statusCode: 503,
      },
    ],
    [
      'RateLimitedError',
      new RateLimitedError('Too many lookups for this phone today'),
      429,
      { statusCode: 429, message: 'Too many lookups for this phone today' },
    ],
    [
      'RateLimitedError with a wait',
      new RateLimitedError('Please wait before requesting another code', 42),
      429,
      {
        statusCode: 429,
        message: 'Please wait before requesting another code',
        retryAfterSeconds: 42,
      },
    ],
    [
      'CooldownActiveError, not its family NotAllowedError',
      new CooldownActiveError(
        'Unlinking a login',
        new Date('2026-12-15T09:00:00.000Z'),
      ),
      403,
      {
        statusCode: 403,
        message:
          "Unlinking a login is locked until 2026-12-15T09:00:00.000Z: the account's password or phone number changed recently",
        cooldownUntil: '2026-12-15T09:00:00.000Z',
      },
    ],
    [
      'ImportFailedError, not its family InvalidInputError',
      new ImportFailedError([{ row: 3, error: 'Barcode is required' }]),
      400,
      {
        message: 'Import failed',
        errors: [{ row: 3, error: 'Barcode is required' }],
      },
    ],
  ])('answers %s', (_label, error, status, body) => {
    filter.catch(error, host);

    expectReply(status, body);
  });

  it('answers a domain error it does not know with the generic 500, and logs it', () => {
    class StrayError extends DomainError {}
    const logged = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    filter.catch(new StrayError('an internal detail'), host);

    expectReply(500, { statusCode: 500, message: 'Internal server error' });
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it('catches domain errors only', () => {
    expect(
      Reflect.getMetadata(FILTER_CATCH_EXCEPTIONS, DomainErrorFilter),
    ).toEqual([DomainError]);
  });
});
