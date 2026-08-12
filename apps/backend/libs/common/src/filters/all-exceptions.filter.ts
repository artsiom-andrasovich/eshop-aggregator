import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

/** The exception bodies we know how to read more out of than Nest's defaults. */
interface ExceptionBody {
  message?: string | string[];
  error?: string;
  /**
   * `nestjs-zod`'s ZodValidationException carries the per-field issues here and
   * puts only the generic "Validation failed" in `message`. Nest itself never
   * sets this key.
   */
  errors?: unknown;
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const exceptionResponse =
      exception instanceof HttpException ? exception.getResponse() : null;

    let message: string | string[] = 'Internal server error';
    let error: string | undefined;

    if (typeof exceptionResponse === 'string') {
      // A string-only exception carries no reason phrase of its own; one is
      // derived from the status below, so `error` is still populated.
      message = exceptionResponse;
    } else if (exceptionResponse) {
      const body = exceptionResponse as ExceptionBody;
      message = body.message ?? message;
      error = body.error;

      // Validation failures replace the generic "Validation failed" with the
      // actual per-field issues, which is what the documented contract means by
      // "validation errors come back as an array".
      const issues = this.formatIssues(body.errors);
      if (issues) {
        message = issues;
      }
    }

    // Derive the reason phrase from the STATUS rather than defaulting it to
    // "Internal Server Error". Several exceptions reach us without an `error`
    // key — `new UnauthorizedException()` (Nest omits it when constructed with
    // no argument) and ZodValidationException (custom body) among them — and
    // labelling those 401s and 400s as "Internal Server Error" made real client
    // errors look like server crashes.
    error ??= this.reasonPhrase(status);

    const errorResponse = {
      statusCode: status,
      message,
      error,
      path: request.url,
      timestamp: new Date().toISOString(),
    };

    if (!(exception instanceof HttpException)) {
      this.logger.error(
        `Unhandled exception: ${String(exception)}`,
        exception instanceof Error ? exception.stack : undefined,
      );
    }

    response.status(status).json(errorResponse);
  }

  /**
   * `HttpStatus` is a numeric enum, so it reverse-maps 400 -> "BAD_REQUEST".
   * Humanising that keeps every status correct without a lookup table that
   * would drift as new statuses are used.
   */
  private reasonPhrase(status: number): string {
    const name: unknown = (HttpStatus as unknown as Record<number, unknown>)[
      status
    ];

    if (typeof name !== 'string') {
      return 'Error';
    }

    return name
      .split('_')
      .map((word) => word.charAt(0) + word.slice(1).toLowerCase())
      .join(' ');
  }

  /**
   * Flattens Zod issues into "path: message" strings. Returns null when there
   * is nothing usable, so the caller keeps whatever `message` it already had.
   */
  private formatIssues(errors: unknown): string[] | null {
    if (!Array.isArray(errors) || errors.length === 0) {
      return null;
    }

    const formatted = errors.map((entry) => {
      const issue = entry as { path?: unknown; message?: unknown };
      const text =
        typeof issue.message === 'string' ? issue.message : 'Invalid value';
      const path = Array.isArray(issue.path)
        ? issue.path.map((segment) => String(segment)).join('.')
        : '';

      return path ? `${path}: ${text}` : text;
    });

    return formatted.length > 0 ? formatted : null;
  }
}
