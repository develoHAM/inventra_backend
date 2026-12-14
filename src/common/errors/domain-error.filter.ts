import {
  ArgumentsHost,
  BadRequestException,
  Catch,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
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

/**
 * The one place where a service's error becomes an HTTP response. It only
 * translates: Nest's BaseExceptionFilter still builds and sends the response.
 * Everything that isn't a DomainError (guards, pipes) never comes here.
 * Registered with APP_FILTER in AppModule, for every route.
 */
@Catch(DomainError)
export class DomainErrorFilter extends BaseExceptionFilter {
  catch(error: DomainError, host: ArgumentsHost): void {
    super.catch(this.toHttpException(error), host);
  }

  /** The first match wins, so a named class comes before its family. */
  private toHttpException(error: DomainError): HttpException | DomainError {
    if (error instanceof CooldownActiveError) {
      return new HttpException(
        {
          statusCode: HttpStatus.FORBIDDEN,
          message: error.message,
          cooldownUntil: error.cooldownUntil.toISOString(),
        },
        HttpStatus.FORBIDDEN,
      );
    }
    if (error instanceof ImportFailedError) {
      return new BadRequestException({
        message: error.message,
        errors: error.errors,
      });
    }
    if (error instanceof RateLimitedError) {
      if (error.retryAfterSeconds === undefined) {
        return new HttpException(error.message, HttpStatus.TOO_MANY_REQUESTS);
      }
      return new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: error.message,
          retryAfterSeconds: error.retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // Thrown without a message: build the exception without one too, so Nest
    // fills in its own ('Unauthorized') and leaves out the `error` field.
    const message = error.message === '' ? undefined : error.message;

    if (error instanceof InvalidInputError) {
      return new BadRequestException(message);
    }
    if (error instanceof UnauthenticatedError) {
      return new UnauthorizedException(message);
    }
    if (error instanceof NotAllowedError) {
      return new ForbiddenException(message);
    }
    if (error instanceof NotFoundError) {
      return new NotFoundException(message);
    }
    if (error instanceof ConflictError) {
      return new ConflictException(message);
    }
    if (error instanceof UnavailableError) {
      return new ServiceUnavailableException(message);
    }

    // A class nobody added above is our bug: Nest answers its generic 500
    // and logs the error, so no internal detail gets out.
    return error;
  }
}
